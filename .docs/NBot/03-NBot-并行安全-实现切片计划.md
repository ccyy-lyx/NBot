# NBot 并行安全（agy 单活动轮次）实现切片计划

> **工作区根（换设备只改这一行）**：`D:\works\workspace\myProject\NBot`
> **上游唯一事实源**（执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-并行安全-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-并行安全-方案设计.md`
>
> **已确认执行模式**：`auto`（总账既定）｜**Git 存档策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint`；`[已核实]` `[自动]` `npm test` | 无；沿用项目基线 |
| Worker 定向 | `packages/worker` | 同上 | `[已核实]` `[自动]` `npx vitest run packages/worker/tests/<文件>.test.ts` | 无 |
| 服务端定向 | `apps/server` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/server/tests/<文件>.test.ts` | 无 |
| 前端定向 | `apps/web` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/web/tests/<文件>.test.tsx` | 无 |

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：按 `slice-auto` 本地提交；严禁 `git push`、合并主干、强推、在 `main` 直接编码；严禁明文密钥、Token、私钥、真实生产 IP 入库。
- **保护禁区**：不改 `agy` 适配器、Code 审批门禁、消息终态 `resolveFinalTurnText`、权限分级与工作区守卫；不改 Hub `code_send_queue` 的既有语义（B2-5）。
- **项目特有红线摘要**：Code 终态正文不得被状态文案覆盖；Provider 事件统一脱敏；软归档会话禁止发消息与改设置；关键落库路径必须有集成测试。
- **本批特别约束**：只补文档，不改业务代码；S1 只核对既有实现与证据。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。
> S1 为 2026-12-12 前已落地代码，状态按「自测通过」回填；未经用户人工验收，不标 `已验收`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 互斥 | `agy` 单活动轮次安全拒绝 | worker | — | A 在跑时，B 发送立即收到「同一时间只允许一个 agy 会话」错误，不会互相踢 | 自测通过 | 2026-12-12；`agentConcurrency.test.ts` 3/3；提交 `bcc6099` |
| S2 | M2 可见性 | 锁归属 + 心跳 + 活动状态上报 + 列表徽标 | worker / shared / server / web | S1 | A 在跑时，B 能看到「会话《A》正在运行」并可跳转；A 结束后提示消失；旧轮次不会误清新锁 | 自测通过 | 2026-12-12；`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 1/1；全量 608/608；typecheck/eslint 通过 |
| S3 | M3 排队 | FIFO 等待队列 + 自动推进 + 排队状态 | worker / shared / server / web | S2 | B 发送后显示「排队第 1 位」；A 结束后 B 自动开始；队列满/过期有明确提示 | 自测通过 | 2026-12-12；`agentTurnQueue.test.ts` 8/8、`codeAgentActivity.test.tsx` 2/2；全量 617/617；typecheck/eslint 通过 |
| S4 | M4 安全停止 | 停止只影响目标会话 + 竞态回归 + 状态恢复 | worker / server / web | S2、S3 | 停止排队中的 B 只移除 B；停止 A 后 B 自动开始；旧轮次不会误清新锁 | 自测通过 | 2026-12-12；`clientAgentQueue.test.ts` 3/3、`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 3/3；全量 621/621；typecheck/eslint 通过 |
| S5 | M5 收尾 | 全量回归 + 文档回写 + 人工验收清单 | 全仓 | S2–S4 | 全量测试通过；总账/清单/交付说明同步；人工验收项列清 | 待人工测试 | 2026-12-12；`04-NBot-并行安全-交付说明.md`、`待人工测试清单.md` I 节；全量 621/621；typecheck/lint/build 通过 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S1–S4 自测通过；S5 文档/回归完成，进入人工验收 |
| 当前验收状态 | `待人工测试`（S5）；人工点检通过后再标 `已验收` |
| 当前关联审查报告状态 | `未触发`（建议下一步运行 `wf-review`） |
| 本轮改动摘要与人工前置项 | 新增 `04` 交付说明、`待人工测试清单` I 节；全量 621/621；真实双 agy/掉线/视觉待人工点检 |
| 已启用外部降级占位 / 遗留说明 | 队列仅 Worker 内存；stale 不自动杀；单 Worker；刷新后排队位置依赖实时事件 |
| 下一轮续跑入口 | `S5 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 功能规则 3.1 | 单活动轮次、FIFO、去重、上限、过期 | S1、S3 | S1/S3 已完成 |
| 功能规则 3.2 | 活动上报、心跳、断线清理、重连快照 | S2、S4 | S2/S4 已完成 |
| 功能规则 3.3 | 停止只影响目标、队列推进、归属校验 | S4 | 已完成 |
| 功能规则 3.4 | 状态与文案 | S2、S3、S4 | 已完成 |
| 功能规则 3.5 | Worker/agy/Hub/数据库不可用兜底 | S2、S3、S4 | 已完成 |
| 数据结构 6.1 | `AgentTurnLock`、`QueuedAgentTurn`、`AgentActivityState` | S2、S3 | S2/S3 已完成；无数据库迁移 |
| 契约 6.2 | `agent.activity`、`code.agent_activity`、快照接口、停止链路 | S2、S3、S4 | 已完成 |
| 页面 3 | 列表徽标、状态条、排队位置、跳转、停止 | S2、S3、S4 | 已完成 |
| 黄金样例 6.1 | 排队后自动开始 | S3 | 已完成 |
| 黄金样例 6.2 | 写者可见 | S2 | 已完成 |
| 黄金样例 6.3 | 安全停止 | S4 | 已完成 |
| 黄金样例 6.4 | 队列已满 | S3 | 已完成 |
| 黄金样例 6.5 | Worker 掉线 | S4 | 已完成 |
| 黄金样例 6.6 | 状态未知 | S4 | 已完成 |
| 黄金样例 6.7 | 空队列 | S2、S3 | 已完成 |
| 决策 D-03 | 队列 Worker 内存，B2-5 再做持久化 | S3 | 明确边界 |
| 决策 D-04 | 心跳 15 秒、45 秒标记未知、不自动杀 | S2、S4 | 已完成 |

---

## 4. 切片明细

### S1 `agy` 单活动轮次安全拒绝（已完成，自测通过）

1. **交付结果（人话）**：A 在跑时，B 发送立即收到明确错误，不会互相踢登录或互相取消编辑。
2. **范围与依赖**：`packages/worker`；无新表；无前置。
3. **必读上下文**：`01` 3.1；`02` 6.1、6.2。
4. **关键落点**：`packages/worker/src/runtime/agentConcurrency.ts`（`SINGLE_ACTIVE_TURN_AGENTS`、`isAgentTurnBusy`、`clearAgentSession`）；`packages/worker/src/client.ts:798-814`、`1004-1009`。
5. **验证证据**：`npx vitest run packages/worker/tests/agentConcurrency.test.ts` → 3/3；提交 `bcc6099`。
6. **遗留**：只做安全拒绝，没有排队、可见性、心跳；同会话替换轮次时 `clearAgentSession` 可能误清锁，S2 修复。

### S2 锁归属 + 心跳 + 活动状态上报 + 列表徽标

1. **交付结果（人话）**：A 在跑时，B 能看到「会话《A》正在运行」并可跳转；A 结束后提示消失；旧轮次不会误清新锁。
2. **范围与依赖**：`packages/worker`、`packages/shared`、`apps/server`、`apps/web`；无新表；前置 S1。
3. **必读上下文清单**：
   - 需求说明：`01` 3.2、3.4、6.2、6.7。
   - 方案设计：`02` 6.1、6.2、6.3、7。
   - 代码参考：`packages/worker/src/client.ts`（`handleRunTurn`、`abortAllActiveTurns`、WS 消息循环）、`apps/server/src/ws/workerHub.ts`（`code.stream` 广播）、`apps/web/src/App.tsx`（WS 分支）、`CodeWorkspaceList.tsx`、`CodeThread.tsx`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | Worker 锁 | `packages/worker/src/runtime/agentConcurrency.ts` | `AgentTurnLock`、`acquireAgentLock`、`releaseAgentLock`、归属校验 |
   | Worker 接入 | `packages/worker/src/client.ts` | 生成 `turnId`、心跳、上报、断线清理 |
   | 共享 | `packages/shared/src/code.ts` | `CodeAgentActivityDto`、状态枚举、WS 事件常量 |
   | Hub | `apps/server/src/ws/workerHub.ts` | 聚合活动状态、广播、断线清空 |
   | Hub 路由 | `apps/server/src/routes/code.ts` | `GET /api/v1/code/agent-activity` |
   | 前端 | `apps/web/src/App.tsx`、`CodeWorkspaceList.tsx`、`CodeThread.tsx` | 合并事件、徽标、状态条、跳转 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `AgentTurnLock` | `agentId` | string | 当前固定 `agy` | `6.1` |
   | `AgentTurnLock` | `sessionId` | string | 活动会话 | `6.1` |
   | `AgentTurnLock` | `turnId` | string | 每次轮次唯一；释放必须匹配 | `6.1` |
   | `AgentTurnLock` | `startedAt` / `lastHeartbeatAt` | number | 毫秒时间戳 | `6.1` |
   | `CodeAgentActivityDto` | `state` | `running \| queued \| idle \| stale` | 未知不伪造 | `6.2` |
   | `CodeAgentActivityDto` | `sessionTitle` | string \| null | Hub 补全；仅主人可见 | `6.2` |
   | `agent.activity` | `at` | string | 上报时间；用于超时判断 | `6.2` |
   | `GET /agent-activity` | `items` | array | 主人；内存快照 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：worker 2、shared 1、server 2、web 3、测试 3。
   - 本片禁区：不做队列；不改 `code.stream` 既有 kind；不向家人广播；不落库活动状态。
6. **验收断言与测试接缝**：
   - 前提：锁被 A 占用；操作：A 的旧轮次 `finally` 在 B 新轮次之后执行；预期：B 的锁不被清掉（`releaseAgentLock` 校验 `turnId`）。
   - 前提：A 开始执行；操作：等待一个心跳周期；预期：Hub 收到 `agent.activity(state=running)` 并广播 `code.agent_activity`。
   - 前提：A 结束；操作：收尾；预期：广播 `idle`，前端徽标消失。
   - 前提：Worker 断开；操作：断线；预期：Hub 清空该节点状态并广播 `idle`。
   - 前提：Hub 重启；操作：Worker 重连；预期：Worker 上报快照，`GET /agent-activity` 返回正确活动会话。
   - 前提：家人登录；操作：调用快照接口；预期：403，不返回会话标题。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/agentConcurrency.test.ts` → 全绿（扩展归属校验用例）。
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeAgentActivity.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeAgentActivity.test.tsx` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker && npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：粘贴新鲜输出；回写账本；本地提交。

### S3 FIFO 等待队列 + 自动推进 + 排队状态

1. **交付结果（人话）**：B 发送后显示「排队第 1 位」；A 结束后 B 自动开始；队列满/过期有明确提示。
2. **范围与依赖**：`packages/worker`、`packages/shared`、`apps/server`、`apps/web`；无新表；前置 S2。
3. **必读上下文清单**：
   - 需求说明：`01` 3.1、3.4、6.1、6.4、6.5、6.7。
   - 方案设计：`02` 6.1、6.2、6.3、7。
   - 代码参考：`packages/worker/src/client.ts`（`handleRunTurn` 入口与 `activeTurns`）、`apps/server/src/routes/code.ts`（`code_send_queue`，避免双层队列冲突）、`CodeThread.tsx`（输入框状态）。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | Worker 队列 | `packages/worker/src/runtime/agentTurnQueue.ts` | FIFO、去重、上限、TTL、取消、取队首 |
   | Worker 接入 | `packages/worker/src/client.ts` | `enqueueOrRunTurn`、`executeAgentTurn`、`pumpAgentQueue` |
   | 共享 | `packages/shared/src/code.ts` | `AGENT_QUEUED` 等状态码 |
   | Hub | `apps/server/src/ws/workerHub.ts` | 广播排队位置与队列长度 |
   | 前端 | `apps/web/src/components/CodeThread.tsx`、`CodeWorkspaceList.tsx` | 排队文案、停止、位置更新 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `QueuedAgentTurn` | `queueId` | string | 唯一 | `6.1` |
   | `QueuedAgentTurn` | `sessionId` / `turnId` | string | 归属与释放校验 | `6.1` |
   | `QueuedAgentTurn` | `clientMsgId` | string \| null | 去重键 | `6.1` |
   | `QueuedAgentTurn` | `enqueuedAt` | number | TTL 判断 | `6.1` |
   | `enqueueAgentTurn` | 返回 `position` | number | 1 开始；满返回 `AGENT_QUEUE_FULL` | `6.2` |
   | `pumpAgentQueue` | 取队首 | `QueuedAgentTurn \| null` | 先清理过期项 | `6.2` |
   | `code.stream` status | `AGENT_QUEUED` | payload | 附 `position`、`queueLength` | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：worker 3、shared 1、server 1、web 2、测试 3。
   - 本片禁区：不改 Hub `code_send_queue` 的持久化与派活；不做跨 Worker；不自动重试工具；不把队列写日志。
6. **验收断言与测试接缝**：
   - 前提：A 正在执行，队列为空；操作：B 发送；预期：B 入队，返回位置 1；A 结束后 B 自动开始；B 只执行一次。
   - 前提：同一 `clientMsgId` 重复发送；操作：重试；预期：队列只有一条，不重复执行。
   - 前提：队列已有 5 条；操作：第 6 条入队；预期：返回 `AGENT_QUEUE_FULL`，队列不变。
   - 前提：队首等待超过 10 分钟；操作：推进队列；预期：过期项被移除并推送 `AGENT_QUEUE_EXPIRED`。
   - 前提：B 排队中；操作：停止 B；预期：B 移除并推送 `AGENT_QUEUE_CANCELLED`；A 不受影响。
   - 前提：同会话已有活动轮次；操作：再次发送；预期：沿用既有「先中止旧轮次」规则，不留下旧队列项。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/agentTurnQueue.test.ts packages/worker/tests/clientAgentQueue.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeAgentActivity.test.ts apps/web/tests/codeAgentActivity.test.tsx` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker && npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S4 安全停止 + 竞态回归 + 状态恢复

1. **交付结果（人话）**：停止排队中的 B 只移除 B；停止 A 后 B 自动开始；旧轮次不会误清新锁；掉线/卡死有明确状态。
2. **范围与依赖**：`packages/worker`、`apps/server`、`apps/web`；无新表；前置 S2、S3。
3. **必读上下文清单**：
   - 需求说明：`01` 3.3、3.4、3.5、6.3、6.5、6.6。
   - 方案设计：`02` 6.2（停止链路）、7。
   - 代码参考：`apps/server/src/routes/code.ts`（`/sessions/:id/abort`、`onSessionAborted`）、`packages/worker/src/client.ts`（`code.abort_session` 分支）、`App.tsx`（停止按钮）。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | Hub 路由 | `apps/server/src/routes/code.ts` | 既有 abort；归属与状态更新 |
   | Worker | `packages/worker/src/client.ts` | 移除排队项、按 `turnId` 释放锁、推进队列 |
   | Hub | `apps/server/src/ws/workerHub.ts` | 心跳超时标记 `stale`、断线清空、快照 |
   | 前端 | `apps/web/src/components/CodeThread.tsx`、`CodeWorkspaceList.tsx` | 停止、已停止/断线/未知文案 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `code.abort_session` | `sessionId` | string | 只处理目标会话 | `6.2` |
   | Worker 停止 | `cancelQueuedTurn(sessionId)` | function | 返回被移除项；不存在则幂等 | `6.2` |
   | Worker 释放 | `releaseAgentLock(agentId, turnId)` | function | 只有 `turnId` 匹配才删除 | `6.2` |
   | Hub 状态 | `stale` | state | 45 秒无心跳；不自动杀 | `6.2` |
   | Hub 断线 | 清空节点状态 | side effect | 广播 `idle`，会话按既有中断处理 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：worker 1、server 2、web 2、测试 3。
   - 本片禁区：不改 abort 的 HTTP 契约；不改审批联动；不自动杀死 `agy` 轮次；不把断线中断写成用户停止。
6. **验收断言与测试接缝**：
   - 前提：A 运行，B 排队第 1，C 排队第 2；操作：停止 B；预期：B 移除，A 继续，C 变第 1；A 结束后 C 开始。
   - 前提：A 运行；操作：停止 A；预期：A 中止，锁释放，B 自动开始；B 不受影响。
   - 前提：A 旧轮次收尾晚于 A 新轮次开始；操作：触发旧 `finally`；预期：新锁仍在，队列不被误推进。
   - 前提：Worker 掉线；操作：断线；预期：A 中断、B 排队失效提示；重连后无残留锁。
   - 前提：45 秒无心跳；操作：打开会话；预期：显示「运行状态未知，可停止后重试」；不自动开始下一个。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/clientAgentQueue.test.ts apps/server/tests/codeAgentActivity.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeAgentActivity.test.tsx` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker && npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S5 全量回归 + 文档回写 + 人工验收清单

1. **交付结果（人话）**：全量测试通过；总账、清单与交付说明同步；哪些需要人工点检一眼能看懂。
2. **范围与依赖**：全仓；前置 S2–S4。
3. **必读上下文清单**：
   - 需求说明：`01` 全文，尤其第 6 节。
   - 方案设计：`02` 第 7 节。
   - 既有交付说明模板：`.docs/NBot/04-NBot-Code会话体验-交付说明.md`。
4. **关键模块与输入输出契约**：无新增代码；产出 `04-NBot-并行安全-交付说明.md`、总账与清单回写、人工验收清单。
5. **改动边界与禁区**：只改文档与必要测试；不改业务行为；不把未验证项写成已完成。
6. **验收断言与测试接缝**：
   - `npm run typecheck && npm run lint` → 退出码 0。
   - `npm test` → 全绿；若并行下 PGlite 内存不足，单独复跑并记录。
   - 文档核对：`01`/`02`/`03`/`04` 与总账状态一致；无 `〈…〉` 占位符；无明文密钥。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[待核实]` `npm test` → 全绿。
   - `[人工]` 真机开两个 `agy` 会话，验证排队、可见性、停止与掉线恢复。
   - 收尾：清空 `.tmp/`；回写账本；本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1 | 补录已落地的 `AGENT_BUSY` 安全拒绝；证据来自提交 `bcc6099`，本轮不改代码 | 不覆盖；`01`/`02` 新增 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | 已实现 Worker `AgentTurnLock` + turnId 归属校验、15 秒活动心跳、Hub `agent.activity` 聚合与 `code.agent_activity` 广播、Code 会话行 agy 徽标与跨会话提示条；`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 1/1；全量 608/608；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | 已实现 agy FIFO 等待队列（5 条/10 分钟/TTL/去重/同会话替换）、自动推进、队列满/过期/取消状态、Code 列表排队徽标与会话提示条；`agentTurnQueue.test.ts` 8/8、`codeAgentActivity.test.tsx` 2/2；全量 617/617；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已实现安全停止只影响目标会话、活动锁由 finally 释放并推进队列、排队项精确取消、Hub 45 秒无活动心跳标记 stale、Code 列表/会话内未知态提示；`clientAgentQueue.test.ts` 3/3、`agentConcurrency.test.ts` 5/5、`codeAgentActivity.test.ts` 2/2、`codeAgentActivity.test.tsx` 3/3；全量 621/621；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已新增 `04` 交付说明与人工验收清单，完成全量回归（621/621）、typecheck、lint、build；独立审查与真实双 agy/掉线/视觉点检待做 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
| 2026-12-12 | S3、S4 | 队列为 Worker 内存，重启失效；按 `01` Q-04 默认执行，B2-5 再做持久化 | 若用户改口径，回写 `01` 第 5 节与 `02` 6.1 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 心跳超时只标记未知、不自动杀；按 `01` Q-03 默认执行 | 若用户改口径，回写 `01` 第 5 节 | `仅记录(不改契约)` |
| — | — | — | — | — |
