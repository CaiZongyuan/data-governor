import { DuckLakeManagedTables, profileDataset, queryS3Parquet, runQuery, transformDataset, verifyDataset } from '@data-governor/compute';
import { createRemoteSourceAdapter } from '@data-governor/compute/sources';
import { Catalog } from '@data-governor/core';
import { S3Storage } from '@data-governor/storage/s3';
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
  const s3Storage = new S3Storage();
  await runDaemon(runtimeDirectory(), {
    createCatalog: () => new Catalog({
      profileDataset, runQuery, transformDataset, verifyDataset, python: windowsPythonExecutor(),
      remoteSources: createRemoteSourceAdapter(process.env, s3Storage), s3Storage, queryS3: queryS3Parquet,
    },
      extensionPath ? new DuckLakeManagedTables(extensionPath) : undefined),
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
