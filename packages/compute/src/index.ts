import { AppError, queryInputSchema } from '@data-governor/protocol';
import type { Parameter, QueryResult } from '@data-governor/protocol';
import { JsonDuckDBValueConverter, quotedString } from '@duckdb/node-api';
import type { DuckDBResult } from '@duckdb/node-api';
import { bindParameters, createInstance, invalidStatement, prepareSelect, resolveParquetPath, scopeDataset } from './runtime.ts';
import { startsWithSelectOrWith } from './sql.ts';

export { profileDataset, verifyDataset } from './quality.ts';
export { transformDataset } from './transform.ts';
export { inspectDashboard, runDashboardQuery } from './dashboard.ts';
export type { DashboardData } from './dashboard.ts';
export { DuckLakeManagedTables } from './ducklake.ts';

const queryOptions = queryInputSchema.pick({ sql: true, parameters: true, limit: true, offset: true });
const maxResultBytes = 8 * 1024 * 1024;

async function readPage(result: DuckDBResult, limit: number, offset: number): Promise<QueryResult> {
  const columns = result.columnNames().map((name, index) => ({
    name,
    type: result.columnType(index).toString(),
  }));
  const page: QueryResult = { columns, rows: [], limit, offset, hasMore: false };
  const tooLarge = () => new AppError('QUERY_RESULT_TOO_LARGE', 'Query result exceeds 8 MiB.', 413);
  let resultBytes = Buffer.byteLength(JSON.stringify(page));
  if (resultBytes > maxResultBytes) throw tooLarge();

  let remainingOffset = offset;
  for await (const chunk of result) {
    const start = Math.min(remainingOffset, chunk.rowCount);
    remainingOffset -= start;
    for (let index = start; index < chunk.rowCount; index++) {
      if (page.rows.length === limit) {
        page.hasMore = true;
        return page;
      }
      const row = chunk.convertRowValues(index, JsonDuckDBValueConverter);
      resultBytes += Buffer.byteLength(JSON.stringify(row)) + (page.rows.length > 0 ? 1 : 0);
      if (resultBytes > maxResultBytes) throw tooLarge();
      page.rows.push(row);
    }
  }
  return page;
}

/** Runs a local query. The caller supplies the trusted path of an immutable managed file. */
export async function runQuery(input: {
  filePath: string;
  sql: string;
  parameters: Parameter[];
  limit: number;
  offset: number;
  signal?: AbortSignal;
}): Promise<QueryResult> {
  const validated = queryOptions.safeParse({
    sql: input.sql,
    parameters: input.parameters,
    limit: input.limit,
    offset: input.offset,
  });
  if (!validated.success) {
    throw new AppError('INVALID_QUERY', validated.error.issues.map(issue => issue.message).join('. '));
  }
  const { sql, parameters, limit, offset } = validated.data;
  if (!startsWithSelectOrWith(sql)) {
    throw new AppError('INVALID_QUERY', invalidStatement);
  }

  const path = quotedString(await resolveParquetPath(input.filePath));
  const instance = await createInstance();
  try {
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    input.signal?.addEventListener('abort', interrupt, { once: true });
    try {
      input.signal?.throwIfAborted();
      await scopeDataset(connection, path);
      input.signal?.throwIfAborted();
      const statement = await prepareSelect(connection, sql);
      try {
        bindParameters(statement, parameters);
        return await readPage(await statement.stream(), limit, offset);
      } finally {
        statement.destroySync();
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof AppError) throw error;
      throw new AppError('QUERY_FAILED', error instanceof Error ? error.message : 'DuckDB query failed.');
    } finally {
      input.signal?.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
