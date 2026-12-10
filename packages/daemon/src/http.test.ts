import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { protocolVersion, routes } from '@data-governor/protocol';
import type { AssetManifest, DatasetProfile, DatasetVersion, ImportedAsset, PipelineInput, PipelineRevision, QualityReport, QueryResult, Run, SavedQuery, Workspace } from '@data-governor/protocol';
import { feedbackInboxSchema, feedbackRoutes, feedbackSchema } from '@data-governor/protocol/feedback';
import { studioRoutes, workspaceContentsSchema } from '@data-governor/protocol/studio';
import type { AssetRelease } from '@data-governor/protocol/studio';
import { createApp } from './http.ts';

const host = '127.0.0.1:4100';
const origin = `http://${host}`;
const operatorToken = 'private-operator-test-token';
const operator = { Authorization: `Bearer ${operatorToken}` };
const compute = { profileDataset, runQuery, transformDataset, verifyDataset };

function createHarness(studioDirectory?: string) {
  const catalog = new Catalog(compute);
  const shutdown = new AbortController();
  const health = { protocolVersion, instanceId: randomUUID(), pid: process.pid } as const;
  const app = createApp({ health, token: operatorToken, authority: () => host, catalog, runQuery, shutdown, inFlight: new Set(), studioDirectory });
  const get = (path: string, headers: Record<string, string> = operator) => app.request(`${origin}${path}`, { headers: { Host: host, ...headers } });
  const post = (path: string, body: unknown, headers: Record<string, string> = operator) => app.request(`${origin}${path}`, {
    method: 'POST', headers: { Host: host, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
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
  async function session(ticket: string) {
    const response = await post(studioRoutes.session, { ticket }, { Origin: origin });
    assert.equal(response.status, 204);
    const setCookie = response.headers.get('Set-Cookie');
    assert.ok(setCookie);
    return { setCookie, headers: { Cookie: setCookie.split(';')[0], Origin: origin } };
  }
  return { catalog, shutdown, get, post, json, launch, session };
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

async function fixture(path: string) {
  const db = await DuckDBInstance.create(':memory:');
  const connection = await db.connect();
  try {
    await connection.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, 'b')) AS sample(id, label))
      TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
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
    db.exec('DROP TABLE feedback; DROP TABLE pi_sessions; PRAGMA user_version = 3');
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
