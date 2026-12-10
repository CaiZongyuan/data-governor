import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { AppError, datasetRefSchema, duckLakeBackingSchema, duckLakeSnapshotIdSchema } from '@data-governor/protocol';
import type { DuckLakeBacking, DuckLakeCommit, Workspace } from '@data-governor/protocol';
import { quotedString, version } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { createInstance, duckDBPath, isLocalParquetPath } from './runtime.ts';

const extensionSha256 = '0f5a83d8092712fe9a8d781db69e16ecb58302e8f6984b8b06a0688b4d8e5786';
const author = 'Data Governor';

function evidenceError(message: string) {
  return new AppError('DUCKLAKE_RECONCILIATION_REQUIRED', message, 409, true);
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function managedDirectory(path: string, create: boolean): Promise<void> {
  if (create) await mkdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (!(await statIfPresent(path))?.isDirectory() || await realpath(path) !== path) {
    throw evidenceError('A DuckLake directory is missing or is outside its expected Workspace layout.');
  }
}

function localPath(path: string): string {
  const root = parse(path).root;
  if (!/^[A-Z]:[\\/]$/i.test(root) || /[:\0*?[\]]/.test(path.slice(root.length))) {
    throw evidenceError('DuckLake requires an unambiguous local Windows path.');
  }
  return duckDBPath(path);
}

async function parquetPath(workspace: Workspace, intent: DuckLakeCommit, path: string, existing: boolean): Promise<string> {
  const id = datasetRefSchema.shape.versionId.parse(intent.candidateId);
  const name = existing ? `${id}.parquet` : `snapshot-${id}.parquet`;
  const expected = join(workspace.path, '.opendata', 'staging', 'imports', name);
  if (path !== expected || !isLocalParquetPath(path) || await realpath(dirname(path)) !== dirname(path)) {
    throw evidenceError('The managed Parquet staging path is invalid.');
  }
  const file = await statIfPresent(path);
  if (existing ? !file?.isFile() || await realpath(path) !== path : file !== undefined) {
    throw evidenceError('The managed Parquet staging path is invalid.');
  }
  return quotedString(localPath(path));
}

async function verifiedExtension(path: string): Promise<string> {
  const canonical = await realpath(path).catch(() => {
    throw new AppError('DUCKLAKE_EXTENSION_UNAVAILABLE', 'The configured DuckLake extension file could not be found.', 503);
  });
  const sqlPath = localPath(canonical);
  const file = await lstat(canonical);
  if (!file.isFile() || file.size !== 47_283_222) {
    throw new AppError('DUCKLAKE_EXTENSION_MISMATCH', 'The DuckLake extension does not match the pinned Windows artifact.', 503);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(canonical, { end: file.size - 1 })) hash.update(chunk);
  if (hash.digest('hex') !== extensionSha256) {
    throw new AppError('DUCKLAKE_EXTENSION_MISMATCH', 'The DuckLake extension does not match the pinned Windows artifact.', 503);
  }
  return quotedString(sqlPath);
}

function tableName(datasetId: string): string {
  return `dataset_${datasetRefSchema.shape.datasetId.parse(datasetId).toLowerCase().replaceAll('-', '')}`;
}

async function currentSnapshot(connection: DuckDBConnection): Promise<string> {
  const [[snapshot]] = (await connection.runAndReadAll('FROM lake.current_snapshot()')).getRowsJS();
  return readSnapshotId(snapshot);
}

function readSnapshotId(value: unknown): string {
  if (typeof value !== 'bigint') throw evidenceError('DuckLake returned an invalid snapshot ID.');
  return duckLakeSnapshotIdSchema.parse(value.toString());
}

async function transaction(connection: DuckDBConnection, operation: () => Promise<void>): Promise<void> {
  await connection.run('BEGIN');
  try {
    await operation();
    await connection.run('COMMIT');
  } catch (error) {
    await connection.run('ROLLBACK').catch(() => {});
    throw error;
  }
}

function marker(intent: DuckLakeCommit): string {
  const { runId, candidateId, candidateSha256, datasetId } = intent;
  return JSON.stringify({ runId, candidateId, candidateSha256, datasetId });
}

async function requireSchema(connection: DuckDBConnection, left: string, right: string): Promise<void> {
  const schema = async (relation: string) => (await connection.runAndReadAll(`DESCRIBE SELECT * FROM ${relation}`))
    .getRowsJS().map(([name, type]) => [name, type]);
  if (JSON.stringify(await schema(left)) !== JSON.stringify(await schema(right))) {
    throw new AppError('DUCKLAKE_SCHEMA_MISMATCH', 'The managed table and candidate must have the same columns and types.', 422);
  }
}

async function requireMatchingRows(connection: DuckDBConnection, left: string, right: string): Promise<void> {
  await requireSchema(connection, left, right);
  const difference = await connection.runAndReadAll(`
    (SELECT * FROM ${left} EXCEPT ALL SELECT * FROM ${right})
    UNION ALL
    (SELECT * FROM ${right} EXCEPT ALL SELECT * FROM ${left}) LIMIT 1
  `);
  if (difference.currentRowCount) throw evidenceError('The managed snapshot rows do not match the verified candidate.');
}

/** Fixed statements over the Workspace-owned catalog. User queries use the scoped executor. */
export class DuckLakeManagedTables {
  readonly #extensionPath: string;
  readonly #onCommitBoundary?: (phase: 'before-commit' | 'after-commit') => Promise<void>;

  constructor(extensionPath: string, onCommitBoundary?: (phase: 'before-commit' | 'after-commit') => Promise<void>) {
    this.#extensionPath = extensionPath;
    this.#onCommitBoundary = onCommitBoundary;
  }

  prepare(workspace: Workspace, existingCatalog: boolean): Promise<string> {
    return this.#attached(workspace, existingCatalog, currentSnapshot);
  }

  async commit(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, previous?: DuckLakeBacking): Promise<void> {
    const candidate = `read_parquet(${await parquetPath(workspace, intent, candidatePath, true)})`;
    const table = `lake.main.${tableName(intent.datasetId)}`;
    await this.#attached(workspace, true, async connection => {
      if (await currentSnapshot(connection) !== intent.baseSnapshot) {
        throw evidenceError('The managed catalog advanced after recording the approval intent.');
      }
      await transaction(connection, async () => {
        if (previous) {
          duckLakeBackingSchema.parse(previous);
          if (previous.catalogId !== workspace.id || `lake.main.${previous.table}` !== table ||
              BigInt(previous.snapshotId) > BigInt(intent.baseSnapshot)) {
            throw evidenceError('The approved Dataset head has an invalid managed backing.');
          }
          await requireSchema(connection, table, candidate);
          await connection.run(`DELETE FROM ${table}`);
          await connection.run(`INSERT INTO ${table} SELECT * FROM ${candidate}`);
        } else {
          await connection.run(`CREATE TABLE ${table} AS SELECT * FROM ${candidate}`);
        }
        // The ledger also ensures an empty-to-empty write gets its own snapshot.
        await connection.run('INSERT INTO lake.main.dg_commits VALUES (?, ?)', [intent.runId, marker(intent)]);
        await connection.run(`CALL lake.set_commit_message(?, ?, extra_info => ?)`, [author, intent.runId, marker(intent)]);
        await requireMatchingRows(connection, table, candidate);
        await this.#onCommitBoundary?.('before-commit');
      });
      await this.#onCommitBoundary?.('after-commit');
    });
  }

  async reconcile(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, snapshotPath: string): Promise<DuckLakeBacking | null> {
    const table = tableName(intent.datasetId);
    return this.#attached(workspace, true, async connection => {
      const result = await connection.runAndReadAll(`
        SELECT snapshot_id, author, commit_message, commit_extra_info FROM ducklake_snapshots('lake')
        WHERE commit_message = ? OR json_extract_string(TRY_CAST(commit_extra_info AS JSON), '$.runId') = ? LIMIT 2
      `, [intent.runId, intent.runId]);
      const matches = result.getRowsJS();
      const current = await currentSnapshot(connection);
      if (matches.length === 0 && current === intent.baseSnapshot) return null;

      const [nativeId, nativeAuthor, message, extra] = matches[0] ?? [];
      if (matches.length !== 1 || nativeAuthor !== author || message !== intent.runId || extra !== marker(intent)) {
        throw evidenceError('DuckLake commit history does not contain a single matching Run and candidate marker.');
      }
      const snapshotId = readSnapshotId(nativeId);
      if (BigInt(snapshotId) !== BigInt(intent.baseSnapshot) + 1n || current !== snapshotId) {
        throw evidenceError('The matching DuckLake commit is outside the expected write scope.');
      }
      const ledger = await connection.runAndReadAll(`
        SELECT marker FROM lake.main.dg_commits AT (VERSION => ${snapshotId}) WHERE run_id = ? LIMIT 2
      `, [intent.runId]);
      if (ledger.currentRowCount !== 1 || ledger.getRowsJS()[0][0] !== extra) {
        throw evidenceError('The matching DuckLake snapshot has inconsistent Run ledger evidence.');
      }

      const source = `lake.main.${table} AT (VERSION => ${snapshotId})`;
      const candidate = `read_parquet(${await parquetPath(workspace, intent, candidatePath, true)})`;
      const destination = await parquetPath(workspace, intent, snapshotPath, false);
      await requireMatchingRows(connection, source, candidate);
      await connection.run(`COPY (SELECT * FROM ${source}) TO ${destination} (FORMAT PARQUET)`);
      await requireMatchingRows(connection, `read_parquet(${destination})`, candidate);
      return { kind: 'ducklake', catalogId: workspace.id, schema: 'main', table, snapshotId };
    });
  }

  async #attached<T>(workspace: Workspace, requireExisting: boolean, run: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || version() !== 'v1.4.5') {
      throw new AppError('DUCKLAKE_UNSUPPORTED_RUNTIME', 'Managed DuckLake requires DuckDB v1.4.5 on Windows x64.', 503);
    }
    const extension = await verifiedExtension(this.#extensionPath);

    const root = join(workspace.path, '.opendata', 'ducklake');
    const data = join(root, 'data');
    const catalog = join(root, 'catalog.ducklake');
    await managedDirectory(root, !requireExisting);
    await managedDirectory(data, !requireExisting);
    const file = await statIfPresent(catalog);
    if (file ? !file.isFile() || await realpath(catalog) !== catalog : requireExisting) {
      throw evidenceError('The expected DuckLake catalog file is missing or invalid.');
    }

    const instance = await createInstance('1');
    try {
      const connection = await instance.connect();
      try {
        await connection.run(`LOAD ${extension}`);
        const path = quotedString(`ducklake:${localPath(catalog)}`);
        const dataPath = quotedString(`${localPath(data)}/`);
        await connection.run(`ATTACH ${path} AS lake (DATA_PATH ${dataPath}, METADATA_CATALOG 'lake_metadata',
          CREATE_IF_NOT_EXISTS ${requireExisting ? 'false' : 'true'}, DATA_INLINING_ROW_LIMIT 0)`);
        try {
          await this.#checkIdentity(connection, workspace.id, requireExisting);
          return await run(connection);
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

  async #checkIdentity(connection: DuckDBConnection, workspaceId: string, requireExisting: boolean): Promise<void> {
    if (!requireExisting && await currentSnapshot(connection) === '0') {
      await transaction(connection, async () => {
        await connection.run('CREATE TABLE lake.main.dg_workspace (id UUID)');
        await connection.run('INSERT INTO lake.main.dg_workspace VALUES (?)', [workspaceId]);
        await connection.run('CREATE TABLE lake.main.dg_commits (run_id UUID, marker VARCHAR)');
      });
    }
    const identity = (await connection.runAndReadAll('SELECT CAST(id AS VARCHAR) FROM lake.main.dg_workspace LIMIT 2')).getRowsJS();
    if (identity.length !== 1 || identity[0][0] !== workspaceId) {
      throw evidenceError('The DuckLake catalog belongs to a different Workspace.');
    }
  }
}
