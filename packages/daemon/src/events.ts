import { setTimeout as delay } from 'node:timers/promises';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';

const pollInterval = 500;

export async function workspaceEvents(c: Context, shutdown: AbortSignal, list: () => Promise<WorkspaceContents>): Promise<Response> {
  const initial = await list();
  const data = JSON.stringify({ workspaceId: initial.workspace.id });
  return streamSSE(c, async stream => {
    const disconnect = new AbortController();
    stream.onAbort(() => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, shutdown]);
    const stop = () => stream.abort();
    if (signal.aborted) return;
    signal.addEventListener('abort', stop, { once: true });
    try {
      // Every connection, including a reconnect, tells the client to fetch current contents.
      let snapshot = JSON.stringify(initial);
      await stream.writeSSE({ event: 'update', data });
      while (!signal.aborted) {
        await delay(pollInterval, undefined, { signal });
        const next = JSON.stringify(await list());
        if (next === snapshot || signal.aborted) continue;
        snapshot = next;
        await stream.writeSSE({ event: 'update', data });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  });
}
