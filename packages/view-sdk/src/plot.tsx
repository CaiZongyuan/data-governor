import { locale, t } from '@data-governor/ui/locale';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@ui-sdk/react/button';
import type { ViewBlock } from '@data-governor/protocol/project';
import { formatValue } from './data';

export interface Datum {
  key: string;
  label: string;
  amount: number;
  count?: number;
}

interface CartesianProps {
  data: Datum[];
  field: string;
  dimension: string;
  unit: ViewBlock['unit'];
  type: ViewBlock['type'];
  color: string;
  average?: boolean;
  selected?: string;
  pick(point: Datum): void;
}

function scale(values: number[], zero: boolean, divisions: number) {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const minimum = zero ? Math.min(0, low) : low;
  const maximum = zero ? Math.max(0, high) : high;
  const span = maximum - minimum;
  const rawStep = (span || Math.abs(maximum) || 1) / divisions;
  const power = 10 ** Math.floor(Math.log10(rawStep));
  const step = ([1, 2, 2.5, 5, 10].find(candidate => candidate * power >= rawStep) ?? 10) * power;
  const from = Math.floor(minimum / step) * step - (span ? 0 : step);
  const to = Math.ceil(maximum / step) * step + (span ? 0 : step);
  const ticks = Array.from({ length: Math.round((to - from) / step) + 1 }, (_, index) => from + index * step);
  return { ticks, position: (value: number) => (value - from) / (to - from) };
}

function tick(value: number, unit?: ViewBlock['unit']) {
  const number = unit === 'cents' ? value / 100 : unit === 'percent' ? value * 100 : value;
  const magnitude = Math.abs(number);
  if (unit === 'percent') return `${Number(number.toPrecision(5))}%`;
  if (locale === 'en' && magnitude >= 10000) return number.toLocaleString(locale, { notation: 'compact', maximumSignificantDigits: 4 });
  if (magnitude >= 100000000) return t('{0}亿', Number((number / 100000000).toPrecision(5)));
  if (magnitude >= 10000) return t('{0}万', Number((number / 10000).toPrecision(5)));
  return Number(number.toPrecision(5)).toLocaleString(locale, { maximumFractionDigits: 6 });
}

export function Cartesian({ data, type, field, dimension, unit, color, average, selected, pick }: CartesianProps) {
  const chart = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hovered, setHovered] = useState<number>();
  const gradient = useId();
  useLayoutEffect(() => {
    const node = chart.current;
    if (!node) return;
    const resize = () => setWidth(Math.max(120, node.clientWidth));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const height = 224;
  const top = 18;
  const bottom = height - 28;
  const columns = type === 'bar';
  const scattered = type === 'scatter';
  const vertical = scale(data.map(point => point.amount), columns || type === 'area', 5);
  const horizontal = scattered ? scale(data.map(point => Number(point.key)), false, width > 380 ? 5 : 3) : undefined;
  const left = Math.min(width * 0.35, 18 + Math.max(...vertical.ticks.map(value => tick(value, unit).length)) * 7);
  const right = width - (scattered ? 24 : 10);
  const interval = (right - left) / data.length;
  const barWidth = Math.min(68, Math.max(1, interval * 0.52));
  const ordinate = (value: number) => bottom - (bottom - top) * vertical.position(value);
  const baseline = ordinate(0);
  const mean = data.reduce((sum, item) => sum + item.amount, 0) / data.length;
  const points = data.map((item, index) => ({
    ...item,
    horizontal: horizontal ? left + horizontal.position(Number(item.key)) * (right - left) : left + interval * (index + 0.5),
    vertical: ordinate(item.amount),
  }));
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${point.horizontal},${point.vertical}`).join(' ');
  const stride = Math.max(1, Math.ceil((data.every(point => point.label.length <= 3) ? 29 : 56) / interval));
  const focus = hovered === undefined ? undefined : points[hovered];
  return <div className="dg-chart" ref={chart}>
    <div className="dg-key">
      <span><span className="dg-swatch" style={{ background: color }} />{field}{unit === 'cents' && t('（元）')}</span>
      {average && <span><span className="dg-mean" />{t('均值')} {formatValue(mean, unit)}</span>}
      <span>{dimension}</span>
    </div>
    <div className="dg-plot" style={{ height }}>
      <svg aria-hidden="true" width={width} height={height}>
        <defs><linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity=".22"/><stop offset="100%" stopColor={color} stopOpacity=".02"/>
        </linearGradient></defs>
        {vertical.ticks.map(value => <g key={value} transform={`translate(0 ${ordinate(value)})`}>
          <line x1={left} x2={right} stroke={value === 0 ? '#b6c0cc' : '#e6e9ef'} strokeDasharray={value ? '3 4' : undefined} />
          <text x={left - 8} y="4" textAnchor="end">{tick(value, unit)}</text>
        </g>)}
        {horizontal?.ticks.map(value => <text key={value} x={left + horizontal.position(value) * (right - left)}
          y={height - 6} textAnchor="middle">{tick(value)}</text>)}
        {type === 'area' && <path fill={`url(#${gradient})`} d={`${path} L${points.at(-1)!.horizontal},${baseline} L${points[0].horizontal},${baseline} Z`} />}
        {(type === 'line' || type === 'area') && <path d={path} stroke={color} strokeWidth="2.5" strokeLinejoin="round" fill="none" />}
        {points.map((point, index) => {
          const active = point.key === selected || index === hovered;
          const ink = point.amount < 0 && columns ? '#b23e57' : color;
          const labelSize = Math.max(3, Math.floor((interval * stride) / 10));
          return <g key={`${point.key}:${index}`}>
            {!horizontal && !(index % stride) && <text x={point.horizontal} y={height - 6}
              textAnchor={stride === 1 ? 'middle' : index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}>
              {point.label.length > labelSize ? `${point.label.slice(0, labelSize)}…` : point.label}
            </text>}
            {active && !columns && <line x1={point.horizontal} x2={point.horizontal} y1={top} y2={bottom} stroke={ink} strokeDasharray="3 4" />}
            {columns ? <rect x={point.horizontal - barWidth / 2} y={Math.min(point.vertical, baseline)} width={barWidth}
              height={Math.abs(point.vertical - baseline)} rx={Math.min(4, barWidth / 4)} fill={ink}
              opacity={selected && !active ? 0.36 : active ? 1 : 0.9} /> :
              (data.length < 40 || scattered || active) && <circle cx={point.horizontal} cy={point.vertical} r={active ? 6 : 4}
                stroke={scattered ? 'white' : ink} strokeWidth={scattered ? 1 : 2} fill={active || scattered ? ink : 'white'} fillOpacity={scattered ? 0.76 : 1} />}
            {columns && interval >= 94 && <text className="dg-value" textAnchor="middle" x={point.horizontal} y={point.vertical - 7}>
              {tick(point.amount, unit)}
            </text>}
          </g>;
        })}
        {average && <line x1={left} x2={right} y1={ordinate(mean)} y2={ordinate(mean)} stroke="#596173" strokeWidth="1.5" strokeDasharray="6 5" />}
      </svg>
      {points.map((point, index) => {
        const name = `${point.label} · ${formatValue(point.amount, unit)}${point.count ? t(' · {0} 笔', point.count) : ''}`;
        return <Button key={`${point.key}:${index}`} className="dg-plot-point" aria-label={name} aria-pressed={point.key === selected}
          style={{ left: point.horizontal, top: scattered ? point.vertical : (top + bottom) / 2,
            width: scattered ? 18 : interval, height: scattered ? 18 : bottom - top }}
          onFocus={() => setHovered(index)} onBlur={() => setHovered(undefined)} onPointerEnter={() => setHovered(index)}
          onPointerLeave={() => setHovered(undefined)} onClick={() => pick(point)} />;
      })}
      {focus && <div className="dg-pop" aria-hidden="true" style={{
        left: Math.max(Math.min(width / 2, 90), Math.min(focus.horizontal, width - 90)),
        top: focus.vertical < 82 ? focus.vertical + 14 : focus.vertical - 70,
      }}>
        <span>{focus.label}{focus.count && t(' · {0} 笔', focus.count)}</span><strong>{formatValue(focus.amount, unit)}</strong>
      </div>}
    </div>
  </div>;
}
