import { z } from 'zod';
import { apiPrefix, datasetRefSchema, queryResultSchema, workspaceInputSchema } from './index.ts';
import { restockSettingsSchema } from './replenishment.ts';

const endpoint = `${apiPrefix}/projects`;
export const projectRoutes = {
  list: `${endpoint}/list`, create: `${endpoint}/create`, get: `${endpoint}/get`, history: `${endpoint}/history`,
  save: `${endpoint}/save`, validate: `${endpoint}/validate`, publish: `${endpoint}/publish`, restore: `${endpoint}/restore`,
  register: `${endpoint}/register`, analyze: `${endpoint}/analyze`, export: `${endpoint}/export`, import: `${endpoint}/import`,
  recalculate: `${endpoint}/recalculate`,
  demand: `${endpoint}/demand`,
  run: `${endpoint}/run`, historyRuns: `${endpoint}/runs`, embed: `${endpoint}/embed`, compile: `${endpoint}/compile`, metrics: `${endpoint}/metrics`,
};
const title = z.string().trim().min(1).max(180);
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,90}$/).refine(value => !Object.hasOwn(Object.prototype, value));
const version = z.number().int().positive();
const bindings = z.record(key, datasetRefSchema);
const date = z.iso.datetime({ offset: true });
const policy = z.enum(['fixed', 'latest', 'as-of']);
const unit = z.enum(['cents', 'number', 'percent']);

export const metricSchema = z.strictObject({
  id: key, name: title, scope: z.enum(['project', 'workspace']), revision: version,
  binding: key, sql: z.string().trim().min(1).max(32000), unit, definition: z.string().max(2000),
  owner: title, dimensions: z.array(title).max(32), quality: z.string().max(2000),
});
export const analysisKind = z.enum(['reconciliation', 'comparison', 'details', 'stores', 'metric', 'profile']);
export const findingSchema = z.strictObject({
  id: key, title, summary: z.string().max(6000), result: queryResultSchema,
  sql: z.string().max(64000), binding: key, inputs: z.array(key),
  parameters: z.array(z.union([z.number(), z.string(), z.boolean(), z.null()])),
  metric: metricSchema.optional(),
});
export const analysisSchema = z.strictObject({
  id: key, parentId: key.optional(), question: z.string().min(1).max(4000), kind: analysisKind,
  policy, asOf: date.optional(), createdAt: date, bindings, findings: z.array(findingSchema).max(32),
  trace: z.array(z.string().max(2000)).max(100),
});
export const chartTypes = ['bar', 'line', 'area', 'donut', 'scatter'] as const;
export function isChart(type: string): type is typeof chartTypes[number] {
  return chartTypes.some(chart => chart === type);
}

export const blockSchema = z.strictObject({
  id: key, type: z.enum(['metric', 'table', ...chartTypes, 'comparison', 'evidence', 'text', 'extension']),
  title, width: z.union([z.literal(1), z.literal(2), z.literal(3)]), locked: z.boolean(),
  findingId: key.optional(), field: title.optional(), dimension: title.optional(), unit: unit.optional(),
  filter: z.strictObject({ field: title, value: z.string().max(500) }).optional(),
  text: z.string().max(5000).optional(), extension: key.optional(),
  restock: z.strictObject({
    version: z.literal(1), store: z.number().int().min(1).max(4), product: z.number().int().min(1).max(8),
    model: z.enum(['auto', 'mean', 'smooth', 'weekday']), settings: restockSettingsSchema,
    items: datasetRefSchema, inventory: datasetRefSchema,
  }).optional(),
  resource: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('query'), id: z.uuid(), revision: version }),
    z.strictObject({ kind: z.literal('dashboard'), id: z.uuid(), revision: version }),
    z.strictObject({ kind: z.literal('asset'), id: z.uuid(), versionId: z.uuid() }),
  ]).optional(),
});
export const projectViewSchema = z.strictObject({
  id: key, title, version: z.literal(1), blocks: z.array(blockSchema).max(48),
});
export const automationSchema = z.strictObject({
  id: key, name: title, enabled: z.boolean(), trigger: z.enum(['daily', 'data', 'anomaly']),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), missed: z.enum(['skip','catch-up']),
  threshold: z.number().min(0).max(100000), binding: key, column: title.optional(), question: z.string().min(1).max(4000),
  storeColumn: title.optional(), metricId: key.optional(), metricRevision: version.optional(),
});
export const automationRunSchema = z.strictObject({
  id: z.uuid(), projectId: z.uuid(), revision: version, automationId: key, trigger: z.string(),
  scheduledAt: z.string(), startedAt: z.string().optional(), completedAt: z.string().optional(),
  status: z.enum(['running', 'succeeded', 'failed', 'skipped']), result: z.string().optional(),
  metricId: key.optional(), metricRevision: version.optional(), bindings: bindings.optional(),
  analysis: analysisSchema.optional(), alert: z.string().optional(), baseline: datasetRefSchema.optional(),
});
export const projectDefinitionSchema = z.strictObject({
  name: title, description: z.string().max(4000), bindings,
  views: z.array(projectViewSchema).max(64), metrics: z.array(metricSchema).max(256),
  analyses: z.array(analysisSchema).max(500), automations: z.array(automationSchema).max(64),
});
export const projectSaveSchema = projectDefinitionSchema.extend({ id: z.uuid().optional(), expectedRevision: version.optional() });
export const exportKindSchema = z.enum(['template', 'snapshot', 'full']);
export const templateRecipesSchema = z.array(z.strictObject({
  analysisId: key, parentId: key.optional(), findingId: key, kind: analysisKind, binding: key,
  metricId: key.optional(), metricRevision: version.optional(),
})).max(500);
export const projectSchema = projectDefinitionSchema.extend({
  id: z.uuid(), revision: version, appliedRevision: version.optional(), createdAt: date,
  origin: z.strictObject({kind: exportKindSchema, id: z.uuid(), revision: version, recipes: templateRecipesSchema.optional()}).optional(),
});
export const projectWorkspace = z.strictObject({ workspacePath: workspaceInputSchema.shape.path });
export const projectIdentity = projectWorkspace.extend({ id: z.uuid() });
const locale = z.enum(['zh-CN', 'en']).optional();
export const createProjectSchema = projectWorkspace.extend({
  locale,
  name: title, description: z.string().max(4000).optional(), template: z.enum(['northstar','blank','data']).optional(), bindings: bindings.optional(),
});
export const analyzeSchema = projectIdentity.extend({
  locale,
  expectedRevision: version, question: analysisSchema.shape.question, kind: analysisKind,
  metricId: key.optional(), policy: policy.optional(), asOf: date.optional(), parentId: key.optional(), binding: key.optional(),
});
export type Project = z.infer<typeof projectSchema>;
export type ProjectSave = z.infer<typeof projectSaveSchema>;
export type ProjectDefinition = z.infer<typeof projectDefinitionSchema>;
export type ProjectView = z.infer<typeof projectViewSchema>;
export type ViewBlock = z.infer<typeof blockSchema>;
export type Metric = z.infer<typeof metricSchema>;
export type Analysis = z.infer<typeof analysisSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type Automation = z.infer<typeof automationSchema>;
export type AutomationRun = z.infer<typeof automationRunSchema>;
export type AnalyzeInput = z.infer<typeof analyzeSchema>;

const balanceFields = ['sales', 'duplicates', 'tests', 'cancelled', 'refunds', 'net'];

function checkReconciliation(finding: Finding, view: ProjectView, issues: string[]) {
  const metrics = view.blocks.filter(block => block.type === 'metric' && block.findingId === finding.id);
  const amounts = balanceFields.map(field => {
    const cards = metrics.filter(block => block.field === field && block.unit === 'cents');
    if (cards.length !== 1) issues.push(`${view.title} · 对账指标 ${field} 应有一项，金额单位为分。`);
    const position = finding.result.columns.findIndex(column => column.name === field);
    const value = finding.result.rows[0]?.[position];
    return value == null ? NaN : Number(value);
  });
  const [sales, duplicate, tests, cancelled, refunds, net] = amounts;
  if (finding.result.hasMore || finding.result.rows.length !== 1 || !amounts.every(Number.isSafeInteger) ||
      sales - duplicate - tests - cancelled - refunds !== net) issues.push(`${view.title} · 净额与对账明细不符。`);
}

export function validateProject(project: ProjectDefinition, previous?: ProjectDefinition): string[] {
  const issues: string[] = [];
  const findings = new Map(project.analyses.flatMap(analysis => analysis.findings.map(finding => [finding.id, finding] as const)));
  const reconciliations = new Set(project.analyses.filter(analysis => analysis.kind === 'reconciliation')
    .flatMap(analysis => analysis.findings.map(finding => finding.id)));
  const seen = new Set<string>();
  for (const analysis of project.analyses) {
    if (analysis.parentId && !seen.has(analysis.parentId)) issues.push(`分析 ${analysis.id} 的来源分支不存在或顺序错误。`);
    seen.add(analysis.id);
    for (const finding of analysis.findings) {
      if (findings.get(finding.id) !== finding) issues.push(`分析发现 ${finding.id} 重复。`);
      for (const key of [finding.binding, ...finding.inputs]) {
        if (!Object.hasOwn(analysis.bindings, key)) issues.push(`${finding.title} 缺少固定输入 ${key}。`);
      }
      if (finding.result.rows.some(row => row.length !== finding.result.columns.length)) issues.push(`${finding.title} 的结果字段不完整。`);
    }
  }
  if (!project.views.length) issues.push('请至少添加一个项目页面。');
  for (const items of [project.views, project.metrics, project.analyses, project.automations]) {
    if (new Set(items.map(item => item.id)).size !== items.length) issues.push('资源 ID 重复。');
  }
  for (const item of [...project.metrics, ...project.automations]) {
    if (!Object.hasOwn(project.bindings, item.binding)) issues.push(`${item.name} 缺少数据绑定 ${item.binding}。`);
  }
  for (const view of project.views) {
    if (!view.blocks.length) issues.push(`${view.title} 缺少组件。`);
    if (new Set(view.blocks.map(block => block.id)).size !== view.blocks.length) issues.push(`${view.title} 的组件 ID 重复。`);
    const original = previous?.views.find(item => item.id === view.id);
    const cards = [...view.blocks, ...original?.blocks ?? []].filter(block => block.type === 'metric');
    for (const ref of new Set(cards.map(card => card.findingId))) {
      if (ref && reconciliations.has(ref)) checkReconciliation(findings.get(ref)!, view, issues);
    }
    for (const block of view.blocks) {
      const finding = block.findingId && findings.get(block.findingId);
      if (block.restock && block.type !== 'text') issues.push(`${block.title} 需要保留补货方案说明。`);
      if (block.resource && block.type !== 'text') issues.push(`${block.title} 需要用文字组件引用工作区成果。`);
      if (block.type === 'text') {
        if (!block.text?.trim()) issues.push(`${block.title} 需要说明文字。`);
        continue;
      }
      if (block.type === 'metric' && !block.field) issues.push(`${block.title} 缺少指标字段。`);
      if (isChart(block.type) && (!block.dimension || !block.field)) issues.push(`${block.title} 需要维度和数值字段。`);
      if (block.type === 'extension' && !block.extension) issues.push(`${block.title} 需要扩展标识。`);
      if (!finding) {
        issues.push(`${view.title} / ${block.title} 需要有效的分析发现。`);
        continue;
      }
      const columns = finding.result.columns.map(column => column.name);
      for (const field of [block.field, block.dimension, block.filter?.field]) {
        if (field && !columns.includes(field)) issues.push(`${block.title} 引用了未知字段 ${field}。`);
      }
      if (isChart(block.type) && block.field && block.dimension) {
        const numeric = (name: string) => /^(?:U?(?:TINY|SMALL|BIG|HUGE)?INT(?:EGER)?|FLOAT|REAL|DOUBLE|DECIMAL)(?:\(|$)/i
          .test(finding.result.columns[columns.indexOf(name)]?.type ?? '');
        if (!numeric(block.field)) issues.push(`${block.title} 的数值列需要数字类型。`);
        if (block.type === 'scatter' && !numeric(block.dimension)) issues.push(`${block.title} 的横轴需要数字类型。`);
        if (block.type === 'donut') {
          const value = columns.indexOf(block.field);
          const filter = block.filter;
          const rows = filter ? finding.result.rows.filter(row => String(row[columns.indexOf(filter.field)]) === filter.value) : finding.result.rows;
          if (rows.some(row => Number(row[value]) < 0)) issues.push(`${block.title} 含负数，请换用条形图。`);
        }
      }
    }
  }
  for (const prior of previous?.views ?? []) {
    const next = project.views.find(view => view.id === prior.id);
    prior.blocks.forEach((block, index) => {
      if (!block.locked) return;
      const current = next?.blocks[index];
      if (!current || JSON.stringify({ ...current, locked: true }) !== JSON.stringify(block)) issues.push(`${block.title} 已锁定，请先解除锁定。`);
    });
  }
  return issues;
}
