import { t } from '@data-governor/ui/locale';
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox';
import { dashboardLimits } from '@data-governor/protocol/dashboard';
import type { DashboardView } from '@data-governor/protocol/dashboard';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldGroup, FieldLegend, FieldSet } from '@/components/ui/field';
import { Separator } from '@/components/ui/separator';
import { Choice, TextField, options } from './controls';
import { aggregateNames, chartFor, columnKind, kindNames, tableFor, viewTitle } from './spec';
import type { Arrangement, Chart, Column } from './spec';

export function Inspector({ arrangement, columns, layout, active, changeArrangement, changeLayout, select }: {
  arrangement: Arrangement; columns: Column[]; layout: DashboardView[]; active?: string;
  changeArrangement(arrangement: Arrangement): void; changeLayout(layout: DashboardView[]): void; select(id?: string): void;
}) {
  const index = layout.findIndex(view => view.id === active);
  const view = layout[index];
  const fieldOptions = columns.filter(column => columnKind(column) !== 'other' && !column.name.startsWith('$'))
    .map(column => ({ value: column.name, label: column.name }));
  const measures = columns.filter(column => columnKind(column) === 'number' && !column.name.startsWith('$'))
    .map(column => ({ value: column.name, label: column.name }));
  const canAdd = layout.length < 16;

  function update(next: DashboardView) {
    changeLayout(layout.map(item => item.id === next.id ? next : item));
  }

  function add(next?: DashboardView) {
    if (!next || !canAdd) return;
    changeLayout([...layout, next]);
    select(next.id);
  }

  function move(amount: number) {
    const target = index + amount;
    if (index < 0 || target < 0 || target >= layout.length) return;
    const next = [...layout];
    [next[index], next[target]] = [next[target], next[index]];
    changeLayout(next);
  }

  return <aside aria-label={t('配置检查器')} className="dash-rail"><Card size="sm">
    <CardHeader><CardTitle><h2><Icon name="layout-grid" />{t('配置检查器')}</h2></CardTitle></CardHeader>
    <CardContent className="dash-inspector-body">
      <Choice label={t('组件排列')} value={arrangement} items={options({ vconcat: t('上下排列'), hconcat: t('左右并排') })}
        onChange={next => changeArrangement(next === 'hconcat' ? 'hconcat' : 'vconcat')} />
      <div className="dash-actions">
        <Button size="sm" variant="outline" disabled={!canAdd || !fieldOptions.length} onClick={() => add(chartFor(columns, layout))}>
          <Icon name="chart-bar" data-icon="inline-start" />{t('添加图表')}</Button>
        <Button size="sm" variant="outline" disabled={!canAdd || !fieldOptions.length} onClick={() => add(tableFor(columns))}>
          <Icon name="table" data-icon="inline-start" />{t('添加明细表')}</Button>
      </div>
      {view && <>
        <Separator />
        <FieldGroup>
          <Choice label={t('当前组件')} value={view.id} items={layout.map(item => ({ value: item.id, label: viewTitle(item) }))} onChange={select} />
          <TextField label={t('组件标题')} value={view.title ?? ''} placeholder={viewTitle({ ...view, title: undefined })} maxLength={255}
            onValueChange={title => update({ ...view, title: title || undefined })} />
          {view.kind === 'table' ? <FieldSet>
            <FieldLegend variant="label">{t('明细列')}</FieldLegend>
            <div className="dash-column-choices">{fieldOptions.map(({ value }) => {
              const checked = view.columns.includes(value);
              return <label key={value}>
                <Checkbox aria-label={value} checked={checked} disabled={checked ? view.columns.length === 1 : view.columns.length >= dashboardLimits.columns}
                  onCheckedChange={next => update({ ...view, columns: next ? [...view.columns, value] : view.columns.filter(name => name !== value) })}>
                  <CheckboxIndicator><Icon name="check" /></CheckboxIndicator>
                </Checkbox>
                <code>{value}</code>
              </label>;
            })}</div>
          </FieldSet> : <>
            <Choice label={t('图表类型')} value={view.kind} items={options({ bar: kindNames.bar, line: kindNames.line })}
              onChange={next => update({ ...view, kind: next === 'line' ? 'line' : 'bar' })} />
            <Choice label={t('X 轴字段')} value={view.dimension} items={fieldOptions} onChange={dimension => update({ ...view, dimension })} />
            <Choice label={t('聚合方式')} value={view.aggregate} items={options(measures.length ? aggregateNames : { count: aggregateNames.count })}
              onChange={next => {
                const aggregate = next as Chart['aggregate'];
                update({ ...view, aggregate, measure: aggregate === 'count' ? undefined : view.measure ?? measures[0]?.value });
              }} />
            {view.aggregate !== 'count' && <Choice label={t('Y 轴字段')} value={view.measure ?? null} items={measures}
              onChange={measure => update({ ...view, measure })} />}
          </>}
        </FieldGroup>
        <div className="dash-actions">
          <Button size="sm" variant="outline" disabled={index <= 0} onClick={() => move(-1)}>{t('前移')}</Button>
          <Button size="sm" variant="outline" disabled={index === layout.length - 1} onClick={() => move(1)}>{t('后移')}</Button>
          <Button size="sm" variant="ghost" onClick={() => {
            const next = layout.filter(item => item.id !== view.id);
            changeLayout(next);
            select(next[Math.min(index, next.length - 1)]?.id);
          }}>{t('移除组件')}</Button>
        </div>
        <p className="muted" role="status">{t('位置')} {index + 1} / {layout.length}</p>
      </>}
    </CardContent>
  </Card></aside>;
}
