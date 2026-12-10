# NBot Code 会话体验实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.12、D-32～D-42、第 6 节黄金样例 11～13
> - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md`
> - 交互原型（如有）：`.docs/NBot/原型/code-session-ux.html`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint`（2026-12-09 通过；本轮复跑） | 无 |
| 全栈 Monorepo | `.` | 同上 | `[已核实]` `[自动]` `npm run build`（2026-12-09 通过；本轮复跑） | 无 |
| 全栈 Monorepo | `.` | 同上 | `[待核实]` `[自动]` `npm test`（本机内存不足时分批或 CI 复跑） | 基线标注一致 |
| 数据库迁移 | `.` | 同上 | `[待核实]` `[自动·需授权]` `npm run db:migrate`（仅本地/测试库；执行前确认连接串非生产） | 本批新增 `0018`，需在本地库实跑 |
| 基线环境 | `.` | 同上 | `[已核实]` `[人工]` Node v24.12.0 / npm 11.21.3；Cursor `@cursor/sdk` 1.5.6 已安装并登录 | 基线已于 2026-12-10 顺手刷新 Cursor 状态 |

### 1.2 本次执行禁区快照（不可突破）

> 完整规则见 [通用工程与表达底线.md](../../.agents/rules/通用工程与表达底线.md) 与 `.agents/rules/项目基线.md`。

- **安全与 Git 红线**：`git_commit_policy=slice-auto`，每个切片自测通过后可本地 commit；全档禁 `git push`、合并主干、强推、`git reset --hard`；严禁在 `main`/`master` 直接写业务代码。
- **保护禁区**：不改 Chat 会话列表、群聊、三层记忆、加密备份与通知；不改审批语义与「总是允许」规则；不删除助手本机原生历史；不把原型 HTML 拷进 `apps/`。
- **项目特有红线摘要**：Code 权限分级与零误改；内置 `coding_flow` 零污染（默认不写目标项目）；凭据只留 Worker、日志/前端/Hub 不回显；ARM64 兼容不引入 x86 专用依赖；家人端不下发 Code 入口与主人数据。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本（给人审批 + 给执行实时回写）

> **6 态进度枚举（全工作流唯一定义）**：
> - `待开工`：尚未开始
> - `进行中`：当前正在实现
> - `自测通过`：单个子切片完成并过验证（即时落盘，防中断返工）
> - `待人工测试`：当前功能模块（或 `auto` 模式整批）完成，等待用户人工验收
> - `已验收`：仅用户明确验收通过后更新（严禁 AI 自行标记）
> - `受阻`：遇冲突、缺失外部依赖或触发熔断，已登记至第 5 节等待拍板

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 消息呈现 | Worker 事件归一化与注入抑制 | `packages/shared`、`packages/worker` | — | Codex 注入提示不再当正文；命令/文件/MCP/搜索事件带工具类型、状态、耗时与脱敏摘要（黄金样例 11/13） | 自测通过 | 2026-12-10：`npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts packages/worker/tests/cursorSdkRuntime.test.ts` 22/22 通过；`npm run typecheck --workspace @nbot/worker` 退出码 0 |
| S2 | M1 消息呈现 | Hub 事件落盘、注入清洗与长内容上限 | `apps/server` | S1 | 消息事件带工具元数据；注入前言被二次清洗；命令 64KB / Diff 256KB 截断，可按 `eventId` 读取完整内容（黄金样例 11/13） | 自测通过 | 2026-12-10：`npx vitest run apps/server/tests/codeStreamSanitize.test.ts apps/server/tests/codeRuntimeStream.test.ts` 6/6 通过；`npm run typecheck --workspace @nbot/server` 退出码 0 |
| S3 | M1 消息呈现 | Web 执行摘要 + 时间线 + 结果卡 | `apps/web` | S2 | 发一轮「看目录 + 改文件」，默认只看到正文和一条折叠摘要；展开有命令/Diff/MCP/搜索/错误卡，手机不溢出（黄金样例 11/13） | 自测通过 | 2026-12-10：`npx vitest run apps/web/tests/codeTurnSummary.test.tsx apps/web/tests/codeRuntimeUi.test.tsx apps/web/tests/codeWorkspaceRedesign.test.tsx` 12/12 通过；`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S4 | M2 输入区 | 两层布局 + 键盘契约 | `apps/web` | — | 1280/1440/1920 与 390px 下输入框完整可读；附件/技能/工作区/模型/语音/发送分层；Enter 发送、Shift+Enter 换行、输入法不误发（黄金样例 11） | 自测通过 | 2026-12-10：`npx vitest run apps/web/tests/codeComposerLayout.test.tsx apps/web/tests/codeQueueComposer.test.tsx apps/web/tests/chatDmVoice.test.tsx` 9/9 通过；`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S5 | M3 会话生命周期 | 归档/恢复/永久删除后端 | `apps/server` | — | 归档后从主列表消失、可在已归档恢复；永久删除二次确认后清记录；运行中被拦下；审计可查（黄金样例 12/13） | 自测通过 | 2026-12-10：`npx vitest run apps/server/tests/codeSessionLifecycle.test.ts` 1/1 通过；`npm run typecheck --workspace @nbot/server` 退出码 0 |
| S6 | M3 会话生命周期 | 会话菜单 / 归档抽屉 / 删除弹窗 / 复制 ID | `apps/web` | S5 | 会话行与顶部「⋯」完成归档/删除/复制；已归档抽屉可恢复或永久删除；复制有轻提示（黄金样例 12） | 自测通过 | 2026-12-10：`npx vitest run apps/web/tests/codeSessionManagement.test.tsx` 4/4 通过；`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S7 | M3 会话生命周期 | Chat/Code 模式隔离 + 全局待办铃铛 | `apps/web` | S6 | Chat 侧栏看不到 Code 会话；Code 待审批时任意模式右上角铃铛有数字，点击直达，处理完消失（黄金样例 12） | 自测通过 | 2026-12-10：`npx vitest run apps/web/tests/codeModeIsolation.test.tsx apps/web/tests/sidebarNav.test.tsx` 8/8 通过；`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S8 | M4 注入可见性 | 注入预览 RPC + 接口 | `packages/worker`、`apps/server` | — | 设置页请求时按当前技能拼接只读预览；Worker 离线给明确原因，不写项目文件（黄金样例 11/13） | 自测通过 | 2026-12-10：`npx vitest run packages/worker/tests/workflowPreview.test.ts apps/server/tests/codeWorkflowPreview.test.ts` 4/4 通过；worker/server typecheck 退出码 0 |
| S9 | M4 注入可见性 | 设置页「查看注入内容」弹窗 | `apps/web` | S8 | 只读查看固定前导/技能规范/通用底线/项目规则与版本来源；空态/离线态有说明（黄金样例 11/13） | 自测通过 | 2026-12-10：`npx vitest run apps/web/tests/codeInjectionPreview.test.tsx` 3/3 通过；`npm run typecheck --workspace @nbot/web` 退出码 0 |
| S10 | M5 回归交付 | 自动化回归 + 真机矩阵 + 文档回写 | 全仓 | S3、S4、S7、S9 | 自动测试全绿；Codex/Cursor 各跑一轮真实会话；优化清单写回已处理（黄金样例 11～13） | 待人工测试 | 2026-12-10：`npm run typecheck && npm run lint && npm run build` 通过；`npm test` 262/262 通过；Codex 真机回复「你好」、Cursor 真机回复正常正文，均无注入前言/原始标记；桌面多分辨率与手机点检待人工 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | M5 / S10（自动回归完成，等待人工点检） |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `通过`（2026-12-10 定向复审：阻塞 0 / 重要 0；建议项与人工点检保留，见 `.docs/NBot/审查/最新审查.md`） |
| 本轮改动摘要与人工前置项 | 消息摘要/时间线/结果卡、输入区两层布局、会话归档/删除/复制、Chat/Code 隔离与铃铛、注入只读预览；迁移 `0018` 需在联调库执行 |
| 已启用外部降级占位 / 遗留说明 | 无；Cursor 无正文时显示原因并提示切换 `cursor-agent` |
| 下一轮续跑入口 | `S10` 人工点检 → `wf-review` → `wf-ship` |
| 更新日期 | 2026-12-10 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 需求 §3.12-1 | 正文与过程分层、执行摘要、时间线、结果卡 | S1、S2、S3 | — |
| 需求 §3.12-2 | 执行中只显示当前动作；无正文不生成完成气泡 | S3 | — |
| 需求 §3.12-3 | 折叠不影响原始数据；刷新不重复/错位 | S2、S3 | — |
| 需求 §3.12-4 | 长内容 64KB/256KB 截断与按需加载 | S2、S3 | Q-07 获批按默认推进 |
| 需求 §3.12-5 | 注入内容不回显（含运行时回传） | S1、S2 | — |
| 需求 §3.12-6 | 设置页只读注入来源；消息旁轻标签 | S3、S8、S9 | — |
| 需求 §3.12-7 | Cursor 真实正文；失败给原因与替代通道 | S1、S3 | Q-06 获批按默认推进 |
| 需求 §3.12-8 | 输入区两层布局与最小宽度 | S4 | — |
| 需求 §3.12-9 | 附件 chip、语音、Enter/Shift+Enter/输入法保护 | S4 | — |
| 需求 §3.12-10 | 归档/删除/复制 ID 语义 | S5、S6 | Q-09 获批按默认推进 |
| 需求 §3.12-11 | Chat/Code 列表与路由隔离 | S7 | — |
| 需求 §3.12-12 | 跨模式全局待办铃铛 | S7 | — |
| 需求 §3.12-13 | 归档/恢复/删除审计与数据边界 | S5、S6 | — |
| 需求 §3.12-14 | 历史会话兼容与旧链接 | S5、S6 | — |
| 需求 §3.12-15 | 本批不做清单（护栏） | 全部 | 执行/审查逐片核对 |
| 黄金样例 11 | Codex 一轮「看目录 + 改文件」的可读呈现 | S3、S4、S9 | 含手机 390px 输入区 |
| 黄金样例 12 | 归档/恢复/删除、复制 ID、模式隔离与铃铛 | S5、S6、S7 | — |
| 黄金失败样例 13 | 注入回传、Cursor 无正文、超大输出 | S1、S2、S3、S8、S9 | — |
| `02` §6.1 | `code_sessions.archived_at`、审计复用、事件项扩展 | S5、S1、S2 | 迁移 `0018` |
| `02` §6.1 | `CodeToolMeta`、`CodeMessageEventItem` | S1、S2、S3 | — |
| `02` §6.2.1 | 会话列表 `archived=1` 与 `archivedAt` | S5 | — |
| `02` §6.2.2～6.2.4 | 归档/恢复/永久删除 | S5、S6 | — |
| `02` §6.2.5 | 注入只读预览接口 | S8、S9 | — |
| `02` §6.2.6 | 单事件读取 `?eventId=` | S2、S3 | — |
| `02` §6.2.7 | Worker `workflow.preview_injection` 与 `payload.tool` | S1、S8 | — |
| `02` §6.3.1 | Codex userMessage 抑制与注入前言清洗 | S1、S2 | — |
| `02` §6.3.2 | Cursor 正文映射与无正文错误 | S1、S3 | — |
| `02` §6.3.3 | Hub 存储/脱敏/截断上限 | S2 | — |
| `02` §6.4 | 摘要/时间线/结果卡/输入区/会话菜单/隔离/注入预览组件 | S3、S4、S6、S7、S9 | — |
| `02` §6.5 | 流式正文与思考分离、最终消息接缝 | S3 | — |
| Q-06 | Cursor 真实事件形状 | S1、S3 | `获批按默认推进` |
| Q-07 | 64KB/256KB 阈值 | S2、S3 | `获批按默认推进` |
| Q-08 | 归档不参与并发/磁盘清理 | S5 | `获批按默认推进` |
| Q-09 | 不删除助手原生历史 | S5、S6 | `获批按默认推进` |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 M1 消息呈现：Worker 事件归一化与注入抑制

1. **交付结果（人话）**：Codex 把注入提示当消息回传时不再出现在正文；命令、文件、MCP、搜索事件能稳定带上「这是什么工具、哪个服务、成功还是失败、用了多久、参数/结果摘要」；Cursor 只返回思考时明确报错，不把思考当正文。
2. **范围与依赖**：仓库/目录 `packages/shared`、`packages/worker`｜新建数据结构/表：无（新增共享类型）｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-1、§3.12-5、§3.12-7`
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.1、§6.3.1、§6.3.2、§6.3.3`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html`
   - 代码参考：`packages/worker/src/runtime/codexEventNormalizer.ts`、`packages/worker/src/runtime/cursorSdkWorker.ts`、`packages/worker/src/runtime/types.ts`、`packages/shared/src/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeToolMeta`、`CodeMessageEventItem`、`CodeStreamEventDto.payload.tool` | 定义工具元数据与消息事件项；S2/S3 复用 |
     | 归一化 | `packages/worker/src/runtime/codexEventNormalizer.ts` → `normalizeCodexItem` | `userMessage` 抑制、工具元数据、脱敏/截断 |
     | 运行时类型 | `packages/worker/src/runtime/types.ts` → `AgentEvent.payload` | 允许携带 `tool` |
     | Cursor 映射 | `packages/worker/src/runtime/cursorSdkWorker.ts` → `translateSdkItem` | assistant 正文映射、thinking 只进 thought、无正文错误 |
     | 测试 | `packages/worker/tests/codexEventNormalizer.test.ts`、`packages/worker/tests/cursorSdkRuntime.test.ts` + fixture | 覆盖 userMessage、工具、脱敏、截断、Cursor 正/反例 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeToolMeta` | `kind` | `'command' \| 'file' \| 'mcp' \| 'search' \| 'subagent' \| 'other'` | 必填；按 itemType 映射 | `6.1` |
     | `CodeToolMeta` | `server` | `string \| undefined` | MCP 服务名；非 MCP 为空 | `6.1` |
     | `CodeToolMeta` | `name` | `string \| undefined` | MCP 工具名/命令首行/搜索词 | `6.1` |
     | `CodeToolMeta` | `status` | `'running' \| 'completed' \| 'failed' \| 'cancelled' \| undefined` | 优先 item.status，否则按 phase 映射 | `6.1` |
     | `CodeToolMeta` | `durationMs` | `number \| undefined` | 非负；缺失不伪造 0 | `6.1` |
     | `CodeToolMeta` | `risk` | `'read' \| 'write' \| 'unknown' \| undefined` | 由 annotations 推导；无声明为 unknown | `6.1` |
     | `CodeToolMeta` | `argumentsPreview` / `resultPreview` | `string \| undefined` | 脱敏后 ≤2KB / ≤4KB；超出标 `truncated` | `6.3.3` |
     | `CodeMessageEventItem` | `kind` | `'thought' \| 'text' \| 'tool_call' \| 'diff' \| 'approval' \| 'error'` | `text`/`approval` 仅旧数据兼容 | `6.1` |
     | `CodeMessageEventItem` | `eventId` / `title` / `commandText` / `targetPath` / `tool` / `timestamp` | 见 `02` §6.1 | `eventId` 用于按需读取；时间 ISO | `6.1` |
     | `AgentEvent` | `payload.tool` | `CodeToolMeta?` | 仅 tool_call/diff/error 携带 | `6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`packages/worker/src/runtime/codexEventNormalizer.ts`、`packages/worker/src/runtime/cursorSdkWorker.ts`、`packages/worker/src/runtime/types.ts`、两份测试与 fixture（约 6～7 个文件）。
   - 本片禁区：不改 Hub/Web、不改审批语义、不存完整 MCP 结果、不把 token/Authorization 写入事件、不把 `userMessage` 内容写入日志。
6. **验收断言与测试接缝**：
   - 观察接缝：`normalizeCodexItem` 函数输出 / `AgentEvent.payload.tool` / Cursor `translateSdkItem` 输出。
   - **前提** Mock Codex item 为 `userMessage` 且带注入全文，**操作** 归一化，**预期结果** 输出 `kind='status'`、`content` 为空、`payload.suppressed=true`，不产生 `text`。
   - **前提** Mock 命令/MCP/搜索/文件 item 各有 started/completed，**操作** 归一化，**预期结果** `tool.kind/server/name/status/durationMs` 正确，同一 `providerItemId` 可合并。
   - **前提** 参数/结果含 `Bearer xxx`、`ghp_xxx`、`sk-xxx`，**操作** 归一化，**预期结果** 预览无明文；超 2KB/4KB 截断并标 `truncated: true`。
   - **前提** Cursor 流依次产生 thinking 与 assistant 正文，**操作** 映射，**预期结果** thinking 只进 `thought`，正文进 `text`。
   - **前提** Cursor 一轮只有 thinking 没有正文，**操作** 映射，**预期结果** 发 `error` 且 `payload.code='CURSOR_NO_ASSISTANT_TEXT'`，不产生假 `text`。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/codexEventNormalizer.test.ts packages/worker/tests/cursorSdkRuntime.test.ts` → 通过标准：全部通过，无未处理异常。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/worker` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S2 M1 消息呈现：Hub 事件落盘、注入清洗与长内容上限

1. **交付结果（人话）**：每一轮的消息事件里能带上工具元数据与事件 ID；即使运行时把注入前言回传，服务端也会再清洗一次；命令/Diff 超长时截断但保留可读预览，用户点开可读取单条完整内容。
2. **范围与依赖**：仓库/目录 `apps/server`｜新建数据结构/表：无｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-1、§3.12-3、§3.12-4、§3.12-5`
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.1、§6.2.6、§6.3.1、§6.3.3、§6.5`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html`
   - 代码参考：`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | WS 落盘 | `apps/server/src/ws/workerHub.ts` → `handleCodeStream` | 缓冲 `title/commandText/tool/eventId`、error 事件、注入前言清洗、内容上限 |
     | 单事件接口 | `apps/server/src/routes/code.ts` → `GET /sessions/:id/events?eventId=` | 返回单条事件（含截断后的 content） |
     | 测试 | `apps/server/tests/codeStreamPersistence.test.ts` | 注入清洗、工具缓冲、截断、eventId 查询 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `events_json` 事件项 | `eventId` | `string \| undefined` | 对应 `code_session_events.event_id` | `6.1` |
     | `events_json` 事件项 | `detail` | `string` | 统一截断 8KB；命令/文件保留预览 | `6.3.3` |
     | `events_json` 事件项 | `tool` | `CodeToolMeta \| undefined` | 来自 `payload.tool`，脱敏后写入 | `6.1` |
     | `code_session_events` | `content` | `string` | 命令/工具 ≤64KB、Diff ≤256KB；超出截断并写 `truncated/originalBytes` | `6.3.3` |
     | 单事件查询 | `eventId` | `string` | 必填；找不到 404；仅主人 | `6.2.6` |
     | 注入清洗 | `stripInjectedPreamble` | `(text:string)=>string` | 只移除 `【NBot 内置编程工作流运行时指令…` 到 `【主人原始任务指令】` 段；不误删正常正文 | `6.3.1` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`apps/server/tests/codeStreamPersistence.test.ts`（约 3 个文件）。
   - 本片禁区：不改 Worker 归一化、不改 Web、不改归档/删除、不把注入正文写日志、不删除原始事件行。
6. **验收断言与测试接缝**：
   - 观察接缝：`handleCodeStream` 落库结果 / `GET /events?eventId=` 响应 / `code_messages.events_json`。
   - **前提** 收到 `kind='text'` 且内容含注入标记与用户原文，**操作** 落盘，**预期结果** 保存的正文只保留用户原文或正常回答，注入段被移除。
   - **前提** 收到 tool_call/diff/error 事件带 `tool`，**操作** 落盘，**预期结果** `events_json` 含 `eventId/title/commandText/tool`；`thought` 不计入工具计数。
   - **前提** 收到 5MB 命令输出，**操作** 落盘，**预期结果** 事件 content 截断到 64KB 且标 `truncated=true`；`events_json.detail` 不超过 8KB。
   - **前提** 用 `eventId` 查询，**操作** 请求单事件接口，**预期结果** 返回对应事件；不存在返回 404；非主人 403。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeStreamPersistence.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/server` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S3 M1 消息呈现：Web 执行摘要 + 时间线 + 结果卡

1. **交付结果（人话）**：助手回复默认只显示正文和一条「本轮执行摘要」；点开摘要看到按时间排序的命令、文件 Diff、MCP、搜索与错误卡；思考单独折叠，不再出现 `[thought]` / `[tool_call]` 原始行；手机 390px 不横向溢出。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-1、§3.12-2、§3.12-3、§3.12-6、§3.12-7`、黄金样例 11/13
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§3、§5、§6.4、§6.5`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html` → 会话消息页
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/App.tsx`、`apps/web/src/components/ApprovalDiffCard.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 摘要 | `apps/web/src/components/CodeTurnSummary.tsx` | 折叠摘要、四类计数、展开时间线、空态 |
     | 时间线 | `apps/web/src/components/ToolTimeline.tsx` | 按 `providerItemId ?? eventId` 合并、失败行、手机换行 |
     | 结果卡 | `apps/web/src/components/ToolResultCard.tsx` | command/file/mcp/search/error 卡、8KB 预览、按需读取 |
     | 页面集成 | `apps/web/src/components/CodeThread.tsx` | 替换 `[kind]` 渲染、正文/思考分离、注入轻标签 |
     | 流式状态 | `apps/web/src/App.tsx` | `codeStreamBySession` 只收 text；`codeThoughtBySession` 单收 thought；tool 事件进 runtimeEvents |
     | 测试 | `apps/web/tests/codeTurnSummary.test.tsx`、`toolResultCard.test.tsx`、`codeRuntimeUi.test.tsx` | 计数、合并、五类卡、空/失败/手机 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeTurnSummary` | `events` | `CodeMessageEventItem[]` | 为空时不渲染摘要 | `6.4` |
     | `CodeTurnSummary` | `live` | `boolean` | true 时显示当前动作一行；false 用最终事件 | `6.5` |
     | `ToolTimeline` | `rows` | `ToolRow[]` | started/completed 合并；failed 优先；按时间排序 | `6.4` |
     | `ToolResultCard` | `preview` | `string` | 8KB 预览；超出显示「展开完整输出」 | `6.4` |
     | `ToolResultCard` | `status` | `CodeToolMeta['status']` | failed 红色 + 人话建议 | `6.1` |
     | `CodeThread` | `streamingText` | `string` | 只含 text；不再拼接 thought | `6.5` |
     | `CodeThread` | 注入标签 | `string?` | 用户消息旁最多一条「已注入 NBot 工作流（技能名）」 | `6.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：3 个新组件、`CodeThread.tsx`、`App.tsx`、3 份测试（约 7 个文件）。
   - 本片禁区：不改输入区布局、不改会话管理、不改 Hub/Worker、不引入第三方 Markdown/UI 库、不显示未脱敏原文。
6. **验收断言与测试接缝**：
   - 观察接缝：React 渲染 DOM / 组件输出计数 / `App` 流式状态。
   - **前提** 一轮含 2 命令、1 文件、1 MCP、1 搜索、1 失败，**操作** 渲染最终消息，**预期结果** 摘要显示时长/命令/文件/其他计数，展开后 6 行，失败行红色。
   - **前提** 同一 `providerItemId` 有 started/completed，**操作** 渲染，**预期结果** 合并为 1 行，completed 覆盖 running。
   - **前提** 消息含 thought/tool_call 事件，**操作** 渲染，**预期结果** 气泡无 `[kind]` 原始行；思考在独立折叠区。
   - **前提** 消息正文含注入标记，**操作** 渲染，**预期结果** 正文不显示注入全文；用户气泡旁只有轻标签。
   - **前提** Cursor 无正文事件，**操作** 渲染，**预期结果** 显示「未获取到助手正文」与替代通道提示，不显示假正文。
   - **前提** 390px，**操作** 渲染，**预期结果** 摘要、时间线、结果卡不横向溢出；刷新后内容不重复。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeTurnSummary.test.tsx apps/web/tests/toolResultCard.test.tsx apps/web/tests/codeRuntimeUi.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S4 M2 输入区：两层布局 + 键盘契约

1. **交付结果（人话）**：Code 输入区不再把输入框挤成单字竖条；输入框独占一行，附件/技能/工作区在下一行左侧，模型/权限/语音/发送在右侧；桌面和手机都能正常打字；Enter 发送、Shift+Enter 换行，中文输入法选词按 Enter 不误发。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-8、§3.12-9`、黄金样例 11
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§3、§6.4`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html` → 输入区
   - 代码参考：`apps/web/src/components/ComposerBar.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/CodeDraftSession.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 输入壳 | `apps/web/src/components/ComposerBar.tsx` → `layout: 'chat' \| 'code'` | Code 布局两行；textarea 独占一行；控件行左右分组 |
     | 会话内输入 | `apps/web/src/components/CodeThread.tsx` | 传入附件/技能/工作区/模型/权限/语音/发送槽位 |
     | 新会话输入 | `apps/web/src/components/CodeDraftSession.tsx` | 复用同一布局与键盘契约 |
     | 测试 | `apps/web/tests/codeComposerLayout.test.tsx`、`apps/web/tests/composerBar.test.tsx` | 390px、Enter/Shift+Enter、isComposing、禁用态 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ComposerBar` | `layout` | `'chat' \| 'code'` | Code 两行；Chat 保持现状 | `6.4` |
     | `ComposerBar` | `leftSlot` / `rightSlot` | `ReactNode` | Code 左侧：附件/技能/工作区；右侧：模型/权限/语音/发送 | `6.4` |
     | `textarea` | 最小宽度 | `number` | 桌面 ≥220px；手机全宽；不再 `flex-1` 单行挤压 | `6.4` |
     | 键盘 | `Enter` | `event` | 非 composing 时发送；`Shift+Enter` 换行；`isComposing` 时不发送 | `6.4` |
     | 禁用 | `disabled` / `disabledHint` | `boolean/string` | 离线、上传中、发送中禁用；提示人话原因 | `6.4` |
     | 语音 | 显示条件 | `boolean` | Code 手机端仍显示麦克风；转写状态明确 | `6.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：`ComposerBar.tsx`、`CodeThread.tsx`、`CodeDraftSession.tsx`、2 份测试（约 5 个文件）。
   - 本片禁区：不改消息渲染、不改会话管理、不改默认技能（保持 D-12 auto）、不改 Chat 输入区视觉、不把附件上传逻辑重写。
6. **验收断言与测试接缝**：
   - 观察接缝：组件 DOM 宽度类 / 键盘事件 / 禁用态。
   - **前提** 视口 1280/1440/1920，**操作** 渲染 Code 输入区，**预期结果** textarea 宽度 ≥220px 或独占一行，placeholder 完整可读，无单字竖条与原生滚动条箭头。
   - **前提** 视口 390px，**操作** 渲染，**预期结果** 输入区不横向溢出，附件/技能/工作区/模型/语音/发送分层可见，语音按钮可见。
   - **前提** 草稿非空，**操作** 按 Enter，**预期结果** 调用发送；按 Shift+Enter 只换行；`isComposing=true` 时 Enter 不发送。
   - **前提** 离线/空内容/发送中，**操作** 按 Enter 或点发送，**预期结果** 不发送并显示人话提示；附件 chip 可删除。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeComposerLayout.test.tsx apps/web/tests/composerBar.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S5 M3 会话生命周期：归档/恢复/永久删除后端

1. **交付结果（人话）**：Code 会话可以软归档，归档后从主列表消失并进入「已归档」，可恢复；永久删除只在已归档中提供，二次确认后清理 NBot 记录；运行中的会话会被拦下，提示先停止；每次归档/恢复/删除都有审计。
2. **范围与依赖**：仓库/目录 `apps/server`｜新建数据结构/表：`code_sessions.archived_at`（迁移 `0018`）｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-10、§3.12-11、§3.12-13、§3.12-14`、黄金样例 12/13
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.1、§6.2.1～6.2.4、§7`
   - 代码参考：`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/db/schema/approvals.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 迁移 | `apps/server/drizzle/0018_code_session_archive.sql` | `archived_at` + 索引 |
     | Schema | `apps/server/src/db/schema/code.ts` → `codeSessions.archivedAt` | 映射字段 |
     | 路由 | `apps/server/src/routes/code.ts` | 列表过滤、归档、恢复、删除、审计、广播 |
     | 广播 | `apps/server/src/ws/clientHub.ts`（或现有广播入口） | `code.session.archived/unarchived/deleted` |
     | 测试 | `apps/server/tests/codeSessionLifecycle.test.ts` | 409/200/404、审计、级联删除、幂等 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code_sessions` | `archived_at` | `timestamptz \| null` | 空=未归档；非空=归档时间；历史默认空 | `6.1` |
     | `CodeSessionDto` | `archivedAt` | `string \| null` | 列表与详情返回 | `6.1` |
     | 归档接口 | 状态守卫 | `'running' \| 'waiting_approval'` | 命中返回 409「请先停止当前任务」 | `6.2.2` |
     | 删除接口 | 前置条件 | `archived_at IS NOT NULL` | 未归档返回 409「请先归档」 | `6.2.4` |
     | 审计 | `event_type` | `'code_session.archive' \| 'code_session.unarchive' \| 'code_session.delete'` | 写 `code_permission_audit`；删除前写 | `6.1` |
     | 审计 | `metadata` | `jsonb` | `{ sessionId,title,agentId,previousStatus,projectId }` | `6.1` |
     | 广播 | 事件名 | `'code.session.archived' \| 'code.session.unarchived' \| 'code.session.deleted'` | 仅主人；带 `sessionId` | `6.2.2～6.2.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：迁移、schema、`routes/code.ts`、广播入口、1 份测试（约 5 个文件）。
   - 本片禁区：不改 Web、不改 Worker、不改「删除工作区级联删除会话」现有策略、不删除助手原生历史、不做磁盘清理。
6. **验收断言与测试接缝**：
   - 观察接缝：HTTP 响应 / `code_sessions` 行 / `code_permission_audit` 行 / 广播事件。
   - **前提** 空闲会话，**操作** 调归档，**预期结果** 200，`archived_at` 有值；默认列表不再返回；`archived=1` 返回；审计有 `code_session.archive`。
   - **前提** 运行中/待审批会话，**操作** 调归档或删除，**预期结果** 409，`archived_at` 不变，提示先停止。
   - **前提** 未归档会话，**操作** 调删除，**预期结果** 409「请先归档」；归档后删除 200，消息/事件/审批/提问级联删除，审计行保留。
   - **前提** 重复归档/恢复，**操作** 再调一次，**预期结果** 200 幂等；删除后再删 404。
   - **前提** 删除时另一连接收到广播，**操作** 接收，**预期结果** 列表同步移除，不报错。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeSessionLifecycle.test.ts` → 通过标准：全部通过。
   - `[自动·需授权]` `[待核实]` `npm run db:migrate`（仅本地/测试库；执行前确认连接串非生产）→ 通过标准：迁移成功，重复执行不报错。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/server` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S6 M3 会话生命周期：会话菜单 / 归档抽屉 / 删除弹窗 / 复制 ID

1. **交付结果（人话）**：在 Code 会话行尾或会话顶部「⋯」能归档、删除、复制会话 ID；「已归档」抽屉能恢复或永久删除；删除有二次确认并写明影响；复制成功有轻提示；删掉当前会话后自动回到新会话页。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S5。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-10、§3.12-13、§3.12-14`、黄金样例 12
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.2.2～6.2.4、§6.4`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html` → 会话管理页
   - 代码参考：`apps/web/src/components/CodeWorkspaceList.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/ChatThread.tsx`、`apps/web/src/components/ArchivedConversationsSheet.tsx`、`apps/web/src/App.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 菜单 | `apps/web/src/components/CodeSessionMenu.tsx` | 归档/删除/复制 ID；Esc/点外关闭 |
     | 归档抽屉 | `apps/web/src/components/CodeArchivedSheet.tsx` | 已归档列表、恢复、永久删除 |
     | 删除弹窗 | `apps/web/src/components/DeleteCodeSessionDialog.tsx` | 二次确认与影响说明 |
     | 列表集成 | `apps/web/src/components/CodeWorkspaceList.tsx` | 行尾「⋯」菜单、状态点、当前会话 |
     | 顶部集成 | `apps/web/src/components/CodeThread.tsx` | 顶部「⋯」菜单 |
     | 状态/API | `apps/web/src/App.tsx`、`apps/web/src/lib/api.ts` | 归档/恢复/删除/复制、广播处理、清除选中 |
     | 测试 | `apps/web/tests/codeSessionManagement.test.tsx` | 菜单、归档、恢复、删除、复制、运行中拦截 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeSessionMenu` | `session` | `CodeSessionDto` | 运行中禁用归档/删除并提示 | `6.4` |
     | `CodeArchivedSheet` | `items` | `CodeSessionDto[]` | 空态「还没有归档会话」 | `6.4` |
     | `DeleteCodeSessionDialog` | `onConfirm` | `() => Promise<void>` | 失败保留弹窗并显示原因 | `6.4` |
     | 复制 | `clipboard` | `string` | 优先 Clipboard API；失败回退隐藏文本域；提示已复制 | `6.4` |
     | `App` | `archivedCodeSessions` | `CodeSessionDto[]` | 与主列表互斥；删除后清空当前选中 | `6.4` |
     | 广播 | `code.session.*` | `event` | 按 `sessionId` 幂等更新；当前会话被删则回退草稿页 | `6.2.2～6.2.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：3 个新组件、`CodeWorkspaceList.tsx`、`CodeThread.tsx`、`App.tsx`、`api.ts`、1 份测试（约 8 个文件）。
   - 本片禁区：不改服务端、不做模式隔离（S7）、不改输入区、不改 Chat 归档、不自动删除原生历史。
6. **验收断言与测试接缝**：
   - 观察接缝：DOM 菜单/抽屉/弹窗 / API 调用 / 复制结果。
   - **前提** 空闲会话 A，**操作** 点归档，**预期结果** 主列表移除，已归档抽屉出现 A；点恢复回到主列表。
   - **前提** 已归档会话，**操作** 点永久删除，**预期结果** 弹窗写明消息/事件/审批/提问会删除且不可恢复；确认后列表与消息消失。
   - **前提** 运行中会话，**操作** 点归档或删除，**预期结果** 弹窗/提示「请先停止当前任务」，不发请求或请求 409 后保留原状态。
   - **前提** 任意会话，**操作** 点复制 ID，**预期结果** 剪贴板为 NBot 会话 ID，出现「已复制」轻提示。
   - **前提** 删除当前打开的会话，**操作** 确认，**预期结果** 自动回到新会话草稿页，不显示空白线程。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeSessionManagement.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S7 M3 会话生命周期：Chat/Code 模式隔离 + 全局待办铃铛

1. **交付结果（人话）**：切到聊天模式时，侧栏只显示 Chat 会话，看不到任何 Code 会话；切到编程模式只显示 Code；Code 有审批或提问时，右上角铃铛显示未读数量，点击直达对应会话，处理完后数字同步消失；家人看不到 Code 入口和铃铛。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S6。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-11、§3.12-12`、黄金样例 12
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.4`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html` → 会话管理页的模式切换与铃铛
   - 代码参考：`apps/web/src/components/AppShell.tsx`、`apps/web/src/App.tsx`、`apps/web/src/components/ChatSidebar`（或现有侧栏）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 侧栏过滤 | `apps/web/src/components/AppShell.tsx` | `SidebarItem.mode` 按 `activeNav` 过滤 |
     | 条目构建 | `apps/web/src/App.tsx` → `sidebarItems` | Code 条目 `mode='code'`，Chat 条目 `mode='chat'` |
     | 铃铛 | `apps/web/src/components/AppShell.tsx` → `CodeAttentionPill` / 手机头部 | 统计待审批+待回答；点击直达；仅主人 |
     | 测试 | `apps/web/tests/codeModeIsolation.test.tsx` | 两模式列表、铃铛计数、家人不可见 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `SidebarItem` | `mode` | `'chat' \| 'code'` | 必填；按当前 nav 过滤 | `6.4` |
     | `CodeAttentionPill` | `count` | `number` | `pending approvals + pending questions`；0 时不显示 | `6.4` |
     | `CodeAttentionPill` | `targetSessionId` | `string \| null` | 优先最近待办会话；点击跳 `/code` 并选中 | `6.4` |
     | 权限 | `isOwner` | `boolean` | 家人不渲染 Code 导航与铃铛 | `6.4` |
     | 已读同步 | `code.approval.*` / `code.question.closed` | `event` | 处理完减计数；跨端同步 | `6.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：`AppShell.tsx`、`App.tsx`、1 份测试（约 3～4 个文件）。
   - 本片禁区：不做服务端通知 outbox、不改 Chat 归档、不改 Code 列表 API、不把 Code 会话塞回 Chat 列表。
6. **验收断言与测试接缝**：
   - 观察接缝：侧栏 DOM 条目 / 铃铛数字 / 路由跳转。
   - **前提** 同时有 Chat 与 Code 会话，**操作** 切到聊天模式，**预期结果** 侧栏只显示 Chat；切到编程模式只显示 Code；切换即时生效。
   - **前提** Code 有 1 个待审批 + 1 个待回答，**操作** 渲染任意模式，**预期结果** 铃铛显示 2；点击直达对应 Code 会话。
   - **前提** 处理完一个审批，**操作** 收到广播，**预期结果** 铃铛减为 1；全部处理完隐藏。
   - **前提** 家人账号，**操作** 打开侧栏/手机头部，**预期结果** 无 Code 导航、无铃铛、无 Code 会话。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeModeIsolation.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S8 M4 注入可见性：注入预览 RPC + 接口

1. **交付结果（人话）**：设置页能请求一份「按当前技能会注入什么」的只读预览；预览由主力电脑上的 Worker 现场拼接，包含固定前导、技能规范、通用底线与检测到的项目规则；Worker 离线时给明确原因，不写任何项目文件。
2. **范围与依赖**：仓库/目录 `packages/worker`、`apps/server`｜新建数据结构/表：无｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-6`、黄金样例 11/13
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§6.2.5、§6.2.7、§7`
   - 代码参考：`packages/worker/src/client.ts`、`packages/worker/src/workflowEngine.ts`、`apps/server/src/routes/codeWorkflows.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Worker RPC | `packages/worker/src/client.ts` → `workflow.preview_injection` | 只读拼接，不写文件 |
     | 拼接 | `packages/worker/src/workflowEngine.ts` → `buildWorkflowWrappedPrompt` | 复用现有拼接逻辑；示例任务占位 |
     | Hub 接口 | `apps/server/src/routes/codeWorkflows.ts` → `POST /api/v1/code/workflow/injection-preview` | 8 秒超时、离线 409、owner-only |
     | 测试 | `packages/worker/tests/workflowPreview.test.ts`、`apps/server/tests/codeWorkflowPreview.test.ts` | 预览内容、只读、离线、超时 |

   - **输入 / 输出与关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 预览请求 | `skill` | `WorkflowSkillId` | 缺省 `auto`；非法值 400 | `6.2.5` |
     | 预览请求 | `projectId` | `string` | 可选；已授权项目；仅用于只读探测项目规则 | `6.2.5` |
     | 预览请求 | `userPrompt` | `string` | 缺省「（示例任务）」；不执行 | `6.2.5` |
     | 预览响应 | `finalPrompt` | `string` | 拼接结果；只读 | `6.2.5` |
     | 预览响应 | `sources` | `string[]` | 固定前导/技能/通用底线/项目规则来源 | `6.2.5` |
     | 预览响应 | `bundleVersion` / `detectedProjectRules` / `truncated` | `string/string[]/boolean` | 版本、检测到的规则文件、是否截断 | `6.2.5` |
     | 失败 | Worker 离线 | `409` | 人话「主力电脑离线，无法读取注入内容」 | `6.2.5` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/worker/src/client.ts`、`packages/worker/src/workflowEngine.ts`、`apps/server/src/routes/codeWorkflows.ts`、2 份测试（约 5 个文件）。
   - 本片禁区：不改 Web、不改注入内容本身、不写目标项目、不更新 `workflow_bundle_state`、不执行任务。
6. **验收断言与测试接缝**：
   - 观察接缝：Worker RPC 返回值 / HTTP 响应 / 目标目录文件列表。
   - **前提** `skill=auto` 与 `skill=none`，**操作** 请求预览，**预期结果** auto 含固定前导与技能/底线片段，none 只含用户原文；不产生 `text` 事件。
   - **前提** 项目含 `AGENTS.md`，**操作** 请求预览，**预期结果** `detectedProjectRules` 含该文件；预览前后文件哈希不变。
   - **前提** Worker 离线，**操作** 请求，**预期结果** 409 与人话原因；不返回上次假数据。
   - **前提** 预览拼接超过上限，**操作** 请求，**预期结果** `truncated=true`，仍返回可读预览。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/workflowPreview.test.ts apps/server/tests/codeWorkflowPreview.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/worker --workspace @nbot/server` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S9 M4 注入可见性：设置页「查看注入内容」弹窗

1. **交付结果（人话）**：设置 → 编程工作流里能点「查看注入内容」，只读看到固定前导、技能规范、通用底线与项目规则；能看到版本与来源；Worker 离线或未加载时有明确说明，不会写项目文件。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S8。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12-6`、黄金样例 11/13
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§3、§6.4`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html` → 注入与边界页
   - 代码参考：`apps/web/src/components/NotifyChannelCard.tsx`、`apps/web/src/pages/SettingsPage.tsx`、`apps/web/src/lib/api.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 设置卡片 | `apps/web/src/components/NotifyChannelCard.tsx` | 工作流区域增加「查看注入内容」按钮 |
     | 弹窗 | `apps/web/src/components/InjectionPreviewModal.tsx`（新增） | 只读预览、来源/版本、空态/错误态 |
     | API | `apps/web/src/lib/api.ts` | `previewCodeInjection` |
     | 测试 | `apps/web/tests/codeInjectionPreview.test.tsx` | 打开/切换/空态/离线 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 弹窗 | `skill` | `WorkflowSkillId` | 可切换 auto/8 技能；切换重新请求或本地缓存 | `6.4` |
     | 弹窗 | `preview` | `string` | 只读；不可编辑 | `6.4` |
     | 弹窗 | `sources` / `bundleVersion` | `string[]/string` | 显示来源与版本 | `6.4` |
     | 弹窗 | `empty` | `boolean` | 未加载时提示先刷新工作流 | `6.4` |
     | 弹窗 | `error` | `string \| null` | Worker 离线/超时显示人话原因 | `6.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：`InjectionPreviewModal.tsx`、`NotifyChannelCard.tsx`、`SettingsPage.tsx`、`api.ts`、1 份测试（约 5 个文件）。
   - 本片禁区：不改 Worker/Server、不写项目文件、不改注入内容、不做「本次加载能力透视」全量面板（后续批次）。
6. **验收断言与测试接缝**：
   - 观察接缝：弹窗 DOM / API 调用 / 空态/错误态。
   - **前提** Worker 在线、工作流已加载，**操作** 点「查看注入内容」，**预期结果** 弹窗显示预览、来源、版本；切换技能后内容更新。
   - **前提** 工作流未加载，**操作** 打开弹窗，**预期结果** 空态提示先刷新，不显示假内容。
   - **前提** Worker 离线，**操作** 打开弹窗，**预期结果** 错误态「主力电脑离线，无法读取注入内容」，保留上次成功版本时可标注。
   - **前提** 预览打开，**操作** 检查目标项目目录，**预期结果** 文件无变化。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeInjectionPreview.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S10 M5 回归交付：自动化回归 + 真机矩阵 + 文档回写

1. **交付结果（人话）**：自动测试全绿；Codex 与 Cursor 各完成一轮真实会话；桌面 1280/1440/1920 与手机 390px 的输入区、消息卡、会话管理、模式隔离都能点通；优化清单写回「已处理」，交付说明给出复验步骤。
2. **范围与依赖**：仓库/目录 全仓｜新建数据结构/表：无｜前置依赖：S3、S4、S7、S9。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.12`、黄金样例 11～13
   - 方案设计：`.docs/NBot/02-NBot-Code会话体验-方案设计.md` → `§7`
   - 交互原型：`.docs/NBot/原型/code-session-ux.html`
   - 文档：`.docs/NBot/参考材料/后续优化清单.md`、`.docs/NBot/03-NBot-Code会话体验-实现切片计划.md`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 全量验证 | `package.json` scripts | typecheck / lint / test / build |
     | 真机证据 | 本机 Codex / Cursor / 手机 390px | 真实一轮、截图/日志摘要 |
     | 文档回写 | `.docs/NBot/参考材料/后续优化清单.md`、`.docs/NBot/04-NBot-Code会话体验-交付说明.md`（新增） | 已处理、未完成尾巴、复验步骤 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 自动测试 | typecheck/lint/build | `exit code` | 全部 0 | `§7` |
     | 自动测试 | `npm test` | `exit code` | 分批或 CI 复跑；相关包全绿 | `§7` |
     | 真机 | Codex 一轮 | `manual` | 有命令、有文件改动；摘要/时间线/卡片正确 | 黄金样例 11 |
     | 真机 | Cursor 一轮 | `manual` | 有正文；思考折叠；无正文时错误态正确 | 黄金样例 13 |
     | 真机 | 会话管理 | `manual` | 归档/恢复/删除/复制/模式隔离/铃铛 | 黄金样例 12 |
     | 文档 | 优化清单 | `markdown` | 写回本批已处理；未完成尾巴登记 | `§7` |

5. **改动边界与禁区**：
   - 预计新增/修改：测试补强、`04` 交付说明、优化清单回写；如真机发现缺陷，只做最小修复，不扩范围。
   - 本片禁区：不放宽验收断言、不删测试、不把未验证项写成通过、不自动 push/合并主干。
6. **验收断言与测试接缝**：
   - 观察接缝：命令输出 / 真机会话 / 文档 diff。
   - **前提** 全仓依赖就绪，**操作** 跑 typecheck/lint/build，**预期结果** 退出码 0。
   - **前提** 相关测试分批，**操作** 跑 worker/server/web 定向测试，**预期结果** 全绿；失败项修复后复跑。
   - **前提** Codex 在线，**操作** 发「看目录 + 改 README」，**预期结果** 默认正文 + 摘要，展开有命令/Diff，无 `[thought]`/`[tool_call]`，无注入全文。
   - **前提** Cursor 在线，**操作** 发「你好」，**预期结果** 正常正文；若通道异常，显示具体原因与替代通道，不把思考当答复。
   - **前提** 3 个 Code 会话 + 1 个 Chat，**操作** 归档/恢复/删除/复制/切模式/点铃铛，**预期结果** 黄金样例 12 全部通过。
   - **前提** 390px，**操作** 打开会话与输入区，**预期结果** 不横向溢出，输入框整行可读，语音可见。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 通过标准：退出码 0。
   - `[自动]` `[待核实]` `npm test` → 通过标准：全部通过；本机内存不足时分批或 CI 复跑并记录。
   - `[自动]` `[已核实]` `npm run build` → 通过标准：退出码 0，产物完整。
   - `[人工]` `[待核实]` 真机矩阵：Codex / Cursor / 桌面 1280/1440/1920 / 手机 390px → 通过标准：黄金样例 11～13 逐条勾选。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本与优化清单。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-10 | S5/S10 | `0016/0017` 已被模型能力目录批次占用；本批用 `0018`，T3Code 对齐计划预留的 `0016~0020` 需在恢复该批次时顺延重排 | 不改 `01/02` 业务契约；仅迁移编号协作约定 | `仅记录(不改契约)` |

---

## 6. 落盘前一致性门禁（6 项）

| 序号 | 门禁 | 结果 |
| --- | --- | --- |
| 1 | `01` 每条核心规则与全部黄金验收样例均已映射到具体切片 | 通过：§3.12 的 15 条与黄金样例 11～13 全部映射 |
| 2 | `02` 每个数据对象、接口/命令、界面/交互均已落入覆盖矩阵 | 通过：`archived_at`、`CodeToolMeta`、归档/删除/预览接口、全部页面均映射 |
| 3 | 切片依赖无环；6 态/4 态枚举一致；无占位符残留 | 通过：S1→S2→S3、S5→S6→S7、S8→S9，无环 |
| 4 | 切片契约字段名、类型与约束和 `02` 完全一致 | 通过：字段逐项引用 `02` §6，不重抄公式 |
| 5 | 无未批准静默降级；验证命令如实标注 | 通过：Q-06～Q-09 均获批按默认推进；命令标注核实状态 |
| 6 | 文首已写工作区根、相对路径 + 精准节号、已记录执行模式 | 通过：工作区根 `.`；执行模式 `auto`；Git `slice-auto` |
