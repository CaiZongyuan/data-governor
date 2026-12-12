import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { profileDataset, runDashboardQuery, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { protocolVersion, routes } from '@data-governor/protocol';
import type { AssetManifest, DatasetProfile, DatasetVersion, ImportedAsset, PipelineInput, PipelineRevision, QualityReport, QueryResult, Run, SavedQuery, Workspace } from '@data-governor/protocol';
import { dashboardArrowContentType, dashboardRoutes } from '@data-governor/protocol/dashboard';
import type { DashboardDefinition, DashboardSession, SavedDashboard } from '@data-governor/protocol/dashboard';
import { feedbackInboxSchema, feedbackRoutes, feedbackSchema } from '@data-governor/protocol/feedback';
import { studioRoutes, workspaceContentsSchema } from '@data-governor/protocol/studio';
import type { AssetRelease } from '@data-governor/protocol/studio';
import { createAdaptorServer } from '@hono/node-server';
import { createApp } from './http.ts';

const host = '127.0.0.1:4100';
const origin = `http://${host}`;
const operatorToken = 'private-operator-test-token';
const operator = { Authorization: `Bearer ${operatorToken}` };
const compute = { profileDataset, runQuery, transformDataset, verifyDataset };

function createHarness(studioDirectory?: string, dashboardQuery?: typeof runDashboardQuery, authority = () => host) {
  const catalog = new Catalog(compute);
  const shutdown = new AbortController();
  const health = { protocolVersion, instanceId: randomUUID(), pid: process.pid } as const;
  const app = createApp({ health, token: operatorToken, authority, catalog, runQuery, runDashboardQuery: dashboardQuery, shutdown, inFlight: new Set(), studioDirectory });
  const get = (path: string, headers: Record<string, string> = operator) => app.request(`http://${authority()}${path}`, { headers: { Host: authority(), ...headers } });
  const post = (path: string, body: unknown, headers: Record<string, string> = operator) => app.request(`http://${authority()}${path}`, {
    method: 'POST', headers: { Host: authority(), 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  async function json<T>(path: string, body: unknown, headers?: Record<string, string>, status = 200): Promise<T> {
    const response = await post(path, body, headers);
    const text = await response.text();
    assert.equal(response.status, status, `${path} returned ${text}`);
    return JSON.parse(text);
  }
  async function launch() {
    const { url } = await json<{ url: string }>(studioRoutes.launch, {});
    const ticket = new URLSearchParams(new URL(url).hash.slice(1)).get('ticket');
    assert.ok(ticket);
    return { url, ticket };
  }
  async function session(ticket: string, cookie?: string) {
    const requestOrigin = `http://${authority()}`;
    const response = await post(studioRoutes.session, { ticket }, { Origin: requestOrigin, ...(cookie && { Cookie: cookie }) });
    assert.equal(response.status, 204);
    const setCookie = response.headers.get('Set-Cookie');
    assert.ok(setCookie);
    return { setCookie, headers: { Cookie: setCookie.split(';')[0], Origin: requestOrigin } };
  }
  return { app, catalog, shutdown, get, post, json, launch, session };
}

async function scratch(t: TestContext) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-p3-'));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function fixture(path: string, sql = "SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS sample(id, label)") {
  const db = await DuckDBInstance.create(':memory:');
  const connection = await db.connect();
  try {
    await connection.run(`COPY (${sql}) TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    db.closeSync();
  }
}

test('Pi feedback matches an exact revision and session, survives restart, and migrates a P5 catalog', async t => {
  const root = await scratch(t);
  const workspacePath = join(root, 'workspace');
  const otherPath = join(root, 'other workspace');
  const sourcePath = join(root, 'input.parquet');
  await fixture(sourcePath);
  const catalog = new Catalog();
  const { workspace, otherWorkspace, first, second } = await (async () => {
    try {
      const workspace = await catalog.createWorkspace(workspacePath);
      const otherWorkspace = await catalog.createWorkspace(otherPath);
      const version = await catalog.importDataset({ workspacePath, sourcePath });
      const dataset = { datasetId: version.datasetId, versionId: version.id };
      const first = await catalog.saveQuery(workspacePath, { name: 'First', dataset, sql: 'SELECT * FROM data' });
      const second = await catalog.saveQuery(workspacePath, {
        id: first.id, expectedRevision: first.revision, name: 'Second', dataset, sql: 'SELECT label FROM data',
      });
      return { workspace, otherWorkspace, first, second };
    } finally {
      await catalog.close();
    }
  })();
  const catalogPath = join(workspacePath, '.opendata', 'catalog.sqlite');
  {
    using db = new DatabaseSync(catalogPath);
    db.exec(`DROP TABLE s3_approval_intents; DROP TABLE s3_backings; DROP TABLE remote_source_imports; DROP TABLE registered_remote_sources;
      DROP TABLE ducklake_approval_intent; DROP TABLE ducklake_backings;
      DROP INDEX dashboard_workspace; DROP TABLE feedback; DROP TABLE pi_sessions; PRAGMA user_version = 3`);
  }

  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  const session = { workspacePath, sessionId };
  const resource = { kind: 'query', id: first.id, revision: first.revision };
  const draft = { ...session, resource, author: 'Operator', anchor: 'label', text: '\nReview this row: "example".\n' };
  const issue = async (api: ReturnType<typeof createHarness>, path: string, piSessionId?: string) => {
    const { token } = await api.json<{ token: string }>(studioRoutes.agentToken, { workspacePath: path, piSessionId });
    return { Authorization: `Bearer ${token}` };
  };
  let savedId: string;
  let unreadId: string;
  let oldGrant: Awaited<ReturnType<typeof issue>>;
  const api = createHarness();
  try {
    const grant = await issue(api, workspacePath, sessionId);
    oldGrant = grant;
    const ordinary = await issue(api, workspacePath);
    const otherSession = await issue(api, workspacePath, otherSessionId);
    const otherWorkspaceGrant = await issue(api, otherPath, sessionId);
    const studio = await api.session((await api.launch()).ticket);
    assert.equal((await api.post(feedbackRoutes.submit, draft)).status, 404);
    assert.equal((await api.post(feedbackRoutes.attach, session)).status, 403);
    assert.equal((await api.post(feedbackRoutes.attach, session, ordinary)).status, 403);
    assert.equal((await api.post(feedbackRoutes.attach, session, otherSession)).status, 403);
    assert.equal((await api.post(feedbackRoutes.attach, session, otherWorkspaceGrant)).status, 403);
    assert.deepEqual(await api.json(feedbackRoutes.attach, session, grant), { workspaceId: workspace.id, sessionId });
    assert.deepEqual(await api.json(feedbackRoutes.attach, { ...session, sessionId: otherSessionId }, otherSession), {
      workspaceId: workspace.id, sessionId: otherSessionId,
    });
    assert.deepEqual(await api.json(feedbackRoutes.attach, { workspacePath: otherPath, sessionId }, otherWorkspaceGrant), {
      workspaceId: otherWorkspace.id, sessionId,
    });
    assert.equal((await api.post(feedbackRoutes.submit, draft, ordinary)).status, 403);
    assert.equal((await api.post(feedbackRoutes.submit, draft, grant)).status, 403);
    assert.equal((await api.post(feedbackRoutes.submit, draft, studio.headers)).status, 403);
    assert.equal((await api.post(studioRoutes.approveRun, { workspacePath, runId: randomUUID(), approvedBy: 'Operator' }, grant)).status, 403);
    assert.equal((await api.post(feedbackRoutes.submit, { ...draft, resource: { ...resource, revision: 3 } })).status, 404);
    assert.equal((await api.post(feedbackRoutes.submit, { ...draft, workspacePath: otherPath })).status, 404);

    const saved = feedbackSchema.parse(await api.json(feedbackRoutes.submit, draft, undefined, 201));
    const unread = feedbackSchema.parse(await api.json(feedbackRoutes.submit, {
      ...draft, resource: { ...resource, revision: second.revision }, text: 'Still pending after restart',
    }, undefined, 201));
    savedId = saved.id;
    unreadId = unread.id;
    assert.deepEqual(saved.resource, resource);
    assert.equal(saved.text, draft.text);
    assert.equal(saved.workspaceId, workspace.id);
    assert.equal(saved.readAt, null);
    assert.deepEqual(feedbackInboxSchema.parse(await api.json(feedbackRoutes.inbox, session, grant)), {
      feedback: [saved, unread], hasMore: false,
    });
    assert.equal((await api.post(feedbackRoutes.inbox, session, ordinary)).status, 403);
    assert.equal((await api.post(feedbackRoutes.inbox, session, otherSession)).status, 403);
    assert.equal((await api.post(feedbackRoutes.inbox, { workspacePath: otherPath, sessionId }, grant)).status, 403);
    assert.deepEqual(await api.json(feedbackRoutes.inbox, { ...session, sessionId: otherSessionId }, otherSession), {
      feedback: [], hasMore: false,
    });
    assert.deepEqual(await api.json(feedbackRoutes.inbox, { workspacePath: otherPath, sessionId }, otherWorkspaceGrant), {
      feedback: [], hasMore: false,
    });
    const read = { ...session, feedbackId: savedId };
    assert.equal((await api.post(feedbackRoutes.read, read, otherSession)).status, 403);
    assert.equal((await api.post(feedbackRoutes.read, { ...read, sessionId: otherSessionId }, otherSession)).status, 404);
    assert.equal((await api.post(feedbackRoutes.read, { ...read, workspacePath: otherPath }, otherWorkspaceGrant)).status, 404);
    const marked = feedbackSchema.parse(await api.json(feedbackRoutes.read, read, grant));
    assert.ok(marked.readAt);
    assert.deepEqual(await api.json(feedbackRoutes.read, read, grant), marked);
  } finally {
    await api.catalog.close();
  }

  {
    using backup = new DatabaseSync(`${catalogPath}.v3.bak`, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 3);
    assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM resource_revisions').get()?.count, 2);
  }
  {
    using db = new DatabaseSync(catalogPath);
    db.exec(`DROP TABLE s3_approval_intents; DROP TABLE s3_backings; DROP TABLE remote_source_imports; DROP TABLE registered_remote_sources;
      DROP TABLE ducklake_approval_intent; DROP TABLE ducklake_backings;
      DROP INDEX dashboard_workspace; PRAGMA user_version = 4`);
  }

  const restarted = createHarness();
  try {
    assert.equal((await restarted.post(feedbackRoutes.inbox, session, oldGrant)).status, 401);
    const queuedOffline = feedbackSchema.parse(await restarted.json(feedbackRoutes.submit, draft, undefined, 201));
    const grant = await issue(restarted, workspacePath, sessionId);
    await restarted.json(feedbackRoutes.attach, session, grant);
    const inbox = feedbackInboxSchema.parse(await restarted.json(feedbackRoutes.inbox, session, grant));
    assert.deepEqual(inbox.feedback.map(item => item.id), [unreadId, queuedOffline.id]);
    assert.equal(inbox.feedback.some(item => item.id === savedId), false);
    assert.deepEqual(inbox.feedback.map(item => item.resource), [{ ...resource, revision: second.revision }, resource]);
    assert.deepEqual(await restarted.catalog.getSavedQuery(workspacePath, first.id, first.revision), first);
    using backup = new DatabaseSync(`${catalogPath}.v4.bak`, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 4);
    assert.equal(backup.prepare('SELECT COUNT(*) AS count FROM feedback').get()?.count, 2);
  } finally {
    await restarted.catalog.close();
  }
});

test('Studio serves its build and redeems a single-use ticket for an origin-checked session', async t => {
  const root = await scratch(t);
  const studioDirectory = join(root, 'dist');
  const outside = join(root, 'outside');
  await mkdir(join(studioDirectory, 'assets'), { recursive: true });
  await mkdir(outside);
  await Promise.all([
    writeFile(join(studioDirectory, 'index.html'), '<title>Studio</title>'),
    writeFile(join(studioDirectory, 'assets', 'index-a.js'), 'export const loaded = true;'),
    writeFile(join(studioDirectory, 'assets', 'index-a.css'), 'main { color: blue; }'),
    writeFile(join(outside, 'private.js'), 'outside the Studio build'),
    symlink(outside, join(studioDirectory, 'outside'), process.platform === 'win32' ? 'junction' : 'dir'),
  ]);
  const api = createHarness(studioDirectory);
  try {
    const query = new URLSearchParams({ workspacePath: join(root, 'workspace'), view: 'runs' });
    const redirect = await api.get(`/studio?${query}`, {});
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('Location'), `/studio/?${query}`);
    const page = await api.get(`/studio/?${query}`, {});
    assert.match(page.headers.get('Content-Type') ?? '', /^text\/html/);
    assert.equal(await page.text(), '<title>Studio</title>');
    assert.match((await api.get('/studio/assets/index-a.js', {})).headers.get('Content-Type') ?? '', /^text\/javascript/);
    assert.match((await api.get('/studio/assets/index-a.css', {})).headers.get('Content-Type') ?? '', /^text\/css/);
    assert.equal((await api.get('/studio/outside/private.js', {})).status, 404);
    assert.equal((await api.get('/studio/..%2foutside/private.js', {})).status, 404);
    assert.equal((await api.get(routes.health, {})).status, 401);
    assert.equal((await api.get(routes.health, { ...operator, Host: 'other.local' })).status, 403);
    assert.equal((await api.get(routes.health)).status, 200);

    assert.equal((await api.post(studioRoutes.launch, {}, {})).status, 401);
    const { url, ticket } = await api.launch();
    assert.equal(url, `${origin}/studio/#ticket=${ticket}`);
    assert.equal(url.includes(operatorToken), false);
    assert.equal((await api.post(studioRoutes.session, { ticket }, { Origin: 'http://other.local' })).status, 403);
    const session = await api.session(ticket);
    assert.match(session.setCookie, /; HttpOnly(?:;|$)/i);
    assert.match(session.setCookie, /; SameSite=Strict(?:;|$)/i);
    assert.equal((await api.post(studioRoutes.session, { ticket }, { Origin: origin })).status, 401);
    const path = join(root, 'workspace');
    assert.equal((await api.post(routes.createWorkspace, { path }, { Cookie: session.headers.Cookie })).status, 403);
    assert.equal((await api.post(routes.createWorkspace, { path }, { ...session.headers, Origin: 'http://other.local' })).status, 403);
    await api.json<Workspace>(routes.createWorkspace, { path }, session.headers, 201);
    assert.equal((await api.get(routes.health, session.headers)).status, 403);
    assert.equal((await api.post(studioRoutes.agentToken, { workspacePath: path }, session.headers)).status, 403);
    assert.equal((await api.post(routes.stop, undefined, session.headers)).status, 403);
    assert.equal((await api.post(routes.stop, undefined)).status, 204);
  } finally {
    await api.catalog.close();
  }
});

test('Studio governs a dataset and verifies a released Asset with scoped agent access', { timeout: 20_000 }, async t => {
  const root = await scratch(t);
  const workspacePath = join(root, 'producer');
  const receiver = join(root, 'receiver');
  const directory = join(root, 'asset');
  const sourcePath = join(root, 'source.parquet');
  await fixture(sourcePath);
  let api = createHarness();
  try {
    const studio = (await api.session((await api.launch()).ticket)).headers;
    await api.json<Workspace>(routes.createWorkspace, { path: workspacePath }, studio, 201);
    await api.json<Workspace>(routes.createWorkspace, { path: receiver }, studio, 201);
    const version = await api.json<DatasetVersion>(routes.importDataset, { workspacePath, sourcePath }, studio, 201);
    const ref = { datasetId: version.datasetId, versionId: version.id };
    const { token } = await api.json<{ token: string }>(studioRoutes.agentToken, { workspacePath });
    const agent = { Authorization: `Bearer ${token}` };
    for (const route of [
      routes.createWorkspace, routes.importDataset, routes.stop, studioRoutes.launch, studioRoutes.agentToken,
      studioRoutes.session, studioRoutes.saveQuery, studioRoutes.startRun, studioRoutes.cancelRun,
      studioRoutes.approveRun, studioRoutes.exportAsset, studioRoutes.importAsset,
    ]) {
      const response = await api.post(route, { workspacePath }, agent);
      assert.equal(response.status, 403, route);
      assert.equal((await response.json()).code, 'FORBIDDEN');
    }
    for (const route of [studioRoutes.startRun, studioRoutes.cancelRun, studioRoutes.approveRun, studioRoutes.exportAsset, studioRoutes.importAsset]) {
      assert.equal((await api.post(route, { workspacePath })).status, 403, route);
    }
    assert.equal((await api.post(studioRoutes.contents, { workspacePath: receiver }, agent)).status, 403);
    assert.equal((await api.post(studioRoutes.profile, { workspacePath: receiver, ...ref }, agent)).status, 403);
    const profile = await api.json<DatasetProfile>(studioRoutes.profile, { workspacePath, ...ref }, agent);
    assert.equal(profile.rowCount, 2);
    const adHoc = await api.json<QueryResult>(routes.executeQuery, { workspacePath, ...ref, sql: 'SELECT id FROM data ORDER BY id' }, agent);
    assert.deepEqual(adHoc.rows, [[1], [2]]);

    const input: PipelineInput = {
      name: 'Normalize', input: ref, output: { kind: 'existing', datasetId: version.datasetId },
      sql: 'SELECT * FROM data', contract: [{ id: 'label-required', kind: 'not-null', column: 'label', severity: 'error' }],
    };
    const pipeline = await api.json<PipelineRevision>(studioRoutes.registerPipeline, { workspacePath, ...input }, agent, 201);
    const next = await api.json<PipelineRevision>(studioRoutes.registerPipeline, {
      workspacePath, ...input, id: pipeline.id, expectedRevision: 1,
    }, agent, 201);
    assert.equal(next.revision, 2);
    const pipelineRequest = { workspacePath, pipelineId: pipeline.id };
    assert.deepEqual(await api.json(studioRoutes.getPipeline, pipelineRequest, agent), next);
    assert.deepEqual(await api.json(studioRoutes.getPipeline, { ...pipelineRequest, revision: 1 }, agent), pipeline);

    const start = { ...pipelineRequest, revision: next.revision, authorizedBy: 'operator', idempotencyKey: 'execution' };
    let run = await api.json<Run>(studioRoutes.startRun, start, studio, 202);
    const runRequest = { workspacePath, runId: run.id };
    assert.equal((await api.json<Run>(studioRoutes.startRun, start, studio, 202)).id, run.id);
    const deadline = performance.now() + 5_000;
    while (['running', 'validating'].includes(run.status) && performance.now() < deadline) {
      await delay(20);
      run = await api.json<Run>(studioRoutes.getRun, runRequest, agent);
    }
    assert.equal(run.status, 'awaiting_approval');
    const cancelled = await api.json<Run>(studioRoutes.startRun, { ...start, idempotencyKey: 'cancel' }, studio, 202);
    assert.equal((await api.json<Run>(studioRoutes.cancelRun, { workspacePath, runId: cancelled.id }, studio)).status, 'cancelled');
    const committed = await api.json<Run>(studioRoutes.approveRun, { ...runRequest, approvedBy: 'reviewer' }, studio);
    assert.equal(committed.status, 'succeeded');
    assert.ok(committed.output);

    const query = await api.json<SavedQuery>(studioRoutes.saveQuery, {
      workspacePath, name: 'Fixed analysis', dataset: { datasetId: committed.output.datasetId, versionId: committed.output.id },
      sql: 'SELECT label FROM data ORDER BY id',
    }, studio, 201);
    const queryRequest = { workspacePath, queryId: query.id, revision: query.revision };
    assert.deepEqual(await api.json(studioRoutes.getQuery, queryRequest, agent), query);
    assert.deepEqual((await api.json<QueryResult>(studioRoutes.runSavedQuery, { ...queryRequest, limit: 1, offset: 1 }, agent)).rows, [['b']]);
    const release = await api.json<AssetRelease>(studioRoutes.exportAsset, {
      ...queryRequest, directory, approvedBy: 'publisher',
      rights: { source: 'Synthetic fixture', license: 'CC0-1.0', redistribution: 'allowed' },
    }, studio, 201);
    assert.equal(release.directory, directory);
    const assetId = release.manifest.id;
    assert.deepEqual(await api.json(studioRoutes.downloadAsset, { workspacePath, assetId }, agent), release);
    assert.equal((await api.post(studioRoutes.downloadAsset, { workspacePath: receiver, assetId }, studio)).status, 404);

    const untrustedReport = { ...release.manifest.report, passed: false };
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ ...release.manifest, report: untrustedReport }));
    const local = await api.json<ImportedAsset>(studioRoutes.importAsset, { workspacePath: receiver, directory }, studio, 201);
    assert.notEqual(local.version.id, release.manifest.data.id);
    await rm(directory, { recursive: true });
    const verified = await api.json<{ manifest: AssetManifest; local: ImportedAsset; report: QualityReport; result: QueryResult }>(
      studioRoutes.verifyAsset, { workspacePath: receiver, assetId }, studio,
    );
    assert.deepEqual(verified.manifest.report, untrustedReport);
    assert.deepEqual(verified.report, release.manifest.report);
    assert.deepEqual(verified.local, local);
    assert.deepEqual(verified.result.rows, [['a'], ['b']]);
    const receiverContents = workspaceContentsSchema.parse(await api.json(studioRoutes.contents, { workspacePath: receiver }, studio));
    assert.deepEqual(receiverContents.imports, [local]);
    const localFile = join(receiver, 'data', 'objects', `${local.version.id}.parquet`);
    const bytes = await readFile(localFile);
    bytes[4] ^= 1;
    await writeFile(localFile, bytes);
    assert.equal((await api.post(studioRoutes.verifyAsset, { workspacePath: receiver, assetId }, studio)).status, 422);

    await api.catalog.close();
    api = createHarness();
    assert.equal((await api.post(studioRoutes.contents, { workspacePath }, agent)).status, 401);
    assert.deepEqual(await api.json(studioRoutes.downloadAsset, { workspacePath, assetId }), release);
    const contents = workspaceContentsSchema.parse(await api.json(studioRoutes.contents, { workspacePath }));
    assert.deepEqual(contents.pipelines, [next, pipeline]);
    assert.deepEqual(contents.datasets, [committed.output, version]);
    assert.deepEqual(contents.queries, [query]);
    assert.deepEqual(contents.runs.map(run => run.status), ['cancelled', 'succeeded']);
    assert.deepEqual(contents.exports, [release]);
  } finally {
    await api.catalog.close();
  }
});

test('SQL joins pin each input across workspace restarts, revisions, runs and Asset delivery', { timeout: 20_000 }, async t => {
  let api = createHarness();
  t.after(() => api.catalog.close());
  const root = await scratch(t);
  const workspacePath = join(root, 'orders');
  const receiver = join(root, 'other');
  await api.catalog.createWorkspace(workspacePath);
  await api.catalog.createWorkspace(receiver);
  async function source(name: string, sql: string, workspace = workspacePath) {
    const sourcePath = join(root, `${name}.parquet`);
    await fixture(sourcePath, sql);
    const version = await api.catalog.importDataset({ workspacePath: workspace, sourcePath, name });
    return { datasetId: version.datasetId, versionId: version.id };
  }
  const dataset = await source('orders', 'SELECT 1 AS order_id');
  const payments = await source('payments', 'SELECT * FROM (VALUES (1, 60), (1, 40)) AS paid(order_id, amount)');
  const refunds = await source('refunds', 'SELECT * FROM (VALUES (1, 5), (1, 15)) AS refunded(order_id, amount)');
  const other = await source('other', 'SELECT 1', receiver);
  const inputs = [{ alias: 'payments', ...payments }, { alias: 'refunds', ...refunds }];
  const sql = `WITH paid AS (SELECT order_id, sum(amount)::INT AS total FROM payments GROUP BY order_id),
    refunded AS (SELECT order_id, sum(amount)::INT AS returned FROM refunds GROUP BY order_id)
    SELECT order_id, total, returned, total - returned AS net FROM data
    JOIN paid USING(order_id) JOIN refunded USING(order_id)`;
  const { token } = await api.json<{ token: string }>(studioRoutes.agentToken, { workspacePath });
  const agent = { Authorization: `Bearer ${token}` };
  let studio = (await api.session((await api.launch()).ticket)).headers;
  const request = { workspacePath, ...dataset, sql, inputs };
  for (const alias of ['DATA', 'Payments', 'path.name', 'x"']) {
    await api.json(routes.executeQuery, { ...request, inputs: [inputs[0], { ...refunds, alias }] }, agent, 422);
  }
  const foreign = [{ alias: 'other', ...other }];
  await api.json(routes.executeQuery, { ...request, inputs: foreign }, agent, 404);
  const expected = [[1, 100, 20, 80]];
  assert.deepEqual((await api.json<QueryResult>(routes.executeQuery, request, agent)).rows, expected);
  const definition = { workspacePath, name: 'Net', sql, inputs };
  const query = await api.json<SavedQuery>(studioRoutes.saveQuery, { ...definition, dataset }, studio, 201);
  const contract = [{ id: 'order', kind: 'unique', column: 'order_id', severity: 'error' }];
  const pipeline = { ...definition, input: dataset, output: { kind: 'new', name: 'Monthly' }, contract };
  await api.json(studioRoutes.registerPipeline, { ...pipeline, inputs: foreign }, agent, 404);
  await api.json(studioRoutes.saveQuery, { ...definition, dataset, inputs: foreign }, studio, 404);
  const report = await api.json<PipelineRevision>(studioRoutes.registerPipeline, pipeline, agent, 201);
  async function publish({ id, revision }: PipelineRevision) {
    let run = await api.json<Run>(studioRoutes.startRun, {
      workspacePath, pipelineId: id, revision, authorizedBy: 'operator', idempotencyKey: randomUUID(),
    }, studio, 202);
    const ref = { workspacePath, runId: run.id };
    while (['running', 'validating'].includes(run.status)) {
      await delay(15);
      run = await api.json<Run>(studioRoutes.getRun, ref, studio);
    }
    assert.equal(run.status, 'awaiting_approval', run.error?.message);
    return api.json<Run>(studioRoutes.approveRun, { ...ref, approvedBy: 'reviewer' }, studio);
  }
  const first = await publish(report);
  assert.deepEqual(first.inputs, inputs);
  const update = await api.json<PipelineRevision>(studioRoutes.registerPipeline, {
    workspacePath, name: 'Refresh', input: payments, output: { kind: 'existing', datasetId: payments.datasetId },
    sql: 'SELECT 1 AS order_id, 200 AS amount', contract,
  }, studio, 201);
  const updated = await publish(update);
  assert.ok(updated.output);
  const revisedInputs = [{ ...inputs[0], versionId: updated.output.id }, inputs[1]];
  const revised = await api.json<PipelineRevision>(studioRoutes.registerPipeline, {
    ...pipeline, inputs: revisedInputs, id: report.id, expectedRevision: 1,
  }, studio, 201);
  assert.notEqual(report.sha256, revised.sha256);
  await api.json(studioRoutes.saveQuery, { ...definition, dataset, inputs: revisedInputs, id: query.id, expectedRevision: 1 }, studio, 201);
  await api.catalog.close();
  api = createHarness();
  studio = (await api.session((await api.launch()).ticket)).headers;
  const original = { workspacePath, queryId: query.id, revision: 1 };
  assert.deepEqual((await api.json<QueryResult>(studioRoutes.runSavedQuery, original, studio)).rows, expected);
  assert.deepEqual((await api.json<QueryResult>(studioRoutes.runSavedQuery, { ...original, revision: 2 }, studio)).rows, [[1, 200, 20, 180]]);
  const rerun = await publish(report);
  assert.deepEqual(rerun.inputs, inputs);
  assert.deepEqual(rerun.report, first.report);
  assert.ok(rerun.output);
  const delivery = { ...original, directory: join(root, 'asset'), approvedBy: 'publisher',
    rights: { source: 'Synthetic', license: 'CC0', redistribution: 'allowed' } };
  await api.json(studioRoutes.exportAsset, delivery, studio, 409);
  const portable = await api.json<SavedQuery>(studioRoutes.saveQuery, {
    workspacePath, dataset: { datasetId: rerun.output.datasetId, versionId: rerun.output.id }, name: 'Monthly', sql: 'SELECT * FROM data',
  }, studio, 201);
  const release = await api.json<AssetRelease>(studioRoutes.exportAsset, { ...delivery, queryId: portable.id }, studio, 201);
  assert.deepEqual(release.manifest.lineage.inputs, inputs);
  await api.json(studioRoutes.importAsset, { workspacePath: receiver, directory: delivery.directory }, studio, 201);
  const verified = await api.json<{ result: QueryResult }>(studioRoutes.verifyAsset, { workspacePath: receiver, assetId: release.manifest.id }, studio);
  assert.deepEqual(verified.result.rows, expected);
});

test('Dashboard revisions reopen the pinned data after a newer Dataset Version is committed', { timeout: 12_000 }, async t => {
  const root = await scratch(t);
  const workspacePath = join(root, 'workspace');
  const other = join(root, 'other');
  const sourcePath = join(root, 'source.parquet');
  await fixture(sourcePath);
  let api = createHarness();
  try {
    await api.catalog.createWorkspace(workspacePath);
    await api.catalog.createWorkspace(other);
    const v1 = await api.catalog.importDataset({ workspacePath, sourcePath });
    const dataset = { datasetId: v1.datasetId, versionId: v1.id };
    const definition: DashboardDefinition = {
      name: 'Pinned analysis', dataset, spec: { plot: [{ mark: 'barY', data: { from: 'data' }, x: 'id' }] },
      layout: [{ id: 'table', kind: 'table', columns: ['id', 'label'] }],
      filters: [{ op: 'eq', column: 'label', value: 'a' }],
    };
    let studio = (await api.session((await api.launch()).ticket)).headers;
    const { token } = await api.json<{ token: string }>(studioRoutes.agentToken, { workspacePath });
    for (const path of Object.values(dashboardRoutes)) {
      assert.equal((await api.post(path, { workspacePath })).status, 403, path);
      assert.equal((await api.post(path, { workspacePath }, { Authorization: `Bearer ${token}` })).status, 403, path);
      assert.equal((await api.post(path, { workspacePath }, { Cookie: studio.Cookie })).status, 403, path);
    }
    const saved = await api.json<SavedDashboard>(dashboardRoutes.save, { workspacePath, ...definition }, studio, 201);
    assert.deepEqual(saved.spec, definition.spec);
    const next = await api.json<SavedDashboard>(dashboardRoutes.save, {
      workspacePath, ...definition, name: 'Renamed', id: saved.id, expectedRevision: 1,
    }, studio, 201);
    assert.equal(next.revision, 2);
    assert.equal((await api.json<{ code: string }>(dashboardRoutes.save, {
      workspacePath, ...definition, id: saved.id, expectedRevision: 1,
    }, studio, 409)).code, 'REVISION_CONFLICT');
    assert.deepEqual(await api.json(dashboardRoutes.list, { workspacePath }, studio), [next]);
    assert.deepEqual(await api.json(dashboardRoutes.list, { workspacePath: other }, studio), []);
    assert.equal((await api.post(dashboardRoutes.get, { workspacePath: other, id: saved.id }, studio)).status, 404);
    assert.equal((await api.post(dashboardRoutes.save, { workspacePath: other, ...definition }, studio)).status, 404);

    const pin = { workspacePath, id: saved.id, revision: 1 };
    const open = () => api.json<DashboardSession>(dashboardRoutes.openSession, pin, studio);
    const session = await open();
    assert.deepEqual(session.dataset, dataset);
    assert.equal(session.revision, 1);
    assert.deepEqual(session.columns, [{ name: 'id', type: 'INTEGER' }, { name: 'label', type: 'VARCHAR' }]);
    const query = { workspacePath, sessionId: session.sessionId, requestId: 'page', generation: 0, viewId: 'table', op: 'page' };
    const response = await api.post(dashboardRoutes.query, query, studio);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), dashboardArrowContentType);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const before = await response.bytes();
    assert.equal((await api.post(dashboardRoutes.query, { ...query, workspacePath: other }, studio)).status, 403);
    const otherStudio = (await api.session((await api.launch()).ticket)).headers;
    for (const path of [dashboardRoutes.query, dashboardRoutes.cancelQuery, dashboardRoutes.closeSession]) {
      const { requestId, sessionId } = query;
      const body = path === dashboardRoutes.query ? query : { workspacePath, sessionId, ...(path === dashboardRoutes.cancelQuery && { requestId }) };
      assert.equal((await api.post(path, body, otherStudio)).status, 403);
    }
    for (const body of [
      { ...query, sql: 'SELECT 1' }, { ...query, op: 'exec' }, { ...query, op: 'aggregate' }, { ...query, limit: 1001 },
      { ...query, viewId: 'other' }, { ...query, op: 'distinct', column: 'missing' },
      { ...query, filters: [{ op: 'eq', column: 'missing', value: 1 }] },
      { ...query, filters: [{ op: 'dateRange', column: 'label', from: '2026-12-01' }] },
    ]) assert.equal((await api.post(dashboardRoutes.query, body, studio)).status, 422, JSON.stringify(body));
    assert.equal((await api.post(dashboardRoutes.openSession, {
      workspacePath, draft: { ...definition, layout: [{ id: 'bad', kind: 'table', columns: ['unknown'] }] },
    }, studio)).status, 422);
    assert.equal((await api.post(dashboardRoutes.openSession, { workspacePath, id: saved.id }, studio)).status, 422);

    const pipeline = await api.catalog.registerPipeline(workspacePath, {
      name: 'New Dataset Version', input: dataset, output: { kind: 'existing', datasetId: v1.datasetId },
      sql: 'SELECT id + 100 AS id, label FROM data',
      contract: [{ id: 'required', kind: 'not-null', column: 'label', severity: 'error' }],
    });
    let run = await api.catalog.startRun(workspacePath, {
      pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'operator', idempotencyKey: 'dashboard-v2',
    });
    while (['running', 'validating'].includes(run.status)) {
      await delay(20, undefined, { signal: t.signal });
      run = await api.catalog.getRun(workspacePath, run.id);
    }
    assert.equal(run.status, 'awaiting_approval');
    const v2 = (await api.catalog.approveRun(workspacePath, run.id, 'operator')).output!;
    assert.equal(v2.version, 2);
    assert.equal(v2.datasetId, v1.datasetId);

    api.shutdown.abort();
    await api.catalog.close();
    api = createHarness();
    studio = (await api.session((await api.launch()).ticket)).headers;
    assert.deepEqual(await api.json(dashboardRoutes.get, pin, studio), saved);
    const reopened = await open();
    assert.deepEqual(reopened.dataset, dataset);
    const freshQuery = { ...query, sessionId: reopened.sessionId };
    const fixed = await api.post(dashboardRoutes.query, freshQuery, studio);
    assert.equal(fixed.status, 200);
    assert.deepEqual(await fixed.bytes(), before);
    const draft = await api.json<DashboardSession>(dashboardRoutes.openSession, {
      workspacePath, draft: { ...definition, dataset: { datasetId: v2.datasetId, versionId: v2.id } },
    }, studio);
    const changed = await api.post(dashboardRoutes.query, { ...query, sessionId: draft.sessionId }, studio);
    assert.equal(changed.status, 200);
    assert.notDeepEqual(await changed.bytes(), before);
    const close = { workspacePath, sessionId: reopened.sessionId };
    assert.equal((await api.post(dashboardRoutes.closeSession, close, studio)).status, 204);
    assert.equal((await api.post(dashboardRoutes.closeSession, close, studio)).status, 204);
    assert.equal((await api.post(dashboardRoutes.query, freshQuery, studio)).status, 404);
  } finally {
    api.shutdown.abort();
    await api.catalog.close();
  }
});

test('Dashboard HTTP aborts disconnected, superseded, explicitly cancelled and abandoned requests', { timeout: 12_000 }, async t => {
  const started = new Map<string, () => void>();
  let signalDisconnected!: (reason: unknown) => void;
  const serverAbort = new Promise<unknown>(resolve => { signalDisconnected = resolve; });
  const run: typeof runDashboardQuery = async (data, input, signal) => {
    if (input.requestId === 'fresh') return runDashboardQuery(data, input, signal);
    assert.ok(started.has(input.requestId));
    started.get(input.requestId)!();
    if (!signal.aborted) await once(signal, 'abort');
    if (input.requestId === 'disconnect') signalDisconnected(signal.reason);
    signal.throwIfAborted();
    throw new Error('Expected cancellation');
  };
  const root = await scratch(t);
  const sourcePath = join(root, 'source.parquet');
  const workspacePath = join(root, 'workspace');
  await fixture(sourcePath);
  let address = '';
  const api = createHarness(undefined, run, () => address);
  const server = createAdaptorServer({ fetch: api.app.fetch, overrideGlobalObjects: false });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const listening = server.address();
    assert.ok(listening && typeof listening === 'object');
    address = `127.0.0.1:${listening.port}`;
    await api.catalog.createWorkspace(workspacePath);
    const version = await api.catalog.importDataset({ workspacePath, sourcePath });
    const studio = (await api.session((await api.launch()).ticket)).headers;
    const { sessionId } = await api.json<DashboardSession>(dashboardRoutes.openSession, { workspacePath, draft: {
      name: 'Draft', dataset: { datasetId: version.datasetId, versionId: version.id }, spec: {}, filters: [],
      layout: [{ id: 'table', kind: 'table', columns: ['id'] }],
    } }, studio);
    const scoped = { workspacePath, sessionId };
    const query = { ...scoped, generation: 0, viewId: 'table', op: 'page' };
    const request = async (requestId: string, via: (body: unknown) => Promise<Response>, generation = 0) => {
      const ready = new Promise<void>(resolve => { started.set(requestId, resolve); });
      const response = via({ ...query, requestId, generation });
      await ready;
      return { response };
    };
    const viaApp = async (body: unknown) => api.post(dashboardRoutes.query, body, studio);
    const disconnected = new AbortController();
    const { response: disconnectedQuery } = await request('disconnect', body => fetch(`http://${address}${dashboardRoutes.query}`, {
      method: 'POST', headers: { ...studio, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: disconnected.signal,
    }));
    const clientAbort = assert.rejects(disconnectedQuery, { name: 'AbortError' });
    disconnected.abort();
    await clientAbort;
    assert.match(String(await serverAbort), /client connection prematurely closed/i);

    const held = await Promise.all(['a', 'b', 'c', 'd'].map(id => request(id, viaApp, 1)));
    assert.equal((await viaApp({ ...query, generation: 1, requestId: 'excess' })).status, 429);
    assert.equal((await viaApp({ ...query, generation: 2, requestId: 'fresh' })).status, 200);
    for (const { response: pending } of held) {
      const response = await pending;
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'DASHBOARD_QUERY_SUPERSEDED');
    }
    assert.equal((await viaApp({ ...query, requestId: 'obsolete' })).status, 409);

    const { response: cancelled } = await request('cancel', viaApp, 2);
    assert.equal((await api.post(dashboardRoutes.cancelQuery, { ...scoped, requestId: 'cancel' }, studio)).status, 204);
    assert.equal((await cancelled).status, 499);
    const { response: closed } = await request('close', viaApp, 2);
    assert.equal((await api.post(dashboardRoutes.closeSession, scoped, studio)).status, 204);
    assert.equal((await closed).status, 499);
  } finally {
    api.shutdown.abort();
    if ('closeAllConnections' in server) server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await api.catalog.close();
  }
});

test('Workspace SSE refreshes on connect, changes, and reconnect, and closes on shutdown', { timeout: 8_000 }, async t => {
  const root = await scratch(t);
  const api = createHarness();
  try {
    const workspacePath = join(root, 'workspace');
    const { id } = await api.json<Workspace>(routes.createWorkspace, { path: workspacePath }, undefined, 201);
    const path = `${studioRoutes.events}?${new URLSearchParams({ workspacePath })}`;
    const studio = (await api.session((await api.launch()).ticket)).headers;
    const sourcePath = join(root, 'source.parquet');
    await fixture(sourcePath);
    const stream = await api.get(path, studio);
    assert.match(stream.headers.get('Content-Type') ?? '', /^text\/event-stream/);
    assert.ok(stream.body);
    const reader = stream.body.getReader();
    const update = `event: update\ndata: ${JSON.stringify({ workspaceId: id })}\n\n`;
    try {
      assert.equal(new TextDecoder().decode((await reader.read()).value), update);
      await api.json(routes.importDataset, { workspacePath, sourcePath }, studio, 201);
      assert.equal(new TextDecoder().decode((await reader.read()).value), update);
    } finally {
      await reader.cancel();
    }
    const reconnected = await api.get(path, { ...studio, 'Last-Event-ID': 'old-connection' });
    assert.ok(reconnected.body);
    const refreshed = reconnected.body.getReader();
    assert.equal(new TextDecoder().decode((await refreshed.read()).value), update);
    api.shutdown.abort();
    assert.equal((await refreshed.read()).done, true);
  } finally {
    api.shutdown.abort();
    await api.catalog.close();
  }
});
