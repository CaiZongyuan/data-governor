import { realpath, stat } from 'node:fs/promises';
import { extname, parse, resolve } from 'node:path';
import { AppError, queryInputSchema } from '@data-governor/protocol';
import type { Parameter, QueryResult } from '@data-governor/protocol';
import { DOUBLE, DuckDBInstance, JsonDuckDBValueConverter, quotedString, StatementType } from '@duckdb/node-api';
import type { DuckDBResult } from '@duckdb/node-api';

const queryOptions = queryInputSchema.pick({ sql: true, parameters: true, limit: true, offset: true });
const maxResultBytes = 8 * 1024 * 1024;
const invalidStatement = 'Expected one read-only SELECT or WITH statement.';

function isLocalParquetPath(path: string): boolean {
  const root = parse(path).root;
  return (process.platform !== 'win32' || /^[A-Z]:[\\/]$/i.test(root)) &&
    extname(path).toLowerCase() === '.parquet' &&
    !/[:\0*?\[\]]/.test(path.slice(root.length));
}

async function resolveParquetPath(filePath: string): Promise<string> {
  const path = resolve(filePath);
  if (isLocalParquetPath(path)) {
    try {
      const canonical = await realpath(path);
      if (isLocalParquetPath(canonical) && (await stat(canonical)).isFile()) {
        return process.platform === 'win32' ? canonical.replaceAll('\\', '/') : canonical;
      }
    } catch {
      throw new AppError('INVALID_PARQUET_PATH', 'Cannot access the local Parquet file.');
    }
  }
  throw new AppError('INVALID_PARQUET_PATH', 'Expected a local Parquet file.');
}

function startsWithSelectOrWith(sql: string): boolean {
  // DuckDB accepts nested block comments before the first keyword.
  const trivia = /(?:\s+|--[^\r\n]*|\/\*)/y;
  const blockMarker = /\/\*|\*\//g;
  let start = 0;
  for (let match = trivia.exec(sql); match; match = trivia.exec(sql)) {
    if (match[0] === '/*') {
      blockMarker.lastIndex = trivia.lastIndex;
      let depth = 1;
      while (depth > 0) {
        const marker = blockMarker.exec(sql);
        if (!marker) return false;
        depth += marker[0] === '/*' ? 1 : -1;
      }
      trivia.lastIndex = blockMarker.lastIndex;
    }
    start = trivia.lastIndex;
  }
  return /^(SELECT|WITH)\b/i.test(sql.slice(start));
}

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
  const instance = await DuckDBInstance.create(':memory:', {
    allow_community_extensions: 'false',
    allow_persistent_secrets: 'false',
    allow_unsigned_extensions: 'false',
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    memory_limit: '256MiB',
    threads: '2',
    max_temp_directory_size: '0B',
  });
  try {
    const connection = await instance.connect();
    try {
      await connection.run(`SET allowed_paths = [${path}]`);
      await connection.run('SET enable_external_access = false');
      await connection.run('SET lock_configuration = true');
      await connection.run(`CREATE TEMP VIEW data AS SELECT * FROM read_parquet(${path})`);

      const statements = await connection.extractStatements(sql);
      if (statements.count !== 1) throw new AppError('INVALID_QUERY', invalidStatement);

      const statement = await statements.prepare(0);
      try {
        if (statement.statementType !== StatementType.SELECT) {
          throw new AppError('INVALID_QUERY', invalidStatement);
        }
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
        return await readPage(await statement.stream(), limit, offset);
      } finally {
        statement.destroySync();
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('QUERY_FAILED', error instanceof Error ? error.message : 'DuckDB query failed.');
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
