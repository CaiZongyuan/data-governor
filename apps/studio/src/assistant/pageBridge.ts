import { locale, t } from '@data-governor/ui/locale';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { isChart, type Project, type ProjectView, type ViewBlock } from '@data-governor/protocol/project';
import { componentCatalog, type Selection, type ViewCommand } from '@data-governor/view-sdk';
import type { PageCommand } from '../../../studio-server/src/assistant/page-tools';
import type { ChatSnapshot } from '../../../studio-server/src/assistant/types';
import { request, StudioError } from '@/api';

type Reply = { ok: boolean; message: string; rows?: number };
export type PageController = RefObject<((command: PageCommand) => Promise<Reply>) | null>;

function tabId() {
  const key = 'studio.page.client';
  const id = sessionStorage.getItem(key) ?? crypto.randomUUID();
  sessionStorage.setItem(key, id);
  return id;
}

function describe(project: Project, view: ProjectView, selection?: Selection) {
  const names = project.views.map(page => `${page.title} (${page.id})`);
  const details = view.blocks.map(block => {
    const finding = project.analyses.flatMap(analysis => analysis.findings).find(item => item.id === block.findingId);
    const columns = finding?.result.columns.slice(0, 12).map(item => item.name);
    const filter = block.filter ? ` · ${block.filter.field}=${block.filter.value}` : '';
    return `- ${block.title} · ${componentCatalog[block.type]} (${block.id})${filter}${columns ? ` · ${columns.join(', ')}` : ''}`;
  });
  return [
    t('{0} r{1} · 当前页「{2}」', project.name, project.revision, view.title),
    selection && t('选中「{0}」{1}', selection.label, selection.filters?.map(filter => ` · ${filter.field}=${filter.value}`).join('') ?? ''),
    ...details, t('可用页面：{0}', names.join('、')),
  ].filter(Boolean).join('\n').slice(0, 15900);
}

function identify<T extends { id: string; title: string }>(items: T[], name: string) {
  const exact = items.find(item => item.id === name);
  if (exact) return exact;
  const matches = items.filter(item => item.title === name);
  if (matches.length > 1) throw new Error(t('有多个「{0}」，请按 ID 指定。', name));
  return matches[0];
}

function targetBlock(command: PageCommand, view: ProjectView, selection?: Selection): ViewBlock | undefined {
  const explicit = command.component && identify(view.blocks, command.component);
  if (command.component && !explicit) throw new Error(t('目标组件已不存在，请重新读取页面。'));
  const selected = explicit || view.blocks.find(block => block.id === selection?.componentId);
  if (command.operation === 'ui_evidence') {
    return view.blocks.find(block => block.type === 'evidence' && (!selected?.findingId || selected.findingId === block.findingId));
  }
  if (command.operation === 'ui_filter' && !explicit) {
    const interactive = view.blocks.filter(block => isChart(block.type) || block.type === 'table');
    return interactive.find(block => block.id === selected?.id) ?? interactive.find(block => block.findingId === selected?.findingId) ??
      interactive.find(block => isChart(block.type)) ?? interactive[0];
  }
  return selected ?? view.blocks[0];
}

interface Pending {
  viewId: string;
  revision: number;
  command: ViewCommand;
  complete(reply: Reply): void;
}

export function useProjectCommands(controller: PageController, project: Project, view: ProjectView | undefined,
  selection: Selection | undefined, blocked: boolean, open: (project: Project, page?: string) => void) {
  const [pending, setPending] = useState<Pending>();
  const onCommand = useCallback((id: string, reply: Reply) => {
    if (pending?.command.id === id) pending.complete(reply);
  }, [pending]);
  useLayoutEffect(() => {
    controller.current = async command => {
      if (command.viewId === 'restock-lab' || command.operation === 'ui_restock') return { ok: false, message: t('请回到决策实验室再试。') };
      if (blocked || !view || pending) return { ok: false, message: t('当前正在编辑、预览或处理项目，请返回项目页面后再试。') };
      if (project.id !== command.projectId || project.revision !== command.revision) {
        return { ok: false, message: t('当前修订已改变，请重新选择。') };
      }
      if (command.operation === 'ui_read_view') return { ok: true, message: describe(project, view, selection) };
      const target = command.targetView ? identify(project.views, command.targetView) : view;
      if (!target) return { ok: false, message: t('未找到目标页面，请核对标题或页面 ID。') };
      const block = targetBlock(command, target, target.id === view.id ? selection : undefined);
      if (!block) return { ok: false, message: t('该页面没有匹配的组件或证据。') };
      const action: ViewCommand = { id: command.requestId, componentId: block.id, evidence: command.operation === 'ui_evidence' };
      if (command.clear) action.filter = null;
      else if (command.field && command.value !== undefined) action.filter = { field: command.field, value: command.value };
      const targetTitle = target.title;
      return new Promise<Reply>(resolve => {
        const timeout = window.setTimeout(() => complete({ ok: false, message: t('页面操作超时，请重新选择。') }), 5000);
        function complete(reply: Reply) {
          window.clearTimeout(timeout);
          setPending(current => current?.command.id === command.requestId ? undefined : current);
          if (!reply.ok) return resolve(reply);
          const rows = reply.rows === undefined ? '' : t('，共 {0} 行', reply.rows);
          if (command.operation === 'ui_filter') return resolve({ ok: true, message: `${command.clear ? t('已清除联动筛选') : t('已更新联动筛选')}${rows}${locale === 'en' ? '.' : '。'}` });
          if (command.operation === 'ui_evidence') return resolve({ ok: true, message: t('已展开「{0}」的计算依据。', targetTitle) });
          resolve({ ok: true, message: command.component ? reply.message : t('已打开「{0}」。', targetTitle) });
        }
        setPending({ viewId: target.id, revision: project.revision, command: action, complete });
        if (target.id !== view.id) open(project, target.id);
      });
    };
    return () => { controller.current = null; };
  }, [controller, project, view, selection, blocked, pending, open]);
  return { command: pending && !blocked && pending.viewId === view?.id && pending.revision === project.revision ? pending.command : undefined, onCommand };
}

export function usePageBridge(session: string, snapshot: ChatSnapshot | undefined, controller: PageController) {
  const [clientId] = useState(tabId);
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const last = useRef<{ id: string; result: Promise<Reply> } | undefined>(undefined);
  const waiting = snapshot?.tools.find(tool => tool.status === 'sleeping' && tool.name.startsWith('ui_'));
  const command = (waiting?.details as { command?: PageCommand } | undefined)?.command;
  const taskId = waiting?.id;
  useEffect(() => {
    setFailure('');
    if (!session || !taskId || !command || command.clientId !== clientId || command.expiresAt <= Date.now()) return;
    const { requestId } = command;
    let disposed = false;
    async function perform(action: PageCommand): Promise<Reply> {
      try {
        if (!controller.current) return { ok: false, message: t('请打开项目页面。') };
        return await controller.current(action);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : t('页面操作失败。') };
      }
    }
    // The same parked call can be present in a snapshot and several SSE updates.
    if (last.current?.id !== requestId) last.current = { id: requestId, result: perform(command) };
    void last.current.result.then(async reply => {
      if (disposed) return;
      await request(`/api/assistant/sessions/${session}/ui_result`, { requestId, clientId, taskId, ok: reply.ok, message: reply.message });
    }).catch(error => {
      if (!disposed && !(error instanceof StudioError && error.status === 409)) setFailure(t('操作结果回传失败'));
    });
    return () => { disposed = true; };
  }, [clientId, controller, session, taskId, command, attempt]);
  return { clientId, failure, retry: () => setAttempt(value => value + 1) };
}
