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
