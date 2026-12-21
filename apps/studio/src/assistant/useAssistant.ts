import { t } from '@data-governor/ui/locale';
import { useEffect, useRef, useState } from 'react';
import { request } from '@/api';
import type {
  AssistantResult, ChatMessage, ChatSnapshot, ModelOption, SessionInfo,
} from '../../../studio-server/src/assistant/types';

const base = '/api/assistant/sessions';
type SessionList = { sessions: SessionInfo[]; models: ModelOption[]; tools: string[] };

export function useAssistant(workspacePath: string, projectId?: string, onResult?: (value: AssistantResult) => void) {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [tools, setTools] = useState<string[]>([]);
  const [current, setCurrent] = useState('');
  const [snapshot, setSnapshot] = useState<ChatSnapshot>();
  const [disconnected, setDisconnected] = useState(false);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const handler = useRef(onResult);
  const seen = useRef(new Map<string, number>());
  const storageKey = `studio.chat.${JSON.stringify([workspacePath, projectId])}`;
  useEffect(() => { handler.current = onResult; }, [onResult]);

  function select(id: string) {
    setError('');
    setDisconnected(false);
    setSnapshot(undefined);
    setCurrent(id);
    localStorage.setItem(storageKey, id);
  }

  useEffect(() => {
    let disposed = false;
    request<SessionList>(base, { workspacePath, projectId }).then(list => {
      if (disposed) return;
      setSessions(list.sessions);
      setModels(list.models);
      setTools(list.tools);
      const last = list.sessions.find(item => item.id === localStorage.getItem(storageKey));
      setCurrent(last?.id ?? list.sessions[0]?.id ?? '');
      setReady(true);
    }).catch(reason => { if (!disposed) setError(reason.message); });
    return () => { disposed = true; };
  }, [workspacePath, projectId, storageKey, attempt]);

  useEffect(() => {
    if (!current) return;
    const source = new EventSource(`${base}/${current}/events`);
    function update(event: MessageEvent<string>) {
      const next: ChatSnapshot = JSON.parse(event.data);
      setDisconnected(false);
      const previous = seen.current.get(current);
      const latest = next.messages.at(-1)?.id;
      if (latest) seen.current.set(current, latest);
      if (previous !== undefined) {
        for (const message of next.messages) {
          if (message.id > previous && message.result) handler.current?.(message.result);
        }
      }
      setSnapshot(prior => {
        if (event.type === 'snapshot' || !prior) return next;
        return { ...next, before: prior.before, messages: prior.messages.concat(next.messages) };
      });
    }
    source.addEventListener('snapshot', update);
    source.addEventListener('delta', update);
    source.onerror = () => setDisconnected(true);
    return () => source.close();
  }, [current, attempt]);

  async function run(work: () => Promise<void>) {
    setWorking(true);
    setError('');
    try { await work(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : t('请求失败')); }
    finally { setWorking(false); }
  }

  async function create() {
    const session = await request<SessionInfo>(`${base}/create`, { workspacePath, projectId });
    seen.current.set(session.id, 0);
    setSessions(items => [session, ...items]);
    select(session.id);
    return session.id;
  }

  async function action(name: string, body: unknown = {}) {
    const id = current || await create();
    await request(`${base}/${id}/${name}`, body);
    if (name === 'delete') {
      const remaining = sessions.filter(item => item.id !== current);
      setSessions(remaining);
      select(remaining[0]?.id ?? '');
    }
    if (name === 'message') {
      const { question } = body as { question: string };
      setSessions(items => items.map(item => item.id === id && item.title === '新会话'
        ? { ...item, title: question.slice(0, 42) } : item));
    }
  }

  async function earlier() {
    const history = await request<{ messages: ChatMessage[]; before?: number }>(`${base}/${current}/history?before=${snapshot?.before}`);
    setSnapshot(state => state && { ...state, before: history.before, messages: history.messages.concat(state.messages) });
  }

  return {
    sessions, models, tools, current, snapshot, disconnected, error, working, ready,
    run, select, create, action, earlier, retry: () => { setError(''); setAttempt(value => value + 1); },
  };
}
