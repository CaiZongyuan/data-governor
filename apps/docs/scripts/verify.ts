import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { sample } from '../../../examples/synthetic/fixture.ts';
import { publicPages } from '../public-manifest.ts';
import { distRoot, repoRoot, siteBase } from '../site.ts';
import { architecturePaths, roles, workflows } from '../src/design.ts';
import { resourceConnections, resourceNodes, systemConnections, systemNodes } from '../src/graph-model.ts';

type HtmlNode = DefaultTreeAdapterTypes.Node;
const origin = 'https://docs.invalid';
const pages = new Map<string, { ids: Set<string>; references: string[] }>();

for (const file of await readdir(distRoot, { recursive: true })) {
  const name = file.replaceAll('\\', '/');
  if (!name.endsWith('.html') || name === '404.html') continue;
  const path = `/${name.replace(/index\.html$/, '')}`;
  const document = parse(await readFile(resolve(distRoot, file), 'utf8'));
  const nodes: HtmlNode[] = [document];
  const ids = new Set<string>();
  const references: string[] = [];
  for (const node of nodes) {
    if ('childNodes' in node) nodes.push(...node.childNodes);
    if (!('tagName' in node)) continue;
    for (const attr of node.attrs) {
      if (attr.name === 'id') ids.add(attr.value);
      if (attr.name === 'href' || attr.name === 'src') references.push(attr.value);
    }
  }
  pages.set(path, { ids, references });
}

assert.deepEqual([...pages.keys()].sort(), publicPages.map(({ route }) => route).sort(), 'Published HTML must match the public manifest');

const checkedAssets = new Set<string>();
async function verifyLink(route: string, link: string) {
  const url = new URL(link, `${origin}${siteBase}${route.slice(1)}`);
  if (url.origin !== origin) return;
  assert.ok(url.pathname.startsWith(siteBase), `${route}: ${link} escapes ${siteBase}`);
  const path = `/${decodeURIComponent(url.pathname.slice(siteBase.length))}`.replace(/\/index\.html$/, '/');
  const target = pages.get(path);
  if (target) {
    assert.ok(!url.hash || target.ids.has(decodeURIComponent(url.hash.slice(1))), `${route}: missing anchor ${link}`);
  } else if (!checkedAssets.has(path)) {
    const file = await stat(resolve(distRoot, `.${path}`)).catch(() => undefined);
    assert.ok(file?.isFile(), `${route}: missing page or asset ${link}`);
    checkedAssets.add(path);
  }
}

for (const [route, { references }] of pages) {
  for (const link of references) await verifyLink(route, link);
}

const interactiveLinks = [
  ...architecturePaths.map(({ reading }) => reading),
  ...roles.map(({ route }) => route),
  ...workflows.map(({ decision }) => decision),
  ...systemNodes.map(({ route }) => route),
  ...resourceNodes.map(({ route }) => route),
];
for (const link of interactiveLinks) await verifyLink('/', `${siteBase}${link.slice(1)}`);
for (const [nodes, edges] of [[systemNodes, systemConnections], [resourceNodes, resourceConnections]] as const) {
  const ids = new Set(nodes.map(({ id }) => id));
  assert.equal(ids.size, nodes.length, 'Graph node IDs must be unique');
  for (const { path } of nodes) assert.ok((await stat(resolve(repoRoot, path))).isFile(), path);
  for (const { from, to } of edges) assert.ok(ids.has(from) && ids.has(to), `Graph edge ${from} → ${to} must connect existing nodes`);
}
for (const screen of ['dataset', 'run', 'dashboard', 'asset']) {
  await verifyLink('/', `${siteBase}studio/${screen}.webp`);
}

const cli = await readFile(resolve(repoRoot, 'packages/cli/src/cli.ts'), 'utf8');
const help = cli.slice(cli.indexOf('const help = `'), cli.indexOf('function usage('));
const commands = [...help.matchAll(/^  open-data ([\w-]+)(?: ([\w|-]+))?/gm)].flatMap(([, prefix, tail]) => (
  tail ? tail.split('|').map((verb) => `${prefix} ${verb}`) : [prefix]
));
const reference = await readFile(resolve(repoRoot, 'docs/reference/cli.md'), 'utf8');
const entries = [...reference.matchAll(/^\| `([\w -]+)` \|/gm)].map(([, name]) => name);
assert.deepEqual(entries.sort(), commands.sort(), 'CLI Reference must cover the help entries');

const example = fromMarkdown(await readFile(resolve(repoRoot, 'docs/guides/governance.md'), 'utf8'));
const blocks = example.children.flatMap((node) => node.type === 'code' ? [node] : []);
assert.deepEqual(blocks.filter(({ lang }) => lang === 'sql').map(({ value }) => value), [sample.transform, sample.query]);
assert.deepEqual(blocks.filter(({ lang }) => lang === 'json').map(({ value }) => JSON.parse(value)), [sample.contract]);

console.log(`Verified ${pages.size} public pages, internal links and anchors, ${entries.length} CLI entries, and the documented sample.`);
