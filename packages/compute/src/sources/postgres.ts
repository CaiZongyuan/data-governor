import { Client, escapeIdentifier } from 'pg';
import { to as copyTo } from 'pg-copy-streams';
import { z } from 'zod';
import { AppError } from '@data-governor/protocol';
import { postgresTableSchema } from '@data-governor/protocol/sources';
import type { RemoteSource } from '@data-governor/protocol/sources';
import { stageStream } from './transfer.ts';

type PostgresSource = Extract<RemoteSource, { kind: 'postgres' }>;
const profileSchema = z.strictObject({
  host: z.string().regex(/^[a-zA-Z0-9.:-]+$/), port: z.number().int().min(1).max(65_535).default(5432),
  database: z.string().min(1), user: z.string().min(1), password: z.string().min(1),
  tls: z.boolean().default(true), tables: z.array(postgresTableSchema).min(1).max(100),
}).refine(profile => profile.tls || profile.host === '127.0.0.1' || profile.host === '::1');

interface PgColumn {
  name: string;
  typeSchema: string;
  type: string;
  modifier: number;
}

export interface ExportColumn { name: string; type: string }

const scalarTypes = new Map([
  ['bool', 'BOOLEAN'], ['int2', 'SMALLINT'], ['int4', 'INTEGER'], ['int8', 'BIGINT'],
  ['float4', 'FLOAT'], ['float8', 'DOUBLE'], ['text', 'VARCHAR'], ['varchar', 'VARCHAR'],
  ['date', 'DATE'], ['timestamp', 'TIMESTAMP'], ['timestamptz', 'TIMESTAMPTZ'], ['time', 'TIME'],
  ['uuid', 'UUID'], ['json', 'VARCHAR'], ['jsonb', 'VARCHAR'],
]);

function exportType({ typeSchema, type, modifier }: PgColumn): string {
  if (typeSchema === 'pg_catalog') {
    if (type === 'numeric') {
      // Keep exact decimal digits even when PostgreSQL's declaration exceeds DuckDB's precision.
      const precision = (modifier - 4) >> 16;
      const scale = (modifier - 4) & 0x7ff;
      return precision >= 1 && precision <= 38 && scale <= precision ? `DECIMAL(${precision}, ${scale})` : 'VARCHAR';
    }
    const scalar = scalarTypes.get(type);
    if (scalar) return scalar;
  }
  throw new AppError('SOURCE_COLUMN_TYPE', 'The PostgreSQL table contains an unsupported column type.', 422);
}

export function postgresProfile(source: PostgresSource, env: NodeJS.ProcessEnv) {
  const entry = env[`DG_POSTGRES_${source.profile}`];
  let value: unknown;
  try {
    if (entry) value = JSON.parse(entry);
  } catch {
    // Keep the original input and parser errors out of public errors and logs.
  }
  const profile = profileSchema.safeParse(value);
  if (!profile.success) {
    throw new AppError('SOURCE_PROFILE_UNAVAILABLE', 'The PostgreSQL profile must be configured in the daemon environment.', 422);
  }
  if (source.schema.startsWith('pg_') || source.schema === 'information_schema' ||
      !profile.data.tables.some(({ schema, table }) => schema === source.schema && table === source.table)) {
    throw new AppError('SOURCE_TABLE_FORBIDDEN', 'The PostgreSQL table is outside the configured profile.', 403);
  }
  return profile.data;
}

export async function exportPostgresSource(
  source: PostgresSource, env: NodeJS.ProcessEnv, path: string, rows: number, signal: AbortSignal,
): Promise<{ columns: ExportColumn[]; readAt: string; rowCount: number }> {
  const { host, port, database, user, password, tls } = postgresProfile(source, env);
  const client = new Client({
    host, port, database, user, password, ssl: tls ? { rejectUnauthorized: true } : false,
    application_name: 'data-governor-source', connectionTimeoutMillis: 5000,
    options: '-c default_transaction_read_only=on -c search_path=pg_catalog -c statement_timeout=15000 ' +
      '-c lock_timeout=3000 -c timezone=UTC -c datestyle=ISO,YMD -c client_encoding=UTF8',
  });
  // The active query reports connection failures. A late socket error during teardown is harmless.
  client.on('error', () => {});
  const abort = () => { void client.end().catch(() => {}); };
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await client.connect();
    signal.throwIfAborted();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const relation = `${escapeIdentifier(source.schema)}.${escapeIdentifier(source.table)}`;
    // Hold the relation against DDL until COPY completes, then check its type under that lock.
    await client.query(`LOCK TABLE ONLY ${relation} IN ACCESS SHARE MODE`);
    const result = await client.query<PgColumn>(`
      SELECT a.attname AS name, tn.nspname AS "typeSchema", t.typname AS type, a.atttypmod AS modifier
      FROM pg_catalog.pg_class AS c
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid
      JOIN pg_catalog.pg_type AS t ON t.oid = a.atttypid
      JOIN pg_catalog.pg_namespace AS tn ON tn.oid = t.typnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum
      LIMIT 129
    `, [source.schema, source.table]);
    if (!result.rows.length || result.rows.length > 128 ||
        new Set(result.rows.map(column => column.name.toLowerCase())).size !== result.rows.length) {
      throw new AppError('SOURCE_TABLE_UNSUPPORTED', 'Use a regular PostgreSQL table with 1–128 distinct column names.', 422);
    }
    const columns = result.rows.map(column => ({ name: column.name, type: exportType(column) }));
    const fields = columns.map(column => escapeIdentifier(column.name)).join(', ');
    const readAt = new Date().toISOString();
    const copy = client.query(copyTo(`COPY (SELECT ${fields} FROM ONLY ${relation} LIMIT ${rows})
      TO STDOUT (FORMAT CSV, NULL E'\\\\N', FORCE_QUOTE *)`));
    await stageStream(copy, path, signal);
    const rowCount = copy.rowCount;
    await client.query('ROLLBACK');
    return { columns, readAt, rowCount };
  } finally {
    signal.removeEventListener('abort', abort);
    await client.end();
  }
}
