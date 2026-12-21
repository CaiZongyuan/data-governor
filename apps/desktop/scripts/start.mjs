import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { binary, dist, marker, target } from './platform.mjs';

const executable = await readFile(marker, 'utf8');
const [folder] = relative(dist, executable).split(/[\\/]/);
if (!folder.startsWith(target + '-') || executable !== join(dist, folder, binary)) {
  throw new Error('Build a Desktop package with pnpm desktop:package.');
}
const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: true });
child.once('error', error => {
  console.error(error.message);
  process.exitCode = 1;
});
child.unref();
