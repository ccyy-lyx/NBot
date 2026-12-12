# NBot 并行安全（agy 单活动轮次）交付说明

> 对应需求：`.docs/NBot/01-NBot-并行安全-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-并行安全-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-并行安全-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S4 已自测通过，自动化全量 621/621；真实双 agy 会话、Worker 掉线/卡死与 390px 视觉点检尚未由人完成，`wf-review` 尚未触发。完成本文第 3 节与第 10 节门禁前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **agy 单活动轮次**：同一台 Worker 上，`agy` 同时只允许一个轮次运行；其他 Agent 不受影响。
- **真正排队**：第二个 `agy` 会话不再直接报错，而是进入 FIFO 队列，显示排队位置；前一个结束后自动开始。
- **写者可见**：
  - Code 会话列表给正在运行的 `agy` 会话显示徽标；
  - 排队中的会话显示「排队 N」；
  - 其他 `agy` 会话显示「会话《X》正在运行，当前会话的新任务会进入排队」；
  - 45 秒没有活动心跳时显示「运行状态未知」。
- **安全停止**：
  - 停止排队中的会话只移除它，不影响正在运行的会话；
  - 停止活动中的会话只中止它，队列自动推进到下一个；
  - 旧轮次收尾不会误清同会话新轮次的锁。
- **状态恢复**：Worker 重连后先上报活动快照；Hub 重启/网络抖动后不会长期显示错误的运行中。

### 2. 启动与准备

1. 本批**没有数据库迁移**，不需要执行 `npm run db:migrate`。
2. 更新并启动 Hub 与 Web：
   ```bash
   npm run dev
   ```
3. 更新并启动主力电脑 Worker（Tauri 桌面端或 headless，按平时方式）：
   ```bash
   npm run dev:desktop
   ```
4. 确认 `agy` 已登录、Worker 在线；准备两个 Code 会话（最好在同一工作区，便于观察互斥）。

### 3. 人工点检单

- [ ] **点检 1：排队后自动开始**
  - 在 A 会话发送一个约 20–30 秒的 `agy` 任务；A 开始运行后，在 B 会话发送任务；
  - 预期：B 显示「排队第 1 位」或「排队 1」徽标，不报错；A 结束后 B 自动开始，消息只执行一次。
- [ ] **点检 2：写者可见**
  - A 运行中打开 B 会话；
  - 预期：B 顶部显示「会话《A 标题》正在运行；当前会话的新任务会进入排队」；A 结束后提示消失；列表徽标与顶部提示一致。
- [ ] **点检 3：停止排队中的会话**
  - A 运行中，B、C 排队；停止 B；
  - 预期：B 从队列移除并显示「排队已取消」，A 不受影响，C 变为第 1 位；A 结束后 C 自动开始。
- [ ] **点检 4：停止活动中的会话**
  - A 运行中，B 排队；停止 A；
  - 预期：A 中止，B 自动开始；B 的消息正常执行，不出现两个 `agy` 同时活动。
- [ ] **点检 5：队列已满**
  - A 运行中，依次让 5 个 `agy` 会话排队，再由第 6 个会话发送；
  - 预期：第 6 个提示「前面还有 5 个 agy 任务在等待，请稍后再试」，不执行、不覆盖已有队列。
- [ ] **点检 6：Worker 掉线**
  - A 运行中，B 排队；关闭 Worker 或断网；
  - 预期：A 显示「电脑断线，任务中断」；B 显示排队失效/请重发；重连后没有永久锁，能重新发送。
- [ ] **点检 7：状态未知（可选，需调试手段）**
  - 在 A 运行中暂停 Worker 事件循环或制造 45 秒无活动心跳；
  - 预期：Code 列表显示「agy 未知」，会话内提示「运行状态未知；可停止后重试」；可手动停止，不自动杀任务。
- [ ] **点检 8：手机与深色模式**
  - 390px 手机与深色模式下检查会话列表徽标、排队徽标、会话内提示条；
  - 预期：不横向溢出；排队/运行/未知三种状态颜色可辨。

### 4. 测完后怎么回复

- **验收通过**：回复「并行安全验收通过」。
- **先做独立审查（推荐）**：运行 `/wf-review 审查 @.docs/NBot/03-NBot-并行安全-实现切片计划.md 当前待测模块`。
- **发现问题**：直接说明哪一步现象不对或贴报错截图，我会在原地修复并复跑验证。

### 5. 已知未完成 / 需人工确认

- **队列只在 Worker 内存**：Worker 重启后队列失效，会提示重发；没有 Hub 持久队列（B2-5）。
- **刷新页面后排队位置可能丢失**：当前靠实时 `code.stream` 状态事件更新，暂未做队列快照接口；重新发送会替换旧排队项。
- **状态未知不自动杀任务**：45 秒无活动心跳只标记 `stale`，需要主人手动停止；这是有意避免误杀长任务。
- **单 Worker**：当前 WorkerHub 单机连接；多 Worker / 跨机队列属于 B3-6，不在本批。
- **真实双 agy 会话未人工点检**：自动化使用 mock agy 运行时；真实 `agy` 登录、长任务与取消行为需真机确认。
- **队列已满/过期的真实 UI 未人工点检**：单元测试覆盖逻辑，建议点检 5 验证。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 功能提交：
  - `bcc6099` B2-2 S1：agy 单活动轮次安全拒绝
  - `d90cab9` B2-2 S2：锁归属、15 秒心跳、Hub 活动状态、Code 徽标
  - `987471c` B2-2 S3：agy FIFO 队列、自动推进、排队态 UI
  - `abe31a9` B2-2 S4：安全停止、竞态回归、45 秒 stale 与未知态
- 文档提交：`f5ae674`、`ae454c1`、`7a8601c`；01/02/03 回填 `bbfd356`。
- 数据库：**无迁移**。
- 关键契约：
  - `AgentTurnLock`、`QueuedAgentTurn`
  - `CodeAgentActivityDto`、`CodeAgentQueueStateDto`
  - Worker → Hub `agent.activity`
  - Hub → 客户端 `code.agent_activity`
  - `code.stream` status：`AGENT_QUEUED` / `AGENT_STARTED` / `AGENT_QUEUE_FULL` / `AGENT_QUEUE_EXPIRED` / `AGENT_QUEUE_CANCELLED`
- 关键落点：
  - `packages/worker/src/runtime/agentConcurrency.ts`
  - `packages/worker/src/runtime/agentTurnQueue.ts`
  - `packages/worker/src/client.ts`
  - `apps/server/src/ws/workerHub.ts`
  - `apps/server/src/routes/code.ts`
  - `apps/web/src/components/CodeWorkspaceList.tsx`
  - `apps/web/src/components/CodeThread.tsx`
  - `apps/web/src/App.tsx`

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web，Vite 3.44s）
- `[自动]` `npm test` → 138 个测试文件 / 621 个用例全部通过（2026-12-12）
- `[自动]` 专项测试：
  - `npx vitest run packages/worker/tests/agentConcurrency.test.ts` → 5/5
  - `npx vitest run packages/worker/tests/agentTurnQueue.test.ts` → 8/8
  - `npx vitest run packages/worker/tests/clientAgentQueue.test.ts` → 3/3
  - `npx vitest run apps/server/tests/codeAgentActivity.test.ts` → 2/2
  - `npx vitest run apps/web/tests/codeAgentActivity.test.tsx` → 3/3
- **未执行**：真实 `agy` 双会话、Worker 卡死/暂停、390px 与深色模式人工点检。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - `agentTurnQueue.ts` 的去重、同会话替换、TTL、上限；
  - `client.ts` 的 `handleRunTurn` / `pumpAgentQueue` / `abortSessionRun` 是否存在重复推进或锁泄漏；
  - `workerHub.ts` 的 stale 判定与断线清理；
  - 前端排队态与活动态是否串数据。
- 残余风险：
  - 队列内存，Worker 重启丢失；
  - 刷新页面后排队位置依赖实时事件；
  - stale 不自动杀，可能长时间占用；
  - `abortSessionRun` 依赖轮次 `finally` 释放锁；如果底层 `agy` 取消永远不返回，需要第二次停止强制清锁；
  - 单 Worker 限制；
  - 真实 `agy` 的多会话行为仍需真机确认。

### 9. 发布顺序与回滚清单（上线前必读）

> 本批没有数据库结构变更，发布与回滚以应用版本为主。

#### 9.1 云端 Hub + Web（ARM64）

1. 备份可跳过数据库结构步骤，但仍建议按常规发布前备份。
2. Hub 与 Web 同一版本整包发布；Web 整份替换 `dist/`。
3. **发布后验证**：
   - Code 会话列表能看到 agy 运行中/排队徽标；
   - 两个 agy 会话能排队并自动推进；
   - 停止一个会话不影响另一个；
   - Worker 掉线后没有永久锁。
4. **回滚**：重新部署上一版 Hub + Web 整包；无数据库回滚动作。旧 Hub 会忽略 `agent.activity`，新 Worker 仍可正常执行任务。

#### 9.2 Tauri 桌面端 + 本地 Worker

1. 安装新版本安装包；已授权目录与本地设置不清空。
2. 启动后确认 Worker 在线、agy 可派活。
3. **回滚**：重新安装上一版安装包；旧 Worker 不发送 `agent.activity`，新 Hub 只显示无活动徽标，不影响执行。

#### 9.3 安卓 APK

1. 按常规发布新 APK；本批主要影响 Code 侧栏与会话提示。
2. 首次打开确认 Code 列表徽标、排队提示、390px 布局。
3. **回滚**：重新安装上一稳定版 APK；云端数据不受影响。

#### 9.4 发布后 24 小时观察

- 是否出现两个 agy 同时执行或互相踢登录；
- 队列是否卡住不推进；
- 停止一个会话是否误伤其他会话；
- stale 是否误报或长期不恢复；
- 会话列表徽标与实际运行态是否一致。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 完成第 3 节点检 1–6；点检 7 有调试手段时执行。
- [ ] 真实双 agy 会话完成排队、自动开始、停止排队项、停止活动项。
- [ ] Worker 掉线与重连后无永久锁。
- [ ] 390px 与深色模式视觉点检通过。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。
- [ ] 确认 `01` 第 6 节黄金样例逐条有证据。

### 11. 原型归档说明

- 本批复用现有 Code 会话列表与会话提示样式，未新增 HTML 原型。
- 若后续要改版排队/运行态视觉，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - 活动锁必须带 `turnId`，否则旧轮次 `finally` 会误清同会话新锁；
  - 队列的“同会话新任务替换旧排队项”要在容量判断前处理，避免满队列丢任务；
  - 排队态用会话级 `code.stream` 状态表达，不要塞进单 Agent 活动锁；
  - 45 秒无活动心跳只标 stale、不自动杀，避免误杀长任务；
  - 安全停止要让活动轮次的 `finally` 负责释放锁并推进队列，避免“刚 abort 就启动下一个”的进程重叠；
  - 真实双会话集成测试比纯函数测试更能暴露队列推进与锁释放问题。
