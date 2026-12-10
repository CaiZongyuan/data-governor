import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const executable = await readFile(new URL('../dist/latest-win-x64.txt', import.meta.url), 'utf8');
const dist = fileURLToPath(new URL('../dist', import.meta.url));
if (dirname(dirname(executable)) !== dist || basename(executable) !== 'Data Governor.exe') {
  throw new Error('Build a Windows Desktop package with pnpm desktop:package.');
}
const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: true });
child.once('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
child.unref();
