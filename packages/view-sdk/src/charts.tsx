import { locale, t } from '@data-governor/ui/locale';
import { useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import type { Analysis, ViewBlock } from '@data-governor/protocol/project';
import { fieldName, formatValue, numeric, percentage, refundDay, unitFor, type BlockProps, type Rows } from './data';
import { Cartesian, type Datum } from './plot';

const tones = ['#336bd8', '#087f88', '#b86a09', '#8a5fbd', '#bd4559', '#618324', '#576585', '#a44990'];
const adjustments = ['duplicates', 'tests', 'cancelled', 'refunds'];
const fieldColors: Record<string, string> = {
  sales: '#285bd4', duplicates: '#5982ce', tests: '#805fb3', cancelled: '#c2822d', refunds: '#b84a61', net: '#087e70',
};

function compact(value: number, unit: ViewBlock['unit']) {
  const yuan = unit === 'cents' ? value / 100 : value;
  if (Math.abs(yuan) >= 10000 && unit !== 'percent') return t('{0} 万{1}', Number((yuan / 10000).toFixed(2)).toLocaleString(locale), unit === 'cents' ? t('元') : '');
  return formatValue(value, unit);
}

export function MetricValue({ block, finding, rows, select, field, index, kind }:
  BlockProps & { field: string; index: number; kind: Analysis['kind'] }) {
  const value = formatValue(rows[0][index], unitFor(block, finding, field));
  const amount = (name: string) => numeric(rows[0][finding.result.columns.findIndex(column => column.name === name)]);
  const adjustment = adjustments.includes(field);
  const total = adjustment ? amount('sales') - amount('net') : amount('sales');
  const ratio = amount(field) / total;
  const showShare = kind === 'reconciliation' && Number.isFinite(ratio) && total > 0 && fieldColors[field];
  return <>
    <Button className="dg-number" aria-label={`${block.title} ${value}`} onClick={() => select(field)}>{value}</Button>
    {showShare && <div className="dg-share">
      <span className="dg-scale"><span style={{ width: `${Math.max(0, Math.min(ratio, 1)) * 100}%`, background: fieldColors[field] }} /></span>
      <span>{adjustment ? t('占差额') : field === 'net' ? t('净额留存率') : t('销售基数')} {percentage.format(ratio)}</span>
    </div>}
  </>;
}

interface Sector {
  label: string;
  amount: number;
  color: string;
  active?: boolean;
  pick(): void;
}

function Ring({ sectors, title, unit }: { sectors: Sector[]; title: string; unit: ViewBlock['unit'] }) {
  const [hover, setHover] = useState<number>();
  const total = sectors.reduce((sum, sector) => sum + sector.amount, 0);
  const current = hover == null ? sectors.find(item => item.active) : sectors[hover];
  if (!Number.isFinite(total) || total <= 0 || sectors.some(item => item.amount < 0)) return <p>{t('环形图需要非负数值，合计须大于零。')}</p>;
  let offset = 0;
  return <div className="dg-ring-chart">
    <div className="dg-ring" aria-hidden="true">
      <svg viewBox="0 0 200 200" onPointerLeave={() => setHover(undefined)}>
        {sectors.map((sector, index) => {
          const portion = 100 * sector.amount / total;
          const start = offset;
          offset += portion;
          const size = Math.max(portion * 0.8, portion - (sectors.length > 1 ? 0.55 : 0));
          return <circle key={sector.label} cx="100" cy="100" r="82" fill="none" transform="rotate(-90 100 100)" pathLength="100"
            stroke={sector.color} strokeWidth={current === sector ? 30 : 23} strokeDasharray={`${size} ${100 - size}`}
            strokeDashoffset={-start} opacity={current && current !== sector ? 0.48 : 1}
            onPointerEnter={() => setHover(index)} onClick={sector.pick}>
            <title>{sector.label} · {formatValue(sector.amount, unit)} · {percentage.format(sector.amount / total)}</title>
          </circle>;
        })}
      </svg>
      <div><span>{current?.label ?? title}</span><strong>{compact(current?.amount ?? total, unit)}</strong></div>
    </div>
    <div className="dg-ring-legend">
      <p><strong>{title}</strong><span>{formatValue(total, unit)}</span></p>
      {sectors.map((sector, index) => <Button key={sector.label} aria-pressed={sector.active} onClick={sector.pick}
        onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(undefined)}
        onFocus={() => setHover(index)} onBlur={() => setHover(undefined)}>
        <span className="dg-swatch" style={{ background: sector.color }} />
        <span>{sector.label}</span><strong>{formatValue(sector.amount, unit)}</strong><span>{percentage.format(sector.amount / total)}</span>
      </Button>)}
    </div>
  </div>;
}

export function Breakdown({ finding, rows, select }: BlockProps) {
  const names = finding.result.columns.map(column => column.name);
  const sectors = adjustments.map(field => ({
    amount: numeric(rows[0][names.indexOf(field)]), label: fieldName(field), color: fieldColors[field], pick: () => select(field),
  }));
  return <Ring title={t('差额合计')} sectors={sectors} unit="cents" />;
}

function NetChange({ data, pick, selected }: { data: Datum[]; pick(point: Datum): void; selected?: string }) {
  const [first, second] = data;
  const change = second.amount - first.amount;
  const start = change > 0 ? 68 : change < 0 ? 12 : 40;
  const end = 80 - start;
  return <div className="dg-change">
    <div className="dg-change-labels">
      {data.map(point => <Button key={point.key} aria-pressed={selected === point.key} onClick={() => pick(point)}>
        <span>{point.label}</span><strong>{formatValue(point.amount, 'cents')}</strong>
      </Button>)}
    </div>
    <div className="dg-bridge" data-loss={change < 0 || undefined}>
      <svg viewBox="0 0 400 80" preserveAspectRatio="none" aria-hidden="true">
        <path d={`M0 ${start}H400 M0 ${end}H400`} stroke="var(--border,#ddd)" strokeDasharray="4 4" fill="none" />
        <path d={`M12 ${start}L388 ${end}`} stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth="2.5" />
      </svg>
      <span className="dg-bridge-dot" style={{ left: '3%', top: `${start / 80 * 100}%` }} />
      <span className="dg-bridge-dot" style={{ left: '97%', top: `${end / 80 * 100}%` }} />
      <strong>{change > 0 ? '+' : ''}{formatValue(change, 'cents')}
        {first.amount > 0 && <small>{percentage.format(change / first.amount)}</small>}
      </strong>
    </div>
  </div>;
}

export function Chart({ block, finding, rows, activeFilter, select, kind }: BlockProps & { kind: Analysis['kind'] }) {
  const names = finding.result.columns.map(column => column.name);
  const field = block.field ?? '';
  const dimension = block.dimension ?? names[0];
  const fieldIndex = names.indexOf(field);
  const dimensionIndex = names.indexOf(dimension);
  const unit = unitFor(block, finding, field);
  const data = rows.flatMap(row => {
    const key = row[dimensionIndex];
    const amount = numeric(row[fieldIndex]);
    if (key == null || !Number.isFinite(amount) || (block.type === 'scatter' && !Number.isFinite(numeric(key)))) return [];
    const label = dimension === 'store_id' ? t('门店 {0}', key) : String(key);
    return [{ key: String(key), label, amount }];
  });
  const selected = activeFilter?.field === dimension ? activeFilter.value : undefined;
  const pick = (point: Datum) => select(field, { field: dimension, value: point.key });
  if (!data.length) return <p>{t('没有可绘制的数值，请检查维度和数值列。')}</p>;
  if (kind === 'comparison' && block.type === 'bar' && dimension === 'cutoff' && field === 'net' && data.length === 2) {
    return <NetChange data={data} pick={pick} selected={selected} />;
  }
  if (block.type === 'donut') {
    const grouped = new Map<string, number>();
    for (const point of data) grouped.set(point.key, (grouped.get(point.key) ?? 0) + point.amount);
    const sectors = Array.from(grouped, ([key, amount], index) => ({
      label: dimension === 'store_id' ? t('门店 {0}', key) : key, amount, color: tones[index % tones.length],
      active: key === selected, pick: () => select(field, { field: dimension, value: key }),
    }));
    return <Ring sectors={sectors} unit={unit} title={t('{0}合计', fieldName(field))} />;
  }
  return <Cartesian {...{ data, selected, pick, unit }} type={block.type} field={fieldName(field)} dimension={fieldName(dimension)}
    color={fieldColors[field] ?? tones[0]} average={kind === 'stores' && data.length > 1} />;
}

export function RefundTrend({ rows, unfiltered, finding, activeFilter, select }: BlockProps & { unfiltered: Rows }) {
  const names = finding.result.columns.map(column => column.name);
  const timestamp = names.indexOf('success_at');
  const amount = names.indexOf('amount');
  const days = new Map<string, Datum>();
  for (const row of unfiltered) {
    const key = refundDay(row[timestamp]);
    const value = numeric(row[amount]);
    if (!key || !Number.isSafeInteger(value)) return null;
    const prior = days.get(key);
    days.set(key, { key, label: `${Number(key.slice(5, 7))}/${Number(key.slice(8))}`,
      amount: (prior?.amount ?? 0) + value, count: (prior?.count ?? 0) + 1 });
  }
  const data = [...days.values()].sort((first, second) => first.key.localeCompare(second.key));
  const sum = rows.reduce((total, row) => total + numeric(row[amount]), 0);
  const orders = new Set(rows.map(row => row[names.indexOf('order_id')])).size;
  return <div className="dg-refunds">
    <Cartesian data={data} selected={activeFilter?.field === 'success_day' ? activeFilter.value : undefined}
      pick={point => select('amount', { field: 'success_day', value: point.key })}
      field={t('每日退款额')} dimension={t('退款日期')} type="area" unit="cents" color="#2862c8" />
    <p role="status"><strong>{formatValue(sum, 'cents')}</strong> · {rows.length.toLocaleString(locale)} {t('笔退款 ·')} {orders.toLocaleString(locale)} {t('张订单')}</p>
  </div>;
}
