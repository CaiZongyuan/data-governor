import type { QueryResult, Run } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import { href, ResourceLink } from '@/navigation';
import { datasetLink } from '@/workspace';
import { DataTable } from '@/components/studio-ui';
import { Icon } from '@/components/icons';

const yuan = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const money = new Set(['sales', 'finance', 'difference', 'amount', 'received', 'refunded', 'net', 'gross',
  'duplicates', 'tests', 'cancelled', 'gap', 'daily_net', 'retained_repeat_amount', 'reported', 'corrected']);
const labels: Record<string, string> = {
  month: '月份', sales_source: '销售来源', finance_source: '财务来源', sales: '销售上报', finance: '财务月报', difference: '差额',
  records: '记录数', orders: '订单数', missing_order: '订单号缺失', missing_member: '会员号缺失', created: '创建记录',
  order_id: '订单号', ordered_at: '下单时间', paid_at: '付款时间', success_at: '退款成功时间', cutoff: '截止日',
  received: '实收', refunded: '已退', net: '净额', channel: '渠道', redeliveries: '重发次数', duplicates: '重复上报',
  first_duplicate: '首笔重复订单', retained_repeat_orders: '保留复购单数', retained_repeat_amount: '保留复购金额',
  disposition: '处理方式', reason: '原因', amount: '金额', example_order: '示例订单', events: '事件数',
  sample: '样本', payments: '付款笔数', refunds: '退款', gross: '订单总额', tests: '测试单', cancelled: '未付取消',
  gap: '未解释差额', store_id: '门店', open_days: '营业天数', daily_net: '日均净额', eligible_members: '目标会员',
  repeat_members: '复购会员', repeat_rate: '复购率', product_id: '商品号', product_name: '商品', supplier_name: '供应商',
  stockout_days: '缺货天数', unsold_days: '有货零销天数', missing_days: '缺报天数', arrivals: '到货量',
  batch_id: '批次', reported: '上报', corrected: '更正', cause: '原因', rebuild: '需重算', reusable: '可复用',
};
const values: Record<string, string> = {
  sales: '销售', finance: '财务', store: '门店', online: '线上', split: '拆分付款', other: '其他',
  quarantine: '隔离待查', member: '会员', guest: '散客', test: '测试单', cancelled: '未付取消',
  failed_refund: '退款失败', late_refund: '截止日后退款', partial_refund: '部分退款', missing_store: '门店漏报', yuan_to_cents: '元转分',
};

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
    <DataTable columns={result.columns.map(({ name }, index) => {
      const label = labels[name] ?? name;
      return amounts[index] ? `${label}（元）` : name === 'refunds' ? '退款笔数' : label;
    })}
      rows={result.rows.map(row => row.map((value, index) => {
        if (value === null) return '—';
        if (amounts[index] && Number.isFinite(Number(value))) return yuan.format(Number(value) / 100);
        if (result.columns[index].name === 'repeat_rate') return `${(Number(value) * 100).toFixed(2)}%`;
        return typeof value === 'object' ? JSON.stringify(value) : values[String(value)] ?? String(value);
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
      <h2>{agent ? '助手调查结果' : '调查证据'}</h2>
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
