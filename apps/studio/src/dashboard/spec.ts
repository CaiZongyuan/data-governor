import { t } from '@data-governor/ui/locale';
import { dashboardLimits, dashboardViewSchema } from '@data-governor/protocol/dashboard';
import type { DashboardDefinition, DashboardSession, DashboardView } from '@data-governor/protocol/dashboard';

export type Column = DashboardSession['columns'][number];
export type Chart = Exclude<DashboardView, { kind: 'table' }>;
export type Arrangement = 'vconcat' | 'hconcat';

export const aggregateNames = { count: t('行数'), sum: t('求和'), avg: t('平均值'), min: t('最小值'), max: t('最大值') } as const;
export const kindNames = { bar: t('柱状图'), line: t('折线图'), table: t('明细表') } as const;
const relation = 'data';
const selection = '$filters';
const selectionParams = { filters: { select: 'crossfilter' } };

export function columnKind(column: Column) {
  if (/^(DATE|TIMESTAMP)/.test(column.type)) return 'date';
  if (/^(BOOLEAN|BOOL)$/.test(column.type)) return 'boolean';
  if (/^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)(\b|\()/i.test(column.type)) return 'number';
  if (/^(VARCHAR|TEXT|CHAR|STRING|ENUM|UUID)(\b|\()/i.test(column.type)) return 'text';
  return 'other';
}

export function viewTitle(view: DashboardView) {
  return view.title ?? (view.kind === 'table' ? kindNames.table : view.dimension);
}

export function chartFor(columns: Column[], existing: DashboardView[]): Chart | undefined {
  const used = new Set(existing.flatMap(view => view.kind === 'table' ? [] : [view.dimension]));
  const candidates = columns.filter(column => ['boolean', 'number', 'text'].includes(columnKind(column)) && !column.name.startsWith('$'));
  const score = (column: Column) => Number(used.has(column.name)) * 10 - Number(columnKind(column) === 'boolean') * 3
    - Number(/(?:vendor|category|status|type)/i.test(column.name)) * 2 - Number(/flag/i.test(column.name));
  candidates.sort((a, b) => score(a) - score(b));
  const dimension = candidates[0]?.name;
  return dimension ? { id: crypto.randomUUID(), kind: 'bar', dimension, aggregate: 'count' } : undefined;
}

export function tableFor(columns: Column[]): Extract<DashboardView, { kind: 'table' }> | undefined {
  const names = columns.filter(column => columnKind(column) !== 'other' && !column.name.startsWith('$')).slice(0, 5).map(column => column.name);
  return names.length ? { id: crypto.randomUUID(), kind: 'table', columns: names } : undefined;
}

export function starterViews(columns: Column[]) {
  const layout: DashboardView[] = [];
  for (let index = 0; index < 2; index++) {
    const chart = chartFor(columns, layout);
    if (chart && !layout.some(view => view.kind !== 'table' && view.dimension === chart.dimension)) layout.push(chart);
  }
  const table = tableFor(columns);
  if (table) layout.push(table);
  return layout;
}

export function createSpec(layout: DashboardView[], arrangement: Arrangement): DashboardDefinition['spec'] {
  return {
    params: selectionParams,
    [arrangement]: layout.map(view => {
      if (view.kind === 'table') return { input: 'table', from: relation, filterBy: selection, columns: view.columns };
      return {
        ariaLabel: viewTitle(view), xScale: 'band',
        plot: [{
          mark: view.kind === 'bar' ? 'barY' : 'lineY', data: { from: relation, filterBy: selection },
          x: view.dimension, y: { [view.aggregate]: view.aggregate === 'count' ? null : view.measure },
        }, { select: 'toggleX', as: selection }],
      };
    }),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('Mosaic Spec 需要 JSON 对象。'));
  return value as Record<string, unknown>;
}

function allowKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(t('此 Mosaic Spec 含有 Studio 尚未支持的配置。'));
}

export function readSpec(text: string, previous: DashboardView[], columns: Column[]) {
  const spec = record(JSON.parse(text));
  allowKeys(spec, ['params', 'hconcat', 'vconcat']);
  const params = record(spec.params);
  allowKeys(params, ['filters']);
  const filter = record(params.filters);
  allowKeys(filter, ['select']);
  if (filter.select !== 'crossfilter') throw new Error(t('params.filters 需要使用 crossfilter。'));
  const arrangement: Arrangement = 'hconcat' in spec ? 'hconcat' : 'vconcat';
  const components = spec[arrangement];
  if (('hconcat' in spec && 'vconcat' in spec) || !Array.isArray(components) || components.length > 16) {
    throw new Error(t('请使用一个 hconcat 或 vconcat 数组，最多 16 个组件。'));
  }
  const layout = components.map((component, index): DashboardView => {
    const item = record(component);
    const old = previous[index];
    const id = old?.id ?? crypto.randomUUID();
    if (item.input === 'table') {
      allowKeys(item, ['input', 'from', 'filterBy', 'columns']);
      if (item.from !== relation || item.filterBy !== selection) throw new Error(t('表格需要绑定 data 和 $filters。'));
      return dashboardViewSchema.parse({ id, title: old?.kind === 'table' ? old.title : undefined, kind: 'table', columns: item.columns });
    }
    allowKeys(item, ['ariaLabel', 'xScale', 'plot']);
    if (item.xScale !== 'band' || !Array.isArray(item.plot) || item.plot.length !== 2) {
      throw new Error(t('图表需要一个 barY 或 lineY 标记、band 比例尺和一个 toggleX 选择器。'));
    }
    const [mark, toggle] = item.plot.map(record);
    allowKeys(mark, ['mark', 'data', 'x', 'y']);
    allowKeys(toggle, ['select', 'as']);
    const data = record(mark.data);
    allowKeys(data, ['from', 'filterBy']);
    if (data.from !== relation || data.filterBy !== selection || toggle.select !== 'toggleX' || toggle.as !== selection) {
      throw new Error(t('图表需要绑定 data 和 $filters。'));
    }
    const transforms = Object.entries(record(mark.y));
    if (transforms.length !== 1) throw new Error(t('Y 轴需要一个聚合方式。'));
    const [[aggregate, measure]] = transforms;
    if (aggregate === 'count' && measure !== null) throw new Error(t('count 聚合使用 null 计算总行数。'));
    return dashboardViewSchema.parse({ id, kind: { barY: 'bar', lineY: 'line' }[String(mark.mark)], dimension: mark.x,
      title: item.ariaLabel === mark.x ? undefined : item.ariaLabel, aggregate, measure: measure ?? undefined });
  });
  const error = validateViews(layout, columns);
  if (error) throw new Error(error);
  return { layout, arrangement };
}

export function validateViews(layout: DashboardView[], columns: Column[]) {
  const schema = new Map(columns.map(column => [column.name, columnKind(column)]));
  for (const view of layout) {
    if (view.kind === 'table') {
      if (view.columns.length > dashboardLimits.columns || view.columns.some(name => !schema.has(name))) return t('明细表包含无效字段。');
    } else {
      const kind = schema.get(view.dimension);
      if (!kind || kind === 'other' || view.dimension.startsWith('$')) return t('无效的图表维度 {0}。', view.dimension);
      if (view.aggregate !== 'count' && (!view.measure || schema.get(view.measure) !== 'number' || view.measure.startsWith('$'))) {
        return t('所选聚合需要数值字段。');
      }
    }
  }
}
