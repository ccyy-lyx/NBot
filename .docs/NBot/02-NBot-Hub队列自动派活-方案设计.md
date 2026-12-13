# NBot Hub 队列自动派活（B2-5）方案设计

> 对应需求：`.docs/NBot/01-NBot-Hub队列自动派活-需求说明.md`
> 对应切片计划：`.docs/NBot/03-NBot-Hub队列自动派活-实现切片计划.md`
> 日期：2026-12-12｜执行模式：`auto`

---

## 1. 现状盘点

### 1.1 已有资产

| 资产 | 位置 | 现状 |
| --- | --- | --- |
| 队列表 | `apps/server/drizzle/0025_code_send_queue.sql`、`0030_code_send_queue_ack.sql` | `queued / sending / sent / canceled`；`clientMsgId` 唯一；`worker_ack_at / run_id / attempts / last_attempt_at / last_error` |
| 入队接口 | `apps/server/src/routes/code.ts` `POST /send-queue` | 只写库，不派活；同 `clientMsgId` 幂等 |
| 直接发送接口 | `apps/server/src/routes/code.ts` `POST /messages` | 写消息、置 `running`、直接 `code.run_turn`；`deduplicated` 分支会尝试重派 `sending` 项 |
| Worker 回执 | `packages/worker/src/client.ts`、`apps/server/src/ws/workerHub.ts` `handleQueueAck` | 在 `sessionManager.ensure()` 之后回 `code.queue_ack`；Hub 置 `sent` 并广播 `code.queue.updated` |
| 轮次终态 | `apps/server/src/ws/workerHub.ts` `handleCodeStream` | 事务内置会话 `idle/failed/aborted`，**没有通知任何派活服务** |
| 前端队列 | `apps/web/src/hooks/useCodeSendQueue.ts`、`App.tsx` | 当前轮次结束后浏览器 flush 队首；`code.queue.updated` 目前**没有消费** |
| 队列 UI | `apps/web/src/components/CodeThread.tsx` | 排队条、删除、重试 |

### 1.2 缺口

1. 没有 Hub 侧自动推进；所有前端关闭即停。
2. `POST /messages` 的 `deduplicated` 分支可在 `sending` 状态下再次派发，存在双发窗口。
3. 没有 `sending` 租约、没有重启对账、没有重试上限。
4. Worker ack 偏晚；冷启动 `ensure()` 期间 Hub 无法区分「已收到」与「丢了」。
5. `code.queue.updated` 已广播但前端不消费，派发结果只能靠刷新或下一轮 flush。

## 2. 方案总览

新增 `apps/server/src/services/codeSendDispatcher.ts`，作为**唯一允许推进 `code_send_queue` 的组件**：

```
入队接口 ─┐
轮次终态 ─┼─> CodeSendDispatcher.dispatchNext(sessionId)
Worker 上线 ┘        │
                     ├─ 会话行锁 + 状态校验
                     ├─ 原子领取队首 (queued -> sending)
                     ├─ 写 code_messages（幂等）
                     ├─ 会话置 running
                     ├─ 提交事务
                     ├─ workerHub.sendToWorker('code.run_turn')
                     └─ 广播 code.queue.updated

定时器 ─> reconcileSweep()
           ├─ sending 超租约：查 run 快照 / 重试 / 取消
           └─ queued 且会话空闲：dispatchNext()
```

### 2.1 关键决策

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 派活归属 | Hub 服务，前端降为兜底 | 关闭浏览器仍可靠 |
| 领取方式 | 会话行锁 + `UPDATE ... WHERE status='queued' RETURNING` | 单会话串行，天然防双发 |
| 消息幂等 | `code_messages (code_session_id, client_msg_id)` 唯一 | 已有约束，复用 |
| 租约 | 90 秒，扫描周期 30 秒 | 覆盖 Worker 冷启动，又不至于长时间卡住 |
| 重试上限 | 3 次 | 超限取消并提示，避免无限循环 |
| 新状态 | 不新增 | 复用 `canceled`，不加迁移 |
| ack 时机 | Worker 收到派活立即 ack | 只表达「已接收」，不表达「已执行」 |
| 前端 flush | 保留 | 兼容旧 Web / 快速路径；服务端原子领取保证不双发 |

## 3. 详细设计

### 3.1 派活服务接口

```ts
export interface CodeSendDispatcherDeps {
  db: DbContext;
  workerHub: Pick<WorkerHub, 'isOnline' | 'sendToWorker' | 'getActiveNodeId'>;
  clientHub: Pick<ClientHub, 'broadcastToRole'>;
  logger: FastifyBaseLogger;
  leaseMs?: number;       // 默认 90_000
  maxAttempts?: number;   // 默认 3
  sweepIntervalMs?: number; // 默认 30_000
}

export class CodeSendDispatcher {
  /** 尝试派发某会话队首；同一会话串行，重复调用安全 */
  dispatchNext(sessionId: string): Promise<DispatchOutcome>;
  /** Hub 启动 / Worker 上线后补派所有空闲会话的队首 */
  dispatchAllIdle(limit?: number): Promise<number>;
  /** 租约与重启对账；定时器也会调用 */
  reconcileSweep(now?: Date): Promise<ReconcileResult>;
  start(): void;
  stop(): void;
}
```

`DispatchOutcome`：`dispatched | empty | busy | offline | blocked | failed`。

### 3.2 原子领取与派发顺序

每个会话一个串行 Promise 链（`Map<sessionId, Promise>`），防止同一进程内重入。数据库事务内：

1. `SELECT s.*, p.worker_node_id, p.abs_path ... FROM code_sessions s JOIN authorized_projects p ... WHERE s.id=$1 FOR UPDATE OF s`
2. 校验：
   - `archived_at IS NULL`
   - `status NOT IN ('running','waiting_approval')`
   - `active_run_id IS NULL`
   - `stop_requested_at` 为空或早于 15 秒
   - 无 `pending` 提问
   - Worker 在线且是当前安装
3. 原子领取：

```sql
UPDATE code_send_queue q
   SET status = 'sending',
       attempts = q.attempts + 1,
       last_attempt_at = NOW(),
       last_error = NULL,
       updated_at = NOW()
 WHERE q.id = (
   SELECT id FROM code_send_queue
    WHERE code_session_id = $1 AND status = 'queued'
    ORDER BY position ASC, created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
 )
   AND q.status = 'queued'
RETURNING *;
```

4. 写用户消息：

```sql
INSERT INTO code_messages
  (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments, client_msg_id)
VALUES ($1, 'owner', $2, $3, $4, $5::jsonb, $6)
ON CONFLICT (code_session_id, client_msg_id) DO NOTHING
RETURNING ...;
```

5. 会话置 `running`、更新 `active_workflow_skill`。
6. 提交事务后构造并发送 `code.run_turn`；发送成功不再改队列（等 ack）。
7. 发送抛错：队列回 `queued`，`last_error` 截断 1000 字；如 Worker 已离线则保持 `queued` 等重连，不把会话置 `interrupted_offline`（那是运行中断的语义）。

> 说明：派发消息与 `POST /messages` 使用同一套 `buildCodeRunTurnPayload`，避免两处字段漂移。MCP 策略、模型档位、交接摘要、附件元数据全部复用。

### 3.3 触发点

| 触发 | 位置 | 行为 |
| --- | --- | --- |
| 入队后 | `POST /send-queue` | 写库成功后 `void dispatcher.dispatchNext(id)`；会话运行中会返回 `busy`，无副作用 |
| 轮次终态 | `WorkerHub.handleCodeStream` 的 `done/error` | 落库并广播后调用 `hooks.onTurnTerminal?.(sessionId, kind)`，由 app 转给 dispatcher |
| Worker 上线 | `WorkerHub` hello 广播后 | `hooks.onWorkerOnline?.()`，由 app 转给 `dispatchAllIdle()` |
| 定时器 | `dispatcher.start()` | 每 30 秒 `reconcileSweep()` |
| Hub 重启 | `start()` 首次立即执行 | 扫描 `queued` 与超时 `sending` |

### 3.4 租约与重启对账

`sending` 超过 `leaseMs`：

1. 有 `run_id` → 置 `sent`（ack 已到但状态更新丢失的兜底）。
2. 无 `run_id`，但 `code_turn_runs` 存在 `started_at >= last_attempt_at` → 用该 `run_id` 置 `sent`。
3. 无运行快照：
   - `attempts < maxAttempts` → 置 `queued`，`last_error='Worker 未确认，自动重试'`，广播 `code.queue.updated`，随后 `dispatchNext`。
   - `attempts >= maxAttempts` → 置 `canceled`，`error='排队任务派发超时，已取消，请重发'`，广播，并插入系统消息。
4. 回队列/取消时，如果会话仍是 `running` 且 `active_run_id` 为空，同步恢复为 `idle`，避免下一次派发永远被判 `busy`。
5. `queued` 项：对每个空闲会话派发队首（每轮最多 20 个会话，避免启动风暴）。

> 说明：Worker ack 已提前到收到派活的第一时间；90 秒租约 + 运行快照判定，误重试概率很低。即使极端情况下重复派发，Worker 的 `clientMsgId` 队列去重与单活动轮次锁仍是第二道防线。

### 3.5 前端并发兼容

- `code.queue.updated` 事件载荷保持现有字段，并补充 `error`：

```ts
{ sessionId, itemId, clientMsgId, status: 'sending'|'sent'|'canceled', runId?, error? }
```

- `App.tsx` 的 owner WS 分支新增处理：
  - `sent` / `canceled`：从 `useCodeSendQueue` 本地队列移除该 `clientMsgId`。
  - `canceled` 且有 `error`：调用现有错误提示回调，显示取消原因。
  - `sending`：把本地项标记为发送中（不重复 flush）。
- `useCodeSendQueue` 增加 `applyServerStatus(sessionId, clientMsgId, status, error?)`。
- 前端 turn-end flush 保留；若服务端已领取，`POST /messages` 返回 `deduplicated`，前端只移除本地项。

### 3.6 `POST /messages` 的调整

- 事务开始时增加会话行锁：`SELECT id FROM code_sessions WHERE id=$1 FOR UPDATE`，与 dispatcher 的锁顺序一致，避免「双方都认为自己是派发者」。
- `deduplicated` 分支：
  - 查队列项；若 `status='queued'` → 调 `dispatcher.dispatchNext(id)`，返回 `deduplicated`。
  - 若 `status='sending'` → 直接返回 `deduplicated`，**不再**自行重派（租约服务负责）。
  - 若队列项不存在或已 `sent` → 维持现有行为（消息已存在，直接返回）。
- 正常（非 dedupe）分支保持现有直接派发逻辑，但把 `run_turn` 载荷构造抽到共享函数，减少重复。
- 这两个分支都不会破坏旧前端：旧前端仍能直接发送空闲会话。

### 3.7 Worker 回执提前

`packages/worker/src/client.ts` 的 `handleRunTurn`：

- 在 `sessionManager.ensure()` 之前生成 `runId` 并发送 `code.queue_ack`。
- 后续流程复用同一个 `runId`，不再二次生成。
- 语义仍是「Worker 已接受派活」，不代表 `agy`/provider 已开始执行。

### 3.8 错误处理与日志

- 派发失败：`logger.warn` 记录 `sessionId / queueItemId / attempts / error`，不记录消息正文。
- 对账取消：`logger.warn`，系统消息只写一次（以 `clientMsgId` 或固定前缀去重）。
- 所有网络发送失败都不抛出到 Worker WS 处理循环，避免影响其他事件。

## 4. 数据与契约

- **无数据库迁移**：复用 `code_send_queue` 现有列与状态。
- `code.queue.updated` 仅新增可选 `error` 字段，向后兼容。
- `CodeQueuedSendDto` 不变。
- 新增 WorkerHub hooks：`onTurnTerminal`、`onWorkerOnline`（可选，旧调用方不注册时无影响）。

## 5. 风险与取舍

| 风险 | 缓解 |
| --- | --- |
| 重复派发 | 会话行锁 + 原子领取 + 消息唯一键 + Worker 幂等/活动锁 |
| 冷启动 ack 超时 | ack 提前到 `ensure` 之前；租约 90 秒 |
| 重试导致用户消息重复 | 消息 `client_msg_id` 唯一，重试只复用原消息行 |
| Worker 离线时误置 `interrupted_offline` | 派发失败只回队列；运行中断语义仍由 WorkerHub 掉线处理 |
| 定时器泄漏 | `stop()` 清理 interval；app close 时调用 |
| PGlite 与 PostgreSQL 行为差异 | 使用标准 `FOR UPDATE` / `SKIP LOCKED`；PGlite 测试覆盖基本路径 |

## 6. 测试策略

- 服务级：`apps/server/tests/codeSendDispatcher.test.ts`
  - 空闲会话入队自动派发；
  - 运行中不派发，终态后派发；
  - 并发调用只派发一次；
  - 发送失败回队列；
  - 租约超时重试、超限取消并写系统消息；
  - 有运行快照判定 `sent`。
- 集成级：扩展现有 `codeSendQueueAck.test.ts`，验证真实 Worker + WS 的 ack 与自动推进。
- 前端：扩展 `codeAgentActivity.test.tsx` 或新增 hook 测试，验证 `code.queue.updated` 移除/提示。
- 全量回归 + typecheck + lint + build。

## 7. 原型

本批不新增页面，不新增 HTML 原型；沿用现有会话内排队条与列表徽标。若后续要做独立队列面板，再按 `wf-design` 补效果图。
