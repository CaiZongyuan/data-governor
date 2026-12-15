# Windows Desktop

Desktop 在 Electron 窗口中打开本地 Daemon 提供的 Studio，包含 Dashboard、Pipeline 和 Run。便携包面向 Windows x64，内含 Electron、Node.js 24（含 `node:sqlite`）、DuckDB Neo 的 Windows x64 原生库和生产版 Studio。运行包时只需保留整个目录并打开 `Data Governor.exe`。

## 构建和启动

从仓库根目录构建。Windows x64 的构建环境使用 `.node-version` 和根 `package.json` 指定的 Node.js 与 pnpm 版本。

```powershell
pnpm install --frozen-lockfile
pnpm desktop:package
```

构建输出可执行文件的绝对路径。每次构建创建独立的 `apps/desktop/dist/win-x64-*` 目录，正在运行的 Daemon 可以继续使用原目录。`pnpm desktop` 构建并打开新包。要重新打开已构建的包，可双击其可执行文件。

验收新版本时，双击同目录的 `Start Data Governor Preview.cmd`。它将 `DG_HOME` 设为 `%LOCALAPPDATA%\DataGovernor-Preview`，单独保存本地服务状态、助手会话和工作区历史。进入 Studio 后选择 **打开对账项目**，即可在本机复核三月销售差额。 [项目操作指南](guides/projects.md)

此产物是本地解包目录。`Data Governor.exe` 的 Authenticode 状态为 `NotSigned`，内置的 Node.js 可执行文件保留上游签名。目前交付范围为本地运行，签名发布、安装器和自动更新留待分发阶段。

## Daemon 和 Workspace

Desktop 与 CLI 使用同一个 `DG_HOME`。Windows 默认目录为 `%LOCALAPPDATA%\DataGovernor`。Desktop 先发现现有 Daemon 并校验实例与协议，然后按需启动随包提供的独立 Daemon。启动后，Daemon 为 Desktop 建立同源 Studio 会话。应用进程兑换一次性启动票据，窗口只加载不含票据的 Studio 地址。

通过 CLI 从源码先启动 Daemon 时，运行 `pnpm --filter @data-governor/studio build`，让该检出目录中的 Daemon 提供生产版 Studio。源代码构建产物可在 Daemon 运行时生成。Desktop 会连接使用同一 `DG_HOME` 的兼容 Daemon，CLI 也可连接 Desktop 启动的 Daemon。

从 **文件 → 打开工作区** 可选择本地 Workspace。**文件 → 重新连接 Studio** 会申请新会话，并保留当前工作区和页面路径。关闭窗口会退出 Electron，已授权的 Run 仍由 Daemon 执行。使用 **文件 → 退出 Studio** 时，可保留 Daemon 退出或继续使用 Studio。重新打开应用后，可在 Run 页查看结果。移动或清理包目录前，先关闭 Studio，并通过 `node packages/cli/src/cli.ts daemon stop` 停止使用该目录的 Daemon。

## 本机验收

构建便携包后运行 `pnpm desktop:smoke`。脚本以隔离的 `DG_HOME` 启动最新的 Windows 包，在从 `PATH` 移除系统 Node.js 的环境中运行 Electron。测试经 Studio 会话创建 Workspace、从 CLI 导入 Parquet，并在 Studio 窗口关闭后检查 Run 继续执行。随后重新打开窗口检查待审批候选与 Dashboard，最后验证附着到从 CLI 先启动的 Daemon。脚本结束时停止验收用 Daemon 并删除临时数据。

将 `DG_TEST_PYTHON` 设为独立 Windows x64 CPython 的 `python.exe` 路径，可同时验证随包分发的 Python 监督程序。测试会通过同一个 Daemon 准备本地夹具、运行 Pipeline，并检查待审批的 Parquet 候选。 [解释器准备说明](python-executor.md)
