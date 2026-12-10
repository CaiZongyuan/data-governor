import { AppError } from '@data-governor/protocol';
import type { Parameter } from '@data-governor/protocol';
import type { DashboardDefinition, DashboardFilter, DashboardQueryInput, DashboardView } from '@data-governor/protocol/dashboard';
import { DuckDBTypeId as Type, quotedIdentifier } from '@duckdb/node-api';
import type { DuckDBType } from '@duckdb/node-api';
import { arrowType, readDashboardIPC } from './dashboard-arrow.ts';
import { bindParameters, prepareSelect, withDataset } from './runtime.ts';

const integers = new Set([Type.TINYINT, Type.SMALLINT, Type.INTEGER, Type.BIGINT, Type.HUGEINT,
  Type.UTINYINT, Type.USMALLINT, Type.UINTEGER, Type.UBIGINT]);
const timestamps = new Set([Type.TIMESTAMP, Type.TIMESTAMP_S, Type.TIMESTAMP_MS, Type.TIMESTAMP_NS, Type.TIMESTAMP_TZ]);
const timestampPattern = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

export interface DashboardData {
  readonly filePath: string;
  readonly fields: ReadonlyMap<string, DuckDBType>;
  readonly views: ReadonlyMap<string, DashboardView>;
  readonly filters: DashboardFilter[];
}

function invalid(message: string): AppError {
  return new AppError('INVALID_DASHBOARD_QUERY', message, 422);
}

function fieldType(fields: DashboardData['fields'], column: string): DuckDBType {
  const type = fields.get(column);
  if (!type) throw invalid('The selected field is missing or has an unsupported type in this Dataset Version.');
  return type;
}

function viewFields(view: DashboardView): string[] {
  if (view.kind === 'table') return view.columns;
  return view.measure && view.measure !== view.dimension ? [view.dimension, view.measure] : [view.dimension];
}

function numeric(type: DuckDBType): boolean {
  return integers.has(type.typeId) || type.typeId === Type.DECIMAL || type.typeId === Type.FLOAT || type.typeId === Type.DOUBLE;
}

function validEquality(type: DuckDBType, value: Exclude<Parameter, null>): boolean {
  if (type.typeId === Type.VARCHAR) return typeof value === 'string';
  if (type.typeId === Type.BOOLEAN) return typeof value === 'boolean';
  if (type.typeId === Type.DATE) return typeof value === 'string' && datePattern.test(value);
  if (timestamps.has(type.typeId)) {
    return typeof value === 'string' && (type.typeId === Type.TIMESTAMP_TZ ? instantPattern : timestampPattern).test(value);
  }
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
  const text = String(value);
  if (integers.has(type.typeId) && 'min' in type && 'max' in type) {
    if (!/^[+-]?\d+$/.test(text)) return false;
    const integer = BigInt(text);
    return integer >= BigInt(type.min as number | bigint) && integer <= BigInt(type.max as number | bigint);
  }
  if (type.typeId === Type.DECIMAL) {
    const match = /^[+-]?0*(\d+)(?:\.(\d+))?$/.exec(text);
    if (!match) return false;
    const [, whole, fractional = ''] = match;
    return whole.replace(/^0+/, '').length <= type.width - type.scale && fractional.length <= type.scale;
  }
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) && Number.isFinite(Number(text));
}

function compileFilters(fields: DashboardData['fields'], filters: DashboardFilter[]) {
  const clauses: string[] = [];
  const parameters: Parameter[] = [];
  for (const filter of filters) {
    const type = fieldType(fields, filter.column);
    const identifier = quotedIdentifier(filter.column);
    if (filter.op === 'eq') {
      if (filter.value === null) {
        clauses.push(`${identifier} IS NULL`);
        continue;
      }
      if (!validEquality(type, filter.value)) throw invalid('An equality filter value does not match its column type.');
      // Decimal and integral values can arrive as strings to preserve values beyond JavaScript Number precision.
      const value = type.typeId === Type.DECIMAL ? String(filter.value) : filter.value;
      parameters.push(value);
      clauses.push(`${identifier} = CAST(? AS ${type})`);
      continue;
    }
    if (type.typeId !== Type.DATE && !timestamps.has(type.typeId)) {
      throw invalid('Date ranges require a DATE or TIMESTAMP field.');
    }
    for (const [operator, date] of [['>=', filter.from], ['<', filter.to]] as const) {
      if (date === undefined) continue;
      // An instant uses UTC date boundaries regardless of the operating system's time zone.
      parameters.push(type.typeId === Type.TIMESTAMP_TZ ? `${date}T00:00:00Z` : date);
      clauses.push(`${identifier} ${operator} CAST(? AS ${type})`);
    }
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', parameters };
}

export async function inspectDashboard(filePath: string, definition: DashboardDefinition, signal: AbortSignal): Promise<DashboardData> {
  return withDataset({ filePath, signal }, async connection => {
    const schema = await connection.run('SELECT * FROM data LIMIT 0');
    if (schema.columnCount > 1024) throw invalid('Dashboard Dataset Versions support up to 1024 fields.');
    const fields = new Map<string, DuckDBType>();
    for (const [index, name] of schema.columnNames().entries()) {
      const type = schema.columnType(index);
      if (name.length <= 1024 && arrowType(type)) fields.set(name, type);
    }
    for (const view of definition.layout) {
      for (const name of viewFields(view)) fieldType(fields, name);
      if (view.kind !== 'table' && (view.aggregate === 'avg' || view.aggregate === 'sum') &&
          !numeric(fieldType(fields, view.measure!))) {
        throw invalid('The selected aggregate requires a numeric measure.');
      }
    }
    compileFilters(fields, definition.filters);
    return { filePath, fields, views: new Map(definition.layout.map(view => [view.id, view])), filters: definition.filters };
  });
}

const aggregateSql = { count: 'COUNT', avg: 'AVG', sum: 'SUM', min: 'MIN', max: 'MAX' } as const;

function compileQuery(data: DashboardData, input: DashboardQueryInput) {
  const view = data.views.get(input.viewId);
  if (!view) throw invalid('The view does not belong to this Dashboard session.');
  const { where, parameters } = compileFilters(data.fields, input.filters ?? data.filters);
  switch (input.op) {
    case 'describe':
      return { sql: `SELECT ${viewFields(view).map(quotedIdentifier).join(', ')} FROM data LIMIT 0`, parameters: [] };
    case 'page':
      if (view.kind !== 'table') throw invalid('Only table views can request a page.');
      return {
        // This scoped view scans a single immutable Parquet file. DuckDB assigns the
        // window row number in insertion order, yielding version-local page ordering.
        sql: `SELECT ${view.columns.map(quotedIdentifier).join(', ')} FROM data${where} ORDER BY row_number() OVER () LIMIT ? OFFSET ?`,
        parameters: [...parameters, input.limit ?? 100, input.offset ?? 0],
      };
    case 'aggregate':
      if (view.kind === 'table') throw invalid('Only chart views can request an aggregate.');
      return {
        sql: `SELECT ${quotedIdentifier(view.dimension)} AS dimension, ${aggregateSql[view.aggregate]}(${view.measure ? quotedIdentifier(view.measure) : '*'}) AS value FROM data${where} GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT ?`,
        parameters: [...parameters, input.limit ?? 100],
      };
    case 'distinct': {
      fieldType(data.fields, input.column);
      return {
        sql: `SELECT DISTINCT ${quotedIdentifier(input.column)} FROM data${where} ORDER BY 1 NULLS LAST LIMIT ?`,
        parameters: [...parameters, input.limit ?? 100],
      };
    }
  }
}

export async function runDashboardQuery(data: DashboardData, input: DashboardQueryInput, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const { sql, parameters } = compileQuery(data, input);
  try {
    return await withDataset({ filePath: data.filePath, signal }, async connection => {
      const statement = await prepareSelect(connection, sql);
      try {
        bindParameters(statement, parameters);
        return await readDashboardIPC(await statement.stream(), signal);
      } finally {
        statement.destroySync();
      }
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    const failure = new AppError('DASHBOARD_QUERY_FAILED', 'DuckDB could not execute this Dashboard operation.', 422);
    failure.cause = error;
    throw failure;
  }
}
