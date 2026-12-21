import { t } from '@data-governor/ui/locale';
import { Type } from '@uwdata/flechette';
import type { Table } from '@uwdata/flechette';

const encoder = new TextEncoder();
const scaleByUnit = [1_000_000_000n, 1_000_000n, 1_000n, 1n];
type Scalar = string | number | boolean | bigint | null;
type ArrowType = Table['schema']['fields'][number]['type'];
type Cell = { value: Scalar; type: ArrowType };

export function readRows(table: Table, names: string[], limit: number, valueBytes: number) {
  const { fields } = table.schema;
  if (table.numRows > limit || fields.length !== names.length || fields.some((field, index) => field.name !== names[index])) {
    throw new Error(t('Arrow IPC 返回的字段或行数与视图不匹配。'));
  }
  for (const { type } of fields) {
    switch (type.typeId) {
      case Type.Null: case Type.Int: case Type.Float: case Type.Decimal: case Type.Bool:
      case Type.Date: case Type.Timestamp: case Type.Utf8: case Type.LargeUtf8: break;
      default: throw new Error(t('Arrow IPC 包含此视图不支持的字段类型。'));
    }
  }
  return Array.from({ length: table.numRows }, (_, row) => fields.map(({ type }, index): Cell => {
    const value: unknown = table.getChildAt(index).get(row);
    if (typeof value === 'string' && encoder.encode(value).byteLength > valueBytes) throw new Error(t('Arrow IPC 字段值超过大小限制。'));
    if (value === null || typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint' || typeof value === 'boolean') {
      return { value, type };
    }
    throw new Error(t('Arrow IPC 字段值无效。'));
  }));
}

function scaledDecimal(value: bigint | number, scale: number) {
  const negative = value < 0;
  const digits = String(negative ? -value : value);
  if (scale <= 0) return `${negative ? '-' : ''}${digits}${'0'.repeat(-scale)}`;
  const padded = digits.padStart(scale + 1, '0');
  return `${negative ? '-' : ''}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

export function formatCell({ value, type }: Cell): string {
  if (value === null) return 'NULL';
  if (type.typeId === Type.Date && typeof value === 'number') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString().split('T')[0] : String(value);
  }
  if (type.typeId === Type.Timestamp && typeof value === 'bigint') {
    const ns = value * scaleByUnit[type.unit];
    const second = ns >= 0 ? ns / 1_000_000_000n : (ns - 999_999_999n) / 1_000_000_000n;
    const date = new Date(Number(second * 1_000n));
    if (!Number.isFinite(date.getTime())) return String(value);
    const precision = [0, 3, 6, 9][type.unit];
    const fraction = (ns - second * 1_000_000_000n).toString().padStart(9, '0').slice(0, precision);
    const time = date.toISOString().split('.')[0];
    return `${time}${fraction ? `.${fraction}` : ''}${type.timezone ? 'Z' : ''}`;
  }
  if (type.typeId === Type.Decimal && (typeof value === 'bigint' || typeof value === 'number')) return scaledDecimal(value, type.scale);
  return String(value);
}

export function chartNumber(cell: Cell): number | null {
  const { value, type } = cell;
  if (value === null) return null;
  if (type.typeId === Type.Decimal) {
    const numeric = Number(formatCell(cell));
    if (Number.isFinite(numeric) && Math.abs(numeric) <= Number.MAX_SAFE_INTEGER) return numeric;
  } else if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
    return value;
  } else if (typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
    return Number(value);
  }
  throw new Error(t('聚合值超出图表可显示的数值范围。'));
}

export function filterValue(cell: Cell): string | number | boolean | null | undefined {
  const { value, type } = cell;
  if (value === null) return value;
  if (type.typeId === Type.Date || type.typeId === Type.Timestamp || type.typeId === Type.Decimal) return formatCell(cell);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  return typeof value === 'string' && value.length > 4096 ? undefined : value;
}
