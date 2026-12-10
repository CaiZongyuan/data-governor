# Data Governor

本地运行的数据底座。P1 提供 Parquet 导入、固定版本 SQL 查询和 Daemon 重启后的复查能力。CLI 和 Client SDK 共享同一套协议。 [产品与实施计划](docs/data-governor.md)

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

## P0 基础依赖与参考版本

Windows 运行时采用 Node.js `24.18.0`，其内置 SQLite 版本为 `3.53.1`。SQL 使用 DuckDB Neo `1.4.5-r.1` LTS，服务使用 Hono `4.13.24` 和 `@hono/node-server` `1.19.19`，契约使用 Zod `4.6.7`。DuckDB Neo、Hono 及 Zod 使用 MIT 许可。 [DuckDB Neo](https://www.npmjs.com/package/@duckdb/node-api/v/1.4.5-r.1) · [Hono](https://www.npmjs.com/package/hono/v/4.13.24) · [Zod](https://www.npmjs.com/package/zod/v/4.6.7)

架构参考 Open Artifacts 的提交 `3f478f05971eda20a8df27ccb6c7f574eb865e53`，界面参考 UI Stacks 的提交 `71248f2685ef3b2d70bb7eee8a51eb5d81ebfd71`。两者分别采用 Apache-2.0 和 MIT 许可。 [Open Artifacts 接入调研](docs/research/open-artifacts-integration.md) · [UI Stacks](https://github.com/meya-lab/uistacks)
