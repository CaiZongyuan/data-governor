import { lessons } from '../../packages/protocol/src/lessons.ts';

export interface PublicPage {
  readonly route: `/${string}`;
  readonly title: string;
  readonly group?: string;
  readonly source?: string;
  readonly chapter?: number;
  readonly view?: 'Landing' | 'DocsHome' | 'Architecture' | 'Product' | 'Workflow' | 'Domain';
}

export const publicPages: readonly PublicPage[] = [
  { route: '/', title: 'Data Governor', view: 'Landing' },
  { route: '/docs/', title: '开发者文档', view: 'DocsHome' },
  { route: '/docs/studio/', title: '运行 Studio', group: '快速上手', source: 'docs/guides/studio.md' },
  { route: '/docs/projects/', title: '用项目核对销售差额', group: '快速上手', source: 'docs/guides/projects.md' },
  { route: '/docs/learn/', title: '北辰零售实训', group: '快速上手', source: 'docs/guides/northstar.md' },
  ...lessons.map(({ title }, index): PublicPage => ({
    route: `/docs/learn/${index + 1}/`, title: `第 ${index + 1} 章 · ${title}`, chapter: index + 1,
  })),
  { route: '/docs/cli-start/', title: '用 CLI 查询数据', group: '快速上手', source: 'docs/guides/cli-start.md' },
  { route: '/docs/concepts/', title: '核心概念', group: '理解设计', source: 'docs/guides/concepts.md' },
  { route: '/docs/product/', title: '产品设计', group: '理解设计', view: 'Product' },
  { route: '/docs/architecture/', title: '系统架构', group: '理解设计', view: 'Architecture' },
  { route: '/docs/workflow/', title: '治理流程', group: '理解设计', view: 'Workflow' },
  { route: '/docs/domain/', title: '对象关系', group: '理解设计', view: 'Domain' },
  { route: '/docs/governance/', title: '治理与复核一个 Asset', group: '操作指南', source: 'docs/guides/governance.md' },
  { route: '/docs/dashboard/', title: '创建固定版本的 Dashboard', group: '操作指南', source: 'docs/guides/dashboard.md' },
  { route: '/docs/windows-desktop/', title: '构建 Windows Desktop', group: '操作指南', source: 'docs/windows-desktop.md' },
  { route: '/docs/remote-sources/', title: '导入 HTTP 与 PostgreSQL 数据', group: '操作指南', source: 'docs/remote-sources.md' },
  { route: '/docs/s3/', title: '使用私有 S3 Parquet', group: '操作指南', source: 'docs/s3.md' },
  { route: '/docs/python/', title: '运行本地 Python Pipeline', group: '操作指南', source: 'docs/python-executor.md' },
  { route: '/docs/ducklake/', title: '配置 DuckLake 托管表', group: '操作指南', source: 'docs/ducklake.md' },
  { route: '/docs/agent/', title: '让 Agent 读取本地数据', group: 'Agent 接入', source: 'docs/guides/agent.md' },
  { route: '/docs/mcp/', title: '通过 stdio 接入 MCP', group: 'Agent 接入', source: 'docs/mcp.md' },
  { route: '/docs/pi/', title: '在 Pi 中读取数据和反馈', group: 'Agent 接入', source: 'docs/pi.md' },
  { route: '/docs/cli/', title: 'CLI 命令', group: '参考', source: 'docs/reference/cli.md' },
  { route: '/docs/glossary/', title: '术语表', group: '参考', source: 'GLOSSARY.md' },
  { route: '/docs/decisions/local-writes/', title: 'Daemon 写入边界', group: '架构决策', source: 'docs/adr/0001-local-daemon-workspace-writes.md' },
  { route: '/docs/decisions/pinned-analysis/', title: '分析固定数据版本', group: '架构决策', source: 'docs/adr/0002-pin-saved-analysis-to-dataset-versions.md' },
  { route: '/docs/decisions/revisions/', title: '显式登记修订', group: '架构决策', source: 'docs/adr/0003-register-resource-definition-snapshots.md' },
  { route: '/docs/decisions/approval/', title: '分开执行授权与提交批准', group: '架构决策', source: 'docs/adr/0004-separate-run-execution-and-version-approval.md' },
  { route: '/docs/decisions/version-conflicts/', title: '核对提交目标版本', group: '架构决策', source: 'docs/adr/0005-check-target-dataset-version-on-commit.md' },
  { route: '/docs/decisions/asset-identity/', title: '保留 Asset 来源身份', group: '架构决策', source: 'docs/adr/0006-preserve-asset-identity-on-import.md' },
];
