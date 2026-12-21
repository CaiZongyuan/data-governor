import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createProjectClient, createProjectExtensions } from '@data-governor/client/projects';
import type { Connector, ExtensionGrant, IndustryTemplate } from '@data-governor/client/projects';
import { Catalog } from '@data-governor/core';
import { profileDataset } from '@data-governor/compute';
import { readDiscovery } from '@data-governor/daemon/discovery';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

const cli = fileURLToPath(new URL('../../cli/src/cli.ts', import.meta.url));
const execute = promisify(execFile);

test('connectors lose access after revocation and cannot return unobserved versions', async () => {
  let calls = 0;
  let allowed = true;
  const projects = createProjectClient({ endpoint: 'https://host.test', workspacePath: '/retail', fetch: async () => {
    calls++;
    allowed = false;
    return Response.json({ workspace: { id: '935ae43d-a253-4d4c-a5b5-ef5e1e5462de', path: '/retail' },
      datasets: [], queries: [], pipelines: [], runs: [], imports: [], exports: [] });
  } });
  const host = createProjectExtensions(projects, () => allowed);
  const connector: Connector = { id: 'retail', version: '1.0.0', permissions: ['datasets.read'],
    async resolve(api) { return (await api.datasetVersions())[0]; } };
  assert.throws(() => host.registerConnector({ ...connector, version: 'latest' }), { code: 'INVALID_EXTENSION' });
  const remove = host.registerConnector(connector);
  await assert.rejects(host.connect(connector, 'orders'), { code: 'EXTENSION_FORBIDDEN' });
  remove();
  allowed = true;
  host.registerConnector({ ...connector, async resolve() { return { datasetId: 'unknown', versionId: 'unknown' }; } });
  remove();
  await assert.rejects(host.connect(connector, 'orders'), { code: 'EXTENSION_INVALID_BINDING' });
  host.registerConnector({ ...connector, version: '2.0.0', async resolve(api) { return api.importSource('unknown'); } });
  await assert.rejects(host.connect({ ...connector, version: '2.0.0' }, 'orders'), { code: 'EXTENSION_FORBIDDEN' });
  assert.equal(calls, 1);
});

test('a host installs a versioned industry template, recomputes on local Parquet and reopens evidence without extensions', { timeout: 60_000 }, async context => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'dg-extension-'));
  const directory = join(root, 'retail');
  const source = join(root, 'producer');
  const workspacePath = join(root, 'recipient');
  const home = join(root, 'home');
  const command = async (...args: string[]) => {
    const { stdout } = await execute(process.execPath, [cli, '--json', ...args], {
      env: { ...process.env, DG_HOME: home, DG_AGENT_TOKEN: undefined }, windowsHide: true, timeout: 20_000,
    });
    return JSON.parse(stdout);
  };
  context.after(async () => {
    await command('daemon', 'stop');
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const client = async () => {
    await command('daemon', 'start');
    const daemon = await readDiscovery(join(home, 'runtime'));
    assert.ok(daemon);
    return createProjectClient({ endpoint: `http://127.0.0.1:${daemon.port}`, workspacePath, token: daemon.token });
  };
  const parquet = join(root, 'orders.parquet');
  const engine = await DuckDBInstance.create(':memory:');
  const connection = await engine.connect();
  const catalog = new Catalog({ profileDataset });
  try {
    await catalog.createWorkspace(source);
    await catalog.createWorkspace(workspacePath);
    await connection.run(`COPY (SELECT * FROM range(3)) TO ${quotedString(parquet.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
    const data = await catalog.importDataset({ workspacePath: source, sourcePath: parquet });
    const bindings = { orders: { datasetId: data.datasetId, versionId: data.id } };
    const project = await catalog.saveProject(source, {
      name: 'Retail', description: '', bindings, metrics: [], automations: [],
      views: [{ id: 'overview', title: 'Overview', version: 1, blocks: [
        { id: 'orders', type: 'metric', title: 'Orders', findingId: 'total', locked: true, width: 1, field: 'records' },
      ] }],
      analyses: [{ id: 'profile', kind: 'profile', policy: 'fixed', question: 'Orders?', createdAt: new Date().toISOString(), bindings,
        findings: [{ id: 'total', title: 'Count', summary: '3', binding: 'orders', inputs: [], sql: 'SELECT count(*) AS records FROM data',
          result: { columns: [{ name: 'records', type: 'BIGINT' }], rows: [[3]], limit: 10, offset: 0, hasMore: false }, parameters: [] }], trace: [] }],
    });
    await catalog.exportProject(source, { id: project.id, revision: 1, directory, kind: 'template' });
    await connection.run(`COPY (SELECT * FROM range(7)) TO ${quotedString(parquet.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    await catalog.close();
    connection.closeSync();
    engine.closeSync();
  }

  const bytes = await readFile(parquet);
  const http = createServer((_request, response) => response.end(bytes));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  context.after(() => { http.closeAllConnections(); http.close(); });
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const registered = await command('source', 'register-http', `http://127.0.0.1:${address.port}/orders.parquet`,
    '--allow-local', '--name', 'Local orders', '--workspace', workspacePath);
  const projects = await client();
  const permissions = new Set<ExtensionGrant['permission']>(['datasets.read', 'projects.import']);
  const host = createProjectExtensions(projects, grant => permissions.has(grant.permission) &&
    (grant.permission !== 'sources.import' || grant.sourceId === registered.id));
  const remote: Connector = { id: 'http', version: '1.0.0', permissions: ['sources.import'],
    resolve: api => api.importSource(registered.id) };
  host.registerConnector(remote);
  await assert.rejects(host.connect(remote, 'orders'), { code: 'EXTENSION_FORBIDDEN' });
  assert.equal((await projects.datasetVersions()).length, 0);
  permissions.add('sources.import');
  const imported = await host.connect(remote, 'orders');
  const orders: Connector = { id: 'orders', version: '1.0.0', permissions: ['datasets.read'], async resolve(api) {
    const versions = await api.datasetVersions();
    assert.deepEqual(Object.keys(versions[0]).sort(), ['createdAt', 'datasetId', 'name', 'version', 'versionId']);
    return versions[0];
  } };
  const industry: IndustryTemplate = { id: 'retail', version: '1.1.0', directory,
    dependencies: { orders: { id: orders.id, version: orders.version } }, permissions: ['projects.import', 'projects.recalculate'] };
  const removeTemplate = host.registerTemplate(industry);
  host.registerConnector({ ...orders, version: '2.0.0', async resolve() { throw new Error('Unexpected connector upgrade'); } });
  await assert.rejects(host.install(industry), { code: 'EXTENSION_UNAVAILABLE' });
  const remove = host.registerConnector(orders);
  assert.throws(() => host.registerConnector(orders), { code: 'EXTENSION_CONFLICT' });
  const installed = await host.install(industry);
  assert.deepEqual(await host.install(industry), installed);
  const draft = await projects.get(installed.projectId, installed.revision);
  assert.deepEqual(draft.analyses, []);
  assert.deepEqual(draft.bindings.orders, imported);
  await assert.rejects(host.recalculate(installed), { code: 'EXTENSION_FORBIDDEN' });
  permissions.add('projects.recalculate');
  const saved = await host.recalculate(installed);
  const current = await host.review(saved);
  assert.equal(current.reason, undefined);
  assert.equal(Number(current.project.analyses[0].findings[0].result.rows[0][0]), 7);
  assert.deepEqual(current.project.analyses[0].bindings.orders, imported);
  assert.equal(current.project.views[0].blocks[0].findingId, 'total');
  permissions.delete('projects.recalculate');
  assert.match((await host.review(saved)).reason ?? '', /projects.recalculate/);
  permissions.add('projects.recalculate');
  remove();
  assert.match((await host.review(saved)).reason ?? '', /orders@1.0.0/);
  await assert.rejects(host.recalculate(saved), { code: 'EXTENSION_UNAVAILABLE' });
  removeTemplate();
  host.registerTemplate({ ...industry, dependencies: { orders: { id: 'orders', version: '2.0.0' } } });
  assert.match((await host.review(saved)).reason ?? '', /dependencies changed/);
  await assert.rejects(host.recalculate(saved), { code: 'EXTENSION_CONFLICT' });
  await command('daemon', 'stop');
  const clean = createProjectExtensions(await client(), () => false);
  const historical = await clean.review(JSON.parse(JSON.stringify(saved)));
  assert.match(historical.reason ?? '', /retail@1.1.0/);
  assert.deepEqual(historical.project, current.project);
});
