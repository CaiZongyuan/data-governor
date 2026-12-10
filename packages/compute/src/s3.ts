import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { AppError } from '@data-governor/protocol';
import type { NativeS3 } from '@data-governor/storage/s3';
import { quotedString } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { queryConnection } from './index.ts';
import type { ReadQuery } from './index.ts';
import { createInstance, duckDBPath, scopeDataset } from './runtime.ts';

const safeFunctions = new Set([
  'count', 'sum', 'avg', 'min', 'max', 'round', 'abs', 'lower', 'upper', 'length',
  '+', '-', '*', '/', '%', '//', '~~', '!~~', '~~*', '!~~*',
]);
const safeExpressions = new Set(['STAR', 'CONSTANT', 'COLUMN_REF', 'PARAMETER', 'COMPARISON', 'CONJUNCTION', 'BETWEEN', 'OPERATOR', 'CASE']);

function safeNode(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(safeNode);
  const node = Object.fromEntries(Object.entries(value));
  if (node.class === 'FUNCTION') {
    if (node.schema || node.catalog || !safeFunctions.has(node.function_name)) return false;
  } else if (node.class !== undefined && !safeExpressions.has(node.class)) {
    return false;
  }
  if (node.type === 'SELECT_NODE' || node.type === 'SET_OPERATION_NODE' || 'from_table' in node) return false;
  return Object.values(node).every(safeNode);
}

async function eligible(connection: DuckDBConnection, sql: string): Promise<boolean> {
  try {
    const result = await connection.runAndReadAll('SELECT json_serialize_sql($1::VARCHAR)::VARCHAR', [sql]);
    const [[json]] = result.getRowsJS();
    const parsed = JSON.parse(String(json));
    const node = parsed.statements?.length === 1 && parsed.statements[0].node;
    if (!node || node.type !== 'SELECT_NODE' || node.cte_map?.map?.length !== 0) return false;
    const { from_table: from, type: _type, ...expressions } = node;
    return from?.type === 'BASE_TABLE' && from.table_name.toLowerCase() === 'data' && !from.schema_name &&
      !from.catalog_name && !from.at_clause && safeNode(expressions);
  } catch {
    return false;
  }
}

export async function queryS3Parquet(source: NativeS3, input: ReadQuery, extension = process.env.DG_HTTPFS_EXTENSION) {
  if (!extension) return;
  const instance = await createInstance();
  try {
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    input.signal?.addEventListener('abort', interrupt, { once: true });
    try {
      input.signal?.throwIfAborted();
      // The secret catalog includes the access-key ID. Only audited expression kinds can run in this instance.
      if (!await eligible(connection, input.sql)) return;
      const uri = quotedString(source.uri);
      try {
        if (!isAbsolute(extension)) throw new Error();
        const installed = await realpath(extension);
        if (basename(installed) !== 'httpfs.duckdb_extension' || !(await stat(installed)).isFile()) throw new Error();
        const url = new URL(source.endpoint);
        await connection.run(`LOAD ${quotedString(duckDBPath(installed))}`);
        await connection.run('SET auto_fallback_to_full_download = false');
        await connection.run('SET http_timeout = 15');
        const token = source.sessionToken ? `, SESSION_TOKEN ${quotedString(source.sessionToken)}` : '';
        await connection.run(`CREATE TEMPORARY SECRET dg_exact_s3 (TYPE s3, PROVIDER config,
          REGION ${quotedString(source.region)}, ENDPOINT ${quotedString(url.host)}, URL_STYLE 'path',
          USE_SSL ${url.protocol === 'https:'}, SCOPE ${uri}, KEY_ID ${quotedString(source.accessKeyId)},
          SECRET ${quotedString(source.secretAccessKey)}${token})`);
      } catch {
        throw new AppError('HTTPFS_UNAVAILABLE', 'DuckDB could not initialize the configured signed httpfs extension.', 503);
      }
      try {
        await scopeDataset(connection, uri);
        return await queryConnection(connection, input);
      } catch (error) {
        input.signal?.throwIfAborted();
        if (error instanceof AppError) throw error;
        throw new AppError('S3_QUERY_FAILED', 'DuckDB could not query the scoped S3 Parquet object.', 422);
      }
    } finally {
      input.signal?.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
