import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { Input } from '@ui-sdk/react/input';
import { useEffect, useEffectEvent, useState } from 'react';
import type { PipelineRevision, Run } from '@data-governor/protocol';
import { inputFacts } from './NamedInputs.tsx';
import { request, studioRoutes } from '../api.ts';
import type { WorkbenchProps } from '../api.ts';
import {
  Facts, Feedback, Heading, Loading, Panel, Report, RunBadge, Sheet, Table,
  datasetLabel, errorMessage, referenceLabel, useAction, useResource,
} from './shared.tsx';

const statusDetails: Record<Run['status'], string> = {
  running: t('正在执行已登记的转换 SQL。'),
  validating: t('正在对候选数据执行质量规则。'),
  awaiting_approval: t('候选结果已完成校验，等待人工审批。'),
  succeeded: t('批准的候选结果已提交为新版本。'),
  failed: t('运行失败。'),
  cancelled: t('运行已取消。'),
  interrupted: t('运行已中断。'),
  conflicted: t('目标数据版本已变化，提交遇到冲突。'),
};

function active(run: Run) {
  return run.status === 'running' || run.status === 'validating';
}

const phase: Record<Run['status'], number | undefined> = {
  running: 0, validating: 1, awaiting_approval: 2, succeeded: 4, failed: undefined,
  cancelled: undefined, interrupted: undefined, conflicted: undefined,
};
const steps = [t('执行转换'), t('独立校验'), t('人工审批'), t('提交版本')];

export function RunsPage(props: WorkbenchProps) {
  const history = props.data.runs.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  const runId = props.resourceId ?? history.find(run => run.status === 'awaiting_approval')?.id ?? history[0]?.id;
  return <>
    <Heading title={t('运行记录')} description={t('查看运行阶段、质量证据和版本提交结果。')} />
    {runId ? <SelectedRun key={runId} {...props} runId={runId} history={history} /> :
      <Panel title={t('历史运行')}><div className="wb-empty">
        <strong>{t('还没有运行记录')}</strong><p>{t('登记治理流程后可授权运行。')}</p>
        <Button className="wb-button" onClick={() => props.navigate('pipelines')}>{t('打开治理流程')}</Button>
      </div></Panel>}
  </>;
}

function SelectedRun({ workspacePath, data, navigate, refresh, runId, history }: WorkbenchProps & { runId: string; history: Run[] }) {
  const [snapshot, setSnapshot] = useState<Run>();
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const { act, busy, error, clearError, mounted } = useAction();
  const [reviewing, setReviewing] = useState(false);
  const [approver, setApprover] = useState('');
  const run = snapshot ?? history.find(item => item.id === runId);

  const refreshWorkspace = useEffectEvent(async () => {
    try { await refresh(); } catch (failure) { setLoadError(errorMessage(failure)); }
  });

  useEffect(() => {
    if (busy) return;
    let stale = false;
    let timer: number | undefined;
    let wasActive = false;

    async function read() {
      try {
        const response = await request<Run>(studioRoutes.getRun, { workspacePath, runId });
        if (stale) return;
        setSnapshot(response);
        setLoadError('');
        if (active(response)) {
          wasActive = true;
          timer = window.setTimeout(read, 800);
        } else if (wasActive) {
          void refreshWorkspace();
        }
      } catch (failure) {
        if (!stale) setLoadError(errorMessage(failure));
      }
    }

    void read();
    return () => { stale = true; window.clearTimeout(timer); };
  }, [workspacePath, runId, retry, busy]);

  function mutate(action: 'approve' | 'cancel') {
    void act(async () => {
      const body = { workspacePath, runId };
      const response = action === 'approve'
        ? await request<Run>(studioRoutes.approveRun, { ...body, approvedBy: approver.trim() })
        : await request<Run>(studioRoutes.cancelRun, body);
      if (mounted.current) {
        setSnapshot(response);
        setReviewing(false);
      }
      await refresh();
    });
  }

  function closeReview() {
    if (busy) return;
    setReviewing(false);
    clearError();
  }

  const rows = run && !history.some(item => item.id === run.id) ? [run, ...history] : history;
  return <>
    {rows.length > 0 && <Panel title={t('历史运行')} actions={<Button className="wb-button" disabled={busy} onClick={() => {
      setRetry(attempt => attempt + 1);
      void act(refresh);
    }}>{t('刷新状态')}</Button>}>
      <Table label={t('历史运行')} columns={['Run', t('流程修订'), t('输入版本'), t('状态'), t('提交版本')]}>
        {rows.map(previous => {
          const row = previous.id === run?.id ? run : previous;
          const pipeline = data.pipelines.find(item => item.id === row.pipelineId && item.revision === row.revision);
          return <tr key={row.id}>
            <th scope="row"><Button className="wb-button wb-run-id" aria-label={t('打开运行 {0}', row.id)} aria-pressed={row.id === runId}
              disabled={busy} onClick={() => navigate('runs', row.id)}><code>{row.id.slice(0, 8)}</code></Button></th>
            <td>{pipeline?.name ?? row.pipelineId} <code>r{row.revision}</code></td>
            <td><code>{referenceLabel(data.datasets, row.input)}</code></td>
            <td><RunBadge status={row.status} /></td><td>{row.output ? datasetLabel(row.output) : '—'}</td>
          </tr>;
        })}
      </Table>
    </Panel>}
    {run ? <>
      <Feedback error={loadError} />
      {!reviewing && <Feedback error={error} />}
      <RunDetails {...{ run, workspacePath, data, navigate }} busy={busy} onReview={() => { clearError(); setReviewing(true); }}
        onCancel={() => mutate('cancel')} />
      {reviewing && <Sheet title={t('审核候选结果')} onClose={closeReview}>
        <form className="wb-sheet-form" onSubmit={event => { event.preventDefault(); mutate('approve'); }}>
          <div className="wb-sheet-body wb-fields">
            <RunEvidence run={run} data={data} />
            {run.report && <Report report={run.report} />}
            <label className="wb-field">{t('批准人')}<Input required maxLength={255} value={approver}
              onValueChange={setApprover} disabled={busy} /></label>
            <Feedback error={error} />
          </div>
          <footer className="wb-sheet-actions">
            <Button type="button" className="wb-button" onClick={closeReview} disabled={busy}>{t('返回')}</Button>
            <Button type="button" className="wb-button wb-danger" disabled={busy || run.status !== 'awaiting_approval'} onClick={() => mutate('cancel')}>{t('取消运行')}</Button>
            <Button type="submit" className="wb-button wb-primary" disabled={busy || run.status !== 'awaiting_approval' || !run.report?.passed || !approver.trim()}>
              {busy ? t('正在处理…') : t('批准并提交版本')}
            </Button>
          </footer>
        </form>
      </Sheet>}
    </> : <Loading error={loadError} retry={() => setRetry(attempt => attempt + 1)} />}
  </>;
}

function RunEvidence({ run, data }: { run: Run; data: WorkbenchProps['data'] }) {
  const pipeline = data.pipelines.find(item => item.id === run.pipelineId && item.revision === run.revision);
  const target = data.datasets.find(item => item.datasetId === run.targetDatasetId);
  const targetName = target?.name ?? (pipeline?.output.kind === 'new' ? pipeline.output.name : run.targetDatasetId);
  return <Facts facts={[
    [t('流程修订'), <code>{pipeline?.name ?? run.pipelineId} @ r{run.revision}</code>],
    ...inputFacts(data.datasets, run),
    [t('输出目标'), targetName],
    [t('授权时目标版本'), run.targetVersionId ? <code>{referenceLabel(data.datasets, { datasetId: run.targetDatasetId, versionId: run.targetVersionId })}</code> : t('新数据版本')],
    [t('授权人'), run.authorizedBy],
    ...(run.approvedBy ? [[t('批准人'), run.approvedBy] as [string, string]] : []),
    ...(run.output ? [[t('已提交版本'), datasetLabel(run.output)] as [string, string]] : []),
  ]} />;
}

function RunDetails({ run, workspacePath, data, navigate, busy, onReview, onCancel }: Pick<WorkbenchProps, 'workspacePath' | 'data' | 'navigate'> & {
  run: Run; busy: boolean; onReview: () => void; onCancel: () => void;
}) {
  const selectedPhase = phase[run.status];
  const [showSql, setShowSql] = useState(false);
  const pipeline = useResource<PipelineRevision>(studioRoutes.getPipeline, workspacePath, 'pipelineId', showSql ? run.pipelineId : undefined, run.revision);

  return <Panel title={run.id} description={new Date(run.createdAt).toLocaleString()} actions={<div className="wb-actions">
    {run.status === 'awaiting_approval' && <Button className="wb-button wb-primary" onClick={onReview} disabled={busy}>{t('审核候选结果')}</Button>}
    {active(run) && <Button className="wb-button wb-danger" disabled={busy} onClick={onCancel}>{t('取消运行')}</Button>}
    <Button className="wb-button" disabled={busy} onClick={() => navigate('pipelines', run.pipelineId, undefined, run.revision)}>{t('查看治理流程')}</Button>
    {run.output && <Button className="wb-button" disabled={busy} onClick={() => {
      if (run.output) navigate('queries', run.output.datasetId, run.output.id);
    }}>{t('查询已提交版本')}</Button>}
  </div>}>
    <div className="wb-body wb-fields">
      <div className="wb-run-status" role="status"><RunBadge status={run.status} />{statusDetails[run.status]}</div>
      {selectedPhase !== undefined && <ol className="wb-steps">
        {steps.map((step, index) => <li key={step} aria-current={selectedPhase === index ? 'step' : undefined}
          data-complete={selectedPhase > index ? 'true' : undefined}>{step}</li>)}
      </ol>}
      <RunEvidence run={run} data={data} />
      <Feedback error={run.error ? `${run.error.code} · ${run.error.message}` : undefined} />
    </div>
    {run.report && <Report report={run.report} />}
    <details className="wb-details" onToggle={event => { if (event.currentTarget.open) setShowSql(true); }}>
      <summary>{t('查看执行时的 SQL 快照')}</summary>
      {pipeline.value ? <pre>{pipeline.value.sql}</pre> : <Loading error={pipeline.error} retry={pipeline.retry} />}
    </details>
  </Panel>;
}
