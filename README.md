# Data Governor

Data Governor 是本地运行的数据分析与治理平台。你可以在 Studio 和助手一起调查问题，把页面、指标和计算证据保存到项目，再从 CLI、SDK 或 MCP 打开同一个修订。 [产品与实施计划](docs/data-governor.md)

用户指南从[运行 Studio](docs/guides/studio.md)或[用 CLI 查询](docs/guides/cli-start.md)开始。文档站含产品角色图、架构请求图、治理泳道和对象关系图。安装依赖后运行 `pnpm docs:dev` 预览。 [文档站构建与发布](apps/docs/README.md)

## 打开 Studio

在 Windows 的仓库根目录运行以下命令。打开终端给出的一次性链接，浏览器会建立当前 Daemon 的本地操作者会话。

```powershell
pnpm install --frozen-lockfile
pnpm studio
```

1. 在入口选 **Standard · 10 万单 → 打开对账项目**，查看北辰零售三月销售额 1,280 万元与财务净额 1,156 万元的差额。
2. 选中退款，向右侧数据助手追问“只算到三月底呢？”。核对净额变化，打开 **查看退款明细**，检查跨月成功的 788 笔退款。
3. 展开 **处理步骤与输入版本**，核对引用的数据。用 **检查并应用** 预览页面，再决定是否应用修订。 [项目调查与交付](docs/guides/projects.md)

默认的 **北辰 · 本地流程** 使用预设工具和本机数据，可离线完成这项调查。使用通用对话模型时，在启动 Daemon 前配置提供方，再从会话底部选择模型。 [OpenAI、Anthropic 与兼容接口配置](docs/guides/studio.md#assistant-models)

在 Daemon 重启后，用 `node packages/cli/src/cli.ts studio open` 获取新链接。`DG_HOME` 可指定单独的本地 Daemon 目录。

Studio 和 Desktop 在首页显示同一 Daemon 已记住的工作区。要找回以前建好的工作区，点击 **查找已有工作区**，输入它所在的父目录。Studio 会将识别到的工作区加入历史，可以直接打开其中原有的数据、流程和 Dashboard。

### 北辰零售实训

在工作区入口选择 **开始调查**，或从对账项目打开 **北辰零售调查任务**。Standard 使用 10 万笔虚构订单，Mini 使用 1,000 单，核对金额随规模变化。第 11 章逐项归因差额，第 18 章保留事故报告并修复数据，第 20 章在独立接收工作区复核交付。

20 章都可以独立操作，也可以随时点击 **请助手解释** 或 **授权助手准备草稿**。你负责核对证据、授权运行、批准提交和回答业务问题。重启后从最近工作区的 **模板与学习** 继续。 [实训指南](docs/guides/northstar.md) · [MCP 学习工具](docs/mcp.md)

可用 `node examples/northstar/generate.ts <新目录> standard 202603` 独立生成 Parquet 和控制清单。规模参数支持 `mini`、`standard`、`large`、`benchmark`。构建 Studio 时可用 `VITE_DOCS_BASE` 指向现有文档站根地址，为离线讲解增加对应章节的外部链接。

### 创建 Dashboard

在已有数据集的 Workspace 中打开 **数据看板 → 新建 Dashboard**。选择数据集和固定版本，在画布中添加表格、柱状图或折线图。在右侧配置字段与聚合，用筛选器或点击图表标记联动其他视图。

可在 **Spec** 页查看和编辑支持的 Mosaic Spec。应用修改后点击 **保存 Dashboard**。每次保存生成一个修订，重新打开时恢复该修订的数据版本、布局和已保存的筛选。切换到新的 Dataset Version 需要在编辑器中显式选择。 [Dashboard 设计](docs/data-governor.md#10-studio-与资源编辑器) · [NYC Taxi 样本与复现](examples/nyc-taxi/README.md)

### 用三行合成数据完成试用

在仓库根目录生成试用 Parquet。命令会输出可粘贴到 Studio 的绝对路径。

```powershell
@'
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const directory = await mkdtemp(join(tmpdir(), 'data-governor-trial-'));
const file = join(directory, 'synthetic.parquet');
const instance = await DuckDBInstance.create(':memory:');
const db = await instance.connect();
await db.run(`COPY (SELECT * FROM (VALUES (1, 'a'), (2, NULL), (3, 'c')) AS sample(id, label))
  TO ${quotedString(file.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
db.closeSync();
instance.closeSync();
console.log(file);
'@ | node --input-type=module -
```

1. 在输出文件所在目录下分别创建 `producer` 和 `receiver` Workspace。打开 `producer`，导入 `synthetic.parquet`。Profile 应显示三行，`label` 有一个缺失值。
2. 登记治理流程，输入选 v1，输出选同一个数据集。SQL 填 `SELECT * FROM data WHERE label IS NOT NULL`，Contract 填 `[{"id":"label-present","kind":"not-null","column":"label","severity":"error"}]`。授权执行，确认报告包含两行且没有规则失败，再批准提交 v2。
3. 在 v2 上保存 `SELECT label FROM data ORDER BY id`。打开该 Query 的导出审批，使用同一父目录下尚未创建的 `delivery` 目录，来源填 `Synthetic fixture`，许可填 `CC0-1.0` 并确认再分发。
4. 切到 `receiver`，导入 `delivery` 并重跑查询和规则。结果应为 `a`、`c` 两行。再次导入时使用同一份本地版本。重启 Daemon 后，重新打开 `producer` 中的已保存查询，应仍绑定 v2 并返回相同结果。

## 接入 Codex 或 Pi

为 Agent 提供 `DG_AGENT_TOKEN` 和对应 Workspace 路径，向 Harness 加载项目的 `open-data` Skill。下面的 PowerShell 命令为当前会话设置凭据，示例里使用一个已创建的 Workspace。

```powershell
$cliPath = 'packages/cli/src/cli.ts'
$workspacePath = 'D:\data\workspace'
$grant = node $cliPath agent token --workspace $workspacePath --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
node $cliPath catalog list --workspace $workspacePath --json
```

Token 按 Workspace 校验，Daemon 重启后需重新签发。授权执行、批准提交、批准导出和导入 Asset 由 Studio 操作者会话完成。Agent 可以读取目录、查询、登记 Pipeline 草稿、查看 Run 和获取已批准的 Asset。 [共用 Skill](skills/open-data/SKILL.md)

Codex 和其他 MCP 客户端可在已授权的 Workspace 中查询、发起项目分析、保存草稿并生成固定修订链接。支持 MCP Apps 的宿主还可以内嵌项目结果。第三方应用可向项目 SDK 注入已授权的 `fetch`。 [stdio MCP 启动与工具说明](docs/mcp.md) · [项目 CLI 与 SDK](docs/reference/cli.md#分析项目)

Pi 可加载原生工具获取相同的资源和链接，并在绑定的 Pi 会话中读取操作者提交的反馈。 [Pi 扩展与反馈说明](docs/pi.md)

## Windows 上运行

要在 Electron 窗口中使用 Studio，可按 Windows Desktop 指南构建并启动便携包。[Windows Desktop](docs/windows-desktop.md)

使用 `.node-version` 中的 Node.js 24 版本及 `package.json` 中的 pnpm 版本。在仓库根目录安装依赖，然后创建 Workspace 并导入本地 Parquet。

```powershell
pnpm install --frozen-lockfile
$workspacePath = Join-Path $env:TEMP 'data-governor-workspace'
$parquetPath = 'examples/nyc-taxi/data/yellow_tripdata_2024-01.parquet'
$cliPath = 'packages/cli/src/cli.ts'
node $cliPath workspace create $workspacePath --json
$version = node $cliPath dataset import $parquetPath --workspace $workspacePath --json | ConvertFrom-Json
$reference = "$($version.datasetId)@$($version.id)"
$sqlPath = Join-Path $env:TEMP 'data-governor-count.sql'
'SELECT count(*) AS rows FROM data' | Set-Content -Encoding ASCII -LiteralPath $sqlPath
node $cliPath query run --workspace $workspacePath --dataset $reference --file $sqlPath --json
node $cliPath daemon stop --json
node $cliPath query run --workspace $workspacePath --dataset $reference --file $sqlPath --json
```

查询通过 `data` 访问指定版本的数据。SQL 使用 `?` 占位符时可经 `--parameters` 传入 JSON 数组。`--limit` 和 `--offset` 控制分页。正式查询命令会按需启动本地 Daemon。

样本的下载地址、指纹和复查步骤见 [NYC TLC 验证说明](examples/nyc-taxi/README.md)。

```powershell
pnpm lint
pnpm typecheck
pnpm test
```

## HTTP 与 PostgreSQL 来源

在 Studio 的「数据源」或 CLI 中登记 HTTP Parquet 和只读 PostgreSQL 表，预览来源后导入固定的 Parquet 数据版本。 [登记、连接配置与验证](docs/remote-sources.md)

## 私有 S3 Parquet

在 Studio 或 CLI 中登记私有 S3 Parquet、预览并导入固定副本或固定引用。Pipeline 可在批准后将候选结果提交到托管 S3 前缀。 [连接配置、版本语义与 Windows 验收](docs/s3.md)

## P2 治理与交付

通过 `@data-governor/core` 登记 Pipeline 和 Query 修订，授权运行固定输入，查看验证报告，再批准提交。`@data-governor/asset` 将已提交版本、固定 Query、质量证据和用途声明封装在本地目录中。接收者导入后，可用本地数据版本和保存的规则重新核对结果。

Windows x64 的 Pipeline 可使用经本地操作者准备的 Python 脚本。 [本地 Python 执行器](docs/python-executor.md)

```powershell
pnpm verify:governance
```

此命令使用锁定的 NYC TLC 样本验证本地治理、提交与重开后查询。资产交付用具有明确再分发声明的合成夹具独立验收，覆盖重复导入、冲突和移除交付包后复核。 [真实样本验收脚本](examples/nyc-taxi/verify-governance.ts) · [跨 Workspace 验收](tests/governance.test.ts)

导出以 `manifest.json` 为提交标记。进程在写入清单前被强制结束时，接收端会拒绝该目录，操作者可以用新的目标路径重新导出。若进程在写入清单后、登记资产前退出，接收方仍可直接从完整目录导入。需要通过 Agent 下载时，可从原 Query 修订重新批准导出到新目录。

## 可选 DuckLake 托管表

Windows x64 操作者可启用固定版本的 DuckLake 扩展，再为特定 Pipeline 输出选择托管表。审批提交后，数据版本仍可用于 SQL、Dashboard 和 Asset。默认输出采用 Parquet。 [启用步骤与 Windows 验收](docs/ducklake.md)

## P0 基础依赖与参考版本

Windows 运行时采用 Node.js `24.18.0`，其内置 SQLite 版本为 `3.53.1`。SQL 使用 DuckDB Neo `1.4.5-r.1` LTS，服务使用 Hono `4.13.24` 和 `@hono/node-server` `1.19.19`，契约使用 Zod `4.6.7`。DuckDB Neo、Hono 及 Zod 使用 MIT 许可。 [DuckDB Neo](https://www.npmjs.com/package/@duckdb/node-api/v/1.4.5-r.1) · [Hono](https://www.npmjs.com/package/hono/v/4.13.24) · [Zod](https://www.npmjs.com/package/zod/v/4.6.7)

架构参考 Open Artifacts 的提交 `3f478f05971eda20a8df27ccb6c7f574eb865e53`，界面参考 UI Stacks 的提交 `71248f2685ef3b2d70bb7eee8a51eb5d81ebfd71`。两者分别采用 Apache-2.0 和 MIT 许可。 [Open Artifacts 接入调研](docs/research/open-artifacts-integration.md) · [UI Stacks](https://github.com/meya-lab/uistacks)
