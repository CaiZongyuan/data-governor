import { AppError } from '@data-governor/protocol';
import type { Catalog } from '@data-governor/core';
import type { Analysis, Project } from '@data-governor/protocol/project';
import { definition, investigate } from './analysis.ts';

export async function recalculateTemplate(catalog: Catalog, workspacePath: string, id: string, expectedRevision: number,
  approvedMetricIds: string[] = []): Promise<Project> {
  const project = await catalog.getProject(workspacePath, id);
  if (project.revision !== expectedRevision) throw new AppError('REVISION_CONFLICT', '项目已修改，请重新核对模板。', 409);
  const recipes = project.origin?.recipes;
  if (project.origin?.kind !== 'template' || !recipes?.length) {
    throw new AppError('TEMPLATE_REQUIRED', '项目没有可重算的模板定义。', 422);
  }
  const existing = new Set(project.analyses.flatMap(analysis => analysis.findings.map(finding => finding.id)));
  const linked = new Set(project.views.flatMap(view => view.blocks.map(block => block.findingId)));
  const missing = recipes.filter(item => linked.has(item.findingId) && !existing.has(item.findingId));
  if (!missing.length) return project;
  const local = definition(project);
  const calculated = new Map<string, Analysis>();
  for (const recipe of missing) {
    const { analysisId, findingId, kind, binding, metricId, metricRevision } = recipe;
    if (!local.bindings[binding]) throw new AppError('BINDING_REQUIRED', `请先绑定 ${binding}。`, 422);
    if (kind === 'metric') {
      const metric = local.metrics.find(item => item.id === metricId);
      if (!metric || metric.binding !== binding || metric.revision !== metricRevision) {
        throw new AppError('METRIC_MISSING', `请核对 ${binding} 对应的指标定义与修订。`, 422);
      }
      if (!approvedMetricIds.includes(metric.id)) {
        throw new AppError('METRIC_APPROVAL_REQUIRED', `请核对并确认指标 ${metric.name} 的计算规则。`, 403);
      }
    }
    const prior = calculated.get(analysisId);
    if ((!prior && local.analyses.some(item => item.id === analysisId)) || (prior && prior.kind !== kind)) {
      throw new AppError('ANALYSIS_CONFLICT', `分析 ${analysisId} 的定义冲突。`, 409);
    }
    const parentId = recipe.parentId && calculated.has(recipe.parentId) ? recipe.parentId : undefined;
    const analysis = await investigate(catalog, local, {
      workspacePath, id, expectedRevision, kind, binding, metricId, parentId, policy: 'fixed', question: `用本地数据重算 ${binding}`,
    }, analysisId);
    const finding = analysis.findings[0];
    finding.id = findingId;
    if (prior) {
      prior.findings.push(finding);
    } else {
      calculated.set(analysisId, analysis);
      local.analyses.push(analysis);
    }
  }
  const saved = await catalog.saveProject(workspacePath, { ...local, id, expectedRevision });
  return catalog.getProject(workspacePath, id, saved.revision);
}
