import { t } from '@data-governor/ui/locale';
import { useState, type ReactNode } from 'react';
import type { LearningState } from '@data-governor/protocol/learn';
import { lessons, stages } from '@data-governor/protocol/lessons';
import { exercises } from '@data-governor/protocol/northstar';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { ResourceLink } from '@/navigation';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Busy, PageHeading } from '@/components/studio-ui';
import { Icon } from '@/components/icons';
import { Practice } from './Practice';
import { Evidence, Reports } from './Evidence';
import type { Action } from './LearningWorkspace';

function Guide({ chapter }: { chapter: number }) {
  const [open, setOpen] = useState(false);
  const lesson = lessons[chapter - 1];
  const { table, joins, sql } = exercises[chapter - 1];
  const docs = import.meta.env.VITE_DOCS_BASE?.replace(/\/$/, '');
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>{t('本章讲解')}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="lesson-guide sm:max-w-2xl">
        <DialogHeader><DialogTitle>{t('第')} {chapter} {t('章 ·')} {lesson.title}</DialogTitle><DialogDescription>{lesson.goal}</DialogDescription></DialogHeader>
        <section><h3>{t('入门 · 业务判断')}</h3><p>{lesson.question}</p><p>{lesson.hint}</p></section>
        <section><h3>{t('进阶 · 口径与证据')}</h3><p>{lesson.rationale}</p><p>{t('常见错误 ·')} {lesson.mistake}</p></section>
        <details><summary>{t('专业 · 数据模型与 SQL')}</summary>
          <p>{t('主表')} {table} {t('绑定为 data')}{joins && t('，关联 {0}', joins.join('、'))}。</p><pre>{sql}</pre>
          {lesson.python && <><h3>{t('Python 验算示例')}</h3><pre>{lesson.python}</pre></>}
        </details>
        <details><summary>{t('参考解法与复盘')}</summary>
          <p>{lesson.options[lesson.answer]}</p><p>{lesson.reference}</p><p>{t('自评 ·')} {lesson.review}</p>
        </details>
        {docs && <a className="text-link" href={`${docs}/docs/learn/${chapter}/`} target="_blank" rel="noreferrer">{t('打开文档站本章')} <Icon name="arrow-up-right" /></a>}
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
      <h3>{t('复盘')}</h3><p>{t('参考选择 ·')} {lesson.options[lesson.answer]}</p><p>{lesson.rationale}</p><p>{lesson.reference}</p>
      <p>{t('自评 ·')} {lesson.review}</p>
      {chapter < unlocked && <Button disabled={busy} onClick={() => act({ action: 'select', chapter: chapter + 1 })}>{t('下一章')} <Icon name="arrow-right" /></Button>}
      {completed.length === lessons.length && <p role="status">{t('北辰零售 · 全部 20 章已完成')}</p>}
    </> : <div className="actions">
      <Button disabled={busy || !evidence?.passed || answer === undefined} onClick={() => act({ action: 'submit', answer })}>{t('提交本章')}</Button>
      {!evidence?.passed && <span className="muted">{t('通过实操检查后可提交')}</span>}
    </div>}
  </section>;
}

export function Lesson({ state, data, busy, act, reload, replay, notice, ask }: {
  state: LearningState; data: WorkspaceContents; busy: boolean; act(action: Action): void;
  reload(): void; replay: ReactNode; notice: ReactNode; ask(text: string): void;
}) {
  const { chapter, mode, completed } = state;
  const [dirty, setDirty] = useState(false);
  const lesson = lessons[chapter - 1];
  const exercise = exercises[chapter - 1];
  const evidence = state.evidence[chapter];
  const stage = stages[Math.floor((chapter - 1) / 4)];
  const key = [evidence?.query?.id, evidence?.query?.revision, evidence?.pipeline?.id, evidence?.pipeline?.revision, evidence?.failedRun?.id].join(':');
  return <div className="lesson-layout">
    <section className="lesson-task" aria-label={t('调查任务')}>
      <div className="lesson-heading">
        <ResourceLink to={{ view: 'learn' }}>{t('北辰零售 ·')} {completed.length}/{lessons.length} {t('章')}</ResourceLink>
        <Button size="sm" variant="ghost" disabled={busy} onClick={reload}><Icon name="rotate-ccw" />{t('刷新进度')}</Button>
      </div>
      <progress aria-label={t('学习进度')} max={lessons.length} value={completed.length} />
      <select aria-label={t('选择章节')} disabled={busy} value={chapter} onChange={event => act({ action: 'select', chapter: Number(event.target.value) })}>
        {stages.map((name, index) => <optgroup label={name} key={name}>
          {lessons.slice(index * 4, index * 4 + 4).map(({ title }, offset) => {
            const number = index * 4 + offset + 1;
            return <option key={number} value={number} disabled={number > state.unlocked}>{number}. {title}{completed.includes(number) && ' ✓'}</option>;
          })}
        </optgroup>)}
      </select>
      <PageHeading title={lesson.title} description={t('{0} · 第 {1} 章 · {2} 单', stage, chapter, state.scale === 'mini' ? '1,000' : t('10 万'))} />
      <p className="lesson-goal">{lesson.goal}</p>
      {chapter === 1 && <Reports state={state} />}
      <div className="lesson-heading">
        <div className="actions">
          <Button size="sm" variant="outline" onClick={() => ask(t('请先读取北辰零售第 {0} 章的学习进度，结合本章目标解释应该怎样核对证据。', chapter))}>{t('请助手解释')}</Button>
          {!completed.includes(chapter) && evidence?.run?.status !== 'awaiting_approval' &&
            <Button size="sm" variant="outline" disabled={busy || dirty} onClick={() => act({ action: 'mode', mode: 'delegate' })}>{t('授权助手准备草稿')}</Button>}
          {mode !== 'solo' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act({ action: 'mode', mode: 'solo' })}>{t('收回协作授权')}</Button>}
        </div>
        <Guide chapter={chapter} />
      </div>
      <nav className="lesson-inputs" aria-label={t('固定输入版本')}>
        <span className="muted">{t('核对来源')}</span>
        {[exercise.table, ...exercise.joins ?? []].map(name => {
          const input = state.datasets[name];
          const version = data.datasets.find(item => item.id === input?.versionId);
          return input && <ResourceLink className="text-link" key={name} to={{ view: 'datasets', resourceId: input.datasetId, versionId: input.versionId }}>
            <Icon name="table" /> {name}{version && ` v${version.version}`}
          </ResourceLink>;
        })}
      </nav>
      <Practice key={key} {...{ exercise, evidence, busy, act }} completed={completed.includes(chapter)} onDirty={setDirty} />
      {busy && <Busy>{t('正在处理…')}</Busy>}
      {notice}
    </section>
    <div className="lesson-main">
      {evidence ? <Evidence evidence={evidence} chapter={chapter} /> : <details><summary>{t('调查提示')}</summary><p>{lesson.hint}</p></details>}
      <Review state={state} act={act} busy={busy || dirty} />
      {!busy && replay}
    </div>
  </div>;
}
