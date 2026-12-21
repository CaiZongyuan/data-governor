import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { AutomationScheduler, Catalog } from '@data-governor/core';
import type { DatasetRef } from '@data-governor/protocol';
import type { Automation, Metric, Project, ProjectDefinition } from '@data-governor/protocol/project';
import { validateProject } from '@data-governor/protocol/project';
import { recalculateTemplate } from '../packages/daemon/src/project-package.ts';
import { createProject, definition as draft, investigate } from '../packages/daemon/src/analysis.ts';
import { composeView, recordFinding } from '../packages/daemon/src/project-composition.ts';
import { editProject } from '../packages/daemon/src/project-api.ts';
import { DuckDBInstance } from '@duckdb/node-api';

const compute = { profileDataset, runQuery, transformDataset, verifyDataset };

async function fixture(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'data-governor-project-'));
  const catalog = new Catalog(compute);
  const workspace = join(root, 'source');
  const other = join(root, 'recipient');
  const database = join(workspace, '.opendata', 'catalog.sqlite');
  context.after(async () => {
    await catalog.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await catalog.createWorkspace(workspace);
  await catalog.createWorkspace(other);
  const load = async (path: string, sql: string) => {
    const sourcePath = join(root, `${randomUUID()}.parquet`);
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      await connection.run(`COPY (${sql}) TO '${sourcePath.replaceAll("'", "''").replaceAll('\\', '/')}' (FORMAT PARQUET)`);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    const version = await catalog.importDataset({ workspacePath: path, sourcePath });
    return { datasetId: version.datasetId, versionId: version.id };
  };
  const ref = await load(workspace, 'SELECT * FROM (VALUES (1, 100), (2, 200)) AS sales(store, amount)');
  const sql = 'SELECT SUM(amount)::INTEGER AS sales FROM data';
  const query = (path: string, target: DatasetRef) => catalog.queryDataset({ workspacePath: path, ...target,
    sql, parameters: [], limit: 10, offset: 0 });
  const bindings = { orders: ref };
  const definition: ProjectDefinition = {
    name: 'Sales', description: 'Retail', bindings, metrics: [], automations: [],
    analyses: [{ id: 'march', kind: 'metric', question: 'Total?', createdAt: new Date().toISOString(), policy: 'fixed', bindings,
      findings: [{ id: 'net', title: 'Total', summary: 'Original sales', binding: 'orders', inputs: [], parameters: [],
        sql, result: await query(workspace, ref) }], trace: ['sum'] }],
    views: [{ id: 'overview', title: 'Summary', version: 1, blocks: [
      { id: 'sales', type: 'metric', title: 'Sales', width: 2, locked: true, findingId: 'net', field: 'sales' },
    ] }],
  };
  return { root, catalog, workspace, other, database, load, ref, definition, query };
}

test('v8 upgrade, shared bindings, concurrent edits, external registration and restore preserve applied revisions', async context => {
  const { catalog, workspace, database, definition, ref } = await fixture(context);
  await catalog.close();
  {
    using legacy = new DatabaseSync(database);
    legacy.exec(`DROP TABLE project_file_updates; DROP TABLE project_imports; DROP TABLE project_bindings;
      DROP TABLE project_revisions; PRAGMA user_version = 8`);
  }
  const upgraded = new Catalog(compute);
  const reopened = new Catalog(compute);
  try {
    const first = await upgraded.saveProject(workspace, definition);
    using backup = new DatabaseSync(`${database}.v8.bak`, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 8);
    const second = await upgraded.saveProject(workspace, { ...definition, name: 'Inventory' });
    assert.deepEqual(second.bindings.orders, ref);
    const applied = await upgraded.publishProject(workspace, first.id, 1);
    const folder = join(workspace, 'projects', first.id);
    const file = join(folder, 'views', 'overview.json');
    const competing = { ...definition, id: first.id, expectedRevision: 1, name: 'Desktop' };
    const results = await Promise.allSettled([upgraded.saveProject(workspace, competing),
      upgraded.saveProject(workspace, { ...competing, name: 'CLI' })]);
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    const rejected = results.find(item => item.status === 'rejected');
    assert.equal(rejected?.reason.code, 'REVISION_CONFLICT');
    const changed = { ...first.views[0], title: 'Manual change' };
    await writeFile(file, JSON.stringify(changed));
    await assert.rejects(upgraded.saveProject(workspace, { ...competing, expectedRevision: 2 }), { code: 'REVISION_CONFLICT' });
    assert.equal((await readdir(join(folder, 'conflicts'))).length, 2);
    const external = await upgraded.registerProjectFiles(workspace, first.id, 2);
    assert.deepEqual(external.views, [changed]);
    assert.equal(external.appliedRevision, 1);
    await upgraded.publishProject(workspace, first.id, 3);
    const invalid = { ...changed, blocks: [] };
    await writeFile(file, JSON.stringify(invalid));
    await upgraded.registerProjectFiles(workspace, first.id, 3);
    await assert.rejects(upgraded.publishProject(workspace, first.id, 4), { code: 'INVALID_PROJECT' });
    assert.equal((await upgraded.getProject(workspace, first.id)).appliedRevision, 3);
    await upgraded.close();
    const restored = await reopened.restoreProject(workspace, first.id, 1, 4);
    assert.equal(restored.revision, 5);
    assert.deepEqual(restored.views, applied.views);
    assert.deepEqual(await reopened.getProject(workspace, first.id, 1), applied);
    assert.deepEqual((await reopened.projectHistory(workspace, first.id)).map(item => item.revision), [5, 4, 3, 2, 1]);
    const manifest = join(folder, 'project.json');
    const current = JSON.parse(await readFile(manifest, 'utf8'));
    await writeFile(manifest, JSON.stringify({ ...current, views: ['views/../../workspace.json'] }));
    await assert.rejects(reopened.registerProjectFiles(workspace, first.id, 5), { code: 'INVALID_PROJECT_FILE' });
    await writeFile(manifest, JSON.stringify({ ...current, formatVersion: 99 }));
    await assert.rejects(reopened.registerProjectFiles(workspace, first.id, 5), { code: 'INVALID_PROJECT_FILE' });
    assert.equal((await reopened.listProjects(workspace)).length, 2);
    await writeFile(file, '{"incomplete":');
    const recovered = await reopened.restoreProject(workspace, first.id, 1, 5);
    assert.deepEqual(recovered.views, first.views);
    const backupName = (await readdir(join(folder, 'conflicts'))).find(name => name.startsWith('restore-'));
    assert.ok(backupName);
    const interrupted = JSON.parse(await readFile(join(folder, 'conflicts', backupName), 'utf8'));
    assert.equal(interrupted.files['views/overview.json'], '{"incomplete":');
    assert.equal(JSON.parse(interrupted.files['project.json']).formatVersion, 99);
    assert.equal(JSON.parse(await readFile(manifest, 'utf8')).revision, 6);
  } finally {
    await upgraded.close();
    await reopened.close();
  }
});

test('workspace metrics promote atomically and a conflicting revision preserves earlier project definitions', async context => {
  const { catalog, workspace, other, definition } = await fixture(context);
  const metric: Metric = { id: 'sales', name: 'Net', scope: 'workspace', revision: 1, binding: 'orders',
    sql: 'SELECT SUM(amount) FROM data', unit: 'cents', definition: 'Net sales', owner: 'Finance', dimensions: [], quality: '' };
  const owner = await catalog.saveProject(workspace, { ...definition, metrics: [metric] });
  assert.deepEqual(await catalog.listWorkspaceMetrics(workspace), []);
  await catalog.publishProject(workspace, owner.id, 1);
  assert.deepEqual(await catalog.listWorkspaceMetrics(other), []);
  const metrics = await catalog.listWorkspaceMetrics(workspace);
  assert.deepEqual(metrics, [metric]);
  const report = await catalog.saveProject(workspace, { ...definition, metrics });
  await catalog.publishProject(workspace, report.id, 1);
  const updated = { ...metric, revision: 2, definition: 'Net of adjustments' };
  await catalog.saveProject(workspace, { ...definition, id: owner.id, expectedRevision: 1, metrics: [updated] });
  await catalog.publishProject(workspace, owner.id, 2);
  await catalog.saveProject(workspace, { ...definition, id: report.id, expectedRevision: 1, metrics: [
    { ...metric, id: 'gross' }, { ...updated, sql: 'SELECT MAX(amount) FROM data' },
  ] });
  await assert.rejects(catalog.publishProject(workspace, report.id, 2), { code: 'METRIC_REVISION_CONFLICT' });
  assert.deepEqual(await catalog.listWorkspaceMetrics(workspace), [updated]);
  assert.equal((await catalog.getProject(workspace, report.id)).appliedRevision, 1);
  assert.deepEqual((await catalog.getProject(workspace, report.id, 1)).metrics, [metric]);
});

test('workspace restart completes the remaining file changes after a durable revision was registered', async context => {
  const { catalog, workspace, definition, database } = await fixture(context);
  const first = await catalog.saveProject(workspace, definition);
  const manifest = join(workspace, 'projects', first.id, 'project.json');
  const before = await readFile(manifest, 'utf8');
  const latest = await catalog.saveProject(workspace, { ...definition, id: first.id, name: 'Updated', expectedRevision: 1 });
  const after = await readFile(manifest, 'utf8');
  await catalog.close();
  await writeFile(manifest, before);
  {
    using interrupted = new DatabaseSync(database);
    interrupted.prepare('INSERT INTO project_file_updates (project_id, changes) VALUES (?, ?)').run(first.id, JSON.stringify([{
      name: 'project.json', previous: createHash('sha256').update(before).digest('hex'), content: after,
    }]));
  }
  const reopened = new Catalog(compute);
  try {
    assert.deepEqual(await reopened.getProject(workspace, first.id), latest);
    assert.equal(await readFile(manifest, 'utf8'), after);
    using db = new DatabaseSync(database, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM project_file_updates').get()?.count, 0);
  } finally {
    await reopened.close();
  }
});

test('template mapping computes local results, snapshot pins original evidence, full import verifies history and data', async context => {
  const { root, catalog, workspace, other, load, definition, ref, query } = await fixture(context);
  const metric: Metric = { id: 'sales-total', revision: 2, binding: 'orders', name: 'Net', sql: definition.analyses[0].findings[0].sql,
    scope: 'project', definition: 'Sum of orders', owner: 'Finance', unit: 'number', dimensions: [], quality: '' };
  definition.metrics.push(metric);
  definition.analyses[0].findings[0].metric = metric;
  definition.analyses[0].findings[0].summary = 'Original sales from SELECT 777';
  const { id } = await catalog.saveProject(workspace, definition);
  await catalog.publishProject(workspace, id, 1);
  await catalog.saveProject(workspace, { ...definition, id, expectedRevision: 1, name: 'Sales 2' });
  await catalog.publishProject(workspace, id, 2);
  const deliver = async (kind: 'template' | 'snapshot' | 'full') => {
    const directory = join(root, kind);
    await catalog.exportProject(workspace, { id, revision: 2, kind, directory });
    return directory;
  };
  const template = await deliver('template');
  const content = await readFile(join(template, 'manifest.json'), 'utf8');
  assert.ok(!content.includes('Original sales') && !content.includes(ref.versionId) && !content.includes('SELECT 777'));
  await assert.rejects(catalog.importProject(other, { directory: template }), { code: 'INVALID_PROJECT_PACKAGE' });
  const wrong = await load(other, 'SELECT 1 AS store');
  await assert.rejects(catalog.importProject(other, { directory: template, bindings: { orders: wrong } }), { code: 'INVALID_PROJECT_PACKAGE' });
  const mapped = await load(other, 'SELECT 3 AS store, 900 AS amount');
  const copy = await catalog.importProject(other, { directory: template, bindings: { orders: mapped } });
  assert.deepEqual(copy.analyses, []);
  assert.deepEqual(copy.views, definition.views);
  assert.equal(copy.origin?.recipes?.[0].metricId, metric.id);
  await assert.rejects(recalculateTemplate(catalog, other, copy.id, 1), { code: 'METRIC_APPROVAL_REQUIRED' });
  assert.deepEqual(await catalog.getProject(other, copy.id), copy);
  const calculated = await recalculateTemplate(catalog, other, copy.id, 1, [metric.id]);
  assert.deepEqual(calculated.views, definition.views);
  assert.equal(calculated.revision, 2);
  assert.equal(calculated.analyses[0].findings[0].id, 'net');
  assert.deepEqual(calculated.analyses[0].findings[0].result.rows, [[900]]);
  assert.deepEqual(calculated.analyses[0].bindings.orders, mapped);
  assert.deepEqual(validateProject(calculated), []);
  await assert.rejects(recalculateTemplate(catalog, other, copy.id, 1, [metric.id]), { code: 'REVISION_CONFLICT' });
  assert.deepEqual(await catalog.importProject(other, { directory: template, bindings: { orders: mapped } }), calculated);
  assert.deepEqual((await query(other, copy.bindings.orders)).rows, [[900]]);
  const snapshot = await catalog.importProject(other, { directory: await deliver('snapshot') });
  assert.deepEqual(snapshot.analyses[0].findings[0].result.rows, [[300]]);
  await assert.rejects(catalog.publishProject(other, snapshot.id, 1), { code: 'PROJECT_READ_ONLY' });
  const directory = await deliver('full');
  const parquet = join(directory, `${ref.versionId}.parquet`);
  const bytes = await readFile(parquet);
  await writeFile(parquet, Buffer.alloc(bytes.length));
  await assert.rejects(catalog.importProject(other, { directory }), { code: 'INVALID_PROJECT_PACKAGE' });
  assert.equal((await catalog.listContents(other)).datasets.length, 2);
  await writeFile(parquet, bytes);
  const [imported, replay] = await Promise.all([catalog.importProject(other, { directory }), catalog.importProject(other, { directory })]);
  assert.deepEqual(replay, imported);
  assert.equal(imported.revision, 2);
  assert.equal(imported.appliedRevision, undefined);
  assert.equal((await catalog.projectHistory(other, imported.id)).length, 2);
  assert.notEqual(imported.bindings.orders.versionId, ref.versionId);
  assert.deepEqual(imported.analyses[0].bindings.orders, imported.bindings.orders);
  assert.deepEqual((await query(other, imported.bindings.orders)).rows, [[300]]);
  assert.equal((await catalog.listContents(other)).datasets.length, 3);
  assert.deepEqual(await readdir(join(other, '.opendata', 'staging', 'imports')), []);
});

test('profile template calculates once on mapped data and restores all original block links', async context => {
  const { root, catalog, workspace, other, load, definition } = await fixture(context);
  definition.analyses[0].kind = 'profile';
  definition.analyses[0].findings[0].sql = 'SELECT 999 AS records';
  const view = definition.views[0];
  view.blocks[0].field = 'records';
  view.blocks.push({ id: 'orders-table', title: 'Rows', type: 'table', width: 3, findingId: 'net', locked: false });
  const project = await catalog.saveProject(workspace, definition);
  const directory = join(root, 'profile');
  await catalog.exportProject(workspace, { id: project.id, revision: 1, directory, kind: 'template' });
  const text = await readFile(join(directory, 'manifest.json'), 'utf8');
  assert.ok(!text.includes('999 AS records') && !text.includes('Original sales'));
  const orders = await load(other, 'SELECT 8 AS store, 400 AS amount');
  const imported = await catalog.importProject(other, { directory, bindings: { orders } });
  assert.deepEqual(imported.analyses, []);
  const result = await recalculateTemplate(catalog, other, imported.id, imported.revision);
  assert.equal(result.analyses.length, 1);
  assert.deepEqual(result.views, definition.views);
  assert.equal(result.analyses[0].findings[0].id, 'net');
  assert.equal(Number(result.analyses[0].findings[0].result.rows[0][0]), 1);
  assert.deepEqual(validateProject(result), []);
  assert.deepEqual(await recalculateTemplate(catalog, other, result.id, result.revision), result);
});

test('saved query links preserve the exact local revision and packages only carry the readable label', async context => {
  const { root, catalog, workspace, other, ref, definition } = await fixture(context);
  const query = await catalog.saveQuery(workspace, { name: 'March', dataset: ref, sql: 'SELECT * FROM data', parameters: [] });
  const resource = { kind: 'query' as const, id: query.id, revision: query.revision };
  definition.views[0].blocks.push({ id: 'saved', type: 'text', title: 'March', text: 'March · r1', resource, locked: false, width: 3 });
  const { id } = await catalog.saveProject(workspace, definition);
  resource.revision++;
  await assert.rejects(catalog.saveProject(workspace, { ...definition, id, expectedRevision: 1 }));
  const current = await catalog.getProject(workspace, id);
  assert.equal(current.views[0].blocks.at(-1)?.resource?.kind, 'query');
  assert.equal(current.revision, 1);
  const directory = join(root, 'snapshot');
  await catalog.exportProject(workspace, { id, revision: 1, kind: 'snapshot', directory });
  const copy = await catalog.importProject(other, { directory });
  assert.equal(copy.views[0].blocks.at(-1)?.resource, undefined);
  assert.equal(copy.views[0].blocks.at(-1)?.text, 'March · r1');
});

test('publication verifies individual adjustments and the exact refund cutoff on fixed versions', async context => {
  const { catalog, workspace: workspacePath, ref } = await fixture(context);
  await assert.rejects(createProject(catalog, { workspacePath, template: 'northstar', name: 'Partial', bindings: { orders: ref } }),
    { code: 'BINDING_REQUIRED' });
  const project = await createProject(catalog, { workspacePath, template: 'northstar', name: 'March' });
  const { id, revision: expectedRevision } = project;
  const original = project.analyses[0];
  assert.equal(original.findings[0].title, '三月销售对账');
  const english = await createProject(catalog, {
    workspacePath, template: 'northstar', name: 'Northstar Retail', locale: 'en', bindings: project.bindings,
  });
  assert.equal(english.views[0].title, 'March sales');
  assert.match(english.analyses[0].findings[0].summary!, /¥1,240,000/);
  const refunds = await investigate(catalog, english, {
    workspacePath, id: english.id, expectedRevision: english.revision, kind: 'details', locale: 'en', question: 'View refunds',
  });
  assert.equal(refunds.findings[0].title, 'Cross-month refunds');
  assert.match(refunds.findings[0].summary!, /788 refunds were processed for 781 March orders/);
  const row = original.findings[0].result.rows[0];
  assert.deepEqual(row.map(Number), [1280000000, 24000000, 16000000, 34000000, 50000000, 1156000000]);
  const comparison = await investigate(catalog, project, {
    workspacePath, id, expectedRevision, parentId: original.id, kind: 'comparison', question: '只算到三月底呢？',
  });
  const [march, april] = comparison.findings[0].result.rows;
  assert.deepEqual([march[2], march[5], april[3], april[4]].map(Number), [1159624000, 3624000, 781, 788]);
  await catalog.publishProject(workspacePath, id, expectedRevision);
  row[1] = String(Number(row[1]) + 1);
  row[2] = String(Number(row[2]) - 1);
  assert.deepEqual(validateProject(project), []);
  const edited = { ...draft(project), id, expectedRevision };
  assert.match((await catalog.validateProject(workspacePath, edited)).join(), /duplicates/);
  const changed = await catalog.saveProject(workspacePath, edited);
  await assert.rejects(catalog.publishProject(workspacePath, id, changed.revision), /duplicates/);
  assert.equal((await catalog.getProject(workspacePath, id)).appliedRevision, 1);
  const restored = await catalog.restoreProject(workspacePath, id, 1, changed.revision);
  comparison.findings[0].result.rows[1][4] = 787;
  restored.analyses.push(comparison);
  assert.match((await catalog.validateProject(workspacePath, { ...draft(restored), id })).join(), /events/);

  const clean = await catalog.getProject(workspacePath, id);
  const view = clean.views[0];
  const net = view.blocks.find(item => item.field === 'net')!;
  net.locked = true;
  const refund = view.blocks.find(item => item.field === 'refunds')!;
  const locked = await catalog.saveProject(workspacePath, { ...draft(clean), id, expectedRevision: clean.revision });
  await catalog.publishProject(workspacePath, id, locked.revision);
  const instruction = { id, expectedRevision: locked.revision, instruction: '按门店分组', viewId: view.id };
  const signal = new AbortController().signal;
  await assert.rejects(editProject(catalog, workspacePath, { ...instruction, componentId: net.id }, signal), { code: 'COMPONENT_LOCKED' });
  const update = await editProject(catalog, workspacePath, { ...instruction, componentId: refund.id }, signal);
  const grouped = await catalog.publishProject(workspacePath, id, update.revision);
  const blocks = grouped.views[0].blocks;
  assert.deepEqual(blocks.slice(0, -1), view.blocks);
  assert.equal(blocks.at(-1)?.field, 'refunds');
  assert.equal(grouped.analyses.at(-1)?.parentId, original.id);
  assert.equal(grouped.analyses.at(-1)?.findings[0].result.rows.reduce((sum, item) => sum + Number(item[3]), 0), 50000000);
});

test('generic findings compose from scoped data and branches keep their metric revision and time horizon', async context => {
  const { catalog, workspace: workspacePath, ref, load } = await fixture(context);
  const signal = new AbortController().signal;
  const project = await createProject(catalog, { workspacePath, name: 'Revenue', bindings: { orders: ref } });
  const { id } = project;
  const input = { id, expectedRevision: 1, binding: 'orders', title: 'Sales', question: '金额'.repeat(1800),
    unit: 'cents', sql: 'SELECT sum(amount)::INTEGER AS sales FROM data' };
  await assert.rejects(recordFinding(catalog, workspacePath, { ...input, binding: 'missing' }, signal), { code: 'INVALID_PROJECT' });
  const saved = await recordFinding(catalog, workspacePath, input, signal);
  const block = { title: 'Total', type: 'metric', field: 'sales', unit: 'cents', width: 1, findingId: saved.findings[0].id };
  const page = { id, expectedRevision: saved.revision, title: 'Summary', blocks: [block] };
  await assert.rejects(composeView(catalog, workspacePath, { ...page, blocks: [{ ...block, field: 'unknown' }] }, signal),
    { code: 'INVALID_PROJECT' });
  const result = await composeView(catalog, workspacePath, page, signal);
  await assert.rejects(composeView(catalog, workspacePath, page, signal), { code: 'REVISION_CONFLICT' });
  const current = await catalog.publishProject(workspacePath, id, result.revision);
  const parent = current.analyses.at(-1)!;
  assert.equal(parent.question, input.question);
  const asOf = (await catalog.datasetVersions(workspacePath, ref.datasetId))[0].createdAt;
  await delay(5);
  current.bindings.later = await load(workspacePath, 'SELECT 1 AS other');
  current.metrics[0] = { ...current.metrics[0], revision: 2, sql: 'SELECT 42 AS sales' };
  const replay = await investigate(catalog, current, { workspacePath, id, expectedRevision: result.revision,
    kind: 'metric', question: 'Compare', parentId: parent.id, metricId: current.metrics[0].id, policy: 'as-of', asOf });
  assert.deepEqual(replay.bindings, { orders: ref });
  assert.equal(replay.findings[0].metric?.revision, 1);
  assert.deepEqual(replay.findings[0].result.rows, [[300]]);
  parent.findings[0].result.rows[0][0] = 900;
  const changed = await catalog.saveProject(workspacePath, { ...draft(current), id, expectedRevision: result.revision });
  await assert.rejects(catalog.publishProject(workspacePath, id, changed.revision), /sales/);
});

test('automation dispatch survives offline periods, duplicate requests and data changes with quality context', async context => {
  const { catalog, root, workspace, ref, definition } = await fixture(context);
  const schedule: Automation = { id: 'daily', name: 'Daily report', enabled: true, trigger: 'daily', time: '09:00',
    missed: 'catch-up', threshold: 15, binding: 'orders', question: 'What changed?' };
  definition.automations = [schedule, { ...schedule, id: 'skip', missed: 'skip' },
    { ...schedule, id: 'change', trigger: 'data' }, { ...schedule, id: 'amount', trigger: 'anomaly', column: 'amount' }];
  const { id } = await catalog.saveProject(workspace, definition);
  const executions: string[] = [];
  const execute = async (_path: string, project: Project, task: Automation, triggerId: string) => {
    executions.push(triggerId);
    return `${task.name}: ${project.bindings.orders.versionId}`;
  };
  const scheduler = new AutomationScheduler(root, catalog, execute);
  const now = new Date(2027, 1, 2, 10, 30);
  try {
    await assert.rejects(scheduler.activate(workspace, id), { code: 'PROJECT_NOT_PUBLISHED' });
    await catalog.publishProject(workspace, id, 1);
    await scheduler.activate(workspace, id, new Date(2027, 1, 1, 10, 30));
    const [first, replay] = await Promise.all([scheduler.runNow(workspace, id, 'change', 'once'), scheduler.runNow(workspace, id, 'change', 'once')]);
    assert.deepEqual(first, replay);
    assert.deepEqual(executions, [first.id]);
  } finally {
    await scheduler.close();
  }
  const recovered = new AutomationScheduler(root, catalog, execute);
  try {
    await recovered.tick(now);
    await recovered.tick(now);
    const history = await recovered.history(workspace, id);
    assert.equal(history.length, 3);
    assert.equal(history.find(run => run.automationId === 'skip')?.status, 'skipped');
    assert.equal(history.find(run => run.automationId === 'daily')?.status, 'succeeded');
    assert.equal((await recovered.runNow(workspace, id, 'change', 'once')).id, executions[0]);
    const pipeline = await catalog.registerPipeline(workspace, {
      name: 'Update', input: ref, output: { kind: 'existing', datasetId: ref.datasetId },
      sql: 'SELECT store, amount * 100 AS amount FROM data WHERE store = 1', parameters: [],
      contract: [{ id: 'presence', column: 'amount', kind: 'not-null', severity: 'error' }],
    });
    let run = await catalog.startRun(workspace, { pipelineId: pipeline.id, revision: 1, idempotencyKey: 'update', authorizedBy: 'Tester' });
    for (let attempt = 0; attempt < 400 && ['running', 'validating'].includes(run.status); attempt++) {
      await delay(10);
      run = await catalog.getRun(workspace, run.id);
    }
    assert.equal(run.status, 'awaiting_approval');
    const updated = await catalog.approveRun(workspace, run.id, 'Reviewer');
    await Promise.all([recovered.tick(now), recovered.tick(now)]);
    const final = await recovered.history(workspace, id);
    assert.equal(final.length, 5);
    const anomaly = final.find(item => item.automationId === 'amount');
    assert.match(anomaly?.result ?? '', /store distinct 2 .* 1/);
    assert.match(anomaly?.result ?? '', /amount 300 .* 10000/);
    assert.match(anomaly?.alert ?? '', /门店 2 漏报/);
    assert.match(anomaly?.alert ?? '', /门店 1 .*元与分/);
    assert.deepEqual(anomaly?.baseline, ref);
    assert.equal(anomaly?.bindings?.orders.versionId, updated.output?.id);
    assert.ok(updated.output && anomaly?.result?.includes(updated.output.id));
    assert.equal(new Set(executions).size, 4);
  } finally {
    await recovered.close();
  }
});

test('automation history retains selected metric, exact inputs and result after publication changes and restart', async context => {
  const { catalog, root, workspace, ref, definition } = await fixture(context);
  const metric: Metric = { id: 'amount', name: 'Sales', revision: 4, binding: 'orders', scope: 'project',
    sql: 'SELECT SUM(amount)::INTEGER AS amount FROM data', definition: 'Total sales', owner: 'Finance', unit: 'cents', dimensions: [], quality: '' };
  definition.metrics = [{ ...metric, id: 'count', sql: 'SELECT COUNT(*) AS total FROM data' }, metric];
  const task: Automation = { id: 'monitor', name: 'Sales', enabled: true, trigger: 'data', time: '08:00', missed: 'catch-up',
    threshold: 15, binding: 'orders', metricId: metric.id, metricRevision: metric.revision, question: 'Sales?' };
  const legacy = { ...task, id: 'legacy', metricRevision: undefined };
  const { id } = await catalog.saveProject(workspace, { ...definition, automations: [task, legacy] });
  await catalog.publishProject(workspace, id, 1);
  let calls = 0;
  const execute = async (workspacePath: string, project: Project, selected: Automation, triggerId: string) => {
    calls++;
    assert.equal(selected.metricRevision, metric.revision);
    return investigate(catalog, project, { workspacePath, id, expectedRevision: project.revision, binding: selected.binding,
      kind: 'metric', metricId: selected.metricId, question: selected.question }, triggerId);
  };
  const scheduler = new AutomationScheduler(root, catalog, execute);
  let originalId: string;
  try {
    await scheduler.activate(workspace, id);
    const first = await scheduler.runNow(workspace, id, task.id, 'once');
    originalId = first.id;
    assert.equal(first.status, 'succeeded');
    assert.equal(first.analysis?.id, originalId);
    assert.deepEqual(first.analysis?.findings[0].result.rows, [[300]]);
    assert.deepEqual(first.bindings?.orders, ref);
    assert.equal(first.metricId, 'amount');
    assert.equal(first.metricRevision, 4);
    const fallback = await scheduler.runNow(workspace, id, legacy.id, 'once');
    assert.equal(fallback.status, 'succeeded');
    assert.equal(fallback.metricRevision, 4);
  } finally {
    await scheduler.close();
  }
  const next = await catalog.saveProject(workspace, { ...definition, id, expectedRevision: 1,
    metrics: [{ ...metric, revision: 5, sql: 'SELECT MAX(amount) FROM data' }], automations: [task] });
  await catalog.publishProject(workspace, id, next.revision);
  const reopened = new AutomationScheduler(root, catalog, execute);
  try {
    const replay = await reopened.runNow(workspace, id, task.id, 'once');
    assert.equal(replay.id, originalId);
    assert.equal(replay.revision, 1);
    assert.deepEqual(replay.analysis?.findings[0].metric, metric);
    assert.deepEqual(replay.analysis?.findings[0].result.rows, [[300]]);
    const stale = await reopened.runNow(workspace, id, task.id, 'new');
    assert.equal(stale.status, 'failed');
    assert.equal(calls, 2);
    const history = await reopened.history(workspace, id);
    assert.deepEqual(history.map(item => item.status), ['failed', 'succeeded', 'succeeded']);
    assert.deepEqual(history[2], replay);
  } finally {
    await reopened.close();
  }
});

test('interrupted manual automation replays its persisted trigger ID and stops when its published authorization changes', async context => {
  const { catalog, root, workspace, definition } = await fixture(context);
  const task: Automation = { id: 'monitor', name: 'Monitor', enabled: true, trigger: 'data', time: '08:00',
    missed: 'catch-up', threshold: 15, binding: 'orders', question: 'Store changes?' };
  const { id } = await catalog.saveProject(workspace, { ...definition, automations: [task] });
  await catalog.publishProject(workspace, id, 1);
  const deliveries = new Set<string>();
  const execute = async (_path: string, _project: Project, _task: Automation, triggerId: string) => {
    deliveries.add(triggerId);
    return triggerId;
  };
  const scheduler = new AutomationScheduler(root, catalog, execute);
  let trigger: string;
  try {
    await scheduler.activate(workspace, id);
    trigger = (await scheduler.runNow(workspace, id, task.id, 'pending')).id;
  } finally {
    await scheduler.close();
  }
  {
    using database = new DatabaseSync(join(root, 'automations.sqlite'));
    database.exec(`UPDATE executions SET snapshot = json_set(json_remove(snapshot, '$.result', '$.completedAt'), '$.status', 'running')`);
  }
  const recovered = new AutomationScheduler(root, catalog, execute);
  try {
    await recovered.tick();
    assert.deepEqual([...deliveries], [trigger]);
    const runs = await recovered.history(workspace, id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].result, trigger);
    const replacement = await catalog.saveProject(workspace, { ...definition, id, expectedRevision: 1,
      automations: [{ ...task, enabled: false }] });
    await catalog.publishProject(workspace, id, replacement.revision);
    await recovered.tick();
    await assert.rejects(recovered.runNow(workspace, id, task.id), { code: 'AUTOMATION_NOT_FOUND' });
    assert.equal(deliveries.size, 1);
  } finally {
    await recovered.close();
  }
});
