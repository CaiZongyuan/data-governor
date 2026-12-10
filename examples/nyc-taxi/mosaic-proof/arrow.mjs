import { Decimal, Field, Float64, Int32, Int64, RecordBatch, Schema, Struct, Table, TimestampMicrosecond, Utf8, makeData, tableToIPC, vectorFromArray } from 'apache-arrow';
import { DuckDBTypeId } from '@duckdb/node-api';
import { bindParameters, prepareSelect, withDataset } from '../../../packages/compute/src/runtime.ts';

export const limits = { rows: 1000, columns: 32, valueBytes: 64 * 1024, bytes: 256 * 1024 };

function arrowType(type) {
  switch (type.typeId) {
    case DuckDBTypeId.INTEGER: return new Int32();
    case DuckDBTypeId.BIGINT: return new Int64();
    case DuckDBTypeId.DOUBLE: return new Float64();
    case DuckDBTypeId.VARCHAR: return new Utf8();
    case DuckDBTypeId.TIMESTAMP: return new TimestampMicrosecond();
    case DuckDBTypeId.TIMESTAMP_TZ: return new TimestampMicrosecond('UTC');
    case DuckDBTypeId.DECIMAL: return new Decimal(type.scale, type.width, 128);
    default: throw new Error(`Unsupported proof result type ${type}`);
  }
}

// Arrow JS's timestamp builder accepts Number milliseconds. Build the exact
// int64 buffers from Neo's bigint microseconds and the decimal's scaled bigint.
function vectorData(type, values) {
  if (!(type instanceof TimestampMicrosecond || type instanceof Decimal)) {
    return vectorFromArray(values, type).data[0];
  }
  const length = values.length;
  const nullBitmap = new Uint8Array(Math.ceil(length / 8));
  const data = type instanceof Decimal ? new Uint32Array(length * 4) : new BigInt64Array(length);
  let nullCount = 0;
  for (const [index, value] of values.entries()) {
    if (value === null) {
      nullCount++;
      continue;
    }
    nullBitmap[index >> 3] |= 1 << (index & 7);
    if (type instanceof Decimal) {
      const bits = BigInt.asUintN(128, value.value);
      for (let word = 0; word < 4; word++) {
        data[index * 4 + word] = Number((bits >> BigInt(word * 32)) & 0xffff_ffffn);
      }
    } else {
      data[index] = value.micros;
    }
  }
  return makeData({ type, length, nullBitmap, nullCount, data });
}

export function queryIPC(filePath, sql, { parameters = [], signal, stats = {} } = {}) {
  return withDataset({ filePath, signal }, async connection => {
    const statement = await prepareSelect(connection, sql);
    try {
      bindParameters(statement, parameters);
      const result = await statement.stream();
      const names = result.columnNames();
      const types = result.columnTypes().map(arrowType);
      if (names.length > limits.columns || new Set(names).size !== names.length) throw new Error('Arrow column limit or duplicate column');
      const schema = new Schema(names.map((name, index) => new Field(name, types[index], true)));
      const columns = names.map(() => []);
      let estimatedBytes = 0;
      stats.rows = 0;
      stats.chunks = 0;
      stats.maxChunkRows = 0;
      stats.streaming = result.isStreaming;
      for await (const chunk of result) {
        signal?.throwIfAborted();
        stats.chunks++;
        stats.maxChunkRows = Math.max(stats.maxChunkRows, chunk.rowCount);
        if (stats.rows + chunk.rowCount > limits.rows) throw new Error('Arrow row limit');
        for (let column = 0; column < names.length; column++) {
          const vector = chunk.getColumnVector(column);
          for (let row = 0; row < chunk.rowCount; row++) {
            const value = vector.getItem(row);
            const valueBytes = typeof value === 'string' ? Buffer.byteLength(value) : 0;
            if (valueBytes > limits.valueBytes) throw new Error('Arrow value byte limit');
            estimatedBytes += valueBytes + 20;
            if (estimatedBytes > limits.bytes) throw new Error('Arrow input byte limit');
            columns[column].push(value);
          }
        }
        stats.rows += chunk.rowCount;
      }
      const children = types.map((type, index) => vectorData(type, columns[index]));
      const batch = new RecordBatch(schema, makeData({ type: new Struct(schema.fields), length: stats.rows, children }));
      const ipc = tableToIPC(new Table(schema, [batch]), 'stream');
      if (ipc.byteLength > limits.bytes) throw new Error('Arrow IPC byte limit');
      stats.bytes = ipc.byteLength;
      return ipc;
    } finally {
      statement.destroySync();
    }
  });
}
