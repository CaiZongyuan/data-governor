import { locale, t } from '@data-governor/ui/locale';
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { projectRoutes, type Project, type ViewBlock } from '@data-governor/protocol/project';
import { observableDemand, planRestock, trainDemand, type DemandDay, type DemandModel, type RestockSettings } from '@data-governor/protocol/replenishment';
import { request } from '@/api';
import { ResourceLink, type Destination } from '@/navigation';
import { asDraft } from '@/projects/checks';
import type { PageController } from '@/assistant/pageBridge';
import { Busy, ErrorNotice, PageHeading } from '@/components/studio-ui';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { DemandChart, LossChart, StockChart } from './Charts';
import { RiskGrid } from './RiskGrid';
import './lab.css';

interface Props {
  workspacePath: string;
  project?: Project;
  projects: Project[];
  controller: PageController;
  savedId?: string;
  remember(project: Project): void;
  navigate(destination: Destination): void;
}

type Daily = DemandDay & { store: number; product: number };
type Scenario = Pick<NonNullable<ViewBlock['restock']>, 'store' | 'product' | 'model' | 'settings'>;
type Plan = ReturnType<typeof planRestock>;
const stores = ['', t('中央店'), t('海港店'), t('市集店'), t('线上店')];
const products = ['', t('郁金香'), t('茶叶'), t('大米'), t('燕麦'), t('牛奶'), t('咖啡'), t('可可'), t('蜂蜜')];
const number = (value: number) => value.toLocaleString(locale, { maximumFractionDigits: 1 });
const yuan = (value: number) => `¥${value.toLocaleString(locale, { maximumFractionDigits: 2 })}`;
const percent = (value: number) => `${number(value * 100)}%`;
const defaults: Scenario = {
  store: 1, product: 2, model: 'auto',
  settings: { budget: 20000, quantity: 1800, unitCost: 10, uplift: 0, shortageCost: 8, surplusCost: 2 },
};

function explain(scenario: Scenario, model: DemandModel, plan: Plan) {
  const { store, product, settings } = scenario;
  const selected = model.models.find(item => item.id === model.selected)!;
  const best = plan.recommended;
  const difference = model.stock + best.quantity - plan.demand;
  const margin = difference >= 0 ? t('多备 {0} 件', number(difference)) : t('少备 {0} 件', number(-difference));
  return [
    t('{0} · {1}，4 月 1 日至 7 日建议补货 {2} 件，采购 {3}。', stores[store], products[product], number(best.quantity), yuan(best.spend)),
    t('{0}在留出期日均误差 {1} 件。需求变化 {2}%，预测销量 {3} 件，期初库存 {4} 件，相比按预测量备货{5}。', selected.name, number(selected.mae), settings.uplift, number(plan.demand), number(model.stock), margin),
    t('预算 {0}，进价 {1}/件。每少一件损失 {2}，每积压一件损失 {3}。', yuan(settings.budget), yuan(settings.unitCost), yuan(settings.shortageCost), yuan(settings.surplusCost)),
    t('在 {0} 个情景中，推荐量的平均损失为 {1}，缺货情景占 {2}。相比手动补货 {3} 件，平均损失降低 {4}。', model.scenarios.length, yuan(best.loss), percent(best.risk), number(plan.manual.quantity), yuan(plan.manual.loss - best.loss)),
  ].join('\n\n');
}

export default function DecisionLab(props: Props) {
  const { project, workspacePath, savedId, navigate, remember } = props;
  const [error, setError] = useState<unknown>();
  const [creating, setCreating] = useState(false);
  const [source, setSource] = useState<{ rows: Daily[]; key: string }>();
  const key = `${project?.id}:${project?.bindings.items?.versionId}:${project?.bindings.inventory?.versionId}`;
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!project) return;
    let active = true;
    setError(undefined);
    request<{ rows: Daily[] }>(projectRoutes.demand, { workspacePath, id: project.id, expectedRevision: project.revision }).then(
      result => { if (active) setSource({ rows: result.rows, key }); }, cause => { if (active) setError(cause); });
    return () => { active = false; };
  }, [workspacePath, project?.id, project?.revision, reload, key]);
  async function create() {
    setCreating(true);
    setError(undefined);
    try {
      const result = await request<Project>(projectRoutes.create, { workspacePath, template: 'northstar', name: t('北辰零售 · 补货决策') });
      remember(result);
      navigate({ view: 'lab', resourceId: result.id });
    } catch (cause) { setError(cause); } finally { setCreating(false); }
  }
  if (!project) return <>
    <PageHeading title={t('决策实验室')} />
    <section className="lab-entry"><div><h2>{t('北辰零售 · 未来七天的补货计划')}</h2>
      <p>{t('在当前工作区创建模拟订单与库存，训练三个需求模型，比较不同预算下的补货方案。')}</p></div>
      <Button disabled={creating} onClick={create}>{creating ? t('准备样本中…') : t('创建并模拟补货')}</Button></section>
    <ErrorNotice error={error} />
  </>;
  if (error) return <ErrorNotice error={error} action={<Button onClick={() => setReload(value => value + 1)}>{t('重新加载')}</Button>} />;
  if (source?.key !== key) return <Busy>{t('正在核对销量和库存版本…')}</Busy>;
  const saved = project.views.flatMap(view => view.blocks).find(item => item.id === savedId)?.restock;
  if (savedId && (!saved || saved.items.versionId !== project.bindings.items.versionId || saved.inventory.versionId !== project.bindings.inventory.versionId)) {
    return <ErrorNotice error={new Error(t('当前输入版本与保存的方案不符，请从项目修订历史核对原方案。'))}
      action={<Button onClick={() => navigate({ view: 'lab', resourceId: project.id })}>{t('用当前数据重新模拟')}</Button>} />;
  }
  return <Experiment {...props} key={`${project.id}:${savedId ?? ''}:${project.bindings.items.versionId}:${project.bindings.inventory.versionId}`}
    project={project} rows={source.rows} initial={saved ?? defaults} />;
}

function Experiment({ project, projects, initial, rows, workspacePath, controller, navigate, remember, savedId }:
  Props & { project: Project; rows: Daily[]; initial: Scenario }) {
  const [scenario, setScenario] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [panel, setPanel] = useState<'forecast' | 'training' | 'data'>('forecast');
  const [run, setRun] = useState(1);
  const { store, product, settings } = scenario;
  const days = useMemo(() => rows.filter(day => day.store === store && day.product === product), [rows, store, product]);
  const training = useMemo(() => {
    try { return { model: trainDemand(days, scenario.model) }; }
    catch (cause) { return { error: cause }; }
  }, [days, scenario.model, run]);
  const model = training.model;
  const simulation = useMemo(() => {
    try { return { plan: model && planRestock(model, settings) }; }
    catch (cause) { return { error: cause }; }
  }, [model, settings]);
  const plan = simulation.plan;
  const saved = project.views.flatMap(view => view.blocks.filter(block => block.restock));
  const eligible = projects.filter(item => item.bindings.items && item.bindings.inventory && item.origin?.kind !== 'snapshot');
  function update(change: Partial<RestockSettings>) {
    setScenario(previous => ({ ...previous, settings: { ...previous.settings, ...change } }));
  }
  useLayoutEffect(() => {
    controller.current = async command => {
      if (command.projectId !== project.id || command.revision !== project.revision || command.viewId !== 'restock-lab' || saving) {
        return { ok: false, message: t('补货项目已经变化，请核对当前项目。') };
      }
      if (!model || !plan) return { ok: false, message: t('当前样本无法训练，请先检查数据。') };
      if (command.operation === 'ui_read_view') return { ok: true, message: explain(scenario, model, plan) };
      if (command.operation !== 'ui_restock') return { ok: false, message: t('在决策实验室请使用补货模拟工具。') };
      const next = { ...settings, budget: command.budget ?? settings.budget, uplift: command.uplift ?? settings.uplift,
        quantity: command.quantity ?? settings.quantity };
      const projection = planRestock(model, next);
      update(next);
      setPanel('forecast');
      return { ok: true, message: explain({ ...scenario, settings: next }, model, projection) };
    };
    return () => { controller.current = null; };
  }, [controller, model, plan, scenario, project, settings, saving]);
  async function save() {
    if (!model || !plan || saving) return;
    setSaving(true);
    setError(undefined);
    const title = t('{0} · {1}补货 {2}', stores[store], products[product], saved.length + 1);
    const block: ViewBlock = {
      id: crypto.randomUUID(), type: 'text', title, text: explain(scenario, model, plan), width: 3, locked: true,
      restock: { ...scenario, version: 1, items: project.bindings.items, inventory: project.bindings.inventory },
    };
    const draft = asDraft(project);
    draft.views = [...draft.views, { id: crypto.randomUUID(), title, version: 1, blocks: [block] }];
    try {
      const result = await request<Project>(projectRoutes.save, { workspacePath, project: draft });
      remember(result);
      navigate({ view: 'lab', resourceId: result.id, versionId: block.id });
    } catch (cause) { setError(cause); } finally { setSaving(false); }
  }
  const candidate = model?.models.find(item => item.id === model.selected);
  const chosen = plan?.recommended;
  return <div className="decision-lab">
    <div className="lab-heading">
      <div><h1>{t('补货计划')} <span>{t('4 月 1 日 — 7 日 · 北辰模拟数据')}</span></h1></div>
      <div className="actions">
        <ResourceLink className="text-link" to={{ view: 'projects', resourceId: project.id, versionId: project.views.find(view => view.blocks.some(block => block.id === savedId))?.id }}>{t('查看项目 r')}{project.revision}</ResourceLink>
        <Button disabled={!plan || saving} onClick={save}>{saving ? t('保存中…') : t('保存方案到项目')}</Button>
      </div>
    </div>
    <ErrorNotice error={error} />
    <div className="lab-filters">
      {eligible.length > 1 && <select aria-label={t('项目')} value={project.id} onChange={e => navigate({ view: 'lab', resourceId: e.target.value })}>
        {eligible.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
      <select aria-label={t('门店')} value={store} onChange={e => setScenario({ ...scenario, store: Number(e.target.value) })}>
        {stores.map((name, i) => name && <option key={i} value={i}>{name}</option>)}
      </select>
      <select aria-label={t('商品')} value={product} onChange={e => setScenario({ ...scenario, product: Number(e.target.value) })}>
        {products.map((name, i) => name && <option key={i} value={i}>{name}</option>)}
      </select>
      {saved.length > 0 && <select aria-label={t('重开已存方案')} value={savedId ?? ''} onChange={e => navigate({ view: 'lab', resourceId: project.id, versionId: e.target.value || undefined })}>
        <option value="">{t('已存方案 ·')} {saved.length}</option>{saved.map(block => <option key={block.id} value={block.id}>{block.title}</option>)}
      </select>}
      <div className="lab-switch">{(['forecast', 'training', 'data'] as const).map((id, i) => <button key={id} aria-pressed={panel === id} onClick={() => setPanel(id)}>{[t('需求预测'), t('训练与验证'), t('数据质量')][i]}</button>)}</div>
    </div>
    {training.error ? <ErrorNotice error={training.error} /> : null}
    {simulation.error ? <ErrorNotice error={simulation.error} action={<Button onClick={() => setScenario(defaults)}>{t('恢复默认参数')}</Button>} /> : null}
    {panel === 'data' || !model ? <Quality days={days} project={project} /> : null}
    {model && plan && chosen && candidate && <>
      <div className="lab-board">
        <section className="lab-main">
          <div className="lab-result" aria-live="polite">
            <div><span>{t('建议补货 · 件')}</span><b>{number(chosen.quantity)}</b><small>{t('采购')} {yuan(chosen.spend)}</small></div>
            <div><span>{t('七天预测 · 件')}</span><b>{number(plan.demand)}</b><small>{t('现有')} {number(model.stock)} {t('件')}</small></div>
            <div><span>{t('缺货情景占比')}</span><b data-high={chosen.risk >= .5}>{percent(chosen.risk)}</b><small>{Math.round(chosen.risk * model.scenarios.length)} / {model.scenarios.length} {t('个情景缺货')}</small></div>
            <div><span>{t('平均损失减少')}</span><b>{yuan(plan.manual.loss - chosen.loss)}</b><small>{t('与手调方案比较')}</small></div>
          </div>
          {chosen.quantity === plan.maxQuantity && chosen.risk > 0 && <div className="lab-limit" role="status">
            <strong>{t('预算已到上限')}</strong>　{model.stock + chosen.quantity < plan.demand
              ? t('按中心预测仍缺 {0} 件，补齐需另加 {1}。', number(plan.demand - model.stock - chosen.quantity), yuan((plan.demand - model.stock) * settings.unitCost - settings.budget))
              : t('库存可覆盖中心预测，部分需求较高的情景仍有缺货。')}
          </div>}
          {panel === 'training' && <section className="lab-panel lab-models">
            <div className="lab-head"><h2>{t('模型回测')}</h2><Button variant="outline" size="sm" onClick={() => setRun(value => value + 1)}><Icon name="rotate-ccw" />{t('重新训练')}</Button></div>
            <p>{t('第')} {run} {t('轮 · 3 月 1–24 日训练，25–31 日留出验证。自动选择日均绝对误差最小的模型。')}</p>
            <div className="lab-scroll"><table><thead><tr><th>{t('模型')}</th><th>{t('留出期日均误差')}</th><th>{t('加权误差率')}</th><th>{t('训练参数')}</th></tr></thead>
              <tbody>{model.models.map(item => <tr key={item.id} data-active={item.id === model.selected}>
                <td><button className="text-link" onClick={() => setScenario({ ...scenario, model: item.id })}>{item.name}</button>{item.id === model.best && ` ${t('· 最优')}`}</td>
                <td>{number(item.mae)} {t('件')}</td><td>{item.wape == null ? '—' : percent(item.wape)}</td><td>{item.validationParameter}</td>
              </tr>)}</tbody></table></div>
            <p>{t('用')} {model.usableDays} {t('个有效日重新拟合 ·')} {candidate.name} · {candidate.parameter}</p>
          </section>}
          <div className="lab-panel">
            <div className="lab-head"><h2>{t('日销量与预测')}</h2><button className="text-link" onClick={() => setPanel('training')}>{candidate.name} {t('· 日均误差')} {number(candidate.mae)} {t('件')}</button></div>
            <DemandChart days={days} model={model} plan={plan} />
            <p>{t('七天需求范围')} {number(plan.low)} – {number(plan.high)} {t('件。阴影来自历史预测误差回放，表示模拟情景的上下界。')}</p>
          </div>
        </section>
        <aside className="lab-panel lab-controls">
          <div className="lab-head"><h2>{t('情景控制')}</h2><button className="text-link" onClick={() => setScenario(initial)}>{t('重置')}</button></div>
          <select aria-label={t('预测模型')} value={scenario.model} onChange={e => setScenario({ ...scenario, model: e.target.value as Scenario['model'] })}>
            <option value="auto">{t('自动选择模型')}</option>{model.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <Slider label={t('采购预算')} unit={t('元')} value={settings.budget} max={Math.max(30000, settings.budget)} limit={1000000} change={budget => update({ budget })} />
          <Slider label={t('需求变化')} unit="%" min={-100} max={200} value={settings.uplift} change={uplift => update({ uplift })} />
          <Slider label={t('手调补货')} unit={t('件')} max={plan.maxQuantity} value={plan.manual.quantity} change={quantity => update({ quantity })} />
          <div className="lab-costs">{(['unitCost', 'shortageCost', 'surplusCost'] as const).map((key, i) => <label key={key}>
            {[t('进价'), t('缺货损失'), t('积压损失')][i]}
            <Numeric value={settings[key]} min={i ? 0 : .01} max={10000} change={value => update({ [key]: value })} />
          </label>)}</div>
          <small>{t('假设成本 · 元 / 件，4 月 1 日开门前到货。')}</small>
          <Button variant="outline" onClick={() => update({ quantity: chosen.quantity })}>{t('采用推荐量 ·')} {number(chosen.quantity)} {t('件')}</Button>
        </aside>
      </div>
      <section className="lab-panel">
        <div className="lab-head"><h2>{t('预算与需求压力测试')}</h2><span>{t('点击单元格试算该情景')}</span></div>
        <RiskGrid model={model} settings={settings} change={update} />
        <p>{t('每格先按该预算求最低损失的补货量，再计算出现缺货的情景占比。颜色越红，越容易缺货。')}</p>
      </section>
      <div className="lab-pair">
        <section className="lab-panel"><h2>{t('补货量与平均损失')}</h2><LossChart plan={plan} onQuantity={quantity => update({ quantity })} /></section>
        <section className="lab-panel"><h2>{t('未来七天日末库存')}</h2><StockChart plan={plan} /></section>
      </div>
      <section className="lab-panel">
        <h2>{t('方案比较')}</h2>
        <div className="lab-scroll"><table><thead><tr><th>{t('方案')}</th><th>{t('补货量')}</th><th>{t('采购支出')}</th><th>{t('平均缺货')}</th><th>{t('平均剩余')}</th><th>{t('缺货情景占比')}</th><th>{t('平均损失')}</th></tr></thead>
          <tbody>{[plan.manual, chosen].map((item, i) => <tr key={i} data-active={i === 1}><td>{i ? t('推荐') : t('手调')}</td><td>{number(item.quantity)} {t('件')}</td><td>{yuan(item.spend)}</td>
            <td>{number(item.shortage)} {t('件')}</td><td>{number(item.surplus)} {t('件')}</td><td>{percent(item.risk)}</td><td>{yuan(item.loss)}</td></tr>)}</tbody>
        </table></div>
        <p>{chosen.quantity === plan.maxQuantity && t('已达到预算上限。')}{t('采购预算限制可买件数，按等权情景下的缺货损失与期末积压损失之和选取最低点。采购款单列。')}</p>
      </section>
    </>}
  </div>;
}

function Numeric({ value, min, max, change, label, step = .01 }: {
  value: number; min: number; max: number; label?: string; step?: number; change(value: number): void;
}) {
  const [draft, setDraft] = useState<string>();
  return <input type="number" aria-label={label} min={min} max={max} step={step} value={draft ?? value}
    onChange={event => setDraft(event.target.value)} onBlur={event => {
      if (draft !== undefined && event.target.value && event.target.validity.valid) change(event.target.valueAsNumber);
      setDraft(undefined);
    }} onKeyDown={event => {
      if (event.key === 'Enter') event.currentTarget.blur();
      if (event.key === 'Escape') setDraft(undefined);
    }} />;
}

function Slider({ label, unit, value, min = 0, max, limit = max, change }: {
  label: string; unit: string; value: number; min?: number; max: number; limit?: number; change(value: number): void;
}) {
  return <div className="lab-slider"><span>{label}<strong>
    <Numeric value={value} min={min} max={limit} label={t('{0}数值', label)} change={change} step={1} /> {unit}</strong></span>
    <input aria-label={label} type="range" value={value} min={min} max={max} disabled={min === max} onChange={event => change(Number(event.target.value))} />
  </div>;
}

function Quality({ days, project }: { days: Daily[]; project: Project }) {
  return <section className="lab-panel">
    <h2>{t('3 月数据质量 ·')} {days.filter(observableDemand).length} {t('个有效日')}</h2>
    <p>{t('以全店当日有成交推断营业。无成交记录的门店日、零库存日和漏报日均排除，有库存的零销量日计入训练。')}</p>
    <div className="actions">{['items', 'inventory'].map(key => <ResourceLink key={key} className="text-link" to={{ view: 'datasets',
      resourceId: project.bindings[key].datasetId, versionId: project.bindings[key].versionId }}>
      {key === 'items' ? t('销售明细') : t('库存快照')} · {project.bindings[key].versionId.slice(0, 8)} <Icon name="arrow-up-right" />
    </ResourceLink>)}</div>
    <div className="lab-scroll lab-days"><table><thead><tr><th>{t('日期')}</th><th>{t('销量')}</th><th>{t('日末库存')}</th><th>{t('用途')}</th></tr></thead><tbody>
      {days.map((day, i) => <tr key={day.day}><td>{day.day}</td><td>{day.sold}</td><td>{day.stock ?? t('缺失')}</td><td>{day.stock === null ? t('缺少盘点') : !day.open ? t('未观察到营业') : day.stock === 0 ? t('零库存') : i < 24 ? t('训练') : t('验证')}</td></tr>)}
    </tbody></table></div>
  </section>;
}
