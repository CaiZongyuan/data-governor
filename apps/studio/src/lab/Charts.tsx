import { locale, t } from '@data-governor/ui/locale';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { observableDemand, type DemandDay, type DemandModel, type planRestock } from '@data-governor/protocol/replenishment';
import './charts.css';

type Simulation = ReturnType<typeof planRestock>;
type Point = { index: number; value: number };
type Tick = { index: number; label: string };
const blue = '#2563eb';
const teal = '#008774';
const amber = '#d97706';
const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: 'CNY' });
const dayLabel = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
const units = (value: number) => t('{0} 件', decimal.format(value));

function compact(value: number) {
  if (value >= 1e8) return t('{0}亿', decimal.format(value / 1e8));
  if (value >= 1e4) return t('{0}万', decimal.format(value / 1e4));
  return value.toLocaleString(locale, { maximumSignificantDigits: 4 });
}

function ticks(peak: number, divisions: number) {
  const rough = (peak || 1) / divisions;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = power * ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(factor => factor * power >= rough) ?? 10);
  const count = Math.max(1, Math.ceil(peak / step));
  return Array.from({ length: count + 1 }, (_, index) => index * step);
}

interface Axes {
  x(index: number): number;
  y(value: number): number;
  top: number;
  bottom: number;
  right: number;
  active?: number;
  width: number;
}

interface PlotProps {
  title: string;
  max: number;
  peak: number;
  labels: Tick[];
  unit: string;
  tall?: boolean;
  selection?: number;
  onPick?(index: number): void;
  describe(index: number): string[];
  children(axes: Axes): ReactNode;
}

function Plot({ title, max, peak, labels, unit, tall, selection, onPick, describe, children }: PlotProps) {
  const chart = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  const [hover, setHover] = useState<number>();
  const [pinned, setPinned] = useState<number>();
  useLayoutEffect(() => {
    const node = chart.current!;
    const resize = () => setWidth(Math.max(130, node.clientWidth));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const height = tall ? 220 : 152;
  const top = tall ? 32 : 24;
  const bottom = height - 27;
  const vertical = ticks(peak, tall ? 5 : 4);
  const left = 14 + Math.max(20, ...vertical.map(tick => compact(tick).length * 7));
  const right = width - 19;
  const x = (index: number) => max ? left + index / max * (right - left) : (left + right) / 2;
  const y = (value: number) => bottom - value / vertical.at(-1)! * (bottom - top);
  const active = hover ?? pinned;
  const cursor = Math.min(max, active ?? selection ?? max);
  const details = describe(cursor);
  const fromPointer = (clientX: number) => {
    const local = clientX - chart.current!.getBoundingClientRect().left;
    return Math.round(max * Math.max(0, Math.min(1, (local - left) / (right - left))));
  };
  function pick(index: number) {
    const next = Math.min(max, Math.max(0, index));
    setHover(undefined);
    setPinned(next);
    onPick?.(next);
  }
  const steps: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
  const shown: Tick[] = [];
  for (const tick of labels) {
    const previous = shown.at(-1);
    if (tick.index !== max && right - x(tick.index) < 48) continue;
    if (!previous || x(tick.index) - x(previous.index) >= 45) shown.push(tick);
  }
  return <div className="lab-plot" ref={chart} role="slider" aria-label={title} tabIndex={0}
    aria-valuemin={0} aria-valuemax={max} aria-valuenow={cursor} aria-valuetext={details.join('，')}
    onPointerMove={event => setHover(fromPointer(event.clientX))} onPointerLeave={() => setHover(undefined)}
    onClick={event => pick(fromPointer(event.clientX))} onFocus={() => setPinned(selection ?? max)}
    onBlur={() => { setPinned(undefined); setHover(undefined); }}
    onKeyDown={event => {
      if (event.key in steps) pick(cursor + steps[event.key]);
      else if (event.key === 'Home') pick(0);
      else if (event.key === 'End') pick(max);
      else if (event.key === 'Enter' || event.key === ' ') pick(cursor);
      else if (event.key === 'Escape') { setPinned(undefined); setHover(undefined); }
      else return;
      event.preventDefault();
    }}>
    <svg aria-hidden="true" width={width} height={height}>
      <text x={left - 9} y={top - 13} textAnchor="end">{unit}</text>
      {vertical.map(value => <g key={value}>
        <line x1={left} x2={right} y1={y(value)} y2={y(value)} stroke={value ? '#dfe6ee' : '#c6d0df'} strokeDasharray={value ? '3 4' : undefined} />
        <text x={left - 9} y={y(value) + 4} textAnchor="end">{compact(value)}</text>
      </g>)}
      {shown.map(tick => <text key={tick.index} x={x(tick.index)} y={bottom + 20}
        textAnchor={tick.index === max && tick.label.length > 4 ? 'end' : 'middle'}>{tick.label}</text>)}
      {active != null && <line x1={x(cursor)} x2={x(cursor)} y1={top} y2={bottom} stroke="#64748b" strokeDasharray="4 3" />}
      {children({ x, y, top, bottom, right, active: active == null ? undefined : cursor, width })}
    </svg>
    {active != null && <div aria-hidden="true" className="lab-plot-tip" style={x(cursor) < width / 2 ? { right: 2 } : { left: 2 }}>
      <strong>{details[0]}</strong>{details.slice(1).map(line => <div key={line}>{line}</div>)}
    </div>}
  </div>;
}

function Series({ points, axes, color, dashed, fill, dots = true }: {
  points: Point[]; axes: Axes; color: string; dashed?: boolean; fill?: boolean; dots?: boolean;
}) {
  const shade = useId();
  const { x, y, bottom, active } = axes;
  const path = points.map(({ index, value }, i) => `${i ? 'L' : 'M'}${x(index)} ${y(value)}`).join(' ');
  if (!points.length) return null;
  return <g>
    {fill && <>
      <defs><linearGradient id={shade} x1="0" x2="0" y1="0" y2="1">
        <stop stopColor={color} stopOpacity=".16" /><stop offset="1" stopColor={color} stopOpacity=".015" />
      </linearGradient></defs>
      <path fill={`url(#${shade})`} d={`${path} L${x(points.at(-1)!.index)} ${bottom} L${x(points[0].index)} ${bottom}Z`} />
    </>}
    <path d={path} stroke={color} strokeWidth={2} fill="none" strokeLinejoin="round" strokeLinecap="round" strokeDasharray={dashed ? '5 4' : undefined} />
    {dots && points.map(({ index, value }) => <circle key={index} cx={x(index)} cy={y(value)} r={index === active ? 4.8 : Math.min(2.6, (x(1) - x(0)) / 3)}
      fill={index === active ? color : 'white'} stroke={color} strokeWidth="1.6" />)}
  </g>;
}

function Key({ color, children, dashed, band }: { color: string; children: ReactNode; dashed?: boolean; band?: boolean }) {
  return <span><i style={{ color }} className={band ? 'band' : dashed ? 'dash' : undefined} />{children}</span>;
}

export function DemandChart({ days, model, plan }: { days: DemandDay[]; model: DemandModel; plan: Simulation }) {
  const [zoom, setZoom] = useState(false);
  const actual = zoom ? model.validationDays : days;
  const validation = model.models.find(candidate => candidate.id === model.selected)!.validation;
  const future = plan.forecast;
  const split = actual.length - validation.length;
  const backtest = validation.map((value, i) => ({ index: split + i, value }));
  const forecast = future.map(({ units: value }, i) => ({ index: actual.length + i, value }));
  const history: Point[][] = [[]];
  actual.forEach((day, index) => {
    if (observableDemand(day)) history.at(-1)!.push({ index, value: day.sold });
    else if (history.at(-1)!.length) history.push([]);
  });
  const peak = Math.max(...history.flat().map(point => point.value), ...validation, ...future.map(day => day.high));
  const dates = [...actual, ...future];
  const labels = dates.flatMap(({ day }, index) => index % (zoom ? 2 : 4) === 0 || index === dates.length - 1
    ? [{ index, label: dayLabel(day) }] : []);
  function describe(index: number) {
    const day = actual[index];
    if (!day) {
      const result = future[index - actual.length];
      return [dayLabel(result.day), t('预测 {0}', units(result.units)), t('场景 {0} – {1}', decimal.format(result.low), units(result.high))];
    }
    const status = day.open === false ? t('无营业记录') : day.stock == null ? t('盘点缺失') : t('日末缺货');
    const lines = [dayLabel(day.day), t('实际 {0}', units(day.sold))];
    if (index >= split) lines.push(t('回测 {0}', units(validation[index - split])));
    if (!observableDemand(day)) lines.push(t('{0}，未计入', status));
    return lines;
  }
  return <div className="lab-chart">
    <div className="lab-chart-key">
      <Key color={blue}>{t('实际销量')}</Key><Key color={amber} dashed>{t('留出回测')}</Key><Key color={teal}>{t('需求预测')}</Key><Key color={teal} band>{t('场景范围')}</Key>
      <button type="button" aria-pressed={zoom} onClick={() => setZoom(value => !value)}>{zoom ? t('查看全周期') : t('放大后 14 天')}</button>
    </div>
    <Plot key={String(zoom)} title={t('按日查看实际销量、回测和预测')} tall max={dates.length - 1} labels={labels} peak={peak} unit={t('件')} describe={describe}>
      {axes => {
        const { x, y, top, bottom, right, width } = axes;
        const boundary = x(actual.length - 0.5);
        const start = split ? x(split - 0.5) : x(0);
        const band = future.map((day, i) => `${x(actual.length + i)},${y(day.high)}`)
          .concat(future.map((day, i) => `${x(actual.length + i)},${y(day.low)}`).reverse());
        return <>
          {split > 0 && <text x={(start + x(0)) / 2} y={16} textAnchor="middle">{t('训练期')}</text>}
          <rect x={start} y={top} width={boundary - start} height={bottom - top} fill={amber} opacity=".045" />
          <rect x={boundary} y={top} width={right - boundary} height={bottom - top} fill={teal} opacity=".045" />
          <text x={(start + boundary) / 2} y={16} textAnchor="middle" style={{ fill: '#985400' }}>{width < 360 ? t('回测') : t('回测期')}</text>
          <text x={(boundary + right) / 2} y={16} textAnchor="middle" style={{ fill: '#00715f' }}>{width < 360 ? t('预测') : t('预测期')}</text>
          {[start, boundary].map(pos => <line key={pos} x1={pos} x2={pos} y1={22} y2={bottom} stroke="#a4b2c7" strokeDasharray="3 4" />)}
          {history.map(segment => <Series key={segment[0]?.index} points={segment} axes={axes} color={blue} fill />)}
          <polygon fill={teal} opacity=".18" points={band.join(' ')} />
          <Series points={backtest} axes={axes} color={amber} dashed />
          <Series points={forecast} axes={axes} color={teal} />
        </>;
      }}
    </Plot>
  </div>;
}

export function LossChart({ plan, onQuantity }: { plan: Simulation; onQuantity(value: number): void }) {
  const { manual, recommended, curve, maxQuantity } = plan;
  const points = curve.map(item => ({ index: item.quantity, value: item.loss }));
  const labels = ticks(maxQuantity, 5).filter(value => value < maxQuantity * .9 && Number.isInteger(value));
  labels.push(maxQuantity);
  // Expected loss is linear between consecutive integer-demand breakpoints.
  function lossAt(quantity: number) {
    const end = points.findIndex(item => item.index >= quantity);
    const b = points[end];
    if (b.index === quantity) return b.value;
    const a = points[end - 1];
    return a.value + (b.value - a.value) * (quantity - a.index) / (b.index - a.index);
  }
  return <div className="lab-chart">
    <div className="lab-chart-key">
      <Key color={blue}>{t('当前')} {units(manual.quantity)}</Key><Key color={teal}>{t('推荐')} {units(recommended.quantity)}</Key>
    </div>
    <Plot title={t('补货量与预期损失，按左右键调整数量')} max={maxQuantity} selection={manual.quantity} unit={t('元')}
      peak={Math.max(...points.map(point => point.value))} labels={labels.map(index => ({ index, label: compact(index) }))}
      describe={quantity => [t('补货 {0}', units(quantity)), t('损失 {0}', currency.format(lossAt(quantity)))]} onPick={onQuantity}>
      {axes => <>
        <Series points={points} axes={axes} color="#596c89" dots={false} fill />
        {[manual, recommended].map((point, index) => {
          const color = index ? teal : blue;
          return <g key={color} transform={`translate(${axes.x(point.quantity)} ${axes.y(point.loss)})`}>
            <line y2={axes.bottom - axes.y(point.loss)} stroke={color} strokeDasharray="4 3" />
            <circle r={index ? 10 : 8} fill={color} fillOpacity=".13" />
            <circle r={!index && manual.quantity === recommended.quantity ? 7 : 5} fill={color} stroke="white" strokeWidth="1.6" />
          </g>;
        })}
        {axes.active != null && <circle cx={axes.x(axes.active)} cy={axes.y(lossAt(axes.active))} r={3} fill={blue} />}
      </>}
    </Plot>
  </div>;
}

export function StockChart({ plan }: { plan: Simulation }) {
  const { manual, recommended, forecast } = plan;
  const labels = forecast.map(({ day }, index) => ({ index, label: dayLabel(day) }));
  const points = (inventory: number[]) => inventory.map((value, index) => ({ index, value }));
  return <div className="lab-chart">
    <div className="lab-chart-key"><Key color={blue} dashed>{t('当前方案')}</Key><Key color={teal}>{t('推荐方案')}</Key></div>
    <Plot title={t('按日对比预计日末库存')} unit={t('件')} labels={labels} max={labels.length - 1}
      peak={Math.max(...manual.inventory, ...recommended.inventory)}
      describe={index => [labels[index].label, t('当前 {0}', units(manual.inventory[index])), t('推荐 {0}', units(recommended.inventory[index]))]}>
      {axes => <>
        <Series points={points(recommended.inventory)} axes={axes} color={teal} fill />
        <Series points={points(manual.inventory)} axes={axes} color={blue} dashed />
      </>}
    </Plot>
  </div>;
}
