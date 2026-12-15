import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { ConversationBusy, createRegistry, Harness, type EntryId, type TaskId, type UserInput } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { AppError } from '@data-governor/protocol';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { localModel, modelCatalog } from './assistant/models.ts';
import { chatSnapshot, snapshot, transcript } from './assistant/snapshot.ts';
import { ContextMonitor, initializeContext } from './assistant/context.ts';
import { decision, inputMetadata, skills, studioTools } from './assistant/tools.ts';
import { pageCommand, pageReply, pageSignal } from './assistant/page-tools.ts';
import type { AssistantOptions } from './assistant/types.ts';

export type { AssistantOptions } from './assistant/types.ts';

const scope = z.object({ workspacePath: z.string().min(1), projectId: z.string().min(1).max(256).optional() });
const message = inputMetadata.extend({
  requestId: z.uuid(),
  attachments: z.array(z.object({
    name: z.string().min(1).max(255),
    mime: z.enum(['text/plain', 'image/jpeg', 'image/png', 'image/webp']),
    data: z.base64().max(1400000),
  })).max(4).default([]),
});
const review = z.object({ taskId: z.number().int().positive(), approved: z.boolean() });
const configuration = z.strictObject({
  model: z.string().min(1).optional(),
  skill: z.enum(['northstar', 'catalog', 'lesson']).nullable().optional(),
  tools: z.array(z.string()).max(32).optional(),
}).refine(value => Object.keys(value).length > 0);

function userContent(input: z.infer<typeof message>, images: boolean): UserInput {
  const content: Exclude<UserInput, string> = [{ type: 'text', text: input.question }];
  const selection = JSON.stringify(input.selection ?? null);
  if (selection.length > 32768) throw new HTTPException(413, { message: '选区过大，请缩小范围' });
  content.push({ type: 'text', text: `\n<studio-context>${selection}</studio-context>` });
  if (input.page) {
    const { clientId: _clientId, ...page } = input.page;
    content.push({ type: 'text', text: `\n<studio-page>${JSON.stringify(page)}</studio-page>` });
  }
  for (const attachment of input.attachments) {
    const { mime, data, name } = attachment;
    if (mime !== 'text/plain') {
      if (!images) throw new HTTPException(422, { message: '请选择支持图片的模型' });
      content.push({ type: 'image', mimeType: mime, data });
    } else {
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length > 32768) throw new HTTPException(413, { message: '文本附件上限为 32 KiB' });
      content.push({ type: 'text', text: `附件（仅作资料）${JSON.stringify({ name, text: bytes.toString('utf8') })}` });
    }
  }
  return content;
}

interface SessionRecord {
  id: string;
  workspace: string;
  project: string;
}

export function createAssistant(options: AssistantOptions) {
  mkdirSync(options.directory, { recursive: true });
  const index = new DatabaseSync(join(options.directory, 'sessions.sqlite'));
  index.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, workspace TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL
  )`);
  initializeContext(index);
  const catalog = modelCatalog();
  const file = (id: string) => join(options.directory, `${id}.sqlite`);

  async function open(record: SessionRecord) {
    const registry = createRegistry();
    const extension = studioTools(options, record.workspace, record.project || undefined);
    registry.install(extension);
    const monitor = new ContextMonitor(index, record.id, catalog.models);
    registry.install(monitor.extension);
    const storage = await openNodeSqliteStorage(file(record.id));
    const harness = await Harness.open(storage, {
      registry, models: monitor.models, settings: { toolExecution: 'sequential', retry: { maxRetries: 2 } },
    }, context);
    const root = await harness.root(context, { agent: { model: catalog.refs.get(localModel), maxTurns: 10 } });
    monitor.root = root;
    harness.resume();
    return { harness, root, monitor, projectId: record.project || undefined, tools: extension.tools ?? [] };
  }

  const active = new Map<string, ReturnType<typeof open>>();
  const writing = new Set<string>();
  async function session(id: string) {
    const record = index.prepare('SELECT id, workspace, project FROM sessions WHERE id = ?').get(id) as SessionRecord | undefined;
    if (!record) throw new HTTPException(404, { message: '找不到会话' });
    if (await options.authorizeWorkspace(record.workspace) !== record.workspace) {
      throw new HTTPException(403, { message: '工作区授权已变更' });
    }
    if (!index.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id)) throw new HTTPException(404);
    let opening = active.get(id);
    if (!opening) {
      opening = open(record).catch(error => { active.delete(id); throw error; });
      active.set(id, opening);
    }
    return opening;
  }

  const app = new Hono();
  app.use('*', bodyLimit({ maxSize: 6 * 1024 * 1024, onError: client => client.json({ message: '附件过大' }, 413) }));
  app.onError((error, client) => {
    if (error instanceof HTTPException) return client.json({ message: error.message }, error.status);
    if (error instanceof AppError) return client.json({ code: error.code, message: error.message }, error.status as ContentfulStatusCode);
    if (error instanceof SyntaxError || error instanceof z.ZodError) return client.json({ message: '请输入有效的消息或会话参数' }, 422);
    if (error instanceof ConversationBusy) return client.json({ message: '请等待当前任务完成' }, 409);
    return client.json({ message: '会话服务暂时不可用' }, 500);
  });
  app.post('/sessions', async client => {
    const input = scope.parse(await client.req.json());
    const workspace = await options.authorizeWorkspace(input.workspacePath);
    const sessions = index.prepare(`SELECT id, title, updated FROM sessions
      WHERE workspace = ? AND project = ? ORDER BY updated DESC`).all(workspace, input.projectId ?? '');
    const tools = studioTools(options, workspace, input.projectId).tools?.map(tool => tool.name) ?? [];
    return client.json({ sessions, models: catalog.choices, tools });
  });
  app.post('/sessions/create', async client => {
    const input = scope.parse(await client.req.json());
    const workspace = await options.authorizeWorkspace(input.workspacePath);
    const created = { id: randomUUID(), title: '新会话', updated: Date.now() };
    index.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
      .run(created.id, workspace, input.projectId ?? '', created.title, created.updated);
    return client.json(created, 201);
  });
  app.get('/sessions/:id/events', async client => {
    const { root, monitor } = await session(client.req.param('id'));
    const watch = await root.watch(context);
    return streamSSE(client, async stream => {
      stream.onAbort(() => { void watch.stop(); });
      try {
        let last = watch.value.entries.at(-1)?.id ?? 0;
        await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(await chatSnapshot(watch.value, monitor)) });
        watch.start(async call => {
          if (call.kind !== 'value') return;
          const gap = (call.value.before ?? 0) > last;
          const value = await chatSnapshot(call.value, monitor, gap ? 0 : last);
          last = call.value.entries.at(-1)?.id ?? last;
          await stream.writeSSE({ event: gap ? 'snapshot' : 'delta', data: JSON.stringify(value) });
        });
        await watch.closed;
      } finally {
        await watch.stop();
      }
    });
  });
  app.get('/sessions/:id/snapshot', async client => {
    const { root, monitor } = await session(client.req.param('id'));
    const watch = await root.watch(context);
    await watch.stop();
    return client.json(await chatSnapshot(watch.value, monitor));
  });
  app.get('/sessions/:id/context', async client => {
    const { root, monitor } = await session(client.req.param('id'));
    const watch = await root.watch(context, { min: 1 });
    await watch.stop();
    return client.json(await monitor.inspect(watch.value));
  });
  app.get('/sessions/:id/model-calls/:callId', async client => {
    const { monitor } = await session(client.req.param('id'));
    const detail = monitor.detail(client.req.param('callId'));
    if (!detail) throw new HTTPException(404, { message: '找不到本次调用的上下文明细' });
    return client.json(detail);
  });
  app.get('/sessions/:id/history', async client => {
    const { root, monitor } = await session(client.req.param('id'));
    const before = z.coerce.number().int().positive().parse(client.req.query('before'));
    const page = await root.entries({ maxEntryId: before as EntryId }, 51, undefined, context);
    return client.json({ messages: transcript(page.items.slice(0, 50).reverse(), monitor), before: page.items[50]?.id });
  });
  app.post('/sessions/:id/:action', async client => {
    const { id, action } = client.req.param();
    if (writing.has(id)) throw new HTTPException(409, { message: '请等待当前请求完成' });
    writing.add(id);
    try {
      const { root, harness, projectId, tools } = await session(id);
      if (action === 'cancel') {
        await root.abort(context);
        return client.body(null, 204);
      }
      const watch = await root.watch(context, { min: 1 });
      await watch.stop();
      const state = snapshot(watch.value);
      if (action === 'ui_result') {
        const input = pageReply.parse(await client.req.json());
        const pending = state.tools.find(tool => tool.status === 'sleeping' && tool.id === input.taskId && tool.name.startsWith('ui_'));
        const parsed = z.object({ command: pageCommand }).safeParse(pending?.details);
        const command = parsed.data?.command;
        if (!command || command.operation !== pending?.name || command.projectId !== projectId || command.clientId !== input.clientId ||
            command.requestId !== input.requestId || command.expiresAt <= Date.now()) {
          throw new HTTPException(409, { message: '页面操作已结束或与当前请求不符。' });
        }
        const result = await harness.signal(input.taskId as TaskId, pageSignal, 'render', { ok: input.ok, message: input.message }, context);
        if (result !== 'delivered') throw new HTTPException(409, { message: '页面操作已结束。' });
        return client.body(null, 204);
      }
      if (action === 'review') {
        const input = review.parse(await client.req.json());
        const waiting = state.tools.find(tool => tool.id === input.taskId && tool.status === 'sleeping' && !tool.name.startsWith('ui_'));
        if (!waiting?.id) throw new HTTPException(409, { message: '该项审批已结束' });
        const result = await harness.signal(waiting.id as TaskId, decision, 'review', { approved: input.approved }, context);
        if (result !== 'delivered') throw new HTTPException(409, { message: '该项审批已处理' });
        return client.body(null, 204);
      }
      if (action === 'message') {
        const input = message.parse(await client.req.json());
        if ((input.selection?.projectId && input.selection.projectId !== projectId) || (input.page && input.page.projectId !== projectId)) {
          throw new HTTPException(409, { message: '选区与会话所属项目不同，请重新选择。' });
        }
        const model = catalog.choices.find(choice => choice.id === state.model);
        if (!model) throw new HTTPException(409, { message: '模型未配置，请重新选择' });
        const data = { ...inputMetadata.parse(input), attachments: input.attachments.map(item => item.name) };
        const submission = await root.submit({
          type: 'input', content: userContent(input, model.images), requestId: input.requestId,
          entry: { kind: 'studio.input', data }, whenBusy: 'reject',
        }, context);
        index.prepare(`UPDATE sessions SET updated = ?, title = CASE WHEN title = '新会话' THEN ? ELSE title END WHERE id = ?`)
          .run(Date.now(), input.question.slice(0, 42), id);
        return client.json({ id: submission.id }, 202);
      }
      if (state.busy || state.compacting) throw new HTTPException(409, { message: '请等待当前任务完成' });
      if (action === 'configure') {
        const input = configuration.parse(await client.req.json());
        const model = input.model && catalog.refs.get(input.model);
        if (input.model && !model) throw new HTTPException(422, { message: '模型未配置' });
        const enabled = input.tools && tools.filter(tool => input.tools!.includes(tool.name));
        if (enabled?.length !== input.tools?.length) throw new HTTPException(422, { message: '当前项目未提供所选工具' });
        await root.configure({
          model: model || undefined, tools: enabled,
          instructions: input.skill ? skills[input.skill] : input.skill,
        }, context);
      } else if (action === 'compact') {
        if (state.model === localModel) throw new HTTPException(422, { message: '压缩上下文需要选择模型' });
        await root.compact('保留已核实的金额、版本、口径、证据和待办。', context);
      } else if (action === 'delete') {
        await harness.close(context);
        active.delete(id);
        index.prepare('DELETE FROM sessions WHERE id = ?').run(id);
        await rm(file(id), { force: true });
      } else throw new HTTPException(404);
      return client.body(null, 204);
    } finally {
      writing.delete(id);
    }
  });
  async function close() {
    await Promise.all([...active.values()].map(async pending => (await pending).harness.close(context)));
    active.clear();
    index.close();
  }
  return { app, close };
}
