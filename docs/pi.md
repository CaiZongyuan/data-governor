# Data Governor Pi 原生扩展

扩展已在 Windows 的 Pi 1.8.0 和 Node.js 24 上验证。Pi 从当前目录识别 Workspace，通过与 CLI 和 MCP 共用的 Client SDK 访问本地 Daemon。每个 Pi grant 由本地操作者签发，同时限定 Workspace 和 Pi session UUID。

## 启动 Pi

在仓库根目录运行以下 PowerShell 命令。将路径换成已有的 Workspace。使用自定义 `DG_HOME` 时，Pi 和操作者终端都应指向同一目录。保留 `$sessionId`，以便提交反馈或恢复会话。

```powershell
pnpm install --frozen-lockfile
$workspacePath = 'D:\data\workspace'
$cliPath = (Resolve-Path 'packages/cli/src/cli.ts').Path
$extensionPath = (Resolve-Path 'packages/pi/src/extension.ts').Path
$sessionId = [guid]::NewGuid().ToString()

node $cliPath daemon start --json
$grant = node $cliPath agent token --workspace $workspacePath --pi-session $sessionId --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
Push-Location $workspacePath
try {
  pi -e $extensionPath --session-id $sessionId
} finally {
  Pop-Location
  Remove-Item Env:DG_AGENT_TOKEN
}
```

Pi 的 `session_start` 使用 `ctx.cwd` 和 `ctx.sessionManager.getSessionId()` 登记会话。工具和 `/dg-feedback` 每次使用时再次校验并尝试登记，因此首次连接失败后可重试。Pi 切换或 fork 后如需使用扩展，操作者需为新会话签发对应凭据并用该凭据启动 Pi。用相同的 Workspace 和 `--session-id` 可恢复已保存的会话。Daemon 重启后，重新签发同一会话的 grant 再启动 Pi。

## 工具

| Pi 工具 | 参数和结果 |
| --- | --- |
| `dg_catalog_list` | `{}`。列出 Dataset Version、Pipeline 和 Query 修订、Run 及 Asset。 |
| `dg_dataset_inspect` | `datasetId`、`versionId`。读取固定版本的元数据和 Profile。 |
| `dg_query_sql` | `datasetId`、`versionId`、`sql`，可选 `parameters`、`limit`、`offset`。对 `data` 视图执行单条只读查询。 |
| `dg_query_saved` | `queryId`、`revision`，可选 `limit`、`offset`。运行固定 Query 修订及其固定数据版本。 |
| `dg_run_status` | `runId`。读取 Run 状态和可用的质量证据。 |
| `dg_resource_link` | `resource` 对象。传入 `kind` 和 `id`，Dataset 另需 `versionId`，Pipeline 和 Query 另需 `revision`。返回资源 `uri`、Studio `url` 和 `session`（`workspaceId`、`sessionId`）。 |
| `dg_feedback_inbox` | `{}`。读取当前 Pi 会话最早的 20 条待处理反馈。`hasMore` 表示还有待处理项目。 |
| `dg_feedback_read` | `feedbackId`。标记当前会话中的一条反馈已读。重复调用保留首次读取时间。 |

将 `dg_resource_link` 返回的 `url` 复制到浏览器，可在已登录当前 Daemon 的 Studio 会话里查看资源。需要登录时，从操作者终端运行 `node $cliPath studio open --workspace $workspacePath`，打开返回的登录链接后再打开资源 URL。查询默认返回 100 行，单页最多 1000 行。结果超过 Pi 工具的 4 MiB 上限时可用较小的 `limit` 重试。 [Studio 启动说明](../README.md#打开-studio)

## 提交和读取反馈

操作者可用 Pi 提供的确切资源引用和 `session.sessionId` 提交反馈。会话必须至少成功连接过一次，之后即使 Pi 已退出也可提交。用一个未设置 `DG_AGENT_TOKEN` 的操作者终端运行以下命令。示例使用 Query 第 1 个修订，反馈文本存为 UTF-8 文件。

```powershell
$cliPath = (Resolve-Path 'packages/cli/src/cli.ts').Path
$workspacePath = 'D:\data\workspace'
$sessionId = '<原始 Pi 会话的 UUID>'
$queryId = '<Query UUID>'

node $cliPath feedback submit "query:$queryId" --revision 1 --workspace $workspacePath `
  --pi-session $sessionId --author 'Analyst' --anchor 'label' --file .\feedback.txt --json
```

Pipeline 使用 `pipeline:<id>` 和 `--revision`。Dataset 使用 `dataset:<id>` 和 `--version`。`--anchor` 可选，用来指明字段、行或其它位置。提交时 Daemon 检查会话和确切版本是否在同一 Workspace。

在原始 Pi 会话中用 `/dg-feedback` 查看反馈，用 `/dg-feedback read <feedbackId>` 确认已读。也可以主动请 Pi 调用 `dg_feedback_inbox`，然后用 `dg_feedback_read` 确认。文本作为 JSON 数据返回。反馈提交权限属于本地操作者，Run 执行和审批仍需 Studio 的人工授权。

会话登记、待处理项和已读时间保存在 Workspace 中，Pi 或 Daemon 重启后仍可恢复。Pi 1.8.0 的 `session_start` 用于登记，`/dg-feedback` 在交互模式显示通知，在 RPC 模式发出 `extension_ui_request`。反馈由会话主动读取，提交时没有后台推送或自动唤醒。
