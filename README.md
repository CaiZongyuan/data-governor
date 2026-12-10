# Data Governor

本地运行的数据底座。CLI 提供 Parquet 导入、固定版本 SQL 查询和 Daemon 重启后的复查能力。Core 提供 SQL 治理、质量验证、批准提交和 Asset 交付。 [产品与实施计划](docs/data-governor.md)

## Windows 上运行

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

## P2 治理与交付

通过 `@data-governor/core` 登记 Pipeline 和 Query 修订，授权运行固定输入，查看验证报告，再批准提交。`@data-governor/asset` 将已提交版本、固定 Query、质量证据和用途声明封装在本地目录中。接收者导入后，可用本地数据版本和保存的规则重新核对结果。

```powershell
pnpm verify:governance
```

此命令使用锁定的 NYC TLC 样本验证本地治理、提交与重开后查询。资产交付用具有明确再分发声明的合成夹具独立验收，覆盖重复导入、冲突和移除交付包后复核。Studio 审批界面和 Agent 接入 API 对应 P3。 [真实样本验收脚本](examples/nyc-taxi/verify-governance.ts) · [跨 Workspace 验收](tests/governance.test.ts)

导出以 `manifest.json` 为提交标记。进程在写入清单前被强制结束时，接收端会拒绝该目录，操作者可以用新的目标路径重新导出。

## P0 基础依赖与参考版本

Windows 运行时采用 Node.js `24.18.0`，其内置 SQLite 版本为 `3.53.1`。SQL 使用 DuckDB Neo `1.4.5-r.1` LTS，服务使用 Hono `4.13.24` 和 `@hono/node-server` `1.19.19`，契约使用 Zod `4.6.7`。DuckDB Neo、Hono 及 Zod 使用 MIT 许可。 [DuckDB Neo](https://www.npmjs.com/package/@duckdb/node-api/v/1.4.5-r.1) · [Hono](https://www.npmjs.com/package/hono/v/4.13.24) · [Zod](https://www.npmjs.com/package/zod/v/4.6.7)

架构参考 Open Artifacts 的提交 `3f478f05971eda20a8df27ccb6c7f574eb865e53`，界面参考 UI Stacks 的提交 `71248f2685ef3b2d70bb7eee8a51eb5d81ebfd71`。两者分别采用 Apache-2.0 和 MIT 许可。 [Open Artifacts 接入调研](docs/research/open-artifacts-integration.md) · [UI Stacks](https://github.com/meya-lab/uistacks)
