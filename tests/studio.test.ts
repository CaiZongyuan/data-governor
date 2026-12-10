import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { routes } from '@data-governor/protocol';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));

test('Studio authorizes and approves, while scoped CLI Agents register drafts and collect an independently verifiable Asset', { timeout: 60_000 }, async () => {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-studio-'));
  const env = { ...process.env, DG_HOME: join(root, 'runtime-home'), DG_AGENT_TOKEN: undefined };
  const workspacePath = join(root, 'producer');
  const receiver = join(root, 'receiver');
  const packageDirectory = join(root, 'release');
  const download = join(root, 'download');
  const cliCall = async (args: string[], token?: string) => {
    const output = await run(process.execPath, [cli, '--json', ...args], {
      env: { ...env, DG_AGENT_TOKEN: token }, timeout: 20_000, windowsHide: true,
    });
    return JSON.parse(output.stdout);
  };

  try {
    const parquet = join(root, 'input.parquet');
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      await connection.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, NULL), (3, 'c')) AS sample(id, label))
        TO ${quotedString(parquet.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }

    await cliCall(['workspace', 'create', workspacePath]);
    await cliCall(['workspace', 'create', receiver]);
    const imported = await cliCall(['dataset', 'import', parquet, '--workspace', workspacePath]);
    const dataset = { datasetId: imported.datasetId, versionId: imported.id };
    const { token } = await cliCall(['agent', 'token', '--workspace', workspacePath]);
    const profile = await cliCall(['dataset', 'profile', `${dataset.datasetId}@${dataset.versionId}`, '--workspace', workspacePath], token);
    assert.equal(profile.rowCount, 3);
    await assert.rejects(() => cliCall(['catalog', 'list', '--workspace', receiver], token));
    await assert.rejects(() => cliCall(['dataset', 'import', parquet, '--workspace', workspacePath], token));
    await assert.rejects(() => cliCall(['studio', 'open'], token));

    const inputFile = join(root, 'pipeline.json');
    await writeFile(inputFile, JSON.stringify({
      name: 'Remove missing labels', input: dataset, output: { kind: 'existing', datasetId: dataset.datasetId },
      sqlFile: 'transform.sql', contract: [{ id: 'label-present', severity: 'error', kind: 'not-null', column: 'label' }],
    }));
    await writeFile(join(root, 'transform.sql'), 'SELECT * FROM data WHERE label IS NOT NULL');
    const pipeline = await cliCall(['resource', 'register', inputFile, '--workspace', workspacePath], token);
    const link = await cliCall(['show', `pipeline:${pipeline.id}`, '--revision', String(pipeline.revision), '--workspace', workspacePath], token);
    assert.equal(link.resource.id, pipeline.id);
    assert.match(link.uri, /^open-data:/);
    assert.equal(new URL(link.url).hash, '');

    const launch = new URL((await cliCall(['studio', 'open', '--workspace', workspacePath])).url);
    const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
    assert.ok(ticket);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(new URL(path, launch.origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launch.origin, ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const session = await post(studioRoutes.session, { ticket });
    assert.ok(session.ok);
    const cookie = session.headers.get('Set-Cookie');
    assert.ok(cookie);
    assert.match(cookie, /HttpOnly/i);
    assert.equal((await post(studioRoutes.session, { ticket })).ok, false);
    const credentials = { Cookie: cookie.split(';', 1)[0] };
    assert.equal((await post(routes.createWorkspace, { path: workspacePath }, { ...credentials, Origin: 'http://localhost:10001' })).status, 403);
    const agentHeaders = { Authorization: `Bearer ${token}` };
    const edit = {
      workspacePath, id: pipeline.id, expectedRevision: pipeline.revision, name: pipeline.name,
      input: pipeline.input, output: pipeline.output, sql: pipeline.sql, contract: pipeline.contract,
    };
    assert.equal((await post(studioRoutes.registerPipeline, edit, agentHeaders)).status, 201);
    const stale = await post(studioRoutes.registerPipeline, edit, agentHeaders);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'REVISION_CONFLICT');

    const studio = async (path: string, body: unknown) => {
      const response = await post(path, body, credentials);
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify(value));
      return value;
    };
    const work = { workspacePath, pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'operator', idempotencyKey: 'studio-review' };
    assert.equal((await post(studioRoutes.startRun, work, agentHeaders)).status, 403);
    const started = await studio(studioRoutes.startRun, work);
    let candidate = started;
    for (let poll = 0; poll < 80 && ['running', 'validating'].includes(candidate.status); poll++) {
      await delay(50);
      candidate = await studio(studioRoutes.getRun, { workspacePath, runId: started.id });
    }
    assert.equal(candidate.status, 'awaiting_approval');
    assert.equal(candidate.report.rowCount, 2);
    const agentRun = await cliCall(['run', 'status', started.id, '--workspace', workspacePath], token);
    assert.equal(agentRun.status, 'awaiting_approval');
    const approval = { workspacePath, runId: started.id, approvedBy: 'reviewer' };
    assert.equal((await post(studioRoutes.approveRun, approval, agentHeaders)).status, 403);
    const approved = await studio(studioRoutes.approveRun, approval);
    assert.equal(approved.output.version, 2);
    const query = await studio(studioRoutes.saveQuery, {
      workspacePath, name: 'Approved labels', dataset: { datasetId: approved.output.datasetId, versionId: approved.output.id },
      sql: 'SELECT label FROM data ORDER BY id',
    });
    const exportRequest = {
      workspacePath, queryId: query.id, revision: query.revision, directory: packageDirectory, approvedBy: 'publisher',
      rights: { source: 'Synthetic Studio test', license: 'CC0-1.0', redistribution: 'allowed' },
    };
    assert.equal((await post(studioRoutes.exportAsset, exportRequest, agentHeaders)).status, 403);
    const release = await studio(studioRoutes.exportAsset, exportRequest);
    const copy = await cliCall(['asset', 'download', release.manifest.id, '--workspace', workspacePath, '--out', download], token);
    const accepted = await studio(studioRoutes.importAsset, { workspacePath: receiver, directory: copy.directory });
    assert.deepEqual(await studio(studioRoutes.importAsset, { workspacePath: receiver, directory: copy.directory }), accepted);
    assert.notEqual(accepted.version.id, approved.output.id);
    const verified = await studio(studioRoutes.verifyAsset, { workspacePath: receiver, assetId: accepted.assetId });
    assert.equal(verified.report.passed, true);
    assert.deepEqual(verified.result.rows, [['a'], ['c']]);

    const eventUrl = new URL(studioRoutes.events, launch.origin);
    eventUrl.searchParams.set('workspacePath', workspacePath);
    const events = await fetch(eventUrl, { headers: credentials, signal: AbortSignal.timeout(4000) });
    assert.match(events.headers.get('Content-Type') ?? '', /text\/event-stream/);
    const reader = events.body?.getReader();
    assert.ok(reader);
    try {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      assert.match(new TextDecoder().decode(chunk.value), /event:|data:/);
    } finally {
      await reader.cancel();
    }
    await cliCall(['daemon', 'stop']);
    const reopened = await cliCall(['query', 'saved', query.id, '--revision', String(query.revision), '--workspace', workspacePath]);
    assert.deepEqual(reopened.rows, [['a'], ['c']]);
    await assert.rejects(() => cliCall(['catalog', 'list', '--workspace', workspacePath], token));
    const { token: renewedToken } = await cliCall(['agent', 'token', '--workspace', workspacePath]);
    const reopenedRun = await cliCall(['run', 'status', started.id, '--workspace', workspacePath], renewedToken);
    assert.equal(reopenedRun.output.id, approved.output.id);
  } finally {
    await cliCall(['daemon', 'stop']).catch(() => {});
    assert.equal(dirname(root), temp);
    await rm(root, { force: true, recursive: true, maxRetries: 3 });
  }
});
