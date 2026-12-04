# OnCall Agent MVP — Engineering Specification (SPEC)

> **文档用途**：本 SPEC 为可直接交由编码 Agent 实现的完整工程规格文档。文档已整合仓库中 `poc/oncall-disk-alert`、`spike/pi-durable-signal` 与 `spike/pi-durable-research` 三个 spike 分支的实测结论，明确技术底座、数据模型、状态机、接口契约、只读工具、仿真沙箱、Web 控制台与自动化验收标准。

---

## 1. 产品背景与核心职责

### 1.1 要解决的问题
夜间告警触发后，现有告警平台已经能发现异常、通知值班员并判断告警何时恢复，但从「收到告警」到「知道发生了什么、下一步该查哪里」，仍依赖人工登录机器收集证据。短时自恢复告警在人工介入前现场往往已经消失；同类告警在其他机器重复出现时又容易从零排查。

### 1.2 三方职责边界（不可违背）
| 角色 | 职责 | 禁止行为 |
| --- | --- | --- |
| **告警平台** | 发现异常、推送 `firing` / `resolved` 事件、最终判定告警恢复 | — |
| **OnCall Agent** | 告警触发即自动开始只读排查、采证、输出诊断报告或标为「待接手」；值班员接手后沿同一上下文支持多轮追问补查；平台确认恢复后完成当前轮、保存总结并自动关单；跨机器复用历史经验 | **严禁**执行任何写操作/修复操作（删文件、重启服务、改配置等）；**严禁**不采本次现场证据仅凭历史记录下结论；**严禁**替代告警平台判定恢复 |
| **值班员** | 真实处置故障、确认接手/转交、向 Agent 追问或要求补查 | — |

### 1.3 MVP 范围与明确的非目标（Non-Goals）
- **范围内（In-Scope）**：
  - 单进程 Node.js 24 + TypeScript + Pi Durable 1.7.0 + SQLite 后端服务。
  - 统一告警事件模型，同时支持自定义 JSON Webhook 与 Prometheus Alertmanager v4 Webhook。
  - 完整任务状态机（自动初查 -> 已出报告 / 待接手 -> 人工接手多轮追问 -> 平台恢复后等当前轮结束自动总结关单）。
  - 可插拔只读执行器（`HostExecutor`）：内置 5 台虚拟主机的多机仿真沙箱（默认启用），并预留只读白名单 SSH 执行器接口。
  - SQLite 结构化故障经验库 + FTS5 全文检索（只读工具按需检索）。
  - 零构建的单页轻量 Web 控制台（HTML/CSS/JS + SSE 实时刷新）。
  - 端到端自动化验收脚本（覆盖第 10 节的 7 项场景，含进程强杀与崩溃恢复）。
- **范围外（Out-of-Scope，编码 Agent 禁止过度设计）**：
  - 不引入 React/Vue/Vite 等前端构建链。
  - 不引入 Postgres/Redis/向量库/Embedding 服务。
  - 不实现完整用户登录、OAuth 或 RBAC（仅轻量值班员姓名标识）。
  - 不实现任何有副作用的自动修复或审批执行动作。
  - 不实现 IM 机器人（飞书/钉钉/Slack）外发通知。

---

## 2. 技术栈与 Pi Durable 1.7.0 约束

### 2.1 运行时与依赖（与 spike 分支保持一致）
- **Node.js**：`>= 24`（使用内置 `node:sqlite` 的 `DatabaseSync`、原生 TypeScript 运行 `node --env-file-if-exists=.env ...`）
- **TypeScript**：`^6`（仅用于 `tsc --noEmit` 类型检查）
- **核心依赖（锁定 1.7.0）**：
  - `@earendil-works/pi-durable`: `1.7.0`
  - `@earendil-works/pi-ai`: `1.7.0`
  - `@earendil-works/chord`: `1.7.0`
  - `@earendil-works/pi-schema`: `1.7.0`
- **环境变量**（支持 `.env`，进程环境优先）：
  - `ANTHROPIC_MODEL`（本机网关默认 `codex/gpt-6-luna`，远程网关必填）
  - `ANTHROPIC_API_KEY` 或 `ANTHROPIC_AUTH_TOKEN`（远程网关必填，配置认证的本机网关按需填写）
  - `ANTHROPIC_BASE_URL`（可选，默认 `http://127.0.0.1:3425`，SDK 自动追加 `/v1/messages`）
  - `PORT`（可选，默认 `8787`，绑定 `127.0.0.1`）
  - `ONCALL_DATA_DIR`（可选，默认 `.data/mvp`）
  - `ONCALL_EXECUTOR`（可选，默认 `sandbox`，预留 `ssh`）
  - `ONCALL_SSH_HOSTS`（SSH 模式必填，逗号分隔的目标主机白名单）
  - `ONCALL_HOLD_AT`（可选，仅用于崩溃恢复验收测试的故障注入点）

### 2.2 Pi Durable 1.7.0 实测 API 规范与避坑点
> 编码 Agent 可直接参考 `git show poc/oncall-disk-alert:agent.ts` 中的真实可用写法，**切勿凭空臆造 API**。

1. **单写者约束**：每份 `ONCALL_DATA_DIR` 只能由一个服务进程写入，SQLite 均开启 `PRAGMA journal_mode = WAL;`。
2. **ID 类型为整数**：Pi 的 `ConversationId` 与 `SubmissionId` 在 SQLite 中必须存为 `INTEGER`（不可存为 `TEXT`）。
3. **启动顺序**：
   ```ts
   const harness = await Harness.open(
     await openNodeSqliteStorage(join(dataDir, 'pi.sqlite')),
     { models, registry, settings: { retry: { maxRetries: 2 } } },
     BACKGROUND_CONTEXT,
   );
   harness.resume();
   ```
   先打开 `app.sqlite`，供恢复后的 Pi 工具读取任务与沙箱状态。随后打开 Pi 存储并调用 `harness.resume()`，最后恢复业务轮次。
4. **会话与幂等提交**：
   - 1 条告警任务（Incident）对应 1 个 Pi `Conversation`（`ownership: { kind: 'ownerless' }`），在整个生命周期内复用该 `conversation_id`（初查、多次追问、最终恢复总结均在同一会话中提交，天然共享上下文）。
   - 提交输入在 `conversation` 对象上调用（而非 `harness`）：
     ```ts
     const submission = await conversation.submit(
       { type: 'input', requestId, content },
       context,
     );
     ```
   - 重启恢复时：若 `submission_id` 已保存，用 `harness.submission(submissionId, context)` 找回；若崩溃在 `conversation.submit()` 之后、写入 `app.sqlite` 之前，用相同 `conversation` + 相同 `requestId` 再次调用 `conversation.submit(...)` 即可幂等找回原 `Submission`，不会产生重复输入。
5. **只读工具重入**：所有注册到 Pi 的工具必须声明 `replay: 'safe'`。
6. **结果提取**：
   - `const result = await submission.wait(context)`，成功条件为 `result.status === 'done' && result.type === 'input'`。
   - 提取最终助手文本：
     ```ts
     const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, result.answer), context);
     ```
   - 提取本轮/会话工具轨迹：使用 `conversation.entries({ order: 'ascending' }, 200, undefined, context)` 并过滤 `ToolResultEntry.is(entry)`。

---

## 3. 核心状态机与并发规则

### 3.1 状态定义（`incidents.status`）
| 状态 | 含义 | 是否允许接手/转交 | 是否允许追问 | 是否允许继续采证 |
| --- | --- | --- | --- | --- |
| `investigating` | 初查执行中（告警触发自动启动） | 否（等待初查完成） | 否 | 是（初查轮次） |
| `diagnosed` | 初查完成，证据充分，已输出诊断报告 | 是（进入 `taken_over`） | 否（需先确认接手） | 否 |
| `awaiting_handover` | 初查完成，证据不足或需人工介入，标记「待接手」 | 是（进入 `taken_over`） | 否（需先确认接手） | 否 |
| `taken_over` | 值班员已确认接手，可多轮追问/要求补查/转交他人 | 是（转交他人） | 是 | 是（追问轮次） |
| `closing` | 已收到平台 `resolved`，正在执行最终恢复总结并写入历史库 | 否 | 否 | 否（仅汇总已有上下文） |
| `closed` | 已完成总结并归档，**终态只读** | 否 | 否 | 否 |
| `failed` | 模型/运行时不可恢复失败（保留错误信息供排查） | 否 | 否 | 否 |

### 3.2 状态转移图
```mermaid
stateDiagram-v2
    [*] --> investigating : firing (新 alert_key)
    investigating --> diagnosed : 初查完成 & outcome=diagnosed & pending_close=0
    investigating --> awaiting_handover : 初查完成 & outcome=needs_handover & pending_close=0
    investigating --> closing : 初查完成 & pending_close=1
    investigating --> failed : 不可恢复错误

    diagnosed --> taken_over : POST /takeover
    awaiting_handover --> taken_over : POST /takeover
    taken_over --> taken_over : POST /takeover (转交) 或 POST /followups (追问)

    diagnosed --> closing : 收到 resolved
    awaiting_handover --> closing : 收到 resolved
    taken_over --> closing : 收到 resolved (无在途轮次则立即进入；有在途轮次则等该轮结束进入)

    closing --> closed : 恢复总结完成 & 写入 knowledge_base
    taken_over --> failed : 追问遇到不可恢复错误
    closing --> failed : 总结遇到不可恢复错误
    closed --> [*]
```

### 3.3 关键边界与并发规则（必须严格实现）
1. **重复 `firing` 幂等**：
   - 根据 `alert_key` 查询 `incidents`。
   - 若记录已存在（无论当前处于任何状态，含 `closed`）：不创建新任务、不触发新轮次；在 `incident_events` 记为 `duplicate`；若原任务未关单则更新 `last_fired_at`；HTTP 返回 `200 { ok: true, duplicate: true, incidentId }`。
2. **恢复后复发（Flapping）**：
   - 告警平台在恢复后再次触发同一机器同类告警时，会生成新的 `alertId` 或新的 `startsAt`（从而产生新的 `alert_key`）。
   - 系统将其视为**全新的 Incident**，从 `investigating` 开始，并可通过 `search_past_incidents` 检索到刚关单的历史经验。
3. **孤立/乱序 `resolved`**：
   - 若 `resolved` 携带的 `alert_key` 在 `incidents` 中不存在：在 `incident_events` 记录 `disposition = 'ignored_orphan'`，HTTP 返回 `200 { ok: true, ignored: true }`，不报错、不创建空任务。
4. **重复 `resolved`**：
   - 若任务已处于 `closing` 或 `closed`，或 `pending_close === 1`：幂等返回 `200 { ok: true, duplicate: true, incidentId }`。
5. **盘中收到 `resolved`（核心要求：完成当前一轮、保存总结、自动关单）**：
   - 收到有效 `resolved` 时，在事务中原子更新：`resolved_at = occurredAt`, `pending_close = 1`，并将该任务下所有 `status = 'queued'` 的排队追问标记为 `cancelled`。
   - 若当前**无在途执行轮次**（`active_turn_id IS NULL`，例如处于 `diagnosed`、`awaiting_handover` 或空闲的 `taken_over`）：立即将任务置为 `closing`，并派发 `kind = 'close_summary'` 轮次。
   - 若当前**有在途执行轮次**（`active_turn_id IS NOT NULL`，例如正在执行 `initial` 或某个 `followup`）：**绝不强杀**正在进行的 Pi submission；待当前轮次正常结束后，协调器检查到 `pending_close === 1`，立即跳过常态转换，进入 `closing` 并派发 `close_summary` 轮次。
   - 同批次 `firing` + `resolved` 可能在初查尚未领取时抵达。已入队的初查继续执行，之后自动总结。终态 `failed` 收到 `resolved` 时记录平台恢复时间并保留失败诊断。
6. **每任务严格串行执行**：
   - 同一个 `incident_id` 同一时刻最多只有 1 个 `status = 'running'` 的 `incident_turns`（由 `incidents.active_turn_id` 约束）。
   - `taken_over` 状态下收到追问请求时，写入 `incident_turns`（`status = 'queued'`），由任务协调器按 `seq` 串行拉起执行。
7. **进程崩溃重启恢复**：
   - 服务启动并完成 `harness.resume()` 后，扫描 `incidents` 中 `status IN ('investigating', 'taken_over', 'closing')` 以及存在 `queued` / `running` 轮次的任务，重新拉起协调循环：
     - 若存在 `running` 轮次：使用已持久化的 `conversation_id` + `submission_id`（或 `request_id`）找回原 Pi `Submission` 并继续 `wait()`。
     - 若无 `running` 轮次但 `pending_close === 1` 且未 `closed`：进入 `closing` 执行总结关单。
     - 若存在 `queued` 追问且 `pending_close === 0`：按序执行。

---

## 4. 数据模型（`app.sqlite` DDL）

文件位置：`${ONCALL_DATA_DIR}/app.sqlite`（与 `${ONCALL_DATA_DIR}/pi.sqlite` 同目录分库）。

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS incidents (
  id                TEXT PRIMARY KEY,              -- 如 inc_<uuid>
  alert_key         TEXT NOT NULL UNIQUE,          -- 自定义 alertId 或 `${fingerprint}:${startsAt}`
  alert_type        TEXT NOT NULL,                 -- 如 disk.high
  host              TEXT NOT NULL,                 -- 如 web-01
  host_role         TEXT NOT NULL DEFAULT 'unknown',
  severity          TEXT NOT NULL DEFAULT 'warning',
  title             TEXT NOT NULL,
  metrics_json      TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'investigating',
  assignee          TEXT,                          -- 接手的值班员姓名
  conversation_id   INTEGER,                       -- Pi Durable ConversationId (必须为 INTEGER)
  active_turn_id    TEXT,                          -- 当前 running 的 turn.id
  pending_close     INTEGER NOT NULL DEFAULT 0,    -- 0 | 1，收到 resolved 后置 1
  latest_assessment_json TEXT,                     -- 最新结构化评估 JSON
  handover_reason   TEXT,                          -- 待接手原因（当 awaiting_handover 时）
  final_summary     TEXT,                          -- 关单最终总结 Markdown
  error             TEXT,
  fired_at          TEXT NOT NULL,
  last_fired_at     TEXT NOT NULL,
  resolved_at       TEXT,
  closed_at         TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
CREATE INDEX IF NOT EXISTS idx_incidents_host ON incidents(host);

CREATE TABLE IF NOT EXISTS incident_events (
  id                TEXT PRIMARY KEY,
  incident_id       TEXT,
  alert_key         TEXT NOT NULL,
  source            TEXT NOT NULL,                 -- 'webhook' | 'alertmanager' | 'sandbox'
  event_type        TEXT NOT NULL,                 -- 'firing' | 'resolved'
  payload_json      TEXT NOT NULL,
  disposition       TEXT NOT NULL,                 -- 'accepted' | 'duplicate' | 'ignored_orphan'
  received_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_alert_key ON incident_events(alert_key);

CREATE TABLE IF NOT EXISTS incident_turns (
  id                TEXT PRIMARY KEY,
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,              -- 同一 incident 内从 1 递增
  kind              TEXT NOT NULL,                 -- 'initial' | 'followup' | 'close_summary'
  actor             TEXT NOT NULL,                 -- 'system' 或值班员姓名
  prompt            TEXT NOT NULL,
  request_id        TEXT NOT NULL UNIQUE,          -- 传给 Pi conversation.submit 的幂等键
  submission_id     INTEGER,                       -- Pi Durable SubmissionId (必须为 INTEGER)
  status            TEXT NOT NULL DEFAULT 'queued',-- 'queued' | 'running' | 'done' | 'cancelled' | 'failed'
  response_text     TEXT,
  assessment_json   TEXT,
  tool_trace_json   TEXT NOT NULL DEFAULT '[]',    -- 本轮调用的工具名、参数与摘要
  error             TEXT,
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  finished_at       TEXT,
  UNIQUE(incident_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_turns_incident_seq ON incident_turns(incident_id, seq);

CREATE TABLE IF NOT EXISTS knowledge_base (
  id                  TEXT PRIMARY KEY,
  incident_id         TEXT NOT NULL UNIQUE REFERENCES incidents(id),
  alert_type          TEXT NOT NULL,
  host                TEXT NOT NULL,
  host_role           TEXT NOT NULL,
  root_cause_category TEXT NOT NULL,               -- 如 'log_growth' | 'deleted_open_file' | 'permission_blocked' | 'transient_dump' | 'unknown'
  root_cause_summary  TEXT NOT NULL,
  evidence_highlights TEXT NOT NULL,               -- 关键证据摘要
  resolution_notes    TEXT NOT NULL,               -- 排查/处置要点与后续建议
  was_transient       INTEGER NOT NULL DEFAULT 0,  -- 0 | 1 是否为短时自恢复
  tags                TEXT NOT NULL DEFAULT '',    -- 空格分隔关键词
  closed_at           TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  knowledge_id UNINDEXED,
  alert_type,
  host,
  host_role,
  root_cause_category,
  root_cause_summary,
  evidence_highlights,
  resolution_notes,
  tags
);
```

> **FTS5 同步要求**：每次向 `knowledge_base` 插入记录时，在同一事务内向 `knowledge_fts` 插入对应行（`knowledge_id = knowledge_base.id`）。查询时使用 `knowledge_fts MATCH ?` 并 `JOIN knowledge_base ON knowledge_base.id = knowledge_fts.knowledge_id`，同时对查询词做安全转义（避免 FTS5 语法字符如 `-`、`:`、`/` 导致报错）。

---

## 5. HTTP API 与告警适配契约

所有 JSON 响应使用 `Content-Type: application/json; charset=utf-8`。

### 5.1 告警接入接口

#### `POST /webhooks/alerts`（统一简洁 Webhook）
- **Request Body**：
  ```json
  {
    "alertId": "disk-web01-001",
    "status": "firing",
    "alertType": "disk.high",
    "host": "web-01",
    "hostRole": "api-gateway",
    "severity": "critical",
    "title": "web-01 /var/log 磁盘使用率 94%",
    "metrics": { "mount": "/var/log", "usedPercent": 94 },
    "occurredAt": "2026-12-04T18:00:00Z"
  }
  ```
  - 校验：`alertId`（非空，匹配 `/^[a-zA-Z0-9._:-]{1,128}$/`）、`status`（`'firing' | 'resolved'`）、`host`（`firing` 时必填）、`alertType`（`firing` 时默认 `'disk.high'`）。
  - `alertKey = alertId`。
- **Responses**：
  - `202 Accepted`：`{ "ok": true, "incidentId": "inc_...", "status": "investigating", "duplicate": false }`（新 `firing` 或有效 `resolved`）
  - `200 OK`：`{ "ok": true, "incidentId": "inc_...", "duplicate": true }`（重复投递）或 `{ "ok": true, "ignored": true }`（孤立 `resolved`）
  - `400 Bad Request`：`{ "error": "..." }`

#### `POST /webhooks/alertmanager`（Prometheus Alertmanager v4 适配器）
- **Request Body**（标准 Alertmanager v4 结构）：
  ```json
  {
    "version": "4",
    "status": "firing",
    "alerts": [
      {
        "status": "firing",
        "fingerprint": "a1b2c3d4",
        "startsAt": "2026-12-04T18:00:00Z",
        "endsAt": "0001-01-01T00:00:00Z",
        "labels": {
          "alertname": "DiskHighUsage",
          "instance": "web-01:9100",
          "role": "api-gateway",
          "severity": "critical",
          "mountpoint": "/var/log"
        },
        "annotations": {
          "summary": "web-01 /var/log usage 94%"
        }
      }
    ]
  }
  ```
- **映射规则**：
  - `alertKey = "${alert.fingerprint}:${alert.startsAt}"`
  - `host = (labels.host || labels.instance || '').split(':')[0]`
  - `alertType`：`alertname` 包含 `disk`（忽略大小写）时映射为 `'disk.high'`，否则原样转小写。
  - `hostRole = labels.role || 'unknown'`
  - `occurredAt = alert.status === 'resolved' && alert.endsAt && !alert.endsAt.startsWith('0001') ? alert.endsAt : new Date().toISOString()`
- **Response**：`202 Accepted` `{ "ok": true, "results": [ { "alertKey": "...", "disposition": "accepted|duplicate|ignored_orphan", "incidentId": "..." } ] }`

### 5.2 任务查询与交互接口

| Method & Path | 说明 | 请求体 / 查询参数 | 响应与状态码 |
| --- | --- | --- | --- |
| `GET /health` | 健康检查 | 无 | `200 { ok: true, boot, model, executor }` |
| `GET /api/incidents` | 列表查询（按 `updated_at DESC`） | `?status=&host=&alertType=` | `200 { items: IncidentSummary[] }` |
| `GET /api/incidents/:id` | 任务详情（含所有 `turns` 与事件审计） | 无 | `200 { incident, turns, events }`；不存在返回 `404` |
| `POST /api/incidents/:id/takeover` | 值班员确认接手或转交 | `{ "operator": "张伟" }` | 仅允许 `diagnosed` / `awaiting_handover` / `taken_over`；成功 `200 { incident }`；其他状态返回 `409` |
| `POST /api/incidents/:id/followups` | 值班员追问补查 | `{ "operator": "张伟", "message": "请再查一下 nginx 日志有没有报错" }` | 仅允许 `taken_over` 且 `pending_close === 0`；成功 `202 { turn }`；未接手或已关单返回 `409` |
| `GET /api/knowledge` | 查询历史故障经验库 | `?q=&alertType=&hostRole=&limit=20` | `200 { items: KnowledgeRecord[] }` |
| `GET /api/events` | SSE 实时事件流 | 无 | `Content-Type: text/event-stream`，推送 `incident.created`、`incident.updated`、`turn.started`、`turn.completed`、`incident.closed` |
| `POST /api/sandbox/scenarios/:name/trigger` | 演练/验收快捷触发内置场景 | `{ "action": "fire" \| "resolve" \| "mutate_recover", "alertId"?: string }` | `202 { ok: true, scenario, alertId, ... }`（仅 `sandbox` 模式启用） |

任务、轮次、审计和知识记录沿用第 4 节的 snake_case 字段。数据库中以 JSON 文本保存的字段通过 API 原样返回，前端读取时解析一次。`tool_trace_json` 的元素含 `toolName`、`toolCallId`、`arguments`、`result` 和 `isError`。SSE 使用命名事件，`data` 是 JSON，包含 `incidentId`，轮次事件另带 `turnId` 和 `seq`。收到事件或重连后可重新请求列表和详情。演练的 `fire` 在省略 `alertId` 时生成新 ID，`resolve` 在省略时沿用该主机最近一条演练告警的 ID。

---

## 6. 可插拔执行器与多机仿真沙箱

### 6.1 `HostExecutor` 接口（`src/executor/types.ts`）
```ts
export interface DiskMountUsage {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
  usedPercent: number;
  inodeUsedPercent: number;
}

export interface PathUsageEntry {
  path: string;
  type: 'file' | 'dir';
  bytes: number;
  modifiedAt: string;
  note?: string;
}

export interface DeletedOpenFile {
  pid: number;
  processName: string;
  user: string;
  fd: string;
  path: string;
  bytes: number;
}

export interface LogTailResult {
  service: string;
  lines: string[];
}

export interface HostExecutor {
  readonly name: string;
  getDiskUsage(host: string): Promise<{ host: string; collectedAt: string; mounts: DiskMountUsage[] }>;
  listLargePaths(host: string, path: string, limit?: number): Promise<{ host: string; path: string; entries: PathUsageEntry[]; accessDenied?: boolean; errorMessage?: string }>;
  listDeletedOpenFiles(host: string): Promise<{ host: string; files: DeletedOpenFile[]; accessDenied?: boolean; errorMessage?: string }>;
  inspectServiceLogs(host: string, service: string, lines?: number): Promise<LogTailResult>;
}
```

### 6.2 内置多机仿真沙箱（`src/executor/sandbox.ts`，默认启用）
沙箱状态需支持持久化或内存重置（且 `cache-04` 支持通过 `mutate_recover` 或定时模拟短时自恢复）。必须内置以下 **5 台虚拟主机**：

| 主机名 | `hostRole` | 故障剧本 | 关键观测现象 | 预期诊断结果 |
| --- | --- | --- | --- | --- |
| `web-01` | `api-gateway` | 日志轮转失效导致磁盘打满 | `/var/log` 94%（100 GiB 中已用 94 GiB）；`/var/log/app/application.log` 占 82 GiB；`app-gateway` 日志可见 `logrotate skipped: permission error on state file`；无 deleted open files | `outcome = 'diagnosed'`，根因指向 `application.log` 与 logrotate 异常 |
| `worker-02` | `batch-worker` | 已删除大文件但进程未释放句柄 | `/data` 92%，但 `listLargePaths('/data')` 仅统计到 18 GiB；`listDeletedOpenFiles` 显示 PID `4182` (`export-worker`) 仍持有 `/data/tmp/export-20261204.csv (deleted)` 74 GiB | `outcome = 'diagnosed'`，明确指出 `df` 与 `du` 差异及 PID `4182` 句柄占用 |
| `db-03` | `postgres-replica` | 数据目录权限受限，证据不足 | `/var/lib/postgresql` 95%；`listLargePaths('/var/lib/postgresql')` 返回 `accessDenied: true, errorMessage: 'EACCES: read-only agent lacks permission on encrypted pgdata volume'`；`listDeletedOpenFiles` 无异常；`postgres` 日志仅显示 `checkpoint starting: wal` | `outcome = 'needs_handover'`，进入 `awaiting_handover`，写明已查项、权限受限缺口及建议值班员在宿主机确认 WAL/复制槽状态 |
| `cache-04` | `redis-cache` | 短时自恢复（临时 RDB/dump 突发后消失） | 初始状态 `/var/lib/redis` 93%，存在 `/var/lib/redis/temp-19283.rdb` 占 68 GiB；调用 `mutate_recover` 后该临时文件消失、`/var/lib/redis` 降至 25% | 告警初查时抓到 `temp-19283.rdb` 证据；随后 `mutate_recover` + `resolved` 到达，Agent 完成当前轮后自动总结（标记 `was_transient = true` 并保留瞬时现场证据）并关单 |
| `web-02` | `api-gateway` | 与 `web-01` 同角色的同类日志打满 | `/var/log` 91%；`/var/log/app/application.log` 占 78 GiB；`app-gateway` 日志有同类 logrotate 报错 | 在 `web-01` 关单入库后触发：Agent 检索到 `web-01` 历史经验，**同时**调用 `web-02` 的磁盘工具重新采证，报告明确区分「本次 `web-02` 实测证据」与「历史 `web-01` 参考」 |

### 6.3 只读 SSH 执行器骨架（`src/executor/ssh-readonly.ts`）
实现 `HostExecutor` 接口，仅使用 `execFile('ssh', [...])` 执行**硬编码白名单只读命令**（`df -PB1`, `du -x -B1 -d 2`, `lsof +L1`, `journalctl -u <validated_service> -n <N> --no-pager`），严格校验 `host` / `path` / `service` 字符集（禁止 shell 元字符），作为后续生产接入的扩展点。

---

## 7. Agent 工具定义与防幻觉护栏

### 7.1 工具列表（全部声明 `replay: 'safe'`）
1. `inspect_disk_usage({ host })` -> 调用 `executor.getDiskUsage(host)`
2. `inspect_large_paths({ host, path, limit? })` -> 调用 `executor.listLargePaths(host, path, limit)`
3. `inspect_deleted_open_files({ host })` -> 调用 `executor.listDeletedOpenFiles(host)`
4. `inspect_service_logs({ host, service, lines? })` -> 调用 `executor.inspectServiceLogs(host, service, lines)`
5. `search_past_incidents({ query, alertType?, hostRole?, limit? })` -> 查询 `knowledge_fts` + `knowledge_base` 返回 Top-K（默认 5）历史案例摘要。

### 7.2 结构化输出契约
每轮排查、追问和关单总结由模型通过 `record_assessment` 提交结构化评估，再输出中文报告。该工具将结果写入 Pi 工具转录，由协调器结算时读取，声明 `replay: 'safe'`。

```ts
export interface AssessmentPayload {
  outcome: 'diagnosed' | 'needs_handover';
  rootCauseCategory: string;           // 如 'log_growth' | 'deleted_open_file' | 'permission_blocked' | 'transient_dump' | 'unknown'
  rootCauseSummary: string;            // 一句话根因或当前判断
  currentEvidence: string[];           // 本次实测证据要点（必须来自本轮/本任务工具调用）
  historicalReferences: Array<{        // 参考的历史案例（可为空数组）
    incidentId: string;
    host: string;
    relevance: string;
  }>;
  missingEvidence: string[];           // 缺失证据或受限项（needs_handover 时必填）
  nextStepsForHuman: string[];         // 建议值班员排查或处置的下一步
  handoverReason?: string;             // needs_handover 时的简短待接手说明
  archive?: {                          // 关单总结使用
    wasTransient: boolean;
    tags: string[];
    resolutionNotes: string;
  };
}
```

### 7.3 服务端硬性护栏（防幻觉）
在协调器结算初查轮次（`kind = 'initial'`）时，从 Pi transcript 的 `ToolResultEntry` 中校验：
- **实测采证门槛**：若本任务从未成功调用过任何一台目标主机的现场采集工具（`inspect_disk_usage` / `inspect_large_paths` / `inspect_deleted_open_files` / `inspect_service_logs`），即使模型声称 `outcome = 'diagnosed'`，服务端也必须强制降级为 `awaiting_handover` 并在 `handover_reason` 注明「尚未采集到有效现场证据」。
- **历史参考隔离**：`search_past_incidents` 的返回结果中必须附带提醒字段 `note: "历史参考线索，禁止替代本次主机现场实测"`。

### 7.4 恢复总结轮次（`kind = 'close_summary'`）
当任务进入 `closing` 时，向同一 `ConversationId` 提交 `requestId = "close:" + incidentId` 的总结请求：
- 不再要求重新采证（此时平台已确认恢复），要求模型基于整个会话已收集的现场证据、人工追问记录与恢复时间，输出：
  1. 面向人的中文复盘总结（`final_summary`）；
  2. 写入 `knowledge_base` 的结构化字段（`root_cause_category`, `root_cause_summary`, `evidence_highlights`, `resolution_notes`, `was_transient`, `tags`）。
- 写入 `knowledge_base` + `knowledge_fts` 与将 `incidents.status` 置为 `closed` 必须在**同一个 SQLite 事务**内完成。

---

## 8. 轻量 Web 控制台（`src/web/index.html`）

由 `src/server.ts` 在 `GET /` 直接返回单页 HTML（内联 CSS/JS，无外部 CDN 强依赖），需包含以下核心功能：
1. **顶栏**：
   - 标题与运行状态（模型名、执行器模式、SSE 连接状态）。
   - 值班员姓名输入框（持久化到 `localStorage`，默认如 `值班员A`）。
   - 「演练场景触发」快捷下拉/按钮（一键触发 `web-01`、`worker-02`、`db-03`、`cache-04`、`web-02` 的 `fire` / `mutate_recover` / `resolve`）。
2. **左栏（告警任务列表）**：
   - 状态筛选（全部 / 排查中 / 待接手 / 已出报告 / 已接手 / 已关单）。
   - 卡片显示：主机名、告警标题、状态徽标（`待接手` 醒目橙/红色、`排查中` 动态呼吸灯、`已关单` 灰色）、接手人、触发时间。
   - 通过 `EventSource('/api/events')` 实时刷新，无需手动刷新页面。
3. **右栏（告警详情与协作区）**：
   - **操作头**：告警元信息、状态徽标、恢复时间提示；在 `diagnosed` / `awaiting_handover` 状态显示「确认接手」按钮，在 `taken_over` 状态显示「转交给当前值班员」按钮。
   - **结构化诊断卡片**：清晰分栏展示「诊断结论 / 待接手原因」、「本次实测证据」、「历史参考案例」、「缺失证据」与「建议人工步骤」。
   - **执行时间线与多轮追问**：按 `seq` 展示每轮（初查 / 追问 / 恢复总结）的提问、可折叠的工具调用记录、模型回复；底部追问输入框仅在 `taken_over` 且未进入 `closing`/`closed` 时可用，`closed` 后显示「告警已恢复并关单（只读）」。
4. **历史经验抽屉/页签**：调用 `GET /api/knowledge` 支持关键词搜索并查看已沉淀的跨主机历史故障记录。

---

## 9. 推荐目录结构与 npm 脚本

```text
.
├── package.json
├── tsconfig.json
├── .env.example
├── SPEC.md
├── src/
│   ├── server.ts              # HTTP 路由、SSE 广播、静态 HTML、启动与优雅关闭
│   ├── config.ts              # 环境变量加载与校验
│   ├── db/
│   │   ├── app-db.ts          # app.sqlite 初始化、事务封装、FTS5 检索
│   │   └── types.ts           # 领域实体与状态机类型
│   ├── ingestion/
│   │   └── adapters.ts        # Unified Webhook & Alertmanager v4 适配
│   ├── executor/
│   │   ├── types.ts           # HostExecutor 接口
│   │   ├── sandbox.ts         # 5 台虚拟主机仿真沙箱与状态变更
│   │   └── ssh-readonly.ts    # 只读 SSH 执行器白名单实现
│   ├── agent/
│   │   ├── runtime.ts         # Pi Durable Harness、模型与扩展注册
│   │   ├── tools.ts           # 5 个只读排查/检索工具 + record_assessment
│   │   ├── prompts.ts         # 系统提示词、初查/追问/关单 Prompt 构造
│   │   └── coordinator.ts     # 状态机引擎、串行队列、崩溃恢复、护栏与关单入库
│   └── web/
│       └── index.html         # 单页轻量 Web 控制台
└── scripts/
    ├── demo.ts                # CLI 触发模拟告警与恢复
    └── verify-mvp.ts          # 7 项自动化验收（含崩溃注入）
```

**`package.json` 必须包含的脚本**：
- `npm start`：`node --env-file-if-exists=.env src/server.ts`
- `npm run check`：`tsc --noEmit`
- `npm run demo`：`node --env-file-if-exists=.env scripts/demo.ts`
- `npm run verify:mvp`：`node --env-file-if-exists=.env scripts/verify-mvp.ts`

---

## 10. 自动化验收标准（Definition of Done）

编码 Agent 完成实现后，必须满足 `npm run check` 零错误，且 `npm run verify:mvp`（启动真实子进程，通过本地 Magpie 的 `codex/gpt-6-luna` 发起真实模型请求，使用隔离的 `.data/verify-mvp-*` 目录）全部通过以下 7 项断言。启用本地网关认证时可为验收设置 `ONCALL_VERIFY_AUTH_TOKEN`。

| # | 验收场景 | 必须通过的断言 |
| --- | --- | --- |
| 1 | **正常磁盘打满 + 去重**（`web-01`，使用 Alertmanager 或 Unified Webhook） | 首次 `firing` 返回 `202`；重复同 ID `firing` 返回 `200` 且 `duplicate: true`；最终状态为 `diagnosed`；工具轨迹包含真实 `inspect_disk_usage` / `inspect_large_paths`；评估报告指出 `application.log`；最后发送 `resolved` -> 状态进入 `closed` 且 `knowledge_base` 新增 1 条 `web-01` 记录。 |
| 2 | **证据不足转「待接手」+ 接手追问**（`db-03`） | 初查遇到 `EACCES` 后状态变为 `awaiting_handover` 且 `handover_reason` 非空；未接手时发 `POST /followups` 返回 `409`；`POST /takeover` 后状态变为 `taken_over`；随后发追问返回 `202` 并在同一 `conversation_id` 上完成第 2 轮回复。 |
| 3 | **短时自恢复 + 无人接手自动关单**（`cache-04`） | 初查抓到 `temp-19283.rdb`；触发 `mutate_recover` 并发送 `resolved`（全程无人接手）；任务自动完成总结进入 `closed`；`final_summary` 与 `knowledge_base` 保留瞬时临时文件证据且 `was_transient = 1`；关单后再发 `takeover` 或 `followups` 返回 `409`。 |
| 4 | **盘中收到 `resolved` 不中断当前轮**（`worker-02`） | 在任务仍在执行初查或追问期间发送 `resolved`；验证当前轮次正常 `done`（未丢失已采集的 PID `4182` deleted open file 证据），随后自动跑 `close_summary` 进入 `closed`。 |
| 5 | **跨机器历史经验复用 + 强制重新采证**（`web-02`，在场景 1 关单后执行） | `web-02` 初查的工具轨迹中同时出现 `search_past_incidents`（命中 `web-01` 记录）与针对 `web-02` 的现场采集工具（`inspect_disk_usage` / `inspect_large_paths`）；最终评估包含 `web-02` 实测数据和 `web-01` 历史参考。 |
| 6 | **进程强杀与崩溃重启恢复** | 使用 `ONCALL_HOLD_AT=submission-before-link` 在 Pi 接收输入但业务库尚未保存 `submission_id` 时强杀子进程（`SIGKILL`），再使用 `tool-before-commit` 在只读采集结果提交前强杀并重启。两次均沿用同一数据目录，最终保留原始会话、请求、提交与工具调用标识，只产生一条用户输入，报告完整落盘。 |
| 7 | **孤立/乱序 `resolved` 保护** | 对不存在的 `alertId` 发送 `resolved`，返回 `200 { ok: true, ignored: true }`，不创建空任务，审计表有记录。 |
