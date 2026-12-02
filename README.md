# OnCall Agent · 磁盘告警 PoC

监控脚本向本机 Webhook 发送模拟告警。宿主先写 SQLite 收件箱并返回 HTTP 响应，再由后台 worker 将告警交给 Pi Durable。真实模型调用只读工具读取本地文件大小，生成中文诊断报告。报告作为一行可持久查询的本地输出，从 `GET /alerts/<id>` 读取。

## 配置

- Node.js 24 或更新版本。已在 Windows PowerShell 和 Node.js 24.22.0 上运行。
- 一个支持流式 Anthropic Messages API 和工具调用的模型，直连或通过兼容网关。

```powershell
npm ci
Copy-Item .env.example .env
```

在 `.env` 或当前 shell 中配置 `ANTHROPIC_MODEL` 和凭证 `ANTHROPIC_API_KEY`（API key）或 `ANTHROPIC_AUTH_TOKEN`（Bearer）。`ANTHROPIC_BASE_URL` 默认为 `https://api.anthropic.com`，填写端点的基础 URL，SDK 会追加 `/v1/messages`。这次实验使用本机 Magpie 的现有网关和 `codex/gpt-6.1-sol`。现有 shell 变量优先于 `.env`。凭证请留在本机进程环境或被 Git 忽略的 `.env` 中。

## 启动与触发

在第一个 PowerShell 窗口运行 `npm start`。在另一个窗口运行下列命令，稍后重新查询直到 `status` 变成 `done`。

```powershell
npm run alert -- disk-demo-01
(Invoke-RestMethod http://127.0.0.1:8787/alerts/disk-demo-01).report
npm run alert -- disk-demo-01
```

每次指定一个新 ID 可以触发新诊断。省略 ID 时脚本会生成一个。首次同一 ID 返回 `202`，一模一样的事件重投返回 `200` 和 `duplicate: true`，同 ID 但负载有变化返回 `409`。告警结构为 `{"id":"disk-demo-01","kind":"disk.high","usedPercent":94}`。`GET /health` 可确认进程已监听。

服务绑定 `127.0.0.1`，默认端口 `8787`，可用 `PORT` 覆盖。每份 `ONCALL_DATA_DIR` 仅运行一个实例，默认 `.data/demo/`。`inbox.sqlite` 保存事件、处理状态和报告，`pi.sqlite` 保存 Pi 会话、任务和提交。重启时沿用数据目录和模型配置。即使进程在两边提交之间退出，worker 也能凭同一会话内的 `requestId` 找回原提交。若模型最终返回错误，查询显示 `failed`，记录供排查，新实验可换告警 ID。

启动时在数据目录生成两个小测试文件。工具只读取固定测试目录内的文件名和大小。1 MiB 是模拟配额，实际长度默认总计 983,040 字节，使用率 93.75%。测试不会填满系统磁盘。

## 复现恢复实验

保持同样的模型环境，运行以下命令。脚本从系统分配端口，自动创建全新的实验数据目录，强制终止它启动的子进程，再用同一目录重启。每个试验检查真实的模型请求、工具读取、提交 ID 和从 Pi SQLite 重新读出的 transcript。

```powershell
npm run check
npm run verify
# 单独复现某个崩溃点
npm run verify -- tool-before-commit
npm run verify -- model-after-headers
npm run verify -- submission-before-link
```

脚本打印 `.data/verify-*` 目录和每项是否通过。该目录保留 `trace.jsonl`、真实模型报告与分案例 SQLite。若模型凭证、网关或工具支持有问题，脚本以非零状态退出，保留失败轨迹。每轮完整验收会发起约 9 次真实模型请求，按提供商计费。

源代码依据见 [调研记录](RESEARCH.md)。已执行实验、证据与技术限制见 [验证报告](REPORT.md)。
