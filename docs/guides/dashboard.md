# 创建固定版本的 Dashboard

从一个已导入的数据版本创建 Dashboard，关闭后重新打开，确认图表和筛选仍引用同一个版本。先[在 Studio 导入合成数据](studio.md#导入样本)。

1. 打开 **交付 → Dashboard → 新建 Dashboard**，选择 Dataset 和固定版本。
2. 添加表格、柱状图或折线图，在右侧配置字段和聚合。用筛选器或点击图表标记联动其他视图。
3. 点击 **保存 Dashboard**。重新打开后核对布局、保存的筛选和数据版本。每次保存生成一个修订。切换数据版本时，在编辑器中显式选择目标版本。

在 **Spec** 页可以查看和编辑支持的 Mosaic Spec。应用修改后保存，将它写入新修订。 [Dataset Version](concepts.md#dataset-version)
