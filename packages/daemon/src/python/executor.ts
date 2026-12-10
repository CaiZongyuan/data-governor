import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PythonExecutor } from '@data-governor/core';
import { AppError, preparedPythonSchema, pythonDiagnosticsSchema, runSchema } from '@data-governor/protocol';

const supervisor = fileURLToPath(new URL('./supervisor.py', import.meta.url));
const receiptSchema = preparedPythonSchema.omit({ environmentSha256: true });
const candidateSchema = runSchema.shape.python.unwrap().shape.candidate.unwrap();
const metadataLimit = 1024 * 1024;
const bundleLimit = 2 * 1024 ** 3;

const supervisorErrors: Record<string, string> = {
  PYTHON_TIMEOUT: 'The Python job exceeded its deadline.',
  PYTHON_CANCELLED: 'The Python job was cancelled.',
  PYTHON_SCRIPT_FAILED: 'The Python script exited with an error. See the Run diagnostics.',
  PYTHON_FILE_LIMIT: 'A Python input, output or manifest exceeds its allowed size.',
  PYTHON_FILE_CHANGED: 'A staged Python file disagrees with its expected fingerprint.',
  PYTHON_INVALID_PATH: 'A Python handoff path is missing or is not a regular file or directory.',
  PYTHON_INVALID_MANIFEST: 'The Python script must produce the expected candidate and manifest.',
  PYTHON_INTERPRETER_LAYOUT: 'The interpreter must be a standalone Windows CPython installation.',
  PYTHON_DEPENDENCY_PREPARATION_FAILED: 'uv could not validate the script lock or install its locked wheels.',
  PYTHON_UV_VERSION: 'The approved uv executable did not identify its version.',
  PYTHON_SUPERVISOR_FAILED: 'The Windows Python supervisor did not complete.',
};

function supervisorError(code = 'PYTHON_SUPERVISOR_FAILED'): AppError {
  if (!Object.hasOwn(supervisorErrors, code)) code = 'PYTHON_SUPERVISOR_FAILED';
  return new AppError(code, supervisorErrors[code], 422);
}

function invalidBundle(): AppError {
  return new AppError('PYTHON_ENVIRONMENT_CHANGED', 'The prepared Python bundle is missing or differs from the approved digest.', 409);
}

async function directory(path: string, create = false): Promise<string> {
  if (create) {
    try {
      await mkdir(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (!(await lstat(path)).isDirectory()) throw supervisorError('PYTHON_INVALID_PATH');
  return path;
}

async function localFile(path: string, extension: string): Promise<string> {
  if (!/^[a-z]:[\\/]/i.test(path) || extname(path).toLowerCase() !== extension) throw supervisorError('PYTHON_INVALID_PATH');
  const canonical = await realpath(path).catch(() => { throw supervisorError('PYTHON_INVALID_PATH'); });
  if (!/^[a-z]:[\\/]/i.test(canonical) || !(await lstat(canonical)).isFile()) throw supervisorError('PYTHON_INVALID_PATH');
  return canonical;
}

async function smallFile(path: string, limit: number): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.size > limit) throw supervisorError('PYTHON_FILE_LIMIT');
  const handle = await open(path, 'r');
  try {
    const data = Buffer.alloc(entry.size + 1);
    const { bytesRead } = await handle.read(data);
    if (bytesRead !== entry.size) throw supervisorError('PYTHON_FILE_CHANGED');
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function treeDigest(root: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  let total = 0;
  let entries = 0;
  async function visit(path: string, relative: string): Promise<void> {
    signal.throwIfAborted();
    if (++entries > 30_000) throw supervisorError('PYTHON_FILE_LIMIT');
    const info = await lstat(path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory']));
      for (const name of (await readdir(path)).sort()) await visit(join(path, name), `${relative}/${name}`);
      return;
    }
    if (!info.isFile()) throw supervisorError('PYTHON_INVALID_PATH');
    if (total + info.size > bundleLimit) throw supervisorError('PYTHON_FILE_LIMIT');
    hash.update(JSON.stringify([relative, info.size]));
    let size = 0;
    if (info.size) {
      for await (const chunk of createReadStream(path, { end: info.size - 1, signal })) {
        hash.update(chunk);
        size += chunk.length;
      }
    }
    const after = await lstat(path);
    if (!after.isFile() || size !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ino !== info.ino) {
      throw supervisorError('PYTHON_FILE_CHANGED');
    }
    total += size;
  }
  await visit(root, '');
  return hash.digest('hex');
}

interface SupervisorReply {
  error?: string;
  pythonVersion?: string;
  uvVersion?: string;
  diagnostics?: unknown;
  candidate?: unknown;
}

async function supervise(executable: string, cwd: string, settings: object, signal: AbortSignal): Promise<SupervisorReply> {
  signal.throwIfAborted();
  const child = spawn(executable, ['-I', '-S', '-B', '-u', '-X', 'utf8', supervisor,
    JSON.stringify({ ...settings, parentPid: process.pid })], {
    cwd, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true,
  });
  let bytes = 0;
  const reply: Buffer[] = [];
  const stop = () => child.stdin.end();
  child.stdin.on('error', () => {});
  child.stderr.resume();
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= 4096) reply.push(chunk);
    else stop();
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (exit !== 0 || bytes > 4096) throw supervisorError();
    return JSON.parse(Buffer.concat(reply).toString('utf8'));
  } catch {
    signal.throwIfAborted();
    throw supervisorError();
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export function windowsPythonExecutor(): PythonExecutor | undefined {
  if (process.platform !== 'win32' || process.arch !== 'x64') return undefined;
  return {
    async prepare(workspace, input, signal) {
      const source = await localFile(input.scriptPath, '.py');
      const script = await smallFile(source, metadataLimit);
      if (digest(script) !== input.scriptSha256) throw supervisorError('PYTHON_FILE_CHANGED');
      if (!input.dependencies && /^#[\t ]*\/\/\/\s*script\s*$/m.test(script.toString('utf8'))) {
        throw new AppError('PYTHON_LOCK_REQUIRED', 'A PEP 723 script requires uv and an approved adjacent .py.lock.', 422);
      }
      const python = await localFile(input.interpreterPath, '.exe');
      const root = dirname(python);
      if (basename(python).toLowerCase() !== 'python.exe' || !(await lstat(join(root, 'Lib', 'os.py')).catch(() => undefined))?.isFile()) {
        throw supervisorError('PYTHON_INTERPRETER_LAYOUT');
      }
      const metadata = await directory(join(workspace.path, '.opendata'));
      const registry = await directory(join(metadata, 'python'), true);
      const stages = await directory(join(await directory(join(metadata, 'staging')), 'python'), true);
      const environmentId = randomUUID();
      const stage = await directory(join(stages, environmentId), true);
      try {
        const bundle = await directory(join(stage, 'bundle'), true);
        const runtime = join(bundle, 'runtime');
        const executable = join(runtime, 'python.exe');
        const originalDigest = await treeDigest(root, signal);
        await cp(root, runtime, { recursive: true, force: false, errorOnExist: true });
        if (await treeDigest(runtime, signal) !== originalDigest) throw supervisorError('PYTHON_FILE_CHANGED');
        const interpreterSha256 = digest(await smallFile(executable, 32 * metadataLimit));
        await writeFile(join(bundle, 'script.py'), script, { flag: 'wx' });
        let uv: string | undefined;
        let uvSha256: string | undefined;
        if (input.dependencies) {
          const lock = await smallFile(`${source}.lock`, metadataLimit);
          if (digest(lock) !== input.dependencies.lockSha256) throw supervisorError('PYTHON_FILE_CHANGED');
          await writeFile(join(bundle, 'script.py.lock'), lock, { flag: 'wx' });
          uv = join(stage, 'uv.exe');
          const uvBytes = await smallFile(await localFile(input.dependencies.uvPath, '.exe'), 128 * metadataLimit);
          await writeFile(uv, uvBytes, { flag: 'wx' });
          uvSha256 = digest(uvBytes);
        }
        const reply = await supervise(executable, stage, { mode: 'prepare', uv, timeoutMs: 180_000 }, signal);
        signal.throwIfAborted();
        if (reply.error) throw supervisorError(reply.error);
        const receipt = receiptSchema.parse({
          environmentId, interpreterSha256, platform: 'win32', architecture: 'x64', pythonVersion: reply.pythonVersion,
          scriptSha256: input.scriptSha256, lockSha256: input.dependencies?.lockSha256, uvVersion: reply.uvVersion, uvSha256,
          preparedBy: input.preparedBy, preparedAt: new Date().toISOString(),
        });
        await writeFile(join(bundle, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', flush: true });
        const environmentSha256 = await treeDigest(bundle, signal);
        signal.throwIfAborted();
        await rename(bundle, join(registry, environmentId));
        return { ...receipt, environmentSha256 };
      } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 3 });
      }
    },

    async execute({ workspace, runId, provenance, filePath, outputPath, signal, record }) {
      const metadata = await directory(join(workspace.path, '.opendata'));
      let bundle: string;
      let runtime;
      try {
        const registry = await directory(join(metadata, 'python'));
        bundle = await directory(join(registry, provenance.environmentId));
        const environmentSha256 = await treeDigest(bundle, signal);
        if (environmentSha256 !== provenance.environmentSha256) throw invalidBundle();
        const receipt = receiptSchema.parse(JSON.parse((await smallFile(join(bundle, 'receipt.json'), 4096)).toString()));
        if (receipt.environmentId !== provenance.environmentId || receipt.scriptSha256 !== provenance.scriptSha256) throw invalidBundle();
        runtime = { ...receipt, environmentSha256 };
      } catch {
        signal.throwIfAborted();
        throw invalidBundle();
      }
      record({ runtime });
      const stages = await directory(join(await directory(join(metadata, 'staging')), 'python'), true);
      const stage = join(stages, runId);
      await mkdir(stage);
      try {
        const reply = await supervise(join(bundle, 'runtime', 'python.exe'), stage, {
          mode: 'run', source: filePath, target: outputPath, script: join(bundle, 'script.py'),
          input: { sha256: provenance.inputSha256, bytes: provenance.inputBytes },
          packages: runtime.lockSha256 ? join(bundle, 'packages') : '', timeoutMs: provenance.timeoutMs, seed: provenance.seed,
        }, signal);
        if (reply.diagnostics) record({ diagnostics: pythonDiagnosticsSchema.parse(reply.diagnostics) });
        signal.throwIfAborted();
        if (reply.error) throw supervisorError(reply.error);
        record({ candidate: candidateSchema.parse(reply.candidate) });
      } finally {
        await rm(stage, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  };
}
