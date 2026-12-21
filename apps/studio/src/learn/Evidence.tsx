import { locale, t } from '@data-governor/ui/locale';
import type { QueryResult, Run } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import { href, ResourceLink } from '@/navigation';
import { datasetLink } from '@/workspace';
import { DataTable } from '@/components/studio-ui';
import { Icon } from '@/components/icons';

const yuan = new Intl.NumberFormat(locale, { style: 'currency', currency: 'CNY' });
const money = new Set(['sales', 'finance', 'difference', 'amount', 'received', 'refunded', 'net', 'gross',
  'duplicates', 'tests', 'cancelled', 'gap', 'daily_net', 'retained_repeat_amount', 'reported', 'corrected']);
const labels: Record<string, string> = {
  month: t('月份'), sales_source: t('销售来源'), finance_source: t('财务来源'), sales: t('销售上报'), finance: t('财务月报'), difference: t('差额'),
  records: t('记录数'), orders: t('订单数'), missing_order: t('订单号缺失'), missing_member: t('会员号缺失'), created: t('创建记录'),
  order_id: t('订单号'), ordered_at: t('下单时间'), paid_at: t('付款时间'), success_at: t('退款成功时间'), cutoff: t('截止日'),
  received: t('实收'), refunded: t('已退'), net: t('净额'), channel: t('渠道'), redeliveries: t('重发次数'), duplicates: t('重复上报'),
  first_duplicate: t('首笔重复订单'), retained_repeat_orders: t('保留复购单数'), retained_repeat_amount: t('保留复购金额'),
  disposition: t('处理方式'), reason: t('原因'), amount: t('金额'), example_order: t('示例订单'), events: t('事件数'),
  sample: t('样本'), payments: t('付款笔数'), refunds: t('退款'), gross: t('订单总额'), tests: t('测试单'), cancelled: t('未付取消'),
  gap: t('未解释差额'), store_id: t('门店'), open_days: t('营业天数'), daily_net: t('日均净额'), eligible_members: t('目标会员'),
  repeat_members: t('复购会员'), repeat_rate: t('复购率'), product_id: t('商品号'), product_name: t('商品'), supplier_name: t('供应商'),
  stockout_days: t('缺货天数'), unsold_days: t('有货零销天数'), missing_days: t('缺报天数'), arrivals: t('到货量'),
  batch_id: t('批次'), reported: t('上报'), corrected: t('更正'), cause: t('原因'), rebuild: t('需重算'), reusable: t('可复用'),
};
const values: Record<string, string> = {
  sales: t('销售'), finance: t('财务'), store: t('门店'), online: t('线上'), split: t('拆分付款'), other: t('其他'),
  quarantine: t('隔离待查'), member: t('会员'), guest: t('散客'), test: t('测试单'), cancelled: t('未付取消'),
  failed_refund: t('退款失败'), late_refund: t('截止日后退款'), partial_refund: t('部分退款'), missing_store: t('门店漏报'), yuan_to_cents: t('元转分'),
};

export function Reports({ state }: { state: LearningState }) {
  const { sales, net } = state.totals;
  const reports = state.datasets.reports;
  return <dl className="lesson-reports">
    {[[t('销售月报'), sales], [t('财务月报'), net]].map(([label, value]) => <div key={label}>
      <dt><ResourceLink className="text-link" to={{ view: 'datasets', resourceId: reports.datasetId, versionId: reports.versionId }}>
        {label} <Icon name="arrow-up-right" /></ResourceLink> {t('· 2026 年 3 月')}</dt>
      <dd>{yuan.format(Number(value) / 100)}</dd>
    </div>)}
  </dl>;
}

function Results({ result, chapter }: { result: QueryResult; chapter: number }) {
  const amounts = result.columns.map(({ name }) => money.has(name) || (name === 'refunds' && chapter !== 10));
  return <div className="lesson-results" tabIndex={0} role="region" aria-label={t('查询结果')}>
    <DataTable columns={result.columns.map(({ name }, index) => {
      const label = labels[name] ?? name;
      return amounts[index] ? t('{0}（元）', label) : name === 'refunds' ? t('退款笔数') : label;
    })}
      rows={result.rows.map(row => row.map((value, index) => {
        if (value === null) return '—';
        if (amounts[index] && Number.isFinite(Number(value))) return yuan.format(Number(value) / 100);
        if (result.columns[index].name === 'repeat_rate') return `${(Number(value) * 100).toFixed(2)}%`;
        return typeof value === 'object' ? JSON.stringify(value) : values[String(value)] ?? String(value);
      }))} />
    {result.hasMore && <p className="muted">{t('预览前')} {result.rows.length} {t('行，在 SQL 编辑器中翻页查看。')}</p>}
  </div>;
}

function RunReport({ run }: { run: Run }) {
  return <div className="lesson-run">
    <div className="actions">
      <ResourceLink className="text-link" to={{ view: 'runs', resourceId: run.id }}>{t('运行记录 ·')} {run.id.slice(0, 8)}</ResourceLink>
      {run.output && <ResourceLink className="text-link" to={datasetLink(run.output)}>{run.output.name} v{run.output.version}</ResourceLink>}
      {run.report && <span>{run.report.rowCount.toLocaleString(locale)} {t('行 ·')} {run.report.passed ? t('质量检查通过') : t('质量检查失败')}</span>}
    </div>
    {run.report && <DataTable columns={[t('规则'), t('检查行数'), t('失败行数')]}
      rows={run.report.results.map(rule => [rule.ruleId, rule.checked, rule.failed])} />}
  </div>;
}

export function Evidence({ evidence, chapter }: { evidence: LearningEvidence; chapter: number }) {
  const { query, result, pipeline, run, failedRun, dashboard, asset, agent, feedback, passed, message } = evidence;
  return <section className="lesson-evidence">
    <div className="lesson-heading">
      <h2>{agent ? t('助手调查结果') : t('调查证据')}</h2>
      <div className="actions">
        {query && <ResourceLink className="text-link" to={{ view: 'queries', resourceId: query.id, revision: query.revision }}>{t('查询 r')}{query.revision}</ResourceLink>}
        {pipeline && <ResourceLink className="text-link" to={{ view: 'pipelines', resourceId: pipeline.id, revision: pipeline.revision }}>{t('治理流程 r')}{pipeline.revision}</ResourceLink>}
        {dashboard && <ResourceLink className="text-link" to={{ view: 'dashboard', resourceId: dashboard.id, revision: dashboard.revision }}>Dashboard r{dashboard.revision}</ResourceLink>}
        {asset && <ResourceLink className="text-link" to={{ view: 'assets', resourceId: asset.assetId }}>{t('已导出资产')}</ResourceLink>}
      </div>
    </div>
    {message && <p role="status" className={passed ? 'status-good' : 'status-warn'}>{message}</p>}
    {feedback && <p>{t('Agent 点评 ·')} {feedback}</p>}
    {failedRun && failedRun.id !== run?.id && <details><summary>{t('原始失败报告')}</summary><RunReport run={failedRun} /></details>}
    {run && <RunReport run={run} />}
    {result && <Results result={result} chapter={chapter} />}
    {asset && <><p>{t('交付目录 ·')} {asset.directory}</p>
      <a className="text-link" href={href({ workspacePath: asset.receiver, view: 'assets', resourceId: asset.assetId })} target="_blank" rel="noreferrer">
        {t('在独立接收工作区复查')} <Icon name="arrow-up-right" /></a></>}
  </section>;
}
