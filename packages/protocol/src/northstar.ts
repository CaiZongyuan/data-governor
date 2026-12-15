import type { QualityRule } from './index.ts';

export interface NorthstarExercise {
  chapter: number;
  table: string;
  joins?: string[];
  sql: string;
  contract?: QualityRule[];
  output?: string;
}

const march = `event_type = 'created'
    AND ordered_at >= DATE '2026-03-01' AND ordered_at < DATE '2026-04-01'`;

const deliveries = `SELECT *, row_number() OVER (
    PARTITION BY source, order_id, event_id ORDER BY delivery_id
  ) AS delivery_number
  FROM data WHERE ${march}`;

const refundEvents = `SELECT * FROM refunds
  QUALIFY row_number() OVER (PARTITION BY refund_id ORDER BY delivery_id) = 1`;

const projectOrders = `WITH deliveries AS (${deliveries}), retained AS (
  SELECT * FROM deliveries WHERE delivery_number = 1 AND NOT is_test AND payment_status = 'paid'
), successful AS (
  SELECT r.order_id, r.refund_id, r.success_at, r.amount, o.store_id, o.channel
  FROM (${refundEvents}) r JOIN retained o USING (order_id)
  WHERE r.status = 'success' AND r.success_at < DATE '2026-04-08'
)`;

export const retailReports = {
  reconciliation: `${projectOrders}, adjustments AS (
    SELECT sum(amount) AS sales, sum(amount) FILTER(delivery_number > 1) AS duplicates,
      sum(amount) FILTER(delivery_number = 1 AND is_test) AS tests,
      sum(amount) FILTER(delivery_number = 1 AND NOT is_test AND cancelled_at IS NOT NULL AND payment_status='unpaid') AS cancelled,
      (SELECT sum(amount) FROM successful) AS refunds FROM deliveries
    ) SELECT *, (SELECT sum(amount) FROM retained) - refunds AS net FROM adjustments`,
  comparison: `${projectOrders}, cutoffs AS (SELECT unnest([DATE '2026-03-31', DATE '2026-04-07']) AS cutoff)
    SELECT cutoff, sum(amount) AS refunds, (SELECT sum(amount) FROM retained) - sum(amount) AS net,
      count(DISTINCT order_id) FILTER(success_at >= DATE '2026-04-01') AS orders,
      count(*) FILTER(success_at >= DATE '2026-04-01') AS events,
      (SELECT sum(amount) FROM successful) - sum(amount) AS difference
    FROM cutoffs LEFT JOIN successful ON success_at < cutoff + INTERVAL 1 DAY GROUP BY cutoff ORDER BY cutoff`,
  details: `${projectOrders} SELECT order_id, refund_id, amount, success_at FROM successful
    WHERE success_at >= DATE '2026-04-01' ORDER BY success_at, refund_id`,
  stores: `${projectOrders}, returned AS (SELECT order_id, sum(amount) AS amount FROM successful GROUP BY order_id)
    SELECT store_id, channel, sum(retained.amount) - sum(coalesce(returned.amount,0)) AS net,
      sum(coalesce(returned.amount,0)) AS refunds, count(*) AS orders
    FROM retained LEFT JOIN returned USING(order_id) GROUP BY store_id, channel ORDER BY store_id, channel`,
};

const successfulRefunds = `SELECT order_id, count(*) AS refund_count, sum(amount) AS refunded
  FROM (${refundEvents})
  WHERE status = 'success' AND success_at < DATE '2026-04-08'
  GROUP BY order_id`;

const reconciled: QualityRule[] = [
  { id: 'store', column: 'store_id', kind: 'unique', severity: 'error' },
  { id: 'complete', column: 'gap', kind: 'not-null', severity: 'error' },
  { id: 'balance', column: 'gap', kind: 'range', min: 0, max: 0, severity: 'error' },
];

const gold = {
  table: 'orders', joins: ['silver', 'refunds', 'reports'], output: 'gold', contract: reconciled,
  sql: `WITH deliveries AS (
  ${deliveries}
), adjustments AS (
  SELECT store_id, channel, sum(amount) AS sales,
    sum(CASE WHEN delivery_number > 1 THEN amount ELSE 0 END) AS duplicates,
    sum(CASE WHEN delivery_number = 1 AND is_test THEN amount ELSE 0 END) AS tests,
    sum(CASE WHEN delivery_number = 1 AND NOT is_test AND cancelled_at IS NOT NULL
      AND payment_status = 'unpaid' THEN amount ELSE 0 END) AS cancelled
  FROM deliveries GROUP BY store_id, channel
), retained AS (
  SELECT store_id, sum(coalesce(refunded, 0)) AS refunds,
    sum(amount - coalesce(refunded, 0)) AS net
  FROM silver LEFT JOIN (${successfulRefunds}) USING (order_id)
  GROUP BY store_id
), published AS (
  SELECT store_id, sum(amount) FILTER (source = 'finance') AS finance,
    sum(amount) FILTER (source = 'sales') AS reported
  FROM reports GROUP BY store_id
)
SELECT store_id, channel, sales::BIGINT AS sales, duplicates::BIGINT AS duplicates,
  tests::BIGINT AS tests, cancelled::BIGINT AS cancelled, refunds::BIGINT AS refunds,
  net::BIGINT AS net, (abs(sales - duplicates - tests - cancelled - refunds - net)
    + abs(net - finance) + abs(sales - reported))::BIGINT AS gap
FROM published LEFT JOIN adjustments USING (store_id) LEFT JOIN retained USING (store_id)
ORDER BY store_id`,
};

function aprilReport(rows: string) {
  return `WITH batches AS (
  ${rows}
), deliveries AS (
  SELECT store_id, coalesce(supplier_id, vendor_id) AS supplier, batch_id, amount
  FROM batches
  QUALIFY row_number() OVER (PARTITION BY batch_id, store_id, coalesce(supplier_id, vendor_id)
    ORDER BY delivery_id DESC) = 1
)
SELECT store_id, count(DISTINCT supplier) AS suppliers, sum(amount)::BIGINT AS net,
  (sum(amount) - expected)::BIGINT AS gap
FROM april_controls LEFT JOIN deliveries USING (store_id)
GROUP BY store_id, expected ORDER BY store_id`;
}

export const incidentSql = aprilReport('SELECT * FROM data');

export const exercises: NorthstarExercise[] = [
  {
    chapter: 1, table: 'reports',
    sql: `SELECT month, min(source) FILTER (source = 'sales') AS sales_source,
  sum(amount) FILTER (source = 'sales') AS sales,
  min(source) FILTER (source = 'finance') AS finance_source,
  sum(amount) FILTER (source = 'finance') AS finance, sales - finance AS difference
FROM data GROUP BY month ORDER BY month`,
  },
  {
    chapter: 2, table: 'orders',
    sql: `SELECT count(*) AS records, count(DISTINCT order_id) AS orders,
  count(*) - count(order_id) AS missing_order, count(*) - count(member_id) AS missing_member,
  count(*) FILTER (event_type = 'created') AS created
FROM data`,
  },
  {
    chapter: 3, table: 'orders', joins: ['payments', 'refunds'],
    sql: `SELECT order_id, data.ordered_at, payments.paid_at, refunds.success_at,
  DATE '2026-04-07' AS cutoff, payments.amount AS received, refunds.amount AS refunded,
  payments.amount - refunds.amount AS net
FROM data JOIN payments USING (order_id) JOIN refunds USING (order_id, payment_id)
WHERE order_id = 1 AND event_type = 'created' AND refunds.status = 'success'`,
  },
  {
    chapter: 4, table: 'orders',
    sql: `SELECT channel, sum(amount) AS sales FROM data
WHERE ${march}
GROUP BY channel ORDER BY channel`,
  },
  {
    chapter: 5, table: 'orders',
    sql: `WITH deliveries AS (
  ${deliveries}
)
SELECT count(*) FILTER (delivery_number > 1) AS redeliveries,
  sum(amount) FILTER (delivery_number > 1) AS duplicates,
  min(order_id) FILTER (delivery_number > 1) AS first_duplicate,
  count(*) FILTER (delivery_number = 1 AND member_id = 1 AND amount = 10000
    AND order_id IN (1, 2)) AS retained_repeat_orders,
  sum(amount) FILTER (delivery_number = 1 AND order_id IN (1, 2)) AS retained_repeat_amount
FROM deliveries`,
  },
  {
    chapter: 6, table: 'anomalies',
    sql: `SELECT CASE WHEN order_id IS NULL THEN 'quarantine'
  WHEN member_id IS NULL THEN 'guest' ELSE 'member' END AS disposition,
  count(*) AS records, sum(amount) AS amount
FROM data GROUP BY disposition ORDER BY disposition`,
  },
  {
    chapter: 7, table: 'orders', joins: ['refunds'],
    sql: `WITH deliveries AS (
  ${deliveries}
), evidence AS (
  SELECT CASE WHEN is_test THEN 'test' ELSE 'cancelled' END AS reason, order_id, amount
  FROM deliveries WHERE delivery_number = 1 AND (is_test OR
    (cancelled_at IS NOT NULL AND payment_status = 'unpaid'))
  UNION ALL
  SELECT CASE WHEN status = 'failed' THEN 'failed_refund'
    WHEN success_at >= DATE '2026-04-08' THEN 'late_refund' ELSE 'partial_refund' END,
    order_id, amount FROM (${refundEvents})
)
SELECT reason, min(order_id) AS example_order, count(*) AS events, sum(amount) AS amount
FROM evidence GROUP BY reason ORDER BY reason`,
  },
  {
    chapter: 8, table: 'anomalies', output: 'invalid_orders', sql: 'SELECT * FROM data ORDER BY delivery_id',
    contract: [{ id: 'order', column: 'order_id', kind: 'not-null', severity: 'error' }],
  },
  {
    chapter: 9, table: 'orders', output: 'silver',
    sql: `WITH deliveries AS (
  ${deliveries}
)
SELECT * EXCLUDE (delivery_number) FROM deliveries
WHERE delivery_number = 1 AND NOT is_test AND payment_status = 'paid'
ORDER BY order_id`,
    contract: [
      { id: 'order', column: 'order_id', kind: 'not-null', severity: 'error' },
      { id: 'once', column: 'order_id', kind: 'unique', severity: 'error' },
      { id: 'paid', column: 'payment_status', kind: 'accepted-values', values: ['paid'], severity: 'error' },
    ],
  },
  {
    chapter: 10, table: 'silver', joins: ['payments', 'refunds'],
    sql: `WITH paid AS (
  SELECT order_id, count(*) AS payment_count, sum(amount) AS received
  FROM payments WHERE status = 'success' GROUP BY order_id
), returned AS (
  ${successfulRefunds}
)
SELECT CASE WHEN order_id = 3 THEN 'split' ELSE 'other' END AS sample,
  count(*) AS orders, sum(payment_count) AS payments, sum(coalesce(refund_count, 0)) AS refunds,
  sum(amount) AS gross, sum(received) AS received, sum(coalesce(refunded, 0)) AS refunded,
  sum(received - coalesce(refunded, 0)) AS net
FROM data LEFT JOIN paid USING (order_id) LEFT JOIN returned USING (order_id)
GROUP BY sample ORDER BY sample`,
  },
  { chapter: 11, ...gold },
  { chapter: 12, ...gold },
  {
    chapter: 13, table: 'gold', joins: ['stores'],
    sql: `SELECT store_id, channel, net, open_days, round(net / open_days, 2) AS daily_net
FROM data JOIN stores USING (store_id) ORDER BY store_id`,
  },
  {
    chapter: 14, table: 'silver', joins: ['members', 'touches'],
    sql: `WITH audience AS (
  SELECT DISTINCT member_id FROM touches JOIN members USING (member_id) WHERE eligible
), purchases AS (
  SELECT member_id, count(*) AS orders FROM data WHERE member_id IS NOT NULL GROUP BY member_id
)
SELECT count(*) AS eligible_members, count(*) FILTER (orders >= 2) AS repeat_members,
  round(count(*) FILTER (orders >= 2) / count(*), 4) AS repeat_rate
FROM audience LEFT JOIN purchases USING (member_id)`,
  },
  {
    chapter: 15, table: 'inventory', joins: ['products', 'arrivals', 'suppliers', 'items'],
    sql: `WITH sold AS (
  SELECT store_id, product_id, day, sum(quantity) AS units FROM items GROUP BY store_id, product_id, day
)
SELECT store_id, product_id, product_name, supplier_name,
  count(*) FILTER (stock = 0) AS stockout_days,
  count(*) FILTER (stock > 0 AND units IS NULL) AS unsold_days,
  count(*) FILTER (stock IS NULL) AS missing_days, sum(coalesce(delivered, 0)) AS arrivals
FROM data JOIN products USING (product_id) JOIN suppliers USING (supplier_id)
LEFT JOIN arrivals USING (store_id, product_id, day) LEFT JOIN sold USING (store_id, product_id, day)
GROUP BY store_id, product_id, product_name, supplier_name ORDER BY store_id, product_id`,
  },
  {
    chapter: 16, table: 'gold', sql: 'SELECT store_id, channel, net FROM data WHERE store_id = 1',
  },
  {
    chapter: 17, table: 'april', joins: ['april_controls'], output: 'april_gold',
    sql: aprilReport('SELECT * FROM data'), contract: reconciled,
  },
  {
    chapter: 18, table: 'incident', joins: ['april_controls', 'corrections'], output: 'april_gold',
    sql: aprilReport('SELECT * FROM data UNION ALL SELECT * FROM corrections'), contract: reconciled,
  },
  {
    chapter: 19, table: 'incident', joins: ['corrections'],
    sql: `WITH original AS (
  SELECT * FROM data QUALIFY row_number() OVER (PARTITION BY store_id, batch_id ORDER BY delivery_id DESC) = 1
)
SELECT store_id, batch_id, original.amount AS reported, corrections.amount AS corrected,
  CASE WHEN original.amount IS NULL THEN 'missing_store' ELSE 'yuan_to_cents' END AS cause,
  'april_gold' AS rebuild, 'gold' AS reusable
FROM corrections LEFT JOIN original USING (batch_id, store_id)
ORDER BY store_id, batch_id`,
  },
  { chapter: 20, table: 'gold', sql: 'SELECT * FROM data ORDER BY store_id' },
];
