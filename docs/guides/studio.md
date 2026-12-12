# 在 Windows 上运行 Studio

启动本地 Studio，创建一个 Workspace 并预览三行合成数据。准备仓库检出目录、Node.js 24 和根 `package.json` 指定的 pnpm 版本。

## 启动

在仓库根目录打开 PowerShell。

```powershell
pnpm install --frozen-lockfile
pnpm studio
```

打开终端给出的一次性链接。浏览器会建立当前 Daemon 的本地操作者会话。Daemon 重启后，在仓库根目录运行 `pnpm dev studio open` 获取新链接。

想从一份真实业务问题入手，可以在工作区入口的学习中心开始[北辰零售实训](northstar.md)。Studio 会准备独立的教学工作区和练习数据。

## 导入样本

在仓库根目录另开一个 PowerShell 窗口，生成合成 Parquet。

```powershell
node examples/synthetic/create-parquet.ts
```

1. 在 Studio 首页创建 Workspace，选择一个新的本机目录。
2. 将命令输出的绝对路径粘贴到导入框，导入 `synthetic.parquet`。
3. 在数据目录打开新建的数据集。预览应显示三行。Profile 中 `label` 有一个缺失值。

Studio 和 Desktop 显示同一 Daemon 记住的工作区。若要重新打开旧 Workspace，点击 **查找已有工作区** 并输入它所在的父目录。

下一步可以[治理并复核一个 Asset](governance.md)、[用 CLI 查询](cli-start.md)或[构建 Windows Desktop](../windows-desktop.md)。
