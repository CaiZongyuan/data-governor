# CLI 命令

在仓库根目录用 `pnpm dev <命令>` 调用 CLI。运行 `pnpm dev --help` 查看参数。资源命令可用 `--workspace <路径>` 指定 Workspace，默认使用当前目录。`--json` 输出供程序读取的结果，错误输出到 stderr。 [CLI 快速上手](../guides/cli-start.md)

## 工作区与数据源

| 命令 | 用途 |
| --- | --- |
| `workspace create` | 初始化指定目录中的 Workspace。 |
| `dataset import` | 将本地 Parquet 导入为 Dataset Version。 |
| `catalog list` | 列出 Workspace 的资源和已提交数据版本。 |
| `dataset profile` | 查看指定 `datasetId@versionId` 的行数、列及缺失值。 |
| `source register-http` | 登记 HTTP Parquet 来源。 |
| `source register-postgres` | 登记只读 PostgreSQL 表。 |
| `source register-s3` | 登记私有 S3 Parquet 对象。 |
| `source list` | 列出已登记来源。 |
| `source preview` | 查看指定来源的有限行样本。 |
| `source import` | 从来源生成固定数据版本，S3 可选择固定引用。 |

[Workspace 和 Dataset Version](../guides/concepts.md#dataset-version) · [数据源配置](../remote-sources.md) · [S3](../s3.md)

## 分析项目

| 命令 | 用途 |
| --- | --- |
| `project list` | 列出项目及当前草稿。`revision` 是最新修订，`appliedRevision` 是已发布修订。 |
| `project create` | 操作者用 `--name <名称>` 创建项目。`--template` 可选 `blank`、`data` 或 `northstar`，`--bindings` 接受数据绑定 JSON 对象。 |
| `project get` | 传入 `<id>` 读取项目、页面与分析证据。可加 `--revision <n>` 读取历史修订。 |
| `project analyze` | 传入 `<id> --revision <n> --kind <类型> --question <问题>` 发起分析，结果保存在新草稿。类型可选 `reconciliation`、`comparison`、`details`、`stores`、`metric` 或 `profile`。 |
| `project save` | 传入 `<draft.json>` 更新已有项目。可直接修改 `project get` 的 JSON 输出，保留 `id` 和 `revision`。 |
| `project register` | 操作者传入 `<id> --revision <n>` 登记 `projects/<id>/project.json` 和其中引用的外部草稿文件。 |

在工作区目录中，可用 `project create --name "门店经营" --template data --bindings '{"orders":{"datasetId":"<datasetId>","versionId":"<versionId>"}}'` 创建项目。将两个占位符替换为 `catalog list` 返回的实际 ID。分析时用 `--binding orders` 选择输入，`--policy fixed` 固定版本，`--policy latest` 解析最新版本，`--policy as-of --as-of 2026-03-31T23:59:59+08:00` 选择指定时刻的版本。`--metric` 和 `--parent` 分别指定指标与父分析。

保存或登记时，`REVISION_CONFLICT` 表示基准修订过期或文件另有修改。重新读取项目，核对错误信息指向的 `conflicts/` 草稿和工作区文件，将要保留的差异合到最新修订，再次提交。运行 `show project:<id> --revision <n>` 获取精确修订的 `open-data://` URI 和 Studio 链接，发布由操作者在 Studio 确认。

### 无界面客户端

宿主可从 `@data-governor/client/projects` 导入项目客户端。`endpoint` 指向平台或代理的基地址，`workspacePath` 使用平台所在设备上的路径。示例中的 `authorizedFetch` 由宿主注入当前授权。使用标准 Fetch 时也可直接传入短期 `token`。

```ts
import { createProjectClient } from '@data-governor/client/projects';

const projects = createProjectClient({ endpoint, workspacePath, fetch: authorizedFetch });
const [selected] = await projects.list();
const project = await projects.get(selected.id, selected.revision);
const draft = await projects.analyze({
  id: project.id, expectedRevision: project.revision,
  kind: 'profile', binding: 'orders', question: '门店订单有哪些缺失值？',
});
```

`save` 接收 `id`、`expectedRevision` 和完整项目定义，包括 `name`、`description`、`bindings`、`views`、`metrics`、`analyses`、`automations`。`create`、`register` 和 `history` 使用平台给当前身份授予的权限。平台返回的 `code`、`status` 和 `retryable` 可用于显示错误和判断重试策略。

## 查询 {#query-run}

| 命令 | 用途 |
| --- | --- |
| `query run` | 对 `--dataset` 指定的版本执行 `--file` 中的 SQL。SQL 通过 `data` 读取该版本。用 `--parameters` 传入与 `?` 对应的 JSON 数组。 |
| `query saved` | 按 `--revision` 重跑已保存的 Query。 |

两者都支持 `--limit` 和 `--offset`。可根据 `hasMore` 决定是否读取下一页。 [Query 与 Dashboard](../guides/concepts.md#query-dashboard)

## 治理与交付

| 命令 | 用途 |
| --- | --- |
| `resource register` | 从文件或目录登记 Pipeline 定义修订。 |
| `run status` | 读取 Run 状态、候选与可用的质量证据。 |
| `python prepare` | 为 Workspace 准备具有明确指纹的本地 Python 脚本。 |
| `python run` | 由本地操作者授权执行已登记的 Python Pipeline 修订。 |
| `python cancel` | 由本地操作者请求取消 Python Run。 |
| `asset download` | 将当前 Workspace 中已批准的 Asset 拷贝到新目录。 |

[Pipeline、Contract 与 Run](../guides/concepts.md#pipeline-contract-run) · [本地 Python 执行器](../python-executor.md) · [Asset](../guides/concepts.md#asset)

## 会话与反馈

| 命令 | 用途 |
| --- | --- |
| `show` | 按资源类型、ID 和版本或修订生成本地 Studio 深链。 |
| `agent token` | 为 Workspace 签发 Agent 凭据，可选绑定 Pi session。 |
| `feedback submit` | 由操作者向绑定的 Pi session 提交关于固定资源的反馈。 |
| `studio open` | 获取 Studio 操作者会话的一次性链接。 |
| `daemon start` | 启动本地 Daemon。 |
| `daemon status` | 检查 Daemon 状态。 |
| `daemon stop` | 停止 Daemon。 |

`DG_HOME` 指定本地 Daemon 目录。`DG_AGENT_TOKEN` 传入 Workspace 凭据。`DG_DUCKLAKE_EXTENSION` 指定 Daemon 可加载的 DuckLake 扩展。 [让 Agent 读取本地数据](../guides/agent.md) · [DuckLake](../ducklake.md)
