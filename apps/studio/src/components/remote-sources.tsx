import { t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { DatasetVersion, QueryResult } from '@data-governor/protocol';
import { sourceRoutes } from '@data-governor/protocol/sources';
import type { RemoteSource, RemoteSourceInput } from '@data-governor/protocol/sources';
import { request } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Busy, DataTable, EmptyState, ErrorNotice, Panel } from './studio-ui';

type SourceKind = RemoteSource['kind'];
const sourceTitles = { http: t('登记 HTTP 文件'), postgres: t('登记 PostgreSQL 表'), s3: t('登记 S3 Parquet') };

function Registration({ workspacePath, kind, close, registered }: {
  workspacePath: string; kind: SourceKind; close(): void; registered(source: RemoteSource): void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    const get = (key: string) => String(fields.get(key) ?? '');
    const name = get('name');
    const source: RemoteSourceInput = kind === 'http' ? { kind, name, url: get('url') }
      : kind === 's3' ? { kind, name, profile: get('profile'), key: get('key'), objectVersion: get('objectVersion') || undefined }
        : { kind, name, profile: get('profile'), schema: get('schema'), table: get('table') };
    setPending(true);
    setError(null);
    try {
      registered(await request<RemoteSource>(sourceRoutes.register, { workspacePath, source }));
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
    <DialogContent showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>{sourceTitles[kind]}</DialogTitle>
        <DialogDescription>{kind === 'http' ? t('输入公网上无需凭证的 HTTPS Parquet 地址。') : t('使用守护进程已配置的连接。')}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="studio-form">
        <FieldGroup>
          <Field><FieldLabel htmlFor="remote-name">{t('来源名称')}</FieldLabel>
            <Input required name="name" id="remote-name" maxLength={255} disabled={pending} />
          </Field>
          {kind === 'http' ? <Field>
            <FieldLabel htmlFor="remote-url">Parquet URL</FieldLabel>
            <Input required name="url" id="remote-url" type="url" maxLength={2048} autoComplete="off" spellCheck={false} disabled={pending} />
            <FieldDescription>{t('本地地址须由操作者在 CLI 中使用 --allow-local 批准。')}</FieldDescription>
          </Field> : <>
            <Field><FieldLabel htmlFor="remote-profile">{t('连接配置名称')}</FieldLabel>
              <Input required name="profile" id="remote-profile" pattern="[A-Z][A-Z0-9_]{0,47}" autoComplete="off" spellCheck={false} disabled={pending} />
              <FieldDescription>{kind === 's3' ? t('例如 PRIVATE，对应 DG_S3_PRIVATE。') : t('例如 REPORTING，对应 DG_POSTGRES_REPORTING。')}</FieldDescription>
            </Field>
            {kind === 's3' ? <>
              <Field><FieldLabel htmlFor="remote-key">{t('S3 对象键')}</FieldLabel>
                <Input required name="key" id="remote-key" maxLength={1024} autoComplete="off" spellCheck={false} disabled={pending} />
              </Field>
              <Field><FieldLabel htmlFor="remote-object-version">{t('S3 VersionId（选填）')}</FieldLabel>
                <Input name="objectVersion" id="remote-object-version" maxLength={1024} autoComplete="off" spellCheck={false} disabled={pending} />
              </Field>
            </> : <>
              <Field><FieldLabel htmlFor="remote-schema">Schema</FieldLabel>
                <Input required name="schema" id="remote-schema" defaultValue="public" maxLength={63} disabled={pending} />
              </Field>
              <Field><FieldLabel htmlFor="remote-table">{t('表名')}</FieldLabel>
                <Input required name="table" id="remote-table" maxLength={63} disabled={pending} />
              </Field>
            </>}
          </>}
        </FieldGroup>
        <ErrorNotice error={error} />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={close}>{t('取消')}</Button>
          <Button type="submit" disabled={pending}>{pending ? t('正在登记…') : t('登记来源')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function RemoteSources({ workspacePath, imported }: { workspacePath: string; imported(version: DatasetVersion): void }) {
  const [sources, setSources] = useState<RemoteSource[]>();
  const [register, setRegister] = useState<SourceKind>();
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState<string>();
  const [preview, setPreview] = useState<{ source: RemoteSource; page: QueryResult }>();

  useEffect(() => {
    let ignore = false;
    void request<RemoteSource[]>(sourceRoutes.list, { workspacePath }).then(
      list => { if (!ignore) setSources(list); },
      cause => { if (!ignore) setError(cause); },
    );
    return () => { ignore = true; };
  }, [workspacePath]);

  async function operate(source: RemoteSource, action: 'preview' | 'import' | 'pin') {
    const input = { workspacePath, sourceId: source.id };
    setPending(source.id);
    setError(null);
    try {
      if (action === 'preview') {
        setPreview(undefined);
        setPreview({ source, page: await request<QueryResult>(sourceRoutes.preview, input) });
      } else {
        imported(await request<DatasetVersion>(sourceRoutes.import, { ...input, ...(action === 'pin' && { mode: 'pin' }) }));
      }
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(undefined);
    }
  }

  return <>
    <Panel title={t('远程来源')} action={<div className="actions">
      <Button variant="outline" disabled={!sources || !!pending} onClick={() => setRegister('http')}>{t('登记 HTTP 文件')}</Button>
      <Button variant="outline" disabled={!sources || !!pending} onClick={() => setRegister('postgres')}>{t('登记 PostgreSQL 表')}</Button>
      <Button variant="outline" disabled={!sources || !!pending} onClick={() => setRegister('s3')}>{sourceTitles.s3}</Button>
    </div>}>
      <ErrorNotice error={error} />
      {sources ? (sources.length ? <DataTable columns={[t('来源'), t('位置'), t('操作')]} rowKeys={sources.map(source => source.id)}
        rows={sources.map(source => [source.name,
          source.kind === 'http' ? <div className="table-detail-cell"><strong>{source.url}</strong>{source.localApproved && <small>{t('操作者已批准本地访问')}</small>}</div>
            : <div className="table-detail-cell"><strong>{source.kind === 's3' ? source.key : `${source.schema}.${source.table}`}</strong>
              <small>{source.kind === 's3' ? 'S3' : 'PostgreSQL'} · {source.profile}</small></div>,
          <div className="actions">
            <Button size="sm" variant="outline" disabled={!!pending} aria-label={t('预览 {0}', source.name)} onClick={() => void operate(source, 'preview')}>{t('预览')}</Button>
            <Button size="sm" disabled={!!pending} aria-label={t('导入固定副本 {0}', source.name)} onClick={() => void operate(source, 'import')}>{t('导入固定副本')}</Button>
            {source.kind === 's3' && <Button size="sm" variant="outline" disabled={!!pending} aria-label={t('固定引用 {0}', source.name)} onClick={() => void operate(source, 'pin')}>{t('固定引用')}</Button>}
            {pending === source.id && <Busy>{t('正在读取来源…')}</Busy>}
          </div>,
        ])} /> : <EmptyState title={t('尚无远程来源')} />) : !error && <Busy />}
    </Panel>
    {preview && <Panel title={t('预览 {0}', preview.source.name)} description={preview.page.hasMore ? t('显示前 25 行。导入时会重新读取来源。') : t('导入时会重新读取来源。')}>
      {preview.page.rows.length ? <DataTable columns={preview.page.columns.map(column => column.name)}
        rows={preview.page.rows.map(row => row.map(value => typeof value === 'string' ? value : JSON.stringify(value)))} />
        : <EmptyState title={t('来源暂无记录')} />}
    </Panel>}
    {register && <Registration workspacePath={workspacePath} kind={register} close={() => setRegister(undefined)} registered={source => {
      setSources(list => [source, ...(list ?? [])]);
      setRegister(undefined);
    }} />}
  </>;
}
