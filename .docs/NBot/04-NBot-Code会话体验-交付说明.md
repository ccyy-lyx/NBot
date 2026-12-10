# NBot Code 会话体验交付说明

> 对应需求：`.docs/NBot/01-NBot-需求说明.md` §3.12、D-32～D-42
> 对应方案：`.docs/NBot/02-NBot-Code会话体验-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-Code会话体验-实现切片计划.md`
> 生成时间：2026-12-10｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收**。双轴独立审查已通过（2026-12-10 定向复审，阻塞 0 / 重要 0）；但 `03` 的 S1–S9 仍为 `自测通过`、S10 仍为 `待人工测试`。上线前必须完成本文第 3 节的 5 步人工点检与第 9 节发布清单；未完成前不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **消息区不再刷屏**：Code 会话默认只显示助手正文和一条折叠的「本轮执行摘要」；点开后能看到命令、文件改动、MCP、搜索与错误结果卡，思考过程单独折叠，不再出现 `[thought]` / `[tool_call]` 原始行。
- **注入内容不再回显**：发给助手的工作流指令、系统提示与 `AGENTS.md` 片段不会出现在会话气泡里；设置页新增「查看注入内容（只读）」。
- **输入区不再被挤成竖条**：输入框独占一行，附件/技能/工作区在下一行左侧，模型/权限/语音/发送在右侧；Enter 发送、Shift+Enter 换行，中文输入法选词不误发。
- **会话可整理**：会话行与会话顶部「⋯」支持归档、复制会话 ID、删除；归档进入「已归档」抽屉，可恢复或永久删除；运行中的会话会被拦下并要求先停止。
- **Chat / Code 不再混列表**：聊天模式只显示 Chat 会话，编程模式只显示 Code 会话；Code 有审批/提问时，任意模式右上角出现待办铃铛，点击直达。

### 2. 启动与准备

1. 在仓库根目录执行数据库迁移（本地/测试库，执行前确认连接串不是生产库）：
   ```bash
   npm run db:migrate
   ```
   本批新增迁移：`apps/server/drizzle/0018_code_session_archive.sql`（软归档字段 + 审计事件类型扩展）。
2. 启动 Hub 与 Web：
   ```bash
   npm run dev
   ```
3. 启动主力电脑 Worker（桌面端或 headless，按你平时的方式）：
   ```bash
   npm run dev:desktop
   ```
4. 打开 Web/桌面端，确认主力电脑显示在线，Code 工作区能看到已授权目录。

### 3. 三步人工点检单

- [ ] **点检 1：Codex 一轮可读呈现**
  - 新建 Codex 会话，发送「看一下当前目录，然后在 README.md 末尾加一行 `NBot 展示验收通过`」；
  - 预期：只看到助手正文 + 一条折叠摘要；展开能看到命令卡与文件 Diff；正文/气泡里没有「NBot 内置编程工作流运行时指令」或 `AGENTS.md` 全文；没有 `[thought]` / `[tool_call]` 原始行。
- [ ] **点检 2：Cursor 正文与异常兜底**
  - 新建 Cursor 会话，发送「你好」；
  - 预期：能看到 Cursor 的真实回复；思考默认折叠；若通道只返回思考，页面明确提示「未获取到助手正文」，并给出切换 `cursor-agent` 重试的提示，不把思考当答复。
- [ ] **点检 3：会话整理与模式隔离**
  - 建 3 个 Code 会话（1 个运行中、2 个空闲）和 1 个 Chat 单聊；
  - 对空闲会话归档 → 打开「已归档」恢复 → 再归档并永久删除；对运行中会话点归档/删除；复制一个会话 ID；
  - 切到聊天模式看侧栏与铃铛，再点铃铛回到 Code；
  - 预期：归档/恢复/删除/复制都符合预期；运行中被拦下；Chat 侧栏没有 Code 会话；铃铛数量正确，处理完消失。
- [ ] **点检 4：输入区多分辨率与手机**
  - 在 1280 / 1440 / 1920 宽桌面和 390px 手机下打开 Code 会话；
  - 预期：输入框完整可读、不出现单字竖条与原生滚动条箭头；附件/技能/工作区/模型/语音/发送分层清晰；手机端语音入口可见；附件 chip 可删除；Enter 发送、Shift+Enter 换行、输入法选词按 Enter 不误发。
- [ ] **点检 5：注入内容只读预览**
  - 打开设置 → 编程工作流 → 点「查看注入内容（只读）」；
  - 预期：能看到固定前导、技能规范/AGENTS 摘要、项目规则与版本来源；Worker 离线时显示人话原因；打开预览不修改目标项目文件。

### 4. 测完后怎么回复

- **验收通过**：回复「Code 会话体验验收通过」。
- **先做独立审查（推荐）**：运行 `/wf-review 审查 @.docs/NBot/03-NBot-Code会话体验-实现切片计划.md 当前待测模块`。
- **发现问题**：直接说明哪一步现象不对或贴报错截图，我会在当前模块原地修复并复跑验证。

### 5. 已知未完成 / 需人工确认

- 桌面多分辨率与手机 390px 的**真实视觉点检**尚未由人完成（自动化测试只覆盖结构与交互）。
- Cursor 真机「你好」已通过；含工具调用/文件改动的 Cursor 长轮次尚未真机验证（Q-06）。
- `npm run db:migrate` 尚未在持久化本地库执行；PGlite 自动化测试已跑过全部迁移。
- 本批未做：会话搜索、P1-1 OpenCode Reasoning 档位、P1-2 agy 思考变体归一、P1-3 模型选择器整体重做、P1-4 消息 Markdown/代码块整体升级。
- 真机 Cursor 冒烟在系统临时目录留下一个被 Cursor 进程占用的临时目录（环境产物，不影响产品功能），进程退出后可手动清理。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 切片提交：
  - `1d5d42f` 完成 S1：Worker 事件归一化与注入抑制
  - `933be94` 完成 S2：Hub 事件落盘、注入清洗与长内容上限
  - `55d6a85` 完成 S3：Web 执行摘要、时间线与结果卡
  - `fa34569` 完成 S4：Code 输入区两层布局与键盘契约
  - `3ed70d2` 完成 S5：Code 会话归档、恢复与永久删除后端
  - `3fffbb3` 完成 S6：Code 会话菜单、归档抽屉与删除确认
  - `00791ad` 完成 S7：Chat/Code 模式隔离与全局待办铃铛
  - `430ff69` 完成 S8：注入只读预览 RPC 与接口
  - `0bd4d90` 完成 S9：设置页注入内容只读预览
- 数据库：`apps/server/drizzle/0018_code_session_archive.sql`（`code_sessions.archived_at` + 索引 + 审计事件类型扩展）。
- 关键契约：`CodeToolMeta`、`CodeMessageEventItem` 扩展、`CodeSessionDto.archivedAt`、`CodeEventsQuerySchema.eventId`、`CodeInjectionPreviewReqSchema`。
- 关键接口：`GET /code/sessions?archived=1`、`POST /code/sessions/:id/archive`、`POST .../unarchive`、`DELETE .../:id`、`GET /code/sessions/:id/events?eventId=`、`POST /code/workflow/injection-preview`。
- Worker 协议：`workflow.preview_injection`；`code.stream` 工具事件 `payload.tool`。

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web 全部通过）
- `[自动]` `npm run lint` → 退出码 0
- `[自动]` `npm run build` → 退出码 0（Vite 产物生成）
- `[自动]` `npm test` → `66` 个测试文件、`262` 个测试全部通过（本机实跑，2026-12-10；定向复审修复后复跑）
- `[自动]` 专项测试：
  - `npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts packages/worker/tests/cursorSdkRuntime.test.ts packages/worker/tests/workflowPreview.test.ts`
  - `npx vitest run apps/server/tests/codeStreamSanitize.test.ts apps/server/tests/codeRuntimeStream.test.ts apps/server/tests/codeSessionLifecycle.test.ts apps/server/tests/codeWorkflowPreview.test.ts`
  - `npx vitest run apps/web/tests/codeTurnSummary.test.tsx apps/web/tests/codeComposerLayout.test.tsx apps/web/tests/codeSessionManagement.test.tsx apps/web/tests/codeModeIsolation.test.tsx apps/web/tests/codeInjectionPreview.test.tsx`
- `[人工]` 真机冒烟（PGlite + 真实 Worker，本机）：
  - Codex：发送「你好」→ 助手回复「你好」；消息事件仅 `thought`/`tool_call`；无注入前言；无 `[thought]`/`[tool_call]` 原始标记。
  - Cursor：发送「你好」→ 助手回复正常正文（含 `AI Programming Workflow` 前缀）；事件仅 `thought`；无注入前言；无原始标记。
- **内部自审**：`preflight.py` 机械命中 0 / 0；S1–S9 逐片自测通过；全量 262/262。定向复审后 7 个阻塞项与 2 个重要项均已补齐（Cursor 回退入口、Hub 终态/归档集成测试）。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 双轴审查已完成并定向复审通过（`.docs/NBot/审查/最新审查.md`）；7 个阻塞项与 2 个重要项均已修复并复验。
- 审查重点复核项：
  - `CodeThread` 的最终消息与流式消息不再有 `[kind]` 原始行；
  - `ToolTimeline` 对旧消息（无 `tool`/`providerItemId`）降级为文本卡；
  - 归档/删除的 `FOR UPDATE` 与级联删除已用 PGlite 集成测试验证，真实 PostgreSQL 仍需上线前复验；
  - `ComposerBar` 的 `layout='code'` 不再影响 Chat 输入区；
  - 设置页注入预览有 8 秒超时与离线文案。
- 残余风险：
  - Cursor 真实流事件形状仍可能因 SDK 版本变化而需要调整（Q-06）；
  - 超大输出只做了 64KB / 256KB 截断与单事件读取，极端 5MB 场景需要真机确认滚动与内存；
  - 旧消息没有工具元数据时，摘要只展示可确定计数，可能显示「未记录」。

### 9. 发布顺序与回滚清单（上线前必读）

> 部署与回滚单位按 `.agents/rules/项目基线.md` §4：Hub + Web 按整包发布/回滚，数据库迁移与应用版本分离；Tauri 与 APK 按版本安装包整体回退。

#### 9.1 云端 Hub + Web（ARM64）

1. **发布前备份**：触发一次 `pg_dump` + `AES-256-GCM` 加密异地备份；确认备份可读。
2. **数据库迁移**：在目标库执行 `npm run db:migrate`，确认 `0018_code_session_archive.sql` 已应用（`code_sessions.archived_at` 列、索引、审计事件类型约束）。
   - 该迁移**只新增可空列与约束扩展**，旧版本应用回滚后仍可运行；回滚时严禁 `DROP COLUMN archived_at`。
3. **应用发布**：Hub 与 Web 按同一版本整包发布；Web 必须整份替换 `dist/`（不要只替换单个页面或单个 assets 文件）。
4. **发布后验证**：
   - `GET /api/v1/code/status` 返回在线，7 助手状态正常；
   - 新建 Codex 会话发送「你好」，消息区只出现正文 + 折叠摘要；
   - 归档一个空闲会话 → 从主列表消失 → 「已归档」可恢复；
   - Chat/Code 切换后列表不混，Code 待办铃铛可见。
5. **回滚**：重新部署上一版 Hub + Web 整包；数据库保留 `archived_at` 列与审计约束；若只是应用缺陷，不恢复数据库；只有确认数据损坏时才用备份恢复，并先停写。

#### 9.2 Tauri 桌面端 + 本地 Worker

1. 安装新版本安装包；已授权目录与本地设置不清空。
2. 启动后确认 Worker 反向连上 Hub、Codex/Cursor 状态就绪。
3. **回滚**：重新安装上一版安装包；不清理用户数据目录；Worker 旧版本可继续读取历史会话。
4. 若 Worker 断线后旧会话异常，按 P1-0 已知问题登记，不把「重连后新会话不可用」当作本批回归。

#### 9.3 安卓 APK

1. GitHub Actions 产出新签名 APK；覆盖安装不清空云端数据。
2. 首次打开确认服务器地址、登录态、Code 待办铃铛。
3. **回滚**：重新安装上一稳定版 APK；云端数据不受影响。

#### 9.4 发布后 24 小时观察

- Code 会话消息是否出现重复摘要/原始 `[kind]` 行；
- 归档/删除是否误伤历史；审计表是否持续增长；
- Worker 重连后新会话是否仍可派活；
- 手机聊天模式铃铛是否与实际待办一致。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 完成第 3 节 5 步人工点检（Codex、Cursor、会话整理、输入区多分辨率、注入预览）。
- [ ] 在真实 PostgreSQL（非 PGlite）执行 `0018` 迁移，并验证归档/恢复/删除级联。
- [ ] 验证 5MB 命令输出不冻结页面，二进制/UTF-16 按附件卡展示。
- [ ] 手机 390px 真实输入法选词按 Enter 不误发。
- [ ] 确认 `01` §3.12 的 15 条规则与黄金样例 11–13 逐条有证据。
- [ ] 双轴审查报告 `.docs/NBot/审查/最新审查.md` 结论为 `通过`。

### 11. 原型归档说明

- `.docs/NBot/原型/code-session-ux.html` 已完成确认使命，可按需归档或删除；**严禁拷入 `apps/` 生产源码**。
- 原型中的假设标签只代表确认时的默认取舍，最终行为以 `01`/`02` 和本说明为准。

### 12. 经验回流记录

- 2026-12-10 用户批准全部回流 R-01～R-05，已写入 `.agents/rules/项目基线.md` §5 第 7～11 条：
  - 终态正文以累计正文为准，状态文案不覆盖；
  - Provider 事件统一脱敏与 payload 白名单；
  - 软归档服务端闭环（禁止发消息/改设置/分叉，活跃数排除，删除仅已归档）；
  - `events_json` 8KB 摘要 + `eventId` 按需读取，按 UTF-8 字节截断；
  - 关键落库/级联/广播路径必须有集成测试。
