import { t } from '@data-governor/ui/locale';
import type { DashboardDefinition, DashboardQueryInput, SaveDashboardInput } from '@data-governor/protocol/dashboard';
import {
  dashboardArrowContentType, dashboardLimits, dashboardRoutes, dashboardSessionSchema, savedDashboardSchema,
} from '@data-governor/protocol/dashboard';
import { request, StudioError } from '@/api';

export function dashboardApi(workspacePath: string) {
  return {
    list: async () => savedDashboardSchema.array().parse(await request(dashboardRoutes.list, { workspacePath })),
    get: async (id: string, revision?: number) => savedDashboardSchema.parse(
      await request(dashboardRoutes.get, { workspacePath, id, revision }),
    ),
    save: async (definition: SaveDashboardInput) => savedDashboardSchema.parse(
      await request(dashboardRoutes.save, { workspacePath, ...definition }),
    ),
    open: async (input: { draft: DashboardDefinition } | { id: string; revision: number }) => dashboardSessionSchema.parse(
      await request(dashboardRoutes.openSession, { workspacePath, ...input }),
    ),
    close: (sessionId: string) => release(dashboardRoutes.closeSession, { workspacePath, sessionId }),
    cancel: (sessionId: string, requestId: string) => release(dashboardRoutes.cancelQuery, { workspacePath, sessionId, requestId }),
  };
}

async function release(path: string, body: object) {
  await fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true,
  });
}

export async function fetchArrow(input: DashboardQueryInput, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(dashboardRoutes.query, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new StudioError(error.message ?? t('无法读取 Dashboard 数据。'), response.status, error.code ?? 'DASHBOARD_QUERY_FAILED');
  }
  if (response.headers.get('Content-Type')?.split(';', 1)[0] !== dashboardArrowContentType || !response.body) {
    throw new Error(t('Dashboard 数据响应缺少 Arrow IPC 数据。'));
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(dashboardLimits.bytes);
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.byteLength > bytes.length) throw new Error(t('Arrow IPC 数据超过大小限制。'));
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    if (!size) throw new Error(t('Arrow IPC 数据为空。'));
    return bytes.subarray(0, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
