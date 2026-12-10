import { stat } from 'node:fs/promises';
import { quotedIdentifier, quotedString } from '@duckdb/node-api';
import { AppError } from '@data-governor/protocol';
import type { RemoteSource } from '@data-governor/protocol/sources';
import { S3Storage } from '@data-governor/storage/s3';
import { runQuery } from '../index.ts';
import type { ReadQuery } from '../index.ts';
import { queryS3Parquet } from '../s3.ts';
import { createInstance, duckDBPath } from '../runtime.ts';
import { downloadHttpSource, httpSourceUrl, validateHttpSource } from './http.ts';
import { exportPostgresSource, postgresProfile } from './postgres.ts';
import type { ExportColumn } from './postgres.ts';
import { sourceByteLimit, sourceRowLimit, sourceTimeLimit, sourceTooLarge } from './transfer.ts';

async function convertCsv(csv: string, parquet: string, columns: ExportColumn[], rowCount: number, signal: AbortSignal) {
  const input = quotedString(duckDBPath(csv));
  const output = quotedString(duckDBPath(parquet));
  const instance = await createInstance('1');
  try {
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      signal.throwIfAborted();
      await connection.run(`SET allowed_paths = [${input}, ${output}]`);
      await connection.run('SET enable_external_access = false');
      await connection.run('SET lock_configuration = true');
      const types = columns.map(({ name, type }) => `${quotedString(name)}: ${quotedString(type)}`).join(', ');
      const empty = columns.map(({ name, type }) => `CAST(NULL AS ${type}) AS ${quotedIdentifier(name)}`).join(', ');
      const select = rowCount === 0 ? `SELECT ${empty} WHERE false` : `SELECT * FROM read_csv(${input},
        columns = {${types}}, auto_detect = false, header = false, delim = ',', quote = '"', escape = '"',
        nullstr = '\\N', allow_quoted_nulls = false, parallel = false, strict_mode = true,
        max_line_size = 33554432, buffer_size = 67108864)`;
      signal.throwIfAborted();
      const result = await connection.run(`COPY (${select}) TO ${output} (FORMAT PARQUET)`);
      const [[written]] = await result.getRowsJS();
      if (Number(written) !== rowCount) throw new Error('Unexpected row count');
      if ((await stat(parquet)).size > sourceByteLimit) throw sourceTooLarge();
    } finally {
      signal.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

const s3PreviewMaxBytes = 64 * 1024 ** 2;

export function createRemoteSourceAdapter(env: NodeJS.ProcessEnv = process.env, s3 = new S3Storage(env)) {
  let active = 0;

  async function transfer<T>(shutdown: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (active >= 4) throw new AppError('SOURCE_BUSY', 'Four remote source operations are already in progress.', 409, true);
    active++;
    const deadline = AbortSignal.timeout(sourceTimeLimit);
    const signal = AbortSignal.any([deadline, shutdown]);
    try {
      signal.throwIfAborted();
      return await run(signal);
    } catch (error) {
      if (shutdown.aborted) throw new AppError('DAEMON_STOPPING', 'The daemon is shutting down.', 503, true);
      if (deadline.aborted) throw new AppError('SOURCE_TIMEOUT', 'The remote source operation exceeded 20 seconds.', 504, true);
      if (error instanceof AppError) throw error;
      throw new AppError('SOURCE_READ_FAILED', 'The remote source could not be read. Check its configuration, availability, and data format.', 502);
    } finally {
      active--;
    }
  }

  return {
    register(source: RemoteSource, shutdown: AbortSignal) {
      return transfer(shutdown, async signal => {
        if (source.kind === 's3') {
          const { namespace } = await s3.inspect(source);
          return { ...source, namespace };
        }
        if (source.kind === 'postgres') {
          postgresProfile(source, env);
          return source;
        }
        const normalized = { ...source, url: httpSourceUrl(source.url, source.localApproved).href };
        await validateHttpSource(normalized, signal);
        return normalized;
      });
    },
    read(source: RemoteSource, files: { parquet: string; csv: string }, limit: number | undefined, shutdown: AbortSignal, mode?: 'copy' | 'pin') {
      return transfer(shutdown, async signal => {
        const preview = { sql: 'SELECT * FROM data LIMIT $1', parameters: [limit === undefined ? 0 : limit + 1],
          limit: limit ?? 1, offset: 0, signal, materialized: true };
        if (source.kind === 's3') {
          const object = await s3.inspect(source);
          const backing = mode === 'pin' ? s3.backing(object, false, source.objectVersion !== undefined) : undefined;
          const evidence = {
            kind: source.kind, sourceId: source.id, readAt: new Date().toISOString(), profile: object.profile,
            key: object.key, namespace: object.namespace, etag: object.etag, objectVersion: object.objectVersion,
          };
          if (limit !== undefined && !source.objectVersion) {
            const native = s3.native(object);
            const page = native && await queryS3Parquet(native, preview, env.DG_HTTPFS_EXTENSION ?? '');
            if (page) {
              await s3.check(s3.backing(object), object.bytes);
              return { page, evidence };
            }
          }
          if (limit !== undefined && object.bytes > s3PreviewMaxBytes) {
            throw new AppError('S3_PREVIEW_TOO_LARGE', 'Staged S3 previews are limited to 64 MiB. Import the object and query the resulting version.', 413);
          }
          const fingerprint = await s3.fingerprint(object, signal, files.parquet);
          const page = await parquetPage(files.parquet, preview);
          if (backing) await s3.check(backing, object.bytes);
          return { evidence, page, backing, fingerprint };
        }
        const evidence = source.kind === 'http' ? await downloadHttpSource(source, files.parquet, signal) : await (async () => {
          const { columns, readAt, rowCount } = await exportPostgresSource(source, env, files.csv, (limit ?? sourceRowLimit) + 1, signal);
          if (rowCount > sourceRowLimit) {
            throw new AppError('SOURCE_ROW_LIMIT', 'PostgreSQL imports are limited to 100,000 rows. Select a smaller table.', 413);
          }
          await convertCsv(files.csv, files.parquet, columns, rowCount, signal);
          return { kind: source.kind, sourceId: source.id, profile: source.profile, schema: source.schema, table: source.table, readAt, rowCount };
        })();
        return { evidence, page: await parquetPage(files.parquet, preview) };
      });
    },
  };
}

async function parquetPage(filePath: string, input: ReadQuery) {
  try {
    // Binding LIMIT 0 checks Parquet metadata before a copy can become a Dataset Version.
    const page = await runQuery({ filePath, ...input });
    input.signal?.throwIfAborted();
    return page;
  } catch (error) {
    if (error instanceof AppError && error.code === 'QUERY_RESULT_TOO_LARGE') throw error;
    throw new AppError('INVALID_SOURCE_PARQUET', 'The source could not be read as Parquet.', 422);
  }
}
