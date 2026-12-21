import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, mkdtemp, realpath, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Catalog } from '@data-governor/core';
import type { CatalogCompute } from '@data-governor/core';
import type { AssetManifest, PipelineInput, Run } from '@data-governor/protocol';

const envelope = Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x01, 0x00, 0x00, 0x00, 0x50, 0x41, 0x52, 0x31]);
const compute = {
  async transformDataset({ outputPath }) { await writeFile(outputPath, envelope, { flag: 'wx' }); },
  async verifyDataset({ contract }) {
    return { rowCount: 1, passed: true, results: contract.map(rule => ({
      ruleId: rule.id, severity: rule.severity, checked: 1, failed: Number(rule.severity === 'warning'),
    })) };
  },
  async profileDataset() { return { rowCount: 1, columns: [{ name: 'id', type: 'BIGINT', missing: 0, distinct: 1 }] }; },
} satisfies CatalogCompute;

async function fixture(t: TestContext, overrides: CatalogCompute = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'data-governor-governance-'));
  const workspace = join(root, 'workspace');
  const source = join(root, 'source.parquet');
  const staging = join(workspace, '.opendata', 'staging', 'imports');
  const objects = join(workspace, 'data', 'objects');
  const catalog = new Catalog({ ...compute, ...overrides });
  t.after(async () => {
    await catalog.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await catalog.createWorkspace(workspace);
  await writeFile(source, envelope);
  const input = await catalog.importDataset({ workspacePath: workspace, sourcePath: source });
  const ref = { datasetId: input.datasetId, versionId: input.id };
  const definition: PipelineInput = {
    name: 'Normalize', input: ref, output: { kind: 'existing', datasetId: input.datasetId },
    sql: 'SELECT ? AS id FROM data', parameters: [1],
    contract: [{ id: 'present', kind: 'not-null', column: 'id', severity: 'error' }],
  };
  const pipeline = await catalog.registerPipeline(workspace, definition);
  const request = { pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'Operator', idempotencyKey: 'daily' };
  return { root, workspace, input, ref, definition, pipeline, request, catalog, staging, objects };
}

async function waitFor(catalog: Catalog, workspace: string, id: string, status: Run['status']) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const run = await catalog.getRun(workspace, id);
    if (run.status === status) return run;
    if (['succeeded', 'failed', 'cancelled', 'interrupted', 'conflicted'].includes(run.status)) {
      assert.equal(run.status, status, JSON.stringify(run));
    }
    await delay(5);
  }
  assert.fail(`Run did not reach ${status}`);
}

test('Runs pin definitions and target heads, and saved Queries still run against their exact version', async t => {
  const transformations: Pick<Parameters<NonNullable<CatalogCompute['transformDataset']>>[0], 'sql' | 'parameters'>[] = [];
  const queriedFiles: string[] = [];
  const { catalog, workspace, input, ref, pipeline, definition, request, staging, objects } = await fixture(t, {
    async transformDataset(args) {
      transformations.push({ sql: args.sql, parameters: args.parameters });
      await compute.transformDataset(args);
    },
    async runQuery(args) {
      queriedFiles.push(args.filePath);
      return { columns: [], rows: [], limit: args.limit, offset: args.offset, hasMore: false };
    },
  });
  const first = await catalog.startRun(workspace, request);
  assert.equal(first.status, 'running');
  const replay = await catalog.startRun(workspace, request);
  assert.equal(replay.id, first.id);
  await assert.rejects(catalog.startRun(workspace, { ...request, authorizedBy: 'Someone else' }), { status: 409 });

  const latest = await catalog.registerPipeline(workspace, { ...definition, id: pipeline.id, expectedRevision: 1, parameters: [2] });
  assert.equal(latest.revision, 2);
  assert.notEqual(latest.sha256, pipeline.sha256);
  await assert.rejects(catalog.registerPipeline(workspace, { ...definition, id: pipeline.id, expectedRevision: 1 }), { status: 409 });
  const second = await catalog.startRun(workspace, { ...request, revision: 2, idempotencyKey: 'later' });
  await Promise.all([waitFor(catalog, workspace, first.id, 'awaiting_approval'), waitFor(catalog, workspace, second.id, 'awaiting_approval')]);
  assert.deepEqual(transformations, [{ sql: pipeline.sql, parameters: [1] }, { sql: latest.sql, parameters: [2] }]);
  assert.deepEqual(await readdir(objects), [`${input.id}.parquet`]);

  const query = await catalog.saveQuery(workspace, { name: 'Analysis', sql: 'SELECT * FROM data', dataset: ref });
  const committed = await catalog.approveRun(workspace, first.id, 'Reviewer');
  assert.equal(committed.approvedBy, 'Reviewer');
  assert.equal(committed.output?.version, 2);
  assert.equal(committed.output?.datasetId, input.datasetId);
  assert.deepEqual(await catalog.approveRun(workspace, first.id, 'Reviewer'), committed);
  await assert.rejects(catalog.approveRun(workspace, second.id, 'Reviewer'), { status: 409, code: 'TARGET_VERSION_CONFLICT' });
  const conflicted = await catalog.getRun(workspace, second.id);
  assert.equal(conflicted.status, 'conflicted');
  assert.equal(conflicted.targetVersionId, input.id);
  assert.equal(conflicted.report?.passed, true);
  assert.equal((await readdir(staging)).length, 1);
  assert.equal((await readdir(objects)).length, 2);

  assert.ok(committed.output);
  const revised = await catalog.saveQuery(workspace, {
    id: query.id, expectedRevision: 1, name: query.name, sql: query.sql, parameters: query.parameters,
    dataset: { datasetId: input.datasetId, versionId: committed.output.id },
  });
  await assert.rejects(catalog.saveQuery(workspace, { name: query.name, sql: query.sql, dataset: ref, id: query.id, expectedRevision: 1 }), { status: 409 });
  assert.deepEqual(await catalog.getSavedQuery(workspace, query.id), revised);
  assert.deepEqual(await catalog.getSavedQuery(workspace, query.id, 1), query);
  await catalog.runSavedQuery(workspace, query.id, 1);
  await catalog.runSavedQuery(workspace, query.id);
  assert.deepEqual(queriedFiles, [join(objects, `${input.id}.parquet`), join(objects, `${committed.output.id}.parquet`)]);
  await assert.rejects(catalog.getAssetExportSource(workspace, query.id, 1), { code: 'ASSET_OUTPUT_NOT_VERIFIED' });
  assert.equal((await catalog.getAssetExportSource(workspace, query.id, 2)).lineage.revision, 1);
});

test('error-level report blocks publication and cancellation interrupts compute while holding the workspace lock', async t => {
  let releaseTransform: () => void = () => {};
  let onTransform: () => void = () => {};
  const entered = new Promise<void>(resolve => { onTransform = resolve; });
  let onAbort: () => void = () => {};
  const stopped = new Promise<void>(resolve => { onAbort = resolve; });
  const { catalog, workspace, input, staging, objects, definition, request } = await fixture(t, {
    async transformDataset(args) {
      await compute.transformDataset(args);
      if (args.sql !== 'SELECT 2') return;
      await new Promise<void>(resolve => {
        releaseTransform = resolve;
        args.signal?.addEventListener('abort', onAbort, { once: true });
        onTransform();
      });
    },
    async verifyDataset({ contract }) {
      return { rowCount: 1, passed: false, results: contract.map(rule => ({ ruleId: rule.id, severity: rule.severity, checked: 1, failed: 1 })) };
    },
  });
  const run = await catalog.startRun(workspace, request);
  const failed = await waitFor(catalog, workspace, run.id, 'failed');
  assert.equal(failed.report?.results[0].failed, 1);
  await assert.rejects(catalog.approveRun(workspace, run.id, 'Reviewer'), { status: 409 });

  const second = await catalog.registerPipeline(workspace, { ...definition, sql: 'SELECT 2' });
  const active = await catalog.startRun(workspace, { ...request, pipelineId: second.id, idempotencyKey: 'cancelled' });
  await entered;
  const contender = new Catalog();
  try {
    const cancelled = await catalog.cancelRun(workspace, active.id);
    assert.equal(cancelled.status, 'cancelled');
    await stopped;
    void catalog.close();
    await assert.rejects(contender.createWorkspace(workspace), { code: 'WORKSPACE_LOCKED' });
  } finally {
    releaseTransform();
    await catalog.close();
    await contender.close();
  }
  assert.deepEqual(await readdir(staging), []);
  assert.deepEqual(await readdir(objects), [`${input.id}.parquet`]);
});

test('a failed publication transaction removes its object link and lets approval retry', async t => {
  const { catalog, workspace, request, staging, objects, input } = await fixture(t);
  const run = await catalog.startRun(workspace, request);
  const pending = await waitFor(catalog, workspace, run.id, 'awaiting_approval');
  const [candidate] = await readdir(staging);
  const db = new DatabaseSync(join(workspace, '.opendata', 'catalog.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_publication BEFORE UPDATE OF output_version_id ON runs
             BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`);
    await assert.rejects(catalog.approveRun(workspace, run.id, 'Reviewer'), { code: 'CATALOG_ERROR' });
    assert.deepEqual(await catalog.getRun(workspace, run.id), pending);
    assert.deepEqual(await readdir(staging), [candidate]);
    assert.deepEqual(await readdir(objects), [`${input.id}.parquet`]);
    db.exec('DROP TRIGGER fail_publication');
  } finally {
    db.close();
  }
  const committed = await catalog.approveRun(workspace, run.id, 'Reviewer');
  assert.equal(committed.status, 'succeeded');
  assert.equal(committed.output?.version, 2);
});

test('restart interrupts abandoned execution and rolls back an uncommitted link while retaining its candidate', async t => {
  const { catalog, workspace, request, staging, objects, input } = await fixture(t);
  const run = await catalog.startRun(workspace, request);
  const pending = await waitFor(catalog, workspace, run.id, 'awaiting_approval');
  await catalog.close();

  const [candidate] = await readdir(staging);
  await link(join(staging, candidate), join(objects, candidate));
  const abandoned = { ...pending, id: randomUUID(), status: 'validating', report: undefined };
  const abandonedCandidate = randomUUID();
  await writeFile(join(staging, `${abandonedCandidate}.parquet`), envelope);
  const db = new DatabaseSync(join(workspace, '.opendata', 'catalog.sqlite'));
  try {
    db.prepare(`INSERT INTO runs (id, pipeline_id, revision, idempotency_key, snapshot, candidate_id) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(abandoned.id, abandoned.pipelineId, abandoned.revision, 'abandoned', JSON.stringify(abandoned), abandonedCandidate);
  } finally {
    db.close();
  }

  const reopened = new Catalog();
  try {
    assert.equal((await reopened.getRun(workspace, abandoned.id)).status, 'interrupted');
    assert.deepEqual(await reopened.getRun(workspace, run.id), pending);
    assert.deepEqual(await readdir(staging), [candidate]);
    assert.deepEqual(await readdir(objects), [`${input.id}.parquet`]);
    const committed = await reopened.approveRun(workspace, run.id, 'Reviewer');
    assert.ok(committed.output);
    const resolved = await reopened.resolveDatasetVersion(workspace, committed.output.datasetId, committed.output.id);
    assert.deepEqual(await readFile(resolved.filePath), envelope);
    assert.deepEqual(await readdir(staging), []);
  } finally {
    await reopened.close();
  }
});

test('a verified derived version can be imported atomically, replayed and read without the original package', async t => {
  const { root, catalog, workspace, request, input, definition } = await fixture(t);
  const derived = await catalog.registerPipeline(workspace, { ...definition, output: { kind: 'new', name: 'Daily' },
    contract: [{ id: 'present', kind: 'not-null', column: 'id', severity: 'warning' }],
  });
  const run = await catalog.startRun(workspace, { ...request, pipelineId: derived.id });
  assert.equal(run.targetVersionId, null);
  assert.notEqual(run.targetDatasetId, input.datasetId);
  await waitFor(catalog, workspace, run.id, 'awaiting_approval');
  const committed = await catalog.approveRun(workspace, run.id, 'Reviewer');
  assert.ok(committed.output);
  assert.equal(committed.output.name, 'Daily');
  assert.equal(committed.output.version, 1);

  const query = await catalog.saveQuery(workspace, { name: 'Daily query', sql: 'SELECT * FROM data',
    dataset: { datasetId: committed.output.datasetId, versionId: committed.output.id },
  });
  const { version: { sourcePath, ...data }, filePath, schema, lineage, contract, report } = await catalog.getAssetExportSource(workspace, query.id, 1);
  assert.equal(sourcePath, `run:${run.id}`);
  assert.deepEqual(schema, [{ name: 'id', type: 'BIGINT' }]);
  assert.equal(report.results[0].failed, 1);
  const manifest: AssetManifest = {
    schemaVersion: 1, id: randomUUID(), createdAt: new Date().toISOString(), approvedBy: 'Reviewer',
    data: { ...data, file: 'data.parquet' }, schema, lineage, contract, report, query,
    rights: { source: 'Sample', license: 'CC0', redistribution: 'allowed' },
  };
  const manifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const receiver = join(root, 'receiver');
  await catalog.createWorkspace(receiver);
  const packagePath = join(root, 'package.parquet');
  const otherData = Buffer.from(envelope);
  otherData[4] = 1;
  await writeFile(packagePath, otherData);
  const incoming = { manifest, manifestSha256, filePath: packagePath };
  await assert.rejects(catalog.importAssetVersion(receiver, incoming), { code: 'ASSET_DIGEST_MISMATCH' });
  await assert.rejects(catalog.getImportedAsset(receiver, manifest.id), { status: 404 });
  await copyFile(filePath, packagePath);
  const [imported, replay] = await Promise.all([catalog.importAssetVersion(receiver, incoming), catalog.importAssetVersion(receiver, incoming)]);
  assert.deepEqual(replay, imported);
  assert.notEqual(imported.version.id, data.id);
  assert.notEqual(imported.query.id, query.id);
  assert.equal(imported.assetId, manifest.id);
  assert.deepEqual(imported.query.dataset, { datasetId: imported.version.datasetId, versionId: imported.version.id });
  await assert.rejects(catalog.importAssetVersion(receiver, { ...incoming, manifestSha256: 'a'.repeat(64) }), { status: 409 });
  await unlink(packagePath);
  await catalog.close();

  const reopened = new Catalog();
  try {
    assert.deepEqual(await reopened.getImportedAsset(receiver, manifest.id), { manifest, local: imported });
    const resolved = await reopened.resolveDatasetVersion(receiver, imported.version.datasetId, imported.version.id);
    assert.deepEqual(await readFile(resolved.filePath), envelope);
  } finally {
    await reopened.close();
  }
});
