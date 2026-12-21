import { t } from '@data-governor/ui/locale';
import { useId } from 'react';
import { Select, SelectContent, SelectGroup, SelectItem, SelectItemIndicator, SelectItemText, SelectTrigger, SelectValue } from '@ui-sdk/react/select';
import { Icon } from '@/components/icons';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

export function Choice({ label, value, items, onChange, disabled }: {
  label: string; value: string | null; items: { value: string; label: string }[];
  onChange(value: string): void; disabled?: boolean;
}) {
  const id = useId();
  return <Field>
    <FieldLabel id={`${id}-label`} htmlFor={id}>{label}</FieldLabel>
    <Select value={value} items={items} placeholder={t('请选择')} disabled={disabled || !items.length}
      onValueChange={next => { if (next !== null) onChange(next); }}>
      <SelectTrigger id={id} aria-labelledby={`${id}-label`} className="dash-select">
        <SelectValue className="truncate" /><Icon name="chevron-down" />
      </SelectTrigger>
      <SelectContent className="dash-options" sideOffset={4}>
        <SelectGroup>{items.map(item => <SelectItem key={item.value} value={item.value} className="dash-option">
          <SelectItemText>{item.label}</SelectItemText>
          <SelectItemIndicator><Icon name="check" /></SelectItemIndicator>
        </SelectItem>)}</SelectGroup>
      </SelectContent>
    </Select>
  </Field>;
}

export function TextField({ label, ...props }: React.ComponentProps<typeof Input> & { label: string }) {
  const id = useId();
  return <Field>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input id={id} {...props} />
  </Field>;
}

export function options(labels: Record<string, string>) {
  return Object.entries(labels).map(([value, label]) => ({ value, label }));
}
