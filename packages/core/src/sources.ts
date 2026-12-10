import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '@data-governor/protocol';
import type { DatasetVersion, QueryResult } from '@data-governor/protocol';
import type { S3Backing } from '@data-governor/protocol/s3';
import { remoteSourceSchema, sourceEvidenceSchema } from '@data-governor/protocol/sources';
import type { RemoteSource, RemoteSourceInput, SourceEvidence } from '@data-governor/protocol/sources';
import type { LocalStorage } from '@data-governor/storage';

export const remoteSourceMigration = `CREATE TABLE registered_remote_sources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  definition TEXT NOT NULL
) STRICT;
CREATE TABLE remote_source_imports (
  version_id TEXT PRIMARY KEY REFERENCES dataset_versions(id),
  source_id TEXT NOT NULL REFERENCES registered_remote_sources(id),
  evidence TEXT NOT NULL
) STRICT;`;

export interface RemoteSourceAdapter {
  register(source: RemoteSource, signal: AbortSignal): Promise<RemoteSource>;
  read(source: RemoteSource, files: { parquet: string; csv: string }, limit: number | undefined, signal: AbortSignal, mode?: 'copy' | 'pin'): Promise<{
    evidence: SourceEvidence;
    page: QueryResult;
    backing?: S3Backing;
    fingerprint?: Pick<DatasetVersion, 'bytes' | 'sha256'>;
  }>;
}

export class SourceStore {
  #active = false;
  readonly #db: DatabaseSync;
  readonly #storage: LocalStorage;
  readonly #workspaceId: string;

  constructor(db: DatabaseSync, storage: LocalStorage, workspaceId: string) {
    this.#db = db;
    this.#storage = storage;
    this.#workspaceId = workspaceId;
  }

  list(): RemoteSource[] {
    return this.#db.prepare('SELECT definition FROM registered_remote_sources WHERE workspace_id = ? ORDER BY rowid DESC')
      .all(this.#workspaceId).map(row => remoteSourceSchema.parse(JSON.parse(String(row.definition))));
  }

  async register(input: RemoteSourceInput, localApproved: boolean, adapter: RemoteSourceAdapter, signal: AbortSignal) {
    const identity = { id: randomUUID(), createdAt: new Date().toISOString() };
    const source = remoteSourceSchema.parse(await adapter.register(input.kind === 'http' ? { ...input, ...identity, localApproved }
      : { ...input, ...identity }, signal));
    this.#db.prepare('INSERT INTO registered_remote_sources (id, workspace_id, definition) VALUES (?, ?, ?)')
      .run(source.id, this.#workspaceId, JSON.stringify(source));
    return source;
  }

  get(id: string): RemoteSource {
    const row = this.#db.prepare('SELECT definition FROM registered_remote_sources WHERE workspace_id = ? AND id = ?')
      .get(this.#workspaceId, id.toLowerCase());
    if (!row) throw new AppError('SOURCE_NOT_FOUND', 'The registered source was not found in this workspace.', 404);
    return remoteSourceSchema.parse(JSON.parse(String(row.definition)));
  }

  async read(source: RemoteSource, adapter: RemoteSourceAdapter, signal: AbortSignal, limit?: number, stagedParquet?: string, mode?: 'copy' | 'pin') {
    if (this.#active) throw new AppError('SOURCE_BUSY', 'A remote source operation is already in progress in this workspace.', 409, true);
    this.#active = true;
    const scratch = this.#storage.remoteSourceScratch();
    try {
      await this.#storage.clearRemoteSourceScratch();
      return await adapter.read(source, { csv: scratch.csv, parquet: stagedParquet ?? scratch.parquet }, limit, signal, mode);
    } finally {
      try {
        await this.#storage.clearRemoteSourceScratch();
      } finally {
        this.#active = false;
      }
    }
  }

  recordImport(versionId: string, input: SourceEvidence): void {
    const evidence = sourceEvidenceSchema.parse(input);
    this.#db.prepare('INSERT INTO remote_source_imports (version_id, source_id, evidence) VALUES (?, ?, ?)')
      .run(versionId, evidence.sourceId, JSON.stringify(evidence));
  }
}
