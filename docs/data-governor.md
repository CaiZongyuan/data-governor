# Data Governor — 产品与工程实施计划

**规划基线 v0.1 | 2026-12-10 | 面向产品、前后端及 Coding Agent 开发人员**

> 已确认产品定位、本地架构、首个试用版范围及开发里程碑。示例 API、文件格式和性能指标为拟议契约或验收目标，依赖版本在对应的技术验证阶段锁定。

## 1. 产品定义

Data Governor 是一个本地优先的数据工作空间，首版优先服务会写 SQL 的个人分析师和研究者。产品的核心价值是交付一份接收者可以独立复核的数据结果。用户可以自行完成数据导入、治理、分析和交付，Agent 可通过同一套产品能力操作 Workspace。

核心参考 Open Artifacts 的独立服务、开放文件产物、专用编辑器和多客户端接入。Studio 的设计参考 UI Stacks 的组件和交互。

### 1.1 用户与价值


| 用户           | 核心任务          | 交付成果                  |
| ------------ | ------------- | --------------------- |
| 会写 SQL 的个人分析师、研究者（首版主要用户） | 导入、治理、分析和交付数据 | 接收者可独立复核的数据结果、来源与质量证据 |
| 小型 Agent 团队  | 自动执行数据任务并审核   | 质量证据、治理流程、可共享资产       |
| 应用开发者        | 嵌入数据能力或远程调用   | Core SDK / Client SDK |
| 数据消费者        | 获取并验证已有数据产品   | 可导入的数据资产包             |


首个验证场景使用公开 NYC TLC 出租车数据。分析师从原始 Parquet 生成治理后的数据版本，完成分析，并将结果连同来源和质量证据交给另一位使用者。接收者在自己的 Workspace 中导入和复核。Agent 互操作也使用同一场景验证。

### 1.2 首个试用版范围

| 能力 | Windows 试用版交付 |
| --- | --- |
| Connect | 导入本地 Parquet，登记来源并生成受管理的 Dataset Version |
| Explore | Schema、分页预览、字段统计和缺失值 |
| Govern | 登记 SQL Pipeline，授权运行，独立验证，审核后提交 Parquet 版本 |
| Analyze | 保存 SQL 与参数，按固定版本重跑 Query，分页查看结果 |
| Publish | 本地 Asset 导出导入，核验内容指纹、来源与许可，重跑 Query 和质量检查 |
| Agent 接入 | Codex 和 Pi 经同一套 CLI 和 Skill 检查数据、登记草稿、查看状态并交接已批准的 Asset |

Dashboard 在试用版之后的里程碑交付。Electron、HTTP、S3、只读 PostgreSQL、Python、DuckLake、MCP 和 Harness 插件各自排期。 [开发里程碑](#13-开发里程碑与任务拆分)

## 2. 产品交互

### 2.1 交付形态

- **Web Studio** 由本地 Daemon 提供 React 页面和 API。试用者在 Windows 浏览器中完成导入、治理、查询和交付。
- **CLI** 连接同一个 Daemon，支持终端操作和 Harness 自动化。
- **Desktop** 规划为 Electron 薄壳，复用 Studio 及 Daemon，独立验证安装与进程生命周期。
- **Embedded** 规划为由宿主应用直接使用 Core，并遵守同一 Workspace 写锁。

### 2.2 信息架构

试用版侧栏提供 Workspace 切换以及 Sources、Datasets、Pipelines、Queries、Assets、Runs 导航。资源页标题显示引用的版本或修订。用 UI Stacks 的树形列表和页签作为键盘导航参考，覆盖焦点移动、展开收起、快速定位和可访问标签。 [Tree View](../.references/uistacks/components/navigation/tree-view.tsx) · [Tabs](../.references/uistacks/components/navigation/tabs.tsx)


| 页面           | 关键操作                             | 主要状态             |
| ------------ | -------------------------------- | ---------------- |
| Sources      | 导入本地 Parquet、查看已登记来源                 | 可导入、已登记、失败    |
| Datasets     | 预览、Schema、Profile、Contract、血缘、版本 | 已导入、已提交、验证失败     |
| Pipelines    | 编辑 SQL、选择输入、预览、运行、验证、提交         | 草稿、运行中、待审、已提交    |
| Queries      | SQL 编辑器、参数、执行、结果表、保存             | 未运行、运行中、成功、取消、失败 |
| Dashboards（P4） | Mosaic 图表和表格、联动筛选、编辑布局、保存        | 草稿、已保存、引用失效      |
| Assets       | 构建包、查看许可和证据、导出、导入                | 待审批、已导出、拒绝       |
| Runs         | 状态、日志、耗时、输入输出、失败、取消              | 排队至终态            |
| Integrations（后续） | CLI 安装提示、MCP 配置、插件状态             | 已连接、未连接          |


试用版使用以 UI SDK 为组件底座的 shadcn/ui，以及 CodeMirror SQL 编辑器。Studio 的 shadcn 配置为 `ui-sdk-nova`，初始化使用 `pnpm dlx shadcn@latest init --base ui-sdk --preset nova --template vite --name studio --no-monorepo -y`。对话框、标签页与目录树使用 UI SDK React 的键盘和焦点行为，组件外观由 Warm Clay 主题定义。Dashboard 在 P4 支持手动选择数据源、图表类型、字段、聚合、筛选和布局，并提供 Spec 编辑器。Mosaic 组件由 React 适配器管理订阅、请求和 DOM 的生命周期。

### 2.3 关键用户流程

1. 用户导入本地 Parquet，系统登记来源和内容指纹，生成初始 Dataset Version。
2. 用户或 Agent 读取 Schema 和 Profile，编写并登记治理 Pipeline 草稿。
3. 用户在 Studio 授权执行，SQL 写入候选输出。独立验证通过后，用户查看质量报告并批准提交治理后的 Dataset Version。错误级失败保留报告和既有版本。
4. 用户保存绑定治理后数据版本的 Query，并查看可复跑的查询结果。
5. 用户在 Studio 审核来源、许可与质量证据并批准导出。Agent 可以交接已批准的 Asset 包。
6. 接收者在自己的 Workspace 导入 Asset，核验内容指纹，主动重跑 Query 和适用于交付数据的质量规则。重复导入同一包时复用已有结果。

用户可以在 Studio 独立完成全流程。CLI 的 Agent 凭据用于检查数据、登记草稿、查看 Run 以及交接已批准的 Asset。

## 3. 技术架构与边界

```mermaid
flowchart TB
  W[Local Browser] --> UI[React Web Studio]
  A[External Agent Harness] --> C[CLI with Skill]
  UI --> SDK[Client SDK]
  C --> SDK
  SDK --> S[Local Daemon]
  S --> K[Core: Workspace / Catalog / Governance / Execution / Asset]
  K --> M[(SQLite metadata)]
  K --> O[Local file adapter]
  K --> Q[DuckDB Neo SQL executor]
  Q --> F[(Managed Parquet)]
  O --> F
```

### 3.1 分层责任


| 层                 | 负责                            | 不负责                       |
| ----------------- | ----------------------------- | ------------------------- |
| Protocol          | 资源 Schema、URI、API 请求/响应、错误和事件 | IO、HTTP、UI                |
| Core              | 工作空间、资源修订、数据访问约束、执行/验证/提交、资产  | Electron、Hono、LLM、Harness |
| Daemon            | 服务发现、身份校验、连接管理、任务协调、事件流       | 重复实现领域逻辑                  |
| Client            | API 封装、事件重连、服务发现              | 直接写 SQLite、执行领域逻辑         |
| Studio            | 产品交互、专用资源编辑器、Mosaic 渲染        | 持有存储密钥、直接 SQL 连接          |
| Desktop           | 窗口、系统文件选择、进程生命周期、安装更新         | 数据治理逻辑                    |
| Agent Integration | 工具发现、产物注册、展示、反馈               | 自建 Agent Loop 或模型调用       |


依赖方向：Protocol ← Core ← Daemon；Protocol ← Client ← Studio/CLI/MCP/Plugins。Core 通过窄接口调用 Storage/Compute 实现，禁止反向依赖产品层。使用 TypeScript strict、ESM、pnpm workspace；首期模块化单体，不按目录拆成微服务。

### 3.2 进程与部署

首版采用可信单用户的本地部署。默认每个 OS 用户一个 Daemon，持有其打开 Workspace 的独占写锁。Studio、CLI 和 Agent 可并发连接同一 Daemon，由 Core 统一执行修订与提交规则。拟议的 Embedded 模式也需要取得同一把锁，冲突时拒绝写入。锁的所有权检查涵盖陈旧 PID、随机实例 ID 和崩溃恢复。 [写入边界 ADR](adr/0001-local-daemon-workspace-writes.md)

Daemon 默认只监听 127.0.0.1（或受保护的本地 IPC）；随机端口、随机访问令牌，服务发现文件使用 OS 私有权限。浏览器通过同源会话或受控令牌机制认证，检查 Host/Origin、CSRF，不能把 localhost 当成安全边界。Desktop renderer 关闭 Node integration，启用 contextIsolation/sandbox，preload 暴露窄接口；不向前端发放 S3 凭证。

关闭窗口后，Daemon 可继续运行任务。显式 Quit 时提示正在运行的任务，允许保留 Daemon 或取消退出。原生模块由独立 Node 后端加载，后端与客户端握手检查协议版本。P1 先在 Windows 验收，安装和跨平台验证随相应分发里程碑排期。远程服务以后增加 TLS、组织权限、独立执行隔离。

## 4. 依赖决策（ADR 基线）


| 依赖                              | 决策            | 用途 / 约束                                                                     |
| ------------------------------- | ------------- | --------------------------------------------------------------------------- |
| Node.js 24 LTS + TypeScript     | 必选            | 固定具体版本；检查 node:sqlite 稳定性和原生模块 ABI                                          |
| @duckdb/node-api                | 必选            | 唯一默认 SQL 计算；不要把大表转换成 JS 对象                                                  |
| node:sqlite                     | 必选            | 领域 Catalog 与状态；事务、迁移、备份                                                     |
| Zod                             | 必选            | 统一资源和操作契约；导出 JSON Schema                                                    |
| OpenDAL Node binding            | S3 阶段验证       | 验证通用文件流式操作、范围读取和原生包。P1 先通过窄接口使用 Node FS，S3 阶段按验证结果选定对象存储适配器        |
| DuckDB extensions               | 按需            | httpfs、postgres、sqlite、json、parquet；版本匹配，固定来源，禁止任意安装                        |
| DuckLake                        | 可选，托管表阶段验证   | 托管表、快照、事务，与 Neo 版本兼容后启用                                                  |
| Hono                            | Daemon        | HTTP API，Node adapter 按官方用法选定                                               |
| React / Vite / Tailwind         | Studio        | 单一前端构建                                                                      |
| shadcn/ui                       | Studio        | 表单、导航、对话框、分页表和基础交互                                                |
| UI SDK (ui-sdk.dev)             | Studio        | `@ui-sdk/react` 与 `@ui-sdk/core` 提供 shadcn/ui 组件及目录树的交互行为                  |
| TanStack Router / Query         | Studio        | 路由和请求缓存，不承担数据分析                                                             |
| Mosaic                          | 拟议分析框架，Dashboard 开发前验证 | 表格、图形、Coordinator、Spec                                                 |
| apache-arrow                    | Mosaic 适配需要时  | Arrow IPC 数据交换；确认 Neo 输出方案，禁止宣称零拷贝                                          |
| CodeMirror 6                    | Studio        | 试用版编辑 SQL，随后按功能需要扩充 Python 和 JSON 编辑                                 |
| Electron                        | Desktop       | 薄壳，验证签名、更新、各平台原生模块                                                          |
| uv + Python                     | 可选执行器         | 受控脚本、锁定依赖；不预装科学计算库、不启动常驻 Python 服务                                          |
| MCP 官方 SDK                      | Agent adapter | 确认官方稳定版本和包名，不绑定 Core                                                        |


**排除：** Mirage（外部 Agent 环境，先通过 CLI/导入互操作）、Perspective、TanStack Table、Vega-Lite、OpenUI（减少分析/渲染重叠）、Unstorage、独立对象存储服务、自研 Lakehouse、DuckDB-WASM、Airflow、dbt、Redis、Kafka、Jupyter、Marimo、LangChain 等。只有明确需求和 ADR/Benchmark 支持时才增依赖。

注意：OpenDAL 处理通用对象，DuckDB 原生 httpfs 直接查询 Parquet，两条数据路径不重复传输；DuckLake 不是对象存储而是表管理。不得为了统一接口强迫 DuckDB 经 JS/OpenDAL 全量下载。

## 5. 参考项目与阅读任务

下列是官方入口与重点研究内容，不要求复制其全部实现。一些需要精读的源码可以clone到 `.references/` 目录下。


| 项目             | 链接                                                                                                                           | 必读机制 / 交付研究结果                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open Artifacts | [本地接入调研](research/open-artifacts-integration.md) | 参考 commit `3f478f05971eda20a8df27ccb6c7f574eb865e53`。已核对 MCP、Pi 原生扩展、CLI、服务发现、资源打开与会话反馈。Editor 与 Data type 随对应工作包继续核对 |
| UI Stacks      | [本地参考源码](../.references/uistacks/README.md) | 参考 commit `71248f2685ef3b2d70bb7eee8a51eb5d81ebfd71`。MIT 组件源码和设计变量用于导航、数据分页、Run 状态和审批交互。完整 Pro 屏幕以仓库中的演示为参考 |
| DuckDB         | [https://duckdb.org/docs/](https://duckdb.org/docs/)                                                                         | Neo API、Parquet、httpfs、secrets、流式结果、取消、资源限制、SQL 安全                                                                                                                            |
| DuckLake       | [https://ducklake.select/docs/](https://ducklake.select/docs/)                                                               | Catalog、snapshot、time travel、事务、Schema evolution、清理策略                                                                                                                         |
| OpenDAL        | [https://github.com/apache/opendal](https://github.com/apache/opendal)                                                       | Node binding 的 Operator、stream、list、stat、retry、S3 endpoint、原生包体积                                                                                                              |
| Mosaic         | [https://github.com/uwdata/mosaic](https://github.com/uwdata/mosaic)                                                         | Coordinator、Selection、Connector、Arrow IPC、Table、vgplot、mosaic-spec，测试服务端 Neo 适配                                                                                               |
| UI SDK         | [https://ui-sdk.dev/](https://ui-sdk.dev/)                                                                                   | 状态、行为、组件组合、Agent Bridge；只采用有收益的机制                                                                                                                                             |
| shadcn/ui      | [https://ui.shadcn.com/](https://ui.shadcn.com/)                                                                             | 设计系统、组件代码所有权、主题、可访问性                                                                                                                                                          |
| Mirage         | [https://github.com/strukto-ai/mirage](https://github.com/strukto-ai/mirage)                                                 | VFS、virtual CLI、外部数据接入；互操作参考而非依赖                                                                                                                                              |
| uv             | [https://docs.astral.sh/uv/](https://docs.astral.sh/uv/)                                                                     | PEP 723、脚本锁文件、Python 版本、离线缓存                                                                                                                                                  |
| Electron       | [https://www.electronjs.org/docs/latest/](https://www.electronjs.org/docs/latest/)                                           | 安全清单、preload、子进程生命周期、打包                                                                                                                                                       |
| OpenLineage    | [https://openlineage.io/](https://openlineage.io/)                                                                           | Dataset/Job/Run、Facets；后续血缘导出兼容                                                                                                                                               |
| Frictionless   | [https://specs.frictionlessdata.io/](https://specs.frictionlessdata.io/)                                                     | Data Package、Table Schema；资产交换参考                                                                                                                                              |
| ODCS           | [https://bitol-io.github.io/open-data-contract-standard/](https://bitol-io.github.io/open-data-contract-standard/)           | 数据契约参考，不强制内部全量实现                                                                                                                                                              |
| Croissant      | [https://mlcommons.org/working-groups/data/croissant/](https://mlcommons.org/working-groups/data/croissant/)                 | 机器可读训练数据描述，后续可选导出                                                                                                                                                             |
| NYC TLC        | [https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page) | 真实数据与数据字典、许可核验、跨年 Schema 差异                                                                                                                                                   |


不要复制参考项目代码而不检查许可证及义务。本计划不声称已核验所有最新 API 或运行兼容性。

## 6. Monorepo

```text
open-data/
  packages/
    protocol/        # Zod schemas, URI, API/event contracts
    core/            # workspace, catalog, datasets, governance, execution, assets
    storage/         # file and object adapters, capability checks
    compute/         # DuckDB, optional DuckLake, Python executor
    daemon/          # Hono, task scheduling, service discovery, SSE
    client/          # HTTP client, reconnect, typed methods
    cli/             # CLI, JSON output
    mcp/             # thin bridge
  apps/
    studio/          # React app, shell, five resource editors
    desktop/         # Electron shell and packaging
  plugins/           # Pi first, Codex second; others later
  skills/open-data/  # SKILL.md and concise reference docs
  examples/nyc-taxi/
  benchmarks/
  tests/
  docs/adr/
```

初期可在一个 package 内建立多个内部模块，待接口稳定后拆包；不得为每个 Feature 启动独立进程。

## 7. Workspace 与资源协议

### 7.1 文件结构

```text
workspace/
  workspace.json
  datasets/trips/dataset.json
  datasets/trips/contract.json
  pipelines/normalize/pipeline.json
  pipelines/normalize/transform.sql
  queries/daily-trips/query.json
  queries/daily-trips/query.sql
  dashboards/overview/dashboard.json
  dashboards/overview/mosaic.json
  assets/
  data/raw/
  data/objects/
  .opendata/catalog.sqlite
  .opendata/staging/
  .opendata/logs/
```

普通文件是可编辑的 Draft。显式登记时校验定义及引用，将实际登记的内容和指纹保存为不可变快照。SQLite 是资源身份、已登记修订、已提交 Dataset Version 和 Run 状态的权威记录。Run 按引用读取对应定义快照，更新磁盘草稿后须再次登记，才能选用新的 Resource Revision。恢复运行历史需要备份数据库及其引用的受管理文件。 [定义快照 ADR](adr/0003-register-resource-definition-snapshots.md)

### 7.2 五种产物

- **Dataset** 按稳定的业务含义和记录粒度登记身份、来源、Schema、许可和已提交版本。试用版使用受管理的 Parquet 文件。
- **Pipeline** 保存 SQL 步骤、输入、输出和质量规则引用，授权执行时固定具体修订与输入版本。
- **Query** 保存 SQL、参数 Schema、固定 Dataset Version 和结果限制。
- **Asset** 携带固定数据版本、来源与许可、内容指纹、质量规则及报告、可重跑的 Query。
- **Dashboard** 在 P4 保存 Mosaic Spec、数据引用、布局及筛选默认值。

Pipeline 显式指定输出目标。对逐笔行程做字段清洗可以提交到同一 Dataset，物化每日汇总时使用独立的派生 Dataset，并记录输入版本的血缘。 [领域术语](../GLOSSARY.md)

Source、Run、Profile、Contract、Feedback 和 Dataset Version 是关联领域记录。Source 可在 Sources 页操作。

### 7.3 拟议 TypeScript 契约

```ts
type Kind = 'dataset' | 'pipeline' | 'query' | 'dashboard' | 'asset';
type ResourceRef = { workspaceId: string; id: string; revision?: number; versionId?: string };
interface ResourceManifest {
  schemaVersion: 1;
  id: string; // UUID, stable within workspace
  kind: Kind;
  title: string;
  revision: number;
  entry?: string; // relative path, checked against traversal and symlinks
  dependencies: ResourceRef[];
}
type DataLocation =
  | { type: 'external'; sourceId: string; locator: string }
  | { type: 'files'; objects: { uri: string; sha256: string; bytes: number }[] }
  | { type: 'ducklake'; lakeId: string; table: string; snapshotId: string };
interface DatasetVersion {
  id: string; datasetId: string; location: DataLocation;
  reproducible: boolean; schemaDigest: string; createdByRun?: string;
  sourceRefs: ResourceRef[]; rightsRef?: string; createdAt: string;
}
```

已保存的 Query 和 Dashboard 默认引用一个已提交、可复现的 Dataset Version。发布 Dataset v3 后，固定引用 v2 的月报仍读取 v2。试用版由用户显式切换版本。接入外部实时数据后可显式选用实时引用，并记录读取时间及可取得的 ETag 或源版本。内容指纹使用 SHA-256。

Resource Revision 标识 Pipeline、Query、Dashboard 等资源定义的修订，Dataset Version 标识 Dataset 的已提交数据状态。资源 URI 例如 `open-data://workspace/<wid>/dataset/<id>?version=<vid>`，服务 URL 由客户端动态解析。 [领域术语](../GLOSSARY.md) · [版本引用 ADR](adr/0002-pin-saved-analysis-to-dataset-versions.md)

### 7.4 SQLite 表（逻辑设计）

`workspaces`、`sources`、`resources`、`resource_revisions`、`dataset_versions`、`runs`、`run_inputs`、`run_outputs`、`quality_results`、`feedback`、`events`、`asset_releases`、`asset_imports`。启用外键，约束资源修订、Run 幂等键与目标 Workspace 中 Asset 包身份的唯一性。为 Workspace、资源类型、标题、Run 状态与时间、血缘边建索引。Schema migrations 逐版本执行，升级前备份，失败时保持 Workspace 关闭。Catalog 保存密钥引用，凭证保存在 OS keychain 或受保护的本地配置中，日志过滤凭证。

### 7.5 Asset 的独立复核

试用版使用本地包交付受管理的 Parquet 与 Manifest。Manifest 记录包身份、数据版本、文件指纹、Schema、来源、许可及质量证据。包内保存适用于交付数据的质量规则、原始验证报告和固定数据引用的 Query。接收者在目标 Workspace 导入并核验包，再主动执行 Query 和输出质量检查。原始输入和生产 Pipeline 的完整回放可按需要扩展。

首次导入建立本地资源引用并保留来源 Workspace、资源、数据版本和定义修订的身份。包内 Query 指向核验后的本地 Dataset Version。Manifest 列出包内文件及其指纹，逐文件校验后以包身份和 Manifest 指纹识别重复导入。重复导入同一包返回已有结果。若已登记的包身份对应不同内容，导入返回冲突并保留已有资源。 [Asset 导入 ADR](adr/0006-preserve-asset-identity-on-import.md)

## 8. Storage、Compute 与提交语义

### 8.1 Storage 接口

```ts
interface ObjectStore {
  stat(uri: string): Promise<ObjectMeta>;
  read(uri: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>>;
  write(uri: string, data: ReadableStream<Uint8Array>, options?: WriteOptions): Promise<ObjectMeta>;
  list(prefix: string, cursor?: string): Promise<ListPage>;
  remove(uri: string): Promise<void>;
}
```

P1 通过窄接口使用 Node FS 完成本地文件操作。S3 连接器阶段验证 OpenDAL，并按后端检查条件写、范围读、分片写和原子重命名能力。大型数据查询直接交给 DuckDB。缓存和 staging 有独立配额，清理只处理没有被有效版本或未完成 Run 引用的对象。

### 8.2 Compute

SQL 默认 DuckDB Neo。不同操作使用独立连接或受控 session；设置内存、线程、临时文件及结果限制；分页需要稳定排序，返回明确截断信息。对于外部 PostgreSQL，只读账号并限制表范围。动态 SQL 的安全不能靠 SELECT 前缀判断；可信本地模式与隔离执行模式明确区分。禁止任意扩展、任意文件/网络访问，未验证强隔离之前不允许在远程多租户环境执行不可信 SQL。

DuckLake 可选托管表：版本引用其 snapshot ID；不重写物理 Parquet 元数据，不私自删除 DuckLake 文件。DuckLake Catalog 与应用 Catalog 分开管理，可位于同一存储环境但使用独立数据库文件。应用提交与 DuckLake 事务并非天然原子；采用 run ID 关联、提交意图、恢复核对及不可见候选版本，不声称跨库 ACID。不可变 Parquet 提供基线存储，DuckLake 采用前验证兼容性与恢复语义。

### 8.3 Run 生命周期

```text
queued -> running -> validating -> awaiting_approval -> committing -> succeeded
              |           |                |                 |
              +---------- failed / cancelled / interrupted --+
```

用户在 Studio 授权执行时固定 Pipeline 修订、输入版本、定义指纹、规则版本、执行器版本、调用者、权限、输出目标、目标 Dataset 的当前版本和 idempotency key。首次提交的输出目标以无当前版本为基线。Run 写入独立 staging 路径并调用独立验证入口。通过验证的候选结果进入 `awaiting_approval`，用户看到质量报告后可批准提交。Daemon 分别记录这两个动作。 [提交批准 ADR](adr/0004-separate-run-execution-and-version-approval.md)

候选文件写完并校验后，SQLite 在同一个事务中核对目标 Dataset 的当前版本，发布 Dataset Version 并更新 Run 状态。若另一 Run 已提交到同一目标，批准请求返回 `409`，记录版本冲突并保留候选结果和报告。用户可看到最新版本后重新发起 Run。崩溃恢复按提交意图幂等核对对象指纹和目标版本，已完成的提交返回原版本。取消请求须中断正在执行的查询或子进程，进入提交临界区后完成该次事务。 [版本冲突 ADR](adr/0005-check-target-dataset-version-on-commit.md)

规则候选包括 not-null、unique、range、accepted-values、referential integrity 和受控 SQL assertion。错误级规则失败时终止提交并保留报告，警告随报告记录。验证读取授权时固定的规则修订。报告记录检查分母、规则版本、失败数及经脱敏的有限异常样本。

### 8.4 Python Executor

Python 是可选产品能力：Studio Pipeline Editor 和 CLI 可选择 Python；Core 仅依赖 Executor 契约。uv 按需发现或配置，脚本支持 PEP 723 和锁文件；记录 Python/uv 版本、依赖锁、脚本 digest、输入输出与随机种子（适用时）。每个 run 独立目录、明确输入只读文件、输出目录；大数据以 Parquet 交接，禁止通过 stdout 返回完整表。Python 输出先校验，再纳入版本提交。stdout/stderr 有界、脱敏；超时和进程树取消；默认禁止未经批准的依赖安装。uv 是依赖隔离而非安全沙箱，首期仅可信本地、显式审批，远程执行待真正 OS/容器隔离实现。

Windows x64 的操作步骤、脚本交接格式和验收命令见 [本地 Python 执行器](python-executor.md)。

## 9. Daemon、Client 与 API

### 9.1 服务生命周期

`open-data daemon start|status|stop`；启动时获得用户级实例锁、创建服务发现记录、迁移元数据、恢复未结束任务；退出时停止接收新任务、处理执行中任务并释放锁。CLI 默认连接已有服务，按需自动启动；启动并发须幂等。Daemon 与 Electron 可以分别安装，Desktop 不应成为 headless 模式的依赖。

### 9.2 API 基线

统一 `/api/v1`，由 Zod 定义 JSON 请求和响应。试用版查询传输有界结果页，文件以流传输。HTTP 接口调用对应的 Core 领域操作。Dashboard 阶段验证 Arrow IPC。


| Method / Path                              | 功能                                |
| ------------------------------------------ | --------------------------------- |
| GET /health                                | 版本、协议、运行状态                        |
| GET /capabilities                          | 可用 executor、connector、renderer、限制 |
| GET/POST /workspaces                       | 列表、新建/打开工作空间                      |
| GET/POST /workspaces/:wid/sources          | 连接配置与注册                           |
| POST /workspaces/:wid/sources/:sid/test    | 验证连接                              |
| GET /workspaces/:wid/resources             | 分页查询与过滤                           |
| POST /workspaces/:wid/resources/import     | 校验文件并登记资源修订                       |
| GET /workspaces/:wid/resources/:id         | 获取资源与修订号                          |
| PATCH /workspaces/:wid/resources/:id       | 以 expectedRevision 登记定义修改             |
| POST /workspaces/:wid/datasets/import     | 授权导入本地 Parquet，生成初始版本 |
| GET /workspaces/:wid/datasets/:id/versions | 版本列表                              |
| POST /workspaces/:wid/datasets/:id/profile | 创建 profiling run                  |
| POST /workspaces/:wid/queries/execute      | 有界查询或结果流                          |
| POST /workspaces/:wid/runs                 | 校验 Studio 人工授权，运行固定修订的 Pipeline |
| GET /workspaces/:wid/runs/:id              | 状态与证据                             |
| POST /workspaces/:wid/runs/:id/cancel      | 由 Studio 操作者请求取消 |
| POST /workspaces/:wid/runs/:id/approve     | 校验 Studio 人工批准，同事务核对目标版本并提交候选 |
| POST /workspaces/:wid/assets/export        | 校验 Studio 导出批准，生成指定版本和 Query 的 Asset 包 |
| GET /workspaces/:wid/assets/:id/download   | 获取已有且已批准导出的 Asset 包 |
| POST /workspaces/:wid/assets/import        | 核验本地包，登记导入或返回已有本地引用 |
| POST /workspaces/:wid/feedback             | 创建反馈（后续）                              |
| GET /workspaces/:wid/events                | SSE 订阅                            |


错误使用 `{code,message,retryable,details?,requestId}`。`409` 包括资源修订、目标数据版本与 Asset 内容冲突，`422` 表示无效契约或资源引用，`403` 表示权限不足，`429` 表示资源限制。长任务返回 `202` 和 Run ID，由 Daemon 持久化状态。Mosaic 查询接口使用绑定 Workspace、资源版本和查询策略的短生命周期 session，并设定结果大小、临时表配额和超时限制。

SSE 事件具有递增 ID、workspaceId、resourceId、revision、runId（适用时）与时间；事件和相关状态变更在同一 SQLite 事务中记录。支持 Last-Event-ID 重连，超出事件保留窗口时提示全量重新同步；事件不包含敏感数据。客户端收到变更后重新请求权威状态，而非仅以事件推断最终状态。

## 10. Studio 与资源编辑器

### 10.1 UI 实现规则

- React Studio 经 Client SDK 访问 Daemon。TanStack Query 维护服务端状态，编辑草稿和临时筛选保留在本地。各资源页共用标题、修订、状态和来源展示，按各自任务提供编辑器。
- Query 页把 CodeMirror、固定数据版本和分页结果放在同一个工作视图。结果区显示返回范围和截断状态，数值列采用等宽数字并右对齐。总数在服务提供时显示。 [分页](../.references/uistacks/components/navigation/pagination.tsx) · [数据表排版](../.references/uistacks/skills/uistacks/topics/screens.md)
- Run 页展示 Daemon 返回的阶段、耗时及当前可用操作。确认提交时同时展示输入版本、候选结果和质量证据，提交动作绑定对应 Run 的候选输出。版本冲突时显示预期与当前目标版本。阶段变化可被辅助技术感知，确认后焦点返回合理位置。 [Run 进度](../.references/uistacks/components/ai-chat/generation-progress.tsx) · [审批面板](../.references/uistacks/components/ai-agents/approval-request.tsx)
- shadcn/ui 提供基础组件。样式从语义化的表面、文本、状态和焦点颜色构建，覆盖明暗主题、键盘焦点、图标按钮标签与减少动效设置。UI Stacks 源码提供可参照的交互，直接采用单个组件时评估其依赖。 [设计变量](../.references/uistacks/styles/tokens.css) · [可访问性检查](../.references/uistacks/skills/uistacks/topics/check.md)
- P4 按页加载 Mosaic Coordinator，分析联动状态由 Coordinator 管理，各 Dashboard 卸载时取消请求并释放资源。Dashboard 保存原生 Mosaic Spec，外层 Manifest 记录身份、数据绑定、依赖、权限及版本。Core 将 Spec 的资源引用解析为受授权的数据查询。

### 10.2 Mosaic 接入实验及回退

先实现 1 个数据预览表 + 2 个联动图 + 1 个筛选器。验证 Neo -&gt; Arrow IPC 的类型、null、timestamp、decimal、bigint 语义；检查 Arrow 转换是否全量 materialize，测量峰值内存。若社区扩展方案使用 nanoarrow，须验证平台/版本兼容及许可。允许有界聚合结果采用 Arrow JS 编码；不承诺零拷贝。Mosaic 的临时表及预聚合语句必须经过可信会话约束，不开放浏览器任意 SQL。

如果 Mosaic Table 无法满足大表浏览要求，先用 shadcn 普通分页表作为临时回退，仍保持统一 Query API。若 Arrow 通路未通过 Dashboard 前置验证，重新评审计算与可视化适配，使用 ADR 记录分析框架的重大取舍。

### 10.3 编辑器 Definition of Done


| 编辑器       | 必须交付                               | 验收                    |
| --------- | ---------------------------------- | --------------------- |
| Dataset   | Schema、分页预览、Profile、Contract、版本、血缘 | 可打开百万行数据集，不全量传输       |
| Pipeline  | 脚本编辑、输入/输出绑定、质量规则、Run、审核           | 失败不覆盖旧版本              |
| Query     | SQL、参数、取消、分页结果、保存                  | 相同固定版本查询可复现           |
| Dashboard（P4） | Mosaic 表格/图表/联动、手工配置、Spec、保存       | 可手工配置并重新打开同一数据版本 |
| Asset     | Manifest、证据、许可、导入导出                | 第二 Workspace 可重跑 Query 和包内质量检查 |


首期仅支持整资源修订冲突提示；不实现 CRDT/Yjs。前端必须展示加载、空数据、失败、取消、权限拒绝和冲突状态，禁止静默覆盖。

## 11. Agent 接入与人机协作

### 11.1 CLI 与 Skill

CLI 和 Skill 是试用版 Agent 接入面。Codex 和 Pi 使用同一套命令、JSON 输出和退出码。Agent 可以检查数据、运行受限查询、登记草稿、读取 Run 状态及获取已批准的 Asset。用户在 Studio 授权执行、批准提交和批准导出。

P1 的工程 CLI 以经授权的本地操作者身份创建 Workspace 和导入样本，供 Studio 交付前验收。

```bash
open-data workspace create ./nyc-taxi
open-data dataset import ./yellow_tripdata.parquet --format parquet
open-data query run --dataset <dataset-id>@<version-id> --file query.sql
```

试用版 Agent 使用限定凭据运行以下命令。

```bash
open-data dataset profile <dataset-id>@<version-id> --json
open-data query run --dataset <dataset-id>@<version-id> --file query.sql --json
open-data resource register ./pipelines/normalize --json
open-data run status <run-id> --json
open-data show query:<id> --json
open-data asset download <asset-id> --out ./export --json
```

这些命令和参数为接口示意。CLI 统一 `--json`、退出码、分页和错误码，stdout 输出结构化结果，stderr 输出诊断。`show` 返回可解析的资源 URI 和本地浏览链接。大结果返回摘要及资源引用。`SKILL.md` 记录如何检查数据、固定版本、准备待执行草稿、查询失败信息及交接资产，详细示例放在 reference。

### 11.2 产物注册和更新

Agent 用已有文件工具编辑 Manifest 和 SQL。`register` 校验 Schema、路径和引用，将定义及内容指纹保存为 Studio 可见的 Resource Revision。更新时提供 `expectedRevision`。已开始的 Run 用原修订快照，后续 Run 可选用已登记的新修订。监听文件是可选后续能力，文件内容和变化仅作为待校验的待登记数据。

### 11.3 MCP、插件、嵌入

Open Artifacts 为 Codex 提供 stdio MCP 桥，将工具请求转给本地 Daemon 的 `/mcp`。Pi 扩展在 Pi 侧注册原生工具，经 Harness Kit 的私有 WebSocket 绑定会话和调用 Daemon。普通 CLI 通过鉴权 HTTP 调用同一套工具。资源打开、反馈回到原会话和自动唤醒取决于 Harness 提供的能力。 [Open Artifacts 接入调研](research/open-artifacts-integration.md)

试用版以 Codex 和 Pi 验证共同 CLI。通用 stdio MCP 和 Pi 原生工具经 Client SDK 和 Daemon 提供 Workspace 目录、固定版本检查、受限查询、Run 状态和指向确切资源的 Studio 链接。Pi 扩展在 `session_start` 用 Workspace 与 Pi session ID 登记会话，操作者签发的 grant 同时限定这两项。 [stdio MCP 启动与工具说明](mcp.md) · [Pi 扩展与反馈说明](pi.md)

试用版资源可在本地浏览器单独打开。后续 iframe 嵌入使用显式允许的 origin、短期资源限定令牌、只读默认权限及 frame CSP。

### 11.4 Feedback

本地操作者可通过 CLI 将反馈提交给指定 Pi 会话，关联确切的 Dataset Version 或 Pipeline、Query 修订。反馈记录保存资源引用、可选 anchor、作者、文本、创建时间和已读时间。Pi 会话可主动查看待处理列表并确认已读，记录在重启后保留。新修订按各自的执行与提交授权处理。Pi 1.8.0 的本地接入使用显式收件箱读取。后台推送和自动唤醒留待后续。 [Pi 扩展与反馈说明](pi.md#提交和读取反馈)

## 12. 安全、数据权利与恢复


| 风险               | 首期控制                                                              |
| ---------------- | ----------------------------------------------------------------- |
| 路径穿越、恶意 manifest | canonical path、symlink 策略、URI allowlist、大小限制；导入压缩包防 Zip Slip/解压炸弹 |
| SQL/Python 越权    | 可信本地模式、明确审批、最小凭证、允许的扩展/源；不可信执行需真实隔离                               |
| 远程 HTTP SSRF     | 源授权、协议限制、重定向和 DNS 解析检查；禁止访问本地私有地址，用户明确批准的本地连接单独处理                 |
| 凭证泄漏             | keychain/私有配置、日志和报告脱敏、禁止传给 Renderer 或 Agent                       |
| 原始数据误删           | 不可变输入、受控清理、版本引用检查、显式删除审批                                          |
| 数据资产非法分发         | 记录来源及许可，权利未知阻止公开发布，独立审核；脱敏不是匿名化或授权                                |
| 并发覆盖             | Workspace 独占写入、定义 expectedRevision、Run 目标版本核对、幂等键 |
| 崩溃/网络失败          | staging + commit intent + 恢复检查，重试仅限幂等步骤                           |
| 跨进程权限            | 本地认证、Host/Origin 检查、Electron 安全配置、插件 scoped 权限                    |


首个试用版的信任边界是本地 OS 用户。Daemon 识别 Studio 人工会话和专门发给 Agent 的限定凭据。Agent 凭据可用于 `read`、`query`、`draft` 及读取已批准导出的 Asset。执行、提交和导出分别校验 `execute`、`approve`、`publish` 权限，记录操作者、确认的 Run 或 Asset 以及时间。来源管理由经授权的用户操作。发布包包含来源及权利说明。

## 13. 开发里程碑与任务拆分

| 里程碑 | 可验收成果 |
| --- | --- |
| P0 运行时验证 | 在 Windows 锁定样本和依赖，验证本地 DuckDB 查询和 SQLite 持久化 |
| P1 导入与查询 | 通过正式 CLI 导入本地 NYC TLC Parquet，按固定 Dataset Version 查询，重启 Daemon 后复查结果 |
| P2 治理与交付 | 通过 Core 集成验收 Pipeline 登记、授权执行、验证和提交，在第二 Workspace 重跑 Asset 的 Query 和质量检查 |
| P3 Windows 试用版 | 在 Web Studio 人工走通工作流，并由 Codex 和 Pi 使用 CLI 和 Skill 验证交接 |
| P4 Dashboard | 验证 Mosaic 接入后交付可手工配置和重开的联动 Dashboard |
| P5 功能扩展 | 按需求交付 Desktop、连接器、可选执行器及其他 Agent 接入 |

工作包按依赖并行推进，工期根据团队人员和验证结果排定。P0 核对依赖和样本，Mosaic、S3 和可选执行器分别在对应功能开发前验证。


| ID    | 工作包                    | 具体交付                                                    | 依赖                | 验收                         |
| ----- | ---------------------- | ------------------------------------------------------- | ----------------- | -------------------------- |
| P0-01 | 基础依赖与参考源码 | 记录 Open Artifacts、UI Stacks 参考版本，核对 Node 24、Neo、SQLite 的版本与许可 | 无 | 记录 P1 依赖的版本、来源和用途 |
| P0-02 | Windows 运行时验证 | 选定本地 NYC TLC Parquet 样本，在 Windows 上验证 DuckDB 查询与 SQLite 持久化 | P0-01 | 重启后可读回 SQLite 记录，数据来源、样本指纹、依赖版本和命令可复现 |
| P1-01 | Monorepo/CI | workspace、lint、typecheck、unit test、Windows native CI | P0-01 | 一键构建，Core 可独立运行 |
| P1-02 | Protocol | Workspace、Source、Dataset Version 和查询的最小请求、响应与错误契约 | P1-01 | 正反例契约测试 |
| P1-03 | Workspace/Catalog | SQLite schema、迁移、Workspace 写锁、资源和数据版本注册 | P0-02、P1-02 | 并发写入冲突可识别，重启后可查回版本登记 |
| P1-04 | 本地存储 | 本地文件适配、受管理文件、流式复制和内容指纹 | P1-02 | 真实 Parquet 往返，指纹一致，失败可识别 |
| P1-05 | 本地导入 | 记录本地 Parquet 来源，导入受管理文件并提交初始 Dataset Version | P1-03、P1-04 | 可按版本解析已导入文件 |
| P1-06 | SQL executor | DuckDB 连接、固定版本输入、参数、结果分页和资源限制 | P0-02、P1-02 | 与直接运行 DuckDB 的查询结果一致 |
| P1-07 | Daemon/Client 基础接口 | 最小服务发现、认证、写锁接入，以及 Workspace、导入和查询 API 与 Client SDK | P1-03、P1-05、P1-06 | Client SDK 能连接本地 Daemon，重启后可访问同一 Workspace |
| P1-08 | CLI baseline | workspace、dataset、query、daemon status | P1-07 | 在 Windows 上导入 NYC TLC Parquet，重启 Daemon 后按同一版本重新查询，结果一致 |
| P2-01 | Profiling | Schema、缺失值、字段统计 | P1-05、P1-06 | 与独立 SQL 基线一致 |
| P2-02 | 定义登记与 Run | 快照与修订、授权执行、输入固定、staging、任务状态 | P1-05、P1-06 | 修改草稿后在途 Run 保持原定义，失败和取消保留原始文件 |
| P2-03 | Contract/Verifier | 固定规则版本、独立检查、失败报告与审核证据 | P2-02 | 错误级规则失败会阻止提交 |
| P2-04 | Version/Lineage | Dataset 身份、目标版本核对、批准提交、版本引用、血缘与恢复 | P2-03 | 批准有效候选可发布，过期候选保留报告并报告冲突，恢复后可查回既有版本 |
| P2-05 | 保存 Query | SQL、参数 Schema、固定输入、保存和重跑 | P2-02、P2-04 | 重跑仍读取原数据版本 |
| P2-06 | Asset | 本地包、Manifest、来源与许可、规则及报告、Query、身份映射和幂等导入 | P2-03、P2-04、P2-05 | 第二 Workspace 可重跑 Query 与包内质量检查，重复导入复用原引用 |
| P3-01 | Daemon/Client 试用接口 | 扩展 Profiling、治理、保存查询、Asset、SSE、重连和凭据权限 | P1-07、P2-01、P2-06 | Studio 可分别授权执行、批准提交和批准导出。Agent 可下载已批准的 Asset，越权请求返回 `403` |
| P3-02 | Studio Shell | React、shadcn/ui（`--base ui-sdk`）、路由、Workspace 导航与样式变量 | P1-07 | Windows 本地浏览器可访问，键盘可完成资源导航 |
| P3-03 | Dataset/Sources | 本地导入、目录、预览、Profile、版本 | P3-01、P3-02 | 在 Studio 中操作真实本地数据 |
| P3-04 | Pipeline、Run 与 Query | CodeMirror、定义登记、运行、质量报告、候选审批、固定版本查询与分页 | P3-01、P3-02 | 用户通过 Studio 完成执行和提交，重跑保存的 Query |
| P3-05 | Asset Studio | 查看来源与证据、批准导出、导入与复核 | P3-01、P3-02 | 用户批准导出后，接收者可在独立 Workspace 复核结果 |
| P3-06 | CLI 与 Skill | 稳定 JSON 与退出码、草稿登记、资源打开、任务状态、已批准资产交接 | P3-01、P3-04、P3-05 | Codex 和 Pi 共用 CLI，Studio 可见同一修订和状态 |
| P3-07 | 试用版验收和文档 | Windows 本地启动、试用手册、端到端和恢复验证 | P3-03、P3-06 | 新用户按手册完成 §14.3 验收 |
| P4-01 | Mosaic 验证 | Neo → Arrow IPC → 表格、联动图和筛选 | P1-07 | 类型一致、内存有界、联动可用 |
| P4-02 | Mosaic Dashboard | connector、Spec、手工配置、保存与联动 | P3-04、P4-01 | 重新打开固定版本分析 |
| P5-01 | Desktop | Electron shell、后端生命周期、目标平台打包 | P3-07 | 安装即用，关闭窗口后任务继续 |
| P5-02 | HTTP 与 PostgreSQL | [HTTP 导入和只读 PostgreSQL 来源](remote-sources.md) | P1-05、P3-01 | 可登记、预览和导入 |
| P5-03 | S3 存储验证 | 验证 OpenDAL 原生包、私有桶、流式读写、范围读取与中断恢复 | P0-02、P1-04 | 指纹一致，缓冲区内存占用有界 |
| P5-04 | S3 连接 | [私有 S3 Parquet 导入与引用、托管对象读写](s3.md) | P3-01、P5-03 | 真实文件可导入、查询和复核 |
| P5-05 | Python 验证 | uv 锁定、进程超时、输入输出、取消 | P0-01 | 记录运行、取消与依赖行为 |
| P5-06 | Python 执行器 | Executor、uv、任务日志和输出校验 | P2-02、P5-05 | 可复现脚本及取消测试 |
| P5-07 | DuckLake 验证 | 创建表、追加、快照、时间旅行、恢复 | P0-02 | 记录兼容性与恢复语义 |
| P5-08 | DuckLake | 托管表适配、snapshot 引用与恢复 | P2-04、P5-07 | 普通 Parquet 工作流在适配器关闭时可用 |
| P5-09 | 通用 stdio MCP | 经 Client SDK 提供目录、检查、受限查询、Run 状态和资源打开 | P3-06 | 在 Codex 经 MCP 访问同一资源并核对权限 |
| P5-10 | Pi 原生适配与反馈 | 根据反馈需求验证原生工具、会话绑定、资源打开和反馈 | P3-06，P5-09 后交付 | 可定位发起任务的会话并验证反馈路径 |


建议由 Tech Lead 负责 Protocol、ADR 和跨模块验收，Data/Core 负责存储、计算、治理和 Asset，Platform 负责 Daemon、CLI 和分发，Frontend 负责 Studio 与 Mosaic。验收人员独立设计规则测试与故障用例，小团队可兼任。

## 14. 真实数据实验与 Benchmark

### 14.1 基准数据与工作流

试用版以 NYC TLC 官方公开的 Yellow Taxi 月度 Parquet 为基准。P0 固定具体月份、URL、下载日期、SHA-256、数据字典版本及适用条款，记录在 `examples/nyc-taxi/source-lock.json`。扩展样本可选跨年月份验证 Schema 变化，区域分析可使用 Taxi Zone Lookup 的 Parquet 副本并记录来源。100 MB、1 GB 和 10 GB 基准通过组合真实月份或选择真实记录构建，记录准确字节与行数。故障注入可使用专门标记的测试 fixture。

试用版端到端验收从导入、Profile、登记 `normalize.sql` 开始。用户在 Studio 授权执行，查看验证报告并批准版本，然后保存聚合 Query 并批准导出 Asset。接收者在第二 Workspace 导入，核验来源与文件指纹，独立重跑 Query 和包内质量规则。异常规则须按数据含义处理，例如依据数据字典识别有效的退款记录。

### 14.2 性能目标（拟定，非实测）


| 指标       | 测试方法                                     | 建议发布门槛                                      |
| -------- | ---------------------------------------- | ------------------------------------------- |
| 原生计算封装开销 | 相同机器/SQL/线程/存储，直接 Neo 与 Core，冷/热缓存分开     | 1GB/10GB 稳态 P50 执行时间开销 &lt;=15%，超出须 ADR     |
| 大文件 IO | 1 GB 本地读写，记录 RSS 和实际字节。S3 随对应功能测量 | 使用有界内存流式读写，内容指纹一致 |
| 数据预览     | 百万行数据、首屏、分页、排序                           | 只传所需分页，单次行数默认 &lt;=1000                     |
| 可视化（P4） | 2–4 视图、重复交叉过滤，记录 p50/p95 | 本地热缓存暂以 p95 ≤ 500 ms 为目标，按 P4 验证确认 |
| 冷启动 | Daemon 和 Studio 分别记录冷启动和常规启动 | P1 建立 Daemon 基线，P3 建立 Studio 基线 |
| 内存/安装 | 测量 CLI、Daemon、Studio 的 RSS、磁盘占用和分发体积 | 根据运行时与试用实测设预算 |
| 正确性 | 使用独立 SQL 基线验证固定版本与包内规则 | 查询及规则数值符合预先定义的语义比较 |
| Agent 互操作 | 在 Codex 和 Pi 中记录 CLI 调用、失败与重试 | 使用同一命令和输出契约完成交接 |


所有 benchmark 记录硬件、OS、Node/DuckDB 版本、数据 SHA、参数、查询、缓存状态、重复次数（建议至少 5 次）与原始结果，不能将模拟或单次测量作为性能结论。Windows 是重要目标平台；S3 网络结果与本地结果分开报告。

P3 启动基线使用 Windows 11 x64 build 26300、i7-12700H、31.7 GiB RAM、Node 24.18.0 和 DuckDB 1.4.5。使用已构建的 Studio、同一个已运行的 Chromium 和锁定的 NYC TLC Parquet，在已有 Workspace 中打开固定 v1 的数据目录页。计时从执行 `studio open` 开始，分别记录取得链接和浏览器显示数据集标题的时刻。每组重复五次，保留浏览器和 OS 缓存，启动过程无需执行 Profile 或 SQL。 [样本指纹](../examples/nyc-taxi/source-lock.json)

| Daemon 状态 | 取得链接（ms） | 数据目录可见（ms） | 目录可见中位数（ms） |
| --- | --- | --- | --- |
| 每次停止后新启动 | 797, 802, 910, 797, 788 | 1252, 1331, 1339, 1318, 1221 | 1318 |
| 已运行 | 233, 239, 249, 265, 253 | 312, 330, 364, 360, 351 | 351 |

### 14.3 Windows 试用版验收

- [x] 分析师从本地 Web Studio 导入 Parquet、查看 Profile、登记 Pipeline、授权执行、查看报告并批准提交，然后保存查询并批准导出 Asset。
- [x] 接收者在独立 Workspace 核验数据和来源，重新运行保存的 Query 和适用质量规则，结果符合独立基线。重复导入同一包复用本地引用，包身份相同但内容变更时报告冲突。
- [x] Codex 和 Pi 用同一套 CLI 和 Skill 检查数据、登记草稿、查看 Run 状态及交接已批准的 Asset。Studio 打开对应修订，过期 `expectedRevision` 返回冲突。Daemon 拒绝 Agent 凭据执行、批准提交或批准导出的请求。
- [x] 清洗逐笔行程仍按逐笔记录提交新版本，物化每日汇总时分配派生 Dataset 并追溯输入版本。两个 Run 写入同一 Dataset 时，落后于当前目标版本的候选返回 `409` 并保留候选和报告。
- [x] 文件编辑不影响在途 Run。错误级规则失败时保留报告与既有版本，取消和崩溃后提交状态与实际文件一致。
- [x] 重启后固定版本仍可查回，试用手册能引导用户完成启动、恢复和权限配置。

P3 在 Windows 浏览器中导入 NYC TLC 样本并确认 Profile，另用三行合成数据走完人工审批和跨 Workspace 交接。Pi 登记的 r1 草稿在 Studio 审核并提交为 v2，Codex 和 Pi 分别下载了同一 Asset。接收方复核结果为 `a`、`c` 两行，重启后固定在 v2 的查询仍返回相同结果。 [试用手册](../README.md#打开-studio) · [Studio 集成测试](../tests/studio.test.ts) · [NYC TLC 治理验收](../examples/nyc-taxi/verify-governance.ts)

## 15. 下一步扩展与明确决策

P4 交付 Dashboard。其他扩展按工作包排期，优先复用既有资源协议、Client SDK 和权限。Mirage Connector、SaaS 数据发现、外部嵌入、多用户事务和远程计算由具体使用场景决定。

P0 验证 Windows 上的本地运行时。OpenDAL 流式存储、Neo 与 DuckLake 兼容性、Mosaic 与 Arrow IPC、UI SDK 与 shadcn/ui、Electron 打包和 Daemon 生命周期、Python 的执行边界及复现性由各功能对应的工作包验证。

**最终工程原则：一个领域内核，一个主要 SQL 引擎，一个主要可视化框架，一套数据资源协议，多个客户端，零强制 Agent Harness。**
