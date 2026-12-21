import { locale, t } from '@data-governor/ui/locale';
import { Component, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@ui-sdk/react/button';
import { Icon } from '@data-governor/ui/icon';
import type { Analysis, Project, ViewBlock } from '@data-governor/protocol/project';
import { fieldName, filterRows, formatValue, unitFor, type BlockProps, type Filter, type Rows } from './data';
import { Chart, Breakdown, RefundTrend, MetricValue } from './charts';
export { fieldName, formatValue } from './data';

export const componentCatalog = {
  metric: t('指标'), table: t('表格'), comparison: t('口径对比'), evidence: t('证据明细'),
  bar: t('条形图'), line: t('折线图'), area: t('面积图'), donut: t('环形图'), scatter: t('散点图'), text: t('说明'), extension: t('扩展组件'),
} as const;

export interface Selection {
  projectId: string;
  viewId: string;
  revision: number;
  componentId: string;
  label: string;
  findingId?: string;
  analysisId?: string;
  metric?: string;
  filters?: Filter[];
  inputs: Analysis['bindings'];
}

export interface ViewExtension {
  id: string;
  name: string;
  version: 1;
  render(props: BlockProps): ReactNode;
}

export function EvidenceTable({ block, finding, rows, select }: BlockProps) {
  const { columns, hasMore } = finding.result;
  const [offset, setOffset] = useState(0);
  const start = offset >= rows.length ? 0 : offset;
  const end = Math.min(rows.length, start + 15);
  return <>
    <div className="dg-table" role="region" tabIndex={0} aria-label={t('{0}明细', block.title)}>
      <table>
        <thead><tr>{columns.map(({ name }) => <th scope="col" key={name}>{fieldName(name)}</th>)}</tr></thead>
        <tbody>{rows.slice(start, end).map((row, index) => <tr key={`${start + index}:${String(row[0])}`}>
          {columns.map(({ name }, column) => {
            const value = formatValue(row[column], unitFor(block, finding, name));
            return <td key={name}>{column === 0 ? <Button aria-label={t('选择{0} {1}', fieldName(name), value)}
              onClick={() => select(block.field, { field: name, value: String(row[column]) })}>{value}</Button> : value}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    {(rows.length > 15 || hasMore) && <div className="dg-pager">
      <span>{start + 1} {t('至')} {end}{locale === 'en' ? ', ' : '，'}{hasMore ? t('已载入') : t('共')} {rows.length} {t('行')}</span>
      <Button aria-label={t('{0}上一页', block.title)} disabled={!start} onClick={() => setOffset(start - 15)}><Icon name="chevron-left" /></Button>
      <Button aria-label={t('{0}下一页', block.title)} disabled={end >= rows.length} onClick={() => setOffset(end)}><Icon name="chevron-right" /></Button>
    </div>}
  </>;
}

function Comparison({ block, finding, rows, select }: BlockProps) {
  const names = finding.result.columns.map(column => column.name);
  const cutoff = names.indexOf('cutoff');
  const crossMonth: Record<string, string> = { orders: t('跨月退款订单'), events: t('跨月退款笔数') };
  if (cutoff < 0) return <EvidenceTable {...{ block, finding, rows, select }} />;
  return <div className="dg-compare">{rows.map(row => <div key={String(row[cutoff])}>
    <h4>{t('截至')} {String(row[cutoff])}</h4>
    {names.map((name, index) => index !== cutoff && <Button key={name} data-field={name}
      onClick={() => select(name, { field: 'cutoff', value: String(row[cutoff]) })}>
      <span>{crossMonth[name] ?? fieldName(name)}</span><strong>{formatValue(row[index], unitFor(block, finding, name))}</strong>
    </Button>)}
  </div>)}</div>;
}

class ExtensionBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function BlockContent({ props, extensions, analysis, unfiltered }: {
  props: BlockProps; extensions: ViewExtension[]; analysis: Analysis; unfiltered: Rows;
}) {
  const { block, finding, rows } = props;
  const { createdAt } = analysis;
  if (!rows.length) return <p>{t('当前筛选没有匹配数据。')}</p>;
  switch (block.type) {
    case 'metric': {
      const field = block.field ?? finding.result.columns[0]?.name;
      const index = finding.result.columns.findIndex(column => column.name === field);
      if (index < 0 || rows.length !== 1) return <p>{t('请选择一个有效字段，筛选至一条记录。')}</p>;
      return <MetricValue {...props} field={field} index={index} kind={analysis.kind} />;
    }
    case 'bar': case 'line': case 'area': case 'donut': case 'scatter': return <Chart {...props} kind={analysis.kind} />;
    case 'comparison': return <Comparison {...props} />;
    case 'evidence': return <>
      <p className="dg-note">{finding.summary}</p>
      <p>{new Date(createdAt).toLocaleString(locale)} · {finding.binding} {finding.inputs.join(' · ')}</p>
      {finding.sql && <details data-evidence><summary>{t('展开 SQL')}</summary><pre>{finding.sql}</pre></details>}
    </>;
    case 'table': {
      if (analysis.kind === 'comparison') return <Comparison {...props} />;
      if (analysis.kind === 'reconciliation') return <><Breakdown {...props} />
        <details><summary>{t('核对原始汇总')}</summary><EvidenceTable {...props} /></details></>;
      if (analysis.kind === 'details') return <><RefundTrend {...props} unfiltered={unfiltered} />
        <EvidenceTable {...props} key={`${props.activeFilter?.field}:${props.activeFilter?.value}`} /></>;
      return <EvidenceTable {...props} />;
    }
    default: {
      const extension = extensions.find(item => item.id === block.extension && item.version === 1);
      const fallback = <><p>{t('扩展暂不可用，显示')} {new Date(createdAt).toLocaleString(locale)} {t('的证据。')}</p><EvidenceTable {...props} /></>;
      if (!extension) return fallback;
      const Render = extension.render;
      return <ExtensionBoundary key={extension.id} fallback={fallback}><Render {...props} /></ExtensionBoundary>;
    }
  }
}

export interface ViewCommand {
  id: string;
  componentId: string;
  filter?: Filter | null;
  evidence?: boolean;
}

export interface ProjectRendererProps {
  project: Project;
  viewId?: string;
  command?: ViewCommand;
  onCommand?(id: string, result: { ok: boolean; message: string; rows?: number }): void;
  selectedId?: string;
  onSelect?(selection: Selection): void;
  extensions?: ViewExtension[];
  editing?: boolean;
  tools?(block: ViewBlock): ReactNode;
}

export function ProjectRenderer(props: ProjectRendererProps) {
  const { project, viewId } = props;
  const processed = useRef(new Set<string>());
  return <ViewPage key={`${project.id}:${project.revision}:${viewId ?? project.views[0]?.id}`} {...props} processed={processed.current} />;
}

interface LinkedFilter {
  sourceId: string;
  findingId: string;
  filter: Filter;
}

const chartTypes = new Set(['bar', 'line', 'area', 'donut', 'scatter']);

function ViewPage({ project, viewId, selectedId, onSelect, extensions = [], editing, tools, command, onCommand, processed }:
  ProjectRendererProps & { processed: Set<string> }) {
  const view = viewId ? project.views.find(item => item.id === viewId) : project.views[0];
  const [linked, setLinked] = useState<LinkedFilter>();
  const container = useRef<HTMLElement>(null);
  const [completed, setCompleted] = useState<{ command: ViewCommand; focusId: string; rows?: number; message: string }>();
  const sources = useMemo(() => new Map(project.analyses.flatMap(analysis =>
    analysis.findings.map(finding => [finding.id, { finding, analysis }] as const))), [project.analyses]);
  function selectBlock(block: ViewBlock, metric: string | undefined, ...constraints: (Filter | undefined)[]) {
    if (!view) return;
    const analysis = block.findingId ? sources.get(block.findingId)?.analysis : undefined;
    const filters = [block.filter, ...constraints].filter((item, index, all): item is Filter => item !== undefined &&
      all.findIndex(entry => entry?.field === item.field && entry.value === item.value) === index);
    onSelect?.({ projectId: project.id, revision: project.revision, viewId: view.id, componentId: block.id,
      label: metric && metric !== block.field ? fieldName(metric) : block.title, findingId: block.findingId, analysisId: analysis?.id,
      metric, filters, inputs: analysis?.bindings ?? project.bindings });
  }
  useLayoutEffect(() => {
    if (!command || processed.has(command.id)) return;
    processed.add(command.id);
    const reject = (message: string) => { onCommand?.(command.id, { ok: false, message }); };
    const block = view?.blocks.find(item => item.id === command.componentId);
    if (!block || !view || !container.current) return reject(t('当前页面找不到指定组件。'));
    if (editing) return reject(t('请结束编辑后再操作页面。'));
    const finding = block.findingId ? sources.get(block.findingId)?.finding : undefined;
    const evidence = command.evidence && view.blocks.find(item => item.type === 'evidence' && item.findingId === block.findingId);
    if (command.evidence && (!evidence || !finding?.sql)) return reject(t('该组件没有可展开的计算证据。'));
    const rows = finding ? filterRows(finding, finding.result.rows, block.filter) : [];
    const previous = linked?.findingId === block.findingId ? linked?.filter : undefined;
    const filter = command.filter === undefined ? previous : command.filter ?? undefined;
    if (filter && !finding) return reject(t('该组件没有绑定分析结果。'));
    if (filter && finding && !finding.result.columns.some(column => column.name === filter.field ||
      (filter.field === 'success_day' && column.name === 'success_at'))) return reject(t('没有字段「{0}」。', filter.field));
    const matched = finding ? filterRows(finding, rows, filter) : rows;
    if (filter && !matched.length) return reject(t('指定的值与当前数据范围不匹配。'));
    if (command.filter !== undefined) setLinked(filter && finding ? { sourceId: block.id, findingId: finding.id, filter } : undefined);
    selectBlock(block, block.field, filter);
    const action = command.evidence ? t('展开计算证据') : command.filter === null ? t('清除联动筛选') : filter ? t('筛选') : t('定位');
    setCompleted({ command, focusId: evidence ? evidence.id : block.id, rows: finding ? matched.length : undefined,
      message: t('已{0} · {1}', action, block.title) });
  });
  useLayoutEffect(() => {
    if (!completed) return;
    const target = Array.from(container.current?.querySelectorAll<HTMLElement>('[data-component]') ?? [])
      .find(element => element.dataset.component === completed.focusId);
    const details = target?.querySelector<HTMLDetailsElement>('details[data-evidence]');
    if (details && completed.command.evidence) details.open = true;
    const ok = Boolean(target && (!completed.command.evidence || details?.open));
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center', inline: 'nearest' });
    setCompleted(undefined);
    onCommand?.(completed.command.id, { ok, message: ok ? completed.message : t('目标已变化，请重新选择组件。'), rows: completed.rows });
  }, [completed, onCommand]);
  if (!view) return <p>{t('找不到这个页面，请核对项目修订。')}</p>;
  if (view.version !== 1) return <p>{t('此版本的视图需要更新渲染器。')}</p>;
  return <section ref={container} className="dg-view" aria-label={view.title}>
    <div className="dg-layout">{view.blocks.map(block => {
      const source = block.findingId ? sources.get(block.findingId) : undefined;
      const filter = block.filter;
      const active = linked && linked.findingId === block.findingId ? linked : undefined;
      const originChart = active?.sourceId === block.id && chartTypes.has(block.type) && active.filter.field === block.dimension;
      const targetFilter = !originChart && block.type !== 'evidence' ? active?.filter : undefined;
      const rows = source ? filterRows(source.finding, source.finding.result.rows, filter) : [];
      const selected = source ? filterRows(source.finding, rows, targetFilter) : rows;
      function select(metric = block.field, rowFilter?: ViewBlock['filter']) {
        let current = active?.filter;
        if (!editing && rowFilter && block.findingId && (chartTypes.has(block.type) || rowFilter.field === 'success_day')) {
          const clear = current?.field === rowFilter.field && current.value === rowFilter.value;
          current = clear ? undefined : rowFilter;
          setLinked(current && { sourceId: block.id, findingId: block.findingId, filter: current });
          rowFilter = undefined;
        }
        selectBlock(block, metric, current, rowFilter);
      }
      return <article key={block.id} className="dg-block" tabIndex={-1} data-width={block.width} data-component={block.id} data-kind={block.type}
        data-selected={block.id === selectedId || undefined}>
        <header>
          <h3>{onSelect ? <Button onClick={() => select()}>{block.title}</Button> : block.title}</h3>
          {active?.sourceId === block.id && <Button className="dg-clear" aria-label={t('清除联动筛选')} onClick={() => {
            setLinked(undefined);
            selectBlock(block, block.field);
          }}>
            {fieldName(active.filter.field)} {active.filter.value}<Icon name="x" />
          </Button>}
          {block.locked && <small>{t('已锁定')}</small>}
          {tools?.(block)}
        </header>
        {filter && <p className="dg-filter">{fieldName(filter.field)} = {filter.value}</p>}
        {block.type === 'text' ? <p className="dg-note">{block.text}</p> : source ?
          <BlockContent key={`${source.finding.id}:${filter?.field}:${filter?.value}`} extensions={extensions} unfiltered={rows}
            analysis={source.analysis} props={{ block, finding: source.finding, rows: selected, activeFilter: active?.filter, select }} /> :
          <p>{t('缺少分析证据，请重新绑定数据。')}</p>}
      </article>;
    })}</div>
  </section>;
}
