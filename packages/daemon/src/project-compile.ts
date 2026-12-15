import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '@data-governor/protocol';
import { build } from 'esbuild';

const localRequire = createRequire(import.meta.url);
const directory = dirname(fileURLToPath(import.meta.url));

const worker = String.raw`
import React from 'react';
import Reconciler from 'react-reconciler';
import { ConcurrentRoot, DefaultEventPriority, NoEventPriority } from 'react-reconciler/constants';
import View from 'project-view';

const callbacks = new Map();
const events = ['onClick', 'onChange', 'onInput'];
let nextId = 0;
let priority = NoEventPriority;
const root = { children: [] };

function remove(parent, child) {
  const index = parent.children.indexOf(child);
  if (index >= 0) parent.children.splice(index, 1);
}
function insert(parent, child, before) {
  remove(parent, child);
  if (before) parent.children.splice(parent.children.indexOf(before), 0, child);
  else parent.children.push(child);
}
function snapshot(node) {
  if (node.text != null) return node.text;
  const { children, ref, ...props } = node.props;
  for (const name of events) {
    if (typeof props[name] === 'function') {
      callbacks.set(node.id + ':' + name, props[name]);
      props[name] = true;
    }
  }
  return { tag: node.tag, id: node.id, props, children: node.children.map(snapshot) };
}
function send() {
  callbacks.clear();
  postMessage(JSON.stringify(root.children.map(snapshot)));
}
const fail = () => postMessage('error');
const renderer = Reconciler({
  isPrimaryRenderer: true,
  supportsMutation: true,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  getRootHostContext: () => ({}),
  getChildHostContext: context => context,
  getPublicInstance: () => null,
  getCurrentUpdatePriority: () => priority,
  setCurrentUpdatePriority: value => { priority = value; },
  resolveUpdatePriority: () => priority || DefaultEventPriority,
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  prepareForCommit: () => null,
  resetAfterCommit: send,
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  createTextInstance: text => ({ text }),
  createInstance: (tag, props) => ({ tag, props, id: ++nextId, children: [] }),
  appendInitialChild: insert,
  appendChild: insert,
  appendChildToContainer: insert,
  insertBefore: insert,
  insertInContainerBefore: insert,
  removeChild: remove,
  removeChildFromContainer: remove,
  detachDeletedInstance: () => {},
  commitUpdate: (node, tag, previous, props) => { node.props = props; },
  commitTextUpdate: (node, previous, text) => { node.text = text; },
  clearContainer: container => { container.children = []; },
});
const container = renderer.createContainer(root, ConcurrentRoot, null, false, null, '', fail, fail, fail, null);
let started = false;
self.onunhandledrejection = fail;
self.onmessage = ({ data }) => {
  if (!started && Array.isArray(data.rows)) {
    started = true;
    renderer.updateContainer(React.createElement(View, { rows: data.rows }), container, null, null);
  } else if (data.event) {
    const callback = callbacks.get(data.id + ':' + data.event);
    if (callback) callback({ target: data.target, currentTarget: data.target });
  }
};
setInterval(() => postMessage('alive'), 500);
`;

const frame = String.raw`
const tags = new Set(['div','span','p','strong','em','b','i','small','code','pre','br','hr',
  'h1','h2','h3','h4','section','header','article','main','footer','ul','ol','li','dl','dt','dd',
  'table','thead','tbody','tfoot','tr','th','td','caption','label','button','input','select','option','textarea']);
const attrs = new Set(['title','aria-label','aria-live','placeholder','min','max','step','colSpan','rowSpan']);
const styles = new Set(['color','backgroundColor','fontSize','fontWeight','lineHeight','textAlign','display',
  'gap','gridTemplateColumns','padding','margin','borderRadius','borderColor','width','height','flexDirection']);
const events = { onClick: 'click', onInput: 'input', onChange: 'change' };
let channel;
let worker;
let monitor;
let ready = false;
let nodes = 0;
let last = performance.now();
let intervalStart = last;
let updates = 0;
const root = document.getElementById('view');

function fail() {
  clearInterval(monitor);
  worker?.terminate();
  root.replaceChildren();
  channel.postMessage({ type: 'error' });
  channel.close();
}
function draw(node, depth) {
  if (++nodes > 2000 || depth > 24) throw Error();
  if (typeof node === 'string') return document.createTextNode(node);
  if (!tags.has(node.tag) || !Number.isSafeInteger(node.id) || !Array.isArray(node.children)) throw Error();
  const element = document.createElement(node.tag);
  element.dataset.node = String(node.id);
  for (const child of node.children) element.append(draw(child, depth + 1));
  for (const [key, value] of Object.entries(node.props)) {
    if (value == null) continue;
    if (Object.hasOwn(events, key) && value === true) {
      const event = key === 'onChange' && element.matches('input:not([type=checkbox]),textarea') ? 'input' : events[key];
      element.addEventListener(event, () => {
        const target = { value: element.value, checked: element.checked };
        worker.postMessage({ id: node.id, event: key, target });
      });
    } else if (attrs.has(key) && ['string','number'].includes(typeof value)) {
      element.setAttribute(key, String(value));
    } else if (key === 'style' && typeof value === 'object') {
      for (const [name, setting] of Object.entries(value)) {
        if (!styles.has(name) || !/^[a-zA-Z0-9#.,% ()-]{1,80}$/.test(String(setting))) throw Error();
        const pixels = typeof setting === 'number' && !['fontWeight','lineHeight'].includes(name);
        element.style[name] = String(setting) + (pixels ? 'px' : '');
      }
    } else if (key === 'type' && ['button','checkbox','text','number','range','search'].includes(value)) {
      element.type = value;
    } else if (key === 'value' && element.matches('input,select,option,textarea,button')) {
      element.value = String(value);
    } else if (key === 'disabled' || key === 'checked') {
      element[key] = Boolean(value);
    } else {
      throw Error();
    }
  }
  return element;
}
function render(data) {
  const now = performance.now();
  if (now - intervalStart >= 1000) {
    intervalStart = now;
    updates = 0;
  }
  if (typeof data !== 'string' || data.length > 524288 || ++updates > 100) throw Error();
  if (data === 'alive') {
    last = now;
    return;
  }
  const active = document.activeElement;
  const selected = active.dataset.node;
  nodes = 0;
  const rendered = JSON.parse(data).map(item => draw(item, 1));
  root.replaceChildren(...rendered);
  if (selected) {
    const restored = root.querySelector('[data-node="' + selected + '"]');
    restored?.focus({ preventScroll: true });
    if (restored && active.selectionStart != null && restored.selectionStart != null) {
      restored.setSelectionRange(active.selectionStart, active.selectionEnd);
    }
  }
  if (!ready) {
    ready = true;
    channel.postMessage({ type: 'ready' });
  }
}
window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.type !== 'init' || channel || event.ports.length !== 1) return;
  channel = event.ports[0];
  channel.onmessage = ({ data }) => {
    if (worker || !Array.isArray(data?.rows) || data.rows.length > 1000) return fail();
    try {
      if (!data.rows.every(Array.isArray) || JSON.stringify(data.rows).length > 2097152) return fail();
      const url = URL.createObjectURL(new Blob([binary], {type:'text/javascript'}));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = ({ data }) => { try { render(data); } catch { fail(); } };
      last = performance.now();
      monitor = setInterval(() => { if (performance.now() - last > 3000) fail(); }, 500);
      worker.postMessage({ rows: data.rows });
    } catch { fail(); }
  };
});
`;

export async function compileProjectView(source: string): Promise<{ html: string }> {
  if (typeof source !== 'string' || !source.trim() || source.length > 5000) {
    throw new AppError('INVALID_ARGUMENT', 'TSX 源码应包含 1 至 5,000 个字符。');
  }
  const bundle = await build({
    stdin: { contents: worker, resolveDir: directory, sourcefile: 'renderer.js' },
    write: false, bundle: true, platform: 'browser', format: 'iife', target: 'es2022',
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    banner: { js: `Object.defineProperty(globalThis, 'Worker', { value: undefined, configurable: false, writable: false });` },
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' }, minify: true,
    logLevel: 'silent', legalComments: 'inline',
    plugins: [{ name: 'isolated-project', setup(context) {
      context.onResolve({ filter: /.*/, namespace: 'project' }, args => {
        if (args.kind === 'import-statement' && (args.path === 'react' || args.path === 'react/jsx-runtime')) {
          return { path: localRequire.resolve(args.path) };
        }
        return { errors: [{ text: '组件仅支持静态导入 React。' }] };
      });
      context.onResolve({ filter: /^project-view$/ }, () => ({ namespace: 'project', path: 'View.tsx' }));
      context.onLoad({ filter: /.*/, namespace: 'project' }, () => ({ contents: source, loader: 'tsx' }));
    } }],
  }).catch(error => {
    const first = error.errors?.[0];
    if (!first) throw error;
    const line = first.location?.line;
    throw new AppError('INVALID_ARGUMENT', `TSX 编译失败${line ? `（第 ${line} 行）` : ''}。${first.text}`);
  });
  const code = Buffer.from(bundle.outputFiles[0].contents).toString('base64');
  const nonce = randomBytes(18).toString('base64');
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; worker-src blob:; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  return { html: `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<style>body{font:14px/1.55 system-ui,sans-serif;color:#18181b;overflow-wrap:anywhere}button,input,select{font:inherit}td,th{padding:4px 8px;border-bottom:1px solid #e4e4e7}table{border-collapse:collapse}</style>
</head><body><div id="view"></div><script nonce="${nonce}">
const binary = Uint8Array.from(atob('${code}'), character => character.charCodeAt(0));
${frame}</script></body></html>` };
}
