import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { Input } from '@ui-sdk/react/input';
import { useState } from 'react';
import { queryInputSchema, saveQuerySchema } from '@data-governor/protocol';
import type { DatasetRef, NamedInput, Parameter, QueryResult, SavedQuery } from '@data-governor/protocol';
import { request, routes, studioRoutes } from '../api.ts';
import type { WorkbenchProps } from '../api.ts';
import { SqlEditor } from './SqlEditor.tsx';
import { NamedInputs, readInputs } from './NamedInputs.tsx';
import {
  Badge, DatasetSelect, Feedback, Heading, Loading, Panel, ParameterField, ResultRows,
  parseJson, readParameters, referenceLabel, sameParameters, useAction, useResource,
} from './shared.tsx';

const pageSize = 100;
type QueryPlan = { dataset: DatasetRef } & (
  { kind: 'saved'; queryId: string; revision: number } | { kind: 'draft'; sql: string; inputs?: NamedInput[]; parameters: Parameter[] }
);

export function QueriesPage(props: WorkbenchProps) {
  const [draftKey, setDraftKey] = useState(0);
  const queryId = props.versionId ? undefined : props.resourceId;
  const query = useResource<SavedQuery>(studioRoutes.getQuery, props.workspacePath, 'queryId', queryId, props.revision);
  const openDraft = () => {
    if (props.resourceId || props.versionId) props.navigate('queries');
    else setDraftKey(key => key + 1);
  };

  return queryId && !query.value ? <>
    <Heading title={t('SQL 编辑器')} actions={<Button className="wb-button" onClick={openDraft}>{t('新建查询')}</Button>} />
    <Loading error={query.error} retry={query.retry} />
  </> : <QueryEditor key={draftKey} {...props} initial={query.value} openDraft={openDraft} />;
}

function QueryEditor({ workspacePath, data, resourceId, versionId, navigate, refresh, initial, openDraft }: WorkbenchProps & {
  initial?: SavedQuery; openDraft: () => void;
}) {
  const preset = data.datasets.find(item => item.datasetId === resourceId && item.id === versionId);
  const [saved, setSaved] = useState(initial);
  const [name, setName] = useState(initial?.name ?? '');
  const [selected, setSelected] = useState(initial?.dataset.versionId ?? preset?.id ?? '');
  const [inputs, setInputs] = useState(initial?.inputs ?? []);
  const [sql, setSql] = useState(initial?.sql ?? 'SELECT * FROM data');
  const [parameters, setParameters] = useState(JSON.stringify(initial?.parameters ?? []));
  const [execution, setExecution] = useState<{ plan: QueryPlan; result: QueryResult }>();
  const [status, setStatus] = useState('');
  const { act, busy, error, clearError, mounted } = useAction();

  const selectedDataset = data.datasets.find(item => item.id === selected);
  const dataset = selectedDataset ? { datasetId: selectedDataset.datasetId, versionId: selectedDataset.id }
    : saved?.dataset.versionId === selected ? saved.dataset : undefined;
  const parsedParameters = readParameters(parameters);
  const matchesSaved = saved && dataset && parsedParameters && saved.dataset.datasetId === dataset.datasetId &&
    JSON.stringify(saved.inputs ?? []) === JSON.stringify(inputs) &&
    saved.dataset.versionId === dataset.versionId && saved.sql === sql.trim() && sameParameters(saved.parameters, parsedParameters);
  const dirty = !matchesSaved || saved?.name !== name.trim();
  const revisions = data.queries.filter(item => item.id === saved?.id);
  const newerRevision = revisions.some(item => saved && item.revision > saved.revision);
  const datasetDescription = dataset ? t('固定引用 {0}', referenceLabel(data.datasets, dataset)) : t('选择一个数据版本执行 SQL。');
  const result = execution?.result;

  function save() {
    void act(async () => {
      setStatus('');
      if (!dataset) throw new Error(t('请选择查询绑定的数据版本。'));
      const definition = saveQuerySchema.safeParse({
        id: saved?.id, expectedRevision: saved?.revision, name, dataset, inputs: readInputs(inputs), sql, parameters: parseJson(parameters, t('SQL 参数')),
      });
      if (!definition.success) throw new Error(t('请填写查询名称和 SQL，并检查 SQL 参数数组。'));
      const response = await request<SavedQuery>(studioRoutes.saveQuery, { workspacePath, ...definition.data });
      if (mounted.current) {
        setSaved(response);
        setStatus(t('已保存查询 r{0}。', response.revision));
      }
      await refresh();
    });
  }

  async function executePage(plan: QueryPlan, offset: number) {
    const page = { workspacePath, offset, limit: pageSize };
    const result = plan.kind === 'saved'
      ? await request<QueryResult>(studioRoutes.runSavedQuery, { ...page, queryId: plan.queryId, revision: plan.revision })
      : await request<QueryResult>(routes.executeQuery, { ...page, ...plan.dataset, inputs: plan.inputs, sql: plan.sql, parameters: plan.parameters });
    if (mounted.current) setExecution({ plan, result });
  }

  function run() {
    void act(async () => {
      if (!dataset) throw new Error(t('请选择查询绑定的数据版本。'));
      if (saved && matchesSaved) {
        await executePage({ kind: 'saved', dataset: saved.dataset, queryId: saved.id, revision: saved.revision }, 0);
        return;
      }
      const draft = queryInputSchema.safeParse({ workspacePath, ...dataset, inputs: readInputs(inputs), sql, parameters: parseJson(parameters, t('SQL 参数')) });
      if (!draft.success) throw new Error(t('请填写 SQL 并检查 SQL 参数数组。'));
      await executePage({ kind: 'draft', dataset, inputs: draft.data.inputs, sql: draft.data.sql, parameters: draft.data.parameters }, 0);
    });
  }

  function changePlan<Value>(update: (value: Value) => void, value: Value) {
    update(value);
    setExecution(undefined);
    clearError();
  }

  return <>
    <Heading title={saved?.name ?? t('SQL 编辑器')} description={datasetDescription} actions={<>
      <Button className="wb-button" disabled={busy || !dirty} onClick={save}>{t('保存查询')}</Button>
      <Button className="wb-button wb-primary" disabled={busy || !dataset} onClick={run}>{t('运行查询')}</Button>
    </>} />
    <Feedback error={error} status={busy ? t('正在处理…') : status} />
    {(data.queries.length > 0 || saved) && <div className="wb-toolbar">
      {data.queries.length > 0 && <label className="wb-inline-field">{t('已保存查询')}
        <select value={saved ? `${saved.id}:${saved.revision}` : ''} disabled={busy} onChange={event => {
          const query = data.queries.find(item => `${item.id}:${item.revision}` === event.target.value);
          if (query) navigate('queries', query.id, undefined, query.revision);
        }}>
          <option value="" disabled>{t('选择查询修订')}</option>
          {saved && !revisions.some(item => item.revision === saved.revision) &&
            <option value={`${saved.id}:${saved.revision}`}>{saved.name} · r{saved.revision}</option>}
          {data.queries.map(query => <option key={`${query.id}:${query.revision}`} value={`${query.id}:${query.revision}`}>
            {query.name} · r{query.revision} · {referenceLabel(data.datasets, query.dataset)}
          </option>)}
        </select>
      </label>}
      {saved && <Button className="wb-button" disabled={busy} onClick={openDraft}>{t('新建查询')}</Button>}
      {newerRevision && <Button className="wb-button" disabled={busy} onClick={() => navigate('queries', saved?.id)}>{t('打开最新修订')}</Button>}
      {saved && !dirty && !inputs.length && <Button className="wb-button" disabled={busy} onClick={() => navigate('assets', saved.id, undefined, saved.revision)}>{t('从此查询导出')}</Button>}
    </div>}
    <Panel title={t('SQL 编辑器')} description={t('在 SQL 中使用 data 访问所选数据版本。')}
      actions={<Badge tone={dirty ? undefined : 'good'}>{dirty ? t('查询草稿') : t('已保存 r{0}', saved?.revision)}</Badge>}>
      <div className="wb-body wb-query-fields">
        <label className="wb-field">{t('查询名称')}<Input value={name} onValueChange={setName} maxLength={255} disabled={busy} /></label>
        <DatasetSelect datasets={data.datasets} label={t('数据版本')} value={selected} onChange={id => changePlan(setSelected, id)} disabled={busy} />
      </div>
      <NamedInputs datasets={data.datasets} inputs={inputs} onChange={value => changePlan(setInputs, value)} disabled={busy} />
      <SqlEditor value={sql} label={t('查询 SQL')} disabled={busy} onChange={value => changePlan(setSql, value)} />
      <ParameterField value={parameters} onChange={value => changePlan(setParameters, value)} disabled={busy} />
    </Panel>
    <Panel title={t('查询结果')} description={execution ? referenceLabel(data.datasets, execution.plan.dataset) : undefined}
      actions={result && <Badge tone="good">{t('执行完成')}</Badge>}>
      {result ? <>
        <ResultRows result={result} />
        <footer className="wb-pagination">
          <span role="status">{result.rows.length ? t('第 {0}–{1} 行', result.offset + 1, result.offset + result.rows.length) : t('本页 0 行')}</span>
          <div className="wb-actions">
            <Button className="wb-button" disabled={busy || !result.offset} onClick={() => {
              if (execution) void act(() => executePage(execution.plan, Math.max(0, result.offset - result.limit)));
            }}>{t('上一页')}</Button>
            <Button className="wb-button" disabled={busy || !result.hasMore} onClick={() => {
              if (execution) void act(() => executePage(execution.plan, result.offset + result.limit));
            }}>{t('下一页')}</Button>
          </div>
        </footer>
      </> : <div className="wb-empty">{t('运行 SQL 后查看结果。')}</div>}
    </Panel>
  </>;
}
