import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runQuery } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { apiPrefix, protocolVersion } from '@data-governor/protocol';
import type { ProjectDefinition } from '@data-governor/protocol/project';
import { studioRoutes } from '@data-governor/protocol/studio';
import { createApp } from './http.ts';

test('live grants constrain a published page, require a host origin and expire or revoke independently', async context => {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), 'dg-live-'));
  const catalog = new Catalog();
  const shutdown = new AbortController();
  const token = randomUUID();
  const host = '127.0.0.1:4190';
  const origin = `http://${host}`;
  const endpoint = `${apiPrefix}/projects/live`;
  let stop: (() => Promise<void>) | undefined;
  context.after(async () => {
    shutdown.abort();
    await stop?.();
    await catalog.close();
    await rm(runtimeDirectory, { recursive: true, force: true, maxRetries: 3 });
  });
  const app = createApp({
    health: { protocolVersion, instanceId: randomUUID(), pid: process.pid }, authority: () => host,
    token, catalog, platform: catalog, shutdown, runQuery, inFlight: new Set(), runtimeDirectory,
    onClose(close) { stop = close; },
  });
  const workspacePath = join(runtimeDirectory, 'workspace');
  await catalog.createWorkspace(workspacePath);
  const definition: ProjectDefinition = {
    name: 'Released', description: 'private', analyses: [], metrics: [], bindings: {}, automations: [],
    views: ['approved', 'private'].map(id => ({
      id, title: id, version: 1, blocks: [{ id, title: id, type: 'text', text: id, width: 3, locked: false }],
    })),
  };
  const draft = await catalog.saveProject(workspacePath, definition);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(origin + path, {
    method: 'POST', body: JSON.stringify(body), headers: { Host: host, 'Content-Type': 'application/json', ...headers },
  });
  const operator = { Authorization: `Bearer ${token}` };
  const launch = await post(studioRoutes.launch, {}, operator);
  const ticket = new URLSearchParams(new URL((await launch.json()).url).hash.slice(1)).get('ticket');
  const session = await post(studioRoutes.session, { ticket }, { Origin: origin });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(cookie);
  const headers = { Cookie: cookie, Origin: origin };
  const identity = { workspacePath, id: draft.id };
  const share = { ...identity, revision: draft.revision, viewId: 'approved', origin: 'https://reports.example.org' };
  const create = () => post(`${endpoint}/create`, share, headers);
  assert.equal((await post(`${endpoint}/create`, share, operator)).status, 403);
  assert.equal((await create()).status, 403);
  await catalog.publishProject(workspacePath, draft.id, draft.revision);
  await catalog.saveProject(workspacePath, { ...definition, id: draft.id, expectedRevision: draft.revision, name: 'private draft' });
  for (const invalid of ['*', 'https://*.example.org', 'https://reports.example.org/a', 'http://example.org']) {
    assert.equal((await post(`${endpoint}/create`, { ...share, origin: invalid }, headers)).status, 422);
  }
  const response = await create();
  assert.equal(response.status, 201);
  const grant = await response.json();
  const address = new URL(grant.url);
  const secret = address.hash.slice(1);
  assert.ok(secret);
  const wrongOrigin = await app.request(origin + address.pathname, {
    headers: { Host: host, 'Sec-Fetch-Dest': 'iframe', Referer: 'https://other.example.org/' },
  });
  assert.equal(wrongOrigin.status, 403);
  const read = (url: URL, key = url.hash.slice(1)) => app.request(`${origin}${url.pathname}/data`, {
    headers: { Host: host, 'X-DG-Live': key, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal((await read(address, '')).status, 403);
  const result = await (await read(address)).json();
  assert.equal(result.project.name, 'Released');
  assert.deepEqual(result.project.views.map((item: { id: string }) => item.id), ['approved']);
  assert.doesNotMatch(JSON.stringify(result), /private|workspace/i);
  const list = await post(`${endpoint}/list`, identity, headers);
  assert.ok(!(await list.text()).includes(secret));
  assert.equal((await post(`${endpoint}/revoke`, { ...identity, grantId: grant.grantId }, headers)).status, 204);
  assert.equal((await read(address)).status, 403);
  const next = await (await create()).json();
  assert.equal((await read(new URL(next.url), secret)).status, 403);
  context.mock.timers.enable({ apis: ['Date'], now: next.expiresAt });
  assert.equal((await read(new URL(next.url))).status, 403);
  assert.deepEqual(await (await post(`${endpoint}/list`, identity, headers)).json(), []);
});
