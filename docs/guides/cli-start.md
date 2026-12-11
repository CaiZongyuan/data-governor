# 用 CLI 查询固定版本

在 Windows 的 PowerShell 中导入合成 Parquet，查询刚创建的 Dataset Version。准备仓库检出目录、Node.js 24 和根 `package.json` 指定的 pnpm 版本。

```powershell
pnpm install --frozen-lockfile
$parquet = node examples/synthetic/create-parquet.ts
$trial = Split-Path -Parent $parquet
$workspace = Join-Path $trial 'cli-workspace'
$sql = Join-Path $trial 'count.sql'
'SELECT count(*) AS rows FROM data' | Set-Content -Encoding ASCII -LiteralPath $sql

pnpm dev workspace create $workspace --json
$version = pnpm dev dataset import $parquet --workspace $workspace --json | ConvertFrom-Json
$ref = "$($version.datasetId)@$($version.id)"
pnpm dev query run --workspace $workspace --dataset $ref --file $sql --json
```

查询结果的 `rows` 为 `[["3"]]`。`count(*)` 返回的 `BIGINT` 在 JSON 中以字符串表示。保留 `$ref` 可以再次查询同一个版本。CLI 按需启动 Daemon。

[CLI 命令](../reference/cli.md#query-run) · [Dataset Version](concepts.md#dataset-version) · [接入 Agent](agent.md)
