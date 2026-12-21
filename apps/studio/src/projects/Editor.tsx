import { t } from '@data-governor/ui/locale';
import { useState } from 'react';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import type { Project, ProjectView, ViewBlock } from '@data-governor/protocol/project';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { componentCatalog, fieldName, ProjectRenderer } from '@data-governor/view-sdk';
import { isChart } from '@data-governor/protocol/project';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icons';
import { Choice, options, TextField } from '@/dashboard/controls';
import { Order } from './Order';
import { extensions } from './Sandbox';
import { ResourcePicker } from './Resources';

export function pageOptions(views: ProjectView[]) {
  const counts = new Map<string, number>();
  return views.map(view => {
    const ordinal = (counts.get(view.title) ?? 0) + 1;
    counts.set(view.title, ordinal);
    return { value: view.id, label: ordinal > 1 ? `${view.title} (${ordinal})` : view.title };
  });
}

export function useEditing() {
  const [snapshots, setSnapshots] = useState<Project[]>([]);
  const [index, setIndex] = useState(0);
  const undo = () => setIndex(current => Math.max(0, current - 1));
  const redo = () => setIndex(current => Math.min(snapshots.length - 1, current + 1));
  const back = index > 0;
  const forward = index < snapshots.length - 1;
  useShortcut('mod+z', undo, { allowInInput: false, when: () => back });
  useShortcut('mod+shift+z mod+y', redo, { allowInInput: false, when: () => forward });
  function change(project: Project) {
    setSnapshots([...snapshots.slice(0, index + 1), project]);
    setIndex(index + 1);
  }
  function start(project?: Project) {
    setSnapshots(project ? [project] : []);
    setIndex(0);
  }
  return { draft: snapshots[index], original: snapshots[0], start, change, back, forward, undo, redo };
}

function Inspector({ project, block, change, remove }: {
  project: Project; block: ViewBlock; change(next: ViewBlock): void; remove(): void;
}) {
  const findings = project.analyses.flatMap(item => item.findings);
  const source = findings.find(item => item.id === block.findingId);
  const fields = (source?.result.columns ?? []).map(column => ({ value: column.name, label: fieldName(column.name) }));
  const chart = isChart(block.type);
  const fieldIndex = source?.result.columns.findIndex(column => column.name === block.filter?.field) ?? -1;
  const values = new Set(source?.result.rows.map(row => String(row[fieldIndex])));
  const sample = t('export default function View({rows}) { return <p>共 {rows.length} 行证据</p> }');
  function changeType(type: ViewBlock['type']) {
    const next: ViewBlock = { ...block, type };
    if (type !== 'text') {
      delete next.resource;
      delete next.restock;
    }
    if (type !== 'text') next.findingId ??= findings[0]?.id;
    if (type === 'extension') {
      next.extension = 'sandbox-tsx';
      next.text = sample;
    } else delete next.extension;
    if (type !== 'extension' && type !== 'text') delete next.text;
    if (type === 'table' || type === 'comparison' || type === 'evidence') next.width = 3;
    change(next);
  }
  return <div className="project-inspector">
    <div className="actions">
      <strong>{block.title || t('未命名组件')}</strong>
      <Button size="sm" variant="outline" onClick={() => change({ ...block, locked: !block.locked })}>{block.locked ? t('解除锁定') : t('锁定组件')}</Button>
      <Button size="sm" variant="ghost" disabled={block.locked} onClick={remove}><Icon name="x" />{t('删除组件')}</Button>
    </div>
    {!block.locked && <div className="project-fields">
      <TextField label={t('组件标题')} maxLength={180} value={block.title} onValueChange={title => change({ ...block, title })} />
      <Choice label={t('显示方式')} value={block.type} items={options(componentCatalog)} onChange={type => changeType(type as ViewBlock['type'])} />
      {block.type === 'extension' && <Choice label={t('扩展包')} value={block.extension ?? null}
        items={extensions.map(item => ({ value: item.id, label: item.name }))}
        onChange={extension => change({ ...block, extension, text: extension === 'sandbox-tsx' ? sample : undefined })} />}
      <Choice label={t('组件宽度')} value={String(block.width)} items={options({ 1: t('一列'), 2: t('两列'), 3: t('整行') })}
        onChange={width => change({ ...block, width: Number(width) as ViewBlock['width'] })} />
      {block.type !== 'text' && <>
        <Choice label={t('分析发现')} value={block.findingId ?? null} items={findings.map(item => ({ value: item.id, label: item.title }))}
          onChange={findingId => change({ ...block, findingId, field: undefined, dimension: undefined, filter: undefined, unit: undefined })} />
        {chart && <Choice label={block.type === 'scatter' ? t('横轴') : t('维度')} value={block.dimension ?? null} items={fields} onChange={dimension => change({ ...block, dimension })} />}
        {(chart || block.type === 'metric') && <>
          <Choice label={t('数值列')} value={block.field ?? null} items={fields} onChange={field => change({ ...block, field })} />
          <Choice label={t('单位')} value={block.unit ?? null} items={options({ cents: t('分换算为元'), number: t('数字'), percent: t('百分比') })}
            onChange={unit => change({ ...block, unit: unit as ViewBlock['unit'] })} />
        </>}
        <Choice label={t('筛选列')} value={block.filter?.field ?? ''} items={[{ value: '', label: t('全部记录') }, ...fields]}
          onChange={field => change({ ...block, filter: field ? { field, value: String(source?.result.rows[0]?.[fields.findIndex(item => item.value === field)] ?? '') } : undefined })} />
        {block.filter && <Choice label={t('筛选值')} value={block.filter.value} items={[...values].map(value => ({ value, label: value }))}
          onChange={value => change({ ...block, filter: { field: block.filter!.field, value } })} />}
      </>}
      {(block.type === 'text' || block.extension === 'sandbox-tsx') && <label className="project-source">{block.type === 'extension' ? t('React / TSX 源码') : t('说明文字')}
        <textarea value={block.text ?? ''} rows={4} maxLength={5000} onChange={event => change({ ...block, text: event.target.value })} />
      </label>}
    </div>}
  </div>;
}

export function Editor({ data, edit, initialPage, initialBlock, preview, busy, close }: {
  data: WorkspaceContents;
  edit: ReturnType<typeof useEditing>; initialPage?: string; initialBlock?: string; preview(page: string): void; busy: boolean; close(): void;
}) {
  const { draft, change } = edit;
  const [page, setPage] = useState(initialPage);
  const [active, setActive] = useState(initialBlock);
  const [warning, setWarning] = useState('');
  const view = draft.views.find(item => item.id === page) ?? draft.views[0];
  const selected = view?.blocks.find(item => item.id === active) ?? view?.blocks[0];
  function updateView(updated: ProjectView) {
    change({ ...draft, views: draft.views.map(item => item.id === updated.id ? updated : item) });
  }
  function updateBlocks(blocks: ViewBlock[]) {
    const moved = view.blocks.find((block, index) => block.locked && block.id !== blocks[index]?.id);
    if (moved) { setWarning(t('「{0}」已锁定，移动或删除会改变它的位置。', moved.title)); return; }
    setWarning('');
    updateView({ ...view, blocks });
  }
  function addPage() {
    const next: ProjectView = { id: crypto.randomUUID(), title: t('{0} · 副本', view.title), version: 1,
      blocks: view.blocks.map(block => ({ ...block, id: crypto.randomUUID(), locked: false })) };
    change({ ...draft, views: [...draft.views, next] });
    setPage(next.id);
  }
  function addBlock(block: ViewBlock) {
    updateBlocks([...view.blocks, block]);
    setActive(block.id);
  }
  return <fieldset className="project-edit" disabled={busy}>
    <div className="actions">
      <Button variant="outline" size="icon" title={t('撤销')} aria-label={t('撤销')} disabled={!edit.back} onClick={edit.undo}><Icon name="rotate-ccw" /></Button>
      <Button variant="outline" size="icon" title={t('重做')} aria-label={t('重做')} disabled={!edit.forward} onClick={edit.redo}><Icon className="icon -scale-x-100" name="rotate-ccw" /></Button>
      <Button variant="outline" onClick={addPage}><Icon name="plus" />{t('另存页面')}</Button>
      <Button variant="outline" onClick={() => addBlock({ id: crypto.randomUUID(), title: t('调查说明'), text: '', type: 'text', width: 3, locked: false })}><Icon name="plus" />{t('添加组件')}</Button>
      <ResourcePicker data={data} add={addBlock} />
      <Button variant="ghost" onClick={close}>{t('退出编辑')}</Button>
      <Button onClick={() => preview(view.id)}>{t('预览变更')}</Button>
    </div>
    <div className="project-fields">
      <TextField label={t('项目名称')} maxLength={180} value={draft.name} onValueChange={name => change({ ...draft, name })} />
      <Choice label={t('当前页面')} value={view.id} items={pageOptions(draft.views)} onChange={setPage} />
      <TextField label={t('页面标题')} maxLength={180} value={view.title} onValueChange={title => updateView({ ...view, title })} />
    </div>
    <div className="actions"><Order blocks={view.blocks} change={updateBlocks} />
      <Button variant="ghost" size="sm" disabled={draft.views.length === 1 || view.blocks.some(block => block.locked)}
        onClick={() => change({ ...draft, views: draft.views.filter(item => item.id !== view.id) })}>{t('删除本页')}</Button></div>
    {warning && <p role="alert" className="status-warn">{warning}</p>}
    {selected && <Inspector project={draft} block={selected}
      remove={() => updateBlocks(view.blocks.filter(block => block.id !== selected.id))}
      change={next => updateBlocks(view.blocks.map(block => block.id === next.id ? next : block))} />}
    <ProjectRenderer editing project={draft} viewId={view.id} onSelect={selection => setActive(selection.componentId)} selectedId={selected?.id} extensions={extensions}
      tools={block => <Button className="edit-block" onClick={() => setActive(block.id)} aria-label={t('编辑{0}', block.title)}>{t('编辑')}</Button>} />
  </fieldset>;
}
