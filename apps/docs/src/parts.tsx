import { withBase } from '@rspress/core/runtime';
import type { ComponentProps } from 'react';
export { ViewTabs } from './view-tabs.tsx';

export function Link({ to, ...props }: Omit<ComponentProps<'a'>, 'href'> & { to: string }) {
  return <a href={withBase(to)} {...props} />;
}

export function Source({ root, path, children }: { root: string; path: string; children?: ComponentProps<'code'>['children'] }) {
  return root
    ? <a href={`${root}${path}`}><code>{children ?? path}</code> ↗</a>
    : <code>{path}</code>;
}
