import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { DatasetVersion } from '@data-governor/protocol';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icon } from './icons';

export function Catalog({ datasets, selected, name, select }: {
  datasets: DatasetVersion[];
  selected?: string;
  name: string;
  select(version: DatasetVersion): void;
}) {
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [focused, setFocused] = useState<string>();
  const tree = useRef<HTMLUListElement>(null);
  const term = filter.trim().toLocaleLowerCase();
  const matches = datasets.filter(item => `${name} ${item.name}`.toLocaleLowerCase().includes(term));
  const open = expanded;
  const keys = ['root', ...(open ? matches.map(item => item.datasetId) : [])];
  const tabStop = [focused, selected].find(key => key !== undefined && keys.includes(key)) ?? 'root';

  function handleKey(event: KeyboardEvent, key: string) {
    const position = keys.indexOf(key);
    let next: string | undefined;
    switch (event.key) {
      case 'ArrowDown': next = keys[position + 1]; break;
      case 'ArrowUp': next = keys[position - 1]; break;
      case 'Home': next = keys[0]; break;
      case 'End': next = keys.at(-1); break;
      case 'ArrowRight':
        if (key === 'root') {
          if (open) next = keys[1];
          else setExpanded(true);
        }
        break;
      case 'ArrowLeft':
        if (key !== 'root') next = 'root';
        else setExpanded(false);
        break;
      default: return;
    }
    event.preventDefault();
    if (next) tree.current?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(next)}"]`)?.focus();
  }

  function treeItem(key: string) {
    return {
      role: 'treeitem',
      'data-tree-key': key,
      tabIndex: tabStop === key ? 0 : -1,
      onFocus: () => setFocused(key),
      onKeyDown: (event: KeyboardEvent) => handleKey(event, key),
    };
  }

  return <aside className="catalog-rail" aria-labelledby="catalog-heading">
    <h2 id="catalog-heading">数据目录</h2>
    <label className="catalog-search">
      <Icon name="search" />
      <Input type="search" placeholder="搜索数据集" aria-label="搜索目录" value={filter} onChange={event => {
        setFilter(event.target.value);
        setExpanded(true);
      }} />
    </label>
    {matches.length ? <ul ref={tree} role="tree" aria-label="数据资源" className="catalog-tree">
      <li role="none">
        <Button {...treeItem('root')} variant="ghost" className="tree-item" aria-expanded={open} aria-owns={open ? 'catalog-datasets' : undefined}
          onClick={() => setExpanded(!expanded)}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} data-icon="inline-start" />
          <Icon name="database" data-icon="inline-start" /><span>{name}</span>
        </Button>
        {open && <ul role="group" id="catalog-datasets" className="catalog-branch">
          {matches.map(version => <li key={version.datasetId} role="none">
            <Button {...treeItem(version.datasetId)} variant="ghost" className="tree-item tree-table"
              title={version.name} aria-selected={version.datasetId === selected} onClick={() => select(version)}>
              <Icon name="table" data-icon="inline-start" /><span>{version.name}</span>
            </Button>
          </li>)}
        </ul>}
      </li>
    </ul> : <p className="catalog-empty">{term ? '未找到匹配的数据集' : '尚无数据集'}</p>}
  </aside>;
}
