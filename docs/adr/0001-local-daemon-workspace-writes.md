# 由本地 Daemon 协调 Workspace 写入

首版服务于可信的本地单用户环境，用户可以同时通过 Studio、CLI 和 Agent 操作同一 Workspace。各客户端经 Client SDK 连接同一个 Daemon，由 Daemon 持有 Workspace 的独占写锁并协调任务，Core 统一执行领域规则。将写入集中在一个服务进程，使并发修订、异步任务和崩溃恢复共用同一套处理机制。
