# 在 Windows 上配置 DuckLake 托管表

在 Windows x64 上启用 DuckDB `v1.4.5` 的签名 DuckLake 扩展，将指定 Pipeline 的候选输出批准为托管表。Daemon 在 Workspace 写入锁下管理本地 DuckLake 目录和数据目录。导入和 Pipeline 输出默认使用 Parquet。 [Windows 兼容性验证](research/p5-07-ducklake-windows.md)

## 启用扩展

在仓库根目录用 PowerShell 将固定版本的扩展解压到当前用户的本地应用数据目录。Daemon 运行期间保留该文件及其路径。适配器核对解压文件的 SHA-256，DuckDB 在加载时校验签名。

```powershell
pnpm install --frozen-lockfile
pnpm build
$duckLakeDir = New-Item -ItemType Directory -Force (Join-Path $env:LOCALAPPDATA 'DataGovernor\ducklake-v1.4.5')
$duckLakeGzip = Join-Path $duckLakeDir.FullName 'ducklake.duckdb_extension.gz'
$duckLakeExtension = Join-Path $duckLakeDir.FullName 'ducklake.duckdb_extension'
curl.exe --fail --location 'https://extensions.duckdb.org/v1.4.5/windows_amd64/ducklake.duckdb_extension.gz' --output $duckLakeGzip
if ($LASTEXITCODE -ne 0) { throw 'DuckLake download failed' }
$compressed = [IO.File]::OpenRead($duckLakeGzip)
try {
    $gzipStream = [IO.Compression.GZipStream]::new($compressed, [IO.Compression.CompressionMode]::Decompress)
    try {
        $extensionFile = [IO.File]::Create($duckLakeExtension)
        try { $gzipStream.CopyTo($extensionFile) } finally { $extensionFile.Dispose() }
    } finally { $gzipStream.Dispose() }
} finally { $compressed.Dispose() }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $duckLakeExtension).Hash -ne '0f5a83d8092712fe9a8d781db69e16ecb58302e8f6984b8b06a0688b4d8e5786') {
    throw 'Unexpected DuckLake extension digest'
}

$cliPath = 'packages/cli/src/cli.ts'
node $cliPath daemon stop --json
if ($LASTEXITCODE -ne 0) { throw 'Could not stop the existing Daemon' }
$env:DG_DUCKLAKE_EXTENSION = $duckLakeExtension
node $cliPath daemon start --json
```

环境变量在 Daemon 启动时生效。要关闭托管写入，停止 Daemon，清除 `$env:DG_DUCKLAKE_EXTENSION` 后重新启动。已发布的数据仍可通过固定的 Parquet 副本读取。要恢复待确认的托管提交，启用扩展并重启 Daemon。

## 批准托管输出

准备含非空 `id` 列的本地 Parquet 文件。`new` 输出会获得独立的 Dataset 标识。输出和原 Dataset 具有同一业务含义和记录粒度时，也可以指定 `existing` Dataset。

```powershell
$workspacePath = 'D:\data\ducklake-workspace'
$sourceParquet = 'D:\data\input.parquet'
node $cliPath workspace create $workspacePath --json
$raw = node $cliPath dataset import $sourceParquet --workspace $workspacePath --json | ConvertFrom-Json
$pipelinePath = Join-Path $workspacePath 'managed-pipeline.json'
@{
    name = 'Managed copy'
    input = @{ datasetId = $raw.datasetId; versionId = $raw.id }
    output = @{ kind = 'new'; name = 'Managed copy'; storage = 'ducklake' }
    sql = 'SELECT * FROM data'
    contract = @(@{ id = 'id-present'; kind = 'not-null'; column = 'id'; severity = 'error' })
} | ConvertTo-Json -Depth 6 | Set-Content -Encoding ascii -LiteralPath $pipelinePath
node $cliPath resource register $pipelinePath --workspace $workspacePath --json
node $cliPath studio open --workspace $workspacePath
```

打开一次性 Studio 链接，选择已登记的 Pipeline 修订并授权运行。审阅质量报告后批准候选。`catalog list --workspace <path> --json` 会显示已提交版本，包括 `backing.catalogId`、`backing.schema`、`backing.table` 和以十进制字符串表示的 `backing.snapshotId`。SQL 和 Dashboard 仍用 Dataset 与版本 ID 引用固定数据。导出的 Asset 包含独立的 Parquet，可在另一 Workspace 复核。

某个 Dataset 的当前版本成为托管表后，后续以它为目标的 Pipeline 修订也需设置 `storage = 'ducklake'`。每次批准会替换整张逻辑表，列名、列顺序和 DuckDB 类型必须一致。要恢复较早的数据，以该版本为固定输入登记 Pipeline，选择现有托管 Dataset 为输出，再批准新的 Run。历史版本保留原来的快照引用。

## 恢复与验证

Daemon 写入 DuckLake 前会记录提交意图。DuckLake 一起提交表与 Run 标记。Daemon 核对该快照并将其物化，在同一个 SQLite 事务中发布 Dataset Version 并完成 Run。启用扩展后重新打开 Workspace 时，目录完整且还未提交的 Run 会回到待审状态。已验证的原生提交只发布一次相同的快照。证据不足时，提交意图保持待确认，相关托管批准等待核验。

将托管目录、原生数据和 Workspace 文件一起保留。当前 Windows 构建未启用孤立文件清理与快照过期，因为清理试运行将正在使用的文件列为删除候选。 [Windows 清理验证](research/p5-07-ducklake-windows.md#reopen-and-windows-limitations)

用同一个已验证的扩展运行 Windows 验收测试。测试使用实际 Daemon 和 CLI，在原生提交前后终止独立审批进程，检查迁移、精确快照读取、恢复、SQL、Arrow 和 Asset 导出。

```powershell
$env:DG_TEST_DUCKLAKE_EXTENSION = $duckLakeExtension
node --test tests/ducklake.test.ts
```
