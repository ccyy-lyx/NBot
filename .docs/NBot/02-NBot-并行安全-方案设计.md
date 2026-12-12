# NBot 并行安全（agy 单活动轮次）方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01` 需求说明：`.docs/NBot/01-NBot-并行安全-需求说明.md`。
> 前半部分用大白话说明怎么实现；后半部分供开发与审查对齐。若前后两截冲突，以前半截人话内容为准并停机确认。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：Worker 在本地维护一把「`agy` 当前活动轮次」的锁和一个等待队列；新任务来了先看锁，锁空闲就直接跑，锁被别的会话占着就排队；当前轮次结束后自动把队首放进来跑。Worker 把「谁在跑、谁在排队」上报给 Hub，Hub 再广播到 Code 界面，所以每个会话都能看到真实状态。
- **与既有系统的关系**：只改 Worker 的 `agy` 调度和 Hub 的状态广播；不改 `agy` 自身、不改 Code 的审批/权限、不改其他 Agent 的并行行为、不改消息落库与终态规则。
- **本期范围与非目标**：完整范围见 `01` 第 2 节。本期不做多 `agy` 并行、不做跨机器队列、不把队列持久化到 Hub（B2-5 再做）。

### 2. 技术路线与选型决定

> 技术栈与架构沿用 `.agents/rules/项目基线.md`，无新增框架选型。

| 决策主题 | 候选方案对比 | 最终选定与理由 |
| --- | --- | --- |
| 并发控制位置 | A. Worker 本地锁；B. Hub 全局锁；C. `agy` 自己处理 | 选 A：冲突发生在同一台机器的登录与数据目录，Worker 最贴近事实 |
| 第二个会话 | A. FIFO 队列；B. 继续硬拒绝；C. 自动取消前一个 | 选 A：保留安全性的同时改善体验；C 会误杀正在工作的任务 |
| 队列存储 | A. Worker 内存；B. Hub 数据库；C. 两者都做 | 选 A：B2-5 会做 Hub 持久队列；本期避免重复建设 |
| 状态可见性 | A. Worker 上报 + Hub 广播；B. 前端轮询会话状态；C. 只写日志 | 选 A：实时、无需轮询、能显示标题与排队位置 |
| 卡死处理 | A. 心跳标记未知 + 手动停止；B. 超时自动杀 | 选 A：`agy` 任务可能很长，自动杀风险高 |
| 停止语义 | A. 只停目标会话；B. 停止所有 `agy` | 选 A：用户意图通常是停一个；误停其他会话不可接受 |

### 3. 界面原型 / 使用效果演示

> 本批复用现有 Code 会话列表与会话内状态条，不新增独立 HTML 原型。若后续要改版状态条视觉，再补效果图。

- **会话列表徽标**：正在运行的 `agy` 会话显示绿色「运行中」；其他 `agy` 会话显示「等待中」或「其他会话运行中」。
- **会话内状态条**：`running` 显示运行时长与停止按钮；`queued` 显示「排队第 N 位」与停止；`active_elsewhere` 显示「会话《标题》正在运行」+ 跳转；`stale` 显示「运行状态未知，可停止后重试」。
- **发送按钮**：`queued` 与 `active_elsewhere` 仍可发送（入队）；`stale` 可发送但提示先停止；`offline` 置灰。

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| Code 会话列表 | `agy` 会话的运行/等待徽标 | 无活动时不显示徽标；掉线显示中断 | 无 |
| Code 会话内 | 状态条、排队位置、停止、跳转 | 队列满/过期/未知均有文案 | 无 |
| 停止确认 | 停止当前或排队项 | 停止排队项只移除自己；停止运行项会中断当前任务 | 无 |

```mermaid
sequenceDiagram
    participant U as 用户
    participant H as Hub
    participant W as Worker
    participant A as agy
    U->>H: 在 B 会话发送
    H->>W: code.run_turn(B)
    W->>W: agy 锁被 A 占用
    W-->>H: code.stream status AGENT_QUEUED(pos=1)
    H-->>U: B 显示排队第 1 位
    A-->>W: A 轮次结束
    W->>W: 释放 A 锁，取出队首 B
    W-->>H: agent.activity(B, running)
    H-->>U: B 自动开始
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - 队列在 Worker 内存中，Worker 重启会丢失；丢失时明确提示「排队已失效，请重发」，不假装还在。
  - Hub 重启后内存状态丢失；Worker 重连时上报快照，Hub 以快照为准，避免长期显示错误状态。
  - 心跳只能证明 Worker 事件循环还在；如果 `agy` 子进程卡死但 Worker 还活着，界面只能显示「运行中」，需要主人手动停止。本期不自动杀。
  - 队列只针对 `agy`；其他 Agent 仍可同目录多会话并行，这是有意保留的效率。
- **待确认事项总表**：

| 编号 | 状态（`阻断开工` / `获批按默认推进`） | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | `获批按默认推进` | 队列最大长度 | 5 条 | Worker 队列、S3 |
| Q-02 | `获批按默认推进` | 排队过期时间 | 10 分钟 | Worker 队列、S3 |
| Q-03 | `获批按默认推进` | 心跳超时处理 | 标记未知、手动停止、不自动杀 | Hub 状态机、S2/S4 |
| Q-04 | `获批按默认推进` | 队列是否持久化 | 本期不持久化 | Worker/Hub 契约 |
| Q-05 | `获批按默认推进` | 是否自动开始下一个 | 自动开始 | Worker 队列推进 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。

### 5. 核心指标计算口径总表

> 本功能不涉及统计报表。排队位置从 1 开始；运行时长按 `startedAt` 到当前时间计算；心跳超时按 `now - lastHeartbeatAt > 45s` 判断；缺失时间不伪造 0。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**不新增数据库表。** 本批是单 Worker 内存状态；Hub 重启后由 Worker 快照恢复。B2-5 若做 Hub 持久队列，再新增表。

**Worker 内存结构**

```ts
interface AgentTurnLock {
  agentId: string;
  sessionId: string;
  turnId: string;
  startedAt: number;
  lastHeartbeatAt: number;
}

interface QueuedAgentTurn {
  queueId: string;
  agentId: string;
  sessionId: string;
  turnId: string;
  payload: Record<string, unknown>;
  clientMsgId: string | null;
  enqueuedAt: number;
}

interface AgentSchedulerState {
  locks: Map<string, AgentTurnLock>;          // agentId -> lock
  queues: Map<string, QueuedAgentTurn[]>;     // agentId -> FIFO
  heartbeatTimer: NodeJS.Timeout | null;
}
```

**Hub 内存结构**

```ts
interface AgentActivityState {
  agentId: string;
  sessionId: string;
  sessionTitle: string | null;
  state: 'running' | 'idle' | 'stale';
  position: number | null;
  queueLength: number;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  updatedAt: string;
}

/** 前端排队态：来自 code.stream status，不进入 Hub 活动锁 */
interface CodeAgentQueueState {
  position: number | null;
  queueLength: number;
  full?: boolean;
}
```

`Map<agentId, AgentActivityState>`（当前 WorkerHub 单机连接）；Worker 断开时清空并广播 `idle`。排队态由 `code.stream` 状态事件维护，不占用活动锁。

#### 6.2 接口 / 命令 / 模块契约

**Worker → Hub 事件 `agent.activity`**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `agentId` | string | 当前固定 `agy` |
| `sessionId` | string | 活动或排队会话 |
| `state` | `running` / `idle` | 活动锁状态（本期） |
| `position` | number \| null | 排队位置，从 1 开始（预留） |
| `queueLength` | number | 当前队列长度（预留） |
| `startedAt` | string \| null | 开始时间 |
| `at` | string | 上报时间 |

**Worker → Hub 事件 `code.stream`（会话内状态）**

沿用现有 `kind: 'status'`，`payload.code` 取值：

- `AGENT_QUEUED`：已入队，附 `position`、`queueLength`；
- `AGENT_STARTED`：从队列开始执行；
- `AGENT_QUEUE_CANCELLED`：排队被停止；
- `AGENT_QUEUE_EXPIRED`：排队过期；
- `AGENT_QUEUE_FULL`：队列已满；
- 心跳超时由 Hub 的 `code.agent_activity` `state='stale'` 表达，不新增 `code.stream` 状态。

**Hub → 客户端事件 `code.agent_activity`**

载荷：`AgentActivityState` + `sessionTitle`。仅向 `role='owner'` 广播；不向家人暴露。

> 本期 `agent.activity` 只承载「活动锁」的 `running` / `idle`；多个排队会话不写 Hub 活动锁，排队位置改由 `code.stream` 的 `AGENT_QUEUED` / `AGENT_STARTED` / `AGENT_QUEUE_CANCELLED` / `AGENT_QUEUE_EXPIRED` 状态事件表达，避免一个 Agent 只能保存一个活动对象。

**HTTP 初始快照 `GET /api/v1/code/agent-activity`**

- 权限：主人。
- 出参：`{ items: AgentActivityState[] }`；前端首次加载或 WS 重连后拉取，避免只依赖事件。
- 不落库；读 Hub 内存。

**停止链路**

沿用 `POST /api/v1/code/sessions/:id/abort`：

1. 校验会话归属与安装归属（既有逻辑）。
2. 更新会话状态为 `aborted`，联动审批。
3. 向 Worker 发送 `code.abort_session { sessionId }`。
4. Worker：
   - 若队列中有该会话，移除并推送 `AGENT_QUEUE_CANCELLED`；
   - 若活动锁属于该会话，`AbortController.abort()`；
   - 释放锁时校验 `turnId`，不误清新轮次；
   - `pumpQueue(agentId)` 推进下一个。

**Worker 内部函数契约**

| 函数 | 输入 | 输出/副作用 |
| --- | --- | --- |
| `acquireAgentLock(agentId, sessionId, turnId)` | 上三者 | 成功返回 true 并记录；已被占用返回 false |
| `releaseAgentLock(agentId, turnId)` | agentId、turnId | 只有当前锁的 `turnId` 匹配才删除；返回是否释放 |
| `enqueueAgentTurn(item)` | 队列项 | 去重、上限、TTL 校验；返回 `{ ok, position }` 或错误码 |
| `cancelQueuedTurn(sessionId)` | sessionId | 移除该会话排队项；返回被移除项 |
| `pumpAgentQueue(agentId)` | agentId | 取队首、过期清理、启动执行；递归推进直到空 |
| `startAgentHeartbeat()` | — | 每 15 秒上报活动锁；无锁时不报 |
| `reportAgentActivity()` | — | 上报 `agent.activity` 的 running/idle 活动锁；Hub 更新内存并广播 |

**改造点**

- `packages/worker/src/runtime/agentConcurrency.ts`：
  - 保留 `SINGLE_ACTIVE_TURN_AGENTS`；
  - 用 `AgentTurnLock` 替换 `Map<string,string>`；
  - 新增纯函数队列模块 `agentTurnQueue.ts`，便于单测。
- `packages/worker/src/client.ts`：
  - `handleRunTurn` 拆成 `enqueueOrRunTurn` + `executeAgentTurn`；
  - `finally` 改为 `releaseAgentLock(agentId, turnId)`；
  - `code.abort_session` 分支增加 `cancelQueuedTurn`；
  - 连接建立后上报快照；断开时清本地状态由既有 `abortAllActiveTurns` 处理。
- `packages/shared/src/code.ts`：
  - 新增 `CodeAgentActivityDto`、`CodeAgentActivityState`；
  - 新增 WS 事件类型常量（与现有 `code.stream` 并列）。
- `apps/server/src/ws/workerHub.ts`：
  - 处理 `agent.activity`，维护内存状态；
  - Worker 断线时清状态并广播；
  - 新增 `sendAgentActivitySnapshot()`。
- `apps/server/src/routes/code.ts`：
  - 新增 `GET /api/v1/code/agent-activity`；
  - 既有 abort 路由不需要改协议，只确认 Worker 侧队列移除。
- `apps/web/src/App.tsx`、`CodeThread.tsx`、`CodeWorkspaceList.tsx`：
  - 合并 `code.agent_activity`；
  - 列表徽标、会话状态条、跳转、停止。

#### 6.3 代码落点与模块边界

| 角色 | 路径 | 职责 |
| --- | --- | --- |
| Worker 纯函数 | `packages/worker/src/runtime/agentConcurrency.ts` | 锁获取/释放、归属校验 |
| Worker 队列 | `packages/worker/src/runtime/agentTurnQueue.ts` | FIFO、去重、上限、TTL |
| Worker 接入 | `packages/worker/src/client.ts` | 入队/执行/心跳/停止/快照 |
| 共享契约 | `packages/shared/src/code.ts` | 活动状态 DTO、事件常量 |
| Hub | `apps/server/src/ws/workerHub.ts` | 状态聚合、广播、断线清理 |
| Hub 路由 | `apps/server/src/routes/code.ts` | 快照接口、既有 abort 路由 |
| 前端 | `apps/web/src/App.tsx`、`CodeThread.tsx`、`CodeWorkspaceList.tsx` | 状态条、徽标、跳转、停止 |
| 测试 | `packages/worker/tests/agentConcurrency.test.ts`、`agentTurnQueue.test.ts`、`clientAgentQueue.test.ts`、`apps/server/tests/codeAgentActivity.test.ts`、`apps/web/tests/codeAgentActivity.test.tsx` | 见第 7 节 |

**边界**：不改 `agy` 适配器、不改 Code 审批门禁、不改消息终态、不改 Hub 的 `code_send_queue`（B2-5）；本批只加 `agy` 的 Worker 调度与状态展示。

### 7. 可靠性、测试接缝与交付自检

- **并发与原子性**：锁的获取/释放在同一事件循环内同步完成；释放必须校验 `turnId`，避免旧轮次收尾误清新轮次。
- **幂等**：`sessionId + clientMsgId` 去重；重复入队不重复执行；停止不存在的排队项返回幂等结果。
- **背压**：队列上限 5；满时明确拒绝，不无限堆积；过期任务主动清理。
- **心跳**：15 秒上报；45 秒无心跳标记 `stale`；不自动杀；Worker 断线清状态。
- **恢复**：Worker 重连上报快照；Hub 重启后前端通过 `GET /api/v1/code/agent-activity` + Worker 快照对齐。
- **安全**：状态只广播给主人；会话标题只来自主人自己的会话；队列 payload 只在 Worker 内存，不写日志。
- **测试接缝**：
  - 纯函数：锁归属、队列 FIFO/去重/上限/TTL/过期。
  - Worker 集成：假 WS 下入队、自动开始、停止排队项、停止活动项、断线清理。
  - Hub 集成：`agent.activity` 聚合、广播、断线清空、快照接口。
  - 前端：徽标、状态条、排队位置、停止、跳转。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实 | 通过；剩余项在 `03` 账本中可追踪 |
| 2 | 前半截纯人话可读，与后半截技术附录语义一致 | 通过 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 不适用；老项目沿用现有技术栈 |
| 4 | 带界面已确认三态单文件原型（含假设标签） | 复用现有 Code 状态条/列表，本批不新增原型；已在第 3 节说明 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过；不改 Code 权限与终态规则 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过 |
