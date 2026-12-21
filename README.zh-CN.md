<p align="center">
  <img src="apps/studio/public/studio.svg" width="60" height="60" alt="">
</p>
<h1 align="center">Data Governor</h1>
<p align="center">
  <a href="https://github.com/CaiZongyuan/data-governor/actions/workflows/ci.yml"><img alt="Native checks" src="https://github.com/CaiZongyuan/data-governor/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-2563eb"></a>
</p>
<p align="center"><strong>与 AI 助手一起在本地分析和治理数据</strong></p>
<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#用-cli-查询-parquet">CLI</a> ·
  <a href="#治理与交付">治理与交付</a> ·
  <a href="#接入-agent">接入 Agent</a> ·
  <a href="#仓库结构">仓库结构</a>
</p>

Data Governor 把一份报表用到的数据版本、计算过程和证据保存在本地工作区。你可以在 Studio 里追查两份报表的差额，从 CLI 或 SDK 打开同一份项目修订，再把数据、查询和质量规则交给其他团队独立复核。

[![Studio 中的北辰零售退款趋势图、4 月 2 日的退款明细和助手的筛选与汇总记录](docs/images/northstar-refunds.png)](docs/images/northstar-refunds.png)

<p align="center"><em>北辰零售 · 从 788 笔跨月退款中筛出 4 月 2 日的 244 笔，图表、明细和助手汇总的金额都是 9,160 元。</em></p>

## 快速开始

在 **Windows x64、Linux x64（glibc）或 macOS（Apple 芯片或 Intel）** 上安装 [Node.js 24.18.0](.node-version) 和 [pnpm 11.22.0](package.json)。如果已在仓库根目录，直接从 `pnpm install` 开始。

```sh
git clone --branch main https://github.com/CaiZongyuan/data-governor.git
cd data-governor
pnpm install --frozen-lockfile
pnpm studio
```

打开终端输出的一次性链接，浏览器会建立本地操作者会话。Daemon 重启后，运行 `pnpm dev studio open` 获取新链接。[Studio 指南](docs/guides/studio.md) · [Windows 桌面版](docs/windows-desktop.md)

Studio 默认跟随浏览器语言。点击顶栏的 **English** 或 **简体中文** 可切换语言。切换时页面会重新加载，请先保存编辑。北辰课程、已保存的项目内容和大部分详细指南使用中文。

运行 `pnpm desktop` 可在当前系统构建并打开 Electron 桌面端。Python 执行器与 DuckLake 集成需要 Windows x64。下文示例使用 PowerShell，macOS 和 Linux 用户可运行 `pnpm dev --help` 查看 CLI 参数。

### 核对三月销售额

北辰零售的销售月报写着 1,280 万元，财务月报上的净销售额却只有 1,156 万元。默认的 **北辰 · 本地流程** 使用本地工具和合成数据，无需模型密钥，离线就能查清这笔差额。

1. 选择 **Standard · 10 万单**，点击 **打开对账项目**。核对重复上报、测试单、未付取消和退款四项合计是否为 124 万元。
2. 点击 **比较退款截止日**。把退款统计截止日从 3 月 31 日延至 4 月 7 日，三月净销售额会减少 **36,240 元**。
3. 点击 **查看退款明细**，在右侧数据助手发送 `只看4月2日并汇总`，即可复现上图。展开 **处理步骤与输入版本**，核对计算过程和原始记录。

要保留这次比较，点击 **检查并应用**，核对预览后选择 **应用修订**。以后可以从修订历史打开这次计算，复查当时的输入。[项目调查指南](docs/guides/projects.md) · [北辰零售 20 章实训](docs/guides/northstar.md) · [模型配置](docs/guides/studio.md)

## 用 CLI 查询 Parquet

安装依赖后，在仓库根目录的 PowerShell 中运行以下命令。脚本在新的临时目录里生成三行 Parquet 数据，创建工作区，再用 DuckDB 查询刚导入的数据版本。CLI 会按需启动本地 Daemon。

```powershell
$parquet = node examples/synthetic/create-parquet.ts
$trial = Split-Path -Parent $parquet
$workspace = Join-Path $trial 'workspace'
$sql = Join-Path $trial 'counts.sql'
'SELECT count(*) AS total, count(label) AS labeled FROM data' | Set-Content -Encoding ASCII -LiteralPath $sql

pnpm dev workspace create $workspace --json
$version = pnpm dev dataset import $parquet --workspace $workspace --json | ConvertFrom-Json
$ref = "$($version.datasetId)@$($version.id)"
pnpm dev query run --workspace $workspace --dataset $ref --file $sql --json
```

输出中应有 `"rows":[["3","2"]]`，表示三行数据中有两行的 `label` 非空。CLI 用字符串表示 DuckDB 的 `BIGINT` 值。SQL 中的 `data` 指向 `$ref` 指定的数据版本。[样本数据](examples/synthetic/fixture.ts) · [CLI 命令](docs/reference/cli.md)

## 治理与交付

如果从 CLI 开始试用，先运行一次 `pnpm studio` 构建 Studio。运行 `pnpm dev studio open --workspace $workspace`，打开终端输出的链接，进入刚才的工作区。用这份样本清除标签缺失的那一行，再到第二个工作区验证结果。[治理与复核指南](docs/guides/governance.md)

| 生产方 · 审批新版本 | 接收方 · 独立复核 |
| --- | --- |
| [![Studio 中待批准的候选数据和质量报告](apps/docs/public/studio/run.webp)](apps/docs/public/studio/run.webp) | [![Studio 中已导入的 Asset 和复核结果](apps/docs/public/studio/asset.webp)](apps/docs/public/studio/asset.webp) |
| 授权运行 Pipeline，确认候选数据有两行，非空规则通过。批准提交 v2，在 v2 上保存查询并批准导出 Asset。 | 在另一个工作区导入 Asset，重跑包内的查询和质量规则。结果应依次为 `a`、`c`，质量检查应通过。 |

| 想完成的任务 | 操作指南 |
| --- | --- |
| 导入 Parquet 或只读数据库表 | [HTTP 与 PostgreSQL](docs/remote-sources.md) · [私有 S3](docs/s3.md) |
| 把图表、筛选条件和布局固定在同一数据版本上 | [Dashboard 编辑器](docs/guides/dashboard.md) |
| 用 Python 转换数据或将结果写入托管表 | [Python 执行器](docs/python-executor.md) · [DuckLake](docs/ducklake.md) |
| 交付模板、快照、完整项目或嵌入页面 | [项目交付](docs/guides/projects.md#交付与复查) |

## 接入 Agent

在运行 CLI 示例的 PowerShell 会话中，为 `$workspace` 签发凭据并确认能列出样本。将工作区路径和 `DG_AGENT_TOKEN` 提供给 Agent。Daemon 重启后需要重新签发凭据。

```powershell
$grant = pnpm dev agent token --workspace $workspace --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
pnpm dev catalog list --workspace $workspace --json
```

Agent 可以查询已提交的版本、准备草稿和查看运行记录。Studio 操作者负责授权执行、核对候选数据和批准交付。[接入指南](docs/guides/agent.md) · [审批机制](docs/adr/0004-separate-run-execution-and-version-approval.md)

- **Codex** 可加载 [open-data 技能](skills/open-data/SKILL.md)，也可连接 [stdio MCP 服务](docs/mcp.md)。
- **Pi** 支持原生工具和绑定会话的操作者反馈。[Pi 设置](docs/pi.md)
- **TypeScript 应用** 可向[项目 SDK](docs/reference/cli.md#无界面客户端) 注入已授权的 `fetch`。

## 仓库结构

Studio、桌面版和 CLI 共用本地 Daemon。它协调工作区写入，在 SQLite 中记录修订，通过 DuckDB 执行分析查询。设置 `DG_HOME` 可为 Daemon 指定独立的状态目录。

| 模块职责 | 代码与文档 |
| --- | --- |
| 浏览器界面、助手服务与跨平台桌面端 | [studio](apps/studio) · [studio-server](apps/studio-server) · [desktop](apps/desktop) |
| 工作区操作、访问控制与共用数据结构 | [core](packages/core) · [daemon](packages/daemon) · [protocol](packages/protocol) |
| 查询执行、存储与资产交付 | [compute](packages/compute) · [storage](packages/storage) · [asset](packages/asset) |
| 命令行、SDK 与 Agent 集成 | [cli](packages/cli) · [client](packages/client) · [mcp](packages/mcp) · [pi](packages/pi) |
| 共用组件与项目视图 | [ui](packages/ui) · [view-sdk](packages/view-sdk) |
| 示例数据与集成测试 | [examples](examples) · [tests](tests) |
| 文档站、用户指南与架构决策 | [apps/docs](apps/docs/README.md) · [guides](docs/guides) · [ADRs](docs/adr) |

### 本地开发

依次运行 `pnpm lint`、`pnpm build` 和 `pnpm test`，即可执行 [跨平台 CI 检查](.github/workflows/ci.yml)。构建包含 `pnpm typecheck`。使用 `pnpm docs:dev` 预览文档站，使用 `pnpm docs:check` 校验文档。

<details>
<summary><strong>用纽约出租车数据验证 Daemon 重启前后的查询结果</strong></summary>

先[下载并校验 2024 年 1 月的 Parquet 文件](examples/nyc-taxi/README.md#reproduce-on-windows)。在仓库根目录新开一个 PowerShell 窗口，使用独立的 Daemon 查询同一数据版本。两次计数都应为 **2,964,624**。

```powershell
$sample = 'examples/nyc-taxi/data/yellow_tripdata_2024-01.parquet'
$trial = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$env:DG_HOME = Join-Path $trial.FullName 'daemon'
$workspace = Join-Path $trial.FullName 'taxi'
$sql = Join-Path $trial.FullName 'count.sql'
'SELECT count(*) FROM data' | Set-Content -Encoding ASCII -LiteralPath $sql

pnpm dev workspace create $workspace --json
$version = pnpm dev dataset import $sample --workspace $workspace --json | ConvertFrom-Json
$ref = "$($version.datasetId)@$($version.id)"
pnpm dev query run --workspace $workspace --dataset $ref --file $sql --json
pnpm dev daemon stop --json
pnpm dev query run --workspace $workspace --dataset $ref --file $sql --json
pnpm dev daemon stop --json
```

运行 `pnpm verify:governance`，对照原始文件检查清洗后的版本和 31 天的每日汇总。[验证脚本](examples/nyc-taxi/verify-governance.ts)

</details>

[核心概念](docs/guides/concepts.md) · [术语表](GLOSSARY.md) · [产品与实施计划](docs/data-governor.md)
