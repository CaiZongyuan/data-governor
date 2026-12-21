import { t } from '@data-governor/ui/locale';
import { type Project, type ProjectSave, type ViewBlock, isChart, projectDefinitionSchema, validateProject } from '@data-governor/protocol/project';
import { fieldName } from '@data-governor/view-sdk';

export function asDraft(project: Project): ProjectSave {
  const { name, description, bindings, views, analyses, metrics, automations } = project;
  return { id: project.id, expectedRevision: project.revision, name, description, bindings, views, analyses, metrics, automations };
}

export function changedAreas(previous: Project, draft: Project) {
  const changes: string[] = [];
  if (previous.name !== draft.name || previous.description !== draft.description) changes.push(t('项目信息'));
  for (const view of draft.views) {
    const before = previous.views.find(item => item.id === view.id);
    if (!before) { changes.push(t('新增页面「{0}」', view.title)); continue; }
    if (before.title !== view.title) changes.push(t('页面「{0}」改名为「{1}」', before.title, view.title));
    for (const [index, block] of view.blocks.entries()) {
      const old = before.blocks.find(item => item.id === block.id);
      if (!old) changes.push(t('新增「{0}」', block.title));
      else if (JSON.stringify(old) !== JSON.stringify(block)) {
        const changed = old.findingId !== block.findingId || old.field !== block.field || JSON.stringify(old.filter) !== JSON.stringify(block.filter);
        changes.push(t('修改「{0}」{1}', block.title, changed ? t('的数据绑定或筛选') : ''));
      } else if (before.blocks[index]?.id !== block.id) changes.push(t('移动「{0}」', block.title));
    }
    for (const block of before.blocks) if (!view.blocks.some(item => item.id === block.id)) changes.push(t('删除「{0}」', block.title));
  }
  for (const old of previous.views) if (!draft.views.some(view => view.id === old.id)) changes.push(t('删除页面「{0}」', old.title));
  return changes;
}

export function checkDraft(project: Project, previous: Project) {
  const issues = {
    结构: [] as string[], 数据: [] as string[], 视觉: [] as string[], 交互: [] as string[], 性能: [] as string[],
  };
  const parsed = projectDefinitionSchema.safeParse({
    name: project.name, description: project.description, bindings: project.bindings, views: project.views,
    analyses: project.analyses, metrics: project.metrics, automations: project.automations,
  });
  if (!parsed.success) for (const issue of parsed.error.issues) issues.结构.push(`${issue.path.join('.')} · ${issue.message}`);
  for (const issue of validateProject(project, previous)) {
    if (issue.includes('锁定')) issues.交互.push(issue);
    else issues.结构.push(issue);
  }
  const fields = ['sales', 'duplicates', 'tests', 'cancelled', 'refunds', 'net'];
  for (const view of project.views) {
    const original = previous.views.find(item => item.id === view.id);
    const involved = new Set([...view.blocks, ...original?.blocks ?? []].map(block => block.findingId));
    for (const analysis of project.analyses) {
      if (analysis.kind !== 'reconciliation') continue;
      for (const finding of analysis.findings) {
        if (!involved.has(finding.id)) continue;
        const cards = view.blocks.filter(block => block.findingId === finding.id && block.type === 'metric');
        if (!cards.length && !original?.blocks.some(block => block.findingId === finding.id && block.type === 'metric')) continue;
        const amounts = fields.map(field => {
          if (!cards.some(card => card.field === field && card.unit === 'cents')) issues.数据.push(t('{0} · 请补齐以分计量的「{1}」指标。', view.title, fieldName(field)));
          const index = finding.result.columns.findIndex(item => item.name === field);
          const value = finding.result.rows[0]?.[index];
          return value == null ? NaN : Number(value);
        });
        const [sales, duplicates, tests, cancelled, refunds, net] = amounts;
        if (!amounts.every(Number.isSafeInteger) || sales - duplicates - tests - cancelled - refunds !== net) {
          issues.数据.push(t('{0} · 四项调整与净额无法按分对齐，请重新运行对账。', view.title));
        }
      }
    }
    for (const block of view.blocks) {
      const location = `${view.title} / ${block.title} (${block.id})`;
      if (['comparison', 'evidence', 'table'].includes(block.type) && block.width < 2) issues.视觉.push(t('{0} · 请将明细宽度调至至少两列。', location));
      if (block.type === 'text' && !block.text?.trim()) issues.视觉.push(t('{0} · 请填写说明。', location));
      if (isChart(block.type) && (!block.field || !block.dimension)) issues.交互.push(t('{0} · 请选择维度和数值列。', location));
      if (block.type === 'extension' && block.extension === 'sandbox-tsx' && !block.text?.trim()) issues.交互.push(t('{0} · 请配置扩展源码。', location));
      if (block.type === 'metric' && !block.field) issues.数据.push(t('{0} · 请选择指标字段。', location));
    }
    if (view.blocks.length > 48) issues.性能.push(t('{0} · 超过 48 个组件，请拆为多页。', view.title));
  }
  return issues;
}

export function repairLayout(block: ViewBlock): ViewBlock {
  if (block.locked || block.width > 1 || !['comparison', 'evidence', 'table'].includes(block.type)) return block;
  return { ...block, width: 2 };
}
