import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exercises, incidentSql } from '@data-governor/protocol/northstar';
import { createAssistant, type AssistantOptions } from '../apps/studio-server/src/assistant.ts';
import type { ChatSnapshot } from '../apps/studio-server/src/assistant/types.ts';

async function setup(testContext: TestContext, options: Partial<AssistantOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'studio-assistant-'));
  const settings: AssistantOptions = {
    directory, authorizeWorkspace: async path => path,
    analyze: async input => ({ text: input.kind, data: { revision: input.revision } }),
    ...options,
  };
  let assistant = createAssistant(settings);
  testContext.after(async () => {
    await assistant.close();
    await rm(directory, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown) => assistant.app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const scope = { workspacePath: 'workspace', projectId: 'northstar' };
  const session = await (await post('/sessions/create', scope)).json();
  const base = `/sessions/${session.id}`;
  return {
    base, post, scope,
    get: (path: string) => assistant.app.request(`${base}/${path}`),
    action: (name: string, body: unknown = {}) => post(`${base}/${name}`, body),
    async restart() {
      await assistant.close();
      assistant = createAssistant(settings);
    },
    async wait(ready: (state: ChatSnapshot) => boolean = state => !state.busy): Promise<ChatSnapshot> {
      for (let attempt = 0; attempt < 100; attempt++) {
        const state: ChatSnapshot = await (await assistant.app.request(`${base}/snapshot`)).json();
        assert.ok(state.messages, JSON.stringify(state));
        if (ready(state)) return state;
        await delay(30);
      }
      throw new Error('Assistant did not reach expected state');
    },
  };
}

test('Studio persists investigation context, attachments and tool results once per request across reconnects', async testContext => {
  const chat = await setup(testContext);
  const request = {
    requestId: crypto.randomUUID(), question: '只算到三月底呢？',
    selection: {
      projectId: 'northstar', revision: 5, componentId: 'refunds', inputs: [{ versionId: 'fixed' }],
      findingId: 'refund-finding', analysisId: 'original', filters: [{ field: 'store', value: '4' }],
    },
    attachments: [{ name: 'note.txt', mime: 'text/plain', data: Buffer.from('attachment').toString('base64') }],
  };
  const response = await chat.get('events');
  assert.equal((await chat.action('message', { ...request, selection: { projectId: 'other' } })).status, 409);
  const stream = response.body!.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await stream.read()).value), /event: snapshot/);
  assert.equal((await chat.action('message', request)).status, 202);
  assert.match(decoder.decode((await stream.read()).value), /event: delta/);
  await stream.cancel();
  const state = await chat.wait();
  assert.deepEqual(state.messages.map(item => item.role), ['user', 'tool', 'assistant']);
  assert.equal(state.messages.at(-1)?.text, 'comparison');
  assert.deepEqual(state.messages[0].selection, request.selection);
  assert.deepEqual(state.messages[0].attachments, ['note.txt']);
  assert.deepEqual(state.messages[1].result, { projectId: 'northstar', kind: 'comparison', data: { revision: 5 } });
  await chat.restart();
  assert.equal((await chat.action('message', request)).status, 202);
  assert.deepEqual((await chat.wait()).messages, state.messages);
  const other = await chat.post('/sessions', { ...chat.scope, projectId: 'another' });
  assert.deepEqual((await other.json()).sessions, []);
  assert.equal((await chat.action('delete')).status, 204);
  assert.equal((await chat.get('snapshot')).status, 404);
});

test('a parked view operation survives restart and only a matching browser receipt continues the backend summary', async testContext => {
  const calls: unknown[] = [];
  const chat = await setup(testContext, { async callTool(_path, name, args) {
    calls.push({ name, args });
    return '已核对 244 笔';
  } });
  const page = { projectId: 'northstar', viewId: 'refunds', title: '跨月退款明细', revision: 4, clientId: crypto.randomUUID() };
  const message = { page, question: '只看4月2日并汇总', requestId: crypto.randomUUID() };
  const sleeping = async () => (await chat.wait(state => state.tools.some(tool => tool.status === 'sleeping'))).tools[0];
  assert.equal((await chat.action('message', { ...message, page: { ...page, projectId: 'other' } })).status, 409);
  assert.equal((await chat.action('message', message)).status, 202);
  const task = await sleeping();
  assert.equal(task.name, 'ui_filter');
  const { command } = task.details as { command: { requestId: string; field: string; value: string } };
  assert.equal(command.field, 'success_day');
  assert.equal(command.value, '2026-04-02');
  await chat.restart();
  assert.deepEqual((await sleeping()).details, task.details);
  const receipt = { requestId: command.requestId, taskId: task.id, clientId: page.clientId, ok: true, message: '244 行' };
  assert.equal((await chat.action('review', { taskId: task.id, approved: true })).status, 409);
  assert.equal((await chat.action('ui_result', { ...receipt, requestId: crypto.randomUUID() })).status, 409);
  assert.equal((await chat.action('ui_result', { ...receipt, clientId: crypto.randomUUID() })).status, 409);
  assert.deepEqual(calls, []);
  assert.equal((await chat.action('ui_result', receipt)).status, 204);
  assert.equal((await chat.wait()).messages.at(-1)?.text, '已核对 244 笔');
  assert.equal((await chat.action('ui_result', receipt)).status, 409);
  assert.deepEqual(calls, [{ name: 'summarize_result', args: { id: 'northstar', expectedRevision: 4, viewId: 'refunds',
    componentId: undefined, filters: [{ field: 'success_day', value: '2026-04-02' }] } }]);
  await chat.action('message', { ...message, question: 'Summarize April 2 only', requestId: crypto.randomUUID() });
  const next = await sleeping();
  assert.equal(next.name, 'ui_filter');
  const rejected = (next.details as { command: { requestId: string } }).command;
  await chat.action('ui_result', { ...receipt, taskId: next.id, requestId: rejected.requestId, ok: false, message: '无匹配筛选' });
  assert.match((await chat.wait()).messages.at(-1)!.text, /无匹配筛选/);
  assert.equal(calls.length, 1);
});

test('Studio lesson drafts retain the chapter 18 incident until a failed run is recorded', async testContext => {
  let revision = 1;
  const applied: unknown[] = [];
  const chat = await setup(testContext, {
    async callTool(_workspace, name, args) {
      if (name === 'learn_practice') applied.push(args.sql);
      return { chapter: 18, revision, evidence: revision === 1 ? {} : { 18: { failedRun: { id: 'failed' } } } };
    },
  });
  for (const sql of [incidentSql, exercises[17].sql]) {
    await chat.action('message', { requestId: crypto.randomUUID(), question: '请准备第 18 章练习草稿' });
    const state = await chat.wait(value => value.tools.some(tool => tool.status === 'sleeping'));
    const [pending] = state.tools;
    assert.equal((pending.details as { args: { sql: string } }).args.sql, sql);
    assert.equal(applied.length, revision - 1);
    assert.equal((await chat.action('review', { taskId: pending.id, approved: true })).status, 204);
    await chat.wait();
    revision++;
  }
  assert.deepEqual(applied, [incidentSql, exercises[17].sql]);
});

test('Studio limits tools to registered workspace capabilities and persists user choices', async testContext => {
  const chat = await setup(testContext);
  assert.equal((await chat.action('configure', { tools: ['project_publish'] })).status, 422);
  assert.equal((await chat.action('configure', { skill: 'catalog', tools: ['read_skill'] })).status, 204);
  await chat.restart();
  const state = await chat.wait();
  assert.equal(state.skill, 'catalog');
  assert.deepEqual(state.enabledTools, ['read_skill']);
  await chat.action('message', { question: '三月销售对账', requestId: crypto.randomUUID() });
  const after = await chat.wait();
  assert.equal(after.messages.some(message => !!message.result), false);
});

test('Studio parks, resumes and rechecks the project version before applying a decision', async testContext => {
  let revision = 3;
  const published: unknown[] = [];
  const chat = await setup(testContext, {
    async callTool(_workspace, name, args) {
      if (name === 'project_publish') published.push(args);
      return { revision };
    },
  });
  async function start() {
    assert.equal((await chat.action('message', { requestId: crypto.randomUUID(), question: '发布项目' })).status, 202);
    const state = await chat.wait(state => state.tools.some(tool => tool.status === 'sleeping'));
    return { taskId: state.tools[0].id, approved: true };
  }
  const stale = await start();
  await chat.restart();
  revision++;
  assert.equal((await chat.action('review', stale)).status, 204);
  assert.match((await chat.wait()).messages.at(-1)!.text, /已更新/);
  assert.deepEqual(published, []);
  const pending = await start();
  await chat.restart();
  assert.equal((await chat.action('review', pending)).status, 204);
  await chat.wait();
  assert.equal((await chat.action('review', pending)).status, 409);
  assert.deepEqual(published, [{ id: 'northstar', expectedRevision: 4 }]);
  await start();
  assert.equal((await chat.action('cancel')).status, 204);
  assert.equal((await chat.wait()).failure, '已停止');
});

async function compatibleModel(testContext: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const original = process.env;
  process.env = { ...original, DG_MODEL_ID: 'example', DG_MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1` };
  delete process.env.DG_MODEL_API_KEY;
  testContext.after(() => { process.env = original; server.close(); });
}

test('Studio streams OpenAI-compatible responses, reports usage and persists model selection', async testContext => {
  let received = '';
  await compatibleModel(testContext, async (request, response) => {
    for await (const chunk of request) received += chunk.toString();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const part = (content: string, finish: string | null) => {
      response.write(`data: ${JSON.stringify({
        id: 'msg', model: 'example', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: finish }],
        usage: finish ? { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } : undefined,
      })}\n\n`);
    };
    part('正在计算', null);
    await delay(400);
    part('完成', 'stop');
    response.end('data: [DONE]\n\n');
  });
  const chat = await setup(testContext);
  assert.equal((await chat.action('configure', { model: 'custom/example' })).status, 204);
  await chat.restart();
  assert.equal((await chat.wait()).model, 'custom/example');
  assert.equal((await chat.action('message', {
    question: '核验', requestId: crypto.randomUUID(), selection: { componentId: 'refunds' },
    attachments: [{ name: 'note.txt', mime: 'text/plain', data: Buffer.from('reference text').toString('base64') }],
  })).status, 202);
  await chat.wait(state => state.partial === '正在计算');
  const result = await chat.wait();
  assert.equal(result.tokens, 16);
  assert.equal(result.messages.at(-1)?.text, '正在计算完成');
  assert.match(received, /reference text/);
  assert.match(received, /refunds/);
  assert.doesNotMatch(received, /DG_MODEL_API_KEY/);
});

test('A model can record and compose project drafts using only authorized finding metadata', async testContext => {
  const question = '按渠道汇总订单数，配一张柱状图和证据表。';
  const chart = { dimension: 'channel', field: 'orders', unit: 'number' };
  const finding = {
    expectedRevision: 3, title: '订单数', binding: 'sales', sql: 'SELECT channel, count(*) AS orders FROM data GROUP BY channel',
    chart: 'bar', ...chart,
  };
  const view = {
    expectedRevision: 4, title: '订单分布', blocks: [
      { findingId: 'count', type: 'bar', title: '渠道', width: 3, ...chart },
      { findingId: 'count', type: 'evidence', title: '计算依据', width: 3 },
    ],
  };
  const calls = [
    { name: 'project_read', args: {} }, { name: 'record_finding', args: finding }, { name: 'compose_view', args: view },
  ];
  const requests: string[] = [];
  await compatibleModel(testContext, async (request, response) => {
    let payload = '';
    for await (const chunk of request) payload += chunk.toString();
    const call = calls[requests.length];
    requests.push(payload);
    const delta = call ? {
      role: 'assistant', tool_calls: [{ index: 0, id: `tool_${requests.length}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }],
    } : { role: 'assistant', content: '页面草稿已保存' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({
      id: `answer_${requests.length}`, object: 'chat.completion.chunk', model: 'example',
      choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }],
    })}\n\ndata: [DONE]\n\n`);
  });
  const invoked: unknown[] = [];
  const chat = await setup(testContext, {
    async callTool(workspace, name, args) {
      invoked.push({ workspace, name, args });
      const columns = [{ name: 'channel', type: 'VARCHAR' }, { name: 'orders', type: 'BIGINT' }];
      const result = { columns, rows: [['private-row', 20]] };
      if (name === 'project_get') return {
        id: 'northstar', name: '订单项目', revision: 3, views: [],
        bindings: { sales: { datasetId: 'sales-data', versionId: 'pinned-1', path: 'private-path' } },
        analyses: [{ id: 'baseline', findings: [{ id: 'old', title: '历史数据', binding: 'sales', sql: 'private-query', result }] }],
      };
      return {
        id: 'northstar', projectId: 'northstar', revision: name === 'record_finding' ? 4 : 5,
        text: '已保存', analysisId: 'sales-count', viewId: name === 'record_finding' ? 'preview' : 'channel-page',
        findings: [{ id: 'count', title: '订单数', columns, result }],
      };
    },
  });
  const tools = calls.map(call => call.name);
  assert.equal((await chat.action('configure', { model: 'custom/example', tools })).status, 204);
  await chat.restart();
  assert.deepEqual((await chat.wait()).enabledTools, tools);
  assert.equal((await chat.action('message', { requestId: crypto.randomUUID(), question })).status, 202);
  const state = await chat.wait();
  assert.deepEqual(invoked, [
    { workspace: 'workspace', name: 'project_get', args: { id: 'northstar' } },
    { workspace: 'workspace', name: 'record_finding', args: { id: 'northstar', question, ...finding } },
    { workspace: 'workspace', name: 'compose_view', args: { id: 'northstar', ...view } },
  ]);
  assert.deepEqual(JSON.parse(requests[0]).tools.map((tool: { function: { name: string } }) => tool.function.name), tools);
  assert.match(requests[1], /pinned-1/);
  assert.match(requests[1], /componentTypes/);
  assert.doesNotMatch(JSON.stringify([requests, state.messages]), /private-(row|query|path)/);
  const result = state.messages.at(-2)?.result;
  assert.ok(result);
  assert.equal(result.kind, 'compose_view');
  assert.equal(result.projectId, 'northstar');
  assert.equal((result.data as { viewId: string }).viewId, 'channel-page');
});
