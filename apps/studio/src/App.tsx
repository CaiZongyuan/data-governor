import { t } from '@data-governor/ui/locale';
import { lazy, Suspense, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { projectRoutes, type Project } from '@data-governor/protocol/project';
import type { Selection } from '@data-governor/view-sdk';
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
import { AssistantPanel } from '@/assistant/AssistantPanel';
import type { PageController } from '@/assistant/pageBridge';
import { ProjectDirectory, useProjects } from '@/projects/Directory';
import { EmbeddedPage, ProjectPage } from '@/projects/ProjectPage';
import { ProjectOperations } from '@/projects/Operations';
import '@/projects/projects.css';
import '@/dashboard/dashboard.css';

const Workbench = lazy(async () => ({ default: (await import('@/workbench/Workbench')).Workbench }));
const DecisionLab = lazy(() => import('@/lab/DecisionLab'));
const DashboardPage = lazy(async () => ({ default: (await import('@/dashboard/DashboardPage')).DashboardPage }));

export function App({ session }: { session: Promise<{ error?: unknown }> }) {
  return <Suspense fallback={<main className="welcome-content"><Busy>{t('正在连接 Studio…')}</Busy></main>}>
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
    <PageHeading title={t('无法打开 Studio')} description={t('从本机 CLI 重新打开 Studio，获取新的启动链接。')} />
    <ErrorNotice error={error} />
  </main>;

  return <>
    {path ? <WorkspaceStudio key={path} location={location} workspacePath={path} go={go}
      initialData={initialData?.workspace.path === path ? initialData : undefined} switchWorkspace={() => go({ view: 'overview' })}
      chooseWorkspace={() => setWorkspaceDialog('open')} />
      : <Entrance recent={recent} showDialog={setWorkspaceDialog} open={workspacePath => go({ workspacePath, view: 'overview' })}>
        <ErrorNotice error={historyError} />
        <LearningStart enter={workspacePath => go({ view: 'learn', workspacePath })}
          openLab={(workspacePath, resourceId) => go({ view: 'lab', workspacePath, resourceId })}
          openProject={(workspacePath, resourceId) => go({ view: 'projects', workspacePath, resourceId })} />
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
  const { projects, loadError, reload, remember } = useProjects(canonicalPath, Boolean(data) && view !== 'embed');
  const [compact, setCompact] = useState(() => matchMedia('(max-width: 1050px)').matches);
  const [assistantOpen, setAssistantOpen] = useState(() => !compact && localStorage.getItem('studio.assistant') !== 'closed');
  const [selection, setSelection] = useState<Selection>();
  const pageController: PageController = useRef(null);
  const [resultError, setResultError] = useState<unknown>();
  const resultSequence = useRef(0);
  const [preset, setPreset] = useState<{ id: string; text: string; projectId?: string }>();
  const [lessonUpdate, setLessonUpdate] = useState(0);
  const currentProject = view === 'lab' ? projects?.find(item => (!resourceId || item.id === resourceId) && item.bindings.items && item.bindings.inventory && item.origin?.kind !== 'snapshot')
    : view === 'projects' ? projects?.find(item => item.id === resourceId) : undefined;
  const currentView = currentProject?.views.find(page => page.id === versionId) ?? currentProject?.views.at(-1);
  const selected = view === 'projects' && currentProject && selection?.projectId === currentProject.id && selection.revision === (revision ?? currentProject.revision)
    && (!versionId || selection.viewId === versionId) ? selection : undefined;
  useEffect(() => {
    const query = matchMedia('(max-width: 1050px)');
    function resized() {
      setCompact(query.matches);
      setAssistantOpen(!query.matches && localStorage.getItem('studio.assistant') !== 'closed');
    }
    query.addEventListener('change', resized);
    return () => query.removeEventListener('change', resized);
  }, []);
  function toggleAssistant() {
    if (!compact) localStorage.setItem('studio.assistant', assistantOpen ? 'closed' : 'open');
    setAssistantOpen(!assistantOpen);
  }
  function ask(text: string, projectId = currentProject?.id) {
    setAssistantOpen(true);
    setPreset({ id: crypto.randomUUID(), text, projectId });
  }
  function openProject(project: Project, page?: string) {
    remember(project);
    setSelection(undefined);
    navigate({ view: 'projects', resourceId: project.id, versionId: page });
  }
  async function assistantResult(result: { projectId?: string; kind: string; data: unknown }) {
    if (result.kind === 'learning') {
      setLessonUpdate(count => count + 1);
      void refresh().catch(() => {});
      return;
    }
    const value = result.data as (Project & { projectId?: string; viewId?: string }) | undefined;
    const id = value?.projectId ?? value?.id;
    if (!id) return;
    const sequence = ++resultSequence.current;
    const locationAtRequest = window.location.href;
    setResultError(undefined);
    try {
      const project = value && Array.isArray(value.views) ? value : await request<Project>(projectRoutes.get, { workspacePath: canonicalPath, id });
      if (resultSequence.current !== sequence) return;
      const active = readLocation();
      if (window.location.href !== locationAtRequest || active.workspacePath !== workspacePath || active.revision ||
        (active.view === 'projects' && active.resourceId && active.resourceId !== id)) {
        remember(project);
        return;
      }
      const updated = result.kind === 'project_edit' || result.kind === 'project_publish';
      openProject(project, value?.viewId ?? (updated ? active.versionId : project.views.at(-1)?.id));
      if (compact) setAssistantOpen(false);
    } catch (cause) {
      if (resultSequence.current === sequence) setResultError(cause);
    }
  }
  const onImport = () => setDialog('import');
  const showSearch = useCallback(() => setDialog(current => current ?? 'search'), []);
  const retry = <Button size="sm" variant="outline" onClick={() => void refresh().catch(() => {})}>{t('重试')}</Button>;

  if (!data) return <main className="welcome-content">
    <PageHeading title={workspaceName(workspacePath)} description={workspacePath} />
    {error ? <>
      <ErrorNotice error={error} action={retry} />
      {error instanceof StudioError && error.status === 401 && <p className="muted">{t('从本机 CLI 重新打开 Studio，恢复会话。')}</p>}
      <div className="actions workspace-recovery">
        <Button variant="outline" onClick={switchWorkspace}>{t('工作区入口')}</Button><Button onClick={chooseWorkspace}>{t('打开其他工作区')}</Button>
      </div>
    </> : <Busy>{t('正在读取工作区…')}</Busy>}
  </main>;

  const name = workspaceName(canonicalPath);
  if (view === 'embed') return <EmbeddedPage key={`${resourceId}:${revision}`} workspacePath={canonicalPath} id={resourceId} revision={revision} page={versionId} />;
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
      case 'lab': return <Suspense fallback={<Busy>{t('正在打开决策实验室…')}</Busy>}>
        {loadError ? <ErrorNotice error={loadError} /> : !projects ? <Busy /> : <DecisionLab
          key={currentProject?.id} project={currentProject} projects={projects} workspacePath={canonicalPath} controller={pageController}
          remember={remember} navigate={navigate} savedId={versionId} />}
      </Suspense>;
      case 'overview': case 'projects': {
        if (view === 'projects' && resourceId) return <ProjectPage key={`${resourceId}:${revision ?? 'head'}`}
          id={resourceId} revision={revision} page={versionId} head={currentProject} data={data} navigate={navigate}
          controller={pageController} onSelect={setSelection} selection={selected} ask={ask} open={openProject} remember={remember} />;
        return <>
          <ErrorNotice error={loadError} action={<Button onClick={reload}>{t('重试')}</Button>} />
          <ProjectDirectory {...{ projects, data, latest, onImport, ask }} home={view === 'overview'} open={openProject} />
          {view === 'overview' && <details className="workspace-resources"><summary>{t('工作区资源')}</summary>
            <Overview name={name} latest={latest} data={data} onImport={onImport} />
          </details>}
        </>;
      }
      case 'learn': return <LearningWorkspace data={data} refresh={refresh} update={lessonUpdate} ask={ask}
        enter={path => go({ view: 'learn', workspacePath: path })} projects={projects ?? []} openProject={openProject} />;
      case 'automation': case 'delivery': case 'metrics': case 'pending': return <>
        <ErrorNotice error={loadError} action={<Button onClick={reload}>{t('重试')}</Button>} />
        <ProjectOperations {...{ data, projects, view, navigate, remember, resourceId, latest }} open={openProject} />
      </>;
      case 'sources': return <Sources workspacePath={canonicalPath} versions={data.datasets} imports={new Set(data.imports.map(item => item.version.id))}
        onImport={onImport} onRemoteImport={version => { void refresh().then(() => navigate(datasetLink(version))).catch(() => {}); }} />;
      case 'datasets': return <DatasetPage location={location} groups={groups} data={data} onImport={onImport} />;
      case 'dashboard': return <Suspense fallback={<Busy />}>
        <DashboardPage workspacePath={canonicalPath} data={data} resourceId={resourceId} revision={revision} navigate={navigate} />
      </Suspense>;
      case 'integrations': return <>
        <PageHeading title={t('接入')} description={t('使用 CLI 与 Skill 访问 Studio 中的同一份工作区数据。')} />
        <Panel title={t('CLI 与 Skill')}><div className="home-next">{t('在终端中运行')} <code>pnpm dev --help</code> {t('查看本地命令。')}</div></Panel>
      </>;
      case 'settings': return <>
        <PageHeading title={t('工作区设置')} actions={<Button variant="outline" onClick={switchWorkspace}>{t('管理工作区')}</Button>} />
        <Panel title={t('当前工作区')}><div className="table-detail panel-details"><dl>
          <dt>{t('名称')}</dt><dd>{name}</dd><dt>{t('路径')}</dt><dd>{canonicalPath}</dd>
          <dt>{t('工作区 ID')}</dt><dd><code>{data.workspace.id}</code></dd>
          <dt>{t('服务状态')}</dt><dd>{connection === 'live' ? t('已连接') : connection === 'reconnecting' ? t('正在重连') : t('正在连接')}</dd>
        </dl></div></Panel>
      </>;
    }
  }

  return <Navigation.Provider value={navigation}>
    <StudioShell view={view} name={name} connection={connection} onImport={onImport} switchWorkspace={switchWorkspace} search={showSearch}
      compact={compact} open={assistantOpen} toggle={toggleAssistant}
      assistant={<AssistantPanel workspacePath={canonicalPath} projectId={currentProject?.id} collapsed={!assistantOpen}
        controller={pageController} project={revision ? undefined : currentProject} view={revision ? undefined : currentView} lab={view === 'lab'}
        clearSelection={() => setSelection(undefined)}
        retail={currentProject && Boolean(currentProject.bindings.orders && currentProject.bindings.refunds)}
        onCollapse={toggleAssistant} selection={selected} onResult={assistantResult} preset={preset?.projectId === currentProject?.id ? preset : undefined} />}
      catalog={showCatalog && <Catalog datasets={latest} selected={selectedDataset} name={name} select={version => {
        navigate(view === 'queries' ? { view: 'queries', resourceId: version.datasetId, versionId: version.id } : datasetLink(version));
      }} />}>
      <ErrorNotice error={error} action={retry} />
      <ErrorNotice error={resultError} action={<Button onClick={() => { setResultError(undefined); void reload(); }}>{t('刷新项目')}</Button>} />
      {renderPage()}
    </StudioShell>
    {dialog === 'import' && <ImportDialog workspacePath={canonicalPath} close={() => setDialog(undefined)} imported={version => {
      setDialog(undefined);
      void refresh().then(() => navigate(datasetLink(version))).catch(() => {});
    }} />}
    {dialog === 'search' && <SearchDialog data={data} projects={projects ?? []} close={() => setDialog(undefined)} />}
  </Navigation.Provider>;
}
