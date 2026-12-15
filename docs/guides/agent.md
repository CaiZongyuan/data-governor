# 让 Agent 读取本地数据

为一个已有 Workspace 签发凭据，让 Agent 列出可读的数据版本。先[创建并导入数据](studio.md#导入样本)。

## 签发凭据

在操作者的 PowerShell 终端中启动 Daemon，替换示例中的 Workspace 路径。

```powershell
$workspace = 'D:\data\workspace'
pnpm dev daemon start --json
$grant = pnpm dev agent token --workspace $workspace --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
pnpm dev catalog list --workspace $workspace --json
```

输出应包含该 Workspace 的数据版本。为 Agent 提供这个环境变量和 Workspace 路径。Daemon 重启后，重新签发凭据。

为 Agent 加载 `open-data` Skill 后，可以复制下面的任务来验证连接。把路径换成你已授权的 Workspace。

```text
在这个检出目录使用 open-data Skill。列出 D:\data\workspace 中的数据集和已提交版本。选一个版本，报告它的精确版本引用、行数和字段。等待我确认后再拟定转换。
```

## 选择接入方式

| 接入方式 | 从这里开始 |
| --- | --- |
| Codex 或其他能运行命令的 Agent | 加载 `skills/open-data/SKILL.md`，从 `catalog list` 获取明确的版本引用。 [open-data Skill](../../skills/open-data/SKILL.md) |
| stdio MCP 客户端 | 在相同的授权环境中启动 MCP 进程。 [启动 MCP](../mcp.md) |
| Pi | 给 Pi session 签发绑定的凭据，加载原生工具并接收反馈。 [设置 Pi](../pi.md) |

Agent 可读取版本、执行只读查询、查看 Run 并获取已批准的 Asset。CLI 还可登记 Pipeline 草稿。执行授权、SQL Pipeline 结果提交和资产交付由 Studio 操作者审批。 [执行批准的职责](../adr/0004-separate-run-execution-and-version-approval.md) · [CLI 命令](../reference/cli.md)

## 接续已有项目

在授权的工作区运行 `project list`，再用 `project get <id>` 读取页面和基准修订。可用 `project analyze` 复算分析，或用 `project save` 提交完整草稿。把 `show project:<id> --revision <n>` 返回的链接交给操作者复查。使用内置数据助手时，在 Studio 的会话底部选择模型。 [项目操作](projects.md) · [模型配置](studio.md#assistant-models) · [MCP 工具](../mcp.md)
