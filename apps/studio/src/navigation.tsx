import { t } from '@data-governor/ui/locale';
import { createContext, useContext } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import type { WorkbenchView } from '@/api';

export const pages = {
  overview: [t('首页'), 'layout-grid'],
  projects: [t('项目'), 'folder-open'],
  lab: [t('决策实验室'), 'chart-bar'],
  automation: [t('自动化'), 'workflow'],
  pending: [t('待处理事项'), 'check'],
  delivery: [t('成果与交付'), 'package'],
  metrics: [t('指标与质量'), 'chart-bar'],
  embed: [t('项目视图'), 'layout-grid'],
  learn: [t('模板与学习'), 'play'],
  sources: [t('数据源'), 'folder'],
  datasets: [t('数据目录'), 'database'],
  queries: [t('SQL 编辑器'), 'code'],
  pipelines: [t('治理流程'), 'workflow'],
  runs: [t('运行记录'), 'history'],
  assets: [t('资产'), 'package'],
  dashboard: [t('数据看板'), 'chart-bar'],
  integrations: [t('接入'), 'terminal'],
  settings: [t('工作区设置'), 'folder'],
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
