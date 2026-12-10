# NYC TLC Yellow Taxi runtime sample

The NYC Taxi and Limousine Commission lists this Parquet file under **2024 → January → Yellow Taxi Trip Records**. The Windows verification on December 10, 2026 measured 49,961,641 bytes and 2,964,624 rows. [TLC trip record listing](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page) · [source-lock.json](source-lock.json)

The listed Yellow Trips Data Dictionary showed a November 5, 2026 revision when checked. It covers fields added after the pinned month. The official 2024 catalog entry also publishes a year-specific spreadsheet attachment, whose identifier and SHA-256 are recorded in the source lock. [TLC Yellow Trips Data Dictionary](https://www.nyc.gov/assets/tlc/downloads/pdf/data_dictionary_trip_records_yellow.pdf) · [NYC Open Data 2024 catalog metadata](https://data.cityofnewyork.us/api/views/rwwi-khbc.json)

TLC says authorized technology providers supplied the trip records and makes “no representations as to the accuracy of these data.” NYC.gov’s Terms of Use require lawful use in section I, describe intellectual-property rights in section IV, and provide materials “as is” and “as available” in section VI. The NYC Open Data catalog attributes the 2024 dataset to TLC and leaves the license field unspecified. The listing, dictionary, and NYC.gov terms were checked through text renderings of the official pages after direct requests timed out or failed their TLS handshakes. [TLC trip record listing](https://www.nyc.gov/site/tlc/about/tlc-trip-record-data.page) · [NYC.gov Terms of Use](https://www.nyc.gov/main/terms-of-use) · [2024 Yellow Taxi Trip Data](https://data.cityofnewyork.us/Transportation/2024-Yellow-Taxi-Trip-Data/rwwi-khbc)

## Reproduce on Windows

Run from the workspace root with Node 24. The Parquet goes in the ignored `data` directory.

```powershell
pnpm install --frozen-lockfile
$sample = Get-Content examples/nyc-taxi/source-lock.json -Raw | ConvertFrom-Json
New-Item -ItemType Directory -Force examples/nyc-taxi/data | Out-Null
$path = Join-Path examples/nyc-taxi/data $sample.fileName
curl.exe --fail --location --output $path $sample.url
if ($LASTEXITCODE -ne 0) { throw 'TLC download failed' }
node packages/compute/scripts/verify-nyc-taxi.ts
```

The script checks the file size, SHA-256, and DuckDB row count against the source lock. It compares the compute package’s typed result, including `hasMore`, with a direct parameterized DuckDB query at the same offset. It writes the sample identity to a SQLite file, closes the catalog, and confirms a fresh Node process reads back the same record.

The P1 CLI acceptance run imported the same file into a managed workspace, matched the recorded SHA-256, and queried its fixed version before and after a Daemon restart. Both queries returned 2,964,624 trips, and the Daemon reported a new instance ID. [CLI reproduction steps](../../README.md#windows-上运行)

`pnpm verify:governance` selects January 2024 pickups with recorded, nonnegative trip distance, verifies two required fields and commits v2 of the original Dataset with all columns. It materializes a separate daily Dataset pinned to that v2. After reopening the workspace, it compares the saved trip count and all daily totals with SQL on the original file. The Windows run committed 2,964,606 trips and 31 daily totals. [Governance acceptance script](verify-governance.ts)

| Verified component | Version or result |
| --- | --- |
| Windows | x64, build `10.0.26300` |
| Node.js | `24.18.0` |
| DuckDB Neo package and engine | `1.4.5-r.1` and `v1.4.5` |
| `node:sqlite` engine | `3.53.1` |
| DuckDB page | Vendor 2, 736,568 trips with `trip_distance >= 2.5`, first pickup `2009-01-01 00:24:09`, `hasMore: true` |

## Query contract

`@data-governor/compute` exposes `runQuery`. Pass the trusted managed Parquet path as `filePath` and query the file through `data`. Use a deterministic `ORDER BY` across pages. Offsets skip rows in DuckDB’s result stream, so higher offsets can require scanning more rows.

The query returns at most 1,000 rows and 8 MiB of JSON. Wide integers and exact decimals use strings. Column metadata reports their DuckDB types. Each query uses a separate DuckDB instance with two threads, a 256 MiB DuckDB memory setting, and disk spilling disabled. The connection disables external file access outside the selected path and disables extension autoload and auto-install. This executor is designed for trusted local use.
