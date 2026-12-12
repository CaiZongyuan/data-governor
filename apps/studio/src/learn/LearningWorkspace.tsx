import { useEffect, useRef, useState, type ReactNode } from 'react';
import { learnRoutes, type LearningAction, type LearningCreate, type LearningState } from '@data-governor/protocol/learn';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request } from '@/api';
import { Icon } from '@/components/icons';
import { Busy, ErrorNotice, PageHeading } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Lesson } from './Lesson';
import './learn.css';

type Enter = (workspacePath: string) => void;

export function LearningStart({ enter, replay }: { enter: Enter; replay?: LearningState }) {
  const [scale, setScale] = useState<LearningCreate['scale']>(replay?.scale ?? 'standard');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef<string | undefined>(undefined);
  const key = `northstar.create.${JSON.stringify([scale, replay?.workspacePath, replay?.chapter])}`;

  async function start() {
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
      try { sessionStorage.removeItem(key); } catch {}
      pending.current = undefined;
      enter(state.workspacePath);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const action = <Button disabled={busy} onClick={start}>
    <Icon name={error ? 'rotate-ccw' : 'play'} />
    {busy ? '正在准备数据…' : error ? '重试' : replay ? '确认重练' : '开始学习'}
  </Button>;
  if (replay) return <>
    <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}><Icon name="rotate-ccw" />在新工作区重练</Button>
    <Dialog open={confirm} onOpenChange={open => { if (!busy) setConfirm(open); }}>
      <DialogContent showCloseButton={!busy}>
        <DialogHeader><DialogTitle>重练第 {replay.chapter} 章</DialogTitle>
          <DialogDescription>{replay.chapter >= 10
            ? '在新工作区运行并提交已解锁的标准教学前置流程，保留原练习。前置流程使用内置模板。'
            : '创建同样规模的新工作区，保留原练习和历史修订。'}</DialogDescription>
        </DialogHeader>
        <ErrorNotice error={error} />
        <div className="actions"><Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>返回</Button>{action}</div>
      </DialogContent>
    </Dialog>
  </>;
  return <section className="learn-start" aria-label="学习中心">
    <div><h2>学习中心 · 北辰零售</h2><p>销售和财务交来两份不同的月报。CEO 想知道差额去了哪里。</p></div>
    <div className="actions">
      <select aria-label="练习规模" disabled={busy} value={scale} onChange={event => {
        setScale(event.target.value as LearningCreate['scale']);
        pending.current = undefined;
        setError(undefined);
      }}>
        <option value="standard">Standard · 10 万单</option><option value="mini">Mini · 1,000 单</option>
      </select>
      {action}
    </div>
    <ErrorNotice error={error} />
  </section>;
}

export type Action = Omit<LearningAction, 'workspacePath' | 'chapter' | 'revision'> & { chapter?: number };

export function LearningWorkspace({ data, active, refresh, enter, children }: {
  data: WorkspaceContents; active: boolean; refresh(): Promise<void>; enter: Enter; children: ReactNode;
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
  }, [workspacePath, attempt]);

  async function act(action: Action) {
    if (!state || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await request<LearningState>(learnRoutes.act, { workspacePath, revision: state.revision, chapter: state.chapter, ...action });
      setState(result);
      if (action.action !== 'mode') {
        void refresh().catch(() => {});
        if (!active) enter(workspacePath);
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
  const notice = <ErrorNotice error={error} action={<Button size="sm" variant="outline" onClick={reload}>刷新进度</Button>} />;
  if (!state) {
    if (!active) return children;
    return <><PageHeading title="学习中心" />{notice}{!error && (state === null ? <LearningStart enter={enter} /> : <Busy />)}</>;
  }
  return <Lesson key={state.chapter} {...{ state, data, active, busy, act, reload, notice }}
    replay={<LearningStart enter={enter} replay={state} />}>{children}</Lesson>;
}
