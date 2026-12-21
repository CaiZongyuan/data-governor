import { locale, t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { request } from '@/api';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type {
  ChatSnapshot, ContextItem, ContextItemKind, ContextMeter as Meter, ContextUsage, ModelCallDetail,
  ModelCallSummary, Selection, SessionContext,
} from '../../../studio-server/src/assistant/types';
import './context.css';

const categories: Record<ContextItemKind, string> = {
  system: t('系统指令'), toolDefinition: t('工具定义'), user: t('用户消息'), assistant: t('助手回复'),
  selection: t('选区'), attachment: t('附件'), toolCall: t('工具参数'), toolResult: t('工具结果'), summary: t('压缩摘要'),
};
const statuses = { running: t('进行中'), completed: t('完成'), failed: t('失败'), aborted: t('已取消'), interrupted: t('已中断') };
const exclusions = { compacted: t('已压缩'), reset: t('已重置'), excluded: t('已排除') };
const count = new Intl.NumberFormat(locale);
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const clock = new Intl.DateTimeFormat(locale, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

function percentage(tokens: number, capacity: number) {
  const ratio = capacity > 0 ? Math.min(100, Math.max(0, 100 * tokens / capacity)) : 0;
  return { ratio, label: ratio > 0 && ratio < 1 ? '<1%' : `${Math.round(ratio)}%` };
}

function promptTokens(usage: ContextUsage) {
  return usage.inputTokens + usage.cacheRead + usage.cacheWrite;
}

function elapsed(milliseconds: number) {
  return milliseconds < 1000 ? `${Math.round(milliseconds)} ms` : `${(milliseconds / 1000).toFixed(2)} s`;
}

export function ContextMeter({ snapshot, open }: { snapshot?: ChatSnapshot; open(): void }) {
  const meter = snapshot?.context;
  const { ratio, label } = percentage(meter?.usedTokens ?? 0, meter?.contextWindow ?? 0);
  const title = meter ? t('上下文{0}占用 {1} · {2} / {3} tokens', meter.estimated ? t('估算') : '', label, count.format(meter.usedTokens), count.format(meter.contextWindow)) : t('上下文检查器');
  const color = ratio >= 90 ? 'var(--danger)' : ratio >= 70 ? 'var(--warn)' : 'var(--brand)';
  return <Button type="button" variant="ghost" size="xs" className="ctx-meter" title={title} data-context-meter=""
    aria-label={t('上下文检查器')} aria-haspopup="dialog" onClick={open}>
    <span aria-hidden="true" className="ctx-ring" style={{ background: `conic-gradient(${color} ${ratio}%, var(--border-strong) 0)` }} />
    {meter && <span>{meter.estimated && ratio >= 1 && '≈'}{label}</span>}
  </Button>;
}

function windowFor(call: ModelCallSummary): Meter {
  const usedTokens = call.usage ? promptTokens(call.usage) : call.estimate.inputTokens;
  return { model: call.model, contextWindow: call.contextWindow, maxOutputTokens: call.maxOutputTokens,
    usedTokens, availableTokens: Math.max(0, call.contextWindow - usedTokens), estimated: !call.usage };
}

function Composition({ meter, items, call }: { meter: Meter; items: ContextItem[]; call?: ModelCallSummary }) {
  const totals: Partial<Record<ContextItemKind, number>> = { ...call?.estimate.byKind };
  if (!call) {
    for (const item of items) totals[item.kind] = (totals[item.kind] ?? 0) + item.tokens;
  }
  const segments = (Object.keys(categories) as ContextItemKind[])
    .map(kind => ({ kind, tokens: totals[kind] ?? 0 })).filter(item => item.tokens > 0);
  const total = segments.reduce((sum, item) => sum + item.tokens, 0);
  const { ratio, label } = percentage(meter.usedTokens, meter.contextWindow);
  return <section className="ctx-composition" aria-label={t('窗口占用')}>
    <div className="ctx-line"><h3>{t('上下文窗口')}</h3><small>{meter.estimated && `${t('估算 ·')} `}{count.format(meter.usedTokens)} / {count.format(meter.contextWindow)} tokens</small>
      <strong>{label}</strong></div>
    <div className="ctx-bar" role="img" aria-label={t('已用 {0}，剩余 {1} tokens', label, count.format(meter.availableTokens))}>
      {segments.map(({ kind, tokens }) => <span key={kind} data-kind={kind} title={t('{0} · 约 {1} tokens', categories[kind], count.format(tokens))}
        style={{ width: `${ratio * tokens / total}%` }} />)}
      {!total && <span style={{ width: `${ratio}%` }} />}
    </div>
    <div className="ctx-line ctx-window-hint"><small>{t('剩余')} {count.format(meter.availableTokens)}</small>
      <small>{t('最大输出')} {count.format(meter.maxOutputTokens)}</small></div>
    {!!segments.length && <div className="ctx-breakdown" aria-label={t('各项占用估算')}>
      {segments.map(({ kind, tokens }) => <span key={kind}><i data-kind={kind} />{categories[kind]} <small>≈{count.format(tokens)}</small></span>)}
    </div>}
  </section>;
}

function Usage({ usage, call, model }: { usage?: ContextUsage; call?: ModelCallSummary; model: string }) {
  const reported = usage && usage.totalTokens > 0;
  const output = reported ? usage.outputTokens : call?.estimate.outputTokens;
  return <dl className="ctx-usage" aria-label={call ? t('本次调用用量') : t('会话累计用量')}>
    {reported && <>
      <div><dt>{t('未缓存输入')}</dt><dd>{count.format(usage.inputTokens)}</dd></div>
      <div><dt>{t('缓存读取')}</dt><dd>{count.format(usage.cacheRead)}</dd></div>
      <div><dt>{t('缓存写入')}</dt><dd>{count.format(usage.cacheWrite)}</dd></div>
    </>}
    {output !== undefined && <div><dt>{t('输出')}</dt><dd>{!reported && '≈'}{count.format(output)}</dd></div>}
    {reported && <div><dt>{call ? t('本次合计') : t('会话累计')}</dt><dd>{count.format(usage.totalTokens)}</dd></div>}
    {call?.durationMs != null && <div><dt>{t('耗时')}</dt><dd>{elapsed(call.durationMs)}</dd></div>}
    {call?.ttftMs != null && <div><dt>{t('首字延迟')}</dt><dd>{elapsed(call.ttftMs)}</dd></div>}
    <div><dt>{call ? t('费用') : t('会话费用')}</dt><dd>{reported ? currency.format(usage.cost) : model === 'studio/northstar' ? t('本地流程') : t('未报告')}</dd></div>
  </dl>;
}

function CurrentSelection({ selection }: { selection: Selection }) {
  const fields = [
    [t('项目'), selection.projectId], [t('修订'), selection.revision], [t('页面'), selection.viewId], [t('组件'), selection.componentId],
    [t('分析'), selection.analysisId], [t('发现'), selection.findingId], [t('指标'), selection.metric],
    [t('筛选'), selection.filters], [t('输入'), selection.inputs],
  ];
  return <details className="ctx-selection">
    <summary><Icon name="chevron-right" />{t('当前选区')} <span>{selection.label ?? selection.componentId ?? selection.viewId}</span></summary>
    <dl>{fields.map(([label, value]) => value != null && <div key={String(label)}>
      <dt>{String(label)}</dt><dd>{typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)}</dd>
    </div>)}</dl>
  </details>;
}

function ItemList({ input, output, excluded }: Pick<ModelCallDetail, 'input' | 'output' | 'excluded'>) {
  const [query, setQuery] = useState('');
  const keyword = query.trim().toLowerCase();
  const sections = [
    { name: t('压缩摘要'), items: input.filter(item => item.kind === 'summary') },
    { name: t('输入'), items: input.filter(item => item.kind !== 'summary') },
    { name: t('输出'), items: output },
    { name: t('已排除'), items: excluded },
  ].map(group => ({ ...group, items: group.items.filter(item => Object.hasOwn(categories, item.kind) &&
    (!keyword || `${categories[item.kind]} ${item.label} ${item.content}`.toLowerCase().includes(keyword))) }));
  const matches = sections.reduce((sum, section) => sum + section.items.length, 0);
  return <div className="ctx-items">
    <div className="ctx-search"><Icon name="search" />
      <Input type="search" aria-label={t('搜索上下文')} placeholder={t('搜索标题、消息或工具内容')} value={query} onValueChange={setQuery} />
      <small aria-live="polite">{matches} {t('项')}</small>
    </div>
    {!matches && <p className="ctx-state">{keyword ? t('没有匹配的上下文条目。') : t('暂无上下文条目。')}</p>}
    {sections.map(({ name, items }) => items.length > 0 && <section key={name}>
      <div className="ctx-line"><h3>{name} · {items.length}</h3><small>{t('估算')} {count.format(items.reduce((sum, item) => sum + item.tokens, 0))} tokens</small></div>
      {items.map((item, index) => <details className="ctx-entry" key={`${item.entryId}:${index}:${item.kind}:${Boolean(keyword)}`}
        open={Boolean(keyword) || name === t('压缩摘要')}>
        <summary>
          <Icon name="chevron-right" /><i data-kind={item.kind} />
          <span className="ctx-item-label">{categories[item.kind]}</span>
          <span className="ctx-preview">{item.label && item.label !== categories[item.kind] ? item.label : item.content}</span>
          {item.reason && <small>{exclusions[item.reason]}</small>}
          <small>≈{count.format(item.tokens)}</small>
        </summary>
        <pre>{item.content || t('正文未保留')}</pre>
        {item.truncated && <small>{t('仅保留部分内容')}</small>}
      </details>)}
    </section>)}
  </div>;
}

function useContextData<T>(path: string | undefined, refresh: string) {
  const [response, setResponse] = useState<{ path: string; data?: T; error?: boolean }>();
  useEffect(() => {
    if (!path) return;
    let current = true;
    void request<T>(path).then(data => {
      if (current) setResponse({ path, data });
    }, () => {
      if (current) setResponse({ path, error: true });
    });
    return () => { current = false; };
  }, [path, refresh]);
  return response?.path === path ? response : undefined;
}

function Timeline({ calls, selected, select }: {
  calls: ModelCallSummary[]; selected?: string; select(id?: string): void;
}) {
  return <nav className="ctx-timeline" aria-label={t('上下文调用记录')}>
    <Button type="button" size="sm" variant="ghost" aria-current={!selected} onClick={() => select()}>
      <span className="ctx-line"><Icon name="history" />{t('当前上下文')}</span><small>{calls.length} {t('次调用')}</small>
    </Button>
    {calls.map((call, index) => <Button type="button" key={call.id} size="sm" variant="ghost" aria-current={selected === call.id}
      title={`${call.model} · ${new Date(call.startedAt).toLocaleString(locale)}`} onClick={() => select(call.id)}>
      <span className="ctx-line"><span>{call.kind === 'generation' ? t('调用') : t('压缩')} {calls.length - index}</span>
        <small data-status={call.status}>{statuses[call.status]}</small></span>
      <span className="ctx-line"><small>{clock.format(call.startedAt)}</small>
        <small>{call.usage ? count.format(promptTokens(call.usage)) : `≈${count.format(call.estimate.inputTokens)}`} tokens</small></span>
    </Button>)}
  </nav>;
}

interface InspectorProps {
  sessionId: string;
  initialCall?: string;
  snapshot?: ChatSnapshot;
  selection?: Selection | null;
  close(): void;
}

export function ContextInspector(props: InspectorProps) {
  const returnTo = () => {
    const trigger = document.querySelector<HTMLElement>('[data-context-meter]');
    return trigger?.getClientRects().length ? trigger : document.querySelector<HTMLElement>('.assistant-toggle');
  };
  return createPortal(<Dialog open onOpenChange={open => { if (!open) props.close(); }}>
    <DialogContent initialFocus="content" finalFocus={returnTo} className="ctx-dialog">
      <InspectorBody key={props.sessionId} {...props} />
    </DialogContent>
  </Dialog>, document.body);
}

function InspectorBody({ sessionId, snapshot, selection, initialCall }: InspectorProps) {
  const [selected, setSelected] = useState(initialCall);
  const [attempt, setAttempt] = useState(0);
  const base = `/api/assistant/sessions/${encodeURIComponent(sessionId)}`;
  const refresh = [attempt, snapshot?.context?.latestCallId, snapshot?.messages.at(-1)?.id, snapshot?.busy, snapshot?.compacting].join(':');
  const session = useContextData<SessionContext>(sessionId ? `${base}/context` : undefined, refresh);
  const calls = session?.data?.modelCalls ?? [];
  const call = calls.find(item => item.id === selected);
  const detail = useContextData<ModelCallDetail>(call?.detailsAvailable ? `${base}/model-calls/${encodeURIComponent(call.id)}` : undefined,
    `${attempt}:${call?.status}`);
  const summary = detail?.data?.summary ?? call;
  const meter = summary ? windowFor(summary) : session?.data?.context ?? snapshot?.context;
  const model = meter?.model ?? snapshot?.model;
  const entries = call ? detail?.data?.input ?? [] : session?.data?.entries ?? [];
  const excluded = call ? detail?.data?.excluded ?? [] : session?.data?.excluded ?? [];
  const failed = session?.error || detail?.error;
  const loading = sessionId && (!session || (call?.detailsAvailable && !detail));
  const retry = () => setAttempt(previous => previous + 1);
  return <>
    <div className="ctx-heading">
      <DialogTitle>{t('上下文检查器')}</DialogTitle>
      <DialogDescription>{model === 'studio/northstar' ? t('北辰 · 本地流程') : model || t('数据助手')}</DialogDescription>
      {sessionId && <Button type="button" size="icon-sm" variant="ghost" aria-label={t('刷新上下文')} title={t('刷新上下文')} onClick={retry}>
        <Icon name="rotate-ccw" />
      </Button>}
    </div>
    <div className="ctx-layout">
      <Timeline calls={calls} selected={call?.id} select={setSelected} />
      <div key={call?.id ?? 'current'} className="ctx-body">
        {summary && <div className="ctx-line ctx-time">
          <h3>{summary.kind === 'compaction' ? t('压缩上下文') : t('模型调用')} · {statuses[summary.status]}</h3>
          <small>{new Date(summary.startedAt).toLocaleString(locale)}</small>
        </div>}
        {meter && <Composition meter={meter} items={entries} call={summary} />}
        {session?.data && <Usage usage={summary ? summary.usage : session.data.usage} call={summary} model={model ?? ''} />}
        {!call && selection && <CurrentSelection selection={selection} />}
        {failed ? <div role="alert" className="ctx-state">{t('上下文读取失败。')}
          <Button type="button" variant="link" size="sm" onClick={retry}>{t('重试')}</Button>
        </div> : loading ? <p className="ctx-state" role="status">{t('正在读取上下文…')}</p>
          : call && !call.detailsAvailable ? <p className="ctx-state">{t('本次调用仅保留用量和时间记录。')}</p>
          : !sessionId || (!call && !calls.length && !entries.length && !excluded.length) ? <p className="ctx-state">{t('这段会话还没有调用记录。')}</p>
          : <ItemList input={entries} excluded={excluded} output={call ? detail?.data?.output ?? [] : []} />}
      </div>
    </div>
  </>;
}
