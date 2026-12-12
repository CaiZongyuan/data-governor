import { AppError, queryInputSchema } from '@data-governor/protocol';
import type { Parameter, QueryResult } from '@data-governor/protocol';
import { JsonDuckDBValueConverter } from '@duckdb/node-api';
import type { DuckDBConnection, DuckDBResult } from '@duckdb/node-api';
import { bindParameters, invalidStatement, prepareSelect, withDataset } from './runtime.ts';
import type { DatasetFiles } from './runtime.ts';
import { startsWithSelectOrWith } from './sql.ts';

export { profileDataset, verifyDataset } from './quality.ts';
export { transformDataset } from './transform.ts';
export { inspectDashboard, runDashboardQuery } from './dashboard.ts';
export type { DashboardData } from './dashboard.ts';
export { DuckLakeManagedTables } from './ducklake.ts';
export { queryS3Parquet } from './s3.ts';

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

export interface ReadQuery {
  sql: string;
  parameters: Parameter[];
  limit: number;
  offset: number;
  signal?: AbortSignal;
  materialized?: boolean;
}

export async function queryConnection(connection: DuckDBConnection, input: ReadQuery): Promise<QueryResult> {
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

  const statement = await prepareSelect(connection, sql);
  try {
    bindParameters(statement, parameters);
    const result = input.materialized ? await statement.run() : await statement.stream();
    return await readPage(result, limit, offset);
  } finally {
    statement.destroySync();
  }
}

export async function runQuery(input: ReadQuery & DatasetFiles): Promise<QueryResult> {
  try {
    return await withDataset(input, connection => queryConnection(connection, input));
  } catch (error) {
    input.signal?.throwIfAborted();
    if (error instanceof AppError) throw error;
    throw new AppError('QUERY_FAILED', error instanceof Error ? error.message : 'DuckDB query failed.');
  }
}
