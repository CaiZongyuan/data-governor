import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  createAssistantMessageEventStream, withClientIdentity, type AssistantMessage, type Models,
} from '@earendil-works/pi-ai';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import {
  defineExtension, GenerationTask, hook, type AgentState, type Conversation, type ConversationView,
  type Cursor, type EntryRecord, type UsageState,
} from '@earendil-works/pi-durable';
import { contextItems, cumulativeUsage, measuredUsage, messageItems, tokenEstimate } from './context-items.ts';
import type { ContextItem, ContextMeter, ModelCallDetail, ModelCallSummary, SessionContext } from './types.ts';

export function initializeContext(index: DatabaseSync) {
  index.exec(`CREATE TABLE IF NOT EXISTS model_calls (
    id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    summary TEXT NOT NULL, detail BLOB, response BLOB, response_time INTEGER
  );
  CREATE INDEX IF NOT EXISTS model_calls_session ON model_calls(session);
  UPDATE model_calls SET summary = json_set(summary, '$.status', 'interrupted')
    WHERE json_extract(summary, '$.status') = 'running'`);
  if (!index.prepare("SELECT 1 FROM pragma_table_info('model_calls') WHERE name = 'response'").get()) {
    index.exec('ALTER TABLE model_calls ADD COLUMN response BLOB');
  }
}

async function history(root: Conversation) {
  const view = await root.context(context);
  if (!view.head && view.contributions.every(messages => messages.length)) return contextItems(view, view.entries);
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries({ order: 'ascending' }, 200, cursor, context);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return contextItems(view, entries);
}

export class ContextMonitor {
  readonly #index: DatabaseSync;
  readonly #id: string;
  readonly models: Models;
  readonly extension = defineExtension({
    name: 'studio.context',
    hooks: [hook(GenerationTask, {
      beforeRequest: async () => {
        if (this.root) this.#pending = await history(this.root);
        return undefined;
      },
    })],
  });
  root?: Conversation;
  #pending?: { entries: ContextItem[]; excluded: ContextItem[] };
  #latest?: string;
  #meter?: { key: string; value: ContextMeter };

  constructor(index: DatabaseSync, id: string, models: Models) {
    this.#index = index;
    this.#id = id;
    this.#latest = index.prepare('SELECT id FROM model_calls WHERE session = ? ORDER BY rowid DESC LIMIT 1').get(id)?.id as string | undefined;
    this.models = withClientIdentity(models, {});
    this.models.streamSimple = (...args) => this.#stream(models, 'generation', args);
    this.models.completeSimple = (...args) => this.#stream(models, 'compaction', args).result();
  }

  #stream(models: Models, kind: ModelCallSummary['kind'], args: Parameters<Models['streamSimple']>) {
    const [model, request, options] = args;
    const pending = kind === 'generation' ? this.#pending : undefined;
    if (kind === 'generation') this.#pending = undefined;
    const input = request.messages.flatMap(message => messageItems(message));
    if (pending) {
      for (const [index, part] of input.entries()) {
        const original = pending.entries[index];
        if (original?.kind === part.kind && original.content === part.content) part.entryId = original.entryId;
      }
    }
    const excluded = pending?.excluded ?? [];
    const summary: ModelCallSummary = {
      id: randomUUID(), model: `${model.provider}/${model.id}`, kind, status: 'running', startedAt: Date.now(),
      contextWindow: model.contextWindow, maxOutputTokens: options?.maxTokens ?? model.maxTokens,
      estimate: tokenEstimate(input, [], excluded), detailsAvailable: true,
    };
    this.#index.prepare('INSERT INTO model_calls (id, session, summary, detail) VALUES (?, ?, ?, ?)')
      .run(summary.id, this.#id, JSON.stringify(summary), deflateRawSync(JSON.stringify({ input, excluded })));
    this.#latest = summary.id;
    const started = performance.now();
    const source = models.streamSimple(...args);
    const stream = createAssistantMessageEventStream();
    const forward = async () => {
      for await (const event of source) {
        if (summary.ttftMs === undefined && (event.type === 'text_delta' || event.type === 'toolcall_delta') && event.delta) {
          summary.ttftMs = Math.round(performance.now() - started);
          this.#index.prepare('UPDATE model_calls SET summary = ? WHERE id = ?').run(JSON.stringify(summary), summary.id);
        }
        if (event.type === 'done' || event.type === 'error') {
          const message = event.type === 'done' ? event.message : event.error;
          this.#finish(summary, started, message);
        }
        stream.push(event);
      }
      const message = await source.result();
      if (summary.status === 'running') this.#finish(summary, started, message);
      stream.end(message);
    };
    void forward().catch(async () => stream.end(await source.result()));
    return stream;
  }

  #finish(summary: ModelCallSummary, started: number, message: AssistantMessage) {
    summary.durationMs = Math.round(performance.now() - started);
    summary.stopReason = message.stopReason;
    summary.status = message.stopReason === 'aborted' ? 'aborted' : message.stopReason === 'error' ? 'failed' : 'completed';
    const usage = measuredUsage(message.usage);
    if (usage.totalTokens > 0) summary.usage = usage;
    const output = messageItems(message);
    summary.estimate.outputTokens = output.reduce((sum, part) => sum + part.tokens, 0);
    this.#index.prepare('UPDATE model_calls SET summary = ?, response = ?, response_time = ? WHERE id = ?')
      .run(JSON.stringify(summary), deflateRawSync(JSON.stringify(output)), message.timestamp, summary.id);
    this.#index.prepare(`UPDATE model_calls SET detail = NULL, response = NULL, summary = json_set(summary, '$.detailsAvailable', json('false'))
      WHERE session = ? AND detail IS NOT NULL AND rowid < (
        SELECT rowid FROM model_calls WHERE session = ? ORDER BY rowid DESC LIMIT 1 OFFSET 99
      )`).run(this.#id, this.#id);
  }

  detail(id: string): ModelCallDetail | undefined {
    const row = this.#index.prepare('SELECT summary, detail, response FROM model_calls WHERE session = ? AND id = ?').get(this.#id, id);
    if (!row?.detail) return;
    const detail = JSON.parse(inflateRawSync(row.detail as Uint8Array).toString('utf8'));
    const output = row.response ? JSON.parse(inflateRawSync(row.response as Uint8Array).toString('utf8')) : detail.output ?? [];
    return { summary: JSON.parse(row.summary as string), ...detail, output };
  }

  callId(message: AssistantMessage): string | undefined {
    const match = this.#index.prepare(`SELECT id FROM model_calls WHERE session = ? AND response_time = ?
      AND json_extract(summary, '$.kind') = 'generation' ORDER BY rowid DESC LIMIT 1`).get(this.#id, message.timestamp);
    return match?.id as string | undefined;
  }

  async meter(view: ConversationView): Promise<ContextMeter> {
    const { model } = view.docs['pi.agent'] as AgentState;
    const name = model ? `${model.provider}/${model.modelId}` : '';
    const key = `${name}:${view.entries.at(-1)?.id}:${this.#latest}`;
    if (key === this.#meter?.key) return this.#meter.value;
    const resolved = model && this.models.getModel(model.provider, model.modelId);
    const active = await this.root!.context(context);
    const estimate = estimateContextTokens(active.messages);
    const limit = resolved?.contextWindow ?? 0;
    const value = {
      model: name, contextWindow: limit, maxOutputTokens: resolved?.maxTokens ?? 0, usedTokens: estimate.tokens,
      availableTokens: Math.max(0, limit - estimate.tokens), latestCallId: this.#latest,
      estimated: estimate.lastUsageIndex === null || estimate.trailingTokens > 0,
    };
    this.#meter = { key, value };
    return value;
  }

  async inspect(view: ConversationView): Promise<SessionContext> {
    const items = await history(this.root!);
    const meter = await this.meter(view);
    const rows = this.#index.prepare('SELECT summary FROM model_calls WHERE session = ? ORDER BY rowid DESC').all(this.#id);
    return {
      ...items, context: meter, usage: cumulativeUsage(view.docs['pi.usage'] as UsageState),
      modelCalls: rows.map(row => JSON.parse(row.summary as string)),
    };
  }
}
