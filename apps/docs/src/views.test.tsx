import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { architecturePaths, roles, workflows } from './design.ts';
import { ViewTabs } from './view-tabs.tsx';

test('design panels expose named tabs and switch to the requested view', async () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true });
  const { window } = dom;
  Object.assign(globalThis, {
    window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  });
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.Element.prototype.checkVisibility = () => true;
  window.Element.prototype.getAnimations = () => [];
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { createAgent } = await import('@ui-sdk/react/agent');
  const agent = createAgent();
  const container = window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);

  try {
    for (const [label, items] of [
      ['产品角色', roles], ['架构请求路径', architecturePaths], ['Run 结果', workflows],
    ] as const) {
      await act(async () => {
        root.render(<ViewTabs key={label} label={label} initial={items[0].id} items={items.map(({ id, label }) => ({ id, label, content: `面板 ${id}` }))} />);
      });
      const list: Element | null = container.querySelector('[role="tablist"]');
      assert.equal(list?.getAttribute('aria-label'), label);
      const entry = agent.snapshot().find((item) => !item.offPage && item.label === label);
      assert.ok(entry?.actions.includes('setValue'), `Agent cannot select a tab in ${label}`);

      for (const item of items) {
        await act(async () => {
          const result = await agent.act({ steps: [{ ref: label, action: 'setValue', args: [item.label] }] });
          assert.ok(result.ok, result.error?.message);
        });
        assert.equal(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent, item.label);
        assert.equal(container.querySelector('[role="tabpanel"]:not([hidden])')?.textContent, `面板 ${item.id}`);
      }
    }
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
