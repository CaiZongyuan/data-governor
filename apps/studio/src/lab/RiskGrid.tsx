import { locale, t } from '@data-governor/ui/locale';
import { useMemo } from 'react';
import { planRestock, type DemandModel, type RestockSettings } from '../../../../packages/protocol/src/replenishment.ts';
import './risk-grid.css';

export function RiskGrid({ model, settings, change }: {
  model: DemandModel; settings: RestockSettings; change(value: Partial<RestockSettings>): void;
}) {
  const { unitCost, shortageCost, surplusCost } = settings;
  const matrix = useMemo(() => {
    const base = model.forecast.reduce((sum, day) => sum + day.units, 0);
    const increment = Math.max(1, Math.round(base * unitCost / 10000) * 500);
    const target = Math.max(4, Math.round(base * unitCost / increment));
    const budgets = [...new Set([-4, -2, 0, 2, 4, 6].map(i => Math.min(1000000, (target + i) * increment)))];
    const values = [30, 20, 10, 0, -10, -20].map(uplift => ({
      uplift, cells: budgets.map(budget => ({ budget, ...planRestock(model, {
        budget, unitCost, shortageCost, surplusCost, uplift, quantity: 0,
      }).recommended })),
    }));
    return { budgets, values };
  }, [model, unitCost, shortageCost, surplusCost]);
  return <div className="risk-grid">
    <div className="risk-grid-head"><span>{t('需求变化 ↓　采购预算（元）→')}</span><span>{t('缺货情景少')} <i /> {t('多')}</span></div>
    <div className="risk-grid-scroll">
      <table><thead><tr><th aria-label={t('需求变化')} />{matrix.budgets.map(amount => <th key={amount} scope="col">{amount.toLocaleString(locale)}</th>)}</tr></thead>
        <tbody>{matrix.values.map(({ uplift, cells }) => <tr key={uplift}>
          <th scope="row">{uplift > 0 && '+'}{uplift}%</th>
          {cells.map(({ budget, risk, quantity }) => {
            const label = t('预算 {0} 元，需求变化 {1}%，补货 {2} 件，{3} 个情景缺货', budget, uplift, quantity, Math.round(risk * model.scenarios.length));
            return <td key={budget}><button type="button" title={label} aria-label={label}
              aria-pressed={settings.budget === budget && settings.uplift === uplift} data-level={Math.round(risk * 4)}
              onClick={() => change({ budget, uplift })}>{Math.round(risk * 100)}%</button></td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
  </div>;
}
