import { DuckLakeManagedTables, profileDataset, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { createRemoteSourceAdapter } from '@data-governor/compute/sources';
import { Catalog } from '@data-governor/core';
import { runtimeDirectory } from './discovery.ts';
import { windowsPythonExecutor } from './python/executor.ts';
import { runDaemon } from './runtime.ts';

const shutdown = new AbortController();
const terminate = () => shutdown.abort();
process.on('SIGINT', terminate);
process.on('SIGTERM', terminate);
if (process.platform === 'win32') process.on('SIGBREAK', terminate);

try {
  const extensionPath = process.env.DG_DUCKLAKE_EXTENSION;
  await runDaemon(runtimeDirectory(), {
    createCatalog: () => new Catalog({
      profileDataset, runQuery, transformDataset, verifyDataset,
      python: windowsPythonExecutor(), remoteSources: createRemoteSourceAdapter(),
    }, extensionPath ? new DuckLakeManagedTables(extensionPath) : undefined),
    runQuery,
  }, shutdown);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  process.off('SIGINT', terminate);
  process.off('SIGTERM', terminate);
  if (process.platform === 'win32') process.off('SIGBREAK', terminate);
}
