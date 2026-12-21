import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AppError } from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion, QueryResult } from '@data-governor/protocol';
import { retailReports as reports } from '@data-governor/protocol/northstar';
import { analyzeSchema, createProjectSchema, projectDefinitionSchema } from '@data-governor/protocol/project';
import type { Analysis, AnalyzeInput, Finding, Project, ProjectDefinition, ProjectView, ViewBlock } from '@data-governor/protocol/project';
import type { z } from 'zod';
import type { Catalog } from '@data-governor/core';

const labels = { sales: '销售上报', duplicates: '重复上报', tests: '测试订单', cancelled: '取消订单', refunds: '成功退款', net: '净销售额' };
const names = { reconciliation: '三月销售对账', comparison: '退款截止日比较', details: '跨月退款明细', stores: '门店经营对比', metric: '业务指标', profile: '数据概览' };
const englishNames = {
  reconciliation: 'March sales', comparison: 'Refund cutoffs', details: 'Cross-month refunds',
  stores: 'Store performance', metric: 'Metric', profile: 'Data overview',
};
const englishLabels = {
  sales: 'Reported sales', duplicates: 'Duplicate reports', tests: 'Test orders',
  cancelled: 'Canceled orders', refunds: 'Successful refunds', net: 'Net sales',
};
const money = (value: unknown) => `${(Number(value) / 100).toLocaleString('zh-CN', {maximumFractionDigits: 2})} 元`;

function describe(kind: Analysis['kind'], result: QueryResult, english: boolean) {
  const [first, second] = result.rows;
  if (!first) return english ? 'No matching records.' : '当前范围没有匹配的记录。';
  if (english) {
    const yuan = (value: unknown) => '¥' + (Number(value) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
    switch (kind) {
      case 'reconciliation':
        return `Reported sales of ${yuan(first[0])} exceed net sales of ${yuan(first[5])} by ${yuan(Number(first[0]) - Number(first[5]))}. Duplicate reports, test orders, cancellations and refunds account for the difference.`;
      case 'comparison':
        if (second) return `Extending the refund cutoff from March 31 to April 7 reduces March net sales from ${yuan(first[2])} to ${yuan(second[2])}. The difference of ${yuan(first[5])} covers ${second[4]} refunds on ${second[3]} orders.`;
        break;
      case 'details':
        return `From April 1 to 7, ${result.rows.length} refunds were processed for ${new Set(result.rows.map(row => row[0])).size} March orders.`;
      case 'stores':
        return `Net sales across ${result.rows.length} store and channel groups include all refunds for each order.`;
    }
    return result.columns.slice(0, 5).map((column, index) => `${column.name} ${first[index] ?? 'missing'}`).join(', ');
  }
  if (kind === 'reconciliation') return `销售上报 ${money(first[0])}，净销售额 ${money(first[5])}。相差 ${money(Number(first[0]) - Number(first[5]))}，来自重复上报、测试订单、取消订单与成功退款。`;
  if (kind === 'comparison' && second) return `退款只算到 3 月 31 日，净额为 ${money(first[2])}。算到 4 月 7 日为 ${money(second[2])}。差额 ${money(first[5])}，涉及 ${second[3]} 张订单、${second[4]} 笔退款。`;
  if (kind === 'details') return `4 月 1 日至 7 日共 ${result.rows.length} 笔成功退款，涉及 ${new Set(result.rows.map(row => row[0])).size} 张三月订单。`;
  if (kind === 'stores') return `按 ${result.rows.length} 个门店和渠道分别汇总，先按订单合计退款再计算净销售额。`;
  return result.columns.slice(0, 5).map((column, index) => `${column.name} ${first[index] ?? '缺失'}`).join('，');
}

export function viewFor(analysis: Analysis, locale: AnalyzeInput['locale'] = 'zh-CN'): ProjectView {
  const finding = analysis.findings[0];
  const common = { locked: false, findingId: finding.id };
  const blocks: ViewBlock[] = [];
  if (analysis.kind === 'reconciliation') {
    for (const [field, title] of Object.entries(locale === 'en' ? englishLabels : labels)) {
      blocks.push({ ...common, id: randomUUID(), type: 'metric', title, field, width: 1, unit: 'cents' });
    }
  }
  if (analysis.kind === 'stores' || analysis.kind === 'comparison') {
    blocks.push({ ...common, id: randomUUID(), title: locale === 'en' ? 'Net sales comparison' : '净额对比', type: 'bar', dimension: analysis.kind === 'stores' ? 'store_id' : 'cutoff', field: 'net', width: 3, unit: 'cents' });
  }
  if (finding.metric && finding.result.columns.length === 1 && finding.result.rows.length === 1) {
    blocks.push({ ...common, id: randomUUID(), title: finding.metric.name, type: 'metric', field: finding.result.columns[0].name, width: 3, unit: finding.metric.unit });
  }
  blocks.push({ ...common, id: randomUUID(), title: finding.title, type: 'table', width: 3 });
  blocks.push({ ...common, id: randomUUID(), title: locale === 'en' ? 'Calculation details' : '计算依据', type: 'evidence', width: 3 });
  return { id: randomUUID(), version: 1, title: finding.title, blocks };
}

function resolveBindings(sources: ProjectDefinition['bindings'], required: string[], input: AnalyzeInput, versions: DatasetVersion[]) {
  const result: ProjectDefinition['bindings'] = {};
  const policy = input.policy ?? 'fixed';
  if (policy === 'as-of' && !input.asOf) throw new AppError('TIME_REQUIRED', '历史回溯需要指定时点。', 422);
  const cutoff = policy === 'as-of' ? Date.parse(input.asOf!) : Infinity;
  for (const key of required) {
    const source = sources[key];
    if (!source) throw new AppError('BINDING_REQUIRED', `请绑定分析所需的 ${key} 数据。`, 422);
    if (policy === 'fixed') {
      result[key] = source;
      continue;
    }
    const selected = versions.filter(item => item.datasetId === source.datasetId && Date.parse(item.createdAt) <= cutoff)
      .sort((left, right) => right.version - left.version)[0];
    if (!selected) throw new AppError('VERSION_NOT_FOUND', `指定时点尚无已提交的 ${key} 数据。`, 422);
    result[key] = { datasetId: selected.datasetId, versionId: selected.id };
  }
  return result;
}

export async function investigate(catalog: Catalog, project: ProjectDefinition, input: AnalyzeInput, id: string = randomUUID()): Promise<Analysis> {
  const { workspacePath, kind, question, asOf, parentId, policy = 'fixed' } = input;
  const { datasets } = await catalog.listContents(workspacePath);
  const parent = project.analyses.find(item => item.id === parentId);
  if (parentId && !parent) throw new AppError('PARENT_NOT_FOUND', '找不到分支所引用的分析。', 404);
  const sources = { ...project.bindings, ...parent?.bindings };
  const pinned = parent?.findings.find(item => item.metric && (!input.metricId || item.metric.id === input.metricId))?.metric;
  const metric = kind === 'metric' ? pinned ?? project.metrics.find(item => item.id === input.metricId) : undefined;
  if (kind === 'metric' && !metric) throw new AppError('METRIC_MISSING', '请选择需要计算的指标。', 422);
  const retail = Object.hasOwn(reports, kind);
  const binding = retail ? 'orders' : metric?.binding ?? input.binding ?? parent?.findings[0]?.binding ?? Object.keys(sources)[0];
  if (!binding) throw new AppError('BINDING_REQUIRED', '请先为项目绑定数据。', 422);
  const inputs = retail ? ['refunds'] : [];
  const bindings = resolveBindings(sources, [binding, ...inputs], input, datasets);
  const sql = kind === 'profile' ? 'SELECT count(*) AS records FROM data' : kind === 'metric' ? metric!.sql : reports[kind];
  const result = await catalog.queryDataset({
    workspacePath, ...bindings[binding], inputs: inputs.map(alias => ({ alias, ...bindings[alias] })),
    sql, parameters: [], limit: 1000, offset: 0,
  });
  const english = input.locale === 'en';
  const title = metric?.name ?? (english ? englishNames : names)[kind];
  const summary = describe(kind, result, english).slice(0, 6000);
  const finding: Finding = { id: randomUUID(), title, summary, result, sql, parameters: [], binding, inputs, metric };
  const trace = [question.slice(0, 2000), ...[binding, ...inputs].map(alias => {
    const version = datasets.find(item => item.id === bindings[alias].versionId);
    return `${alias} · ${version?.name} v${version?.version} · ${bindings[alias].versionId}`;
  }), english ? `${title} · ${result.hasMore ? 'First' : 'Returned'} ${result.rows.length} rows`
    : `${title} · ${result.hasMore ? '预览前' : '返回'} ${result.rows.length} 行`];
  if (kind === 'reconciliation') {
    const [sales, duplicate, test, cancelled, refunded, net] = result.rows[0].map(Number);
    if (!result.rows[0].every(item => item !== null) || sales !== duplicate + test + cancelled + refunded + net) {
      throw new AppError('BALANCE_MISMATCH', '对账不平或有缺失，请检查收入和退款数据。', 422);
    }
    trace.push(english ? 'Deduplicated by source, order ID and event ID. All adjustments reconcile to zero.' : '按来源、订单号与事件编号去重，逐项核对调整额，差额为零。');
  }
  return { id, parentId, question, policy, asOf, kind, createdAt: new Date().toISOString(), bindings, findings: [finding], trace };
}

export async function analyzeProject(catalog: Catalog, body: AnalyzeInput) {
  const input = analyzeSchema.parse(body);
  const project = await catalog.getProject(input.workspacePath, input.id);
  if (project.revision !== input.expectedRevision) throw new AppError('REVISION_CONFLICT', '项目已修改，请重新打开。', 409);
  const analysis = await investigate(catalog, project, input);
  const next = projectDefinitionSchema.parse(definition(project));
  next.analyses.push(analysis);
  next.views.push(viewFor(analysis, input.locale));
  return catalog.saveProject(input.workspacePath, { ...next, id: project.id, expectedRevision: project.revision });
}

export function definition(project: Project): ProjectDefinition {
  const { name, description, bindings, views, metrics, analyses, automations } = project;
  return { name, description, bindings, views, metrics, analyses, automations };
}

export async function createProject(catalog: Catalog, input: z.infer<typeof createProjectSchema>) {
  const { workspacePath, name, description = '', template } = input;
  const bindings: Record<string, DatasetRef> = { ...input.bindings };
  const project: ProjectDefinition = { name, description, bindings, views: [], analyses: [], metrics: [], automations: [] };
  if (template === 'northstar') {
    if (Boolean(bindings.orders) !== Boolean(bindings.refunds)) {
      throw new AppError('BINDING_REQUIRED', '北辰零售项目需要同时绑定 orders 和 refunds。', 422);
    }
    if (!bindings.orders) {
      const { generateNorthstar } = await import('@data-governor/compute/northstar');
      const generated = await generateNorthstar(join(workspacePath, 'sources', randomUUID()), 'standard', 202603);
      for (const [table, sourcePath] of Object.entries(generated.files)) {
        const version = await catalog.importDataset({ workspacePath, sourcePath, name: `${input.locale === 'en' ? 'Northstar Retail' : '北辰零售'} · ${table}` });
        bindings[table] = { datasetId: version.datasetId, versionId: version.id };
      }
    }
  }
  if (Object.keys(bindings).length) {
    const analysis = await investigate(catalog, project, { workspacePath, id: randomUUID(), expectedRevision: 1,
      locale: input.locale, question: description || name, kind: template === 'northstar' ? 'reconciliation' : 'profile' });
    project.analyses.push(analysis);
    project.views.push(viewFor(analysis, input.locale));
  } else {
    project.views.push({ id: randomUUID(), title: '项目概览', version: 1, blocks: [
      { id: randomUUID(), title: name, type: 'text', text: description || name, width: 3, locked: false },
    ] });
  }
  return catalog.saveProject(workspacePath, project);
}
