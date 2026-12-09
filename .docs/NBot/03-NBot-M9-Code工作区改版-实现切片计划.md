# NBot M9 Code 工作区改版实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` §2.1、§3.6、§3.9、§4（D-06、D-11~D-14）、§6 黄金样例 2/5 与失败样例
> - 方案设计：`.docs/NBot/02-NBot-M9-Code工作区改版-方案设计.md`
> - 交互原型：`.docs/NBot/原型/code-mode-redesign.html`
> - 项目基线：`.agents/rules/项目基线.md`（红线 #3 已按 2026-12-09 拍板更新）
> **拍板记录（2026-12-09）**：新会话默认完全访问；工作区内免审批、工作区外本次/总是/不允许；总是允许按工作区隔离、精确匹配、可撤销；Agent 中途可切换并交接摘要；手机端本轮适配。
> **执行模式**：建议按项目基线 `default_exec_mode: auto`（全自动实现 + 内部自审 + 修复）；最终开工前请主人确认。**Git 策略**：`slice-auto`，只在功能分支本地提交，严禁 `git push` / 合并主干 / 强推。

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查

| 角色 | 相对路径 | 当前分支 | 实际验证命令（核实状态/执行者） | 与项目基线的差异 |
| --- | --- | --- | --- | --- |
| 单仓 Monorepo | `.` | `feat/conversation-menu`（需先切出 `feat/code-workspace-redesign`） | `[已核实]` `[自动]` `npm run typecheck` | 基线写「Git 待初始化」已过期；本计划开工前切新分支，其他不动 |
| 单元/集成测试 | `.` | 同上 | `[已核实]` `[自动]` `npm test` | 使用 PGlite 内存库跑真实 SQL；真实 PG 迁移另做人工验证 |
| 生产构建 | `.` | 同上 | `[已核实]` `[自动]` `npm run build` | 无 |
| 数据库迁移 | `.` | 同上 | `[已核实]` `[自动]` `npm run db:migrate`（真实 PG 人工） | 新迁移必须可在 PGlite 与 PostgreSQL 16 执行 |
| 语法/风格 | `.` | 同上 | `[已核实]` `[自动]` `npm run lint` | 无 |

### 1.2 本次执行禁区

- **Git**：先切 `feat/code-workspace-redesign`；按 `slice-auto` 每个切片自测通过后本地提交；禁 `git push`、合并主干、强推、`reset --hard`。
- **安全**：不打印/提交明文密钥、Token、私钥、真实生产 IP；规则与审批审计中不得写入密钥内容。
- **保护文件**：不删改 `.agents/skills/**`、`AGENTS.md`；`.agents/rules/项目基线.md` 本轮只允许因红线 #3 口径更新（已由用户 2026-12-09 拍板），其他漂移先报告。
- **原型隔离**：`code-mode-redesign.html` 只作为视觉与交互基线，严禁直接拷进 `apps/` 生产源码。
- **兼容**：既有历史会话迁移为「需审批」，不静默改成完全访问；旧审批卡与旧接口继续可用。

---

## 2. 切片总览、6 态进度账本与断点续跑

> **6 态**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。

| 编号 | 分组 | 切片标题 | 端 | 前置 | 做完能看到/点到什么（人话） | 状态 | 验收证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | 数据底座 | 共享契约 + 迁移 + 审计表 | `packages/shared` + `apps/server` | — | 数据库能存权限模式/模型/规则/交接摘要；历史会话仍是需审批；类型检查通过 | 自测通过 | 2026-12-09 · PGlite 依次执行 0001/0005/0006/0013/0014 并插入 opencode 会话、规则、区外审批成功；`codeCore.test.ts` 1/1；`npm run typecheck` 通过 |
| S2 | 服务端 | 工作区/会话设置/规则/审批 API | `apps/server` | S1 | 新会话可带 Agent/模型/思考/权限；规则可按工作区列出/撤销；审批可本次/总是/不允许 | 自测通过 | 2026-12-09 · `codePermissions.test.ts` 1/1（释放 dev 内存后 PGlite 通过）；`codeCore`/`codeApprovals` 2/2；`typecheck`/`lint` 通过；覆盖会话设置、规则列表/撤销、审计 |
| S3 | 本地 Worker | 权限引擎：区内免审批、区外三选一、规则命中 | `packages/worker` | S1/S2 | 完全访问下区内写文件/跑命令直接执行；区外挂起；总是允许后同一工作区不再问 | 自测通过 | 2026-12-09 · 新增 `permissionPolicy.test.ts` 3/3；`approvalGate.test.ts` 2/2、`workerCore.test.ts` 4/4；`typecheck`/`lint` 通过；覆盖区内自动落盘、区外挂起批准、规则命中免问、只读拒绝、命令路径启发式 |
| S4a | 本地 Worker + 服务端 | Agent 切换 + 摘要交接 | `packages/worker` + `apps/server` | S2/S3 | 会话中途切 Agent，消息保留，系统提示摘要已交接；运行中/待审批禁止切换 | 自测通过 | 2026-12-09 · `codeAgentSwitch.test.ts` 1/1；摘要含原任务/已批准改动；切换写 handoff、系统消息与 `agent_switched` 审计；`typecheck`/`lint` 通过 |
| S4b | 本地 Worker + 服务端 | 模型能力 + 思考强度探测 | packages/worker + pps/server | S4a | 模型列表/思考强度来自对应 Agent；取不到显示默认/不可用原因 | 已验收（原生适配器 S15，2026-12-09） | 原生能力目录合并 agents_status；Hub capabilities 接口与模型/强度校验；Web 弹层复用；codeRuntimeFoundation 1/1、codeRuntimeUi 4/4、全仓 typecheck/lint/build 通过；commit 805b1c2 + 9889a1d |
| S5 | Web 桌面端 | 模式切换 + 工作区侧栏 + 新会话页 | `apps/web` | S2 | 顶部下拉切聊天/编程；左侧工作区+会话；工作区 + 新建会话；工作区首条消息后锁定 | 自测通过 | 2026-12-09 · 新增 `codeWorkspaceRedesign.test.tsx` 4/4（模式切换、折叠/行尾+、添加工作区、首条消息创建+锁定、离线禁用）；Web 全量 16 文件/62 用例通过；`typecheck`/`lint` 通过 |
| S6 | Web 桌面端 | Agent/模型/思考/权限 + 规则 + 区外审批卡 | `apps/web` | S3/S4/S5 | 模型弹层可选 Agent/模型/强度/权限；规则按工作区筛选/撤销；区外卡三按钮 | 自测通过 | 2026-12-09 · 新增 `codeAgentSettings.test.tsx` 8/8（三档权限、模型 fallback、区外三按钮、总是允许规则刷新、不允许零改动、规则筛选/撤销、Agent 切换成功/失败/待审批锁）；Web 全量 17 文件/70 用例通过；`typecheck`/`lint`/`vite build` 通过 |
| S7 | Web 手机端 | 抽屉 + 底部弹层 + 全宽审批 + 两行输入条 | `apps/web` | S6 | 手机上汉堡开抽屉、模型/工作流底部弹层、审批卡全宽、输入条两行 | 自测通过 | 2026-12-09 · 新增 `codeMobileUi.test.tsx` 7/7（390px 抽屉开关/选会话自动收起、模型/工作流/工作区底部弹层、区内/外审批卡全宽、输入条 flex-wrap、离线禁用、桌面不回归）；Web 全量 18 文件/77 用例通过；`typecheck`/`lint` 通过 |
| S8 | 回归与交付 | 兼容回归 + 7 助手真机验收 + 文档 | `.` | S7 | 全仓测试/构建通过；7 助手真机清单；README/02/03 更新；无 push | 已验收（用户 2026-12-09 确认按当前结果收口；7 助手真机后补） | 2026-12-09 · 自动化全绿：`typecheck`/`lint`/`build`；web 18/77、server 16/29、worker 3/9；PGlite 14 个迁移。测试服已部署 M9：外网 `https://nbot.liuyanxin.top` 200、前端资源 `index-9czCichk.js` 200、真实 PostgreSQL 已应用 `0013_opencode_agent.sql`/`0014_code_permissions.sql`，三张新表存在，2 用户/3 会话数据完好；备份 `/opt/nbot/backup-m9-.sql.gz`。保留后续项：7 助手真实问答/写入（Codex/Claude 当前仅只读 CLI，写入需 ACP 二进制；WorkBuddy 缺 `codebuddy`），用户已确认后补 |

### 2.1 断点续跑记录（执行期维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S8 已按用户确认收口为 `已验收`；真实测试服部署、PostgreSQL 0013/0014、自动化回归均通过；7 助手真机保留后补 |
| 当前验收状态 | `已验收`（用户 2026-12-09 确认按当前结果收口，7 助手真机后补） |
| 关联审查报告 | 未开始（无 `审查/最新审查.md` 阻塞项） |
| 本轮改动摘要 | 模式切换、工作区、完全访问、区外三选一、按工作区规则、Agent 切换摘要、手机端、S8 回归与测试服部署 |
| 外部降级/遗留 | 7 助手真实问答/写入后补；Codex/Claude 当前仅只读 CLI，写入需 ACP 二进制；WorkBuddy 缺 `codebuddy`；S4b 模型能力待原生适配器 S15 |
| 下一轮入口 | 无待开工 M9 切片；后续 7 助手真机与 S4b 按原生适配器 S15 跟踪 |
| 更新日期 | 2026-12-09 |

---

## 3. 需求与设计覆盖矩阵

| 来源 | 条目 | 归属切片 | 备注 |
| --- | --- | --- | --- |
| 01 §3.9-1 | 顶部聊天/编程模式切换 | S5 | 路由 `/` 与 `/code`，侧栏内容随模式切换 |
| 01 §3.9-2 | 工作区添加、折叠、行尾 +、空态 | S5 | 复用 `authorized_projects` |
| 01 §3.9-3 | 新会话页 Agent/模型/强度/权限/wf；工作区首条消息后锁定 | S2/S5/S6 | 草稿不落库，首条消息创建 |
| 01 §3.6-3 / D-06 / D-11 | 完全访问区内免审批；区外本次/总是/不允许；规则按工作区隔离可撤销 | S1/S2/S3/S6 | Worker 硬阻塞 + 服务端规则 |
| 01 §3.9-4 / D-12 | Agent 中途切换 + 摘要交接 | S4a/S6 | pending 审批时禁止切换 |
| 01 §3.9-5 / D-13 | 手机端抽屉/底部弹层/全宽审批 | S7 | 390px 视口测试 |
| 01 §3.9-5 / D-13 | 手机端抽屉/底部弹层/全宽审批 | S7 | 390px 视口测试 |
| 01 §3.9-6 | 历史会话默认需审批；新会话默认完全访问 | S1/S2/S8 | 迁移默认 approval + API 默认 full |
| 01 §3.6-2 | 同目录多会话并发提示 | S5/S8 | 保留现有计数与横幅 |
| 01 §3.6-1 / 失败样例 | 离线禁用发送、断线中止、零误改 | S3/S8 | 保留并回归 |
| 01 §6 样例 5 | 模式/工作区/完全访问/规则/Agent/手机全链路 | S5~S8 | 最终验收脚本 |
| 02 §2.5.3 | 命令工作区外判定启发式 | S3 | 明确限制，UI 提示高风险用需审批 |

---

## 4. 切片明细

### S1 共享契约 + 数据库迁移 + 审计表

1. **交付结果（人话）**：系统能记住每个会话用的是完全访问/需审批/只读、哪个模型、什么思考强度；能存「总是允许」规则、审批审计和 Agent 交接摘要。历史会话保持原样（需审批）。
2. **范围与依赖**：`packages/shared` + `apps/server/src/db` + 迁移测试｜无前置。
3. **必读上下文**：01 §3.6/§3.9；02 §2.3；现有 `packages/shared/src/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/db/migrate.ts`。
4. **实施要点**：
   - 扩展 `CodeSessionDto`/创建/设置 DTO：`permissionMode`、`modelId`、`reasoningEffort`。
   - 扩展 `CodeAgentStatusDto`：`models`、`reasoningEfforts`、`modelListSource`、`modelListNote`。
   - 扩展 `CodeApprovalDto`：`scope`、`permissionMode`、`decisionKind`、`ruleId`。
   - 新增 `CodePermissionRuleDto`、`CodePermissionAuditDto`、`CodeAgentHandoffDto`。
   - 迁移：`code_sessions` 加字段并回填 `permission_mode='approval'`；`code_approvals` 加 scope/decision/rule 并回填 inside；新增 3 张表与索引。
   - 迁移必须在 PGlite 与 PostgreSQL 16 向前兼容；不得 DROP 旧列。
5. **验收**：
   - `npm run typecheck`、`npm run lint`、定向迁移测试通过；
   - 旧表/旧 DTO 字段仍可用；历史行 `permission_mode='approval'`；
   - 新表唯一索引 `(project_id, match_key) WHERE revoked_at IS NULL` 生效。
6. **风险/回滚**：DDL 只加不减；回滚只回应用版本，不 DROP 新列/表；开工前备份。

### S2 服务端：工作区/会话设置/规则/审批 API

1. **交付结果（人话）**：新建会话可以带上一页选的 Agent/模型/思考/权限；权限设置可中途改；「总是允许」规则能按工作区查看和撤销；审批接口能接本次/总是/不允许。
2. **范围与依赖**：`apps/server/src/routes/code.ts`、`codeApprovals.ts`、`packages/shared`｜S1。
3. **必读上下文**：02 §2.4；现有 `code.ts`、`codeApprovals.ts`、`workerHub.ts` 的 hooks。
4. **实施要点**：
   - `POST /code/sessions` 增加 `modelId/reasoningEffort/permissionMode` 校验；缺省 `full` + Agent 默认模型/强度。
   - `PATCH /code/sessions/:id/settings`；权限变更写审计。
   - `GET /code/permission-rules?projectId=&includeRevoked=`；`DELETE` 软撤销 + 审计 + 推 Worker `code.rules.sync`。
   - `POST /code/approvals/:id/decision` 扩展 `allow_once/always_allow/deny`，按 scope 校验；`always_allow` 事务内建规则 + `rule_id` + 审计。
   - `POST /code/sessions/:id/switch-agent`：pending 审批 409；生成摘要（可先留接口，S4 接 Worker）；写交接表与系统消息。
   - 审计写入 `code_permission_audit`；旧 inside 审批仍兼容。
5. **验收**：
   - 定向 API 测试覆盖：默认 full、设置校验、三种 outside 决议、always 事务、重复决议 409、撤销规则、按工作区过滤、审计、pending 审批时 switch 409。
   - 旧 `/code/status`、`/code/sessions`、`/code/approvals` 既有测试不回归。
6. **风险/回滚**：审批决议幂等与事务；规则创建失败不得把审批置 approved；用事务 + 条件更新。

### S3 Worker：权限引擎（区内免审批、区外三选一、规则命中）

1. **交付结果（人话）**：完全访问下助手在工作区内改文件/跑命令不再被打断；碰到工作区外路径会停下来等主人；主人选过「总是允许」后同一工作区同一操作不再问；只读会话直接拒绝写/命令。
2. **范围与依赖**：`packages/worker/src/approvalGate.ts`、`pathGuard.ts`、`client.ts`、`adapters/acpBase.ts`，新增 `permissionPolicy.ts`｜S1/S2。
3. **必读上下文**：02 §2.5；现有 ApprovalGate/PathGuard/ACP 权限回调；`code.approval_decision` 协议。
4. **实施要点**：
   - `resolveOperationScope`：文件 canonical/realpath；inside/outside；outside 不再 `assertAuthorized` 抛错。
   - `PermissionPolicy`：full/approval/readonly × inside/outside × 规则命中；返回 `auto-approve | ask-inside | ask-outside | deny`。
   - `ApprovalGate` 重构：inside full 直接落盘/放行；inside approval 挂起；outside 挂起并携带 scope/matchKey；`allow_once/always_allow` 视为 approve，`deny` 视为 reject；绝不能有超时。
   - 规则缓存：`code.rules.sync` 按工作区同步；命中规则直接放行并上报使用计数；撤销即时移除。
   - 命令 scope：按 02 §2.5.3 的路径 token 启发式；无法判定时保守归 outside；UI 提示高风险用需审批。
   - 审批 payload 增加 scope/matchKey/permissionMode；服务端入库与推送。
5. **验收**：
   - 单元测试：路径 inside/outside（盘符大小写/`..`/软链/不存在文件）、规则 per-workspace、权限矩阵、命令 token。
   - 集成：full inside 写文件直接落盘；outside 挂起；allow_once 落盘；always 建规则后第二次不弹；deny 零改动；readonly 拒绝；断线中止。
   - 现有 ApprovalGate 测试更新并通过。
6. **风险/回滚**：命令判定误判；保守归 outside，必要时提示改用需审批；PathGuard 的 canonical 逻辑复用，避免软链逃逸。

### S4a Worker + 服务端：Agent 切换 + 摘要交接

> S4b 模型能力/思考强度探测已拆出，待与原生适配器能力接口对齐后单独执行；本节只交付切换与摘要。
>
> 1. **交付结果（人话）**：同一个会话里可以从 Codex 切到 Claude Code，原来的消息还在，系统显示「已切换 Agent，摘要已交接」；新 Agent 能接着干；切失败会回到原 Agent。
2. **范围与依赖**：`packages/worker/src/adapters/*`、`client.ts`、`apps/server/src/routes/code.ts`、`packages/shared`｜S2/S3。
3. **必读上下文**：02 §2.4.2、§2.5.4；现有 7 个适配器与 `CodeAgentStatusDto`。
4. **实施要点**：
   - 适配器能力探测：模型列表、reasoningEfforts、是否支持模型切换；取不到时默认模型 + 原因。
   - Worker hello/心跳上报 models/capabilities；服务端 status 返回。
   - `buildHandoffSummary` 模板：原任务、当前状态、已改文件、待审批、工作区/权限/工作流、切换历史；4KB 截断；落 `code_session_handoffs` + 系统消息。
   - `code.switch_agent`：先起新会话，成功再停旧；失败保留旧；写审计；更新 session agent/model/ref。
   - 切换前 pending 审批 409；切换中 UI 状态「正在交接…」。
5. **验收**：7 个适配器契约测试；模型列表 fallback；切换成功/失败/pending 审批；消息保留；摘要无密钥；typecheck/test。
6. **风险/回滚**：新 Agent 启动失败时旧进程不能被提前杀掉；切换接口幂等（同一目标重复调用返回当前状态）。

### S5 Web 桌面端：模式切换 + 工作区侧栏 + 新会话页

1. **交付结果（人话）**：顶部下拉能在聊天/编程之间切；编程模式左侧是工作区 + 会话；工作区能添加、折叠、行尾 + 新建会话；新会话页能把工作区、Agent、模型、思考、权限、wf 都选好再发；首条消息后工作区锁定。
2. **范围与依赖**：`apps/web` 的 `Sidebar`、`App`、`AppShell`、`CodeThread`、新增 `CodeWorkbench/CodeDraftSession/CodeWorkspaceList`｜S2。
3. **必读上下文**：01 §3.9；02 §2.6；原型 `code-mode-redesign.html`；现有 `Sidebar.tsx`、`CodeThread.tsx`、`App.tsx` 路由。
4. **实施要点**：
   - `ModeSwitcher`：`/` 与 `/code` 路由；侧栏按模式渲染；新会话按钮按模式分流。
   - `CodeWorkspaceList`：工作区行、折叠、`...` 菜单、行尾 `+`、添加工作区弹窗（桌面原生选择器/网页路径）。
   - `CodeDraftSession`：草稿状态不落库；首条消息创建会话；工作区胶囊在草稿可切、创建后锁定；顶部锁提示。
   - 保留同目录多会话提示、离线禁用、历史浏览。
   - 原型视觉基线：浅色极简、圆角胶囊、黑白主按钮。
5. **验收**：
   - 组件/页面测试：模式切换、工作区添加/折叠/行尾 +、草稿切换工作区、首条消息后锁、离线禁用。
   - 既有聊天侧栏/群聊/归档不回归；`typecheck/lint/test` 通过。
6. **风险/回滚**：路由切换保留会话状态；旧 `/code` 深链继续可用；先做桌面，再做手机。

### S6 Web 桌面端：Agent/模型/思考/权限 + 规则 + 区外审批卡

1. **交付结果（人话）**：会话页的模型胶囊能选 Agent/模型/思考强度/权限；权限面板能看到当前工作区的「总是允许」规则并撤销；工作区外操作弹三按钮卡片；Agent 可中途切换。
2. **范围与依赖**：`apps/web` 的 `AgentModelPopover`、`PermissionRulesDialog`、`OutsideApprovalCard`、`CodeThread`｜S3/S4/S5。
3. **必读上下文**：02 §2.4/§2.6；原型；现有 `WorkerStatusPopover`、`ApprovalDiffCard`、`WorkflowSkillDropdown`。
4. **实施要点**：
   - Agent 列复用 7 助手状态；模型列按 Agent 的 models；思考强度按 capabilities；权限三选一；规则摘要/管理。
   - 规则弹窗按当前工作区/全部工作区筛选；撤销确认 + toast；撤销后刷新。
   - 区外审批卡：工作区外标签、Diff/命令、本次/总是/不允许；总是允许后提示并刷新规则；不允许零改动。
   - Agent 切换：pending 审批提示；切换中「正在交接…」；成功系统消息；失败回退。
   - 权限弹层文案：完全访问区内免审批、区外逐次；高风险命令建议需审批。
5. **验收**：UI 测试覆盖三档权限、三按钮、规则筛选/撤销、Agent 切换成功/失败/pending、模型 fallback；`typecheck/lint/test`。
6. **风险/回滚**：旧 `WorkerStatusPopover` 保留入口；旧 inside 审批卡仍可用。

### S7 Web 手机端：抽屉 + 底部弹层 + 全宽审批 + 两行输入条

1. **交付结果（人话）**：手机上左上角汉堡打开侧栏；模型/工作流/工作区是底部弹层；审批卡全宽；输入条分两行；核心流程和桌面一致。
2. **范围与依赖**：`apps/web` 响应式布局、`MobileCodeDrawer`、`MobileSheet`、`CodeThread`｜S6。
3. **必读上下文**：02 §2.6.3；原型手机端截图；现有手机端响应式样式。
4. **实施要点**：
   - `<900px` 抽屉 + 遮罩；顶部面包屑/锁/紧凑主机状态。
   - 模型/工作流/工作区 `fixed` 底部弹层，内部滚动；规则入口保留。
   - 审批卡全宽、按钮换行；输入条 `flex-wrap` 两行。
   - 离线/空态/错误态手机适配；不维护第二套业务逻辑。
5. **验收**：390px 视口组件测试；抽屉开关、底部弹层、审批三按钮、输入条、离线禁用；桌面不回归。
6. **风险/回滚**：断点样式隔离；桌面宽屏不受影响。

### S8 回归、7 助手真机验收与交付

1. **交付结果（人话）**：全仓自动化与构建通过；7 个真实助手各跑一次；文档与原型一致；没有明文密钥；给出人工验收步骤。
2. **范围与依赖**：全仓｜S7。
3. **必读上下文**：01 §6 样例 5/失败样例；02 §2.9；`04-测试部署说明.md`。
4. **实施要点**：
   - 全量 `typecheck/lint/test/build`；PGlite 迁移 + 真实 PostgreSQL 迁移。
   - 7 助手真机：Codex/Claude/Cursor/WorkBuddy/agy/dsh/OpenCode 各 1 次只读问答 + 1 次工作区内写入；WorkBuddy 若仍不可用按 Q-01 记录。
   - 手工验收：模式切换、工作区、完全访问、区外三选一、总是允许/撤销、Agent 切换、手机端、离线。
   - 更新 README/02/03 状态；脱敏检查；不 push。
5. **验收**：全绿证据 + 人工验收清单；未通过项登记 `受阻`，不得谎报完成。
6. **风险/回滚**：真实 PG 迁移失败则保留旧版本、先备份；7 助手缺失按既有 Q-01 记录，不阻塞其余。

---

## 5. 最终交付清单

- [x] S1~S8 全部 `自测通过`/`已验收`；S8 为用户确认按当前结果收口
- [x] 01/02/03 与实现一致；原型作为视觉基线；02 顶部已补实现状态
- [x] 全仓 `typecheck` / `lint` / `test` / `build` 本轮新鲜通过
- [x] PGlite 14 个迁移（含 0014）通过；真实测试服 PostgreSQL 已应用 0013/0014，三张新表与历史数据核验通过
- [ ] 7 助手真机清单：6 个已安装并探测就绪，WorkBuddy 缺 `codebuddy`；真实问答/写入 `[已确认后补]`
- [x] 无明文密钥；Git 只在功能分支本地提交，无 push
- [x] 手机端 390px 与桌面端人工验收步骤见 `.docs/NBot/审查/最新提测.md`
