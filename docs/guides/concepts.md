# 核心概念

同一条 SQL 隔几天重跑时，输入文件可能已经变化。Data Governor 让分析绑定已提交的数据版本，再把分析和质量证据一起交付给接收方。 [术语表](../../GLOSSARY.md)

## Workspace

Workspace 是组织数据、治理定义和分析的本地工作空间。生产方与接收方可以各有一个 Workspace，各自管理数据和结果。 [本地写入决策](../adr/0001-local-daemon-workspace-writes.md)

## Dataset 与 Dataset Version {#dataset-version}

Dataset 的业务含义和记录粒度保持稳定。逐笔行程和每日汇总各有一个 Dataset。同一批行程从原始记录清洗为合格记录，可以成为同一个 Dataset 的两个 Dataset Version。

Dataset Version 是已提交的具体数据状态。在 SQL 中用 `data` 读取所选版本。 [固定分析决策](../adr/0002-pin-saved-analysis-to-dataset-versions.md)

## 草稿与 Resource Revision

草稿可以继续编辑。登记后得到一个 Resource Revision，记录当时的输入、代码与参数。下一次编辑和登记会得到新的修订。 [显式登记决策](../adr/0003-register-resource-definition-snapshots.md)

## Pipeline、Contract 与 Run {#pipeline-contract-run}

Pipeline 描述转换步骤和输出目标。Contract 描述输出应满足的质量规则。授权执行指定修订后，会得到一个 Run。通过检查的候选输出等待操作者批准。批准提交成功后，目录中才出现新的 Dataset Version。 [分开执行授权与提交批准](../adr/0004-separate-run-execution-and-version-approval.md)

## Query 与 Dashboard {#query-dashboard}

Query 保存 SQL、参数和指定的数据版本。Dashboard 保存对指定版本的可视化布局及筛选。输入版本相同，复查时就能回到同一份数据。 [创建 Dashboard](dashboard.md)

## Asset

Asset 将固定数据版本、Query、质量规则、报告以及来源与许可封装成可交付的目录。接收方在自己的 Workspace 导入后，能使用包内规则和 Query 复查结果。 [治理与复核一个 Asset](governance.md) · [导入后的身份与引用](../adr/0006-preserve-asset-identity-on-import.md)
