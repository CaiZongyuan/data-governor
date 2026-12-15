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
  { label: '数据', views: ['datasets', 'sources', 'metrics', 'dashboard', 'assets'] },
  { label: '开发工具', views: ['queries', 'pipelines', 'runs'] },
];

function Brand({ linked = false }: { linked?: boolean }) {
  const title = <><img src="/studio/studio.svg" width="28" height="28" alt="" /><span>Data Governor</span></>;
  return linked ? <ResourceLink className="brand" to={{ view: 'overview' }}>{title}</ResourceLink> : <div className="brand">{title}</div>;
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
    <a className="skip-link" href="#content">跳到主内容</a>
    <header className="atelier-header" inert={overlay}>
      <Brand linked />
      <Button variant="outline" className="global-search" onClick={search}>
        <Icon name="search" data-icon="inline-start" /><span>搜索项目、表和运行</span><kbd>Ctrl K</kbd>
      </Button>
      <div className="header-right">
        <span className="connection" data-state={connection} role="status">
          {connection === 'live' ? '本地工作区' : connection === 'reconnecting' ? '正在重连' : '正在连接'}
        </span>
        <Button variant="ghost" className="workspace-control" onClick={switchWorkspace} aria-label={`切换工作区，当前 ${name}`}>
          <span className="workspace-symbol" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
          <strong>{name}</strong><Icon name="chevron-down" data-icon="inline-end" />
        </Button>
        <Button ref={trigger} className="assistant-toggle" variant="outline" aria-expanded={open} aria-controls="studio-assistant" onClick={toggle}>
          <Icon name="terminal" />助手
        </Button>
      </div>
    </header>
    <div className={catalog ? 'atelier-workspace with-catalog' : 'atelier-workspace'} data-assistant={open && !compact || undefined}>
      <aside className="studio-sidebar" inert={overlay}>
        <nav aria-label="Studio 模块" className="studio-nav">
          {navGroups.map(group => <div className="nav-group" key={group.views[0]}>
            {group.label && <div className="navigation-label">{group.label}</div>}
            <NavLinks views={group.views} active={view} />
          </div>)}
        </nav>
        <div className="sidebar-bottom">
          <Button variant="outline" className="new-data" onClick={onImport}><Icon name="plus" data-icon="inline-start" />导入数据</Button>
          <Separator />
          <nav aria-label="工作区管理" className="nav-group"><NavLinks views={['integrations', 'settings']} active={view} /></nav>
        </div>
      </aside>
      {catalog && <div className="catalog-slot" inert={overlay}>{catalog}</div>}
      <main id="content" tabIndex={-1} className="canvas" inert={overlay}>
        {view !== 'datasets' && <nav className="object-path" aria-label="当前位置">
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
    <header className="atelier-header entrance-header"><Brand /><span className="connection" data-state="live">本地 Studio</span></header>
    <main id="content" className="welcome-content">
      <PageHeading title="工作区" actions={<>
        <Button variant="outline" onClick={() => showDialog('open')}><Icon name="folder-open" />打开工作区</Button>
        {recent.length > 0 && <Button onClick={() => showDialog('create')}><Icon name="plus" />创建工作区</Button>}
      </>} />
      {children}
      <Panel title="最近工作区" action={recent.length > 0 && <label className="catalog-search">
        <Icon name="search" /><Input type="search" value={filter} onValueChange={setFilter} placeholder="搜索名称或路径" aria-label="搜索最近工作区" />
      </label>}>
        {matches.map(workspace => <Button variant="ghost" key={workspace.path} className="resource-row" onClick={() => open(workspace.path)}>
          <span className="workspace-folder"><Icon name="folder" /></span>
          <span><strong>{workspaceName(workspace.path)}</strong><small>{workspace.path}</small></span><Icon name="chevron-right" data-icon="inline-end" />
        </Button>)}
        {!recent.length && <div className="welcome-empty">
          <span className="workspace-folder"><Icon name="folder-open" /></span>
          <strong>创建第一个工作区</strong>
          <p>选一个本地目录来存放数据、查询和分析结果。</p>
          <Button onClick={() => showDialog('create')}><Icon name="plus" />创建工作区</Button>
        </div>}
        {recent.length > 0 && !matches.length && <EmptyState title="没有匹配的工作区" action={<Button variant="outline" onClick={() => setFilter('')}>清除搜索</Button>} />}
      </Panel>
      <div className="welcome-options">
        <Button variant="ghost" onClick={() => showDialog('discover')}><Icon name="search" />查找已有工作区</Button>
        <Button variant="ghost" onClick={() => showDialog('receive')}><Icon name="package" />导入资产</Button>
      </div>
    </main>
  </>;
}

const runStatus = {
  running: '执行中', validating: '校验中', awaiting_approval: '待批准', succeeded: '已提交', failed: '失败',
  cancelled: '已取消', interrupted: '已中断', conflicted: '版本冲突',
};

export function Overview({ name, latest, data, onImport }: { name: string; latest: DatasetVersion[]; data: WorkspaceContents; onImport(): void }) {
  const recentRuns = data.runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const pending = data.runs.filter(run => run.status === 'awaiting_approval');
  const next = pending[0] ? { view: 'runs', resourceId: pending[0].id } as const : { view: 'datasets' } as const;
  const counts = [
    ['datasets', '数据集', latest.length],
    ['queries', '已保存查询', new Set(data.queries.map(query => query.id)).size],
    ['pipelines', '治理流程', new Set(data.pipelines.map(pipeline => pipeline.id)).size],
    ['runs', '运行记录', data.runs.length],
  ] as const;
  return <>
    <PageHeading title={name} actions={latest.length > 0 && <ResourceLink className={buttonVariants()} to={next}>
      {pending.length ? `查看待批准运行 (${pending.length})` : '打开数据目录'}<Icon name="arrow-right" />
    </ResourceLink>} />
    {latest.length > 0 && <nav className="overview-counts" aria-label="工作区资源">
      {counts.map(([view, label, count]) => <ResourceLink key={view} to={{ view }}>
        <Icon name={pages[view][1]} />{label}
        <strong>{count.toLocaleString('zh-CN')}</strong>
      </ResourceLink>)}
    </nav>}
    {!latest.length && <div className="welcome-empty">
      <span className="workspace-folder"><Icon name="database" /></span>
      <strong>导入第一个数据集</strong><p>选择本地 Parquet 文件，或连接远程数据源。</p>
      <div className="actions"><Button onClick={onImport}><Icon name="plus" />导入 Parquet</Button>
        <ResourceLink className={buttonVariants({variant: 'outline'})} to={{ view: 'sources' }}>连接数据源</ResourceLink></div>
    </div>}
    {latest.length > 0 && <div className="home-columns">
      <Panel title="数据目录" action={<ResourceLink className="text-link" to={{ view: 'datasets' }}>查看数据集</ResourceLink>}>
        <DataTable columns={['数据集', '当前版本', '更新时间']} rowKeys={latest.map(item => item.id)} rows={latest.map(item => [
          <ResourceLink className="text-link" to={datasetLink(item)}>{item.name}</ResourceLink>,
          <Badge variant="secondary" className="status-good">v{item.version}</Badge>, formatDate(item.createdAt),
        ])} />
      </Panel>
      <Panel title="运行与活动" action={<ResourceLink className="text-link" to={{ view: 'runs' }}>运行记录</ResourceLink>}>
        {recentRuns.length ? recentRuns.map(run => <ResourceLink key={run.id} to={{ view: 'runs', resourceId: run.id }} className="resource-row">
          <Icon name="history" /><span><strong>{data.pipelines.find(item => item.id === run.pipelineId && item.revision === run.revision)?.name ?? run.pipelineId}</strong>
            <small>{formatDate(run.createdAt)} · r{run.revision}</small></span>
          <Badge variant="secondary" className={run.status === 'succeeded' ? 'status-good' : run.status === 'awaiting_approval' ? 'status-warn' : undefined}>
            {runStatus[run.status]}
          </Badge>
        </ResourceLink>) : <EmptyState title="尚无运行记录" />}
      </Panel>
    </div>}
  </>;
}

export function SearchDialog({ close, data, projects }: { close(): void; data: WorkspaceContents; projects: { id: string; name: string }[] }) {
  const [value, setValue] = useState('');
  const term = value.trim().toLowerCase();
  const entries: { to: Destination; title: string; detail: string; icon: IconName }[] = [
    ...projects.map(project => ({ to: { view: 'projects', resourceId: project.id }, title: project.name, detail: '项目', icon: 'folder-open' } as const)),
    ...data.datasets.toSorted((a, b) => b.version - a.version).map(version => ({
      to: datasetLink(version), title: version.name, detail: `数据集 · v${version.version}`, icon: 'table',
    } as const)),
    ...data.queries.map(query => ({ to: { view: 'queries', resourceId: query.id, revision: query.revision }, title: query.name, detail: `查询 · r${query.revision}`, icon: 'code' } as const)),
    ...data.pipelines.map(pipeline => ({ to: { view: 'pipelines', resourceId: pipeline.id, revision: pipeline.revision }, title: pipeline.name, detail: `治理流程 · r${pipeline.revision}`, icon: 'workflow' } as const)),
    ...data.runs.toReversed().map(run => ({ to: { view: 'runs', resourceId: run.id }, title: run.id, detail: `运行 · ${runStatus[run.status]}`, icon: 'history' } as const)),
    ...data.exports.map(asset => ({ to: { view: 'assets', resourceId: asset.manifest.id }, title: asset.manifest.data.name, detail: '已导出资产', icon: 'package' } as const)),
    ...data.imports.map(asset => ({ to: { view: 'assets', resourceId: asset.assetId }, title: asset.version.name, detail: '已导入资产', icon: 'package' } as const)),
  ];
  const matches = entries.filter(item => `${item.title} ${item.detail} ${item.to.resourceId ?? ''} ${item.to.versionId ?? ''}`.toLowerCase().includes(term)).slice(0, 30);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent initialFocus="input[type=search]">
      <DialogHeader><DialogTitle>搜索资源</DialogTitle><DialogDescription>{workspaceName(data.workspace.path)}</DialogDescription></DialogHeader>
      <Input type="search" value={value} aria-label="搜索资源" placeholder="搜索名称、资源类型或 ID" onValueChange={setValue} />
      <div className="compact-list" aria-label="搜索结果">
        {matches.length ? matches.map(item => <ResourceLink className="resource-row"
          key={`${item.to.view}:${item.to.resourceId}:${item.to.versionId}:${item.to.revision}:${item.detail}`} to={item.to} onClick={close}>
          <Icon name={item.icon} /><span><strong>{item.title}</strong><small>{item.detail}</small></span><Icon name="chevron-right" />
        </ResourceLink>) : <EmptyState title={term ? '未找到匹配的资源' : '工作区里还没有资源'} />}
      </div>
    </DialogContent>
  </Dialog>;
}
