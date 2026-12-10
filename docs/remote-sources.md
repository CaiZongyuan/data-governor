# HTTP 文件与只读 PostgreSQL 来源

在已打开的工作区进入 Studio 的「数据源」，选择「登记 HTTP 文件」或「登记 PostgreSQL 表」。登记会保存来源定义。「预览」最多显示 25 行。「导入固定副本」会重新读取来源，生成独立 Dataset 的第 1 个版本，随后打开该版本。每次导入使用导入时读取的数据，查询、Pipeline 和 Dashboard 使用固定版本及工作区内的 Parquet。

CLI 支持同一套操作。省略 `--workspace` 时使用当前目录。

```powershell
pnpm dev source register-http https://data.example.org/samples/trips.parquet --name 'Trips' --json
pnpm dev source register-postgres REPORTING --schema public --table trip_totals --name 'Trip totals' --json
pnpm dev source list --json
pnpm dev source preview <sourceId> --limit 25 --json
pnpm dev source import <sourceId> --name 'Fixed trip totals' --json
pnpm dev query run --dataset <datasetId>@<versionId> --file .\analysis.sql --json
```

## HTTP Parquet

公共来源使用可信证书的 HTTPS 及无需凭证的绝对 URL。URL 和所有重定向地址均拒绝用户信息、查询字符串和片段。对于在路径中携带访问令牌的服务，请使用服务提供的公开无凭证地址。Daemon 检查每一跳的 DNS 结果，向已检查的地址发出请求，保留 HTTPS 主机名校验。公共连接只允许公网地址，最多跟随 3 次重定向。响应须为完整、未进行 HTTP 内容编码的 `200`。

本地来源需要操作者在 CLI 中确认具体的 URL，之后可在 Studio 查看、预览及导入。批准范围包括环回地址、RFC 1918 IPv4、IPv6 ULA，或仅解析为环回地址的 `localhost`。重定向须保留原始 Origin。

```powershell
pnpm dev source register-http http://127.0.0.1:8080/trips.parquet --name 'Local trips' --allow-local --json
```

导入版本保存原始 URL、最终 URL、读取时间、可取得的 ETag 与 Last-Modified，以及本地 Parquet 的字节数和 SHA-256。文件接收上限为 32 MiB，预览也会在此上限内读取完整 Parquet 以解析页脚。

## PostgreSQL

给 Daemon 配置仅拥有指定表 `SELECT` 权限的专用登录角色。数据库和 schema 还需提供必要的 `CONNECT` 和 `USAGE` 权限。将连接配置保存到工作区之外、仅操作者可读的本地文件，再将其 JSON 作为进程级环境变量注入 Daemon。变量名为 `DG_POSTGRES_` 加连接配置名称，例如 `DG_POSTGRES_REPORTING`。连接配置名称含大写字母、数字及下划线，以字母开头，最多 48 个字符。以下是文件的结构示例。

```json
{
  "host": "reporting.example.org",
  "port": 5432,
  "database": "reporting",
  "user": "governor_reader",
  "password": "your-local-secret",
  "tls": true,
  "tables": [{ "schema": "public", "table": "trip_totals" }]
}
```

Windows PowerShell 中从受保护的文件读取配置，再启动 Daemon。若已有 Daemon，先用 `pnpm dev daemon stop` 关闭它。配置变更在下次启动生效。Studio 和 Desktop 通过已运行的 Daemon 使用该配置，表单只需要配置名称及 schema、表名。Catalog 和导入版本证据只保存配置名称与表标识，导入版本另记读取时间及行数。

```powershell
$env:DG_POSTGRES_REPORTING = Get-Content -Raw -LiteralPath (Join-Path $env:LOCALAPPDATA 'DataGovernor\reporting.private.json')
pnpm dev daemon start
Remove-Item Env:DG_POSTGRES_REPORTING
pnpm dev studio open
```

TLS 默认启用并验证证书。`tls: false` 只允许字面地址 `127.0.0.1` 或 `::1`。Daemon 在独立的 `REPEATABLE READ READ ONLY` 事务中读取配置列出的普通表，由固定的 SQL 模板读取表结构和数据。预览为有限行样本，顺序由 PostgreSQL 决定。每次导入最多 100,000 行、128 列，暂存传输文件与产出的 Parquet 各限 32 MiB。支持布尔、整数、浮点、文本、日期、时间、时间戳、UUID、JSON 和 numeric。JSON 存为文本。可装入 DuckDB DECIMAL 的 numeric 保留小数类型，其余保留精确文本。采用 DuckDB 不支持的列类型时，导入会在发布前失败。

## 操作界限与验证

CLI 的预览范围为 1–100 行，默认 25 行，响应最大 8 MiB。Daemon 的来源读取与转换限时 20 秒，同时最多执行四个来源操作，每个工作区同一时间暂存一次预览或导入。失败的导入不发布版本，工作区重新打开时会清理上次中断的暂存数据。SQLite 迁移 v7 保留 v6 DuckLake 数据并建立远程来源和版本证据表。

在仓库目录运行以下命令可测试 CLI、Studio 会话 API 和固定版本 SQL。HTTP 服务及工作区由测试创建。若提供 PostgreSQL `initdb`、`pg_ctl` 和 `postgres` 所在目录，测试会启动临时的环回数据库、建表、验证只读访问以及失败清理，然后停止服务并删除临时集群。

```powershell
$env:DG_TEST_POSTGRES_BIN = 'C:\path\to\postgresql\bin'
node --test tests/sources.test.ts
Remove-Item Env:DG_TEST_POSTGRES_BIN
```
