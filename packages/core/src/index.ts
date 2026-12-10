import { mkdir, realpath, stat } from 'node:fs/promises';
import { parse, resolve } from 'node:path';
import {
  AppError, assetManifestSchema, datasetVersionSchema, importInputSchema, pipelineInputSchema,
  profileSchema, queryInputSchema, queryResultSchema, runSchema, savedQuerySchema, saveQuerySchema, startRunSchema, workspaceInputSchema,
} from '@data-governor/protocol';
import type {
  AssetExportSource, AssetManifest, DatasetRef, DatasetVersion, ImportedAsset, ImportInput, PipelineInput, PipelineRevision,
  QueryInput, QueryResult, Run, SavedQuery, SaveQueryInput, StartRunInput, Workspace,
} from '@data-governor/protocol';
import { computeUnavailable } from './compute.ts';
import type { CatalogCompute } from './compute.ts';
import { WorkspaceSession } from './workspace.ts';

export type { CatalogCompute } from './compute.ts';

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
  readonly #shutdown = new AbortController();
  #drained: Promise<void> | undefined;
  #resolveDrain: (() => void) | undefined;
  #active = 0;
  #closed = false;

  constructor(compute: CatalogCompute = {}) {
    this.#compute = compute;
  }

  async createWorkspace(path: string): Promise<Workspace> {
    return this.#withWorkspace(path, true, async session => session.workspace);
  }

  async importDataset(input: ImportInput): Promise<DatasetVersion> {
    const parsed = importInputSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid dataset import input.', 422);
    const sourcePath = resolve(parsed.data.sourcePath);
    const name = parsed.data.name ?? (parse(sourcePath).name.trim().slice(0, 255).trim() || 'dataset');
    return this.#withWorkspace(parsed.data.workspacePath, false, session => session.importDataset(sourcePath, name));
  }

  async resolveDatasetVersion(workspacePath: string, datasetId: string, versionId: string): Promise<{ version: DatasetVersion; filePath: string }> {
    if (!datasetVersionSchema.shape.datasetId.safeParse(datasetId).success ||
        !datasetVersionSchema.shape.id.safeParse(versionId).success) {
      throw new AppError('INVALID_INPUT', 'Dataset and version IDs must be UUIDs.', 422);
    }
    return this.#withWorkspace(workspacePath, false, session =>
      session.resolveDatasetVersion(datasetId.toLowerCase(), versionId.toLowerCase()));
  }

  async registerPipeline(workspacePath: string, input: PipelineInput): Promise<PipelineRevision> {
    const data = validate(pipelineInputSchema.safeParse(input), 'Invalid Pipeline definition.');
    return this.#withWorkspace(workspacePath, false, session => session.registerPipeline({
      ...data, id: data.id?.toLowerCase(), input: normalizeRef(data.input),
      output: data.output.kind === 'existing' ? { ...data.output, datasetId: data.output.datasetId.toLowerCase() } : data.output,
    }));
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
    return this.#withWorkspace(workspacePath, false, session => session.runs.approve(id.toLowerCase(), approver));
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
    const pagination = queryInputSchema.pick({ limit: true, offset: true });
    const { limit, offset } = validate(pagination.safeParse(page), 'Invalid Query pagination.');
    return this.#withWorkspace(workspacePath, false, async session => {
      if (!this.#compute.runQuery) throw computeUnavailable();
      const { dataset, sql, parameters } = session.getSavedQuery(id.toLowerCase(), selected);
      const { filePath } = await session.resolveDatasetVersion(dataset.datasetId, dataset.versionId);
      return queryResultSchema.parse(await this.#compute.runQuery({ filePath, sql, parameters, limit, offset }));
    });
  }

  async getAssetExportSource(workspacePath: string, queryId: string, revision: number): Promise<AssetExportSource> {
    const id = validate(savedQuerySchema.shape.id.safeParse(queryId), 'The Query ID must be a UUID.');
    const selected = validate(savedQuerySchema.shape.revision.safeParse(revision), 'Invalid Query revision.');
    return this.#withWorkspace(workspacePath, false, async session => {
      const query = session.getSavedQuery(id.toLowerCase(), selected);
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
        lineage: { runId: run.id, pipelineId: run.pipelineId, revision: run.revision, input: run.input },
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

  close(): Promise<void> {
    if (this.#drained) return this.#drained;
    this.#drained = new Promise(resolve => { this.#resolveDrain = resolve; });
    this.#closed = true;
    this.#shutdown.abort();
    if (this.#active === 0) this.#closeWorkspaces();
    return this.#drained;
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

    const opening = WorkspaceSession.open(root, create);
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
