import { t } from '@data-governor/ui/locale';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
export { studioRoutes } from '@data-governor/protocol/studio';
export { routes } from '@data-governor/protocol';

export class StudioError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status === 204) return undefined as T;
  const value = await response.json();
  if (!response.ok) {
    throw new StudioError(value.message ?? t('请求失败'), response.status, value.code ?? 'REQUEST_FAILED');
  }
  return value as T;
}

export type WorkbenchView = 'pipelines' | 'runs' | 'queries' | 'assets';
export interface WorkbenchProps {
  workspacePath: string;
  data: WorkspaceContents;
  view: WorkbenchView;
  resourceId?: string;
  versionId?: string;
  revision?: number;
  navigate(view: WorkbenchView, resourceId?: string, versionId?: string, revision?: number): void;
  refresh(): Promise<void>;
}
