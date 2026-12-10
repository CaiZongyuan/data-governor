import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import type { Run } from '@data-governor/protocol';

const sample = JSON.parse(await readFile(new URL('./source-lock.json', import.meta.url), 'utf8'));
const sourcePath = fileURLToPath(new URL(`./data/${sample.fileName}`, import.meta.url));
const temp = resolve(tmpdir());
const workspacePath = await mkdtemp(join(temp, 'data-governor-nyc-p2-'));
const engines = { profileDataset, runQuery, transformDataset, verifyDataset };
let catalog = new Catalog(engines);

async function waitForResult(id: string): Promise<Run> {
  const deadline = performance.now() + 90_000;
  do {
    const run = await catalog.getRun(workspacePath, id);
    if (run.status !== 'running' && run.status !== 'validating') return run;
    await delay(50);
  } while (performance.now() < deadline);
  await catalog.cancelRun(workspacePath, id);
  throw new Error(`Run ${id} exceeded the verification deadline`);
}

try {
  await catalog.createWorkspace(workspacePath);
  const raw = await catalog.importDataset({ workspacePath, sourcePath, name: 'NYC TLC January 2024' });
  assert.equal(raw.sha256, sample.sha256);
  assert.equal(raw.bytes, sample.bytes);
  const input = { datasetId: raw.datasetId, versionId: raw.id };
  const filter = `WHERE tpep_pickup_datetime >= TIMESTAMP '2024-01-01 00:00:00'
    AND tpep_pickup_datetime < TIMESTAMP '2024-02-01 00:00:00'
    AND trip_distance >= 0`;

  const pipeline = await catalog.registerPipeline(workspacePath, {
    name: 'January trips with recorded nonnegative distance', input,
    output: { kind: 'new', name: 'January trips for the sample analysis' },
    sql: `SELECT VendorID AS vendor_id, tpep_pickup_datetime AS pickup_at, trip_distance AS distance_mi FROM data ${filter}`,
    contract: [
      { id: 'pickup-recorded', kind: 'not-null', column: 'pickup_at', severity: 'error' },
      { id: 'distance-recorded', kind: 'not-null', column: 'distance_mi', severity: 'error' },
    ],
  });
  const started = await catalog.startRun(workspacePath, {
    pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'local verification operator', idempotencyKey: 'nyc-p2',
  });
  const candidate = await waitForResult(started.id);
  assert.equal(candidate.status, 'awaiting_approval', JSON.stringify(candidate.error));
  const committed = await catalog.approveRun(workspacePath, started.id, 'local verification reviewer');
  assert.equal(committed.status, 'succeeded');
  assert.ok(committed.output);
  assert.notEqual(committed.output.datasetId, raw.datasetId);
  const query = await catalog.saveQuery(workspacePath, {
    name: 'January governed row count', dataset: { datasetId: committed.output.datasetId, versionId: committed.output.id },
    sql: 'SELECT count(*)::VARCHAR AS trips FROM data',
  });

  const imported = await catalog.resolveDatasetVersion(workspacePath, input.datasetId, input.versionId);
  const baseline = await runQuery({ filePath: imported.filePath, sql: `SELECT count(*)::VARCHAR AS trips FROM data ${filter}`, parameters: [], limit: 1, offset: 0 });
  catalog.close();
  catalog = new Catalog(engines);
  const persisted = await catalog.getSavedQuery(workspacePath, query.id, query.revision);
  const governed = await catalog.resolveDatasetVersion(workspacePath, persisted.dataset.datasetId, persisted.dataset.versionId);
  const result = await runQuery({ filePath: governed.filePath, sql: persisted.sql, parameters: persisted.parameters, limit: 1, offset: 0 });
  assert.deepEqual(result, baseline);
  assert.equal(Number(result.rows[0]?.[0]), candidate.report?.rowCount);
  console.log(JSON.stringify({ rawRows: sample.rows, governedRows: candidate.report?.rowCount, quality: candidate.report, matchesOriginalQuery: true, reopenedQuery: persisted.revision }, null, 2));
} finally {
  catalog.close();
  assert.equal(dirname(workspacePath), temp);
  await rm(workspacePath, { force: true, recursive: true, maxRetries: 3 });
}
