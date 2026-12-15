import { createHash, randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { AppError, assetManifestSchema, datasetVersionSchema, pipelineRevisionSchema, savedQuerySchema, workspaceSchema } from '@data-governor/protocol';
import type { AssetManifest, DatasetRef, DatasetVersion, ImportedAsset, NamedInput, PipelineInput, PipelineRevision, SavedQuery, SaveQueryInput, Workspace } from '@data-governor/protocol';
import { savedDashboardSchema } from '@data-governor/protocol/dashboard';
import type { SavedDashboard, SaveDashboardInput } from '@data-governor/protocol/dashboard';
import { feedbackSchema } from '@data-governor/protocol/feedback';
import type { Feedback, FeedbackDraft, PiSession } from '@data-governor/protocol/feedback';
import { assetReleaseSchema } from '@data-governor/protocol/studio';
import type { AssetRelease, WorkspaceContents } from '@data-governor/protocol/studio';
import { LocalStorage } from '@data-governor/storage';
import type { S3Storage } from '@data-governor/storage/s3';
import type { DatasetFiles, ManagedTables } from './compute.ts';
import { transaction } from './database.ts';
import { projectMigration, ProjectStore } from './projects.ts';
import { RunStore } from './runs.ts';
import { remoteSourceMigration, SourceStore } from './sources.ts';
import type { RemoteSourceAdapter } from './sources.ts';

const sqliteBusy = 5;
const sqliteLocked = 6;
const revisionKinds = { pipeline: 'PIPELINE_NOT_FOUND', query: 'QUERY_NOT_FOUND', dashboard: 'DASHBOARD_NOT_FOUND' } as const;
type RevisionKind = keyof typeof revisionKinds;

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
  `CREATE TABLE resource_revisions (
    resource_id TEXT NOT NULL REFERENCES resources(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    snapshot TEXT NOT NULL,
    derived_dataset_id TEXT UNIQUE,
    PRIMARY KEY (resource_id, revision)
  ) STRICT;
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    pipeline_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    snapshot TEXT NOT NULL,
    candidate_id TEXT UNIQUE,
    candidate_sha256 TEXT,
    candidate_bytes INTEGER,
    output_version_id TEXT UNIQUE REFERENCES dataset_versions(id),
    FOREIGN KEY (pipeline_id, revision) REFERENCES resource_revisions(resource_id, revision)
  ) STRICT;
  CREATE TABLE asset_imports (
    asset_id TEXT PRIMARY KEY,
    manifest_sha256 TEXT NOT NULL,
    manifest TEXT NOT NULL,
    version_id TEXT NOT NULL UNIQUE REFERENCES dataset_versions(id),
    query_id TEXT NOT NULL UNIQUE,
    query_revision INTEGER NOT NULL,
    FOREIGN KEY (query_id, query_revision) REFERENCES resource_revisions(resource_id, revision)
  ) STRICT;`,
  `CREATE TABLE asset_releases (
    asset_id TEXT PRIMARY KEY,
    manifest TEXT NOT NULL,
    directory TEXT NOT NULL
  ) STRICT;`,
  `CREATE TABLE pi_sessions (
    id TEXT PRIMARY KEY
  ) STRICT;
  CREATE TABLE feedback (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES pi_sessions(id),
    resource TEXT NOT NULL,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    anchor TEXT,
    created_at TEXT NOT NULL,
    read_at TEXT
  ) STRICT;
  CREATE INDEX feedback_pending ON feedback (session_id) WHERE read_at IS NULL;`,
  `CREATE INDEX dashboard_workspace ON resources (workspace_id) WHERE kind = 'dashboard';`,
  `CREATE TABLE ducklake_backings (
    version_id TEXT PRIMARY KEY REFERENCES dataset_versions(id),
    catalog_id TEXT NOT NULL REFERENCES workspaces(id),
    schema_name TEXT NOT NULL CHECK (schema_name = 'main'),
    table_name TEXT NOT NULL,
    snapshot_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE ducklake_approval_intent (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
    dataset_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    candidate_sha256 TEXT NOT NULL,
    candidate_bytes INTEGER NOT NULL,
    base_snapshot TEXT NOT NULL,
    approved_by TEXT NOT NULL
  ) STRICT;`,
  remoteSourceMigration,
  `CREATE TABLE s3_backings (
    version_id TEXT PRIMARY KEY REFERENCES dataset_versions(id),
    identity TEXT NOT NULL
  ) STRICT;
  CREATE TABLE s3_approval_intents (
    run_id TEXT PRIMARY KEY REFERENCES runs(id),
    namespace TEXT NOT NULL,
    approved_by TEXT NOT NULL
  ) STRICT;`,
  projectMigration,
];

const inboxPageSize = 20;

const datasetVersionRows = `
  SELECT r.workspace_id AS workspaceId, r.id AS datasetId, v.id, v.version, r.name,
         s.path AS sourcePath, v.sha256, v.bytes, v.created_at AS createdAt,
         COALESCE(o.identity, CASE WHEN b.version_id IS NOT NULL THEN json_object('kind', 'ducklake', 'catalogId', b.catalog_id,
           'schema', b.schema_name, 'table', b.table_name, 'snapshotId', b.snapshot_id) END) AS backing,
         remote.evidence AS sourceEvidence
  FROM dataset_versions AS v
  JOIN resources AS r ON r.id = v.dataset_id
  JOIN sources AS s ON s.id = v.source_id AND s.workspace_id = r.workspace_id
  LEFT JOIN ducklake_backings AS b ON b.version_id = v.id
  LEFT JOIN s3_backings AS o ON o.version_id = v.id
  LEFT JOIN remote_source_imports AS remote ON remote.version_id = v.id
  WHERE r.workspace_id = ? AND r.kind = 'dataset'
`;

const assetImportRows = `
  SELECT a.manifest_sha256, a.manifest, a.version_id, v.dataset_id, a.query_id, a.query_revision
  FROM asset_imports AS a JOIN dataset_versions AS v ON v.id = a.version_id
`;

function readAssetRelease(row: Record<string, SQLOutputValue>): AssetRelease {
  return assetReleaseSchema.parse({ manifest: JSON.parse(String(row.manifest)), directory: row.directory });
}

function readDatasetVersion({ backing, sourceEvidence, ...row }: Record<string, SQLOutputValue>): DatasetVersion {
  return datasetVersionSchema.parse({ ...row,
    ...(backing === null ? {} : { backing: JSON.parse(String(backing)) }),
    ...(sourceEvidence === null ? {} : { sourceEvidence: JSON.parse(String(sourceEvidence)) }),
  });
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
  readonly projects: ProjectStore;
  readonly runs: RunStore;
  readonly sources: SourceStore;
  readonly #workspace: Workspace;
  readonly #storage: LocalStorage;
  readonly #s3?: S3Storage;
  readonly #downloads = new Map<string, Promise<string>>();
  readonly #db: DatabaseSync;
  readonly #lock: DatabaseSync;

  private constructor(workspace: Workspace, storage: LocalStorage, db: DatabaseSync, lock: DatabaseSync, tables?: ManagedTables, s3?: S3Storage) {
    this.#workspace = workspace;
    this.#storage = storage;
    this.#s3 = s3;
    this.#db = db;
    this.#lock = lock;
    this.projects = new ProjectStore(db, this, storage);
    this.runs = new RunStore(db, storage, this, tables, s3);
    this.sources = new SourceStore(db, storage, workspace.id);
  }

  static async open(path: string, create: boolean, tables?: ManagedTables, s3?: S3Storage): Promise<WorkspaceSession> {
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
      await storage.clearRemoteSourceScratch();
      if (!existing) {
        db.prepare('INSERT INTO workspaces (singleton, id) VALUES (1, ?)').run(workspace.id);
      }
      await storage.ensureWorkspaceManifest(workspace.id);

      const session = new WorkspaceSession(workspace, storage, db, lock, tables, s3);
      for (const row of db.prepare('SELECT version_id FROM import_intents').all()) {
        await session.#settleImport(datasetVersionSchema.shape.id.parse(row.version_id));
      }
      await storage.recoverPythonScratch();
      await session.runs.recover();
      session.projects.recover();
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

  datasetVersionMetadata(ref: DatasetRef): DatasetVersion {
    return this.#datasetVersion(ref);
  }

  attachPiSession(sessionId: string): PiSession {
    this.#db.prepare('INSERT INTO pi_sessions (id) VALUES (?) ON CONFLICT (id) DO NOTHING').run(sessionId);
    return { workspaceId: this.#workspace.id, sessionId };
  }

  submitFeedback(sessionId: string, draft: FeedbackDraft): Feedback {
    if (!this.#db.prepare('SELECT 1 FROM pi_sessions WHERE id = ?').get(sessionId)) {
      throw new AppError('PI_SESSION_NOT_FOUND', 'This Pi session has not attached to the workspace.', 404);
    }
    const resource = { ...draft.resource, id: draft.resource.id.toLowerCase() };
    if (resource.kind === 'dataset') {
      resource.versionId = resource.versionId.toLowerCase();
      this.#datasetVersion({ datasetId: resource.id, versionId: resource.versionId });
    } else {
      this.#readRevision(resource.id, resource.kind, resource.revision);
    }
    const item = feedbackSchema.parse({
      ...draft, resource, workspaceId: this.#workspace.id, sessionId,
      id: randomUUID(), createdAt: new Date().toISOString(), readAt: null,
    });
    this.#db.prepare(`
      INSERT INTO feedback (id, session_id, resource, author, text, anchor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(item.id, item.sessionId, JSON.stringify(item.resource), item.author, item.text, item.anchor ?? null, item.createdAt);
    return item;
  }

  feedbackInbox(sessionId: string): { feedback: Feedback[]; hasMore: boolean } {
    const rows = this.#db.prepare(`
      SELECT * FROM feedback WHERE session_id = ? AND read_at IS NULL ORDER BY rowid LIMIT ?
    `).all(sessionId, inboxPageSize + 1);
    return { feedback: rows.slice(0, inboxPageSize).map(row => this.#readFeedback(row)), hasMore: rows.length > inboxPageSize };
  }

  markFeedbackRead(sessionId: string, feedbackId: string): Feedback {
    const row = this.#db.prepare(`
      UPDATE feedback SET read_at = COALESCE(read_at, ?) WHERE session_id = ? AND id = ? RETURNING *
    `).get(new Date().toISOString(), sessionId, feedbackId);
    if (!row) throw new AppError('FEEDBACK_NOT_FOUND', 'The feedback item could not be found in this session.', 404);
    return this.#readFeedback(row);
  }

  #readFeedback(row: Record<string, SQLOutputValue>): Feedback {
    return feedbackSchema.parse({
      workspaceId: this.#workspace.id, sessionId: row.session_id, resource: JSON.parse(String(row.resource)),
      id: row.id, text: row.text, author: row.author, anchor: row.anchor ?? undefined, createdAt: row.created_at, readAt: row.read_at,
    });
  }

  contents(): WorkspaceContents {
    // The synchronous reads share the Workspace session's held writer lock.
    const datasets = this.#db.prepare(`${datasetVersionRows} ORDER BY r.rowid, v.version DESC`)
      .all(this.#workspace.id).map(readDatasetVersion);
    const revisions = this.#db.prepare(`
      SELECT r.kind, d.snapshot FROM resource_revisions AS d JOIN resources AS r ON r.id = d.resource_id
      WHERE r.workspace_id = ? AND r.kind IN ('pipeline', 'query') ORDER BY r.rowid, d.revision DESC
    `).all(this.#workspace.id);
    const pipelines: PipelineRevision[] = [];
    const queries: SavedQuery[] = [];
    for (const row of revisions) {
      const snapshot: unknown = JSON.parse(String(row.snapshot));
      if (row.kind === 'pipeline') pipelines.push(pipelineRevisionSchema.parse(snapshot));
      if (row.kind === 'query') queries.push(savedQuerySchema.parse(snapshot));
    }
    const exports = this.#db.prepare('SELECT manifest, directory FROM asset_releases ORDER BY rowid DESC').all().map(readAssetRelease);
    const imports = this.#db.prepare(`${assetImportRows} ORDER BY a.rowid DESC`).all().map(row => this.#readAssetImport(row).local);
    return { workspace: this.workspace, datasets, pipelines, queries, runs: this.runs.list(), exports, imports };
  }

  async importDataset(sourcePath: string, name: string): Promise<DatasetVersion> {
    return this.#importParquet(name, async id => ({ sourcePath, ...await this.#storage.stageParquet(sourcePath, id) }));
  }

  async importSource(sourceId: string, name: string | undefined, adapter: RemoteSourceAdapter, signal: AbortSignal, mode?: 'copy' | 'pin'): Promise<DatasetVersion> {
    const source = this.sources.get(sourceId);
    if (mode === 'pin' && source.kind !== 's3') throw new AppError('SOURCE_PIN_UNSUPPORTED', 'Only eligible S3 objects can be pinned.', 422);
    return this.#importParquet(name ?? source.name, async id => {
      const imported = await this.sources.read(source, adapter, signal, undefined, this.#storage.stagedParquetPath(id), mode);
      const fingerprint = await this.#storage.fingerprintStagedParquet(id, signal);
      if (imported.fingerprint && (fingerprint.sha256 !== imported.fingerprint.sha256 || fingerprint.bytes !== imported.fingerprint.bytes)) {
        throw new AppError('S3_FINGERPRINT_MISMATCH', 'The staged Parquet does not match the downloaded S3 object.', 409);
      }
      if (mode === 'pin' && !imported.backing) throw new AppError('S3_IMMUTABLE_IDENTITY_REQUIRED', 'The source has no immutable S3 backing.', 422);
      const sourcePath = source.kind === 'http' ? source.url :
        source.kind === 's3' ? `s3-source:${source.profile}/${source.key}` :
          `postgresql-source:${source.profile}/${encodeURIComponent(source.schema)}/${encodeURIComponent(source.table)}`;
      return { ...fingerprint, sourcePath, sourceEvidence: imported.evidence, backing: imported.backing };
    });
  }

  async #importParquet(name: string, stage: (id: string) => Promise<Pick<DatasetVersion, 'sourcePath' | 'sha256' | 'bytes' | 'sourceEvidence' | 'backing'>>): Promise<DatasetVersion> {
    const id = randomUUID();
    this.#db.prepare('INSERT INTO import_intents (version_id) VALUES (?)').run(id);
    try {
      const staged = await stage(id);
      const version = datasetVersionSchema.parse({
        workspaceId: this.#workspace.id,
        datasetId: randomUUID(),
        id,
        version: 1,
        name,
        ...staged,
        createdAt: new Date().toISOString(),
      });
      if (!version.backing) await this.#storage.publishParquet(id);
      transaction(this.#db, () => this.insertDatasetVersion(version));
      return version;
    } finally {
      // If cleanup fails, the durable intent lets the next catalog open retry it.
      if (!this.#db.isTransaction) await this.#settleImport(id).catch(() => {});
    }
  }

  async resolveDatasetVersion(datasetId: string, versionId: string): Promise<{ version: DatasetVersion; filePath: string }> {
    const version = this.#datasetVersion({ datasetId, versionId });
    const filePath = version.backing?.kind === 's3' ? await this.#cachedS3(version) : await this.#storage.resolveParquet(version.id, version.bytes);
    return { version, filePath };
  }

  async resolveDatasetFiles(primary: DatasetRef, inputs?: NamedInput[], signal?: AbortSignal): Promise<DatasetFiles> {
    const { filePath } = await this.resolveDatasetVersion(primary.datasetId, primary.versionId);
    if (!inputs?.length) return { filePath };
    const files = [];
    for (const input of inputs) {
      signal?.throwIfAborted();
      const source = await this.resolveDatasetVersion(input.datasetId, input.versionId);
      files.push({ alias: input.alias, filePath: source.filePath });
    }
    return { filePath, inputs: files };
  }

  async #cachedS3(version: DatasetVersion): Promise<string> {
    const pending = this.#downloads.get(version.id);
    if (pending) return pending;
    const download = this.#downloadS3(version);
    this.#downloads.set(version.id, download);
    try {
      return await download;
    } finally {
      this.#downloads.delete(version.id);
    }
  }

  async #downloadS3(version: DatasetVersion): Promise<string> {
    if (!this.#s3 || version.backing?.kind !== 's3') throw new AppError('S3_UNAVAILABLE', 'S3 access is unavailable in this catalog.', 503);
    const object = await this.#s3.check(version.backing, version.bytes);
    try {
      const path = await this.#storage.resolveParquet(version.id, version.bytes);
      await this.#storage.settleImport(version.id, true, 'snapshot');
      return path;
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'MANAGED_FILE_UNAVAILABLE') throw error;
    }
    const signal = AbortSignal.timeout(600_000);
    await this.#storage.settleImport(version.id, false, 'snapshot');
    try {
      const fingerprint = await this.#s3.fingerprint(object, signal, this.#storage.stagedParquetPath(version.id, 'snapshot'));
      if (fingerprint.bytes !== version.bytes || fingerprint.sha256 !== version.sha256) {
        throw new AppError('S3_FINGERPRINT_MISMATCH', 'The S3 bytes do not match the published dataset fingerprint.', 409);
      }
      await this.#storage.publishParquet(version.id, 'snapshot');
    } finally {
      await this.#storage.settleImport(version.id, true, 'snapshot');
    }
    return this.#storage.resolveParquet(version.id, version.bytes);
  }

  registerPipeline(input: PipelineInput): PipelineRevision {
    const { id = randomUUID(), expectedRevision, ...definition } = input;
    return transaction(this.#db, () => {
      const revision = this.#nextRevision(id, 'pipeline', input.name, expectedRevision);
      this.#datasetVersion(input.input);
      for (const source of input.inputs ?? []) this.#datasetVersion(source);
      if (input.output.kind === 'existing' && !this.currentVersion(input.output.datasetId)) {
        throw new AppError('DATASET_NOT_FOUND', 'The target dataset could not be found in this workspace.', 404);
      }
      const sha256 = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
      const snapshot = pipelineRevisionSchema.parse({ ...definition, id, revision, sha256 });
      const derivedDatasetId = input.output.kind === 'new' ? randomUUID() : null;
      this.#insertRevision(snapshot, derivedDatasetId);
      return snapshot;
    });
  }

  getPipeline(id: string, revision?: number): { pipeline: PipelineRevision; derivedDatasetId: string | null } {
    const row = this.#readRevision(id, 'pipeline', revision);
    const derivedDatasetId = row.derived_dataset_id === null ? null : datasetVersionSchema.shape.datasetId.parse(row.derived_dataset_id);
    return { pipeline: pipelineRevisionSchema.parse(JSON.parse(String(row.snapshot))), derivedDatasetId };
  }

  saveQuery(input: SaveQueryInput): SavedQuery {
    this.#datasetVersion(input.dataset);
    for (const source of input.inputs ?? []) this.#datasetVersion(source);
    return transaction(this.#db, () => this.#insertQuery(input));
  }

  getSavedQuery(id: string, revision?: number): SavedQuery {
    const row = this.#readRevision(id, 'query', revision);
    return savedQuerySchema.parse(JSON.parse(String(row.snapshot)));
  }

  listDashboards(): SavedDashboard[] {
    return this.#db.prepare(`
      SELECT d.snapshot FROM resources AS r JOIN resource_revisions AS d ON d.resource_id = r.id
      WHERE r.workspace_id = ? AND r.kind = 'dashboard' AND d.revision = (
        SELECT MAX(revision) FROM resource_revisions WHERE resource_id = r.id
      ) ORDER BY r.rowid
    `).all(this.#workspace.id).map(row => savedDashboardSchema.parse(JSON.parse(String(row.snapshot))));
  }

  getDashboard(id: string, revision?: number): SavedDashboard {
    const row = this.#readRevision(id, 'dashboard', revision);
    return savedDashboardSchema.parse(JSON.parse(String(row.snapshot)));
  }

  saveDashboard(input: SaveDashboardInput): SavedDashboard {
    const { id = randomUUID(), expectedRevision, ...definition } = input;
    return transaction(this.#db, () => {
      const revision = this.#nextRevision(id, 'dashboard', definition.name, expectedRevision);
      this.#datasetVersion(definition.dataset);
      const snapshot = savedDashboardSchema.parse({ ...definition, id, revision });
      this.#insertRevision(snapshot);
      return snapshot;
    });
  }

  async importAssetVersion(manifest: AssetManifest, manifestSha256: string, sourcePath: string): Promise<ImportedAsset> {
    const identity = manifest.id.toLowerCase();
    const provenance = JSON.stringify(manifest);
    const existing = this.#replayAssetImport(identity, manifestSha256, provenance);
    if (existing) return existing;

    const id = randomUUID();
    this.#db.prepare('INSERT INTO import_intents (version_id) VALUES (?)').run(id);
    try {
      const fingerprint = await this.#storage.stageParquet(sourcePath, id);
      if (fingerprint.sha256 !== manifest.data.sha256.toLowerCase() || fingerprint.bytes !== manifest.data.bytes) {
        throw new AppError('ASSET_DIGEST_MISMATCH', 'The staged data does not match the Asset manifest.', 422);
      }
      const version = datasetVersionSchema.parse({
        workspaceId: this.#workspace.id, datasetId: randomUUID(), id, version: 1, name: manifest.data.name,
        sourcePath, ...fingerprint, createdAt: new Date().toISOString(),
      });
      await this.#storage.publishParquet(id);
      return transaction(this.#db, () => {
        const imported = this.#replayAssetImport(identity, manifestSha256, provenance);
        if (imported) return imported;

        this.insertDatasetVersion(version);
        const { name, sql, parameters } = manifest.query;
        const query = this.#insertQuery({ name, sql, parameters, dataset: { datasetId: version.datasetId, versionId: id } });
        this.#db.prepare(`INSERT INTO asset_imports (asset_id, manifest_sha256, manifest, version_id, query_id, query_revision)
                          VALUES (?, ?, ?, ?, ?, ?)`).run(identity, manifestSha256, provenance, id, query.id, query.revision);
        return { assetId: manifest.id, version, query };
      });
    } finally {
      if (!this.#db.isTransaction) await this.#settleImport(id).catch(() => {});
    }
  }

  getImportedAsset(id: string): { manifest: AssetManifest; local: ImportedAsset } {
    const row = this.#assetImportRow(id);
    if (!row) throw new AppError('ASSET_NOT_FOUND', 'The imported Asset could not be found in this workspace.', 404);
    return this.#readAssetImport(row);
  }

  recordAssetRelease(release: AssetRelease): AssetRelease {
    const { manifest, directory } = release;
    if (manifest.data.workspaceId !== this.#workspace.id) {
      throw new AppError('INVALID_INPUT', 'The Asset release belongs to another workspace.', 422);
    }
    this.#db.prepare('INSERT INTO asset_releases (asset_id, manifest, directory) VALUES (?, ?, ?)')
      .run(manifest.id.toLowerCase(), JSON.stringify(manifest), directory);
    return release;
  }

  getAssetRelease(id: string): AssetRelease {
    const row = this.#db.prepare('SELECT manifest, directory FROM asset_releases WHERE asset_id = ?').get(id);
    if (!row) throw new AppError('ASSET_NOT_FOUND', 'The approved Asset release could not be found in this workspace.', 404);
    return readAssetRelease(row);
  }

  currentVersion(datasetId: string): DatasetVersion | undefined {
    const row = this.#db.prepare(`
      SELECT id FROM dataset_versions WHERE dataset_id = ? ORDER BY version DESC LIMIT 1
    `).get(datasetId);
    return row && this.#datasetVersion({ datasetId, versionId: String(row.id) });
  }

  datasetVersions(datasetId: string): DatasetVersion[] {
    return this.#db.prepare(`${datasetVersionRows} AND r.id = ? ORDER BY v.version`)
      .all(this.#workspace.id, datasetId).map(readDatasetVersion);
  }

  // The caller inserts the version and any related records in one transaction.
  insertDatasetVersion(version: DatasetVersion): void {
    const sourceId = randomUUID();
    this.#db.prepare(`INSERT INTO sources (id, workspace_id, path, format) VALUES (?, ?, ?, 'parquet')`)
      .run(sourceId, version.workspaceId, version.sourcePath);
    if (version.version === 1) {
      this.#db.prepare(`INSERT INTO resources (id, workspace_id, kind, name) VALUES (?, ?, 'dataset', ?)`)
        .run(version.datasetId, version.workspaceId, version.name);
    }
    this.#db.prepare(`
      INSERT INTO dataset_versions (id, dataset_id, source_id, version, sha256, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(version.id, version.datasetId, sourceId, version.version, version.sha256, version.bytes, version.createdAt);
    if (version.sourceEvidence) this.sources.recordImport(version.id, version.sourceEvidence);
    if (version.backing?.kind === 'ducklake') {
      const { catalogId, schema, table, snapshotId } = version.backing;
      this.#db.prepare(`INSERT INTO ducklake_backings (version_id, catalog_id, schema_name, table_name, snapshot_id)
        VALUES (?, ?, ?, ?, ?)`).run(version.id, catalogId, schema, table, snapshotId);
    }
    if (version.backing?.kind === 's3') {
      this.#db.prepare('INSERT INTO s3_backings (version_id, identity) VALUES (?, ?)').run(version.id, JSON.stringify(version.backing));
    }
  }

  close(): void {
    try {
      this.#db.close();
    } finally {
      this.#lock.close();
    }
  }

  #datasetVersion({ datasetId, versionId }: DatasetRef): DatasetVersion {
    const row = this.#db.prepare(`${datasetVersionRows} AND v.id = ? AND r.id = ?`).get(this.#workspace.id, versionId, datasetId);
    if (!row) {
      throw new AppError('DATASET_VERSION_NOT_FOUND', 'The dataset version could not be found in this workspace.', 404);
    }
    return readDatasetVersion(row);
  }

  #assetImportRow(id: string) {
    return this.#db.prepare(`${assetImportRows} WHERE a.asset_id = ?`).get(id);
  }

  #replayAssetImport(id: string, sha256: string, provenance: string): ImportedAsset | undefined {
    const row = this.#assetImportRow(id);
    if (!row) return;
    if (row.manifest_sha256 !== sha256 || row.manifest !== provenance) {
      throw new AppError('ASSET_CONFLICT', 'This Asset identity already has a different manifest in the workspace.', 409);
    }
    return this.#readAssetImport(row).local;
  }

  #readAssetImport(row: Record<string, SQLOutputValue>): { manifest: AssetManifest; local: ImportedAsset } {
    const manifest = assetManifestSchema.parse(JSON.parse(String(row.manifest)));
    const version = this.#datasetVersion({ datasetId: String(row.dataset_id), versionId: String(row.version_id) });
    const query = this.getSavedQuery(String(row.query_id), Number(row.query_revision));
    return { manifest, local: { assetId: manifest.id, version, query } };
  }

  #readRevision(id: string, kind: RevisionKind, revision?: number) {
    const row = this.#db.prepare(`
      SELECT d.snapshot, d.derived_dataset_id FROM resource_revisions AS d
      JOIN resources AS r ON r.id = d.resource_id
      WHERE d.resource_id = ? AND r.kind = ? AND r.workspace_id = ? AND (? IS NULL OR d.revision = ?)
      ORDER BY d.revision DESC LIMIT 1
    `).get(id, kind, this.#workspace.id, revision ?? null, revision ?? null);
    if (!row) {
      throw new AppError(revisionKinds[kind], 'The resource revision could not be found in this workspace.', 404);
    }
    return row;
  }

  #nextRevision(id: string, kind: RevisionKind, name: string, expectedRevision?: number): number {
    const current = this.#db.prepare(`
      SELECT r.kind, MAX(d.revision) AS revision FROM resources AS r
      LEFT JOIN resource_revisions AS d ON d.resource_id = r.id WHERE r.id = ? GROUP BY r.id
    `).get(id);
    if (current?.kind === kind && current.revision === expectedRevision) {
      this.#db.prepare('UPDATE resources SET name = ? WHERE id = ?').run(name, id);
      return expectedRevision + 1;
    }
    if (current || expectedRevision !== undefined) {
      throw new AppError('REVISION_CONFLICT', 'The expected resource revision does not match the current revision.', 409);
    }
    this.#db.prepare('INSERT INTO resources (id, workspace_id, kind, name) VALUES (?, ?, ?, ?)')
      .run(id, this.#workspace.id, kind, name);
    return 1;
  }

  #insertQuery(input: SaveQueryInput): SavedQuery {
    const { id = randomUUID(), expectedRevision, ...definition } = input;
    const revision = this.#nextRevision(id, 'query', input.name, expectedRevision);
    const snapshot = savedQuerySchema.parse({ ...definition, id, revision });
    this.#insertRevision(snapshot);
    return snapshot;
  }

  #insertRevision(snapshot: PipelineRevision | SavedQuery | SavedDashboard, derivedDatasetId: string | null = null): void {
    this.#db.prepare(`INSERT INTO resource_revisions (resource_id, revision, snapshot, derived_dataset_id) VALUES (?, ?, ?, ?)`)
      .run(snapshot.id, snapshot.revision, JSON.stringify(snapshot), derivedDatasetId);
  }

  async #settleImport(id: string): Promise<void> {
    const committed = Boolean(this.#db.prepare('SELECT 1 FROM dataset_versions WHERE id = ?').get(id));
    await this.#storage.settleImport(id, committed);
    this.#db.prepare('DELETE FROM import_intents WHERE version_id = ?').run(id);
  }
}
