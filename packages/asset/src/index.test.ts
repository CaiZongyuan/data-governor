import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AppError } from '@data-governor/protocol';
import type { AssetExportSource, ImportedAsset } from '@data-governor/protocol';
import { exportAsset, importAsset, readAsset } from './index.ts';
import type { AssetCatalog } from './index.ts';

const createdAt = '2026-12-10T00:00:00.000Z';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasError(code: string, status = 422) {
  return (error: unknown) => error instanceof AppError && error.code === code && error.status === status;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'data-governor-asset-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  // Fixed bytes spanning several stream chunks. These tests exercise package IO.
  const data = Buffer.alloc(256 * 1024, 'asset file contents');
  const filePath = join(root, 'managed.parquet');
  await writeFile(filePath, data);
  const version = {
    workspaceId: randomUUID(), datasetId: randomUUID(), id: randomUUID(), version: 2,
    sourcePath: join(root, 'original.parquet'), name: 'Delivered data', sha256: sha256(data),
    bytes: data.length, createdAt,
  };
  const source: AssetExportSource = {
    version,
    filePath,
    schema: [{ name: 'value', type: 'INTEGER' }],
    lineage: {
      runId: randomUUID(), pipelineId: randomUUID(), revision: 1,
      input: { datasetId: randomUUID(), versionId: randomUUID() },
    },
    contract: [{ kind: 'not-null', id: 'present', column: 'value', severity: 'error' }],
    report: { rowCount: 1, passed: true, results: [{ ruleId: 'present', severity: 'error', checked: 1, failed: 0 }] },
    query: {
      id: randomUUID(), revision: 3, name: 'Summarize', dataset: { datasetId: version.datasetId, versionId: version.id },
      sql: 'SELECT sum(value) FROM input WHERE value >= ?', parameters: [1],
    },
  };
  const input: Parameters<typeof exportAsset>[1] = {
    workspacePath: join(root, 'workspace'), queryId: source.query.id, revision: source.query.revision,
    directory: join(root, 'delivery'), approvedBy: 'Reviewer',
    rights: { source: 'Public sample', license: 'CC-BY-4.0', redistribution: 'allowed' },
  };
  const catalog: AssetCatalog = {
    async getAssetExportSource(...args) {
      assert.deepEqual(args, [input.workspacePath, input.queryId, input.revision]);
      return source;
    },
    async importAssetVersion() {
      assert.fail('Unexpected Catalog import');
    },
  };
  return { catalog, data, input, root, source };
}

test('exports portable evidence, independently reads it, and delegates verified import', async t => {
  const { catalog, data, input, root, source } = await fixture(t);
  const manifest = await exportAsset(catalog, input);
  await unlink(source.filePath);

  assert.deepEqual((await readdir(input.directory)).sort(), ['data.parquet', 'manifest.json']);
  const filePath = join(input.directory, 'data.parquet');
  const raw = await readFile(join(input.directory, 'manifest.json'));
  assert.deepEqual(JSON.parse(raw.toString('utf8')), manifest);
  assert.deepEqual(await readFile(filePath), data);
  assert.equal(raw.includes(Buffer.from('sourcePath')), false);
  assert.equal(manifest.approvedBy, input.approvedBy);
  assert.deepEqual(manifest.rights, input.rights);
  assert.deepEqual(manifest.query, source.query);
  assert.deepEqual(manifest.contract, source.contract);
  assert.deepEqual(manifest.report, source.report);
  assert.deepEqual(manifest.schema, source.schema);
  assert.deepEqual(manifest.lineage, source.lineage);

  const verified = await readAsset(input.directory);
  assert.deepEqual(verified, { manifest, manifestSha256: sha256(raw), filePath });
  const workspacePath = join(root, 'receiver');
  const version = { ...source.version, workspaceId: randomUUID(), datasetId: randomUUID(), id: randomUUID(), sourcePath: filePath };
  const imported: ImportedAsset = {
    assetId: manifest.id, version,
    query: { ...source.query, id: randomUUID(), dataset: { datasetId: version.datasetId, versionId: version.id } },
  };
  const importAssetVersion = t.mock.fn<AssetCatalog['importAssetVersion']>(async (...args) => {
    assert.deepEqual(args, [workspacePath, verified]);
    return imported;
  });
  assert.deepEqual(await importAsset({ importAssetVersion }, { workspacePath, directory: input.directory }), imported);
  assert.equal(importAssetVersion.mock.callCount(), 1);

  const reformatted = Buffer.from(`${JSON.stringify(manifest)}\r\n`);
  await writeFile(join(input.directory, 'manifest.json'), reformatted);
  assert.deepEqual(await readAsset(input.directory), { manifest, manifestSha256: sha256(reformatted), filePath });
});

test('rejects occupied destinations and lets exactly one concurrent export publish', async t => {
  const { catalog, data, input, root } = await fixture(t);
  await mkdir(input.directory);
  await assert.rejects(exportAsset(catalog, input), hasError('ASSET_DESTINATION_EXISTS', 409));
  assert.deepEqual(await readdir(input.directory), []);
  await rmdir(input.directory);

  const outcomes = await Promise.allSettled([exportAsset(catalog, input), exportAsset(catalog, input)]);
  const winner = outcomes.find(outcome => outcome.status === 'fulfilled');
  const loser = outcomes.find(outcome => outcome.status === 'rejected');
  assert.ok(winner);
  assert.ok(loser);
  assert.ok(hasError('ASSET_DESTINATION_EXISTS', 409)(loser.reason));
  assert.deepEqual((await readAsset(input.directory)).manifest, winner.value);
  assert.deepEqual(await readFile(join(input.directory, 'data.parquet')), data);
  assert.deepEqual((await readdir(root)).sort(), ['delivery', 'managed.parquet']);
});

test('rejects corrupt managed data and discards staged export files', async t => {
  const { catalog, data, input, root, source } = await fixture(t);
  data[0] ^= 0xff;
  await writeFile(source.filePath, data);
  await assert.rejects(exportAsset(catalog, input), hasError('ASSET_CONTENT_MISMATCH'));
  assert.deepEqual(await readdir(root), ['managed.parquet']);
});

test('requires explicit approval and redistribution rights before requesting the source', async t => {
  const { input } = await fixture(t);
  const catalog = { getAssetExportSource: async () => assert.fail('Unexpected Catalog lookup') };
  await assert.rejects(exportAsset(catalog, { ...input, approvedBy: ' ' }), hasError('INVALID_INPUT'));
  await assert.rejects(exportAsset(catalog, { ...input, rights: { ...input.rights, license: '' } }), hasError('INVALID_INPUT'));
});

test('rejects data byte count and same-size digest mismatches before calling the Catalog', async t => {
  const { catalog, data, input } = await fixture(t);
  await exportAsset(catalog, input);
  const path = join(input.directory, 'data.parquet');
  await truncate(path, data.length - 1);
  await assert.rejects(importAsset(catalog, input), hasError('ASSET_CONTENT_MISMATCH'));

  data[data.length - 1] ^= 0xff;
  await writeFile(path, data);
  await assert.rejects(importAsset(catalog, input), hasError('ASSET_CONTENT_MISMATCH'));
});

test('rejects malformed manifests, unsafe filenames, and mismatched saved Query references', async t => {
  const { catalog, input } = await fixture(t);
  const manifest = await exportAsset(catalog, input);
  const path = join(input.directory, 'manifest.json');
  for (const body of [
    '{',
    Buffer.from([0xff]),
    JSON.stringify({ ...manifest, data: { ...manifest.data, file: '../managed.parquet' } }),
    JSON.stringify({ ...manifest, data: { ...manifest.data, sourcePath: path } }),
    JSON.stringify({ ...manifest, query: { ...manifest.query, dataset: { ...manifest.query.dataset, versionId: randomUUID() } } }),
  ]) {
    await writeFile(path, body);
    await assert.rejects(importAsset(catalog, input), hasError('INVALID_ASSET_MANIFEST'));
  }
});

test('bounds the manifest on both import and export', async t => {
  const { catalog, input, root } = await fixture(t);
  const oversized = { ...input, rights: { ...input.rights, source: 'a'.repeat(8 * 1024 * 1024) } };
  await assert.rejects(exportAsset(catalog, oversized), hasError('ASSET_MANIFEST_TOO_LARGE'));
  assert.deepEqual(await readdir(root), ['managed.parquet']);

  await exportAsset(catalog, input);
  await truncate(join(input.directory, 'manifest.json'), 8 * 1024 * 1024 + 1);
  await assert.rejects(importAsset(catalog, input), hasError('ASSET_MANIFEST_TOO_LARGE'));
});

test('rejects missing files and directories substituted for either package file', async t => {
  const { catalog, input } = await fixture(t);
  await exportAsset(catalog, input);
  for (const filename of ['data.parquet', 'manifest.json']) {
    const path = join(input.directory, filename);
    const bytes = await readFile(path);
    await unlink(path);
    await assert.rejects(importAsset(catalog, input), hasError('INVALID_ASSET_PACKAGE'));
    await mkdir(path);
    await assert.rejects(importAsset(catalog, input), hasError('INVALID_ASSET_PACKAGE'));
    await rmdir(path);
    await writeFile(path, bytes);
  }
});

test('rejects symbolic links in place of the package directory', async t => {
  const { catalog, input, root } = await fixture(t);
  await exportAsset(catalog, input);
  const directory = join(root, 'package-link');
  await symlink(input.directory, directory, 'junction');
  await assert.rejects(importAsset(catalog, { ...input, directory }), hasError('INVALID_ASSET_PACKAGE'));
});

test('rejects symbolic links in place of either package file', async t => {
  const { catalog, input, root } = await fixture(t);
  await exportAsset(catalog, input);
  for (const filename of ['manifest.json', 'data.parquet']) {
    const path = join(input.directory, filename);
    const bytes = await readFile(path);
    const outside = join(root, filename);
    await writeFile(outside, bytes);
    await unlink(path);
    try {
      await symlink(outside, path, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      t.skip('Windows file symlinks require Developer Mode or elevated privileges.');
      return;
    }
    await assert.rejects(importAsset(catalog, input), hasError('INVALID_ASSET_PACKAGE'));
    await unlink(path);
    await writeFile(path, bytes);
  }
});
