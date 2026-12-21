import { t } from '@data-governor/ui/locale';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { Textarea } from '@ui-sdk/react/textarea';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { dashboardDefinitionSchema } from '@data-governor/protocol/dashboard';
import type { DashboardDefinition, DashboardSession, DashboardView, SavedDashboard } from '@data-governor/protocol/dashboard';
import { Icon } from '@/components/icons';
import { Busy, DataTable, EmptyState, ErrorNotice, PageHeading, formatDate } from '@/components/studio-ui';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ResourceLink } from '@/navigation';
import type { Destination } from '@/navigation';
import { groupDatasets } from '@/workspace';
import { dashboardApi } from './api';
import { Choice, TextField } from './controls';
import { Inspector } from './Inspector';
import { columnKind, createSpec, readSpec, starterViews, validateViews } from './spec';
import type { Arrangement, Column } from './spec';
import './dashboard.css';

const Canvas = lazy(async () => ({ default: (await import('./Canvas')).Canvas }));
const NEW = 'new';

interface PageProps {
  workspacePath: string; data: WorkspaceContents; resourceId?: string; revision?: number;
  navigate(destination: Destination): void;
}

function dashboardLink(resourceId?: string, revision?: number): Destination {
  return { view: 'dashboard', resourceId, revision };
}

function useSession(workspacePath: string, input: Parameters<ReturnType<typeof dashboardApi>['open']>[0] | undefined) {
  const key = input ? JSON.stringify(input) : undefined;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; attempt: number; session?: DashboardSession; error?: unknown }>();
  useEffect(() => {
    if (!key) return;
    const api = dashboardApi(workspacePath);
    let mounted = true;
    let sessionId: string | undefined;
    const close = (id: string) => void api.close(id).catch(() => {});
    void api.open(JSON.parse(key)).then(session => {
      sessionId = session.sessionId;
      if (mounted) setResult({ key, attempt, session });
      else close(sessionId);
    }).catch(error => { if (mounted) setResult({ key, attempt, error }); });
    return () => {
      mounted = false;
      if (sessionId) close(sessionId);
    };
  }, [workspacePath, key, attempt]);
  return { result: result?.key === key && result?.attempt === attempt ? result : undefined, retry: () => setAttempt(count => count + 1) };
}

function DashboardList({ workspacePath, data }: PageProps) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ dashboards?: SavedDashboard[]; error?: unknown }>();
  useEffect(() => {
    let mounted = true;
    void dashboardApi(workspacePath).list().then(dashboards => {
      if (mounted) setResult({ dashboards });
    }).catch(error => { if (mounted) setResult({ error }); });
    return () => { mounted = false; };
  }, [workspacePath, attempt]);
  const create = <Button render={<ResourceLink to={dashboardLink(NEW)} />}>
    <Icon name="plus" data-icon="inline-start" />{t('新建 Dashboard')}</Button>;
  const versions = new Map(data.datasets.map(entry => [entry.id, entry]));
  return <section className="dash-page">
    <PageHeading title="Dashboard" actions={data.datasets.length ? create : undefined} />
    {!result ? <Busy /> : result.error ? <ErrorNotice error={result.error} action={
      <Button size="sm" variant="outline" onClick={() => { setResult(undefined); setAttempt(count => count + 1); }}>{t('重试')}</Button>}
    /> : result.dashboards?.length ? <Card>
      <CardHeader><CardTitle><h2>{t('已保存的 Dashboard')}</h2></CardTitle></CardHeader>
      <CardContent><DataTable columns={[t('名称'), t('固定数据版本'), t('修订')]} rowKeys={result.dashboards.map(item => item.id)}
        rows={result.dashboards.map(item => {
          const version = versions.get(item.dataset.versionId);
          return [<ResourceLink className="text-link" to={dashboardLink(item.id)}>{item.name}</ResourceLink>,
            version ? `${version.name} · v${version.version}` : <Badge variant="outline">{t('引用失效')}</Badge>, `r${item.revision}`];
        })} /></CardContent>
    </Card> : <EmptyState title={t('还没有 Dashboard')} description={data.datasets.length ? undefined : t('导入数据集后即可创建 Dashboard。')}
      action={data.datasets.length ? create : <ResourceLink className="text-link" to={{ view: 'sources' }}>{t('打开数据源')}</ResourceLink>} />}
  </section>;
}

function DataRail({ data, dataset, change, columns, error, retry }: {
  data: WorkspaceContents; dataset?: DashboardDefinition['dataset']; change(dataset: DashboardDefinition['dataset']): void;
  columns?: Column[]; error?: unknown; retry(): void;
}) {
  const groups = groupDatasets(data.datasets);
  const group = groups.find(([version]) => version.datasetId === dataset?.datasetId) ?? [];
  const datasets = groups.map(([version]) => ({ value: version.datasetId, label: version.name }));
  const versions = group.map(version => ({ value: version.id, label: `v${version.version} · ${formatDate(version.createdAt)}` }));
  if (dataset && !datasets.some(item => item.value === dataset.datasetId)) datasets.push({ value: dataset.datasetId, label: t('数据集不可用') });
  if (dataset && !versions.some(item => item.value === dataset.versionId)) versions.push({ value: dataset.versionId, label: t('固定版本不可用') });
  return <aside aria-label={t('数据来源')} className="dash-rail"><Card size="sm">
    <CardHeader><CardTitle><h2><Icon name="database" />{t('数据来源')}</h2></CardTitle></CardHeader>
    <CardContent className="dash-rail-body">
      <FieldGroup>
        <Choice label={t('数据集')} value={dataset?.datasetId ?? null} items={datasets} onChange={datasetId => {
          const latest = groups.find(([version]) => version.datasetId === datasetId)?.[0];
          if (latest) change({ datasetId, versionId: latest.id });
        }} />
        <Choice label={t('固定版本')} value={dataset?.versionId ?? null} items={versions} onChange={versionId => {
          if (dataset) change({ datasetId: dataset.datasetId, versionId });
        }} />
      </FieldGroup>
      {error ? <ErrorNotice error={error} action={<Button size="sm" variant="outline" onClick={retry}>{t('重试')}</Button>} /> : dataset && !columns ? <Busy /> : null}
      {!!columns?.length && <div className="dash-schema"><h3>{t('字段')} <span>{columns.length}</span></h3>
        <ul>{columns.map(column => <li key={column.name}><code>{column.name}</code><span>{column.type}</span></li>)}</ul>
      </div>}
      {!datasets.length && <ResourceLink className="text-link" to={{ view: 'sources' }}>{t('打开数据源')}</ResourceLink>}
    </CardContent>
  </Card></aside>;
}

function ScopedCanvas({ workspacePath, input, layout, arrangement, active, filters, setActive, setFilters }: {
  workspacePath: string; input: Parameters<ReturnType<typeof dashboardApi>['open']>[0]; layout: DashboardView[];
  arrangement: Arrangement; active?: string; filters: DashboardDefinition['filters'];
  setActive(id: string): void; setFilters(filters: DashboardDefinition['filters']): void;
}) {
  const { result, retry } = useSession(workspacePath, input);
  if (result?.error) return <ErrorNotice error={result.error} action={<Button size="sm" variant="outline" onClick={retry}>{t('重试')}</Button>} />;
  if (!result?.session) return <Busy>{t('正在连接固定版本…')}</Busy>;
  return <Suspense fallback={<Busy>{t('正在加载 Mosaic…')}</Busy>}>
    <Canvas key={result.session.sessionId} workspacePath={workspacePath} sessionId={result.session.sessionId} columns={result.session.columns}
      layout={layout} arrangement={arrangement} active={active} filters={filters} setActive={setActive} setFilters={setFilters} renewSession={retry} />
  </Suspense>;
}

function queryLayout(layout: DashboardView[]) {
  return layout.map(({ title: _title, ...view }) => view).sort((a, b) => a.id.localeCompare(b.id));
}

function DashboardEditor({ workspacePath, data, navigate, saved, latest, initialDataset }: PageProps & {
  saved?: SavedDashboard; latest?: number; initialDataset?: DashboardDefinition['dataset'];
}) {
  const [dataset, setDataset] = useState(saved?.dataset ?? initialDataset);
  const [name, setName] = useState(saved?.name ?? t('未命名 Dashboard'));
  const [layout, setLayout] = useState(saved?.layout);
  const [arrangement, setArrangement] = useState<Arrangement>(saved && 'hconcat' in saved.spec ? 'hconcat' : 'vconcat');
  const [filters, setFilters] = useState<DashboardDefinition['filters']>(saved?.filters ?? []);
  const [active, setActive] = useState(saved?.layout[0]?.id);
  const [specText, setSpecText] = useState<string>();
  const [customSpec, setCustomSpec] = useState(saved?.spec);
  const [specError, setSpecError] = useState<unknown>();
  const [saveError, setSaveError] = useState<unknown>();
  const [saving, setSaving] = useState(false);
  const [revisionText, setRevisionText] = useState(String(saved?.revision ?? ''));
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const specId = useId();
  const schema = useSession(workspacePath, dataset ? { draft: { name: 'Dashboard', dataset, spec: createSpec([], 'vconcat'), layout: [], filters: [] } } : undefined);
  const columns = schema.result?.session?.columns;
  useEffect(() => {
    if (columns && layout === undefined) {
      const initial = starterViews(columns);
      setLayout(initial);
      setActive(initial[0]?.id);
    }
  }, [columns, layout]);
  const views = layout ?? [];
  const spec = customSpec ?? createSpec(views, arrangement);
  const definition = dataset ? { name, dataset, spec, filters, layout: views } : undefined;
  const bindingMatches = JSON.stringify(dataset) === JSON.stringify(saved?.dataset);
  const dirty = !saved || !bindingMatches || JSON.stringify([name, spec, filters, views]) !== JSON.stringify([saved.name, saved.spec, saved.filters, saved.layout]);
  const historical = Boolean(saved && latest && saved.revision < latest);
  const invalidView = columns && validateViews(views, columns);
  const invalidFilter = columns && filters.some(filter => {
    const column = columns.find(item => item.name === filter.column);
    if (!column || columnKind(column) === 'other') return true;
    const kind = columnKind(column);
    if (filter.op === 'dateRange') return kind !== 'date';
    if (filter.value === null) return false;
    if (kind === 'number') return typeof filter.value !== 'number' && typeof filter.value !== 'string';
    return typeof filter.value !== (kind === 'boolean' ? 'boolean' : 'string');
  });
  const registrationLayout = queryLayout(views);
  const savedScope = saved && bindingMatches && JSON.stringify(registrationLayout) === JSON.stringify(queryLayout(saved.layout));
  const scope = dataset ? savedScope ? { id: saved.id, revision: saved.revision }
    : { draft: { name: 'Dashboard', dataset, spec: createSpec(registrationLayout, 'vconcat'), layout: registrationLayout, filters: [] } } : undefined;

  function updateLayout(next: DashboardView[]) {
    setLayout(next);
    setCustomSpec(undefined);
  }

  function applySpec() {
    try {
      if (specText === undefined || !columns) return;
      const parsed = readSpec(specText, views, columns);
      updateLayout(parsed.layout);
      setArrangement(parsed.arrangement);
      setActive(parsed.layout.some(view => view.id === active) ? active : parsed.layout[0]?.id);
      setSpecText(undefined);
      setSpecError(undefined);
    } catch (error) { setSpecError(error); }
  }

  async function save() {
    if (!definition || !name.trim() || saving) return;
    setSaveError(undefined);
    setSaving(true);
    try {
      const value = await dashboardApi(workspacePath).save({ ...dashboardDefinitionSchema.parse(definition), id: saved?.id, expectedRevision: saved?.revision });
      if (alive.current) navigate(dashboardLink(value.id, value.revision));
    } catch (error) { if (alive.current) setSaveError(error); }
    finally { if (alive.current) setSaving(false); }
  }

  return <section className="dash-page">
    <ResourceLink className="text-link dash-back" to={dashboardLink()}><Icon name="chevron-left" />{t('返回 Dashboard 列表')}</ResourceLink>
    <PageHeading title={saved?.name ?? t('新建 Dashboard')} actions={<>
      <span role="status"><Badge variant="secondary" className={dirty ? 'status-warn' : 'status-good'}>
        {dirty ? t('未保存') : t('已保存 · r{0}', saved?.revision)}</Badge></span>
      <Button disabled={saving || !dirty || historical || !name.trim() || !columns || !!invalidView || !!invalidFilter || !views.length || specText !== undefined}
        onClick={() => void save()}><Icon name="check" data-icon="inline-start" />{saving ? t('正在保存…') : t('保存 Dashboard')}</Button>
    </>} />
    <ErrorNotice error={saveError} action={saved && <Button render={<ResourceLink to={dashboardLink(saved.id)} />} size="sm" variant="outline">{t('打开最新修订')}</Button>} />
    <div className="dash-metadata" inert={saving}>
      <TextField label={t('Dashboard 名称')} value={name} maxLength={255} onValueChange={setName} />
      {saved && <form className="dash-revision" onSubmit={event => {
        event.preventDefault();
        const revision = Number(revisionText);
        if (Number.isSafeInteger(revision) && revision > 0) navigate(dashboardLink(saved.id, revision));
      }}>
        <TextField label={t('修订')} value={revisionText} type="number" min={1} max={latest ?? saved.revision} step={1} onValueChange={setRevisionText} />
        <Button size="sm" variant="outline" type="submit">{t('打开修订')}</Button>
        {historical && <Button render={<ResourceLink to={dashboardLink(saved.id)} />} size="sm" variant="ghost">{t('打开最新修订')}</Button>}
      </form>}
    </div>
    <Tabs className="dash-tabs" defaultValue="canvas" inert={saving}>
      <TabsList variant="line" aria-label={t('Dashboard 视图')}>
        <TabsTrigger value="canvas"><Icon name="layout-grid" data-icon="inline-start" />{t('画布')}</TabsTrigger>
        <TabsTrigger value="spec"><Icon name="code" data-icon="inline-start" />Spec</TabsTrigger>
      </TabsList>
      <TabsContent value="canvas" keepMounted>
        <div className="dash-editor">
          <DataRail data={data} dataset={dataset} change={next => { setDataset(next); setSaveError(undefined); }} columns={columns}
            error={schema.result?.error} retry={schema.retry} />
          <div className="dash-center">
            {invalidView && <ErrorNotice error={invalidView} />}
            {invalidFilter && <ErrorNotice error={t('当前版本不支持部分筛选条件。请移除不兼容的筛选。')} />}
            {columns && scope && !invalidView ? <ScopedCanvas workspacePath={workspacePath} input={scope} layout={views} arrangement={arrangement}
              active={active} filters={filters} setActive={setActive} setFilters={setFilters} /> : dataset && !columns && !schema.result?.error ?
                <Busy>{t('正在读取数据字段…')}</Busy> : <EmptyState title={dataset ? t('当前数据引用不可用') : t('请选择固定数据版本')} />}
          </div>
          <Inspector arrangement={arrangement} columns={columns ?? []} layout={views} active={active} select={setActive}
            changeLayout={updateLayout} changeArrangement={next => { setArrangement(next); setCustomSpec(undefined); }} />
        </div>
      </TabsContent>
      <TabsContent value="spec">
        <Card className="dash-spec">
          <CardHeader><CardTitle><h2>Mosaic Spec</h2></CardTitle>
            <CardDescription>{t('支持 Mosaic 的图表、表格和排列。编辑后应用到画布。')}</CardDescription></CardHeader>
          <CardContent>
            <Field data-invalid={specError ? true : undefined}>
              <FieldLabel htmlFor={specId}>Mosaic Spec JSON</FieldLabel>
              <Textarea id={specId} value={specText ?? JSON.stringify(spec, null, 2)} onValueChange={setSpecText}
                aria-invalid={Boolean(specError)} className="dash-spec-input" rows={25} spellCheck={false} />
            </Field>
            <ErrorNotice error={specError} />
            <div className="dash-actions"><Button size="sm" disabled={specText === undefined || !columns} onClick={applySpec}>{t('应用 Spec')}</Button>
              <Button size="sm" variant="outline" disabled={specText === undefined} onClick={() => { setSpecText(undefined); setSpecError(undefined); }}>{t('撤销 Spec 编辑')}</Button></div>
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  </section>;
}

function Reopen(props: PageProps & { resourceId: string }) {
  const { workspacePath, resourceId, revision } = props;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ saved?: SavedDashboard; latest?: number; error?: unknown }>();
  useEffect(() => {
    let mounted = true;
    const api = dashboardApi(workspacePath);
    void api.get(resourceId, revision).then(async saved => {
      const latest = revision ? await api.get(resourceId).then(head => head.revision) : saved.revision;
      if (mounted) setResult({ saved, latest });
    }).catch(error => { if (mounted) setResult({ error }); });
    return () => { mounted = false; };
  }, [workspacePath, resourceId, revision, attempt]);
  if (result?.saved) return <DashboardEditor {...props} saved={result.saved} latest={result.latest} />;
  return <><PageHeading title="Dashboard" actions={<Button size="sm" variant="outline" render={<ResourceLink to={dashboardLink()} />}>{t('返回列表')}</Button>} />
    {result?.error ? <ErrorNotice error={result.error} action={<Button size="sm" variant="outline"
      onClick={() => { setResult(undefined); setAttempt(count => count + 1); }}>{t('重试')}</Button>} /> : <Busy />}</>;
}

export function DashboardPage(props: PageProps) {
  if (!props.resourceId) return <DashboardList {...props} />;
  if (props.resourceId !== NEW) return <Reopen {...props} resourceId={props.resourceId} key={`${props.resourceId}:${props.revision}`} />;
  const latest = groupDatasets(props.data.datasets)[0]?.[0];
  return <DashboardEditor {...props} initialDataset={latest && { datasetId: latest.datasetId, versionId: latest.id }} />;
}
