import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAssistant } from '../apps/studio-server/src/assistant.ts';
import { messageItems } from '../apps/studio-server/src/assistant/context-items.ts';
import type { ChatSnapshot, ModelCallDetail, SessionContext } from '../apps/studio-server/src/assistant/types.ts';

async function setup(testContext: TestContext, provider?: RequestListener) {
  const directory = await mkdtemp(join(tmpdir(), 'studio-context-'));
  if (provider) {
    const server = createServer(provider);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const original = process.env;
    process.env = { ...original, DG_MODEL_ID: 'fixture', DG_MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`, DG_MODEL_API_KEY: 'fixture-secret-key' };
    testContext.after(() => { process.env = original; server.close(); server.closeAllConnections(); });
  }
  const open = () => createAssistant({ directory, authorizeWorkspace: async path => path, analyze: async () => ({ text: '已核对', data: {} }) });
  let assistant = open();
  testContext.after(async () => {
    await assistant.close();
    await rm(directory, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown) => assistant.app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const create = async () => (await (await post('/sessions/create', { workspacePath: 'test' })).json()).id as string;
  const id = await create();
  const action = (name: string, body: unknown = {}) => post(`/sessions/${id}/${name}`, body);
  if (provider) assert.equal((await action('configure', { model: 'custom/fixture' })).status, 204);
  const get = (path: string, session = id) => assistant.app.request(`/sessions/${session}/${path}`);
  async function idle(): Promise<ChatSnapshot> {
    for (let attempt = 0; attempt < 200; attempt++) {
      const state: ChatSnapshot = await (await get('snapshot')).json();
      assert.ok(state.context);
      if (!state.busy && !state.compacting) return state;
      await delay(20);
    }
    throw new Error('Conversation did not settle');
  }
  return {
    create, get, action, idle,
    async inspect(): Promise<SessionContext> { return (await get('context')).json(); },
    async detail(callId: string): Promise<ModelCallDetail> { return (await get(`model-calls/${callId}`)).json(); },
    async restart(edit?: (index: DatabaseSync) => void) {
      await assistant.close();
      const index = new DatabaseSync(join(directory, 'sessions.sqlite'));
      try { edit?.(index); } finally { index.close(); }
      assistant = open();
    },
  };
}

test('Studio links every local tool round to its actual context and keeps history scoped to the authorized session', async testContext => {
  const chat = await setup(testContext);
  assert.equal((await chat.inspect()).modelCalls.length, 0);
  await chat.action('message', {
    requestId: crypto.randomUUID(), question: '销售对账 Authorization: Bearer masked-example', selection: { componentId: 'refunds' },
    attachments: [{ name: 'note.txt', mime: 'text/plain', data: Buffer.from('token=masked-token').toString('base64') }],
  });
  const state = await chat.idle();
  const report = await chat.inspect();
  assert.equal(report.modelCalls.length, 2);
  assert.deepEqual(state.context, report.context);
  assert.equal(report.context.estimated, true);
  assert.equal(report.usage.totalTokens, 0);
  const [answer, initial] = report.modelCalls;
  assert.equal(answer.id, report.context.latestCallId);
  assert.equal(state.messages.at(-1)?.modelCallId, answer.id);
  assert.equal(answer.usage, undefined);
  assert.equal(initial.stopReason, 'toolUse');
  assert.ok(answer.estimate.byKind.toolResult);
  const detail = await chat.detail(answer.id);
  assert.deepEqual(detail.summary, answer);
  assert.ok(detail.input.some(item => item.kind === 'toolDefinition' && item.label === 'investigate'));
  assert.ok(detail.input.some(item => item.kind === 'selection' && item.entryId === state.messages[0].id));
  assert.ok(detail.input.some(item => item.kind === 'attachment'));
  assert.ok(detail.input.some(item => item.kind === 'toolCall'));
  assert.doesNotMatch(JSON.stringify([report, detail]), /masked-example|masked-token/);
  assert.equal((await chat.get(`model-calls/${answer.id}`, await chat.create())).status, 404);
  await chat.restart();
  assert.deepEqual(await chat.detail(answer.id), detail);
  await chat.restart(index => index.exec('DROP TABLE model_calls'));
  const legacy = await chat.inspect();
  assert.equal(legacy.modelCalls.length, 0);
  assert.ok(legacy.entries.some(item => item.kind === 'assistant'));
});

test('Studio records measured first output, cache usage and a real compaction without leaking private content', async testContext => {
  const chat = await setup(testContext, async (request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function chunk(delta: object, done = false) {
      response.write(`data: ${JSON.stringify({
        id: 'response', object: 'chat.completion.chunk', model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: done ? 'stop' : null }],
        usage: done ? { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
          prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } } : undefined,
      })}\n\n`);
    }
    chunk({ role: 'assistant', reasoning_content: 'private-trace' });
    await delay(40);
    chunk({ content: '主体回答' });
    chunk({}, true);
    response.end('data: [DONE]\n\n');
  });
  await chat.action('message', { requestId: crypto.randomUUID(), question: 'fixture-secret-key <think>private-thought</think>' });
  const first = await chat.idle();
  assert.equal(first.context?.estimated, false);
  assert.equal(first.context.usedTokens, 25);
  assert.equal(first.context.availableTokens, first.context.contextWindow - 25);
  const initial = await chat.inspect();
  const [call] = initial.modelCalls;
  assert.equal(call.status, 'completed');
  assert.ok(call.ttftMs && call.ttftMs >= 30);
  assert.ok(call.durationMs && call.durationMs >= call.ttftMs);
  assert.deepEqual(call.usage, { inputTokens: 14, cacheRead: 4, cacheWrite: 2, outputTokens: 5, totalTokens: 25, cost: 0 });
  assert.deepEqual(initial.usage, call.usage);
  assert.doesNotMatch(JSON.stringify([initial, await chat.detail(call.id)]), /fixture-secret-key|private-trace|private-thought/);
  const attachment = { name: 'large.txt', mime: 'text/plain', data: Buffer.from('x'.repeat(26000)).toString('base64') };
  await chat.action('message', { requestId: crypto.randomUUID(), question: '长资料', attachments: [attachment, attachment, attachment] });
  await chat.idle();
  const compacted = await chat.inspect();
  assert.deepEqual(compacted.modelCalls.map(item => item.kind), ['generation', 'compaction', 'generation']);
  assert.ok(compacted.entries.some(entry => entry.kind === 'summary'));
  assert.ok(compacted.excluded.some(entry => entry.kind === 'user' && entry.reason === 'compacted'));
  assert.equal(compacted.usage.totalTokens, 75);
  await chat.action('message', { requestId: crypto.randomUUID(), question: '继续' });
  await chat.idle();
  const current = await chat.inspect();
  const detail = await chat.detail(current.modelCalls[0].id);
  assert.ok(detail.input.some(entry => entry.kind === 'summary'));
  assert.ok(detail.excluded.some(entry => entry.reason === 'compacted'));
  assert.doesNotMatch(JSON.stringify(detail), /fixture-secret-key|private-thought/);
});

test('Studio tracks cancelled, failed and interrupted requests without inventing first tokens', async testContext => {
  let fail = false;
  const chat = await setup(testContext, (request, response) => {
    request.resume();
    if (!fail) return;
    response.writeHead(422, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'private-provider-error' } }));
  });
  await chat.action('message', { question: '等待', requestId: crypto.randomUUID() });
  for (let attempt = 0; attempt < 80 && !(await chat.inspect()).modelCalls.length; attempt++) await delay(20);
  const [running] = (await chat.inspect()).modelCalls;
  assert.equal(running.status, 'running');
  await chat.action('cancel');
  await chat.idle();
  const cancelled = await chat.detail(running.id);
  assert.equal(cancelled.summary.status, 'aborted');
  assert.equal(cancelled.summary.ttftMs, undefined);
  fail = true;
  await chat.action('message', { question: '重试', requestId: crypto.randomUUID() });
  await chat.idle();
  const [failed] = (await chat.inspect()).modelCalls;
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(JSON.stringify(await chat.detail(failed.id)), /private-provider-error/);
  await chat.restart(index => index.prepare(`UPDATE model_calls SET summary = json_set(summary, '$.status', 'running') WHERE id = ?`).run(running.id));
  assert.equal((await chat.detail(running.id)).summary.status, 'interrupted');
  assert.equal((await chat.action('delete')).status, 204);
  await chat.restart(index => assert.equal(index.prepare('SELECT count(*) AS total FROM model_calls').get()?.total, 0));
});

test('Studio context never serializes image bytes', () => {
  const items = messageItems({ role: 'user', timestamp: 1, content: [{ type: 'image', mimeType: 'image/png', data: 'private-pixels' }] });
  assert.equal(items[0].kind, 'attachment');
  assert.doesNotMatch(JSON.stringify(items), /private-pixels/);
});
