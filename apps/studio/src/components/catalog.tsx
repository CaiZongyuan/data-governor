import { t } from '@data-governor/ui/locale';
import { useState } from 'react';
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from '@ui-sdk/react/tree';
import type { DatasetVersion } from '@data-governor/protocol';
import { Input } from '@/components/ui/input';
import { Icon } from './icons';

const root = 'workspace';

export function Catalog({ datasets, selected, name, select }: {
  datasets: DatasetVersion[];
  selected?: string;
  name: string;
  select(version: DatasetVersion): void;
}) {
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState([root]);
  const term = filter.trim().toLocaleLowerCase();
  const matches = datasets.filter(item => `${name} ${item.name}`.toLocaleLowerCase().includes(term));

  function openDataset(id: string | null) {
    const version = matches.find(item => item.datasetId === id);
    if (version) select(version);
  }

  return <aside className="catalog-rail" aria-labelledby="catalog-heading">
    <h2 id="catalog-heading">{t('数据目录')}</h2>
    <label className="catalog-search">
      <Icon name="search" />
      <Input type="search" placeholder={t('搜索数据集')} aria-label={t('搜索目录')} value={filter} onValueChange={value => {
        setFilter(value);
        setExpanded([root]);
      }} />
    </label>
    {matches.length ? <Tree aria-label={t('数据资源')} className="catalog-tree" value={selected ?? null}
      activation="manual" expanded={expanded} onExpandedChange={setExpanded} onAction={value => {
        if (value === selected) openDataset(value);
      }} onValueChange={openDataset}>
      <TreeItem value={root} label={name}>
        <TreeItemLabel className="tree-item">
          <TreeItemIndicator><Icon name={expanded.includes(root) ? 'chevron-down' : 'chevron-right'} /></TreeItemIndicator>
          <Icon name="database" /><span>{name}</span>
        </TreeItemLabel>
        <TreeGroup className="catalog-branch">
          {matches.map(version => <TreeItem key={version.datasetId} value={version.datasetId} label={version.name}>
            <TreeItemLabel className="tree-item tree-table" title={version.name}>
              <Icon name="table" /><span>{version.name}</span>
            </TreeItemLabel>
          </TreeItem>)}
        </TreeGroup>
      </TreeItem>
    </Tree> : <p className="catalog-empty">{term ? t('未找到匹配的数据集') : t('尚无数据集')}</p>}
  </aside>;
}
