# Data Governor

Data Governor 帮助分析师和研究者治理数据，并交付接收者可以独立复核的结果。

## Language

**Workspace**

组织一组数据来源、数据、治理定义、分析和交付成果的工作空间。

**Dataset**

在 **Workspace** 中具有稳定业务含义和记录粒度的一组数据，可以有多个 **Dataset Version**。逐笔行程与每日汇总分别是两个 **Dataset**。

**Dataset Version**

某个 **Dataset** 的一次已提交数据状态。已保存的分析可固定引用其中一个可复现的版本。

**Resource Revision**

资源定义的一份已登记快照，例如一份 **Pipeline** 的 SQL 与规则引用，或一条 **Query** 的 SQL 与数据引用。

**Draft**

可编辑的资源定义，完成登记后形成 **Resource Revision**。

**Pipeline**

描述如何把指定的输入数据转换成治理结果的定义，包括转换步骤、输出目标和质量规则引用。

**Run**

对特定 **Pipeline** 修订的一次执行，记录输入、候选输出、验证结果和提交状态。

**Contract**

描述某类数据需要满足的质量规则，供 **Run** 验证和接收者复核。

**Query**

保存的分析定义，包括查询、参数和数据引用。固定引用 **Dataset Version** 的 **Query** 可在同一份数据上重跑。

**Dashboard**

围绕一个固定 **Dataset Version** 保存的可视化分析，包括布局、图表和筛选状态。

**Asset**

可交付给另一 **Workspace** 的数据包，携带稳定的包身份、固定的 **Dataset Version**、来源与许可、质量规则与报告，以及可重跑的 **Query**。
