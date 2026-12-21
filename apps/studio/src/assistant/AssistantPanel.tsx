import { t } from '@data-governor/ui/locale';
import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icons';
import type { Project, ProjectView } from '@data-governor/protocol/project';
import { ContextInspector, ContextMeter } from './ContextInspector';
import { usePageBridge, type PageController } from './pageBridge';
import type { AssistantResult, ChatMessage, Selection } from '../../../studio-server/src/assistant/types';
import { useAssistant } from './useAssistant';
import './assistant.css';

export interface AssistantPanelProps {
  workspacePath: string;
  projectId?: string;
  controller: PageController;
  project?: Project;
  view?: ProjectView;
  clearSelection(): void;
  retail?: boolean;
  lab?: boolean;
  selection?: Selection | null;
  preset?: { id: string; text: string };
  onResult?: (result: AssistantResult) => void;
  collapsed: boolean;
  onCollapse(): void;
}

const toolLabels: Record<string, string> = {
  investigate: t('计算对账结果'), read_skill: t('读取分析步骤'), catalog_list: t('读取目录'), dataset_inspect: t('检查数据版本'),
  query_sql: t('运行查询'), learn_status: t('读取练习'), learn_practice: t('准备练习草稿'), learn_feedback: t('写入练习反馈'),
  project_edit: t('修改视图草稿'), project_publish: t('发布项目'),
  project_read: t('读取项目结构'), record_finding: t('保存分析发现'), compose_view: t('组合页面草稿'),
  ui_read_view: t('读取当前页面'), ui_open_view: t('切换页面与定位组件'), ui_filter: t('联动筛选'), ui_evidence: t('展开计算依据'),
  ui_restock: t('模拟并优化补货'),
  summarize_result: t('汇总选中数据'), project_check: t('复核项目'), automation_history: t('读取自动化记录'),
};

const toolGroups = [
  { title: t('前端 · 页面操作'), names: ['ui_read_view', 'ui_open_view', 'ui_filter', 'ui_evidence', 'ui_restock'] },
  { title: t('后端 · 查询与复核'), names: ['catalog_list', 'dataset_inspect', 'query_sql', 'project_read', 'summarize_result', 'project_check', 'automation_history', 'read_skill', 'learn_status'] },
  { title: t('后端 · 生成草稿'), names: ['investigate', 'record_finding', 'compose_view'] },
  { title: t('执行前确认'), names: ['project_edit', 'project_publish', 'learn_practice', 'learn_feedback'] },
];

function ReviewDetails({ details }: { details: unknown }) {
  const review = details as { title?: string; args?: { instruction?: string; expectedRevision?: number; chapter?: number } } | undefined;
  const args = review?.args;
  return <>
    {args?.chapter && <p>{t('第')} {args.chapter} {t('章 ·')} {review?.title}</p>}
    {args?.expectedRevision && <p>{t('当前项目 · r')}{args.expectedRevision}</p>}
    {args?.instruction && <p>{args.instruction}</p>}
    <details className="chat-tool" open={!args}><summary>{t('核对操作参数与输入')}</summary>
      <pre>{JSON.stringify(details, null, 2)}</pre>
    </details>
  </>;
}

function suggestions(retail: boolean, selection?: Selection | null, view?: ProjectView) {
  if (view?.title === '跨月退款明细' || view?.title === 'Cross-month refunds') return [t('只看4月2日并汇总'), t('清除筛选'), t('展开计算依据')];
  if (view?.blocks.some(item => item.dimension === 'store_id')) return [t('只看门店2并汇总'), t('清除筛选'), t('展开计算依据')];
  if (retail && selection?.componentId) return [t('只算到三月底呢？'), t('查看对应的退款明细'), t('按门店分组')];
  if (retail) return [t('销售说三月卖了 1,280 万，财务为什么只有 1,156 万？'), t('查看工作区数据目录')];
  if (selection?.componentId) return [t('查看选中结果的计算依据'), t('将这个组件调整为全宽')];
  return [t('查看工作区数据目录'), t('查看项目的分析结果')];
}

function Message({ message, onResult, inspect }: { message: ChatMessage; onResult?: AssistantPanelProps['onResult']; inspect(id: string): void }) {
  if (message.role === 'user') return <div className="chat-question">
    {message.selection && <small>{message.selection.label ?? message.selection.componentId ?? message.selection.viewId}</small>}
    {message.text}
    {message.attachments?.map((file, index) => <small key={index}>{file}</small>)}
  </div>;
  if (message.role === 'assistant') return <div className="chat-answer"><Markdown skipHtml
    components={{ img: () => null, a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a> }}
  >{message.text}</Markdown>
    {message.modelCallId && <Button size="xs" variant="link" className="chat-inspect" onClick={() => inspect(message.modelCallId!)}>
      <Icon name="history" />{t('查看本次上下文')}
    </Button>}
  </div>;
  const name = message.name ?? '';
  return <details className="chat-tool chat-step" data-failed={message.failed || undefined}>
    <summary><Icon name={message.failed ? 'x' : 'check'} />
      {message.role === 'summary' ? t('上下文摘要') : toolLabels[name] ?? name}{message.failed && ` ${t('· 失败')}`}
      {name && <span>{name.startsWith('ui_') ? t('前端') : t('后端')}</span>}
    </summary>
    {name && <code>{name}</code>}
    {message.arguments != null && <pre>{JSON.stringify(message.arguments, null, 2)}</pre>}
    <pre>{message.text}</pre>
    {message.result && onResult && <Button variant="link" size="xs" onClick={() => onResult(message.result!)}>{t('查看结果')}</Button>}
  </details>;
}

async function encode(file: File) {
  const mime = file.type.startsWith('image/') ? file.type : 'text/plain';
  const size = mime === 'text/plain' ? 32768 : 1048576;
  if (file.size > size) throw new Error(t('{0} 超出 {1} KiB 限制', file.name, size / 1024));
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
  return { name: file.name, mime, data };
}

export function AssistantPanel(props: AssistantPanelProps) {
  return <Conversation key={JSON.stringify([props.workspacePath, props.projectId])} {...props} />;
}

function Conversation({ workspacePath, projectId, project, view, controller, clearSelection, retail, lab, selection, onResult, preset, collapsed, onCollapse }: AssistantPanelProps) {
  const chat = useAssistant(workspacePath, projectId, onResult);
  const { snapshot, current, run, action, working } = chat;
  const bridge = usePageBridge(current, snapshot, controller);
  const [inspector, setInspector] = useState<string | boolean>(false);
  const draftKey = `studio.question.${JSON.stringify([workspacePath, projectId, current])}`;
  const [question, setQuestion] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [history, setHistory] = useState(false);
  const [settings, setSettings] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const connecting = !chat.ready || !!(current && !snapshot) || chat.disconnected;
  const disabled = connecting || working;
  const locked = disabled || snapshot?.busy || snapshot?.compacting;
  const model = chat.models.find(item => item.id === (snapshot?.model ?? 'studio/northstar'));
  const messages = snapshot?.messages ?? [];
  const enabled = snapshot?.enabledTools ?? chat.tools;
  const presetText = preset?.text;
  const active = lab ? { id: 'restock-lab', title: t('补货决策实验室') } : view;
  const page = project && active && { clientId: bridge.clientId, projectId: project.id, revision: project.revision, viewId: active.id, title: active.title };
  const quickActions = lab && project ? [t('为什么推荐这个补货量？'), t('需求增长 20% 会怎样？'), t('预算降到 15000 元，再算一次')] : suggestions(retail ?? !projectId, selection, view);
  const shortcuts = [
    ['/context', t('上下文检查器')], ['/tools', t('技能与工具')],
    ...(page ? [['/view', t('读取当前页面')], ['/verify', t('复核项目')], ['/runs', t('查看自动化记录')], ['/evidence', t('展开计算依据')],
      ...quickActions.map((text, index) => [`/ask${index + 1}`, text])] : []),
  ].filter(([key]) => question.startsWith('/') && key.startsWith(question.trim()));
  useEffect(() => {
    if (chat.ready) setQuestion(sessionStorage.getItem(draftKey) ?? '');
  }, [draftKey, chat.ready]);
  function draft(text: string) {
    setQuestion(text);
    if (text) sessionStorage.setItem(draftKey, text);
    else sessionStorage.removeItem(draftKey);
  }

  useEffect(() => {
    if (!presetText || !chat.ready) return;
    draft(presetText);
    composer.current?.focus();
  }, [preset?.id, presetText, chat.ready]);
  useEffect(() => { follow.current = true; }, [current]);
  useEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [snapshot, collapsed]);

  function send() {
    const shortcut = shortcuts.find(([key]) => key === question.trim());
    if (shortcut?.[0] === '/context') { setInspector(true); draft(''); return; }
    if (shortcut?.[0] === '/tools') { setSettings(true); setHistory(false); draft(''); return; }
    if (locked || !question.trim()) return;
    void run(async () => {
      if (files.length > 4) throw new Error(t('每次最多添加 4 个附件'));
      const attachments = await Promise.all(files.map(encode));
      follow.current = true;
      await action('message', { requestId: crypto.randomUUID(), question: shortcut?.[1] ?? question.trim(), attachments, selection: selection ?? undefined, page });
      setFiles([]);
      draft('');
    });
  }

  function prompt(text: string) {
    draft(text);
    composer.current?.focus();
  }

  return <aside aria-label={t('数据助手')} hidden={collapsed} className="studio-chat">
    <header>
      <h2>{t('数据助手')}</h2>
      <Button variant="ghost" size="icon-sm" aria-label={t('技能与工具')} title={t('技能与工具')} aria-expanded={settings}
        onClick={() => { setSettings(!settings); setHistory(false); }}><Icon name="workflow" /></Button>
      <Button variant="ghost" size="icon-sm" aria-label={t('会话记录')} title={t('会话记录')} aria-expanded={history}
        onClick={() => { setHistory(!history); setSettings(false); }}><Icon name="history" /></Button>
      <Button variant="ghost" size="icon-sm" aria-label={t('新会话')} title={t('新会话')} disabled={working || !chat.ready}
        onClick={() => void run(async () => { await chat.create(); setHistory(false); setQuestion(''); setFiles([]); })}><Icon name="plus" /></Button>
      <Button variant="ghost" size="icon-sm" aria-label={t('收起助手')} title={t('收起助手')} onClick={onCollapse}><Icon name="chevron-right" /></Button>
    </header>
    {settings && <section className="chat-history chat-settings" aria-label={t('技能与工具')}>
      <label>{t('会话技能')}
        <select disabled={locked} value={snapshot?.skill ?? ''}
          onChange={event => void run(() => action('configure', { skill: event.target.value || null }))}>
          <option value="">{t('自动选择')}</option><option value="northstar">{t('北辰对账')}</option>
          <option value="catalog">{t('数据探索')}</option><option value="lesson">{t('章节练习')}</option>
        </select>
      </label>
      {toolGroups.map(group => {
        const names = group.names.filter(name => chat.tools.includes(name));
        return names.length > 0 && <fieldset key={group.title} disabled={locked}>
          <legend>{group.title} · {names.filter(name => enabled.includes(name)).length}/{names.length}</legend>
          {names.map(name => <label key={name} title={name}>
            <input type="checkbox" checked={enabled.includes(name)} onChange={event => {
              const tools = event.target.checked ? [...enabled, name] : enabled.filter(tool => tool !== name);
              void run(() => action('configure', { tools }));
            }} />{toolLabels[name] ?? name}
          </label>)}
        </fieldset>;
      })}
    </section>}
    {history && <section className="chat-history" aria-label={t('会话记录')}>
      {chat.sessions.length === 0 && <p className="muted">{t('暂无会话')}</p>}
      {chat.sessions.map(item => <button key={item.id} type="button" disabled={working} aria-current={item.id === current}
        onClick={() => {
          if (item.id !== current) { chat.select(item.id); setQuestion(''); setFiles([]); }
          setHistory(false);
        }}>{item.title}</button>)}
      {current && <div className="chat-controls">
        <Button size="xs" variant="ghost" disabled={locked || model?.id === 'studio/northstar' || !messages.length}
          onClick={() => void run(() => action('compact'))}>{t('压缩上下文')}</Button>
        <Button size="xs" variant="destructive" disabled={locked} onClick={() => {
          if (window.confirm(t('删除当前会话及其附件？项目中的分析和证据将保留。'))) void run(async () => {
            await action('delete');
            sessionStorage.removeItem(draftKey);
          });
        }}>{t('删除会话')}</Button>
      </div>}
    </section>}
    <div className="chat-log" ref={log} role="log" aria-label={t('对话')} onScroll={event => {
      const target = event.currentTarget;
      follow.current = target.scrollHeight - target.scrollTop - target.clientHeight < 60;
    }}>
      {snapshot?.before && <Button variant="link" size="xs" disabled={working} onClick={() => void run(chat.earlier)}>{t('查看更早的消息')}</Button>}
      {!messages.length && chat.ready && (!current || snapshot) && <div className="chat-starters">
        {quickActions.map(text =>
          <button key={text} type="button" onClick={() => prompt(text)}>{text}<Icon name="arrow-up-right" /></button>)}
      </div>}
      {messages.map(message => <Message key={message.id} message={message} onResult={onResult} inspect={setInspector} />)}
      {snapshot?.partial && <div className="chat-answer">{snapshot.partial}</div>}
      {snapshot?.compacting && <p className="muted">{t('正在压缩上下文…')}</p>}
      {snapshot?.busy && !snapshot.partial && !snapshot.tools.length && <p className="muted">{t('分析中…')}</p>}
      {snapshot?.tools.map((tool, index) => tool.status !== 'sleeping' || tool.name.startsWith('ui_') ? <p key={index} className="muted">{toolLabels[tool.name]}…</p> :
        <div key={tool.id} className="chat-review">
          <strong>{t('待确认 ·')} {toolLabels[tool.name]}</strong>
          <ReviewDetails details={tool.details} />
          <div className="chat-controls">
            <Button size="sm" disabled={disabled} onClick={() => void run(() => action('review', { taskId: tool.id, approved: true }))}>{t('确认执行')}</Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => void run(() => action('review', { taskId: tool.id, approved: false }))}>{t('拒绝')}</Button>
          </div>
        </div>)}
      {snapshot?.failure && <p role="status" className="muted">{snapshot.failure}</p>}
    </div>
    {bridge.failure && <div className="chat-alert" role="alert">{bridge.failure}<Button variant="link" size="xs" onClick={bridge.retry}>{t('重试')}</Button></div>}
    {(chat.error || chat.disconnected) && <div className="chat-alert" role="alert">{chat.error || t('连接中断，正在重连…')}
      <Button size="xs" variant="link" onClick={chat.retry}>{t('重试')}</Button></div>}
    <footer>
      {!!shortcuts.length && <div className="chat-shortcuts" aria-label={t('快捷指令')}>{shortcuts.map(([key, label]) =>
        <button type="button" key={key} onClick={() => {
          if (key === '/context') { draft(''); setInspector(true); }
          else if (key === '/tools') { draft(''); setHistory(false); setSettings(true); }
          else prompt(label);
        }}><code>{key}</code>{label}</button>)}</div>}
      {selection && <div className="chat-selection"><details className="chat-tool"><summary>{t('选中 ·')} {selection.label ?? selection.componentId ?? selection.viewId ?? t('项目')}</summary>
        <pre>{JSON.stringify(selection, null, 2)}</pre></details>
        <Button size="icon-sm" variant="ghost" aria-label={t('清除选区')} title={t('清除选区')} onClick={clearSelection}><Icon name="x" /></Button>
      </div>}
      <div className="chat-composer">
        {files.map((file, index) => <button key={index} type="button" aria-label={t('移除 {0}', file.name)}
          onClick={() => setFiles(items => items.filter((_, position) => index !== position))}>{file.name} <Icon name="x" /></button>)}
        <textarea ref={composer} rows={3} value={question} disabled={disabled} maxLength={16000} aria-label={t('向助手提问')}
          placeholder={connecting ? t('正在连接助手…') : selection ? t('追问选中的数据…') : t('提出问题或描述分析任务…')} onChange={event => draft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && shortcuts.length) draft('');
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
          }} />
        <div className="chat-controls">
          <Button variant="ghost" size="icon-sm" title={t('快捷指令')} aria-label={t('快捷指令')} disabled={locked || !!question && !shortcuts.length}
            onClick={() => prompt(shortcuts.length ? '' : '/')}>/</Button>
          <input ref={upload} hidden type="file" multiple accept={`.txt,.csv,.md,.json,.sql${model?.images ? ',.png,.jpg,.jpeg,.webp' : ''}`}
            onChange={event => { const selected = Array.from(event.target.files ?? []); setFiles(items => [...items, ...selected]); event.target.value = ''; }} />
          <Button variant="ghost" size="icon-sm" aria-label={t('添加附件')} title={t('添加附件')} disabled={locked || files.length >= 4}
            onClick={() => upload.current?.click()}><Icon name="folder-open" /></Button>
          <select aria-label={t('选择模型')} disabled={locked} value={model?.id ?? ''} title={model?.id === 'studio/northstar' ? t('北辰 · 本地流程') : model?.name}
            onChange={event => void run(() => action('configure', { model: event.target.value }))}>
            {!model && <option value="">{t('请选择模型')}</option>}
            {chat.models.map(item => <option key={item.id} value={item.id}>{item.id === 'studio/northstar' ? t('北辰 · 本地流程') : item.name}</option>)}
          </select>
          <ContextMeter snapshot={snapshot} open={() => setInspector(true)} />
          {snapshot?.busy ? <Button variant="outline" size="sm" disabled={working} onClick={() => void run(() => action('cancel'))}>{t('停止')}</Button> :
            <Button size="icon-sm" aria-label={t('发送')} title={t('发送')} disabled={locked || !question.trim() || !model} onClick={send}><Icon name="arrow-right" /></Button>}
        </div>
      </div>
    </footer>
    {inspector && <ContextInspector sessionId={current} snapshot={snapshot} selection={selection}
      initialCall={typeof inspector === 'string' ? inspector : undefined} close={() => setInspector(false)} />}
  </aside>;
}
