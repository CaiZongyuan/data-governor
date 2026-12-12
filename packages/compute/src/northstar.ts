import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { quotedString } from '@duckdb/node-api';
import { tableFromIPC } from 'apache-arrow';
import type { DashboardDefinition } from '@data-governor/protocol/dashboard';
import { inspectDashboard, runDashboardQuery } from './dashboard.ts';
import { createInstance, duckDBPath } from './runtime.ts';

const orderCounts = { mini: 1_000, standard: 100_000, large: 1_000_000, benchmark: 10_000_000 };
export type NorthstarScale = keyof typeof orderCounts;

export async function checkStoreDashboard(workspacePath: string, filePath: string, definition: DashboardDefinition, expected: unknown[], signal: AbortSignal) {
  const data = await inspectDashboard(filePath, definition, signal);
  const session = { workspacePath, sessionId: crypto.randomUUID(), generation: 1 };
  const details = tableFromIPC(await runDashboardQuery(data, {
    ...session, requestId: 'detail', op: 'page', viewId: 'details',
  }, signal));
  const chart = tableFromIPC(await runDashboardQuery(data, {
    ...session, requestId: 'chart', op: 'aggregate', viewId: 'net',
  }, signal));
  const [store, channel, net] = expected;
  return details.numRows === 1 && chart.numRows === 1 &&
    String(details.getChild('store_id')?.get(0)) === String(store) && details.getChild('channel')?.get(0) === channel &&
    String(details.getChild('net')?.get(0)) === String(net) && String(chart.getChild('dimension')?.get(0)) === String(store) &&
    String(chart.getChild('value')?.get(0)) === String(net);
}

function businessEvents(count: number, seed: number) {
  return `WITH draws AS (
    SELECT order_id, (order_id - 1) % 1000 + 1 AS slot,
      hash(order_id, ${seed}, 'store') % 100 AS draw,
      hash(order_id, ${seed}, 'date') % 35 AS day_draw,
      (hash((order_id - 1) // 2, ${seed}, 'price') % 6001)::INTEGER - 3000 AS variation
    FROM range(1, ${count + 1}) AS ids(order_id)
  ), assigned AS (
    SELECT order_id, slot, CASE WHEN slot <= 2 OR draw < 32 THEN 1 WHEN draw < 53 THEN 2
      WHEN draw < 66 THEN 3 ELSE 4 END AS store_id,
      CASE WHEN slot <= 2 THEN 1 WHEN hash(order_id, ${seed}, 'guest') % 5 = 0 THEN NULL
        ELSE (hash(order_id, ${seed}, 'member') % ${count / 2 - 1})::INTEGER + 2 END AS member_id,
      CASE WHEN slot = 1 THEN 30 WHEN day_draw >= 31 THEN 7
        ELSE (day_draw % CASE store_id WHEN 2 THEN 26 WHEN 3 THEN 18 ELSE 31 END)::INTEGER END AS day_index,
      CASE WHEN slot <= 2 THEN 10000
        WHEN slot <= 102 THEN 12000 + IF(slot % 2 = 1, variation, -variation)
        WHEN slot <= 122 THEN 12000
        WHEN slot <= 950 THEN IF(slot <= 124, 13600, 12800) + IF(slot % 2 = 1, variation, -variation)
        WHEN slot = 951 THEN 12000 WHEN slot = 952 THEN 8000 ELSE 10000 END AS amount,
      CASE WHEN slot = 1 THEN 2000 WHEN slot BETWEEN 3 AND 100 THEN 5000
        WHEN slot = 101 THEN 8000 ELSE 0 END AS returned,
      slot BETWEEN 951 AND 966 AS is_test, slot = 951 OR slot > 966 AS cancelled,
      slot BETWEEN 104 AND 122 OR slot = 951 AS replay
    FROM draws
  )
  SELECT * EXCLUDE (day_index), TIMESTAMP '2026-03-01 08:00:00' + day_index * INTERVAL '1 day'
    + (hash(order_id, ${seed}, 'time') % 720)::INTEGER * INTERVAL '1 minute' AS ordered_at
  FROM assigned`;
}

const deliveries = `SELECT IF(store_id = 4, 'web', 'pos') AS source, order_id,
  order_id * 2 + IF(emission = 3, 1, 0) AS event_id, order_id * 10 + emission AS delivery_id,
  IF(emission = 3, 'cancelled', 'created') AS event_type, ordered_at,
  IF(cancelled, NULL, ordered_at + IF(slot = 3, 6, 5) * INTERVAL '1 minute') AS paid_at,
  IF(cancelled, ordered_at + INTERVAL '9 minutes', NULL) AS cancelled_at,
  IF(cancelled, 'unpaid', 'paid') AS payment_status, is_test, member_id, amount, store_id,
  IF(store_id = 4, 'online', 'store') AS channel
FROM (
  SELECT *, unnest(CASE WHEN replay AND cancelled THEN [1, 2, 3] WHEN replay THEN [1, 2]
    WHEN cancelled THEN [1, 3] ELSE [1] END) AS emission FROM events
)`;

const payments = `SELECT order_id * 10 + part AS payment_id, order_id,
  IF(slot = 3, IF(part = 1, amount // 2, amount - amount // 2), amount) AS amount,
  ordered_at + (part + 4) * INTERVAL '1 minute' AS paid_at, 'success' AS status
FROM (SELECT *, unnest(IF(slot = 3, [1, 2], [1])) AS part FROM events WHERE slot <= 950)`;

const refunds = `SELECT order_id * 10 + IF(emission = 3, 1, emission) AS refund_id,
  order_id * 10 + emission AS delivery_id, order_id, refund_id AS payment_id,
  CASE WHEN slot = 3 THEN 2500 WHEN slot IN (102, 103) THEN 1000 ELSE returned END AS amount,
  CASE WHEN slot = 1 THEN TIMESTAMP '2026-04-02 12:00:00'
    WHEN slot = 102 THEN TIMESTAMP '2026-04-09 09:00:00' WHEN slot = 103 THEN NULL
    ELSE ordered_at + (1 + order_id % 6 + IF(emission = 2, 1, 0)) * INTERVAL '1 day' END AS success_at,
  IF(slot = 103, 'failed', 'success') AS status
FROM (SELECT *, unnest(IF(slot = 3, [1, 2, 3], [1])) AS emission
  FROM events WHERE returned > 0 OR slot IN (102, 103))`;

const items = `SELECT order_id, line, store_id, ordered_at::DATE AS day,
  CASE WHEN line = 1 AND day(ordered_at) BETWEEN 6 AND 9 THEN 1
    ELSE 1 + (order_id + line * 3) % 6 END AS product_id,
  1 AS quantity, IF(line = 1, amount // 3, amount - amount // 3) AS amount
FROM (SELECT *, unnest([1, 2]) AS line FROM events WHERE slot <= 950)`;

const controls = `SELECT store_id, count(*) AS orders, sum(amount) AS gross,
  sum(IF(replay, amount, 0)) AS duplicates, sum(IF(is_test, amount, 0)) AS tests,
  sum(IF(slot > 966, amount, 0)) AS cancelled, sum(returned) AS refunds,
  sum(IF(slot <= 950, amount - returned, 0)) AS net
FROM events GROUP BY store_id`;

const april = `SELECT store_id, IF(half = 1, 1, NULL) AS supplier_id,
  IF(half = 2, 2, NULL) AS vendor_id, '2026-04-' || IF(half = 1, '15', '30') AS batch_id,
  unnest(IF(half = 1, [1, 2], [1])) AS delivery_id,
  ((net * (48 + half * 3)) // 10000 * 100)::BIGINT AS amount
FROM balances CROSS JOIN range(1, 3) AS parts(half) ORDER BY store_id, batch_id, delivery_id`;

export async function generateNorthstar(directory: string, scale: NorthstarScale, seed: number) {
  if (!Object.hasOwn(orderCounts, scale) || !Number.isSafeInteger(seed)) {
    throw new RangeError('Expected a Northstar scale and an integer seed.');
  }
  const count = orderCounts[scale];
  const destination = resolve(directory);
  await mkdir(destination, { recursive: true });
  const stage = await mkdtemp(join(destination, '.generating-'));
  const files: Record<string, string> = {};
  const published: string[] = [];
  const engine = await createInstance('1');
  try {
    const connection = await engine.connect();
    async function parquet(name: string, sql: string) {
      const path = quotedString(duckDBPath(join(stage, `${name}.parquet`)));
      await connection.run(`COPY (${sql}) TO ${path} (FORMAT PARQUET)`);
      await connection.run(`CREATE VIEW ${name} AS SELECT * FROM read_parquet(${path})`);
      if (name !== 'events') files[name] = join(destination, `${name}.parquet`);
    }
    try {
      await parquet('events', businessEvents(count, seed));
      await connection.run(`CREATE TEMP TABLE balances AS ${controls}`);
      const result = await connection.run(`SELECT sum(gross + duplicates), sum(duplicates), sum(tests),
        sum(cancelled), sum(refunds), sum(net) FROM balances`);
      const [[sales, duplicates, tests, cancelled, returned, net]] = await result.getRows();
      const totals = {
        sales: Number(sales), duplicates: Number(duplicates), tests: Number(tests),
        cancelled: Number(cancelled), refunds: Number(returned), net: Number(net),
      };
      const stores = await connection.run('SELECT * FROM balances ORDER BY store_id');
      const manifest = {
        version: 1, scenario: 'northstar-retail', scale, seed, cutoff: '2026-04-07', currency: 'CNY', unit: 'cent',
        orders: count, retained: count * 0.95, originalAmount: totals.sales - totals.duplicates, totals,
        stores: await stores.getRowObjects(),
        faults: {
          orderIdPeriod: 1000, replayOrders: [...Array.from({ length: 19 }, (_, index) => 104 + index), 951],
          replayRefundOrder: 3, missingOrderDelivery: 0, missingStore: 4, yuanStore: 2,
        },
      };
      await writeFile(join(stage, 'controls.json'), JSON.stringify(manifest,
        (_, value) => typeof value === 'bigint' ? Number(value) : value, 2));

      await parquet('reports', `SELECT '2026-03' AS month, source, store_id,
        IF(source = 'sales', gross + duplicates, net)::BIGINT AS amount
        FROM balances CROSS JOIN (VALUES ('sales'), ('finance')) AS departments(source)
        ORDER BY source, store_id`);
      await parquet('orders', deliveries);
      await parquet('payments', payments);
      await parquet('refunds', refunds);
      await parquet('items', items);
      await parquet('anomalies', `SELECT delivery_id, order_id, member_id, amount FROM orders
        WHERE delivery_id % 10 = 1 AND order_id <= 1000
        UNION ALL SELECT 0, NULL, 1, 4800`);
      await parquet('stores', `SELECT * FROM (VALUES (1, 'Central', 31), (2, 'Harbour', 26),
        (3, 'Market', 18), (4, 'Online', 31)) AS stores(store_id, store_name, open_days)`);
      await parquet('members', `SELECT member_id, member_id % 7 <> 0 AS eligible
        FROM range(1, ${count / 2 + 1}) AS members(member_id)`);
      await parquet('touches', `SELECT member_id, 'spring' AS campaign,
        unnest(IF(member_id % 3 = 0, [1, 2], [1])) AS contact FROM members WHERE member_id % 5 <> 0`);
      await parquet('suppliers', `SELECT * FROM (VALUES (1, 'Aurora'), (2, 'Summit')) AS suppliers(supplier_id, supplier_name)`);
      await parquet('products', `SELECT product_id, product_name, 1 + product_id % 2 AS supplier_id FROM
        (VALUES (1, 'Tulips'), (2, 'Tea'), (3, 'Rice'), (4, 'Oats'), (5, 'Milk'), (6, 'Coffee'),
          (7, 'Cocoa'), (8, 'Honey')) AS products(product_id, product_name)`);
      await parquet('inventory', `SELECT store_id, product_id, DATE '2026-03-01' + offset_day::INTEGER AS day,
        CASE WHEN product_id = 7 AND offset_day = 8 THEN NULL WHEN product_id = 8 AND offset_day BETWEEN 5 AND 10 THEN 0
          ELSE (hash(store_id, product_id, offset_day, ${seed}) % 90)::INTEGER + 1 END AS stock
        FROM stores CROSS JOIN products CROSS JOIN range(31) AS days(offset_day)
        ORDER BY store_id, product_id, day`);
      await parquet('arrivals', `SELECT store_id, product_id, day, stock AS delivered
        FROM inventory WHERE day(day) IN (1, 12, 21)`);
      await parquet('april', april);
      await parquet('april_controls', `SELECT store_id, sum(amount)::BIGINT AS expected
        FROM april WHERE delivery_id = 1 GROUP BY store_id ORDER BY store_id`);
      await parquet('incident', `SELECT * REPLACE (IF(store_id = 2, amount // 100, amount) AS amount)
        FROM april WHERE store_id <> 4`);
      await parquet('corrections', `SELECT * REPLACE (3 AS delivery_id) FROM april
        WHERE store_id IN (2, 4) AND delivery_id = 1`);

      for (const name of [...Object.keys(files).map(name => `${name}.parquet`), 'controls.json']) {
        const target = join(destination, name);
        await link(join(stage, name), target);
        published.push(target);
      }
      return { files, totals };
    } finally {
      connection.closeSync();
    }
  } catch (error) {
    await Promise.all(published.map(path => rm(path, { force: true })));
    throw error;
  } finally {
    engine.closeSync();
    await rm(stage, { recursive: true, force: true });
  }
}
