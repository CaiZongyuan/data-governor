import { createContext, useContext } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import type { WorkbenchView } from '@/api';

export const pages = {
  overview: ['首页', 'layout-grid'],
  projects: ['项目', 'folder-open'],
  lab: ['决策实验室', 'chart-bar'],
  automation: ['自动化', 'workflow'],
  pending: ['待处理事项', 'check'],
  delivery: ['成果与交付', 'package'],
  metrics: ['指标与质量', 'chart-bar'],
  embed: ['项目视图', 'layout-grid'],
  learn: ['模板与学习', 'play'],
  sources: ['数据源', 'folder'],
  datasets: ['数据目录', 'database'],
  queries: ['SQL 编辑器', 'code'],
  pipelines: ['治理流程', 'workflow'],
  runs: ['运行记录', 'history'],
  assets: ['资产', 'package'],
  dashboard: ['数据看板', 'chart-bar'],
  integrations: ['接入', 'terminal'],
  settings: ['工作区设置', 'folder'],
} as const;

export type View = keyof typeof pages;
export interface Destination {
  view: View;
  resourceId?: string;
  versionId?: string;
  revision?: number;
}

export interface Location extends Destination {
  workspacePath?: string;
}

export function isWorkbenchView(view: View): view is WorkbenchView {
  return view === 'pipelines' || view === 'runs' || view === 'queries' || view === 'assets';
}

export function readLocation(): Location {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  const value = params.get('revision');
  const revision = value && /^\d+$/.test(value) ? Number(value) : 0;
  return {
    view: view && Object.hasOwn(pages, view) ? view as View : 'overview',
    workspacePath: params.get('workspace') || undefined,
    resourceId: params.get('id') || undefined,
    versionId: params.get('version') || undefined,
    revision: Number.isSafeInteger(revision) && revision > 0 ? revision : undefined,
  };
}

export function href(location: Location) {
  const params = new URLSearchParams();
  if (location.workspacePath) {
    params.set('workspace', location.workspacePath);
    params.set('view', location.view);
    if (location.resourceId) params.set('id', location.resourceId);
    if (location.versionId) params.set('version', location.versionId);
    if (location.revision !== undefined) params.set('revision', String(location.revision));
  }
  const search = params.toString();
  return `${window.location.pathname}${search ? `?${search}` : ''}`;
}

export const Navigation = createContext<{
  workspacePath: string;
  navigate(destination: Destination): void;
} | null>(null);

export function ResourceLink({ to, onClick, ...props }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
  to: Destination;
}) {
  const navigation = useContext(Navigation);
  if (!navigation) throw new Error('ResourceLink requires a workspace');
  return <a {...props} href={href({ ...to, workspacePath: navigation.workspacePath })} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    navigation.navigate(to);
  }} />;
}
