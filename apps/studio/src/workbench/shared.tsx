import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';
import { queryInputSchema } from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion, Parameter, QualityReport, QueryResult, Run } from '@data-governor/protocol';
import { request } from '../api.ts';

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useAction() {
  const mounted = useRef(true);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function act(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return { act, busy, error, clearError: () => setError(''), mounted };
}

export function useResource<T>(path: string, workspacePath: string, idField: string, id?: string, revision?: number) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) return;
    let current = true;
    void request<T>(path, { workspacePath, [idField]: id, revision }).then(
      response => { if (current) setValue(response); },
      failure => { if (current) setError(errorMessage(failure)); },
    );
    return () => { current = false; };
  }, [path, workspacePath, idField, id, revision, attempt]);

  return { value, error, retry: () => { setError(''); setAttempt(attempt + 1); } };
}

export function Heading({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return <header className="wb-heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    {actions && <div className="wb-actions">{actions}</div>}
  </header>;
}

export function Panel({ title, description, actions, children }: {
  title: string; description?: string; actions?: ReactNode; children: ReactNode;
}) {
  const titleId = useId();
  return <section className="wb-panel" aria-labelledby={titleId}>
    <header className="wb-panel-head">
      <div><h2 id={titleId}>{title}</h2>{description && <p>{description}</p>}</div>{actions}
    </header>
    {children}
  </section>;
}

export function Sheet({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return <Dialog open closeOnOutsidePress={false} onOpenChange={open => { if (!open) onClose(); }}>
    <DialogBackdrop className="wb-sheet-backdrop" />
    <DialogContent className="wb-sheet" initialFocus="input">
      <header className="wb-panel-head"><DialogTitle>{title}</DialogTitle></header>
      {children}
    </DialogContent>
  </Dialog>;
}

export function Feedback({ error, status }: { error?: string; status?: string }) {
  return <>{error && <p className="wb-alert" role="alert">{error}</p>}
    {status && <p className="wb-feedback" role="status">{status}</p>}</>;
}

export function Loading({ error, retry }: { error: string; retry: () => void }) {
  return <div className="wb-body">{error
    ? <><Feedback error={error} /><Button className="wb-button" onClick={retry}>{t('重试')}</Button></>
    : <span role="status">{t('正在读取…')}</span>}</div>;
}

export function Badge({ tone, children }: { tone?: 'good' | 'warn' | 'error' | 'info'; children: ReactNode }) {
  return <span className="wb-badge" data-tone={tone}>{children}</span>;
}

const runStatuses = {
  running: [t('运行中'), 'info'], validating: [t('校验中'), 'info'], awaiting_approval: [t('待批准'), 'warn'],
  succeeded: [t('已提交'), 'good'], failed: [t('失败'), 'error'], cancelled: [t('已取消'), undefined],
  interrupted: [t('已中断'), 'warn'], conflicted: [t('版本冲突'), 'error'],
} as const;

export function RunBadge({ status }: { status: Run['status'] }) {
  const [name, tone] = runStatuses[status];
  return <Badge tone={tone}>{name}</Badge>;
}

export function datasetLabel(version: Pick<DatasetVersion, 'name' | 'version'>) {
  return `${version.name} · v${version.version}`;
}

export function referenceLabel(datasets: DatasetVersion[], { datasetId, versionId }: DatasetRef) {
  const version = datasets.find(item => item.datasetId === datasetId && item.id === versionId);
  return version ? datasetLabel(version) : versionId;
}

export function DatasetSelect({ datasets, value, onChange, label, disabled }: {
  datasets: DatasetVersion[]; value: string; onChange: (id: string) => void; label: string; disabled?: boolean;
}) {
  return <label className="wb-field">{label}
    <select value={value} onChange={event => onChange(event.target.value)} disabled={disabled || datasets.length === 0}>
      <option value="">{datasets.length ? t('选择版本') : t('暂无数据版本')}</option>
      {value && !datasets.some(dataset => dataset.id === value) && <option value={value}>{value}</option>}
      {datasets.map(dataset => <option key={dataset.id} value={dataset.id}>{datasetLabel(dataset)}</option>)}
    </select>
  </label>;
}

export function Facts({ facts }: { facts: [string, ReactNode][] }) {
  return <dl className="wb-facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Table({ label, columns, children }: { label: string; columns: ReactNode[]; children: ReactNode }) {
  return <div className="wb-table-scroll" tabIndex={0} role="region" aria-label={label}>
    <table aria-label={label}>
      <thead><tr>{columns.map((column, index) => <th key={index} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function Report({ report }: { report: QualityReport }) {
  return <>
    <div className="wb-report-summary">
      <Badge tone={report.passed ? 'good' : 'error'}>{report.passed ? t('质量通过') : t('质量失败')}</Badge>
      <span>{t('候选数据')} {report.rowCount.toLocaleString()} {t('行')}</span>
    </div>
    <Table label={t('质量规则结果')} columns={[t('规则'), t('级别'), t('检查行数'), t('失败行数')]}>
      {report.results.map(rule => <tr key={rule.ruleId}>
        <th scope="row"><code>{rule.ruleId}</code></th><td>{rule.severity === 'warning' ? t('警告') : t('错误')}</td>
        <td>{rule.checked.toLocaleString()}</td><td>{rule.failed.toLocaleString()}</td>
      </tr>)}
    </Table>
  </>;
}

export function ResultRows({ result }: { result: QueryResult }) {
  if (!result.rows.length) return <p className="wb-empty">{t('查询返回 0 行。')}</p>;
  return <Table label={t('查询结果')} columns={result.columns.map(column => <>
    <code>{column.name}</code><small>{column.type}</small>
  </>)}>
    {result.rows.map((row, index) => <tr key={index}>{row.map((value, column) => <td key={column}>
      <code>{typeof value === 'string' ? value : JSON.stringify(value)}</code>
    </td>)}</tr>)}
  </Table>;
}

export function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(t('{0}必须为有效的 JSON。', label));
  }
}

export function sameParameters(left: Parameter[], right: Parameter[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function readParameters(text: string) {
  try {
    const parsed = queryInputSchema.shape.parameters.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function ParameterField({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled: boolean }) {
  return <details className="wb-details">
    <summary>{t('SQL 参数')}</summary>
    <label className="wb-field">{t('参数（JSON 数组）')}
      <textarea spellCheck={false} rows={2} value={value} onChange={event => onChange(event.target.value)} disabled={disabled} />
    </label>
  </details>;
}
