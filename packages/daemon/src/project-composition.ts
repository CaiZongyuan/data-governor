import { randomUUID } from 'node:crypto';
import type { Catalog } from '@data-governor/core';
import { AppError } from '@data-governor/protocol';
import { blockSchema, chartTypes, isChart, metricSchema, projectSchema, validateProject } from '@data-governor/protocol/project';
import type { Project, ProjectView, ViewBlock } from '@data-governor/protocol/project';
import { z } from 'zod';
import { definition, investigate } from './analysis.ts';

const base = z.strictObject({
  id: projectSchema.shape.id, expectedRevision: projectSchema.shape.revision, title: blockSchema.shape.title,
});
const recordInput = base.extend({
  question: z.string().trim().min(1).max(4000), sql: metricSchema.shape.sql, binding: metricSchema.shape.binding,
  unit: metricSchema.shape.unit, chart: z.enum([...chartTypes, 'table']).default('table'),
  field: blockSchema.shape.field, dimension: blockSchema.shape.dimension,
});
const component = blockSchema.pick({ title: true, width: true, field: true, dimension: true, unit: true }).extend({
  findingId: blockSchema.shape.findingId.unwrap(), type: z.enum(['metric', 'table', ...chartTypes, 'evidence']),
});
const composeInput = base.extend({ blocks: z.array(component).min(1).max(48) });

function problem(message: string): never {
  throw new AppError('INVALID_PROJECT', message, 422);
}

async function append(catalog: Catalog, workspacePath: string, project: Project, view: ProjectView, text: string, signal: AbortSignal, analysisId?: string) {
  const findings = project.analyses.flatMap(analysis => analysis.findings);
  for (const block of view.blocks) {
    const finding = findings.find(item => item.id === block.findingId);
    if (!finding) problem(`${block.title} 缺少可用的发现。`);
    const columns = finding.result.columns;
    if (block.type === 'metric' || isChart(block.type)) {
      const value = columns.find(column => column.name === block.field);
      if (!value || !/INT|DECIMAL|FLOAT|DOUBLE/.test(value.type)) problem(`${block.title} 需要有效的数值字段。`);
      if (block.type === 'metric' && finding.result.rows.length !== 1) problem('请先将数据汇总为一行指标。');
      if (finding.metric && block.unit && block.unit !== finding.metric.unit) problem('金额或比例单位与指标定义不符。');
    }
  }
  const draft = definition(project);
  draft.views = [...draft.views, view];
  const issues = validateProject(draft, project);
  if (issues.length) problem(issues.join('\n'));
  signal.throwIfAborted();
  const saved = await catalog.saveProject(workspacePath, { ...draft, id: project.id, expectedRevision: project.revision });
  return {
    id: saved.id, projectId: saved.id, revision: saved.revision, viewId: view.id, text, analysisId,
    findings: findings.filter(finding => view.blocks.some(block => block.findingId === finding.id))
      .map(({id,title,result}) => ({id,title,columns:result.columns})),
  };
}

export async function composeView(catalog: Catalog, workspacePath: string, args: unknown, signal: AbortSignal) {
  const input = composeInput.parse(args);
  const project = await catalog.getProject(workspacePath, input.id, input.expectedRevision);
  const blocks = input.blocks.map(block => ({ ...block, id: randomUUID(), locked: false }));
  return append(catalog, workspacePath, project, { id: randomUUID(), title: input.title, version: 1, blocks },
    `已组合 ${blocks.length} 个组件，等待预览。`, signal);
}

export async function recordFinding(catalog: Catalog, workspacePath: string, args: unknown, signal: AbortSignal) {
  const input = recordInput.parse(args);
  const project = await catalog.getProject(workspacePath, input.id, input.expectedRevision);
  if (!Object.hasOwn(project.bindings, input.binding)) problem('请选择当前项目已绑定的输入。');
  const metric = metricSchema.parse({
    id: randomUUID(), name: input.title, scope: 'project', revision: 1, binding: input.binding,
    sql: input.sql, unit: input.unit, definition: input.question.slice(0, 2000), owner: 'Studio',
    dimensions: input.dimension ? [input.dimension] : [], quality: '',
  });
  project.metrics.push(metric);
  const analysis = await investigate(catalog, project, {
    id: input.id, expectedRevision: input.expectedRevision, workspacePath, metricId: metric.id, kind: 'metric', question: input.question,
  });
  project.analyses.push(analysis);
  const finding = analysis.findings[0];
  const common = { findingId: finding.id, locked: false, width: 3 as const };
  const blocks: ViewBlock[] = [];
  if (input.chart !== 'table') {
    blocks.push({ ...common, id: randomUUID(), type: input.chart, title: input.title, field: input.field, dimension: input.dimension, unit: input.unit });
  }
  blocks.push({ ...common, id: randomUUID(), type: 'table', title: input.title, field: input.field, unit: input.unit });
  blocks.push({ ...common, id: randomUUID(), type: 'evidence', title: '计算依据' });
  return append(catalog, workspacePath, project, { id: randomUUID(), title: input.title, version: 1, blocks }, finding.summary, signal, analysis.id);
}
