import { mkdir, realpath, stat } from 'node:fs/promises';
import { parse, resolve } from 'node:path';
import { AppError, datasetVersionSchema, importInputSchema, workspaceInputSchema } from '@data-governor/protocol';
import type { DatasetVersion, ImportInput, Workspace } from '@data-governor/protocol';
import { WorkspaceSession } from './workspace.ts';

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
  #active = 0;
  #closed = false;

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

  close(): void {
    this.#closed = true;
    // Let in-flight imports settle while their workspace locks are still held.
    if (this.#active === 0) this.#closeWorkspaces();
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
      if (--this.#active === 0 && this.#closed) this.#closeWorkspaces();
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
  }
}
