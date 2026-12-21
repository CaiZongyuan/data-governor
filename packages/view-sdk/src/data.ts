import { locale, t } from '@data-governor/ui/locale';
import type { Finding, ViewBlock } from '@data-governor/protocol/project';

export type Rows = Finding['result']['rows'];
export type Filter = NonNullable<ViewBlock['filter']>;
export interface BlockProps {
  block: ViewBlock;
  finding: Finding;
  rows: Rows;
  activeFilter?: Filter;
  select(metric?: string, filter?: Filter): void;
}

const fieldNames: Record<string, string> = {
  sales: t('销售上报'), duplicates: t('重复上报'), tests: t('测试订单'), cancelled: t('未付取消'), refunds: t('成功退款'), net: t('净销售额'),
  orders: t('订单数'), events: t('退款笔数'), cutoff: t('截止日'), difference: t('净额差异'), order_id: t('订单号'), refund_id: t('退款单号'),
  store_id: t('门店'), channel: t('渠道'), amount: t('金额'), success_at: t('退款成功时间'), success_day: t('退款日期'), row_count: t('记录数'), records: t('记录数'),
};
export function fieldName(name: string) {
  return Object.hasOwn(fieldNames, name) ? fieldNames[name] : name;
}

const amounts = new Set(['sales', 'duplicates', 'tests', 'cancelled', 'refunds', 'net', 'amount', 'difference']);
const currency = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const percentage = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });

export function numeric(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return NaN;
  return Number.isFinite(Number(value)) ? Number(value) : NaN;
}

export function formatValue(value: unknown, unit?: ViewBlock['unit']) {
  if (value == null || value === '') return '—';
  if (unit && Number.isFinite(numeric(value))) {
    if (unit === 'cents') return t('{0} 元', currency.format(Number(value) / 100));
    if (unit === 'percent') return percentage.format(Number(value));
    return Number(value).toLocaleString(locale);
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function unitFor(block: ViewBlock, finding: Finding, name: string) {
  if (name === block.field && block.unit) return block.unit;
  if (finding.metric) return name === finding.result.columns.at(-1)?.name ? finding.metric.unit : undefined;
  return amounts.has(name) ? 'cents' : undefined;
}

export function refundDay(timestamp: unknown) {
  return typeof timestamp === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(timestamp)?.[0] : undefined;
}

export function filterRows(finding: Finding, rows: Rows, filter?: Filter) {
  if (!filter) return rows;
  const names = finding.result.columns.map(column => column.name);
  const index = names.indexOf(filter.field);
  if (index >= 0) return rows.filter(row => row[index] != null && String(row[index]) === filter.value);
  if (filter.field === 'success_day') {
    const date = names.indexOf('success_at');
    return rows.filter(row => refundDay(row[date]) === filter.value);
  }
  return [];
}
