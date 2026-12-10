import { lstat, opendir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError, workspaceSchema } from '@data-governor/protocol';
import type { Workspace } from '@data-governor/protocol';
import type { WorkspaceDiscovery } from '@data-governor/protocol/studio';

const maxResults = 80;
const maxScanEntries = 2_000;
const maxDepth = 3;
const missing = (error: unknown) => error instanceof Error && 'code' in error
  && (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function identify(path: string): Promise<Workspace | undefined> {
  try {
    const manifest = join(path, 'workspace.json');
    const metadata = join(path, '.opendata');
    const marker = await lstat(manifest);
    if (!marker.isFile() || marker.size > 4096 || !(await lstat(metadata)).isDirectory()) return;
    if (!(await lstat(join(metadata, 'catalog.sqlite'))).isFile()) return;
    const { id } = JSON.parse(await readFile(manifest, 'utf8')) as { id?: unknown };
    const workspace = workspaceSchema.safeParse({ id, path });
    return workspace.success ? workspace.data : undefined;
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError || error instanceof TypeError) return;
    throw error;
  }
}

export class WorkspaceHistory {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS workspace_history (
        path TEXT PRIMARY KEY, id TEXT NOT NULL, seen_at INTEGER NOT NULL
      ) STRICT`);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  remember(workspace: Workspace): void {
    this.#db.prepare(`
      INSERT INTO workspace_history (path, id, seen_at) VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET id = excluded.id, seen_at = excluded.seen_at
    `).run(workspace.path, workspace.id, Date.now());
  }

  async list(): Promise<Workspace[]> {
    const entries = this.#db.prepare('SELECT path, id FROM workspace_history ORDER BY seen_at DESC, rowid DESC LIMIT ?').all(maxResults);
    const workspaces = await Promise.all(entries.map(async entry => {
      const current = await identify(String(entry.path)).catch(() => undefined);
      return current?.id === entry.id ? current : undefined;
    }));
    return workspaces.filter(workspace => workspace !== undefined);
  }

  async discover(path: string): Promise<WorkspaceDiscovery> {
    if (!isAbsolute(path)) throw new AppError('INVALID_INPUT', '请输入目录的绝对路径。', 422);
    const root = await realpath(path).catch(error => {
      if (missing(error)) throw new AppError('DIRECTORY_NOT_FOUND', '找不到要扫描的目录。', 404);
      throw error;
    });
    if (!(await lstat(root)).isDirectory()) throw new AppError('INVALID_INPUT', '请选择一个目录。', 422);

    const workspaces: Workspace[] = [];
    const queue = [{ path: root, depth: 0 }];
    let remaining = maxScanEntries;
    let truncated = false;
    for (const directory of queue) {
      if (workspaces.length >= maxResults) {
        truncated = true;
        break;
      }
      const workspace = await identify(directory.path).catch(() => undefined);
      if (workspace) {
        workspaces.push(workspace);
        continue;
      }
      if (directory.depth >= maxDepth || remaining <= 0) continue;
      const entries = await opendir(directory.path).catch(error => {
        if (directory.depth === 0) throw error;
      });
      if (!entries) continue;
      for await (const entry of entries) {
        if (remaining-- <= 0) {
          truncated = true;
          break;
        }
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          queue.push({ path: join(directory.path, entry.name), depth: directory.depth + 1 });
        }
      }
    }

    for (const workspace of workspaces) this.remember(workspace);
    return { workspaces, truncated: truncated || remaining <= 0 };
  }

  close(): void {
    this.#db.close();
  }
}
