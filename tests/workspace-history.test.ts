import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { studioRoutes } from '@data-governor/protocol/studio';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));

test('Studio discovers workspaces from another Daemon and preserves history after restart', { timeout: 60_000 }, async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-workspace-history-'));
  const parent = join(root, 'projects');
  const archived = join(parent, '2024', 'demo');
  const moved = join(root, 'relocated');
  const originalHome = join(root, 'original-daemon');
  const studioHome = join(root, 'studio-daemon');
  const cliCall = async (daemonHome: string, ...args: string[]) => {
    const { stdout } = await run(process.execPath, [cli, '--json', ...args], {
      env: { ...process.env, DG_HOME: daemonHome, DG_AGENT_TOKEN: undefined }, windowsHide: true, timeout: 20_000,
    });
    return JSON.parse(stdout);
  };

  async function studioSession() {
    const launch = new URL((await cliCall(studioHome, 'studio', 'open')).url);
    const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
    const redeemed = await fetch(new URL(studioRoutes.session, launch.origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launch.origin }, body: JSON.stringify({ ticket }),
    });
    assert.equal(redeemed.status, 204);
    const cookie = redeemed.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);
    const request = (path: string, body?: unknown, authorization?: string) => fetch(new URL(path, launch.origin), {
      method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json', Origin: launch.origin,
        ...(authorization ? { Authorization: `Bearer ${authorization}` } : { Cookie: cookie }),
      },
    });
    return { request };
  }

  try {
    const workspace = await cliCall(originalHome, 'workspace', 'create', archived);
    await cliCall(originalHome, 'daemon', 'stop');
    await mkdir(join(parent, 'unrelated'));
    await writeFile(join(parent, 'unrelated', 'workspace.json'), JSON.stringify({ id: workspace.id }));

    const { request } = await studioSession();
    assert.deepEqual(await (await request(studioRoutes.workspaceHistory)).json(), []);
    const result = await request(studioRoutes.discoverWorkspaces, { path: parent });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { workspaces: [workspace], truncated: false });
    const grant = await cliCall(studioHome, 'agent', 'token', '--workspace', archived);
    assert.equal((await request(studioRoutes.workspaceHistory, undefined, grant.token)).status, 403);
    assert.equal((await request(studioRoutes.discoverWorkspaces, { path: parent }, grant.token)).status, 403);

    const before = await cliCall(studioHome, 'daemon', 'status');
    await cliCall(studioHome, 'daemon', 'stop');
    const { request: afterRestart } = await studioSession();
    const after = await cliCall(studioHome, 'daemon', 'status');
    assert.notEqual(after.instanceId, before.instanceId);
    assert.deepEqual(await (await afterRestart(studioRoutes.workspaceHistory)).json(), [workspace]);
    await rename(archived, moved);
    assert.deepEqual(await (await afterRestart(studioRoutes.workspaceHistory)).json(), []);
    const opened = await afterRestart(studioRoutes.contents, { workspacePath: moved });
    assert.equal(opened.status, 200);
    assert.deepEqual(await (await afterRestart(studioRoutes.workspaceHistory)).json(), [{ ...workspace, path: moved }]);
  } finally {
    await cliCall(studioHome, 'daemon', 'stop').catch(() => {});
    await cliCall(originalHome, 'daemon', 'stop').catch(() => {});
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
