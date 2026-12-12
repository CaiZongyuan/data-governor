# Studio 服务与数据服务分别启动，共用项目修订

嵌入方需要在自己的应用中使用数据和项目视图，官方 Studio 还要恢复跨会话任务。Data Governor Daemon 独立管理项目与数据，Studio Server 独立管理 Pi Durable、模型、教学和偏好，Desktop 负责按需启动与连接。两个服务复用模块化代码，通过版本化协议交换资源引用，各自负责恢复所管理的状态。

项目用开放文件保留可编辑定义，Daemon 校验引用后将登记快照、指纹、关系和执行状态写入 Workspace 的 SQLite。外部编辑工具获得了文件级协作能力，代价是应用前需核对基准修订，并在冲突时让用户选择要保留的差异。 [快照登记](0003-register-resource-definition-snapshots.md) · [独立交付](0009-independent-platform-studio-and-view-renderer.md)
