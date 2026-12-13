# NBot Chat 工具箱方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01` 需求说明：`.docs/NBot/01-NBot-Chat工具箱-需求说明.md`。
> 前半部分用大白话说明怎么实现；后半部分供开发与审查对齐。若前后两截冲突，以前半截人话内容为准并停机确认。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：技能包、MCP 服务器和工具调用记录都保存在云端数据库；每轮 Chat 先把「已启用的技能包」和「当前用户可用的工具目录」交给模型；模型如果要调用工具，服务端先校验服务器、工具和权限，再通过 HTTP 调用 MCP 服务，把结果回传给模型继续回答；整个过程在聊天里显示成一张工具调用卡。
- **与既有系统的关系**：嵌在现有 Chat 流程里，不改变 Code 执行链、不改变模型服务商配置、不改变家庭权限体系；主人只读本机文件继续走现有 Worker RPC，不新增本机写权限。
- **本期范围与非目标**：完整范围见 `01` 第 2 节。本期不做本地 `stdio`、命令执行、文件写入、浏览器操作和外部网关。

### 2. 技术路线与选型决定

> 技术栈与架构沿用 `.agents/rules/项目基线.md`，无新增框架选型。

| 决策主题 | 候选方案对比 | 最终选定与理由 |
| --- | --- | --- |
| MCP 传输方式 | A. 先做远程 HTTP；B. 同时做本地 stdio；C. 只做本地 stdio | 选 A：现有 `mcpClient.ts` 已是 HTTP 底座；本地进程风险高，单独立项 |
| 服务器配置存储 | A. 新增数据库表并加密令牌；B. 每次请求手填；C. 浏览器本地保存 | 选 A：可审计、可共享、可禁用；符合凭据加密红线 |
| 工具结果如何回传 | A. 作为工具消息回传模型；B. 拼进系统提示；C. 只展示不参与回答 | 选 A：既能让模型使用结果，又不把外部内容升级为系统指令 |
| 工具循环 | A. 有限轮次串行；B. 无限循环；C. 并行多工具 | 选 A：先控制成本、时延与失控风险；并行留到后续 |
| 首批工具范围 | A. 只读工具；B. 全部工具 | 选 A：Chat 没有 Code 的逐次审批链，先避免外部副作用 |
| 工具调用展示 | A. 消息内工具卡 + 落库摘要；B. 只写日志；C. 独立审计页 | 选 A：用户能看懂、刷新不丢；独立审计页后置 |

### 3. 界面原型 / 使用效果演示

> 本批是功能回填文档，界面复用现有设置页卡片与消息 meta 展示方式，不新增独立 HTML 原型。若后续要改版设置页或工具卡视觉，再按 `wf-design` 补效果图。

- **设置页「MCP 服务器」卡片**：列表显示名称、地址、启用状态、可见范围、最近探测结果；展开后可编辑名称/地址/令牌/白名单，点击「探测工具」显示工具数量与错误；令牌只显示掩码。
- **Chat 消息内工具卡**：`正在调用 <服务器> / <工具>` → 成功/失败/超时/取消 + 耗时；可展开结果摘要；失败时显示通俗原因。
- **空态**：没有服务器时显示说明与「添加服务器」；没有工具时探测结果显示「该服务器没有可用的只读工具」。
- **权限态**：家人看不到主人专属服务器；直接调用返回未授权；群聊不出现主人专属工具。

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| 设置页 → Chat 工具箱 | 技能包卡片、MCP 服务器卡片、添加/编辑/探测/启停/删除 | 空态显示添加入口；探测失败保留旧工具并显示原因；令牌只显示掩码 | 无 |
| Chat 消息区 | 工具调用卡、状态、耗时、结果摘要 | 运行中显示进度；失败显示原因；取消显示已停止 | 无 |
| 群聊消息区 | 共享工具调用摘要 | 主人专属工具不出现；共享工具失败同样显示原因 | 群内是否展示完整结果摘要按 Q-02 默认执行 |

```mermaid
flowchart LR
    A["用户发送消息"] --> B["组装技能包 + 可用工具目录"]
    B --> C{"模型是否请求工具"}
    C -- "否" --> D["正常流式回答"]
    C -- "是" --> E{"权限 / 轮次 / 超时校验"}
    E -- "不通过" --> F["向模型返回拒绝或错误"]
    E -- "通过" --> G["调用 MCP tools/call"]
    G --> H["落库 + 推送工具卡"]
    H --> I["结果回传模型"]
    I --> C
    D --> J["保存助手消息与调用摘要"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - MCP 服务器在云端 Hub 发起请求，主人本机的 `localhost` 默认不可达；本期默认拒绝内网/本机地址，避免把云主机内网或元数据地址当成 MCP 服务。
  - 只读工具依赖 MCP 服务器正确声明 `annotations.readOnlyHint`；未声明或声明错误的服务器可能被隐藏或误放行，因此仍需工具白名单兜底。
  - 工具结果可能包含提示注入、超长文本或敏感信息；统一按不可信资料截断、脱敏后再回传与展示。
  - 模型服务商对工具调用协议的支持不一致；不支持时降级为普通文本，不伪造工具结果。
- **待确认事项总表**：

| 编号 | 状态（`阻断开工` / `获批按默认推进`） | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-01 | `获批按默认推进` | 家人是否可用共享 MCP | 默认仅主人；主人可显式共享只读工具 | 权限过滤、设置页、S7 |
| Q-02 | `获批按默认推进` | 群聊是否展示工具卡 | 展示共享工具摘要；主人专属不进入群聊 | 群聊编排、S7 |
| Q-03 | `获批按默认推进` | 是否允许内网 MCP 地址 | 默认拒绝；主人可显式打开 | URL 校验、设置页、S4 |
| Q-04 | `获批按默认推进` | 结果预览上限 | 落库 4000 字、回传模型 8000 字 | S5 契约 |
| Q-05 | `获批按默认推进` | Anthropic 工具调用 | 先 OpenAI，再 Anthropic，两者完成才收口 | S5/S6 顺序 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。

### 5. 核心指标计算口径总表

> 本功能不涉及统计报表，无指标公式。工具调用耗时按服务端 `startedAt` 到 `finishedAt` 的毫秒差记录；缺失时不伪造 0。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**已有表（不改结构）**

- `chat_skill_packs`：`id`、`name`、`description`、`content`、`enabled`、`owner_only`、`created_by`、`created_at`、`updated_at`。
- `chat_messages.meta_json`：新增可选键 `toolCalls`，保存本轮工具调用摘要。

**新增表 `chat_mcp_servers`**

```sql
CREATE TABLE IF NOT EXISTS chat_mcp_servers (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  VARCHAR(80) NOT NULL UNIQUE,
  url                   TEXT NOT NULL,
  token_enc             TEXT,
  token_mask            VARCHAR(24),
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  owner_only            BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_tools         JSONB NOT NULL DEFAULT '[]'::jsonb,
  allow_private_network BOOLEAN NOT NULL DEFAULT FALSE,
  tools_json            JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_probe_at         TIMESTAMPTZ,
  last_probe_status     VARCHAR(16) NOT NULL DEFAULT 'never',
  last_probe_error      TEXT,
  created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_mcp_servers_enabled
  ON chat_mcp_servers(enabled, updated_at DESC);
```

字段约束：

| 字段 | 约束 |
| --- | --- |
| `name` | 必填，1～80 字，全局唯一 |
| `url` | 必填，`http(s)`，≤2048；默认拒绝 loopback/私网/链路本地/云元数据地址 |
| `token_enc` | 可空；`encryptSecret` 密文；不返回前端 |
| `token_mask` | 可空；只显示末 4 位，例如 `…abcd` |
| `enabled` | 默认 `TRUE`；关闭后下一轮立即不可用 |
| `owner_only` | 默认 `TRUE`；`FALSE` 表示家人可用，但仍只暴露只读工具 |
| `allowed_tools` | JSON 数组；空数组 = 全部只读工具；非空 = 只允许名单内工具 |
| `allow_private_network` | 默认 `FALSE`；仅主人可显式打开 |
| `tools_json` | 缓存最近一次成功探测的工具目录；探测失败不覆盖 |
| `last_probe_status` | `never` / `ok` / `error` |

**新增表 `chat_tool_calls`**

```sql
CREATE TABLE IF NOT EXISTS chat_tool_calls (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id   UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id        UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
  server_id         UUID REFERENCES chat_mcp_servers(id) ON DELETE SET NULL,
  server_name       VARCHAR(80) NOT NULL,
  tool_name         VARCHAR(200) NOT NULL,
  arguments_preview JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_preview    TEXT,
  status            VARCHAR(16) NOT NULL,
  error_code        VARCHAR(64),
  duration_ms       INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_tool_calls_conversation
  ON chat_tool_calls(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_tool_calls_message
  ON chat_tool_calls(message_id);
```

`status` 枚举：`running` / `ok` / `error` / `timeout` / `denied` / `cancelled`。

> 本期 `result_preview` 只保留脱敏后的 4000 字预览，不存储完整工具响应；聊天正文与消息 meta 只放更短的摘要，避免审计表变成第二份原始数据。

> 工具调用发生在助手消息落库之前，因此 `chat_tool_calls.message_id` 允许先为空；本轮助手消息保存后，按 `callId` 回填 `message_id`，再把摘要写入该消息的 `meta_json.toolCalls`。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**

- 前缀 `/api/v1/chat/mcp/servers`；除 `GET` 列表外均仅主人可用。
- 统一返回 `createSuccess(data)`；错误沿用 `AppError` + `ErrorCode`。
- 所有响应不得包含 `token_enc`、明文令牌、完整请求头或内部堆栈。

**MCP 服务器管理**

| 方法/路径 | 权限 | 入参 | 出参 | 关键逻辑 |
| --- | --- | --- | --- | --- |
| `GET /api/v1/chat/mcp/servers` | 主人 | — | `items: ChatMcpServerDto[]` | 按更新时间倒序；返回掩码、工具缓存、探测状态 |
| `POST /api/v1/chat/mcp/servers` | 主人 | `name`、`url`、`token?`、`enabled?`、`ownerOnly?`、`allowedTools?`、`allowPrivateNetwork?` | `ChatMcpServerDto` | 校验 URL；加密令牌；名称唯一冲突返回 409 |
| `PATCH /api/v1/chat/mcp/servers/:id` | 主人 | 同创建，字段可选；`token` 省略=保留，`clearToken=true`=清空 | `ChatMcpServerDto` | 改名称/开关/可见性/白名单保留工具缓存；改 URL 或令牌时清空工具缓存与探测状态，避免旧目录误导 |
| `DELETE /api/v1/chat/mcp/servers/:id` | 主人 | — | `{ deletedId }` | 删除只影响配置；历史 `chat_tool_calls` 保留快照 |
| `POST /api/v1/chat/mcp/servers/:id/probe` | 主人 | — | `{ url, tools, probedAt }` | 解密令牌 → `initialize` → `tools/list`；成功写缓存，失败保留旧缓存并写错误 |

**`ChatMcpServerDto` 字段**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | UUID |
| `name` | string | 名称 |
| `url` | string | 地址 |
| `tokenMask` | string \| null | 令牌掩码 |
| `enabled` | boolean | 是否启用 |
| `ownerOnly` | boolean | 是否仅主人 |
| `allowedTools` | string[] | 工具白名单 |
| `allowPrivateNetwork` | boolean | 是否允许内网地址 |
| `tools` | `ChatMcpToolDto[]` | 缓存工具；含 `readOnly` |
| `lastProbeAt` | string \| null | 最近探测时间 |
| `lastProbeStatus` | `'never' \| 'ok' \| 'error'` | 最近探测状态 |
| `lastProbeError` | string \| null | 脱敏错误 |
| `createdAt` / `updatedAt` | string | ISO 时间 |

**工具目录构建（内部）**

`buildChatToolCatalog(db, role)`：

1. 查询 `enabled = TRUE` 且 `owner_only = FALSE`（家人）或全部（主人）的服务器。
2. 只保留 `tools_json` 中 `readOnly === true` 的工具；若 `allowed_tools` 非空，再按名单过滤。
3. 工具对外名使用稳定短别名 `mcp_<序号>`（如 `mcp_1`），由服务端映射回原服务器与原工具名；避免 OpenAI 64 字符函数名限制与长名/中文名冲突。
4. 总数最多 20 个；超出按服务器更新时间倒序截断并记录日志。
5. 服务器地址、令牌、探测错误不进入工具定义。

**工具循环（内部）**

`runChatToolLoop` 输入：`db`、`conversation`、`user`、`target`、`messages`、`systemPrompt`、`signal`、`streamId`、`emit`。

1. 调 `streamLlmReply` 时附带工具定义；返回 `toolCalls`。
2. 无工具调用 → 正常结束，保存助手消息。
3. 有工具调用 → 校验轮次/次数/服务器/工具/参数；通过后串行执行。
4. 每次调用前写 `chat_tool_calls(status=running)` 并推送 `chat.tool_call`；结束后更新并推送 `chat.tool_result`。
5. 工具结果按 `resultMaxChars=8000` 截断，转成 `role:'tool'` 消息；继续下一轮。
6. 达到 `maxRounds=3` 或 `maxCalls=8` 后强制收尾，向模型追加「工具轮次已用完，请基于已有信息回答」。
7. 用户中止 → `AbortController` 取消当前 fetch，状态置 `cancelled`。

**LLM 客户端契约扩展**

```ts
export interface LlmToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type LlmMessage =
  | { role: 'system' | 'user'; content: string; images?: ChatImageAttachment[] }
  | { role: 'assistant'; content: string; toolCalls?: LlmToolCall[] }
  | { role: 'tool'; content: string; toolCallId: string; name: string };

export interface StreamTurnOptions {
  // 既有字段不变
  tools?: LlmToolDefinition[];
  toolChoice?: 'auto' | 'none';
}
```

- **OpenAI 兼容**：请求体增加 `tools` 与 `tool_choice`；流式解析 `choices[0].delta.tool_calls`，按 `index` 聚合 `id/name/arguments`。
- **Anthropic 兼容**：请求体增加 `tools`；解析 `content_block_start`（`tool_use`）与 `input_json_delta`；工具结果以 `tool_result` 内容块回传。
- **不支持工具时**：上游返回 4xx 且错误信息包含 tools/tool_choice 不支持 → 记录一次「本模型不支持工具」，同轮去掉工具重试一次；仍失败则按普通 Chat 错误处理。
- **既有图片消息**：`toWireMessage` 需按角色分支，不能假设所有消息都带 `content: string`。

**WebSocket 事件**

| 事件 | 载荷 | 接收人 |
| --- | --- | --- |
| `chat.tool_call` | `conversationId`、`streamId`、`callId`、`serverName`、`toolName`、`status: 'running'`、`startedAt` | 会话成员 |
| `chat.tool_result` | 同上 + `status`、`durationMs`、`resultPreview`、`errorCode` | 会话成员 |

前端在 `App.tsx` 的 WS 分支处理这两个事件，按 `callId` 合并；`chat.done` 时把摘要写入消息 `metaJson.toolCalls`。

#### 6.3 代码落点与模块边界

| 角色 | 路径 | 职责 |
| --- | --- | --- |
| 迁移 | `apps/server/drizzle/0038_chat_mcp_servers.sql`（编号以当时最新为准） | 新表与索引 |
| 共享契约 | `packages/shared/src/chat.ts` | `ChatMcpServerDto`、`ChatMcpServerUpsertSchema`、工具定义、WS 事件类型 |
| 服务 | `apps/server/src/services/chatMcpServers.ts` | CRUD、加密、掩码、URL 校验、探测缓存 |
| 服务 | `apps/server/src/services/chatToolLoop.ts` | 工具目录、权限过滤、循环、审计、脱敏 |
| 服务 | `apps/server/src/services/mcpClient.ts` | HTTP JSON-RPC、SSE、超时、响应上限；新增只读标注解析 |
| 路由 | `apps/server/src/routes/chatMcpServers.ts` | 管理接口 |
| 路由 | `apps/server/src/routes/chatMcp.ts` | 保留手动 `probe`/`call` 调试接口，仅主人 |
| 接入 | `apps/server/src/routes/conversations.ts`、`apps/server/src/services/groupOrchestrator.ts` | 组装技能包 + 工具目录；调用工具循环 |
| 前端 | `apps/web/src/components/ChatMcpServerCard.tsx`、`ChatToolCallCard.tsx`、`SettingsPage.tsx`、`App.tsx` | 设置卡片、工具卡、WS 合并 |
| 测试 | `apps/server/tests/chatMcpServers.test.ts`、`chatToolLoop.test.ts`、`apps/web/tests/chatMcpServerCard.test.tsx`、`chatToolCallCard.test.tsx` | 见第 7 节 |

**边界**：不改 Code 路由、不改 Worker 执行链、不改模型服务商设置；技能包与 MCP 服务器仅通过 Chat 注入与调用。

### 7. 可靠性、测试接缝与交付自检

- **权限与数据隔离**：所有管理接口 `requireOwner`；家人列表只返回启用且非 `owner_only` 的服务器；工具目录按当前用户过滤；群聊只组装共享服务器。
- **凭据**：`encryptSecret` / `decryptSecret`；接口与日志不回显；错误信息经 `redactSensitiveText`。
- **SSRF**：`assertMcpUrlAllowed` 校验协议、主机名、DNS 解析结果；默认拒绝 loopback、RFC1918、链路本地、云元数据、组播地址；`fetch` 使用 `redirect: 'error'`，避免逐跳绕过。
- **超时与大小**：连接/首包 15 秒；响应 ≤1MB；工具结果回传 ≤8000 字；探测失败不覆盖旧缓存。
- **循环与幂等**：单轮串行，最多 3 轮/8 次；每次调用有唯一 `callId`；不自动重试工具调用，避免重复副作用。
- **测试接缝**：
  - 纯函数：URL 校验、只读工具过滤、工具名映射、参数脱敏、轮次上限。
  - 集成：mock HTTP MCP 服务器，验证 `initialize` → `tools/list` → `tools/call`、SSE、超时、错误、令牌不落库。
  - 落库：`chat_mcp_servers`、`chat_tool_calls`、`chat_messages.meta_json` 真实写入。
  - 前端：设置卡片增删改探测、工具卡运行/成功/失败/取消。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实 | 通过；剩余项在 `03` 账本中可追踪 |
| 2 | 前半截纯人话可读，与后半截技术附录语义一致 | 通过 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 不适用；老项目沿用现有技术栈 |
| 4 | 带界面已确认三态单文件原型（含假设标签） | 复用既有设置页/消息样式，本批不新增原型；已在第 3 节说明 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过；凭据加密、家人权限、脱敏均落实 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过 |
