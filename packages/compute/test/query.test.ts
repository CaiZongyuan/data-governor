import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runQuery } from '@data-governor/compute';
import { queryResultSchema } from '@data-governor/protocol';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

let directory: string;
let filePath: string;
let otherFile: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'data-governor-compute-'));
  filePath = join(directory, "managed file's copy.parquet");
  otherFile = join(directory, 'other.parquet');
  const instance = await DuckDBInstance.create();
  const connection = await instance.connect();
  try {
    await connection.run(`COPY (SELECT i::INTEGER AS id FROM range(5000) AS t(i))
      TO ${quotedString(filePath)} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
  await copyFile(filePath, otherFile);
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('streams a parameterized page across chunks and preserves column names', async () => {
  const input = {
    filePath,
    sql: `/* page /* nested comment */ */
      WITH matches AS (SELECT id FROM data WHERE id >= ?)
      SELECT id AS item, (id + 1)::BIGINT AS item FROM matches ORDER BY id;`,
    parameters: [1],
    limit: 3,
    offset: 4095,
  };
  assert.deepEqual(await runQuery(input), {
    columns: [{ name: 'item', type: 'INTEGER' }, { name: 'item', type: 'BIGINT' }],
    rows: [[4096, '4097'], [4097, '4098'], [4098, '4099']],
    limit: 3,
    offset: 4095,
    hasMore: true,
  });

  const lastPage = await runQuery({ ...input, offset: 4996 });
  assert.deepEqual(lastPage.rows, [[4997, '4998'], [4998, '4999'], [4999, '5000']]);
  assert.equal(lastPage.hasMore, false);

  const emptyPage = await runQuery({ ...input, offset: 5000 });
  assert.deepEqual(emptyPage.rows, []);
  assert.deepEqual(emptyPage.columns, lastPage.columns);
  assert.equal(emptyPage.hasMore, false);
});

test('returns JSON-safe DuckDB values and binds positional parameters by number', async () => {
  const result = await runQuery({
    filePath,
    sql: `SELECT $2 AS enabled, $1 AS label, $3 AS optional_value, $4 AS magnitude,
      12.30::DECIMAL(6,2) AS amount, DATE '2024-01-01' AS day,
      [9223372036854775807::BIGINT, NULL] AS items, 'NaN'::DOUBLE AS special`,
    parameters: ["semicolon; quote'", true, null, 1e30],
    limit: 1,
    offset: 0,
  });
  assert.deepEqual(result.rows, [[true, "semicolon; quote'", null, 1e30, '12.30', '2024-01-01', ['9223372036854775807', null], 'NaN']]);
  assert.deepEqual(queryResultSchema.parse(JSON.parse(JSON.stringify(result))), result);
});

test('rejects extra statements, non-query statements, and invalid pagination or parameters', async () => {
  const input = { filePath, sql: 'SELECT 1', parameters: [], limit: 1, offset: 0 };
  for (const invalid of [
    { sql: 'SELECT 1; SELECT 2' },
    { sql: 'CREATE TABLE another (id INTEGER)' },
    { sql: 'SELECT $named', parameters: [1] },
    { sql: 'SELECT ?' },
    { parameters: [1] },
    { limit: 0 },
    { limit: 1001 },
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(runQuery({ ...input, ...invalid }), { code: 'INVALID_QUERY' });
  }
});

test('applies native connection restrictions and rejects other files', async () => {
  const input = { filePath, parameters: [], limit: 100, offset: 0 };
  const settings = await runQuery({
    ...input,
    sql: `SELECT name, value FROM duckdb_settings() WHERE name IN (
      'enable_external_access', 'allow_unsigned_extensions', 'allow_community_extensions',
      'autoinstall_known_extensions', 'autoload_known_extensions', 'lock_configuration',
      'max_temp_directory_size', 'memory_limit', 'threads'
    ) ORDER BY name`,
  });
  assert.deepEqual(settings.rows, [
    ['allow_community_extensions', 'false'],
    ['allow_unsigned_extensions', 'false'],
    ['autoinstall_known_extensions', 'false'],
    ['autoload_known_extensions', 'false'],
    ['enable_external_access', 'false'],
    ['lock_configuration', 'true'],
    ['max_temp_directory_size', '0 bytes'],
    ['memory_limit', '256.0 MiB'],
    ['threads', '2'],
  ]);
  await assert.rejects(
    runQuery({ ...input, sql: 'SELECT * FROM read_parquet(?)', parameters: [otherFile] }),
    /file system operations are disabled/i,
  );
  const directoryPath = join(directory, 'directory.parquet');
  await mkdir(directoryPath);
  await assert.rejects(runQuery({ ...input, filePath: directoryPath, sql: 'SELECT 1' }), {
    code: 'INVALID_PARQUET_PATH',
  });
});

test('enforces the serialized result size limit', async () => {
  await assert.rejects(runQuery({
    filePath,
    sql: "SELECT repeat('a', 1048576) AS text FROM range(8)",
    parameters: [],
    limit: 8,
    offset: 0,
  }), { code: 'QUERY_RESULT_TOO_LARGE' });
});
