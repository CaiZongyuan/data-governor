import { AppError } from '@data-governor/protocol';
import type { DatasetRef, QualityRule, QueryResult, Run } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import type { NorthstarExercise } from '@data-governor/protocol/northstar';
import type { CatalogAccess } from '../../../../packages/daemon/src/http.ts';

export function sourceRefs(state: LearningState, exercise: NorthstarExercise) {
  function ref(key: string) {
    const selected = state.datasets[key];
    if (!selected) throw new AppError('LESSON_INPUT_MISSING', `请先完成生成 ${key} 的教学任务。`, 409);
    return selected;
  }
  return { dataset: ref(exercise.table), inputs: exercise.joins?.map(alias => ({ alias, ...ref(alias) })) };
}

const numeric = /^(?:U?(?:TINY|SMALL|BIG|HUGE)INT|U?INTEGER|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\))$/;

function columnMismatch(actual: QueryResult, expected: QueryResult, exact = false) {
  const types = new Map(actual.columns.map(column => [column.name, column.type]));
  if (actual.columns.length !== expected.columns.length || expected.columns.some(column => !types.has(column.name))) {
    return `请核对返回字段及别名，预期为 ${expected.columns.map(column => column.name).join('、')}。`;
  }
  for (const column of expected.columns) {
    const type = types.get(column.name)!;
    if (type !== column.type && (exact || !numeric.test(type) || !numeric.test(column.type))) {
      return `${column.name} 的类型为 ${type}，预期为 ${column.type}。`;
    }
  }
}

export function resultMismatch(actual: QueryResult, expected: QueryResult) {
  if (actual.hasMore || expected.hasMore || actual.rows.length !== expected.rows.length) {
    return `预期 ${expected.rows.length} 行，当前${actual.hasMore ? '至少' : ''} ${actual.rows.length} 行。请检查筛选和分组。`;
  }
  const schema = columnMismatch(actual, expected);
  if (schema) return schema;
  const names = expected.columns.map(column => column.name);
  function ordered(result: QueryResult) {
    const indexes = names.map(name => result.columns.findIndex(column => column.name === name));
    return result.rows.map(row => indexes.map(index => {
      const value = row[index];
      return typeof value === 'number' ? String(value) : value;
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  const submitted = ordered(actual);
  const baseline = ordered(expected);
  for (const [position, row] of baseline.entries()) {
    const mismatch = row.findIndex((value, index) => value !== submitted[position][index]);
    if (mismatch >= 0) return `${names[mismatch]} 与基线有差异。请核对 ${names[0]} = ${row[0]} 的数据范围与计算口径。`;
  }
}

export function referenceResult(catalog: CatalogAccess, state: LearningState, exercise: NorthstarExercise) {
  const { dataset, inputs } = sourceRefs(state, exercise);
  return catalog.queryDataset({ workspacePath: state.workspacePath, ...dataset, inputs, sql: exercise.sql, parameters: [], limit: 1000, offset: 0 });
}

async function checkOutput(catalog: CatalogAccess, state: LearningState, exercise: NorthstarExercise, output: DatasetRef) {
  const query = { workspacePath: state.workspacePath, parameters: [], limit: 1000, offset: 0 };
  if (exercise.chapter === 9) {
    const { dataset } = sourceRefs(state, exercise);
    const schema = await catalog.queryDataset({ ...query, ...dataset, sql: 'SELECT * FROM data LIMIT 0' });
    const candidate = await catalog.queryDataset({ ...query, ...output, sql: 'SELECT * FROM data LIMIT 0' });
    const mismatch = columnMismatch(candidate, schema, true);
    if (mismatch) return mismatch;
    const columns = schema.columns.map(({ name }) => `"${name.replaceAll('"', '""')}"`).join(', ');
    const sql = `WITH expected AS (${exercise.sql}),
      missing AS (SELECT * FROM expected EXCEPT ALL SELECT ${columns} FROM submitted),
      extra AS (SELECT ${columns} FROM submitted EXCEPT ALL SELECT * FROM expected)
      SELECT (SELECT count(*) FROM missing), (SELECT count(*) FROM extra),
        (SELECT count(DISTINCT order_id) FROM submitted WHERE order_id IN (1, 2))`;
    const result = await catalog.queryDataset({ ...query, ...dataset, inputs: [{ ...output, alias: 'submitted' }], sql });
    const [missing, extra, pair] = result.rows[0].map(Number);
    if (missing || extra) return `明细漏掉 ${missing} 行，多出 ${extra} 行。${pair < 2 ? '检查同额复购订单。' : '请核对事件去重条件。'}`;
    return;
  }
  const actual = await catalog.queryDataset({ ...query, ...output, sql: 'SELECT * FROM data' });
  const expected = await referenceResult(catalog, state, exercise);
  const mismatch = resultMismatch(actual, expected);
  if (mismatch) return mismatch;
  if (exercise.output === 'gold') {
    for (const [key, total] of Object.entries(state.totals)) {
      const index = actual.columns.findIndex(column => column.name === key);
      if (actual.rows.reduce((sum, row) => sum + Number(row[index]), 0) !== total) return `${key} 汇总与原始业务事件不符。`;
    }
  }
}

function matchesRule(rule: QualityRule, required: QualityRule) {
  if (rule.column !== required.column || rule.kind !== required.kind || rule.severity !== required.severity) return false;
  if (rule.kind === 'range' && required.kind === 'range') return rule.min === required.min && rule.max === required.max;
  if (rule.kind === 'accepted-values' && required.kind === 'accepted-values') {
    return rule.values.length === required.values.length && required.values.every(value => rule.values.includes(value));
  }
  return true;
}

export function requiredRulesMismatch(exercise: NorthstarExercise, rules: QualityRule[] = []) {
  const missing = exercise.contract?.find(required => !rules.some(rule => matchesRule(rule, required)));
  if (missing) return `请核对 ${missing.column} 的 ${missing.kind} 规则、参数和错误级别。`;
}

export async function assessRun(catalog: CatalogAccess, state: LearningState, exercise: NorthstarExercise, evidence: LearningEvidence, run: Run) {
  evidence.run = run;
  evidence.passed = false;
  const chapter = exercise.chapter;
  if (run.report) {
    const mismatch = requiredRulesMismatch(exercise, evidence.pipeline?.contract);
    if (mismatch) {
      evidence.message = mismatch;
      return;
    }
    for (const required of exercise.contract ?? []) {
      const rule = evidence.pipeline?.contract.find(item => matchesRule(item, required));
      const result = run.report.results.find(item => item.ruleId === rule?.id && item.severity === required.severity);
      if (!result) {
        evidence.message = `质量报告缺少 ${required.column} 的 ${required.kind} 检查结果。`;
        return;
      }
      if (run.status === 'failed' && chapter === 18 && required.column === 'gap' && result.failed !== 1) {
        evidence.message = '请核对事故批次。应有一家门店漏报，另一家门店金额与基线不符。';
        return;
      }
    }
  }
  if (run.status === 'failed' && run.error?.code === 'QUALITY_CHECK_FAILED') {
    const order = evidence.pipeline?.contract.find(item => item.column === 'order_id' && item.kind === 'not-null' && item.severity === 'error');
    if (chapter === 8 && run.report?.results.some(item => item.ruleId === order?.id && item.failed === 1)) {
      evidence.passed = true;
      evidence.message = '非空规则拦截了缺少订单号的记录。失败报告已保留，原数据版本可继续使用。';
    } else if (chapter === 18 && run.report && !run.report.passed) {
      evidence.failedRun = run;
      evidence.message = '门店漏报和金额单位异常已触发检查。请核对补报批次，登记修正后的流程。';
    } else evidence.message = '请核对质量报告中的失败规则和处理条件。';
    return;
  }
  if (chapter === 8 && (run.status === 'awaiting_approval' || run.status === 'succeeded')) {
    evidence.message = '请保留异常样本，用订单号非空规则拦截缺失记录。';
    return;
  }
  if (run.status !== 'succeeded' || !run.output || !run.report?.passed || !exercise.output) {
    evidence.message = run.status === 'awaiting_approval' ? '请核对候选和质量报告，确认后批准提交。' : run.error?.message ?? '正在处理运行。';
    return;
  }
  if (chapter === 18 && !evidence.failedRun && run.authorizedBy !== '教学检查点 18') {
    evidence.message = '请先保留事故批次的失败报告，再验证修正结果。';
    return;
  }
  const output = { datasetId: run.output.datasetId, versionId: run.output.id };
  try {
    const mismatch = await checkOutput(catalog, state, exercise, output);
    if (mismatch) {
      evidence.message = mismatch;
      return;
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    evidence.message = `检查输出字段和类型。${error.message}`;
    return;
  }
  state.datasets[exercise.output] = output;
  evidence.passed = true;
  evidence.message = `${exercise.output} v${run.output.version} 已提交，明细与基线一致。`;
}
