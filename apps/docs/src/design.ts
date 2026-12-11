export const components = {
  studio: { name: 'Studio', note: '浏览器和 Windows Desktop 共用的工作台。', path: 'apps/studio/src/App.tsx' },
  cli: { name: 'CLI', note: '用明确的版本引用执行命令，支持 JSON 输出。', path: 'packages/cli/src/cli.ts' },
  mcp: { name: 'stdio MCP', note: '为客户端提供限定 Workspace 的读取工具。', path: 'packages/mcp/src/server.ts' },
  pi: { name: 'Pi', note: '使用绑定 Workspace 和 Pi session 的凭据。', path: 'packages/pi/src/extension.ts' },
  client: { name: 'Client SDK', note: '发现本地 Daemon 并发送带身份的 HTTP 请求。', path: 'packages/client/src/index.ts' },
  daemon: { name: 'Daemon', note: '校验操作者会话或 Agent 凭据，协调 Workspace 写入。', path: 'packages/daemon/src/http.ts' },
  core: { name: 'Core', note: '管理固定版本、定义修订和提交事务。', path: 'packages/core/src/index.ts' },
  catalog: { name: 'SQLite', note: '记录目录、修订、Run 状态和提交意图。', path: 'packages/core/src/database.ts' },
  compute: { name: 'DuckDB', note: '读取固定版本、执行 SQL 并检查候选。', path: 'packages/compute/src/index.ts' },
  storage: { name: 'Storage', note: '管理本地数据文件和受控 S3 对象。', path: 'packages/storage/src/index.ts' },
  asset: { name: 'Asset', note: '封装和复核具备指纹的交付包。', path: 'packages/asset/src/index.ts' },
} as const;

export const architecturePaths = [
  { id: 'studio', label: 'Studio 批准提交', steps: ['studio', 'daemon', 'core', 'catalog'],
    boundary: 'Studio 通过同源 HTTP 和操作者会话提交批准。Core 核对目标 Dataset 的当前版本，再登记新的 Dataset Version。',
    reading: '/docs/decisions/approval/', readingLabel: '执行授权与提交批准' },
  { id: 'cli', label: 'CLI 查询固定版本', steps: ['cli', 'client', 'daemon', 'core', 'compute'],
    boundary: 'Daemon 解析 Workspace 与版本引用。DuckDB 在受限连接上查询该版本，CLI 返回结果与分页信息。',
    reading: '/docs/cli/#query-run', readingLabel: 'CLI 查询命令' },
  { id: 'mcp', label: 'MCP 读取目录', steps: ['mcp', 'client', 'daemon', 'core', 'catalog'],
    boundary: 'Agent 通过 JSON-RPC 请求目录。Daemon 检查凭据绑定的 Workspace 后，Core 返回可见的已提交版本和资源。',
    reading: '/docs/mcp/', readingLabel: 'MCP 工具' },
  { id: 'pi', label: 'Pi 读取反馈', steps: ['pi', 'client', 'daemon', 'core'],
    boundary: '扩展用 Pi session UUID 进行会话绑定，从本地 Daemon 读取操作者为该会话提交的反馈。',
    reading: '/docs/pi/', readingLabel: 'Pi 会话与反馈' },
] as const;

export const roles = [
  { id: 'analyst', label: '分析师', intent: '把一个来源变成可重复使用的分析。', route: '/docs/dashboard/', next: '创建 Dashboard', tasks: [
    ['导入数据', 'Studio 数据目录 / CLI', 'Dataset Version'],
    ['查询固定版本', 'Studio SQL 编辑器 / CLI', 'Query 与查询结果'],
    ['保存可视化', 'Studio Dashboard', 'Dashboard 修订'],
  ] },
  { id: 'operator', label: '操作者', intent: '审查候选，并决定哪些结果可以提交和交付。', route: '/docs/governance/', next: '治理与交付指南', tasks: [
    ['登记并授权运行', 'Studio 治理流程', 'Pipeline 修订与 Run'],
    ['审查候选和报告', 'Studio 运行记录', '验证通过并批准后的 Dataset Version'],
    ['批准导出', 'Studio 交付', '含来源与许可的 Asset'],
  ] },
  { id: 'agent', label: 'Agent', intent: '在已授权的 Workspace 中读取、分析并提出治理草稿。', route: '/docs/agent/', next: '配置 Agent', tasks: [
    ['列目录、查询固定版本', 'CLI / MCP / Pi', '版本引用和受限查询结果'],
    ['提出转换草稿', 'CLI', '待操作者审查的 Pipeline 修订'],
    ['跟踪 Run 或获取交付', '状态读取 / CLI 下载', '质量证据或已批准的 Asset'],
  ] },
  { id: 'receiver', label: '接收方', intent: '在自己的 Workspace 复核交付结果。', route: '/docs/governance/#在接收方复核', next: '在接收方复核', tasks: [
    ['导入交付目录', 'Studio 交付', '保留来源身份的本地记录'],
    ['重跑 Query', 'Studio Asset 详情', '来自本地固定版本的结果'],
    ['复查质量规则', 'Studio Asset 详情', '可与原报告对照的检查结果'],
  ] },
] as const;

const authorize = { lane: 'operator', name: '授权执行', detail: '锁定 Pipeline 修订、输入版本和目标版本。' } as const;
const validate = { lane: 'system', name: '运行转换并验证', detail: '写入候选，再根据 Contract 生成质量报告。', code: 'running → validating' } as const;
const waiting = { lane: 'system', name: '等待提交批准', detail: '通过检查的候选和报告可供操作者审阅。', code: 'awaiting_approval' } as const;
const approve = { lane: 'operator', name: '批准提交', detail: '审阅报告后发起提交。' } as const;

export const workflows = [
  { id: 'success', label: '审批成功', decision: '/docs/decisions/approval/', steps: [
    authorize, validate, waiting, approve,
    { lane: 'system', name: '登记 Dataset Version', detail: '核对目标版本后，在同一事务中发布版本并完成 Run。', code: 'succeeded' },
    { lane: 'receiver', name: '复跑交付结果', detail: '从固定 Query 批准导出后，接收方导入 Asset 并复核。' },
  ] },
  { id: 'failed', label: '质量检查失败', decision: '/docs/decisions/approval/', steps: [
    authorize, validate,
    { lane: 'system', name: '保留失败报告', detail: '错误级规则失败，Run 结束，目录保留已有版本。', code: 'failed' },
    { lane: 'operator', name: '审查失败项', detail: '根据报告调整定义，再授权新的 Run。' },
  ] },
  { id: 'conflict', label: '目标版本冲突', decision: '/docs/decisions/version-conflicts/', steps: [
    authorize, validate, waiting, approve,
    { lane: 'system', name: '检测到目标已更新', detail: '另一个 Run 已先提交。当前批准返回 409，并保留候选与报告。', code: 'conflicted' },
    { lane: 'operator', name: '复查新版本', detail: '检查最新版本，必要时重新授权一次 Run。' },
  ] },
] as const;
