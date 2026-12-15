import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { AppError, datasetVersionSchema } from '@data-governor/protocol';
import type { DatasetVersion } from '@data-governor/protocol';
import { metricSchema, projectSaveSchema, projectSchema, validateProject } from '@data-governor/protocol/project';
import type { Metric, Project, ProjectSave } from '@data-governor/protocol/project';
import type { ProjectExport, ProjectImport } from '@data-governor/protocol/project-package';
import type { LocalStorage } from '@data-governor/storage';
import type { CatalogCompute } from './compute.ts';
import { transaction } from './database.ts';
import { digest, ProjectFiles } from './project-files.ts';
import type { FileChange } from './project-files.ts';
import { exportProject, importProject } from './project-package.ts';
import type { WorkspaceSession } from './workspace.ts';

export const projectMigration = `
  CREATE TABLE IF NOT EXISTS project_revisions (
    project_id TEXT NOT NULL REFERENCES resources(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    snapshot TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    published_at TEXT,
    PRIMARY KEY (project_id, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_bindings (
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    binding TEXT NOT NULL,
    version_id TEXT NOT NULL REFERENCES dataset_versions(id),
    PRIMARY KEY (project_id, revision, binding),
    FOREIGN KEY (project_id, revision) REFERENCES project_revisions(project_id, revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_file_updates (
    project_id TEXT PRIMARY KEY REFERENCES resources(id),
    changes TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_imports (
    package_id TEXT NOT NULL,
    mappings TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    project_id TEXT NOT NULL UNIQUE REFERENCES resources(id),
    PRIMARY KEY (package_id, mappings)
  ) STRICT;`;

function validId(id: string) {
  if (!datasetVersionSchema.shape.id.safeParse(id).success) throw new AppError('INVALID_INPUT', 'Invalid project ID.', 422);
  return id.toLowerCase();
}

function parseDraft(draft: unknown) {
  const parsed = projectSaveSchema.safeParse(draft);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError('INVALID_INPUT', `${issue.path.join('.')}: ${issue.message}`, 422);
  }
  return parsed.data;
}

function decode(row: Record<string, SQLOutputValue>) {
  const snapshot = String(row.snapshot);
  if (digest(snapshot) !== row.sha256) throw new AppError('PROJECT_CORRUPT', 'The project revision checksum changed.', 500);
  const project = projectSchema.parse(JSON.parse(snapshot));
  if (row.published_at !== null) project.appliedRevision = project.revision;
  return project;
}

function requireEditable(project: Project) {
  if (project.origin?.kind === 'snapshot') throw new AppError('PROJECT_READ_ONLY', 'A snapshot is read-only.', 409);
}

export interface PackageIdentity {
  packageId: string;
  mappings: string;
  sha256: string;
}

export class ProjectStore {
  readonly #db: DatabaseSync;
  readonly #session: WorkspaceSession;
  readonly #storage: LocalStorage;

  constructor(db: DatabaseSync, session: WorkspaceSession, storage: LocalStorage) {
    this.#db = db;
    this.#session = session;
    this.#storage = storage;
  }

  list(): Project[] {
    return this.#db.prepare(`SELECT p.* FROM resources r JOIN project_revisions p ON p.project_id = r.id
      WHERE r.workspace_id = ? AND r.kind = 'project' AND p.revision = (
        SELECT MAX(revision) FROM project_revisions WHERE project_id = r.id
      ) ORDER BY p.rowid DESC`).all(this.#session.workspace.id).map(decode);
  }

  get(id: string, revision?: number): Project {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      throw new AppError('INVALID_INPUT', 'Invalid project revision.', 422);
    }
    const row = this.#db.prepare(`SELECT * FROM project_revisions WHERE project_id = ? AND (? IS NULL OR revision = ?)
      ORDER BY revision DESC LIMIT 1`).get(validId(id), revision ?? null, revision ?? null);
    if (!row) throw new AppError('PROJECT_NOT_FOUND', 'Project revision not found in this workspace.', 404);
    return decode(row);
  }

  history(id: string): Project[] {
    const rows = this.#db.prepare('SELECT * FROM project_revisions WHERE project_id = ? ORDER BY revision DESC').all(validId(id));
    if (!rows.length) throw new AppError('PROJECT_NOT_FOUND', 'Project not found in this workspace.', 404);
    return rows.map(decode);
  }

  save(input: ProjectSave, options: { originals?: Map<string, string>; restoring?: boolean } = {}): Project {
    const parsed = parseDraft(input);
    const { id: existing, expectedRevision, ...definition } = parsed;
    const id = existing ? validId(existing) : randomUUID();
    const current = existing ? this.get(id) : undefined;
    if (current) requireEditable(current);
    const files = new ProjectFiles(this.#session.workspace.path, id);
    if (current?.revision !== expectedRevision) files.conflict(parsed, 'The project revision changed.');
    if (current && !options.originals && !options.restoring) this.#settle(id);
    const project = projectSchema.parse({
      ...definition, id, revision: (current?.revision ?? 0) + 1, createdAt: new Date().toISOString(),
      ...(current?.appliedRevision && { appliedRevision: current.appliedRevision }),
      ...(current?.origin && { origin: current.origin }),
    });
    const changes = files.changes(project, parsed, current, options.originals, options.restoring);
    transaction(this.#db, () => {
      this.#insert(project);
      this.#queueFiles(id, changes);
    });
    this.#settle(id);
    return project;
  }

  registerFiles(id: string, expectedRevision: number): Project {
    const current = this.get(id);
    requireEditable(current);
    const files = new ProjectFiles(this.#session.workspace.path, current.id);
    const { draft, originals } = files.read(current.id, expectedRevision);
    return this.save(parseDraft(draft), { originals });
  }

  restore(id: string, revision: number, expectedRevision: number): Project {
    const { revision: _revision, createdAt: _createdAt, appliedRevision: _applied, origin: _origin, ...definition } = this.get(id, revision);
    return this.save({ ...definition, expectedRevision }, { restoring: true });
  }

  publish(id: string, expectedRevision: number): Project {
    const current = this.get(id);
    requireEditable(current);
    if (current.revision !== expectedRevision) throw new AppError('REVISION_CONFLICT', 'The project revision changed.', 409);
    if (current.appliedRevision === expectedRevision) return current;
    const previous = current.appliedRevision ? this.get(current.id, current.appliedRevision) : undefined;
    const issues = validateProject(current, previous);
    if (issues.length) throw new AppError('INVALID_PROJECT', issues.join('\n'), 422);
    transaction(this.#db, () => {
      for (const metric of current.metrics) {
        if (metric.scope === 'workspace') this.#publishMetric(metric);
      }
      this.#db.prepare('UPDATE project_revisions SET published_at = ? WHERE project_id = ? AND revision = ?')
        .run(new Date().toISOString(), current.id, current.revision);
    });
    return { ...current, appliedRevision: expectedRevision };
  }

  workspaceMetrics(): Metric[] {
    return this.#db.prepare(`SELECT d.snapshot FROM resources AS r JOIN resource_revisions AS d ON d.resource_id = r.id
      WHERE r.workspace_id = ? AND r.kind = 'metric' AND d.revision = (
        SELECT MAX(revision) FROM resource_revisions WHERE resource_id = r.id
      ) ORDER BY r.name, r.id`).all(this.#session.workspace.id).map(row => metricSchema.parse(JSON.parse(String(row.snapshot))));
  }

  #publishMetric(metric: Metric) {
    const resource = `metric:${metric.id}`;
    const snapshot = JSON.stringify(metric);
    const current = this.#db.prepare(`SELECT MAX(revision) AS latest,
      MAX(CASE WHEN revision = ? THEN snapshot END) AS recorded FROM resource_revisions WHERE resource_id = ?`)
      .get(metric.revision, resource);
    if (current?.recorded === snapshot) return;
    if (current?.latest != null && metric.revision !== Number(current.latest) + 1) {
      throw new AppError('METRIC_REVISION_CONFLICT', `指标 ${metric.name} 当前为修订 ${current.latest}，请先核对已发布的口径。`, 409);
    }
    this.#db.prepare(`INSERT INTO resources (id, workspace_id, kind, name) VALUES (?, ?, 'metric', ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name`).run(resource, this.#session.workspace.id, metric.name);
    this.#db.prepare('INSERT INTO resource_revisions (resource_id, revision, snapshot) VALUES (?, ?, ?)')
      .run(resource, metric.revision, snapshot);
  }

  #insert(project: Project) {
    if (project.revision === 1) {
      this.#db.prepare(`INSERT INTO resources (id, workspace_id, kind, name) VALUES (?, ?, 'project', ?)`)
        .run(project.id, this.#session.workspace.id, project.name);
    } else {
      this.#db.prepare('UPDATE resources SET name = ? WHERE id = ?').run(project.name, project.id);
    }
    const snapshot = JSON.stringify(project);
    this.#db.prepare('INSERT INTO project_revisions (project_id, revision, snapshot, sha256) VALUES (?, ?, ?, ?)')
      .run(project.id, project.revision, snapshot, digest(snapshot));
    if (project.origin?.kind === 'snapshot') return;
    const bind = this.#db.prepare('INSERT INTO project_bindings (project_id, revision, binding, version_id) VALUES (?, ?, ?, ?)');
    for (const [name, ref] of Object.entries(project.bindings)) {
      const version = this.#session.datasetVersionMetadata(ref);
      bind.run(project.id, project.revision, name, version.id);
    }
    for (const analysis of project.analyses) {
      for (const ref of Object.values(analysis.bindings)) this.#session.datasetVersionMetadata(ref);
    }
    for (const view of project.views) {
      for (const block of view.blocks) {
        if (!block.restock) continue;
        this.#session.datasetVersionMetadata(block.restock.items);
        this.#session.datasetVersionMetadata(block.restock.inventory);
      }
    }
    const resources = project.views.flatMap(view => view.blocks.flatMap(block => block.resource ? [block.resource] : []));
    const assets = resources.some(item => item.kind === 'asset') ? this.#session.contents() : undefined;
    for (const resource of resources) {
      if (resource.kind === 'query') this.#session.getSavedQuery(resource.id, resource.revision);
      if (resource.kind === 'dashboard') this.#session.getDashboard(resource.id, resource.revision);
      if (resource.kind === 'asset' && !assets?.imports.some(item => item.assetId === resource.id && item.version.id === resource.versionId) &&
          !assets?.exports.some(item => item.manifest.id === resource.id && item.manifest.data.id === resource.versionId)) {
        throw new AppError('ASSET_NOT_FOUND', '请检查当前工作区内的资产与数据版本。', 422);
      }
    }
  }

  #queueFiles(id: string, changes: FileChange[]) {
    this.#db.prepare('INSERT OR REPLACE INTO project_file_updates (project_id, changes) VALUES (?, ?)').run(id, JSON.stringify(changes));
  }

  #settle(id: string) {
    const pending = this.#db.prepare('SELECT changes FROM project_file_updates WHERE project_id = ?').get(id);
    if (!pending) return;
    const files = new ProjectFiles(this.#session.workspace.path, validId(id));
    files.apply(JSON.parse(String(pending.changes)));
    this.#db.prepare('DELETE FROM project_file_updates WHERE project_id = ?').run(id);
  }

  recover() {
    for (const row of this.#db.prepare('SELECT project_id FROM project_file_updates').all()) {
      try {
        this.#settle(String(row.project_id));
      } catch (error) {
        if (!(error instanceof AppError && ['REVISION_CONFLICT', 'INVALID_PROJECT_FILE'].includes(error.code))) throw error;
      }
    }
  }

  export(input: ProjectExport, compute: CatalogCompute) {
    return exportProject(this.#session, input, compute);
  }

  import(input: ProjectImport, compute: CatalogCompute) {
    return importProject(this.#session, this.#storage, this.#db, input, compute);
  }

  replay({ packageId, mappings, sha256 }: PackageIdentity): Project | undefined {
    const row = this.#db.prepare('SELECT * FROM project_imports WHERE package_id = ? AND mappings = ?').get(packageId, mappings);
    if (!row) return;
    if (row.sha256 !== sha256) throw new AppError('PROJECT_PACKAGE_CONFLICT', 'Package identity reused with different contents.', 409);
    return this.get(String(row.project_id));
  }

  install(identity: PackageIdentity, history: Project[], versions: DatasetVersion[]) {
    const replay = this.replay(identity);
    if (replay) return replay;
    const project = history[history.length - 1];
    const files = new ProjectFiles(this.#session.workspace.path, project.id);
    const changes = files.changes(project, project);
    transaction(this.#db, () => {
      for (const version of versions) this.#session.insertDatasetVersion(version);
      for (const item of history) this.#insert(item);
      this.#db.prepare('INSERT INTO project_imports (package_id, mappings, sha256, project_id) VALUES (?, ?, ?, ?)')
        .run(identity.packageId, identity.mappings, identity.sha256, project.id);
      this.#queueFiles(project.id, changes);
    });
    this.#settle(project.id);
    return project;
  }
}
