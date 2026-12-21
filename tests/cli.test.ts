import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DuckDBInstance } from '@duckdb/node-api';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));

async function createFixture(path: string): Promise<void> {
  const engine = await DuckDBInstance.create(':memory:');
  const connection = await engine.connect();
  try {
    const target = `'${path.replaceAll("'", "''")}'`;
    await connection.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, 'b'), (3, 'c')) AS fixture(id, label)) TO ${target} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    engine.closeSync();
  }
}

test('CLI imports and queries an immutable Parquet version across a Daemon restart', { timeout: 60_000 }, async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-cli-'));
  const scratch = { ...process.env, DG_HOME: join(root, 'daemon') };
  const call = async (...args: string[]) => {
    const result = await run(process.execPath, [cli, '--json', ...args], { env: scratch, timeout: 20_000, windowsHide: true });
    return JSON.parse(result.stdout);
  };
  try {
    const workspace = join(root, 'workspace');
    const source = join(root, 'test source.parquet');
    const query = join(root, 'analysis query.sql');
    await createFixture(source);
    await writeFile(query, 'SELECT label FROM data WHERE id >= ? ORDER BY id');

    const created = await call('workspace', 'create', workspace);
    assert.equal(created.path.toLowerCase(), workspace.toLowerCase());
    const version = await call('dataset', 'import', source, '--workspace', workspace, '--format', 'parquet');
    assert.equal(version.workspaceId, created.id);
    assert.equal(version.version, 1);
    assert.match(version.sha256, /^[a-f0-9]{64}$/);
    assert.ok(version.bytes > 0);
    await writeFile(source, 'Changed after import');

    const queryArgs = [
      'query', 'run', '--workspace', workspace, '--dataset', `${version.datasetId}@${version.id}`,
      '--file', query, '--parameters', '[2]', '--limit', '1',
    ];
    const before = await call(...queryArgs);
    assert.deepEqual(before.rows, [['b']]);
    assert.equal(before.hasMore, true);
    const next = await call(...queryArgs, '--offset', '1');
    assert.deepEqual(next.rows, [['c']]);
    assert.equal(next.hasMore, false);

    const initial = await call('daemon', 'status');
    assert.equal(initial.running, true);
    assert.deepEqual(await call('daemon', 'stop'), { stopped: true });
    assert.deepEqual(await call('daemon', 'status'), { running: false });
    assert.deepEqual(await call(...queryArgs), before);
    const restarted = await call('daemon', 'status');
    assert.notEqual(restarted.instanceId, initial.instanceId);

    await assert.rejects(
      () => call('query', 'run', '--dataset', version.datasetId, '--file', query),
      (error: { stderr?: string; code?: number }) => {
        assert.equal(error.code, 2);
        assert.equal(JSON.parse(error.stderr ?? '').code, 'INVALID_ARGUMENT');
        return true;
      },
    );
  } finally {
    await call('daemon', 'stop').catch(() => {});
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
