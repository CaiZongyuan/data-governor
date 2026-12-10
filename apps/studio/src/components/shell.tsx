import { useEffect, useState } from 'react';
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
  { views: ['overview'] },
  { label: '数据', views: ['sources', 'datasets'] },
  { label: '开发', views: ['queries', 'pipelines', 'runs'] },
  { label: '交付', views: ['assets', 'dashboard'] },
];

function Brand({ linked = false }: { linked?: boolean }) {
  const title = <><span className="brand-mark"><Icon name="database" /></span><span>Data Governor</span></>;
  return linked ? <ResourceLink className="brand" to={{ view: 'overview' }}>{title}</ResourceLink> : <div className="brand">{title}</div>;
}

function NavLinks({ views, active }: { views: View[]; active: View }) {
  return <>{views.map(view => <ResourceLink key={view} className="nav-link" to={{ view }} aria-current={view === active ? 'page' : undefined}>
    <Icon name={pages[view][1]} /><span>{pages[view][0]}</span>
  </ResourceLink>)}</>;
}

export function StudioShell({ view, name, connection, catalog, search, switchWorkspace, onImport, children }: {
  view: View; name: string; connection: 'connecting' | 'live' | 'reconnecting'; catalog?: ReactNode;
  search(): void; switchWorkspace(): void; onImport(): void; children: ReactNode;
}) {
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
    <header className="atelier-header">
      <Brand linked />
      <Button variant="outline" className="global-search" onClick={search}>
        <Icon name="search" data-icon="inline-start" /><span>搜索表、查询和运行</span><kbd>Ctrl K</kbd>
      </Button>
      <div className="header-right">
        <span className="connection" data-state={connection} role="status">
          {connection === 'live' ? '本地工作区' : connection === 'reconnecting' ? '正在重连' : '正在连接'}
        </span>
        <Button variant="ghost" className="workspace-control" onClick={switchWorkspace} aria-label={`切换工作区，当前 ${name}`}>
          <span className="workspace-symbol" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
          <strong>{name}</strong><Icon name="chevron-down" data-icon="inline-end" />
        </Button>
      </div>
    </header>
    <div className={catalog ? 'atelier-workspace with-catalog' : 'atelier-workspace'}>
      <aside className="studio-sidebar">
        <Button variant="outline" className="new-data" onClick={onImport}><Icon name="plus" data-icon="inline-start" />导入数据</Button>
        <nav aria-label="Studio 模块" className="studio-nav">
          {navGroups.map(group => <div className="nav-group" key={group.views[0]}>
            {group.label && <div className="navigation-label">{group.label}</div>}
            <NavLinks views={group.views} active={view} />
          </div>)}
        </nav>
        <div className="sidebar-bottom">
          <Separator />
          <nav aria-label="工作区管理" className="nav-group"><NavLinks views={['integrations', 'settings']} active={view} /></nav>
        </div>
      </aside>
      {catalog}
      <main id="content" tabIndex={-1} className="canvas">
        {view !== 'datasets' && <nav className="object-path" aria-label="当前位置">
          <ResourceLink to={{ view: 'overview' }}>{name}</ResourceLink><Icon name="chevron-right" />
          <strong aria-current="page">{pages[view][0]}</strong>
        </nav>}
        {children}
      </main>
    </div>
  </>;
}

export function Entrance({ recent, showDialog, open, children }: {
  recent: Workspace[]; showDialog(mode: WorkspaceAction): void; open(workspacePath: string): void; children?: ReactNode;
}) {
  const options = [
    { mode: 'create', name: '创建工作区', description: '从本地目录开始导入 Parquet', icon: 'plus' },
    { mode: 'open', name: '打开工作区', description: '继续已有工作', icon: 'folder-open' },
    { mode: 'discover', name: '查找已有工作区', description: '扫描所选目录及其子目录', icon: 'search' },
    { mode: 'receive', name: '导入资产', description: '选择接收工作区并复核 Asset', icon: 'package' },
  ] as const;
  return <>
    <header className="atelier-header entrance-header"><Brand /></header>
    <main id="content" className="welcome-content">
      <PageHeading title="打开工作区" description="从本地数据开始，继续已有工作，或复核收到的 Asset。" />
      {children}
      <div className="welcome-options">
        {options.map(option => <Button variant="outline" key={option.mode} onClick={() => showDialog(option.mode)} className="welcome-option">
          <Icon name={option.icon} data-icon="inline-start" />
          <span><strong>{option.name}</strong><small>{option.description}</small></span><Icon name="chevron-right" data-icon="inline-end" />
        </Button>)}
      </div>
      {recent.length > 0 && <Panel title="最近工作区">
        {recent.map(workspace => <Button variant="ghost" key={workspace.path} className="resource-row" onClick={() => open(workspace.path)}>
          <Icon name="folder" data-icon="inline-start" />
          <span><strong>{workspaceName(workspace.path)}</strong><small>{workspace.path}</small></span><Icon name="chevron-right" data-icon="inline-end" />
        </Button>)}
      </Panel>}
    </main>
  </>;
}

const runStatus = {
  running: '执行中', validating: '校验中', awaiting_approval: '待审批', succeeded: '已提交', failed: '失败',
  cancelled: '已取消', interrupted: '已中断', conflicted: '版本冲突',
};

export function Overview({ name, latest, data, onImport }: { name: string; latest: DatasetVersion[]; data: WorkspaceContents; onImport(): void }) {
  const recentRuns = data.runs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const pending = data.runs.filter(run => run.status === 'awaiting_approval');
  const next = pending[0] ? { view: 'runs', resourceId: pending[0].id } as const : { view: 'datasets' } as const;
  return <>
    <PageHeading title={name} description={`${latest.length} 个数据集 · ${data.runs.length} 个运行`} />
    <div className="home-columns">
      <div className="panel-stack">
        <Panel title="继续工作">
          <div className="home-next">
            {latest.length === 0 && !pending.length ? <><strong>导入第一个数据集</strong><p>导入本地 Parquet，在数据目录查看列、示例数据和 Profile。</p>
              <Button onClick={onImport}><Icon name="plus" data-icon="inline-start" />导入 Parquet</Button></> : <>
              <strong>{pending.length ? `${pending.length} 个运行待审批` : '浏览数据目录'}</strong>
              <p>{pending.length ? '审阅候选版本的质量证据，再决定是否提交。' : '选择一个数据版本，在 SQL 编辑器继续工作。'}</p>
              <ResourceLink className={buttonVariants()} to={next}>
                {pending.length ? '查看待审批运行' : '打开数据目录'}<Icon name="arrow-up-right" data-icon="inline-end" />
              </ResourceLink>
            </>}
          </div>
        </Panel>
        <Panel title="数据目录" action={<ResourceLink className="text-link" to={{ view: 'datasets' }}>查看数据集</ResourceLink>}>
          {latest.length ? <DataTable columns={['数据集', '当前版本', '更新时间']} rowKeys={latest.map(item => item.id)} rows={latest.map(item => [
            <ResourceLink className="text-link" to={datasetLink(item)}>{item.name}</ResourceLink>,
            <Badge variant="secondary" className="status-good">v{item.version}</Badge>, formatDate(item.createdAt),
          ])} /> : <EmptyState title="尚无数据集" />}
        </Panel>
      </div>
      <Panel title="运行与活动" action={<ResourceLink className="text-link" to={{ view: 'runs' }}>运行记录</ResourceLink>}>
        {recentRuns.length ? recentRuns.map(run => <ResourceLink key={run.id} to={{ view: 'runs', resourceId: run.id }} className="resource-row">
          <Icon name="history" /><span><strong>{data.pipelines.find(item => item.id === run.pipelineId && item.revision === run.revision)?.name ?? run.pipelineId}</strong>
            <small>{formatDate(run.createdAt)} · r{run.revision}</small></span>
          <Badge variant="secondary" className={run.status === 'succeeded' ? 'status-good' : run.status === 'awaiting_approval' ? 'status-warn' : undefined}>
            {runStatus[run.status]}
          </Badge>
        </ResourceLink>) : <EmptyState title="尚无运行记录" />}
      </Panel>
    </div>
  </>;
}

export function SearchDialog({ close, data }: { close(): void; data: WorkspaceContents }) {
  const [value, setValue] = useState('');
  const term = value.trim().toLowerCase();
  const entries: { to: Destination; title: string; detail: string; icon: IconName }[] = [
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
