import { resolve } from 'node:path';

export const appRoot = import.meta.dirname;
export const repoRoot = resolve(appRoot, '../..');
export const generatedRoot = resolve(appRoot, '.generated');
export const distRoot = resolve(appRoot, '.dist');

const base = process.env.DOCS_BASE || '/';
if (!/^\/(?:[\w.-]+\/)*$/.test(base) || base.split('/').some((part) => part === '.' || part === '..')) {
  throw new Error('DOCS_BASE must be a path such as / or /data-governor/.');
}
export const siteBase = base;
export const repository = process.env.DOCS_REPOSITORY_URL?.replace(/\/$/, '');
const revision = process.env.DOCS_REPOSITORY_REF;

export function sourceUrl(path: string, fragment = ''): string | undefined {
  if (repository && revision) return `${repository}/blob/${encodeURIComponent(revision)}/${path}${fragment}`;
}
