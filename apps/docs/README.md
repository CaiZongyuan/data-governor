# Data Governor 文档站

在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm docs:dev
```

`pnpm docs:check` 验证交互、范围和站内链接，再在 `apps/docs/.dist` 留下静态产物。`pnpm docs:preview` 可以预览该产物。若要验证项目 Pages 子路径，构建和预览时将 `DOCS_BASE` 都设为 `/data-governor/`。

正文与导航通过 [公开清单](public-manifest.ts) 将仓库 Markdown 和交互视图投影到 `.generated`。修改原始文档或 `src/` 中的视图。需要发布新页面时，在清单登记来源与路径。站点路径用目录链接指向 `index.html`，已发布链接可以继续由 GitHub Pages 直接打开。

站点与 Studio 共用 [`@data-governor/ui`](../../packages/ui/src) 的主题、按钮、标签页、卡片和图标。系统拓扑与资源血缘共用 [`graph-model.ts`](src/graph-model.ts) 的节点和关系定义。`public/studio/` 的图像来自实际 Studio，使用 [三行合成样本](../../examples/synthetic/fixture.ts) 和[交付指南](../../docs/guides/governance.md)中的流程生成。

## 发布到 GitHub Pages

1. 将代码推送到目标 GitHub 仓库。进入 **Settings → Pages**，将来源设为 **GitHub Actions**。
2. 进入 **Actions → Documentation**，从默认分支运行工作流。工作流根据仓库名生成站点路径，并将源码链接固定到构建提交。
3. 打开 `github-pages` 部署记录里的站点地址。首页和 `/docs/architecture/` 都应可以直接打开。

常规推送和 PR 运行静态构建验证。首次发布与后续更新使用手动运行工作流。 [Pages 工作流](../../.github/workflows/pages.yml) · [公开清单决策](../../docs/adr/0007-project-public-documentation.md)
