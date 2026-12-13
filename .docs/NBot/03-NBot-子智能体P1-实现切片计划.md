# NBot Code 子智能体 P1 实现切片计划

> **工作区根（换设备只改这一行）**：`D:\works\workspace\myProject\NBot`
> **上游唯一事实源**：
> - 需求说明：`.docs/NBot/01-NBot-子智能体P1-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-子智能体P1-方案设计.md`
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
- **保护禁区**：不改消息终态 `resolveFinalTurnText`、Code 审批门禁、权限分级、工作区守卫；不改 B2-5 的队列语义；不改 B2-2 的 Worker agy 队列。
- **项目特有红线摘要**：子会话权限不得超过父会话；子任务完成不得误发根任务完成通知；关键落库路径必须有集成测试。
- **本批特别约束**：可写子任务同父串行；不做 worktree；不支持 MCP 的助手要明确降级，不伪造工具。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 数据模型 | 父子字段 + 子任务表 + `waiting_subagent` + 主列表过滤 | server / shared | — | 子会话有父子关系；主列表不再混入子会话；状态枚举与查询识别等待中 | 自测通过 | 2026-12-12；`codeSubagentSchema.test.ts` 1/1；typecheck/eslint 通过 |
| S2 | M2 编排 | `SubagentOrchestrator` + 创建/派发/等待/回灌/级联停止 | server | S1 | 父会话派子任务后显示等待中；子任务完成后父会话自动继续；停父级联停子 | 自测通过 | 2026-12-12；`subagentOrchestrator.test.ts` 6/6；server 57 文件 / 161 用例；typecheck/eslint 通过 |
| S3 | M3 触发 | MCP `delegate_task` + token + Worker MCP 配置透传 | server / worker | S2 | 支持 MCP 的助手能真正调用 `delegate_task`；不支持时明确提示 | 自测通过 | 2026-12-12；`codeSubagentMcp.test.ts` 2/2、`mcpServers.test.ts` 2/2；typecheck/eslint 通过 |
| S4 | M4 前端 | 等待中徽标 + 子任务面板 + 血缘 + 停止 + 事件刷新 | web | S1、S2 | 列表/线程显示等待中；子任务卡片可看状态、详情、停止、进入子会话 | 自测通过 | 2026-12-12；`codeSubagentPanel.test.tsx` 3/3、`codeAgentActivity.test.tsx` 4/4；web 59 文件 / 319 用例；typecheck/eslint 通过 |
| S5 | M5 收尾 | 重启对账 + 全量回归 + 交付说明 + 人工验收 | 全仓 | S1–S4 | 刷新/重启不重复执行；总账/清单/04 同步；人工验收项列清 | 待人工测试 | 2026-12-12；`04-NBot-子智能体P1-交付说明.md`、`待人工测试清单.md` K 节；全量 145 文件 / 650 用例；typecheck/lint/build 通过 |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S1–S5 已完成；全量 145 文件 / 650 用例，进入人工验收 |
| 当前验收状态 | `待人工测试`（S5）；人工点检通过后再标 `已验收` |
| 当前关联审查报告状态 | `未触发`（建议下一步运行 `wf-review`） |
| 本轮改动摘要与人工前置项 | 新增重启对账、04 交付说明、K 节验收清单；真实 MCP/父子会话/写串行/390px 待人工点检 |
| 已启用外部降级占位 / 遗留说明 | MCP 注入仅覆盖 Codex app-server / ACP；不支持 runtime 明确降级；可写子任务无 worktree 隔离 |
| 下一轮续跑入口 | `S5 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目 | 归属切片 | 备注 |
| --- | --- | --- | --- |
| 规则 R-01 | `waiting_subagent` 状态 | S1、S2、S4 | 所有活动查询同步 |
| 规则 R-02 | 父子字段与血缘事实源 | S1、S2 | 会话级字段 |
| 规则 R-03 | `delegate_task` 触发与拒绝 | S3 | MCP |
| 规则 R-04 | 权限继承与不得提权 | S2、S3 | 服务端强制 |
| 规则 R-05 | 只读 3 并行、可写 1 串行 | S2 | FIFO |
| 规则 R-06 | 深度/总数/超时上限 | S2 | 默认口径 |
| 规则 R-07 | 父会话等待 | S2 | 父终态后 |
| 规则 R-08 | 自动唤醒与结果回灌 | S2 | 系统消息 + run_turn |
| 规则 R-09 | 子任务终态结算 | S2 | 完成/失败/取消/超时/掉线 |
| 规则 R-10 | 级联停止 | S2 | 停父停子 |
| 规则 R-11 | 不误发根完成通知 | S2、S4 | 只看根 run |
| 规则 R-12 | 幂等与恢复 | S2、S5 | 幂等键 + 对账 |
| 规则 R-13 | 审批聚合 | S2、S4 | 保留子归属 |
| 规则 R-14 | 子会话只挂父下 | S1、S4 | 主列表过滤 |
| 决策 D-01 | P1 包含 `delegate_task` | S3 | 用户拍板 |
| 决策 D-02 | 可写但串行 | S2 | 用户拍板 |
| 决策 D-03 | 子会话只挂父下 | S1、S4 | 用户拍板 |
| 决策 D-04 | 自动唤醒 | S2 | 用户拍板 |
| 黄金样例 1 | 只读子任务成功 | S2、S4 | — |
| 黄金样例 2 | 两子任务一成功一失败 | S2、S4 | — |
| 黄金样例 3 | 可写子任务串行 | S2 | — |
| 黄金样例 4 | 停父级联停子 | S2、S4 | — |
| 黄金样例 5 | 刷新/重启恢复 | S5 | — |

---

## 4. 切片明细

### S1 数据模型与契约

1. **交付结果（人话）**：子会话有父子关系，主列表不再混入子会话；会话状态能识别「等待中」。
2. **范围与依赖**：`apps/server/drizzle/0040_code_subagents.sql`、`packages/shared/src/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`；无前置。
3. **必读上下文清单**：
   - `01` 第 4–6 节；`02` 第 3 节。
   - 现有 `code_sessions` 查询：`apps/server/src/routes/code.ts` 的列表、状态、并发计数、归档/删除。
4. **关键模块与输入输出契约**：
   - 迁移新增 `code_sessions.parent_session_id/root_session_id/relationship_to_parent/delegated_from/depth` 与 `code_subagent_runs`。
   - `CodeSessionStatusSchema` 增加 `waiting_subagent`。
   - `CodeSessionDto` 增加父子字段与子任务计数。
   - 主列表默认 `parent_session_id IS NULL`；`includeSubagents=1` 时包含。
   - 所有 `status IN ('running','waiting_approval')` 的活动查询加入 `waiting_subagent`。
5. **改动边界与禁区**：只加列/表，不改既有列语义；历史会话 `root_session_id` 为空时按 `COALESCE(root_session_id, id)`。
6. **验收断言与测试接缝**：
   - `apps/server/tests/codeSubagentSchema.test.ts`：
     - 迁移可执行；父子字段与子任务表存在；
     - 主列表默认不返回子会话；`includeSubagents=1` 返回；
     - `waiting_subagent` 会话被并发计数/归档校验视为活动。
7. **验证命令与证据边界**：
   - `[自动]` `npx vitest run apps/server/tests/codeSubagentSchema.test.ts` → 全绿。
   - `[自动]` `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/server` → 退出码 0。

### S2 编排核心

1. **交付结果（人话）**：父会话派子任务后显示等待中；子任务完成后父会话自动继续；停父级联停子；可写子任务串行。
2. **范围与依赖**：`apps/server/src/services/subagentOrchestrator.ts`、`workerHub.ts` 钩子、`routes/code.ts` abort/创建/列表；前置 S1。
3. **必读上下文清单**：
   - `02` 第 4 节。
   - 现有 `CodeSendDispatcher`、`buildCodeRunTurnPayload`、`workerHub.onTurnTerminal`、`onWorkerOffline`。
4. **关键模块与输入输出契约**：
   - `createDelegatedTask`、`dispatchReadyChildren`、`onParentTurnTerminal`、`onChildTurnTerminal`、`cancelChildren`。
   - `workerHub.hooks.onTurnTerminal` 先编排、后队列派发。
   - 父 `waiting_subagent` 时 `CodeSendDispatcher` 视为 busy。
5. **改动边界与禁区**：不改消息终态；不改审批门禁；不自动重试失败子任务。
6. **验收断言与测试接缝**：
   - `apps/server/tests/subagentOrchestrator.test.ts`：
     - 创建子会话继承项目/权限；子权限不得高于父；
     - 只读 3 并行、可写 1 串行；
     - 父终态等待、子终态回灌、全部完成后唤醒；
     - 停父级联停子；失败/超时/掉线结算。
7. **验证命令与证据边界**：
   - `[自动]` 上述测试 → 全绿；typecheck/eslint 通过。

### S3 MCP `delegate_task` + Worker 注入

1. **交付结果（人话）**：支持 MCP 的助手能真正调用 `delegate_task` 派子任务；不支持的助手明确提示。
2. **范围与依赖**：`apps/server/src/routes/codeMcp.ts`、`services/subagentToken.ts`、`packages/worker/src/client.ts`、`runtime/types.ts`、`codexAppServerRuntime.ts`、`acpRuntime.ts`；前置 S2。
3. **必读上下文清单**：
   - `02` 第 5 节。
   - 现有 `mcpClient.ts`（Chat 客户端）与 `codexAppServerRuntime.ts` 的 `mcpServers`。
4. **关键模块与输入输出契约**：
   - `POST /api/v1/code/mcp`：`initialize` / `tools/list` / `tools/call`；
   - token 签名与校验；
   - `code.run_turn` 增加 `mcpServers`；Worker 相对 URL 补全；
   - 不支持 MCP 的 runtime 降级提示。
5. **改动边界与禁区**：token 不落库、不写日志；MCP 工具只对 Code 会话生效；不改 Chat MCP。
6. **验收断言与测试接缝**：
   - `apps/server/tests/codeSubagentMcp.test.ts`：
     - token 有效/过期/越权；
     - `initialize` / `tools/list` / `tools/call`；
     - 重复调用幂等；超限/非运行父会话拒绝。
   - Worker 测试：`resolveMcpServers` 相对 URL 补全。
7. **验证命令与证据边界**：
   - `[自动]` 上述测试 + typecheck/eslint。

### S4 Web 等待中 + 子任务面板 + 血缘

1. **交付结果（人话）**：父会话显示「等待中」和子任务卡片；能看状态、详情、停止、进入子会话；刷新后仍在。
2. **范围与依赖**：`apps/web/src/components/CodeSubagentPanel.tsx`、`CodeThread.tsx`、`CodeWorkspaceList.tsx`、`App.tsx`、`lib/api.ts`；前置 S1、S2。
3. **必读上下文清单**：
   - `02` 第 7 节。
   - 现有 `CodeThread` 状态条、`CodeWorkspaceList` 徽标、`App.tsx` WS 分支。
4. **关键模块与输入输出契约**：
   - `waiting_subagent` 徽标/状态条；
   - 子任务面板与血缘；
   - `code.subagent.updated` / `code.subagent.completed` 消费；
   - 停止全部/单个停止。
5. **改动边界与禁区**：子会话不进主列表；不改普通 Code 会话布局；不做子会话 composer。
6. **验收断言与测试接缝**：
   - `apps/web/tests/codeSubagentPanel.test.tsx`：
     - 等待中徽标；卡片状态色；停止回调；进入子会话；空态。
7. **验证命令与证据边界**：
   - `[自动]` 上述测试 + typecheck/eslint。

### S5 重启对账 + 收尾

1. **交付结果（人话）**：刷新/重启后等待中与父子关系仍在；已完成子任务不重复执行；总账/清单/04 同步。
2. **范围与依赖**：全仓；前置 S1–S4。
3. **必读上下文清单**：`01` 第 7 节、`02` 第 4.7 节、既有 04 模板。
4. **关键模块与输入输出契约**：
   - `orchestrator.reconcile()` + `onWorkerOnline`；
   - `04-NBot-子智能体P1-交付说明.md`、`待人工测试清单.md` K 节。
5. **改动边界与禁区**：只改文档与必要测试；不把未验证项写成已完成。
6. **验收断言与测试接缝**：
   - `npm run typecheck && npm run lint`、`npm run build`、`npm test` 全绿；
   - 文档核对无占位符、无明文 token。
7. **验证命令与证据边界**：
   - `[自动]` 上述命令；
   - `[人工]` 真机：父派只读/可写子任务、等待/回灌、级联停止、刷新/重启、390px。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S5 | 新建 B2-1 需求/方案/切片计划；用户拍板：P1 包含 `delegate_task`、可写子任务同父串行、子会话只挂父下、完成后自动唤醒 | 不覆盖；`01`/`02` 新增 | `仅记录(不改契约)` |
| 2026-12-12 | S1 | 已新增 `0040` 迁移、`code_sessions` 父子字段、`code_subagent_runs`、`waiting_subagent` 状态、主列表默认排除子会话、活动查询同步；`codeSubagentSchema.test.ts` 1/1；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | 已新增 `SubagentOrchestrator`：创建子会话/继承权限、只读 3 并行、可写 1 串行、父终态等待、子终态回灌、全部完成后自动唤醒、级联停止、Worker 掉线结算；新增 subagents/lineage 接口；`subagentOrchestrator.test.ts` 6/6；server 57 文件 / 161 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | 已新增 nbot-code Streamable HTTP MCP（initialize/tools/list/tools/call）、短时签名 token、`mcpServers` 下发与 Worker 相对 URL 补全、nbot-code 不受 MCP allowlist 禁用；`codeSubagentMcp.test.ts` 2/2、`mcpServers.test.ts` 2/2；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已新增等待中徽标/提示条、`CodeSubagentPanel`、停止/进入子会话、`code.subagent.updated` / `code.subagent.completed` / `code.session.status` 消费；等待子任务时发送改走排队；`codeSubagentPanel.test.tsx` 3/3、`codeAgentActivity.test.tsx` 4/4；web 59 文件 / 319 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已新增 `reconcile`（queued 补派、running 无快照置中断、终态唤醒）与启动/Worker 上线对账；新增 `04` 交付说明、待测清单 K 节；全量 145 文件 / 650 用例；typecheck/lint/build 通过；真实 MCP/父子会话/写串行/视觉待人工验收 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
