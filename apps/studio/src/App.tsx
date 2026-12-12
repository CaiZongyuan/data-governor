import { lazy, Suspense, use, useCallback, useEffect, useMemo, useState } from 'react';
import type { Workspace } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request, studioRoutes, StudioError } from '@/api';
import { Catalog } from '@/components/catalog';
import { DatasetPage } from '@/components/datasets';
import { Entrance, Overview, SearchDialog, StudioShell } from '@/components/shell';
import { ImportDialog, Sources } from '@/components/sources';
import { Busy, ErrorNotice, PageHeading, Panel } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { WorkspaceDialog } from '@/components/workspace-dialog';
import type { WorkspaceAction } from '@/components/workspace-dialog';
import { href, isWorkbenchView, Navigation, readLocation } from '@/navigation';
import type { Destination, Location } from '@/navigation';
import { datasetLink, groupDatasets, recentWorkspaces, useWorkspace, workspaceName } from '@/workspace';
import { LearningStart, LearningWorkspace } from '@/learn/LearningWorkspace';

const Workbench = lazy(async () => ({ default: (await import('@/workbench/Workbench')).Workbench }));
const DashboardPage = lazy(async () => ({ default: (await import('@/dashboard/DashboardPage')).DashboardPage }));

export function App({ session }: { session: Promise<{ error?: unknown }> }) {
  return <Suspense fallback={<main className="welcome-content"><Busy>正在连接 Studio…</Busy></main>}>
    <Studio session={session} />
  </Suspense>;
}

function Studio({ session }: { session: Promise<{ error?: unknown }> }) {
  const { error } = use(session);
  const [location, setLocation] = useState(readLocation);
  const [workspaceDialog, setWorkspaceDialog] = useState<WorkspaceAction>();
  const [initialData, setInitialData] = useState<WorkspaceContents>();
  const [recent, setRecent] = useState<Workspace[]>([]);
  const [historyError, setHistoryError] = useState<unknown>();
  const path = location.workspacePath;

  useEffect(() => {
    const pop = () => setLocation(readLocation());
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);

  useEffect(() => {
    if (error || (path && !workspaceDialog)) return;
    let current = true;
    void request<Workspace[]>(studioRoutes.workspaceHistory).then(workspaces => {
      if (!current) return;
      setRecent(workspaces);
      setHistoryError(undefined);
    }, cause => {
      if (!current) return;
      if (cause instanceof StudioError && cause.status === 404) setRecent(recentWorkspaces());
      else setHistoryError(cause);
    });
    return () => { current = false; };
  }, [path, workspaceDialog, error]);

  const go = useCallback((target: Location) => {
    const url = href(target);
    if (url !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, '', url);
    setLocation(target);
  }, []);

  if (error) return <main className="welcome-content">
    <PageHeading title="无法打开 Studio" description="从本机 CLI 重新打开 Studio，获取新的启动链接。" />
    <ErrorNotice error={error} />
  </main>;

  return <>
    {path ? <WorkspaceStudio key={path} location={location} workspacePath={path} go={go}
      initialData={initialData?.workspace.path === path ? initialData : undefined} switchWorkspace={() => go({ view: 'overview' })}
      chooseWorkspace={() => setWorkspaceDialog('open')} />
      : <Entrance recent={recent} showDialog={setWorkspaceDialog} open={workspacePath => go({ workspacePath, view: 'overview' })}>
        <ErrorNotice error={historyError} />
        <LearningStart enter={workspacePath => go({ view: 'learn', workspacePath })} />
      </Entrance>}
    {workspaceDialog && <WorkspaceDialog key={workspaceDialog} mode={workspaceDialog} recent={recent} close={() => setWorkspaceDialog(undefined)}
      opened={contents => {
        setInitialData(contents);
        go({ workspacePath: contents.workspace.path, view: workspaceDialog === 'receive' ? 'assets' : 'overview' });
        setWorkspaceDialog(undefined);
      }} />}
  </>;
}

function WorkspaceStudio({ location, workspacePath, initialData, go, switchWorkspace, chooseWorkspace }: {
  location: Location; workspacePath: string; initialData?: WorkspaceContents;
  go(target: Location): void; switchWorkspace(): void; chooseWorkspace(): void;
}) {
  const { data, error, connection, refresh } = useWorkspace(workspacePath, initialData);
  const [dialog, setDialog] = useState<'import' | 'search'>();
  const canonicalPath = data?.workspace.path ?? workspacePath;
  const navigate = useCallback((destination: Destination) => {
    if (readLocation().workspacePath === workspacePath) go({ ...destination, workspacePath });
  }, [go, workspacePath]);
  const navigation = useMemo(() => ({ workspacePath, navigate }), [workspacePath, navigate]);
  const { view, resourceId, versionId, revision } = location;
  const onImport = () => setDialog('import');
  const showSearch = useCallback(() => setDialog(current => current ?? 'search'), []);
  const retry = <Button size="sm" variant="outline" onClick={() => void refresh().catch(() => {})}>重试</Button>;

  if (!data) return <main className="welcome-content">
    <PageHeading title={workspaceName(workspacePath)} description={workspacePath} />
    {error ? <>
      <ErrorNotice error={error} action={retry} />
      {error instanceof StudioError && error.status === 401 && <p className="muted">从本机 CLI 重新打开 Studio，恢复会话。</p>}
      <div className="actions workspace-recovery">
        <Button variant="outline" onClick={switchWorkspace}>工作区入口</Button><Button onClick={chooseWorkspace}>打开其他工作区</Button>
      </div>
    </> : <Busy>正在读取工作区…</Busy>}
  </main>;

  const name = workspaceName(canonicalPath);
  const groups = groupDatasets(data.datasets);
  const latest = groups.map(([version]) => version);
  const selectedDataset = data.datasets.find(item => item.id === versionId)?.datasetId ?? resourceId;
  const showCatalog = view === 'datasets' || (view === 'queries' && latest.length > 0);

  function renderPage() {
    if (!data) return null;
    if (isWorkbenchView(view)) return <Suspense fallback={<Busy />}>
      <Workbench key={view} workspacePath={canonicalPath} data={data} view={view} resourceId={resourceId} versionId={versionId} revision={revision}
        navigate={(view, resourceId, versionId, revision) => navigate({ view, resourceId, versionId, revision })} refresh={refresh} />
    </Suspense>;
    switch (view) {
      case 'overview': return <Overview name={name} latest={latest} data={data} onImport={onImport} />;
      case 'sources': return <Sources workspacePath={canonicalPath} versions={data.datasets} imports={new Set(data.imports.map(item => item.version.id))}
        onImport={onImport} onRemoteImport={version => { void refresh().then(() => navigate(datasetLink(version))).catch(() => {}); }} />;
      case 'datasets': return <DatasetPage location={location} groups={groups} data={data} onImport={onImport} />;
      case 'dashboard': return <Suspense fallback={<Busy />}>
        <DashboardPage workspacePath={canonicalPath} data={data} resourceId={resourceId} revision={revision} navigate={navigate} />
      </Suspense>;
      case 'integrations': return <>
        <PageHeading title="接入" description="使用 CLI 与 Skill 访问 Studio 中的同一份工作区数据。" />
        <Panel title="CLI 与 Skill"><div className="home-next">在终端中运行 <code>pnpm dev --help</code> 查看本地命令。</div></Panel>
      </>;
      case 'settings': return <>
        <PageHeading title="工作区设置" actions={<Button variant="outline" onClick={switchWorkspace}>管理工作区</Button>} />
        <Panel title="当前工作区"><div className="table-detail panel-details"><dl>
          <dt>名称</dt><dd>{name}</dd><dt>路径</dt><dd>{canonicalPath}</dd>
          <dt>工作区 ID</dt><dd><code>{data.workspace.id}</code></dd>
          <dt>服务状态</dt><dd>{connection === 'live' ? '已连接' : connection === 'reconnecting' ? '正在重连' : '正在连接'}</dd>
        </dl></div></Panel>
      </>;
    }
  }

  return <Navigation.Provider value={navigation}>
    <StudioShell view={view} name={name} connection={connection} onImport={onImport} switchWorkspace={switchWorkspace} search={showSearch}
      catalog={showCatalog && <Catalog datasets={latest} selected={selectedDataset} name={name} select={version => {
        navigate(view === 'queries' ? { view: 'queries', resourceId: version.datasetId, versionId: version.id } : datasetLink(version));
      }} />}>
      <ErrorNotice error={error} action={retry} />
      <LearningWorkspace data={data} active={view === 'learn'} refresh={refresh}
        enter={path => go({ view: 'learn', workspacePath: path })}>
        {renderPage()}
      </LearningWorkspace>
    </StudioShell>
    {dialog === 'import' && <ImportDialog workspacePath={canonicalPath} close={() => setDialog(undefined)} imported={version => {
      setDialog(undefined);
      void refresh().then(() => navigate(datasetLink(version))).catch(() => {});
    }} />}
    {dialog === 'search' && <SearchDialog data={data} close={() => setDialog(undefined)} />}
  </Navigation.Provider>;
}
