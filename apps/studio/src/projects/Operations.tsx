import { locale, t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import type { DatasetProfile, DatasetRef, DatasetVersion } from '@data-governor/protocol';
import { projectRoutes, type Automation, type AutomationRun, type Metric, type Project } from '@data-governor/protocol/project';
import { studioRoutes, type WorkspaceContents } from '@data-governor/protocol/studio';
import { request } from '@/api';
import { href, pages, ResourceLink, type Destination } from '@/navigation';
import { Busy, DataTable, ErrorNotice, formatDate, PageHeading } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { Choice, options, TextField } from '@/dashboard/controls';
import { datasetOptions, type OpenProject } from './Directory';
import { asDraft } from './checks';

interface OperationsProps {
  view: 'delivery' | 'automation' | 'pending' | 'metrics';
  data: WorkspaceContents;
  projects?: Project[];
  resourceId?: string;
  latest: DatasetVersion[];
  open: OpenProject;
  navigate(target: Destination): void;
  remember(project: Project): void;
}

export function ProjectOperations(props: OperationsProps) {
  const { view, projects, data, resourceId, navigate } = props;
  const current = projects?.find(item => item.id === resourceId) ?? projects?.[0];
  const pending = data.runs.filter(run => run.status === 'awaiting_approval');
  const drafts = projects?.filter(item => item.revision !== item.appliedRevision);
  return <div className="project-stack">
    <PageHeading title={pages[view][0]} />
    {!projects ? <Busy /> : view === 'pending' ? <div className="project-list">
      {pending.map(run => <ResourceLink className="resource-row" key={run.id} to={{ view: 'runs', resourceId: run.id }}>
        <strong>{t('运行待审批')}</strong><span>{data.pipelines.find(item => item.id === run.pipelineId)?.name}</span><small>{formatDate(run.createdAt)}</small>
      </ResourceLink>)}
      {drafts?.map(item => <ResourceLink key={item.id} className="resource-row" to={{ view: 'projects', resourceId: item.id }}>
        <strong>{t('草稿待复核')}</strong><span>{item.name}</span><small>r{item.revision}</small>
      </ResourceLink>)}
      {!pending.length && !drafts?.length && <p>{t('当前没有待处理事项。')}</p>}
    </div> : <>
      {current ? <>
        <div className="project-fields">
          <Choice label={t('项目')} value={current.id} items={projects.map(item => ({ value: item.id, label: `${item.name} · r${item.revision}` }))}
            onChange={id => navigate({ view, resourceId: id })} />
          <ResourceLink className="text-link" to={{ view: 'projects', resourceId: current.id }}>{t('打开项目')}</ResourceLink>
        </div>
        <Controls key={`${current.id}:${view}`} {...props} project={current} />
      </> : <ResourceLink className="text-link" to={{ view: 'projects' }}>{t('先创建项目')}</ResourceLink>}
      {view === 'delivery' && <ImportProject workspacePath={data.workspace.path} datasets={props.latest} open={project => {
        if (project.origin?.kind === 'template' && project.origin.recipes?.length && !project.analyses.length) {
          props.remember(project);
          navigate({ view: 'delivery', resourceId: project.id });
        } else props.open(project);
      }} />}
    </>}
  </div>;
}

const triggers = { daily: t('每天定时'), data: t('数据变化'), anomaly: t('出现异常') };
const runStates = { running: t('运行中'), succeeded: t('成功'), failed: t('失败'), skipped: t('已跳过') };

function Controls({ view, data, project, open, remember }: OperationsProps & { project: Project }) {
  const workspacePath = data.workspace.path;
  const identity = { workspacePath, id: project.id };
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState('');
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [catalog, setCatalog] = useState<Metric[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [directory, setDirectory] = useState('');
  const [kind, setKind] = useState('snapshot');
  const [editing, setEditing] = useState<Automation>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const bindings = Object.keys(project.bindings);
  const metric = catalog.find(item => item.id === picked);
  const prior = project.metrics.find(item => item.id === picked);
  const embed = project.appliedRevision ? href({ workspacePath, view: 'embed', resourceId: project.id, revision: project.appliedRevision }) : '';
  useEffect(() => {
    if (view !== 'metrics') return;
    let current = true;
    void request<Metric[]>(projectRoutes.metrics, { workspacePath }).then(items => {
      if (current) setCatalog(items);
    }, cause => { if (current) setError(cause); });
    return () => { current = false; };
  }, [workspacePath, view]);
  useEffect(() => {
    if (view !== 'automation') return;
    let current = true;
    void request<AutomationRun[]>(projectRoutes.historyRuns, { workspacePath, id: project.id }).then(items => {
      if (current) setRuns(items);
    }, cause => { if (current) setError(cause); });
    return () => { current = false; };
  }, [view, workspacePath, project.id, refresh]);
  async function task(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setMessage('');
    try { await operation(); } catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  const notice = <><ErrorNotice error={error} />{message && <p role="status" className="status-good">{message}</p>}</>;
  function saveMetric(next: Metric) {
    return task(async () => {
      const metrics = project.metrics.some(item => item.id === next.id)
        ? project.metrics.map(item => item.id === next.id ? next : item) : [...project.metrics, next];
      const updated = await request<Project>(projectRoutes.save, { workspacePath, project: { ...asDraft(project), metrics } });
      remember(updated);
      setMessage(t('{0} r{1} 已写入项目草稿 r{2}。', next.name, next.revision, updated.revision));
    });
  }
  if (view === 'delivery') return <>
    {notice}
    {project.origin?.kind === 'template' && <TemplateResults key={project.revision} project={project} busy={busy}
      calculate={approvedMetricIds => task(async () => {
        const updated = await request<Project>(projectRoutes.recalculate, { ...identity, expectedRevision: project.revision, approvedMetricIds });
        open(updated);
      })} />}
    <h2>{t('导出 r')}{project.revision}</h2>
    <div className="project-fields">
      <Choice label={t('交付内容')} value={kind} items={options({ template: t('模板'), snapshot: t('快照'), full: t('完整项目') })} onChange={setKind} />
      <TextField label={t('本机导出目录')} value={directory} onValueChange={setDirectory} />
      <Button disabled={busy || !directory.trim()} onClick={() => task(async () => {
        const result = await request<{ directory: string }>(projectRoutes.export, { ...identity, kind, directory, revision: project.revision });
        setMessage(t('已导出至 {0}', result.directory));
      })}>{t('导出项目')}</Button>
    </div>
    {embed ? <div className="actions">
      <a className="text-link" href={embed} target="_blank" rel="noreferrer">{t('打开嵌入视图 r')}{project.appliedRevision}</a>
      <Button variant="outline" onClick={() => task(async () => {
        await navigator.clipboard.writeText(new URL(embed, location.href).href);
        setMessage(t('已复制嵌入链接'));
      })}>{t('复制链接')}</Button>
    </div> : <p className="muted">{t('应用项目修订后可嵌入。')}</p>}
    {project.appliedRevision && <LiveDelivery key={project.appliedRevision} workspacePath={workspacePath} id={project.id} revision={project.appliedRevision} />}
  </>;
  if (view === 'metrics') return <>
    {notice}
    {catalog.length > 0 && <Choice label={t('已发布的工作区指标')} value={picked} onChange={setPicked}
      items={catalog.map(item => ({ value: item.id, label: `${item.name} · r${item.revision}` }))} />}
    {metric && <>
      <DataTable columns={[t('口径'), t('项目'), t('工作区')]} rows={[
        [t('修订'), prior ? `r${prior.revision}` : t('未引入'), `r${metric.revision}`],
        [t('定义'), prior?.definition, metric.definition], [t('数据绑定'), prior?.binding, metric.binding],
        [t('单位'), prior?.unit, metric.unit], [t('质量要求'), prior?.quality, metric.quality],
      ]} />
      <details><summary>{t('比较计算规则')}</summary>{prior && <pre>{prior.sql}</pre>}<pre>{metric.sql}</pre></details>
      {!project.bindings[metric.binding] && <p className="status-warn">{t('请先绑定')} {metric.binding} {t('数据。')}</p>}
      <div className="actions"><Button disabled={busy || !project.bindings[metric.binding] || prior?.revision === metric.revision && prior.scope === 'workspace'}
        onClick={() => saveMetric(metric)}>{t('引入 r')}{metric.revision} {t('到草稿')}</Button></div>
    </>}
    {!project.metrics.length && <p>{t('此项目暂无登记指标。')}</p>}
    {project.metrics.map(metric => <section className="project-metric" key={metric.id}>
      <h2>{metric.name} · r{metric.revision}</h2>
      <p>{metric.definition}</p>
      <p className="muted">{metric.scope === 'project' ? t('项目') : t('工作区')} · {metric.owner} {t('· 数据源')} {metric.binding}</p>
      <p>{t('质量要求 ·')} {metric.quality || t('暂无')}</p>
      <details><summary>{t('指标 SQL 与影响范围')}</summary>
        <pre>{metric.sql}</pre>
        {project.analyses.filter(item => item.findings.some(finding => finding.metric?.id === metric.id)).map(item => <p key={item.id}>{item.question}</p>)}
      </details>
      {metric.scope === 'project' && <Button variant="outline" disabled={busy} onClick={() => {
        const last = catalog.find(item => item.id === metric.id);
        return saveMetric({ ...metric, scope: 'workspace', revision: last ? last.revision + 1 : metric.revision });
      }}>{t('提议发布到工作区')}</Button>}
      <Button variant="outline" disabled={busy} onClick={() => task(async () => {
        const updated = await request<Project>(projectRoutes.analyze, { ...identity, expectedRevision: project.revision, kind: 'metric', metricId: metric.id, question: t('复算{0}', metric.name) });
        open(updated, updated.views.at(-1)?.id);
      })}>{t('复算指标')}</Button>
    </section>)}
    <h2>{t('质量报告')}</h2>
    {data.runs.filter(run => run.report).map(run => <ResourceLink className="text-link" key={run.id} to={{ view: 'runs', resourceId: run.id }}>
      {run.report?.passed ? t('通过') : t('未通过')} · {formatDate(run.createdAt)} · {run.id.slice(0, 8)}
    </ResourceLink>)}
  </>;
  function saveAutomation(item: Automation) {
    return task(async () => {
      const existing = project.automations.some(entry => entry.id === item.id);
      const automations = existing ? project.automations.map(entry => entry.id === item.id ? item : entry) : [...project.automations, item];
      const saved = await request<Project>(projectRoutes.save, { workspacePath, project: { ...asDraft(project), automations } });
      remember(saved);
      setEditing(undefined);
      setMessage(t('已保存到 r{0} 草稿，请在项目中复核并应用。', saved.revision));
    });
  }
  const availableMetrics = project.metrics.filter(item => item.binding === editing?.binding);
  const selectedMetric = availableMetrics.find(item => item.id === editing?.metricId);
  const changedMetric = editing?.metricId && (!selectedMetric || (editing.metricRevision && selectedMetric.revision !== editing.metricRevision));
  const alert = runs.find(run => run.alert);
  return <>
    {notice}
    {alert && <div role="status" className="status-warn">
      <strong>{t('最近异常 ·')} {formatDate(alert.scheduledAt)}</strong>
      <p>{alert.alert}</p>
    </div>}
    <div className="actions"><Button disabled={!bindings.length || busy} onClick={() => setEditing({
      id: crypto.randomUUID(), enabled: true, name: t('每日核对'), binding: bindings[0], time: '09:00',
      trigger: 'daily', threshold: 10, missed: 'catch-up', question: project.analyses.at(-1)?.question ?? t('检查数据变化'),
    })}>{t('新建自动化')}</Button></div>
    {!bindings.length && <p>{t('此项目尚未绑定数据。')}</p>}
    {editing && <form className="project-fields" onSubmit={event => { event.preventDefault(); void saveAutomation(editing); }}>
      <TextField required label={t('任务名称')} value={editing.name} onValueChange={name => setEditing({ ...editing, name })} />
      <TextField required label={t('调查问题')} value={editing.question} onValueChange={question => setEditing({ ...editing, question })} />
      <Choice label={t('数据绑定')} value={editing.binding} items={bindings.map(value => ({ value, label: value }))}
        onChange={binding => setEditing({ ...editing, binding, metricId: undefined, metricRevision: undefined, column: undefined, storeColumn: undefined })} />
      <Choice label={t('计算指标')} value={changedMetric ? null : editing.metricId ?? '@profile'} items={[
        { value: '@profile', label: t('核对记录数') },
        ...availableMetrics.map(item => ({ value: item.id, label: `${item.name} · r${item.revision}` })),
      ]} onChange={id => {
        const selected = availableMetrics.find(item => item.id === id);
        setEditing({ ...editing, metricId: selected?.id, metricRevision: selected?.revision });
      }} />
      {changedMetric && <p className="status-warn">{t('原指标修订已变化，请重新选择。')}</p>}
      <Choice label={t('触发条件')} value={editing.trigger} items={options(triggers)} onChange={trigger => setEditing({ ...editing, trigger: trigger as Automation['trigger'] })} />
      {editing.trigger === 'daily' && <TextField type="time" label={t('运行时间')} required value={editing.time} onValueChange={time => setEditing({ ...editing, time })} />}
      {editing.trigger === 'anomaly' && <>
        <AnomalyFields key={editing.binding} workspacePath={workspacePath} binding={project.bindings[editing.binding]} task={editing} update={setEditing} />
        <TextField type="number" label={t('变化阈值（%）')} min={0} step="any" required value={String(editing.threshold)} onValueChange={value => setEditing({ ...editing, threshold: Number(value) })} />
      </>}
      <Choice label={t('错过任务时')} items={options({ skip: t('跳过'), 'catch-up': t('恢复后补跑') })} value={editing.missed}
        onChange={missed => setEditing({ ...editing, missed: missed as Automation['missed'] })} />
      <div className="actions"><Button type="submit" disabled={busy || Boolean(changedMetric)}>{t('保存任务')}</Button><Button variant="outline" onClick={() => setEditing(undefined)}>{t('取消')}</Button></div>
    </form>}
    {project.automations.map(item => <div key={item.id} className="actions">
      <strong>{item.name}</strong><span>{triggers[item.trigger]} {item.trigger === 'daily' && item.time}</span>
      {item.metricId && <span>{project.metrics.find(metric => metric.id === item.metricId)?.name ?? item.metricId} {item.metricRevision && `r${item.metricRevision}`}</span>}
      <Button variant="outline" disabled={busy} onClick={() => setEditing(item)}>{t('编辑')}</Button>
      <Button variant="outline" disabled={busy} onClick={() => saveAutomation({ ...item, enabled: !item.enabled })}>{item.enabled ? t('暂停') : t('启用')}</Button>
      <Button disabled={busy} onClick={() => task(async () => {
        const result = await request<AutomationRun>(projectRoutes.run, { ...identity, automationId: item.id });
        setMessage(runStates[result.status]);
        setRefresh(count => count + 1);
      })}>{t('立即运行')}</Button>
    </div>)}
    <div className="actions"><h2>{t('执行记录')}</h2><Button variant="ghost" onClick={() => setRefresh(count => count + 1)}>{t('刷新')}</Button></div>
    <AutomationHistory runs={runs} project={project} />
  </>;
}

function AnomalyFields({ workspacePath, binding, task, update }: {
  workspacePath: string; binding: DatasetRef; task: Automation; update(task: Automation): void;
}) {
  const [profile, setProfile] = useState<DatasetProfile>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    let active = true;
    void request<DatasetProfile>(studioRoutes.profile, { workspacePath, ...binding }).then(result => {
      if (active) setProfile(result);
    }, cause => { if (active) setError(cause); });
    return () => { active = false; };
  }, [workspacePath, binding.datasetId, binding.versionId]);
  if (error) return <ErrorNotice error={error} />;
  if (!profile) return <Busy />;
  const columns = profile.columns.map(column => ({ value: column.name, label: `${column.name} · ${column.type}` }));
  const numeric = columns.filter((_, index) => /^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|DOUBLE|REAL|DECIMAL)\b/i.test(profile.columns[index].type));
  return <>
    <Choice label={t('求和列')} value={task.column ?? '@rows'} items={[{ value: '@rows', label: t('只核对行数') }, ...numeric]}
      onChange={column => update({ ...task, column: column === '@rows' ? undefined : column })} />
    <Choice label={t('门店标识列')} value={task.storeColumn ?? '@automatic'} items={[{ value: '@automatic', label: t('自动识别') }, ...columns]}
      onChange={column => update({ ...task, storeColumn: column === '@automatic' ? undefined : column })} />
  </>;
}

function AutomationHistory({ runs, project }: { runs: AutomationRun[]; project: Project }) {
  const [selected, setSelected] = useState<string>();
  const current = runs.find(run => run.id === selected);
  const analysis = current?.analysis;
  return <>
    <DataTable columns={[t('计划时间'), t('任务'), t('状态'), t('结果'), t('证据')]} rowKeys={runs.map(run => run.id)} rows={runs.map(run => [
      formatDate(run.scheduledAt), project.automations.find(item => item.id === run.automationId)?.name ?? run.automationId,
      run.alert ? t('异常 · {0}', runStates[run.status]) : runStates[run.status], run.result ?? '—',
      <Button size="sm" variant="outline" onClick={() => setSelected(run.id === selected ? undefined : run.id)}>
        {run.id === selected ? t('收起') : t('查看结果')}
      </Button>,
    ])} />
    {current && <section className="project-stack" aria-label={t('自动化执行证据')}>
      <h2>{analysis?.question ?? t('执行证据')}</h2>
      {current.alert && <p className="status-warn">{current.alert}</p>}
      <p>{t('触发事件 ·')} {current.trigger} {t('· 执行编号')} {current.id}</p>
      <div className="actions">
        <ResourceLink className="text-link" to={{ view: 'projects', resourceId: project.id, revision: current.revision }}>{t('项目 r')}{current.revision}</ResourceLink>
        {current.baseline && <ResourceLink className="text-link" to={{ view: 'datasets', resourceId: current.baseline.datasetId,
          versionId: current.baseline.versionId }}>{t('基准版本 ·')} {current.baseline.versionId.slice(0, 8)}</ResourceLink>}
        {Object.entries(current.bindings ?? analysis?.bindings ?? {}).map(([name, ref]) => <ResourceLink className="text-link" key={name}
          to={{ view: 'datasets', resourceId: ref.datasetId, versionId: ref.versionId }}>{name} · {ref.versionId.slice(0, 8)}</ResourceLink>)}
      </div>
      {analysis?.findings.map(finding => <div key={finding.id}>
        <strong>{finding.title}{finding.metric && ` · r${finding.metric.revision}`}</strong>
        <DataTable columns={finding.result.columns.map(column => column.name)} rows={finding.result.rows.map(row => row.map(value =>
          value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value)))} />
        <details><summary>{t('计算 SQL')}</summary><pre>{finding.sql}</pre></details>
      </div>)}
    </section>}
  </>;
}

function TemplateResults({ project, busy, calculate }: {
  project: Project; busy: boolean; calculate(ids: string[]): void;
}) {
  const [approved, setApproved] = useState(false);
  const linked = new Set(project.views.flatMap(view => view.blocks.map(block => block.findingId)));
  const existing = new Set(project.analyses.flatMap(analysis => analysis.findings.map(finding => finding.id)));
  const pending = project.origin?.recipes?.filter(recipe => linked.has(recipe.findingId) && !existing.has(recipe.findingId));
  if (!pending?.length) return null;
  const metrics = project.metrics.filter(metric => pending.some(recipe => recipe.kind === 'metric' && recipe.metricId === metric.id));
  return <section className="project-stack">
    <h2>{t('模板待重算 ·')} {pending.length} {t('项')}</h2>
    {metrics.map(metric => <div key={metric.id}>
      <strong>{metric.name} r{metric.revision} · {metric.binding}</strong>
      <pre>{metric.sql}</pre>
    </div>)}
    {!!metrics.length && <label><input type="checkbox" checked={approved} disabled={busy}
      onChange={event => setApproved(event.target.checked)} /> {t('我已核对并同意运行以上指标 SQL')}</label>}
    <div className="actions"><Button disabled={busy || (metrics.length > 0 && !approved)}
      onClick={() => calculate(metrics.map(metric => metric.id))}>{t('用本地数据重算')}</Button></div>
  </section>;
}

interface LiveGrant {
  grantId: string;
  label: string;
  origin: string;
  revision: number;
  expiresAt: number;
}

function LiveDelivery({ workspacePath, id, revision }: { workspacePath: string; id: string; revision: number }) {
  const endpoint = '/api/v1/projects/live';
  const [views, setViews] = useState<Project['views']>([]);
  const [viewId, setViewId] = useState('');
  const [origin, setOrigin] = useState('');
  const [grants, setGrants] = useState<LiveGrant[]>([]);
  const [issued, setIssued] = useState<LiveGrant & { url: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let current = true;
    void Promise.all([
      request<Project>(projectRoutes.embed, { workspacePath, id, revision }),
      request<LiveGrant[]>(`${endpoint}/list`, { workspacePath, id }),
    ]).then(([applied, active]) => {
      if (!current) return;
      setViews(applied.views);
      setViewId(applied.views[0]?.id ?? '');
      setGrants(active);
      setError(undefined);
    }, cause => { if (current) setError(cause); });
    return () => { current = false; };
  }, [workspacePath, id, revision, reload]);
  useEffect(() => {
    if (!grants.length) return;
    const timeout = window.setTimeout(() => {
      const now = Date.now();
      setGrants(items => items.filter(item => item.expiresAt > now));
      setIssued(item => item && item.expiresAt > now ? item : undefined);
      setMessage(t('已移除过期的嵌入授权。'));
    }, Math.max(0, Math.min(...grants.map(item => item.expiresAt)) - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [grants]);
  async function apply(work: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setMessage('');
    setError(undefined);
    try { await work(); } catch (cause) { setError(cause); } finally { setPending(false); }
  }
  const code = issued ? `<iframe title="Data Governor" src="${issued.url}" referrerpolicy="origin" width="100%" height="720"></iframe>` : '';
  return <section className="project-stack">
    <h2>{t('外部只读嵌入 · r')}{revision}</h2>
    <ErrorNotice error={error} action={<Button onClick={() => setReload(count => count + 1)}>{t('刷新授权')}</Button>} />
    <div className="project-fields">
      <Choice label={t('分享页面')} value={viewId} items={views.map(view => ({ value: view.id, label: view.title }))} onChange={setViewId} />
      <TextField label={t('宿主来源')} value={origin} placeholder="https://reports.example.com" onValueChange={setOrigin} />
      <Button disabled={pending || !viewId || !origin.trim()} onClick={() => apply(async () => {
        const result = await request<LiveGrant & { url: string }>(`${endpoint}/create`, { workspacePath, id, revision, viewId, origin });
        setIssued(result);
        setGrants(items => [result, ...items]);
      })}>{t('授权嵌入 10 分钟')}</Button>
    </div>
    {issued && <>
      <label className="project-source">{issued.label} · {issued.origin}<textarea readOnly aria-label={t('嵌入代码')} rows={4} value={code} /></label>
      <div className="actions">
        <Button variant="outline" disabled={pending} onClick={() => apply(async () => {
          await navigator.clipboard.writeText(code);
          setMessage(t('已复制嵌入代码'));
        })}>{t('复制嵌入代码')}</Button>
        <Button variant="outline" disabled={pending} onClick={() => apply(async () => {
          const url = new URL(issued.url);
          const response = await fetch(`${url.pathname}/data`, {
            mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', headers: { 'X-DG-Live': url.hash.slice(1) },
          });
          if (!response.ok) throw new Error(t('授权已失效，请重新签发。'));
          const result: { project: Project } = await response.json();
          setMessage(t('授权有效 · r{0} · {1} 个组件', result.project.revision, result.project.views[0].blocks.length));
        })}>{t('测试只读结果')}</Button>
      </div>
    </>}
    {message && <p role="status">{message}</p>}
    {grants.map(grant => <div className="actions" key={grant.grantId}>
      <span>{grant.origin} · {grant.label} r{grant.revision}</span>
      <small>{t('有效至')} {new Date(grant.expiresAt).toLocaleTimeString(locale)}</small>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => apply(async () => {
        await request(`${endpoint}/revoke`, { workspacePath, id, grantId: grant.grantId });
        setGrants(items => items.filter(item => item.grantId !== grant.grantId));
        if (issued?.grantId === grant.grantId) setIssued(undefined);
        setMessage(t('已撤销 {0} 的嵌入授权', grant.origin));
      })}>{t('撤销授权')}</Button>
    </div>)}
  </section>;
}

function ImportProject({ workspacePath, datasets, open }: { workspacePath: string; datasets: DatasetVersion[]; open: OpenProject }) {
  const [directory, setDirectory] = useState('');
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [binding, setBinding] = useState('');
  const [datasetId, setDatasetId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>();
  return <>
    <h2>{t('导入项目')}</h2><ErrorNotice error={error} />
    <TextField label={t('本机项目目录')} value={directory} onValueChange={setDirectory} />
    <details><summary>{t('重新绑定本地数据')}</summary>
      <div className="project-fields">
        <TextField label={t('绑定名称')} value={binding} onValueChange={setBinding} />
        <Choice label={t('本地数据')} value={datasetId} items={datasetOptions(datasets)} onChange={setDatasetId} />
        <Button variant="outline" disabled={!datasetId || !binding.trim()} onClick={() => {
          if (datasetId) setMapping({ ...mapping, [binding.trim()]: datasetId });
          setBinding('');
        }}>{t('添加映射')}</Button>
      </div>
      {Object.entries(mapping).map(([name, versionId]) => <div className="actions" key={name}>
        <span>{name} → {datasets.find(item => item.id === versionId)?.name}</span>
        <Button variant="ghost" onClick={() => { const next = { ...mapping }; delete next[name]; setMapping(next); }}>{t('移除')}</Button>
      </div>)}
    </details>
    <div className="actions"><Button disabled={!directory.trim()} onClick={async () => {
      const bindings = Object.fromEntries(Object.entries(mapping).map(([name, versionId]) => [name, {
        versionId, datasetId: datasets.find(item => item.id === versionId)?.datasetId,
      }]));
      try {
        open(await request<Project>(projectRoutes.import, { workspacePath, directory, bindings: Object.keys(bindings).length ? bindings : undefined }));
      } catch (cause) { setError(cause); }
    }}>{t('导入项目')}</Button></div>
  </>;
}
