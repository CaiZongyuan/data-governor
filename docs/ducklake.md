# Managed DuckLake tables on Windows

On Windows x64, the operator can enable the signed DuckLake extension for DuckDB `v1.4.5` and opt individual Pipeline outputs into managed tables. The Daemon owns the local DuckLake catalog and data directory under the Workspace writer lock. Parquet is the default for imports and Pipeline outputs. [Windows compatibility evidence](research/p5-07-ducklake-windows.md)

## Enable the extension

From the repository root in PowerShell, unpack the pinned artifact into a directory under the current user's local app data. Keep the verified binary at that location while the Daemon is running. The adapter checks the SHA-256 of the unpacked file and DuckDB checks its signature on load.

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

The environment variable takes effect when the Daemon starts. To disable managed writes, stop the Daemon, clear `$env:DG_DUCKLAKE_EXTENSION`, and restart it. Published data remains available through its immutable Parquet copy even while the adapter is off. Restart with the extension enabled to reconcile a pending managed approval.

## Approve a managed output

Use a local Parquet file with a non-null `id` column. The catalog assigns an independent Dataset identity to a `new` output. The manifest may also target an `existing` Dataset when the result represents the same logical dataset.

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

Open the one-time Studio URL, select the registered Pipeline revision and authorize its Run. Review the quality report and approve the candidate. `catalog list --workspace <path> --json` shows the committed version, including `backing.catalogId`, `backing.schema`, `backing.table` and the exact decimal string `backing.snapshotId`. The Dataset and Version IDs continue to identify pinned data in SQL and Dashboards. Asset exports deliver an independent Parquet file that can be verified in another Workspace.

After a Dataset has a managed head, subsequent Pipeline revisions targeting it must also choose `storage = 'ducklake'`. Each approved candidate replaces the whole logical table contents. Replacements require the same column names, order and DuckDB types. To restore earlier contents, register a Pipeline with that Version as its pinned input, select the managed Dataset as the existing output, and approve the new Run. Earlier versions keep their original snapshot pins.

## Recovery and acceptance

The Daemon records the approval intent before writing to DuckLake. DuckLake commits the table and the Run marker together. The Daemon verifies and materializes the marked snapshot, then publishes the Dataset Version and successful Run in one SQLite transaction. When a Workspace reopens with the adapter enabled, an intact catalog with no commit returns the Run to review. A verified native commit publishes the same snapshot once. Inconclusive evidence leaves the intent pending and blocks managed approvals until it can be verified.

Keep the managed catalog, native data and Workspace files together. Orphan removal and snapshot expiration are unavailable on this Windows build because the cleanup dry run reported live files as deletion candidates. [Windows cleanup result](research/p5-07-ducklake-windows.md#reopen-and-windows-limitations)

Run the Windows acceptance tests using the same verified artifact. The tests exercise the production Daemon and CLI, terminate separate approval processes before and after native commit, and verify migration, exact snapshot reads, recovery, SQL, Arrow, and Asset export.

```powershell
$env:DG_TEST_DUCKLAKE_EXTENSION = $duckLakeExtension
node --test tests/ducklake.test.ts
```
