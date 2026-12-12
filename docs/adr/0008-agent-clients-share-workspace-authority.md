# 外部与内置 Agent 共用 Workspace 授权规则

用户需要在外部 Agent 产品中发起任务，在 Studio 检查和接手成果，也可以直接使用 Studio。优先支持外部 Agent，未来内置助手也作为客户端，通过同一套资源协议和 Daemon 授权检查操作 Workspace。这样数据内核可以独立按需启动，接入新的助手时也能复用资源身份、修订冲突检测和审批记录。

Agent 的权限由用户对 Workspace 的授权决定。治理流程的执行授权与正式提交仍是两次独立决定。可配置策略可以授权执行，默认由人确认正式提交、对外交付、删除历史数据和变更权限。 [执行授权与提交批准](0004-separate-run-execution-and-version-approval.md)
