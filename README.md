# OnCall Agent (MVP)

**面向夜间值班的只读自动初查、接手协作与故障经验沉淀 Agent。**

夜间告警触发后，从「收到告警」到「摸清现场发生了什么、下一步该查哪里」往往依赖值班员人工登录机器采证；短时自恢复告警在人工介入前现场容易消失，同类故障在不同机器复发时也常从零排查。OnCall Agent 在告警触发瞬间自动开始只读排查并保留现场证据，支持值班员接手后沿同一会话多轮追问补查，在告警平台确认恢复后自动完成复盘总结、沉淀经验并关单。

---

## 三方职责边界（只读安全原则）

| 角色 | 核心职责 | 不可违背的红线 |
| --- | --- | --- |
| **告警平台** | 发现异常、推送 `firing` / `resolved` 事件、最终判定告警是否恢复 | — |
| **OnCall Agent** | 收到 `firing` 自动只读采证、输出诊断报告或标记「待接手」；接手后支持多轮追问补查；收到 `resolved` 等当前轮结束自动总结关单；跨主机复用历史经验 | **严禁**执行任何写操作或自动修复（删文件、重启服务、改配置等）；**严禁**跳过本次主机现场采证、仅凭历史记录下结论；**严禁**替代告警平台判定恢复 |
| **值班员** | 真实处置故障、确认接手或转交、向 Agent 多轮追问与要求补查 | — |

---

## 核心能力亮点

- **完整任务状态机与盘中恢复不中断**：覆盖 `investigating`（自动初查）→ `diagnosed`（已出报告）/ `awaiting_handover`（待接手）→ `taken_over`（值班员接手多轮追问/转交）→ `closing`（恢复总结）→ `closed`（只读归档）与 `failed` 终态。盘中收到平台 `resolved` 时**绝不强杀**在途轮次，而是取消排队追问、等待当前轮次正常结束后自动执行 `close_summary` 总结并关单。
- **Pi Durable 1.7.0 + SQLite WAL 单进程持久化与崩溃续跑**：基于 `@earendil-works/pi-durable@1.7.0` 与 Node.js 内置 `node:sqlite`（`app.sqlite` + `pi.sqlite` 同目录分库，均开启 WAL）。每条告警复用单一 Pi `Conversation`，支持以 `requestId` / `submission_id` 幂等找回在途任务，进程被强杀重启后自动恢复执行且不产生重复输入。
- **双协议告警接入与幂等保护**：同时支持 Unified JSON Webhook（`POST /webhooks/alerts`）与 Prometheus Alertmanager v4（`POST /webhooks/alertmanager`），内置重复 `firing` 去重、孤立/乱序 `resolved` 忽略与审计记录。
- **5 台虚拟主机仿真沙箱 + 只读白名单 SSH 扩展点**：
  - 默认启用多机仿真沙箱（`src/executor/sandbox.ts`），内置 `web-01`、`worker-02`、`db-03`、`cache-04`、`web-02` 5 个典型磁盘故障剧本，零外部依赖即可体验全链路。
  - 预留只读 SSH 执行器（`src/executor/ssh-readonly.ts`），仅允许在 `ONCALL_SSH_HOSTS` 白名单主机上通过 `execFile('ssh', ...)` 执行硬编码只读命令（`df`、`du`、`lsof +L1`、`journalctl`），严格校验参数防注入。
- **SQLite FTS5 跨机历史经验库 + 服务端防幻觉护栏**：关单时在同一 SQLite 事务内将复盘总结写入 `knowledge_base` 与 `knowledge_fts`；Agent 可通过 `search_past_incidents` 检索跨主机历史经验，同时服务端强制校验现场采证门槛——若未成功调用目标主机的现场采集工具，即使模型声称已诊断也会被强制降级为 `awaiting_handover`。
- **零构建单页 Web 控制台**：由 `src/server.ts` 直接提供内联 HTML/CSS/JS 单页应用（`src/web/index.html`），无需前端打包工具，通过 SSE（`GET /api/events`）实时刷新任务列表与执行时间线，支持桌面端与移动端响应式布局。

### 内置仿真沙箱主机一览

| 主机名 | 角色 (`hostRole`) | 故障剧本 | 预期行为 |
| --- | --- | --- | --- |
| `web-01` | `api-gateway` | 日志轮转失效导致 `/var/log` 磁盘打满（94%） | 初查定位 `application.log` 与 logrotate 报错，输出诊断报告（`diagnosed`） |
| `worker-02` | `batch-worker` | 已删除大文件但进程未释放句柄（`/data` 92%） | 通过 `df`/`du` 差异与 `lsof` 定位 PID `4182`（`export-worker`）占用 74 GiB |
| `db-03` | `postgres-replica` | 数据目录权限受限（`EACCES`），证据不足 | 自动标为「待接手」（`awaiting_handover`），写明缺失证据并支持接手后追问 |
| `cache-04` | `redis-cache` | 临时 RDB 文件突发后短时自恢复（`mutate_recover`） | 初查抓到 `temp-19283.rdb` 瞬时证据，恢复后自动总结归档并标记 `was_transient` |
| `web-02` | `api-gateway` | 与 `web-01` 同角色的同类日志打满（91%） | 检索 `web-01` 历史经验并**重新采证** `web-02` 现场，报告区分本次实测与历史参考 |

---

## 快速开始（Quick Start）

### 1. 环境要求

- **Node.js `>= 24`**（使用内置 `node:sqlite` 与原生 TypeScript 运行支持）
- 可用的 Anthropic 兼容模型网关（默认连接本地 `http://127.0.0.1:3425`，默认模型 `codex/gpt-6-luna`；也可配置远程网关）

### 2. 安装依赖

```bash
npm install
```

### 3. 配置环境变量

复制 `.env.example` 为 `.env`，按需修改配置（**请勿将包含真实密钥的 `.env` 提交到版本库**）：

```bash
# macOS / Linux
cp .env.example .env

# Windows (PowerShell)
Copy-Item .env.example .env
```

核心环境变量说明：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:3425` | 模型网关基础地址（SDK 自动追加 `/v1/messages`） |
| `ANTHROPIC_MODEL` | 本机默认 `codex/gpt-6-luna` | 使用的模型名称（连接远程网关时必填） |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | 无 | 鉴权凭据（远程网关必填；带认证的本机网关按需填写） |
| `PORT` | `8787` | HTTP 服务端口（固定监听 `127.0.0.1`） |
| `ONCALL_DATA_DIR` | `.data/mvp` | SQLite 数据目录（存放 `app.sqlite` 与 `pi.sqlite`） |
| `ONCALL_EXECUTOR` | `sandbox` | 执行器模式：`sandbox`（仿真沙箱）或 `ssh`（只读 SSH） |
| `ONCALL_SSH_HOSTS` | 无 | `ONCALL_EXECUTOR=ssh` 时必填，逗号分隔的主机白名单 |
| `ONCALL_HOLD_AT` | 无 | 仅用于崩溃恢复验收测试的故障注入点（如 `submission-before-link`、`tool-before-commit`） |
| `ONCALL_VERIFY_AUTH_TOKEN` | 无 | 运行 `npm run verify:mvp` 时，若本地网关开启认证可设置此变量 |

### 4. 启动服务与访问控制台

```bash
npm start
```

服务启动后访问：**`http://127.0.0.1:8787`**

### 5. 快速体验演练场景

- **Web 控制台一键演练**：在页面顶栏选择虚拟主机（`web-01`、`worker-02`、`db-03`、`cache-04`、`web-02`），一键触发 `fire`（告警触发）、`mutate_recover`（仅 `cache-04` 模拟瞬时恢复）或 `resolve`（平台确认恢复），实时观察自动初查、接手追问与自动总结关单。
- **CLI 命令行触发**：在服务运行状态下，通过 `npm run demo` 触发演练：

```bash
# 触发告警（默认 host=web-01, action=fire）
npm run demo

# 指定主机与动作：npm run demo -- <host> <fire|resolve|mutate_recover> [alertId]
npm run demo -- web-01 fire
npm run demo -- web-01 resolve
npm run demo -- cache-04 fire
npm run demo -- cache-04 mutate_recover
npm run demo -- cache-04 resolve
```

---

## 常用命令与测试验收

| 命令 | 执行内容 | 用途说明 |
| --- | --- | --- |
| `npm start` | `node --env-file-if-exists=.env src/server.ts` | 启动 OnCall Agent HTTP 服务、Pi Durable 运行时与单页 Web 控制台 |
| `npm run check` | `tsc --noEmit` | 执行 TypeScript 静态类型检查 |
| `npm test` | `node --test tests/*.test.mjs` | 运行离线单元与集成测试（覆盖后端采证护栏、Webhook 校验、FTS5 转义、SSH 白名单拦截、前端 SSE 与状态防竞态逻辑） |
| `npm run demo` | `node --env-file-if-exists=.env scripts/demo.ts` | 向运行中的本地服务触发沙箱演练场景（`fire` / `resolve` / `mutate_recover`） |
| `npm run verify:mvp` | `node --env-file-if-exists=.env scripts/verify-mvp.ts` | 运行 7 项端到端真实模型自动化验收（启动隔离数据目录的子进程，覆盖告警去重、待接手与追问、短时自恢复、盘中恢复不中断、跨机历史经验复用、两次 `SIGKILL` 崩溃恢复与孤立恢复保护） |

---

## 核心 HTTP 接口速览

- `GET /`：单页轻量 Web 控制台
- `GET /health`：服务健康检查（返回运行模型、执行器与 `boot` 标识）
- `POST /webhooks/alerts`：Unified JSON Webhook 告警接入
- `POST /webhooks/alertmanager`：Prometheus Alertmanager v4 Webhook 适配接入
- `GET /api/incidents` / `GET /api/incidents/:id`：告警任务列表与详情（含轮次、工具轨迹与审计事件）
- `POST /api/incidents/:id/takeover`：值班员确认接手或转交
- `POST /api/incidents/:id/followups`：值班员在接手状态下发起多轮追问补查
- `GET /api/knowledge`：历史故障经验库检索（支持 `q`、`alertType`、`hostRole`、`limit`）
- `GET /api/events`：SSE 实时事件流
- `POST /api/sandbox/scenarios/:name/trigger`：沙箱演练快捷触发接口（仅 `sandbox` 模式启用）

---

## 项目结构与详细规格

```text
.
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── SPEC.md                        # 完整工程规格文档（数据模型、状态机、API 与验收标准）
├── src/
│   ├── server.ts                  # HTTP 路由、SSE 广播、静态控制台、启动与优雅关闭
│   ├── config.ts                  # 环境变量加载与校验
│   ├── db/
│   │   ├── app-db.ts              # app.sqlite 初始化、事务封装与 FTS5 经验检索
│   │   └── types.ts               # 领域实体与状态机类型定义
│   ├── ingestion/
│   │   └── adapters.ts            # Unified Webhook 与 Alertmanager v4 适配器
│   ├── executor/
│   │   ├── types.ts               # HostExecutor 只读执行器接口
│   │   ├── sandbox.ts             # 5 台虚拟主机仿真沙箱与状态变更
│   │   └── ssh-readonly.ts        # 只读白名单 SSH 执行器实现
│   ├── agent/
│   │   ├── runtime.ts             # Pi Durable Harness 与模型运行时封装
│   │   ├── tools.ts               # 5 个只读排查/检索工具 + record_assessment
│   │   ├── prompts.ts             # 系统提示词与初查/追问/关单 Prompt 构造
│   │   └── coordinator.ts         # 状态机引擎、串行队列、崩溃恢复、防幻觉护栏与关单入库
│   └── web/
│       └── index.html             # 零构建单页 Web 控制台（内联 HTML/CSS/JS + SSE）
├── scripts/
│   ├── demo.ts                    # CLI 沙箱演练触发脚本
│   └── verify-mvp.ts              # 7 项端到端自动化验收脚本（含 SIGKILL 崩溃注入）
└── tests/
    ├── backend.test.mjs           # 后端状态机、护栏、Webhook、FTS5 与 SSH 白名单测试
    └── web.test.mjs               # Web 控制台 SSE、竞态保护与 XSS 转义测试
```

完整的工程设计、数据库 DDL、状态机转移细节与 7 项自动化验收标准请参阅仓库内的 **[`SPEC.md`](./SPEC.md)**。
