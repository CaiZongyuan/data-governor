import { link, lstat, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { AppError, queryInputSchema } from '@data-governor/protocol';
import type { Parameter } from '@data-governor/protocol';
import { quotedString, StatementType } from '@duckdb/node-api';
import { bindParameters, duckDBPath, invalidStatement, isLocalParquetPath, prepareSelect, withDataset } from './runtime.ts';
import type { DatasetFiles } from './runtime.ts';
import { startsWithSelectOrWith, withoutTerminator } from './sql.ts';

const transformOptions = queryInputSchema.pick({ sql: true, parameters: true });

function outputExists(): AppError {
  return new AppError('OUTPUT_EXISTS', 'The transform output path already exists.', 409);
}

async function resolveOutputPath(filePath: string): Promise<string> {
  const path = resolve(filePath);
  if (!isLocalParquetPath(path)) {
    throw new AppError('INVALID_OUTPUT_PATH', 'Expected a local Parquet output path.');
  }
  const parent = await realpath(dirname(path));
  const canonical = join(parent, basename(path));
  if (!isLocalParquetPath(canonical)) {
    throw new AppError('INVALID_OUTPUT_PATH', 'Expected a local Parquet output path.');
  }
  try {
    await lstat(canonical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return canonical;
    throw error;
  }
  throw outputExists();
}

/** The caller supplies the managed input path and a new path in its scratch directory. */
export async function transformDataset(input: DatasetFiles & {
  outputPath: string;
  sql: string;
  parameters: Parameter[];
  signal?: AbortSignal;
}): Promise<void> {
  const { signal } = input;
  signal?.throwIfAborted();
  const validated = transformOptions.safeParse({ sql: input.sql, parameters: input.parameters });
  if (!validated.success) {
    throw new AppError('INVALID_QUERY', validated.error.issues.map(issue => issue.message).join('. '));
  }
  const { sql, parameters } = validated.data;
  if (sql.includes('\0') || !startsWithSelectOrWith(sql)) {
    throw new AppError('INVALID_QUERY', invalidStatement);
  }

  try {
    const outputPath = await resolveOutputPath(input.outputPath);
    const scratch = await mkdtemp(join(dirname(outputPath), '.transform-'));
    const stagedPath = join(scratch, 'data.parquet');
    try {
      await withDataset({ ...input, outputPath: stagedPath }, async connection => {
        const select = await prepareSelect(connection, sql);
        select.destroySync();
        signal?.throwIfAborted();

        const path = quotedString(duckDBPath(stagedPath));
        const statements = await connection.extractStatements(`COPY (${withoutTerminator(sql)}\n) TO ${path} (FORMAT PARQUET)`);
        if (statements.count !== 1) throw new AppError('INVALID_QUERY', invalidStatement);
        const copy = await statements.prepare(0);
        try {
          if (copy.statementType !== StatementType.COPY) throw new AppError('INVALID_QUERY', invalidStatement);
          bindParameters(copy, parameters);
          signal?.throwIfAborted();
          await copy.run();
        } finally {
          copy.destroySync();
        }
      });
      signal?.throwIfAborted();
      // A hard link publishes the complete file and fails if a competing writer has claimed the path.
      await link(stagedPath, outputPath);
    } finally {
      await rm(stagedPath, { force: true });
      await rmdir(scratch);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw outputExists();
    throw new AppError('TRANSFORM_FAILED', error instanceof Error ? error.message : 'DuckDB transform failed.');
  }
}
