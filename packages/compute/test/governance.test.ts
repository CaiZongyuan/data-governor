import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { profileSchema, qualityReportSchema } from '@data-governor/protocol';
import type { QualityRule } from '@data-governor/protocol';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

let directory: string;
let filePath: string;
let otherPath: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'data-governor-p2-'));
  filePath = join(directory, "candidate's data.parquet");
  otherPath = join(directory, 'unrelated.parquet');
  const instance = await DuckDBInstance.create();
  const connection = await instance.connect();
  try {
    for (const path of [filePath, otherPath]) {
      await connection.run(`COPY (SELECT id::INTEGER AS "trip""id", fare::DOUBLE AS fare, state FROM (VALUES
        (1, 0, 'ok'), (2, 2.5, 'ok'), (2, 10, 'it''s valid; --'),
        (2, 11, NULL), (3, -1, 'unknown'), (NULL, NULL, 'ok'), (NULL, NULL, 'ok')
      ) AS rows(id, fare, state)) TO ${quotedString(path)} (FORMAT PARQUET)`);
    }
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});

after(async () => {
  const path = directory && resolve(directory);
  if (path?.startsWith(`${resolve(tmpdir())}${sep}data-governor-p2-`)) {
    await rm(path, { recursive: true, force: true });
  }
});

test('profiles the schema and exact non-null distinct counts', async () => {
  const profile = await profileDataset(filePath);
  assert.deepEqual(profileSchema.parse(profile), {
    rowCount: 7,
    columns: [
      { name: 'trip"id', type: 'INTEGER', missing: 2, distinct: 3 },
      { name: 'fare', type: 'DOUBLE', missing: 2, distinct: 5 },
      { name: 'state', type: 'VARCHAR', missing: 1, distinct: 3 },
    ],
  });
});

test('transforms a parameterized CTE and profiles the separate Parquet candidate', async () => {
  const outputPath = join(directory, "transform's output.parquet");
  const initial = await readFile(filePath);
  const input = {
    filePath,
    outputPath,
    sql: String.raw`/* outer /* ; nested */ */
      WITH filtered AS (SELECT "trip""id" AS id, fare FROM data WHERE fare >= $2)
      SELECT id, fare, $1::VARCHAR AS label, $tag$x; --$tag$ AS literal,
        E'it\'s; valid' AS escaped FROM filtered ORDER BY fare -- a comment ending in a quote '
      ; /* trailing ; /* nested */ */ ; -- last`,
    parameters: ["text'; --", 2.5],
  };
  await transformDataset(input);
  const preview = await runQuery({
    filePath: outputPath, sql: 'SELECT * FROM data ORDER BY fare', parameters: [], limit: 10, offset: 0,
  });
  assert.deepEqual(preview.rows, [2.5, 10, 11].map(fare => [2, fare, "text'; --", 'x; --', "it's; valid"]));
  assert.deepEqual(await readFile(filePath), initial);
  const output = await readFile(outputPath);
  await assert.rejects(transformDataset({ ...input, sql: 'SELECT 999 AS replacement', parameters: [] }), {
    code: 'OUTPUT_EXISTS',
  });
  assert.deepEqual(await readFile(outputPath), output);
  assert.equal((await profileDataset(outputPath)).rowCount, 3);
  const report = await verifyDataset({
    filePath: outputPath, contract: [{ kind: 'unique', id: 'id', severity: 'error', column: 'id' }],
  });
  assert.deepEqual(report, { rowCount: 3, passed: false, results: [{ ruleId: 'id', severity: 'error', checked: 3, failed: 3 }] });
});

test('writes the full transform and arbitrates concurrent publication', async () => {
  const outputPath = join(directory, 'concurrent.parquet');
  const input = { filePath, outputPath, sql: 'SELECT i FROM range(100000) AS t(i) -- EOF comment', parameters: [] };
  const results = await Promise.allSettled([transformDataset(input), transformDataset(input)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const conflict = results.find(result => result.status === 'rejected');
  assert.equal(conflict?.reason.code, 'OUTPUT_EXISTS');
  assert.deepEqual(await profileDataset(outputPath), {
    rowCount: 100000, columns: [{ name: 'i', type: 'BIGINT', missing: 0, distinct: 100000 }],
  });
});

test('rejects non-select statements, mismatched parameters and unrelated files', async () => {
  const outputPath = join(directory, 'disallowed.parquet');
  const input = { filePath, outputPath, sql: 'SELECT * FROM data', parameters: [] };
  for (const sql of [
    'SELECT 1; SELECT 2', 'SELECT 1\0; SELECT 2', 'CREATE TEMP TABLE t (id INT)',
    'SELECT $named', 'SELECT ?',
  ]) {
    await assert.rejects(transformDataset({ ...input, sql }), { code: 'INVALID_QUERY' });
  }
  await assert.rejects(transformDataset({ ...input, sql: 'WITH t AS (SELECT 1) DELETE FROM data' }));
  await assert.rejects(transformDataset({
    ...input, sql: 'SELECT * FROM read_parquet(?)', parameters: [otherPath],
  }), /file system operations are disabled/i);
  await assert.rejects(transformDataset({ ...input, outputPath: join(directory, 'not-parquet.csv') }), {
    code: 'INVALID_OUTPUT_PATH',
  });
  await assert.rejects(readFile(outputPath), { code: 'ENOENT' });
  assert.equal((await readdir(directory)).some(name => name.startsWith('.transform-')), false);
});

test('interrupts a running transform and removes its scratch file', async () => {
  const outputPath = join(directory, 'aborted.parquet');
  const signal = AbortSignal.timeout(100);
  const start = performance.now();
  await assert.rejects(transformDataset({
    filePath, outputPath, sql: 'SELECT sum(hash(i)::HUGEINT) FROM range(10000000000) AS t(i)', parameters: [], signal,
  }), { name: 'TimeoutError' });
  assert.ok(performance.now() - start < 5000, 'DuckDB should stop promptly after cancellation');
  await assert.rejects(readFile(outputPath), { code: 'ENOENT' });
  assert.equal((await readdir(directory)).some(name => name.startsWith('.transform-')), false);
});

test('verifies all rule kinds with bounded counts and distinguishes errors from warnings', async () => {
  const contract: QualityRule[] = [
    { kind: 'not-null', column: 'trip"id', id: 'filled', severity: 'warning' },
    { kind: 'unique', column: 'trip"id', id: 'deduped', severity: 'error' },
    { kind: 'range', column: 'fare', id: 'within range', severity: 'error', min: 0, max: 10 },
    { kind: 'accepted-values', column: 'state', id: 'states', severity: 'warning', values: ['ok', "it's valid; --", null] },
    { kind: 'accepted-values', column: 'trip"id', id: 'numbers', severity: 'warning', values: ['1', 2, 3, true] },
  ];
  const report = await verifyDataset({ filePath, contract });
  assert.deepEqual(qualityReportSchema.parse(report), {
    rowCount: 7,
    passed: false,
    results: [
      { ruleId: 'filled', severity: 'warning', checked: 7, failed: 2 },
      { ruleId: 'deduped', severity: 'error', checked: 5, failed: 3 },
      { ruleId: 'within range', severity: 'error', checked: 5, failed: 2 },
      { ruleId: 'states', severity: 'warning', checked: 7, failed: 1 },
      { ruleId: 'numbers', severity: 'warning', checked: 7, failed: 3 },
    ],
  });
  assert.equal((await verifyDataset({ filePath, contract: [contract[0]] })).passed, true);
  await assert.rejects(verifyDataset({ filePath, contract: [{ ...contract[0], column: 'not a column' }] }), {
    code: 'INVALID_CONTRACT',
  });
  await assert.rejects(verifyDataset({ filePath, contract, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('returns zero counts and preserves schema for an empty Parquet candidate', async () => {
  const outputPath = join(directory, 'empty.parquet');
  await transformDataset({ filePath, outputPath, sql: 'SELECT * FROM data WHERE false', parameters: [] });
  assert.deepEqual(await profileDataset(outputPath), {
    rowCount: 0,
    columns: [
      { name: 'trip"id', type: 'INTEGER', missing: 0, distinct: 0 },
      { name: 'fare', type: 'DOUBLE', missing: 0, distinct: 0 },
      { name: 'state', type: 'VARCHAR', missing: 0, distinct: 0 },
    ],
  });
  const contract: QualityRule[] = [{ kind: 'unique', column: 'trip"id', id: 'unique', severity: 'error' }];
  assert.deepEqual(await verifyDataset({ filePath: outputPath, contract }), {
    rowCount: 0, passed: true, results: [{ ruleId: 'unique', severity: 'error', checked: 0, failed: 0 }],
  });
});

test('uses native numeric comparison for single precision and large integers', async () => {
  const outputPath = join(directory, 'numbers.parquet');
  await transformDataset({
    filePath, outputPath, sql: 'SELECT 0.1::FLOAT AS fraction, 9007199254740993::BIGINT AS large', parameters: [],
  });
  const contract: QualityRule[] = [
    { kind: 'range', column: 'fraction', id: 'range', severity: 'error', min: 0.1, max: 0.1 },
    { kind: 'accepted-values', column: 'fraction', id: 'fraction', severity: 'error', values: [0.1] },
    { kind: 'accepted-values', column: 'large', id: 'large', severity: 'warning', values: [9007199254740992] },
  ];
  const report = await verifyDataset({ filePath: outputPath, contract });
  assert.equal(report.passed, true);
  assert.deepEqual(report.results.map(result => result.failed), [0, 0, 1]);
});
