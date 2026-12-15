import { z } from 'zod';

export interface DemandDay {
  day: string;
  sold: number;
  stock: number | null;
  open?: boolean;
}

export type ModelId = 'mean' | 'smooth' | 'weekday';

interface Candidate {
  id: ModelId;
  name: string;
  mae: number;
  wape: number | null;
  validation: number[];
  validationParameter: string;
  parameter: string;
}

interface ForecastDay {
  day: string;
  units: number;
  low: number;
  high: number;
}

export interface DemandModel {
  selected: ModelId;
  best: ModelId;
  models: Candidate[];
  validationDays: DemandDay[];
  forecast: ForecastDay[];
  stock: number;
  scenarios: number[][];
  usableDays: number;
  excludedDays: number;
}

const money = z.number().min(0).max(10000).multipleOf(0.01);
export const restockSettingsSchema = z.strictObject({
  budget: z.number().min(0).max(1000000).multipleOf(0.01),
  unitCost: money.min(0.01),
  shortageCost: money,
  surplusCost: money,
  uplift: z.number().min(-100).max(200),
  quantity: z.number().int().min(0).max(100000000),
});

export type RestockSettings = z.infer<typeof restockSettingsSchema>;

export interface RestockPlan {
  quantity: number;
  spend: number;
  loss: number;
  risk: number;
  shortage: number;
  surplus: number;
  inventory: number[];
}

const horizon = 7;
const modelNames = { mean: '近 7 日均值', smooth: '指数平滑', weekday: '星期中位数' } as const;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const weekday = (day: string) => new Date(day).getUTCDay();

export function observableDemand(day: DemandDay) {
  return day.open !== false && day.stock !== null && day.stock > 0;
}

function median(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function fit(id: ModelId, history: DemandDay[]) {
  const sales = history.map(day => day.sold);
  if (id === 'mean') {
    const level = sum(sales.slice(-horizon)) / horizon;
    return { parameter: `${level.toFixed(1)} 件 / 日`, predict: () => level };
  }
  if (id === 'weekday') {
    const fallback = median(sales);
    const levels = Array.from({ length: 7 }, (_, i) => {
      const group = history.filter(day => weekday(day.day) === i);
      return group.length ? median(group.map(day => day.sold)) : fallback;
    });
    return { parameter: `周日至周六 ${levels.join(' / ')}`, predict: (day: string) => levels[weekday(day)] };
  }
  // Score each one-day-ahead estimate before updating its level with the observation.
  let best = { error: Infinity, alpha: 0, level: 0 };
  for (let step = 1; step <= 20; step++) {
    const alpha = step / 20;
    let level = sales[0];
    let error = 0;
    for (let i = 1; i < sales.length; i++) {
      error += Math.abs(sales[i] - level);
      level += alpha * (sales[i] - level);
    }
    if (error < best.error) best = { error, alpha, level };
  }
  return { parameter: `α = ${best.alpha.toFixed(2)}`, predict: () => best.level };
}

function bands(dates: string[], scenarios: number[][]): ForecastDay[] {
  return dates.map((day, i) => {
    const values = scenarios.map(row => row[i]);
    return { day, units: values[0], low: Math.min(...values), high: Math.max(...values) };
  });
}

export function trainDemand(days: DemandDay[], choice: ModelId | 'auto' = 'auto'): DemandModel {
  if (choice !== 'auto' && !Object.hasOwn(modelNames, choice)) throw new Error('请选择可用的预测模型。');
  if (days.length !== 31 || days.some((day, i) => day.day !== `2026-03-${String(i + 1).padStart(2, '0')}`)) {
    throw new Error('需要按顺序提供 2026 年 3 月完整的 31 个日历日。');
  }
  const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (days.some(day => !validCount(day.sold) || (day.stock !== null && !validCount(day.stock)))) {
    throw new Error('销量和库存必须是非负整数，缺报库存请标记为空。');
  }
  const stock = days[days.length - 1].stock;
  if (stock === null) throw new Error('3 月 31 日库存缺报，请先核实期末库存。');
  const training = days.slice(0, -horizon).filter(observableDemand);
  const validationDays = days.slice(-horizon);
  const validation = validationDays.filter(observableDemand);
  if (training.length < 14 || validation.length < 4) throw new Error('有效营业日不足，训练期至少需要 14 天，验证期至少需要 4 天。');
  if (!training.some(day => day.sold > 0)) throw new Error('训练期没有有效销量，请选择有成交的商品。');
  const actual = sum(validation.map(day => day.sold));
  const history = training.concat(validation);
  const models = (Object.keys(modelNames) as ModelId[]).map(id => {
    const fitted = fit(id, training);
    const errors = validation.map(day => Math.abs(day.sold - fitted.predict(day.day)));
    return {
      id, name: modelNames[id], mae: sum(errors) / validation.length, wape: actual ? sum(errors) / actual : null,
      validation: validationDays.map(day => fitted.predict(day.day)), validationParameter: fitted.parameter,
      parameter: fit(id, history).parameter,
    };
  });
  const best = models.reduce((a, b) => b.mae < a.mae ? b : a).id;
  const selected = choice === 'auto' ? best : choice;
  const dates = Array.from({ length: horizon }, (_, i) => `2026-04-0${i + 1}`);
  const model = fit(selected, history);
  const central = dates.map(day => model.predict(day));
  const scenarios = [central.map(Math.round)];
  // Preserve runs of high or low demand by replaying seven consecutive usable days
  // of forecast errors together. Each origin fits only data known at that origin.
  for (let start = horizon; start <= history.length - horizon; start++) {
    const prior = fit(selected, history.slice(0, start));
    const week = history.slice(start, start + horizon);
    scenarios.push(week.map((day, i) => Math.max(0, Math.round(central[i] + day.sold - prior.predict(day.day)))));
  }
  return {
    selected, best, models, validationDays, forecast: bands(dates, scenarios), stock, scenarios,
    usableDays: history.length, excludedDays: days.length - history.length,
  };
}

export function planRestock(model: DemandModel, settings: RestockSettings) {
  const parsed = restockSettingsSchema.safeParse(settings);
  if (!parsed.success) throw new Error('请检查预算、成本、需求变化和补货件数，金额最多保留两位小数。');
  const { budget, unitCost, shortageCost, surplusCost, uplift, quantity } = parsed.data;
  const cents = (value: number) => Math.round(value * 100);
  const maxQuantity = Math.floor(cents(budget) / cents(unitCost));
  const scenarios = model.scenarios.map(row => row.map(units => Math.round(units * (100 + uplift) / 100)));
  const totals = scenarios.map(sum);
  const count = scenarios.length;
  const clamp = (value: number) => Math.min(maxQuantity, Math.max(0, value));

  function simulate(quantity: number): RestockPlan {
    let shortage = 0;
    let surplus = 0;
    let shortages = 0;
    const inventory = Array<number>(horizon).fill(0);
    for (const scenario of scenarios) {
      let balance = model.stock + quantity;
      for (let i = 0; i < horizon; i++) {
        balance -= scenario[i];
        inventory[i] += Math.max(0, balance);
      }
      if (balance < 0) shortages++;
      shortage += Math.max(0, -balance);
      surplus += Math.max(0, balance);
    }
    const loss = shortage * cents(shortageCost) + surplus * cents(surplusCost);
    if (!Number.isSafeInteger(loss)) throw new Error('情景损失超出精确计算范围，请核对成本和数量。');
    return {
      quantity, spend: quantity * cents(unitCost) / 100, loss: loss / count / 100, risk: shortages / count,
      shortage: shortage / count, surplus: surplus / count, inventory: inventory.map(value => value / count),
    };
  }

  // The mean loss is piecewise linear between integer demand breakpoints. Sampling
  // every breakpoint and both bounds gives an exact optimum even for a large budget.
  const manual = simulate(clamp(quantity));
  const points = new Set([0, maxQuantity, manual.quantity, ...totals.map(total => clamp(total - model.stock))]);
  const curve = [...points].sort((a, b) => a - b).map(simulate);
  const recommended = curve.reduce((a, b) => b.loss < a.loss ? b : a);
  return {
    manual, recommended, maxQuantity, curve, demand: totals[0], low: Math.min(...totals), high: Math.max(...totals),
    forecast: bands(model.forecast.map(day => day.day), scenarios),
  };
}
