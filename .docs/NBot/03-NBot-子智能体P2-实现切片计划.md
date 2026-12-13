# NBot Code 子智能体 P2/P3 实现切片计划

> **工作区根**：`D:\works\workspace\myProject\NBot`
> **上游事实源**：
> - 需求：`.docs/NBot/01-NBot-子智能体P2-需求说明.md`
> - 方案：`.docs/NBot/02-NBot-子智能体P2-方案设计.md`
>
> **执行模式**：`auto`｜**Git 策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 执行禁区

- reviewer 必须强制只读；任何更高权限请求都降为 `readonly`。
- `reviewOfSessionId` 必须同根；越界、跨父、不存在一律拒绝。
- 可写子会话 worktree 失败只能回退主目录并提示，不得阻塞派发。
- 子会话有 queued 追问时父会话不得结算/唤醒。
- 子会话终态后追问不自动重新唤醒父会话，避免循环。
- 不改审批门禁、权限分级、消息终态、worktree 合并/清理语义。

---

## 2. 切片总览与进度账本

| 编号 | 切片标题 | 端 | 前置 | 人话效果 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | 数据模型 + reviewer 角色 + reviewOf 校验 | server / shared | P1 | 能派审查子任务；reviewer 强制只读；越界审查被拒绝 | 自测通过 | 2026-12-12；`0043` 迁移、role/verdict/reviewOf DTO、MCP 参数、reviewer 强制 readonly 与同根校验、reviewer 提示词/cwd；schema 与 orchestrator 测试通过 |
| S2 | 可写子会话自动 worktree | server / worker | S1 | 可写子任务在独立目录运行；失败回退主目录并提示 | 自测通过 | 2026-12-12；`services/codeWorktree.ts` 抽取并复用到新建会话；可写子任务派发前自动 worktree、失败回退；orchestrator 9/9、worktree schema 3/3 |
| S3 | 子会话追问与父唤醒延后 | server / web | S2 | 子会话可追问；有排队追问时父会话不提前总结 | 自测通过 | 2026-12-12；终态检查 queued 追问并延后结算；子会话按 id 拉取/身份条/返回父会话；子任务卡片追问入口；orchestrator 10/10、web 5/5 |
| S4 | reviewer 结论与 UI | server / web | S1、S3 | GO/NO-GO 落库、父会话汇总、卡片徽标 | 自测通过 | 2026-12-12；`parseReviewerVerdict`、verdict 落库、父会话 notice/唤醒汇总带结论；卡片审查/GO/NO-GO 徽标；orchestrator 11/11、panel 4/4、MCP schema 通过 |
| S5 | 全量回归 + 交付说明 + 人工验收 | 全仓 | S1–S4 | 全量通过；04 与 N 节验收清单同步 | 待人工测试 | 2026-12-12；`04-NBot-子智能体P2-交付说明.md`、`待人工测试清单.md` N 节；全量 153 文件 / 686 用例；typecheck/lint/build 通过 |

### 断点记录

| 字段 | 当前 |
| --- | --- |
| 最近停机模块与切片 | S1–S5 已完成；全量 153 文件 / 686 用例，进入人工验收 |
| 当前验收状态 | `待人工测试`（S5）；人工点检通过后再标 `已验收` |
| 审查状态 | `未触发`（建议下一步运行 `wf-review`） |
| 下一轮入口 | `S5 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 覆盖矩阵

| 条目 | 切片 |
| --- | --- |
| R-01 role 枚举/默认 worker | S1 |
| R-02 reviewer 强制只读 | S1 |
| R-03 reviewOf 同根校验 | S1 |
| R-04 reviewer cwd 优先目标 | S1、S4 |
| R-05 结构化 GO/NO-GO | S1、S4 |
| R-06 可写子 worktree/失败回退 | S2 |
| R-07 运行中追问排队 | S3 |
| R-08 queued 时父不结算 | S3 |
| R-09 终态后追问不重新唤醒 | S3 |
| R-10 子会话身份/返回父会话 | S3 |
| R-11 父汇总带结论 | S4 |
| R-12 既有权限/串行/上限/停止/对账 | 回归 |

---

## 4. 切片明细

### S1 数据模型 + reviewer 角色 + reviewOf 校验

1. **交付结果**：可声明 reviewer；reviewer 强制只读；reviewOf 同根校验；旧数据默认 worker。
2. **范围**：`0043_code_subagent_review.sql`、`code.ts` schema、shared DTO、MCP schema、`SubagentOrchestrator` 创建校验、测试。
3. **验收**：
   - 迁移新增 `role`、`verdict`、`review_of_session_id`；
   - `role=reviewer` 时 `permission_mode='readonly'`、`writable=false`；
   - reviewOf 指向兄弟/父会话可接受，跨根拒绝；
   - DTO 返回 role/verdict/reviewOfSessionId；
   - `codeSubagentReview.test.ts` 或现有 schema 测试通过。

### S2 可写子会话自动 worktree

1. **交付结果**：可写子会话派发前自动 worktree；失败回退主目录并提示。
2. **范围**：`services/codeWorktree.ts` 抽取、`routes/code.ts` 复用、`SubagentOrchestrator.dispatchOne`、测试。
3. **验收**：
   - 新建会话 worktree 行为不变；
   - 可写子任务调 `worktree.create` 成功后 child cwd 为 worktree；
   - 失败回退主目录、写系统消息、子任务继续；
   - reviewer/只读子任务不创建 worktree；
   - `worktreeManager.test.ts` 与 orchestrator 测试通过。

### S3 子会话追问与父唤醒延后

1. **交付结果**：子会话可追问；运行中排队；有 queued 时父不结算；子会话身份条与返回入口。
2. **范围**：`SubagentOrchestrator.onTurnTerminal`、`CodeSubagentPanel`、`CodeThread`、`App`、测试。
3. **验收**：
   - 子会话有 `code_send_queue.status='queued'` 时 `onTurnTerminal` 不结算；
   - 队列清空后的终态正常结算/唤醒；
   - 子会话顶部显示「子任务 · 返回父会话」；
   - 子任务卡片有「追问/继续对话」；
   - 子会话追问走自身发送队列，不打断当前轮。

### S4 reviewer 结论与 UI

1. **交付结果**：GO/NO-GO 落库、父汇总带结论、卡片徽标。
2. **范围**：`settleChild` verdict 解析、`maybeWakeParent` 汇总、`CodeSubagentPanel`、测试。
3. **验收**：
   - `VERDICT: GO` → `verdict='go'`；
   - `VERDICT: NO-GO` → `verdict='no_go'`；
   - 缺失 → null 且父汇总提示“未给出明确结论”；
   - 父汇总行含 `[审查 GO/NO-GO]`；
   - 卡片显示审查徽标与结论。

### S5 收尾

1. **交付结果**：全量通过；04 交付说明与 N 节验收清单；总账/清单同步。
2. **范围**：全仓 + `04-NBot-子智能体P2-交付说明.md`、`待人工测试清单.md` N 节。
3. **验收**：
   - `npm run typecheck && npm run lint`、`npm run build`、`npm test` 全绿。
   - 文档无占位符、无明文凭据。
   - 人工门禁：子会话追问、worktree、reviewer GO/NO-GO、失败回退、390px/深色、生产迁移 0043、`wf-review`。

---

## 5. 执行中变更与受阻登记

| 日期 | 切片 | 描述 | 覆盖条款 | 状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S5 | 新建 01/02/03；用户拍板 P2+reviewer、可写子任务自动 worktree、运行中追问排队 | 不覆盖；新增 | `仅记录(不改契约)` |
| 2026-12-12 | S1 | 已新增 `0043` 迁移、role/verdict/reviewOf DTO、MCP role/reviewOf、reviewer 强制 readonly 与同根校验、reviewer 提示词与目标 cwd；schema + orchestrator 测试 11/11 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | 已抽取 `services/codeWorktree.ts` 并复用到新建会话；可写子任务派发前自动 worktree，失败回退主目录并写提示；orchestrator 9/9、worktree schema 3/3 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | 子会话终态时检查 queued 追问并延后结算；App 按 id 拉取子会话并缓存、身份条/返回父会话、卡片追问入口；orchestrator 10/10、web 5/5 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已新增 reviewer verdict 解析/落库、父会话 notice 与唤醒汇总带 GO/NO-GO、卡片审查/结论徽标、MCP schema 断言；orchestrator 11/11、panel 4/4 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已新增 04 交付说明与 N 节验收清单；全量 153 文件 / 686 用例；typecheck/lint/build 通过；真实追问/reviewer/子 worktree/生产迁移待人工验收 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
