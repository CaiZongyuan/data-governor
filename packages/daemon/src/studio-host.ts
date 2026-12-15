import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AppError } from '@data-governor/protocol';
import type { AnalysisInput, HostMessage, PlatformCall, StudioMessage } from '../../../apps/studio-server/src/main.ts';

interface Callbacks {
  authorizeWorkspace(path: string): Promise<string>;
  analyze(input: AnalysisInput, signal: AbortSignal): Promise<{ text: string; data: unknown }>;
  callTool(workspacePath: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

interface RunningStudio {
  child: ChildProcess;
  ready: Promise<number>;
  exited: Promise<void>;
  token: string;
}

const extension = import.meta.url.endsWith('.mjs') ? 'mjs' : 'ts';
const entry = fileURLToPath(new URL(`../../../apps/studio-server/src/main.${extension}`, import.meta.url));

function unavailable() {
  return new AppError('STUDIO_UNAVAILABLE', 'The Studio service is unavailable.', 503, true);
}

function send(child: ChildProcess, message: HostMessage) {
  if (child.connected) child.send(message, error => { if (error) child.kill(); });
}

export class StudioHost {
  readonly #directory: string;
  readonly #callbacks: Callbacks;
  #studio?: RunningStudio;
  #closed = false;

  constructor(directory: string, callbacks: Callbacks) {
    this.#directory = directory;
    this.#callbacks = callbacks;
  }

  async #dispatch(call: PlatformCall, signal: AbortSignal) {
    if (call.operation === 'authorize') return this.#callbacks.authorizeWorkspace(call.path);
    if (call.operation === 'analyze') return this.#callbacks.analyze(call.input, signal);
    return this.#callbacks.callTool(call.workspacePath, call.name, call.args, signal);
  }

  #start(): RunningStudio {
    const token = randomBytes(32).toString('hex');
    const child = spawn(process.execPath, [entry], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const calls = new Map<number, AbortController>();
    const startup = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const exited = new Promise<void>(resolve => child.once('close', () => {
      clearTimeout(startup);
      if (this.#studio?.child === child) this.#studio = undefined;
      for (const call of calls.values()) call.abort();
      calls.clear();
      resolve();
    }));
    const ready = new Promise<number>((resolve, reject) => {
      child.once('error', () => reject(unavailable()));
      child.once('close', () => reject(unavailable()));
      child.on('message', (message: StudioMessage) => {
        if (message.type === 'ready') {
          clearTimeout(startup);
          resolve(message.port);
          return;
        }
        const { id } = message;
        if (message.type === 'abort') {
          calls.get(id)?.abort();
          calls.delete(id);
          return;
        }
        if (this.#closed) return;
        const controller = new AbortController();
        calls.set(id, controller);
        void this.#dispatch(message.call, controller.signal).then(value => {
          if (!controller.signal.aborted) send(child, { type: 'result', id, value });
        }).catch(error => {
          if (controller.signal.aborted) return;
          const failure = error instanceof AppError ? error : new AppError('INTERNAL_ERROR', 'Platform request failed.', 500);
          send(child, { type: 'error', id, code: failure.code, message: failure.message, status: failure.status });
        }).finally(() => calls.delete(id));
      });
    });
    send(child, { type: 'start', token, directory: this.#directory });
    return { child, token, ready, exited };
  }

  async fetch(request: Request, session?: AbortSignal): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    if (!pathname.startsWith('/api/assistant/')) throw new AppError('NOT_FOUND', 'Unknown Studio endpoint.', 404);
    request.signal.throwIfAborted();
    session?.throwIfAborted();
    if (this.#closed) throw unavailable();
    const studio = this.#studio ??= this.#start();
    const port = await studio.ready;
    if (this.#closed || !studio.child.connected) throw unavailable();
    const headers = new Headers({ Authorization: `Bearer ${studio.token}` });
    const contentType = request.headers.get('Content-Type');
    if (contentType) headers.set('Content-Type', contentType);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 125_000);
    try {
      const init = {
        method: request.method, body: request.body, duplex: 'half' as const, headers,
        signal: AbortSignal.any([request.signal, deadline.signal, ...(session ? [session] : [])]), redirect: 'error' as const,
      };
      const response = await fetch(`http://127.0.0.1:${port}${pathname}${search}`, init);
      const outgoing = new Headers();
      for (const name of ['Content-Type', 'Cache-Control', 'X-Accel-Buffering']) {
        const value = response.headers.get(name);
        if (value) outgoing.set(name, value);
      }
      return new Response(response.body, { status: response.status, headers: outgoing });
    } catch {
      request.signal.throwIfAborted();
      session?.throwIfAborted();
      if (deadline.signal.aborted) throw new AppError('STUDIO_TIMEOUT', 'Studio request timed out.', 504, true);
      throw unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    const studio = this.#studio;
    if (this.#closed) return studio?.exited;
    this.#closed = true;
    if (!studio) return;
    send(studio.child, { type: 'close' });
    const timer = setTimeout(() => studio.child.kill('SIGKILL'), 5_000);
    try { await studio.exited; }
    finally { clearTimeout(timer); }
  }
}
