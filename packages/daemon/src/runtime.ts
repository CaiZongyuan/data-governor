import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createAdaptorServer } from '@hono/node-server';
import { protocolVersion } from '@data-governor/protocol';
import type { Health } from '@data-governor/protocol';
import { discoveryFile, loopback, writeDiscovery } from './discovery.ts';
import { createApp } from './http.ts';
import type { DaemonDependencies } from './http.ts';
import { acquireInstanceLock } from './instance-lock.ts';
import { WorkspaceHistory } from './workspace-history.ts';
import { Catalog } from '@data-governor/core';

export async function runDaemon(
  directory: string,
  dependencies: DaemonDependencies,
  shutdown: AbortController,
): Promise<void> {
  const lock = await acquireInstanceLock(directory);
  if (!lock) return;

  try {
    // Only the lock owner can remove an earlier instance's discovery record.
    await rm(discoveryFile(directory), { force: true });
    if (shutdown.signal.aborted) return;

    const catalog = dependencies.createCatalog();
    let workspaceHistory: WorkspaceHistory | undefined;
    try {
      workspaceHistory = new WorkspaceHistory(join(directory, 'workspaces.sqlite'));
      const health: Health = { protocolVersion, instanceId: randomUUID(), pid: process.pid };
      const token = randomBytes(32).toString('hex');
      const inFlight = new Set<Promise<void>>();
      let closeServices: (() => Promise<void>) | undefined;
      let host = '';
      const app = createApp({ health, token, authority: () => host, catalog, runQuery: dependencies.runQuery, shutdown, inFlight, workspaceHistory,
        platform: catalog instanceof Catalog ? catalog : undefined, runtimeDirectory: directory,
        onClose: close => { closeServices = close; },
        learningDirectory: join(directory, '..', 'Northstar') });
      const server = createAdaptorServer({
        fetch: app.fetch,
        hostname: loopback,
        overrideGlobalObjects: false,
        serverOptions: {
          requestTimeout: 30_000,
          headersTimeout: 10_000,
          keepAliveTimeout: 2_000,
          connectionsCheckingInterval: 1_000,
        },
      });

      try {
        const listening = once(server, 'listening');
        server.listen(0, loopback);
        await listening;
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Daemon failed to obtain a loopback port.');
        host = `${loopback}:${address.port}`;
        if (shutdown.signal.aborted) return;

        await writeDiscovery(directory, { ...health, token, port: address.port });
        if (!shutdown.signal.aborted) await once(shutdown.signal, 'abort');
      } finally {
        await closeServices?.();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        await Promise.allSettled(inFlight);
      }
    } finally {
      try {
        await catalog.close();
      } finally {
        workspaceHistory?.close();
      }
    }
  } finally {
    try {
      await rm(discoveryFile(directory), { force: true });
    } finally {
      lock.close();
    }
  }
}
