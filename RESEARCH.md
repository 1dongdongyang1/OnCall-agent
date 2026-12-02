# Pi Durable 源码调研

验证目标是确认外部事件驱动的诊断能否在进程被杀后，从已提交的模型和工具状态恢复。2026-12-02 对照 npm 发布版 `1.7.0` 和 Git 标签 `v1.7.0`（`fb0fe823539f6d04850f6e34748c01f01f212e1f`）。官方 README 将 API 标为实验性。下文是文档和源码结论，运行结论见 PoC 分支的验证报告。

| 抽象 | 当前版本的行为 |
| --- | --- |
| `Harness` / `Session` / `Storage` | Harness 面向应用，Session 串行组织事务并更新内存视图，存储原子提交 Durable 的记录。Node SQLite 适配器使用 WAL，官方将进程崩溃与整机断电的可靠性区分开。每份存储由一个 Harness 写入。 |
| `Conversation` / entry / `Submission` | Conversation 保存分支及不可变的 transcript entries，并用 `pi.live` 等文档保存运行状态。宿主可用 `submit({type: "input", content, requestId})` 把 Webhook 内容变成一次输入。该会话内相同 `requestId` 找回同一 Submission，`wait()` 给出结算结果。 |
| `Task` / checkpoint | Generation、Tool、Compaction 都基于持久任务。自定义任务可用 `defineTask()` 将阶段和 checkpoint 提交为 runnable、waiting、sleeping 或 terminal 等状态。调用前持久化意图，阶段进程内的临时状态和 JS 栈会随进程退出消失。 |
| `Extension` / registry | 工具、任务定义、hooks 由宿主注册。持久化的是配置、名称和状态。重启必须加载兼容的定义，开放文件句柄和进程内对象需要重建。 |

依据见 [README](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/README.md)、[规范 §§4–6、8、11](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/docs/spec.md)、[Harness](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/src/harness/harness.ts)、[调度器](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/src/harness/scheduler.ts) 和 [官方重启示例](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/30-reload-and-restart.ts)。

## 恢复与等待

- 重启时打开同一个存储并调用 `harness.resume()`。调度器根据已有记录恢复任务，宿主可以用 `harness.submission(id)` 继续等之前的提交。模型已提交的消息和工具调用意图继续参与执行，已提交的工具结果进入下一次模型请求。
- 进行中的模型请求被强杀时，`generation.ts` 将它计为被中断的一次尝试。重试额度内按退避重新发送，额度耗尽时以 `interrupted` 结算。流式进度会延迟落盘，已保存的部分答案可被记录为 aborted entry；很早中断时可能没有部分答案。重发也可能消耗新的提供商配额。支持 deferred response 的提供商在已保存句柄后另有轮询恢复路径。
- 进行中的工具在执行记录及当前定义都声明 `replay: "safe"` 时可从 `execute` 入口重跑，受 `restartLimit` 限制。其余情况下，运行时提交中断结果并让模型看到。结果未提交时，外部 I/O 可能已经发生，副作用去重需要操作方的稳定幂等键或对账。工具任务和调用标识仍可用于关联两次尝试。
- 任务可持久睡眠到某时间、等待子任务、或等待 `defineSignal()` 定义的外部信号。工具可返回 `kind: "sleep"` 并携带 checkpoint，唤醒后 `execute` 通过 `api.wake`、`api.checkpoint` 和 `api.readSignal()` 进入后续分支。外部服务通过宿主调用 `harness.signal(taskId, token, key, payload)`，同一个 key 可识别重复投递，提前到达的信号可留存。宿主负责把外部标识映射到任务、认证发送方，必要时调度宿主进程重新启动。长驻 Node 宿主可使用内置调度计时器。

参考 [Earendil 文章](https://earendil.com/posts/pi-durable/)、[generation.ts](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/src/harness/generation.ts)、[tool.ts](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/src/harness/tool.ts)、[信号示例 38](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/38-signals.ts)、[Webhook 等待示例 40](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/40-tool-waits-for-webhook.ts) 和 [真实模型示例 15](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/15-real-model.ts)。

## 与 Always-on 的关系和 PoC 路线

Anthropic 将宿主拆为事件收件箱、定时器、记忆、权限和发件箱。事件到达时启动短运行，保存有用状态后回到空闲。Pi Durable 提供其中的 Agent 循环、会话、任务、恢复、挂起原语，以及会话输入层的幂等提交。HTTP 接入、业务事件的持久身份和路由、监控来源、进程监管、业务定时策略、权限与对外通知仍由宿主管理。会话记录为同一任务提供上下文，跨故障记忆需要业务规则。 [Anthropic 架构文章](https://claude.com/resources/articles/building-always-on-agents)

PoC 采用单进程 Webhook 和 SQLite 收件箱，通过告警 ID 关联 Pi 会话和幂等提交。真实诊断工具读取本地测试文件，报告落在可查询的本地输出。计划分别在工具读取后、工具提交前，以及工具提交后、模型流尚未消费时强杀进程。运行前仍需验证模型网关兼容性和对应版本的实际恢复行为。正式部署、远程通知、长期记忆和完整故障处理策略留给后续 SDD。
