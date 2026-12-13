# NBot Code 子智能体 P1 方案设计

> 对应需求：`.docs/NBot/01-NBot-子智能体P1-需求说明.md`
> 对应切片计划：`.docs/NBot/03-NBot-子智能体P1-实现切片计划.md`
> 日期：2026-12-12｜执行模式：`auto`

---

## 1. 现状与边界

### 1.1 已有资产

| 资产 | 位置 | 现状 |
| --- | --- | --- |
| Code 会话 | `code_sessions` | 已有 `status`、`active_run_id`、`permission_mode`、`runtime_kind`、`external_session_ref`；无父子字段 |
| 事件 | `code_session_events` | 已有 `parent_id` / `run_id`，可做事件级血缘；已有 `subagent` 事件归一化 |
| 运行快照 | `code_turn_runs` | 每次 run 的 status/last_seq，可用于重启对账 |
| 派活 | `CodeSendDispatcher`、`code.run_turn` | 已有原子领取、租约、终态推进；B2-5 刚完成 |
| Worker | `SessionManager` | 按 `nbotSessionId` 隔离，每会话一个活动轮次；agy 有单活动锁 |
| 审批/提问 | `code_approvals`、`code_questions` | 已按 session 归属；可聚合到父会话 |
| Web | `CodeThread`、`CodeWorkspaceList` | 已有状态条、事件流、审批卡；无子任务面板 |

### 1.2 本批新增

- `waiting_subagent` 会话状态。
- `code_sessions` 父子字段 + `code_subagent_runs` 表。
- `SubagentOrchestrator` 服务。
- Hub 内置 MCP server（Streamable HTTP）与 `delegate_task` 工具。
- Worker MCP 配置透传（Codex app-server / ACP 优先）。
- Web 等待中状态、子任务面板、血缘与级联停止。

### 1.3 明确不做

- worktree 隔离、reviewer、团队编排、跨机。
- 子会话独立 composer / 多轮交互。
- 子任务费用预算。
- Provider-native subagent 的完整交互。

---

## 2. 关键决策

| 决策 | 选择 | 理由 / 代价 |
| --- | --- | --- |
| 等待状态 | 新增 `waiting_subagent` | 与 `waiting_approval` 命名一致；所有活动查询必须同步加入，漏一处就会误回收/误派发 |
| 触发方式 | Hub 内置 MCP `delegate_task` | 用户拍板；比 Web 手动按钮更贴近 T3；需要 Worker MCP 注入 |
| MCP 传输 | Hub Streamable HTTP JSON-RPC，路径 `/api/v1/code/mcp` | 不需要 Worker 启动本地进程；复用 Hub 鉴权与编排；不依赖 stdio |
| MCP 鉴权 | 每会话短时签名 token（HMAC + 过期） | 无数据库存储、重启可用；token 只出现在 Worker 内存与 MCP 请求头 |
| URL 解析 | Hub 下发相对路径，Worker 用 `hubWsUrl` 推导 HTTP base | 避免 Hub 不知道自己公网地址；测试/生产一致 |
| 子会话存储 | 复用 `code_sessions` + 父字段 | 复用消息、事件、审批、停止；不建第二套会话表 |
| 子任务状态 | `code_subagent_runs` 独立表 | 记录 awaited、结果、错误、幂等键与父子 run；会话状态只是聚合结果 |
| 可写串行 | 同一父会话同时 1 个可写子任务；只读 3 并行 | 用户拍板；不做 worktree 时的降冲突方案 |
| 父唤醒 | 所有 awaited 子任务终态后自动 `code.run_turn` | 用户拍板；用系统汇总消息 + 幂等 clientMsgId |
| 子会话展示 | 主列表排除 `parent_session_id IS NOT NULL` | 用户拍板；父会话内面板/血缘进入 |
| 权限 | 子权限 ≤ 父权限；默认继承 | 不允许子任务提权；审批仍走子会话 |

---

## 3. 数据模型

### 3.1 `code_sessions` 新增列（迁移 `0040_code_subagents.sql`）

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS parent_session_id UUID REFERENCES code_sessions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS root_session_id UUID REFERENCES code_sessions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS relationship_to_parent VARCHAR(16)
    CHECK (relationship_to_parent IN ('subagent', 'fork')),
  ADD COLUMN IF NOT EXISTS delegated_from JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_code_sessions_parent
  ON code_sessions(parent_session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_code_sessions_root
  ON code_sessions(root_session_id, created_at);
```

- 根会话：`parent_session_id = NULL`，`root_session_id = id`，`depth = 0`。
- 子会话：`parent_session_id = 父`，`root_session_id = 父.root_session_id`，`depth = 父.depth + 1`。
- 历史会话迁移后 `root_session_id` 为空；查询按 `COALESCE(root_session_id, id)` 兼容。

### 3.2 `code_subagent_runs`

```sql
CREATE TABLE IF NOT EXISTS code_subagent_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  child_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  parent_run_id     VARCHAR(128),
  child_run_id      VARCHAR(128),
  title             VARCHAR(120) NOT NULL,
  prompt            TEXT NOT NULL,
  status            VARCHAR(24) NOT NULL DEFAULT 'queued',
  permission_mode   VARCHAR(16) NOT NULL DEFAULT 'readonly',
  writable          BOOLEAN NOT NULL DEFAULT FALSE,
  awaited           BOOLEAN NOT NULL DEFAULT TRUE,
  delegated_from    JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary    TEXT,
  error_reason      TEXT,
  idempotency_key   VARCHAR(128) NOT NULL UNIQUE,
  started_at        TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT code_subagent_runs_status_check CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'waiting_question',
               'done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
  )
);

CREATE INDEX IF NOT EXISTS idx_code_subagent_runs_parent
  ON code_subagent_runs(parent_session_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_code_subagent_runs_child
  ON code_subagent_runs(child_session_id, created_at);
```

### 3.3 状态映射

| 子会话 `code_sessions.status` | 子任务 `code_subagent_runs.status` | UI |
| --- | --- | --- |
| `idle` + child run active | `running` | 运行中 |
| `waiting_approval` | `waiting_approval` | 等待审批 |
| `waiting_question` | `waiting_question` | 等待回答 |
| `idle` + child run done | `done` | 完成 |
| `failed` | `failed` | 失败 |
| `aborted` | `canceled` | 已取消 |
| `interrupted_offline` | `interrupted_offline` | 已中断 |
| 超时 | `timeout` | 超时 |

> `waiting_question` 不是 `CodeSessionStatus` 的现有枚举；`code_turn_runs` 里有该状态。子任务表允许它，父会话状态仍用 `waiting_subagent`；UI 从子任务表读取。

---

## 4. 服务设计

### 4.1 `SubagentOrchestrator`

位置：`apps/server/src/services/subagentOrchestrator.ts`

```ts
export class SubagentOrchestrator {
  createDelegatedTask(input: {
    parentSessionId: string;
    parentClientMsgId?: string;
    prompt: string;
    title?: string;
    permissionMode?: CodePermissionMode;
    modelId?: string;
    reasoningEffort?: string;
    idempotencyKey: string;
    delegatedFrom?: Record<string, unknown>;
  }): Promise<{ run: CodeSubagentRunDto; childSessionId: string }>;

  onParentTurnTerminal(sessionId: string, kind: 'done' | 'error'): Promise<void>;
  onChildTurnTerminal(sessionId: string, kind: 'done' | 'error'): Promise<void>;
  onWorkerOffline(nodeId: string | null): Promise<void>;
  cancelChildren(parentSessionId: string): Promise<number>;
  reconcile(): Promise<void>;
  listSubagents(parentSessionId: string): Promise<CodeSubagentRunDto[]>;
}
```

内部方法：
- `createChildSession(tx, parent, input)`：复制项目、agent、runtime、模型、权限、工作流模式、`web_search_mode`、`capability_snapshot`；写父子字段；写子任务行。
- `dispatchReadyChildren(parentSessionId)`：按 FIFO 领取 `queued` 子任务；只读最多 3 个并行，可写最多 1 个；可写子任务只在父会话不是 `running` 时启动；用 `code.run_turn` 派发。
- `settleChild(runId, status, summary, error)`：更新子任务与子会话；调用 `maybeWakeParent`。
- `maybeWakeParent(parentSessionId)`：所有 `awaited` 子任务终态后，写系统汇总消息，插入 `code_messages`，用 `clientMsgId='subagent-wake:<batch>'` 幂等派发父会话 `code.run_turn`。
- `cancelChildren(parentSessionId)`：对未终态子会话发送 `code.abort_session`，写 `canceled`，清空父等待。

### 4.2 创建与派发顺序

1. MCP `delegate_task` 调用 `createDelegatedTask`。
2. 事务内：
   - 锁定父会话（`FOR UPDATE`），校验 `status='running'`、`depth < 2`、总子任务 < 10、并行/可写上限。
   - 幂等键命中 → 返回已有子任务。
   - 创建子会话（`status='idle'`，`parent_session_id` 等）。
   - 创建 `code_subagent_runs`（`status='queued'`）。
   - 写父会话系统消息「已派生子任务《title》」。
3. 事务后调用 `dispatchReadyChildren(parentId)`：
   - 只读子任务可立即派发（最多 3 个）。
   - 可写子任务等父会话终态；父会话终态后由 `onParentTurnTerminal` 调用。
4. 派发子任务：
   - 子任务置 `running`，子会话置 `running`。
   - 写子会话首条 owner 消息（`client_msg_id='subagent:<runId>'`，幂等）。
   - 用 `buildCodeRunTurnPayload(childSession, { prompt, clientMsgId, mcpServers })` 发送 `code.run_turn`。
   - 失败：子任务回 `queued`，记录 `error_reason`；若父会话已等待，写入失败汇总并唤醒。

### 4.3 父会话终态

`WorkerHub.handleCodeStream` 的 `onTurnTerminal` 先调 `subagentOrchestrator.onParentTurnTerminal`，再调 `codeSendDispatcher.dispatchNext`：

- `done`：
  - 有未终态 awaited 子任务 → 父会话 `waiting_subagent`；派发可写子任务；不唤醒。
  - 无未终态 awaited 子任务且存在子任务 → 直接 `maybeWakeParent`（子任务在父会话结束前已全部完成）。
  - 无子任务 → 保持 `idle`。
- `error` / `aborted`：
  - 取消全部未终态子任务；父会话保持 `failed` / `aborted`。
- 父会话 `waiting_subagent` 时，`CodeSendDispatcher` 必须视为 busy，不得派发普通排队消息。

### 4.4 子会话终态

`onChildTurnTerminal`：
- 更新 `code_subagent_runs` 状态、`child_run_id`、`result_summary`、`error_reason`、`ended_at`。
- 子任务 `done` 摘要取最后一条 agent 正文/终态文本；失败取 `code.stream` error 内容。
- 子任务终态写父会话系统消息。
- 若还有 `queued` 子任务且满足并行/写串行条件，先派发下一个；否则 `maybeWakeParent`。

### 4.5 级联停止

- 停父会话（`POST /abort`）：在现有逻辑中加 `await orchestrator.cancelChildren(id)`，再发父 `code.abort_session`。
- 停子会话：现有 `/abort` 直接生效；orchestrator 在子终态时结算。
- 父会话归档/删除：`waiting_subagent` 视为活动状态，先要求停止，禁止直接归档/删除。

### 4.6 Worker 掉线

- `WorkerHub` 掉线清理把 `waiting_subagent` 加入中断集合。
- `onWorkerOffline` 钩子调用 `orchestrator.onWorkerOffline`：
  - 所有非终态子任务置 `interrupted_offline`，子会话置 `interrupted_offline`。
  - 写父会话系统消息；若父会话 `waiting_subagent`，置 `failed` 并写失败汇总，不自动重试。

### 4.7 重启对账

`orchestrator.reconcile()` 在 app 启动后执行：
- `queued` 子任务：父会话空闲且满足条件 → 派发；父会话不在等待/运行 → 置 `canceled`。
- `running` 子任务：查 `code_turn_runs` / 子会话 `active_run_id`；有快照继续等；无快照且 `updated_at` 超过 2 分钟 → `interrupted_offline`，结算并唤醒父会话。
- `waiting_subagent` 父会话：若有未终态子任务但 Worker 离线 → 保持等待；Worker 上线后由 `onWorkerOnline` 调 `reconcile`。
- 幂等：所有结算按 `idempotency_key` / `child_session_id` 去重。

---

## 5. MCP `delegate_task` 设计

### 5.1 端点

`POST /api/v1/code/mcp`（不需要 owner cookie；使用 Bearer token）：

- `initialize` → `protocolVersion: '2024-11-05'`、`capabilities.tools`、`serverInfo { name:'nbot-code', version:'1.0.0' }`。
- `notifications/initialized` → 204。
- `tools/list` → 单个工具 `delegate_task`。
- `tools/call` → 调 `SubagentOrchestrator.createDelegatedTask`，返回文本 JSON：
  ```json
  { "childSessionId": "...", "runId": "...", "status": "queued" }
  ```
- 错误：JSON-RPC error，`code` 用现有 `ErrorCode` 字符串，`message` 用人话。

### 5.2 Token

- 格式：`base64url(JSON({ sid, cid, exp })).HMAC-SHA256(masterKey)`。
- 有效期 2 小时；每次 `code.run_turn` 生成新 token。
- 校验：签名、过期、`sid` 存在且未归档；不接受其他会话 token。
- 不落库、不写日志；Worker 只放在 `mcpServers` 配置里，不回传 Web。

### 5.3 MCP 配置下发

Hub 在 `buildCodeRunTurnPayload` 中增加：

```json
{
  "mcpServers": [
    {
      "name": "nbot-code",
      "transport": "http",
      "url": "/api/v1/code/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  ]
}
```

Worker `handleRunTurn` 透传到 `SessionOptions.mcpServers`；各 runtime：

| runtime | 支持 | 处理 |
| --- | --- | --- |
| `codex-app-server` | 是 | `mcpServers` 原样传入 `thread/start`；相对 URL 用 Hub base 补全 |
| `acp` / `acpRuntime` | 是 | `session/new` 的 `mcpServers` 传入；相对 URL 补全 |
| `opencode-server` | 待验证 | 不支持时返回工具不可用提示，不影响父任务 |
| `cursor-sdk` / `dsh-sdk` / `workbuddy` | 待验证 | 同上 |

Worker 侧新增 `resolveMcpServers`：把 `url` 以 `/` 开头的配置补成 `${hubHttpBase}${url}`；`hubHttpBase` 从 `hubWsUrl` 推导（`ws://`→`http://`，`wss://`→`https://`，去掉 `/ws/worker`）。

> **降级**：运行时不支持 MCP 时，`delegate_task` 工具不可见；父会话仍可正常使用，只是不能自动派子任务。UI 在子任务面板显示「当前助手不支持子任务」。

> **白名单例外**：`nbot-code` 是 NBot 内部工具，不受工作区 MCP allowlist 禁用；Codex 运行时在应用策略前显式保留 `enabled=true`。

### 5.4 工具参数

```json
{
  "type": "object",
  "properties": {
    "prompt": { "type": "string", "description": "要子智能体完成的任务" },
    "title": { "type": "string", "description": "子任务标题，缺省取 prompt 前 40 字" },
    "permissionMode": { "type": "string", "enum": ["readonly", "approval", "full"] },
    "modelId": { "type": "string" },
    "reasoningEffort": { "type": "string" }
  },
  "required": ["prompt"]
}
```

权限：`requested ≤ parent`；父 `readonly` 只能派 `readonly`；`full` 子任务在父 `approval` 下降为 `approval`。

---

## 6. 接口与事件

### 6.1 REST

- `GET /api/v1/code/sessions/:id/subagents` → `{ items: CodeSubagentRunDto[] }`。
- `GET /api/v1/code/sessions/:id/lineage` → 父/子/孙树。
- `POST /api/v1/code/sessions/:id/subagents/:childId/stop` → 复用 abort，返回 `{ stopped: true }`。
- `GET /api/v1/code/sessions` 默认排除 `parent_session_id IS NOT NULL`；`includeSubagents=1` 时包含。
- `GET /api/v1/code/sessions/:id/state` 返回子任务摘要（`subagentCount`、`awaitingCount`）。

### 6.2 WebSocket

- `code.subagent.updated`：`{ parentSessionId, run: CodeSubagentRunDto }`，派发/终态/审批变化时广播给 owner。
- `code.subagent.completed`：`{ parentSessionId, childSessionId, status, summary }`。
- 复用 `code.stream` 展示子会话时间线；父会话只显示汇总消息。
- 子任务审批：继续用 `code.approval.requested`，载荷带 `parentSessionId`，前端在父会话聚合提示。

### 6.3 共享类型

- `CodeSessionStatusSchema` 增加 `'waiting_subagent'`。
- `CodeSessionDto` 增加 `parentSessionId?`、`rootSessionId?`、`relationshipToParent?`、`depth?`、`subagentCount?`、`awaitingSubagentCount?`。
- 新增 `CodeSubagentRunDto`、`CodeSubagentStatus`、`CodeSubagentLineageDto`。
- `CodeSessionStateDto.session.status` 自动包含新状态。

---

## 7. Web 设计

### 7.1 等待中

- `CodeWorkspaceList`：`waiting_subagent` 用橙色「等待中」徽标。
- `CodeThread` 顶部：`等待子任务 N 个` + `停止全部`。
- 输入区：等待中仍可编辑草稿，但发送按钮提示「子任务完成后自动继续」；或允许发送并进入排队（由 B2-5 队列处理）。P1 建议允许排队，不阻塞用户。

### 7.2 子任务面板

新增 `apps/web/src/components/CodeSubagentPanel.tsx`：
- 位于父会话线程顶部或右侧 tab。
- 卡片：标题、助手/模型、状态、耗时、结果摘要、错误原因、停止按钮、进入子会话。
- 状态色：运行中蓝、等待审批橙、完成绿、失败红、取消灰。
- 父会话 `waiting_subagent` 时显示「等待中」并禁用「停止全部」重复点击。

### 7.3 血缘

- 父会话 breadcrumb：「父会话 / 子任务《标题》」。
- 子会话页顶部显示返回父会话；左侧主列表不显示子会话。
- 血缘面板用树形列表，支持 2 层。

### 7.4 事件刷新

- 收到 `code.subagent.updated` → 更新 `codeSubagentsByParent[parentSessionId]`。
- 收到 `code.subagent.completed` → 刷新父会话消息/状态。
- 刷新页面 → `GET /subagents` + `GET /state` 恢复。

---

## 8. 安全与风险

| 风险 | 缓解 |
| --- | --- |
| 子任务提权 | 子权限 ≤ 父权限；服务端强制，不能只靠 UI |
| 父子同时写 | 可写子任务等父轮次结束；同父可写串行；派发提示「不要同时改同一文件」 |
| MCP token 泄露 | 短时签名、仅 Worker 内存、不回传 Web、日志脱敏 |
| 子任务无限递归 | `depth < 2`、总子任务 10、并行 3 |
| 父会话永久等待 | 子任务超时 30 分钟、Worker 掉线结算、重启对账 |
| 重复执行 | 子任务幂等键、子会话首条消息 `client_msg_id` 唯一、父唤醒 `clientMsgId` 幂等 |
| 子任务完成误报根完成 | 完成通知只看根 run；子任务只写父系统消息 |
| 不支持 MCP 的助手 | 工具不可见 + UI 提示；不影响普通 Code 会话 |

---

## 9. 测试策略

- `apps/server/tests/subagentOrchestrator.test.ts`：
  - 创建子会话/子任务、继承权限、幂等键；
  - 只读 3 并行、可写 1 串行；
  - 父终态等待、子终态回灌、全部完成后唤醒；
  - 级联停止、失败/超时/掉线结算；
  - 重启对账。
- `apps/server/tests/codeSubagentMcp.test.ts`：
  - token 校验、initialize/tools/list/tools/call；
  - 越权/超限/非运行父会话拒绝；
  - 幂等重复调用返回同一子任务。
- `apps/server/tests/codeSubagentRoutes.test.ts`：
  - 主列表排除子会话；`includeSubagents=1` 包含；
  - subagents/lineage 接口；
  - 停父级联停子。
- `apps/web/tests/codeSubagentPanel.test.tsx`：
  - 等待中徽标、子任务卡片、状态色、停止、进入子会话。
- 全量回归 + typecheck + lint + build。

---

## 10. 原型

不新增独立页面；子任务面板沿用 Code 线程卡片风格。若需要视觉稿，按 `wf-design` 在 `.docs/NBot/原型/` 补 HTML，严禁拷入 `apps/`。
