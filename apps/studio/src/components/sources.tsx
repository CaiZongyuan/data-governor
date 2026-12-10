import { useState } from 'react';
import type { FormEvent } from 'react';
import type { DatasetVersion, ImportInput } from '@data-governor/protocol';
import { request, routes } from '@/api';
import { ResourceLink } from '@/navigation';
import { datasetLink, workspaceName } from '@/workspace';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Icon } from './icons';
import { DataTable, EmptyState, ErrorNotice, PageHeading, Panel, formatDate } from './studio-ui';

const absolutePath = /^(?:[a-z]:[\\/]|\/|\\\\[^\\])/i;

export function ImportButton({ onClick, variant = 'default' }: { onClick(): void; variant?: 'default' | 'outline' }) {
  return <Button variant={variant} onClick={onClick}><Icon name="plus" data-icon="inline-start" />导入 Parquet</Button>;
}

export function ImportDialog({ workspacePath, close, imported }: {
  workspacePath: string; close(): void; imported(version: DatasetVersion): void;
}) {
  const [sourcePath, setSourcePath] = useState('');
  const [name, setName] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (!absolutePath.test(sourcePath.trim())) {
      setInvalid(true);
      return;
    }
    const input: ImportInput = { workspacePath, sourcePath: sourcePath.trim(), name: name.trim() || undefined };
    setPending(true);
    setError(null);
    try {
      imported(await request<DatasetVersion>(routes.importDataset, input));
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>导入 Parquet</DialogTitle>
        <DialogDescription>将本机文件导入 {workspaceName(workspacePath)}，创建可查询的数据版本。</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="studio-form">
        <FieldGroup>
          <Field data-invalid={invalid || undefined}>
            <FieldLabel htmlFor="source-path">Parquet 文件路径</FieldLabel>
            <Input id="source-path" value={sourcePath} required disabled={pending} autoComplete="off" spellCheck={false}
              placeholder={'C:\\Data\\trips.parquet'} aria-invalid={invalid || undefined} aria-describedby="source-path-help"
              onChange={event => { setSourcePath(event.target.value); setInvalid(false); }} />
            {invalid ? <FieldError id="source-path-help">请输入本地 Parquet 文件的绝对路径。</FieldError>
              : <FieldDescription id="source-path-help">使用本地文件的绝对路径。</FieldDescription>}
          </Field>
          <Field>
            <FieldLabel htmlFor="source-name">数据集名称（可选）</FieldLabel>
            <Input id="source-name" value={name} maxLength={255} disabled={pending} placeholder="默认使用文件名"
              onChange={event => setName(event.target.value)} />
          </Field>
        </FieldGroup>
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={close}>取消</Button>
          <Button type="submit" disabled={pending}>{pending ? '正在导入…' : '导入'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function Sources({ versions, imports, onImport }: { versions: DatasetVersion[]; imports: Set<string>; onImport(): void }) {
  const sources = versions.filter(version => !version.sourcePath.startsWith('run:') && !imports.has(version.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return <>
    <PageHeading title="数据源" description="登记本地 Parquet 来源，创建可重复查询的数据版本。" actions={<ImportButton onClick={onImport} />} />
    <Panel title="已登记来源">
      {sources.length ? <DataTable columns={['文件', '数据版本', '导入时间', '文件指纹', '状态']} rowKeys={sources.map(version => version.id)}
        rows={sources.map(version => [
          <div className="table-detail-cell"><strong>{workspaceName(version.sourcePath)}</strong><small>{version.sourcePath}</small></div>,
          <ResourceLink className="text-link" to={datasetLink(version)}>{version.name} · v{version.version}</ResourceLink>,
          formatDate(version.createdAt), <code title={version.sha256}>{version.sha256.slice(0, 12)}…</code>,
          <Badge variant="secondary" className="status-good">已登记</Badge>,
        ])} /> : <EmptyState title="尚无本地来源" description="导入 Parquet 后，这里会显示来源路径、文件指纹和对应的数据版本。" />}
    </Panel>
  </>;
}
