# Data Governor stdio MCP

每个 MCP 进程连接一个已有 Workspace。请在 Daemon 正在运行时，由本地操作者为该 Workspace 签发 Agent token。Daemon 按 token 和 Workspace 路径校验每次调用。Daemon 重启后，签发新 token 并重启 MCP 进程。

## 启动

在 Windows 的仓库根目录运行以下 PowerShell 命令。将示例路径换成已有的 Workspace。如果使用自定义 `DG_HOME`，启动 Daemon 和 MCP 客户端时使用同一个目录。

```powershell
pnpm install --frozen-lockfile
$workspacePath = 'D:\data\workspace'
$cliPath = 'packages/cli/src/cli.ts'
node $cliPath daemon start --json
$grant = node $cliPath agent token --workspace $workspacePath --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
```

通用 MCP 客户端应启动以下命令，并通过 stdin/stdout 交换 JSON-RPC。诊断输出写入 stderr。

```powershell
node packages/mcp/src/main.ts --workspace $workspacePath
```

Codex 的 MCP 配置可使用以下条目。将 Node、入口文件和 Workspace 路径替换为实际的绝对路径，并从已设置 Agent token 的环境启动 Codex。`env_vars` 将凭据从父进程转交给 MCP 子进程。

```toml
[mcp_servers.data_governor]
command = "C:/Program Files/nodejs/node.exe"
args = ["D:/src/data-governor/packages/mcp/src/main.ts", "--workspace", "D:/data/workspace"]
env_vars = ["DG_AGENT_TOKEN", "DG_HOME"]
```

## 工具

| 工具 | 参数和结果 |
| --- | --- |
| `catalog_list` | `{}`。列出 Workspace 中的数据版本、Pipeline 与 Query 修订、Run 和 Asset。 |
| `project_list` | `{}`。返回 `projects`，列出项目 ID、名称、当前修订及已发布修订。 |
| `project_get` | `id` 和可选 `revision`。读取指定修订的页面、数据绑定、指标及分析证据。 |
| `project_analyze` | `id`、`expectedRevision`、`kind`、`question`。可选 `binding`、`metricId`、`parentId`、`policy` 和 `asOf`。运行分析并返回新草稿。 |
| `project_save` | 项目定义加 `id`、`expectedRevision`。将最新草稿中的 `revision` 改为 `expectedRevision`，移除 `createdAt`、`appliedRevision`、`origin` 后提交。 |
| `dataset_inspect` | `datasetId`、`versionId`。返回指定已提交版本的元数据以及总行数、列类型、缺失值和不同值计数。 |
| `query_sql` | `datasetId`、`versionId`、`sql`，可选 `parameters`、`limit`、`offset`。执行单条只读 `SELECT` 或 `WITH`，使用 `data` 视图和 `?` 参数占位符。 |
| `query_saved` | `queryId`、`revision`，可选 `limit`、`offset`。用保存的 SQL、参数和已固定的数据版本运行该修订。 |
| `run_status` | `runId`。读取当前状态以及可用的质量证据。 |
| `learn_status` | `{}`。读取北辰零售当前章节的目标、协作模式、任务、输入版本与成果引用。 |
| `learn_feedback` | `chapter`、`revision`、`feedback`。把最多 2,000 字的辅导意见写入当前章节。 |
| `learn_practice` | `chapter`、`revision`，可选 `sql` 和 `contract`。学员授权准备草稿后，为当前章节登记成果，交给学员在 Studio 检查。 |
| `resource_link` | `resource` 对象，包含 `kind` 和 `id`。`dataset` 还需 `versionId`，`pipeline`、`query` 和 `project` 还需 `revision`，`run` 和 `asset` 只需 ID。返回 `uri` 和 `url`。 |

查询默认返回 100 行，单页最多 1000 行。`hasMore` 表示还有结果，可增加 `offset` 继续读取。工具同时提供结构化结果与 JSON 文本。结果超过 stdio 的 8 MiB 响应上限时，查询可用更小的 `limit` 重试。Daemon 错误会以 MCP 工具错误返回，并携带 `code`、`message` 和 `retryable`。

协作编辑时先用 `project_list` 和 `project_get` 获取项目修订，用 `project_analyze` 或 `project_save` 创建新草稿。遇到 `REVISION_CONFLICT` 时重新读取最新修订并复核差异。用 `resource_link` 返回对应修订的链接，交给操作者在 Studio 检查与发布。 [项目命令与 SDK](reference/cli.md#分析项目)

支持 MCP Apps 的宿主可读取 `ui://data-governor/project.html`，按 `project_get`、`project_analyze` 或 `project_save` 的 `_meta.ui.resourceUri` 显示内嵌结果。只读页面从宿主的工具响应读取修订、指标、结果表和计算依据。图表和扩展组件使用对应的结果表复核。宿主可继续使用 JSON 文本和 `resource_link` 打开 Studio 中的同一修订。

在 Studio 的 **模板与学习** 打开当前章节，用该工作区签发的 token 启动 MCP。先调用 `learn_status`，根据 `inputs` 中的 `datasetId` 和 `versionId` 调用 `dataset_inspect` 检查数据。编写练习 SQL 时，主表别名为 `data`，关联表使用各自的 `alias`。点击 **授权助手准备草稿** 后重新读取状态。每次写入都带上最新的 `chapter` 和 `revision`。学员可以 **收回协作授权**，并在 Studio 决定是否采纳成果、审批 Run 和提交答案。 [实训步骤](guides/northstar.md)

`resource_link` 生成与 CLI `show` 对应的 `open-data://` URI 和当前 Daemon 的本地 Studio URL。例如，可使用 `{"resource":{"kind":"dataset","id":"<datasetId>","versionId":"<versionId>"}}` 获取特定 Dataset Version 的链接。打开 URL 需要已登录当前 Daemon 的 Studio 浏览器会话，可用 `node packages/cli/src/cli.ts studio open` 从操作者终端启动会话。

## 验证

```powershell
node --test packages/mcp/src/stdio.test.ts
```

集成测试在独立目录启动 Daemon，使用官方 MCP 客户端经 stdio 调用子进程。测试对比 CLI `show` 的链接，核对固定版本、保存的 Query 修订、分页、Run、拒绝写入、跨 Workspace 拒绝，以及 Daemon 停止和重启后的错误。
