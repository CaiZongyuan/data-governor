import type { AgentState, ConversationView, EntryRecord, LiveState, UsageState } from '@earendil-works/pi-durable';
import { localModel, textOf } from './models.ts';
import type { AssistantResult, ChatMessage, ChatSnapshot } from './types.ts';
import type { ContextMonitor } from './context.ts';
import { inputMetadata, skills } from './tools.ts';
import { z } from 'zod';

const userMessage = inputMetadata.extend({ attachments: z.array(z.string()).optional() });

export function transcript(entries: readonly EntryRecord[], monitor?: ContextMonitor, after = 0): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const args = new Map<string, unknown>();
  for (const entry of entries) {
    const id = entry.id;
    if (entry.kind === 'studio.input') {
      if (id <= after) continue;
      const data = userMessage.parse(entry.data);
      messages.push({ id, role: 'user', text: data.question, selection: data.selection, attachments: data.attachments });
      continue;
    }
    for (const message of entry.model ?? []) {
      if (message.role === 'assistant') {
        // A streamed tool result can arrive after the call's entry was already sent.
        for (const block of message.content) {
          if (block.type === 'toolCall') args.set(block.id, block.arguments);
        }
        if (id <= after) continue;
        const text = textOf(message.content);
        if (text) messages.push({ id, role: 'assistant', text, modelCallId: monitor?.callId(message) });
      } else if (id > after && message.role === 'toolResult') {
        const details = message.details as { result?: AssistantResult; approved?: unknown } | undefined;
        messages.push({
          id, role: 'tool', name: message.toolName, text: textOf(message.content), failed: message.isError,
          arguments: details?.approved ?? args.get(message.toolCallId), result: details?.result,
        });
      } else if (id > after && message.role === 'user' && entry.kind === 'pi.compaction') {
        messages.push({ id, role: 'summary', text: textOf(message.content) });
      }
    }
  }
  return messages;
}

export function snapshot(view: ConversationView, after = 0, monitor?: ContextMonitor): ChatSnapshot {
  const { model, instructions, tools } = view.docs['pi.agent'] as AgentState;
  const live = (view.docs['pi.live'] ?? {}) as LiveState;
  const usage = view.docs['pi.usage'] as UsageState;
  const totals = Object.values(usage?.models ?? {});
  const failure = live.runFailure?.reason;
  return {
    model: model ? `${model.provider}/${model.modelId}` : localModel,
    skill: Object.entries(skills).find(([, text]) => text === instructions)?.[0],
    enabledTools: Array.isArray(tools) ? tools : undefined,
    busy: !!live.run,
    partial: textOf(live.generation?.message?.content ?? []),
    tools: (live.tools ?? []).filter(tool => tool.status !== 'done').map(tool => ({
      id: tool.taskId, name: tool.name, status: tool.status, details: tool.details,
    })),
    tokens: totals.reduce((sum, item) => sum + item.totalTokens, 0),
    cost: totals.reduce((sum, item) => sum + item.cost.total, 0),
    compacting: !!live.compactions?.length,
    failure: failure === 'aborted' ? '已停止' : failure ? `任务结束（${failure}）` : live.compactionFailure ? '上下文压缩失败' : undefined,
    messages: transcript(view.entries, monitor, after),
    before: view.before,
  };
}

export async function chatSnapshot(view: ConversationView, monitor: ContextMonitor, after = 0): Promise<ChatSnapshot> {
  return { ...snapshot(view, after, monitor), context: await monitor.meter(view) };
}
