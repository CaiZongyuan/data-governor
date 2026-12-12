import { useEffect, useState } from 'react';
import type { QualityRule } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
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

function label(chapter: number, pipeline: boolean, failed: boolean) {
  if (chapter === 16) return '保存看板与查询';
  if (chapter === 18) return failed ? '登记修复流程' : '登记事故流程';
  if (chapter === 12) return '复用月报流程';
  return pipeline ? '登记治理流程' : '运行并保存查询';
}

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
  useEffect(() => { onDirty(Boolean(savedSql) && changed); }, [savedSql, changed, onDirty]);
  return <form className="lesson-practice" onSubmit={event => {
    event.preventDefault();
    act(chapter === 12 ? { action: 'practice' } : { action: 'practice', sql, contract });
  }}>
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
    {savedSql && changed && <p role="status" className="muted">模板已修改，请重新运行查询或登记流程。</p>}
    {!completed && !candidate && <Button disabled={busy || !sql.trim()} type="submit" variant={savedSql && !changed ? 'outline' : 'default'}>
      <Icon name={output ? 'workflow' : 'play'} />{label(chapter, Boolean(output), failed)}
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
  </form>;
}

export function AgentTask({ state, goal }: { state: LearningState; goal: string }) {
  const [message, setMessage] = useState('');
  const request = state.mode === 'coach'
    ? '请用数据证据解释判断依据，提出一个问题，用 learn_feedback 留下点评。由我操作。'
    : '请用 learn_practice 准备草稿，以 learn_feedback 说明证据与影响。由我接手、授权和审批。';
  const task = `请调用 learn_status 确认北辰零售工作区 ${state.workspacePath} 和第 ${state.chapter} 章。${goal}${request}`;
  const setup = `$workspacePath = '${state.workspacePath.replaceAll("'", "''")}'
$grant = node packages/cli/src/cli.ts agent token --workspace $workspacePath --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token`;
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage('已复制');
    } catch {
      setMessage('请选中文字并复制');
    }
  }
  return <div className="lesson-agent">
    <div className="actions"><Button size="sm" variant="outline" onClick={() => copy(task)}>复制 Agent 任务</Button><span role="status">{message}</span></div>
    <details><summary>任务与 MCP 接入</summary><p>{task}</p>
      <p>在仓库根目录的 PowerShell 签发令牌，使用同一终端启动客户端。</p>
      <pre>{setup}</pre><Button size="sm" variant="outline" onClick={() => copy(setup)}>复制令牌命令</Button>
      <p>MCP 子进程命令</p><pre>node packages/mcp/src/main.ts --workspace "{state.workspacePath}"</pre>
    </details>
  </div>;
}
