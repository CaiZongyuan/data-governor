import { AppError } from '@data-governor/protocol';
import { dashboardLimits } from '@data-governor/protocol/dashboard';
import {
  Bool, BufferType, Data, DataType, DateDay, Decimal, Field, Float32, Float64, Int8, Int16, Int32, Int64,
  RecordBatch, Schema, Struct, Table,
  TimestampMicrosecond, TimestampMillisecond, TimestampNanosecond, TimestampSecond, Uint8, Uint16, Uint32, Uint64,
  Utf8, makeData, tableToIPC, vectorFromArray,
} from 'apache-arrow';
import { DuckDBTypeId } from '@duckdb/node-api';
import type { DuckDBResult, DuckDBType, DuckDBValue } from '@duckdb/node-api';

const scalarTypes = new Map<DuckDBTypeId, DataType>([
  [DuckDBTypeId.BOOLEAN, new Bool()], [DuckDBTypeId.VARCHAR, new Utf8()],
  [DuckDBTypeId.TINYINT, new Int8()], [DuckDBTypeId.SMALLINT, new Int16()],
  [DuckDBTypeId.INTEGER, new Int32()], [DuckDBTypeId.BIGINT, new Int64()],
  [DuckDBTypeId.UTINYINT, new Uint8()], [DuckDBTypeId.USMALLINT, new Uint16()],
  [DuckDBTypeId.UINTEGER, new Uint32()], [DuckDBTypeId.UBIGINT, new Uint64()],
  [DuckDBTypeId.FLOAT, new Float32()], [DuckDBTypeId.DOUBLE, new Float64()],
  [DuckDBTypeId.DATE, new DateDay()], [DuckDBTypeId.TIMESTAMP, new TimestampMicrosecond()],
  [DuckDBTypeId.TIMESTAMP_TZ, new TimestampMicrosecond('UTC')], [DuckDBTypeId.TIMESTAMP_S, new TimestampSecond()],
  [DuckDBTypeId.TIMESTAMP_MS, new TimestampMillisecond()], [DuckDBTypeId.TIMESTAMP_NS, new TimestampNanosecond()],
]);
const decimal128Limit = 10n ** 38n;

export function arrowType(type: DuckDBType) {
  switch (type.typeId) {
    case DuckDBTypeId.DECIMAL: return new Decimal(type.scale, type.width, 128);
    // DuckDB SUM of integral types returns HUGEINT. Decimal128 is the Arrow scalar with the matching storage width.
    case DuckDBTypeId.HUGEINT: return new Decimal(0, 38, 128);
    default: return scalarTypes.get(type.typeId);
  }
}

function arrowColumn(type: DataType, values: DuckDBValue[]): Data {
  if (!(type instanceof Decimal || type instanceof DateDay || DataType.isTimestamp(type))) {
    return vectorFromArray(values, type).data[0];
  }
  // Build the physical buffers to bypass Arrow JS's Number timestamp setters.
  const length = values.length;
  const nullBitmap = new Uint8Array(Math.ceil(length / 8));
  const data = type instanceof Decimal ? new Uint32Array(length * 4)
    : type instanceof DateDay ? new Int32Array(length) : new BigInt64Array(length);
  let nullCount = 0;
  for (const [index, value] of values.entries()) {
    if (value === null) {
      nullCount++;
      continue;
    }
    nullBitmap[index >> 3] |= 1 << (index & 7);
    if (data instanceof Uint32Array) {
      const scaled = typeof value === 'bigint' ? value : typeof value === 'object' && 'value' in value ? value.value : undefined;
      if (typeof scaled !== 'bigint' || scaled <= -decimal128Limit || scaled >= decimal128Limit) {
        throw new AppError('UNSUPPORTED_ARROW_VALUE', 'The result exceeds Decimal128 precision.', 422);
      }
      const bits = BigInt.asUintN(128, scaled);
      for (let word = 0; word < 4; word++) data[index * 4 + word] = Number((bits >> BigInt(word * 32)) & 0xffff_ffffn);
    } else if (typeof value === 'object' && 'isFinite' in value && value.isFinite) {
      if (data instanceof Int32Array && 'days' in value) data[index] = value.days;
      if (data instanceof BigInt64Array) {
        if ('micros' in value) data[index] = value.micros;
        else if ('millis' in value) data[index] = value.millis;
        else if ('seconds' in value) data[index] = value.seconds;
        else if ('nanos' in value) data[index] = value.nanos;
      }
    } else {
      throw new AppError('UNSUPPORTED_ARROW_VALUE', 'Infinite dates and timestamps cannot be represented in Arrow.', 422);
    }
  }
  return new Data(type, 0, length, nullCount, { [BufferType.DATA]: data, [BufferType.VALIDITY]: nullBitmap });
}

export async function readDashboardIPC(result: DuckDBResult, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const names = result.columnNames();
  const tooLarge = () => new AppError('DASHBOARD_RESULT_TOO_LARGE', 'The Dashboard result exceeds the Arrow response limit.', 413);
  if (names.length > dashboardLimits.columns) throw tooLarge();
  if (new Set(names).size !== names.length) throw new AppError('INVALID_DASHBOARD_QUERY', 'Result columns must have unique names.', 422);
  const types = result.columnTypes().map(type => {
    const arrow = arrowType(type);
    if (!arrow) throw new AppError('UNSUPPORTED_ARROW_TYPE', 'The query returned a column type outside the Dashboard Arrow contract.', 422);
    return arrow;
  });
  const schema = new Schema(names.map((name, index) => new Field(name, types[index], true)));
  const columns = names.map((): DuckDBValue[] => []);
  let rows = 0;
  let estimatedBytes = 0;
  for await (const chunk of result) {
    signal.throwIfAborted();
    if (rows + chunk.rowCount > dashboardLimits.rows) throw tooLarge();
    for (const [index, column] of columns.entries()) {
      const vector = chunk.getColumnVector(index);
      for (let row = 0; row < chunk.rowCount; row++) {
        const value = vector.getItem(row);
        const valueBytes = typeof value === 'string' ? Buffer.byteLength(value) : 0;
        if (valueBytes > dashboardLimits.valueBytes) throw tooLarge();
        estimatedBytes += valueBytes + 20;
        if (estimatedBytes > dashboardLimits.bytes) throw tooLarge();
        column.push(value);
      }
    }
    rows += chunk.rowCount;
  }
  signal.throwIfAborted();
  const children = types.map((type, index) => arrowColumn(type, columns[index]));
  const batch = new RecordBatch(schema, makeData({ type: new Struct(schema.fields), length: rows, children }));
  const ipc = tableToIPC(new Table(schema, [batch]), 'stream');
  if (ipc.byteLength > dashboardLimits.bytes) throw tooLarge();
  return ipc.buffer instanceof ArrayBuffer ? new Uint8Array(ipc.buffer, ipc.byteOffset, ipc.byteLength) : ipc.slice();
}
