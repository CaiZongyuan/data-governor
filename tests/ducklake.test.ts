import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportAsset, importAsset } from '@data-governor/asset';
import { DuckLakeManagedTables, profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { Catalog } from '@data-governor/core';
import { duckLakeBackingSchema, routes } from '@data-governor/protocol';
import type { DatasetVersion, PipelineInput, PipelineRevision, Run } from '@data-governor/protocol';
import { dashboardArrowContentType, dashboardRoutes } from '@data-governor/protocol/dashboard';
import { studioRoutes } from '@data-governor/protocol/studio';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

const extension = process.env.DG_TEST_DUCKLAKE_EXTENSION;
const windowsNative = process.platform === 'win32' && process.arch === 'x64' && Boolean(extension);
const compute = { profileDataset, runQuery, transformDataset, verifyDataset };
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));
const worker = fileURLToPath(new URL('./fixtures/ducklake-approval.ts', import.meta.url));
const exec = promisify(execFile);
const literal = (path: string) => quotedString(path.replaceAll('\\', '/'));
const ref = (version: DatasetVersion) => ({ datasetId: version.datasetId, versionId: version.id });
const contract: PipelineInput['contract'] = [{ id: 'required', kind: 'not-null', column: 'label', severity: 'error' }];

async function scratch(t: TestContext) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'dg-lake-'));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function fixture(sourcePath: string) {
  const engine = await DuckDBInstance.create(':memory:');
  const connection = await engine.connect();
  try {
    await connection.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, 'b'), (2, 'b')) AS rows(id, label))
      TO ${literal(sourcePath)} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    engine.closeSync();
  }
}

async function awaitReview(getRun: () => Promise<Run>) {
  for (let i = 0; i < 100; i++) {
    const run = await getRun();
    if (run.status === 'running' || run.status === 'validating') {
      await delay(25);
      continue;
    }
    assert.equal(run.status, 'awaiting_approval', JSON.stringify(run));
    return run;
  }
  throw new Error('Run did not reach approval');
}

async function stage(catalog: Catalog, workspace: string, pipeline: PipelineRevision, idempotencyKey: string) {
  const run = await catalog.startRun(workspace, { pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy: 'operator', idempotencyKey });
  return awaitReview(() => catalog.getRun(workspace, run.id));
}

async function crash(workspace: string, runId: string, phase: 'before-commit' | 'after-commit') {
  const child = fork(worker, [workspace, runId, extension!, phase], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
      exited.then(values => { throw new Error(`Approval exited at ${values.join('/')}`); }),
    ]);
    assert.equal(message, phase);
    assert.equal(child.kill('SIGKILL'), true);
    assert.equal((await exited)[1], 'SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

async function nativeEvidence(workspace: string, versions: DatasetVersion[]) {
  const engine = await DuckDBInstance.create(':memory:', { allow_unsigned_extensions: 'false' });
  const connection = await engine.connect();
  const rows = async (sql: string) => (await connection.runAndReadAll(sql)).getRowsJS();
  try {
    await connection.run(`LOAD ${literal(extension!)}`);
    await connection.run(`ATTACH ${literal(`ducklake:${join(workspace, '.opendata', 'ducklake', 'catalog.ducklake')}`)}
      AS lake (CREATE_IF_NOT_EXISTS false)`);
    try {
      const snapshots = await rows("SELECT snapshot_id, commit_message FROM ducklake_snapshots('lake') ORDER BY snapshot_id");
      const tables = [];
      for (const { backing } of versions) {
        assert.ok(backing?.kind === 'ducklake');
        tables.push(await rows(`SELECT id, label FROM lake.${backing.schema}.${backing.table} AT (VERSION => ${backing.snapshotId}) ORDER BY id`));
      }
      return { snapshots, tables };
    } finally {
      await connection.run('DETACH lake');
    }
  } finally {
    connection.closeSync();
    engine.closeSync();
  }
}

test('v5 catalog upgrades with lossless snapshot text and preserves default Parquet approval while DuckLake is off', async t => {
  const root = await scratch(t);
  const workspace = join(root, "operator's workspace");
  const sourcePath = join(root, 'input.parquet');
  await fixture(sourcePath);
  let catalog = new Catalog(compute);
  try {
    const identity = await catalog.createWorkspace(workspace);
    const version = await catalog.importDataset({ workspacePath: workspace, sourcePath });
    const input: PipelineInput = { name: 'Copy', input: ref(version), output: { kind: 'new', name: 'Copy' }, sql: 'SELECT * FROM data', contract };
    const pipeline = await catalog.registerPipeline(workspace, input);
    const managed = await catalog.registerPipeline(workspace, { ...input, output: { kind: 'new', name: 'Managed', storage: 'ducklake' } });
    await catalog.close();

    const path = join(workspace, '.opendata', 'catalog.sqlite');
    using db = new DatabaseSync(path);
    db.exec(`DROP TABLE s3_approval_intents; DROP TABLE s3_backings; DROP TABLE remote_source_imports; DROP TABLE registered_remote_sources;
      DROP TABLE ducklake_approval_intent; DROP TABLE ducklake_backings; PRAGMA user_version = 5`);

    catalog = new Catalog(compute);
    const run = await stage(catalog, workspace, pipeline, 'default');
    const committed = await catalog.approveRun(workspace, run.id, 'reviewer');
    assert.ok(committed.output);
    assert.equal(committed.output.backing, undefined);
    assert.deepEqual(await catalog.approveRun(workspace, run.id, 'other approver'), committed);
    await assert.rejects(stage(catalog, workspace, managed, 'disabled'), { code: 'DUCKLAKE_DISABLED' });
    using backup = new DatabaseSync(`${path}.v5.bak`, { readOnly: true });
    assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 5);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 8);

    const snapshotId = '9007199254740993';
    const table = `dataset_${version.datasetId.replaceAll('-', '')}`;
    db.prepare('INSERT INTO ducklake_backings VALUES (?, ?, ?, ?, ?)').run(version.id, identity.id, 'main', table, snapshotId);
    const loaded = (await catalog.listContents(workspace)).datasets.find(item => item.id === version.id);
    assert.ok(loaded?.backing?.kind === 'ducklake');
    assert.equal(loaded.backing.snapshotId, snapshotId);
    assert.equal(duckLakeBackingSchema.safeParse({ ...loaded?.backing, snapshotId: '1; SELECT 1' }).success, false);
    await assert.rejects(realpath(join(workspace, '.opendata', 'ducklake')), { code: 'ENOENT' });
  } finally {
    await catalog.close();
  }
});

test('Windows reconciles actual process termination at both DuckLake commit boundaries', { skip: !windowsNative, timeout: 60_000 }, async t => {
  const root = await scratch(t);
  const workspace = join(root, "operator's workspace");
  const sourcePath = join(root, 'input.parquet');
  await fixture(sourcePath);
  const open = () => new Catalog(compute, new DuckLakeManagedTables(extension!));
  let catalog = open();
  try {
    await catalog.createWorkspace(workspace);
    const raw = await catalog.importDataset({ workspacePath: workspace, sourcePath });
    const target = { kind: 'existing', datasetId: raw.datasetId, storage: 'ducklake' } as const;
    const definition = { name: 'Managed', input: ref(raw), output: target, sql: 'SELECT * FROM data', contract };
    const seed = await stage(catalog, workspace, await catalog.registerPipeline(workspace, definition), 'seed');
    const first = (await catalog.approveRun(workspace, seed.id, 'reviewer')).output!;
    assert.ok(first.backing);
    const saved = await catalog.saveQuery(workspace, { name: 'Pinned', dataset: ref(first), sql: 'SELECT label FROM data ORDER BY id' });
    const replace = await catalog.registerPipeline(workspace, { ...definition, sql: "SELECT id, upper(label) AS label FROM data WHERE id = 2" });
    const reviewed = await stage(catalog, workspace, replace, 'replace');
    const stale = await stage(catalog, workspace, replace, 'stale');
    await catalog.close();

    const priorRows = [[1, 'a'], [2, 'b'], [2, 'b']];
    const before = await nativeEvidence(workspace, [first]);
    assert.deepEqual(before.tables, [priorRows]);
    await crash(workspace, reviewed.id, 'before-commit');
    assert.deepEqual(await nativeEvidence(workspace, [first]), before);

    catalog = open();
    assert.deepEqual(await catalog.getRun(workspace, reviewed.id), reviewed);
    assert.deepEqual((await catalog.runSavedQuery(workspace, saved.id)).rows, [['a'], ['b'], ['b']]);
    assert.equal((await catalog.listContents(workspace)).datasets.length, 2);
    await catalog.close();
    catalog = open();
    assert.deepEqual(await catalog.getRun(workspace, reviewed.id), reviewed);
    await catalog.close();

    await crash(workspace, reviewed.id, 'after-commit');
    const after = await nativeEvidence(workspace, [first]);
    assert.equal(first.backing.kind, 'ducklake');
    const nextSnapshot = BigInt(first.backing.snapshotId) + 1n;
    assert.deepEqual(after.snapshots, [...before.snapshots, [nextSnapshot, reviewed.id]]);
    assert.deepEqual(after.tables, [priorRows]);

    catalog = new Catalog(compute);
    assert.equal((await catalog.listContents(workspace)).datasets.length, 2);
    assert.equal((await catalog.getRun(workspace, reviewed.id)).error?.code, 'DUCKLAKE_APPROVAL_PENDING');
    await assert.rejects(catalog.cancelRun(workspace, reviewed.id), { code: 'RUN_NOT_CANCELLABLE' });
    await assert.rejects(catalog.approveRun(workspace, reviewed.id, 'reviewer'), { code: 'DUCKLAKE_DISABLED' });
    await catalog.close();

    let stagedPath: string;
    {
      using db = new DatabaseSync(join(workspace, '.opendata', 'catalog.sqlite'), { readOnly: true });
      const candidate = db.prepare('SELECT candidate_id FROM ducklake_approval_intent').get();
      stagedPath = join(workspace, '.opendata', 'staging', 'imports', `${candidate?.candidate_id}.parquet`);
    }
    const stagedBytes = await readFile(stagedPath);
    await writeFile(stagedPath, await readFile(sourcePath));
    catalog = open();
    assert.equal((await catalog.getRun(workspace, reviewed.id)).error?.code, 'DUCKLAKE_RECONCILIATION_REQUIRED');
    assert.equal((await catalog.listContents(workspace)).datasets.length, 2);
    await assert.rejects(catalog.approveRun(workspace, reviewed.id, 'reviewer'), { code: 'DUCKLAKE_RECONCILIATION_REQUIRED' });
    await catalog.close();
    assert.deepEqual(await nativeEvidence(workspace, [first]), after);
    await writeFile(stagedPath, stagedBytes);

    {
      using db = new DatabaseSync(join(workspace, '.opendata', 'catalog.sqlite'));
      db.exec(`CREATE TRIGGER stop_publication BEFORE UPDATE OF output_version_id ON runs
        BEGIN SELECT RAISE(ABORT, 'forced publication failure'); END;`);
      catalog = open();
      assert.equal((await catalog.getRun(workspace, reviewed.id)).error?.code, 'DUCKLAKE_RECONCILIATION_REQUIRED');
      assert.equal((await catalog.listContents(workspace)).datasets.length, 2);
      assert.equal(db.prepare('SELECT count(*) AS count FROM ducklake_backings').get()?.count, 1);
      assert.equal(db.prepare('SELECT count(*) AS count FROM ducklake_approval_intent').get()?.count, 1);
      await catalog.close();
      db.exec('DROP TRIGGER stop_publication');
    }

    catalog = open();
    const recovered = await catalog.getRun(workspace, reviewed.id);
    assert.equal(recovered.status, 'succeeded', JSON.stringify(recovered));
    assert.equal(recovered.approvedBy, 'crash reviewer');
    const second = recovered.output!;
    assert.deepEqual(second.backing, { ...first.backing, snapshotId: nextSnapshot.toString() });
    await assert.rejects(catalog.approveRun(workspace, stale.id, 'reviewer'), { code: 'TARGET_VERSION_CONFLICT' });
    assert.deepEqual(await catalog.approveRun(workspace, reviewed.id, 'different reviewer'), recovered);
    await catalog.close();
    assert.deepEqual(await nativeEvidence(workspace, [first, second]), { ...after, tables: [priorRows, [[2, 'B'], [2, 'B']]] });

    catalog = open();
    assert.deepEqual(await catalog.getRun(workspace, reviewed.id), recovered);
    const rollback = await catalog.registerPipeline(workspace, { ...definition, input: ref(first) });
    const restore = await stage(catalog, workspace, rollback, 'restore');
    const third = (await catalog.approveRun(workspace, restore.id, 'reviewer')).output!;
    assert.deepEqual(third.backing, { ...first.backing, snapshotId: (nextSnapshot + 1n).toString() });
    assert.equal(third.version, second.version + 1);
    const incompatible = await catalog.registerPipeline(workspace, { ...definition, sql: 'SELECT id::BIGINT AS id, label FROM data' });
    const mismatched = await stage(catalog, workspace, incompatible, 'schema change');
    await assert.rejects(catalog.approveRun(workspace, mismatched.id, 'reviewer'), { code: 'DUCKLAKE_SCHEMA_MISMATCH' });
    assert.deepEqual(await catalog.getRun(workspace, mismatched.id), mismatched);
    assert.deepEqual((await catalog.runSavedQuery(workspace, saved.id)).rows, [['a'], ['b'], ['b']]);
    assert.equal((await catalog.profileDataset(workspace, second.datasetId, second.id)).rowCount, 2);

    const receiver = join(root, 'receiver');
    await catalog.createWorkspace(receiver);
    const directory = join(root, 'asset');
    const manifest = await exportAsset(catalog, { workspacePath: workspace, queryId: saved.id, revision: saved.revision,
      approvedBy: 'publisher', directory, rights: { source: 'Synthetic acceptance fixture', license: 'CC0-1.0', redistribution: 'allowed' } });
    assert.equal(Object.hasOwn(manifest.data, 'backing'), false);
    const local = await importAsset(catalog, { workspacePath: receiver, directory });
    assert.deepEqual((await catalog.verifyImportedAsset(receiver, local.assetId)).result.rows, [['a'], ['b'], ['b']]);
    await catalog.close();
    assert.deepEqual(await nativeEvidence(workspace, [first, second, third]), {
      snapshots: [...after.snapshots, [nextSnapshot + 1n, restore.id]], tables: [priorRows, [[2, 'B'], [2, 'B']], priorRows],
    });
  } finally {
    await catalog.close();
  }
});

test('Windows operator enables the signed extension in the real Daemon and registers an opt-in Pipeline via CLI',
  { skip: !windowsNative, timeout: 60_000 }, async t => {
    const root = await scratch(t);
    const workspacePath = join(root, 'workspace');
    const sourcePath = join(root, 'input.parquet');
    const manifest = join(root, 'pipeline.json');
    await fixture(sourcePath);
    const env = { ...process.env, DG_HOME: join(root, 'daemon'), DG_AGENT_TOKEN: undefined, DG_DUCKLAKE_EXTENSION: extension };
    const cliCall = async (args: string[]) => JSON.parse((await exec(process.execPath, [cli, '--json', ...args], {
      env, timeout: 15_000, windowsHide: true,
    })).stdout);
    try {
      await cliCall(['daemon', 'start']);
      await cliCall(['workspace', 'create', workspacePath]);
      const source = await cliCall(['dataset', 'import', sourcePath, '--workspace', workspacePath]);
      await writeFile(manifest, JSON.stringify({ name: 'Managed', input: ref(source), output: { kind: 'new', name: 'Managed', storage: 'ducklake' },
        sql: 'SELECT * FROM data', contract }));
      const pipeline = await cliCall(['resource', 'register', manifest, '--workspace', workspacePath]);
      const launch = new URL((await cliCall(['studio', 'open', '--workspace', workspacePath])).url);
      const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
      assert.ok(ticket);
      let cookie = '';
      const post = (path: string, body: unknown) => fetch(new URL(path, launch.origin), {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launch.origin, ...(cookie && { Cookie: cookie }) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      const session = await post(studioRoutes.session, { ticket });
      assert.equal(session.status, 204);
      cookie = session.headers.get('Set-Cookie')!.split(';', 1)[0];
      const json = async (path: string, input: unknown) => {
        const response = await post(path, { workspacePath, ...input as object });
        const output = await response.json();
        assert.ok(response.ok, JSON.stringify(output));
        return output;
      };
      const started = await json(studioRoutes.startRun, { pipelineId: pipeline.id, revision: pipeline.revision,
        authorizedBy: 'operator', idempotencyKey: 'managed' });
      const runId = started.id;
      await awaitReview(() => json(studioRoutes.getRun, { runId }));
      const { output } = await json(studioRoutes.approveRun, { runId, approvedBy: 'reviewer' });
      assert.ok(output.backing);
      assert.deepEqual((await json(routes.executeQuery, { ...ref(output), sql: 'SELECT label FROM data ORDER BY id' })).rows, [['a'], ['b'], ['b']]);
      const dashboard = await json(dashboardRoutes.openSession, { draft: { name: 'Managed', dataset: ref(output),
        spec: {}, layout: [{ id: 'table', kind: 'table', columns: ['id', 'label'] }], filters: [] } });
      const arrow = await post(dashboardRoutes.query, { workspacePath, sessionId: dashboard.sessionId,
        generation: 0, viewId: 'table', op: 'page', requestId: 'managed-page' });
      assert.equal(arrow.status, 200);
      assert.equal(arrow.headers.get('Content-Type'), dashboardArrowContentType);
      assert.ok((await arrow.bytes()).length > 0);
      const scoped = await post(routes.executeQuery, { workspacePath, ...ref(output), sql: `SELECT * FROM lake.main.${output.backing.table}` });
      assert.equal(scoped.status, 400);
    } finally {
      await cliCall(['daemon', 'stop']);
    }
    const invalid = join(root, 'ducklake.duckdb_extension');
    const tampered = await readFile(extension!);
    tampered[0] ^= 1;
    await writeFile(invalid, tampered);
    await assert.rejects(new DuckLakeManagedTables(invalid).prepare({ id: '', path: root }, false), { code: 'DUCKLAKE_EXTENSION_MISMATCH' });
  });
