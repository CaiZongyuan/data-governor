import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sourceRoutes } from '@data-governor/protocol/sources';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { startPostgresFixture } from '../packages/compute/test/postgres-fixture.ts';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));

async function fixture(t: TestContext, config?: string) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-sources-'));
  const workspace = join(root, 'workspace');
  const stage = join(workspace, '.opendata', 'staging', 'imports');
  const objects = join(workspace, 'data', 'objects');
  const catalog = join(workspace, '.opendata', 'catalog.sqlite');
  const env = { ...process.env, DG_HOME: join(root, 'runtime'), DG_AGENT_TOKEN: undefined, DG_POSTGRES_FIXTURE: config };
  const cli = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cliPath, '--json', ...args], {
    env, timeout: 32_000, windowsHide: true,
  })).stdout);
  t.after(async () => {
    await cli('daemon', 'stop');
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, maxRetries: 3, force: true });
  });
  await cli('workspace', 'create', workspace);
  const call = (...args: string[]) => cli(...args, '--workspace', workspace);
  const studio = async () => {
    const url = new URL((await call('studio', 'open')).url);
    const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket');
    const post = (route: string, body: unknown, cookie?: string) => fetch(new URL(route, url.origin), {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
      headers: { Origin: url.origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    });
    const session = await post(studioRoutes.session, { ticket });
    assert.equal(session.status, 204);
    const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);
    return (route: string, body: unknown) => post(route, body, cookie);
  };
  return { root, workspace, stage, objects, catalog, cli, call, studio };
}

function code(expected: string) {
  return (error: { stderr?: string }) => {
    assert.equal(JSON.parse(error.stderr ?? '').code, expected);
    return true;
  };
}

test('HTTP CLI and Studio session share registered sources, bounded previews and immutable imports', { timeout: 75_000 }, async t => {
  const { root, workspace, stage, objects, catalog, cli, call, studio } = await fixture(t);
  await cli('daemon', 'stop');
  {
    using db = new DatabaseSync(catalog);
    db.exec('DROP TABLE s3_approval_intents; DROP TABLE s3_backings; DROP TABLE remote_source_imports; DROP TABLE registered_remote_sources; PRAGMA user_version = 6');
  }
  const path = join(root, 'remote.parquet');
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    await connection.run(`COPY (SELECT * FROM (VALUES (1, 'one'), (2, 'two'), (3, 'three')) AS s(id, label))
      TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
  let payload = await readFile(path);
  let fixtureOrigin = '';
  const http = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { Location: '/file' }).end();
    else if (req.url === '/other-origin') res.writeHead(302, { Location: `${fixtureOrigin.replace('127.0.0.1', 'localhost')}/file` }).end();
    else if (req.url === '/huge') res.writeHead(200, { 'Content-Length': 32 * 1024 * 1024 + 1 }).end();
    else if (req.url === '/invalid') res.writeHead(200).end('invalid Parquet');
    else if (req.url === '/slow') res.writeHead(200).write(payload.subarray(0, 16));
    else res.writeHead(200, { ETag: '"fixture-v1"', 'Last-Modified': 'Wed, 04 Nov 2026 12:00:00 GMT' }).end(payload);
  });
  const listen = once(http, 'listening');
  http.listen(0, '127.0.0.1');
  await listen;
  t.after(() => { http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  fixtureOrigin = `http://127.0.0.1:${address.port}`;
  const source = { kind: 'http', name: 'Fixture', url: `${fixtureOrigin}/redirect` };
  const post = await studio();
  assert.equal((await post(sourceRoutes.approveLocalHttp, { workspacePath: workspace, source })).status, 403);
  assert.equal((await post(sourceRoutes.register, { workspacePath: workspace, source })).status, 422);
  await assert.rejects(() => call('source', 'register-http', fixtureOrigin.replace('http:', 'https:'), '--name', 'Blocked'), code('SOURCE_ADDRESS_FORBIDDEN'));
  await assert.rejects(() => call('source', 'register-http', `${fixtureOrigin}/file?private-fixture-marker`, '--name', 'Blocked', '--allow-local'), code('INVALID_SOURCE_URL'));

  const register = (endpoint: string) => call('source', 'register-http', `${fixtureOrigin}${endpoint}`, '--name', 'Fixture', '--allow-local');
  const registered = await register('/redirect');
  assert.equal(registered.localApproved, true);
  assert.deepEqual(await (await post(sourceRoutes.list, { workspacePath: workspace })).json(), [registered]);
  const preview = await call('source', 'preview', registered.id, '--limit', '1');
  assert.deepEqual(preview.rows, [[1, 'one']]);
  assert.equal(preview.hasMore, true);
  assert.deepEqual(await readdir(stage), []);
  assert.deepEqual(await readdir(objects), []);
  const imported = await call('source', 'import', registered.id);
  assert.equal(imported.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.equal(imported.sourceEvidence.url, source.url);
  assert.equal(imported.sourceEvidence.finalUrl, `${fixtureOrigin}/file`);
  assert.equal(imported.sourceEvidence.etag, '"fixture-v1"');
  assert.equal(imported.sourceEvidence.lastModified, '2026-11-04T12:00:00.000Z');

  for (const [endpoint, error] of [['/invalid', 'INVALID_SOURCE_PARQUET'], ['/huge', 'SOURCE_TOO_LARGE'], ['/other-origin', 'SOURCE_REDIRECT_REJECTED'], ['/slow', 'SOURCE_TIMEOUT']]) {
    const failed = await register(endpoint);
    await assert.rejects(() => call('source', 'import', failed.id), code(error));
    assert.deepEqual(await readdir(stage), []);
    assert.deepEqual(await readdir(objects), [`${imported.id}.parquet`]);
  }
  payload = Buffer.from('The upstream file changed');
  await cli('daemon', 'stop');
  await writeFile(join(stage, 'remote-source.csv'), 'interrupted remote transfer');
  const sql = join(root, 'pinned.sql');
  await writeFile(sql, "SELECT label FROM data WHERE id = 2");
  assert.deepEqual((await call('query', 'run', '--dataset', `${imported.datasetId}@${imported.id}`, '--file', sql)).rows, [['two']]);
  assert.deepEqual((await call('catalog', 'list')).datasets[0].sourceEvidence, imported.sourceEvidence);
  assert.deepEqual(await readdir(stage), []);
  const db = new DatabaseSync(catalog, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 9);
    using backup = new DatabaseSync(`${catalog}.v6.bak`, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 6);
    assert.deepEqual(backup.prepare('SELECT * FROM ducklake_backings').all(), []);
    assert.deepEqual(db.prepare('SELECT * FROM import_intents').all(), []);
  } finally {
    db.close();
  }
});

test('PostgreSQL CLI and Studio session snapshot a scoped read-only disposable table', {
  skip: !process.env.DG_TEST_POSTGRES_BIN, timeout: 100_000,
}, async t => {
  const password = randomUUID();
  const { port, sql: postgresSql } = await startPostgresFixture(t, process.env.DG_TEST_POSTGRES_BIN!);
  await postgresSql(`
    CREATE ROLE dg_reader LOGIN PASSWORD '${password}';
    CREATE SCHEMA "Sample Data";
    CREATE TABLE "Sample Data"."Order Items" ("Item ID" integer, label text, amount numeric(12, 3), ready boolean);
    INSERT INTO "Sample Data"."Order Items" VALUES (1, 'one', 1.250, true), (2, NULL, 2.000, false), (3, '', NULL, true), (4, E'\\\\N', 4.000, false);
    ALTER TABLE "Sample Data"."Order Items" ENABLE ROW LEVEL SECURITY;
    CREATE POLICY verify_read_only ON "Sample Data"."Order Items" TO dg_reader USING (current_setting('transaction_read_only') = 'on');
    CREATE TABLE "Sample Data".empty (id integer);
    CREATE TABLE "Sample Data".oversized (id integer);
    INSERT INTO "Sample Data".oversized SELECT i FROM generate_series(1,100001) AS i;
    CREATE TABLE "Sample Data".denied (id integer);
    GRANT USAGE ON SCHEMA "Sample Data" TO dg_reader;
    GRANT SELECT ON "Sample Data"."Order Items", "Sample Data".empty, "Sample Data".oversized TO dg_reader;
  `);
  const schema = 'Sample Data';
  const table = 'Order Items';
  const profile = JSON.stringify({ host: '127.0.0.1', port, database: 'postgres', user: 'dg_reader', password, tls: false,
    tables: [table, 'empty', 'oversized', 'denied'].map(table => ({ schema, table })) });
  const { root, workspace, stage, objects, catalog, cli, call, studio } = await fixture(t, profile);
  const post = await studio();
  const source = { kind: 'postgres', name: 'Order Items', profile: 'FIXTURE', schema, table };
  const register = await post(sourceRoutes.register, { workspacePath: workspace, source });
  assert.equal(register.status, 201);
  const registered = await register.json();
  const disallowed = await post(sourceRoutes.register, { workspacePath: workspace, source: { ...source, table: 'unlisted' } });
  assert.equal(disallowed.status, 403);
  assert.equal((await post(sourceRoutes.register, { workspacePath: workspace, source: { ...source, password } })).status, 422);
  const page = await call('source', 'preview', registered.id, '--limit', '2');
  assert.equal(page.rows.length, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.columns.map((column: { type: string }) => column.type), ['INTEGER', 'VARCHAR', 'DECIMAL(12,3)', 'BOOLEAN']);
  assert.deepEqual(await readdir(stage), []);
  const importedResponse = await post(sourceRoutes.import, { workspacePath: workspace, sourceId: registered.id });
  assert.equal(importedResponse.status, 201);
  const pinned = await importedResponse.json();
  assert.equal(pinned.sourceEvidence.rowCount, 4);
  assert.equal(pinned.sourceEvidence.table, table);
  assert.ok(!JSON.stringify(pinned).includes(password));

  for (const [table, expected] of [['denied', 'SOURCE_READ_FAILED'], ['oversized', 'SOURCE_ROW_LIMIT']]) {
    const next = await call('source', 'register-postgres', 'FIXTURE', '--schema', schema, '--table', table, '--name', table);
    await assert.rejects(() => call('source', 'import', next.id), code(expected));
    assert.deepEqual(await readdir(stage), []);
    assert.deepEqual(await readdir(objects), [`${pinned.id}.parquet`]);
  }
  const empty = await call('source', 'register-postgres', 'FIXTURE', '--schema', schema, '--table', 'empty', '--name', 'Empty');
  assert.equal((await call('source', 'import', empty.id)).sourceEvidence.rowCount, 0);
  await postgresSql('UPDATE "Sample Data"."Order Items" SET label = \'changed\'');
  await cli('daemon', 'stop');
  const sql = join(root, 'pinned.sql');
  await writeFile(sql, 'SELECT label, ready FROM data ORDER BY "Item ID"');
  assert.deepEqual((await call('query', 'run', '--dataset', `${pinned.datasetId}@${pinned.id}`, '--file', sql)).rows,
    [['one', true], [null, false], ['', true], ['\\N', false]]);
  assert.ok(!(await readFile(catalog)).includes(Buffer.from(password)));
  assert.deepEqual(await readdir(stage), []);
});
