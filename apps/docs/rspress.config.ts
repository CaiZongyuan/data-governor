import { resolve } from 'node:path';
import { defineConfig } from '@rspress/core';
import { publicPages } from './public-manifest.ts';
import { appRoot, distRoot, generatedRoot, repository, siteBase } from './site.ts';

const groups = new Map<string, { text: string; link: string }[]>();
for (const { route, group, title } of publicPages) {
  if (!group) continue;
  const items = groups.get(group) ?? [];
  items.push({ text: title, link: route });
  groups.set(group, items);
}

export default defineConfig({
  root: generatedRoot,
  outDir: distRoot,
  base: siteBase,
  title: 'Data Governor',
  description: '本地数据治理、版本化分析与可复核交付。',
  icon: '/studio.svg',
  logo: `${siteBase}studio.svg`,
  logoText: 'Data Governor',
  lang: 'zh',
  globalStyles: resolve(appRoot, 'src/site.css'),
  builderConfig: {
    performance: { buildCache: false },
  },
  themeConfig: {
    darkMode: false,
    nav: [
      { text: '开发者文档', link: '/docs/' },
      { text: '北辰零售实训', link: '/docs/learn/' },
      { text: '产品设计', link: '/docs/product/' },
      { text: '系统架构', link: '/docs/architecture/' },
      { text: 'Agent 接入', link: '/docs/agent/' },
    ],
    sidebar: {
      '/docs/': [
        { text: '开发者文档', link: '/docs/' },
        ...Array.from(groups, ([text, items]) => ({ text, items })),
      ],
    },
    socialLinks: repository ? [{ icon: 'github', mode: 'link', content: repository }] : [],
  },
});
