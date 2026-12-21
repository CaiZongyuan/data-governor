import { locale, t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import { projectRoutes, type Analysis, type AnalyzeInput, type Project } from '@data-governor/protocol/project';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { ProjectRenderer, type Selection } from '@data-governor/view-sdk';
import { request } from '@/api';
import { useProjectCommands, type PageController } from '@/assistant/pageBridge';
import { ResourceLink, type Destination } from '@/navigation';
import { Busy, ErrorNotice, formatDate, PageHeading } from '@/components/studio-ui';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Choice, options, TextField } from '@/dashboard/controls';
import { Editor, pageOptions, useEditing } from './Editor';
import { asDraft, changedAreas, checkDraft, repairLayout } from './checks';
import type { OpenProject } from './Directory';
import { extensions } from './Sandbox';
import { LocalReference } from './Resources';
import { usePreviewMeasurement } from './preview';

function useRevision(workspacePath: string, id?: string, revision?: number, embed = false) {
  const [result, setResult] = useState<Project>();
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!id) return;
    let current = true;
    void request<Project>(embed ? projectRoutes.embed : projectRoutes.get, { workspacePath, id, revision })
      .then(project => { if (current) setResult(project); }, cause => { if (current) setError(cause); });
    return () => { current = false; };
  }, [workspacePath, id, revision, embed]);
  return { result, error };
}

export function EmbeddedPage({ workspacePath, id, revision, page }: { workspacePath: string; id?: string; revision?: number; page?: string }) {
  const { result, error } = useRevision(workspacePath, id, revision, true);
  if (!id || !revision) return <p>{t('请指定已应用的项目和修订号。')}</p>;
  if (!result) return error ? <ErrorNotice error={error} /> : <Busy />;
  return <main className="embed-page">
    <PageHeading title={result.name} description={t('已应用 · r{0}', result.revision)} />
    <ProjectRenderer project={result} viewId={page} extensions={extensions} />
  </main>;
}

interface PageProps {
  controller: PageController;
  id: string;
  revision?: number;
  page?: string;
  head?: Project;
  selection?: Selection;
  data: WorkspaceContents;
  navigate(target: Destination): void;
  open: OpenProject;
  remember(project: Project): void;
  onSelect(selection?: Selection): void;
  ask(text: string): void;
}

export function ProjectPage(props: PageProps) {
  const { data, id, revision, head } = props;
  const { result, error } = useRevision(data.workspace.path, id, revision);
  const project = revision ? result : head && head.revision >= (result?.revision ?? 0) ? head : result;
  if (!project) return error ? <ErrorNotice error={error} /> : <Busy />;
  return <Workspace {...props} project={project} />;
}

function BranchToolbar({ project, analysis, busy, branch }: {
  project: Project;
  analysis: Analysis;
  busy: boolean;
  branch(source: Analysis, policy: AnalyzeInput['policy'], asOf?: string): void;
}) {
  const [sourceId, setSourceId] = useState(analysis.id);
  const [policy, setPolicy] = useState<AnalyzeInput['policy']>('fixed');
  const [asOf, setAsOf] = useState('');
  const source = project.analyses.find(item => item.id === sourceId) ?? analysis;
  const parent = project.analyses.find(item => item.id === analysis.parentId);
  const original = parent && project.views.find(page => page.blocks.some(block =>
    parent.findings.some(finding => finding.id === block.findingId)));
  return <details className="project-trace">
    <summary>{t('分析分支')}{parent ? ` ${t('· 对照原分析')}` : ''}</summary>
    {parent && <div className="actions">
      <span>{parent.findings[0]?.summary}</span>
      {original && <ResourceLink className="text-link" to={{ view: 'projects', resourceId: project.id, versionId: original.id }}>{t('查看原页')}</ResourceLink>}
    </div>}
    <div className="project-fields">
      <Choice label={t('基准分析')} value={source.id} disabled={busy} onChange={setSourceId} items={project.analyses.map(item => ({
        value: item.id, label: `${item.findings[0]?.title ?? item.question} · ${formatDate(item.createdAt)}`,
      }))} />
      <Choice label={t('复跑输入')} items={options({ fixed: t('固定版本'), latest: t('最新版本'), 'as-of': t('指定时间') })} value={policy ?? null}
        disabled={busy} onChange={value => setPolicy(value as AnalyzeInput['policy'])} />
      {policy === 'as-of' && <TextField label={t('数据截至')} type="datetime-local" value={asOf} onValueChange={setAsOf} />}
      <Button variant="outline" disabled={busy || policy === 'as-of' && !asOf}
        onClick={() => branch(source, policy, policy === 'as-of' ? new Date(asOf).toISOString() : undefined)}>
        <Icon name="workflow" />{t('复跑并保留原页')}
      </Button>
    </div>
  </details>;
}

function Workspace({ id, project, head, page, revision, data, navigate, open, remember, selection, onSelect, ask, controller }: PageProps & { project: Project }) {
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<Project[]>();
  const [preview, setPreview] = useState<string>();
  const [previewStart, setPreviewStart] = useState<number>();
  const { ref, measurement } = usePreviewMeasurement(preview ? previewStart : undefined);
  const [issues, setIssues] = useState<string[]>();
  const edit = useEditing();
  const workspacePath = data.workspace.path;
  const identity = { id, workspacePath };
  const view = project.views.find(item => item.id === page) ?? project.views.at(-1);
  const bridge = useProjectCommands(controller, project, view, selection, Boolean(busy || preview || edit.draft || revision), open);
  const analysis = project.analyses.find(item => item.id === selection?.analysisId) ??
    project.analyses.find(item => item.findings.some(finding => view?.blocks.some(block => block.findingId === finding.id)));
  const northstar = project.bindings.orders && project.bindings.refunds;
  const draft = edit.draft ?? project;
  const checks = preview ? checkDraft(draft, edit.original ?? project) : undefined;
  if (checks && measurement) {
    checks.视觉.push(...measurement.视觉);
    checks.交互.push(...measurement.交互);
    checks.性能.push(...measurement.性能);
  }
  const conflict = Boolean(edit.draft && head && head.revision !== edit.original.revision);
  const failures = !checks || !measurement || !issues || Boolean(issues.length || Object.values(checks).flat().length || conflict);
  const changes = preview && edit.draft ? changedAreas(edit.original, draft) : [];
  async function task(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try { await operation(); } catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  function check(pageId: string, target = draft) {
    setPreviewStart(performance.now());
    setPreview(pageId);
    setIssues(undefined);
    return task(async () => {
      const result = await request<{ issues: string[] }>(projectRoutes.validate, { workspacePath, project: asDraft(target) });
      setIssues(result.issues);
    });
  }
  function save(publish: boolean) {
    return task(async () => {
      let saved = project;
      if (edit.draft && changes.length) {
        saved = await request<Project>(projectRoutes.save, { workspacePath, project: asDraft(draft) });
        remember(saved);
        edit.start();
      }
      if (publish) saved = await request<Project>(projectRoutes.publish, { ...identity, expectedRevision: saved.revision });
      setPreview(undefined);
      edit.start();
      open(saved, preview);
    });
  }
  function analyze(kind: AnalyzeInput['kind'], question: string, source = analysis, policy: AnalyzeInput['policy'] = 'fixed', asOf?: string) {
    return task(async () => {
      const result = await request<Project>(projectRoutes.analyze, {
        ...identity, expectedRevision: project.revision, kind, question, locale,
        parentId: source?.id, policy, asOf,
        metricId: kind === 'metric' ? source?.findings[0]?.metric?.id : undefined,
        binding: kind === 'profile' ? source?.findings[0]?.binding : undefined,
      });
      open(result, result.views.at(-1)?.id);
    });
  }
  function closeEditor() {
    setPreview(undefined);
    setError(undefined);
    edit.start();
  }
  const notice = <>
    <ErrorNotice error={error} />
    {busy && <Busy>{t('正在核对项目…')}</Busy>}
    {conflict && <p role="alert" className="status-warn">{t('基准 r')}{edit.original.revision} {t('已过期。当前版本为 r')}{head?.revision}{t('，请先核对两份草稿。')}</p>}
  </>;
  if (preview && checks) return <div className="project-stack">
    <PageHeading title={t('发布前预览')} description={t('{0} · 基准 r{1}', draft.name, draft.revision)} />
    {notice}
    {changes.length > 0 && <ul className="change-list">{changes.map((change, index) => <li key={`${index}:${change}`}>{change}</li>)}</ul>}
    <div className="project-checks" aria-label={t('发布检查')}>{Object.entries(checks).map(([label, diagnostics]) => <div key={label}>
      <strong>{label}</strong>{measurement ? <span className={diagnostics.length ? 'status-warn' : 'status-good'}>{diagnostics.length ? t('{0} 项待修复', diagnostics.length) : t('通过')}</span> : <span>{t('测量中')}</span>}
    </div>)}</div>
    {measurement && <small className="muted" role="status">{t('预览宽度')} {measurement.width} px · {measurement.controls} {t('个操作 · 绘制')} {measurement.milliseconds} {t('毫秒')}
      {measurement.contrast !== undefined && t(' · 最低文字对比度 {0}:1', measurement.contrast.toFixed(2))}</small>}
    {[...new Set([...Object.values(checks).flat(), ...issues ?? []])].map(issue => <p className="status-warn" key={issue}>{issue}</p>)}
    <div className="actions">
      <Button variant="outline" disabled={busy} onClick={() => setPreview(undefined)}>{t('返回')}{edit.draft ? t('编辑') : t('项目')}</Button>
      {edit.draft && checks.视觉.length > 0 && <Button variant="outline" disabled={busy} onClick={() => {
        const repaired = { ...draft, views: draft.views.map(item => ({ ...item, blocks: item.blocks.map(repairLayout) })) };
        edit.change(repaired);
        return check(preview, repaired);
      }}>{t('修复布局并复检')}</Button>}
      <Button variant="outline" disabled={busy} onClick={() => check(preview)}>{t('重新检查')}</Button>
      {edit.draft && <Button variant="outline" disabled={busy || conflict || !changes.length} onClick={() => save(false)}>{t('保存草稿')}</Button>}
      <Button disabled={busy || failures} onClick={() => save(true)}>{t('应用修订')}</Button>
    </div>
    <div ref={ref}><ProjectRenderer project={draft} viewId={preview} extensions={extensions} /></div>
  </div>;
  if (edit.draft) return <>
    {notice}
    <Editor data={data} edit={edit} initialPage={view?.id} initialBlock={selection?.componentId} close={closeEditor} preview={check} busy={busy} />
  </>;
  return <div className="project-stack">
    <PageHeading title={project.name} description={`r${project.revision} · ${project.appliedRevision === project.revision ? t('已应用') : t('草稿')}`}
      actions={<>
        <Button variant="outline" disabled={busy} onClick={() => task(async () => {
          setHistory(history ? undefined : await request<Project[]>(projectRoutes.history, identity));
        })}><Icon name="history" />{t('修订历史')}</Button>
        {revision ? <>
          <Button variant="outline" onClick={() => navigate({ view: 'projects', resourceId: id })}>{t('返回当前版本')}</Button>
          <Button disabled={busy || !head} onClick={() => task(async () => {
            const restored = await request<Project>(projectRoutes.restore, { ...identity, revision, expectedRevision: head?.revision });
            open(restored, view?.id);
          })}>{t('恢复为新修订')}</Button>
        </> : <>
          <Button variant="outline" disabled={busy} onClick={() => edit.start(project)}>{t('编辑页面')}</Button>
          {project.revision !== project.appliedRevision && view && <Button disabled={busy} onClick={() => check(view.id)}>{t('检查并应用')}</Button>}
        </>}
      </>} />
    {notice}
    {history && <div className="compact-list">{history.map(item => <ResourceLink className="resource-row" key={item.revision}
      to={{ view: 'projects', resourceId: id, revision: item.revision }}>
      <strong>r{item.revision}</strong><span>{item.name} · {item.views.length} {t('页')}</span><small>{formatDate(item.createdAt)}</small>
    </ResourceLink>)}</div>}
    <nav className="project-pages" aria-label={t('项目页面')}>{pageOptions(project.views).map(item => <ResourceLink key={item.value}
      aria-current={item.value === view?.id ? 'page' : undefined} to={{ view: 'projects', resourceId: id, versionId: item.value, revision }}
      onClick={() => onSelect(undefined)}>{item.label}</ResourceLink>)}</nav>
    {analysis && <div className="project-finding">
      <p>{analysis.findings[0]?.summary}</p>
      <small>{formatDate(analysis.createdAt)} · {Object.keys(analysis.bindings).length} {t('个输入版本')}</small>
    </div>}
    {!revision && <div className="actions">
      {project.bindings.inventory && project.bindings.items && <Button size="sm" onClick={() => navigate({ view: 'lab', resourceId: project.id,
        versionId: view?.blocks.find(block => block.restock)?.id })}><Icon name="chart-bar" />{view?.blocks.some(block => block.restock) ? t('重开补货方案') : t('模拟补货')}</Button>}
      {northstar && <>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => analyze('comparison', t('只算到三月底呢？'))}>{t('比较退款截止日')}</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => analyze('details', t('查看四月一日至七日的退款明细'))}>{t('查看退款明细')}</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => analyze('stores', t('按门店核对退款和净额'))}>{t('按门店分组')}</Button>
      </>}
      <Button size="sm" variant="ghost" onClick={() => ask(selection?.findingId ? t('查看选中结果的计算依据') : project.description || t('查看项目的分析结果'))}>
        {selection ? t('追问{0}', selection.label) : t('询问助手')}<Icon name="arrow-right" /></Button>
    </div>}
    {!revision && analysis && <BranchToolbar key={analysis.id} project={project} analysis={analysis} busy={busy}
      branch={(source, policy, asOf) => analyze(source.kind, source.question, source, policy, asOf)} />}
    <ProjectRenderer {...bridge} project={project} viewId={view?.id} selectedId={selection?.componentId} onSelect={onSelect} extensions={extensions}
      tools={block => <LocalReference block={block} />} />
    {analysis && <details className="project-trace"><summary>{t('处理步骤与输入版本')}</summary>
      <ol>{analysis.trace.map((step, index) => <li key={`${index}:${step}`}>{step}</li>)}</ol>
      <div className="actions">{Object.entries(analysis.bindings).map(([name, binding]) => <ResourceLink className="text-link" key={name}
        to={{ view: 'datasets', resourceId: binding.datasetId, versionId: binding.versionId }}>{name} · {binding.versionId.slice(0, 8)}</ResourceLink>)}</div>
    </details>}
    <div className="actions project-directory-links">
      <ResourceLink className="text-link" to={{ view: 'automation', resourceId: id }}>{t('设置自动化')}</ResourceLink>
      <ResourceLink className="text-link" to={{ view: 'delivery', resourceId: id, versionId: view?.id }}>{t('交付与嵌入')}</ResourceLink>
      {northstar && <ResourceLink className="text-link" to={{ view: 'learn' }}>{t('北辰零售调查任务')}</ResourceLink>}
    </div>
  </div>;
}
