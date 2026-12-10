import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pythonRoutes, runSchema } from '@data-governor/protocol';
import type { PipelineRevision, PreparedPython, Run } from '@data-governor/protocol';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/python-pipeline.py', import.meta.url));
const lockFixture = fileURLToPath(new URL('../examples/python-executor-proof/parquet_workflow.py.lock', import.meta.url));
const python = process.env.DG_TEST_PYTHON;
const uv = process.env.DG_TEST_UV;
const duckLakeExtension = process.env.DG_TEST_DUCKLAKE_EXTENSION;

function sha256(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function isAlive(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

async function until<T>(check: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = performance.now() + 30_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(55);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}.`);
}

test('Windows Python operator workflow through the real Daemon', {
  skip: process.platform === 'win32' && process.arch === 'x64' && python ? false : 'Set DG_TEST_PYTHON to a standalone Windows x64 python.exe.',
  timeout: 420_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dg-python-'));
  const workspace = join(root, 'workspace');
  const env = { ...process.env, DG_HOME: join(root, 'daemon'), DG_AGENT_TOKEN: undefined, DG_DUCKLAKE_EXTENSION: duckLakeExtension };
  const stages = join(workspace, '.opendata', 'staging', 'python');
  const cliCall = async (args: string[], token?: string) => {
    const output = await exec(process.execPath, [cli, '--json', ...args], {
      env: { ...env, DG_AGENT_TOKEN: token }, windowsHide: true, timeout: 320_000,
    });
    return JSON.parse(output.stdout);
  };
  const status = async (id: string): Promise<Run> => runSchema.parse(await cliCall(['run', 'status', id, '--workspace', workspace]));
  const settled = (id: string) => until(async () => {
    const run = await status(id);
    return ['running', 'validating'].includes(run.status) ? undefined : run;
  }, 'a settled Python Run');
  const start = (pipeline: PipelineRevision, key = randomUUID()) => cliCall(['python', 'run', pipeline.id, '--revision',
    String(pipeline.revision), '--author', 'Operator', '--idempotency-key', key, '--workspace', workspace]);
  const ready = (runId: string) => until(async () => {
    try {
      const ids: number[] = JSON.parse(await readFile(join(stages, runId, 'ready.json'), 'utf8'));
      if (ids.length === 2 && ids.every(isAlive)) return ids;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }, 'live Python parent and child');

  try {
    const parquet = join(root, 'input.parquet');
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    try {
      await connection.run(`COPY (SELECT * FROM (VALUES (1), (2)) AS fixture(id)) TO ${quotedString(parquet.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
    await cliCall(['workspace', 'create', workspace]);
    const imported = await cliCall(['dataset', 'import', parquet, '--workspace', workspace]);
    let { token } = await cliCall(['agent', 'token', '--workspace', workspace]);
    const scriptPath = join(root, 'trusted.py');
    const script = await readFile(fixture);
    await writeFile(scriptPath, script);
    const prepare = ['python', 'prepare', scriptPath, '--python', python!, '--script-sha256', sha256(script),
      '--author', 'Operator', '--workspace', workspace];
    await assert.rejects(cliCall(prepare, token), /FORBIDDEN/);
    const environment: PreparedPython = await cliCall(prepare);
    assert.match(environment.pythonVersion, /^3\./);
    assert.match(environment.interpreterSha256, /^[a-f0-9]{64}$/);
    await writeFile(scriptPath, 'raise RuntimeError("original script changed")\n');

    const register = async (seed: number, timeoutMs = 10_000, prepared = environment, qualityFails = false,
      storage?: 'ducklake'): Promise<PipelineRevision> => {
      const manifest = join(root, `pipeline-${randomUUID()}.json`);
      await writeFile(manifest, JSON.stringify({
        name: 'Trusted test Pipeline', input: { datasetId: imported.datasetId, versionId: imported.id },
        output: { kind: 'new', name: 'Reviewed Python data', storage },
        python: { environmentId: prepared.environmentId, scriptSha256: prepared.scriptSha256,
          environmentSha256: prepared.environmentSha256, seed, timeoutMs },
        contract: qualityFails ? [{ id: 'range', severity: 'error', kind: 'range', column: 'id', min: 5, max: 8 }] :
          [{ id: 'present', severity: 'error', kind: 'not-null', column: 'id' }],
      }));
      return cliCall(['resource', 'register', manifest, '--workspace', workspace], token);
    };

    const pipeline = await register(0);
    const launch = new URL((await cliCall(['studio', 'open', '--workspace', workspace])).url);
    let cookie = '';
    const post = (path: string, body: object, headers: Record<string, string> = {}) => fetch(new URL(path, launch.origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launch.origin, ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
    const session = await post(studioRoutes.session, { ticket });
    assert.ok(session.ok);
    cookie = session.headers.get('Set-Cookie')!.split(';', 1)[0];
    const authorization = { workspacePath: workspace, pipelineId: pipeline.id, revision: pipeline.revision, idempotencyKey: randomUUID(), authorizedBy: 'Operator' };
    const agent = { Authorization: `Bearer ${token}` };
    assert.equal((await post(pythonRoutes.start, authorization, agent)).status, 403);
    assert.equal((await post(studioRoutes.startRun, { ...authorization, executor: 'python' }, agent)).status, 403);
    assert.equal((await post(studioRoutes.startRun, authorization, { Cookie: cookie })).status, 422);
    const authorized = await post(studioRoutes.startRun, { ...authorization, executor: 'python' }, { Cookie: cookie });
    assert.ok(authorized.ok, await authorized.clone().text());
    const original: Run = await authorized.json();
    assert.equal((await start(pipeline, authorization.idempotencyKey)).id, original.id);
    const passing = await settled(original.id);
    assert.equal(passing.status, 'awaiting_approval', JSON.stringify(passing));
    assert.equal(passing.report?.rowCount, 2);
    assert.equal(passing.python?.inputSha256, imported.sha256);
    assert.deepEqual(passing.python?.runtime, environment);
    assert.equal(passing.python?.candidate?.sha256, imported.sha256);
    const approval = { workspacePath: workspace, runId: passing.id, approvedBy: 'Reviewer' };
    assert.equal((await post(studioRoutes.approveRun, approval, agent)).status, 403);
    assert.equal((await cliCall(['catalog', 'list', '--workspace', workspace])).datasets.length, 1);
    const approved = await post(studioRoutes.approveRun, approval, { Cookie: cookie });
    assert.ok(approved.ok, await approved.clone().text());
    assert.equal((await approved.json()).output.sha256, imported.sha256);

    await t.test('the same verified Python candidate can be approved into opt-in DuckLake storage', {
      skip: duckLakeExtension ? false : 'Set DG_TEST_DUCKLAKE_EXTENSION to the signed Windows extension.',
    }, async () => {
      const managed = await settled((await start(await register(0, 10_000, environment, false, 'ducklake'))).id);
      assert.equal(managed.status, 'awaiting_approval', JSON.stringify(managed));
      assert.equal((await cliCall(['catalog', 'list', '--workspace', workspace])).datasets.length, 2);
      const committed = await post(studioRoutes.approveRun, { ...approval, runId: managed.id }, { Cookie: cookie });
      assert.ok(committed.ok, await committed.clone().text());
      const run = runSchema.parse(await committed.json());
      assert.equal(run.output?.backing?.kind, 'ducklake');
      assert.equal(run.python?.candidate?.sha256, imported.sha256);
    });

    for (const [seed, expected] of [[2, 'PYTHON_INVALID_MANIFEST'], [3, 'PYTHON_SCRIPT_FAILED'],
      [4, 'PYTHON_CANDIDATE_MISMATCH'], [6, 'PYTHON_FILE_LIMIT']] as const) {
      const rejected = await settled((await start(await register(seed))).id);
      assert.equal(rejected.error?.code, expected, JSON.stringify(rejected));
      if (seed === 3) {
        assert.ok(rejected.python!.diagnostics!.stdoutBytes > 400_000);
        assert.ok(rejected.python!.diagnostics!.stderrBytes > 400_000);
        assert.equal(rejected.python!.diagnostics!.exitCode, 1);
        assert.doesNotMatch(JSON.stringify(rejected), /fixture secret|unretained exception/);
      }
    }
    const failedQuality = await settled((await start(await register(0, 10_000, environment, true))).id);
    assert.equal(failedQuality.error?.code, 'QUALITY_CHECK_FAILED');
    assert.equal(failedQuality.report?.results[0].failed, 2);
    const changed = { ...environment, environmentSha256: 'a'.repeat(64) };
    const drift = await settled((await start(await register(0, 10_000, changed))).id);
    assert.equal(drift.error?.code, 'PYTHON_ENVIRONMENT_CHANGED');

    const timed = await start(await register(1, 7500));
    const timedIds = await ready(timed.id);
    const timeout = await settled(timed.id);
    assert.equal(timeout.error?.code, 'PYTHON_TIMEOUT');
    assert.equal(timeout.python?.diagnostics?.outcome, 'timeout');
    assert.ok(timedIds.every(pid => !isAlive(pid)));

    const long = await register(1, 60_000);
    const cancelled = await start(long);
    const cancelIds = await ready(cancelled.id);
    const cancellation = await cliCall(['python', 'cancel', cancelled.id, '--workspace', workspace]);
    assert.equal(cancellation.status, 'cancelled');
    assert.equal(cancellation.python.diagnostics.outcome, 'cancelled');
    assert.ok(cancelIds.every(pid => !isAlive(pid)));

    const retained = await settled((await start(pipeline)).id);
    assert.equal(retained.status, 'awaiting_approval');
    const active = await start(long);
    const crashIds = await ready(active.id);
    const daemon = await cliCall(['daemon', 'status']);
    process.kill(daemon.pid, 'SIGKILL');
    await until(async () => crashIds.every(pid => !isAlive(pid)) || undefined, 'all job processes after Daemon death');
    assert.equal((await status(active.id)).status, 'interrupted');
    assert.equal((await status(retained.id)).status, 'awaiting_approval');
    ({ token } = await cliCall(['agent', 'token', '--workspace', workspace]));
    assert.deepEqual(await readdir(stages), []);
    assert.equal((await cliCall(['catalog', 'list', '--workspace', workspace])).datasets.length, duckLakeExtension ? 3 : 2);

    await t.test('PEP 723 wheels are installed only during preparation and reused after restart', {
      skip: uv ? false : 'Set DG_TEST_UV to uv.exe and DG_TEST_PYTHON to CPython 3.13.14 for the locked fixture.',
    }, async () => {
      const lockedScript = join(root, 'locked.py');
      const header = Buffer.from('# /// script\n# requires-python = "==3.13.14"\n# dependencies = ["pyarrow==22.0.0"]\n# ///\n\n');
      const locked = Buffer.concat([header, script]);
      await writeFile(lockedScript, locked);
      await copyFile(lockFixture, `${lockedScript}.lock`);
      const prepared: PreparedPython = await cliCall(['python', 'prepare', lockedScript, '--python', python!, '--uv', uv!,
        '--script-sha256', sha256(locked), '--lock-sha256', sha256(await readFile(lockFixture)), '--author', 'Operator', '--workspace', workspace]);
      assert.match(prepared.uvVersion!, /^uv /);
      assert.equal(prepared.lockSha256, sha256(await readFile(lockFixture)));
      await rm(lockedScript);
      await rm(`${lockedScript}.lock`);
      const lockedPipeline = await register(7, 30_000, prepared);
      await cliCall(['daemon', 'stop']);
      const first = await settled((await start(lockedPipeline)).id);
      const second = await settled((await start(lockedPipeline)).id);
      assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
      assert.equal(second.status, 'awaiting_approval', JSON.stringify(second));
      assert.deepEqual(first.python?.candidate, second.python?.candidate);
      assert.deepEqual(first.python?.runtime, prepared);
      assert.ok((await lstat(join(workspace, '.opendata', 'python', prepared.environmentId))).isDirectory());
    });
  } finally {
    await cliCall(['daemon', 'stop']).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
