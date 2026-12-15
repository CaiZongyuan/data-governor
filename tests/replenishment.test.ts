import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runQuery } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { createProject } from '../packages/daemon/src/analysis.ts';
import { loadDemand } from '../packages/daemon/src/replenishment.ts';

async function fixture(context: TestContext) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'dg-restock-'));
  const catalog = new Catalog({ runQuery });
  context.after(async () => {
    await catalog.close();
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspacePath = join(root, 'retail');
  await catalog.createWorkspace(workspacePath);
  return { catalog, workspacePath, root };
}

test('Northstar training uses all 992 fixed store/product dates, preserving stock gaps and days without sales', async context => {
  const { catalog, workspacePath, root } = await fixture(context);
  const { id, revision } = await createProject(catalog, { workspacePath, name: '北辰', template: 'northstar' });
  const { rows } = await loadDemand(catalog, workspacePath, id, revision);
  assert.equal(rows.length, 992);
  assert.equal(new Set(rows.map(row => `${row.store}/${row.product}/${row.day}`)).size, 992);
  const tea = rows.filter(row => row.store === 1 && row.product === 2);
  assert.equal(tea.length, 31);
  assert.equal(tea.reduce((units, day) => units + day.sold, 0), 8983);
  assert.deepEqual(tea.at(-1), { store: 1, product: 2, day: '2026-03-31', sold: 295, stock: 65, open: true });
  assert.equal(rows.reduce((units, day) => units + day.sold, 0), 190000);
  assert.equal(rows.filter(row => row.stock === null).length, 4);
  assert.equal(rows.filter(row => row.stock === 0).length, 24);
  assert.equal(rows.filter(row => row.open && row.store === 2 && row.product === 7 && !row.sold).length, 26);
  assert.equal(rows.filter(row => row.open && row.store === 3 && row.product === 7).length, 18);
  await assert.rejects(loadDemand(catalog, workspacePath, id, revision + 1), { code: 'REVISION_CONFLICT' });
  const empty = await createProject(catalog, { workspacePath, name: '空白' });
  await assert.rejects(loadDemand(catalog, workspacePath, empty.id, empty.revision), { code: 'BINDING_REQUIRED' });
  const directory = join(root, 'snapshot');
  await catalog.exportProject(workspacePath, { kind: 'snapshot', directory, id, revision });
  const snapshot = await catalog.importProject(workspacePath, { directory });
  await assert.rejects(loadDemand(catalog, workspacePath, snapshot.id, snapshot.revision), { code: 'PROJECT_READ_ONLY' });
});

test('missing inventory stays unknown and bad snapshots, misdated records and negative sales block training', async context => {
  const { catalog, workspacePath, root } = await fixture(context);
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  context.after(() => { connection.closeSync(); instance.closeSync(); });
  async function load(sql: string) {
    const sourcePath = join(root, `${randomUUID()}.parquet`);
    await connection.run(`COPY (${sql}) TO ${quotedString(sourcePath.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
    const version = await catalog.importDataset({ workspacePath, sourcePath });
    return { datasetId: version.datasetId, versionId: version.id };
  }
  const sales = `SELECT 1 AS store_id, 1 AS product_id, DATE '2026-03-01' AS day, 10 AS quantity`;
  const levels = `SELECT 1 AS store_id, 2 AS product_id, DATE '2026-03-01' AS day, 12 AS stock`;
  async function query(salesSQL: string, inventorySQL: string) {
    const bindings = { items: await load(salesSQL), inventory: await load(inventorySQL) };
    const project = await createProject(catalog, { workspacePath, name: '日历', bindings });
    return loadDemand(catalog, workspacePath, project.id, project.revision);
  }
  const { rows } = await query(sales, levels);
  assert.deepEqual(rows[0], { store: 1, product: 1, day: '2026-03-01', sold: 10, stock: null, open: true });
  assert.deepEqual(rows[31], { store: 1, product: 2, day: '2026-03-01', sold: 0, stock: 12, open: true });
  await assert.rejects(query(sales, `${levels} UNION ALL ${levels}`), /重复盘点/);
  await assert.rejects(query(`${sales} UNION ALL SELECT 1, 1, DATE '2026-03-01', -1`, levels), /负数/);
  await assert.rejects(query(sales, levels.replace('12 AS stock', '-1 AS stock')), /库存需要非负整数/);
  await assert.rejects(query(sales.replace("DATE '2026-03-01'", "TIMESTAMP '2026-03-01 09:30:00'"), levels), /DATE/);
  await assert.rejects(query(sales, levels.replace('2 AS product_id', '9 AS product_id')), /商品编号/);
  await assert.rejects(query(sales.replace('quantity', 'price'), levels), /items.quantity/);
});
