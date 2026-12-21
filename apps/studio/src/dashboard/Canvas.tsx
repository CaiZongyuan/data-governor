import { t } from '@data-governor/ui/locale';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { barY, dot, height, line, marginBottom, marginLeft, width, xDomain, xLabel, xScale, xTickFormat, yGrid, yLabel } from '@uwdata/vgplot';
import { dashboardLimits } from '@data-governor/protocol/dashboard';
import type { DashboardFilter, DashboardView } from '@data-governor/protocol/dashboard';
import { StudioError } from '@/api';
import { Icon } from '@/components/icons';
import { Busy, DataTable, EmptyState, ErrorNotice } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { chartNumber, filterValue, formatCell, readRows } from './arrow';
import { Choice } from './controls';
import { Filters } from './Filters';
import { createMosaicSession } from './mosaic';
import type { MosaicSession, ViewQuery } from './mosaic';
import { aggregateNames, kindNames, viewTitle } from './spec';
import type { Arrangement, Chart, Column } from './spec';

type CellRows = ReturnType<typeof readRows>;
type Point = { key: string; label: string; numeric: number | null; exact: string; value: ReturnType<typeof filterValue> };
type Equality = Extract<DashboardFilter, { op: 'eq' }>;
const PAGE_SIZE = 20;
const GROUPS = 40;

function useRows(session: MosaicSession, query: ViewQuery, names: string[], limit: number) {
  const { generation: _generation, ...dataQuery } = query;
  const dataKey = JSON.stringify({ query: dataQuery, names });
  const key = JSON.stringify({ query, names });
  const [attempt, retry] = useState(0);
  const keyWithAttempt = `${key}:${attempt}`;
  const [response, setResponse] = useState<{ key: string; dataKey: string; rows?: CellRows; error?: unknown }>();
  useEffect(() => {
    const controller = new AbortController();
    const args: { query: ViewQuery; names: string[] } = JSON.parse(key);
    void session.query(args.query, controller.signal).then(table => {
      const rows = readRows(table, args.names, limit, dashboardLimits.valueBytes);
      if (!controller.signal.aborted) setResponse({ key: keyWithAttempt, dataKey, rows });
    }).catch(error => {
      if (!controller.signal.aborted) setResponse({ key: keyWithAttempt, dataKey, error });
    });
    return () => controller.abort();
  }, [session, key, keyWithAttempt, dataKey, limit]);
  const current = response?.key === keyWithAttempt;
  return { response: current || (response?.rows && response.dataKey === dataKey) ? response : undefined,
    pending: !current, retry: () => retry(count => count + 1) };
}

function MosaicPlot({ session, points, view, selected, select }: {
  session: MosaicSession; points: Point[]; view: Chart; selected: Equality['value'] | undefined; select(point: Point): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const actions = useRef(select);
  useEffect(() => { actions.current = select; }, [select]);
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const labels = new Map(points.map(point => [point.key, point.label]));
    const plotted = points.filter(point => point.numeric !== null);
    let previousWidth = 0;
    let destroy: (() => void) | undefined;
    function render(contentWidth: number) {
      const availableWidth = Math.floor(contentWidth);
      if (availableWidth < 1 || availableWidth === previousWidth || !container) return;
      previousWidth = availableWidth;
      const mark = { x: 'key', y: 'numeric', title: plotted.map(point => `${point.label} · ${point.exact}`) };
      const fill = plotted.map(point => point.value !== undefined && point.value === selected ? 'var(--accent)' : 'var(--brand)');
      const marks = view.kind === 'bar' ? [barY(plotted, { ...mark, fill })] : [
        line(plotted, { ...mark, stroke: 'var(--accent)' }), dot(plotted, { ...mark, fill, r: 4 }),
      ];
      destroy?.();
      const rendered = session.plot(...marks, width(availableWidth), height(220), marginLeft(68), marginBottom(36),
        xDomain(points.map(point => point.key)), xLabel(view.dimension),
        xScale('band'), xTickFormat((key: string) => {
          const label = labels.get(key) ?? key;
          const stride = Math.max(1, Math.ceil(points.length * 47 / availableWidth));
          return Number(key) % stride ? '' : label.length > 13 ? `${label.slice(0, 12)}…` : label;
        }), yGrid(true), yLabel(aggregateNames[view.aggregate]));
      const chart = rendered.element;
      destroy = rendered.destroy;
      chart.setAttribute('aria-hidden', 'true');
      const selector = view.kind === 'bar' ? '[aria-label="bar"] rect' : '[aria-label="dot"] circle';
      chart.addEventListener('click', event => {
        if (!(event.target instanceof Element)) return;
        const mark = event.target.closest(selector);
        if (!mark) return;
        const point = plotted[Array.from(chart.querySelectorAll(selector)).indexOf(mark)];
        if (!point || point.value === undefined) return;
        actions.current(point);
      });
      container.replaceChildren(chart);
    }
    render(container.clientWidth);
    const resize = new ResizeObserver(([entry]) => render(entry.contentRect.width));
    resize.observe(container);
    return () => { resize.disconnect(); destroy?.(); container.replaceChildren(); };
  }, [session, points, view.dimension, view.kind, view.aggregate, selected]);
  return <div ref={ref} className="dash-plot" />;
}

function ChartResult({ session, view, rows, selection, select, disabled }: {
  session: MosaicSession; view: Chart; rows: CellRows; selection: Equality | undefined; select(value: Equality['value'] | undefined): void; disabled: boolean;
}) {
  const result = useMemo(() => {
    try {
      return { points: rows.slice(0, GROUPS).map(([dimension, value], index): Point => ({ key: String(index),
        label: formatCell(dimension), value: filterValue(dimension), numeric: chartNumber(value), exact: formatCell(value) })) };
    } catch (error) { return { error }; }
  }, [rows]);
  const { points, error } = result;
  if (!points) return <ErrorNotice error={error} />;
  if (!points.length) return <EmptyState title={t('当前筛选没有数据')} />;
  const selected = points.find(point => point.value !== undefined && point.value === selection?.value);
  const choices = points.filter(point => point.value !== undefined);
  const selectPoint = (point: Point) => { if (!disabled) select(point.key === selected?.key ? undefined : point.value); };
  return <>
    {points.some(point => point.numeric !== null) ? <MosaicPlot session={session} points={points} view={view} selected={selection?.value} select={selectPoint} />
      : <EmptyState title={t('当前分组没有数值')} />}
    {!!choices.length && <Choice label={t('{0}联动筛选', viewTitle(view))} disabled={disabled} value={selected?.key ?? 'all'}
      items={[{ value: 'all', label: t('全部') }, ...choices.map(point => ({ value: point.key, label: `${point.label} · ${point.exact}` }))]}
      onChange={key => select(choices.find(point => point.key === key)?.value)} />}
    {rows.length > GROUPS && <p className="muted">{t('显示前')} {GROUPS} {t('个分组。')}</p>}
    {choices.length !== points.length && <details className="dash-chart-values"><summary>{t('分组值')}</summary>
      <DataTable columns={[view.dimension, aggregateNames[view.aggregate]]} rows={points.map(point => [point.label, point.exact])} />
    </details>}
  </>;
}

function ViewResult({ session, view, filters, generation, selection, select, selectionDisabled, renewSession }: {
  session: MosaicSession; view: DashboardView; filters: DashboardFilter[]; generation: number;
  selection: Equality | undefined; select(value: Equality['value'] | undefined): void; selectionDisabled: boolean;
  renewSession(): void;
}) {
  const [page, setPage] = useState({ offset: 0, generation });
  const offset = page.generation === generation ? page.offset : 0;
  const limit = view.kind === 'table' ? PAGE_SIZE + 1 : GROUPS + 1;
  const base = { generation, viewId: view.id, filters, limit };
  const { response, pending, retry } = useRows(session, view.kind === 'table' ? { ...base, op: 'page', offset } : { ...base, op: 'aggregate' },
    view.kind === 'table' ? view.columns : ['dimension', 'value'], limit);
  const expired = response?.error instanceof StudioError && response.error.code === 'DASHBOARD_SESSION_NOT_FOUND';
  const fallback = response ? <ErrorNotice error={response.error} action={<Button size="sm" variant="outline"
    onClick={expired ? renewSession : retry}>{expired ? t('重新连接') : t('重试数据')}</Button>} /> : <Busy>{t('正在读取固定版本…')}</Busy>;
  if (view.kind !== 'table') return response?.rows ? <ChartResult session={session} view={view} rows={response.rows}
    selection={selection} select={select} disabled={selectionDisabled} /> : fallback;
  const rows = response?.rows?.slice(0, PAGE_SIZE).map(row => row.map(formatCell));
  const hasMore = (response?.rows?.length ?? 0) > PAGE_SIZE;
  return <>
    {rows ? rows.length ? <DataTable columns={view.columns} rows={rows} /> : <EmptyState title={t('当前筛选没有数据')} /> : fallback}
    <div className="dash-pagination" aria-label={t('{0}分页', viewTitle(view))}>
      <Button size="sm" variant="outline" aria-disabled={!offset || pending}
        onClick={() => { if (offset && !pending) setPage({ offset: offset - PAGE_SIZE, generation }); }}>{t('上一页')}</Button>
      <span role="status">{rows && (rows.length ? t('{0}–{1} 行', offset + 1, offset + rows.length) : t('0 行'))}</span>
      <Button size="sm" variant="outline" aria-disabled={!hasMore || pending}
        onClick={() => { if (hasMore && !pending) setPage({ offset: offset + PAGE_SIZE, generation }); }}>{t('下一页')}</Button>
    </div>
  </>;
}

export interface CanvasProps {
  workspacePath: string; sessionId: string; layout: DashboardView[]; arrangement: Arrangement;
  columns: Column[]; active?: string; filters: DashboardFilter[];
  setActive(id: string): void; setFilters(filters: DashboardFilter[]): void; renewSession(): void;
}

function LinkedCanvas({ session, layout, arrangement, columns, active, filters, setActive, setFilters, renewSession }: CanvasProps & { session: MosaicSession }) {
  const clauses = useSyncExternalStore(session.subscribe, session.snapshot);
  const selections = new Map(clauses.map(clause => [clause.source, clause.value as Equality]));
  const [generationState, setGeneration] = useState({ filters, clauses, generation: 0 });
  const changed = generationState.filters !== filters || generationState.clauses !== clauses;
  const generation = changed ? generationState.generation + 1 : generationState.generation;
  if (changed) setGeneration({ filters, clauses, generation });
  const linked = Array.from(selections.values());
  return <section className="dash-canvas" aria-label={t('Dashboard 画布')}>
    <Filters columns={columns} filters={filters} linked={linked} update={next => {
      if (next.length + linked.length > 32) session.clearSelection();
      setFilters(next);
    }} clearLinked={() => session.clearSelection()} />
    {layout.length ? <div className="dash-views" data-arrangement={arrangement}>{layout.map(view => {
      const source = session.source(view.id);
      const selection = selections.get(source);
      const others = Array.from(selections.entries()).filter(([key]) => key !== source).map(([, filter]) => filter);
      return <Card size="sm" className="dash-view" data-active={view.id === active} key={view.id}>
        <CardHeader><CardTitle><h2>{viewTitle(view)}</h2></CardTitle>
          <CardDescription>{view.kind === 'table' ? t('{0} 个字段', view.columns.length) : `${kindNames[view.kind]} · ${aggregateNames[view.aggregate]}`}</CardDescription>
          <CardAction><Button size="icon-sm" variant={view.id === active ? 'secondary' : 'ghost'}
            aria-label={t('配置 {0}', viewTitle(view))} aria-pressed={view.id === active} onClick={() => setActive(view.id)}>
            <Icon name={view.kind === 'table' ? 'table' : 'chart-bar'} />
          </Button></CardAction>
        </CardHeader>
        <CardContent><ViewResult view={view} session={session} filters={[...filters, ...others]} generation={generation} renewSession={renewSession}
          selection={selection} selectionDisabled={filters.length + linked.length >= 32 && !selection}
          select={value => { if (view.kind !== 'table') session.select(source, value === undefined ? null : { op: 'eq', column: view.dimension, value }); }} />
        </CardContent>
      </Card>;
    })}</div> : <EmptyState title={t('画布为空')} description={t('在配置检查器中添加图表或明细表。')} />}
  </section>;
}

export function Canvas(props: CanvasProps) {
  const { workspacePath, sessionId } = props;
  const [mosaic, setMosaic] = useState<MosaicSession>();
  useEffect(() => {
    const session = createMosaicSession(workspacePath, sessionId);
    setMosaic(session);
    return () => session.close();
  }, [workspacePath, sessionId]);
  return mosaic ? <LinkedCanvas {...props} session={mosaic} /> : <Busy />;
}
