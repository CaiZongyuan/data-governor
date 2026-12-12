import type { QueryResult, Run } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import { href, ResourceLink } from '@/navigation';
import { datasetLink } from '@/workspace';
import { DataTable } from '@/components/studio-ui';
import { Icon } from '@/components/icons';

const yuan = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const money = new Set(['sales', 'finance', 'difference', 'amount', 'received', 'refunded', 'net', 'gross',
  'duplicates', 'tests', 'cancelled', 'gap', 'daily_net', 'retained_repeat_amount', 'reported', 'corrected']);

export function Reports({ state }: { state: LearningState }) {
  const { sales, net } = state.totals;
  const reports = state.datasets.reports;
  return <dl className="lesson-reports">
    {[['销售月报', sales], ['财务月报', net]].map(([label, value]) => <div key={label}>
      <dt><ResourceLink className="text-link" to={{ view: 'datasets', resourceId: reports.datasetId, versionId: reports.versionId }}>
        {label} <Icon name="arrow-up-right" /></ResourceLink> · 2026 年 3 月</dt>
      <dd>{yuan.format(Number(value) / 100)}</dd>
    </div>)}
  </dl>;
}

function Results({ result, chapter }: { result: QueryResult; chapter: number }) {
  const amounts = result.columns.map(({ name }) => money.has(name) || (name === 'refunds' && chapter !== 10));
  return <div className="lesson-results" tabIndex={0} role="region" aria-label="查询结果">
    <DataTable columns={result.columns.map(({ name }, index) => amounts[index] ? `${name}（元）` : name)}
      rows={result.rows.map(row => row.map((value, index) => {
        if (value === null) return '—';
        if (amounts[index] && Number.isFinite(Number(value))) return yuan.format(Number(value) / 100);
        return typeof value === 'object' ? JSON.stringify(value) : String(value);
      }))} />
    {result.hasMore && <p className="muted">预览前 {result.rows.length} 行，在 SQL 编辑器中翻页查看。</p>}
  </div>;
}

function RunReport({ run }: { run: Run }) {
  return <div className="lesson-run">
    <div className="actions">
      <ResourceLink className="text-link" to={{ view: 'runs', resourceId: run.id }}>运行记录 · {run.id.slice(0, 8)}</ResourceLink>
      {run.output && <ResourceLink className="text-link" to={datasetLink(run.output)}>{run.output.name} v{run.output.version}</ResourceLink>}
      {run.report && <span>{run.report.rowCount.toLocaleString('zh-CN')} 行 · {run.report.passed ? '质量检查通过' : '质量检查失败'}</span>}
    </div>
    {run.report && <DataTable columns={['规则', '检查行数', '失败行数']}
      rows={run.report.results.map(rule => [rule.ruleId, rule.checked, rule.failed])} />}
  </div>;
}

export function Evidence({ evidence, chapter }: { evidence: LearningEvidence; chapter: number }) {
  const { query, result, pipeline, run, failedRun, dashboard, asset, agent, feedback, passed, message } = evidence;
  return <section className="lesson-evidence">
    <div className="lesson-heading">
      <h2>{agent ? 'Agent 成果' : '实操检查'}</h2>
      <div className="actions">
        {query && <ResourceLink className="text-link" to={{ view: 'queries', resourceId: query.id, revision: query.revision }}>查询 r{query.revision}</ResourceLink>}
        {pipeline && <ResourceLink className="text-link" to={{ view: 'pipelines', resourceId: pipeline.id, revision: pipeline.revision }}>治理流程 r{pipeline.revision}</ResourceLink>}
        {dashboard && <ResourceLink className="text-link" to={{ view: 'dashboard', resourceId: dashboard.id, revision: dashboard.revision }}>Dashboard r{dashboard.revision}</ResourceLink>}
        {asset && <ResourceLink className="text-link" to={{ view: 'assets', resourceId: asset.assetId }}>已导出资产</ResourceLink>}
      </div>
    </div>
    {message && <p role="status" className={passed ? 'status-good' : 'status-warn'}>{message}</p>}
    {feedback && <p>Agent 点评 · {feedback}</p>}
    {failedRun && failedRun.id !== run?.id && <details><summary>原始失败报告</summary><RunReport run={failedRun} /></details>}
    {run && <RunReport run={run} />}
    {result && <Results result={result} chapter={chapter} />}
    {asset && <><p>交付目录 · {asset.directory}</p>
      <a className="text-link" href={href({ workspacePath: asset.receiver, view: 'assets', resourceId: asset.assetId })} target="_blank" rel="noreferrer">
        在独立接收工作区复查 <Icon name="arrow-up-right" /></a></>}
  </section>;
}
