# NBot Hub 队列自动派活（B2-5）实现切片计划

> **工作区根（换设备只改这一行）**：`D:\works\workspace\myProject\NBot`
> **上游唯一事实源**：
> - 需求说明：`.docs/NBot/01-NBot-Hub队列自动派活-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-Hub队列自动派活-方案设计.md`
>
> **已确认执行模式**：`auto`｜**Git 存档策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint`；`[已核实]` `[自动]` `npm test` | 无；沿用项目基线 |
| 服务端定向 | `apps/server` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/server/tests/<文件>.test.ts` | 无 |
| Worker 定向 | `packages/worker` | 同上 | `[已核实]` `[自动]` `npx vitest run packages/worker/tests/<文件>.test.ts` | 无 |
| 前端定向 | `apps/web` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/web/tests/<文件>.test.tsx` | 无 |

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：按 `slice-auto` 本地提交；严禁 `git push`、合并主干、强推、在 `main` 直接编码；严禁明文密钥、Token、私钥、真实生产 IP 入库。
- **保护禁区**：不改消息终态 `resolveFinalTurnText`、Code 审批门禁、权限分级、工作区守卫；不改 B2-2 的 Worker 内存 agy 队列语义；不改 `code_send_queue` 既有字段类型与状态枚举。
- **项目特有红线摘要**：Code 终态正文不得被状态文案覆盖；Provider 事件统一脱敏；软归档会话禁止发消息；关键落库路径必须有集成测试。
- **本批特别约束**：不新增数据库迁移，R8 的增量迁移例外以第 5 节 `已拍板(覆盖契约)` 条目为准。前端旧版本必须仍能直接发送空闲会话。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 派活服务 | 抽出派活服务 + 原子领取 + 入队/终态自动推进 | server / worker | — | 会话空闲时入队立即开始；运行中入队，A 结束后 B 自动开始；关闭所有前端也能推进；双端并发只执行一次 | 待人工测试 | 2026-12-14 R8 第三轮回修 `dcaa7f2`，持久撤权、在线授权隔离、祖先停止与独立新轮派生见提测 |
| S2 | M2 恢复 | Worker 回执提前 + 租约对账 + 重启补派 | server / worker | S1 | Hub 重启或回执丢失后，队列项自动恢复；连续失败 3 次取消并提示 | 待人工测试 | 2026-12-14 R8 第三轮回修 `dcaa7f2`，首次恢复、历史队首续派、旧协议及子任务对账回归通过 |
| S3 | M3 前端兼容 | 消费 `code.queue.updated` + 本地队列收口 | web | S1 | 派发成功/取消后排队条自动消失；取消有原因提示；刷新不重复 | 待人工测试 | 2026-12-14 R8 第三轮回修 `dcaa7f2`，项目删除保留现有成功响应，页面按可选待确认字段提示，前端队列与子任务定向回归通过 |
| S4 | M4 收尾 | 全量回归 + 交付说明 + 人工验收清单 | 全仓 | S1–S3 | 全量通过；04 与总账同步；人工验收项列清 | 待人工测试 | 2026-12-14 R8 第三轮回修全量 170 文件、966 项通过，定向 16 文件、228 项通过。双轴 9 条映射和退版步骤见 [最新提测](审查/最新提测.md) |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | R8 第三轮双轴回修，覆盖 S1–S4 |
| 当前验收状态 | `待人工测试`。本地源码 `dcaa7f2fd6642f0a35ae9ad6b0008ce1a7f4ae22`，复审发现与实跑证据见 [最新提测](审查/最新提测.md) |
| 当前关联审查报告状态 | 第三轮双轴复审对冻结提交 `ebeb87f` 判 `不通过`。本轮已按双轴检查单自审，正式第四轮定向复审待研发主管发起 |
| 本轮改动摘要与人工前置项 | 撤权跨断线补偿、在线精准授权与本机只读目录、停止版本同步、历史队首、旧协议恢复、子任务超期结算及新轮派生、遗留空锁保护 |
| 已启用外部降级占位 / 遗留说明 | 沿用 0049 迁移。待点检真实助手、旧版 Worker、物理双端、Windows ACL、POSIX 跨进程锁和断电，以及接近上线规模的迁移 |
| 下一轮续跑入口 | `wf-review` 定向复审与 S4 人工点检 |
| 更新日期 | 2026-12-14 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 规则 R-01 | 会话空闲、无运行、无提问、无停止才派发 | S1 | — |
| 规则 R-02 | FIFO + `clientMsgId` 幂等 | S1 | — |
| 规则 R-03 | 锁会话 → 领取 → 写消息 → 置 running → 发送 | S1 | — |
| 规则 R-04 | 发送失败回队列，不脏 running | S1 | — |
| 规则 R-05 | 90 秒租约 + 3 次上限 | S2 | — |
| 规则 R-06 | 超限取消 + 系统提示 | S2 | — |
| 规则 R-07 | Worker 离线不派发，重连补派 | S1、S2 | — |
| 规则 R-08 | Hub 重启对账 | S2 | — |
| 规则 R-09 | 前端并发兼容 | S1、S3 | — |
| 黄金样例 1 | 空闲入队立即开始 | S1 | — |
| 黄金样例 2 | 运行中入队，终态自动开始 | S1 | — |
| 黄金样例 3 | 前端全关仍推进 | S1 | — |
| 黄金样例 4 | 多端并发不重复 | S1、S3 | — |
| 黄金样例 5 | 回执丢失恢复 | S2 | — |
| 黄金样例 6 | Hub 重启恢复 | S2 | — |
| 黄金样例 7 | 重试上限与取消提示 | S2 | — |
| 黄金样例 8 | Worker 离线不硬发 | S1、S2 | — |
| 数据结构 | `code_send_queue` 现有列与状态 | S1、S2 | 无迁移 |
| 契约 | `code.run_turn`、`code.queue_ack`、`code.queue.updated` | S1、S2、S3 | `code.queue.updated` 增可选 `error` |
| 页面 | 会话内排队条、列表徽标 | S3 | 不新增页面 |
| 决策 Q-01 | 租约 90 秒 | S2 | 默认执行 |
| 决策 Q-02 | 重试 3 次 | S2 | 默认执行 |
| 决策 Q-03 | 超限取消 + 系统提示，不加 `failed` | S2 | 默认执行 |
| 决策 Q-04 | 前端 flush 保留为兜底 | S1、S3 | 默认执行 |
| 决策 Q-05 | Worker 收到派活立即 ack | S2 | 默认执行 |

---

## 4. 切片明细

### S1 抽出派活服务 + 原子领取 + 入队/终态自动推进

1. **交付结果（人话）**：会话空闲时入队立即开始；运行中入队，A 结束后 B 自动开始；关闭所有前端也能推进；双端同时操作只执行一次。
2. **范围与依赖**：`apps/server`、`packages/worker`；无新表；无前置。
3. **必读上下文清单**：
   - 需求说明：`01` 第 3、4、5 节。
   - 方案设计：`02` 第 2、3.1–3.4、3.6 节。
   - 既有代码：`apps/server/src/routes/code.ts` 的 `/send-queue`、`/messages`；`apps/server/src/ws/workerHub.ts` 的 `handleCodeStream`、`handleQueueAck`。
4. **关键模块与输入输出契约**：
   - 新增 `apps/server/src/services/codeSendDispatcher.ts`：`dispatchNext`、`dispatchAllIdle`、`stop`。
   - 新增 `apps/server/src/services/codeTurnPayload.ts`（或 dispatcher 内部导出）：`buildCodeRunTurnPayload`，统一 MCP 策略、模型档位、附件、交接摘要。
   - `WorkerHubHooks` 新增 `onTurnTerminal`、`onWorkerOnline`；app 注册到 dispatcher。
   - `POST /send-queue` 写库后触发派发；`POST /messages` 的 dedupe 分支不再重派 `sending` 项，`queued` 项交给 dispatcher。
5. **改动边界与禁区**：不改消息终态与审批；不改 Worker agy 队列；不改数据库结构。
6. **验收断言与测试接缝**：
   - `apps/server/tests/codeSendDispatcher.test.ts`：
     - 空闲会话入队 → 自动派发一次；
     - 运行中入队 → 不派发；模拟终态 → 派发一次；
     - 并发两次 `dispatchNext` → 只派发一次；
     - 发送抛错 → 队列回 `queued`，有 `last_error`；
     - 无队列 → `empty`。
   - 扩展 `apps/server/tests/codeSendQueueAck.test.ts`：真实 Worker 收到自动派发并 ack。
7. **验证命令与证据边界**：
   - `[自动]` `npx vitest run apps/server/tests/codeSendDispatcher.test.ts apps/server/tests/codeSendQueueAck.test.ts` → 全绿。
   - `[自动]` `npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/worker` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S2 Worker 回执提前 + 租约对账 + 重启补派

1. **交付结果（人话）**：Hub 重启、Worker 冷启动或回执丢失后，队列能自动恢复；连续失败 3 次会取消并在会话里提示，不会无限重试。
2. **范围与依赖**：`apps/server`、`packages/worker`；前置 S1。
3. **必读上下文清单**：
   - 需求说明：`01` 第 5 节 R-05–R-08。
   - 方案设计：`02` 第 3.4、3.7、3.8 节。
   - 既有迁移：`0030_code_send_queue_ack.sql`。
4. **关键模块与输入输出契约**：
   - `packages/worker/src/client.ts`：`runId` 生成与 `code.queue_ack` 提前到 `sessionManager.ensure()` 之前。
   - `CodeSendDispatcher.reconcileSweep()`：处理超租约 `sending`；`queued` 空闲会话补派。
   - `start()` 启动 30 秒定时器；app close 时 `stop()`。
   - `onWorkerOnline` → `dispatchAllIdle()`。
   - 超限取消时插入系统消息，广播 `code.queue.updated`。
5. **改动边界与禁区**：不新增状态；不改 `code_turn_runs`；系统消息只在取消时写。
6. **验收断言与测试接缝**：
   - 同一测试文件补充：
     - `sending` 超租约且无快照 → 回 `queued` 并重试；
     - `attempts >= 3` → `canceled` + `code_messages` 系统提示；
     - 有 `code_turn_runs` 快照 → `sent`；
     - `queued` 空闲会话 → 补派。
   - Worker 定向测试：ack 在 `ensure` 之前发出（可用 mock sessionManager 断言顺序）。
7. **验证命令与证据边界**：
   - `[自动]` `npx vitest run apps/server/tests/codeSendDispatcher.test.ts packages/worker/tests/clientAgentQueue.test.ts` → 全绿。
   - `[自动]` `npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/worker` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S3 消费 `code.queue.updated` + 本地队列收口

1. **交付结果（人话）**：服务端派发成功或取消后，排队条自动消失；取消会显示原因；刷新/换端后不重复发送。
2. **范围与依赖**：`apps/web`；前置 S1。
3. **必读上下文清单**：
   - 需求说明：`01` 第 6 节。
   - 方案设计：`02` 第 3.5 节。
   - 既有代码：`apps/web/src/hooks/useCodeSendQueue.ts`、`apps/web/src/App.tsx`。
4. **关键模块与输入输出契约**：
   - `useCodeSendQueue` 新增 `applyServerStatus(sessionId, clientMsgId, status, error?)`。
   - `App.tsx` owner WS 分支处理 `code.queue.updated`。
   - `sent`/`canceled` 移除本地项；`canceled` 调 `onError` 提示；`sending` 标记发送中。
5. **改动边界与禁区**：不改聊天消息渲染；不新增队列页面；旧服务端不推事件时行为不变。
6. **验收断言与测试接缝**：
   - `apps/web/tests/codeSendQueue.test.tsx`（或扩展现有）：
     - 收到 `sent` 后本地项消失；
     - 收到 `canceled` 后本地项消失且展示错误；
     - 收到 `sending` 后状态为发送中；
     - 重复事件幂等。
7. **验证命令与证据边界**：
   - `[自动]` `npx vitest run apps/web/tests/codeSendQueue.test.tsx` → 全绿。
   - `[自动]` `npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S4 全量回归 + 交付说明 + 人工验收清单

1. **交付结果（人话）**：全量测试通过；04 交付说明、人工验收清单与总账同步；哪些需要人工点检一眼能看懂。
2. **范围与依赖**：全仓；前置 S1–S3。
3. **必读上下文清单**：
   - `01` 第 7 节验收标准。
   - `02` 全文。
   - 既有交付说明模板：`04-NBot-并行安全-交付说明.md`。
4. **关键模块与输入输出契约**：无新增业务代码；产出 `04-NBot-Hub队列自动派活-交付说明.md`、总账/清单/待测清单回写。
5. **改动边界与禁区**：只改文档与必要测试；不把未验证项写成已完成。
6. **验收断言与测试接缝**：
   - `npm run typecheck && npm run lint` → 退出码 0。
   - `npm run build` → 退出码 0。
   - `npm test` → 全绿。
   - 文档核对：01/02/03/04 与总账状态一致；无占位符；无明文密钥。
7. **验证命令与证据边界**：
   - `[自动]` 上述命令 → 全绿。
   - `[人工]` 真机验证：空闲入队、运行中入队、关闭前端推进、双端并发、Hub 重启、Worker 掉线重连、重试取消提示、390px/深色模式。
   - 收尾：回写账本；本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S4 | 新建 B2-5 需求/方案/切片计划；按 `01` 默认口径执行：90 秒租约、3 次上限、超限取消、不新增状态与迁移 | 不覆盖；`01`/`02` 新增 | `仅记录(不改契约)` |
| 2026-12-12 | S1 | 已抽出 `CodeSendDispatcher` 与 `codeTurnContext`；会话行锁 + 原子领取；入队、轮次终态、Worker 上线自动补派；`/messages` dedupe 分支不再重派 `sending`；`codeSendDispatcher.test.ts` 9/9、`codeSendQueueAck.test.ts` 1/1、`codeSendQueueAutoDispatch.test.ts` 1/1；server 54 文件 / 152 用例通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | Worker `code.queue_ack` 提前到 `sessionManager.ensure()` 之前；新增 90 秒租约、30 秒对账、3 次重试上限、超限取消与系统提示、无运行 running 会话恢复 idle；`codeSendDispatcher.test.ts` 9/9；worker 27 文件 / 165 用例通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | Web 消费 `code.queue.updated`：`sent/canceled` 移除本地项、`canceled` 提示原因、`sending/queued` 更新状态；`codeSendQueue.test.tsx` 7/7；web 58 文件 / 315 用例通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-13 | S3 | 前端 `sendCodeMessage` 对齐 `CodeSendMessageQueuedDto` 联合类型；收到 HTTP 202 时保留同一 `clientMsgId` 队列项、清除旧错误并等待 `code.queue.updated`，带 `message` 时按消息 ID 去重显示；终态对抗乱序状态事件；Hub 队列删除后读回队列与消息确认结果 | 后端已验收的 `/messages` 202 契约不变；仅按契约适配前端 | `仅记录(不改契约)` |
| 2026-12-13 | S1/S2/S4 | `0048_code_dispatch_generation.sql` 已提交，最后一次变更见 `5348b2c`。 | 历史事实。迁移例外见下一条。 | `仅记录(不改契约)` |
| 2026-12-13 | S1/S2/S4 | `0049_code_dispatch_state_machine.sql` 追加可空字段和索引，沿用原队列状态和 Web DTO。 | 覆盖 §1.2 的迁移限制。按 [派发状态机统一设计](02-NBot-Code派发状态机统一设计.md) §6.1、§7、§8 实施，需求 01 §4 继续适用。 | `已拍板(覆盖契约)` |
| 2026-12-14 | S1/S2/S4 | R8 双轴回修登记。复审发现及合并后的逐项对照、隔离 PostgreSQL 与真实 Worker 证据见 [最新提测](审查/最新提测.md)。 | 按统一设计 §6.2–§6.4 和 §7。§6.3 2b 的现代输入核对自身封口、水位、停止版本与空闲门禁，历史封口继续约束历史承接。 | `仅记录(不改契约)` |
| 2026-12-14 | S1/S2/S4 | 第二轮复审的 18 条发现完成回修与验证，准备期停止、祖先锁交错与重放撤权有真实链路回归。源码及验证明细见 [最新提测](审查/最新提测.md)。 | 按统一设计 §5–§8，沿用 0049 迁移和现有跨端契约。 | `仅记录(不改契约)` |
| 2026-12-14 | S1–S4 | 第三轮轴 1 的 8 条和轴 2 旧空锁完成回修与本地验证。撤权在 Hub 生效后可回待本机确认，本机显式路径继续供只读，遗留空锁保留互斥。源码 `dcaa7f2` 与逐条证据见 [最新提测](审查/最新提测.md)。 | 依据主人确认的第三轮回修范围和统一设计 §5–§8，沿用 0049。 | `仅记录(不改契约)` |
| 2026-12-14 | S1–S4 | 第三轮轴 1 的 8 条和轴 2 旧空锁完成回修与本地验证。撤权在 Hub 生效后可回待本机确认，本机显式路径继续供只读，遗留空锁保留互斥。源码 `dcaa7f2` 与逐条证据见 [最新提测](审查/最新提测.md)。 | 依据主人确认的第三轮回修范围和统一设计 §5–§8，沿用 0049。 | `仅记录(不改契约)` |
| — | — | — | — | — |
