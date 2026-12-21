import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const windows = process.platform === 'win32';
export const mac = process.platform === 'darwin';
export const nativeTarget = process.platform + '-' + process.arch;
export const target = windows ? 'win-x64' : nativeTarget;
export const dist = fileURLToPath(new URL('../dist', import.meta.url));
export const marker = join(dist, 'latest-' + target + '.txt');
export const binary = mac ? 'Data Governor.app/Contents/MacOS/Electron' : windows ? 'Data Governor.exe' : 'data-governor';
export const resourcesPath = mac ? 'Data Governor.app/Contents/Resources' : 'resources';
export const nodeBinary = windows ? 'node.exe' : 'node';
