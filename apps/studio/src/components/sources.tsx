import { t } from '@data-governor/ui/locale';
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
import { RemoteSources } from './remote-sources';
import { DataTable, EmptyState, ErrorNotice, PageHeading, Panel, formatDate } from './studio-ui';

const absolutePath = /^(?:[a-z]:[\\/]|\/|\\\\[^\\])/i;

export function ImportButton({ onClick, variant = 'default' }: { onClick(): void; variant?: 'default' | 'outline' }) {
  return <Button variant={variant} onClick={onClick}><Icon name="plus" data-icon="inline-start" />{t('导入 Parquet')}</Button>;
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
        <DialogTitle>{t('导入 Parquet')}</DialogTitle>
        <DialogDescription>{t('将本机文件导入')} {workspaceName(workspacePath)}{t('，创建可查询的数据版本。')}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="studio-form">
        <FieldGroup>
          <Field data-invalid={invalid || undefined}>
            <FieldLabel htmlFor="source-path">{t('Parquet 文件路径')}</FieldLabel>
            <Input id="source-path" value={sourcePath} required disabled={pending} autoComplete="off" spellCheck={false}
              placeholder={/Windows/.test(navigator.userAgent) ? 'C:\\Data\\trips.parquet' : '/data/trips.parquet'} aria-invalid={invalid || undefined} aria-describedby="source-path-help"
              onValueChange={value => { setSourcePath(value); setInvalid(false); }} />
            {invalid ? <FieldError id="source-path-help">{t('请输入本地 Parquet 文件的绝对路径。')}</FieldError>
              : <FieldDescription id="source-path-help">{t('使用本地文件的绝对路径。')}</FieldDescription>}
          </Field>
          <Field>
            <FieldLabel htmlFor="source-name">{t('数据集名称（可选）')}</FieldLabel>
            <Input id="source-name" value={name} maxLength={255} disabled={pending} placeholder={t('默认使用文件名')}
              onValueChange={setName} />
          </Field>
        </FieldGroup>
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={close}>{t('取消')}</Button>
          <Button type="submit" disabled={pending}>{pending ? t('正在导入…') : t('导入')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function Sources({ versions, imports, workspacePath, onImport, onRemoteImport }: {
  versions: DatasetVersion[]; imports: Set<string>; workspacePath: string; onImport(): void; onRemoteImport(version: DatasetVersion): void;
}) {
  const sources = versions.filter(version => !version.sourcePath.startsWith('run:') && !imports.has(version.id))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return <>
    <PageHeading title={t('数据源')} actions={<ImportButton onClick={onImport} />} />
    <RemoteSources workspacePath={workspacePath} imported={onRemoteImport} />
    <Panel title={t('导入记录')}>
      {sources.length ? <DataTable columns={[t('来源'), t('数据版本'), t('导入时间'), t('文件指纹'), t('状态')]} rowKeys={sources.map(version => version.id)}
        rows={sources.map(version => [
          <div className="table-detail-cell"><strong>{version.sourceEvidence ? version.name : workspaceName(version.sourcePath)}</strong>
            <small>{version.sourceEvidence?.kind === 'http' ? version.sourceEvidence.finalUrl : version.sourcePath}</small></div>,
          <ResourceLink className="text-link" to={datasetLink(version)}>{version.name} · v{version.version}</ResourceLink>,
          formatDate(version.createdAt), <code title={version.sha256}>{version.sha256.slice(0, 12)}…</code>,
          <Badge variant="secondary" className="status-good">{t('已登记')}</Badge>,
        ])} /> : <EmptyState title={t('尚无导入记录')} />}
    </Panel>
  </>;
}
