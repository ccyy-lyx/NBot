# NBot Code 会话体验方案设计（展示、输入与会话管理）

> 本文档为阶段 2（`wf-design`）产物，依据唯一需求事实源：`.docs/NBot/01-NBot-需求说明.md` §3.12 与 D-32～D-42。
> **阅读说明**：前半截（第 1~4 章）全部用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐用，非技术人员可跳过。若前后两截含义冲突，以前半截人话内容为准并停机确认。
> 交互原型：`.docs/NBot/原型/code-session-ux.html`（零依赖单文件，双击浏览器打开；顶部可切「正常 / 空态 / 报错」与三个演示页面）。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：Code 会话继续把每一轮的原始事件完整存下来，但界面不再把 `[thought]`、`[tool_call]` 逐行铺进气泡；每轮只显示助手正文，再加一条可展开的「执行摘要」（时长、命令数、文件数、其他工具数），展开后按时间线看命令、文件 Diff、搜索、MCP 与错误结果卡。注入给助手的工作流提示只在设置页只读查看，不再出现在会话正文。输入区按 T3 的上下两层重排：输入框独占一行，附件/技能/工作区在下一行左侧，模型/权限/语音/发送在右侧。Code 会话新增归档、永久删除与复制 ID；Chat 与 Code 的侧栏、最近列表彻底分开，Code 待办用右上角铃铛跨模式提醒。
- **与既有系统的关系**：不改 Chat 的聊天、群聊、记忆与备份；复用 Chat 已有的软归档/永久删除交互、现有 Code 事件表、模型选择器、审批与提问链路；不改变内置 `coding_flow` 的注入内容本身，只改变它被展示与被观察的方式。
- **本期范围与非目标**：完整范围见 `01` §3.12（15 条规则）；明确不做见 §3.12 第 15 条（不删助手本机历史、不做会话搜索、不改完成/失败通知、不改工作区级联删除、不重做整体视觉主题）。

### 2. 技术路线与选型决定

> 技术栈与架构沿用 `.agents/rules/项目基线.md`，无新增选型决策、无新增独立部署单元。以下均为实现层面的「维持现状 / 最小改动」取舍，不触发选型决策卡。

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| 工具时间线的数据来源 | **A（推荐）**：扩展现有 `code_messages.events_json` 的事件项，附带工具元数据；历史消息自带时间线，无需额外查询。B：给 `code_messages` 加 `run_id`，时间线改为按 `run_id` 关联 `code_session_events`；数据更全，但需要迁移，且旧消息没有 `run_id`，历史会话时间线会缺失。 | 选 A。历史消息自包含、无需迁移；实时轮次继续用 `codeRuntimeEventsBySession`，结束后由服务端落盘的 `events_json` 接管；旧消息没有工具元数据时按旧事件降级为文本卡，不伪造工具计数。 |
| 归档的存储方式 | **A（推荐）**：`code_sessions.archived_at` 可空时间列，列表默认过滤。B：独立 `code_session_archives` 表。 | 选 A。与 Chat 的 `archived_at` 语义一致，查询简单，删除时无需额外清理关联表。 |
| 生命周期审计的落点 | **A（推荐）**：复用现有 `code_permission_audit`（`event_type` 记 `code_session.archive/unarchive/delete`，`metadata` 记标题/助手/原状态）。B：新建审计表。 | 选 A。该表没有到 `code_sessions` 的外键，删除会话后审计仍在；避免为三条低频操作新建一张表。 |
| Chat/Code 列表隔离 | **A（推荐）**：侧栏条目增加 `mode` 标记，由 `AppShell` 按当前模式过滤；数据本身已由两套 API 分开。B：给 Chat 会话接口增加 `mode=chat` 参数。 | 选 A。问题根因是前端把两套列表合并成一个 `sidebarItems`，服务端数据源本来就是分开的；前端过滤改动最小，且不影响深链。 |
| 注入内容只读预览 | **A（推荐）**：Worker 新增 `workflow.preview_injection` RPC，按当前技能与示例任务实时拼接，Hub 透传给设置页。B：Hub 保存一份工作流正文副本。 | 选 A。工作流正文只在 Worker 本地，避免 Hub 与随仓副本双份维护；预览不写文件、不执行任务。 |

### 3. 界面原型 / 使用效果演示

- **原型文件**：`.docs/NBot/原型/code-session-ux.html`（贴合现有浅色主题；顶部控制条可切「正常 / 空态 / 报错」，页面可切「会话消息 / 会话管理 / 注入与边界」，可勾选手机 390px 画框）。
- **页面区域与核心交互一览**：

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| Code 会话消息 | 用户原文气泡 + 助手正文 + 一条「本轮执行摘要」；点摘要展开时间线与命令/文件/MCP/搜索/错误结果卡；思考单独折叠；顶部「⋯」可归档/删除/复制 ID | 正常：完整摘要与结果卡；空态：还没有消息，仅保留输入区；报错：Cursor 未返回正文的红色提示、失败卡与离线禁用输入区 | 折叠默认收起且刷新不记忆；命令 64KB / Diff 256KB 截断 |
| Code 输入区 | 第一行完整输入框；第二行左侧附件、技能、工作区，右侧模型/档位、权限、语音、圆形发送；附件 chip 可删除；Enter 发送、Shift+Enter 换行 | 正常：完整两层布局；空态：空输入框与同一套控件；报错：离线时输入区置灰并提示先开机连接 | 手机端语音入口不隐藏；输入法选词期间不误发 |
| 会话管理 | 会话行尾与顶部「⋯」的归档/删除/复制 ID；「已归档」抽屉可恢复或永久删除；删除二次确认 | 正常：菜单与抽屉可用；空态：暂无会话/暂无归档；报错：运行中会话被拦下，提示先停止 | 永久删除只在已归档中提供；归档不计入活跃并发 |
| Chat / Code 模式隔离 | 聊天模式侧栏只显示 Chat；编程模式只显示 Code；右上角铃铛显示 Code 待办数量，点击直达 | 正常：列表按模式切换、铃铛数量同步；空态：对应模式空列表；报错：无权限时不显示 Code 入口 | 铃铛只统计待审批与待回答，仅主人可见 |
| 设置 → 编程工作流 | 显示内置工作流版本、刷新按钮与「查看注入内容」；弹窗只读展示固定前导、技能规范、通用底线与项目规则 | 正常：只读预览；空态：未加载，提示先刷新；报错：Worker 离线，保留上次版本并说明 | 预览不写目标项目、不执行任务 |

- **核心业务流程图**：

```mermaid
flowchart LR
    A["用户在 Code 输入区发送任务"] --> B["Hub 保存用户原文并派发给 Worker"]
    B --> C["Worker 注入工作流指令后调用助手"]
    C --> D["助手事件归一化：正文 / 思考 / 工具 / 文件 / 错误"]
    D --> E{"是不是 userMessage 回传？"}
    E -- "是" --> F["标记为内部事件，不进入正文"]
    E -- "否" --> G["Hub 持久化事件与消息"]
    G --> H["Web 折叠为执行摘要 + 时间线 + 结果卡"]
    H --> I["用户展开查看命令 / Diff / 搜索 / MCP / 错误"]
```

```mermaid
flowchart LR
    A["会话行或顶部菜单"] --> B{"归档 / 删除 / 复制"}
    B -- "归档" --> C{"会话在运行吗？"}
    C -- "是" --> D["拒绝并提示先停止当前任务"]
    C -- "否" --> E["写入 archived_at + 审计"]
    E --> F["从主列表移出，进入已归档"]
    B -- "删除" --> G{"已在已归档吗？"}
    G -- "否" --> H["拒绝：永久删除只在已归档中提供"]
    G -- "是" --> I["二次确认 + 审计 + 级联删除 NBot 记录"]
    B -- "复制" --> J["复制 NBot 会话 ID 并轻提示"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - Cursor SDK 1.5.x 的流事件名称可能与当前映射不一致；先修映射，仍取不到正文时显示具体原因并提供「切换到 cursor-agent 重试」，不自动重放已执行的工具。
  - 旧会话没有工具元数据：时间线按旧事件降级为文本卡，摘要只显示能确定的计数（命令/文件无法识别时显示「未记录」），不伪造 0。
  - 超大输出按 64KB / 256KB 截断；二进制或 UTF-16 按附件展示。截断只影响展示，原始事件仍在 `code_session_events`。
  - 归档/删除在 Worker 离线时仍可操作（会话不在运行）；删除只清理 NBot 记录，助手本机原生历史保留。
  - 迁移编号：`0016/0017` 已被模型能力目录批次占用，本批使用 `0018`；T3Code 对齐计划里预留的 `0016~0020` 需在恢复该批次时顺延重排，避免撞号。
- **待确认事项总表（继承 `01` 第 5 节 Q-06～Q-09）**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-06 | `获批按默认推进` | Cursor SDK 1.5.x 实际流事件名与正文返回位置 | 先修事件映射；仍取不到正文则显示原因并提供切换到 `cursor-agent` 重试 | §6.3 Cursor 映射、§7 测试接缝 |
| Q-07 | `获批按默认推进` | 命令 64KB / 文件改动 256KB 截断阈值是否合适 | 沿用；真机大输出仍卡顿再调 | §6.4 结果卡截断 |
| Q-08 | `获批按默认推进` | 归档会话是否参与磁盘清理与统计 | 只移出主列表、不计活跃与并发，暂不自动清理磁盘 | §6.1 归档字段、§6.2 列表接口 |
| Q-09 | `获批按默认推进` | 永久删除是否同步删除助手本机原生历史 | 不删除，只在确认弹窗说明 | §6.2 删除接口、§6.4 删除弹窗 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。数据库沿用 PostgreSQL 16 + Drizzle；前端沿用 React 19 + Tailwind v4；不引入第三方 UI/Markdown 库。

### 5. 核心指标计算口径总表

> 本批不是统计报表功能，但「本轮执行摘要」的四个数字必须口径唯一，避免同一轮出现两种计数。

| 指标编号与名称 | 展示区块 | 数据源与筛选条件 | 精确计算公式（分子/分母/去重/排序） | 单位与精度 | 空态 / 除零 / 异常规则 |
| --- | --- | --- | --- | --- | --- |
| M-01 工作时长 | 执行摘要首项 | 本轮首个过程事件到 `done` 事件的时间 | `done.timestamp - firstEvent.timestamp`；没有过程事件时显示「未记录」，不补 0 | 秒；不足 60 秒显示「N 秒」，否则「N 分 M 秒」 | 时间倒挂或缺失按「未记录」 |
| M-02 运行命令数 | 执行摘要 | `tool.kind='command'` 且状态非 `cancelled` | 按 `providerItemId ?? eventId` 去重后计数；started/completed 合并为 1 | 条 | 无命令显示「0 条命令」；旧事件无法识别时显示「未记录」 |
| M-03 修改文件数 | 执行摘要 | `tool.kind='file'` 或 `kind='diff'` | 按 `targetPath` 去重；无 `targetPath` 的条目不计入文件数，归入「其他工具」 | 个 | 无文件显示「0 个文件」；同一文件多次改动只计 1 个 |
| M-04 其他工具数 | 执行摘要 | `tool.kind` 为 `mcp` / `search` / `subagent` / `other` | 按 `providerItemId ?? eventId` 去重后计数 | 个 | 无则显示「0 个其他工具」 |
| M-05 失败工具数 | 执行摘要与时间线 | `tool.status='failed'` 或 `kind='error'` | 按合并后的行计数；失败行在时间线标红 | 个 | 无失败不显示红色徽标；失败原因缺失时显示「未提供原因」 |

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**迁移 `apps/server/drizzle/0018_code_session_archive.sql`**（向前兼容，可重复执行）：

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_code_sessions_project_archived
  ON code_sessions (project_id, archived_at);
```

- `archived_at`：可空；`NULL` = 未归档；非空 = 归档时间。历史会话默认 `NULL`，升级后行为不变。
- 不新增表；生命周期审计复用 `code_permission_audit`：
  - `event_type`：`code_session.archive` / `code_session.unarchive` / `code_session.delete`。
  - `metadata`：`{ sessionId, title, agentId, previousStatus, projectId }`。
  - 删除前先写审计再删除会话；该表没有到 `code_sessions` 的外键，审计行保留。
- `code_messages.events_json` 事件项扩展（无 DDL，JSONB 内加字段）：

| 字段 | 类型 | 约束 | 含义 |
| --- | --- | --- | --- |
| `kind` | `'thought' \| 'text' \| 'tool_call' \| 'diff' \| 'approval' \| 'error'` | 必填；`text` / `approval` 仅为旧数据兼容，新事件不再产生 | 展示分类 |
| `eventId` | `string?` | 可选；指向 `code_session_events.event_id`，用于按需加载完整内容 | 事件关联 |
| `detail` | `string` | 预览；命令/文件结果截断到 8KB | 人话摘要或输出 |
| `title` | `string?` | 可选 | 工具名 / MCP 工具名 / 搜索词 |
| `commandText` | `string?` | 可选，首行 ≤2KB | 命令完整文本（脱敏后） |
| `targetPath` | `string?` | 可选 | 文件路径 |
| `tool` | `CodeToolMeta?` | 可选 | 与 `code_session_events.payload.tool` 同一契约 |
| `timestamp` | `string` | 必填 | ISO 时间；M-01 用 |

**共享契约（`packages/shared/src/code.ts`）**：

```ts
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

export interface CodeMessageEventItem {
  kind: 'thought' | 'text' | 'tool_call' | 'diff' | 'approval' | 'error';
  eventId?: string;
  title?: string;
  detail: string;
  commandText?: string;
  targetPath?: string;
  tool?: CodeToolMeta;
  timestamp: string;
}
```

- `CodeSessionDto` 增加 `archivedAt: string | null`。
- `CodeStreamEventDto.payload` 增加可选 `tool?: CodeToolMeta`（与既有 T3Code 对齐计划一致）。
- `CodeSessionStatus` 不变；归档不是运行状态，不新增状态值。

#### 6.2 接口契约

公共约定：全部 `owner-only`；返回沿用 `createSuccess`；错误返回 `AppError` + 中文 `userMessage`；分页沿用现有 `limit/cursor` 约定。

**6.2.1 会话列表（扩展）**

`GET /api/v1/code/sessions?projectId=<uuid>&archived=1`

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `projectId` | 否 | 现有筛选 |
| `archived` | 否 | 缺省只返回 `archived_at IS NULL`；`1` 只返回已归档 |

- 返回 `items: CodeSessionDto[]`，含 `archivedAt`。
- 排序：未归档按 `updated_at DESC`；已归档按 `archived_at DESC`。

**6.2.2 归档**

`POST /api/v1/code/sessions/:id/archive`

- 处理：`SELECT ... FOR UPDATE` → 若 `status IN ('running','waiting_approval')` 返回 409「请先停止当前任务」→ 若已归档返回 200（幂等）→ 写 `archived_at=NOW()` → 写审计 → 广播 `code.session.archived` → 返回最新 DTO。
- 不停止会话、不关闭原生 runtime；归档只是从主列表移出。

**6.2.3 恢复**

`POST /api/v1/code/sessions/:id/unarchive`

- 若未归档返回 200（幂等）；清空 `archived_at`；写审计；广播 `code.session.unarchived`。

**6.2.4 永久删除**

`DELETE /api/v1/code/sessions/:id`

- 仅允许 `archived_at IS NOT NULL`；否则 409「请先归档，再从已归档中永久删除」。
- 运行中同样 409「请先停止当前任务」。
- 事务内写审计（`code_session.delete`）→ `DELETE FROM code_sessions WHERE id=$1`；`code_messages`、`code_session_events`、`code_approvals`、`code_questions`、`code_session_handoffs` 由现有外键级联删除。
- 审计行不删；广播 `code.session.deleted`。

**6.2.5 注入只读预览**

`POST /api/v1/code/workflow/injection-preview`

| 入参 | 必填 | 校验 |
| --- | --- | --- |
| `skill` | 否 | `WorkflowSkillId`；缺省 `auto` |
| `projectId` | 否 | 已授权项目 UUID；用于只读探测项目规则文件 |
| `userPrompt` | 否 | 缺省「（示例任务）」，仅用于拼接预览，不执行 |

- 处理：Worker 在线校验 → `workerHub.callWorkerRpc('workflow.preview_injection', {...})`，8 秒超时 → 返回 `{ finalPrompt, sources, bundleVersion, detectedProjectRules, truncated }`。
- Worker 离线返回 409「主力电脑离线，无法读取注入内容」；失败不覆盖 `workflow_bundle_state`。

**6.2.6 单事件读取（按需加载长输出）**

`GET /api/v1/code/sessions/:id/events?eventId=<event_id>`

- 返回该事件一条 `CodeStreamEventDto`（含 `content` / `payload.tool`）；找不到返回 404。
- 仅允许读取当前主人可见会话；不返回未脱敏原文。
- 事件内容入库上限：命令/工具输出 64KB、文件 Diff 256KB；超出截断并写 `payload.truncated=true`、`payload.originalBytes`。消息摘要里的 `detail` 只保留 8KB 预览，用户点「展开完整输出」时再按 `eventId` 读取。

**6.2.7 Worker 协议扩展**

- `workflow.preview_injection`（新增 RPC）：入参 `{ skill, cwd?, userPrompt? }`；出参 `{ finalPrompt, sources, bundleVersion, detectedProjectRules, truncated }`；只读，不写文件。
- `code.stream` 的 `tool_call` / `diff` / `error` 事件 `payload` 增加 `tool: CodeToolMeta`（实现既有 T3Code 对齐计划 §6.2.6 的约定）。
- `code.stream` 的 `done` 事件继续带 `runId`；Hub 在写入 `code_messages` 时不需要新增列，事件项已自包含。

#### 6.3 Worker 归一化与 Cursor 映射

**6.3.1 Codex 用户消息回传**

- `codexEventNormalizer`：`itemType` 含 `usermessage` 时不再映射为 `text`，改为 `status` 事件：
  ```ts
  kind = 'status';
  content = undefined;
  payload = { ...payload, itemType: 'userMessage', suppressed: true };
  ```
- 目的：注入给 Codex 的工作流全文（含 AGENTS.md 片段）不再被当作助手正文显示；`status` 事件不进入消息气泡与摘要。
- 防御层：Hub 在 `handleCodeStream` 处理 `kind='text'` 与 `finalText` 前调用 `stripInjectedPreamble()`：
  - 命中 `【NBot 内置编程工作流运行时指令` 时，截掉从该标记到 `【主人原始任务指令】` 行（含）之前的全部内容；没有结束标记时丢弃该段；
  - 只在 `workflowSkill !== 'none'` 的轮次生效；日志只记 `stripped: true`，不记正文。
- 测试：fixture 覆盖 `userMessage`、注入标记回传、正常正文三种情况。

**6.3.2 Cursor 正文映射**

- `cursorSdkWorker.translateSdkItem` 扩展识别：`assistant` / `assistant_message` / `message` / `text` / `output_text` / `content_block_delta`；仅这些类型可产生 `text`。
- `thinking` / `reasoning` 永远只产生 `thought`，不得写入 `text`。
- 一轮结束后若没有产生任何 `text` 事件：
  - 发出 `error` 事件，`payload.code = 'CURSOR_NO_ASSISTANT_TEXT'`，`content` 为「当前 Cursor 通道未返回助手正文」；
  - Web 显示原因与「切换到 cursor-agent 重试」按钮；切换只改运行通道，不自动重放上一轮；
  - 真机抓到真实事件名后补映射（Q-06）。

**6.3.3 Hub 存储与脱敏上限**

- `handleCodeStream` 在写 `code_session_events` 前按类型截断 `content`：命令/工具 64KB、文件 Diff 256KB；超出写 `payload.truncated=true` 与 `payload.originalBytes`，不删除原始事件行（仅该行内容被截断）。
- `events_json` 的 `detail` 统一截断到 8KB，并带 `eventId` 供「展开完整输出」按需读取。
- `tool.argumentsPreview` / `resultPreview` 复用现有脱敏函数，分别不超过 2KB / 4KB；`tool.truncated=true` 时卡片显示「已截断」。

#### 6.4 Web 组件与交互

| 组件 / 文件 | 职责 | 关键约束 |
| --- | --- | --- |
| `apps/web/src/components/CodeTurnSummary.tsx`（新增） | 渲染每轮折叠摘要 + 展开时间线；接收 `events: CodeMessageEventItem[]` 与 `live?: boolean` | 默认折叠；计数按 §5；旧事件降级为文本卡；无事件时不显示摘要 |
| `apps/web/src/components/ToolTimeline.tsx`（新增） | 时间线行合并与渲染；按 `providerItemId ?? eventId` 去重；started/completed 合并 | 失败行红色；手机换行；不横向溢出 |
| `apps/web/src/components/ToolResultCard.tsx`（新增） | 按 `tool.kind` 渲染命令/文件/MCP/搜索/错误卡；复用现有 Diff 样式 | 默认显示 8KB 预览；点「展开完整输出」按 `eventId` 读取（命令 64KB / Diff 256KB）；超出显示截断与原始大小；不渲染未脱敏原文 |
| `apps/web/src/components/CodeThread.tsx` | 用 `CodeTurnSummary` 替换 `[{ev.kind}] {ev.detail}`；保留审批卡、提问卡、计划面板；顶部「⋯」菜单 | 不再把 `thought` 拼进正文；`streamingText` 只接收 `text` |
| `apps/web/src/components/ComposerBar.tsx` | 新增 `layout: 'chat' \| 'code'`；Code 布局两行：textarea 独占一行，控件行左/右分组；去掉 `order-*` 挤位技巧 | 桌面输入框 ≥220px、手机全宽；语音按钮不再在 Code <900px 隐藏 |
| `apps/web/src/components/CodeDraftSession.tsx` | 新会话页复用同一 `layout='code'` 外壳；Enter 发送、Shift+Enter 换行、`isComposing` 保护 | 首条消息前工作区可切换；与 `ComposerBar` 键盘契约一致 |
| `apps/web/src/components/CodeSessionMenu.tsx`（新增） | 会话行/顶部「⋯」菜单：归档、删除、复制 ID | 运行中归档/删除只提示，不静默执行；菜单支持 Esc/点外关闭 |
| `apps/web/src/components/CodeArchivedSheet.tsx`（新增） | 「已归档」抽屉：恢复、永久删除 | 空态文案；仅主人可见 |
| `apps/web/src/components/DeleteCodeSessionDialog.tsx`（新增） | 永久删除二次确认 | 写明消息/事件/审批/提问会删除、不可恢复、原生历史不动 |
| `apps/web/src/components/AppShell.tsx` | `SidebarItem` 增加 `mode: 'chat' \| 'code'`；按当前 `activeNav` 过滤；右上角 `CodeAttentionPill` 与手机头部铃铛 | 铃铛只在 `count>0` 显示；点击跳到最近的待审批/待回答 Code 会话；仅主人 |
| `apps/web/src/pages/SettingsPage.tsx` + `NotifyChannelCard.tsx` | 工作流卡片增加「查看注入内容」弹窗；只读、按技能切换、显示来源/版本 | Worker 离线/空态/失败三态；不写项目文件 |
| `apps/web/src/App.tsx` | 新增 `archivedCodeSessions` 状态、归档/恢复/删除/复制处理器；处理 `code.session.archived/deleted` 广播；`codeThoughtBySession` 与 `codeStreamBySession` 分离 | 删除当前会话后清空选中并回退到草稿页；WS 事件按 `sessionId` 幂等更新 |

**6.5 流式与最终消息的接缝**

- `App.tsx` 的 `code.stream` 处理改为：
  - `kind='text'` → 追加 `codeStreamBySession`（正文）；
  - `kind='thought'` → 追加 `codeThoughtBySession`（仅用于折叠展示，不拼正文）；
  - `kind='tool_call'/'diff'/'error'` → 追加 `codeRuntimeEventsBySession`（实时时间线）；
  - `kind='done'/'error'` → 清空流式状态并刷新消息；最终摘要以 `code_messages.events_json` 为准。
- Hub 在 `handleCodeStream` 的 `buf.events` 中补充 `title`、`commandText`、`tool`；`error` 事件也进入缓冲；`thought` 保留但不计入四个计数。
- 旧消息兼容：`tool` 缺失时按 `kind` 显示文本卡；`kind='text'` 的旧事件（历史脏数据）折叠到「旧记录」文本块，不重新显示 `[kind]` 前缀。

#### 6.6 代码落点与模块边界

| 层 | 目录 / 文件 | 职责 |
| --- | --- | --- |
| 数据 | `apps/server/drizzle/0018_code_session_archive.sql`、`apps/server/src/db/schema/code.ts` | `archived_at` 字段与索引 |
| 服务端 | `apps/server/src/routes/code.ts`、`codeWorkflows.ts` | 归档/恢复/删除接口、注入预览接口、生命周期审计、广播 |
| 服务端 WS | `apps/server/src/ws/workerHub.ts` | `events_json` 工具元数据、注入前言防御、`code.session.*` 广播 |
| Worker | `packages/worker/src/runtime/codexEventNormalizer.ts`、`cursorSdkWorker.ts`、`client.ts` | userMessage 抑制、Cursor 正文映射、`workflow.preview_injection` RPC、`payload.tool` |
| 共享 | `packages/shared/src/code.ts` | `CodeToolMeta`、`CodeMessageEventItem`、`CodeSessionDto.archivedAt` |
| Web | `apps/web/src/components/*`、`App.tsx`、`pages/SettingsPage.tsx` | 摘要/时间线/结果卡、输入区两层布局、会话菜单/归档抽屉/删除弹窗、模式隔离与铃铛、注入预览 |
| 测试 | `packages/worker/tests/*`、`apps/server/tests/*`、`apps/web/tests/*` | 见 §7 |

- **禁区**：不改 Chat 会话列表、群聊、记忆、备份；不改审批语义与「总是允许」规则；不把原始注入文本写入日志/前端；不引入第三方 UI/富文本/Markdown 库；不删除助手本机原生历史；不在本批做会话搜索、MCP 白名单/审计、工作流三模式。

### 7. 可靠性、测试接缝与交付自检

- **可靠性与安全设计**：
  - **事务边界**：归档/恢复/删除的「审计 + 会话变更」在同一事务；删除的审计先写入，再删会话；任一失败回滚，列表不变。
  - **幂等与并发**：归档/恢复重复调用返回 200；删除后再次删除返回 404；`FOR UPDATE` 锁会话行，避免「归档瞬间开始运行」；事件写入与删除并发时，`eventId` 唯一约束与级联删除保证不产生孤儿展示。
  - **权限**：所有新接口 `requireOwner`；家人不可见 Code 入口与铃铛；深链越权由现有路由守卫拦截。
  - **脱敏**：`tool.argumentsPreview/resultPreview` 复用 `redactSensitiveText`；注入预览只读，不回传凭据；日志只记事件类型与 `stripped` 标记。
  - **外部依赖**：注入预览 8 秒超时；Worker 离线返回 409，不缓存假数据；Cursor 无正文时明确报错，不静默用思考填充。
  - **性能**：摘要折叠；时间线默认最多 200 行；结果卡默认 8KB 预览、按需读取单事件（命令 64KB / Diff 256KB）；`events_json` 单项 8KB 上限；手机端不渲染超过 200 行。
- **核心测试接缝（Seam）**：
  - **Worker 单测**：`normalizeCodexItem` 对 `userMessage` 抑制、命令/MCP/搜索/文件 `tool` 元数据、注入标记回传清洗；`cursorSdkWorker` 对 assistant/thinking 映射；`workflow.preview_injection` 只读且不写文件。
  - **Server 集成**：归档/恢复/删除的 409/200/404、审计行、广播；`?archived=1` 过滤；注入预览 Worker 离线 409；`code.session.archived/deleted` 幂等。
  - **Web 组件**：`CodeTurnSummary` 四类计数与空态；`ToolTimeline` started/completed 合并；`ToolResultCard` 五种卡与截断；`ComposerBar` 390px 不溢出、Enter/Shift+Enter/输入法保护；侧栏模式过滤与铃铛计数；会话菜单/归档抽屉/删除弹窗。
  - **真机**：Codex 一轮「有命令、有文件改动」；Cursor 一轮「有正文」；归档/恢复/删除/复制；Chat/Code 切换；设置页注入预览。
  - **无法自动化、须人工验证**：真实 Codex/Cursor 事件形状、手机输入法选词、390px 视觉、真实 Worker 断线/恢复后的列表与铃铛。
- **验证命令**：
  - `npm run typecheck && npm run lint`
  - `npm test`（本机内存不足时分批；至少覆盖 `packages/worker`、`apps/server`、`apps/web` 相关测试）
  - `npm run build`
  - 定向：`npx vitest run packages/worker/tests/codexEventNormalizer.test.ts apps/server/tests/codeSessionLifecycle.test.ts apps/web/tests/codeTurnSummary.test.tsx apps/web/tests/codeComposerLayout.test.tsx`

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过：§3.12 的 15 条规则逐条对应 §6；D-32～D-42 全部落入设计 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过：前半截只讲用户看到什么、点什么；技术字段只在后半截 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 不适用：老项目沿用现有栈，无路线分歧 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过：`.docs/NBot/原型/code-session-ux.html` 已于 2026-12-10 由用户确认方向 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：不改 Chat/记忆/备份/审批语义；凭据不出 Worker；原型不进口源码 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：见 §7；Cursor 真实事件形状与手机输入法列为人工验证 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：Q-06～Q-09 均 `获批按默认推进` |
