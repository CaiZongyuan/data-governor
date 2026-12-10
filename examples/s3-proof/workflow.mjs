import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { s3, withFixture } from './fixture.mjs';
import { makeParquet } from './parquet.mjs';

const [repoArg, rustfs, mc, artifact] = process.argv.slice(2);
const repo = resolve(repoArg);
const extension = join(dirname(resolve(artifact)), 'httpfs.duckdb_extension');
const root = await mkdtemp(join(tmpdir(), 'p504-workflow-'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cliPath = join(repo, 'packages/cli/src/cli.ts');
const entry = join(repo, 'packages/daemon/src/main.ts');
const { routes } = await import(pathToFileURL(join(repo, 'packages/protocol/src/index.ts')));
const { sourceRoutes } = await import(pathToFileURL(join(repo, 'packages/protocol/src/sources.ts')));
const { studioRoutes } = await import(pathToFileURL(join(repo, 'packages/protocol/src/studio.ts')));
const pageSql = 'SELECT count(amount), sum(amount) FROM data WHERE id BETWEEN 130001 AND 132000';
const expectedPage = [['2000', '786017000']];

async function writeTinyParquet(path) {
  const db = await DuckDBInstance.create();
  const connection = await db.connect();
  try {
    await connection.run(`COPY (SELECT 1 AS id) TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT parquet)`);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
}

async function workflow(directory, fixture, versioned) {
  const client = s3(fixture);
  const bucket = fixture.bucket;
  const key = `${fixture.prefix}data.parquet`;
  const sourceBytes = await readFile(join(root, 'input.parquet'));
  const uploaded = await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: sourceBytes, IfNoneMatch: '*' }));
  const anonymous = await fetch(`${fixture.endpoint}/${bucket}/${key}`);
  assert.equal(anonymous.status, 403);
  await anonymous.body.cancel();

  const { endpoint, region, prefix, credentials } = fixture;
  const { accessKeyId, secretAccessKey } = credentials;
  const cleanOutput = text => {
    assert(!text.includes(accessKeyId) && !text.includes(secretAccessKey), 'Provider credentials escaped the Daemon');
  };
  const profile = { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey, managed: true, writeOnce: !versioned };
  const env = { ...process.env, DG_HOME: join(directory, 'home'), DG_HTTPFS_EXTENSION: extension,
    DG_S3_DATA: JSON.stringify(profile), DG_S3_MUTABLE: JSON.stringify({ ...profile, writeOnce: false }),
    DG_S3_WRONG: JSON.stringify({ ...profile, secretAccessKey: 'invalid-credentials' }) };
  delete env.DG_AGENT_TOKEN;
  const workspacePath = join(directory, 'workspace');
  const dbPath = join(workspacePath, '.opendata', 'catalog.sqlite');
  const objectPath = id => join(workspacePath, 'data', 'objects', `${id}.parquet`);
  const sqlFile = join(directory, 'query.sql');
  await writeFile(sqlFile, pageSql);

  let daemon;
  let exited;
  let logs = '';
  let origin;
  let operatorToken;
  let cookie;
  async function start() {
    daemon = spawn(process.execPath, [entry], { cwd: repo, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { logs += chunk; });
    exited = once(daemon, 'exit');
    for (let i = 0; i < 100; i++) {
      const ready = await readFile(join(env.DG_HOME, 'runtime', 'daemon.json'), 'utf8').catch(() => '');
      if (ready) {
        const record = JSON.parse(ready);
        origin = `http://127.0.0.1:${record.port}`;
        operatorToken = record.token;
        const launch = await post(studioRoutes.launch, {}, 200, 'operator');
        const { hash } = new URL(launch.url);
        const response = await fetch(origin + studioRoutes.session, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
          body: JSON.stringify({ ticket: new URLSearchParams(hash.slice(1)).get('ticket') }) });
        assert.equal(response.status, 204);
        cookie = response.headers.get('Set-Cookie').split(';')[0];
        return;
      }
      assert.equal(daemon.exitCode, null, 'Daemon exited during startup');
      await setTimeout(50);
    }
    throw new Error('Daemon startup timed out');
  }
  async function stop() {
    if (!daemon) return;
    await fetch(origin + routes.stop, { method: 'POST', headers: { Authorization: `Bearer ${operatorToken}` } }).catch(() => daemon.kill());
    await exited;
    cleanOutput(logs);
    daemon = undefined;
  }
  async function post(path, data, status = 200, role = 'studio') {
    const headers = { 'Content-Type': 'application/json', Origin: origin };
    if (role === 'studio') headers.Cookie = cookie;
    else headers.Authorization = `Bearer ${role === 'operator' ? operatorToken : role}`;
    const response = await fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(data) });
    const text = await response.text();
    cleanOutput(text);
    assert.equal(response.status, status, `${path} ${text}`);
    return JSON.parse(text);
  }
  async function cli(args, errorCode) {
    try {
      const result = await promisify(execFile)(process.execPath, [cliPath, ...args, '--workspace', workspacePath, '--json'], { env, cwd: repo });
      cleanOutput(result.stdout + result.stderr);
      assert.equal(errorCode, undefined, 'CLI unexpectedly succeeded');
      return JSON.parse(result.stdout);
    } catch (error) {
      if (!errorCode || !error.stderr) throw error;
      cleanOutput(error.stdout + error.stderr);
      assert.equal(JSON.parse(error.stderr.trim().split(/\r?\n/).at(-1)).code, errorCode);
    }
  }
  const ref = version => ({ datasetId: version.datasetId, versionId: version.id });
  const query = (version, sql = pageSql, status = 200, role) => post(routes.executeQuery, { workspacePath, ...ref(version), sql }, status, role);
  const register = (profile, key = `${prefix}data.parquet`) => cli(['source', 'register-s3', profile, '--key', key, '--name', profile]);
  const contents = () => post(studioRoutes.contents, { workspacePath });

  try {
    await start();
    await post(routes.createWorkspace, { path: workspacePath }, 201, 'operator');
    const source = await register('DATA');
    if (versioned) assert.ok(uploaded.VersionId && uploaded.VersionId !== 'null');
    await cli(['source', 'register-s3', 'WRONG', '--key', key, '--name', 'Wrong'], 'S3_ACCESS_DENIED');
    await cli(['source', 'register-s3', 'DATA', '--key', 'outside/data.parquet', '--name', 'Outside'], 'S3_KEY_OUTSIDE_PROFILE');
    await cli(['source', 'register-s3', 'DATA', '--key', `${prefix}missing.parquet`, '--name', 'Missing'], 'S3_OBJECT_NOT_FOUND');
    const invalidKey = `${prefix}invalid.parquet`;
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: invalidKey, Body: 'invalid Parquet fixture', IfNoneMatch: '*' }));
    const invalid = await register('DATA', invalidKey);
    await cli(['source', 'import', invalid.id], 'INVALID_SOURCE_PARQUET');
    assert.equal((await contents()).datasets.length, 0);
    if (!versioned) {
      const mutable = await register('MUTABLE');
      await cli(['source', 'import', mutable.id, '--pin'], 'S3_IMMUTABLE_IDENTITY_REQUIRED');
    }
    const preview = await cli(['source', 'preview', source.id, '--limit', '2']);
    assert.equal(preview.rows.length, 2);
    assert.equal(preview.hasMore, true);
    const copy = await post(sourceRoutes.import, { workspacePath, sourceId: source.id }, 201);
    const pinned = await cli(['source', 'import', source.id, '--pin']);
    assert.equal(copy.sha256, hash(sourceBytes));
    assert.equal(pinned.sha256, copy.sha256);
    assert.equal(pinned.backing.immutable, versioned ? 'version' : 'write-once');
    await assert.rejects(stat(objectPath(pinned.id)), { code: 'ENOENT' });
    if (versioned) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: await readFile(join(root, 'different.parquet')) }));
      const historical = await cli(['source', 'register-s3', 'DATA', '--key', key, '--object-version', uploaded.VersionId, '--name', 'History']);
      assert.equal(historical.objectVersion, uploaded.VersionId);
      assert.equal((await cli(['source', 'preview', historical.id, '--limit', '2'])).rows.length, 2);
    }
    const result = await cli(['query', 'run', '--dataset', `${pinned.datasetId}@${pinned.id}`, '--file', sqlFile]);
    assert.deepEqual(result.rows, expectedPage);
    if (!versioned) await assert.rejects(stat(objectPath(pinned.id)), { code: 'ENOENT' });
    const { token: agent } = await post(studioRoutes.agentToken, { workspacePath }, 200, 'operator');
    await post(sourceRoutes.preview, { workspacePath, sourceId: source.id }, 403, agent);
    assert.deepEqual((await query(pinned, 'SELECT * FROM duckdb_secrets()', 200, agent)).rows, []);
    assert.deepEqual((await query(pinned, pageSql, 200, agent)).rows, expectedPage);

    const pipeline = await post(studioRoutes.registerPipeline, { workspacePath, name: 'Test S3', input: ref(copy),
      output: { kind: 'new', name: 'Managed S3', storage: 's3', s3Profile: 'DATA' },
      sql: 'SELECT * FROM data', contract: [{ id: 'ids', kind: 'not-null', column: 'id', severity: 'error' }] }, 201);
    async function stage(idempotencyKey) {
      const run = await post(studioRoutes.startRun, { workspacePath, pipelineId: pipeline.id, revision: pipeline.revision,
        idempotencyKey, authorizedBy: 'fixture' }, 202);
      for (let i = 0; i < 150; i++) {
        const state = await post(studioRoutes.getRun, { workspacePath, runId: run.id });
        if (state.status === 'awaiting_approval') return state;
        assert(['running', 'validating'].includes(state.status), JSON.stringify(state));
        await setTimeout(50);
      }
      throw new Error('Run did not reach approval');
    }
    const run = await stage('managed-retry');
    const approval = { workspacePath, runId: run.id, approvedBy: 'first reviewer' };
    const managedPrefix = `${prefix}managed/`;
    assert.equal((await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: managedPrefix }))).KeyCount, 0);
    assert.equal((await post(studioRoutes.approveRun, approval, 403, agent)).code, 'FORBIDDEN');
    assert.equal((await post(studioRoutes.approveRun, approval, 403, 'operator')).code, 'FORBIDDEN');

    // Force the crash boundary after the conditional S3 upload and verification, before SQLite publication.
    using db = new DatabaseSync(dbPath);
    db.exec("CREATE TRIGGER reject_catalog BEFORE INSERT ON s3_backings BEGIN SELECT RAISE(ABORT, 'fixture fault'); END");
    assert.equal((await post(studioRoutes.approveRun, approval, 503)).code, 'S3_APPROVAL_PENDING');
    assert.equal((await contents()).datasets.length, 2);
    const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: managedPrefix }));
    assert.equal(objects.KeyCount, 1);
    const blob = await client.send(new GetObjectCommand({ Bucket: bucket, Key: objects.Contents[0].Key }));
    const written = await blob.Body.transformToByteArray();
    let expectedETag = blob.ETag;
    assert(written.length > 8 * 1024 ** 2, 'Managed fixture must exercise multipart write');
    assert.equal((await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: managedPrefix }))).Uploads?.length ?? 0, 0);
    db.exec('DROP TRIGGER reject_catalog');
    if (versioned) {
      const corrupt = Uint8Array.from(written);
      corrupt[32] ^= 1;
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: objects.Contents[0].Key, Body: corrupt }));
      assert.equal((await post(studioRoutes.approveRun, approval, 409)).code, 'S3_FINGERPRINT_MISMATCH');
      assert.equal((await contents()).datasets.length, 2);
      const restored = await client.send(new PutObjectCommand({ Bucket: bucket, Key: objects.Contents[0].Key, Body: written }));
      expectedETag = restored.ETag;
    }
    await stop();
    await start();
    const approved = await post(studioRoutes.approveRun, { ...approval, approvedBy: 'retry reviewer' });
    assert.equal(approved.approvedBy, 'first reviewer');
    assert.equal(approved.output.sha256, hash(written));
    assert.equal(approved.output.bytes, written.length);
    assert.equal((await client.send(new HeadObjectCommand({ Bucket: bucket, Key: approved.output.backing.key }))).ETag, expectedETag);
    assert.deepEqual((await query(approved.output)).rows, expectedPage);
    assert.equal((await post(studioRoutes.profile, { workspacePath, ...ref(approved.output) })).rowCount, 200_000);
    assert.deepEqual(await post(studioRoutes.approveRun, approval), approved);

    if (!versioned) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: await readFile(join(root, 'different.parquet')) }));
      assert.equal((await query(pinned, pageSql, 409)).code, 'S3_OBJECT_CHANGED');
      assert.deepEqual((await query(copy)).rows, expectedPage);
    }
    cleanOutput(await readFile(dbPath, 'utf8'));
    console.log(`${versioned ? 'Versioned' : 'Write-once'} fixture passed`);
  } finally {
    await stop();
    client.destroy();
  }
}

try {
  const binary = gunzipSync(await readFile(artifact));
  assert.equal(hash(binary), '2f4247808e48205d769945ccb7d99a65f94482f188c8a1606b030f249cf0558c');
  await writeFile(extension, binary);
  await makeParquet(join(root, 'input.parquet'));
  await writeTinyParquet(join(root, 'different.parquet'));
  for (const versioned of [false, true]) {
    const directory = join(root, versioned ? 'versions' : 'write-once');
    await mkdir(directory);
    await withFixture(directory, { rustfs, mc, versioned }, fixture => workflow(directory, fixture, versioned));
  }
  console.log('P5-04 private S3 workflow passed');
} finally {
  if (dirname(root) === resolve(tmpdir())) await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
