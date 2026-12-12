import { useState, type ReactNode } from 'react';
import type { LearningMode, LearningState } from '@data-governor/protocol/learn';
import { lessons, stages } from '@data-governor/protocol/lessons';
import { exercises } from '@data-governor/protocol/northstar';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { ResourceLink } from '@/navigation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Busy, PageHeading } from '@/components/studio-ui';
import { Icon } from '@/components/icons';
import { AgentTask, Practice } from './Practice';
import { Evidence, Reports } from './Evidence';
import type { Action } from './LearningWorkspace';

const modes = { solo: '自主学习', coach: 'Agent 辅导', delegate: 'Agent 代办' };

function Guide({ chapter }: { chapter: number }) {
  const [open, setOpen] = useState(false);
  const lesson = lessons[chapter - 1];
  const { table, joins, sql } = exercises[chapter - 1];
  const docs = import.meta.env.VITE_DOCS_BASE?.replace(/\/$/, '');
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>本章讲解</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="lesson-guide sm:max-w-2xl">
        <DialogHeader><DialogTitle>第 {chapter} 章 · {lesson.title}</DialogTitle><DialogDescription>{lesson.goal}</DialogDescription></DialogHeader>
        <section><h3>入门 · 业务判断</h3><p>{lesson.question}</p><p>{lesson.hint}</p></section>
        <section><h3>进阶 · 口径与证据</h3><p>{lesson.rationale}</p><p>常见错误 · {lesson.mistake}</p></section>
        <details><summary>专业 · 数据模型与 SQL</summary>
          <p>主表 {table} 绑定为 data{joins && `，关联 ${joins.join('、')}`}。</p><pre>{sql}</pre>
          {lesson.python && <><h3>Python 验算示例</h3><pre>{lesson.python}</pre></>}
        </details>
        <details><summary>参考解法与复盘</summary>
          <p>{lesson.options[lesson.answer]}</p><p>{lesson.reference}</p><p>自评 · {lesson.review}</p>
        </details>
        {docs && <a className="text-link" href={`${docs}/docs/learn/${chapter}/`} target="_blank" rel="noreferrer">打开文档站本章 <Icon name="arrow-up-right" /></a>}
      </DialogContent>
    </Dialog>
  </>;
}

function Review({ state, act, busy }: { state: LearningState; act(action: Action): void; busy: boolean }) {
  const { chapter, completed, unlocked } = state;
  const lesson = lessons[chapter - 1];
  const evidence = state.evidence[chapter];
  const [selection, setSelection] = useState<number>();
  const done = completed.includes(chapter);
  const answer = done ? evidence?.answer : selection;
  return <section className="lesson-review">
    <fieldset disabled={busy || done}>
      <legend>{lesson.question}</legend>
      {lesson.options.map((option, index) => <label key={option}>
        <input type="radio" name="decision" checked={answer === index} onChange={() => setSelection(index)} />{option}
      </label>)}
    </fieldset>
    {done ? <>
      <h3>复盘</h3><p>参考选择 · {lesson.options[lesson.answer]}</p><p>{lesson.rationale}</p><p>{lesson.reference}</p>
      <p>自评 · {lesson.review}</p>
      {chapter < unlocked && <Button disabled={busy} onClick={() => act({ action: 'select', chapter: chapter + 1 })}>下一章 <Icon name="arrow-right" /></Button>}
      {completed.length === lessons.length && <p role="status">北辰零售 · 全部 20 章已完成</p>}
    </> : <div className="actions">
      <Button disabled={busy || !evidence?.passed || answer === undefined} onClick={() => act({ action: 'submit', answer })}>提交本章</Button>
      {!evidence?.passed && <span className="muted">通过实操检查后可提交</span>}
    </div>}
  </section>;
}

export function Lesson({ state, data, busy, active, act, reload, replay, notice, children }: {
  state: LearningState; data: WorkspaceContents; active: boolean; busy: boolean; act(action: Action): void;
  reload(): void; replay: ReactNode; notice: ReactNode; children: ReactNode;
}) {
  const { chapter, mode, completed } = state;
  const [dirty, setDirty] = useState(false);
  const lesson = lessons[chapter - 1];
  const exercise = exercises[chapter - 1];
  const evidence = state.evidence[chapter];
  const stage = stages[Math.floor((chapter - 1) / 4)];
  const key = [evidence?.query?.id, evidence?.query?.revision, evidence?.pipeline?.id, evidence?.pipeline?.revision, evidence?.failedRun?.id].join(':');
  return <div className={`lesson-layout${active ? ' lesson-active' : ''}`}>
    <aside className="lesson-task" aria-label="学习任务">
      <div className="lesson-heading">
        <ResourceLink to={{ view: 'learn' }}>北辰零售 · {completed.length}/{lessons.length} 章</ResourceLink>
        <Button size="sm" variant="ghost" disabled={busy} onClick={reload}><Icon name="rotate-ccw" />刷新进度</Button>
      </div>
      <progress aria-label="学习进度" max={lessons.length} value={completed.length} />
      <select aria-label="选择章节" disabled={busy} value={chapter} onChange={event => act({ action: 'select', chapter: Number(event.target.value) })}>
        {stages.map((name, index) => <optgroup label={name} key={name}>
          {lessons.slice(index * 4, index * 4 + 4).map(({ title }, offset) => {
            const number = index * 4 + offset + 1;
            return <option key={number} value={number} disabled={number > state.unlocked}>{number}. {title}{completed.includes(number) && ' ✓'}</option>;
          })}
        </optgroup>)}
      </select>
      <div className="lesson-modes" role="group" aria-label="学习方式">
        {Object.entries(modes).map(([value, name]) => <Button key={value} size="sm" variant="ghost" aria-pressed={mode === value}
          disabled={busy} onClick={() => act({ action: 'mode', mode: value as LearningMode })}>{name}</Button>)}
      </div>
      {mode !== 'solo' && <AgentTask state={state} goal={lesson.goal} />}
      <p>{lesson.goal}</p>
      <div className="lesson-heading"><details><summary>提示</summary><p>{lesson.hint}</p></details><Guide chapter={chapter} /></div>
      <nav className="lesson-inputs" aria-label="固定输入版本">
        {[exercise.table, ...exercise.joins ?? []].map(name => {
          const input = state.datasets[name];
          const version = data.datasets.find(item => item.id === input?.versionId);
          return input && <ResourceLink className="text-link" key={name} to={{ view: 'datasets', resourceId: input.datasetId, versionId: input.versionId }}>
            <Icon name="table" /> {name}{version && ` v${version.version}`}
          </ResourceLink>;
        })}
      </nav>
      <Practice key={key} {...{ exercise, evidence, busy, act }} completed={completed.includes(chapter)} onDirty={setDirty} />
      {busy && <Busy>正在处理…</Busy>}
      {notice}
      {!active && <ResourceLink to={{ view: 'learn' }} className="text-link">返回任务与检查结果 <Icon name="arrow-right" /></ResourceLink>}
      {!busy && replay}
    </aside>
    <div className="lesson-main">
      {active ? <>
        <PageHeading title={lesson.title} description={`北辰零售 · ${state.scale === 'mini' ? 'Mini' : 'Standard'} · ${stage} · 第 ${chapter} 章`} />
        {chapter === 1 && <Reports state={state} />}
        {evidence ? <Evidence evidence={evidence} chapter={chapter} /> : <section className="lesson-intro">
          <h2>待核对的证据</h2><p>{lesson.hint}</p>
          <p className="muted">{exercise.output ? `候选表 ${exercise.output} · ${exercise.contract?.length} 项质量检查` : `主表 ${exercise.table} · 金额按分存储`}</p>
        </section>}
        <Review state={state} act={act} busy={busy || dirty} />
      </> : children}
    </div>
  </div>;
}
