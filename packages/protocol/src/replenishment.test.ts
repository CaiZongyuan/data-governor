import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observableDemand, planRestock, trainDemand, type DemandDay } from './replenishment.ts';

function march(units = 10): DemandDay[] {
  return Array.from({ length: 31 }, (_, index) => ({
    day: `2026-03-${String(index + 1).padStart(2, '0')}`, stock: 5, sold: units,
  }));
}

const settings = { budget: 100, unitCost: 1, shortageCost: 5, surplusCost: 2, uplift: 0, quantity: 60 };

test('holdout changes cannot enter the validation forecasts, but do affect the final refit', () => {
  const days = march();
  for (const [i, day] of days.entries()) day.sold = i % 7 === 0 ? 38 : 10;
  const first = trainDemand(days);
  assert.equal(first.best, 'weekday');
  assert.equal(first.selected, 'weekday');
  assert.equal(first.models.find(m => m.id === 'weekday')?.mae, 0);
  assert.deepEqual(first.forecast.map(day => day.units), [10, 10, 10, 10, 38, 10, 10]);
  assert.equal(first.forecast[0].day, '2026-04-01');
  assert.equal(first.forecast.at(-1)?.day, '2026-04-07');
  const changed = days.map((day, i) => i < 24 ? day : { ...day, sold: 24 });
  const second = trainDemand(changed, 'mean');
  assert.equal(second.selected, 'mean');
  assert.equal(second.forecast[0].units, 24);
  for (const [i, candidate] of second.models.entries()) {
    assert.deepEqual(candidate.validation, first.models[i].validation);
    assert.equal(candidate.validationParameter, first.models[i].validationParameter);
  }
  const ramp = march().map((day, i) => ({ ...day, sold: i + 1 }));
  const smooth = trainDemand(ramp, 'smooth');
  assert.equal(smooth.forecast[0].units, 31);
  assert.equal(smooth.models.find(m => m.id === 'smooth')?.parameter, 'α = 1.00');
});

test('stockouts, missing snapshots and closed dates are censored, while true zero sales are scored', () => {
  const days = march();
  days[3].stock = null;
  days[25].open = false;
  days[26].sold = 0;
  days[30].stock = 0;
  const model = trainDemand(days);
  assert.equal(model.excludedDays, 3);
  assert.equal(model.stock, 0);
  assert.equal(model.validationDays.filter(observableDemand).length, 5);
  assert.equal(model.models[0].mae, 2);
  assert.equal(model.models[0].wape, 0.25);
  for (const day of days.slice(-7)) day.sold = 0;
  assert.equal(trainDemand(days).models[0].wape, null);
  days[30].stock = null;
  assert.throws(() => trainDemand(days), /期末库存/);
  assert.throws(() => trainDemand(march(0)), /没有有效销量/);
  assert.throws(() => trainDemand(march().reverse()), /日历日/);
  assert.throws(() => trainDemand(march().map((day, i) => ({ ...day, open: i < 25 }))), /有效营业日/);
});

test('inventory accounts for initial stock and the precise budget limit in cents', () => {
  const model = trainDemand(march());
  const base = planRestock(model, settings);
  assert.equal(base.demand, 70);
  assert.equal(base.manual.loss, 25);
  assert.equal(base.manual.risk, 1);
  assert.equal(base.recommended.quantity, 65);
  assert.equal(base.recommended.loss, 0);
  assert.equal(base.recommended.risk, 0);
  assert.deepEqual(base.recommended.inventory, [60, 50, 40, 30, 20, 10, 0]);
  const tight = planRestock(model, { ...settings, budget: 0.29, unitCost: 0.01, uplift: 10 });
  assert.equal(tight.maxQuantity, 29);
  assert.equal(tight.manual.spend, 0.29);
  assert.equal(tight.recommended.quantity, 29);
  assert.equal(tight.demand, 77);
  assert.equal(tight.forecast[0].high, 11);
  const zero = planRestock(model, { ...settings, budget: 0 });
  assert.deepEqual(zero.curve, [zero.manual]);
  assert.equal(zero.recommended.quantity, 0);
  assert.throws(() => planRestock(model, { ...settings, unitCost: 0 }), /金额/);
  assert.throws(() => planRestock(model, { ...settings, unitCost: 0.001 }), /金额/);
});

test('the loss curve agrees with exhaustive search, including flat optima and changing demand', () => {
  const days = march().map((day, i) => ({ ...day, sold: 3 + (i * 19) % 17 }));
  const model = trainDemand(days);
  assert.equal(model.scenarios.length, 19);
  for (const uplift of [-100, -15, 0, 25, 200]) {
    for (const [shortageCost, surplusCost] of [[0, 0], [1, 0], [0, 4], [8, 2], [3, 9]]) {
      const result = planRestock(model, { ...settings, shortageCost, surplusCost, uplift });
      const losses = Array.from({ length: settings.budget + 1 }, (_, q) => {
        let total = 0;
        for (const scenario of model.scenarios) {
          let stock = model.stock + q;
          for (const demand of scenario) {
            stock -= Math.round(demand * (100 + uplift) / 100);
            if (stock < 0) total += -stock * shortageCost;
            stock = Math.max(0, stock);
          }
          total += stock * surplusCost;
        }
        return total / model.scenarios.length;
      });
      const minimum = Math.min(...losses);
      assert.equal(result.recommended.quantity, losses.indexOf(minimum));
      for (const point of result.curve) assert.ok(Math.abs(point.loss - losses[point.quantity]) < 1e-8);
    }
  }
});
