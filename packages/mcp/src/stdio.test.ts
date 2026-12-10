import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportAsset } from '@data-governor/asset';
import { profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { errorSchema } from '@data-governor/protocol';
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

test('stdio MCP uses the running Daemon and preserves fixed references and Workspace permissions', { timeout: 60_000 }, async () => {
  const temp = resolve(tmpdir());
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
      'catalog_list', 'dataset_inspect', 'query_saved', 'query_sql', 'resource_link', 'run_status',
    ]);
    assert.ok(tools.every(tool => tool.annotations?.readOnlyHint && tool.inputSchema.type === 'object'));
    assert.deepEqual(tools.find(tool => tool.name === 'query_sql')?.inputSchema.required, ['datasetId', 'versionId', 'sql']);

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
    expectError(await wrong.call('resource_link', { resource: exactReferences[0] }), 'FORBIDDEN');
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
