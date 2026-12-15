import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runQuery } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { AppError, protocolVersion } from '@data-governor/protocol';
import { projectRoutes } from '@data-governor/protocol/project';
import { studioRoutes } from '@data-governor/protocol/studio';
import { createApp } from './http.ts';
import { compileProjectView } from './project-compile.ts';

test('compiling an interactive TSX view never evaluates it and never interpolates source into markup', async () => {
  const source = `import { useState } from 'react';
    throw new Error('browser-only');
    export default function View({rows}: {rows: number[][]}) {
      const [count, update] = useState(rows[0][0]);
      return <button onClick={() => update(count + 1)}>{count}{'</script><p>marker</p>'}</button>;
    }`;
  const result = await compileProjectView(source);
  assert.equal(result.html.match(/<\/script>/gi)?.length, 1);
  assert.doesNotMatch(result.html, /marker|browser-only/);
  assert.match(result.html, /connect-src 'none'/);
  assert.match(result.html, /default-src 'none'/);
  const nonce = result.html.match(/script-src 'nonce-([^']+)'/)?.[1];
  assert.ok(nonce && result.html.includes(`<script nonce="${nonce}">`));
  assert.ok(!(await compileProjectView(source)).html.includes(nonce));
});

test('the TSX compiler accepts only React dependencies and valid, bounded view modules', async () => {
  for (const source of [
    '', ' '.repeat(5001), 'export default <button>', 'export function Other() {}',
    `import 'node:path'; export default () => <p />`,
    `import '../package.json'; export default () => <p />`,
    `import unused from 'fs'; export default () => <p />`,
    `import 'react-dom'; export default () => <p />`,
    `export default () => import('https://example.invalid/module')`,
  ]) {
    await assert.rejects(compileProjectView(source), (error: unknown) => error instanceof AppError && error.status === 400, source);
  }
});

test('the compile route requires a Studio session and a bounded TSX source', async context => {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), 'dg-compile-'));
  const catalog = new Catalog();
  const shutdown = new AbortController();
  const token = randomUUID();
  const host = '127.0.0.1:4190';
  const origin = `http://${host}`;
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
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(origin + path, {
    method: 'POST', body: JSON.stringify(body), headers: { Host: host, 'Content-Type': 'application/json', ...headers },
  });
  const operator = { Authorization: `Bearer ${token}` };
  const source = 'export default function View({rows}) { return <p>{rows.length}</p>; }';
  assert.equal((await post(projectRoutes.compile, { source })).status, 401);
  assert.equal((await post(projectRoutes.compile, { source }, operator)).status, 403);
  const launch = await post(studioRoutes.launch, {}, operator);
  const ticket = new URLSearchParams(new URL((await launch.json()).url).hash.slice(1)).get('ticket');
  const session = await post(studioRoutes.session, { ticket }, { Origin: origin });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  assert.ok(cookie);
  const headers = { Cookie: cookie, Origin: origin };
  assert.equal((await post(projectRoutes.compile, { source: 'x'.repeat(5001) }, headers)).status, 422);
  const result = await post(projectRoutes.compile, { source }, headers);
  assert.equal(result.status, 200);
  assert.match((await result.json()).html, /Content-Security-Policy/);
});
