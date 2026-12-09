# NBot Code 原生适配器方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `.docs/NBot/01-NBot-需求说明.md`，并承接 `.docs/NBot/02-NBot-M9-Code工作区改版-方案设计.md` 与 `03-NBot-M9-Code工作区改版-实现切片计划.md`。
> **阅读说明**：前半截（第 1~4 章）用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐，非技术人员可跳过。若前后两截含义冲突，以前半截人话内容为准并停机确认。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：把 Code 会话从「每条消息起一个一次性 ACP 子进程」改成「每个 NBot 会话养一个长期 Agent 运行时」。Codex 走它自己的 `codex app-server`，OpenCode 走 `opencode serve` + SDK，Cursor 走 `@cursor/sdk`；Antigravity / WorkBuddy 继续走官方 ACP，但把 ACP 客户端补全；DeepSeek 默认走官方 `dsh --profile acp`，需要更强观测时再开可选的 SDK 模式。
- **与既有系统的关系**：只改 Code 工作台的 Worker / Hub / 前端；聊天、群聊、三层记忆、家庭隔离、备份、定时推送等既有功能不改。M9 已经落地的 `permission_mode` / `model_id` / `reasoning_effort` / 审批规则 / 审计 / Agent 交接表直接复用，本期不重复建表。
- **本期范围**：Codex / OpenCode / Cursor 原生适配器；Antigravity / WorkBuddy 官方 ACP 深适配；DeepSeek 官方 ACP 深适配（SDK 模式可选）；统一的会话、事件、审批、模型/模式/思考强度、附件、用量、真实 Diff、恢复能力。
- **本期非目标**：Antigravity Python SDK 侧车；WorkBuddy HTTP API / Agent SDK；DeepSeek SDK 作为默认通道；T3 Code 级别的 worktree / PR / checkpoint UI；完整 OS 级沙箱；Agent 中途切换交接（沿用 M9 后续切片）。

### 2. 技术路线与选型决定

- 技术栈与架构沿用 `.agents/rules/项目基线.md`：TypeScript 5 + Node.js 24 + npm workspaces；Hub 仍是 Fastify + PostgreSQL 16；Worker 仍是本机 Node 进程；所有 provider 原生运行时都跑在主力电脑 Worker 侧，不把 provider 二进制或凭据放到云端 Hub。
- 用户已拍板：**B1 混合原生**。即 Codex / OpenCode / Cursor 上原生通道，Antigravity / WorkBuddy 用官方 ACP 深适配，DeepSeek 用官方 ACP（SDK 模式可选），所有 provider 保留 ACP 回退。

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| 整体路线 | A 先深 ACP：不新增协议，成本低，但 Codex/OpenCode/Cursor 仍受 ACP 上限；B1 混合原生：3 个原生 + 3 个官方 ACP/SDK 变体，成本中高，能力接近 T3 Code；B2 全原生：6 个全上最强通道，成本最高，维护 6 套协议 + Python sidecar；维持现状：只修 ACP bug，多轮仍失忆 | **B1**：覆盖用户明确要求的 3 个原生适配器；Antigravity/WorkBuddy 官方 ACP 已足够接近原生；DeepSeek 用 ACP 保住审批；每个 provider 保留 ACP 回退，退出成本可控 |
| Codex 通道 | app-server（原生，thread/turn/item、审批、异步提问、模型、resume/fork/revert）；ACP（现有，能力子集）；CLI 只读（现有降级） | **app-server 优先**；ACP 回退；CLI 只读仅作为最后兜底，且 UI 必须显示 runtime，不静默降级 |
| OpenCode 通道 | `opencode serve` + SDK（原生，session/event/permission/model/command/MCP/usage）；ACP（现有） | **server + SDK 优先**；建议每个线程一个 server，隔离 MCP 路由；ACP 回退 |
| Cursor 通道 | `@cursor/sdk` 本地 Agent（原生，模型/审批/diff/图片）；`cursor-agent acp`（现有） | **SDK 优先**，放在独立子进程；SDK 失败时明确提示并回退 ACP；SDK 公测/套餐限制作为已知风险 |
| Antigravity 通道 | 官方 `agy acp`（推荐）；社区 `antigravity-acp`（现有候选第一）；官方 Python SDK（需要 Python sidecar） | **官方 `agy acp` 优先**；本期不引入 Python SDK；社区桥只在官方不可用时兜底，且 UI 标注 |
| DeepSeek 通道 | 官方 `dsh --profile acp`（有审批，automation-only）；官方 `dsh --profile sdk`（完整事件/子代理，但无审批/取消/session close）；社区 `dsh-acp` | **官方 ACP 默认**；SDK 模式作为可选开关，用于 full-access / 长任务观测；不再优先社区 `dsh-acp` |
| WorkBuddy 通道 | `codebuddy --acp`（原生 ACP，tool proxy/commands/config options/Agent Teams）；`codebuddy --serve` HTTP API/ACP-over-SSE（daemon/后台）；`@tencent-ai/agent-sdk` | **深 ACP 优先**；本期不引入 HTTP API/SDK；后续需要 daemon/后台任务时再加 `--serve` |

### 3. 界面原型 / 使用效果演示

本期主体是运行时与协议改造，界面沿用 NBot 现有 Code 工作台和 M9 已确认的 `原型/code-mode-redesign.html` 方向，不新做风格板。新增区域只扩展既有模型/权限弹层和消息流，不改变视觉体系。

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 新会话页 | 选工作区、Agent、模型、思考强度、权限、工作流；显示当前 Agent 的 runtime 徽标（原生 / ACP / 回退） | 正常：模型列表来自 provider；空态：显示「该助手未提供模型列表，使用默认模型」；报错：显示具体原因，不伪造模型 | 模型列表的刷新频率待 Q-02 确认 |
| Code 会话页 | 消息流、工具调用、计划/待办、真实 Diff、命令全文、用量、子代理、附件 | 正常：事件流完整；空态：无事件时显示任务进行中；报错：区分 provider 断线、认证失败、审批拒绝 | Diff 卡片的折叠方式沿用现有 `ApprovalDiffCard` |
| 审批卡 | 操作类型、真实路径、完整命令、Unified Diff、allow_once / allow_always / reject / 拒绝并反馈 | 正常：按 provider 提供的 option 渲染；空态：无待审批不显示；报错：审批通道断线时 fail-closed，禁止自动批准 | `allow_always` 的精确匹配规则沿用 M9 |
| 提问卡 | Agent 中途提出的问题、选项、自定义回答 | 正常：可选择/输入；空态：无提问；报错：超时/断线时拒绝并说明 | Codex 异步提问、ACP elicitation 的展示差异待 S1/S4 验证 |
| 模型/权限弹层 | 模型、思考强度、权限模式（完全访问 / 需审批 / 只读分析）、当前 runtime | 正常：按 provider 能力渲染；空态：无模型列表时只显示默认；报错：不支持的组合禁用并说明 | 权限模式与 provider mode 的映射见 6.2 |

核心业务流程：

```mermaid
flowchart LR
    A["手机/网页发任务"] --> B["Hub 入库并派发 code.run_turn"]
    B --> C["Worker SessionManager"]
    C --> D{"已有 externalRef?"}
    D -- "是" --> E["resumeSession"]
    D -- "否" --> F["openSession"]
    E --> G["send Turn"]
    F --> G
    G --> H["Provider 原生事件 / ACP 事件"]
    H --> I["EventNormalizer 统一事件"]
    I --> J["Hub 持久化 + WebSocket 推送"]
    J --> K["手机/网页展示、审批、提问"]
    K -- "审批/回答" --> L["ApprovalRouter / QuestionRouter"]
    L --> H
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - Codex app-server 仍是 experimental API，版本变化快；锁版本、健康检查、ACP 回退。
  - OpenCode 1.x / 2.x 的 server/SDK 行为不同；锁最低版本，按版本分支；per-thread server 隔离 MCP。
  - Cursor SDK 是 public beta，套餐/限额文档不完整；Windows 本地 Agent 有已知问题；默认开关 + ACP 回退。
  - Antigravity 官方 ACP 的 OAuth 登录需要主力电脑浏览器；远程/无浏览器环境用 API Key 或 `agy acp --login`。
  - DeepSeek ACP 是 automation-only；SDK 模式没有审批/取消/session close；默认 ACP，SDK 只做可选观测模式。
  - WorkBuddy 的 ACP 扩展是 vendor `_meta`；tool proxy 需要 NBot 实现 `fs.readTextFile` / `fs.writeTextFile` / `terminal` 客户端能力。
  - 原生 provider 的工具在自己的进程/沙箱里执行；NBot 的 PathGuard 不能代替 OS 沙箱。工作区外硬阻断以 provider 原生 sandbox/permission 为执行层；不能保证的 provider 强制只读/需审批。
- **待确认事项总表**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | 获批按默认推进 | Cursor SDK 公测、API Key/套餐限制是否接受 | 默认开启，feature flag 控制；失败回退 ACP | 6.2 Cursor 契约、S3 切片 |
| Q-02 | 获批按默认推进 | Codex app-server 版本锁定策略 | 锁定联调通过的版本；健康检查失败回退 ACP | 6.2 Codex 契约、S1 切片 |
| Q-03 | 获批按默认推进 | Antigravity 远程认证方式 | 复用 `agy` 已登录凭据；支持 `GEMINI_API_KEY`；浏览器 OAuth 只在主力电脑发起 | 6.2 Antigravity 契约、S4 切片 |
| Q-04 | 获批按默认推进 | DeepSeek SDK 模式是否默认开启 | 默认关闭；ACP 默认；SDK 作为 full-access/长任务开关 | 6.2 DeepSeek 契约、S5 切片 |
| Q-05 | 获批按默认推进 | WorkBuddy 是否本期接 `--serve` daemon | 本期只做 `--acp` 深适配；`--serve` 放后续 | 6.2 WorkBuddy 契约、S6 切片 |
| Q-06 | 获批按默认推进 | 工作区外硬阻断由谁执行 | 以 provider 原生 sandbox/permission 为执行层；Worker 只下发工作区根与策略，不能保证的 provider 强制只读/需审批、禁止 full；这本身满足红线兜底 | 6.2 权限策略、S0 切片 |
| Q-07 | 获批按默认推进 | 会话空闲回收时间 | 30 分钟无活动关闭 provider 进程，保留 externalRef 可恢复 | 6.2 会话生命周期、S0 切片 |
| Q-08 | 获批按默认推进 | UI 新增区域是否需要新三态原型 | 沿用 M9 原型；S7 切片前补新增区域三态稿 | 第 3 章、S7 切片 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

### 5. 核心指标计算口径总表（条件章节）

本期不涉及统计/报表/大屏指标，不适用。用量/成本只展示 provider 返回的原始 token 与金额，不做二次推算；缺失时显示「未提供」，不补假 0。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

沿用 PostgreSQL 16。M9 的 `0014_code_permissions.sql` 已落地以下字段与表，本期直接复用：

- `code_sessions.permission_mode`（`full` / `approval` / `readonly`，默认 `approval`）
- `code_sessions.model_id`、`reasoning_effort`、`agent_switched_at`
- `code_approvals.scope`、`permission_mode`、`decision_kind`、`rule_id`
- `code_permission_rules`、`code_permission_audit`、`code_session_handoffs`

本期新增迁移 `0015_code_runtime.sql`（向前兼容，不删列、不改旧语义）：

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS runtime_kind VARCHAR(32) NOT NULL DEFAULT 'acp',
  ADD COLUMN IF NOT EXISTS provider_meta JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE code_approvals
  ADD COLUMN IF NOT EXISTS provider_req_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS provider_option_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS options_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_code_sessions_runtime
  ON code_sessions(runtime_kind);

CREATE INDEX IF NOT EXISTS idx_code_approvals_provider_req
  ON code_approvals(provider_req_id);
```

字段含义：

| 表/字段 | 类型 | 必填 | 含义 | 约束/索引 |
| --- | --- | --- | --- | --- |
| `code_sessions.runtime_kind` | varchar(32) | 是 | `acp` / `codex-app-server` / `opencode-server` / `cursor-sdk` / `dsh-sdk` | 默认 `acp`；索引 |
| `code_sessions.provider_meta` | jsonb | 是 | provider 版本、认证状态、模型目录缓存、session 元数据 | 默认 `{}` |
| `code_messages.attachments` | jsonb | 是 | 附件元数据数组（id、文件名、mime、大小、本地路径、远端引用） | 默认 `[]` |
| `code_approvals.provider_req_id` | varchar(128) | 否 | provider 审批请求 ID（Codex item/OpenCode permission/ACP request id） | 索引 |
| `code_approvals.provider_option_id` | varchar(128) | 否 | 用户选择的 provider option ID | 可空 |
| `code_approvals.options_json` | jsonb | 是 | provider 提供的原始选项（含 kind/label） | 默认 `[]` |

附件落盘：Worker 数据目录 `%NBOT_HOME%/attachments/<sessionId>/<uuid>`，不写入目标仓库；任务结束按配置保留/清理。Hub 只做临时中转，不长期保存附件内容；传输走现有加密 WS 或短期签名 URL。

#### 6.2 接口 / 命令 / 模块契约

##### 6.2.1 统一运行时接口

```ts
export interface AgentRuntime {
  readonly id: CodeAgentId;
  readonly runtimeKind: RuntimeKind;
  detect(): Promise<RuntimeStatus>;
  openSession(opts: SessionOptions): Promise<AgentSession>;
  resumeSession(ref: string, opts: SessionOptions): Promise<AgentSession>;
  listCapabilities(): Promise<AgentCapabilities>;
}

export interface AgentSession {
  readonly externalRef: string;
  send(input: TurnInput): AsyncIterable<AgentEvent>;
  respondApproval(reqId: string, decision: ApprovalDecision): Promise<void>;
  respondQuestion?(reqId: string, answer: QuestionAnswer): Promise<void>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}
```

`SessionOptions` 至少包含：`cwd`、`model`、`reasoningEffort`、`permissionMode`、`mcpServers`、`additionalDirectories`、`workflowBundleDir`、`attachmentsDir`。
`TurnInput` 至少包含：`text`、`attachments`、`workflowSkill`、`systemContext`。

统一事件：

```ts
export type AgentEvent =
  | { kind: 'text' | 'thought'; text: string }
  | { kind: 'tool'; id: string; title: string; toolKind: string;
      status: 'pending' | 'running' | 'done' | 'failed';
      locations?: { path: string; line?: number }[];
      diff?: string; output?: string }
  | { kind: 'plan'; entries: PlanEntry[] }
  | { kind: 'approval_request'; reqId: string; actionType: 'file_write' | 'file_delete' | 'terminal_exec';
      path?: string; command?: string; diff?: string; options: ApprovalOption[] }
  | { kind: 'question'; reqId: string; title: string; options?: string[]; schema?: unknown }
  | { kind: 'usage'; inputTokens?: number; outputTokens?: number; totalTokens?: number;
      cost?: { amount: number; currency: string } }
  | { kind: 'subagent'; id: string; parentId?: string; title?: string;
      status: 'started' | 'finished' }
  | { kind: 'done'; stopReason: string }
  | { kind: 'error'; message: string; code?: string };
```

##### 6.2.2 Hub / Worker 协议

`code.run_turn` 在现有字段基础上新增：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `runtimeKind` | string | 否 | 指定 runtime；缺省按 `agentId` 选用 |
| `sessionRef` | string | 否 | 已有 provider session/thread id；为空则新建 |
| `model` | string | 否 | 模型 id |
| `reasoningEffort` | string | 否 | 思考强度 |
| `permissionMode` | `full` / `approval` / `readonly` | 否 | 缺省用会话值 |
| `attachments` | array | 否 | 附件元数据 |
| `workflowSkill` | string | 是 | 沿用现有 |

`code.stream` 新增事件类型：`plan`、`diff`、`usage`、`question`、`subagent`、`approval_request`；所有事件带 `seq` 用于去重和断线补拉。

新增/调整 REST：

| 方法/路径 | 权限 | 入参 | 出参 | 核心逻辑 |
| --- | --- | --- | --- | --- |
| `GET /api/v1/code/agents/:agentId/capabilities` | owner | `refresh?` | `models[]`、`modes[]`、`efforts[]`、`runtimeKind`、`reason` | 读 Worker 缓存；不创建会话；provider 不支持时返回默认 + 原因 |
| `POST /api/v1/code/sessions/:id/attachments` | owner | multipart 或 base64 | `attachmentId`、`name`、`mime`、`size` | 校验大小/类型；转存 Worker 附件目录；不写项目目录 |
| `POST /api/v1/code/questions/:id/answer` | owner | `answer` / `optionId` | `ok` | 转 Worker QuestionRouter；断线 fail-closed |
| `POST /api/v1/code/approvals/:id/decision` | owner | `decision`、`optionId?`、`feedback?` | `ok` | 沿用现有；新增 provider option 映射；禁止超时自动批准 |

`code.run_turn` 的鉴权、幂等 `clientMsgId`、离线 409 拦截沿用现有；`sessionRef` 为空时 Worker `openSession`，非空时 `resumeSession` 或复用活动 session。

##### 6.2.3 Provider 契约映射

| Provider | open/resume | send | 审批 | 提问 | 取消 | 关闭 | 能力发现 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Codex app-server | `thread/start` / `thread/resume` / `thread/fork` | `turn/start` | `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` | `item/started`/`item/completed` 的 async question；`item/tool/requestUserInput` | `turn/interrupt` | 关闭子进程 | `model/list`、config |
| OpenCode server | `session.create` / `session.resume` / `session.fork` | `session.prompt` | `permission.updated` → `permission.reply` | 若 event 支持 question/ask，转 `question` | `session.abort` | 关闭 server 或 session | models/agents/commands |
| Cursor SDK | SDK local agent open/resume | SDK send/stream | SDK approval callback | SDK question（如有） | SDK cancel | SDK close | `Cursor.models.list()` |
| ACP（Antigravity / WorkBuddy / dsh） | `session/new` / `session/resume` / `session/load` | `session/prompt` | `session/request_permission` + `toolCall.content` diff | `elicitation/create` 或 `interaction_` | `session/cancel` | `session/close`（如支持） | `initialize` 的 modes/configOptions/models |
| dsh SDK（可选） | `initialize` + `session/prompt` | `session/prompt` | 无（server→client 请求未启用） | 无 | 关闭进程 | `shutdown` | `InitializeResult` 路由/模型 |

##### 6.2.4 权限策略映射

NBot 的 `permission_mode` 必须映射到 provider 自己可执行的模式，不能只靠 PathGuard：

| NBot 模式 | Codex | OpenCode | Cursor | Antigravity | dsh | WorkBuddy |
| --- | --- | --- | --- | --- | --- | --- |
| `full` | `agent-full-access` / 工作区 sandbox | 工作区权限规则 + 区外 ask | SDK permission 工作区模式 | `yolo` / 等价 auto | `danger-full-access` | `bypassPermissions` |
| `approval` | `agent`（Auto review）或 `workspace-write`，按需审批 | 权限规则 ask | SDK approval 回调 | `default` | `workspace-write` | `default` |
| `readonly` | `read-only` | 只读 agent | SDK 只读 | `plan` / 只读 | 只读 profile | `dontAsk` / 只读 |

约束：

- 工作区外操作以 provider 原生 sandbox/permission 为执行层；NBot 只下发策略、接收审批请求、记录审计。
- 不能保证工作区外硬阻断的 provider，禁止 `full`，只能 `approval` / `readonly`，UI 明确提示。
- `allow_always` 规则仍由 NBot 按「工作区 + 工具 + 标准化绝对路径 + 完整命令」精确匹配；不把 provider 的宽泛 allow 规则直接透传。
- 拒绝/断线/超时一律 fail-closed；严禁任何超时自动批准。
- 审批选项必须保留 provider 原始 `optionId` 与 `kind`（allow_once / allow_always / reject_once / reject_always / other），不能只挑第一个 allow。

##### 6.2.5 会话生命周期

- `SessionManager` 维护 `nbotSessionId -> AgentSession`；同一会话同一时刻只允许一个活动 turn。
- 首次 `openSession`；后续优先复用活动 session；进程已退出则 `resumeSession(externalRef)`。
- 空闲 30 分钟关闭 provider 进程，保留 `external_ref` 与 `provider_meta`；下次消息恢复。
- Worker 断线/停机：取消当前 turn，拒绝全部挂起审批，保留可恢复的 `external_ref`；不静默丢 session。
- Provider 不支持 resume：标记 `session_reset_required`，UI 提示「该助手无法恢复上次会话，将新建会话」，不假装恢复。

##### 6.2.6 工作流与附件

- 工作流不再截断注入：把内置 `coding_flow` 解压到 `%NBOT_HOME%/workflows/coding_flow/<bundleVersion>/`，只读挂载为 provider 的额外目录（`additionalDirectories` / allowed dir / sandbox root），prompt 只给路径和入口。
- Provider 不支持额外目录（如 dsh 单 workspace）：回退为完整文本注入（不截断），resources/scripts 以路径说明；仍不写目标仓库。
- 附件：Hub 临时接收 → Worker 落盘 `attachments/<sessionId>/` → 按 provider 能力传 native image/resource 或绝对路径；不把附件复制进项目；不长期存 Hub。
- 保持零污染红线：不向目标项目写 `AGENTS.md` 或 `.agents/`；工作流目录在 NBot 数据目录。

##### 6.2.7 Provider 认证

| Provider | 认证来源 | NBot 处理 |
| --- | --- | --- |
| Codex | `~/.codex` 登录 / `CODEX_API_KEY` / `OPENAI_API_KEY` | 复用本机凭据；不把 token 上传 Hub；app-server auth 失败时显示具体原因 |
| OpenCode | `opencode auth login` / provider env | 复用本机凭据；server 密码只在本机生成/保存 |
| Cursor | `CURSOR_API_KEY` / SDK 登录 | 复用本机凭据；失败回退 ACP |
| Antigravity | `agy` 缓存凭据 / `GEMINI_API_KEY` / OAuth | 默认复用本机；API Key 从 Worker env 读取；OAuth 只在主力电脑浏览器完成 |
| dsh | `DEEPSEEK_API_KEY` / dsh 配置 | 复用本机；`DSH_HOME` 隔离；不把 key 上传 |
| WorkBuddy | `CODEBUDDY_API_KEY` / 本机登录 | 复用本机；不把 key 上传 |

#### 6.3 代码落点与模块边界

| 模块 | 落点 | 职责 |
| --- | --- | --- |
| 运行时契约 | `packages/worker/src/runtime/types.ts` | `AgentRuntime` / `AgentSession` / `AgentEvent` / `SessionOptions` |
| 会话管理 | `packages/worker/src/runtime/sessionManager.ts` | 会话映射、空闲回收、断线恢复、并发控制 |
| 事件归一 | `packages/worker/src/runtime/eventNormalizer.ts` | provider 事件 → 统一事件 |
| 审批路由 | `packages/worker/src/runtime/approvalRouter.ts` | provider 审批 ↔ Hub ↔ UI；fail-closed |
| 工作流目录 | `packages/worker/src/runtime/workflowBundle.ts` | 解压/校验/只读挂载；不写目标仓库 |
| 附件 | `packages/worker/src/runtime/attachments.ts` | 接收、落盘、清理、mime/大小校验 |
| ACP 深适配 | `packages/worker/src/runtime/acpRuntime.ts` | Antigravity / WorkBuddy / dsh；session resume、config/mode、diff、usage、auth、images |
| Codex | `packages/worker/src/runtime/codexAppServerRuntime.ts` | app-server JSONL JSON-RPC、thread/turn、审批、异步提问、模型 |
| OpenCode | `packages/worker/src/runtime/opencodeServerRuntime.ts` | server 生命周期、SDK/HTTP、event/permission、模型/命令/MCP/usage |
| Cursor | `packages/worker/src/runtime/cursorSdkRuntime.ts` + `cursorSdkWorker.ts` | SDK 子进程、local agent、模型、审批、diff |
| 旧 ACP 回退 | `packages/worker/src/adapters/*` | 保留现有 `createStandardAcpAdapter`；新 runtime 失败时显式回退 |
| 共享契约 | `packages/shared/src/code.ts` | `RuntimeKind`、`AgentCapabilities`、`AgentEvent` DTO、附件/提问/审批类型 |
| DB | `apps/server/src/db/schema/code.ts`、`approvals.ts`、`apps/server/drizzle/0015_code_runtime.sql` | 新增字段/迁移 |
| Hub 路由 | `apps/server/src/routes/code.ts`、`apps/server/src/ws/workerHub.ts` | `code.run_turn`、`code.stream`、能力、附件、提问、恢复 |
| 前端 | `apps/web/src/components/CodeThread.tsx`、`ApprovalDiffCard.tsx`、新增 `CodeRuntimeBadge.tsx`、`CodePlanPanel.tsx`、`CodeQuestionCard.tsx`、`CodeUsageBadge.tsx` | 模型/模式/思考、计划、Diff、提问、用量、runtime 徽标 |

保护禁区：

- 不修改 `.docs/NBot/原型/` 之外的原型文件，不把原型拷进 `apps/`。
- 不修改外部只读 `../AICodingWorkFlow/coding_flow`。
- 不向目标项目写 `.agents/` / `AGENTS.md`。
- 不把 provider token/API Key 写入 Hub 数据库或前端；不把附件长期存 Hub。
- 不破坏聊天/群聊/记忆/家庭隔离/备份的既有接口与页面。

### 7. 可靠性、测试接缝与交付自检

- **可靠性/安全设计**：
  - 审批 fail-closed；断线、拒绝、超时、worker 离线一律不改盘；无任何自动批准定时器。
  - provider 进程独立子进程；stdout 只走协议；stderr 限长；退出/异常回收进程树。
  - 会话恢复以 `external_ref` 为准；provider 不支持 resume 时明确提示，不静默新建。
  - 事件带 `seq`；Hub 落库与推送按 `seq` 去重；断线补拉。
  - 附件大小/类型限制；mime 校验；路径穿越防护；不写项目目录。
  - 权限模式映射不到 provider 时，拒绝 `full`，降级 `approval` / `readonly`。
  - 并发：同一会话单 turn；同项目多会话允许，但继续提示并发风险；provider server 按会话/工作区隔离。
- **核心测试接缝**：
  - 单元：事件归一、审批选项映射、权限模式映射、会话生命周期、附件校验。
  - 契约：Mock Codex app-server JSONL、Mock OpenCode HTTP/SSE、Mock Cursor SDK worker、Mock ACP；断言 `open/resume/send/approve/cancel/close` 往返。
  - 集成：本机真实 provider 冒烟；每个 provider 至少 1 次多轮 + 1 次恢复 + 1 次审批 + 1 次模型/模式切换。
  - 手工：真实登录/额度、Windows/macOS/Linux、手机端审批通知、ARM64 主力机（如适用）。
  - 回归：现有 ACP 会话、聊天/记忆/家庭隔离/备份测试全部保持通过。
- **黄金验收样例**：
  1. Codex：同一 NBot 会话连续 3 轮不丢上下文；切模型/effort；审批显示完整命令；Worker 重启后 `thread/resume` 继续。
  2. OpenCode：session resume/fork；模型/agent；permission diff；命令/技能；usage/compaction；子会话可见。
  3. Cursor：SDK 本地 agent 多轮；模型切换；审批 diff；SDK 失败回退 ACP 且 UI 提示。
  4. Antigravity：官方 `agy acp`；session resume；模型/思考；图片；提问；权限。
  5. dsh：官方 `dsh --profile acp`；resume；模型/effort；审批；SDK 模式（可选）可见 subagents/events。
  6. WorkBuddy：`codebuddy --acp`；tool proxy fs 读写/终端；commands；config options；Agent Teams；按 session id 恢复。
- **不可静态核验项**：真实 provider 登录/额度、Windows/macOS 行为、手机推送、Cursor SDK 套餐限制、Antigravity OAuth 浏览器流程；必须在主力电脑真机验证并登记。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过：本轮为 M9 扩展，不推翻 01；B1 已由用户拍板 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 通过：用户已选 B1；老项目沿用现有基线，无新项目 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 部分通过：本期主体为运行时/协议，界面沿用 M9 已确认原型；新增区域在 S7 前补三态稿 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：零污染、凭据不落 Hub、审批 fail-closed、ARM64 兼容在切片验收 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过 |
| 7 | 正文无尖括号占位符残留，`Q-xx` 与状态清晰闭环 | 通过 |

### 8. 参考资料（2026-12 核对）

- T3 Code Provider architecture：https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md
- T3 Code 仓库：https://github.com/pingdotgg/t3code
- Happier Agent capabilities：https://docs.happier.dev/agents/capabilities
- Happier Codex：https://happier.dev/agents/codex
- Happier CodeBuddy：https://docs.happier.dev/agents/codebuddy
- Happier 仓库：https://github.com/happier-dev/happier
- Paseo Architecture：https://github.com/getpaseo/paseo/blob/main/docs/architecture.md
- Codex app-server：https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
- OpenCode SDK：https://opencode.ai/docs/sdk
- OpenCode ACP：https://docs.opencode.ai/docs/acp
- Cursor ACP：https://cursor.com/docs/cli/acp
- Antigravity ACP：https://antigravity.google/docs/ide/extensions/acp
- Antigravity SDK：https://antigravity.google/docs/sdk/overview
- DeepSeek Harness ACP：https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md
- DeepSeek Harness SDK：https://deepseekdocs.com/en/docs/guides/drive-harness-from-program
- WorkBuddy ACP：https://workbuddy.ai/docs/cli/acp
- WorkBuddy HTTP API：https://workbuddy.ai/docs/cli/http-api
- WorkBuddy Agent SDK：https://workbuddy.ai/docs/cli/sdk
- ACP v1 规范：https://agentclientprotocol.com/protocol/v1/session-setup
