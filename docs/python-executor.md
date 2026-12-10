# 本地 Python 执行器

在 Windows x64 上，本地操作者可以准备可信的 CPython 脚本，从已登记的 Pipeline 修订运行它，并在 Studio 审阅质量报告后批准发布。脚本与其依赖以 Daemon 的 Windows 用户身份运行，拥有该用户的文件系统和网络权限。请在本地可信 Workspace 使用此功能。执行阶段直接启动已准备的解释器，依赖下载和安装集中在显式准备步骤。远程或不可信脚本需要另外的 OS 隔离。

## 准备脚本和解释器

使用某个确定版本的独立 x64 CPython 安装目录下的 `python.exe`。示例使用 uv 管理的 CPython `3.13.14`，已安装的同布局 CPython 也可使用。以下命令在仓库根目录运行，请替换 Workspace 和脚本路径。`pnpm dev` 也可替换为已安装的 `open-data`。

```powershell
$workspace = 'D:\work\my-workspace'
$script = 'D:\work\transform.py'
$python = Join-Path $env:APPDATA 'uv/python/cpython-3.13.14-windows-x86_64-none/python.exe'
$scriptHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $script).Hash
pnpm dev python prepare $script --python $python --script-sha256 $scriptHash --author 'Local operator' --workspace $workspace --json
```

需要第三方包时，在脚本中添加 PEP 723 元数据并生成相邻的 `<script>.py.lock`。审阅锁文件与脚本后，为准备命令提供两者的摘要。准备阶段使用指定的 uv 检查锁与元数据一致，并按锁中的哈希安装 wheel。准备目录使用独立的 uv 缓存，安装使用复制模式。包需要能从独立的包目录直接导入。运行时跳过系统和用户的 site 初始化及 `.pth` 文件。

```powershell
$uv = (Get-Command uv -CommandType Application).Source
& $uv --no-config --no-python-downloads lock --script $script --python $python
$scriptHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $script).Hash
$lockHash = (Get-FileHash -Algorithm SHA256 -LiteralPath "$script.lock").Hash
pnpm dev python prepare $script --python $python --script-sha256 $scriptHash --uv $uv --lock-sha256 $lockHash --author 'Local operator' --workspace $workspace --json
```

准备操作把脚本、解释器、可选锁和 wheel 内容复制到 Workspace 的 `.opendata/python`，并返回 `environmentId`、`scriptSha256`、`environmentSha256` 和版本凭据。准备后的文件构成固定的运行环境。执行前 Daemon 重新计算整套文件的摘要。源文件修改后，继续使用旧环境会执行旧的已准备内容。变更脚本、解释器或依赖需要重新准备并登记新修订。

## 登记、授权和批准

在 Studio 的 Pipeline 编辑器选择 **Python（本地 Windows）**，填入准备命令返回的环境 ID 和两个 SHA-256。选择已提交的输入版本、输出目标及质量规则，然后登记并授权执行。登记和运行也可通过 CLI 完成。CLI 登记的 Python 配置形如以下片段，`timeoutMs` 默认 60,000，范围 100 至 600,000 毫秒。`seed` 可选，供脚本自行应用。

```json
{
  "python": {
    "environmentId": "<environmentId>",
    "scriptSha256": "<scriptSha256>",
    "environmentSha256": "<environmentSha256>",
    "timeoutMs": 60000,
    "seed": 42
  }
}
```

```powershell
$pipeline = pnpm dev resource register .\pipeline.json --workspace $workspace --json | ConvertFrom-Json
$run = pnpm dev python run $pipeline.id --revision $pipeline.revision --author 'Local operator' --workspace $workspace --json | ConvertFrom-Json
pnpm dev run status $run.id --workspace $workspace
pnpm dev python cancel $run.id --workspace $workspace
```

为 CLI 授权重试提供相同的 `--idempotency-key` 可获取已有 Run。准备、执行授权和取消使用本地操作者身份。Agent 可以登记待审修订并查询结果。通过独立 Parquet 校验和已登记规则后，Run 进入 `awaiting_approval`。在 Studio 的 Runs 页面查看质量报告并批准，才会发布 Dataset Version。Daemon 重启后保留待批准候选，并将放弃的活动 Run 标记为 `interrupted`。

## 脚本交接格式

脚本从单独的工作目录启动，`sys.argv[1]` 为 `request.json`。请求提供输入相对路径 `input.parquet`、字节数、SHA-256、可选 `seed` 和固定输出路径。脚本读已提交输入的只读副本，在 `output/` 内仅写入 `candidate.parquet` 和 `manifest.json`。写完文件后，以 UTF-8 写入如下字段。

```json
{
  "file": "candidate.parquet",
  "bytes": 725,
  "sha256": "<candidate SHA-256>",
  "rowCount": 2
}
```

输入和候选文件各自最多 1 GiB，输出清单最多 4 KiB，准备时的脚本及锁文件分别最多 1 MiB，准备后的环境最多 2 GiB。Windows Job Object 在超时、取消、Daemon 或监督进程退出时结束整个进程树。脚本 stdout 和 stderr 仅保留字节计数，另记录退出码和终止原因。Run 还记录环境、解释器、脚本、锁、输入和候选的来源信息。文件接收限制在交接时检查，执行期间的磁盘、CPU 和内存由操作系统管理。

## 验证

设置实际安装路径后运行集成测试。锁定依赖用例使用 CPython `3.13.14`、uv 和需要在准备阶段下载的 `pyarrow==22.0.0` wheel。无依赖用例使用 `DG_TEST_PYTHON`，锁定用例同时使用 `DG_TEST_UV`。

```powershell
$env:DG_TEST_PYTHON = $python
$env:DG_TEST_UV = (Get-Command uv -CommandType Application).Source
node --test tests/python-executor.test.ts
```

集成测试覆盖真实 Daemon、CLI 授权、Studio 会话及输出批准、独立质量检查、摘要不符、进程树超时和取消，以及 Daemon 被终止后的恢复。提供 `DG_TEST_DUCKLAKE_EXTENSION` 可同时验证 Python 候选经过人工批准后写入 DuckLake。 [Windows 集成测试](../tests/python-executor.test.ts) · [脚本夹具](../tests/fixtures/python-pipeline.py) · [DuckLake 配置](ducklake.md)
