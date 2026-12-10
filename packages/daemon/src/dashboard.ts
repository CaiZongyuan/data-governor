import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { inspectDashboard, runDashboardQuery } from '@data-governor/compute';
import type { DashboardData } from '@data-governor/compute';
import type { Catalog } from '@data-governor/core';
import { AppError } from '@data-governor/protocol';
import type { DashboardDefinition, DashboardQueryInput, DashboardSession, SaveDashboardInput } from '@data-governor/protocol/dashboard';

const sessionLifetime = 15 * 60_000;
const operationTimeout = 15_000;
const maxSessions = 32;
const maxRequests = 8;
const maxPending = 16;
const maxRequestsPerSession = 4;

type DashboardCatalog = Pick<Catalog, 'getWorkspace' | 'resolveDatasetVersion' | 'getDashboard' | 'saveDashboard'>;
type OpenOptions = { id: string; revision: number } | { draft: DashboardDefinition };

interface DashboardRequest {
  generation: number;
  controller: AbortController;
  settled: Promise<void>;
}

interface Session {
  owner: AbortSignal;
  workspace: string;
  data: DashboardData;
  generation: number;
  requests: Map<string, DashboardRequest>;
  timer: NodeJS.Timeout;
  revoke(): void;
}

function cancelled(message = 'The Dashboard request was cancelled.'): AppError {
  return new AppError('DASHBOARD_QUERY_CANCELLED', message, 499);
}

function superseded(): AppError {
  return new AppError('DASHBOARD_QUERY_SUPERSEDED', 'A newer Dashboard selection replaced this query.', 409);
}

function busy(): AppError {
  return new AppError('DASHBOARD_BUSY', 'Too many Dashboard operations are in progress.', 429, true);
}

function waitForPrevious(previous: DashboardRequest[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!previous.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.all(previous.map(request => request.settled)).then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

export class DashboardSessions {
  readonly #sessions = new Map<string, Session>();
  readonly #catalog: DashboardCatalog;
  readonly #shutdown: AbortSignal;
  readonly #runQuery: typeof runDashboardQuery;
  #opening = 0;
  #pending = 0;
  #active = 0;

  constructor(catalog: DashboardCatalog, shutdown: AbortSignal, runQuery = runDashboardQuery) {
    this.#catalog = catalog;
    this.#shutdown = shutdown;
    this.#runQuery = runQuery;
    shutdown.addEventListener('abort', () => {
      for (const [id, session] of this.#sessions) this.#close(id, session);
    }, { once: true });
  }

  async save(workspace: string, owner: AbortSignal, input: SaveDashboardInput, disconnect: AbortSignal) {
    return this.#withCapacity(() => this.#withDeadline([owner, disconnect], async signal => {
      const { filePath } = await this.#catalog.resolveDatasetVersion(workspace, input.dataset.datasetId, input.dataset.versionId);
      await inspectDashboard(filePath, input, signal);
      signal.throwIfAborted();
      return this.#catalog.saveDashboard(workspace, input);
    }));
  }

  async open(path: string, owner: AbortSignal, input: OpenOptions, disconnect: AbortSignal): Promise<DashboardSession> {
    if (this.#sessions.size + this.#opening >= maxSessions) throw busy();
    this.#opening++;
    try {
      return await this.#withCapacity(() => this.#withDeadline([owner, disconnect], async signal => {
        const workspace = await this.#catalog.getWorkspace(path);
        const saved = 'id' in input ? await this.#catalog.getDashboard(workspace.path, input.id, input.revision) : undefined;
        const definition = 'draft' in input ? input.draft : saved!;
        const { version, filePath } = await this.#catalog.resolveDatasetVersion(workspace.path, definition.dataset.datasetId, definition.dataset.versionId);
        const data = await inspectDashboard(filePath, definition, signal);
        signal.throwIfAborted();
        const sessionId = randomUUID();
        const revoke = () => this.#close(sessionId, session);
        const session: Session = {
          owner, workspace: workspace.path, data, generation: -1, requests: new Map(), revoke,
          timer: setTimeout(revoke, sessionLifetime).unref(),
        };
        this.#sessions.set(sessionId, session);
        owner.addEventListener('abort', revoke, { once: true });
        return {
          sessionId, dataset: { datasetId: version.datasetId, versionId: version.id },
          columns: [...data.fields].map(([name, type]) => ({ name, type: type.toString() })),
          ...(saved && { id: saved.id, revision: saved.revision }),
        };
      }));
    } finally {
      this.#opening--;
    }
  }

  async query(input: DashboardQueryInput, owner: AbortSignal, disconnect: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const { sessionId, workspacePath, requestId, generation } = input;
    const session = await this.#owned(sessionId, workspacePath, owner);
    if (!session) throw new AppError('DASHBOARD_SESSION_NOT_FOUND', 'The Dashboard session is closed or expired.', 404);
    if (generation < session.generation) throw superseded();
    if (session.requests.has(requestId)) throw new AppError('DASHBOARD_REQUEST_CONFLICT', 'This Dashboard request ID is in use.', 409);
    if (this.#pending >= maxPending ||
        [...session.requests.values()].filter(request => request.generation === generation).length >= maxRequestsPerSession) throw busy();

    session.generation = generation;
    session.timer.refresh();
    const previous = [...session.requests.values()].filter(request => request.generation < generation);
    for (const request of previous) request.controller.abort(superseded());

    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    session.requests.set(requestId, { controller, generation, settled });
    this.#pending++;
    try {
      return await this.#withDeadline([owner, disconnect, controller.signal], async signal => {
        await waitForPrevious(previous, signal);
        signal.throwIfAborted();
        return this.#withCapacity(() => this.#runQuery(session.data, input, signal));
      });
    } finally {
      this.#pending--;
      session.requests.delete(requestId);
      settle();
    }
  }

  async cancel(sessionId: string, workspace: string, owner: AbortSignal, requestId: string): Promise<void> {
    const session = await this.#owned(sessionId, workspace, owner);
    session?.requests.get(requestId)?.controller.abort(cancelled());
  }

  async close(sessionId: string, workspace: string, owner: AbortSignal): Promise<void> {
    const session = await this.#owned(sessionId, workspace, owner);
    if (session) this.#close(sessionId, session);
  }

  async #owned(sessionId: string, workspace: string, owner: AbortSignal): Promise<Session | undefined> {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    const root = session.owner === owner ? await realpath(workspace).catch(() => undefined) : undefined;
    if (root === undefined || relative(session.workspace, root) !== '') {
      throw new AppError('FORBIDDEN', 'The Dashboard session belongs to a different workspace or Studio session.', 403);
    }
    if (this.#sessions.get(sessionId) === session) return session;
  }

  #close(id: string, session: Session): void {
    this.#sessions.delete(id);
    clearTimeout(session.timer);
    session.owner.removeEventListener('abort', session.revoke);
    for (const request of session.requests.values()) request.controller.abort(cancelled('The Dashboard session was closed.'));
  }

  async #withCapacity<T>(run: () => Promise<T>): Promise<T> {
    if (this.#active >= maxRequests) throw busy();
    this.#active++;
    try {
      return await run();
    } finally {
      this.#active--;
    }
  }

  async #withDeadline<T>(signals: AbortSignal[], run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new AppError('DASHBOARD_TIMEOUT', 'The Dashboard operation timed out.', 504, true)), operationTimeout).unref();
    const signal = AbortSignal.any([...signals, this.#shutdown, deadline.signal]);
    try {
      signal.throwIfAborted();
      const result = await run(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) throw signal.reason instanceof AppError ? signal.reason : cancelled();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
