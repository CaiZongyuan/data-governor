import type { Catalog } from '@data-governor/core';
import { AppError } from '@data-governor/protocol';

// The calendar keeps absent stock as NULL. A sale of any product marks the store open.
export const demandSql = `WITH calendar AS (
  SELECT store_id, product_id, DATE '2026-03-01' + n::INTEGER AS day
  FROM range(1, 5) stores(store_id)
  CROSS JOIN range(1, 9) products(product_id)
  CROSS JOIN range(31) dates(n)
), sales AS (
  SELECT store_id, product_id, day, sum(quantity) AS units,
    count(*) <> count(quantity) OR min(quantity) < 0 OR bool_or(quantity <> trunc(quantity)) AS invalid_units
  FROM data
  WHERE day BETWEEN DATE '2026-03-01' AND DATE '2026-03-31' OR day IS NULL
  GROUP BY store_id, product_id, day
), levels AS (
  SELECT store_id, product_id, day, max(stock) AS stock, count(*) AS snapshots
  FROM inventory
  WHERE day BETWEEN DATE '2026-03-01' AND DATE '2026-03-31' OR day IS NULL
  GROUP BY store_id, product_id, day
)
SELECT store_id, product_id, day, coalesce(units, 0) AS sold, stock,
  count(units) OVER (PARTITION BY store_id, day) > 0 AS opened, invalid_units, snapshots
FROM calendar FULL JOIN sales USING (store_id, product_id, day)
FULL JOIN levels USING (store_id, product_id, day)
ORDER BY store_id, product_id, day`;

function invalid(message: string): never {
  throw new AppError('INVALID_DEMAND_DATA', message, 422);
}

// DuckDB serializes BIGINT/HUGEINT as decimal strings.
function units(value: unknown, label: string) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`${label}需要非负整数。`);
  return value;
}

export async function loadDemand(catalog: Catalog, workspacePath: string, id: string, expectedRevision: number) {
  const project = await catalog.getProject(workspacePath, id);
  if (project.revision !== expectedRevision) throw new AppError('REVISION_CONFLICT', '项目已更新，请重新打开补货决策。', 409);
  if (project.origin?.kind === 'snapshot') throw new AppError('PROJECT_READ_ONLY', '快照仅供复核，请在有原始数据的项目中训练。', 409);
  const { items, inventory } = project.bindings;
  if (!items || !inventory) throw new AppError('BINDING_REQUIRED', '补货决策需要绑定销售明细 items 和日末库存 inventory。', 422);
  const result = await catalog.queryDataset({
    workspacePath, ...items, inputs: [{ alias: 'inventory', ...inventory }],
    sql: demandSql, parameters: [], limit: 1000, offset: 0,
  }).catch(error => {
    if (error instanceof AppError && error.code === 'QUERY_FAILED') {
      invalid('请核对两表的 store_id、product_id、day（DATE），以及 items.quantity 和 inventory.stock 的数值类型。');
    }
    throw error;
  });
  if (result.columns[2]?.type !== 'DATE') invalid('两表的 day 都应为本地营业日期（DATE），请先按门店时区转换时间戳。');
  if (result.hasMore || result.rows.length !== 4 * 8 * 31) invalid('请核对北辰三月数据中的门店编号（1–4）、商品编号（1–8）和日期缺失值。');
  const rows = result.rows.map(([storeId, productId, day, sold, stock, open, invalidUnits, snapshots]) => {
    const store = units(storeId, '门店编号');
    const product = units(productId, '商品编号');
    const label = `门店 ${store} 商品 ${product} · ${day}`;
    if (typeof day !== 'string' || !/^2026-03-\d{2}$/.test(day) || typeof open !== 'boolean') invalid(`${label} 营业日期无效。`);
    if (invalidUnits) invalid(`${label} 销量明细含缺失值、负数或非整数。`);
    if (Number(snapshots) > 1) invalid(`${label} 存在多条日末库存，请先消除重复盘点。`);
    return { store, product, day, sold: units(sold, `${label} 销量`), stock: stock === null ? null : units(stock, `${label} 库存`), open };
  });
  if (!rows.some(row => row.open)) invalid('销售明细缺少 2026 年三月的记录。');
  if (!rows.some(row => row.stock !== null)) invalid('库存表缺少 2026 年三月的有效盘点记录。');
  return { rows };
}
