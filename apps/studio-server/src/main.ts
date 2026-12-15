import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { AppError } from '@data-governor/protocol';
import { createAssistant, type AssistantOptions } from './assistant.ts';

export type AnalysisInput = Omit<Parameters<AssistantOptions['analyze']>[0], 'signal'>;
export type PlatformCall =
  | { operation: 'authorize'; path: string }
  | { operation: 'analyze'; input: AnalysisInput }
  | { operation: 'tool'; workspacePath: string; name: string; args: Record<string, unknown> };
export type StudioMessage =
  | { type: 'ready'; port: number }
  | { type: 'call'; id: number; call: PlatformCall }
  | { type: 'abort'; id: number };
export type HostMessage =
  | { type: 'start'; directory: string; token: string }
  | { type: 'close' }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; code: string; message: string; status: number };

const shutdown = new AbortController();
let nextId = 0;
const pending = new Map<number, (reply: Extract<HostMessage, { id: number }>) => void>();

function send(message: StudioMessage) {
  if (!process.connected) return shutdown.abort();
  process.send!(message, error => { if (error) shutdown.abort(); });
}

function platform<T>(call: PlatformCall, signal?: AbortSignal): Promise<T> {
  const deadline = AbortSignal.timeout(120_000);
  const stop = AbortSignal.any(signal ? [shutdown.signal, deadline, signal] : [shutdown.signal, deadline]);
  stop.throwIfAborted();
  const id = ++nextId;
  return new Promise<T>((resolve, reject) => {
    function abort() {
      pending.delete(id);
      send({ type: 'abort', id });
      reject(stop.reason);
    }
    stop.addEventListener('abort', abort, { once: true });
    pending.set(id, reply => {
      stop.removeEventListener('abort', abort);
      pending.delete(id);
      if (reply.type === 'error') reject(new AppError(reply.code, reply.message, reply.status));
      else resolve(reply.value as T);
    });
    send({ type: 'call', id, call });
  });
}

async function run(start: Extract<HostMessage, { type: 'start' }>) {
  const assistant = createAssistant({
    directory: start.directory,
    authorizeWorkspace: path => platform({ operation: 'authorize', path }),
    analyze: ({ signal, ...input }) => platform({ operation: 'analyze', input }, signal),
    callTool: (workspacePath, name, args, signal) => platform({ operation: 'tool', workspacePath, name, args }, signal),
  });
  const credential = Buffer.from(`Bearer ${start.token}`);
  const app = new Hono();
  app.use('*', async (client, next) => {
    const candidate = Buffer.from(client.req.header('Authorization') ?? '');
    if (candidate.length !== credential.length || !timingSafeEqual(candidate, credential)) {
      return client.body(null, 401);
    }
    return next();
  });
  app.route('/api/assistant', assistant.app);
  const server = createServer(getRequestListener(app.fetch));
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Studio failed to obtain a loopback port.');
    send({ type: 'ready', port: address.port });
    if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
  } finally {
    server.close();
    server.closeAllConnections();
    await assistant.close();
    if (process.connected) process.disconnect();
  }
}

if (!process.send) throw new Error('Studio requires a platform IPC channel.');
process.once('disconnect', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());
process.once('SIGINT', () => shutdown.abort());
const [start] = await once(process, 'message') as [HostMessage];
if (start.type !== 'start') throw new Error('Expected Studio startup options.');
process.on('message', (message: HostMessage) => {
  if (message.type === 'close') shutdown.abort();
  else if (message.type !== 'start') pending.get(message.id)?.(message);
});
await run(start);
