# P5-07 DuckLake on Windows

DuckLake passed create, append, exact snapshot reads and process-interruption recovery on the Neo runtime pinned at `8f3fdf7`. The pinned extension's orphan-cleanup dry run **lists live files as deletion candidates on Windows**. P5-08 can use the local DuckDB catalog for managed tables with cleanup and snapshot expiration disabled. [Design §8.2 and §13](../data-governor.md) · [Scratch proof](../../examples/ducklake-proof/proof.mjs)

## Reproduce

Run from the repository root in PowerShell on Windows x64. npm and the driver use fresh temporary directories. The driver prints its catalog, data and extension directory under the system temp directory and leaves it available for inspection. It installs DuckLake with `INSTALL ducklake FROM core`, checks the unpacked binary SHA-256 and runs `LOAD ducklake` with signature enforcement enabled. All automatic extension loading and installation are off. The driver uses only fixed SQL and synthetic rows. [DuckDB extension installation](https://duckdb.org/docs/lts/extensions/installing_extensions) · [Official x64 artifact](https://extensions.duckdb.org/v1.4.5/windows_amd64/ducklake.duckdb_extension.gz)

```powershell
$ducklakeRunner = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('ducklake-proof-runner-' + [guid]::NewGuid().ToString('N')))
Copy-Item -LiteralPath 'examples/ducklake-proof/proof.mjs' -Destination $ducklakeRunner.FullName
npm --prefix $ducklakeRunner.FullName --cache (Join-Path $ducklakeRunner.FullName 'npm-cache') install --registry https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --save-exact '@duckdb/node-api@1.4.5-r.1'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm --prefix $ducklakeRunner.FullName ls --all
node (Join-Path $ducklakeRunner.FullName 'proof.mjs')
```

The expected terminal line is `P5-07 DuckLake proof passed`. The script asserts the recorded Windows behavior, including the cleanup defect. It fails if the extension artifact changes or if cleanup stops flagging live paths. `proof.mjs` contains the exact SQL, the independently specified rows and the child process interruption points. [Scratch proof](../../examples/ducklake-proof/proof.mjs)

## Runtime, availability and license

| Component | Observed |
| --- | --- |
| Windows | Windows 11 Home China x64, 10.0.26300 |
| Node and npm | `v24.18.0` x64 and `12.0.2` |
| Neo | `@duckdb/node-api`, `@duckdb/node-bindings` and `@duckdb/node-bindings-win32-x64` all `1.4.5-r.1`. npm archive integrity matched the repository lock for all three. |
| DuckDB engine | `PRAGMA version` returned `v1.4.5`, `f31be57c18`, `Andium`. `PRAGMA platform` returned `windows_amd64`. |
| DuckLake extension | `duckdb_extensions()` returned `41255d47`, `REPOSITORY`, `core`, `loaded = true`. The unpacked extension SHA-256 was `0f5a83d8092712fe9a8d781db69e16ecb58302e8f6984b8b06a0688b4d8e5786`. |
| Catalog | DuckDB-backed `managed.ducklake` with its own data directory. `ducklake_metadata.version` was `0.3`. `DATA_INLINING_ROW_LIMIT 0` made the small writes produce Parquet files. |

DuckLake's source at `41255d478dbfc6542da4c955993486d69bebfa87` carries the MIT license with the Stichting DuckDB Foundation notice. npm metadata for all three pinned Neo packages reports MIT, and the installed Windows binding includes the MIT license. A release that bundles binaries should preserve the applicable notices. Treat the observed DuckLake catalog format as an input to upgrade tests. [Pinned DuckLake license](https://github.com/duckdb/ducklake/blob/41255d478dbfc6542da4c955993486d69bebfa87/LICENSE) · [Neo package metadata](https://registry.npmjs.org/@duckdb/node-api/1.4.5-r.1) · [Windows binding metadata](https://registry.npmjs.org/@duckdb/node-bindings-win32-x64/1.4.5-r.1) · [Workspace lock](../../pnpm-lock.yaml)

The official x64 and Windows ARM64 gzip endpoints returned HTTP 200 to HEAD. Native load and transactions were tested on x64. A native SQL attempt with `INSTALL ducklake FROM 'https://extensions.duckdb.org'` returned an I/O error for the uncompressed `.duckdb_extension` URL in this configuration. The built-in `core` alias succeeded. [Official x64 artifact](https://extensions.duckdb.org/v1.4.5/windows_amd64/ducklake.duckdb_extension.gz) · [Official ARM64 artifact](https://extensions.duckdb.org/v1.4.5/windows_arm64/ducklake.duckdb_extension.gz)

```powershell
curl.exe --silent --show-error --head 'https://extensions.duckdb.org/v1.4.5/windows_amd64/ducklake.duckdb_extension.gz'
curl.exe --silent --show-error --head 'https://extensions.duckdb.org/v1.4.5/windows_arm64/ducklake.duckdb_extension.gz'
```

## Transactions and exact version reads

`ducklake_snapshots('lake')` reported IDs `0` through `6`. ID `0` initializes the catalog. The proof queried every table snapshot using `SELECT id, amount FROM lake.main.events AT (VERSION => <id>) ORDER BY id` after reopening and compared the result with literal expected rows defined independently of DuckLake. [DuckLake snapshots and commit metadata](https://ducklake.select/docs/stable/duckdb/usage/snapshots) · [DuckLake time travel](https://ducklake.select/docs/stable/duckdb/usage/time_travel)

| Snapshot | Transaction | Expected and observed rows `(id, amount)` |
| ---: | --- | --- |
| 1 | Create table | Empty |
| 2 | Seed | `(1,11), (2,22)` |
| 3 | Writer A appends | `(1,11), (2,22), (3,33)` |
| 4 | Writer B appends | `(1,11), (2,22), (3,33), (4,44)` |
| 5 | Writer A wins update conflict | `(1,111), (2,22), (3,33), (4,44)` |
| 6 | Child commits before interruption | `(1,111), (2,22), (3,33), (4,44), (8,88)` |

Two Neo connections shared one attachment. Both entered transactions before either append committed. While A's commit was visible outside B's transaction, B read the seed and its own `(4,44)` row. Both commits succeeded. A's connection then reported `last_committed_snapshot() = 4`, which was B's snapshot. Updating the same row in both connections let A commit and caused B's commit to fail with `Transaction conflict - attempting to delete from file with index "0" - but another transaction has deleted from it`. The rejected update produced no snapshot. [DuckLake transactions](https://ducklake.select/docs/stable/duckdb/advanced_features/transactions) · [DuckLake snapshot functions](https://ducklake.select/docs/stable/duckdb/usage/snapshots)

## Reopen and Windows limitations

- **Failed statement.** A transaction inserted `(6,66)` and set a Run marker, then failed to convert `'invalid'` to `INT32`. An explicit `ROLLBACK` followed. Snapshot `5` stayed current and recovery found neither that row nor its marker.
- **Before native commit.** The child wrote `(7,77)` and set a marker, then signaled the parent before `COMMIT`. While it held the read/write attachment, a second process received a Windows file-sharing error opening the metadata file. After the parent killed the child with `SIGKILL`, an existing-catalog attach reopened snapshot `5`. The child left one extra Parquet file, and direct `read_parquet` returned `(7,77)` from it. The catalog exposed neither the row nor its marker. In a separate run of the same proof, closing Neo connections and the instance without an explicit `DETACH lake` left the metadata file locked while the Node process lived. Explicit detach released it for the child. [Catalog process ownership](https://ducklake.select/docs/stable/duckdb/usage/choosing_a_catalog_database)
- **After native commit.** A second child committed `(8,88)` with `commit_extra_info = '{"runId":"durable"}'` and waited to be killed. The reopened catalog returned `current_snapshot() = 6` and `last_committed_snapshot() = NULL`. Snapshot history yielded exactly one `durable` marker at ID `6`, with the expected rows. The proof models process termination around the DuckLake commit and does not simulate power loss or commit to the application SQLite Catalog. [DuckLake snapshot functions](https://ducklake.select/docs/stable/duckdb/usage/snapshots)
- **Cleanup defect.** `CALL ducklake_delete_orphaned_files('lake', dry_run => true, cleanup_all => true)` returned seven candidates. `ducklake_list_files('lake', 'events')` listed five live data files and one live delete file. All six matched candidates after Windows path normalization. The seventh candidate was the stranded `(7,77)` file. For the same live file, the catalog path contained `data\\main` while the dry run returned `data\main` (two separators versus one). The test used dry run and rechecked all six table snapshots afterward. [Pinned cleanup source](https://github.com/duckdb/ducklake/blob/41255d478dbfc6542da4c955993486d69bebfa87/src/functions/ducklake_cleanup_files.cpp) · [DuckLake cleanup contract](https://ducklake.select/docs/stable/duckdb/maintenance/cleanup_of_files)
- **Extension boundary.** With the verified artifact already present, `LOAD ducklake` on a fresh instance configured with `enable_external_access = false` failed with `Permission Error: Loading external extensions is disabled through configuration`. The proof did installation, attachment and fixed SQL in a dedicated trusted instance outside the Daemon query path. [Compute runtime](../../packages/compute/src/runtime.ts)

## P5-08 production seam

1. Put a feature-gated managed table adapter beside the scoped Parquet executor. Have it own a separate local DuckDB catalog and data root under the existing Workspace write lock, with one Daemon process owning writable attachments and explicit detach on shutdown. Provision the verified extension from a pinned source with signature and digest checks. Give the adapter only typed operations over canonical, server-owned paths and identifiers. Keep user SQL on the existing scoped executor. A first managed read can materialize the exact DuckLake snapshot as a whole logical Parquet table for that executor or Asset export. [Compute runtime](../../packages/compute/src/runtime.ts) · [Workspace write ownership](../adr/0001-local-daemon-workspace-writes.md) · [Asset format](../data-governor.md#75-asset-的独立复核)
2. Store a Dataset Version backing reference with catalog identity, schema, table and exact snapshot ID. Keep the id lossless as a decimal string at JSON boundaries and convert to a validated integer for `AT (VERSION => …)`. Resolve it inside the adapter. A snapshot ID identifies a commit within a catalog, and the catalog, schema and table select the data. Retain snapshots needed by published versions and pending intents. Leave orphan deletion and snapshot expiration disabled on the tested build pending a Windows regression test that proves live paths are excluded and retained snapshots stay readable. [Version pinning ADR](../adr/0002-pin-saved-analysis-to-dataset-versions.md) · [DuckLake time travel](https://ducklake.select/docs/stable/duckdb/usage/time_travel) · [Snapshot expiration](https://ducklake.select/docs/stable/duckdb/maintenance/expire_snapshots)
3. Integrate at Run approval. Under Daemon commit ownership, check the authorized target head and verified candidate, then persist a SQLite intent before the DuckLake write. Set the Run ID and candidate fingerprint as transactional commit metadata. After native commit, resolve the exact snapshot by marker and verify the result before publishing the Dataset Version and Run outcome in one SQLite transaction. Hold the commit scope through publication and resume unresolved intents before allowing dependent writes. On recovery, a single matching, verified marker allows publication without re-appending. With an intact catalog and no matching commit, the intent may retry or fail without publishing. Conflicting or unverifiable evidence leaves the candidate unpublished for reconciliation. `current_snapshot()` tracks visibility and `last_committed_snapshot()` can name a different writer's commit or return `NULL` after reopening. [Approval ADR](../adr/0004-separate-run-execution-and-version-approval.md) · [Target version ADR](../adr/0005-check-target-dataset-version-on-commit.md) · [Current publication code](../../packages/core/src/runs.ts#L174)
