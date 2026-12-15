import { randomUUID } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import { defineSignal, defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { bool, int, obj, opt, str } from '@earendil-works/pi-schema';
import { z } from 'zod';

const label = z.string().trim().min(1).max(180);
export const pageContext = z.strictObject({
  clientId: z.uuid(), projectId: label, revision: z.number().int().positive(),
  viewId: label, title: label,
});
const operation = z.enum(['ui_read_view', 'ui_open_view', 'ui_filter', 'ui_evidence', 'ui_restock']);
export const pageCommand = pageContext.extend({
  requestId: z.uuid(), expiresAt: z.number().int().positive(), operation,
  targetView: label.optional(), component: label.optional(),
  field: label.optional(), value: z.string().max(500).optional(), clear: z.boolean().optional(),
  budget: z.number().int().min(0).max(1000000).optional(), uplift: z.number().int().min(-100).max(200).optional(),
  quantity: z.number().int().min(0).max(100000000).optional(),
});
export type PageCommand = z.infer<typeof pageCommand>;
export type PageContext = z.infer<typeof pageContext>;
export const pageReply = z.strictObject({
  taskId: z.number().int().positive(), clientId: z.uuid(), requestId: z.uuid(),
  ok: z.boolean(), message: z.string().min(1).max(16000),
});
export const pageSignal = defineSignal({ name: 'studio.page', version: 1, schema: obj({ ok: bool(), message: str() }) });

type Input = { page?: PageContext };
type Target = Pick<PageCommand, 'targetView' | 'component' | 'field' | 'value' | 'clear' | 'budget' | 'uplift' | 'quantity'>;
const target = {
  targetView: opt(str({ description: '当前项目内的页面标题或 ID，省略表示当前页', maxLength: 180 })),
  component: opt(str({ description: '组件标题或 ID，省略时优先使用选中项', maxLength: 180 })),
};

export function pageTools(projectId: string, input: (api: ToolExecutionApi, context: Context) => Promise<Input>) {
  async function run(name: PageCommand['operation'], args: Target, api: ToolExecutionApi, context: Context) {
    const reply = await api.readSignal(pageSignal, 'render', context);
    if (reply?.kind === 'expired') throw new Error('页面未及时响应，请回到项目再试。');
    if (reply?.kind === 'value') {
      return { output: [{ type: 'text' as const, text: reply.value.message }], isError: !reply.value.ok };
    }
    const { page } = await input(api, context);
    if (!page || page.projectId !== projectId) throw new Error('请在当前项目的页面中发起操作。');
    if (name === 'ui_restock' && page.viewId !== 'restock-lab') throw new Error('请先打开决策实验室。');
    if (name === 'ui_filter' && !args.clear && (!args.field || args.value === undefined)) throw new Error('请选择筛选字段和值。');
    const requestId = await api.memo('page.command', randomUUID(), context);
    const command = pageCommand.parse({ ...page, ...args, operation: name, requestId, expiresAt: api.now() + 30000 });
    await api.details({ command }, context);
    return { kind: 'sleep' as const, until: command.expiresAt, signals: [pageSignal.key('render')], checkpoint: { requestId } };
  }
  return [
    defineTool({ name: 'ui_restock', description: '在决策实验室读取拟合、验证误差、需求区间和成本，按用户给定的预算（元）、需求变化（百分数）或补货量（件）模拟并重新优化。仅调整当前试算。',
      parameters: obj({ budget: opt(int({ minimum: 0, maximum: 1000000 })), uplift: opt(int({ minimum: -100, maximum: 200 })),
        quantity: opt(int({ minimum: 0, maximum: 100000000 })) }), replay: 'safe',
      execute: (args, api, context) => run('ui_restock', args, api, context) }),
    defineTool({ name: 'ui_read_view', description: '读取用户当前页面、选区、筛选、可用组件和其他页面。只返回结构和列名。',
      parameters: obj({}), replay: 'safe', execute: (args, api, context) => run('ui_read_view', args, api, context) }),
    defineTool({ name: 'ui_open_view', description: '在工作台打开项目内指定页面，并定位到指定组件。',
      parameters: obj(target), replay: 'safe', execute: (args, api, context) => run('ui_open_view', args, api, context) }),
    defineTool({ name: 'ui_filter', description: '按字段精确筛选图表与关联结果，或 clear 清除临时筛选。门店字段 store_id，退款日 success_day。',
      parameters: obj({ ...target, field: opt(str({ maxLength: 180 })), value: opt(str({ maxLength: 500 })), clear: opt(bool()) }),
      replay: 'safe', execute: (args, api, context) => run('ui_filter', args, api, context) }),
    defineTool({ name: 'ui_evidence', description: '定位当前或指定结果的计算依据，展开可复核的查询语句。',
      parameters: obj(target), replay: 'safe', execute: (args, api, context) => run('ui_evidence', args, api, context) }),
  ];
}
