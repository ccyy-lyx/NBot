# NBot 止血优化批次实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游事实源**：
> - 排期清单：`.docs/NBot/参考材料/后续优化清单.md`（2026-12-09 第 2 批）
> - 相关需求：`.docs/NBot/01-NBot-需求说明.md` §3.10、黄金样例 2/6
> - 相关方案：`.docs/NBot/02-NBot-M9-Code工作区改版-方案设计.md`、`.docs/NBot/02-NBot-Code原生适配器-方案设计.md`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`
> **拍板日期**：2026-12-09｜**范围拍板**：用户指定先处理优化清单中 4 个「小而急」条目，完成后在清单底部标记已处理。
> **说明**：本批次只做止血与安全收口，不改变 Code 权限分级、审批语义与内置工作流零污染红线。

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查

| 角色/仓库 | 相对路径 | 当前分支 | 实际验证命令 | 与项目基线差异 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `npm run typecheck && npm run lint` | 无 |
| Worker 单测 | `.` | 同上 | `npx vitest run packages/worker/tests/<file>` | 无 |
| Server 单测 | `.` | 同上 | `npx vitest run apps/server/tests/<file>` | 无 |
| Web 组件测试 | `.` | 同上 | `npx vitest run apps/web/tests/<file>` | 无 |
| 生产构建 | `.` | 同上 | `npm run build` | 无 |

> 实查说明：工作区存在既有未提交改动（`.agents/rules/项目基线.md`、`.docs/NBot/01-NBot-需求说明.md`、`sidebarNav.test.tsx`、`scripts/start-code-worker.*` 等），**均非本批次产物**；本批次提交只包含 `git add` 明确列出的文件。

### 1.2 执行期禁区

- **Git**：每个子切片通过验证且脱敏检查无误后本地 `git commit`；全档禁止 `git push`、合并主干、强推、`git reset --hard`。
- **不是本批次范围**：Hub 持久队列 / 原生 steer、推送 outbox、断线宽限与续跑、worktree、FCM/Web Push。
- **红线**：不改 `packages/worker/src/approvalGate.ts` 审批语义；不向目标项目写 `.agents/` 或 `AGENTS.md`；不在日志/事件中落明文凭据。

---

## 2. 切片总览、6 态进度账本与断点续跑

### 2.1 进度账本

> 6 态：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`

| 编号 | 功能模块 | 切片标题 | 仓库/端 | 前置 | 做完你能看到/点到什么（人话） | 状态 | 验收证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 运行前置 | Windows 命令探测修复 | `packages/worker` | — | Windows 下 `codex` 不再被 npm 无扩展名 shim 抢占；真实 Codex 能启动，而不是 `JSONL_RPC_EXITED` | 待人工测试 | 2026-12-09：`npx vitest run packages/worker/tests/binaryDetect.test.ts` 2/2 通过；`codexAppServerRuntime.test.ts` 8/8 通过；`@nbot/worker` typecheck 通过 |
| S2 | M1 运行前置 | 主力电脑离线禁用新建/添加入口 | `apps/web` | — | 离线时「新建会话」「添加工作区」置灰并写明原因；在线自动恢复；历史浏览不受影响 | 待人工测试 | 2026-12-09：`codeOfflineGates.test.tsx` 4/4；`sidebarNav`/`codeWorkspaceRedesign`/`codeMobileUi`/`codeRuntimeUi` 20/20；`@nbot/web` typecheck 通过 |
| S3 | M2 运行中体验 | 运行中三选一 + 客户端排队（先止血） | `apps/web` | — | 运行中发消息先选「排队（默认）/ 打断并发送」；可看排队列表并删除；当前轮结束后按顺序自动发送 | 待人工测试 | 2026-12-09：`codeSendQueue.test.tsx` 4/4、`codeQueueComposer.test.tsx` 4/4；既有 Code UI 回归 19/19；`@nbot/web` typecheck 与定向 eslint 通过 |
| S4 | M2 运行中体验 | 审批/提问卡生命周期收口 | `apps/server` + `apps/web` | — | 停止会话或主力电脑断线时，审批卡与提问卡同时失效；再点批准返回 409；卡片不再「点了才失效」 | 待人工测试 | 2026-12-09：`codeQuestionLifecycle.test.ts` 1/1；`codeApprovals`/`codeCore` 回归 2/2；`@nbot/server` typecheck 通过 |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | M1/M2 全部（S1–S4），`auto` 模式整批交付 |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `未触发`（用户可运行 `wf-review`） |
| 本轮改动摘要与人工前置项 | 4 个止血项全部实现并自测；无数据库迁移、无外部账号依赖；真实 Codex 启动需在主力电脑上复验 |
| 已启用外部降级占位 / 遗留说明 | 无；Codex shim 修复已直接覆盖真实路径 |
| 下一轮续跑入口 | 人工验收 S1–S4；通过后标记 `已验收`。完整队列/steer 等后续项仍在优化清单 |
| 更新日期 | 2026-12-09 |

---

## 3. 需求覆盖矩阵

| 来源 | 条目 | 归属切片 | 备注 |
| --- | --- | --- | --- |
| 优化清单·Code 工具可观测性 | Codex 启动 shim 修复（前置 Bug） | S1 | 不改变其他 Agent 探测语义 |
| 优化清单·Code 工作区与多助手 | 主力电脑离线禁用「添加工作区 / 新建会话」 | S2 | 历史浏览/Diff/设置保持可用 |
| 优化清单·P1 | 运行中排队与插话（先止血） | S3 | Hub 持久队列、原生 steer 仍留后续 |
| 优化清单·P1 | 审批/提问卡生命周期收口 | S4 | 不引入超时自动批准 |
| 黄金样例 2/6 | 断线、拒绝、零改动 | S2、S4 | 断线立即失效，严格于「10 分钟 expired」 |
| 红线 3 | Code 权限分级与零误改 | S4 | 仅关闭卡片，不改审批决策 |
| 红线 4 | 内置工作流零污染 | S1–S4 | 全部切片不写目标项目目录 |

---

## 4. 切片契约（执行时必须遵守）

### S1 Windows 命令探测修复
- 新增纯函数 `rankCommandCandidates(paths: string[])`（`packages/worker/src/adapters/acpBase.ts` 导出）：
  - 去重后按可执行优先级排序：`.exe` > `.cmd`/`.bat` > 其他有扩展名 > 无扩展名（npm bash shim 常见）> `.ps1`。
  - `detectBinary` 在 Windows 用 `where` 的全部输出行参与排序，取第一名；macOS/Linux 行为不变（仍取 `which` 首行）。
- 保持现有行为：版本探测失败仍返回 `installed`，不因版本命令不支持而误判不可用。
- 不改 `.cmd` 启动方式：`JsonlRpcClient` / `AcpConnection` 已有 `cmd.exe /d /s /c` 包装。
- 验收：`where` 同时返回 `codex`（无扩展名）与 `codex.cmd` 时选中 `.cmd`；纯函数单测 + Windows 临时 PATH 集成单测通过。

### S2 主力电脑离线禁用新建/添加入口
- `Sidebar`：Code 模式且 `workerOnline === false` 时，「新建会话」按钮 `disabled`，保留可见，并显示一行 `主力电脑离线，连接后才能新建会话`。
- `CodeWorkspaceList`：新增 `workerOnline` 入参（默认 `true`）。离线时行尾「+」、菜单「在此工作区新建会话」、「暂无会话，点 + 新建」、底部「添加工作区」全部 `disabled`，顶部显示 `主力电脑离线，连接后才能添加工作区或新建会话`；工作区与会话列表仍可浏览。
- `CodeDraftSession`：离线时「添加第一个工作区」「添加」按钮 `disabled`，离线提示在无工作区时也可见。
- `App`：`handleNewCodeSession` 与打开「添加工作区」弹窗的入口在离线时直接 toast 拦截（防御式兜底），不新增网络请求。
- 在线恢复后所有入口自动可点；不缓存离线点击。

### S3 运行中三选一 + 客户端排队（先止血）
- 运行中（`running` / `waiting_approval`）时，输入条上方显示发送策略：`排队发送（默认）` / `打断并发送`；旁有「停止当前轮次」。
- 默认排队：发送进入前端队列，不调用 `sendCodeMessage`，不清空其他会话状态；草稿与附件按现有 ComposerBar 行为清空。
- 队列展示：`排队 N 条`，可展开查看每条首行摘要并逐条删除；队列只存前端内存，明确提示「刷新页面会丢失排队」。
- 自动发送：当前轮次收到 `done` / `error` 后，按 FIFO 顺序发送队首；发送成功才移除，失败保留并显示错误、暂停该会话自动重试，避免死循环。
- 打断并发送：沿用现有 `sendCodeMessage`（服务端/Worker 会中止旧轮次），文案必须明确「当前轮次会停止」，不得伪装成同轮插话。
- 停止：调用现有 `onAbort`；中止后不自动清空或发送队列（避免误发），由用户决定。
- 验收：连发 3 条排队 → 顺序各发送一次；删除第 2 条后第 3 条不会顶替其内容；`waiting_approval` 时不自动发送。

### S4 审批/提问卡生命周期收口
- `codeApprovals.ts` 新增内部函数 `closePendingQuestions(dbContext, clientHub, reason, sessionId?)`：
  - 同一事务内更新 `code_approvals` 与 `code_questions`（`status='closed'`、`closed_reason`、`answered_at=NOW()`）。
  - 提交后广播 `code.question.closed`（`questionId` / `codeSessionId` / `status` / `closedReason`）。
- `onSessionAborted`：审批置 `aborted`，提问置 `closed`，原因「会话已中止，提问失效」；删除会话复用同一钩子。
- `onWorkerOffline`：审批置 `interrupted_offline`，提问置 `closed`，原因「主力电脑离线，提问失效」。
- `App` 处理 `code.question.closed`：把对应卡片标记 closed（从待决列表消失），不伪造已回答。
- 不做：超时自动批准、10 分钟定时清扫（断线即时失效已更严格）、历史卡片删除。
- 验收：中止后两类卡 1 秒内失效；再次审批返回 409；断线后提问不可提交。

---

## 5. 变更记录与覆盖契约

> 仅状态为 `已拍板(覆盖契约)` 的条目可覆盖第 4 节；`仅记录(不改契约)` 不得改变边界。

| 日期 | 条目 | 状态 | 说明 |
| --- | --- | --- | --- |
| 2026-12-09 | 本批次立项 | 已拍板(覆盖契约) | 用户指定 4 项、auto 模式、完成后更新优化清单 |
