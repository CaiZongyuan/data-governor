import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { parse, resolve } from 'node:path';
import {
  AppError, assetManifestSchema, datasetVersionSchema, importInputSchema, pipelineInputSchema, pipelineRevisionIdentitySchema, preparePythonSchema,
  profileSchema, qualityReportSchema, queryInputSchema, queryResultSchema, runSchema, savedQuerySchema, saveQuerySchema,
  startRunSchema, workspaceInputSchema,
} from '@data-governor/protocol';
import { feedbackDraftSchema, feedbackReadSchema, piSessionIdSchema } from '@data-governor/protocol/feedback';
import type { FeedbackDraft } from '@data-governor/protocol/feedback';
import type {
  AssetExportSource, AssetManifest, DatasetProfile, DatasetRef, DatasetVersion, ImportedAsset, ImportInput, PipelineInput,
  PipelineRevision, PreparePythonInput, QualityReport, QueryInput, QueryResult, Run, SavedQuery, SaveQueryInput, StartRunInput, Workspace,
} from '@data-governor/protocol';
import { savedDashboardSchema, saveDashboardSchema } from '@data-governor/protocol/dashboard';
import type { SavedDashboard, SaveDashboardInput } from '@data-governor/protocol/dashboard';
import type { ProjectSave } from '@data-governor/protocol/project';
import type { ProjectExport, ProjectImport } from '@data-governor/protocol/project-package';
import { approveHttpInputSchema, importSourceInputSchema, previewSourceInputSchema, registerSourceInputSchema } from '@data-governor/protocol/sources';
import type { RemoteSourceInput } from '@data-governor/protocol/sources';
import { assetReleaseSchema } from '@data-governor/protocol/studio';
import type { AssetRelease, WorkspaceContents } from '@data-governor/protocol/studio';
import { computeUnavailable } from './compute.ts';
import type { CatalogCompute, ManagedTables } from './compute.ts';
import { WorkspaceSession } from './workspace.ts';
import { verifyEvidence } from './project-evidence.ts';

export type { CatalogCompute, PythonExecutor } from './compute.ts';
export { AutomationScheduler } from './automation.ts';

const queryPagination = queryInputSchema.pick({ limit: true, offset: true });

function validate<T>(result: { success: true; data: T } | { success: false }, message: string): T {
  if (!result.success) throw new AppError('INVALID_INPUT', message, 422);
  return result.data;
}

function normalizeRef({ datasetId, versionId }: DatasetRef): DatasetRef {
  return { datasetId: datasetId.toLowerCase(), versionId: versionId.toLowerCase() };
}

async function workspaceRoot(path: string, create: boolean): Promise<string> {
  if (create) await mkdir(path, { recursive: true });
  try {
    const root = await realpath(path);
    if ((await stat(root)).isDirectory()) return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  throw new AppError('WORKSPACE_NOT_FOUND', 'The workspace directory could not be found.', 404);
}

export class Catalog {
  readonly #workspaces = new Map<string, WorkspaceSession | Promise<WorkspaceSession>>();
  readonly #compute: CatalogCompute;
  readonly #tables?: ManagedTables;
  readonly #shutdown = new AbortController();
  #drained: Promise<void> | undefined;
  #resolveDrain: (() => void) | undefined;
  #active = 0;
  #closed = false;

  constructor(compute: CatalogCompute = {}, tables?: ManagedTables) {
    this.#compute = compute;
    this.#tables = tables;
  }

  async createWorkspace(path: string): Promise<Workspace> {
    return this.#withWorkspace(path, true, async session => session.workspace);
  }

  async getWorkspace(path: string): Promise<Workspace> {
    return this.#withWorkspace(path, false, session => session.workspace);
  }

  async listContents(path: string): Promise<WorkspaceContents> {
    return this.#withWorkspace(path, false, session => session.contents());
  }

  async listProjects(path: string) {
    return this.#withWorkspace(path, false, session => session.projects.list());
  }

  async listWorkspaceMetrics(path: string) {
    return this.#withWorkspace(path, false, session => session.projects.workspaceMetrics());
  }

  async datasetVersions(path: string, datasetId: string) {
    const id = validate(datasetVersionSchema.shape.datasetId.safeParse(datasetId), 'The Dataset ID must be a UUID.');
    return this.#withWorkspace(path, false, session => session.datasetVersions(id.toLowerCase()));
  }

  async getProject(path: string, id: string, revision?: number) {
    return this.#withWorkspace(path, false, session => session.projects.get(id, revision));
  }

  async projectHistory(path: string, id: string) {
    return this.#withWorkspace(path, false, session => session.projects.history(id));
  }

  async saveProject(path: string, input: ProjectSave) {
    return this.#withWorkspace(path, false, session => session.projects.save(input));
  }

  async registerProjectFiles(path: string, id: string, expectedRevision: number) {
    return this.#withWorkspace(path, false, session => session.projects.registerFiles(id, expectedRevision));
  }

  async restoreProject(path: string, id: string, revision: number, expectedRevision: number) {
    return this.#withWorkspace(path, false, session => session.projects.restore(id, revision, expectedRevision));
  }

  async validateProject(path: string, input: ProjectSave) {
    const current = input.id ? await this.getProject(path, input.id) : undefined;
    const previous = current?.appliedRevision ? await this.getProject(path, current.id, current.appliedRevision) : undefined;
    return verifyEvidence(path, input, previous, request => this.queryDataset(request), false);
  }

  async publishProject(path: string, id: string, expectedRevision: number) {
    return this.#withWorkspace(path, false, async session => {
      const project = session.projects.get(id);
      if (project.revision !== expectedRevision) throw new AppError('REVISION_CONFLICT', 'The project revision changed.', 409);
      if (project.appliedRevision !== expectedRevision && project.origin?.kind !== 'snapshot') {
        const previous = project.appliedRevision ? session.projects.get(id, project.appliedRevision) : undefined;
        const issues = await verifyEvidence(path, project, previous, request => this.queryDataset(request), true);
        if (issues.length) throw new AppError('INVALID_PROJECT', issues.join('\n'), 422);
      }
      // Recheck the revision inside publish after the asynchronous queries.
      return session.projects.publish(id, expectedRevision);
    });
  }

  async exportProject(path: string, input: ProjectExport) {
    return this.#withWorkspace(path, false, session => session.projects.export(input, this.#compute));
  }

  async importProject(path: string, input: ProjectImport) {
    return this.#withWorkspace(path, false, session => session.projects.import(input, this.#compute));
  }

  async attachPiSession(path: string, sessionId: string) {
    const id = validate(piSessionIdSchema.safeParse(sessionId), 'The Pi session ID must be a UUID.');
    return this.#withWorkspace(path, false, session => session.attachPiSession(id));
  }

  async submitFeedback(path: string, sessionId: string, draft: FeedbackDraft) {
    const id = validate(piSessionIdSchema.safeParse(sessionId), 'The Pi session ID must be a UUID.');
    const input = validate(feedbackDraftSchema.safeParse(draft), 'Invalid feedback.');
    return this.#withWorkspace(path, false, session => session.submitFeedback(id, input));
  }

  async feedbackInbox(path: string, sessionId: string) {
    const id = validate(piSessionIdSchema.safeParse(sessionId), 'The Pi session ID must be a UUID.');
    return this.#withWorkspace(path, false, session => session.feedbackInbox(id));
  }

  async markFeedbackRead(path: string, sessionId: string, feedbackId: string) {
    const id = validate(piSessionIdSchema.safeParse(sessionId), 'The Pi session ID must be a UUID.');
    const item = validate(feedbackReadSchema.shape.feedbackId.safeParse(feedbackId), 'The feedback ID must be a UUID.');
    return this.#withWorkspace(path, false, session => session.markFeedbackRead(id, item.toLowerCase()));
  }

  async importDataset(input: ImportInput): Promise<DatasetVersion> {
    const parsed = importInputSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid dataset import input.', 422);
    const sourcePath = resolve(parsed.data.sourcePath);
    const name = parsed.data.name ?? (parse(sourcePath).name.trim().slice(0, 255).trim() || 'dataset');
    return this.#withWorkspace(parsed.data.workspacePath, false, session => session.importDataset(sourcePath, name));
  }

  async listSources(workspacePath: string) {
    return this.#withWorkspace(workspacePath, false, session => session.sources.list());
  }

  async registerSource(workspacePath: string, source: RemoteSourceInput, localApproved = false) {
    const schema = localApproved ? approveHttpInputSchema : registerSourceInputSchema;
    const input = validate(schema.safeParse({ workspacePath, source }), 'Invalid remote source registration.');
    return this.#withWorkspace(input.workspacePath, false, session =>
      session.sources.register(input.source, localApproved, this.#sourceAdapter(), this.#shutdown.signal));
  }

  async previewSource(workspacePath: string, sourceId: string, limit?: number) {
    const input = validate(previewSourceInputSchema.safeParse({ workspacePath, sourceId, limit }), 'Invalid source preview request.');
    return this.#withWorkspace(input.workspacePath, false, async session => {
      const source = session.sources.get(input.sourceId);
      const { page } = await session.sources.read(source, this.#sourceAdapter(), this.#shutdown.signal, input.limit);
      return queryResultSchema.parse(page);
    });
  }

  async importSource(workspacePath: string, sourceId: string, name?: string, mode?: 'copy' | 'pin') {
    const input = validate(importSourceInputSchema.safeParse({ workspacePath, sourceId, name, mode }), 'Invalid source import request.');
    return this.#withWorkspace(input.workspacePath, false, session =>
      session.importSource(input.sourceId, input.name, this.#sourceAdapter(), this.#shutdown.signal, input.mode));
  }

  #sourceAdapter() {
    if (!this.#compute.remoteSources) throw new AppError('SOURCE_UNAVAILABLE', 'Remote sources are unavailable in this catalog.', 503);
    return this.#compute.remoteSources;
  }

  async resolveDatasetVersion(workspacePath: string, datasetId: string, versionId: string): Promise<{ version: DatasetVersion; filePath: string }> {
    if (!datasetVersionSchema.shape.datasetId.safeParse(datasetId).success ||
        !datasetVersionSchema.shape.id.safeParse(versionId).success) {
      throw new AppError('INVALID_INPUT', 'Dataset and version IDs must be UUIDs.', 422);
    }
    return this.#withWorkspace(workspacePath, false, session =>
      session.resolveDatasetVersion(datasetId.toLowerCase(), versionId.toLowerCase()));
  }

  async profileDataset(workspacePath: string, datasetId: string, versionId: string): Promise<DatasetProfile> {
    const ref = normalizeRef({
      datasetId: validate(datasetVersionSchema.shape.datasetId.safeParse(datasetId), 'The Dataset ID must be a UUID.'),
      versionId: validate(datasetVersionSchema.shape.id.safeParse(versionId), 'The version ID must be a UUID.'),
    });
    return this.#withWorkspace(workspacePath, false, async session => {
      if (!this.#compute.profileDataset) throw computeUnavailable();
      const { filePath } = await session.resolveDatasetVersion(ref.datasetId, ref.versionId);
      return profileSchema.parse(await this.#compute.profileDataset(filePath));
    });
  }

  async registerPipeline(workspacePath: string, input: PipelineInput): Promise<PipelineRevision> {
    const data = validate(pipelineInputSchema.safeParse(input), 'Invalid Pipeline definition.');
    return this.#withWorkspace(workspacePath, false, session => session.registerPipeline({
      ...data, id: data.id?.toLowerCase(), input: normalizeRef(data.input),
      output: data.output.kind === 'existing' ? { ...data.output, datasetId: data.output.datasetId.toLowerCase() } : data.output,
    }));
  }

  async getPipeline(workspacePath: string, pipelineId: string, revision?: number): Promise<PipelineRevision> {
    const id = validate(pipelineRevisionIdentitySchema.shape.id.safeParse(pipelineId), 'The Pipeline ID must be a UUID.');
    const selected = validate(pipelineRevisionIdentitySchema.shape.revision.optional().safeParse(revision), 'Invalid Pipeline revision.');
    return this.#withWorkspace(workspacePath, false, session => session.getPipeline(id.toLowerCase(), selected).pipeline);
  }

  async preparePython(workspacePath: string, input: PreparePythonInput, shutdown: AbortSignal) {
    const data = validate(preparePythonSchema.safeParse(input), 'Invalid Python preparation request.');
    const executor = this.#compute.python;
    if (!executor) throw new AppError('PYTHON_UNAVAILABLE', 'Python execution requires a Windows x64 Daemon.', 503);
    return this.#withWorkspace(workspacePath, false, session =>
      executor.prepare(session.workspace, data, AbortSignal.any([shutdown, this.#shutdown.signal])));
  }

  async startRun(workspacePath: string, input: StartRunInput): Promise<Run> {
    const data = validate(startRunSchema.safeParse(input), 'Invalid Run request.');
    return this.#withWorkspace(workspacePath, false, session => {
      const { run, task } = session.runs.start({ ...data, pipelineId: data.pipelineId.toLowerCase() }, this.#compute, this.#shutdown.signal);
      if (task) {
        this.#active++;
        // A failed background database write leaves its durable Run for recovery on reopen.
        const finish = () => this.#finishOperation();
        void task.then(finish, finish);
      }
      return run;
    });
  }

  async getRun(workspacePath: string, runId: string): Promise<Run> {
    const id = validate(runSchema.shape.id.safeParse(runId), 'The Run ID must be a UUID.');
    return this.#withWorkspace(workspacePath, false, session => session.runs.get(id.toLowerCase()));
  }

  async cancelRun(workspacePath: string, runId: string): Promise<Run> {
    const id = validate(runSchema.shape.id.safeParse(runId), 'The Run ID must be a UUID.');
    return this.#withWorkspace(workspacePath, false, session => session.runs.cancel(id.toLowerCase()));
  }

  async approveRun(workspacePath: string, runId: string, approvedBy: string): Promise<Run> {
    const id = validate(runSchema.shape.id.safeParse(runId), 'The Run ID must be a UUID.');
    const approver = validate(runSchema.shape.approvedBy.unwrap().safeParse(approvedBy), 'Invalid approval author.');
    return this.#withWorkspace(workspacePath, false, session => session.runs.approve(id.toLowerCase(), approver, this.#shutdown.signal));
  }

  async saveQuery(workspacePath: string, input: SaveQueryInput): Promise<SavedQuery> {
    const data = validate(saveQuerySchema.safeParse(input), 'Invalid Query definition.');
    return this.#withWorkspace(workspacePath, false, session => session.saveQuery({
      ...data, id: data.id?.toLowerCase(), dataset: normalizeRef(data.dataset),
    }));
  }

  async getSavedQuery(workspacePath: string, queryId: string, revision?: number): Promise<SavedQuery> {
    const id = validate(savedQuerySchema.shape.id.safeParse(queryId), 'The Query ID must be a UUID.');
    const selected = validate(savedQuerySchema.shape.revision.optional().safeParse(revision), 'Invalid Query revision.');
    return this.#withWorkspace(workspacePath, false, session => session.getSavedQuery(id.toLowerCase(), selected));
  }

  async runSavedQuery(workspacePath: string, queryId: string, revision?: number, page: Partial<Pick<QueryInput, 'limit' | 'offset'>> = {}): Promise<QueryResult> {
    const id = validate(savedQuerySchema.shape.id.safeParse(queryId), 'The Query ID must be a UUID.');
    const selected = validate(savedQuerySchema.shape.revision.optional().safeParse(revision), 'Invalid Query revision.');
    const pagination = validate(queryPagination.safeParse(page), 'Invalid Query pagination.');
    return this.#withWorkspace(workspacePath, false, async session => {
      const query = session.getSavedQuery(id.toLowerCase(), selected);
      const { dataset } = query;
      return this.#queryVersion(session, dataset, { ...query, ...pagination }, this.#compute.runQuery);
    });
  }

  async queryDataset(input: QueryInput, runLocal = this.#compute.runQuery): Promise<QueryResult> {
    const { workspacePath, datasetId, versionId, ...query } = validate(queryInputSchema.safeParse(input), 'Invalid Query request.');
    return this.#withWorkspace(workspacePath, false, session =>
      this.#queryVersion(session, normalizeRef({ datasetId, versionId }), query, runLocal));
  }

  async #queryVersion(session: WorkspaceSession, ref: DatasetRef, { inputs, ...query }: Pick<QueryInput, 'inputs' | 'sql' | 'parameters' | 'limit' | 'offset'>,
    runLocal?: CatalogCompute['runQuery']): Promise<QueryResult> {
    const version = session.datasetVersionMetadata(ref);
    const store = this.#compute.s3Storage;
    const nativeQuery = this.#compute.queryS3;
    if (!inputs?.length && version.backing?.kind === 's3' && version.backing.immutable === 'write-once' && store && nativeQuery) {
      const object = await store.check(version.backing, version.bytes);
      const source = store.native(object);
      const page = source && await nativeQuery(source, { ...query, signal: this.#shutdown.signal });
      if (page) {
        await store.check(version.backing, version.bytes);
        return queryResultSchema.parse(page);
      }
    }
    if (!runLocal) throw computeUnavailable();
    const files = await session.resolveDatasetFiles(ref, inputs, this.#shutdown.signal);
    return queryResultSchema.parse(await runLocal({ ...query, ...files }));
  }

  async listDashboards(workspacePath: string): Promise<SavedDashboard[]> {
    return this.#withWorkspace(workspacePath, false, session => session.listDashboards());
  }

  async getDashboard(workspacePath: string, dashboardId: string, revision?: number): Promise<SavedDashboard> {
    const id = validate(savedDashboardSchema.shape.id.safeParse(dashboardId), 'The Dashboard ID must be a UUID.');
    const selected = validate(savedDashboardSchema.shape.revision.optional().safeParse(revision), 'Invalid Dashboard revision.');
    return this.#withWorkspace(workspacePath, false, session => session.getDashboard(id.toLowerCase(), selected));
  }

  async saveDashboard(workspacePath: string, input: SaveDashboardInput): Promise<SavedDashboard> {
    const data = validate(saveDashboardSchema.safeParse(input), 'Invalid Dashboard definition.');
    return this.#withWorkspace(workspacePath, false, session => session.saveDashboard({
      ...data, id: data.id?.toLowerCase(), dataset: normalizeRef(data.dataset),
    }));
  }

  async getAssetExportSource(workspacePath: string, queryId: string, revision: number): Promise<AssetExportSource> {
    const id = validate(savedQuerySchema.shape.id.safeParse(queryId), 'The Query ID must be a UUID.');
    const selected = validate(savedQuerySchema.shape.revision.safeParse(revision), 'Invalid Query revision.');
    return this.#withWorkspace(workspacePath, false, async session => {
      const query = session.getSavedQuery(id.toLowerCase(), selected);
      if (query.inputs?.length) {
        throw new AppError('ASSET_QUERY_REQUIRES_SINGLE_INPUT', 'Save a Query on the approved joined output before exporting this Asset.', 409);
      }
      const run = session.runs.forOutput(query.dataset.versionId);
      if (run?.status !== 'succeeded' || !run.report?.passed || !run.approvedBy ||
          run.output?.datasetId !== query.dataset.datasetId || run.output.id !== query.dataset.versionId) {
        throw new AppError('ASSET_OUTPUT_NOT_VERIFIED', 'Asset export requires a Query pinned to an approved and verified Run output.', 409);
      }
      if (!this.#compute.profileDataset) throw computeUnavailable();
      const { version, filePath } = await session.resolveDatasetVersion(query.dataset.datasetId, query.dataset.versionId);
      const { pipeline } = session.getPipeline(run.pipelineId, run.revision);
      const profile = profileSchema.parse(await this.#compute.profileDataset(filePath));
      return {
        version, filePath, schema: profile.columns.map(({ name, type }) => ({ name, type })),
        lineage: { runId: run.id, pipelineId: run.pipelineId, revision: run.revision, input: run.input, ...(run.inputs && { inputs: run.inputs }) },
        contract: pipeline.contract, report: run.report, query,
      };
    });
  }

  async importAssetVersion(workspacePath: string, input: { manifest: AssetManifest; manifestSha256: string; filePath: string }): Promise<ImportedAsset> {
    const manifest = validate(assetManifestSchema.safeParse(input.manifest), 'Invalid Asset manifest.');
    const digest = validate(datasetVersionSchema.shape.sha256.safeParse(input.manifestSha256), 'Invalid Asset manifest fingerprint.');
    const filePath = validate(datasetVersionSchema.shape.sourcePath.safeParse(input.filePath), 'Invalid Asset data path.');
    return this.#withWorkspace(workspacePath, false, session => session.importAssetVersion(manifest, digest.toLowerCase(), resolve(filePath)));
  }

  async getImportedAsset(workspacePath: string, assetId: string): Promise<{ manifest: AssetManifest; local: ImportedAsset }> {
    const id = validate(assetManifestSchema.shape.id.safeParse(assetId), 'The Asset ID must be a UUID.');
    return this.#withWorkspace(workspacePath, false, session => session.getImportedAsset(id.toLowerCase()));
  }

  async verifyImportedAsset(workspacePath: string, assetId: string): Promise<{
    manifest: AssetManifest; local: ImportedAsset; report: QualityReport; result: QueryResult;
  }> {
    const id = validate(assetManifestSchema.shape.id.safeParse(assetId), 'The Asset ID must be a UUID.');
    return this.#withWorkspace(workspacePath, false, async session => {
      if (!this.#compute.verifyDataset || !this.#compute.runQuery) throw computeUnavailable();
      const { manifest, local } = session.getImportedAsset(id.toLowerCase());
      const { filePath } = await session.resolveDatasetVersion(local.version.datasetId, local.version.id);
      const signal = this.#shutdown.signal;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk);
      if (hash.digest('hex') !== manifest.data.sha256.toLowerCase()) {
        throw new AppError('ASSET_CONTENT_MISMATCH', 'The local data does not match the Asset manifest fingerprint.', 422);
      }
      const report = qualityReportSchema.parse(await this.#compute.verifyDataset({ filePath, contract: manifest.contract, signal }));
      const result = await this.#queryFile(filePath, local.query, queryPagination.parse({}));
      return { manifest, local, report, result };
    });
  }

  async recordAssetRelease(workspacePath: string, release: AssetRelease): Promise<AssetRelease> {
    const { manifest, directory } = validate(assetReleaseSchema.safeParse(release), 'Invalid Asset release.');
    const path = validate(workspaceInputSchema.shape.path.safeParse(directory), 'Invalid Asset directory.');
    return this.#withWorkspace(workspacePath, false, session => session.recordAssetRelease({ manifest, directory: resolve(path) }));
  }

  async getAssetRelease(workspacePath: string, assetId: string): Promise<AssetRelease> {
    const id = validate(assetManifestSchema.shape.id.safeParse(assetId), 'The Asset ID must be a UUID.');
    return this.#withWorkspace(workspacePath, false, session => session.getAssetRelease(id.toLowerCase()));
  }

  close(): Promise<void> {
    if (this.#drained) return this.#drained;
    this.#drained = new Promise(resolve => { this.#resolveDrain = resolve; });
    this.#closed = true;
    this.#shutdown.abort();
    if (this.#active === 0) this.#closeWorkspaces();
    return this.#drained;
  }

  async #queryFile(filePath: string, { sql, parameters }: SavedQuery, page: Pick<QueryInput, 'limit' | 'offset'>): Promise<QueryResult> {
    if (!this.#compute.runQuery) throw computeUnavailable();
    return queryResultSchema.parse(await this.#compute.runQuery({ filePath, sql, parameters, ...page }));
  }

  async #withWorkspace<T>(path: string, create: boolean, run: (session: WorkspaceSession) => T | Promise<T>): Promise<T> {
    if (this.#closed) throw new AppError('CATALOG_CLOSED', 'The catalog is closed.', 503);
    if (!workspaceInputSchema.safeParse({ path }).success) {
      throw new AppError('INVALID_INPUT', 'Invalid workspace path.', 422);
    }

    this.#active++;
    try {
      const root = await workspaceRoot(path, create);
      return await run(await this.#getWorkspace(root, create));
    } catch (error) {
      if (error instanceof AppError) throw error;
      const failure = new AppError('CATALOG_ERROR', 'The workspace catalog operation failed.', 500);
      failure.cause = error;
      throw failure;
    } finally {
      this.#finishOperation();
    }
  }

  async #getWorkspace(root: string, create: boolean): Promise<WorkspaceSession> {
    const existing = this.#workspaces.get(root);
    if (existing) {
      try {
        return await existing;
      } catch (error) {
        // A concurrent lookup may have opened the directory before it was initialized.
        if (!(create && error instanceof AppError && error.code === 'WORKSPACE_NOT_FOUND')) throw error;
        return this.#getWorkspace(root, create);
      }
    }

    const opening = WorkspaceSession.open(root, create, this.#tables, this.#compute.s3Storage);
    this.#workspaces.set(root, opening);
    try {
      const session = await opening;
      this.#workspaces.set(root, session);
      return session;
    } catch (error) {
      this.#workspaces.delete(root);
      throw error;
    }
  }

  #closeWorkspaces(): void {
    for (const session of this.#workspaces.values()) {
      if (session instanceof WorkspaceSession) session.close();
    }
    this.#workspaces.clear();
    this.#resolveDrain?.();
  }

  #finishOperation(): void {
    if (--this.#active === 0 && this.#closed) this.#closeWorkspaces();
  }
}
