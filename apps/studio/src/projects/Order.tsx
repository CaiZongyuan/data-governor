import { t } from '@data-governor/ui/locale';
import { createChange, createReorder, definePrimitive, type ReorderDraft } from '@ui-sdk/core';
import { createParts } from '@ui-sdk/react/primitive';
import type { ViewBlock } from '@data-governor/protocol/project';

interface OrderOptions {
  value: string[];
  onValueChange(value: string[]): void;
}

const order = definePrimitive({
  name: 'project-order',
  options: { value: 'list', onValueChange: 'callback' },
  controlled: ['value'],
  state: (options: OrderOptions) => ({ value: options.value, moving: null as ReorderDraft | null }),
  sync: options => ({ value: options.value }),
  api: context => {
    const change = createChange(context);
    return { reorder: createReorder(context, {
      slot: 'item', key: 'value', draft: 'moving', preview: true,
      set: (value, details) => change('value', value, details),
    }) };
  },
  slots: slot => ({
    root: slot<{}, { order: string[] }>({ state: (state, { api }) => ({ order: api.reorder.order(state) }) }),
    item: slot<{ value: string }>({
      props: { value: 'string' },
      attrs: (state, part) => ({
        type: 'button', 'data-moving': part.api.reorder.moving(state, part.key) ? '' : undefined,
      }),
      on: {
        keydown: (event, { api, key }) => api.reorder.keydown(event, key),
        pointerdown: (event, { api, key }) => api.reorder.pointerdown(event, key),
      },
      bind: (element, part) => part.api.reorder.bind(element, part),
    }),
  }),
});

const { Root, Item } = createParts(order, { root: 'div', item: 'button' });

export function Order({ blocks, change }: { blocks: ViewBlock[]; change(blocks: ViewBlock[]): void }) {
  const items = new Map(blocks.map(block => [block.id, block]));
  return <details><summary>{t('调整组件顺序')}</summary>
    <Root className="project-order" value={blocks.map(block => block.id)} onValueChange={ids => change(ids.map(id => items.get(id)!))}>
      {state => state.order.map(id => {
        const block = items.get(id)!;
        return <Item key={id} value={id} disabled={block.locked} aria-label={t('移动{0}', block.title)} title={t('空格选取，上下键移动，再按空格放下')}>
          {block.title}{block.locked && ` ${t('· 已锁定')}`}
        </Item>;
      })}
    </Root>
  </details>;
}
