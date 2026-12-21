import { t } from '@data-governor/ui/locale';
import { useEffect, useState } from 'react';
import type { ViewBlock } from '@data-governor/protocol/project';
import type { SavedDashboard } from '@data-governor/protocol/dashboard';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { Icon } from '@/components/icons';
import { Busy, ErrorNotice } from '@/components/studio-ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { dashboardApi } from '@/dashboard/api';
import { Choice, options, TextField } from '@/dashboard/controls';
import { ResourceLink, type Destination } from '@/navigation';

type Resource = NonNullable<ViewBlock['resource']>;
const labels = { query: t('已保存查询'), dashboard: t('数据看板'), asset: t('资产') };

export function LocalReference({ block }: { block: ViewBlock }) {
  const ref = block.resource;
  if (!ref) return null;
  const to: Destination = ref.kind === 'asset'
    ? { view: 'assets', resourceId: ref.id, versionId: ref.versionId }
    : { view: ref.kind === 'query' ? 'queries' : 'dashboard', resourceId: ref.id, revision: ref.revision };
  return <ResourceLink className="text-link" to={to} aria-label={t('打开{0}「{1}」', labels[ref.kind], block.title)}>
    {t('打开')}{labels[ref.kind]} <Icon name="arrow-up-right" />
  </ResourceLink>;
}

function Picker({ data, add }: { data: WorkspaceContents; add(block: ViewBlock): void }) {
  const workspacePath = data.workspace.path;
  const [kind, setKind] = useState<Resource['kind']>('query');
  const [selected, setSelected] = useState<string | null>(null);
  const [dashboards, setDashboards] = useState<SavedDashboard[]>();
  const [revision, setRevision] = useState('');
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (kind !== 'dashboard' || dashboards) return;
    let active = true;
    void dashboardApi(workspacePath).list().then(items => {
      if (active) setDashboards(items);
    }, cause => { if (active) setError(cause); });
    return () => { active = false; };
  }, [workspacePath, kind, dashboards]);
  const queries = data.queries.map(item => ({
    value: `${item.id}:${item.revision}`, label: `${item.name} · r${item.revision}`, title: item.name,
    ref: { kind: 'query', id: item.id, revision: item.revision } as const,
  }));
  const assets = [
    ...data.exports.map(item => ({ id: item.manifest.id, version: item.manifest.data, direction: t('已导出') })),
    ...data.imports.map(item => ({ id: item.assetId, version: item.version, direction: t('已导入') })),
  ].map(({ id, version, direction }) => ({
    value: `${id}:${version.id}`, label: `${direction} · ${version.name} v${version.version} · ${id.slice(0, 8)}`, title: version.name,
    ref: { kind: 'asset', id, versionId: version.id } as const,
  }));
  const boards = (dashboards ?? []).map(item => ({ value: item.id, label: t('{0} · 最新 r{1}', item.name, item.revision) }));
  const items = { query: queries, asset: assets, dashboard: boards }[kind];
  const dashboard = dashboards?.find(item => item.id === selected);
  function include(resource: Resource, name: string, detail: string) {
    add({ id: crypto.randomUUID(), type: 'text', locked: false, width: 3, title: name.slice(0, 180),
      text: t('{0} · 仅在来源工作区打开', detail), resource });
  }
  async function submit() {
    if (busy || !selected) return;
    if (kind !== 'dashboard') {
      const entry = (kind === 'asset' ? assets : queries).find(item => item.value === selected);
      if (entry) include(entry.ref, entry.title, entry.label);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const saved = await dashboardApi(workspacePath).get(selected, Number(revision));
      include({ kind: 'dashboard', id: saved.id, revision: saved.revision }, saved.name, `${saved.name} · r${saved.revision}`);
    } catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  return <form className="studio-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <Choice label={t('资源类型')} value={kind} disabled={busy} items={options(labels)} onChange={value => {
      setKind(value as Resource['kind']);
      setSelected(null);
      setError(undefined);
    }} />
    <ErrorNotice error={error} />
    {kind === 'dashboard' && !dashboards ? !error && <Busy /> : !items.length ? <p>{t('当前工作区暂无')}{labels[kind]}。</p> :
      <Choice label={t('选择资源')} items={items} value={selected} disabled={busy} onChange={value => {
        setSelected(value);
        setRevision(String(dashboards?.find(item => item.id === value)?.revision ?? ''));
        setError(undefined);
      }} />}
    {kind === 'dashboard' && dashboard && <TextField type="number" label={t('固定看板修订')} min={1} max={dashboard.revision}
      required step={1} value={revision} disabled={busy} onValueChange={setRevision} />}
    <Button type="submit" disabled={busy || !selected}>{t('加入当前页面')}</Button>
  </form>;
}

export function ResourcePicker({ data, add }: { data: WorkspaceContents; add(block: ViewBlock): void }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="outline" onClick={() => setOpen(true)}><Icon name="folder-open" />{t('加入已有资源')}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t('加入已有资源')}</DialogTitle><DialogDescription>{t('固定当前工作区的查询、看板或资产版本。')}</DialogDescription></DialogHeader>
        {open && <Picker data={data} add={block => { add(block); setOpen(false); }} />}
      </DialogContent>
    </Dialog>
  </>;
}
