import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AutomationScheduler, type Catalog } from '@data-governor/core';
import { AppError, apiPrefix, datasetRefSchema, queryInputSchema } from '@data-governor/protocol';
import { learningAction } from '@data-governor/protocol/learn';
import { analyzeSchema, blockSchema, createProjectSchema, projectIdentity, projectRoutes, projectSaveSchema, projectWorkspace, validateProject } from '@data-governor/protocol/project';
import { projectExportSchema, projectImportSchema } from '@data-governor/protocol/project-package';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AccessEnv } from './access.ts';
import { analyzeProject, createProject, definition, investigate } from './analysis.ts';
import { recalculateTemplate } from './project-package.ts';
import { readInput, readWorkspace } from './http.ts';
import type { LearningService } from './learning.ts';
import { StudioHost } from './studio-host.ts';
import { installLiveViews } from './live-view.ts';
import { composeView, recordFinding } from './project-composition.ts';
import { loadDemand } from './replenishment.ts';

const id = z.uuid();
const revision = z.number().int().positive();
const reference = projectIdentity.extend({ revision: revision.optional() });
const change = projectIdentity.extend({ expectedRevision: revision });
const save = projectWorkspace.extend({ project: projectSaveSchema });
const edit = z.object({
  id, expectedRevision: revision, instruction: z.string().trim().min(1).max(4000),
  viewId: z.string().optional(), componentId: z.string().optional(),
});
const summaryInput = edit.omit({ instruction: true }).extend({ english: z.boolean().optional(), filters: z.array(blockSchema.shape.filter.unwrap()).max(8) });

export async function summarizeResult(catalog: Catalog, path: string, args: unknown) {
  const { id, expectedRevision, viewId, componentId, filters, english } = summaryInput.parse(args);
  const project = await catalog.getProject(path, id);
  if (project.revision !== expectedRevision) throw new AppError('REVISION_CONFLICT', '项目已更新，请重新选择。', 409);
  const view = project.views.find(view => view.id === viewId);
  const block = componentId ? view?.blocks.find(block => block.id === componentId) : view?.blocks.find(block => block.findingId);
  const analysis = project.analyses.find(item => item.findings.some(finding => finding.id === block?.findingId));
  const finding = analysis?.findings.find(item => item.id === block?.findingId);
  if (!block || !analysis || !finding) throw new AppError('INVALID_SELECTION', '请选择带有分析结果的组件。', 422);
  const { columns, hasMore } = finding.result;
  const names = columns.map(column => column.name);
  let rows = finding.result.rows;
  const constraints = block.filter ? [block.filter, ...filters] : filters;
  for (const { field, value } of constraints) {
    const day = field === 'success_day' && !names.includes(field);
    const index = names.indexOf(day ? 'success_at' : field);
    if (index < 0) throw new AppError('INVALID_SELECTION', `当前结果缺少字段 ${field}。`, 422);
    rows = rows.filter(row => row[index] != null && (day ? String(row[index]).slice(0, 10) === value : String(row[index]) === value));
  }
  const labels = new Map([['store_id', '门店'], ['success_day', '退款日期'], ['order_id', '订单号'], ['cutoff', '截止日'], ['channel', '渠道']]);
  if (english) {
    labels.clear();
    labels.set('success_day', 'Refund date');
    labels.set('store_id', 'Store');
  }
  const scope = filters.map(item => `${labels.get(item.field) ?? item.field} ${item.value}`).join('、');
  const label = `${finding.title} · r${project.revision}${scope ? ` · ${scope}` : ''}`;
  if (!rows.length) return label + (english ? ' · No matching rows.' : ' 没有匹配的记录。');
  const details = analysis.kind === 'details';
  const unit = english ? (details ? 'refunds' : 'rows') : (details ? '笔退款' : '行');
  const partial = english ? ' (loaded rows only)' : '（仅已载入的部分）';
  const facts = [`${rows.length} ${unit}${hasMore ? partial : ''}`];
  const orders = names.indexOf('order_id');
  if (orders >= 0) {
    const count = new Set(rows.map(row => row[orders]).filter(value => value != null)).size;
    facts.push(count + (english ? ' orders' : ' 张订单'));
  }
  const fields = details ? ['amount'] : analysis.kind === 'stores' ? ['refunds', 'net'] : [];
  for (const field of fields) {
    const cents = rows.reduce((sum, row) => sum + Number(row[names.indexOf(field)]), 0);
    if (!Number.isSafeInteger(cents)) continue;
    const amount = (cents / 100).toLocaleString(english ? 'en' : 'zh-CN', { minimumFractionDigits: 2 });
    const net = field === 'net';
    facts.push(english ? (net ? 'Net ¥' : 'Total ¥') + amount : (net ? '净额 ' : '退款 ') + amount + ' 元');
  }
  if (analysis.kind === 'reconciliation' || analysis.kind === 'comparison') return `${label}\n\n${finding.summary}`;
  if (!fields.length && rows.length === 1) {
    facts.push(...names.slice(0, 8).map((name, index) => {
      const value = rows[0][index];
      if (value == null) return `${name} —`;
      const unit = name === block.field ? block.unit ?? finding.metric?.unit : index === names.length - 1 ? finding.metric?.unit : undefined;
      if (unit === 'cents' && Number.isFinite(Number(value))) return `${name} ${(Number(value) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2 })} 元`;
      if (unit === 'percent' && Number.isFinite(Number(value))) return `${name} ${Number(value).toLocaleString('zh-CN', { style: 'percent', maximumFractionDigits: 2 })}`;
      return `${name} ${String(value).slice(0, 120)}`;
    }));
  }
  return `${label}\n\n${english ? facts.join(', ') + '.' : facts.join('，') + '。'}`;
}

function forbidden(): never {
  throw new AppError('FORBIDDEN', '请使用已授权的项目操作。', 403);
}

export async function editProject(catalog: Catalog, path: string, request: z.infer<typeof edit>, signal: AbortSignal) {
  const original = await catalog.getProject(path, request.id);
  if (original.revision !== request.expectedRevision) throw new AppError('REVISION_CONFLICT', '项目已更新，请重新选择。', 409);
  const current = structuredClone(original);
  const view = current.views.find(item => item.id === (request.viewId ?? current.views.at(-1)?.id));
  const block = view?.blocks.find(item => item.id === request.componentId);
  if (!view || (request.componentId && !block)) throw new AppError('NOT_FOUND', '请重新选择组件。', 404);
  if (block?.locked) throw new AppError('COMPONENT_LOCKED', '该组件已锁定。', 409);
  const { instruction } = request;
  if (/按门店|门店分组|group by store/i.test(instruction)) {
    const parent = current.analyses.find(item => item.findings.some(finding => finding.id === block?.findingId));
    const analysis = await investigate(catalog, current, {
      workspacePath: path, id: current.id, expectedRevision: request.expectedRevision,
      kind: 'stores', question: instruction, parentId: parent?.id,
    });
    current.analyses.push(analysis);
    const refunds = block?.field === 'refunds' || parent?.kind === 'details' || /退款/.test(instruction);
    const update = {
      findingId: analysis.findings[0].id, type: 'bar' as const, title: refunds ? '按门店比较退款' : '按门店比较净额',
      dimension: 'store_id', field: refunds ? 'refunds' : 'net', unit: 'cents' as const,
    };
    if (block && !(block.type === 'metric' && parent?.kind === 'reconciliation')) {
      const filter = block.filter && ['store_id', 'channel'].includes(block.filter.field) ? block.filter : undefined;
      view.blocks[view.blocks.indexOf(block)] = { id: block.id, locked: false, width: block.width, filter, ...update };
    } else {
      view.blocks.push({ id: randomUUID(), locked: false, width: 3, ...update });
    }
  } else if (block && /折线|柱状|条形|表格|面积图|环形图|散点图/.test(instruction)) {
    const finding = current.analyses.flatMap(item => item.findings).find(item => item.id === block.findingId);
    if (!finding) throw new AppError('INVALID_INPUT', '请先绑定分析结果。',422);
    const choices = { 折线: 'line', 柱状: 'bar', 条形: 'bar', 面积图: 'area', 环形图: 'donut', 散点图: 'scatter' } as const;
    block.type = Object.entries(choices).find(([label]) => instruction.includes(label))?.[1] ?? 'table';
    block.dimension ??= finding.result.columns[0]?.name;
    block.field ??= finding.result.columns.find(column => /INT|DOUBLE|FLOAT|DECIMAL/.test(column.type))?.name;
  } else if (block && /全宽|放大|缩小|full width/i.test(instruction)) {
    block.width = instruction.includes('缩小') ? 1 : 3;
  } else {
    const title = instruction.match(/(?:改名为|标题改为|重命名为)\s*[“「"]?([^”」"\n]{1,180})/u)?.[1];
    if (!title) throw new AppError('INVALID_INPUT', '请指定组件和改动，例如改成表格、按门店分组或标题改为三月月报。',422);
    (block ?? view).title = title;
  }
  const issues = validateProject(current, original);
  if (issues.length) throw new AppError('INVALID_PROJECT', issues.join('\n'), 422);
  signal.throwIfAborted();
  const saved = await catalog.saveProject(path, { ...definition(current), id: current.id, expectedRevision: request.expectedRevision });
  return { id: saved.id, projectId: saved.id, revision: saved.revision, viewId: view.id };
}

export function installProjects(app: Hono<AccessEnv>, catalog: Catalog, directory: string, learning: LearningService) {
  installLiveViews(app, catalog);
  const scheduler = new AutomationScheduler(directory, catalog, async (path, project, task, triggerId) => {
    const metric = task.metricId && project.metrics.find(item => item.id === task.metricId && item.binding === task.binding);
    if (task.metricId && (!metric || metric.revision !== task.metricRevision)) {
      throw new AppError('METRIC_REVISION_CONFLICT', '请重新确认自动化使用的指标修订。', 409);
    }
    return investigate(catalog, project, {
      workspacePath: path, id: project.id, expectedRevision: project.revision, question: task.question,
      binding: task.binding, metricId: task.metricId, kind: metric ? 'metric' : 'profile', policy: 'fixed',
    }, triggerId);
  });
  scheduler.start();
  async function publish(path: string, projectId: string, expected: number) {
    const project = await catalog.publishProject(path, projectId, expected);
    await scheduler.activate(path, projectId);
    return project;
  }

  const host = new StudioHost(join(directory,'studio'), {
    authorizeWorkspace: async path => (await catalog.getWorkspace(path)).path,
    async analyze(input,signal) {
      const {workspacePath,projectId,question,kind} = input;
      signal.throwIfAborted();
      let project = projectId ? await catalog.getProject(workspacePath,projectId) : (await catalog.listProjects(workspacePath))[0];
      if (!project) {
        const lesson = await learning.state(workspacePath, true);
        if (!lesson?.datasets.orders || !lesson.datasets.refunds) throw new AppError('PROJECT_REQUIRED', '请先创建项目并选择数据。', 422);
        project = await createProject(catalog, { workspacePath, name: '北辰零售 · 经营调查', template: 'northstar', bindings: lesson.datasets });
      }
      const selection = input.selection;
      const page = project.views.find(view => view.id === selection?.viewId);
      const selected = page?.blocks.find(block => block.id === selection?.componentId);
      const parent = project.analyses.find(item => item.findings.some(finding => finding.id === selected?.findingId));
      if ((selection?.projectId && selection.projectId !== project.id) || (selection?.viewId && !page) ||
          (selection?.componentId && !selected) || (selection?.findingId && selection.findingId !== selected?.findingId) ||
          (selection?.analysisId && selection.analysisId !== parent?.id)) {
        throw new AppError('INVALID_SELECTION', '选区已变化，请重新选择。', 409);
      }
      const parentId = parent?.id;
      const metricId = parent?.findings.find(item => item.id === selected?.findingId)?.metric?.id;
      const analysisKind = project.bindings.orders && project.bindings.refunds ? kind : project.metrics.length ? 'metric' : 'profile';
      signal.throwIfAborted();
      const updated = await analyzeProject(catalog, {workspacePath,id:project.id, parentId, question,kind:analysisKind,
        metricId:metricId ?? project.metrics[0]?.id, expectedRevision: input.revision ?? project.revision});
      const analysis = updated.analyses.at(-1)!;
      return {text:analysis.findings[0].summary,data:{id:updated.id,projectId:updated.id, revision:updated.revision,analysisId:analysis.id,viewId:updated.views.at(-1)?.id}};
    },
    async callTool(path,name,args,signal) {
      signal.throwIfAborted();
      const workspacePath = (await catalog.getWorkspace(path)).path;
      switch (name) {
        case 'record_finding': return recordFinding(catalog, workspacePath, args, signal);
        case 'compose_view': return composeView(catalog, workspacePath, args, signal);
        case 'summarize_result': return summarizeResult(catalog, workspacePath, args);
        case 'project_check': {
          const project = await catalog.getProject(workspacePath, id.parse(args.id));
          const issues = await catalog.validateProject(workspacePath, { ...definition(project), id: project.id, expectedRevision: project.revision });
          return `${project.name} · r${project.revision}\n\n${issues.length ? issues.slice(0, 12).join('\n') : '项目结构、字段绑定与内置分析预检通过。'}`;
        }
        case 'automation_history': {
          const runs = await scheduler.history(workspacePath, id.parse(args.id));
          return runs.slice(0, 10).map(run => `- ${run.scheduledAt} · r${run.revision} · ${run.status} ${run.alert ?? run.result ?? ''}`).join('\n') || '项目还没有自动化执行记录。';
        }
        case 'project_get': return catalog.getProject(workspacePath,id.parse(args.id));
        case 'project_edit': return editProject(catalog, workspacePath, edit.parse(args), signal);
        case 'project_publish': {
          const project = await publish(workspacePath, id.parse(args.id), revision.parse(args.expectedRevision));
          return { id: project.id, revision: project.revision };
        }
        case 'catalog_list': {
          const { datasets } = await catalog.listContents(workspacePath);
          return { datasets: datasets.map(({ name, id, datasetId, version, createdAt }) => ({ name, versionId: id, datasetId, version, createdAt })) };
        }
        case 'dataset_inspect': {
          const ref = datasetRefSchema.parse(args);
          return catalog.profileDataset(workspacePath,ref.datasetId,ref.versionId);
        }
        case 'query_sql': return catalog.queryDataset(queryInputSchema.parse({...args,workspacePath}));
        case 'learn_status': return learning.state(workspacePath,true);
        case 'learn_practice':
        case 'learn_feedback': return learning.act(learningAction.parse({...args,workspacePath, action:name==='learn_practice'?'practice':'feedback'}),true);
        default: return forbidden();
      }
    },
  });

  app.all('/api/assistant/*', c => {
    const session = c.get('studioSession');
    if (!session) forbidden();
    return host.fetch(c.req.raw, session);
  });
  app.use(`${apiPrefix}/projects/*`,bodyLimit({maxSize:8*1024*1024}));
  app.post(projectRoutes.list, async c => c.json(await catalog.listProjects((await readWorkspace(c,projectWorkspace)).workspacePath)));
  app.post(projectRoutes.metrics, async c => c.json(await catalog.listWorkspaceMetrics((await readWorkspace(c,projectWorkspace)).workspacePath)));
  app.post(projectRoutes.create, async c => c.json(await createProject(catalog, await readWorkspace(c,createProjectSchema)),201));
  app.post(projectRoutes.get, async c => {
    const input = await readWorkspace(c,reference);
    return c.json(await catalog.getProject(input.workspacePath,input.id,input.revision));
  });
  app.post(projectRoutes.embed, async c => {
    const input = await readWorkspace(c,reference);
    const head = await catalog.getProject(input.workspacePath,input.id);
    const selected = input.revision ?? head.appliedRevision;
    if (!selected) forbidden();
    const project = await catalog.getProject(input.workspacePath,input.id,selected);
    if (project.appliedRevision !== selected) forbidden();
    return c.json(project);
  });
  app.post(projectRoutes.history, async c => {
    const {workspacePath,id} = await readWorkspace(c,projectIdentity);
    return c.json(await catalog.projectHistory(workspacePath,id));
  });
  app.post(projectRoutes.validate, async c => {
    const {workspacePath,project} = await readWorkspace(c,save);
    return c.json({ issues: await catalog.validateProject(workspacePath, project) });
  });
  app.post(projectRoutes.save, async c => {
    const {workspacePath,project} = await readWorkspace(c,save);
    if (c.get('agentGrant') && (!project.id || !project.expectedRevision)) forbidden();
    return c.json(await catalog.saveProject(workspacePath, project),201);
  });
  app.post(projectRoutes.publish, async c => {
    const input = await readWorkspace(c,change);
    return c.json(await publish(input.workspacePath,input.id,input.expectedRevision));
  });
  app.post(projectRoutes.register, async c => {
    const input = await readWorkspace(c,change);
    return c.json(await catalog.registerProjectFiles(input.workspacePath,input.id,input.expectedRevision));
  });
  app.post(projectRoutes.restore, async c => {
    const input = await readWorkspace(c,change.extend({revision}));
    return c.json(await catalog.restoreProject(input.workspacePath,input.id,input.revision,input.expectedRevision));
  });
  app.post(projectRoutes.analyze, async c => c.json(await analyzeProject(catalog, await readWorkspace(c,analyzeSchema))));
  app.post(projectRoutes.demand, async c => {
    const input = await readWorkspace(c, change);
    return c.json(await loadDemand(catalog, input.workspacePath, input.id, input.expectedRevision));
  });
  app.post(projectRoutes.export, async c => {
    const {workspacePath,...input} = await readWorkspace(c,projectWorkspace.extend(projectExportSchema.shape));
    return c.json(await catalog.exportProject(workspacePath,input));
  });
  app.post(projectRoutes.import, async c => {
    const {workspacePath,...input} = await readWorkspace(c,projectWorkspace.extend(projectImportSchema.shape));
    return c.json(await catalog.importProject(workspacePath,input));
  });
  app.post(projectRoutes.recalculate, async c => {
    const input = await readWorkspace(c, change.extend({ approvedMetricIds: z.array(z.string()).max(256).optional() }));
    return c.json(await recalculateTemplate(catalog, input.workspacePath, input.id, input.expectedRevision, input.approvedMetricIds));
  });
  app.post(projectRoutes.historyRuns, async c => {
    const input = await readWorkspace(c,projectIdentity);
    return c.json(await scheduler.history(input.workspacePath,input.id));
  });
  app.post(projectRoutes.run, async c => {
    const input = await readWorkspace(c,projectIdentity.extend({automationId:z.string().min(1),idempotencyKey:z.string().max(180).optional()}));
    return c.json(await scheduler.runNow(input.workspacePath,input.id,input.automationId,input.idempotencyKey));
  });
  app.post(projectRoutes.compile, async c => {
    const { source } = await readInput(c,z.strictObject({source:z.string().min(1).max(5000)}));
    const { compileProjectView } = await import('./project-compile.ts');
    return c.json(await compileProjectView(source));
  });
  return async () => {
    await Promise.all([host.close(),scheduler.close()]);
  };
}
