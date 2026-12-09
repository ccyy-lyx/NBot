# NBot M9 Code 工作区改版方案设计

> **工作区根**：`.`
> **上游唯一事实源**：`.docs/NBot/01-NBot-需求说明.md` §2.1、§3.6、§3.9、§4（D-06、D-11~D-14）
> **交互原型**：`.docs/NBot/原型/code-mode-redesign.html`
> **本轮拍板（2026-12-09）**：新会话默认完全访问；工作区内免审批、工作区外本次/总是/不允许；总是允许按工作区隔离、精确匹配、可撤销；Agent 中途可切换并交接会话摘要；手机端本轮适配。
> **实现状态（2026-12-09）**：S1–S7 已自测通过并本地提交；S8 自动化回归全绿，测试服已部署 M9，真实 PostgreSQL 0013/0014 迁移通过，外网健康与前端资源核验通过；仅剩 7 助手真实问答/写入待人工，当前为 `待人工测试`，详见 `03` 台账与 `审查/最新提测.md`。

---

## 1. 人话方案（给主人确认的前半截）

### 1.1 一句话

把 Code 从「单独一个远程工作台页面」改成和 ChatGPT / T3 Code 一样的使用习惯：顶部下拉切换聊天/编程，编程模式左侧按工作区组织会话，新会话先选 Agent、模型、思考强度和权限，再开始干活；完全访问下工作区内不再逐次打断，只有工作区外操作才需要你决定，且可以「总是允许」并随时撤销。

### 1.2 你会看到什么

1. **模式切换**：左上角「编程 Code」胶囊点开是「聊天 Chat / 编程 Code」两项；切到编程模式，左侧整体变成工作区 + 会话列表；切回聊天，恢复助手、群聊和已归档。
2. **工作区**：工作区就是已授权的本地项目目录。工作区标题栏有 `+`，底部有「添加工作区」，空态有「添加第一个工作区」；每个工作区行尾有 `+`，点一下直接在该目录新建会话。
3. **新会话页**：右侧出现类似 T3 Code 的会话页；工作区胶囊、Agent 胶囊、模型胶囊、思考强度、模型权限、wf 工作流都能选。工作区只在第一条消息发出前可切换，发出后锁定并显示锁。
4. **完全访问**：工作区内写文件、跑命令直接执行，不再弹审批。工作区外操作会停下来，给你「本次同意 / 总是允许 / 不允许」三个选择。
5. **总是允许**：选一次「总是允许」，以后**同一个工作区**里完全相同的操作不再问；换到其他工作区不会复用；随时可以在「模型权限 → 权限规则」里撤销。
6. **Agent 中途切换**：对话进行中也能从 Codex 切到 Claude Code；原消息保留，系统显示「已切换 Agent，摘要已交接」，新 Agent 按摘要继续。
7. **手机端**：左上角汉堡打开抽屉；模型、工作流、工作区选择改成底部弹层；审批卡全宽；输入条自动分两行。

### 1.3 三个典型场景

- **日常改代码**：新建 `demo-repo` 会话，完全访问，发「修登录报错」→ 助手在工作区内直接改、直接跑测试，不再打断。
- **碰到工作区外文件**：助手要写 `D:\shared\release-notes.md` → 弹卡展示 Diff；点「总是允许」→ 写入并记住规则；下次同一操作不再问。
- **换助手接手**：Codex 分析到一半，切到 Claude Code 做实现 → 系统把原任务、已改文件、待办和约束摘要交给 Claude，对话不断。

### 1.4 空态、离线与失败

- **空态**：没有工作区时，主区域大按钮「添加第一个工作区」；新建会话按钮禁用，避免建出没有目录的会话。
- **离线**：主力电脑离线时，工作区与会话仍可浏览；发送按钮禁用并提示「主力电脑离线，请先开机连接」；不排队、不偷偷执行。
- **失败**：模型列表取不到时显示「该助手未提供模型列表，使用默认模型」或不可用原因；Agent 切换失败回退原 Agent 并提示；审批中电脑断线自动中止并标注；规则撤销后下次相同操作重新询问。

### 1.5 边界与不做

- 工作区 = 一个已授权的本地目录，本轮不做「一个工作区聚合多个仓库」。
- 「总是允许」不做通配符、目录前缀、命令前缀；不支持手动新增规则，只能从一次真实审批的「总是允许」产生。
- 既有历史会话默认仍是「需审批」，不静默改变行为；只有新建会话默认「完全访问」。
- 命令的工作区外判定采用路径 token 检查（见 2.5.3），脚本/变量/复杂重定向可能无法 100% 判定，高风险仓库建议用「需审批」。
- 本轮不做多台主力电脑切换、自动多助手流水线、Code 会话分叉树。

### 1.6 需要主人知道的假设

1. 完全访问是新建会话默认值；历史会话切回完全访问需要手动改一次。
2. 「总是允许」默认绑定当前工作区，规则列表默认显示当前工作区，可切「全部工作区」查看。
3. Agent 切换用「服务端生成交接摘要」而不是搬运原始上下文；摘要包含原任务、当前状态、已改文件、待审批、工作流/权限/工作区约束。
4. 手机端本轮只适配核心 Code 流程；聊天端原有手机布局保持不变。

---

## 2. 技术方案（给执行与审查的后半截）

### 2.1 现状与影响面

| 层 | 现有实现 | 本轮影响 |
| --- | --- | --- |
| 共享契约 | `packages/shared/src/code.ts`：7 助手、会话、审批、状态 DTO | 增加权限模式、模型/思考强度、审批 scope/decision、规则 DTO、Agent 切换 DTO |
| 服务端 | `apps/server/src/routes/code.ts`、`codeApprovals.ts`；`code_sessions` 等表 | 会话设置、Agent 切换、规则 CRUD、审批决议扩展、审计、迁移 |
| Worker | `packages/worker/src/approvalGate.ts`、`pathGuard.ts`、`adapters/acpBase.ts`、`client.ts` | 权限策略、区外路径不再硬拒、规则缓存、命令 scope 判定、Agent 切换 |
| Web | `apps/web/src/components/CodeThread.tsx`、`WorkerStatusPopover.tsx`、`Sidebar.tsx`、`App.tsx` | 模式切换、工作区侧栏、草稿会话、模型/规则弹层、手机抽屉与底部弹层 |
| 数据库 | `authorized_projects` = 工作区；`code_sessions` 无权限/模型字段；`code_approvals` 只有 inside 审批 | 新增字段、规则表、交接审计表、迁移兼容 |

### 2.2 领域模型

- **Agent（外部代码助手）**：由 6 个扩为 7 个，新增 **OpenCode**（本机 `opencode acp`，ACP v1 / stdio），与 Codex、Claude Code 共用 `acpBase`；模型列表优先从 ACP/`opencode models` 探测，取不到时只显示默认模型并给出原因。
- **Workspace（工作区）**：复用 `authorized_projects`，一个工作区 = 一个已授权本地目录；`project_id` 继续作为内部外键，UI 文案统一叫「工作区」。
- **Session（会话）**：首条消息发出时才创建；创建时固化 `project_id`，之后工作区不可切换。`agent_id` 可以在中途切换；`model_id` / `reasoning_effort` / `permission_mode` 可中途调整，只影响后续操作。
- **PermissionMode**：`full`（完全访问）/ `approval`（需审批）/ `readonly`（只读分析）。
- **PermissionRule**：由一次工作区外审批的「总是允许」产生，绑定 `project_id` + 精确 `match_key`；不可手动新增，可列出、撤销、审计。
- **Approval**：分 `inside` / `outside` 两种 scope。inside 在 `approval` 模式下逐次审批；outside 在任何可写模式下都走「本次/总是/不允许」。
- **Handoff**：Agent 切换时生成的会话摘要，落库并作为系统消息展示，供审计与后续排查。
- **OpenCode Agent（本轮新增第 7 个）**：沿 `opencode acp`（ACP v1 over stdio）接入；模型列表从 OpenCode 本机配置/`opencode models` 获取，取不到时只保留默认模型并提示，不伪造。

### 2.3 数据结构

#### 2.3.1 `code_sessions` 扩展

```sql
ALTER TABLE code_sessions
  ADD COLUMN permission_mode varchar(16) NOT NULL DEFAULT 'approval',
  ADD COLUMN model_id varchar(128),
  ADD COLUMN reasoning_effort varchar(16),
  ADD COLUMN agent_switched_at timestamptz;
```

- 迁移把既有行回填为 `approval`，避免历史会话行为突变；新建会话 API 未传时默认 `full`。
- `model_id` / `reasoning_effort` 为空表示使用该 Agent 默认值。
- `agent_switched_at` 仅用于 UI 排序/审计，可空。

#### 2.3.2 `code_permission_rules`（新表）

```sql
CREATE TABLE code_permission_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id uuid NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  action_type varchar(24) NOT NULL,
  match_key varchar(128) NOT NULL,
  target_path text,
  command_text text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  use_count integer NOT NULL DEFAULT 0,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id)
);
CREATE UNIQUE INDEX code_permission_rules_active_unique
  ON code_permission_rules(project_id, match_key) WHERE revoked_at IS NULL;
```

- `match_key = sha256(action_type || '\0' || normalized_target_or_command)`；路径先做 canonical/realpath 归一化，命令做换行/多空格归一化但**不做前缀匹配**。
- 撤销是软删除 `revoked_at`，保留审计；同一操作再次「总是允许」会创建新规则。
- 工作区删除时级联删除规则（`ON DELETE CASCADE`）。

#### 2.3.3 `code_approvals` 扩展

```sql
ALTER TABLE code_approvals
  ADD COLUMN scope varchar(16) NOT NULL DEFAULT 'inside',
  ADD COLUMN permission_mode varchar(16),
  ADD COLUMN decision_kind varchar(24),
  ADD COLUMN rule_id uuid REFERENCES code_permission_rules(id) ON DELETE SET NULL;
```

- `scope='inside'/'outside'`；历史数据回填 `inside`。
- `decision_kind`：`once` / `always` / `deny`（outside），inside 审批保持 `null` 或 `approve`，便于 UI 区分。
- `status` 继续沿用 `pending/approved/rejected/aborted/interrupted_offline`；outside 的 `always` 也记为 `approved`，`rule_id` 指向新建规则。

#### 2.3.4 `code_permission_audit`（新表）

```sql
CREATE TABLE code_permission_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id uuid NOT NULL,
  project_id uuid NOT NULL,
  code_session_id uuid,
  actor_user_id uuid NOT NULL,
  event_type varchar(32) NOT NULL,
  action_type varchar(24),
  target_path text,
  command_text text,
  rule_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
```

- `event_type`：`approval_created` / `approved_once` / `always_allowed` / `denied` / `rule_revoked` / `agent_switched`。
- 只记录审批、规则、Agent 切换等有业务后果的事件；完全访问下工作区内的每次自动写入不逐条写审计（量太大），但会话消息与 Diff 保留在 `code_messages`。

#### 2.3.5 `code_session_handoffs`（新表）

```sql
CREATE TABLE code_session_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id uuid NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  from_agent_id varchar(24) NOT NULL,
  to_agent_id varchar(24) NOT NULL,
  summary_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

- 服务端生成摘要并落库；同时插入一条 `sender_type='system'` 的消息，`events_json` 带 `{ type:'agent_switch', handoffId, fromAgent, toAgent }`。

### 2.4 接口契约

#### 2.4.1 状态与 Agent 能力

`GET /api/v1/code/status` 的 `agents` 增加：

```ts
interface CodeAgentStatusDto {
  id: CodeAgentId;
  name: string;
  ready: boolean;
  version?: string;
  reason?: string;
  transport: 'acp' | 'cli';
  models: Array<{ id: string; name: string; tag?: string }>;
  reasoningEfforts: string[];       // ['Default','Low','Medium','High','Max'] 的子集
  modelListSource: 'acp' | 'cli' | 'default';
  modelListNote?: string;           // 取不到时的原因
}
```

- Worker 在 `worker.hello` 与心跳中探测并缓存；缓存 5 分钟或 Agent 切换时刷新。
- 取不到模型列表时 `models` 只放该 Agent 的默认模型（若已知），`modelListNote` 说明；UI 不伪造模型。

#### 2.4.2 会话

```http
POST /api/v1/code/sessions
{
  "projectId": "uuid",
  "agentId": "codex",
  "modelId": "gpt-5.3-codex",
  "reasoningEffort": "High",
  "permissionMode": "full",        // full | approval | readonly，缺省 full
  "workflowSkill": "auto"
}
```

- 首条消息前由前端草稿承载，不落库；发送第一条消息时创建会话并发送，避免空会话。
- 服务端校验：`projectId` 属于当前 worker；`agentId` ready；`modelId` 属于该 Agent 的模型列表（缺省用默认）；`reasoningEffort` 在该 Agent 支持集合内；`permissionMode` 合法。
- 同目录并发计数逻辑保持不变。

```http
PATCH /api/v1/code/sessions/:id/settings
{
  "modelId"?: string,
  "reasoningEffort"?: string,
  "permissionMode"?: "full" | "approval" | "readonly",
  "workflowSkill"?: WorkflowSkillId
}
```

- 任意时刻可用；`permissionMode` 只影响后续操作；模型/思考强度校验同上。
- 每次变更写一条系统消息（可选）与审计（权限模式变更）。

```http
POST /api/v1/code/sessions/:id/switch-agent
{
  "agentId": "claude",
  "modelId"?: "claude-opus-4-6",
  "reasoningEffort"?: "High"
}
```

- 若会话有 `pending` 审批 → 409 `PENDING_APPROVAL`，前端提示「请先处理待审批再切换」。
- 服务端生成交接摘要（见 2.5.4），调用 Worker `code.switch_agent`；Worker 先启动新 Agent，成功后再停旧 Agent，避免切换失败丢上下文。
- 成功：更新 `code_sessions.agent_id/model_id/reasoning_effort/agent_switched_at`，写 `code_session_handoffs` 与系统消息，返回新的 `CodeSessionDto`。
- 失败：保留原 Agent，返回 422 `AGENT_SWITCH_FAILED`，前端回退并提示。

#### 2.4.3 审批决议

```http
POST /api/v1/code/approvals/:id/decision
{
  "decision": "allow_once" | "always_allow" | "deny" | "approve" | "reject" | "abort"
}
```

- 服务端按审批 `scope` 校验：
  - `inside`：只接受 `approve/reject/abort`；
  - `outside`：只接受 `allow_once/always_allow/deny`。
- `allow_once` → `status='approved'`, `decision_kind='once'`；
- `always_allow` → 事务内创建 `code_permission_rules`（`project_id` 来自审批对应会话），`status='approved'`, `decision_kind='always'`, `rule_id`；
- `deny` → `status='rejected'`, `decision_kind='deny'`；
- 所有决议写审计，并通过 `code.approval_decision` 推给 Worker；`always_allow` 额外推 `code.rules.sync`。
- 重复提交仍返回 409 `ALREADY_RESOLVED`；绝无超时自动决议。

#### 2.4.4 权限规则

```http
GET /api/v1/code/permission-rules?projectId=<uuid>&includeRevoked=false
DELETE /api/v1/code/permission-rules/:id
```

- 仅主人可访问；DELETE 为软撤销并写审计；撤销后 Worker 收到 `code.rules.sync`，下一次相同操作重新询问。
- 不提供直接新增规则的 API，规则只能从 `always_allow` 产生。

### 2.5 Worker 权限引擎

#### 2.5.1 操作范围解析

新增 `resolveOperationScope`（`packages/worker/src/permissionPolicy.ts`）：

- 文件写/删：把目标路径 `path.resolve(cwd, target)` → `resolveCanonicalPath`（复用 PathGuard 的 realpath 逻辑）→ 若位于任意授权根之下为 `inside`，否则 `outside`；**outside 不再抛错**，而是进入审批。
- 终端命令：见 2.5.3。
- 读取：本轮只对 `fs/read_text_file` 若 Agent 主动请求权限时按同一规则处理；普通读由 Agent 自身权限控制，不额外拦截（避免全量读也逐次打断）。

#### 2.5.2 权限策略

`PermissionPolicy.decide({ mode, scope, matchKey, rules })`：

| 模式 | inside | outside |
| --- | --- | --- |
| `full` | 直接放行 | 命中规则 → 放行；否则审批 |
| `approval` | 审批（批准/拒绝/中止） | 命中规则 → 放行；否则审批（本次/总是/不允许） |
| `readonly` | 拒绝 | 拒绝 |

- `readonly` 对写/删/命令一律拒绝，不产生审批卡。
- `full` 的 inside 直接放行；`approval` 的 inside 走现有 `ApprovalGate` 挂起。
- outside 的 `always_allow` 规则由服务端创建；Worker 收到决议后按 `approve` 处理并落盘。
- 规则缓存：Worker 在 hello/心跳收到 `code.rules.sync`（按工作区），内存缓存 `Map<projectId, Set<matchKey>>`；规则变更实时推送；断线重连全量同步。

#### 2.5.3 终端命令的工作区外判定（明确限制）

- 取 `terminal/create` 的 `cwd`（必须在授权根内）与 `command`。
- 对命令做保守词法拆分：识别绝对路径、以 `./`/`../` 开头的路径、重定向目标（`>`,`>>`）、常见复制/移动/删除命令的路径参数。
- 若任一可解析路径落在授权根外 → `outside`；若命令包含无法静态解析的变量/命令替换/脚本执行，且没有明确 inside 证据 → 归为 `outside`（宁可多问一次）。
- 无路径 token 的常规命令（如 `npm test`、`git status`）→ `inside`。
- 该策略是启发式，不能保证覆盖 `bash -c`、脚本内部逃逸等所有情况；文档与 UI 会明确提示，高风险仓库建议选「需审批」。这是本轮明确接受的技术限制。

#### 2.5.4 Agent 切换与摘要

- 服务端 `buildHandoffSummary(sessionId)` 用确定性模板生成（不调用大模型，避免额外费用/延迟）：
  - 原任务（首条用户消息 + 最近 3 条用户消息）
  - 当前状态（会话状态、最后一次 Agent 回复摘要）
  - 已改文件（从 approvals 的 approved 记录）
  - 待审批/失败操作
  - 工作区绝对路径、权限模式、wf 工作流、思考强度
  - 最近一次 Agent 切换记录
  - 截断到 4KB，追加「你是接手 Agent，请在此基础上继续；不要重复已完成的改动」。
- Worker `code.switch_agent`：
  1. 先创建新 Agent 的 ACP/CLI 会话，cwd 不变，首条消息为交接摘要；
  2. 新会话 ready 后，停旧 Agent，更新 `external_session_ref`；
  3. 推 `code.agent_switched` 系统事件；
  4. 若新会话启动失败，停新会话、保留旧 Agent，返回错误。
- 切换期间会话状态置 `running`，UI 显示「正在交接…」；切换成功后恢复。

### 2.6 前端结构

#### 2.6.1 路由与模式

- `/` = 聊天模式；`/code` = 编程模式（主人专属）。
- `ModeSwitcher` 放在侧栏顶部：点 Chat → `navigate('/')`，点 Code → `navigate('/code')`；当前模式由路径决定，刷新保持。
- `Sidebar` 接收 `mode`：
  - Chat：现有助手、最近对话、群聊、已归档；
  - Code：工作区列表 + 会话 + 添加工作区 + 新建会话。
- Code 页保留现有 `AppShell` 的外壳，内容替换为 `CodeWorkbench`。

#### 2.6.2 组件拆分

| 组件 | 职责 |
| --- | --- |
| `ModeSwitcher` | 顶部模式胶囊与下拉 |
| `CodeWorkspaceList` | 工作区行、折叠、行尾 `...`/`+`、添加工作区 |
| `CodeSessionList` | 按工作区嵌套的会话、状态点、活跃高亮 |
| `CodeDraftSession` | 新会话页：工作区/Agent/模型/思考强度/权限/wf + 输入条 |
| `AgentModelPopover` | Agent 列、模型列、思考强度、权限、规则摘要/管理入口 |
| `PermissionRulesDialog` | 当前工作区/全部工作区筛选、规则列表、撤销 |
| `OutsideApprovalCard` | 本次/总是/不允许 + Diff/命令 + 工作区外标记 |
| `MobileCodeDrawer` | 手机端抽屉导航 |
| `MobileSheet` | 手机端模型/工作流/工作区底部弹层 |

- 复用现有 `ApprovalDiffCard` 的 Diff 渲染与 `WorkflowSkillDropdown` 的 10 项列表；`WorkerStatusPopover` 的助手状态迁入 `AgentModelPopover` 的 Agent 列。
- 草稿会话不落库：前端维护 `{ projectId, agentId, modelId, reasoningEffort, permissionMode, workflowSkill }`；发送第一条消息时 `POST /code/sessions` 再 `POST /messages`，避免空会话。
- 工作区锁定：会话创建后 `projectId` 固定；输入条工作区胶囊在 `hasMessages` 后禁用，顶部显示锁；草稿态可切换。

#### 2.6.3 手机端

- `< 900px`：侧栏改为抽屉（汉堡按钮 + 遮罩），顶部只留面包屑、锁图标、紧凑主机状态。
- 模型/工作流/工作区选择用 `position: fixed` 底部弹层（宽 372，最大高 620，内部滚动）；审批卡全宽；输入条 `flex-wrap` 两行：工作区 + wf / 权限 + 模型 + 发送。
- 复用桌面端同一套状态与组件，仅布局与弹层形态不同；不维护两套业务逻辑。

### 2.7 迁移与兼容

1. 迁移先加 `permission_mode` 默认 `'approval'`，回填历史会话；新建 API 默认 `full`。
2. `code_approvals` 回填 `scope='inside'`；历史 inside 审批仍按 approve/reject/abort。
3. 新表 `code_permission_rules`、`code_permission_audit`、`code_session_handoffs` 初始为空。
4. 旧 `CodeApprovalDto` 增加字段，前端按 scope 渲染两种卡片；旧接口字段保持兼容。
5. 旧 `WorkerStatusPopover` 入口保留为「主机与 7 助手详情」，但默认从模式/模型弹层进入；避免老用户找不到。
6. 现有 `GET /code/status` 的 `projects` 继续返回工作区，UI 文案改为「工作区」；API 路径暂不改名，减少兼容风险。

### 2.8 安全、审计与限制

- **无超时自动批准**：所有审批 Promise 不设超时；断线自动中止。
- **规则只从审批产生**：不提供直接创建规则 API；`always_allow` 必须对应一条 pending 的 outside 审批。
- **精确匹配**：`project_id + action_type + match_key`；路径 canonical + realpath；命令归一化但不做前缀匹配。
- **工作区隔离**：规则查询、创建、撤销都带 `project_id`；跨工作区不共享。
- **审计**：审批创建/决议、规则创建/撤销、Agent 切换均写 `code_permission_audit`；规则列表显示创建时间/最近使用/使用次数。
- **撤销即时生效**：撤销后推送 Worker；已挂起的审批不受影响（当时已经请求），后续操作重新询问。
- **命令判定限制**：见 2.5.3；UI 在权限弹层用一句小白话提示「命令若访问工作区外路径会先问你；复杂脚本建议用需审批」。
- **工作区删除**：沿用现有二次确认与中止在途会话；规则级联删除；审计保留（`project_id` 可为空/归档）。
- **只读**：拒绝写/删/命令，不产生审批；避免用户误以为可以点同意。
- **模型/Agent 切换**：切换前检查 pending 审批；新 Agent 启动失败回退；摘要落库可审计。
- **隐私**：摘要只包含会话业务内容，不包含 API Key/密钥；落库前做敏感字段过滤。

### 2.9 测试策略

| 层级 | 必测 |
| --- | --- |
| 单元 | `resolveOperationScope`（Windows 盘符/大小写/`..`/软链/不存在文件）；`matchKey` 归一化；规则 per-workspace；权限矩阵；命令 token 判定；摘要模板 |
| 服务端 | 新建会话默认 full；PATCH 设置校验；outside 审批三种决议；always 创建规则事务；重复决议 409；撤销规则；审计；Agent 切换 pending 409/成功/失败回退；历史会话迁移 approval |
| Worker | full inside 直接落盘/命令放行；outside 挂起；规则命中不弹卡；readonly 拒绝；断线中止；规则同步；Agent 切换先启新后停旧 |
| Web | 模式切换；工作区添加/行尾 +；草稿工作区锁定；模型/权限弹层；规则筛选/撤销；outside 三按钮；手机抽屉/底部弹层；离线禁用 |
| 回归 | 既有 7 助手契约、同目录并发提示、wf 10 项、审批 Diff、备份/提醒不受影响；`typecheck`/`lint`/`test`/`build` 全绿 |

### 2.10 方案自检

1. 是否覆盖 01 §3.9 六条？是（模式/工作区/新会话/Agent/手机/兼容）。
2. 是否与 D-06/D-11~D-14 一致？是（默认 full、区外三选一、per-workspace、Agent 摘要、手机本轮）。
3. 是否明确不改历史会话行为？是（迁移 approval，新会话 full）。
4. 是否明确无超时自动批准？是（2.5/2.8）。
5. 是否明确规则不可手动创建/不可通配？是（2.4.4/2.8）。
6. 是否明确命令判定的限制？是（2.5.3）。
7. 是否给出可执行切片？见 `03-NBot-M9-Code工作区改版-实现切片计划.md`。
