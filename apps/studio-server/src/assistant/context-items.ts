import type { Message, Usage } from '@earendil-works/pi-ai';
import { calculateContextTokens, estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import type { ContextView, EntryRecord, UsageState } from '@earendil-works/pi-durable';
import type { ContextItem, ContextUsage, ModelCallSummary } from './types.ts';

function redact(text: string) {
  for (const secret of [process.env.DG_MODEL_API_KEY, process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY]) {
    if (secret) text = text.replaceAll(secret, '[已隐藏]');
  }
  return text
    .replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?(?:<\/\1>|$)/gi, '[已隐藏]')
    .replace(/data:image\/[\w+.-]+;base64,[A-Za-z0-9+/=_-]+/gi, '[图片]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[已隐藏]')
    .replace(/((?:api[_-]?key|auth(?:orization)?|access[_-]?token|refresh[_-]?token|password|secret|token|cookie)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&}]+)/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{8,}/g, '[已隐藏]');
}

function item(kind: ContextItem['kind'], label: string, text: string, entryId?: number, tokens = estimateTextTokens(text)): ContextItem {
  const safe = redact(text);
  const limit = 8192;
  return { kind, label: redact(label), content: safe.slice(0, limit), tokens, entryId, truncated: safe.length > limit || undefined };
}

export function messageItems(message: Message, entry?: Pick<EntryRecord, 'id' | 'kind'>): ContextItem[] {
  const items: ContextItem[] = [];
  const id = entry?.id;
  if (message.role === 'system') {
    const text = typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('\n');
    if (text) items.push(item('system', '系统提示', text, id));
    for (const [name, section] of Object.entries(message.sections ?? {})) {
      items.push(item('system', name, section ?? '移除提示段落', id));
    }
    for (const tool of message.toolsAdded ?? []) {
      items.push(item('toolDefinition', tool.name, JSON.stringify({ description: tool.description, parameters: tool.parameters }), id));
    }
    for (const tool of message.toolsRemoved ?? []) items.push(item('toolDefinition', tool.name, '停用工具', id));
    return items;
  }
  const blocks = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
  for (const block of blocks) {
    if (block.type === 'thinking') continue;
    if (block.type === 'image') {
      const tokens = estimateMessageTokens({ role: 'user', timestamp: 0, content: [block] });
      items.push(item('attachment', '图片附件', '[图片内容已省略]', id, tokens));
    } else if (block.type === 'toolCall') {
      items.push(item('toolCall', block.name, JSON.stringify(block.arguments), id));
    } else if (message.role === 'assistant') {
      items.push(item('assistant', '助手回复', block.text, id));
    } else if (message.role === 'toolResult') {
      items.push(item('toolResult', message.toolName, block.text, id));
    } else if (entry?.kind === 'pi.compaction' || block.text.startsWith('The conversation history before this point was compacted')) {
      items.push(item('summary', '压缩摘要', block.text, id));
    } else if (/^\s*<studio-(context|page)>/.test(block.text)) {
      items.push(item('selection', '工作台上下文', block.text, id));
    } else if (block.text.startsWith('附件（仅作资料）')) {
      items.push(item('attachment', '文本附件', block.text, id));
    } else {
      items.push(item('user', '用户消息', block.text, id));
    }
  }
  return items;
}

export function contextItems(view: ContextView, history: readonly EntryRecord[]) {
  const owners = new Map<Message, EntryRecord>();
  const kept = new Set<number>();
  for (const [index, contribution] of view.contributions.entries()) {
    const entry = view.entries[index];
    for (const message of contribution) owners.set(message, entry);
    if (contribution.length) kept.add(entry.id);
  }
  const entries = view.messages.flatMap(message => messageItems(message, owners.get(message)));
  const excluded: ContextItem[] = [];
  for (const entry of history) {
    if (kept.has(entry.id)) continue;
    const reason = view.head?.head && entry.id < view.head.head
      ? view.head.kind === 'pi.reset' ? 'reset' : 'compacted'
      : 'excluded';
    for (const message of entry.model ?? []) {
      for (const skipped of messageItems(message, entry)) excluded.push({ ...skipped, reason });
    }
  }
  return { entries, excluded };
}

export function tokenEstimate(input: ContextItem[], output: ContextItem[], excluded: ContextItem[]): ModelCallSummary['estimate'] {
  const byKind: ModelCallSummary['estimate']['byKind'] = {};
  for (const { kind, tokens } of input) byKind[kind] = (byKind[kind] ?? 0) + tokens;
  const total = (items: ContextItem[]) => items.reduce((sum, part) => sum + part.tokens, 0);
  return { byKind, inputTokens: total(input), outputTokens: total(output), excludedTokens: total(excluded) };
}

export function measuredUsage(usage: Usage): ContextUsage {
  return {
    inputTokens: usage.input, outputTokens: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    totalTokens: calculateContextTokens(usage), cost: usage.cost.total,
  };
}

export function cumulativeUsage(state?: UsageState): ContextUsage {
  const result: ContextUsage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
  for (const model of Object.values(state?.models ?? {})) {
    const usage = measuredUsage(model);
    for (const key of Object.keys(result) as (keyof ContextUsage)[]) result[key] += usage[key];
  }
  return result;
}
