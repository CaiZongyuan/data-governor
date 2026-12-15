import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackage } from '@electron/asar';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { build } from 'esbuild';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Build the Windows x64 package with x64 Node.js on Windows.');
}

const require = createRequire(import.meta.url);
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const shell = fileURLToPath(new URL('../src/', import.meta.url));
const studio = fileURLToPath(new URL('../../studio/dist', import.meta.url));
const electron = require('electron');
const electronVersion = require('electron/package.json').version;
if ((await readFile(join(dirname(electron), 'version'), 'utf8')).trim() !== electronVersion) {
  throw new Error('The Electron binary version must match the locked dependency.');
}

await mkdir(dist, { recursive: true });
const output = await mkdtemp(join(dist, 'win-x64-'));
if (dirname(output) !== dist) throw new Error('The package must be built under Desktop dist.');
const unpackedApp = join(output, '.app');
const executable = join(output, 'Data Governor.exe');
const resources = join(output, 'resources');
const backend = join(resources, 'backend');
const daemon = 'packages/daemon/src/main.mjs';
const studioServer = 'apps/studio-server/src/main.mjs';
const daemonSource = require.resolve('@data-governor/daemon/main');
const studioServerSource = fileURLToPath(new URL('../../studio-server/src/main.ts', import.meta.url));
const bundle = { bundle: true, platform: 'node', target: 'node24', format: 'esm' };

try {
  await cp(dirname(electron), output, { recursive: true, filter: source => !source.endsWith('default_app.asar') });
  await rename(join(output, 'electron.exe'), executable);
  await build({ ...bundle, entryPoints: [join(shell, 'main.ts')], outfile: join(unpackedApp, 'main.mjs'), external: ['electron'] });
  await writeFile(join(unpackedApp, 'package.json'), JSON.stringify({ name: 'data-governor', productName: 'Data Governor', main: 'main.mjs' }));
  await createPackage(unpackedApp, join(resources, 'app.asar'));
  await rm(unpackedApp, { recursive: true });
  await flipFuses(executable, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });

  await build({
    ...bundle,
    entryPoints: {
      'launch': join(shell, 'launch.ts'), [daemon.slice(0, -4)]: daemonSource,
      [studioServer.slice(0, -4)]: studioServerSource,
    },
    outdir: backend,
    outExtension: { '.js': '.mjs' },
    external: ['@duckdb/node-api', 'opendal', 'esbuild', 'react', 'react-reconciler', 'scheduler'],
    banner: { js: "const require = process.getBuiltinModule('node:module').createRequire(import.meta.url);" },
  });
  // Keep the Client's daemon self-resolution and the Daemon's relative Studio path.
  await writeFile(join(backend, 'package.json'), JSON.stringify({ name: '@data-governor/daemon', exports: { './main': `./${daemon}` } }));
  // The executor resolves its Python files relative to the bundled Daemon entry.
  for (const filename of ['supervisor.py', 'windows_job.py']) {
    await cp(join(dirname(daemonSource), 'python', filename), join(backend, dirname(daemon), filename));
  }
  await cp(studio, join(backend, 'apps/studio/dist'), { recursive: true });
  const node = dirname(require.resolve('node-win-x64/package.json'));
  await cp(join(node, 'bin/node.exe'), join(backend, 'node.exe'));
  for (const entry of ['launch.mjs', daemon, studioServer]) {
    execFileSync(join(backend, 'node.exe'), ['--check', join(backend, entry)], { windowsHide: true });
  }

  const daemonRequire = createRequire(daemonSource);
  const compiler = daemonRequire.resolve('esbuild/package.json');
  const reconciler = daemonRequire.resolve('react-reconciler/package.json');
  const runtimePackages = [
    compiler,
    createRequire(compiler).resolve('@esbuild/win32-x64/package.json'),
    daemonRequire.resolve('react/package.json'),
    reconciler,
    createRequire(reconciler).resolve('scheduler/package.json'),
  ];
  for (const manifest of runtimePackages) {
    const directory = dirname(manifest);
    const { name } = JSON.parse(await readFile(manifest, 'utf8'));
    await cp(directory, join(backend, 'node_modules', name), {
      recursive: true,
      filter: source => source === directory || basename(source) !== 'node_modules',
    });
  }

  const ducks = join(backend, 'node_modules', '@duckdb');
  const api = require.resolve('@duckdb/node-api/package.json');
  const bindings = createRequire(api).resolve('@duckdb/node-bindings/package.json');
  const windowsBindings = createRequire(bindings).resolve('@duckdb/node-bindings-win32-x64/package.json');
  for (const manifest of [api, bindings, windowsBindings]) {
    const directory = dirname(manifest);
    await cp(directory, join(ducks, basename(directory)), {
      recursive: true,
      filter: source => source === directory || basename(source) !== 'node_modules',
    });
  }
  const opendal = require.resolve('opendal/package.json');
  const s3Binding = createRequire(opendal).resolve('@opendal/lib-win32-x64-msvc/package.json');
  await cp(dirname(opendal), join(backend, 'node_modules', 'opendal'), { recursive: true });
  await cp(dirname(s3Binding), join(backend, 'node_modules', '@opendal', 'lib-win32-x64-msvc'), { recursive: true });

  await writeFile(join(output, 'Start Data Governor Preview.cmd'), [
    '@echo off', 'setlocal', 'set "DG_HOME=%LOCALAPPDATA%\\DataGovernor-Preview"',
    'start "" "%~dp0Data Governor.exe"', '',
  ].join('\r\n'));

  // A Daemon can still be using any earlier build, so each build has its own directory.
  const marker = join(output, 'executable.txt');
  await writeFile(marker, executable);
  await rename(marker, join(dist, 'latest-win-x64.txt'));
  console.log(executable);
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}
