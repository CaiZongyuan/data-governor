import { copyFile, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { publicPages } from '../public-manifest.ts';
import { appRoot, generatedRoot, repoRoot, sourceUrl } from '../site.ts';
import { chapterGuide, courseIndex } from './northstar.ts';

const sourceRoutes = new Map(publicPages.flatMap(({ source, route }) => source ? [[source, route]] : []));
const readmeRoutes = new Map([['#打开-studio', '/docs/studio/']]);
const forbiddenSources = /^(?:[.]|docs\/(?:research\/|data-governor\.md$))/;

async function rewriteLinks(body: string, source: string): Promise<string> {
  const rewrites: { start: number; end: number; replacement: string }[] = [];
  const nodes = [...fromMarkdown(body).children];
  for (const node of nodes) {
    if ('children' in node) nodes.push(...node.children);
    if (node.type !== 'link' || !node.position || /^(?:[a-z][\w+.-]*:|#)/i.test(node.url)) continue;
    if (node.url.startsWith('/')) throw new Error(`Use repository-relative links in ${source}: ${node.url}`);

    const [target, fragment = ''] = node.url.split('#', 2);
    const hash = fragment ? `#${fragment}` : '';
    const targetPath = resolve(repoRoot, dirname(source), decodeURIComponent(target));
    const repoPath = relative(repoRoot, targetPath).replaceAll('\\', '/');
    if (repoPath.startsWith('../')) throw new Error(`Link leaves the repository in ${source}: ${node.url}`);
    const route = sourceRoutes.get(repoPath) ?? (repoPath === 'README.md' ? readmeRoutes.get(hash) : undefined);
    const url = route
      ? `${route}${repoPath === 'README.md' ? '' : hash}`
      : forbiddenSources.test(repoPath) ? undefined : sourceUrl(repoPath, hash);

    if (!route && !forbiddenSources.test(repoPath)) {
      await realpath(targetPath);
    }
    const { start, end } = node.position;
    const labelStart = node.children[0]?.position?.start.offset;
    const labelEnd = node.children.at(-1)?.position?.end.offset;
    if (start.offset === undefined || end.offset === undefined || labelStart === undefined || labelEnd === undefined) continue;
    const label = body.slice(labelStart, labelEnd);
    const replacement = url ? `[${label}](${url})` : forbiddenSources.test(repoPath) ? '' : label;
    rewrites.push({ start: start.offset, end: end.offset, replacement });
  }

  for (const { start, end, replacement } of rewrites.sort((a, b) => b.start - a.start)) {
    body = body.slice(0, start) + replacement + body.slice(end);
  }
  return body;
}

const routes = new Set<string>();
const outputs = new Map<string, string>();
for (const { route, title, source, view, chapter } of publicPages) {
  if (!/^\/(?:[a-z0-9-]+\/)*$/.test(route) || routes.has(route) || [source, view, chapter].filter(Boolean).length !== 1) {
    throw new Error(`Invalid or duplicate public page: ${route}`);
  }
  routes.add(route);
  const folder = resolve(generatedRoot, route.slice(1));
  const options = [`title: ${JSON.stringify(title)}`];
  if (view) options.push('pageType: custom');
  if (view) {
    const file = resolve(appRoot, `src/${view === 'Landing' ? 'landing' : 'views'}.tsx`);
    const entry = relative(folder, file).replaceAll('\\', '/');
    const sources = ['DocsHome', 'Architecture', 'Workflow', 'Domain'].includes(view) ? ` sourceRoot={${JSON.stringify(sourceUrl('') ?? '')}}` : '';
    outputs.set(resolve(folder, 'index.mdx'), `---\n${options.join('\n')}\n---\nimport { ${view} } from '${entry}'\n\n<div className="rp-not-doc"><${view}${sources} /></div>\n`);
  } else if (chapter) {
    outputs.set(resolve(folder, 'index.md'), `---\n${options.join('\n')}\n---\n\n${chapterGuide(chapter, title)}\n`);
  } else if (source) {
    if (forbiddenSources.test(source)) throw new Error(`Private source in manifest: ${source}`);
    const body = await readFile(resolve(repoRoot, source), 'utf8');
    const url = sourceUrl(source);
    const footer = url ? `\n[在仓库查看 Markdown](${url})\n` : '';
    const chapters = route === '/docs/learn/' ? courseIndex() : '';
    outputs.set(resolve(folder, 'index.md'), `---\n${options.join('\n')}\n---\n\n${await rewriteLinks(body.trimEnd(), source)}\n${chapters}${footer}`);
  }
}

const existing = await realpath(generatedRoot).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
});
if (existing) {
  if (relative(await realpath(appRoot), existing) !== '.generated') throw new Error('Unexpected generated directory');
  await rm(existing, { recursive: true });
}
for (const [path, body] of outputs) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

const assets = resolve(generatedRoot, 'public');
await mkdir(assets, { recursive: true });
await copyFile(resolve(repoRoot, 'apps/studio/public/studio.svg'), resolve(assets, 'studio.svg'));
await copyFile(resolve(repoRoot, 'apps/studio/public/KUBAI-LICENSE.txt'), resolve(assets, 'KUBAI-LICENSE.txt'));
await cp(resolve(appRoot, 'public/studio'), resolve(assets, 'studio'), { recursive: true });
