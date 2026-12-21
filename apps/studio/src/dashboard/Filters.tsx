import { t } from '@data-governor/ui/locale';
import { useState } from 'react';
import { dashboardFilterSchema } from '@data-governor/protocol/dashboard';
import type { DashboardFilter } from '@data-governor/protocol/dashboard';
import { Icon } from '@/components/icons';
import { ErrorNotice } from '@/components/studio-ui';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldGroup } from '@/components/ui/field';
import { Choice, TextField, options } from './controls';
import { columnKind } from './spec';
import type { Column } from './spec';

const FILTER_LIMIT = 32;

function filterText(filter: DashboardFilter) {
  if (filter.op === 'eq') return `${filter.column} = ${filter.value === null ? 'NULL' : JSON.stringify(filter.value)}`;
  return [filter.from && `${filter.column} ≥ ${filter.from}`, filter.to && `${filter.column} < ${filter.to}`].filter(Boolean).join(' · ');
}

function FilterForm({ columns, apply, close }: { columns: Column[]; apply(filter: DashboardFilter): void; close(): void }) {
  const [name, setName] = useState(columns[0].name);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [value, setValue] = useState('');
  const [isNull, setIsNull] = useState(false);
  const [error, setError] = useState<unknown>();
  const column = columns.find(item => item.name === name) ?? columns[0];
  const kind = columnKind(column);

  function submit() {
    const filter = kind === 'date' && !isNull
      ? { op: 'dateRange', column: column.name, from: from || undefined, to: to || undefined }
      : { op: 'eq', column: column.name, value: isNull ? null : kind === 'number' ? (value.trim() ? Number(value) : NaN)
          : kind === 'boolean' ? (value === '' ? undefined : value === 'true') : value };
    const result = dashboardFilterSchema.safeParse(filter);
    if (!result.success || (kind === 'number' && !isNull && Number.isInteger(Number(value)) && !Number.isSafeInteger(Number(value)))) {
      setError(kind === 'date' ? t('请填写至少一个日期，排除的结束日期须晚于开始日期。') : t('请输入字段类型可表示的筛选值。'));
      return;
    }
    apply(result.data);
  }

  return <form onSubmit={event => { event.preventDefault(); submit(); }} className="dash-filter-form">
    <FieldGroup>
      <Choice label={t('筛选字段')} value={column.name} items={columns.map(item => ({ value: item.name, label: item.name }))}
        onChange={next => { setName(next); setValue(''); setFrom(''); setTo(''); setIsNull(false); setError(undefined); }} />
      <Choice label={t('条件')} value={isNull ? 'null' : 'value'} items={options({ value: kind === 'date' ? t('日期范围') : t('等于'), null: t('为空') })}
        onChange={next => { setIsNull(next === 'null'); setError(undefined); }} />
      {!isNull && (kind === 'date' ? <>
        <TextField label={t('开始日期（含）')} type="date" value={from} onValueChange={setFrom} />
        <TextField label={t('结束日期（不含）')} type="date" value={to} onValueChange={setTo} />
      </> : kind === 'boolean' ? <Choice label={t('筛选值')} value={value || null} items={options({ true: 'true', false: 'false' })} onChange={setValue} />
        : <TextField label={t('筛选值')} type={kind === 'number' ? 'number' : 'text'} step="any" maxLength={4096} value={value} onValueChange={setValue} />)}
    </FieldGroup>
    <ErrorNotice error={error} />
    <div className="actions"><Button type="submit" size="sm">{t('应用筛选')}</Button>
      <Button type="button" size="sm" variant="ghost" onClick={close}>{t('取消')}</Button></div>
  </form>;
}

export function Filters({ columns, filters, linked, update, clearLinked }: {
  columns: Column[]; filters: DashboardFilter[]; linked: DashboardFilter[];
  update(filters: DashboardFilter[]): void; clearLinked(): void;
}) {
  const [form, setForm] = useState(false);
  const filterable = columns.filter(column => columnKind(column) !== 'other');
  return <Card size="sm" className="dash-filters">
    <CardHeader><CardTitle><h2><Icon name="history" />{t('筛选')}</h2></CardTitle>
      <CardAction><Button variant="outline" size="sm" disabled={!filterable.length || filters.length >= FILTER_LIMIT || form}
        onClick={() => setForm(true)}><Icon name="plus" data-icon="inline-start" />{t('添加筛选')}</Button></CardAction>
    </CardHeader>
    <CardContent>
      {!filters.length && !linked.length && !form && <p className="muted">{t('显示所有行')}</p>}
      {!!filters.length && <ul className="dash-filter-list" aria-label={t('保存的筛选')}>{filters.map((filter, index) => <li key={index}>
        <Badge variant="secondary">{filterText(filter)}</Badge>
        <Button aria-label={t('移除筛选 {0}', filterText(filter))} type="button" size="sm" variant="ghost"
          onClick={() => { setForm(false); update(filters.filter((_, position) => position !== index)); }}>{t('移除')}</Button>
      </li>)}</ul>}
      {!!linked.length && <div className="dash-linked" aria-label={t('联动筛选')} aria-live="polite">
        {Array.from(new Set(linked.map(filterText))).map(text => <Badge key={text} variant="outline">{text}</Badge>)}
        <Button variant="ghost" size="sm" onClick={clearLinked}>{t('清除联动')}</Button>
      </div>}
      {form && !!filterable.length && <FilterForm columns={filterable}
        apply={filter => { update([...filters, filter]); setForm(false); }} close={() => setForm(false)} />}
    </CardContent>
  </Card>;
}
