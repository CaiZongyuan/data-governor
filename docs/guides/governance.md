# 治理与复核一个 Asset

用[合成样本](studio.md#导入样本)提交第二个数据版本，再在另一个 Workspace 中复跑同一查询。先在 Studio 启动本地操作者会话并导入样本。

## 登记 Pipeline

在治理流程中选择样本的 v1 为输入，输出选择同一个 Dataset。输入转换 SQL。

```sql
SELECT * FROM data WHERE label IS NOT NULL
```

在 Contract 中填入质量规则，登记修订。

```json
[{"id":"label-present","kind":"not-null","column":"label","severity":"error"}]
```

授权运行。在运行记录打开候选和报告，核对输出为两行，`label-present` 失败数为零。点击批准提交，在目录中查看 v2。 [执行授权与提交批准](../adr/0004-separate-run-execution-and-version-approval.md)

## 保存 Query 并批准导出

在 SQL 编辑器选择 v2，运行并保存以下查询。

```sql
SELECT label FROM data ORDER BY id
```

打开此 Query 的导出审批。来源填写 `Synthetic fixture`，许可填写 `CC0-1.0`，确认允许再分发，选择一个尚不存在的交付目录。批准后检查目录中的 `manifest.json`。

## 在接收方复核

创建第二个 Workspace。导入交付目录后，打开导入记录，重跑 Query 并复查质量规则。结果应依次是 `a`、`c`，质量规则应通过。再次导入同一个包会复用已有结果。 [Asset 导入决策](../adr/0006-preserve-asset-identity-on-import.md)
