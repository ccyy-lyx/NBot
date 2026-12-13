# NBot Hub 队列自动派活（B2-5）交付说明

> 对应需求：`.docs/NBot/01-NBot-Hub队列自动派活-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-Hub队列自动派活-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-Hub队列自动派活-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S3 已自测通过，全量 634/634；真实多端并发、Hub 重启、Worker 掉线/重连与 390px 视觉点检尚未由人完成，`wf-review` 尚未触发。完成第 3 节与第 10 节前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **服务端自动推进队列**：运行中发送的消息继续排队；当前轮次结束后，由 Hub 自动派发队首，不再依赖浏览器留在前台。
- **关掉前端也能继续**：A 任务运行中把 B 放进队列，关闭所有页面；A 结束后 B 仍会自动开始。
- **多端不重复**：桌面端和手机端同时操作同一条排队消息，Worker 最多只收到一次派活。
- **Hub 重启可恢复**：重启后 `queued` 项继续派发；长时间没有 Worker 回执的 `sending` 项会按 90 秒租约重试。
- **失败有上限**：连续 3 次派发失败后自动取消，并在会话里留一条系统提示，不会无限重试。
- **Worker 离线不硬发**：离线时队列保持等待，Worker 重连后自动补派。
- **前端排队条自动收口**：服务端派发成功或取消后，排队条自动消失；取消会提示原因。

### 2. 启动与准备

1. 本批**没有数据库迁移**，不需要执行 `npm run db:migrate`。
2. 更新并启动 Hub 与 Web：
   ```bash
   npm run dev
   ```
3. 更新并启动主力电脑 Worker（Tauri 桌面端或 headless）。
4. 确认 `agy` / 其他助手已登录、Worker 在线；准备一个 Code 会话。

### 3. 人工点检单

- [ ] **点检 1：空闲入队立即开始**
  - 在空闲会话直接调用排队接口（或让前端在空闲态入队）；
  - 预期：不需要再发一次消息，队首自动开始执行。
- [ ] **点检 2：运行中入队，结束后自动开始**
  - 在 A 会话发送一个约 20–30 秒的任务；A 运行中再发送 B；
  - 预期：B 显示排队；A 结束后 B 自动开始，且只执行一次。
- [ ] **点检 3：关闭全部前端仍推进**
  - A 运行中把 B 入队，关闭桌面端、手机端和 Web；
  - 预期：A 结束后 B 仍自动开始；重新打开前端能看到 B 的消息与回复。
- [ ] **点检 4：双端并发不重复**
  - 桌面端和手机端同时打开同一会话，在 A 结束时同时触发队列；
  - 预期：Worker 只收到一次 B 的派活，消息只出现一次。
- [ ] **点检 5：Hub 重启恢复**
  - A 运行中让 B 入队，重启 Hub；
  - 预期：Hub 恢复后 B 继续排队；A 若被中断，B 在会话空闲后自动开始。
- [ ] **点检 6：回执丢失/长时间无响应**
  - 模拟 Worker 收到派活但不回 `code.queue_ack`（或暂停 Worker 事件循环）；
  - 预期：90 秒后 Hub 尝试恢复；有运行快照则标记已发送，无快照则重试，最多 3 次。
- [ ] **点检 7：重试耗尽取消**
  - 连续 3 次让派发失败；
  - 预期：排队项取消，会话内出现「排队任务派发超时，已取消，请重发」，前端排队条消失并提示。
- [ ] **点检 8：Worker 掉线**
  - A 运行中、B 排队；关闭 Worker 或断网；
  - 预期：A 显示断线中断；B 保持排队；重连后 B 自动补派。
- [ ] **点检 9：手机与深色模式**
  - 390px 手机与深色模式下检查排队条、取消提示、运行/排队徽标；
  - 预期：不横向溢出，提示可读，按钮可点。

### 4. 测完后怎么回复

- **验收通过**：回复「Hub 队列自动派活验收通过」。
- **先做独立审查（推荐）**：运行 `/wf-review 审查 @.docs/NBot/03-NBot-Hub队列自动派活-实现切片计划.md 当前待测模块`。
- **发现问题**：直接说明哪一步现象不对或贴报错截图，我会在原地修复并复跑验证。

### 5. 已知边界 / 需人工确认

- 单 Worker：当前仍只支持一台主力电脑连接；多 Worker / 跨机队列属于 B3-6。
- 队列仍是 FIFO，不支持优先级、拖拽排序或批量重排。
- 取消复用 `canceled` 状态，没有新增 `failed` 数据库状态与迁移。
- 自动取消只写一条系统消息；如果用户希望“保留失败项等待手动重试”，需要后续改口径。
- 真实多端并发、Hub 重启、Worker 长暂停和 390px 视觉仍需人工点检。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 关键新增：
  - `apps/server/src/services/codeSendDispatcher.ts`：Hub 派活服务、原子领取、租约对账、取消与广播。
  - `apps/server/src/services/codeTurnContext.ts`：统一 `code.run_turn` 载荷、MCP 策略、模型档位、交接摘要。
  - `apps/server/tests/codeSendDispatcher.test.ts`：服务级 9 项。
  - `apps/server/tests/codeSendQueueAutoDispatch.test.ts`：真实 Worker + 终态自动推进 1 项。
- 关键修改：
  - `apps/server/src/routes/code.ts`：入队后自动派发；`/messages` 会话行锁；dedupe 分支不再重派 `sending`；共享载荷构造。
  - `apps/server/src/ws/workerHub.ts`：`onTurnTerminal`、`onWorkerOnline` 钩子；ack 只接受 `sending`。
  - `packages/worker/src/client.ts`：`code.queue_ack` 提前到 `ensure()` 之前。
  - `apps/web/src/hooks/useCodeSendQueue.ts`、`apps/web/src/App.tsx`：消费 `code.queue.updated`。
  - `apps/server/tests/codeSendQueueAck.test.ts`：改为验证空闲入队自动派发 + ack。
- 数据库：**无迁移**。
- 契约：
  - `code.run_turn` 字段不变。
  - `code.queue_ack` 语义不变，时机提前。
  - `code.queue.updated` 新增可选 `error`。
  - 新增可选 WorkerHub hooks：`onTurnTerminal`、`onWorkerOnline`。

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web，Vite 3.50s）
- `[自动]` `npm test` → 140 个测试文件 / 634 个用例全部通过（2026-12-12）
- `[自动]` 专项：
  - `npx vitest run apps/server/tests/codeSendDispatcher.test.ts` → 9/9
  - `npx vitest run apps/server/tests/codeSendQueueAck.test.ts` → 1/1
  - `npx vitest run apps/server/tests/codeSendQueueAutoDispatch.test.ts` → 1/1
  - `npx vitest run apps/web/tests/codeSendQueue.test.tsx` → 7/7
- **未执行**：真实多端并发、Hub 重启、Worker 暂停/回执丢失、390px 与深色模式人工点检。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - `codeSendDispatcher.ts` 的会话行锁、原子领取、`revertToQueued` 与 `resetIdleSessionIfNoRun` 是否存在锁泄漏或状态覆盖；
  - `code.ts` 的 `/messages` 事务锁顺序与 dedupe 分支；
  - `workerHub.ts` 的 `onTurnTerminal` 触发时机与重复终态；
  - `useCodeSendQueue.applyServerStatus` 的事件幂等与本地/服务端状态合并。
- 残余风险：
  - 服务端派发与前端 flush 仍会同时发生，但数据库原子领取 + 消息唯一键保证不重复执行；
  - 90 秒租约对极慢冷启动可能偏短，极端情况下会重试；Worker 侧 `clientMsgId` 去重是第二道防线；
  - 取消只保留一条系统消息，不提供“失败项手动重试”UI；
  - 单 Worker 限制未改变；
  - 真实环境仍需验证 PGlite 之外的 PostgreSQL 行锁/并发行为。

### 9. 发布顺序与回滚清单（上线前必读）

> 本批没有数据库结构变更，发布与回滚以应用版本为主。

#### 9.1 云端 Hub + Web（ARM64）

1. 常规发布前备份；本批不需要执行迁移。
2. Hub 与 Web 同一版本整包发布；Web 整份替换 `dist/`。
3. **发布后验证**：
   - 空闲入队会自动开始；
   - 运行中入队，A 结束后 B 自动开始；
   - 关闭前端后队列仍推进；
   - 双端并发只执行一次；
   - 重启 Hub 后队列恢复；
   - 连续失败 3 次取消并提示。
4. **回滚**：重新部署上一版 Hub + Web 整包；无数据库回滚动作。旧 Hub 不认识新 Worker 的 `queue_ack` 时机变化也不会报错；新 Worker 仍可正常执行任务。

#### 9.2 Tauri 桌面端 + 本地 Worker

1. 安装新版本安装包；已授权目录与本地设置不清空。
2. 启动后确认 Worker 在线、agy 可派活。
3. **回滚**：重新安装上一版安装包；旧 Worker 的 ack 时机较晚，新 Hub 的租约对账会兜底，不影响执行。

#### 9.3 安卓 APK

1. 按常规发布新 APK；本批主要影响排队条与服务端派活。
2. 首次打开确认排队条自动消失、取消提示可读、390px 不溢出。
3. **回滚**：重新安装上一稳定版 APK；云端数据不受影响。

#### 9.4 发布后 24 小时观察

- 是否出现同一排队消息被执行两次；
- 队列是否卡住不推进；
- Hub 重启后 `sending` 项是否按租约恢复；
- 取消提示是否重复刷屏；
- 前端排队条与服务端状态是否一致。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 完成第 3 节点检 1–8；点检 9 在目标设备执行。
- [ ] 真实多端并发、Hub 重启、Worker 暂停/回执丢失各验证一次。
- [ ] 队列取消后会话内系统提示可见，且不重复。
- [ ] 390px 与深色模式视觉点检通过。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。
- [ ] 确认 `01` 第 7 节验收标准逐条有证据。

### 11. 原型归档说明

- 本批复用现有会话内排队条与列表徽标，未新增 HTML 原型。
- 若后续要做独立队列面板，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - 派活与消息入库必须在同一会话行锁内完成，否则「服务端自动派发」和「前端 flush」会各派一次；
  - `code_send_queue` 的 `sending` 不是终态，必须有租约、运行快照判定和重试上限；
  - Worker ack 只表达“已接收”，应尽早发送；执行结果仍以 `code.stream` 终态为准；
  - 重试/取消时必须同步把“无真实运行”的 `running` 会话恢复为 `idle`，否则队列永远无法推进；
  - 前端保留 flush 作为兜底没问题，但 dedupe 分支不能再由客户端重派 `sending` 项；
  - 服务端状态事件（`code.queue.updated`）要由前端消费，否则排队条只能靠刷新消失。
