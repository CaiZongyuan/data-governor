import { locale, t } from '@data-governor/ui/locale';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DatasetVersion } from '@data-governor/protocol';
import { projectRoutes, type Project } from '@data-governor/protocol/project';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request } from '@/api';
import { ResourceLink } from '@/navigation';
import { Busy, ErrorNotice, formatDate, PageHeading } from '@/components/studio-ui';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Choice, options, TextField } from '@/dashboard/controls';

export function useProjects(workspacePath: string, active: boolean) {
  const [projects, setProjects] = useState<Project[]>();
  const [loadError, setLoadError] = useState<unknown>();
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    const requestId = ++sequence.current;
    try {
      const result = await request<Project[]>(projectRoutes.list, { workspacePath });
      if (requestId !== sequence.current) return;
      setProjects(result);
      setLoadError(undefined);
    } catch (cause) {
      if (requestId === sequence.current) setLoadError(cause);
    }
  }, [workspacePath]);
  const remember = useCallback((project: Project) => {
    setProjects(current => {
      const previous = current?.find(item => item.id === project.id);
      if (previous && previous.revision > project.revision) return current;
      return [project, ...(current ?? []).filter(item => item.id !== project.id)];
    });
  }, []);
  useEffect(() => {
    if (!active) return;
    void reload();
    window.addEventListener('focus', reload);
    return () => {
      sequence.current++;
      window.removeEventListener('focus', reload);
    };
  }, [active, reload]);
  return { projects, loadError, reload, remember };
}

export type OpenProject = (project: Project, page?: string) => void;
export const datasetOptions = (datasets: DatasetVersion[]) => datasets.map(item => ({ value: item.id, label: `${item.name} · v${item.version}` }));

export function ProjectDirectory({ projects, data, latest, open, home, ask, onImport }: {
  projects?: Project[]; data: WorkspaceContents; latest: DatasetVersion[]; open: OpenProject; home: boolean;
  ask(text: string, projectId: string): void; onImport(): void;
}) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('question');
  const [question, setQuestion] = useState('');
  const [versionId, setVersionId] = useState(latest[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const version = latest.find(item => item.id === versionId);
  const workspacePath = data.workspace.path;
  const northstar = projects?.find(item => item.bindings.orders && item.bindings.refunds);
  async function create(kind: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const withData = kind === 'data' || kind === 'question' && version;
      const project = await request<Project>(projectRoutes.create, {
        workspacePath, locale, name: kind === 'northstar' ? name.trim() || t('北辰零售') : name.trim(),
        template: kind === 'question' ? withData ? 'data' : 'blank' : kind,
        description: kind === 'question' ? question.trim() : undefined,
        bindings: withData && version ? { data: { datasetId: version.datasetId, versionId: version.id } } : undefined,
      });
      open(project);
      if (kind === 'question') ask(question.trim(), project.id);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <PageHeading title={home ? t('最近的调查') : t('项目')} actions={<>
      <Button variant="outline" onClick={onImport}><Icon name="download" />{t('导入数据')}</Button>
      <Button onClick={() => { setError(undefined); setCreating(true); }}><Icon name="plus" />{t('新建项目')}</Button>
    </>} />
    {!creating && <ErrorNotice error={error} />}
    {!projects ? !error && <Busy /> : <>
      {!northstar && <section className="northstar-entry">
        <div><h2>{t('北辰零售 · 3 月销售对账')}</h2><p>{t('销售报了 1,280 万元，财务为什么只有 1,156 万元？')}</p></div>
        <Button variant="outline" disabled={busy} onClick={() => create('northstar')}>{t('打开示例项目')} <Icon name="arrow-right" /></Button>
      </section>}
      <div className="project-list">{(home ? projects.slice(0, 6) : projects).map(project => {
        const analysis = project.analyses.at(-1);
        return <ResourceLink key={project.id} className="resource-row" to={{ view: 'projects', resourceId: project.id }}>
          <Icon name="folder-open" />
          <span><strong>{project.name}</strong><small>{analysis?.findings[0]?.summary || project.description || t('暂未添加分析')}</small>
            <small>{project.views.length} {t('个页面 ·')} {formatDate(analysis?.createdAt ?? project.createdAt)}</small></span>
          <span>r{project.revision} · {project.appliedRevision === project.revision ? t('已应用') : t('草稿')}</span>
        </ResourceLink>;
      })}</div>
      {home && projects.length > 6 && <ResourceLink className="text-link" to={{ view: 'projects' }}>{t('查看全部项目')}</ResourceLink>}
      <div className="actions project-directory-links">
        <ResourceLink className="text-link" to={{ view: 'learn' }}>{t('北辰零售 · 20 章调查任务')}</ResourceLink>
        <ResourceLink className="text-link" to={{ view: 'delivery' }}>{t('导入项目')}</ResourceLink>
      </div>
    </>}
    <Dialog open={creating} onOpenChange={next => { if (!busy) setCreating(next); }}>
      <DialogContent initialFocus="input" showCloseButton={!busy}>
        <DialogHeader><DialogTitle>{t('新建项目')}</DialogTitle><DialogDescription>{t('选择一个调查起点。')}</DialogDescription></DialogHeader>
        <form className="studio-form" onSubmit={event => { event.preventDefault(); void create(template); }}>
          <ErrorNotice error={error} />
          <TextField label={t('项目名称')} value={name} required maxLength={180} onValueChange={setName} />
          <Choice label={t('起点')} value={template} items={options({ question: t('提出问题'), data: t('已有数据'), northstar: t('北辰零售模板'), blank: t('空白项目') })} onChange={setTemplate} />
          {template === 'question' && <TextField label={t('调查问题')} value={question} required maxLength={4000} onValueChange={setQuestion} />}
          {(template === 'data' || template === 'question') && (latest.length ? <Choice label={t('输入版本')} value={versionId}
            items={datasetOptions(latest)} onChange={setVersionId} /> : <Button variant="outline" onClick={() => { setCreating(false); onImport(); }}>{t('导入数据')}</Button>)}
          <Button type="submit" disabled={busy || !name.trim() || template === 'data' && !version || template === 'question' && !question.trim()}>{t('创建项目')}</Button>
        </form>
      </DialogContent>
    </Dialog>
  </>;
}
