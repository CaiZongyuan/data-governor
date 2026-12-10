import { randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { AppError, datasetVersionSchema, workspaceSchema } from '@data-governor/protocol';
import type { DatasetVersion, Workspace } from '@data-governor/protocol';
import { LocalStorage } from '@data-governor/storage';

const sqliteBusy = 5;
const sqliteLocked = 6;

const migrations = [
  `CREATE TABLE workspaces (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    path TEXT NOT NULL,
    format TEXT NOT NULL
  ) STRICT;
  CREATE TABLE resources (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL,
    name TEXT NOT NULL
  ) STRICT;
  CREATE TABLE dataset_versions (
    id TEXT PRIMARY KEY,
    dataset_id TEXT NOT NULL REFERENCES resources(id),
    source_id TEXT NOT NULL REFERENCES sources(id),
    version INTEGER NOT NULL CHECK (version > 0),
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    created_at TEXT NOT NULL,
    UNIQUE (dataset_id, version)
  ) STRICT;
  CREATE TABLE import_intents (
    version_id TEXT PRIMARY KEY
  ) STRICT;`,
];

function transaction(db: DatabaseSync, operation: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    operation();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

async function migrate(db: DatabaseSync, path: string): Promise<void> {
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof version !== 'number' || version < 0 || version > migrations.length) {
    throw new AppError('UNSUPPORTED_CATALOG_VERSION', 'The catalog schema version is unsupported.', 500);
  }
  if (version > 0 && version < migrations.length) {
    await backup(db, `${path}.v${version}.bak`);
  }
  for (let i = version; i < migrations.length; i++) {
    transaction(db, () => {
      db.exec(migrations[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

function acquireWriter(path: string): DatabaseSync {
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    // Keep the OS-backed SQLite writer lock for the catalog's lifetime.
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff;
    if (code === sqliteBusy || code === sqliteLocked) {
      throw new AppError('WORKSPACE_LOCKED', 'Another catalog holds the workspace write lock.', 409, true);
    }
    throw error;
  }
}

export class WorkspaceSession {
  readonly #workspace: Workspace;
  readonly #storage: LocalStorage;
  readonly #db: DatabaseSync;
  readonly #lock: DatabaseSync;

  private constructor(workspace: Workspace, storage: LocalStorage, db: DatabaseSync, lock: DatabaseSync) {
    this.#workspace = workspace;
    this.#storage = storage;
    this.#db = db;
    this.#lock = lock;
  }

  static async open(path: string, create: boolean): Promise<WorkspaceSession> {
    const storage = new LocalStorage(path);
    await storage.prepareCatalog(create);
    const lock = acquireWriter(storage.lockPath);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(storage.catalogPath, { enableForeignKeyConstraints: true });
      db.exec('PRAGMA synchronous = FULL');
      await migrate(db, storage.catalogPath);

      const existing = db.prepare('SELECT id FROM workspaces WHERE singleton = 1').get();
      if (!existing && !create) {
        throw new AppError('WORKSPACE_NOT_FOUND', 'The workspace has not been initialized.', 404);
      }
      if (!existing && await storage.hasWorkspaceManifest()) {
        throw new AppError('WORKSPACE_CONFLICT', 'The workspace manifest already exists without a registered catalog.', 409);
      }

      const workspace = workspaceSchema.parse({ id: existing ? existing.id : randomUUID(), path });
      await storage.prepareStorage();
      if (!existing) {
        db.prepare('INSERT INTO workspaces (singleton, id) VALUES (1, ?)').run(workspace.id);
      }
      await storage.ensureWorkspaceManifest(workspace.id);

      const session = new WorkspaceSession(workspace, storage, db, lock);
      for (const row of db.prepare('SELECT version_id FROM import_intents').all()) {
        await session.#settleImport(datasetVersionSchema.shape.id.parse(row.version_id));
      }
      return session;
    } catch (error) {
      try {
        db?.close();
      } finally {
        lock.close();
      }
      throw error;
    }
  }

  get workspace(): Workspace {
    return { ...this.#workspace };
  }

  async importDataset(sourcePath: string, name: string): Promise<DatasetVersion> {
    const id = randomUUID();
    this.#db.prepare('INSERT INTO import_intents (version_id) VALUES (?)').run(id);
    try {
      const fingerprint = await this.#storage.stageParquet(sourcePath, id);
      const version = datasetVersionSchema.parse({
        workspaceId: this.#workspace.id,
        datasetId: randomUUID(),
        id,
        version: 1,
        name,
        sourcePath,
        ...fingerprint,
        createdAt: new Date().toISOString(),
      });
      await this.#storage.publishParquet(id);
      this.#commitImport(version);
      return version;
    } finally {
      // If cleanup fails, the durable intent lets the next catalog open retry it.
      if (!this.#db.isTransaction) await this.#settleImport(id).catch(() => {});
    }
  }

  async resolveDatasetVersion(datasetId: string, versionId: string): Promise<{ version: DatasetVersion; filePath: string }> {
    const row = this.#db.prepare(`
      SELECT r.workspace_id AS workspaceId, r.id AS datasetId, v.id, v.version, r.name,
             s.path AS sourcePath, v.sha256, v.bytes, v.created_at AS createdAt
      FROM dataset_versions AS v
      JOIN resources AS r ON r.id = v.dataset_id
      JOIN sources AS s ON s.id = v.source_id AND s.workspace_id = r.workspace_id
      WHERE v.id = ? AND r.id = ? AND r.workspace_id = ? AND r.kind = 'dataset'
    `).get(versionId, datasetId, this.#workspace.id);
    if (!row) {
      throw new AppError('DATASET_VERSION_NOT_FOUND', 'The dataset version could not be found in this workspace.', 404);
    }
    const version = datasetVersionSchema.parse(row);
    return { version, filePath: await this.#storage.resolveParquet(version.id, version.bytes) };
  }

  close(): void {
    try {
      this.#db.close();
    } finally {
      this.#lock.close();
    }
  }

  #commitImport(version: DatasetVersion): void {
    const sourceId = randomUUID();
    transaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO sources (id, workspace_id, path, format) VALUES (?, ?, ?, 'parquet')`)
        .run(sourceId, version.workspaceId, version.sourcePath);
      this.#db.prepare(`INSERT INTO resources (id, workspace_id, kind, name) VALUES (?, ?, 'dataset', ?)`)
        .run(version.datasetId, version.workspaceId, version.name);
      this.#db.prepare(`
        INSERT INTO dataset_versions (id, dataset_id, source_id, version, sha256, bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(version.id, version.datasetId, sourceId, version.version, version.sha256, version.bytes, version.createdAt);
    });
  }

  async #settleImport(id: string): Promise<void> {
    const committed = Boolean(this.#db.prepare('SELECT 1 FROM dataset_versions WHERE id = ?').get(id));
    await this.#storage.settleImport(id, committed);
    this.#db.prepare('DELETE FROM import_intents WHERE version_id = ?').run(id);
  }
}
