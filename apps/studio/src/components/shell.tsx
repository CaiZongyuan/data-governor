import { locale, localeKey, t } from '@data-governor/ui/locale';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { DatasetVersion, Workspace } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { pages, ResourceLink } from '@/navigation';
import type { Destination, View } from '@/navigation';
import { datasetLink, workspaceName } from '@/workspace';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Separator } from '@/components/ui/separator';
import { Icon } from './icons';
import type { IconName } from './icons';
import { DataTable, EmptyState, PageHeading, Panel, formatDate } from './studio-ui';
import type { WorkspaceAction } from './workspace-dialog';

const navGroups: { label?: string; views: View[] }[] = [
  { views: ['overview', 'projects', 'lab', 'automation', 'pending', 'delivery', 'learn'] },
  { label: t('数据'), views: ['datasets', 'sources', 'metrics', 'dashboard', 'assets'] },
  { label: t('开发工具'), views: ['queries', 'pipelines', 'runs'] },
];

function Brand({ linked = false }: { linked?: boolean }) {
  const title = <><img src="/studio/studio.svg" width="28" height="28" alt="" /><span>Data Governor</span></>;
  return linked ? <ResourceLink className="brand" to={{ view: 'overview' }}>{title}</ResourceLink> : <div className="brand">{title}</div>;
}

function LanguageSwitch({ workspace = false }: { workspace?: boolean }) {
  const next = locale === 'en' ? 'zh-CN' : 'en';
  function changeLanguage() {
    if (workspace && !window.confirm(t('切换语言会重新加载页面，未保存的编辑将丢失。继续吗？'))) return;
    const url = new URL(location.href);
    try {
      localStorage.setItem(localeKey, next);
      url.searchParams.delete('lang');
    } catch {
      url.searchParams.set('lang', next);
    }
    location.replace(url.href);
  }
  return <Button variant="ghost" size="sm" onClick={changeLanguage} lang={next}>
    {next === 'en' ? 'English' : '简体中文'}
  </Button>;
}

function NavLinks({ views, active }: { views: View[]; active: View }) {
  return <>{views.map(view => <ResourceLink key={view} className="nav-link" to={{ view }} aria-current={view === active ? 'page' : undefined}>
    <Icon name={pages[view][1]} /><span>{pages[view][0]}</span>
  </ResourceLink>)}</>;
}

export function StudioShell({ view, name, connection, catalog, search, switchWorkspace, onImport, children, assistant, open, toggle, compact }: {
  view: View; name: string; connection: 'connecting' | 'live' | 'reconnecting'; catalog?: ReactNode;
  search(): void; switchWorkspace(): void; onImport(): void; children: ReactNode;
  assistant: ReactNode; open: boolean; toggle(): void; compact: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const overlay = compact && open;
  useEffect(() => {
    if (!overlay) return;
    const previous = document.activeElement;
    if (!panel.current?.contains(previous)) panel.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
      else trigger.current?.focus();
    };
  }, [overlay]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k' && !event.defaultPrevented) {
        event.preventDefault();
        search();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [search]);

  return <>
    <a className="skip-link" href="#content">{t('跳到主内容')}</a>
    <header className="atelier-header" inert={overlay}>
      <Brand linked />
      <Button variant="outline" className="global-search" onClick={search}>
        <Icon name="search" data-icon="inline-start" /><span>{t('搜索项目、表和运行')}</span><kbd>Ctrl K</kbd>
      </Button>
      <div className="header-right">
        <LanguageSwitch workspace />
        <span className="connection" data-state={connection} role="status">
          {connection === 'live' ? t('本地工作区') : connection === 'reconnecting' ? t('正在重连') : t('正在连接')}
        </span>
        <Button variant="ghost" className="workspace-control" onClick={switchWorkspace} aria-label={t('切换工作区，当前 {0}', name)}>
          <span className="workspace-symbol" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
          <strong>{name}</strong><Icon name="chevron-down" data-icon="inline-end" />
        </Button>
        <Button ref={trigger} className="assistant-toggle" variant="outline" aria-expanded={open} aria-controls="studio-assistant" onClick={toggle}>
          <Icon name="terminal" />{t('助手')}
        </Button>
      </div>
    </header>
    <div className={catalog ? 'atelier-workspace with-catalog' : 'atelier-workspace'} data-assistant={open && !compact || undefined}>
      <aside className="studio-sidebar" inert={overlay}>
        <nav aria-label={t('Studio 模块')} className="studio-nav">
          {navGroups.map(group => <div className="nav-group" key={group.views[0]}>
            {group.label && <div className="navigation-label">{group.label}</div>}
            <NavLinks views={group.views} active={view} />
          </div>)}
        </nav>
        <div className="sidebar-bottom">
          <Button variant="outline" className="new-data" onClick={onImport}><Icon name="plus" data-icon="inline-start" />{t('导入数据')}</Button>
          <Separator />
          <nav aria-label={t('工作区管理')} className="nav-group"><NavLinks views={['integrations', 'settings']} active={view} /></nav>
        </div>
      </aside>
      {catalog && <div className="catalog-slot" inert={overlay}>{catalog}</div>}
      <main id="content" tabIndex={-1} className="canvas" inert={overlay}>
        {view !== 'datasets' && <nav className="object-path" aria-label={t('当前位置')}>
          <ResourceLink to={{ view: 'overview' }}>{name}</ResourceLink><Icon name="chevron-right" />
          <strong aria-current="page">{pages[view][0]}</strong>
        </nav>}
        {children}
      </main>
      {overlay && <div className="agent-scrim" onClick={toggle} />}
      <div ref={panel} id="studio-assistant" tabIndex={-1} hidden={!open} className="studio-agent-container" onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented && overlay) toggle();
      }}>{assistant}</div>
    </div>
  </>;
}

export function Entrance({ recent, showDialog, open, children }: {
  recent: Workspace[]; showDialog(mode: WorkspaceAction): void; open(workspacePath: string): void; children?: ReactNode;
}) {
  const [filter, setFilter] = useState('');
  const matches = recent.filter(workspace => workspace.path.toLowerCase().includes(filter.trim().toLowerCase()));
  return <>
    <header className="atelier-header entrance-header">
      <Brand />
      <div className="header-right"><LanguageSwitch /><span className="connection" data-state="live">{t('本地 Studio')}</span></div>
    </header>
    <main id="content" className="welcome-content">
      <PageHeading title={t('工作区')} actions={<>
        <Button variant="outline" onClick={() => showDialog('open')}><Icon name="folder-open" />{t('打开工作区')}</Button>
        {recent.length > 0 && <Button onClick={() => showDialog('create')}><Icon name="plus" />{t('创建工作区')}</Button>}
      </>} />
      {children}
      <Panel title={t('最近工作区')} action={recent.length > 0 && <label className="catalog-search">
        <Icon name="search" /><Input type="search" value={filter} onValueChange={setFilter} placeholder={t('搜索名称或路径')} aria-label={t('搜索最近工作区')} />
      </label>}>
        {matches.map(workspace => <Button variant="ghost" key={workspace.path} className="resource-row" onClick={() => open(workspace.path)}>
          <span className="workspace-folder"><Icon name="folder" /></span>
          <span><strong>{workspaceName(workspace.path)}</strong><small>{workspace.path}</small></span><Icon name="chevron-right" data-icon="inline-end" />
        </Button>)}
        {!recent.length && <div className="welcome-empty">
          <span className="workspace-folder"><Icon name="folder-open" /></span>
          <strong>{t('创建第一个工作区')}</strong>
          <p>{t('选一个本地目录来存放数据、查询和分析结果。')}</p>
          <Button onClick={() => showDialog('create')}><Icon name="plus" />{t('创建工作区')}</Button>
        </div>}
        {recent.length > 0 && !matches.length && <EmptyState title={t('没有匹配的工作区')} action={<Button variant="outline" onClick={() => setFilter('')}>{t('清除搜索')}</Button>} />}
      </Panel>
      <div className="welcome-options">
        <Button variant="ghost" onClick={() => showDialog('discover')}><Icon name="search" />{t('查找已有工作区')}</Button>
        <Button variant="ghost" onClick={() => showDialog('receive')}><Icon name="package" />{t('导入资产')}</Button>
      </div>
    </main>
  </>;
}

const runStatus = {
  running: t('执行中'), validating: t('校验中'), awaiting_approval: t('待批准'), succeeded: t('已提交'), failed: t('失败'),
  cancelled: t('已取消'), interrupted: t('已中断'), conflicted: t('版本冲突'),
};

export function Overview({ name, latest, data, onImport }: { name: string; latest: DatasetVersion[]; data: WorkspaceContents; onImport(): void }) {
  const recentRuns = data.runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const pending = data.runs.filter(run => run.status === 'awaiting_approval');
  const next = pending[0] ? { view: 'runs', resourceId: pending[0].id } as const : { view: 'datasets' } as const;
  const counts = [
    ['datasets', t('数据集'), latest.length],
    ['queries', t('已保存查询'), new Set(data.queries.map(query => query.id)).size],
    ['pipelines', t('治理流程'), new Set(data.pipelines.map(pipeline => pipeline.id)).size],
    ['runs', t('运行记录'), data.runs.length],
  ] as const;
  return <>
    <PageHeading title={name} actions={latest.length > 0 && <ResourceLink className={buttonVariants()} to={next}>
      {pending.length ? t('查看待批准运行 ({0})', pending.length) : t('打开数据目录')}<Icon name="arrow-right" />
    </ResourceLink>} />
    {latest.length > 0 && <nav className="overview-counts" aria-label={t('工作区资源')}>
      {counts.map(([view, label, count]) => <ResourceLink key={view} to={{ view }}>
        <Icon name={pages[view][1]} />{label}
        <strong>{count.toLocaleString(locale)}</strong>
      </ResourceLink>)}
    </nav>}
    {!latest.length && <div className="welcome-empty">
      <span className="workspace-folder"><Icon name="database" /></span>
      <strong>{t('导入第一个数据集')}</strong><p>{t('选择本地 Parquet 文件，或连接远程数据源。')}</p>
      <div className="actions"><Button onClick={onImport}><Icon name="plus" />{t('导入 Parquet')}</Button>
        <ResourceLink className={buttonVariants({variant: 'outline'})} to={{ view: 'sources' }}>{t('连接数据源')}</ResourceLink></div>
    </div>}
    {latest.length > 0 && <div className="home-columns">
      <Panel title={t('数据目录')} action={<ResourceLink className="text-link" to={{ view: 'datasets' }}>{t('查看数据集')}</ResourceLink>}>
        <DataTable columns={[t('数据集'), t('当前版本'), t('更新时间')]} rowKeys={latest.map(item => item.id)} rows={latest.map(item => [
          <ResourceLink className="text-link" to={datasetLink(item)}>{item.name}</ResourceLink>,
          <Badge variant="secondary" className="status-good">v{item.version}</Badge>, formatDate(item.createdAt),
        ])} />
      </Panel>
      <Panel title={t('运行与活动')} action={<ResourceLink className="text-link" to={{ view: 'runs' }}>{t('运行记录')}</ResourceLink>}>
        {recentRuns.length ? recentRuns.map(run => <ResourceLink key={run.id} to={{ view: 'runs', resourceId: run.id }} className="resource-row">
          <Icon name="history" /><span><strong>{data.pipelines.find(item => item.id === run.pipelineId && item.revision === run.revision)?.name ?? run.pipelineId}</strong>
            <small>{formatDate(run.createdAt)} · r{run.revision}</small></span>
          <Badge variant="secondary" className={run.status === 'succeeded' ? 'status-good' : run.status === 'awaiting_approval' ? 'status-warn' : undefined}>
            {runStatus[run.status]}
          </Badge>
        </ResourceLink>) : <EmptyState title={t('尚无运行记录')} />}
      </Panel>
    </div>}
  </>;
}

export function SearchDialog({ close, data, projects }: { close(): void; data: WorkspaceContents; projects: { id: string; name: string }[] }) {
  const [value, setValue] = useState('');
  const term = value.trim().toLowerCase();
  const entries: { to: Destination; title: string; detail: string; icon: IconName }[] = [
    ...projects.map(project => ({ to: { view: 'projects', resourceId: project.id }, title: project.name, detail: t('项目'), icon: 'folder-open' } as const)),
    ...data.datasets.toSorted((a, b) => b.version - a.version).map(version => ({
      to: datasetLink(version), title: version.name, detail: t('数据集 · v{0}', version.version), icon: 'table',
    } as const)),
    ...data.queries.map(query => ({ to: { view: 'queries', resourceId: query.id, revision: query.revision }, title: query.name, detail: t('查询 · r{0}', query.revision), icon: 'code' } as const)),
    ...data.pipelines.map(pipeline => ({ to: { view: 'pipelines', resourceId: pipeline.id, revision: pipeline.revision }, title: pipeline.name, detail: t('治理流程 · r{0}', pipeline.revision), icon: 'workflow' } as const)),
    ...data.runs.toReversed().map(run => ({ to: { view: 'runs', resourceId: run.id }, title: run.id, detail: t('运行 · {0}', runStatus[run.status]), icon: 'history' } as const)),
    ...data.exports.map(asset => ({ to: { view: 'assets', resourceId: asset.manifest.id }, title: asset.manifest.data.name, detail: t('已导出资产'), icon: 'package' } as const)),
    ...data.imports.map(asset => ({ to: { view: 'assets', resourceId: asset.assetId }, title: asset.version.name, detail: t('已导入资产'), icon: 'package' } as const)),
  ];
  const matches = entries.filter(item => `${item.title} ${item.detail} ${item.to.resourceId ?? ''} ${item.to.versionId ?? ''}`.toLowerCase().includes(term)).slice(0, 30);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent initialFocus="input[type=search]">
      <DialogHeader><DialogTitle>{t('搜索资源')}</DialogTitle><DialogDescription>{workspaceName(data.workspace.path)}</DialogDescription></DialogHeader>
      <Input type="search" value={value} aria-label={t('搜索资源')} placeholder={t('搜索名称、资源类型或 ID')} onValueChange={setValue} />
      <div className="compact-list" aria-label={t('搜索结果')}>
        {matches.length ? matches.map(item => <ResourceLink className="resource-row"
          key={`${item.to.view}:${item.to.resourceId}:${item.to.versionId}:${item.to.revision}:${item.detail}`} to={item.to} onClick={close}>
          <Icon name={item.icon} /><span><strong>{item.title}</strong><small>{item.detail}</small></span><Icon name="chevron-right" />
        </ResourceLink>) : <EmptyState title={term ? t('未找到匹配的资源') : t('工作区里还没有资源')} />}
      </div>
    </DialogContent>
  </Dialog>;
}
