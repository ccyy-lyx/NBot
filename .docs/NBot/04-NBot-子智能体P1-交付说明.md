# NBot Code 子智能体 P1 交付说明

> 对应需求：`.docs/NBot/01-NBot-子智能体P1-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-子智能体P1-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-子智能体P1-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S5 已自测通过，全量 145 个测试文件 / 650 个用例；真实 Codex/Claude MCP 握手、`delegate_task`、双助手子任务、390px 与生产库迁移尚未由人完成，`wf-review` 尚未触发。完成第 3 节与第 10 节前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **主子会话**：Code 会话可以通过 `delegate_task` 把只读或可写任务派给子会话；子会话有独立时间线和状态。
- **等待中**：父会话等待子任务时显示「等待中」，不是运行中，也不是空闲。
- **结果回灌**：所有 awaited 子任务结束后，父会话自动继续并总结结果；不需要用户再点「继续」。
- **血缘与面板**：父会话线程内显示子任务卡片：标题、状态、耗时、结果/失败原因、只读/可写、停止、进入子会话。
- **可写串行**：同一父会话同时只运行 1 个可写子任务；只读子任务最多 3 个并行。
- **级联停止**：停父会话会取消所有未终态子任务；停单个子任务不影响其他。
- **重启恢复**：Hub 重启后 queued 子任务补派；running 但无运行快照的子任务标记中断并提示，不会永久等待。
- **审批聚合**：子会话审批保留子会话归属，父会话能看到聚合提示。

### 2. 启动与准备

1. 在目标数据库执行迁移：
   ```bash
   npm run db:migrate
   ```
   确认 `0040_code_subagents.sql` 已应用（新增列与 `code_subagent_runs` 表，均为增量）。
2. 更新并启动 Hub、Web 与 Worker（三端需要同版本或 Worker 至少包含本次 MCP 透传）。
3. 确认 `masterKey` 已配置（MCP token 使用它签名；未配置时 `nbot-code` 不会启用）。
4. 使用支持 MCP 的 Code 助手：
   - 优先验证 `codex-app-server`；
   - ACP 系助手（Claude / agy 等）按实际 MCP 支持情况验证；
   - OpenCode / Cursor / WorkBuddy / dsh 若运行时未接入 MCP，`delegate_task` 工具不会出现，这是已知降级。

### 3. 人工点检单

- [ ] **点检 1：真实 Codex `delegate_task`**
  - 在 Code 会话里让助手分析一个只读任务，并明确要求它调用 `delegate_task`；
  - 预期：工具出现在助手的工具列表；调用后父会话显示「等待中」和子任务卡片；子任务完成后父会话自动继续总结。
- [ ] **点检 2：ACP 助手（Claude 等）**
  - 用支持 MCP 的 ACP 助手重复点检 1；
  - 预期：同上；若工具不可见，记录该 runtime 不支持，不要伪造成功。
- [ ] **点检 3：两个只读子任务**
  - 让父会话派两个只读子任务，其中一个故意失败；
  - 预期：两个都终态后父会话一次性总结；失败原因清楚；已完成子任务不重复执行。
- [ ] **点检 4：可写子任务串行**
  - 派两个允许写的子任务；
  - 预期：同一时间只运行一个，第二个在前一个终态后自动开始；不出现父子/兄弟同时改同一目录。
- [ ] **点检 5：停父/停子**
  - 父会话等待中，点「停止全部」；再单独停一个子任务；
  - 预期：停父取消全部未终态子任务；停单个只影响自己。
- [ ] **点检 6：刷新与 Hub 重启**
  - 等待中刷新页面；再重启 Hub；
  - 预期：「等待中」、子任务卡片、父子关系仍在；queued 子任务补派；running 无快照子任务中断并提示；不重复执行已完成工具。
- [ ] **点检 7：子会话审批**
  - 让可写子任务触发审批；
  - 预期：审批卡保留子会话归属，父会话有聚合提示；批准/拒绝只影响该子任务。
- [ ] **点检 8：手机与深色模式**
  - 390px 手机与深色模式下检查等待中徽标、子任务卡片、停止按钮、血缘跳转；
  - 预期：不横向溢出，状态色可辨，按钮可点。
- [ ] **点检 9：生产库迁移**
  - 在独立测试库执行 `npm run db:migrate`；
  - 预期：`0040` 只新增列/表；历史会话父子字段为空；主列表不返回子会话；旧会话可正常打开。
- [ ] **点检 10：独立审查**
  - 运行 `/wf-review 审查 @.docs/NBot/03-NBot-子智能体P1-实现切片计划.md 当前待测模块`；
  - 预期：双轴审查通过，问题修复后再发布。

### 4. 测完后怎么回复

- **验收通过**：回复「子智能体 P1 验收通过」。
- **发现问题**：说明哪一步现象不对或贴报错/截图，我会在原地修复并复跑验证。
- **MCP 不可用**：请注明助手、runtime、错误信息；不要用“工具没出现”直接判定功能失败，先确认该 runtime 是否支持 MCP。

### 5. 已知边界

- P1 不做 worktree 隔离；可写子任务靠“同父串行”降低冲突，仍不能完全避免与父会话或其他会话同时改同一文件。
- 子会话没有独立 composer，不能在子会话里继续多轮对话；这是 P2。
- 单个子任务超时 30 分钟；超时后置失败并回灌父会话，不自动重试。
- 最大深度 2、单父总子任务 10 个、只读并行 3 个、可写并行 1 个。
- OpenCode/Cursor/WorkBuddy/dsh 的 MCP 注入待逐个验证；不支持时明确降级。
- 只看根 run 的完成通知；子任务完成不会误发根任务完成。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 关键新增：
  - `apps/server/drizzle/0040_code_subagents.sql`：父子字段、`code_subagent_runs`、`waiting_subagent` 约束。
  - `apps/server/src/services/subagentOrchestrator.ts`：创建/派发/等待/回灌/唤醒/级联停止/掉线/重启对账。
  - `apps/server/src/services/subagentToken.ts`：MCP 短时签名 token。
  - `apps/server/src/routes/codeMcp.ts`：`/api/v1/code/mcp` 的 initialize/tools/list/tools/call。
  - `apps/web/src/components/CodeSubagentPanel.tsx`：子任务面板。
- 关键修改：
  - `packages/shared/src/code.ts`：`waiting_subagent`、子任务/血缘 DTO。
  - `apps/server/src/routes/code.ts`：主列表排除子会话、subagents/lineage、abort 级联、等待中发送 409。
  - `apps/server/src/ws/workerHub.ts`：终态钩子先编排后队列；掉线钩子组合。
  - `packages/worker/src/client.ts`：`mcpServers` 透传与相对 URL 补全。
  - `packages/worker/src/runtime/codexAppServerRuntime.ts`：`nbot-code` 不受 MCP allowlist 禁用。
  - `apps/web/src/App.tsx`、`CodeThread.tsx`、`CodeWorkspaceList.tsx`：等待中/面板/事件刷新。
- 数据库：**新增迁移 0040**；只新增列/表，不改既有列语义。

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm test` → **145 个测试文件 / 650 个用例全部通过**（2026-12-12）
- `[自动]` 专项：
  - `codeSubagentSchema.test.ts` → 1/1
  - `subagentOrchestrator.test.ts` → 7/7
  - `codeSubagentMcp.test.ts` → 2/2
  - `mcpServers.test.ts` → 2/2
  - `codeSubagentPanel.test.tsx` → 3/3
  - `codeAgentActivity.test.tsx` → 4/4
- **未执行**：真实 Codex/Claude/OpenCode MCP 握手与 `delegate_task`；真实双助手子任务；生产库迁移；390px 与深色模式人工点检。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - `subagentOrchestrator.ts` 的父锁、派发上限、可写串行、终态幂等与 `reconcile`；
  - `codeMcp.ts` 的 token 校验、幂等键、越权/超限错误；
  - `workerHub.ts` 的终态钩子顺序与掉线组合；
  - `CodeThread.tsx` 等待中/排队交互是否会造成直接开轮次；
  - `0040` 迁移对历史会话与主列表的影响。
- 残余风险：
  - MCP 配置形状在真实 Codex/ACP 上未验证；`type/transport/url/headers` 字段可能需要按 runtime 调整；
  - 可写子任务没有 worktree 隔离，仍可能冲突；
  - 子任务超时只按 30 分钟结算，长任务可能被误判；
  - 重启对账只处理“running 且无 active_run_id 且 updated_at 超 2 分钟”的子任务，极端时序需真机验证；
  - 子会话审批聚合只做提示，未做父会话内直接操作。

### 9. 发布顺序与回滚清单

#### 9.1 数据库

1. 备份后执行 `npm run db:migrate`，确认 `0040` 已应用。
2. 只新增列/表；历史会话 `parent_session_id` 为空，主列表保持原样。
3. **回滚**：应用版本可回滚；数据库列/表建议保留（旧代码不读取新列），不要在生产库直接删表。

#### 9.2 云端 Hub + Web

1. Hub 与 Web 同版本整包发布。
2. **发布后验证**：等待中徽标、子任务面板、停止/进入子会话、子任务终态回灌。
3. **回滚**：重新部署上一版 Hub + Web；新表/列保留不影响旧代码。

#### 9.3 Tauri 桌面端 + Worker

1. 安装包含 MCP 透传的新版本；确认 Worker 在线。
2. **回滚**：安装上一版安装包；旧 Worker 不发送 `mcpServers`，新 Hub 的 `delegate_task` 不会出现，但普通 Code 会话不受影响。

#### 9.4 安卓 APK

1. 按常规发布；确认等待中徽标、子任务卡片、390px 布局。
2. **回滚**：安装上一稳定版 APK；云端数据不受影响。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 真实 Codex 调用 `delegate_task` 成功，父会话等待并自动继续。
- [ ] 至少一个 ACP 助手验证通过；不支持的 runtime 已记录。
- [ ] 两个只读子任务 + 一个失败子任务，父会话汇总正确。
- [ ] 两个可写子任务串行，无同时写。
- [ ] 停父级联停子、停单子不影响其他。
- [ ] 刷新/ Hub 重启后等待中与血缘恢复，不重复执行。
- [ ] 子会话审批在父会话有聚合提示。
- [ ] 390px 与深色模式点检通过。
- [ ] 生产库（或独立测试库）执行 `0040` 迁移。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。

### 11. 原型归档说明

- 本批复用现有 Code 线程卡片与状态色，未新增独立 HTML 原型。
- 若后续要做独立子任务中心或血缘图，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - 父子会话必须有会话级字段，不能只靠事件 `parent_id`；
  - `waiting_subagent` 必须加入所有活动会话查询，漏一处就会误回收/误派发；
  - 父会话等待时不能允许 `/messages` 直接开新轮次，否则父子并发写；
  - 可写子任务在没有 worktree 时只能靠“同父串行 + 父轮次结束再启动”降冲突；
  - 子任务终态回灌和父唤醒都要用幂等键，避免重启/重复事件重复执行；
  - MCP 内部工具 `nbot-code` 要绕过工作区 MCP allowlist，否则会被白名单误禁用；
  - 真实 MCP 握手必须真机验证，协议字段形状不能只靠单测推断。
