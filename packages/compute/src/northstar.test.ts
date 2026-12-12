import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { exercises, incidentSql } from '@data-governor/protocol/northstar';
import { quotedString } from '@duckdb/node-api';
import { generateNorthstar } from './northstar.ts';
import { verifyDataset } from './quality.ts';
import { createInstance, duckDBPath } from './runtime.ts';

async function scratch(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'northstar-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('Northstar replays the seed and preserves existing files on a publication conflict', async context => {
  const directory = await scratch(context);
  const first = await generateNorthstar(directory, 'mini', 42);
  const replay = await generateNorthstar(join(directory, 'replay'), 'mini', 42);
  const changed = await generateNorthstar(join(directory, 'changed'), 'mini', 41);
  await assert.rejects(generateNorthstar(directory, 'mini', 41), { code: 'EEXIST' });
  for (const [name, path] of Object.entries(first.files)) {
    assert.deepEqual(await readFile(path), await readFile(replay.files[name]), name);
  }
  assert.notDeepEqual(await readFile(first.files.orders), await readFile(changed.files.orders));
  const controls = JSON.parse(await readFile(join(directory, 'controls.json'), 'utf8'));
  assert.equal(controls.orders, 1000);
  assert.equal(controls.retained, 950);
  assert.equal(controls.originalAmount, 12_560_000);
  assert.deepEqual(controls.totals, first.totals);
});

test('Standard reconciles every chapter against independent controls, including failures and reruns', async context => {
  const directory = await scratch(context);
  const { files, totals } = await generateNorthstar(directory, 'standard', 202603);
  assert.deepEqual(totals, {
    sales: 1_280_000_000, duplicates: 24_000_000, tests: 16_000_000,
    cancelled: 34_000_000, refunds: 50_000_000, net: 1_156_000_000,
  });
  const engine = await createInstance('1');
  context.after(() => engine.closeSync());
  const connection = await engine.connect();
  context.after(() => connection.closeSync());
  const results = new Map<number, unknown[][]>();
  assert.deepEqual(exercises.map(exercise => exercise.chapter), Array.from({ length: 20 }, (_, index) => index + 1));
  for (const { chapter, table, joins, sql, contract, output } of exercises) {
    for (const name of [table, ...joins ?? []]) {
      const input = quotedString(duckDBPath(files[name]));
      await connection.run(`CREATE OR REPLACE VIEW ${name === table ? 'data' : name} AS SELECT * FROM read_parquet(${input})`);
    }
    if (output && contract) {
      async function candidate(statement: string, name: string) {
        const filePath = join(directory, `${name}.parquet`);
        await connection.run(`COPY (${statement}) TO ${quotedString(duckDBPath(filePath))} (FORMAT PARQUET)`);
        const report = await verifyDataset({ filePath, contract: contract! });
        return { filePath, report };
      }
      if (chapter === 18) {
        const failure = await candidate(incidentSql, 'uncorrected');
        assert.deepEqual(failure.report.results.map(rule => rule.failed), [0, 1, 1]);
      }
      const { filePath, report } = await candidate(sql, `chapter-${chapter}`);
      assert.equal(report.passed, chapter !== 8);
      if (chapter === 8) assert.equal(report.results[0].failed, 1);
      if (chapter === 9) assert.equal(report.rowCount, 95_000);
      if (report.passed) files[output] = filePath;
      if (chapter <= 9) continue;
    }
    const query = await connection.run(sql);
    const rows = await query.getRows();
    assert.ok(rows.length > 0 && rows.length <= 1000);
    results.set(chapter, rows);
  }
  assert.deepEqual(results.get(1), [['2026-03', 'sales', 1_280_000_000n, 'finance', 1_156_000_000n, 124_000_000n]]);
  assert.deepEqual(results.get(3)?.[0].slice(-3), [10000, 2000, 8000]);
  assert.deepEqual(results.get(5), [[2000n, 24_000_000n, 104n, 2n, 20_000n]]);
  assert.deepEqual(results.get(10)?.[1].slice(0, 4), ['split', 1n, 2n, 2n]);
  const gold = results.get(11)!;
  assert.equal(gold.length, 4);
  const sums = gold[0].slice(2).map((_, index) => gold.reduce((sum, row) => sum + Number(row[index + 2]), 0));
  assert.deepEqual(sums, [...Object.values(totals), 0]);
  assert.deepEqual(results.get(12), gold);
  assert.deepEqual(results.get(16), [[1, 'store', gold[0][7]]]);
  assert.deepEqual(results.get(17), results.get(18));
  assert.deepEqual(results.get(20), gold);
  const details = await connection.run(`SELECT count(*) FROM read_parquet(${quotedString(duckDBPath(files.silver))})
    JOIN (SELECT order_id, sum(amount) AS subtotal FROM read_parquet(${quotedString(duckDBPath(files.items))})
      GROUP BY order_id) USING (order_id) WHERE subtotal = amount`);
  assert.deepEqual(await details.getRows(), [[95_000n]]);
});
