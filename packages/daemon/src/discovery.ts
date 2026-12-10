import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppError, healthSchema } from '@data-governor/protocol';
import { z } from 'zod';

export const loopback = '127.0.0.1';
const discoverySchema = healthSchema.extend({
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Discovery = z.infer<typeof discoverySchema>;

export function runtimeDirectory(): string {
  const home = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DataGovernor')
    : join(homedir(), '.data-governor');
  return resolve(process.env.DG_HOME || home, 'runtime');
}

export function discoveryFile(directory: string): string {
  return join(directory, 'daemon.json');
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function checkRuntimeDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new AppError('UNSAFE_RUNTIME_DIRECTORY', 'The daemon runtime directory must be private to the current user.', 500);
  }
}

export async function readDiscovery(directory: string): Promise<Discovery | null> {
  const path = discoveryFile(directory);
  let contents: string;
  try {
    await checkRuntimeDirectory(directory);
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4096) return null;
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) {
      throw new AppError('UNSAFE_DISCOVERY_FILE', 'The daemon discovery file must be private to the current user.', 500);
    }
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return null;
  }
  const parsed = discoverySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function writeDiscovery(directory: string, record: Discovery): Promise<void> {
  const path = discoveryFile(directory);
  const temp = join(directory, `.daemon-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(discoverySchema.parse(record)), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
