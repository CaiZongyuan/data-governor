import { t } from '@data-governor/ui/locale';
import { Coordinator, Selection } from '@uwdata/mosaic-core';
import type { ArrowQueryRequest, ConnectorQueryOptions, ExecQueryRequest } from '@uwdata/mosaic-core';
import { createAPIContext, literal } from '@uwdata/vgplot';
import type { DashboardFilter, DashboardQueryInput } from '@data-governor/protocol/dashboard';
import { dashboardApi, fetchArrow } from './api';

export type ViewQuery = DashboardQueryInput extends infer Query
  ? Query extends DashboardQueryInput ? Omit<Query, 'sessionId' | 'workspacePath' | 'requestId'> : never
  : never;
type PointFilter = Extract<DashboardFilter, { op: 'eq' }>;

export function createMosaicSession(workspacePath: string, sessionId: string) {
  const api = dashboardApi(workspacePath);
  const requests = new Map<string, { input: DashboardQueryInput; signal: AbortSignal }>();
  const running = new Set<Promise<unknown>>();
  const selection = Selection.crossfilter();
  const sources = new Map<string, object>();
  function query(request: ArrowQueryRequest, options?: ConnectorQueryOptions): Promise<Uint8Array>;
  function query(request: ExecQueryRequest, options?: ConnectorQueryOptions): Promise<void>;
  async function query({ type, sql }: ArrowQueryRequest | ExecQueryRequest, options?: ConnectorQueryOptions): Promise<Uint8Array | void> {
    const request = type === 'arrow' ? requests.get(sql) : undefined;
    if (!request) throw new Error(t('Mosaic 请求未绑定 Dashboard 视图。'));
    const signal = options?.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal;
    signal.throwIfAborted();
    const cancel = () => void api.cancel(sessionId, request.input.requestId).catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await fetchArrow(request.input, signal);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  const coordinator = new Coordinator({ query }, {
    cache: false, consolidate: false, preagg: { enabled: false }, logger: null,
    ipc: { useBigInt: true, useBigIntTimestamp: true, useDecimalInt: true },
  });
  const lifetime = new AbortController();
  const vg = createAPIContext({ coordinator });
  return {
    plot(...directives: Parameters<typeof vg.plot>) {
      const before = new Set(coordinator.clients);
      const element: HTMLElement = vg.plot(...directives);
      const clients = [...coordinator.clients].filter(client => !before.has(client));
      return { element, destroy: () => clients.forEach(client => client.destroy()) };
    },
    subscribe(callback: () => void) {
      selection.addEventListener('value', callback);
      return () => selection.removeEventListener('value', callback);
    },
    snapshot: () => selection.clauses,
    source(viewId: string) {
      const existing = sources.get(viewId);
      if (existing) return existing;
      const source = {};
      sources.set(viewId, source);
      return source;
    },
    select(source: object, filter: PointFilter | null) {
      selection.update({ source, value: filter, fields: [], predicate: filter ? literal(true) : null });
    },
    clearSelection() { selection.reset(); },
    async query(query: ViewQuery, signal: AbortSignal) {
      const requestId = crypto.randomUUID();
      const combined = AbortSignal.any([signal, lifetime.signal]);
      while (running.size >= 3 && !combined.aborted) await Promise.race(running);
      combined.throwIfAborted();
      const input = { ...query, requestId, workspacePath, sessionId };
      requests.set(requestId, { input, signal: combined });
      const pending = coordinator.query(requestId, { cache: false, consolidate: false });
      const settled = pending.then(() => {}, () => {});
      running.add(settled);
      const cancel = () => coordinator.cancel([pending]);
      combined.addEventListener('abort', cancel, { once: true });
      try {
        const result = await pending;
        combined.throwIfAborted();
        return result;
      } finally {
        combined.removeEventListener('abort', cancel);
        requests.delete(requestId);
        running.delete(settled);
      }
    },
    close() {
      lifetime.abort();
      coordinator.clear();
      requests.clear();
    },
  };
}

export type MosaicSession = ReturnType<typeof createMosaicSession>;
