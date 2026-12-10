import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { tableFromIPC } from 'apache-arrow';
import { withDataset } from '../../../packages/compute/src/runtime.ts';
import { queryIPC, limits } from './arrow.mjs';

export const exactSQL = `WITH cases AS (
  SELECT 0::INTEGER AS n, tpep_pickup_datetime AS pickup, NULL::TIMESTAMPTZ AS utc,
    NULL::DECIMAL(38,9) AS amount, NULL::BIGINT AS large, store_and_fwd_flag AS label
  FROM (SELECT tpep_pickup_datetime, store_and_fwd_flag FROM data
        WHERE tpep_pickup_datetime IS NOT NULL AND store_and_fwd_flag IS NULL
        ORDER BY tpep_pickup_datetime LIMIT 1)
  UNION ALL VALUES
    (1, TIMESTAMP '2024-01-01 00:00:00.123456', TIMESTAMPTZ '2024-01-01 00:00:00.123456-05:00',
        12345678901234567890123456789.123456789::DECIMAL(38,9), 9223372036854775807::BIGINT, ''),
    (2, TIMESTAMP '1969-12-31 23:59:59.999999', TIMESTAMPTZ '1969-12-31 23:59:59.999999+00:00',
        -12345678901234567890123456789.123456789::DECIMAL(38,9), '-9223372036854775808'::BIGINT, '車'),
    (3, NULL, NULL, NULL, NULL, NULL)
)
SELECT * FROM cases ORDER BY n`;

function decimalInt(words) {
  const unsigned = words.reduce((value, word, index) => value | (BigInt(word) << BigInt(index * 32)), 0n);
  return BigInt.asIntN(128, unsigned);
}

export async function checkTypes(filePath) {
  const stats = {};
  const ipc = await queryIPC(filePath, exactSQL, { stats });
  const actual = tableFromIPC(ipc);
  const expected = await withDataset({ filePath }, async connection => {
    const result = await connection.runAndReadAll(`SELECT n, epoch_us(pickup), epoch_us(utc), amount::VARCHAR, large::VARCHAR, label FROM (${exactSQL}) ORDER BY n`);
    return result.getRows();
  });
  const pickup = actual.getChild('pickup');
  const utc = actual.getChild('utc');
  const amount = actual.getChild('amount');
  const large = actual.getChild('large');
  assert.equal(pickup.type.timezone, null);
  assert.equal(utc.type.timezone, 'UTC');
  assert.deepEqual([amount.type.precision, amount.type.scale, amount.type.bitWidth], [38, 9, 128]);
  assert.equal(large.type.bitWidth, 64);
  const rows = expected.map(([index]) => [
    actual.getChild('n').get(index),
    pickup.isValid(index) ? pickup.data[0].values[index] : null,
    utc.isValid(index) ? utc.data[0].values[index] : null,
    amount.isValid(index) ? decimalInt(amount.get(index)) : null,
    large.get(index),
    actual.getChild('label').get(index),
  ]);
  assert.deepEqual(rows, expected.map(([index, pickup, utc, amount, large, label]) => [
    index, pickup, utc, amount === null ? null : BigInt(amount.replace('.', '')), large === null ? null : BigInt(large), label,
  ]));
  assert.equal(pickup.data[0].values[1], 1704067200123456n);
  assert.equal(utc.data[0].values[1], 1704085200123456n);
  assert.equal(pickup.data[0].values[2], -1n);
  const empty = tableFromIPC(await queryIPC(filePath, 'SELECT NULL::BIGINT AS value WHERE false'));
  assert.equal(empty.numRows, 0);
  assert.equal(empty.getChild('value').type.bitWidth, 64);
  return { stats, expected };
}

export async function checkBounds(filePath) {
  const page = {};
  await queryIPC(filePath, `SELECT CAST(VendorID AS INTEGER) AS vendor FROM data LIMIT ${limits.rows}`, { stats: page });
  assert.equal(page.rows, limits.rows);
  assert.equal(page.streaming, true);
  const oversized = {};
  await assert.rejects(queryIPC(filePath, 'SELECT CAST(VendorID AS INTEGER) AS vendor FROM data', { stats: oversized }), /Arrow row limit/);
  assert.deepEqual(oversized, { rows: 0, chunks: 1, maxChunkRows: 2048, streaming: true });
  await assert.rejects(queryIPC(filePath, `SELECT repeat('x', ${limits.valueBytes + 1}) AS value`), /Arrow value byte limit/);
  await assert.rejects(queryIPC(filePath, `SELECT repeat('x', ${limits.valueBytes}) AS value FROM range(5)`), /Arrow input byte limit/);
  await assert.rejects(queryIPC(filePath, 'SELECT 1 AS value, 2 AS value'), /Arrow column limit or duplicate column/);
  return { page, oversized };
}

export async function checkCancellation(filePath) {
  const controller = new AbortController();
  const reason = new Error('proof request cancelled');
  let interruptMs;
  await assert.rejects(withDataset({ filePath, signal: controller.signal }, async connection => {
    const active = connection.run('SELECT sum(sin(range)) FROM range(1000000000)');
    const timer = setTimeout(() => {
      interruptMs = performance.now();
      controller.abort(reason);
    }, 30);
    try {
      await assert.rejects(active, /interrupt/i);
    } finally {
      clearTimeout(timer);
    }
  }), error => error === reason);
  return Math.round(performance.now() - interruptMs);
}

export async function probeNanoarrow() {
  const extensionDirectory = fileURLToPath(new URL('./node_modules/.proof-duckdb/', import.meta.url));
  await mkdir(extensionDirectory, { recursive: true });
  const instance = await DuckDBInstance.create(':memory:', { extension_directory: extensionDirectory });
  const connection = await instance.connect();
  try {
    const [[platform]] = (await connection.runAndReadAll('PRAGMA platform')).getRows();
    const [[duckdb]] = (await connection.runAndReadAll('SELECT version()')).getRows();
    const url = `https://community-extensions.duckdb.org/${duckdb}/${platform}/nanoarrow.duckdb_extension.gz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    await response.body?.cancel();
    let install;
    try {
      await connection.run('INSTALL nanoarrow FROM community');
      await connection.run('LOAD nanoarrow');
      install = 'loaded';
    } catch (error) {
      install = error.message;
    }
    console.log(JSON.stringify({ duckdb, platform, url, status: response.status, install }, null, 2));
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
