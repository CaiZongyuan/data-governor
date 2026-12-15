import { useEffect, useState } from 'react';
import type { QualityRule } from '@data-governor/protocol';
import type { LearningEvidence } from '@data-governor/protocol/learn';
import { incidentSql, type NorthstarExercise } from '@data-governor/protocol/northstar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icon } from '@/components/icons';
import type { Action } from './LearningWorkspace';

const checks = { 'not-null': '非空', unique: '唯一', range: '范围', 'accepted-values': '枚举' };

function changeKind(rule: QualityRule, kind: QualityRule['kind']): QualityRule {
  const base = { id: rule.id, column: rule.column, severity: rule.severity };
  if (kind === 'range') return { ...base, kind, min: 0, max: 0 };
  if (kind === 'accepted-values') return { ...base, kind, values: ['paid'] };
  return { ...base, kind };
}

function Rule({ rule, change, remove }: { rule: QualityRule; change(next: QualityRule): void; remove?(): void }) {
  return <fieldset className="lesson-rule">
    <legend>{rule.id}</legend>
    <div className="lesson-fields">
      <label>列名<Input required value={rule.column} onValueChange={column => change({ ...rule, column })} /></label>
      <label>检查<select value={rule.kind} onChange={event => change(changeKind(rule, event.target.value as QualityRule['kind']))}>
        {Object.entries(checks).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
      </select></label>
      {rule.kind === 'range' && <>
        <label>最小值<input required type="number" step="any" value={Number.isNaN(rule.min) ? '' : rule.min} onChange={event => change({ ...rule, min: event.target.valueAsNumber })} /></label>
        <label>最大值<input required type="number" step="any" min={Number.isNaN(rule.min) ? undefined : rule.min} value={Number.isNaN(rule.max) ? '' : rule.max} onChange={event => change({ ...rule, max: event.target.valueAsNumber })} /></label>
      </>}
      {rule.kind === 'accepted-values' && <label className="full-row">允许值（逗号分隔）
        <Input required value={rule.values.join(',')} onValueChange={value => change({ ...rule, values: value.split(/[,，]/) })} />
      </label>}
      <label>级别<select value={rule.severity} onChange={event => change({ ...rule, severity: event.target.value as QualityRule['severity'] })}>
        <option value="error">错误</option><option value="warning">警告</option>
      </select></label>
      {remove && <Button variant="ghost" size="sm" type="button" onClick={remove}><Icon name="x" />移除</Button>}
    </div>
  </fieldset>;
}

const tasks = [
  '核对两份月报', '清点记录与订单', '追踪订单 1', '按渠道复算销售额', '核对重发与复购',
  '分清散客与异常单', '归类取消和退款', '登记异常拦截规则', '登记有效订单清洗流程', '核对拆分付款与多笔退款',
  '登记门店对账流程', '复用月报流程', '比较门店销售强度', '计算会员复购率', '核查缺货与漏报',
  '保存门店看板与查询', '登记四月月报流程', '登记事故流程', '追踪受影响的批次', '核对待交付的门店月报',
];

export function Practice({ exercise, evidence, busy, act, completed, onDirty }: {
  exercise: NorthstarExercise; evidence?: LearningEvidence; busy: boolean; act(action: Action): void; completed: boolean; onDirty(dirty: boolean): void;
}) {
  const { chapter, table, output } = exercise;
  const failed = Boolean(evidence?.failedRun);
  const repair = chapter === 18 && failed && evidence?.run?.id === evidence?.failedRun?.id;
  const template = chapter === 18 && !failed ? incidentSql : exercise.sql;
  const savedSql = repair ? undefined : evidence?.query?.sql ?? evidence?.pipeline?.sql;
  const [draft, setDraft] = useState<string>();
  const [rules, setRules] = useState<QualityRule[]>();
  const sql = draft ?? savedSql ?? template;
  const contract = rules ?? evidence?.pipeline?.contract ?? exercise.contract;
  const changed = sql !== savedSql || JSON.stringify(contract) !== JSON.stringify(evidence?.pipeline?.contract);
  const candidate = evidence?.run?.status === 'awaiting_approval';
  const immutable = completed || candidate || chapter === 12;
  useEffect(() => { onDirty(changed && (draft !== undefined || rules !== undefined)); }, [draft, rules, changed, onDirty]);
  return <form className="lesson-practice" onSubmit={event => {
    event.preventDefault();
    act(chapter === 12 ? { action: 'practice' } : { action: 'practice', sql, contract });
  }}>
    <details>
      <summary>处理步骤与 SQL</summary>
      <fieldset disabled={busy || immutable}>
      <details>
        <summary>SQL {immutable ? '快照' : '模板'} · {table}{output && ` → ${output}`}</summary>
        <textarea aria-label="练习 SQL" rows={10} spellCheck={false} value={sql} onChange={event => setDraft(event.target.value)} />
        {!immutable && <Button variant="ghost" size="sm" type="button" onClick={() => { setDraft(template); setRules(exercise.contract); }}>
          <Icon name="rotate-ccw" />恢复模板
        </Button>}
      </details>
      {contract && <details>
        <summary>质量规则 · {contract.length} 项</summary>
        {contract.map((rule, index) => <Rule key={rule.id} rule={rule} change={next => setRules(contract.with(index, next))}
          remove={contract.length > 1 ? () => setRules(contract.filter(item => item.id !== rule.id)) : undefined} />)}
        {!immutable && <Button type="button" size="sm" variant="outline" onClick={() => setRules([...contract, {
          id: `rule-${crypto.randomUUID().slice(0, 6)}`, column: '', severity: 'error', kind: 'not-null',
        }])}><Icon name="plus" />添加规则</Button>}
      </details>}
      </fieldset>
    </details>
    {savedSql && changed && <p role="status" className="muted">模板已修改，请重新运行查询或登记流程。</p>}
    <div className="actions">
    {!completed && !candidate && <Button disabled={busy || !sql.trim()} type="submit" variant={savedSql && !changed ? 'outline' : 'default'}>
      <Icon name={output ? 'workflow' : 'play'} />{chapter === 18 && failed ? '登记修复流程' : tasks[chapter - 1]}
    </Button>}
    {!completed && evidence?.pipeline && !candidate && !evidence.passed && !repair && <Button type="button" disabled={busy || changed}
      onClick={() => act({ action: 'run' })}>授权运行 r{evidence.pipeline.revision}</Button>}
    {candidate && chapter !== 8 && (chapter !== 18 || failed) && <Button type="button" disabled={busy || changed || !evidence?.run?.report?.passed}
      onClick={() => act({ action: 'approve' })}>批准并提交版本</Button>}
    {candidate && <Button type="button" variant="outline" disabled={busy} onClick={() => act({ action: 'cancel' })}>
      <Icon name="rotate-ccw" />退回修改
    </Button>}
    {chapter === 20 && savedSql && !evidence?.asset && <Button type="button" disabled={busy || changed}
      onClick={() => act({ action: 'verify' })}>批准导出并在接收端复核</Button>}
    </div>
  </form>;
}
