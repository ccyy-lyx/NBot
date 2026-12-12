# NBot Code 子智能体 P2/P3（子会话交互 + reviewer + 可写 worktree）交付说明

> 对应需求：`.docs/NBot/01-NBot-子智能体P2-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-子智能体P2-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-子智能体P2-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S5 已自测通过，全量 153 个测试文件 / 686 个用例；真实子会话追问、reviewer GO/NO-GO、可写子 worktree、390px/深色模式与生产库迁移尚未由人完成，`wf-review` 尚未触发。完成第 3 节与第 10 节前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **子会话可追问**：从父会话的子任务卡片点「追问」进入子会话；子会话有自己的输入框和历史。
- **运行中排队**：子会话运行中追问会进入该子会话队列，当前轮结束后自动继续，不打断工具。
- **父会话不提前总结**：子会话还有排队追问时，父会话继续等待；队列清空后的终态才回灌/唤醒。
- **子会话身份与返回**：子会话顶部显示「子任务 · 父会话《标题》」，可一键返回父会话。
- **可写子任务自动隔离**：可写子任务在独立 worktree 运行；创建失败回退主目录并提示。
- **reviewer 审查**：`delegate_task` 可声明 `role=reviewer`，强制只读；输出 `VERDICT: GO` / `VERDICT: NO-GO`。
- **审查结论汇总**：reviewer 结论落库，父会话系统消息和唤醒汇总带 `[审查 GO]` / `[审查 NO-GO]`；卡片显示审查与结论徽标。
- **审查同根限制**：`reviewOfSessionId` 只能指向同一根任务下的会话，越界拒绝。

### 2. 启动与准备

1. 在目标数据库执行迁移：
   ```bash
   npm run db:migrate
   ```
   确认 `0043_code_subagent_review.sql` 已应用（只新增列）。
2. 更新 Hub 与主力电脑 Worker 到同一版本。
3. 可写子任务需要 Worker 本机 `git` 可用，且 `%NBOT_HOME%` 可写。
4. reviewer 需要所选助手支持正常只读执行；不支持时按普通失败提示，不会自动降级写入。

### 3. 人工点检单

- [ ] **点检 1：子会话追问。** 父会话派只读子任务；运行中进入子会话追问；预期追问排队，当前轮结束后继续，父会话仍等待。
- [ ] **点检 2：父会话不提前总结。** 子会话有排队追问时观察父会话；预期父会话不进入总结，直到子会话队列清空后的终态。
- [ ] **点检 3：返回父会话。** 子会话顶部点「返回父会话」；预期回到父会话，父子历史都在。
- [ ] **点检 4：可写子任务隔离。** 派两个可写子任务；预期各自独立 worktree、同父串行，主目录不被直接修改。
- [ ] **点检 5：worktree 失败回退。** 用非 Git/不可写路径制造失败；预期子任务回退主目录继续，系统提示原因。
- [ ] **点检 6：子 worktree 合并/清理。** 进入子会话 worktree 面板合并/清理；预期复用 B2-3 安全规则。
- [ ] **点检 7：reviewer GO。** 派 `role=reviewer` 审查同根 worker；预期 reviewer 只读，输出 GO，父会话汇总显示 GO。
- [ ] **点检 8：reviewer NO-GO。** reviewer 输出 NO-GO + 问题；预期父会话汇总显示 NO-GO 与问题摘要。
- [ ] **点检 9：跨根审查拒绝。** 用另一根任务的会话 id 作为 reviewOf；预期拒绝并说明原因。
- [ ] **点检 10：子会话终态后继续对话。** 父会话已汇总后再次进入子会话提问；预期正常回答，但不自动重新唤醒父会话。
- [ ] **点检 11：390px/深色模式。** 检查子任务卡片、审查/GO/NO-GO 徽标、子会话身份条、追问按钮；预期不横向溢出、可点。
- [ ] **点检 12：生产库迁移 0043。** 在独立测试库执行 `npm run db:migrate`；预期只新增 role/verdict/review_of_session_id，历史数据默认 worker。
- [ ] **点检 13：独立审查。** 运行 `/wf-review 审查 @.docs/NBot/03-NBot-子智能体P2-实现切片计划.md 当前待测模块`。

### 4. 测完后怎么回复

- **验收通过**：回复「子智能体 P2 验收通过」。
- **发现问题**：说明哪一步现象不对，或贴子任务/审查消息、`git status`、报错截图，我会在原地修复并复跑验证。
- **真机测试前请备份**：可写子任务会创建 worktree；合并/清理仍按 B2-3 规则，建议先在测试仓库验证。

### 5. 已知边界

- 本批做到 P2 + reviewer；完整 lead/author/integrator 团队编排不在本批。
- 不自动拆解任务、不自动合并子 worktree、不自动修审查问题。
- reviewer 结论依赖模型按提示输出 `VERDICT`；缺失时显示“未给出明确结论”，不伪造结论。
- reviewer 只读是权限与提示词双重约束；provider 自身异常仍可能报错，但不会获得写权限。
- 子会话终态后继续对话不会自动重新唤醒父会话，避免无限循环。
- 多 Worker/跨机委派不在本批。
- 子任务仍受 P1 的深度 2、单父 10 个、只读 3 并行、可写 1 串行、30 分钟超时上限。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 关键新增：
  - `apps/server/drizzle/0043_code_subagent_review.sql`：role/verdict/review_of_session_id。
  - `apps/server/src/services/codeWorktree.ts`：worktree 创建/回退共享 helper。
  - `apps/web/src/components/CodeChildSessionBanner.tsx`：子会话身份条。
- 关键修改：
  - `packages/shared/src/code.ts`：`CodeSubagentRole` / `CodeSubagentVerdict` / DTO 字段。
  - `apps/server/src/services/subagentOrchestrator.ts`：reviewer 强制只读、同根校验、reviewer 提示词/目标 cwd、可写子任务 worktree、queued 追问延后结算、verdict 解析与父汇总。
  - `apps/server/src/routes/codeMcp.ts`：`delegate_task` 增加 role/reviewOfSessionId。
  - `apps/server/src/routes/code.ts`：新建会话复用 worktree helper；lineage DTO 补齐 role/verdict。
  - `apps/web/src/App.tsx`、`CodeThread.tsx`、`CodeSubagentPanel.tsx`、`lib/api.ts`：子会话按 id 拉取、身份条/返回、追问入口、审查/GO/NO-GO 徽标。
- 数据库：**新增迁移 0043**；只新增列。

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm test` → **153 个测试文件 / 686 个用例全部通过**（2026-12-12）
- `[自动]` 专项：
  - `subagentOrchestrator.test.ts` → 11/11（reviewer 只读/同根、worktree、queued 延后、verdict）
  - `codeSubagentSchema.test.ts` → 1/1（0043 默认值）
  - `codeSubagentMcp.test.ts` → 2/2（工具 schema role/reviewOf）
  - `codeSubagentPanel.test.tsx` → 4/4（审查/GO/NO-GO/追问）
  - `codeChildSessionBanner.test.tsx` → 2/2（身份条/返回）
  - `codeWorktreeSchema.test.ts` → 3/3（新建会话 worktree 行为不变）
- **未执行**：真实 reviewer 模型输出 GO/NO-GO、真实可写子 worktree 合并/清理、真实运行中追问队列、生产库 0043 迁移、390px/深色模式。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - reviewer 强制只读是否覆盖所有创建路径；reviewOf 同根校验是否可绕过；
  - reviewer cwd 是否正确指向被审查 worktree；路径授权是否同步；
  - 可写子 worktree 创建失败回退是否仍能派发；重试是否重复创建；
  - `onTurnTerminal` queued 检查是否会因 ack 延迟永久等待；
  - verdict 解析与父汇总是否重复/遗漏；
  - 子会话按 id 拉取/缓存是否泄漏到主列表；
  - 0043 迁移对历史数据影响。
- 残余风险：
  - reviewer 输出格式依赖模型遵循提示；缺失时无法自动判定；
  - 子 worktree 不会自动合并，需用户进入子会话操作；
  - 运行中追问只检查 `queued`，若队列项长期停留在 `sending` 可能由 B2-5 租约恢复处理；
  - 父会话已唤醒后的子会话追问不重新唤醒父会话，用户需手动查看；
  - 同父可写仍串行，吞吐受限；
  - provider-native subagent 事件仍是展示，不参与本轮父子会话编排。

### 9. 发布顺序与回滚清单

#### 9.1 数据库

1. 备份后执行 `npm run db:migrate`，确认 `0043` 已应用。
2. 只新增列；历史子任务 `role='worker'`、`verdict=NULL`、`review_of_session_id=NULL`。
3. **回滚**：应用版本可回滚；列建议保留。回滚前先处理运行中的 reviewer/子任务。

#### 9.2 云端 Hub + Web

1. Hub 与 Web 同版本整包发布。
2. **发布后验证**：子会话追问、审查徽标、返回父会话、queued 延后父唤醒。
3. **回滚**：重新部署上一版 Hub + Web；新列保留不影响旧代码。

#### 9.3 Tauri 桌面端 + Worker

1. 安装新版本；确认 `git`、`%NBOT_HOME%` 可写。
2. **回滚**：安装上一版安装包；旧 Worker 不支持新子任务 worktree 时，Hub 会按失败回退/提示（建议同时回滚 Hub）。

#### 9.4 安卓 APK

1. 按常规发布；检查 390px 子任务卡片/审查徽标。
2. **回滚**：安装上一稳定版 APK；云端数据不受影响。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 子会话追问运行中排队，父会话不提前总结。
- [ ] 子会话身份条/返回父会话可用。
- [ ] 可写子任务自动 worktree；失败回退主目录并提示。
- [ ] 子 worktree 合并/清理复用 B2-3 规则。
- [ ] reviewer 强制只读；GO/NO-GO 落库并在父会话汇总。
- [ ] 跨根 reviewOf 被拒绝。
- [ ] 子会话终态后追问不重复唤醒父会话。
- [ ] 390px 与深色模式可用。
- [ ] 独立测试库执行 `0043` 迁移。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。

### 11. 原型归档说明

- 本批复用现有子任务卡片、Code 会话顶部与 composer，未新增独立 HTML 原型。
- 若后续做团队编排看板，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - reviewer 必须在权限层强制只读，不能只靠提示词；
  - reviewOf 必须做同根校验，否则会跨任务读代码；
  - reviewer cwd 要显式指向被审查 worktree，不能默认主目录；
  - 子会话有 queued 追问时不能结算父任务，否则父会话会提前总结；
  - 子会话不在主列表，前端必须按 id 单独拉取并缓存，不能回落到草稿页；
  - 可写子 worktree 创建失败必须回退主目录继续，不能阻塞整个父子任务；
  - worktree 创建逻辑要抽共享 helper，避免新建会话与子任务两套行为漂移；
  - 终态后追问不自动重新唤醒父会话，避免无限循环与重复汇总。
