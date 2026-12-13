# NBot Chat 工具箱交付说明

> 对应需求：`.docs/NBot/01-NBot-Chat工具箱-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-Chat工具箱-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-Chat工具箱-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S7 已自测通过，自动化全量 603/603；但真实 MCP 服务器、真实模型工具调用、真实 Anthropic 兼容服务商与手机视觉点检尚未由人完成，`wf-review` 尚未触发。完成本文第 3 节与第 10 节门禁前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **Chat 技能包**：主人可以在设置页新建、编辑、启停、删除文本型技能包；启用后自动注入 Chat 系统提示，家人只能看到共享技能包。
- **主人只读本机文件**：主人输入 `/read <路径>` 可让本机 Worker 读取授权目录内的 UTF-8 文本文件（≤200KB），内容按不可信资料注入；家人输入同命令不会读取文件。
- **MCP 服务器管理**：主人可以登记远程 MCP 服务器、保存加密令牌、探测工具目录、启停、删除；界面只显示令牌掩码，默认拒绝本机/内网/云元数据地址。
- **有限轮次工具循环**：模型可以调用已授权的只读 MCP 工具；最多 3 轮 / 8 次，单次 15 秒、整轮工具执行 60 秒；超时、未授权、参数非法、用户停止都有明确状态。
- **工具调用可见**：Chat 消息里显示「服务器 / 工具 / 状态 / 耗时」，可展开结果摘要；刷新后仍能从消息 meta 还原。
- **权限收口**：家人单聊只能使用共享只读工具；群聊始终排除主人专属工具；工具调用摘要写入 bot 消息，群成员可见。
- **审计**：每次调用写入 `chat_tool_calls`，参数与结果预览脱敏并截断；不把完整工具响应塞进聊天正文。

### 2. 启动与准备

1. 在仓库根目录执行数据库迁移（本地/测试库，执行前确认连接串不是生产库）：
   ```bash
   npm run db:migrate
   ```
   本批新增迁移：
   - `apps/server/drizzle/0037_chat_skill_packs.sql`
   - `apps/server/drizzle/0038_chat_mcp_servers.sql`
   - `apps/server/drizzle/0039_chat_tool_calls.sql`
2. 确认 `APP_MASTER_KEY` 已配置且保持稳定；MCP 令牌依赖它解密，换 key 后旧令牌需要重新录入。
3. 启动 Hub 与 Web：
   ```bash
   npm run dev
   ```
4. 启动主力电脑 Worker（`/read` 需要它在线）：
   ```bash
   npm run dev:desktop
   ```
5. 打开 Web/桌面端，进入「设置 → Chat 技能包 / Chat MCP」。

### 3. 人工点检单

- [ ] **点检 1：技能包生效与停用**
  - 设置 → Chat 技能包，新建「家庭菜谱」，内容写「回答菜谱时先列食材再列步骤」，保持启用、仅主人可见；
  - 新建单聊问「今晚番茄炒蛋怎么做」；
  - 预期：回复先列食材再列步骤；停用后再问恢复普通回答；家人账号看不到该包。
- [ ] **点检 2：主人只读本机文件**
  - Worker 在线，准备 `<授权目录>\notes.md`；
  - 主人单聊发送 `/read <授权目录>\notes.md`；
  - 预期：助手引用文件要点；不产生文件写入；家人发同样命令不会读到文件；超 200KB、目录外路径有明确提示。
- [ ] **点检 3：MCP 服务器登记与探测**
  - 设置 → Chat MCP，添加一个真实远程 MCP 服务器（地址 + 可选令牌），点「探测」；
  - 预期：成功时显示工具数量与只读数量；令牌只显示 `••••末4位`；关闭启用后状态变为已停用；探测失败时保留上次成功工具并显示原因。
- [ ] **点检 4：真实工具调用**
  - 在 Chat 提问一个需要该 MCP 只读工具的问题；
  - 预期：消息区出现工具卡「服务器 / 工具 / 运行中 → 成功 / 耗时」；可展开结果摘要；助手基于结果回答；刷新页面后工具卡仍在。
- [ ] **点检 5：家人与群聊权限**
  - 家人账号在自己的单聊里使用共享 MCP 工具；再尝试让主人专属工具出现；
  - 在包含家人的群聊里触发共享工具；
  - 预期：家人只用得到共享只读工具，看不到服务器地址/令牌；群聊只出现共享工具，主人专属工具不出现；群成员能看到工具卡摘要。
- [ ] **点检 6：失败与停止**
  - 分别制造：令牌错误、服务器离线、工具调用超时、用户中途停止；
  - 预期：工具卡显示「失败 / 超时 / 已取消」及通俗原因；模型不会假装成功；用户可以继续下一轮。
- [ ] **点检 7：手机与深色模式**
  - 在 390px 手机与深色模式下检查设置页 MCP 卡片、Chat 工具卡、展开结果；
  - 预期：不横向溢出；按钮可点；状态颜色可辨；结果长文本在卡片内滚动，不撑破消息区。

### 4. 测完后怎么回复

- **验收通过**：回复「Chat 工具箱验收通过」。
- **先做独立审查（推荐）**：运行 `/wf-review 审查 @.docs/NBot/03-NBot-Chat工具箱-实现切片计划.md 当前待测模块`。
- **发现问题**：直接说明哪一步现象不对或贴报错截图，我会在当前模块原地修复并复跑验证。

### 5. 已知未完成 / 需人工确认

- **本地 `stdio` MCP 未做**：本期只做远程 Streamable HTTP；本地进程需要单独命令白名单与隔离方案。
- **真实 MCP 服务器未人工点检**：自动化使用 mock HTTP MCP；真实服务器鉴权、SSE、工具 schema 差异仍需真机确认。
- **真实模型工具调用未人工点检**：OpenAI/Anthropic 协议解析有单测，但真实服务商的工具调用行为需用真实账号验证。
- **结果只保留预览**：`chat_tool_calls.result_preview` 最多 4000 字，消息 meta 最多 1000 字；本期不提供完整结果回看接口。
- **无独立审计页面**：调用可在 `chat_tool_calls` 表追溯，但设置页还没有 MCP 工具审计列表。
- **群聊工具路径无专门 E2E**：群聊目录过滤与工具循环有单测；群聊编排的“无工具路径”由现有群聊测试覆盖，真实群聊工具调用建议在点检 5 中重点看。
- **Anthropic 多工具结果依赖 API 合并连续 user 轮次**：已按 `tool_result` 块回传；若真实服务商拒绝连续 user 消息，需要在 S8 后补 merge 逻辑。
- **SSRF 防护是 DNS 校验 + 禁止重定向**：未做“解析后固定 IP 连接”，极端 DNS rebinding 仍有窗口；当前仅主人可配置，风险受控。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 功能提交：
  - `a43b2b1` B1-4 S1：Chat 技能包
  - `de70af6` B1-4 S2：主人只读本机文件
  - `9f813d2` B1-4 S3：MCP Streamable HTTP 客户端
  - `119b5e6` B1-4 S4：MCP 服务器持久化与设置页
  - `34ef6b1` B1-4 S5：OpenAI 兼容有限轮次工具循环
  - `f85e62c` B1-4 S6：Anthropic 工具协议 parity
  - `671556c` B1-4 S7：家人/群聊工具可见性收口
- 文档提交：`bbfd356`、`5bd0a70`、`20725f9`、`8a382e2`、`a261ed8`、`22ed577`、`3987480`。
- 数据库：
  - `0037_chat_skill_packs.sql`：`chat_skill_packs`
  - `0038_chat_mcp_servers.sql`：`chat_mcp_servers`
  - `0039_chat_tool_calls.sql`：`chat_tool_calls`
- 关键契约：
  - `ChatMcpServerDto`、`ChatMcpServerUpsert`、`ChatMcpServerPatch`
  - `ChatMcpToolDto.readOnly`
  - `ChatToolCallInfo`、`ChatToolCallStatus`
  - WS 事件 `chat.tool_call` / `chat.tool_result`
- 关键接口：
  - `GET/POST/PATCH/DELETE /api/v1/chat/mcp/servers`
  - `POST /api/v1/chat/mcp/servers/:id/probe`
  - 既有调试接口 `POST /api/v1/chat/mcp/probe` / `call`
- 关键落点：
  - `apps/server/src/services/chatToolLoop.ts`
  - `apps/server/src/services/chatMcpServers.ts`
  - `apps/server/src/services/llmClient.ts`
  - `apps/server/src/routes/conversations.ts`
  - `apps/server/src/services/groupOrchestrator.ts`
  - `apps/web/src/components/message/ChatToolCallCard.tsx`
  - `apps/web/src/components/ChatThread.tsx`

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web，Vite 3.46s）
- `[自动]` `npm test` → 134 个测试文件 / 603 个用例全部通过（2026-12-12）
- `[自动]` 专项测试：
  - `npx vitest run apps/server/tests/chatMcpServers.test.ts` → 5/5
  - `npx vitest run apps/server/tests/mcpClient.test.ts` → 4/4
  - `npx vitest run apps/server/tests/chatToolLoop.test.ts` → 9/9
  - `npx vitest run apps/server/tests/llmClientTools.test.ts` → 5/5
  - `npx vitest run apps/web/tests/chatMcpServerCard.test.tsx` → 2/2
  - `npx vitest run apps/web/tests/chatToolCallCard.test.tsx` → 4/4
- **未执行**：`npm run db:migrate` 对持久化本地库/生产库；自动化 PGlite 已真实执行 0037–0039 迁移。
- **未执行**：真实 MCP 服务器探测与工具调用、真实模型工具调用、真实 Anthropic 兼容服务商点检。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - `chatToolLoop.ts` 的权限过滤、轮次/次数/超时边界、`turnId` 无关但工具调用 `callId` 回填是否正确；
  - `groupOrchestrator.ts` 的工具事件广播、静默跳过与工具调用同时出现时的行为；
  - `llmClient.ts` 的 OpenAI/Anthropic 工具协议映射与 `role:'tool'` 消息；
  - `chatMcpServers.ts` 的令牌加密、掩码、URL 校验与探测失败缓存；
  - `ChatToolCallCard.tsx` 的六态渲染与刷新后还原。
- 残余风险：
  - 真实 MCP 服务端的工具 schema/SSE 差异可能导致探测成功但调用失败；
  - 真实 Anthropic 服务商对连续 user 轮次的接受度需验证；
  - DNS rebinding 窗口；
  - 长工具结果只有预览，复杂任务可能需要后续完整结果查看；
  - 群聊工具路径没有独立 E2E，建议人工点检 5 覆盖。

### 9. 发布顺序与回滚清单（上线前必读）

> 部署与回滚单位按 `.agents/rules/项目基线.md` §4：Hub + Web 按整包发布/回滚，数据库迁移与应用版本分离。

#### 9.1 云端 Hub + Web（ARM64）

1. **发布前备份**：触发一次 `pg_dump` + `AES-256-GCM` 加密异地备份；确认备份可读。
2. **数据库迁移**：在目标库执行 `npm run db:migrate`，确认 `0037`、`0038`、`0039` 已应用；三张表只新增，不修改既有列。
3. **密钥**：确认 `APP_MASTER_KEY` 与录入 MCP 令牌时一致；不要在生产直接轮换后再回滚，否则旧令牌无法解密。
4. **应用发布**：Hub 与 Web 同一版本整包发布；Web 整份替换 `dist/`。
5. **发布后验证**：
   - 设置页能看到「Chat 技能包」「Chat MCP」；
   - 添加一个测试 MCP 服务器，探测成功；令牌只显示掩码；
   - 主人单聊触发一次工具调用，工具卡成功；刷新后仍在；
   - 家人账号看不到主人专属服务器；
   - 群聊只出现共享工具。
6. **回滚**：重新部署上一版 Hub + Web 整包；三张新表可保留，旧版本不读取；不要 `DROP TABLE` 或删除列。若只是应用缺陷，不恢复数据库；只有确认数据损坏时才用备份恢复，并先停写。

#### 9.2 Tauri 桌面端 + 本地 Worker

1. 安装新版本安装包；已授权目录与本地设置不清空。
2. 启动后确认 Worker 在线；`/read` 能读取授权目录。
3. **回滚**：重新安装上一版安装包；不清理用户数据目录；旧版本不识别 Chat MCP 配置，但不会破坏历史数据。

#### 9.3 安卓 APK

1. GitHub Actions 产出新签名 APK；覆盖安装不清空云端数据。
2. 首次打开确认设置页 Chat MCP 卡片、工具卡、深色模式与 390px 布局。
3. **回滚**：重新安装上一稳定版 APK；云端数据不受影响。

#### 9.4 发布后 24 小时观察

- MCP 探测/调用失败率是否异常升高；
- `chat_tool_calls` 是否持续增长且无明文令牌；
- 家人是否意外看到主人专属服务器或工具；
- 群聊是否出现主人专属工具；
- 工具卡是否在刷新后丢失或重复。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 完成第 3 节 7 步人工点检。
- [ ] 真实远程 MCP 服务器至少成功探测 1 次、成功调用 1 次。
- [ ] 真实 OpenAI 兼容与 Anthropic 兼容服务商各完成 1 次工具调用。
- [ ] 在真实 PostgreSQL（非 PGlite）执行 `0037`–`0039` 迁移，并确认三张表与索引。
- [ ] 家人账号与群聊权限点检通过。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。
- [ ] 确认 `01` 第 6 节 7 个黄金样例逐条有证据。

### 11. 原型归档说明

- 本批复用既有设置页卡片与消息 meta 样式，未新增 HTML 原型。
- 若后续要改版 MCP 设置页或工具卡视觉，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - 工具对外名使用 `mcp_<序号>` 短别名，避免 OpenAI 64 字符函数名限制与长中文名冲突；
  - 工具总超时从第一次工具调用开始算，不把模型思考时间算进去；
  - 工具结果按不可信资料回传，不拼进系统提示；
  - 群聊有工具调用时不能参与 `[[SILENT_SKIP]]`，否则会出现“工具跑了但消息被吞”；
  - 令牌加密依赖稳定的 `APP_MASTER_KEY`，发布/回滚时不能随意轮换；
  - 新功能回填文档时，先按代码事实补 01/02/03，再继续写代码，避免再次出现“文档追不上实现”。
