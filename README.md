<p align="center">
  <img src="apps/studio/public/studio.svg" width="60" height="60" alt="">
</p>
<h1 align="center">Data Governor</h1>
<p align="center">
  <a href="https://github.com/CaiZongyuan/data-governor/actions/workflows/ci.yml"><img alt="Native checks" src="https://github.com/CaiZongyuan/data-governor/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-2563eb"></a>
</p>
<p align="center"><strong>Local data analysis and governance for people and AI agents</strong></p>
<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#query-parquet-from-the-cli">CLI</a> ·
  <a href="#review-and-deliver-data">Governance</a> ·
  <a href="#connect-an-agent">Agents</a> ·
  <a href="#repository-map">Repository map</a>
</p>

Data Governor keeps a report’s data versions, calculations and supporting evidence in one local Workspace. Investigate a discrepancy in Studio, reopen the same project revision from the CLI or SDK, and give another team the data and checks to reproduce your result.

[![Studio displays the Northstar Retail refund trend, the April 2 transactions and the assistant’s filter and calculation records](docs/images/northstar-refunds-en.png)](docs/images/northstar-refunds-en.png)

<p align="center"><em>Northstar Retail · The assistant filters 788 refunds down to the 244 processed on April 2, totaling ¥9,160.</em></p>

<a name="打开-studio"></a>

## Quick start

Install [Node.js 24.18.0](.node-version) and [pnpm 11.22.0](package.json) on **Windows x64, Linux x64 (glibc) or macOS (Apple silicon or Intel)**. If you’re already in the repository root, start with `pnpm install`.

```sh
git clone --branch main https://github.com/CaiZongyuan/data-governor.git
cd data-governor
pnpm install --frozen-lockfile
pnpm studio
```

Open the one-time URL printed by the terminal. It signs you in as the local operator. After a Daemon restart, run `pnpm dev studio open` for a fresh link. [Studio guide](docs/guides/studio.md) · [Windows Desktop](docs/windows-desktop.md)

Studio follows your browser language. To follow this example in English, select **English** in the header before opening the sample project. Switching languages reloads Studio. Existing projects keep their saved text. The lessons and most linked guides are in Chinese.

Run `pnpm desktop` to build and open Electron on the current platform. The Python executor and DuckLake integration require Windows x64. The examples below use PowerShell. On macOS and Linux, use `pnpm dev --help` for CLI options.

### Reconcile March sales

Why does Northstar Retail’s March sales report show ¥12.80 million when Finance reports ¥11.56 million in net sales? Use **Northstar · Local workflow** to investigate offline with synthetic orders and refunds. No model key is required.

1. Choose **Standard · 100,000 orders** and **Open reconciliation**. Check how duplicate reports, test orders, unpaid cancellations and refunds account for the ¥1.24 million gap.
2. Select **Compare refund cutoffs**. Counting refunds through April 7 instead of March 31 reduces net sales by **¥36,240**.
3. Open **View refunds**. In the assistant, send `Summarize April 2 only`. The chart and table should show **244 refunds totaling ¥9,160**. Expand **Steps and input versions** to inspect the calculation and its inputs.

To keep the comparison, select **Check and apply**, review the preview and choose **Apply revision**. The project history lets you revisit the calculation with the same inputs. [Project walkthrough](docs/guides/projects.md) · [20 Northstar lessons](docs/guides/northstar.md) · [Model configuration](docs/guides/studio.md)

## Query Parquet from the CLI

After installing dependencies, run this in PowerShell at the repository root. It generates a three-row Parquet file in a new temporary directory, creates a Workspace and queries the imported version with DuckDB. The CLI starts the local Daemon on demand.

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

Expect `"rows":[["3","2"]]`. Two of the three rows have a non-null label. The CLI encodes DuckDB `BIGINT` values as strings. In SQL, `data` refers to the exact Dataset Version in `$ref`. [Sample rows](examples/synthetic/fixture.ts) · [CLI reference](docs/reference/cli.md)

## Review and deliver data

If you started with the CLI, run `pnpm studio` once to build Studio. Run `pnpm dev studio open --workspace $workspace` and open the printed link. Use the sample to remove the row with a missing label and verify the result in a second Workspace. [Step-by-step walkthrough](docs/guides/governance.md)

| Producer · Approve a version | Recipient · Recheck the result |
| --- | --- |
| [![Studio shows the candidate output and quality report before approval](docs/images/run-en.png)](docs/images/run-en.png) | [![Studio shows the imported Asset and verification results](docs/images/asset-en.png)](docs/images/asset-en.png) |
| In **Runs**, select **Review candidate**. Check that both rows passed the `label-present` rule, then approve v2. Save a query on v2 and export it as an Asset. | Import the Asset in a second workspace. Select **Rerun query and checks**. Look for **Matches original report** and the labels `a` and `c`, in that order. |

| Task | Guide |
| --- | --- |
| Import Parquet or a read-only database table | [HTTP and PostgreSQL](docs/remote-sources.md) · [Private S3](docs/s3.md) |
| Save charts, filters and layout against one version | [Dashboard editor](docs/guides/dashboard.md) |
| Run a Python transformation or store managed tables | [Python executor](docs/python-executor.md) · [DuckLake](docs/ducklake.md) |
| Share a template, snapshot, full project or embedded page | [Project delivery](docs/guides/projects.md#交付与复查) |

## Connect an agent

In the same PowerShell session as the CLI example, issue a token for `$workspace` and verify that the agent can see the sample. Pass the Workspace path and `DG_AGENT_TOKEN` to the agent. Issue a new token after each Daemon restart.

```powershell
$grant = pnpm dev agent token --workspace $workspace --json | ConvertFrom-Json
$env:DG_AGENT_TOKEN = $grant.token
pnpm dev catalog list --workspace $workspace --json
```

Agents can query committed versions, prepare drafts and inspect Runs. The Studio operator authorizes execution, reviews candidate data and approves delivery. [Access guide](docs/guides/agent.md) · [Approval model](docs/adr/0004-separate-run-execution-and-version-approval.md)

- **Codex** can use the [open-data skill](skills/open-data/SKILL.md) or the [stdio MCP server](docs/mcp.md).
- **Pi** supports native tools and feedback tied to a session. [Pi setup](docs/pi.md)
- **TypeScript apps** can supply an authorized `fetch` to the [project SDK](docs/reference/cli.md#无界面客户端).

## Repository map

Studio, Desktop and CLI clients share a local Daemon. It coordinates Workspace writes, tracks revisions in SQLite and runs analytical queries with DuckDB. Set `DG_HOME` to give a Daemon its own state directory.

| Area | Source |
| --- | --- |
| Browser UI, assistant service and cross-platform desktop app | [studio](apps/studio) · [studio-server](apps/studio-server) · [desktop](apps/desktop) |
| Workspace operations, access and shared schemas | [core](packages/core) · [daemon](packages/daemon) · [protocol](packages/protocol) |
| Query execution, storage and delivery | [compute](packages/compute) · [storage](packages/storage) · [asset](packages/asset) |
| Commands, SDK and agent integrations | [cli](packages/cli) · [client](packages/client) · [mcp](packages/mcp) · [pi](packages/pi) |
| Shared controls and project views | [ui](packages/ui) · [view-sdk](packages/view-sdk) |
| Sample data and integration tests | [examples](examples) · [tests](tests) |
| Documentation site, user guides and decisions | [apps/docs](apps/docs/README.md) · [guides](docs/guides) · [ADRs](docs/adr) |

### Development

Run `pnpm lint`, `pnpm build` and `pnpm test` for the [cross-platform CI checks](.github/workflows/ci.yml). The build includes `pnpm typecheck`. Preview the documentation with `pnpm docs:dev` or validate it with `pnpm docs:check`.

<a name="windows-上运行"></a>

<details>
<summary><strong>Reproduce the NYC Taxi query across a Daemon restart</strong></summary>

[Download and verify the January 2024 Parquet file](examples/nyc-taxi/README.md#reproduce-on-windows). Run the following in a fresh PowerShell window at the repository root. It uses an isolated Daemon and queries the same version twice. Both counts should be **2,964,624**.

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

Run `pnpm verify:governance` to check the cleaned version and all 31 daily totals against the original file. [Verification script](examples/nyc-taxi/verify-governance.ts)

</details>

[Core concepts](docs/guides/concepts.md) · [Glossary](GLOSSARY.md) · [Product and implementation plan](docs/data-governor.md)
