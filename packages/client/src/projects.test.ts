import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createProjectClient } from '@data-governor/client/projects';
import { projectRoutes } from '@data-governor/protocol/project';
import type { Project } from '@data-governor/protocol/project';

test('headless project client uses the host transport, preserves its workspace and checks responses', async () => {
  const workspacePath = 'D:/workspace';
  const id = randomUUID();
  const project: Project = { id, name: 'Store sales', description: '', revision: 1, bindings: {},
    createdAt: new Date().toISOString(), views: [], metrics: [], analyses: [], automations: [] };
  const requests: Request[] = [];
  const client = createProjectClient({
    endpoint: 'https://host.test/platform', workspacePath, token: 'workspace-token',
    fetch: async (url, options) => {
      const request = new Request(url, options);
      requests.push(request);
      if (request.url.endsWith(projectRoutes.list)) return Response.json([project]);
      if (request.url.endsWith(projectRoutes.history)) return Response.json({});
      if (request.url.endsWith(projectRoutes.register)) return Response.json({
        code: 'REVISION_CONFLICT', message: 'Base revision changed.', retryable: false,
      }, { status: 409 });
      return Response.json(project);
    },
  });
  assert.deepEqual(await client.list(), [project]);
  assert.deepEqual(await client.get(id, 1), project);
  const request = requests[1];
  assert.equal(request.url, `https://host.test/platform${projectRoutes.get}`);
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('Authorization'), 'Bearer workspace-token');
  assert.deepEqual(await request.json(), { workspacePath, id, revision: 1 });
  const forwarded = { workspacePath: 'D:/other', name: 'Store sales' };
  await client.create(forwarded);
  assert.deepEqual(await requests[2].json(), { workspacePath, name: forwarded.name });
  await assert.rejects(client.register(id, 1), { code: 'REVISION_CONFLICT', status: 409 });
  await assert.rejects(client.history(id), { code: 'INVALID_DAEMON_RESPONSE' });
  assert.throws(() => client.get('invalid'), { code: 'INVALID_INPUT' });
  assert.equal(requests.length, 5);
});
