# Pi Durable 信号唤醒实验

目标是确认一个没有截止时间的睡眠任务能否跨进程重启保持 checkpoint，并在接到外部信号时完成。该试验使用 Pi Durable 1.7.0 和 Node SQLite，任务携带模拟告警 ID，信号携带模拟反馈文本。独立脚本使用真实运行时；试验路径没有模型请求。

```powershell
npm ci
npm run check
node scripts/verify-signal.ts
```

脚本先启动子进程，创建任务并检查已进入 `sleeping`。`harness.wake()` 返回 `active: false` 且没有 deadline。父进程强制终止子进程并等待退出，再启动另一个进程打开同一个 `pi.sqlite`。第二个进程确认原任务和 checkpoint 仍在，向原任务发送 `reply`，得到 `delivered`，任务从 `finish` 阶段读取反馈并完成。完成后再发送同一个 key，得到 `closed`。 [实际日志](evidence/signal-restart.log)

首次实现一打开 Harness 就断言 `wake().active === false`，观察到启动时 `active` 为 `true`。修正脚本后显式启动调度器，等待已持久休眠任务进入空闲，再断言 `active: false`。整条路径采用通过外部进程调用应用入口的方式投递信号。HTTP 反馈接入、事件到任务的持久映射、发送方认证、到期定时器和信号早到的行为留待单独验证。任务结构参考 [官方 signals 示例](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/test/examples/38-signals.ts)。
