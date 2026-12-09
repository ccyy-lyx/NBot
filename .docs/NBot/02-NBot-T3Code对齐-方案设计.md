# NBot T3Code 对齐方案设计

> **工作区根**：`.`
> **上游唯一事实源**：`.docs/NBot/01-NBot-需求说明.md` §3.10、§4（D-15~D-19）
> **参考材料**：`.docs/NBot/参考材料/竞品功能调研-t3code-orca-2026-12-09.md`
> **交互原型**：`.docs/NBot/原型/t3code-alignment.html`
> **本轮拍板（2026-12-09）**：只对齐 T3Code 的工具可观测性与审查体验；不对齐权限放手、自动模式与 IDE 化；MCP App 本轮只做通用结果卡。
> **实现状态（2026-12-09）**：仅方案设计与可丢弃原型，未修改业务源码；原型方向待用户确认后，再进入 `wf-plan` 切片。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

把 Code 会话里现在逐条铺开的 `[tool_call]` 原始日志，改成“本轮用了哪些工具”的摘要 + 可展开时间线 + 可读结果卡；再给会话加上“本次加载了什么能力”的透视、工作流三模式、联网搜索三态和 MCP 服务白名单/审计。所有数据仍由本机 Worker 采集、云端 Hub 落库、三端 Web 共用同一套界面。

- **与既有系统的关系**：嵌入现有 Code 工作台，不改 7 大外部助手适配链路，不改 Chat 与家庭记忆，不改本地审批硬门禁。
- **本期范围与非目标**：范围见 `01` §3.10；明确不做完整 MCP App、MCP 代理、工具级逐次审批、LSP/Monaco/内嵌 IDE，也不拿 Codex 原生 skills 替换 NBot 工作流。

### 2. 技术路线与选型决定

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| **工具调用展示** | **方案 A（推荐）**：前端聚合 + 复用现有 `code_session_events.payload`；成本低（主要改 Web，1~2 个切片）；局限是历史消息的 `code_messages.events_json` 仍是摘要，时间线以事件流为准；退出成本低（纯展示层，可回滚）。**方案 B**：重构后端事件模型，统一历史与实时事件；成本中（Worker/Hub/Web + 迁移）；局限是改动面大、回归风险高；退出成本中。**维持现状**：继续逐条 `[tool_call]`；成本 0；局限是手机端难读、信任感低；退出成本 0。 | 选 **A**。现有 `payload` 已带 `itemType/status/itemId/threadId`，先低风险验证信息架构；若历史一致性不足，再用 B 补事件模型。 |
| **MCP 安全策略** | **方案 A（推荐）**：审计 + 只读 token 建议 + 服务级白名单；成本中（Worker 配置 + Hub 审计 + 设置页，2~3 个切片）；局限是只能按 MCP 服务整体启停，不能拦截单个工具；退出成本中（策略表和审计数据可保留）。**方案 B**：NBot 自建 MCP 代理，做工具级逐次审批；成本高（代理协议、OAuth、超时、审计）；局限是维护量大；退出成本高。**维持现状**：MCP 调用不经过 NBot 审批；成本 0；局限是有副作用的 GitHub 等工具可绕过审批；退出成本 0。 | 选 **A**。先堵最大风险，把“哪些服务能进来”管住；工具级审批/MCP 代理放二期，避免拖慢整体交付。 |
| **Code 工作流** | **方案 A（推荐）**：三模式 + 透明度；成本中（会话字段 + Worker prompt + 技能禁用 + UI，2 个切片）；局限是 `disabledPluginIds` 依赖 Codex 版本，需真机验证；退出成本低（开关可回退）。**方案 B**：完全改用 Codex 原生 skills；成本中；局限是丢掉跨 7 助手统一与中文工作流；退出成本高。**维持现状**：两套工作流共存；成本 0；局限是行为不可预测、可能互相打架；退出成本 0。 | 选 **A**。保留 NBot 工作流作为默认，同时给需要原生技能的用户出口；不拿差异化换对齐。 |
| **联网搜索** | **方案 A（推荐）**：会话级三态；成本低（字段 + 菜单 + Codex 配置，1 个切片）；局限是 Codex 版本/账号能力不一致；退出成本低。**方案 B**：默认全开；成本低；局限是隐私、成本和可预测性差；退出成本低。**维持现状**：不提供开关；成本 0；局限是主人无法显式控制；退出成本 0。 | 选 **A**。默认 `跟随助手`，把选择权交给主人；不强制全开。 |
| **MCP App 展示** | **方案 A（推荐）**：通用 MCP 结果卡（文本/Markdown/JSON/链接/错误）；成本中（1~2 个切片）；局限是没有 GitHub 资料卡这类富交互；退出成本低。**方案 B**：完整 MCP Apps（iframe 沙箱、CSP、postMessage、鉴权）；成本高；局限是攻击面与维护成本大；退出成本高。**维持现状**：原始文本；成本 0；局限是可读性差；退出成本 0。 | 选 **A**。先把工具结果读明白；完整 MCP Apps 等有明确需求再接。 |

### 3. 界面原型 / 使用效果演示

- **可交互三态原型**：`.docs/NBot/原型/t3code-alignment.html`（双击浏览器打开，顶部可切换「正常 / 无数据 / 报错或无权」，已使用 `01` §3.10 的样例数据）。
- **风格**：沿用 NBot 现有 Code 工作台（浅色纯白 + 炭黑主控 + 绿色状态），不另出风格板。
- **页面区域与核心交互一览**：

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 会话头部 | 会话标题、项目、Agent、runtime 徽标、权限；「工作流：NBot 自动」菜单、「联网：跟随助手」菜单、「本次加载」入口 | 正常：徽标与菜单可点；空态：无会话时显示引导；报错态：runtime 回退/不可用时显示原因 | 工作流菜单的选项文案是假设，最终以 `01` §3.10 为准 |
| 本轮工具摘要 | “本轮调用 7 个工具 · 用时 18.4s”，彩色 chips：命令 ×2、GitHub ×2、context7 ×1、网页搜索 ×1、文件 ×1、1 个失败 | 正常：显示计数与状态；空态：“本轮还没有工具调用”；报错态：失败 chip 变红并显示原因 | 计数口径按“工具调用条目”去重后统计，不按 started/completed 双事件计数 |
| 工具时间线 | 每行：图标、工具名/命令、类型、状态、耗时、结果预览；点行展开详情 | 正常：按时间顺序；空态：折叠为空；报错态：失败行红底 + 重试/查看详情 | 耗时来自 provider 或 started/completed 差值，缺失时显示“—” |
| 工具结果卡 | 命令输出、文件 Diff、MCP 结果、网页搜索来源、错误详情；长内容折叠 | 正常：按工具类型渲染；空态：不显示空卡；报错态：错误卡 + 人话建议 | MCP 结果本轮只做通用卡，不是完整 MCP App |
| 本次加载能力透视 | 工作流模式、Codex 技能数量/名称、MCP 服务与工具数、联网搜索状态、权限 | 正常：分组展示；空态：“本次未加载额外技能/MCP”；报错态：探测失败显示原因，不伪造 0 | 技能/MCP 列表来自 Worker 探测，可能与用户本机配置实时变化 |
| 工作流模式菜单 | `NBot 工作流（默认）` / `跟随助手原生` / `关闭`；NBot 模式下继续显示 10 项工作流技能 | 正常：当前项打勾；空态：不适用；报错态：切换失败回退原值并提示 | 中途切换只影响下一条消息；历史消息保留当时标签 |
| 联网搜索菜单 | `跟随助手（默认）` / `开启` / `关闭`，并说明“新会话生效”或“跟随 Codex 配置” | 正常：当前项打勾；空态：不适用；报错态：Codex 不支持时置灰并说明 | 会话首条消息后修改可能需新建会话/重启线程，原型按“新会话生效”标注 |
| MCP 审计页 | 时间、会话、服务、工具、风险、状态、耗时、脱敏预览；按服务/状态筛选 | 正常：表格 + 筛选；空态：“还没有 MCP 调用”；报错/无权：非主人显示“仅主人可查看” | 审计预览默认截断，完整内容仍在会话事件中 |
| 手机端 | 头部收成两行；工具摘要 chips 换行；时间线与结果卡全宽；工作流/联网用底部弹层 | 同桌面三态；空态与错误态文案不堆技术术语 | 手机端本轮只做 Code 会话，不改 Chat 布局 |

- **核心业务流程图**：

```mermaid
flowchart LR
    A["主人发送 Code 任务"] --> B["Worker 按会话策略启动 Codex app-server"]
    B --> C["thread/start 注入联网与 MCP 白名单配置"]
    C --> D["turn/start 注入工作流模式与技能禁用列表"]
    D --> E["Codex 产生工具事件"]
    E --> F["Worker 归一化：类型/服务/状态/耗时/脱敏摘要"]
    F --> G["Hub 分配 seq 落库并推送 owner"]
    G --> H["Web 聚合本轮工具摘要"]
    H --> I["展开时间线 / 结果卡 / 本次加载"]
    F --> J["Hub 写 MCP 审计表"]
    J --> K["设置页 MCP 审计查询"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - MCP 只能按“服务”整体启停，不能拦截已允许服务里的单个工具；有副作用的工具仍可能执行。兜底：默认推荐只读/最小权限 token，审计全部调用，白名单只放需要的服务。
  - Codex app-server 仍是 experimental API，`config`、`disabledPluginIds`、`effort` 等字段随版本变化；兜底：启动时探测版本，字段不支持时显式提示并降级，不静默假装生效。
  - 工作流模式对 `superpowers` 插件的禁用依赖 `turn/start.disabledPluginIds`；若当前 Codex 版本不支持，退化为 prompt 软约束，并在「本次加载」里标明“软约束”。
  - 联网搜索三态是否生效取决于 Codex 版本与账号能力；不支持时菜单置灰并说明原因。
  - 工具输出可能含密钥、个人信息或大段 JSON；兜底：Worker 侧脱敏 + 截断，审计只存摘要，UI 标注“已截断”。
  - 工具事件很多时时间线可能很长；兜底：默认折叠、每轮最多展示最近 200 条，历史用分页补拉。
- **待确认事项总表**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | `获批按默认推进` | MCP 默认策略：老工作区沿用全部服务，还是直接切白名单？ | 老工作区保持 `all`（全部允许，仅审计），新工作区也默认 `all`，主人在设置页可切 `allowlist` | `01` §3.10.6、`02` §6.1/§6.5 |
| Q-02 | `获批按默认推进` | MCP 审计保留多久？会话删除后是否保留？ | 审计独立保留 180 天，会话删除后保留（`code_session_id` 置空 + 会话标题快照） | `02` §6.1、审计清理任务 |
| Q-03 | `获批按默认推进` | `NBot 工作流` 模式是否默认禁用 `superpowers` 插件？ | 默认禁用 `superpowers@openai-api-curated`；其他插件不动 | `02` §6.5、`01` §3.10.4 |
| Q-04 | `获批按默认推进` | 联网搜索是否需要域名白名单？ | 本轮不做域名白名单，只做三态开关 | `02` §6.5、`01` §3.10.5 |
| Q-05 | `获批按默认推进` | 工具结果卡默认展示多少内容？ | 命令输出/工具结果默认 8KB，审计摘要 4KB，超出标注“已截断” | `02` §6.4、UI 组件 |
| Q-06 | `获批按默认推进` | 完整 MCP App 什么时候做？ | 至少收到 3 个真实使用需求后再评估，本轮不做 | `01` §3.10.7、`02` §2 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。项目红线：ARM64 兼容、三层记忆隔离、Code 权限分级与零误改、coding_flow 零污染、凭据脱敏、家人端人话兜底。

### 5. 核心指标计算口径总表

本轮不涉及报表/统计/大屏指标，本节不适用。工具调用计数口径仅用于 UI 摘要：按 `providerItemId` 合并 started/completed 后，每个工具调用计 1 次；缺失 `providerItemId` 时按 `eventId` 计。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**6.1.1 `code_sessions` 扩展**

```sql
ALTER TABLE code_sessions
  ADD COLUMN workflow_mode varchar(16) NOT NULL DEFAULT 'nbot',
  ADD COLUMN web_search_mode varchar(16) NOT NULL DEFAULT 'inherit';
```

- `workflow_mode`：`nbot` / `native` / `off`；默认 `nbot`，历史会话不改变原有 NBot 工作流行为。
- `web_search_mode`：`inherit` / `on` / `off`；默认 `inherit`，沿用本机 Codex 配置。
- 两者都可在会话中修改；`workflow_mode` 下一条消息生效，`web_search_mode` 对已启动线程可能需新建会话/重启线程，UI 明确提示。

**6.1.2 `authorized_projects` 与 `worker_nodes` 扩展**

```sql
ALTER TABLE authorized_projects
  ADD COLUMN mcp_policy_mode varchar(16) NOT NULL DEFAULT 'all';

ALTER TABLE worker_nodes
  ADD COLUMN mcp_servers jsonb NOT NULL DEFAULT '[]'::jsonb;
```

- `authorized_projects.mcp_policy_mode`：`all` 表示所有本机 MCP 服务允许加载，仅审计；`allowlist` 表示只加载 `code_mcp_server_policies` 中 `mode='allow'` 的服务，其余通过 Codex `thread/start.config.mcp_servers.<name>.enabled=false` 关闭。老工作区默认 `all`，避免升级后 MCP 突然不可用；主人在设置页显式切 `allowlist`。
- `worker_nodes.mcp_servers`：Worker 最近一次上报的 MCP 服务清单（名称、工具数、探测时间），供设置页展示与白名单选择；Worker 重连后覆盖更新。

**6.1.3 `code_mcp_server_policies`（新表）**

```sql
CREATE TABLE IF NOT EXISTS code_mcp_server_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  server_name varchar(128) NOT NULL,
  mode varchar(16) NOT NULL DEFAULT 'allow',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_code_mcp_server_policies UNIQUE (project_id, server_name)
);

CREATE INDEX IF NOT EXISTS idx_code_mcp_server_policies_project
  ON code_mcp_server_policies(project_id);
```

- `mode` 目前只支持 `allow`；后续可扩展 `deny`/`ask`。
- 白名单是“按工作区”配置，不跨工作区复用。

**6.1.4 `code_mcp_audit`（新表）**

```sql
CREATE TABLE IF NOT EXISTS code_mcp_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id uuid REFERENCES code_sessions(id) ON DELETE SET NULL,
  session_title varchar(120),
  event_id varchar(128) NOT NULL,
  server_name varchar(128) NOT NULL,
  tool_name varchar(128) NOT NULL,
  risk varchar(16) NOT NULL DEFAULT 'unknown',
  status varchar(32),
  duration_ms integer,
  arguments_preview text,
  result_preview text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_code_mcp_audit_created
  ON code_mcp_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_code_mcp_audit_server
  ON code_mcp_audit(server_name, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_code_mcp_audit_event
  ON code_mcp_audit(code_session_id, event_id)
  WHERE code_session_id IS NOT NULL;
```

- 只在 MCP 工具调用进入 `completed` / `failed` 终态时插入，避免 started/completed 双写。
- 审计只存脱敏摘要，不存完整参数/结果；完整内容仍在 `code_session_events.payload`（同样脱敏 + 截断）。
- `ON DELETE SET NULL` + `session_title` 快照保证会话删除后审计仍可追溯；180 天清理任务见 §7。

**6.1.5 `code_session_events` 复用**

- 不新增表；继续存 `payload`，新增 `payload.tool` 结构化字段（见 §6.4）。
- 可选索引（数据量大时再加）：

```sql
CREATE INDEX IF NOT EXISTS idx_code_session_events_tool_kind
  ON code_session_events ((payload->'tool'->>'kind'))
  WHERE kind = 'tool_call';
```

**6.1.6 迁移与兼容**

- 新迁移按切片拆分，避免多个切片并行改同一文件：`0016_code_workflow_mode.sql`（S4）、`0017_code_web_search_mode.sql`（S6）、`0018_worker_mcp_servers.sql`（S8）、`0019_code_mcp_policy.sql`（S10）、`0020_code_mcp_audit.sql`（S11）；执行时以实际迁移编号为准。
- 所有新增字段都有默认值，向前兼容；不回填历史事件，旧事件按 `payload.itemType` 兼容解析。
- 历史 `code_messages.events_json` 不改；时间线以 `code_session_events` 为准，旧消息仍显示原摘要。

#### 6.2 接口 / 命令 / 模块契约

**6.2.1 公共约定**

- 所有 Code 接口前缀 `/api/v1/code`；仅主人 `role='owner'` 可访问；家人访问返回 403 且不泄露数据。
- 统一返回 `{ data, error? }`；错误码沿用现有 `ErrorCode`；敏感字段必须经 `redactSensitiveText`。
- 会话事件仍由 Worker 提供稳定 `eventId`，Hub 分配 `seq` 并幂等去重。

**6.2.2 共享 DTO（`packages/shared/src/code.ts`）**

```ts
export const CodeWorkflowModeSchema = z.enum(['nbot', 'native', 'off']);
export type CodeWorkflowMode = z.infer<typeof CodeWorkflowModeSchema>;

export const CodeWebSearchModeSchema = z.enum(['inherit', 'on', 'off']);
export type CodeWebSearchMode = z.infer<typeof CodeWebSearchModeSchema>;

export const CodeMcpPolicyModeSchema = z.enum(['all', 'allowlist']);
export type CodeMcpPolicyMode = z.infer<typeof CodeMcpPolicyModeSchema>;

export interface CodeToolMeta {
  kind: 'command' | 'file' | 'mcp' | 'search' | 'subagent' | 'other';
  server?: string;
  name?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  durationMs?: number;
  risk?: 'read' | 'write' | 'unknown';
  argumentsPreview?: string;
  resultPreview?: string;
  truncated?: boolean;
}
```

- `CodeSessionDto` 增加 `workflowMode: CodeWorkflowMode`、`webSearchMode: CodeWebSearchMode`。
- `AuthorizedProjectDto` 增加 `mcpPolicyMode: CodeMcpPolicyMode`。
- `CodeStreamEventDto.payload` 增加可选 `tool?: CodeToolMeta`。
- 新增 `CodeMcpServerPolicyDto`、`CodeMcpAuditDto`。

**6.2.3 会话设置接口**

`PATCH /api/v1/code/sessions/:id`（owner）

| 字段 | 必填 | 校验 |
| --- | --- | --- |
| `workflowMode` | 否 | `nbot` / `native` / `off` |
| `webSearchMode` | 否 | `inherit` / `on` / `off` |
| `permissionMode` | 否 | 已有逻辑不变 |
| `modelId` / `reasoningEffort` | 否 | 已有逻辑不变 |

- 处理逻辑：校验归属 → 更新 `code_sessions` → 写 `code.stream` 的 `status`/系统消息（可选）→ 返回最新 `CodeSessionDto`。
- 若会话正在运行，`workflowMode` 从下一条消息生效；`webSearchMode` 返回 `appliesTo: 'next_session'` 提示，前端展示“新会话生效”。

**6.2.4 MCP 策略接口**

`GET /api/v1/code/projects/:id/mcp-policy`（owner）

- 返回 `{ mode, servers: CodeMcpServerPolicyDto[] }`。

`PUT /api/v1/code/projects/:id/mcp-policy`（owner）

- 入参：`{ mode: 'all' | 'allowlist', servers: string[] }`。
- 处理：事务内更新 `authorized_projects.mcp_policy_mode`，覆盖该工作区的 allow 行；只允许已探测到的 server 名；返回最新策略。
- 影响：只影响该工作区新建会话；已运行会话保持启动时策略，UI 明确提示。

`GET /api/v1/code/mcp/servers`（owner）

- 返回 Worker 最近一次上报的 MCP 服务清单：`{ name, toolCount, enabled, lastSeenAt }`。
- Worker 在会话初始化后通过 `capability_update` 事件上报；Hub 写入 `worker_nodes.mcp_servers`，Worker 重连后覆盖更新。

**6.2.5 MCP 审计接口**

`GET /api/v1/code/mcp/audit`（owner）

| 查询参数 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 否 | 按会话过滤 |
| `server` | 否 | 按 MCP 服务过滤 |
| `status` | 否 | `completed` / `failed` / `cancelled` |
| `limit` | 否 | 默认 50，最大 200 |
| `cursor` | 否 | 分页游标，按 `created_at,id` 倒序 |

- 返回脱敏摘要；非主人 403；空态返回 `items: []`。

**6.2.6 Worker 协议扩展**

`code.run_turn` 入参增加：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `workflowMode` | `'nbot' \| 'native' \| 'off'` | 缺省 `nbot` |
| `webSearchMode` | `'inherit' \| 'on' \| 'off'` | 缺省 `inherit` |
| `mcpPolicy` | `{ mode: 'all' \| 'allowlist', allowedServers: string[] }` | 缺省 `all` |

`code.stream` 的 `tool_call` / `diff` / `subagent` 事件 `payload` 增加 `tool: CodeToolMeta`。

`capability_update` 事件增加：

```ts
{
  workflowMode: CodeWorkflowMode;
  webSearchMode: CodeWebSearchMode;
  skills: Array<{ name: string; source?: string }>;
  mcpServers: Array<{ name: string; toolCount: number; enabled: boolean }>;
  probedAt: string;
}
```

#### 6.3 代码落点与模块边界

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 共享契约 | `packages/shared/src/code.ts` | 新增 workflow/webSearch/MCP 枚举、DTO、`CodeToolMeta` |
| 服务端路由 | `apps/server/src/routes/code.ts` | 会话设置、MCP 策略、MCP 审计查询 |
| 服务端 WS | `apps/server/src/ws/workerHub.ts` | 接收 `tool` 元数据、写审计表、广播 |
| 服务端 Schema | `apps/server/src/db/schema/code.ts` | 新字段/新表（含 `worker_nodes.mcp_servers`） |
| 迁移 | `apps/server/drizzle/0016_code_workflow_mode.sql` ~ `0020_code_mcp_audit.sql` | 按切片拆分的向前兼容 DDL（S4/S6/S8/S10/S11） |
| Worker 客户端 | `packages/worker/src/client.ts` | 解析新入参、传给运行时、上报 capability |
| Codex 运行时 | `packages/worker/src/runtime/codexAppServerRuntime.ts` | thread/turn 配置、MCP 白名单、联网三态、技能禁用 |
| Codex 事件归一 | `packages/worker/src/runtime/codexEventNormalizer.ts` | 提取 `tool` 元数据、脱敏/截断 |
| 运行时契约 | `packages/worker/src/runtime/types.ts` | `SessionOptions` / `TurnInput` 新字段 |
| 工作流 | `packages/worker/src/workflowEngine.ts` | 三模式 prompt 构造 |
| Web 会话 | `apps/web/src/components/CodeThread.tsx` | 集成摘要/时间线/结果卡/菜单 |
| Web 新组件 | `apps/web/src/components/ToolTimeline.tsx`、`ToolResultCard.tsx`、`SessionCapabilitiesPopover.tsx`、`McpAuditPanel.tsx` | 展示与交互 |
| Web API/WS | `apps/web/src/lib/api.ts`、`apps/web/src/lib/wsClient.ts` | 新接口与事件类型 |

**保护禁区**：不改 `apps/server/src/services/` 的记忆/群聊/备份逻辑；不改 `packages/worker/src/approvalGate.ts` 的审批语义；不把原型 HTML 拷进 `apps/`；不在目标项目写 `.agents/` 或 `AGENTS.md`。

#### 6.4 工具事件归一化与分组规则

**6.4.1 Worker 归一化**

`codexEventNormalizer` 对每个 item 增加：

- `kind`：`command` / `file` / `mcp` / `search` / `subagent` / `other`。
  - `commandExecution` / `command` / `shell` / `terminal` → `command`
  - `fileChange` / `patch` / `diff` → `file`
  - `mcpToolCall` / 含 `mcp` → `mcp`
  - `webSearch` / `search` → `search`
  - `subagent` / `collab` / `agent` → `subagent`
- `server`：MCP item 的 `server` / `serverName` / `mcpServer`。
- `name`：MCP `tool` / `toolName`，命令取 `command` 首行，搜索取 `query`。
- `status`：优先 `item.status`，否则按 `phase` 映射。
- `durationMs`：`item.durationMs` / `duration`；缺失时用 started/completed 时间差。
- `risk`：MCP `annotations.readOnlyHint === true` → `read`；`destructiveHint === true` → `write`；否则 `unknown`。
- `argumentsPreview` / `resultPreview`：JSON 序列化后经 `redactSensitiveText`，分别截断 2KB/4KB，超出标 `truncated: true`。

**6.4.2 Web 分组与去重**

- 按 `runId` 分组；同一 `providerItemId` 的 started/completed 合并为一行。
- 合并规则：`completed` 覆盖 `running`；`failed` 优先展示；保留最大 `durationMs`。
- 摘要 chips：`command` / `mcp`（按 server 细分）/ `search` / `file` / `failed`。
- 每轮默认展示最近 200 条；超出显示“查看更早”，走 `GET /code/sessions/:id/events?afterSeq=` 分页。

**6.4.3 存储与脱敏**

- `code_session_events.payload.tool` 存脱敏后的摘要；`content` 仍保留展示文本，但截断到 8KB。
- Hub 写 `code_mcp_audit` 时只使用 `payload.tool` 摘要，不重新解析完整结果。
- 审计插入与事件插入在同一事务；`eventId` 幂等，重发不重复写。

#### 6.5 Codex 配置矩阵

| 设置 | Codex 位置 | 值 | 备注 |
| --- | --- | --- | --- |
| `workflowMode=nbot` | `turn/start.disabledPluginIds` | `['superpowers@openai-api-curated']` | 禁用冲突插件；prompt 继续注入 NBot 规范 |
| `workflowMode=native` | `turn/start.disabledPluginIds` | `[]` | 不禁用；不注入 NBot 规范 |
| `workflowMode=off` | `turn/start.disabledPluginIds` | `[]` | 只发原始指令 |
| `webSearchMode=inherit` | `thread/start.config` | 不设置 `tools.web_search` | 沿用本机 Codex 配置 |
| `webSearchMode=on` | `thread/start.config` | `{ tools: { web_search: true } }` | 不支持时菜单置灰 |
| `webSearchMode=off` | `thread/start.config` | `{ tools: { web_search: false } }` | 显式关闭 |
| `mcpPolicy.mode=all` | `thread/start.config` | 不设置 `mcp_servers` | 全部加载，仅审计 |
| `mcpPolicy.mode=allowlist` | `thread/start.config` | `{ mcp_servers: { [name]: { enabled: false } } }` | 对不在白名单的服务逐个关闭 |

- `thread/start` 的 `config` 已在 `codex-cli 0.175.0` 实测可用：`mcp_servers.github.enabled=false` 后 `mcpServerStatus/list` 中 github 工具数为 0。
- `turn/start` 的 `disabledPluginIds` 已存在于协议；插件 ID 以 `plugin/list` / `skills/list` 实际返回为准，当前按配置键 `superpowers@openai-api-curated` 设计，需用真实 Codex 回合验证 `superpowers:using-superpowers` 不再自动触发。
- **协议修正（P0 前置）**：`turn/start` 的思考强度字段是 `effort`，不是当前的 `reasoningEffort`；`thread/start` 的 `mcpServers`/`reasoningEffort`/`additionalDirectories` 不在 0.175.0 协议中，需改为 `config`/`effort`，否则模型/思考强度选择会被忽略。

#### 6.6 MCP 白名单执行流程

1. Worker 初始化 Codex app-server 后调用 `mcpServerStatus/list`，拿到全局服务名与工具数。
2. 根据 `mcpPolicy` 计算 `disabled = allServers - allowedServers`。
3. `thread/start` / `thread/resume` 传 `config.mcp_servers[disabled].enabled = false`。
4. 发 `capability_update` 事件上报 `skills`、`mcpServers`、`webSearch`。
5. 运行中收到 MCP item 事件 → 归一化 → Hub 落事件 + 审计。
6. 若 `thread/start` 失败，显式报 `CODEX_THREAD_START_FAILED`；不回退到“全部允许”，避免安全策略静默失效。

**6.6.1 P0 启动前置（不属于 T3 对齐范围，但必须先修）**

- Windows 下 `detectBinary(['codex'])` 目前会取 `where` 第一条，可能命中 npm 的无扩展名 shim `C:\Users\<user>\AppData\Roaming\npm\codex`；直接 `spawn` 会 `ENOENT`，导致 `CodexAppServerRuntime.openSession()` 报 `JSONL_RPC_EXITED`。
- 最小修法：Windows 下优先选择 `.exe` / `.cmd` / `.bat`，过滤无扩展名 shim；或允许 Worker 显式配置 `codexCommand` 指向 `codex.cmd`。
- 该修复走通道一 `wf-fix`，不混入本轮 T3 对齐切片；未修复前 Codex 会话可能起不来，P1–P4 只能在 Mock/其他 Agent 上验证。

---

### 7. 可靠性、测试接缝与交付自检

- **可靠性与安全设计**：
  - **事务边界**：事件落库与 MCP 审计插入同一事务；审计失败不阻塞事件广播，但记录错误日志并标记 `audit_failed`（可观测）。
  - **幂等**：`eventId` 唯一约束；审计 `(code_session_id, event_id)` 唯一；Worker 重发不重复。
  - **并发**：同一会话仍只允许一个活动轮次；不同会话并行不受影响。
  - **权限**：所有新接口 owner-only；家人 403；审计预览脱敏；不向前端回显 token。
  - **外部依赖**：`skills/list` / `mcpServerStatus/list` 超时 8s，失败只影响“本次加载”展示，不阻塞发消息；Codex 不支持字段时显式提示。
  - **清理**：`code_mcp_audit` 保留 180 天，每日清理任务删除过期行；会话删除后审计保留（`code_session_id` 置空）。
  - **性能**：时间线默认折叠、每轮最多 200 条；审计查询分页；事件 payload 截断。
- **核心测试接缝**：
  - Worker 单测：`codexEventNormalizer` 对 command/MCP/search/file 的 `tool` 元数据、脱敏、截断、started/completed 合并。
  - Worker 单测：`CodexAppServerRuntime` 的 thread config 构造（web search 三态、MCP 白名单禁用）；`TurnInput.workflowMode` 对应 `disabledPluginIds`。
  - Worker 单测：`buildWorkflowWrappedPrompt` 三模式；`native`/`off` 不注入 NBot 规范。
  - Server 集成：新建/修改会话设置、MCP 策略 CRUD、审计查询 owner-only、事件重放幂等。
  - Web 组件：`ToolTimeline` 分组/去重/失败态；`ToolResultCard` 各类型；三态（正常/无数据/报错或无权）。
  - 真机人工：Codex + GitHub/context7 各跑一轮；切换工作流三模式；联网三态；白名单关闭 github 后确认工具数 0；审计页可见。
- **不可静态核验项**：Codex `disabledPluginIds` 对 `superpowers` 的实际效果、联网搜索在账号侧的可用性、MCP 工具结果的真实形状，需真机复验。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过：已新增 `01` §3.10 与 D-15~D-19，未改旧口径 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过：前半截只讲用户看到/点到什么，技术细节放 §6 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 通过：5 条路线已由用户拍板；老项目沿用现有基线，无新项目建档 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 原型已按现有 NBot Code 改版原型的视觉体系重做：`.docs/NBot/原型/t3code-alignment.html`，含正常/无数据/报错或无权三态与假设标签；待用户确认方向 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：不改记忆隔离/审批语义/零污染；MCP 审计脱敏 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：§7 列出事务、幂等、超时、清理、真机复验项 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：Q-01~Q-06 均有默认方案与改口径落点 |
