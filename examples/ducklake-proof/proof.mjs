import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance, quotedString, version } from '@duckdb/node-api';

const extensionHash = '0f5a83d8092712fe9a8d781db69e16ecb58302e8f6984b8b06a0688b4d8e5786';
const table = 'lake.main.events';
const expected = [
  [1n, []],
  [2n, [[1, 11], [2, 22]]],
  [3n, [[1, 11], [2, 22], [3, 33]]],
  [4n, [[1, 11], [2, 22], [3, 33], [4, 44]]],
  [5n, [[1, 111], [2, 22], [3, 33], [4, 44]]],
  [6n, [[1, 111], [2, 22], [3, 33], [4, 44], [8, 88]]],
];

function pathLiteral(path) {
  return quotedString(path.replaceAll('\\', '/'));
}

async function openInstance(directory, externalAccess = 'true') {
  return DuckDBInstance.create(':memory:', {
    extension_directory: join(directory, 'extensions'),
    enable_external_access: externalAccess,
    allow_unsigned_extensions: 'false',
    allow_community_extensions: 'false',
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    allow_persistent_secrets: 'false',
    threads: '2',
  });
}

async function rows(connection, sql) {
  return (await connection.runAndReadAll(sql)).getRowsJS();
}

async function load(connection, directory) {
  const dll = join(directory, 'extensions', 'v1.4.5', 'windows_amd64', 'ducklake.duckdb_extension');
  const bytes = await readFile(dll);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), extensionHash, 'DuckLake artifact changed');
  await connection.run('LOAD ducklake');
}

async function attach(connection, directory, create = false) {
  const catalog = pathLiteral(`ducklake:${join(directory, 'managed.ducklake')}`);
  const options = create
    ? `DATA_PATH ${pathLiteral(join(directory, 'data'))}, METADATA_CATALOG 'lake_metadata'`
    : 'CREATE_IF_NOT_EXISTS false';
  await connection.run(`ATTACH ${catalog} AS lake (${options}, DATA_INLINING_ROW_LIMIT 0)`);
}

function readEvents(connection, snapshot) {
  const at = snapshot === undefined ? '' : ` AT (VERSION => ${snapshot})`;
  return rows(connection, `SELECT id, amount FROM ${table}${at} ORDER BY id`);
}

function snapshots(connection) {
  return rows(connection, "SELECT snapshot_id, commit_message, commit_extra_info FROM ducklake_snapshots('lake') ORDER BY snapshot_id");
}

async function tagRun(connection, runId) {
  const extra = quotedString(JSON.stringify({ runId }));
  await connection.run(`CALL lake.set_commit_message('proof', ${quotedString(runId)}, extra_info => ${extra})`);
}

async function exerciseTransactions(directory) {
  const instance = await openInstance(directory);
  try {
    const writer = await instance.connect();
    const concurrent = await instance.connect();
    try {
      assert.equal(version(), 'v1.4.5');
      assert.deepEqual(await rows(writer, 'PRAGMA platform'), [['windows_amd64']]);
      console.log({ node: process.version, arch: process.arch, duckdb: await rows(writer, 'PRAGMA version') });
      await writer.run('INSTALL ducklake FROM core');
      await load(writer, directory);
      const metadata = await rows(writer, `SELECT extension_version, install_mode, installed_from, loaded, install_path
        FROM duckdb_extensions() WHERE extension_name = 'ducklake'`);
      assert.deepEqual(metadata.map(row => row.slice(0, 4)), [['41255d47', 'REPOSITORY', 'core', true]]);
      console.log({ extension: metadata[0], sha256: extensionHash });
      await attach(writer, directory, true);
      const format = await rows(writer, "SELECT value FROM lake_metadata.main.ducklake_metadata WHERE key = 'version'");
      assert.deepEqual(format, [['0.3']]);
      console.log({ catalogFormat: format[0][0] });

      await writer.run(`CREATE TABLE ${table} (id INTEGER, amount INTEGER)`);
      assert.deepEqual(await readEvents(writer, 1n), expected[0][1]);
      await writer.run('BEGIN');
      await writer.run(`INSERT INTO ${table} VALUES (1, 11), (2, 22)`);
      await tagRun(writer, 'seed');
      await writer.run('COMMIT');
      assert.deepEqual(await readEvents(writer), expected[1][1]);

      await writer.run('BEGIN');
      await concurrent.run('BEGIN');
      assert.deepEqual(await readEvents(concurrent), expected[1][1]);
      await writer.run(`INSERT INTO ${table} VALUES (3, 33)`);
      await concurrent.run(`INSERT INTO ${table} VALUES (4, 44)`);
      await tagRun(writer, 'append-a');
      await tagRun(concurrent, 'append-b');
      await writer.run('COMMIT');
      assert.deepEqual(await readEvents(concurrent), [[1, 11], [2, 22], [4, 44]]);
      await concurrent.run('COMMIT');
      assert.deepEqual(await rows(writer, 'FROM lake.last_committed_snapshot()'), [[4n]]);
      assert.deepEqual(await readEvents(writer, 3n), expected[2][1]);
      assert.deepEqual(await readEvents(writer, 4n), expected[3][1]);
      console.log('Overlapping appends committed at 3 and 4. Writer B retained its own view until commit.');

      await writer.run('BEGIN');
      await concurrent.run('BEGIN');
      await writer.run(`UPDATE ${table} SET amount = 111 WHERE id = 1`);
      await concurrent.run(`UPDATE ${table} SET amount = 999 WHERE id = 1`);
      await writer.run('COMMIT');
      await assert.rejects(concurrent.run('COMMIT'), error => {
        console.log(error.message);
        return /Transaction conflict.*another transaction has deleted from it/.test(error.message);
      });

      await writer.run('BEGIN');
      await writer.run(`INSERT INTO ${table} VALUES (6, 66)`);
      await tagRun(writer, 'failed');
      await assert.rejects(writer.run(`INSERT INTO ${table} VALUES (66, 'invalid')`), /Conversion Error/);
      await writer.run('ROLLBACK');
      assert.deepEqual(await readEvents(writer), expected[4][1]);
      assert.deepEqual((await snapshots(writer)).map(([id]) => id), [0n, 1n, 2n, 3n, 4n, 5n]);
      await writer.run('DETACH lake');
    } finally {
      concurrent.closeSync();
      writer.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function checkExternalAccessPolicy(directory) {
  const instance = await openInstance(directory, 'false');
  try {
    const connection = await instance.connect();
    try {
      await assert.rejects(connection.run('LOAD ducklake'), /Loading external extensions is disabled through configuration/);
      console.log('LOAD ducklake is denied with enable_external_access = false.');
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function parquetFiles(directory) {
  return (await readdir(join(directory, 'data'), { recursive: true }))
    .filter(file => file.endsWith('.parquet')).sort();
}

async function runUntilInterrupted(directory, phase, whileOpen) {
  const child = fork(fileURLToPath(import.meta.url), [phase, directory], {
    execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15000) }),
      exited.then(([code, signal]) => { throw new Error(`Child exited before ${phase}: ${code}/${signal}`); }),
    ]);
    assert.equal(message, phase);
    await whileOpen?.();
    assert.equal(child.kill('SIGKILL'), true);
    const [code, signal] = await exited;
    assert.equal(signal, 'SIGKILL');
    console.log({ phase, code, signal });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}

async function withReopenedCatalog(directory, check) {
  const instance = await openInstance(directory);
  try {
    const connection = await instance.connect();
    try {
      await load(connection, directory);
      await attach(connection, directory);
      try {
        await check(connection);
      } finally {
        await connection.run('DETACH lake');
      }
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function checkCleanupDryRun(connection, strandedFile) {
  const tracked = (await rows(connection, "SELECT data_file, delete_file FROM ducklake_list_files('lake', 'events')"))
    .flat().filter(Boolean);
  const candidates = (await rows(connection, "CALL ducklake_delete_orphaned_files('lake', dry_run => true, cleanup_all => true)"))
    .flat();
  const normalized = new Set(candidates.map(path => normalize(path)));
  const trackedMatches = tracked.filter(path => normalized.has(normalize(path)));
  assert.equal(tracked.length, 6);
  assert.equal(candidates.length, 7);
  assert.equal(trackedMatches.length, 6);
  assert.ok(normalized.has(normalize(strandedFile)));
  console.log({ orphanDryRun: { candidates: candidates.length, trackedMatches: trackedMatches.length } });
  console.log({ trackedPath: trackedMatches[0], dryRunPath: candidates.find(path => normalize(path) === normalize(trackedMatches[0])) });
}

async function exerciseReopen(directory) {
  const before = await parquetFiles(directory);
  await runUntilInterrupted(directory, 'before-commit', async () => {
    assert.equal((await parquetFiles(directory)).length, before.length + 1);
    await assert.rejects(withReopenedCatalog(directory, () => {}), error => {
      console.log(error.message);
      return /File is already open in|locked|lock on file|used by another process|sharing violation/i.test(error.message);
    });
  });
  const after = await parquetFiles(directory);
  const added = after.filter(file => !before.includes(file));
  assert.equal(added.length, 1);
  const strandedFile = join(directory, 'data', added[0]);
  console.log({ strandedParquet: strandedFile });
  await withReopenedCatalog(directory, async connection => {
    assert.deepEqual(await readEvents(connection), expected[4][1]);
    assert.deepEqual((await snapshots(connection)).map(([id]) => id), [0n, 1n, 2n, 3n, 4n, 5n]);
    assert.deepEqual(await rows(connection, `SELECT id, amount FROM read_parquet(${pathLiteral(strandedFile)})`), [[7, 77]]);
  });

  await runUntilInterrupted(directory, 'after-commit');
  await withReopenedCatalog(directory, async connection => {
    assert.deepEqual(await rows(connection, 'FROM lake.current_snapshot()'), [[6n]]);
    assert.deepEqual(await rows(connection, 'FROM lake.last_committed_snapshot()'), [[null]]);
    assert.deepEqual(await readEvents(connection), expected[5][1]);
    const history = await snapshots(connection);
    assert.deepEqual(history, [
      [0n, null, null], [1n, null, null], [2n, 'seed', '{"runId":"seed"}'],
      [3n, 'append-a', '{"runId":"append-a"}'], [4n, 'append-b', '{"runId":"append-b"}'],
      [5n, null, null], [6n, 'durable', '{"runId":"durable"}'],
    ]);
    console.log({ history });
    await checkCleanupDryRun(connection, strandedFile);
    for (const [snapshotId, expectedRows] of expected) {
      const actual = await readEvents(connection, snapshotId);
      assert.deepEqual(actual, expectedRows);
      console.log({ snapshotId, rows: actual });
    }
  });
}

const [phase, childDirectory] = process.argv.slice(2);
if (phase === 'before-commit' || phase === 'after-commit') {
  await withReopenedCatalog(childDirectory, async connection => {
    await connection.run('BEGIN');
    if (phase === 'before-commit') {
      await connection.run(`INSERT INTO ${table} VALUES (7, 77)`);
      await tagRun(connection, 'interrupted');
    } else {
      await connection.run(`INSERT INTO ${table} VALUES (8, 88)`);
      await tagRun(connection, 'durable');
      await connection.run('COMMIT');
    }
    process.send(phase);
    await once(process, 'disconnect');
  });
} else {
  assert.deepEqual(process.argv.slice(2), []);
  assert.equal(`${process.platform}-${process.arch}`, 'win32-x64');
  const directory = await mkdtemp(join(tmpdir(), 'data-governor-ducklake-'));
  console.log({ directory });
  await mkdir(join(directory, 'extensions'));
  await mkdir(join(directory, 'data'));
  await exerciseTransactions(directory);
  await checkExternalAccessPolicy(directory);
  await exerciseReopen(directory);
  console.log('P5-07 DuckLake proof passed');
}
