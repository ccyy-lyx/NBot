# NBot Chat 工具箱实现切片计划

> **工作区根（换设备只改这一行）**：`D:\works\workspace\myProject\NBot`
> **上游唯一事实源**（执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-Chat工具箱-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-Chat工具箱-方案设计.md`
>
> **已确认执行模式**：`auto`（总账既定）｜**Git 存档策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint`；`[已核实]` `[自动]` `npm test` | 无；沿用项目基线 |
| 服务端定向 | `apps/server` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/server/tests/<文件>.test.ts` | 无 |
| Worker 定向 | `packages/worker` | 同上 | `[已核实]` `[自动]` `npx vitest run packages/worker/tests/<文件>.test.ts` | 无 |
| 前端定向 | `apps/web` | 同上 | `[已核实]` `[自动]` `npx vitest run apps/web/tests/<文件>.test.tsx` | 无 |

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：按 `slice-auto` 本地提交；严禁 `git push`、合并主干、强推、在 `main` 直接编码；严禁明文密钥、Token、私钥、真实生产 IP 入库。
- **保护禁区**：不改 Code 执行链、Worker 命令执行、审批门禁、模型服务商设置；不把 `.docs/NBot/原型/` 的 HTML 拷进 `apps/`。
- **项目特有红线摘要**：凭据必须 `AES-256-GCM` 加密落库且不回显；家人端异常只显示通俗中文；工具结果按不可信资料处理；关键落库路径必须有集成测试。
- **本批特别约束**：只补文档，不改业务代码；S1–S3 只核对既有实现与证据，不重复实现。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。
> S1–S3 为 2026-12-12 前已落地代码，状态按「自测通过」回填；未经用户人工验收，不标 `已验收`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 技能包 | 技能包 CRUD + 可见性注入 + 设置页卡片 | server / shared / web | — | 主人能新建「家庭菜谱」技能包，Chat 回复按包内格式执行；家人只能看到共享包 | 自测通过 | 2026-12-12；`chatSkillPacks.test.ts` 1/1；提交 `a43b2b1` |
| S2 | M2 主人只读 | `/read <路径>` + Worker `chat.read_file` | server / worker | — | 主人输入 `/read` 能引用授权目录文件回答；家人无效；越权/超限/离线有提示 | 自测通过 | 2026-12-12；`chatLinkReader.test.ts` 6/6；提交 `de70af6` |
| S3 | M3 MCP 底座 | HTTP JSON-RPC 探测与手动调用 | server / shared | — | 主人用接口探测 MCP 工具并手动调用；JSON/SSE、`Mcp-Session-Id` 可用 | 自测通过 | 2026-12-12；`mcpClient.test.ts` 3/3；提交 `9f813d2` |
| S4 | M4 MCP 管理 | 服务器持久化 + 令牌加密 + 设置页 UI | server / shared / web | S3 | 设置页能添加/编辑/探测/启停/删除 MCP 服务器；令牌只显示掩码；停用状态正确保存（Chat 工具目录消费在 S5） | 自测通过 | 2026-12-12；`chatMcpServers.test.ts` 5/5、`mcpClient.test.ts` 4/4、`chatMcpServerCard.test.tsx` 2/2；全量 585/585；typecheck/eslint 通过 |
| S5 | M5 工具循环 | OpenAI 兼容有限轮次工具循环 + 审计落库 | server / shared | S4 | 主人提问后看到工具调用卡与基于结果的回答；超时/上限/失败有明确收尾 | 自测通过 | 2026-12-12；`chatToolLoop.test.ts` 6/6、`llmClientTools.test.ts` 3/3、`chatToolCallCard.test.tsx` 3/3；全量 597/597；typecheck/eslint 通过 |
| S6 | M6 工具循环 | Anthropic 兼容工具循环 | server | S5 | 使用 Anthropic 兼容服务商时同样能调用工具并回答 | 自测通过 | 2026-12-12；`llmClientTools.test.ts` 5/5；全量 599/599；typecheck/eslint 通过 |
| S7 | M7 可见性收口 | 工具卡完善 + 家人/群聊权限 + 失败态 | server / web | S5、S6 | 家人只能用共享只读工具；群聊只出现共享工具；失败/取消/空态清楚 | 自测通过 | 2026-12-12；`chatToolLoop.test.ts` 9/9、`chatToolCallCard.test.tsx` 4/4；全量 603/603；typecheck/eslint 通过 |
| S8 | M8 收尾 | 全量回归 + 文档回写 + 人工验收清单 | 全仓 | S4–S7 | 全量测试通过；总账/清单/04 交付说明同步；人工验收项列清 | 待人工测试 | 2026-12-12；`04-NBot-Chat工具箱-交付说明.md`、`待人工测试清单.md` H 节；全量 603/603；typecheck/lint/build 通过 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | S1–S7 自测通过；S8 文档/回归完成，进入人工验收 |
| 当前验收状态 | `待人工测试`（S8）；人工点检通过后再标 `已验收` |
| 当前关联审查报告状态 | `未触发`（建议下一步运行 `wf-review`） |
| 本轮改动摘要与人工前置项 | 新增 `04` 交付说明、`待人工测试清单` H 节；全量 603/603；真实 MCP/模型/视觉待人工点检 |
| 已启用外部降级占位 / 遗留说明 | 本地 `stdio` 明确后置；结果仅保留预览；DNS rebinding 窗口见 04 |
| 下一轮续跑入口 | `S8 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 功能规则 3.1 | 技能包 CRUD、可见性、12000 字注入上限 | S1 | 已完成 |
| 功能规则 3.2 | `/read`、授权目录、200KB、不可信资料 | S2 | 已完成 |
| 功能规则 3.3 | MCP 服务器登记、令牌加密、探测缓存、只读工具、白名单、内网开关 | S4 | 已完成 |
| 功能规则 3.4 | 有限轮次工具循环、超时、停止、结果不可信 | S5、S6 | S5/S6 已完成 |
| 功能规则 3.5 | 工具调用可见、审计落库、群聊可见性 | S5、S7 | 已完成 |
| 功能规则 3.6 | MCP/Worker/模型/数据库不可用兜底 | S5、S7 | 已完成 |
| 数据结构 6.1 | `chat_mcp_servers`、`chat_tool_calls`、`meta_json.toolCalls` | S4、S5 | 已完成 |
| 接口 6.2 | MCP 服务器 CRUD/探测、WS 工具事件、LLM 工具契约 | S4、S5、S6、S7 | 已完成 |
| 页面 3 | 设置页 MCP 卡片、Chat 工具卡、空态/失败态 | S4、S7 | 已完成 |
| 黄金样例 6.1 | 技能包生效 | S1 | 已完成 |
| 黄金样例 6.2 | MCP 只读工具调用 | S5、S7 | 已完成 |
| 黄金样例 6.3 | 主人只读本机文件 | S2 | 已完成 |
| 黄金样例 6.4 | 家人越权 | S7 | 已完成 |
| 黄金样例 6.5 | MCP 超时/错误 | S5、S7 | 已完成 |
| 黄金样例 6.6 | 空态/未配置 | S7 | 已完成 |
| 黄金样例 6.7 | 循环上限 | S5 | 已完成 |
| 决策 D-02 | 本地 `stdio` 后置 | — | 明确不做；见第 5 节 |
| 决策 D-04 | 首批只读工具 | S4、S5 | 已完成 |

---

## 4. 切片明细

### S1 技能包 CRUD + 可见性注入 + 设置页卡片（已完成，自测通过）

1. **交付结果（人话）**：主人能在设置页维护技能包，启用后 Chat 按包内格式回答；家人只能看到共享包。
2. **范围与依赖**：`apps/server`、`packages/shared`、`apps/web`；表 `chat_skill_packs`；无前置。
3. **必读上下文**：`01` 3.1；`02` 6.1、6.3。
4. **关键落点**：`0037_chat_skill_packs.sql`、`chatSkillPacks.ts`、`chatSkills.ts`、`ChatSkillPackCard.tsx`、`SettingsPage.tsx`、`conversations.ts:1686`、`groupOrchestrator.ts:976`。
5. **验证证据**：`npx vitest run apps/server/tests/chatSkillPacks.test.ts` → 1/1；提交 `a43b2b1`。
6. **遗留**：注入上限 12000 字已实现；暂无按 Bot/会话覆盖技能包的能力，不在本批。

### S2 主人只读本机文件（已完成，自测通过）

1. **交付结果（人话）**：主人输入 `/read <路径>` 能引用授权目录文件回答；家人无效；越权、超限、离线都有提示。
2. **范围与依赖**：`apps/server`、`packages/worker`；无新表；无前置。
3. **必读上下文**：`01` 3.2；`02` 6.3。
4. **关键落点**：`app.ts`（`chat.read_file` 钩子）、`packages/worker/src/client.ts`（`chat.read_file` RPC）、`conversations.ts`（`parseLocalFileCommand` 与不可信资料注入）。
5. **验证证据**：`npx vitest run apps/server/tests/chatLinkReader.test.ts` → 6/6；提交 `de70af6`。
6. **遗留**：只支持 UTF-8 文本、200KB；无目录列表、无写入、无 OCR。

### S3 MCP HTTP 客户端（已完成，自测通过）

1. **交付结果（人话）**：主人能探测 MCP 工具并手动调用；支持 JSON/SSE 与会话头。
2. **范围与依赖**：`apps/server`、`packages/shared`；无新表；无前置。
3. **必读上下文**：`01` 3.3；`02` 6.2、6.3。
4. **关键落点**：`mcpClient.ts`、`chatMcp.ts`、`packages/shared/src/chat.ts`（`ChatMcpToolDto`）。
5. **验证证据**：`npx vitest run apps/server/tests/mcpClient.test.ts` → 3/3；提交 `9f813d2`。
6. **遗留**：地址/令牌不落库；无 URL 私网拦截；无工具调用循环；无 UI。

### S4 MCP 服务器持久化 + 令牌加密 + 设置页 UI

1. **交付结果（人话）**：设置页能添加/编辑/探测/启停/删除 MCP 服务器；令牌只显示掩码；停用状态正确保存。Chat 侧工具目录消费在 S5，本片不改变 Chat 回复。
2. **范围与依赖**：`apps/server`（迁移、服务、路由）、`packages/shared`（DTO/校验）、`apps/web`（设置卡片）；新表 `chat_mcp_servers`；前置 S3。
3. **必读上下文清单**：
   - 需求说明：`01` 3.3、3.6、6.4、6.6。
   - 方案设计：`02` 6.1、6.2、6.3、7。
   - 代码参考：`apps/server/src/services/chatSkillPacks.ts`（CRUD/可见性模式）、`apps/server/src/lib/crypto.ts`（`encryptSecret`/`decryptSecret`）、`apps/server/src/routes/chatSkills.ts`（owner 守卫）、`apps/web/src/components/ChatSkillPackCard.tsx`（卡片交互）。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 迁移 | `apps/server/drizzle/0038_chat_mcp_servers.sql` | 建表与索引；编号以当时最新为准 |
   | 共享 | `packages/shared/src/chat.ts` | `ChatMcpServerDto`、`ChatMcpServerUpsertSchema`、`ChatMcpToolDto.readOnly` |
   | 服务 | `apps/server/src/services/chatMcpServers.ts` | CRUD、令牌加密/掩码、URL 校验、探测缓存 |
   | 路由 | `apps/server/src/routes/chatMcpServers.ts` | `GET/POST/PATCH/DELETE`、`POST /:id/probe` |
   | 前端 API | `apps/web/src/lib/api.ts` | 五个管理方法 |
   | 前端卡片 | `apps/web/src/components/ChatMcpServerCard.tsx` | 列表、表单、探测、启停、删除、错误提示 |
   | 设置页 | `apps/web/src/pages/SettingsPage.tsx` | 挂载卡片 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `ChatMcpServerUpsert` | `name` | string | 1～80，唯一 | `6.2` |
   | `ChatMcpServerUpsert` | `url` | string | `http(s)`，≤2048，默认拒绝私网/元数据 | `6.2` |
   | `ChatMcpServerUpsert` | `token` | string? | ≤4096；省略=保留；`clearToken` 清空 | `6.2` |
   | `ChatMcpServerUpsert` | `enabled` | boolean | 默认 true | `6.2` |
   | `ChatMcpServerUpsert` | `ownerOnly` | boolean | 默认 true | `6.2` |
   | `ChatMcpServerUpsert` | `allowedTools` | string[] | 默认 `[]`=全部只读工具 | `6.2` |
   | `ChatMcpServerUpsert` | `allowPrivateNetwork` | boolean | 默认 false；需显式风险提示 | `6.2` |
   | `ChatMcpServerDto` | `tokenMask` | string \| null | 只显示末 4 位 | `6.2` |
   | `ChatMcpServerDto` | `tools` | `ChatMcpToolDto[]` | 最近成功探测缓存；含 `readOnly` | `6.2` |
   | `ChatMcpServerDto` | `lastProbeStatus` | `never \| ok \| error` | 失败保留旧工具缓存 | `6.2` |

5. **改动边界与禁区**：
   - 预计新增/修改：迁移 1、shared 1、server 服务/路由 2、web API/卡片/设置页 3、测试 2～3。
   - 本片禁区：不改 `mcpClient.ts` 的协议行为（只加只读标注解析）；不做工具循环；不做 stdio；不把令牌写入日志或响应。
6. **验收断言与测试接缝**：
   - 前提：主人登录，数据库为空；操作：`POST` 创建服务器并 `GET` 列表；预期：返回 `tokenMask`，无 `token_enc`/明文令牌，数据库 `token_enc` 非明文。
   - 前提：服务器已启用；操作：`POST /:id/probe` mock 返回 2 个工具（1 个只读、1 个未声明）；预期：`tools` 缓存 2 个工具并分别标记 `readOnly: true/false`，`lastProbeStatus='ok'`；只读过滤在 S5 的工具目录中执行。
   - 前提：探测失败；操作：再次 `GET`；预期：`lastProbeStatus='error'`，`tools` 仍是上一次成功结果，错误已脱敏。
   - 前提：家人登录；操作：访问 `GET /api/v1/chat/mcp/servers`；预期：403，不返回任何服务器配置。
   - 前提：服务器地址为 `http://127.0.0.1:3000` 且未开内网；操作：创建；预期：400 并提示需显式允许内网。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/chatMcpServers.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/chatMcpServerCard.test.tsx` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：粘贴新鲜输出；回写 2.1 账本；本地提交。

### S5 OpenAI 兼容有限轮次工具循环 + 审计落库

1. **交付结果（人话）**：主人提问后能看到「调用了哪个工具、结果是什么」，助手基于结果回答；超时、失败、轮次用完都有明确收尾。
2. **范围与依赖**：`apps/server`、`packages/shared`；新表 `chat_tool_calls`；前置 S4。
3. **必读上下文清单**：
   - 需求说明：`01` 3.4、3.5、3.6、6.2、6.5、6.7。
   - 方案设计：`02` 6.1、6.2、6.3、7。
   - 代码参考：`apps/server/src/services/llmClient.ts`（流式协议）、`apps/server/src/routes/conversations.ts:1680-1900`（系统提示与流式广播）、`apps/server/src/services/mcpClient.ts`（`callMcpTool`）。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 迁移 | `apps/server/drizzle/0039_chat_tool_calls.sql` | 审计表与索引；编号以当时最新为准 |
   | 共享 | `packages/shared/src/chat.ts` | `LlmToolDefinition`、`LlmToolCall`、WS 事件类型 |
   | LLM | `apps/server/src/services/llmClient.ts` | OpenAI 工具定义、流式 `tool_calls` 聚合、`role:'tool'` 消息 |
   | 循环 | `apps/server/src/services/chatToolLoop.ts` | 目录、权限、轮次、超时、审计、脱敏、事件 |
   | 接入 | `apps/server/src/routes/conversations.ts` | 单聊接入；技能包 + 工具目录 + 循环 |
   | 前端 | `apps/web/src/App.tsx`、`ChatToolCallCard.tsx` | 合并 WS 事件、渲染工具卡 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `LlmToolDefinition` | `name` | string | `mcp_<序号>`（如 `mcp_1`），≤64 | `6.2` |
   | `LlmToolDefinition` | `description` | string | ≤2000；空则用工具名 | `6.2` |
   | `LlmToolDefinition` | `parameters` | object | JSON Schema；来自 MCP `inputSchema` | `6.2` |
   | `LlmToolCall` | `id` / `name` / `argumentsJson` | string | 聚合完整后才能执行 | `6.2` |
   | `chat_tool_calls` | `status` | enum | `running/ok/error/timeout/denied/cancelled` | `6.1` |
   | `chat_tool_calls` | `duration_ms` | number? | 缺失不伪造 0 | `6.1` |
   | `chat_messages.meta_json` | `toolCalls` | array | 调用 ID、服务器名、工具名、状态 | `6.1` |

5. **改动边界与禁区**：
   - 预计新增/修改：迁移 1、shared 1、LLM 1、循环 1、单聊 1、web 2、测试 3～4。
   - 本片禁区：不改 Code 的 `code.stream` 协议；不做并行工具调用；不做自动重试；不把工具结果拼进系统提示。
6. **验收断言与测试接缝**：
   - 前提：mock MCP 有只读工具 `search_docs`；模型第一次返回 `tool_calls`，第二次返回文本；操作：主人发消息；预期：工具卡从 running 变 ok，助手最终文本包含结果；`chat_tool_calls` 有一条 `ok`；`meta_json.toolCalls` 有摘要。
   - 前提：工具调用超过 15 秒；操作：发消息；预期：状态 `timeout`，模型收到失败结果并收尾；无未捕获异常。
   - 前提：多次工具调用累计超过 60 秒；操作：继续请求工具；预期：状态 `timeout`、错误码 `TOOL_TOTAL_TIMEOUT`，不再发起新调用并强制收尾。
   - 前提：模型连续请求工具；操作：发消息；预期：第 3 轮或第 8 次后停止，强制收尾；不出现第 4 轮。
   - 前提：模型请求未授权工具；操作：发消息；预期：状态 `denied`，不发出网络请求；模型收到拒绝结果。
   - 前提：工具结果含 `sk-`/`Bearer`；操作：调用；预期：落库与展示均已脱敏。
   - 前提：用户中途停止；操作：点停止；预期：当前 fetch 中止，状态 `cancelled`，后续轮次不执行。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/chatToolLoop.test.ts apps/server/tests/mcpClient.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/server` → 退出码 0。
   - 收尾：粘贴新鲜输出；回写 2.1 账本；本地提交。

### S6 Anthropic 兼容工具循环

1. **交付结果（人话）**：使用 Anthropic 兼容服务商时，也能看到同样的工具调用卡并得到基于结果的回答。
2. **范围与依赖**：`apps/server`；无新表；前置 S5。
3. **必读上下文清单**：
   - 需求说明：`01` 3.4、Q-05。
   - 方案设计：`02` 6.2（LLM 契约）、6.3。
   - 代码参考：`llmClient.ts` 的 Anthropic 分支；现有 `content_block_start` / `input_json_delta` 解析位置。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | LLM | `apps/server/src/services/llmClient.ts` | Anthropic `tools` 请求、`tool_use` 聚合、`tool_result` 回传 |
   | 循环 | `apps/server/src/services/chatToolLoop.ts` | 复用同一权限/轮次/审计逻辑，不复制第二套 |
   | 测试 | `apps/server/tests/llmClientTools.test.ts` | 两种协议的流式工具调用 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | Anthropic 请求 | `tools[].name` / `description` / `input_schema` | object | 与 OpenAI 定义同源映射 | `6.2` |
   | Anthropic 流 | `content_block_start` | event | `type='tool_use'` 时记 `id/name` | `6.2` |
   | Anthropic 流 | `input_json_delta` | event | 按块拼接 `partial_json` | `6.2` |
   | Anthropic 回传 | `tool_result` | content block | `tool_use_id` 必须匹配 | `6.2` |

5. **改动边界与禁区**：只改 LLM 适配与循环复用；不改 OpenAI 分支行为；不改 UI 事件格式。
6. **验收断言与测试接缝**：
   - 前提：mock Anthropic SSE 返回 `tool_use` + `input_json_delta`；操作：调用；预期：聚合出完整参数并执行工具。
   - 前提：工具结果回传；操作：第二次请求；预期：请求体含 `tool_result`，`tool_use_id` 匹配。
   - 前提：Anthropic 上游不支持 tools；操作：调用；预期：同轮降级文本，不崩溃。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/llmClientTools.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/server` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S7 工具卡完善 + 家人/群聊权限 + 失败态

1. **交付结果（人话）**：家人只能使用主人共享的只读工具；群聊只出现共享工具；失败、取消、空态都看得懂。
2. **范围与依赖**：`apps/server`、`apps/web`；前置 S5、S6。
3. **必读上下文清单**：
   - 需求说明：`01` 2.3、3.5、3.6、6.4、6.6。
   - 方案设计：`02` 3、6.2、7。
   - 代码参考：`ChatToolCallCard.tsx`、`App.tsx` WS 分支、`conversations.ts` 成员广播、`groupOrchestrator.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 权限 | `apps/server/src/services/chatToolLoop.ts` | 按 `owner_only` + 会话类型过滤 |
   | 群聊 | `apps/server/src/services/groupOrchestrator.ts` | 只组装共享服务器；不广播主人专属 |
   | 前端 | `apps/web/src/components/ChatToolCallCard.tsx` | 运行/成功/失败/超时/取消/空态 |
   | 前端 | `apps/web/src/App.tsx` | 按 `callId` 合并，`chat.done` 收尾 |
   | 测试 | `apps/web/tests/chatToolCallCard.test.tsx` | 五态渲染与展开 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `ChatToolCallCard` | `status` | enum | 五态 + 空态；失败显示通俗原因 | `3` |
   | `ChatToolCallCard` | `resultPreview` | string? | ≤4000 字；可折叠 | `6.1` |
   | 群聊工具目录 | `ownerOnly` | boolean | `true` 的服务器不进入群聊 | `6.2` |
   | 家人工具目录 | `ownerOnly` | boolean | 只返回 `false` 且启用的服务器 | `6.2` |

5. **改动边界与禁区**：不改工具循环核心；不改 Code UI；不做独立审计页；不把服务器地址暴露给家人；群聊接入只组装共享服务器。
   - 预计新增/修改：`groupOrchestrator.ts`、`ChatToolCallCard.tsx`、`App.tsx`、权限过滤与测试。
6. **验收断言与测试接缝**：
   - 前提：主人有专属服务器和共享服务器；操作：家人打开 Chat；预期：只看到共享工具，专属工具不可调用。
   - 前提：群聊有共享服务器；操作：群成员发消息触发工具；预期：群内出现工具卡；主人专属服务器不出现。
   - 前提：工具失败/超时/取消；操作：查看消息；预期：三种状态文案不同，均有原因；刷新后仍保留。
   - 前提：无服务器；操作：打开设置页；预期：空态与添加入口，不报错。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/chatToolCallCard.test.tsx apps/server/tests/chatToolLoop.test.ts` → 全绿。
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/server && npm run typecheck --workspace @nbot/web` → 退出码 0。
   - 收尾：回写账本；本地提交。

### S8 全量回归 + 文档回写 + 人工验收清单

1. **交付结果（人话）**：全量测试通过；总账、清单与交付说明同步；哪些需要人工点检一眼能看懂。
2. **范围与依赖**：全仓；前置 S4–S7。
3. **必读上下文清单**：
   - 需求说明：`01` 全文，尤其第 6 节。
   - 方案设计：`02` 第 7 节。
   - 既有交付说明模板：`.docs/NBot/04-NBot-Code会话体验-交付说明.md`。
4. **关键模块与输入输出契约**：无新增代码；产出 `04-NBot-Chat工具箱-交付说明.md`、总账与清单回写、人工验收清单。
5. **改动边界与禁区**：只改文档与必要的测试；不改业务行为；不把未验证项写成已完成。
6. **验收断言与测试接缝**：
   - `npm run typecheck && npm run lint` → 退出码 0。
   - `npm test` → 全绿；若并行下 PGlite 内存不足，单独复跑并记录。
   - 文档核对：`01`/`02`/`03`/`04` 与总账状态一致；无 `〈…〉` 占位符；无明文密钥。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[待核实]` `npm test` → 全绿。
   - `[人工]` 主人真实配置一个 MCP 服务器并完成一次工具调用；记录结果。
   - 收尾：清空 `.tmp/`；回写账本；本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S3 | 补录已落地能力；证据来自提交 `a43b2b1`、`de70af6`、`9f813d2`，本轮不改代码 | 不覆盖；`01`/`02` 新增 | `仅记录(不改契约)` |
| 2026-12-12 | — | 本地 `stdio` MCP 明确后置，需单独安全拍板 | 不覆盖；`01` 2.2 已写明 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已实现 MCP 服务器持久化、令牌加密/掩码、出站地址校验、探测缓存与设置页卡片；新增 `0038` 迁移、`chatMcpServers` 服务/路由、`ChatMcpServerCard`；`chatMcpServers.test.ts` 5/5、`mcpClient.test.ts` 4/4、`chatMcpServerCard.test.tsx` 2/2；全量 585/585；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已实现 OpenAI 兼容工具协议、只读工具目录、3 轮/8 次循环、15s/60s 超时、审计落库、消息 meta 回填与 Chat 工具卡；新增 `0039` 迁移、`chatToolLoop`、`llmClient` 工具协议、`ChatToolCallCard`；`chatToolLoop.test.ts` 6/6、`llmClientTools.test.ts` 3/3、`chatToolCallCard.test.tsx` 3/3；全量 597/597；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S6 | 已补齐 Anthropic `tools`、`tool_choice`、`tool_use` 流式聚合、`tool_result` 回传与非流式解析；`llmClientTools.test.ts` 5/5；全量 599/599；typecheck/eslint 通过 | 不覆盖；按 `01` Q-05 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S7 | 已实现家人共享只读工具、群聊仅共享工具、群聊工具循环接入与工具卡；`chatToolLoop.test.ts` 9/9、`chatToolCallCard.test.tsx` 4/4；全量 603/603；typecheck/eslint 通过 | 不覆盖；按 `01` Q-01/Q-02 默认值实现 | `仅记录(不改契约)` |
| 2026-12-12 | S8 | 已新增 `04` 交付说明与人工验收清单，完成全量回归（603/603）、typecheck、lint、build；独立审查与真实 MCP/模型/视觉点检待做 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
| — | — | — | — | — |
