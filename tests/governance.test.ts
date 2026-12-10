import assert from 'node:assert/strict';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { exportAsset, importAsset, readAsset } from '@data-governor/asset';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { AppError } from '@data-governor/protocol';
import type { PipelineInput, Run } from '@data-governor/protocol';

const compute = { profileDataset, runQuery, transformDataset, verifyDataset };

async function waitForResult(catalog: Catalog, workspacePath: string, id: string): Promise<Run> {
  const deadline = performance.now() + 10_000;
  do {
    const run = await catalog.getRun(workspacePath, id);
    if (run.status !== 'running' && run.status !== 'validating') return run;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error(`Run ${id} did not finish`);
}

async function fixture(path: string): Promise<void> {
  const engine = await DuckDBInstance.create(':memory:');
  const session = await engine.connect();
  try {
    await session.run(`COPY (
      SELECT * FROM (VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, NULL)) AS sample(id, label)
    ) TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    session.closeSync();
    engine.closeSync();
  }
}

test('governance keeps failed and stale candidates private, and a recipient independently verifies an Asset', { timeout: 45_000 }, async () => {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-p2-'));
  const producer = join(root, 'producer');
  const receiver = join(root, 'receiver');
  const source = join(root, 'source.parquet');
  const directory = join(root, 'asset');
  let catalog = new Catalog(compute);
  try {
    await fixture(source);
    await catalog.createWorkspace(producer);
    await catalog.createWorkspace(receiver);
    const v1 = await catalog.importDataset({ workspacePath: producer, sourcePath: source, name: 'Example' });
    const ref = { datasetId: v1.datasetId, versionId: v1.id };
    const input: PipelineInput = {
      name: 'Normalize', input: ref, output: { kind: 'existing', datasetId: v1.datasetId },
      sql: 'SELECT * FROM data',
      contract: [{ id: 'label-required', kind: 'not-null', column: 'label', severity: 'error' }],
    };
    const r1 = await catalog.registerPipeline(producer, input);
    const r2 = await catalog.registerPipeline(producer, {
      ...input, id: r1.id, expectedRevision: r1.revision, sql: 'SELECT * FROM data WHERE label IS NOT NULL',
    });

    const failed = await catalog.startRun(producer, { pipelineId: r1.id, revision: r1.revision, authorizedBy: 'operator', idempotencyKey: 'failed' });
    const rejected = await waitForResult(catalog, producer, failed.id);
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.report?.results[0]?.failed, 1);
    await assert.rejects(() => catalog.approveRun(producer, failed.id, 'reviewer'), AppError);

    const request = { pipelineId: r2.id, revision: r2.revision, authorizedBy: 'operator', idempotencyKey: 'positive' };
    const attempt = await catalog.startRun(producer, request);
    assert.equal((await catalog.startRun(producer, request)).id, attempt.id);
    const stale = await catalog.startRun(producer, { ...request, idempotencyKey: 'stale' });
    assert.equal((await waitForResult(catalog, producer, attempt.id)).status, 'awaiting_approval');
    assert.equal((await waitForResult(catalog, producer, stale.id)).status, 'awaiting_approval');
    const committed = await catalog.approveRun(producer, attempt.id, 'reviewer');
    assert.equal(committed.status, 'succeeded');
    assert.ok(committed.output);
    assert.equal(committed.output.version, 2);
    assert.equal(committed.output.datasetId, v1.datasetId);
    assert.equal((await catalog.approveRun(producer, attempt.id, 'reviewer')).output?.id, committed.output.id);
    await assert.rejects(() => catalog.approveRun(producer, stale.id, 'reviewer'), (error: unknown) => error instanceof AppError && error.status === 409);
    assert.equal((await catalog.getRun(producer, stale.id)).status, 'conflicted');

    const raw = await catalog.resolveDatasetVersion(producer, ref.datasetId, ref.versionId);
    assert.equal((await profileDataset(raw.filePath)).rowCount, 4);
    const query = await catalog.saveQuery(producer, {
      name: 'Fixed query', dataset: { datasetId: committed.output.datasetId, versionId: committed.output.id },
      sql: 'SELECT label FROM data WHERE id >= ? ORDER BY id', parameters: [2],
    });
    const manifest = await exportAsset(catalog, {
      workspacePath: producer, directory, queryId: query.id, revision: query.revision, approvedBy: 'publisher',
      rights: { source: 'Original synthetic fixture for this test', license: 'CC0-1.0', redistribution: 'allowed' },
    });
    assert.equal(manifest.data.id, committed.output.id);
    assert.equal(manifest.report.passed, true);
    assert.equal(Object.hasOwn(manifest.data, 'sourcePath'), false);
    const local = await importAsset(catalog, { workspacePath: receiver, directory });
    assert.notEqual(local.version.id, manifest.data.id);
    assert.equal(local.query.dataset.versionId, local.version.id);

    catalog.close();
    catalog = new Catalog(compute);
    assert.deepEqual(await importAsset(catalog, { workspacePath: receiver, directory }), local);
    const packageData = await readAsset(directory);
    assert.deepEqual(packageData.manifest, manifest);

    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ ...manifest, approvedBy: 'different publisher' }));
    await assert.rejects(() => importAsset(catalog, { workspacePath: receiver, directory }), (error: unknown) => error instanceof AppError && error.status === 409);
    await unlink(packageData.filePath);
    await unlink(join(directory, 'manifest.json'));

    const receipt = await catalog.getImportedAsset(receiver, local.assetId);
    assert.deepEqual(receipt, { manifest, local });
    const importedQuery = await catalog.getSavedQuery(receiver, receipt.local.query.id, receipt.local.query.revision);
    assert.equal(importedQuery.dataset.versionId, local.version.id);
    const importedFile = await catalog.resolveDatasetVersion(receiver, importedQuery.dataset.datasetId, importedQuery.dataset.versionId);
    const check = await verifyDataset({ filePath: importedFile.filePath, contract: receipt.manifest.contract });
    assert.deepEqual(check, manifest.report);
    const result = await runQuery({ filePath: importedFile.filePath, sql: importedQuery.sql, parameters: importedQuery.parameters, limit: 10, offset: 0 });
    assert.deepEqual(result.rows, [['b'], ['c']]);
  } finally {
    catalog.close();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
