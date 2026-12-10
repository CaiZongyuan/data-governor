import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { datasetVersionSchema, queryInputSchema } from './index.ts';

test('a query always identifies a fixed version and has bounded default pagination', () => {
  const query = {
    workspacePath: 'D:/tmp/example',
    datasetId: randomUUID(),
    versionId: randomUUID(),
    sql: 'SELECT * FROM data',
  };
  assert.deepEqual(queryInputSchema.parse(query), { ...query, parameters: [], limit: 100, offset: 0 });
  assert.equal(queryInputSchema.safeParse({ ...query, versionId: undefined }).success, false);
  assert.equal(queryInputSchema.safeParse({ ...query, limit: 1001 }).success, false);
  assert.equal(queryInputSchema.safeParse({ ...query, offset: -1 }).success, false);
});

test('public versions validate fingerprint and exclude internal object paths', () => {
  const version = {
    workspaceId: randomUUID(),
    datasetId: randomUUID(),
    id: randomUUID(),
    name: 'Trips',
    version: 1,
    sourcePath: 'D:/tmp/source.parquet',
    sha256: 'a'.repeat(64),
    bytes: 25,
    createdAt: new Date().toISOString(),
  };
  assert.deepEqual(datasetVersionSchema.parse(version), version);
  assert.equal(datasetVersionSchema.safeParse({ ...version, sha256: 'abc' }).success, false);
  assert.equal(datasetVersionSchema.safeParse({ ...version, filePath: 'D:/tmp/internal.parquet' }).success, false);
});
