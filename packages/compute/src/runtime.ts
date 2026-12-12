import { realpath, stat } from 'node:fs/promises';
import { extname, parse, resolve } from 'node:path';
import { AppError } from '@data-governor/protocol';
import type { Parameter } from '@data-governor/protocol';
import { DOUBLE, DuckDBInstance, quotedIdentifier, quotedString, StatementType } from '@duckdb/node-api';
import type { DuckDBConnection, DuckDBPreparedStatement } from '@duckdb/node-api';

export const invalidStatement = 'Expected one read-only SELECT or WITH statement.';

export function isLocalParquetPath(path: string): boolean {
  const root = parse(path).root;
  return (process.platform !== 'win32' || /^[A-Z]:[\\/]$/i.test(root)) &&
    extname(path).toLowerCase() === '.parquet' &&
    !/[:\0*?[\]]/.test(path.slice(root.length));
}

export function duckDBPath(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

export async function resolveParquetPath(filePath: string): Promise<string> {
  const path = resolve(filePath);
  if (isLocalParquetPath(path)) {
    try {
      const canonical = await realpath(path);
      if (isLocalParquetPath(canonical) && (await stat(canonical)).isFile()) {
        return duckDBPath(canonical);
      }
    } catch {
      throw new AppError('INVALID_PARQUET_PATH', 'Cannot access the local Parquet file.');
    }
  }
  throw new AppError('INVALID_PARQUET_PATH', 'Expected a local Parquet file.');
}

export function createInstance(threads = '2'): Promise<DuckDBInstance> {
  return DuckDBInstance.create(':memory:', {
    allow_community_extensions: 'false',
    allow_persistent_secrets: 'false',
    allow_unsigned_extensions: 'false',
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    memory_limit: '256MiB',
    threads,
    max_temp_directory_size: '0B',
  });
}

export interface DatasetFiles {
  filePath: string;
  inputs?: { alias: string; filePath: string }[];
}

export async function scopeDataset(connection: DuckDBConnection, path: string, outputPath?: string,
  inputs: { alias: string; path: string }[] = []): Promise<void> {
  const paths = [path, ...inputs.map(input => input.path)];
  if (outputPath) paths.push(quotedString(duckDBPath(outputPath)));
  await connection.run(`SET allowed_paths = [${paths.join(', ')}]`);
  await connection.run('SET enable_external_access = false');
  await connection.run('SET lock_configuration = true');
  for (const source of [{ alias: 'data', path }, ...inputs]) {
    await connection.run(`CREATE TEMP VIEW ${quotedIdentifier(source.alias)} AS SELECT * FROM read_parquet(${source.path})`);
  }
}

export async function prepareSelect(connection: DuckDBConnection, sql: string): Promise<DuckDBPreparedStatement> {
  const statements = await connection.extractStatements(sql);
  if (statements.count !== 1) throw new AppError('INVALID_QUERY', invalidStatement);
  const statement = await statements.prepare(0);
  if (statement.statementType !== StatementType.SELECT) {
    statement.destroySync();
    throw new AppError('INVALID_QUERY', invalidStatement);
  }
  return statement;
}

export function bindParameters(statement: DuckDBPreparedStatement, parameters: Parameter[]): void {
  if (statement.parameterCount !== parameters.length || parameters.some(
    (_, index) => statement.parameterName(index + 1) !== String(index + 1),
  )) {
    throw new AppError('INVALID_QUERY', 'Supply one value for each positional SQL parameter.');
  }
  parameters.forEach((value, index) => {
    // Neo infers BIGINT for integral numbers even when they exceed its range.
    const type = typeof value === 'number' && !Number.isSafeInteger(value) ? DOUBLE : undefined;
    statement.bindValue(index + 1, value, type);
  });
}

export async function withDataset<T>(
  input: DatasetFiles & { outputPath?: string; signal?: AbortSignal },
  operation: (connection: DuckDBConnection) => Promise<T>,
): Promise<T> {
  const { signal } = input;
  signal?.throwIfAborted();
  const path = quotedString(await resolveParquetPath(input.filePath));
  const inputs = await Promise.all((input.inputs ?? []).map(async source => ({
    alias: source.alias, path: quotedString(await resolveParquetPath(source.filePath)),
  })));
  // Parallel Parquet writes for wide tables can exhaust the fixed DuckDB buffer budget.
  const instance = await createInstance(input.outputPath ? '1' : '2');
  try {
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      signal?.throwIfAborted();
      await scopeDataset(connection, path, input.outputPath, inputs);
      signal?.throwIfAborted();
      const result = await operation(connection);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
