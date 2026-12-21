import { randomUUID } from 'node:crypto';
import {
  createAssistantMessageEventStream, createModels, createProvider,
  type AssistantMessage, type Message, type ProviderStreams, type TextContent, type ToolCall,
} from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { ModelRef } from '@earendil-works/pi-durable';
import type { ModelOption } from './types.ts';

export const localModel = 'studio/northstar';

export function textOf(content: Message['content']) {
  if (typeof content === 'string') return content;
  return content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
}

function offlineResponse(messages: Message[]): ToolCall | TextContent {
  const last = messages.findLast(message => message.role !== 'system');
  const call = (name: string, args: Record<string, string | boolean | number> = {}): ToolCall => ({
    type: 'toolCall', id: randomUUID(), name, arguments: args,
  });
  const first = messages.findLast(message => message.role === 'user')?.content ?? '';
  const question = typeof first === 'string' ? first : first[0]?.type === 'text' ? first[0].text : '';
  const store = question.match(/(?:筛选|只看|切到|查看)\s*门店\s*(\d+)/) ?? question.match(/(?:summarize|show|filter) store (\d+)\b/i);
  const date = question.match(/(?:筛选|只看|查看)\s*(?:4|四)\s*月\s*([1-7])\s*[日号]/) ?? question.match(/(?:summarize|show|filter) April ([1-7])\b/i);
  const filter = store ? { field: 'store_id', value: store[1] } : date ? { field: 'success_day', value: `2026-04-0${date[1]}` } : undefined;
  if (last?.role === 'toolResult') {
    if (!last.isError && last.toolName === 'ui_filter' && filter && /汇总|合计|多少|summarize/i.test(question)) return call('summarize_result', filter);
    const output = textOf(last.content);
    return { type: 'text', text: last.isError ? `执行失败。${output}` : output };
  }
  const lab = Array.isArray(first) && first.some(block => block.type === 'text' && block.text.startsWith('\n<studio-page>') && block.text.includes('"viewId":"restock-lab"'));
  if (lab && /补货|模型|预算|需求|试算|方案|预测|order quantity|budget|demand|forecast/i.test(question)) {
    const numbers = question.replaceAll(',', '');
    const budget = numbers.match(/预算\D{0,6}(\d+)\s*(万)?/) ?? numbers.match(/budget\D{0,8}(\d+)/i);
    const demand = numbers.match(/需求\s*(上升|增加|提高|增长|下降|下滑|减少|降低|[+-])?\s*(\d+)\s*[%％]/) ?? numbers.match(/demand (rises|falls) by (\d+)%/i);
    const quantity = numbers.match(/补货\D{0,5}(\d+)\s*件/);
    const args: Record<string, number> = {};
    if (budget) args.budget = Number(budget[1]) * (budget[2] ? 10000 : 1);
    if (demand) args.uplift = Number(demand[2]) * (/下降|下滑|减少|降低|falls|-/i.test(demand[1]) ? -1 : 1);
    if (quantity) args.quantity = Number(quantity[1]);
    return call('ui_restock', args);
  }
  if (/当前页面|有哪些图表|有哪些组件|read current page/i.test(question)) return call('ui_read_view');
  if (/清除筛选|取消筛选|重置筛选|清除联动|clear filters/i.test(question)) return call('ui_filter', { clear: true });
  if (filter) return call('ui_filter', filter);
  if (/汇总选中|汇总当前|汇总筛选/.test(question)) return call('summarize_result');
  if (/打开计算依据|展开.*(?:依据|证据|SQL)|show calculation details/i.test(question)) return call('ui_evidence');
  const target = question.match(/^(?:打开页面|切换到|回到)\s*[「“]?([^」”]+?)[」”]?[。！!]*$/);
  if (target) return call('ui_open_view', { targetView: target[1] });
  if (/复核项目|检查项目|检查发布|verify project/i.test(question)) return call('project_check');
  if (/自动化记录|自动化历史|自动化执行|show automation history/i.test(question)) return call('automation_history');
  if (/^(?:请|帮我|请帮我|现在|立即|确认|直接)*发布(?:当前|这个|此)?(?:项目|页面|修订|版本)?[。！!\s]*$|^(?:please )?publish(?: this| the| current)?(?: project)?[.!\s]*$/i.test(question)) {
    return call('project_publish');
  }
  if (/如何发布|怎么发布|发布.*[?？]|how to publish/i.test(question)) {
    return { type: 'text', text: '在项目页面点击「检查并应用」核对修订。也可以发送「发布当前项目」，核对操作参数后确认。' };
  }
  const selected = Array.isArray(first) && first.some(block => block.type === 'text' &&
    block.text.startsWith('\n<studio-context>') && block.text.includes('"componentId":'));
  if (selected && /按门店|门店分组|group by store/i.test(question)) return call('project_edit');
  if (/改成|改为|修改|调整.*布局|全宽|缩小|放大|改版|重生成|换成|替换|edit view|make this component full width/i.test(question)) return call('project_edit');
  if (/查看选中结果的计算依据|查看项目的分析结果|show project results|show how the selected result was calculated/i.test(question)) return call('project_read');
  if (/准备.*草稿|代做|learn_practice|帮我.*练习/i.test(question)) return call('learn_practice');
  if (/learn_feedback|章节反馈|点评.*练习/i.test(question)) return call('learn_feedback');
  if (/本章|第\s*\d+\s*章|本课|学习进度|练习|课程|learn_status|northstar chapter/i.test(question)) return call('learn_status');
  if (/目录|数据集|有哪些数据|catalog_list|workspace catalog/i.test(question)) return call('catalog_list');
  if (/门店|分组|stores?/i.test(question)) return call('investigate', { kind: 'stores' });
  if (/明细|订单|证据|逐笔|details?|corresponding refunds/i.test(question)) return call('investigate', { kind: 'details' });
  if (/月底|月末|31\s*(日|号)|截止|截至|口径|对比|比较|差异|march 31|end of march|cutoff/i.test(question)) {
    return call('investigate', { kind: 'comparison' });
  }
  if (/销售|财务|退款|对账|净额|差额|三月|3月|北辰|northstar|reconcil|refund|sales|finance/i.test(question)) {
    return call('investigate', { kind: 'reconciliation' });
  }
  if (!/[一-龥]/.test(question)) return { type: 'text', text: 'Try reconciling March sales, comparing refund cutoffs or grouping by store. Choose a configured model for other questions.' };
  return { type: 'text', text: '本地流程可以核对北辰三月销售、比较退款截止日、按门店分组或查看练习。其他问题请在会话中选择已配置的模型。' };
}

const localStream: ProviderStreams['stream'] = (model, context) => {
  const stream = createAssistantMessageEventStream();
  const content = offlineResponse(context.messages);
  const reason = content.type === 'toolCall' ? 'toolUse' : 'stop';
  const message: AssistantMessage = {
    role: 'assistant', content: [content], provider: model.provider, model: model.id, api: model.api,
    timestamp: Date.now(), stopReason: reason,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: 'start', partial: { ...message, content: [] } });
  stream.push({ type: 'done', reason, message });
  return stream;
};

export function modelCatalog() {
  const models = createModels();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  models.setProvider(createProvider({
    id: 'studio', name: 'Studio', auth: { apiKey: { name: '本地流程', resolve: async () => ({ auth: {} }) } },
    models: [{ id: 'northstar', name: '北辰 · 本地流程', api: 'studio', provider: 'studio', baseUrl: '',
      reasoning: false, input: ['text'], cost, contextWindow: 128000, maxTokens: 8192 }],
    api: { stream: localStream, streamSimple: localStream },
  }));
  if (process.env.OPENAI_API_KEY) models.setProvider(openaiProvider());
  if (process.env.ANTHROPIC_API_KEY) models.setProvider(anthropicProvider());
  const { DG_MODEL_BASE_URL: baseUrl, DG_MODEL_ID: id, DG_MODEL_API_KEY: apiKey } = process.env;
  if (baseUrl && id) {
    models.setProvider(createProvider({
      id: 'custom', name: 'OpenAI Compatible', baseUrl,
      auth: { apiKey: { name: 'OpenAI Compatible', resolve: async () => ({ auth: { apiKey: apiKey || 'unused' } }) } },
      models: [{ id, name: id, provider: 'custom', baseUrl, api: 'openai-completions',
        reasoning: false, input: ['text'], cost, contextWindow: 32768, maxTokens: 4096 }],
      api: openAICompletionsApi(),
    }));
  }
  const choices: ModelOption[] = [];
  const refs = new Map<string, ModelRef>();
  for (const model of models.getModels()) {
    const id = `${model.provider}/${model.id}`;
    choices.push({ id, name: model.name, images: model.input.includes('image') });
    refs.set(id, { provider: model.provider, modelId: model.id });
  }
  return { models, choices, refs };
}
