import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { statusDaemon, stopDaemon } from '@data-governor/client';
import { routes } from '@data-governor/protocol';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

async function waitFor(read, description, timeout = 20_000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function openPage(socketUrl) {
  const socket = new WebSocket(socketUrl);
  await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
  let nextId = 0;
  async function command(method, params) {
    const id = ++nextId;
    const signal = AbortSignal.timeout(10_000);
    const response = new Promise((resolve, reject) => {
      socket.addEventListener('message', function onMessage(event) {
        const message = JSON.parse(event.data);
        if (message.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (message.error) reject(new Error(`${method} failed.`));
        else resolve(message.result);
      }, { signal });
      signal.addEventListener('abort', () => reject(new Error(`${method} timed out.`)), { once: true });
    });
    socket.send(JSON.stringify({ id, method, params }));
    return response;
  }
  return {
    command,
    close: () => socket.close(),
    async evaluate(expression) {
      const reply = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.equal(reply.exceptionDetails, undefined, 'Evaluation in Studio failed.');
      return reply.result.value;
    },
  };
}

if (process.platform !== 'win32') throw new Error('Run the package smoke test on Windows.');
const executable = process.argv[2] ?? await readFile(new URL('../dist/latest-win-x64.txt', import.meta.url), 'utf8');
for (const filename of ['supervisor.py', 'windows_job.py']) {
  const source = new URL(`../../../packages/daemon/src/python/${filename}`, import.meta.url);
  const packaged = join(dirname(executable), 'resources', 'backend', 'packages', 'daemon', 'src', filename);
  assert.deepEqual(await readFile(packaged), await readFile(source));
}
const systemRoot = process.env.SystemRoot;
assert.ok(systemRoot);
const temp = resolve(tmpdir());
const home = await mkdtemp(join(temp, 'data-governor-desktop-'));
process.env.DG_HOME = home;
delete process.env.DG_AGENT_TOKEN;
const env = { ...process.env, PATH: join(systemRoot, 'System32'), NODE_OPTIONS: undefined, NODE_PATH: undefined };
const portFile = join(home, 'desktop', 'DevToolsActivePort');
const workspace = join(home, 'workspace');
const parquet = join(home, 'tiny.parquet');
const processes = [];
const pages = [];

async function launch() {
  await rm(portFile, { force: true });
  const child = spawn(executable, ['--remote-debugging-port=0'], { cwd: home, env, windowsHide: true, stdio: 'ignore' });
  processes.push(child);
  child.once('error', error => console.error(error.message));
  const port = await waitFor(async () => {
    assert.equal(child.exitCode, null, 'Desktop exited during startup.');
    return Number(await readFile(portFile, 'utf8').then(text => text.split('\n')[0], () => ''));
  }, 'the packaged Desktop');
  const target = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
    return (await response.json()).find(item => item.type === 'page' && item.url.includes('/studio/'));
  }, 'the production Studio page');
  const page = await openPage(target.webSocketDebuggerUrl);
  pages.push(page);
  await waitFor(() => page.evaluate('Boolean(document.querySelector("button"))'), 'Studio to render');
  return { page, child };
}

function studioPost(page, path, body) {
  return page.evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(path)}, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))},
    });
    return { status: response.status, body: await response.json() };
  })()`);
}

function cli(args, timeout = 20_000) {
  const path = fileURLToPath(new URL('../../../packages/cli/src/cli.ts', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [path, '--json', ...args], { env, windowsHide: true, timeout, encoding: 'utf8' }));
}

try {
  const fixture = await DuckDBInstance.create(':memory:');
  const db = await fixture.connect();
  try {
    await db.run(`COPY (SELECT * FROM (VALUES (17), (18)) AS fixture(id)) TO ${quotedString(parquet.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    db.closeSync();
    fixture.closeSync();
  }

  const first = await launch();
  const health = await statusDaemon();
  assert.ok(health);
  assert.notEqual(health.pid, first.child.pid);
  assert.deepEqual(await first.page.evaluate('[location.hash, typeof require, typeof process, document.cookie]'), ['', 'undefined', 'undefined', '']);
  assert.equal(await first.page.evaluate('window.open("https://example.invalid") === null'), true);
  assert.equal(await first.page.evaluate('fetch("https://example.invalid").then(() => false, () => true)'), true);
  await first.page.evaluate('location.assign("https://example.invalid")');
  assert.equal(await first.page.evaluate('location.pathname'), '/studio/');
  const duplicate = spawn(executable, [], { cwd: home, env, windowsHide: true, stdio: 'ignore' });
  processes.push(duplicate);
  assert.deepEqual(await once(duplicate, 'exit', { signal: AbortSignal.timeout(10_000) }), [0, null]);
  assert.deepEqual(await statusDaemon(), health);

  const created = await studioPost(first.page, routes.createWorkspace, { path: workspace });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const imported = cli(['dataset', 'import', parquet, '--workspace', workspace]);
  const dataset = { datasetId: imported.datasetId, versionId: imported.id };
  const pipeline = await studioPost(first.page, studioRoutes.registerPipeline, {
    workspacePath: workspace, name: 'Desktop smoke', input: dataset, output: { kind: 'existing', datasetId: dataset.datasetId },
    sql: 'SELECT id, (SELECT sum(hash(i)) FROM range(450000000) AS t(i)) AS checksum FROM data',
    contract: [{ id: 'id-present', severity: 'error', kind: 'not-null', column: 'id' }],
  });
  assert.equal(pipeline.status, 201, JSON.stringify(pipeline.body));
  const started = await studioPost(first.page, studioRoutes.startRun, {
    workspacePath: workspace, pipelineId: pipeline.body.id, revision: pipeline.body.revision,
    authorizedBy: 'Desktop smoke', idempotencyKey: 'desktop-smoke',
  });
  assert.equal(started.status, 202);
  assert.equal(started.body.status, 'running');
  await closeWindow(first);
  assert.deepEqual(await statusDaemon(), health);
  const stillRunning = cli(['run', 'status', started.body.id, '--workspace', workspace]);
  assert.ok(['running', 'validating'].includes(stillRunning.status), 'The Run must still be in progress after Desktop closes.');

  const reopened = await launch();
  assert.deepEqual(await statusDaemon(), health);
  const candidate = await waitFor(async () => {
    const run = await studioPost(reopened.page, studioRoutes.getRun, { workspacePath: workspace, runId: started.body.id });
    assert.equal(run.status, 200);
    return ['running', 'validating'].includes(run.body.status) ? undefined : run.body;
  }, 'the candidate', 30_000);
  assert.equal(candidate.status, 'awaiting_approval');
  assert.equal(candidate.report.rowCount, 2);
  if (process.env.DG_TEST_PYTHON) {
    const script = fileURLToPath(new URL('../../../tests/fixtures/python-pipeline.py', import.meta.url));
    const hash = createHash('sha256').update(await readFile(script)).digest('hex');
    const { environmentId, scriptSha256, environmentSha256 } = cli(['python', 'prepare', script, '--python', process.env.DG_TEST_PYTHON,
      '--script-sha256', hash, '--author', 'Desktop smoke', '--workspace', workspace], 120_000);
    const python = await studioPost(reopened.page, studioRoutes.registerPipeline, {
      workspacePath: workspace, name: 'Packaged Python', input: dataset, output: { kind: 'new', name: 'Packaged Python output' },
      python: { environmentId, scriptSha256, environmentSha256 },
      contract: [{ id: 'id-present', severity: 'error', kind: 'not-null', column: 'id' }],
    });
    assert.equal(python.status, 201, JSON.stringify(python.body));
    const execution = await studioPost(reopened.page, studioRoutes.startRun, {
      workspacePath: workspace, pipelineId: python.body.id, revision: python.body.revision,
      executor: 'python', authorizedBy: 'Desktop smoke', idempotencyKey: 'desktop-python-smoke',
    });
    assert.equal(execution.status, 202, JSON.stringify(execution.body));
    const pythonCandidate = await waitFor(async () => {
      const run = await studioPost(reopened.page, studioRoutes.getRun, { workspacePath: workspace, runId: execution.body.id });
      assert.equal(run.status, 200);
      return ['running', 'validating'].includes(run.body.status) ? undefined : run.body;
    }, 'the packaged Python candidate', 30_000);
    assert.equal(pythonCandidate.status, 'awaiting_approval', JSON.stringify(pythonCandidate.error));
    assert.equal(pythonCandidate.report.rowCount, 2);
    console.log('Packaged Daemon prepared and ran the Windows Python supervisor.');
  }
  await reopened.page.evaluate(`location.href = ${JSON.stringify(`/studio/?workspace=${encodeURIComponent(workspace)}&view=dashboard`)}`);
  await waitFor(() => reopened.page.evaluate('Boolean(document.querySelector("main h1")?.innerText.includes("Dashboard"))'), 'the Dashboard view');
  await closeWindow(reopened);
  assert.deepEqual(await statusDaemon(), health);

  assert.equal(await stopDaemon(), true);
  const { running, ...cliDaemon } = cli(['daemon', 'start']);
  assert.equal(running, true);
  assert.notEqual(cliDaemon.instanceId, health.instanceId);
  const attached = await launch();
  assert.deepEqual(await statusDaemon(), cliDaemon);
  await waitFor(() => attached.page.evaluate(`Array.from(document.querySelectorAll('button.resource-row'))
    .some(button => button.textContent.includes(${JSON.stringify(workspace)}))`), 'the workspace in Desktop history after a Daemon restart');
  const contents = await studioPost(attached.page, studioRoutes.contents, { workspacePath: workspace });
  assert.equal(contents.status, 200);
  assert.equal(contents.body.runs.find(run => run.id === candidate.id)?.status, 'awaiting_approval');
  await closeWindow(attached);
  assert.deepEqual(await statusDaemon(), cliDaemon);
  console.log('Packaged Desktop completed a Run across window closure, reopened Dashboard, and connected to a CLI-started Daemon.');
} finally {
  for (const page of pages) page.close();
  for (const child of processes) if (child.exitCode === null) child.kill();
  await stopDaemon();
  assert.equal(dirname(home), temp);
  await rm(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 200 });
}

async function closeWindow({ page, child }) {
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
  const [, exit] = await Promise.all([page.command('Page.close'), exited]);
  assert.deepEqual(exit, [0, null]);
}
