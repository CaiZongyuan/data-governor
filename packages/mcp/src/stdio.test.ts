import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportAsset } from '@data-governor/asset';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { errorSchema } from '@data-governor/protocol';
import { learnRoutes } from '@data-governor/protocol/learn';
import type { LearningState } from '@data-governor/protocol/learn';
import { lessons } from '@data-governor/protocol/lessons';
import { exercises } from '@data-governor/protocol/northstar';
import { projectSchema } from '@data-governor/protocol/project';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../cli/src/cli.ts', import.meta.url));
const entry = fileURLToPath(new URL('./main.ts', import.meta.url));

function expectError(result: CallToolResult, code: string): void {
  assert.equal(result.isError, true);
  assert.equal(errorSchema.parse(result.structuredContent).code, code);
}

async function createFixture(root: string, workspacePath: string, otherPath: string) {
  const source = join(root, 'input data.parquet');
  const engine = await DuckDBInstance.create(':memory:');
  const connection = await engine.connect();
  try {
    await connection.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, 'b'), (3, NULL)) AS sample(id, label))
      TO ${quotedString(source.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    engine.closeSync();
  }

  const catalog = new Catalog({ profileDataset, runQuery, transformDataset, verifyDataset });
  try {
    const workspace = await catalog.createWorkspace(workspacePath);
    await catalog.createWorkspace(otherPath);
    const version = await catalog.importDataset({ workspacePath, sourcePath: source });
    const dataset = { datasetId: version.datasetId, versionId: version.id };
    const pipeline = await catalog.registerPipeline(workspacePath, {
      name: 'Keep labels', input: dataset, output: { kind: 'existing', datasetId: version.datasetId },
      sql: 'SELECT * FROM data WHERE label IS NOT NULL',
      contract: [{ id: 'label-required', severity: 'error', kind: 'not-null', column: 'label' }],
    });
    const started = await catalog.startRun(workspacePath, {
      pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'operator', idempotencyKey: 'mcp-test',
    });
    const deadline = performance.now() + 10_000;
    let pending = started;
    while (['running', 'validating'].includes(pending.status) && performance.now() < deadline) {
      await delay(25);
      pending = await catalog.getRun(workspacePath, started.id);
    }
    assert.equal(pending.status, 'awaiting_approval');
    const completed = await catalog.approveRun(workspacePath, started.id, 'operator');
    assert.ok(completed.output);
    const query = await catalog.saveQuery(workspacePath, {
      name: 'First revision', dataset, sql: 'SELECT label FROM data WHERE id >= ? ORDER BY id', parameters: [2],
    });
    const revisedQuery = await catalog.saveQuery(workspacePath, {
      id: query.id, expectedRevision: query.revision, name: 'Second revision',
      dataset: { datasetId: completed.output.datasetId, versionId: completed.output.id }, sql: 'SELECT label FROM data ORDER BY id',
    });
    const directory = join(root, 'release');
    const asset = await exportAsset(catalog, {
      workspacePath, directory, queryId: revisedQuery.id, revision: revisedQuery.revision, approvedBy: 'operator',
      rights: { source: 'Synthetic MCP test fixture', license: 'CC0-1.0', redistribution: 'allowed' },
    });
    await catalog.recordAssetRelease(workspacePath, { manifest: asset, directory });
    return { workspace, version, dataset, pipeline, completed, query, asset };
  } finally {
    catalog.close();
  }
}

test('stdio MCP uses the running Daemon and preserves fixed references and Workspace permissions', { timeout: 90_000 }, async context => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-mcp-'));
  const workspacePath = join(root, 'granted workspace');
  const otherPath = join(root, 'other workspace');
  const dgHome = join(root, 'daemon');
  const env = { ...process.env, DG_HOME: dgHome, DG_AGENT_TOKEN: undefined };
  const cliCall = async (...args: string[]) => {
    const { stdout } = await run(process.execPath, [cli, '--json', ...args], { env, timeout: 20_000, windowsHide: true });
    return JSON.parse(stdout);
  };

  const clients: Client[] = [];
  async function connect(path: string, token: string) {
    const client = new Client({ name: 'data-governor-stdio-test', version: '1.0.0' });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath, args: [entry, '--workspace', path], env: { DG_HOME: dgHome, DG_AGENT_TOKEN: token }, stderr: 'pipe',
    });
    const diagnostics: string[] = [];
    transport.stderr?.on('data', chunk => diagnostics.push(String(chunk)));
    client.onerror = error => diagnostics.push(error.message);
    await client.connect(transport);
    return {
      client, diagnostics,
      call: async (name: string, args: Record<string, unknown> = {}) => CallToolResultSchema.parse(
        await client.callTool({ name, arguments: args }),
      ),
    };
  }

  try {
    const { workspace, version, dataset, pipeline, completed, query, asset } = await createFixture(root, workspacePath, otherPath);
    await assert.rejects(
      () => run(process.execPath, [entry, '--workspace', workspacePath], { env, timeout: 5000, windowsHide: true }),
      { code: 1, stdout: '', stderr: /^UNAUTHORIZED .*DG_AGENT_TOKEN/ },
    );
    assert.deepEqual(await cliCall('daemon', 'status'), { running: false });
    const initial = await cliCall('daemon', 'start');
    const { token } = await cliCall('agent', 'token', '--workspace', workspacePath);
    const { client, call, diagnostics } = await connect(workspacePath, token);
    assert.equal(client.getServerVersion()?.name, 'data-governor');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'catalog_list', 'dataset_inspect', 'learn_feedback', 'learn_practice', 'learn_status',
      'project_analyze', 'project_get', 'project_list', 'project_save',
      'query_saved', 'query_sql', 'resource_link', 'run_status',
    ]);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.annotations?.readOnlyHint, !['learn_feedback', 'learn_practice', 'project_analyze', 'project_save'].includes(tool.name));
    }
    assert.deepEqual(tools.find(tool => tool.name === 'learn_feedback')?.inputSchema.required, ['chapter', 'revision', 'feedback']);
    assert.deepEqual(tools.find(tool => tool.name === 'learn_practice')?.inputSchema.required, ['chapter', 'revision']);
    assert.equal((await call('learn_status', { workspacePath: otherPath })).isError, true);
    assert.equal((await call('learn_feedback', { chapter: 1, revision: 1, feedback: ' ' })).isError, true);
    assert.equal((await call('learn_practice', { chapter: 1, revision: 1, action: 'approve' })).isError, true);
    assert.equal((await call('learn_practice', { chapter: 1, revision: 1, workspacePath: otherPath })).isError, true);
    assert.deepEqual(tools.find(tool => tool.name === 'query_sql')?.inputSchema.required, ['datasetId', 'versionId', 'sql']);
    assert.equal((await call('project_list', { workspacePath: otherPath })).isError, true);
    assert.equal((await call('project_save', { name: 'Missing id or revision' })).isError, true);

    await context.test('project drafts round-trip through CLI, MCP App resources and pinned Studio links', async () => {
      const uri = 'ui://data-governor/project.html';
      const { resources } = await client.listResources();
      assert.ok(resources.some(resource => resource.uri === uri && resource.mimeType === 'text/html;profile=mcp-app'));
      const response = await client.readResource({ uri });
      assert.deepEqual(tools.find(tool => tool.name === 'project_get')?._meta?.ui, { resourceUri: uri });
      assert.ok('text' in response.contents[0]);
      const html = response.contents[0].text;
      assert.match(html, /ui\/notifications\/tool-result/);
      assert.ok(!html.includes(token) && !html.includes(workspacePath));
      const created = projectSchema.parse(await cliCall('project', 'create', '--name', 'Sample', '--template', 'data',
        '--bindings', JSON.stringify({ orders: dataset }), '--workspace', workspacePath));
      assert.deepEqual((await call('project_list')).structuredContent, {
        projects: [{ id: created.id, name: created.name, revision: 1 }],
      });
      const original = await call('project_get', { id: created.id, revision: 1 });
      assert.deepEqual(original.structuredContent, created);
      const analyzed = await call('project_analyze', { id: created.id, expectedRevision: 1,
        kind: 'profile', binding: 'orders', question: 'How many records?' });
      const project = projectSchema.parse(analyzed.structuredContent);
      assert.equal(project.revision, 2);
      assert.equal(Number(project.analyses.at(-1)?.findings[0].result.rows[0][0]), 3);
      const { revision, createdAt: _createdAt, ...definition } = project;
      const draft = { ...definition, expectedRevision: revision, name: 'Revised' };
      const saved = projectSchema.parse((await call('project_save', draft)).structuredContent);
      assert.equal(saved.name, 'Revised');
      assert.equal(saved.revision, 3);
      expectError(await call('project_save', draft), 'REVISION_CONFLICT');
      const file = join(root, 'draft.json');
      await writeFile(file, JSON.stringify({ ...saved, name: 'External' }));
      const changed = await cliCall('project', 'save', file, '--workspace', workspacePath);
      assert.equal(changed.revision, 4);
      const outside = join(workspacePath, 'projects', created.id, 'project.json');
      const manifest = JSON.parse(await readFile(outside, 'utf8'));
      await writeFile(outside, JSON.stringify({ ...manifest, description: 'External draft' }));
      const registered = await cliCall('project', 'register', created.id, '--revision', '4', '--workspace', workspacePath);
      assert.equal(registered.description, 'External draft');
      assert.equal(registered.revision, 5);
      const latest = await cliCall('project', 'analyze', created.id, '--revision', '5', '--kind', 'profile', '--binding', 'orders',
        '--policy', 'latest', '--question', 'How many rows after validation?', '--workspace', workspacePath);
      assert.equal(latest.revision, 6);
      assert.equal(Number(latest.analyses.at(-1).findings[0].result.rows[0][0]), 2);
      assert.deepEqual(await cliCall('project', 'list', '--workspace', workspacePath), [latest]);
      const historic = await cliCall('project', 'get', created.id, '--revision', '1', '--workspace', workspacePath);
      assert.deepEqual(historic, created);
      const links = await call('resource_link', { resource: { kind: 'project', id: created.id, revision: 2 } });
      const shown = await cliCall('show', `project:${created.id}`, '--revision', '2', '--workspace', workspacePath);
      assert.deepEqual(links.structuredContent, { url: shown.url, uri: shown.uri });
      assert.equal(new URL(shown.url).searchParams.get('revision'), '2');
    });

    const catalog = await call('catalog_list');
    assert.equal(catalog.isError, undefined);
    assert.deepEqual(catalog.structuredContent, await cliCall('catalog', 'list', '--workspace', workspacePath));
    const inspect = await call('dataset_inspect', dataset);
    assert.deepEqual(inspect.structuredContent, {
      version, profile: { rowCount: 3, columns: [
        { name: 'id', type: 'INTEGER', missing: 0, distinct: 3 }, { name: 'label', type: 'VARCHAR', missing: 1, distinct: 2 },
      ] },
    });
    assert.deepEqual(inspect.content, [{ type: 'text', text: JSON.stringify(inspect.structuredContent) }]);
    const sqlPage = await call('query_sql', { ...dataset, sql: query.sql, parameters: [2], limit: 1, offset: 0 });
    assert.deepEqual(sqlPage.structuredContent, {
      columns: [{ name: 'label', type: 'VARCHAR' }], rows: [['b']], limit: 1, offset: 0, hasMore: true,
    });
    const savedPage = await call('query_saved', { queryId: query.id, revision: query.revision, limit: 1, offset: 1 });
    assert.deepEqual(savedPage.structuredContent, {
      columns: [{ name: 'label', type: 'VARCHAR' }], rows: [[null]], limit: 1, offset: 1, hasMore: false,
    });
    expectError(await call('query_sql', {
      ...dataset, sql: "SELECT repeat('x', 5000000) AS value FROM data", limit: 1,
    }), 'MCP_RESULT_TOO_LARGE');
    assert.deepEqual((await call('run_status', { runId: completed.id })).structuredContent, completed);

    const exactReferences = [
      { kind: 'dataset', id: dataset.datasetId, versionId: dataset.versionId },
      { kind: 'pipeline', id: pipeline.id, revision: pipeline.revision },
      { kind: 'query', id: query.id, revision: query.revision },
      { kind: 'run', id: completed.id },
      { kind: 'asset', id: asset.id },
    ];
    for (const resource of exactReferences) {
      const selectors = resource.versionId ? ['--version', resource.versionId]
        : resource.revision ? ['--revision', String(resource.revision)] : [];
      const { uri, url } = await cliCall('show', `${resource.kind}:${resource.id}`, ...selectors, '--workspace', workspacePath);
      const link = await call('resource_link', { resource });
      assert.deepEqual(link.structuredContent, { uri, url });
      assert.match(uri, new RegExp(`^open-data://workspace/${workspace.id}/${resource.kind}/${resource.id}`));
      assert.equal(new URL(url).hash, '');
    }

    assert.equal((await call('dataset_inspect', { datasetId: dataset.datasetId })).isError, true);
    assert.equal((await call('resource_link', { resource: { kind: 'query', id: query.id } })).isError, true);
    assert.equal((await call('query_sql', { ...dataset, sql: query.sql, limit: 1001 })).isError, true);
    assert.equal((await call('catalog_list', { workspacePath: otherPath })).isError, true);
    assert.equal((await call('approve_run', { runId: completed.id })).isError, true);
    expectError(await call('resource_link', { resource: { kind: 'run', id: randomUUID() } }), 'NOT_FOUND');
    expectError(await call('query_sql', { ...dataset, sql: 'DELETE FROM data' }), 'INVALID_QUERY');
    const wrong = await connect(otherPath, token);
    expectError(await wrong.call('catalog_list'), 'FORBIDDEN');
    expectError(await wrong.call('project_list'), 'FORBIDDEN');
    expectError(await wrong.call('resource_link', { resource: exactReferences[0] }), 'FORBIDDEN');
    expectError(await wrong.call('learn_status'), 'FORBIDDEN');
    expectError(await call('learn_status'), 'NOT_FOUND');

    await context.test('Studio controls coaching, delegation and draft handoff in a Mini Workspace', async () => {
      const launch = new URL((await cliCall('studio', 'open', '--workspace', workspacePath)).url);
      const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
      assert.ok(ticket);
      const headers: Record<string, string> = { Origin: launch.origin, 'Content-Type': 'application/json' };
      async function post(path: string, body: unknown) {
        const response = await fetch(new URL(path, launch.origin), {
          method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
        });
        assert.ok(response.ok, `${path} returned ${response.status}`);
        return response;
      }
      const session = await post(studioRoutes.session, { ticket });
      const cookie = session.headers.get('Set-Cookie')?.split(';', 1)[0];
      assert.ok(cookie);
      headers.Cookie = cookie;
      const created = await post(learnRoutes.create, { requestId: randomUUID(), scale: 'mini' });
      const initialState: LearningState = await created.json();
      const lessonPath = initialState.workspacePath;
      const grant = await cliCall('agent', 'token', '--workspace', lessonPath);
      const agent = await connect(lessonPath, grant.token);
      const { chapter, revision } = initialState;
      const { title, goal, question, review } = lessons[chapter - 1];
      assert.deepEqual((await agent.call('learn_status')).structuredContent, {
        chapter, revision, mode: 'solo', title, goal, tasks: { kind: 'query', question, review },
        inputs: [{ table: 'reports', alias: 'data', ...initialState.datasets.reports }], evidence: null,
      });
      async function switchMode(mode: LearningState['mode'], revision: number): Promise<LearningState> {
        const response = await post(learnRoutes.act, { workspacePath: lessonPath, chapter, revision, action: 'mode', mode });
        return response.json();
      }
      const feedback = 'Group the store amounts by reporting department.';
      expectError(await agent.call('learn_feedback', { chapter, revision, feedback }), 'FORBIDDEN');
      expectError(await agent.call('learn_practice', { chapter, revision }), 'FORBIDDEN');
      const coach = await switchMode('coach', revision);
      expectError(await agent.call('learn_practice', { chapter, revision: coach.revision }), 'FORBIDDEN');
      const note = { chapter, revision: coach.revision, feedback };
      const coached = await agent.call('learn_feedback', note);
      assert.deepEqual(coached.structuredContent?.evidence, { passed: false, feedback });
      assert.equal(coached.structuredContent?.revision, coach.revision + 1);
      expectError(await agent.call('learn_feedback', note), 'REVISION_CONFLICT');

      const delegated = await switchMode('delegate', coach.revision + 1);
      assert.equal(delegated.evidence[chapter].feedback, feedback);
      const sql = `SELECT * FROM (${exercises[chapter - 1].sql})`;
      const draft = await agent.call('learn_practice', { chapter, revision: delegated.revision, sql });
      assert.equal(draft.structuredContent?.revision, delegated.revision + 1);
      const handoff = await switchMode('solo', delegated.revision + 1);
      const saved = handoff.evidence[chapter].query;
      assert.ok(saved);
      assert.equal(saved.sql, sql);
      assert.deepEqual(saved.dataset, initialState.datasets.reports);
      assert.deepEqual(handoff.completed, []);
      const evidence = { passed: true, feedback, agent: true, query: { id: saved.id, revision: saved.revision } };
      assert.deepEqual(draft.structuredContent?.evidence, evidence);
      assert.deepEqual((await agent.call('learn_status')).structuredContent?.evidence, evidence);
      expectError(await agent.call('learn_practice', { chapter, revision: handoff.revision }), 'FORBIDDEN');
      assert.deepEqual(agent.diagnostics, []);
    });

    const discovery = JSON.parse(await readFile(join(dgHome, 'runtime', 'daemon.json'), 'utf8'));
    const operator = await connect(workspacePath, ` ${discovery.token} `);
    expectError(await operator.call('catalog_list'), 'FORBIDDEN');
    assert.equal((await cliCall('daemon', 'status')).instanceId, initial.instanceId);

    await cliCall('daemon', 'stop');
    expectError(await call('catalog_list'), 'DAEMON_UNAVAILABLE');
    assert.deepEqual(await cliCall('daemon', 'status'), { running: false });
    await cliCall('daemon', 'start');
    expectError(await call('catalog_list'), 'UNAUTHORIZED');
    assert.deepEqual(diagnostics, []);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await cliCall('daemon', 'stop');
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
