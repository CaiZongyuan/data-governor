import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from 'pg';

const exec = promisify(execFile);

async function loopbackPort(): Promise<number> {
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

export async function startPostgresFixture(t: TestContext, bin: string) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, 'dg-postgres-fixture-'));
  const data = join(root, 'data');
  const passwordFile = join(root, 'admin-password');
  const password = randomUUID();
  const host = '127.0.0.1';
  const port = await loopbackPort();
  let starting = false;
  const run = async (name: string, ...args: string[]) => exec(join(resolve(bin), `${name}${process.platform === 'win32' ? '.exe' : ''}`), args, {
    timeout: 30_000, windowsHide: true,
  });
  t.after(async () => {
    try {
      if (starting) await run('pg_ctl', 'stop', '-D', data, '-m', 'immediate', '-w', '-t', '10');
    } finally {
      assert.equal(dirname(root), temp);
      await rm(root, { recursive: true, maxRetries: 3, force: true });
    }
  });
  await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
  await run('initdb', '-D', data, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${passwordFile}`, '--no-locale', '-E', 'UTF8');
  starting = true;
  await run('pg_ctl', 'start', '-D', data, '-l', join(root, 'server.log'), '-w', '-t', '15', '-o', `-h ${host} -p ${port}`);
  const sql = async (text: string) => {
    const client = new Client({ host, port, user: 'postgres', database: 'postgres', password, ssl: false, connectionTimeoutMillis: 5000 });
    await client.connect();
    try {
      await client.query(text);
    } finally {
      await client.end();
    }
  };
  return { port, sql };
}
