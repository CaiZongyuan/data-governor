import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { inspectDashboard, runDashboardQuery, runQuery } from '@data-governor/compute';
import { AppError } from '@data-governor/protocol';
import { dashboardQuerySchema } from '@data-governor/protocol/dashboard';
import type { DashboardDefinition } from '@data-governor/protocol/dashboard';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { DataType, Decimal, TimeUnit, tableFromIPC } from 'apache-arrow';
import type { Table } from 'apache-arrow';
import { readDashboardIPC } from '../src/dashboard-arrow.ts';
import { prepareSelect, withDataset } from '../src/runtime.ts';

const sessionId = '85abd51a-d88b-4b9e-af2c-fc732fee9ef0';
const signal = new AbortController().signal;
const definition: DashboardDefinition = {
  name: 'Trips', dataset: { datasetId: sessionId, versionId: sessionId }, spec: {}, filters: [],
  layout: [
    { id: 'preview', kind: 'table', columns: ['id', 'zone"name', 'amount', 'at', 'instant', 'day', 'valid'] },
    { id: 'balance', kind: 'bar', dimension: 'zone"name', aggregate: 'sum', measure: 'amount' },
    { id: 'rows', kind: 'line', dimension: 'day', aggregate: 'count' },
    { id: 'text', kind: 'table', columns: ['long_text'] },
    { id: 'infinite', kind: 'table', columns: ['infinite'] },
  ],
};
let directory: string;
let filePath: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'data-governor-arrow-'));
  filePath = join(directory, "fixture's data.parquet");
  const instance = await DuckDBInstance.create();
  const connection = await instance.connect();
  try {
    await connection.run(`COPY (
      SELECT id::BIGINT AS id, zone AS "zone""name", amount::DECIMAL(38,9) AS amount, stamp::TIMESTAMP AS "at",
        instant::TIMESTAMPTZ AS instant, day::DATE AS day, valid, repeat('台', 22000) AS long_text,
        'infinity'::TIMESTAMP AS infinite, [1, 2] AS nested
      FROM (VALUES
        ('9223372036854775807', '台北', '12345678901234567890123456789.123456789', '2024-01-01 00:00:00.123456', '2024-01-01 08:00:00.123456+08', '2024-01-01', true),
        ('-9223372036854775808', '', '-12345678901234567890123456789.123456789', '1969-12-31 23:59:59.999999', '2024-01-02 00:00:00+00', '2024-01-02', false),
        ('5', NULL, NULL, NULL, NULL, NULL, NULL),
        ('6', '台北', '0.000000001', '2024-01-01 00:00:00', '2024-01-01 23:59:59+00', '2024-01-01', true)
      ) AS rows(id, zone, amount, stamp, instant, day, valid)
    ) TO ${quotedString(filePath.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
});

after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

function rawQuery(input: Record<string, unknown>) {
  return dashboardQuerySchema.parse({ workspacePath: '<fixture>', sessionId, requestId: 'a', generation: 0, viewId: 'preview', ...input });
}

function decimalValues(table: Table, name: string): (bigint | null)[] {
  const column = table.getChild(name)!;
  assert.ok(column.type instanceof Decimal);
  assert.equal(column.type.precision, 38);
  assert.equal(column.type.scale, 9);
  const words = column.data[0].values;
  return Array.from({ length: column.length }, (_, row) => !column.isValid(row) ? null : BigInt.asIntN(128,
    Array.from({ length: 4 }, (_, word) => BigInt(words[row * 4 + word]) << BigInt(word * 32))
      .reduce((value, word) => value | word),
  ));
}

test('Dashboard IPC preserves exact scalars, empty schemas and parameterized SQL results', async () => {
  const data = await inspectDashboard(filePath, definition, signal);
  assert.ok(!data.fields.has('nested'));
  const read = async (input: Record<string, unknown>) => tableFromIPC(await runDashboardQuery(data, rawQuery(input), signal));
  const page = await read({ op: 'page', limit: 4 });
  assert.deepEqual(Array.from(page.getChild('id')!), [9223372036854775807n, -9223372036854775808n, 5n, 6n]);
  assert.deepEqual(Array.from(page.getChild('zone"name')!), ['台北', '', null, '台北']);
  assert.deepEqual(Array.from(page.getChild('valid')!), [true, false, null, true]);
  assert.deepEqual(Array.from(page.getChild('day')!.data[0].values).slice(0, 4), [19723, 19724, 0, 19723]);
  assert.deepEqual(decimalValues(page, 'amount'), [12345678901234567890123456789123456789n, -12345678901234567890123456789123456789n, null, 1n]);
  for (const name of ['at', 'instant']) {
    const column = page.getChild(name)!;
    assert.ok(DataType.isTimestamp(column.type));
    assert.equal(column.type.unit, TimeUnit.MICROSECOND);
    assert.equal(column.type.timezone ?? null, name === 'instant' ? 'UTC' : null);
    assert.equal(column.data[0].values[0], 1704067200123456n);
    assert.equal(column.isValid(2), false);
  }
  assert.equal(page.getChild('at')!.data[0].values[1], -1n);

  const paged = await read({ op: 'page', limit: 2, offset: 1 });
  assert.deepEqual(Array.from(paged.getChild('id')!), [-9223372036854775808n, 5n]);
  const empty = await read({ op: 'page', filters: [{ op: 'eq', column: 'id', value: '-1' }] });
  const described = await read({ op: 'describe' });
  assert.equal(empty.numRows, 0);
  assert.equal(described.numRows, 0);
  assert.deepEqual(described.schema.fields.map(field => field.toString()), empty.schema.fields.map(field => field.toString()));

  const filtered = await read({ viewId: 'balance', op: 'aggregate', filters: [
    { op: 'eq', column: 'zone"name', value: '台北' }, { op: 'dateRange', column: 'instant', from: '2024-01-01', to: '2024-01-02' },
  ] });
  const baseline = await runQuery({ filePath, sql: `SELECT "zone""name", sum(amount)::VARCHAR FROM data
    WHERE "zone""name" = $1 AND instant >= $2::TIMESTAMPTZ AND instant < $3::TIMESTAMPTZ
    GROUP BY 1`, parameters: ['台北', '2024-01-01T00:00:00Z', '2024-01-02T00:00:00Z'], limit: 10, offset: 0 });
  assert.deepEqual(Array.from(filtered.getChild('dimension')!), baseline.rows.map(row => row[0]));
  assert.deepEqual(decimalValues(filtered, 'value'), baseline.rows.map(row => BigInt(String(row[1]).replace('.', ''))));
  const counts = await read({ viewId: 'rows', op: 'aggregate' });
  assert.deepEqual(Array.from(counts.getChild('value')!), [2n, 1n, 1n]);
  const distinct = await read({ op: 'distinct', column: 'zone"name' });
  assert.deepEqual(Array.from(distinct.getChild('zone"name')!), ['', '台北', null]);

  const quoted = await read({ op: 'page', filters: [{ op: 'eq', column: 'zone"name', value: "'; --" }] });
  assert.equal(quoted.numRows, 0);
  const isNull = await read({ op: 'page', filters: [{ op: 'eq', column: 'zone"name', value: null }] });
  assert.deepEqual(Array.from(isNull.getChild('id')!), [5n]);
  const exactId = await read({ op: 'page', filters: [{ op: 'eq', column: 'id', value: '9223372036854775807' }] });
  assert.deepEqual(Array.from(exactId.getChild('id')!), [9223372036854775807n]);
  await assert.rejects(read({ op: 'page', viewId: 'text' }), { status: 413 });
  await assert.rejects(read({ op: 'page', viewId: 'infinite' }), { code: 'UNSUPPORTED_ARROW_VALUE' });
  await assert.rejects(read({ op: 'page', filters: [{ op: 'eq', column: 'id', value: 1.5 }] }), { status: 422 });
});

test('the scoped native connection interrupts Arrow execution and preserves the abort reason', { timeout: 4000 }, async () => {
  const controller = new AbortController();
  const reason = new AppError('TEST_INTERRUPT', 'Interrupt the Arrow query.', 499);
  await assert.rejects(withDataset({ filePath, signal: controller.signal }, async connection => {
    const statement = await prepareSelect(connection, 'SELECT sum(i % 13) FROM range(100000000000) AS t(i)');
    const timer = setTimeout(() => controller.abort(reason), 20);
    try {
      return await readDashboardIPC(await statement.stream(), controller.signal);
    } finally {
      clearTimeout(timer);
      statement.destroySync();
    }
  }), error => error === reason);
});
