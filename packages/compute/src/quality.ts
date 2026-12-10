import { AppError, contractSchema, profileSchema, qualityReportSchema } from '@data-governor/protocol';
import type { DatasetProfile, Parameter, QualityReport, QualityRule } from '@data-governor/protocol';
import { DuckDBTypeId, quotedIdentifier } from '@duckdb/node-api';
import type { DuckDBConnection } from '@duckdb/node-api';
import { bindParameters, withDataset } from './runtime.ts';

const numericTypes = new Set([
  DuckDBTypeId.TINYINT, DuckDBTypeId.SMALLINT, DuckDBTypeId.INTEGER, DuckDBTypeId.BIGINT, DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UTINYINT, DuckDBTypeId.USMALLINT, DuckDBTypeId.UINTEGER, DuckDBTypeId.UBIGINT, DuckDBTypeId.UHUGEINT,
  DuckDBTypeId.FLOAT, DuckDBTypeId.DOUBLE, DuckDBTypeId.DECIMAL, DuckDBTypeId.BIGNUM,
]);

async function readColumns(connection: DuckDBConnection) {
  const result = await connection.run('SELECT * FROM data LIMIT 0');
  return result.columnNames().map((name, index) => ({ name, type: result.columnType(index) }));
}

async function readCounts(connection: DuckDBConnection, sql: string, parameters: Parameter[] = [], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const statement = await connection.prepare(sql);
  try {
    bindParameters(statement, parameters);
    signal?.throwIfAborted();
    const result = await statement.run();
    const [row] = await result.getRows();
    return row.map(value => {
      if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new AppError('INVALID_COUNT', 'A dataset count exceeds the supported integer range.');
      }
      return Number(value);
    });
  } finally {
    statement.destroySync();
  }
}

/** Profiles the schema and exact distinct non-null counts with native column aggregates. */
export async function profileDataset(filePath: string): Promise<DatasetProfile> {
  return withDataset({ filePath }, async connection => {
    const [rowCount] = await readCounts(connection, 'SELECT count(*) FROM data');
    const columns: DatasetProfile['columns'] = [];
    for (const { name, type } of await readColumns(connection)) {
      const column = quotedIdentifier(name);
      const [present, distinct] = await readCounts(connection, `SELECT count(${column}), count(DISTINCT ${column}) FROM data`);
      columns.push({ name, type: type.toString(), missing: rowCount - present, distinct });
    }
    return profileSchema.parse({ rowCount, columns });
  });
}

function checkSql(rule: QualityRule, type: DuckDBTypeId): { sql: string; parameters?: Parameter[] } {
  const column = quotedIdentifier(rule.column);
  switch (rule.kind) {
    case 'not-null':
      return { sql: `SELECT count(*), count(*) FILTER (WHERE ${column} IS NULL) FROM data` };
    case 'unique':
      return { sql: `SELECT coalesce(sum(n), 0), coalesce(sum(n) FILTER (WHERE n > 1), 0)
        FROM (SELECT count(*) AS n FROM data WHERE ${column} IS NOT NULL GROUP BY ${column})` };
    case 'range':
      if (!numericTypes.has(type)) {
        throw new AppError('INVALID_CONTRACT', `Range rule ${rule.id} requires a numeric column.`);
      }
      // The schema guarantees finite numbers. SQL literals preserve DuckDB's native numeric coercion.
      return {
        sql: `SELECT count(${column}), count(*) FILTER (WHERE ${column} NOT BETWEEN ${rule.min} AND ${rule.max}) FROM data`,
      };
    case 'accepted-values': {
      const kind = numericTypes.has(type) ? 'number' : type === DuckDBTypeId.BOOLEAN ? 'boolean' : 'string';
      const values = rule.values.filter(value => typeof value === kind);
      const operands = values.map(value => kind === 'number' ? String(value) : '?');
      const target = kind === 'string' ? `CAST(${column} AS VARCHAR)` : column;
      const matches = operands.length ? `${target} IN (${operands.join(', ')})` : 'false';
      const acceptsNull = rule.values.includes(null);
      return {
        sql: `SELECT count(*), count(*) FILTER (WHERE CASE
          WHEN ${column} IS NULL THEN ${!acceptsNull} ELSE NOT (${matches}) END) FROM data`,
        parameters: kind === 'number' ? undefined : values,
      };
    }
  }
}

/** Checks an independent read of the candidate. Range and unique skip nulls, and unique counts every duplicate row. */
export async function verifyDataset(input: {
  filePath: string;
  contract: QualityRule[];
  signal?: AbortSignal;
}): Promise<QualityReport> {
  const { signal } = input;
  signal?.throwIfAborted();
  const validated = contractSchema.safeParse(input.contract);
  if (!validated.success) {
    throw new AppError('INVALID_CONTRACT', validated.error.issues.map(issue => issue.message).join('. '));
  }
  return withDataset({ filePath: input.filePath, signal }, async connection => {
    const columns = new Map((await readColumns(connection)).map(column => [column.name, column.type.typeId]));
    const checks = validated.data.map(rule => {
      const type = columns.get(rule.column);
      if (type === undefined) throw new AppError('INVALID_CONTRACT', `Unknown rule column ${rule.column}.`);
      return { rule, ...checkSql(rule, type) };
    });
    const [rowCount] = await readCounts(connection, 'SELECT count(*) FROM data', [], signal);
    const results: QualityReport['results'] = [];
    for (const { rule, sql, parameters } of checks) {
      const [checked, failed] = await readCounts(connection, sql, parameters, signal);
      results.push({ ruleId: rule.id, severity: rule.severity, checked, failed });
    }
    const passed = results.every(result => result.severity === 'warning' || result.failed === 0);
    return qualityReportSchema.parse({ rowCount, passed, results });
  });
}
