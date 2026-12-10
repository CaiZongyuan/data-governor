import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AppError, datasetVersionSchema, workspaceSchema } from '@data-governor/protocol';
import { Catalog } from '@data-governor/core';

// A minimal envelope for tests that exercise storage without decoding Parquet metadata.
const envelope = Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x01, 0x00, 0x00, 0x00, 0x50, 0x41, 0x52, 0x31]);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'data-governor-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const workspacePath = join(root, 'workspace');
  const sourcePath = join(root, 'taxi.parquet');
  await writeFile(sourcePath, envelope);
  return {
    workspacePath,
    sourcePath,
    catalogPath: join(workspacePath, '.opendata', 'catalog.sqlite'),
    staging: join(workspacePath, '.opendata', 'staging', 'imports'),
    objects: join(workspacePath, 'data', 'objects'),
  };
}

function hasError(code: string, status: number, retryable = false) {
  return (error: unknown) =>
    error instanceof AppError && error.code === code && error.status === status && error.retryable === retryable;
}

test('initial imports register distinct version 1 records and survive reopen independently of their source', async t => {
  const { workspacePath, sourcePath, staging } = await fixture(t);
  const catalog = new Catalog();
  const reopened = new Catalog();
  try {
    const [workspace, sameWorkspace] = await Promise.all([
      catalog.createWorkspace(workspacePath),
      catalog.createWorkspace(workspacePath),
    ]);
    assert.deepEqual(sameWorkspace, workspaceSchema.parse(workspace));
    const [version, second] = await Promise.all([
      catalog.importDataset({ workspacePath, sourcePath }),
      catalog.importDataset({ workspacePath, sourcePath, name: ' Other source ' }),
    ]);
    assert.deepEqual(datasetVersionSchema.parse(version), version);
    assert.equal(version.workspaceId, workspace.id);
    assert.equal(version.name, 'taxi');
    assert.equal(version.version, 1);
    assert.equal(second.version, 1);
    assert.equal(second.name, 'Other source');
    assert.notEqual(second.datasetId, version.datasetId);
    assert.notEqual(second.id, version.id);
    assert.equal(version.sha256, createHash('sha256').update(envelope).digest('hex'));
    assert.equal(version.bytes, envelope.length);
    assert.deepEqual(await readdir(staging), []);

    catalog.close();
    await unlink(sourcePath);
    assert.deepEqual(await reopened.createWorkspace(workspacePath), workspace);
    const resolved = await reopened.resolveDatasetVersion(workspacePath, version.datasetId, version.id);
    assert.deepEqual(resolved.version, version);
    assert.deepEqual(await readFile(resolved.filePath), envelope);
    await assert.rejects(reopened.resolveDatasetVersion(workspacePath, second.datasetId, version.id),
      hasError('DATASET_VERSION_NOT_FOUND', 404));
    await unlink(resolved.filePath);
    await assert.rejects(reopened.resolveDatasetVersion(workspacePath, version.datasetId, version.id),
      hasError('MANAGED_FILE_UNAVAILABLE', 500));
  } finally {
    catalog.close();
    reopened.close();
  }
});

test('invalid input and failed metadata commits leave no staged files, published objects, or version records', async t => {
  const { workspacePath, sourcePath, catalogPath, staging, objects } = await fixture(t);
  const catalog = new Catalog();
  try {
    await assert.rejects(catalog.importDataset({ workspacePath, sourcePath }), hasError('WORKSPACE_NOT_FOUND', 404));
    await catalog.createWorkspace(workspacePath);
    await assert.rejects(catalog.importDataset({ workspacePath, sourcePath: `${sourcePath}.missing` }),
      hasError('SOURCE_NOT_FOUND', 404));
    await writeFile(sourcePath, Buffer.concat([envelope.subarray(0, 5), Buffer.alloc(4, 0xff), envelope.subarray(9)]));
    await assert.rejects(catalog.importDataset({ workspacePath, sourcePath }), hasError('INVALID_PARQUET', 422));

    await writeFile(sourcePath, envelope);
    const db = new DatabaseSync(catalogPath);
    try {
      db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON dataset_versions
               BEGIN SELECT RAISE(ABORT, 'test commit failure'); END`);
      await assert.rejects(catalog.importDataset({ workspacePath, sourcePath }), hasError('CATALOG_ERROR', 500));
      for (const table of ['sources', 'resources', 'dataset_versions', 'import_intents']) {
        assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.total, 0);
      }
    } finally {
      db.close();
    }
    assert.deepEqual(await readdir(staging), []);
    assert.deepEqual(await readdir(objects), []);
  } finally {
    catalog.close();
  }
});

test('restart settles interrupted imports without removing a committed or unrelated object', async t => {
  const { workspacePath, sourcePath, catalogPath, staging, objects } = await fixture(t);
  const catalog = new Catalog();
  const reopened = new Catalog();
  try {
    await catalog.createWorkspace(workspacePath);
    const committed = await catalog.importDataset({ workspacePath, sourcePath });
    catalog.close();

    const failed = randomUUID();
    const collision = randomUUID();
    const db = new DatabaseSync(catalogPath);
    try {
      const insert = db.prepare('INSERT INTO import_intents (version_id) VALUES (?)');
      for (const id of [committed.id, failed, collision]) insert.run(id);
      await link(join(objects, `${committed.id}.parquet`), join(staging, `${committed.id}.parquet`));
      await writeFile(join(staging, `${failed}.parquet`), envelope);
      await link(join(staging, `${failed}.parquet`), join(objects, `${failed}.parquet`));
      await writeFile(join(staging, `${collision}.parquet`), envelope);
      await writeFile(join(objects, `${collision}.parquet`), 'unrelated');

      const resolved = await reopened.resolveDatasetVersion(workspacePath, committed.datasetId, committed.id);
      assert.deepEqual(resolved.version, committed);
      assert.deepEqual(await readFile(resolved.filePath), envelope);
      assert.deepEqual(await readdir(staging), []);
      assert.deepEqual((await readdir(objects)).sort(), [`${committed.id}.parquet`, `${collision}.parquet`].sort());
      assert.equal(await readFile(join(objects, `${collision}.parquet`), 'utf8'), 'unrelated');
      assert.equal(db.prepare('SELECT COUNT(*) AS total FROM import_intents').get()?.total, 0);
    } finally {
      db.close();
    }
  } finally {
    catalog.close();
    reopened.close();
  }
});

test('the governance migration backs up a P1 catalog and preserves its exact Dataset Versions', async t => {
  const { workspacePath, sourcePath, catalogPath } = await fixture(t);
  const catalog = new Catalog();
  const reopened = new Catalog();
  try {
    await catalog.createWorkspace(workspacePath);
    const version = await catalog.importDataset({ workspacePath, sourcePath });
    await catalog.close();

    const legacy = new DatabaseSync(catalogPath);
    try {
      // Return the fixture to the original schema with its existing imports intact.
      legacy.exec(`
        DROP TABLE s3_approval_intents;
        DROP TABLE s3_backings;
        DROP TABLE remote_source_imports;
        DROP TABLE registered_remote_sources;
        DROP TABLE ducklake_approval_intent;
        DROP TABLE ducklake_backings;
        DROP INDEX dashboard_workspace;
        DROP TABLE feedback;
        DROP TABLE pi_sessions;
        DROP TABLE asset_releases;
        DROP TABLE asset_imports;
        DROP TABLE runs;
        DROP TABLE resource_revisions;
        PRAGMA user_version = 1;
      `);
    } finally {
      legacy.close();
    }

    const resolved = await reopened.resolveDatasetVersion(workspacePath, version.datasetId, version.id);
    assert.deepEqual(resolved.version, version);
    assert.deepEqual(await readFile(resolved.filePath), envelope);
    const backup = new DatabaseSync(`${catalogPath}.v1.bak`, { readOnly: true });
    try {
      assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 1);
      assert.equal(backup.prepare('SELECT id FROM dataset_versions').get()?.id, version.id);
    } finally {
      backup.close();
    }
  } finally {
    await catalog.close();
    await reopened.close();
  }
});

test('a competing process cannot open the workspace for writing until its owner exits', { timeout: 10_000 }, async t => {
  const { workspacePath } = await fixture(t);
  const owner = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { Catalog } from ${JSON.stringify(import.meta.resolve('@data-governor/core'))};
    const catalog = new Catalog();
    const workspace = await catalog.createWorkspace(process.argv[1]);
    process.send(workspace);
    setInterval(() => {}, 1000);
  `, workspacePath], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(owner, 'exit');
  const contender = new Catalog();
  try {
    const [workspace] = await Promise.race([
      once(owner, 'message', { signal: t.signal }),
      exited.then(([code]) => { throw new Error(`Writer exited before opening the workspace (${code})`); }),
    ]);
    await assert.rejects(contender.createWorkspace(workspacePath), hasError('WORKSPACE_LOCKED', 409, true));
    owner.kill('SIGKILL');
    await exited;
    assert.deepEqual(await contender.createWorkspace(workspacePath), workspace);
  } finally {
    owner.kill('SIGKILL');
    await exited;
    contender.close();
  }
});
