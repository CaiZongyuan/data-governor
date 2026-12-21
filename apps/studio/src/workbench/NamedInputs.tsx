import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { Input } from '@ui-sdk/react/input';
import { namedInputsSchema } from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion, NamedInput } from '@data-governor/protocol';
import { Icon } from '../components/icons';
import { DatasetSelect, referenceLabel } from './shared.tsx';

export function readInputs(inputs: NamedInput[]) {
  if (!inputs.length) return undefined;
  if (inputs.some(input => !input.versionId)) throw new Error(t('请为每张关联表选择数据版本。'));
  if (!namedInputsSchema.safeParse(inputs).success) {
    throw new Error(t('表别名需以英文字母或下划线开头，仅含英文字母、数字和下划线。别名不区分大小写，请避开 data 和重复名称。'));
  }
  return inputs;
}

export function inputFacts(datasets: DatasetVersion[], source: { input: DatasetRef; inputs?: NamedInput[] }): [string, string][] {
  return [
    [t('输入版本'), referenceLabel(datasets, source.input)],
    ...(source.inputs ?? []).map((input): [string, string] => [input.alias, referenceLabel(datasets, input)]),
  ];
}

export function NamedInputs({ datasets, inputs, onChange, disabled }: {
  datasets: DatasetVersion[]; inputs: NamedInput[]; onChange: (inputs: NamedInput[]) => void; disabled: boolean;
}) {
  function update(index: number, change: Partial<NamedInput>) {
    onChange(inputs.map((input, position) => position === index ? { ...input, ...change } : input));
  }

  return <div className="wb-fields wb-body">
    {inputs.map((input, index) => <div className="wb-inline-form" key={index}>
      <div className="wb-query-fields">
        <DatasetSelect datasets={datasets} label={t('关联表 {0} 版本', index + 1)} value={input.versionId} disabled={disabled}
          onChange={versionId => {
            const dataset = datasets.find(item => item.id === versionId);
            update(index, { versionId, datasetId: dataset?.datasetId ?? '' });
          }} />
        <label className="wb-field">{t('SQL 别名')} {index + 1}
          <Input value={input.alias} onValueChange={alias => update(index, { alias })} maxLength={63} disabled={disabled} />
        </label>
      </div>
      <Button className="wb-button" disabled={disabled} aria-label={t('移除关联表 {0}', index + 1)}
        onClick={() => onChange(inputs.filter((_, position) => position !== index))}>{t('移除')}</Button>
    </div>)}
    <div><Button className="wb-link" disabled={disabled || !datasets.length || inputs.length >= 32}
      onClick={() => onChange([...inputs, { alias: '', datasetId: '', versionId: '' }])}>
      <Icon name="plus" />{t('添加关联表')}
    </Button></div>
  </div>;
}
