import { locale, t } from '@data-governor/ui/locale';
import { useEffect, useRef, useState } from 'react';
import { learnRoutes, type LearningAction, type LearningCreate, type LearningState } from '@data-governor/protocol/learn';
import { lessons } from '@data-governor/protocol/lessons';
import { projectRoutes, type Project } from '@data-governor/protocol/project';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request } from '@/api';
import { Icon } from '@/components/icons';
import { Busy, ErrorNotice, PageHeading } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Lesson } from './Lesson';
import './learn.css';

type Enter = (workspacePath: string) => void;

export function LearningStart({ enter, replay, openProject, openLab }: {
  enter: Enter; replay?: LearningState; openProject?(path: string, id: string): void; openLab?(path: string, id: string): void;
}) {
  const [scale, setScale] = useState<LearningCreate['scale']>(replay?.scale ?? 'standard');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef<string | undefined>(undefined);
  const key = `northstar.create.${JSON.stringify([scale, replay?.workspacePath, replay?.chapter])}`;

  async function start(inProject = false, lab = false) {
    setBusy(true);
    setError(undefined);
    try {
      try {
        pending.current ??= sessionStorage.getItem(key) ?? crypto.randomUUID();
        sessionStorage.setItem(key, pending.current);
      } catch {
        pending.current ??= crypto.randomUUID();
      }
      const body: LearningCreate = { requestId: pending.current, scale, from: replay?.workspacePath, chapter: replay?.chapter };
      const state = await request<LearningState>(learnRoutes.create, body);
      const project = inProject ? await northstar(state) : undefined;
      try { sessionStorage.removeItem(key); } catch {}
      pending.current = undefined;
      if (project && lab && openLab) openLab(state.workspacePath, project.id);
      else if (project && openProject) openProject(state.workspacePath, project.id);
      else enter(state.workspacePath);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const action = <Button variant={openProject ? 'outline' : 'default'} disabled={busy} onClick={() => start()}>
    <Icon name={error ? 'rotate-ccw' : 'play'} />
    {busy ? t('正在准备数据…') : error ? t('重试') : replay ? t('确认重练') : t('开始调查')}
  </Button>;
  if (replay) return <>
    <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}><Icon name="rotate-ccw" />{t('在新工作区重练')}</Button>
    <Dialog open={confirm} onOpenChange={open => { if (!busy) setConfirm(open); }}>
      <DialogContent showCloseButton={!busy}>
        <DialogHeader><DialogTitle>{t('重练第')} {replay.chapter} {t('章')}</DialogTitle>
          <DialogDescription>{replay.chapter >= 10
            ? t('在新工作区运行并提交已解锁的标准教学前置流程，保留原练习。前置流程使用内置模板。')
            : t('创建同样规模的新工作区，保留原练习和历史修订。')}</DialogDescription>
        </DialogHeader>
        <ErrorNotice error={error} />
        <div className="actions"><Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>{t('返回')}</Button>{action}</div>
      </DialogContent>
    </Dialog>
  </>;
  return <>
    {openLab && <section className="lab-entry">
      <div><small>{t('北辰零售 · 决策实验室')}</small><h2>{t('下周订多少货，才不会压太多库存？')}</h2>
        <p>{t('用 31 天模拟销量训练模型，调整预算，比较缺货和积压的代价。')}</p></div>
      <Button disabled={busy} onClick={() => start(true, true)}>{t('模拟补货')} <Icon name="arrow-right" /></Button>
    </section>}
    <section className="learn-start" aria-label={t('北辰零售调查模板')}>
    <div><h2>{t('北辰零售 · 3 月销售对账')}</h2><p>{t('销售和财务的月报为什么相差')} {scale === 'standard' ? t('124 万元') : t('这么多')}{locale === 'en' ? '?' : '？'}</p></div>
    <div className="actions">
      <select aria-label={t('练习规模')} disabled={busy} value={scale} onChange={event => {
        setScale(event.target.value as LearningCreate['scale']);
        pending.current = undefined;
        setError(undefined);
      }}>
        <option value="standard">{t('Standard · 10 万单')}</option><option value="mini">{t('Mini · 1,000 单')}</option>
      </select>
      {action}
      {openProject && <Button disabled={busy} onClick={() => start(true)}>{t('打开对账项目')} <Icon name="arrow-right" /></Button>}
    </div>
    <ErrorNotice error={error} />
    </section>
  </>;
}

export type Action = Omit<LearningAction, 'workspacePath' | 'chapter' | 'revision'> & { chapter?: number };

function usesLessonData(project: Project, state: LearningState) {
  return project.origin?.kind !== 'snapshot' && ['orders', 'refunds'].every(key =>
    state.datasets[key] && project.bindings[key]?.versionId === state.datasets[key].versionId);
}

async function northstar(state: LearningState) {
  const { workspacePath, datasets } = state;
  const projects = await request<Project[]>(projectRoutes.list, { workspacePath });
  return projects.find(item => usesLessonData(item, state)) ??
    await request<Project>(projectRoutes.create, { workspacePath, locale, name: t('北辰零售'), template: 'northstar', bindings: datasets });
}

export function LearningWorkspace({ data, refresh, enter, ask, update, projects, openProject }: {
  data: WorkspaceContents; refresh(): Promise<void>; enter: Enter; ask(text: string): void; update: number;
  projects: Project[]; openProject(project: Project): void;
}) {
  const workspacePath = data.workspace.path;
  const [state, setState] = useState<LearningState | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setError(undefined);
    void request<LearningState | null>(learnRoutes.state, { workspacePath }).then(result => {
      if (current) setState(result);
    }, cause => { if (current) setError(cause); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [workspacePath, attempt, update]);

  async function act(action: Action) {
    if (!state || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await request<LearningState>(learnRoutes.act, { workspacePath, revision: state.revision, chapter: state.chapter, ...action });
      setState(result);
      if (action.action === 'mode' && action.mode === 'delegate') {
        ask(t('请为北辰零售第 {0} 章准备草稿。{1} 请用 learn_practice 生成并用 learn_feedback 说明证据和影响，运行授权和审批由我处理。', state.chapter, lessons[state.chapter - 1].goal));
      } else {
        void refresh().catch(() => {});
      }
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const reload = () => {
    setBusy(true);
    setAttempt(previous => previous + 1);
    void refresh().catch(() => {});
  };
  const notice = <ErrorNotice error={error} action={<Button size="sm" variant="outline" onClick={reload}>{t('刷新进度')}</Button>} />;
  if (!state) {
    return <><PageHeading title={t('模板与学习')} />{notice}{!error && (state === null ? <LearningStart enter={enter} /> : <Busy />)}</>;
  }
  const project = projects.find(item => usesLessonData(item, state));
  return <>
    <Button className="lesson-project" size="sm" variant="outline" disabled={busy} onClick={async () => {
      try { openProject(project ?? await northstar(state)); } catch (cause) { setError(cause); }
    }}><Icon name="folder-open" />{t('打开对账项目')}</Button>
    <Lesson key={state.chapter} {...{ state, data, busy, act, reload, notice, ask }}
      replay={<LearningStart enter={enter} replay={state} />} />
  </>;
}
