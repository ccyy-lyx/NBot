# NBot 消息体验对齐 T3 实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13、D-43～D-51、Q-11～Q-12、黄金样例 10/11/14/15/16
> - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md`
> - 交互原型（如有）：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`（每个切片自测通过后本地提交；严禁 `git push`、合并主干、强推）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint` | 无差异；2026-12-10 实查通过 |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npm test` | 基线标注为待核实；本批按模块分批跑，最终全量复跑 |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run build` | 无差异；M2 新增 Markdown 依赖后需复跑并记录体积 |
| 前端 | `apps/web` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npx vitest run apps/web/tests/<定向文件>` | 定向测试按切片新增；最终全量 `npm test` |
| 本地 Worker | `packages/worker` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npx vitest run packages/worker/tests/<定向文件>` | 定向测试按切片新增 |
| 云端 Hub | `apps/server` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npx vitest run apps/server/tests/<定向文件>` | 定向测试按切片新增 |
| 真机视觉 | `apps/web` | `feat/code-workspace-redesign` | `[待核实]` `[人工]` 1280 / 1440 / 1920 / 390px，浅色 + 深色 | 原型为视觉基线；真实浏览器点检不可被单测替代 |

### 1.2 本次执行禁区快照（不可突破）

> 完整规则见 [通用工程与表达底线.md](../../.agents/rules/通用工程与表达底线.md) 与 `.agents/rules/项目基线.md`。

- **安全与 Git 红线**：严格按 `slice-auto` 执行；全档禁 `git push`、合并主干、强推与在主干分支直接编码；禁写明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：严禁删改项目基线登记的历史保护文件/测试或未授权公共配置；严禁放宽验收断言、造假测试或偷砍需求；不得把原型 HTML 拷进 `apps/` 生产源码。
- **项目特有红线摘要**：
  1. `code_messages.events_json` 只存摘要（单项 ≤8KB），完整命令/Diff/思考全文留在 `code_session_events` 并按 `eventId` / `runId + providerItemId` 读取；按 UTF-8 字节截断。
  2. 关键落库路径必须有真实集成测试：消息终态、脱敏、归档/删除级联、广播与权限改动不能用纯函数测试替代。
  3. 审批、权限、记忆、群聊编排、计划面板、提问卡语义不改；离线/拒绝/撤销规则后本地文件零改动。
  4. 家人端异常只展示通俗中文；不暴露英文堆栈、HTTP 状态码或密钥线索。
- **本批额外禁区**：不做数据库迁移；不改 `code_messages` / `code_session_events` 表结构；不引入 T3 的 MCP App、citation、per-message fork/reply、artifact、朗读、模型选择器、worktree/subagent UI；不做会话搜索；虚拟列表只在 M6 压测不达标时另行评估。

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
| M1 | Code 消息基础 | 思考归一与流式契约 | `packages/shared` + `packages/worker` + `apps/server` + `apps/web`（旧 UI 兜底） | — | 一轮 80 个思考碎片在消息里合并成 1 条（旧 UI 显示「思考过程（1 条）」，M3 再换成「已思考（×80）」）；旧会话 40 个碎块合并为 1 条；正文/思考带 offset，断线不重复（样例 14、16） | 自测通过 | 2026-12-10 · `npm run typecheck && npm run lint` 全绿 · `codeEvents` 9 + `codeThoughtMerge` 1 + `codeTurnSummary` 7 定向通过 |
| M2 | Code 正文 | Markdown 与流式分块 | `apps/web` | M1 | Code 回复的标题、列表、表格、代码块正常；代码可复制；流式只更新最后一块，不闪、不重复（样例 10、14） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `apps/web/tests` 149/149 · 构建通过（TEMP 指向 `tmp/esbuild-temp` 绕开本机临时文件锁；code-workbench 151.72KB gzip，>500KB 警告留 M6） |
| M3 | Code 过程 | 工作日志与思考折叠 | `apps/web` | M1、M2 | 正文前一行工作日志；执行中一行思考首句 +「正在思考」；结束后「已思考（×N）」；展开看命令/文件/搜索/MCP/错误与思考全文（样例 10、14、16） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `apps/web/tests` 155/155 · 构建通过（code-workbench 154.49KB gzip，>500KB 警告留 M6） |
| M4 | Code 布局 | 全宽布局、hover 元信息与跟随滚动 | `apps/web` | M3 | Code 助手全宽无气泡、作者名隐藏；hover 出复制/时间；上滚不被拉回并出现「回到底部」；390px 不横向溢出（样例 10、14） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `apps/web/tests` 160/160 · 构建通过（code-workbench 155.22KB gzip，>500KB 警告留 M6） |
| M5 | Chat 消息 | 助手全宽 Markdown 与流式 | `apps/web` | M2、M4（复用组件） | Chat 助手全宽、头像与名字保留；用户消息仍是气泡；表格/代码块正常；群聊两个助手身份清晰；手机不溢出（样例 11、15） | 自测通过 | 2026-12-10 · `typecheck/lint` 全绿 · `apps/web/tests` 163/163 · 构建通过（code-workbench 154.55KB gzip，>500KB 警告留 M6） |
| M6 | 收口 | 性能、回归与交付 | `apps/web` + 文档 | M1～M5 | 100+ 轮滚动/流式/展开不卡；深浅色、390px、断线、旧消息全部回归；全套测试绿；交付说明；可选补 `chat.delta` offset（Q-11）（样例 10、11、14、15、16，回归 8、11、13） | 已验收 | 2026-12-10 · `typecheck/lint` 全绿 · `npm test` 77 文件 / 317 用例全绿 · `npm run build` 全 workspace 通过（Web `code-workbench` 153.32KB gzip 警告） · 用户人工验收通过：Code 流式/上滚、Chat 群聊 Markdown、Code Markdown + 工作日志截图；100+ 轮/390px/深色按用户整体确认计入 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | M6 性能、回归与交付（已验收） |
| 当前验收状态 | `已验收` |
| 人工验收证据 | 2026-12-10 用户确认整体通过；Code 流式上滚、Chat 群聊 Markdown、Code Markdown + 工作日志截图；100+ 轮/390px/深色未单独留存截图，按用户整体确认计入 |
| 当前关联审查报告状态 | `通过（2026-12-10 独立只读审查：无阻塞；6 项重要已回修并补测）` |
| 本轮改动摘要与人工前置项 | 全量回归与交付说明；人工项：真实 Codex/Cursor/Chat 群聊视觉、390px/深浅色、100+ 轮滚动、断网恢复、Cursor fallback |
| 已启用外部降级占位 / 遗留说明 | `chat.delta` offset 未启用（Q-11）；数学/Mermaid 不支持；虚拟列表未启用；构建 TEMP 需指向 `tmp/esbuild-temp`；>500KB chunk 警告留后续拆分 |
| 下一轮续跑入口 | 已收口；后续问题按 `wf-fix` 原地修复，不再回到本批 |
| 更新日期 | 2026-12-10 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 规则 §3.13-1 | 覆盖范围 Code + Chat；Code 完全 T3；Chat 助手全宽保留头像名字 | M1～M5 | — |
| 规则 §3.13-2 | 正文 Markdown：标题/列表/粗体/链接/表格/代码块；不渲染原始 HTML | M2、M5 | 数学/Mermaid 不纳入第一版（Q-10 已闭环） |
| 规则 §3.13-3 | 流式按块出现；已完成块不重解析；未闭合围栏先预览 | M1、M2、M5 | — |
| 规则 §3.13-4 | 思考执行中一行预览；正文流式后隐藏；结束后「已思考（×N）」 | M1、M3 | — |
| 规则 §3.13-5 | 工具改工作日志行式；去掉双层卡片；结果卡只在展开时出现 | M3 | — |
| 规则 §3.13-6 | 工作日志在正文之前；流式与结束后顺序一致 | M3、M4 | — |
| 规则 §3.13-7 | Chat 助手全宽、保留头像名字；用户气泡；群聊身份清晰 | M5 | — |
| 规则 §3.13-8 | 长命令/文件/思考截断、展开、按需加载 | M1、M3、M6 | — |
| 规则 §3.13-9 | 跟随底部；上滚释放；「回到底部」 | M4、M5 | — |
| 规则 §3.13-10 | 旧消息无轮次/条目/偏移时合并降级 | M1、M3 | — |
| 规则 §3.13-11 | 流式不重渲染整棵历史树；100+ 轮不卡；390px 不溢出 | M2、M4、M5、M6 | — |
| 规则 §3.13-12 | 折叠不删原文；events_json 单项 ≤8KB；全文按事件读取 | M1、M3 | — |
| 规则 §3.13-13 | 不抄 T3 MCP App/citation/fork/artifact/朗读/模型选择器/worktree/subagent；不做 turn-item 迁移 | 全部 | 明确不做，不建切片 |
| D-43 | Code + Chat 都改；共用 Markdown/代码块/流式分块/滚动 | M1～M5 | — |
| D-44 | Code 全宽无气泡、作者名隐藏、hover 元信息；工作日志在正文前 | M4 | — |
| D-45 | Chat 助手全宽保留头像名字；用户气泡；群聊生效 | M5 | — |
| D-46 | 思考执行中一行预览；结束后折叠；点开全文 | M3 | — |
| D-47 | GFM 子集；不渲染原始 HTML；流式分块 | M2、M5 | — |
| D-48 | 工具行式；去双层卡片；旧消息降级 | M3 | — |
| D-49 | 跟随底部/上滚释放/回到底部；旧消息合并降级 | M1、M4、M5 | — |
| 后续优化清单 | 「Code 回复内嵌思考过程与执行摘要」（2026-12-10 用户确认并入） | M3、M4 | 过程区与正文同属一条助手消息；执行中到结束位置不跳变；不单独立项 |
| D-50 / D-51 | 解除第三方 Markdown 限制；选 A `react-markdown` 组合 | M2 | 依赖在 M2 引入；体积记录 |
| Q-11 | Chat 流式 offset 可选增强 | M5（消费）、M6（可选服务端增强） | 默认先做块级渲染与重连整段刷新 |
| Q-12 | 旧消息 thought 合并粒度 | M1 | 优先 providerItemId；缺失合并相邻 |
| 黄金样例 10 | Code Markdown/思考折叠/工作日志 | M2、M3、M4 | — |
| 黄金样例 11 | Chat 全宽/群聊 Markdown | M5、M6 | — |
| 黄金样例 14 | 流式中断/重复/旧消息降级 | M1、M2、M3、M4 | — |
| 黄金样例 15 | Chat 群聊 | M5 | — |
| 黄金样例 16 | 长过程/失败 | M1、M3、M6 | — |
| 回归样例 8 | 电脑离线拦截/审批拒绝/语音故障 | M6 | 不回归即阻塞 |
| 回归样例 11 | 注入内容不回显 | M6 | 不回归即阻塞 |
| 回归样例 13 | Cursor 无正文/超大输出 | M6 | 不回归即阻塞 |
| 数据结构 | `CodeMessageEventItem` 可选字段（runId/itemType/status/streaming/offset/eventIds/firstEventId/lastEventId/eventCount/truncated） | M1 | 无 DDL |
| 数据结构 | `CodeEventsQuerySchema` 可选过滤（kind/runId/providerItemId） | M1 | 无 DDL |
| 接口 | `GET /api/v1/code/sessions/:id/events` 过滤扩展 | M1 | 不新增路径 |
| 接口 | WS `code.stream` 可选 itemId/itemType/offset/runId | M1 | 旧 Worker 缺省兼容 |
| 接口 | WS `chat.delta` 可选 streamId/offset | M5（消费旧格式）、M6（可选服务端） | Q-11 |
| 前端组件 | `MessageMarkdown` / `markdownStreamBlocks` | M2、M5 | 共用 |
| 前端组件 | `CodeWorkLog` / `CodeThinkingRow` / `ReasoningDetail` | M3 | Code 专用 |
| 前端组件 | `ChatMessageRow` | M5 | Chat 专用 |
| 前端组件 | `useStreamFollow` | M4、M5 | 共用 |
| 页面 | CodeThread 正常/空态/报错/390px | M2～M4、M6 | — |
| 页面 | ChatThread 单聊/群聊/390px | M5、M6 | — |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### M1 思考归一与流式契约

1. **交付结果（人话）**：一轮里 80 个思考碎片在消息里只合并成 1 条（旧 UI 显示「思考过程（1 条）」，M3 再升级为「已思考（×80）」）；旧会话的 40 个碎块也合并成 1 条；正文和思考带 offset，断线/重复推送不会把同一段拼两遍。
2. **范围与依赖**：仓库/目录 `packages/shared`、`packages/worker`、`apps/server`、`apps/web`（仅兜底归一工具）｜新建数据结构/表：无｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 3、4、8、10、12 条；D-46、D-49、D-50/D-51；黄金样例 14、16
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 4 章 Q-11/Q-12、第 5 章 M-06/M-07、第 6.1、6.2.1、6.2.4、6.3 节
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（执行中 / 已思考折叠）
   - 代码参考：`packages/worker/src/runtime/opencodeServerRuntime.ts`（thought/text 事件）、`apps/server/src/ws/workerHub.ts`（缓冲与终态）、`apps/server/src/routes/code.ts`（events 接口）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeMessageEventItem`、`CodeStreamEventDto`、`CodeEventsQuerySchema` | 增加可选字段与过滤参数；旧字段不变 |
     | Worker | `packages/worker/src/runtime/types.ts`、`packages/worker/src/client.ts` | 事件带 `itemId` / `itemType` / `offset` / `runId`；旧 runtime 缺省允许 |
     | Hub | `apps/server/src/ws/workerHub.ts` → `handleCodeStream`、`sessionBuffers` | 合并 thought 摘要；透传 offset；保持终态正文规则 |
     | Hub | `apps/server/src/routes/code.ts` → events 路由 | 按 `kind/runId/providerItemId` 过滤；分页与单条读取不变 |
     | Web | `apps/web/src/lib/codeEvents.ts`（新增） | `normalizeLegacyEvents` 合并旧 thought；`applyStreamTextPart` 按 item 校验 offset |
     | Web | `apps/web/src/App.tsx` | `code.stream` 的 text 按 item 分段应用；offset 不匹配标记 resync，`done` 后重拉 |
     | Web | `apps/web/src/components/CodeThread.tsx` | 仅接旧消息归一（`normalizeLegacyEvents`），不改样式/布局 |
     | 测试 | `packages/worker/tests/*`、`apps/server/tests/codeCore.test.ts`、`apps/web/tests/codeEvents.test.ts`（新增） | 覆盖合并、过滤、offset、旧消息 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeMessageEventItem` | `runId` | `string?` | ≤128；旧消息允许缺失 | `6.1` |
     | `CodeMessageEventItem` | `itemType` | `'reasoning' \| 'text' \| 'tool' \| 'diff' \| 'error'?` | 缺失按 `kind` + `tool` 推断 | `6.1` |
     | `CodeMessageEventItem` | `status` | `'running' \| 'completed' \| 'failed' \| 'cancelled'?` | 缺失按 completed；不伪造耗时 | `6.1` |
     | `CodeMessageEventItem` | `streaming` | `boolean?` | 仅实时事件；落库后 false/缺省 | `6.1` |
     | `CodeMessageEventItem` | `offset` | `number?` | UTF-16 已累计长度；非负 | `6.1` |
     | `CodeMessageEventItem` | `eventIds` | `string[]?` | ≤20；按 seq 升序 | `6.1` |
     | `CodeMessageEventItem` | `firstEventId` | `string?` | 合并组第一条；≤128 | `6.1` |
     | `CodeMessageEventItem` | `lastEventId` | `string?` | 合并组最后一条；≤128 | `6.1` |
     | `CodeMessageEventItem` | `eventCount` | `number?` | ≥1；缺失按 1 | `6.1` |
     | `CodeMessageEventItem` | `truncated` | `boolean?` | 摘要超过 8KB 时 true | `6.1` |
     | `CodeEventsQuerySchema` | `kind` | `string?` | 白名单：`thought`/`text`/`tool_call`/`diff`/`error` 等 | `6.2.1` |
     | `CodeEventsQuerySchema` | `runId` | `string?` | ≤128 | `6.2.1` |
     | `CodeEventsQuerySchema` | `providerItemId` | `string?` | ≤128 | `6.2.1` |
     | `code.stream` payload | `itemId` | `string?` | provider part/item ID；≤128 | `6.2.4` |
     | `code.stream` payload | `offset` | `number?` | 已累计 UTF-16 长度；非负 | `6.2.4` |
     | 合并摘要 | `detail` | `string` | ≤8KB（UTF-8 字节）；超出截断并 `truncated=true` | `6.1` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`packages/worker/src/runtime/types.ts`、`packages/worker/src/client.ts`、至少一个 runtime 的 emit（优先 OpenCode/Codex）、`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`apps/web/src/lib/codeEvents.ts`、`apps/web/src/App.tsx`、`apps/web/src/components/CodeThread.tsx` 与对应测试；约 10～14 个文件。
   - 本片禁区：不改表结构；不改审批/权限；不改终态正文规则；不把思考全文写入 `events_json`；不新增写接口；不把 T3 组件搬入。
6. **验收断言与测试接缝**：
   - 观察接缝：Hub 落库后的 `code_messages.events_json`、`code_session_events` 查询、前端归一函数输出、WS payload。
   - **前提**同一 run 同一 `providerItemId` 的 80 个 thought delta，**操作**走完一轮 `done`，**预期**`events_json` 只有 1 条 thought，`eventCount=80`，`detail` ≤8KB，`eventIds` ≤20，`firstEventId/lastEventId` 正确；事件表仍有 80 条原始 thought；旧 UI 的思考卡从 80 条碎块变为 1 条合并预览。
   - **前提**旧消息 40 个 thought 碎块且无 `providerItemId`，**操作**调用 `normalizeLegacyEvents` 并打开旧会话，**预期**合并为 1 条、顺序不变、无多余空行；旧 UI 的思考卡显示 1 条合并预览；工具事件不被合并进思考。
   - **前提** text delta 的 offset 依次为 0/5/10，**操作**`applyStreamTextPart` 与 App.tsx 流式应用，**预期**文本精确拼接；offset 不匹配（如 8）→ `needsResync=true` 且不追加；`done` 后消息接口重拉，最终正文与落库一致、不重复。
   - **前提**两个 run 各有 thought，**操作**合并，**预期**不跨 run 合并；**前提**thought 中间插入 tool 事件，**预期**生成两条 thought 条目。
   - **前提**调用 events 接口带 `kind=thought&runId=…&providerItemId=…`，**预期**只返回对应事件，按 seq 升序，分页 `hasMore` 正确。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/<定向> apps/server/tests/codeCore.test.ts apps/web/tests/codeEvents.test.ts` → 通过标准：0 失败。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出，回写 2.1 账本；按 `slice-auto` 本地提交。

### M2 Markdown 与流式分块

1. **交付结果（人话）**：Code 回复里的标题、列表、表格、代码块都能正常显示；代码块带语言标签和复制；流式输出一段段出现，不闪、不重复。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：M1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 2、3、8、11 条；D-47、D-51；黄金样例 10、14
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 2 章 Markdown 选型、第 6.3 节 Markdown 管线、第 7 章测试接缝
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（Code 正文、代码块、表格）
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/styles/theme.css`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 依赖 | `apps/web/package.json` | 增加 `react-markdown` / `remark-gfm` / `rehype-sanitize` / `rehype-highlight` |
     | 组件 | `apps/web/src/components/message/MessageMarkdown.tsx`（新增） | 解析、sanitize、highlight；代码块/表格/链接覆盖 |
     | 纯函数 | `apps/web/src/components/message/markdownStreamBlocks.ts`（新增） | 按空行切块；围栏/列表/引用续行不切；document-wide 语法返回 null |
     | 样式 | `apps/web/src/styles/theme.css` | 代码高亮主题、表格横向滚动、流式淡入 |
     | 接线 | `apps/web/src/components/CodeThread.tsx` | 助手正文替换为 `MessageMarkdown`；布局暂不动 |
     | 测试 | `apps/web/tests/messageMarkdown.test.tsx`、`markdownStreamBlocks.test.ts`（新增） | 渲染、sanitize、复制、分块、未闭合围栏 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `MessageMarkdown` | `text` | `string` | 必填；空串不渲染 | `6.3` |
     | `MessageMarkdown` | `isStreaming` | `boolean?` | true 时只重渲染最后一块并淡入 | `6.3` |
     | `MessageMarkdown` | `streamingId` | `string?` | 防重挂载重复淡入 | `6.3` |
     | `MessageMarkdown` | `className` | `string?` | 不改 NBot 主题变量 | `6.3` |
     | `splitMarkdownBlocks` | 返回 | `string[] \| null` | null 表示整段渲染 | `6.3` |
     | 代码块 | 语言/复制 | `string / action` | 语言取 `language-*`；复制原文；无语言显示 `text` | `6.3` |
     | 链接 | `href` | `string` | 仅 http/https；`target=_blank` + `rel=noopener noreferrer` | `6.3` |
     | 表格 | 容器 | `HTMLElement` | 外层横向滚动；不撑破 390px | `6.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/package.json`、`package-lock.json`、`MessageMarkdown`、`markdownStreamBlocks`、`theme.css`、`CodeThread.tsx`、2 个测试文件；约 7～9 个文件。
   - 本片禁区：不改 Chat；不改布局/工作日志；不引入 math/mermaid；不渲染原始 HTML；不把 T3 的 88KB 组件整包搬入；不改业务 API。
6. **验收断言与测试接缝**：
   - 观察接缝：组件渲染 DOM、`splitMarkdownBlocks` 纯函数输出、剪贴板、构建体积。
   - **前提**一段含 H3、2 个列表、表格、2 个代码块（一个未闭合）的文本，**操作**流式追加到闭合，**预期**已完成块 DOM 不重建；未闭合围栏先按纯文本，闭合后出现代码块；表格可横向滚动；代码复制内容与原文一致。
   - **前提**文本含 `<script>alert(1)</script>`、`[x](javascript:alert(1))`、`<img onerror=...>`，**操作**渲染，**预期**不执行、不生成危险链接/属性；原始 HTML 不显示为可执行节点。
   - **前提**普通旧消息纯文本，**操作**渲染，**预期**换行可读，不报错、不吞内容。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm install` → 通过标准：退出码 0；记录新增依赖与 gzip 体积。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/messageMarkdown.test.tsx apps/web/tests/markdownStreamBlocks.test.ts` → 0 失败。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint && npm run build` → 退出码 0；构建体积记录。
   - 收尾：贴输出，回写账本，本地提交。

### M3 工作日志与思考折叠

1. **交付结果（人话）**：Code 正文上方只有一行工作日志和一行「已思考（×N）」；两行过程区与正文同属一条助手消息，执行中到结束位置不跳变；执行中只看到一行思考预览 +「正在思考」；点开能看到命令/文件/搜索/MCP/错误明细与完整思考，不再是一堆边框卡片。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：M1、M2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 4、5、6、8、10、12 条；D-46、D-48；黄金样例 10、14、16
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 5 章 M-06/M-07、第 6.2.1、6.3 节、第 7 章
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（工作日志展开、已思考展开、执行中）、`.docs/NBot/原型/2026-12-10-回复内嵌过程区-效果图.html`（过程区归属与执行前后位置对比）
   - 后续优化清单：`.docs/NBot/参考材料/后续优化清单.md` → 「Code 回复内嵌思考过程与执行摘要」（2026-12-10 用户确认并入）
   - 代码参考：`apps/web/src/components/CodeTurnSummary.tsx`、`CodeMessageProcess.tsx`、`ToolTimeline.tsx`、`ToolResultCard.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 纯函数 | `apps/web/src/lib/codeWorkLog.ts`（新增） | 生成工作项、摘要文案、计数、旧消息归一 |
     | 组件 | `apps/web/src/components/message/CodeWorkLog.tsx`（新增） | 一行摘要 + 展开明细 + 失败红标 |
     | 组件 | `apps/web/src/components/message/CodeThinkingRow.tsx`（新增） | 执行中一行预览；结束后「已思考（×N）」；展开全文 |
     | 组件 | `apps/web/src/components/message/ReasoningDetail.tsx`（新增） | 按 eventIds / first-last / runId+providerItemId 分页读取；重试 |
     | 接线 | `apps/web/src/components/CodeThread.tsx` | 工作日志在正文前；移除旧 `CodeTurnSummary` / `CodeMessageProcess` 路径 |
     | API | `apps/web/src/lib/api.ts` | `listCodeSessionEvents` 支持 kind/runId/providerItemId 过滤 |
     | 测试 | `apps/web/tests/codeWorkLog.test.tsx`、`codeThinkingRow.test.tsx`、`reasoningDetail.test.tsx` | 计数、顺序、折叠、失败、旧消息、加载失败 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `WorkLogItem` | `kind` | `'reasoning' \| 'command' \| 'file' \| 'search' \| 'mcp' \| 'other' \| 'error'` | 由 event + tool 推断 | `6.3` |
     | `WorkLogItem` | `label` | `string` | 人话摘要；不显示原始 `[tool_call]` | `6.3` |
     | `WorkLogItem` | `status` | `'running' \| 'completed' \| 'failed' \| 'cancelled'` | 失败红标；缺失按 completed | `6.3` |
     | `WorkLogItem` | `eventIds` | `string[]` | ≤20；用于展开 | `6.3` |
     | `WorkLogItem` | `detail/commandText/diffText/targetPath` | `string?` | 摘要 ≤8KB；完整内容按需加载 | `6.3` |
     | 摘要文案 | `duration` | `string?` | 无过程事件时显示「本轮执行」而非「未记录」 | `5` |
     | 摘要文案 | `commands/files/other` | `number` | 0 项省略；旧消息无法识别不伪造 | `5` |
     | `CodeThinkingRow` | `preview` | `string?` | 首句/加粗标题，最多 4 行 | `6.3` |
     | `CodeThinkingRow` | `count` | `number` | 合并后的 reasoning 条数；不是 delta 数 | `5` |
     | `ReasoningDetail` | `loading/error/truncated` | `boolean` | 加载失败给重试；超 256KB 截断标注 | `6.2.1` |

5. **改动边界与禁区**：
   - 预计新增/修改：`codeWorkLog.ts`、`CodeWorkLog.tsx`、`CodeThinkingRow.tsx`、`ReasoningDetail.tsx`、`CodeThread.tsx`、`api.ts`、`theme.css`、3 个测试；约 10～12 个文件。旧 `CodeTurnSummary` / `CodeMessageProcess` 保留到 M6 再决定删除，避免同片误删测试。
   - 本片禁区：不改 Markdown 组件内部；不改布局全宽（M4）；不改审批卡/提问卡/计划面板；不把思考拼进正文；不伪造计数。
6. **验收断言与测试接缝**：
   - 观察接缝：组件 DOM、摘要文案、展开请求参数、事件加载结果。
   - **前提**一轮 26 条命令、5 个文件、3 个其他工具、2 条失败，**操作**渲染，**预期**摘要含时长/命令/文件/其他操作，失败数量红标；展开按发生顺序显示行式明细；结果卡只在展开时出现。
   - **前提**一条回复已结束、另一条正在执行，**操作**查看两条助手消息，**预期**每条回复的过程区都在自己的消息内、正文之前；执行中到结束顺序不跳变；刷新/切会话不串位。
   - **前提**80 个 thought delta 合并为 1 条 `eventCount=80`，**操作**渲染，**预期**只显示一行「已思考（×80）」；点开按 eventIds/first-last 读取全文，按原顺序显示，不插空行；加载失败显示重试。
   - **前提**流式 thought 有首句，正文尚未开始，**操作**渲染，**预期**显示一行预览 +「正在思考」；正文开始流式后预览隐藏；结束后折成「已思考（×N）」。
   - **前提**旧消息 40 个 thought 碎块、旧工具无元数据，**操作**渲染，**预期**合并为 1 条；工具降级为文本行并标「旧记录」；不伪造命令/文件计数。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeWorkLog.test.tsx apps/web/tests/codeThinkingRow.test.tsx apps/web/tests/reasoningDetail.test.tsx` → 0 失败。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 退出码 0。
   - `[人工]` `[待核实]` 真实 Codex/Cursor 各一轮 80+ thought、含命令/文件/失败，按原型点检 → 无卡片套卡片、无原始行、展开正常。
   - 收尾：贴输出，回写账本，本地提交。

### M4 Code 布局、hover 元信息与跟随滚动

1. **交付结果（人话）**：Code 助手正文变成全宽文档，不再有灰色气泡和每条都出现的作者名；过程区与正文同属一条回复，不再作为正文外独立卡片；鼠标移上去才出现复制和时间；流式时默认跟着底部，往上翻不会被拽回去，并出现「回到底部」；手机 390px 不横向溢出。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：M3。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 1、6、9、11 条；D-44、D-49；黄金样例 10、14
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 3 章页面表、第 6.3 节、第 7 章
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（Code 全宽、hover 元信息、回到底部、390px）
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/ChatThread.tsx`（滚动参考）、`apps/web/src/hooks/useIsCompactViewport.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 组件 | `apps/web/src/components/message/MessageMeta.tsx`（新增） | 复制/时间；hover 显示，触屏常显 |
     | Hook | `apps/web/src/hooks/useStreamFollow.ts`（新增） | 跟随底部、上滚释放、`showPill`、`scrollToBottom` |
     | 接线 | `apps/web/src/components/CodeThread.tsx` | 助手全宽无气泡、隐藏作者名；工作日志/思考/正文顺序；滚动容器 ref |
     | 样式 | `apps/web/src/styles/theme.css` | 全宽消息、hover 元信息、回到底部胶囊、390px 断点 |
     | 测试 | `apps/web/tests/useStreamFollow.test.ts`、`CodeThread.layout.test.tsx`（新增） | 跟随/释放/重置、全宽/无气泡、390px 类名 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `useStreamFollow` | `showPill` | `boolean` | 距底 >80px 且用户已上滚 | `6.3` |
     | `useStreamFollow` | `follow` | `boolean` | 默认 true；上滚释放；发送/点胶囊恢复 | `6.3` |
     | `useStreamFollow` | `scrollToBottom()` | `action` | 平滑滚动；尊重 reduced-motion | `6.3` |
     | `MessageMeta` | `copied` | `boolean` | 复制成功 1.2s 后复位 | `6.3` |
     | `MessageMeta` | `timestamp` | `string?` | hover 显示；触屏常显 | `6.3` |
     | Code 助手消息 | `bubble` | `false` | 无气泡、无可见作者名 | `3` |
     | Code 用户消息 | `bubble` | `true` | 右侧气泡不变 | `3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`MessageMeta.tsx`、`useStreamFollow.ts`、`CodeThread.tsx`、`theme.css`、2 个测试；约 6～8 个文件。
   - 本片禁区：不改 Chat（M5）；不改工作日志/思考内部（M3）；不改输入条、审批卡、计划面板；不强制滚动；不在切换会话时串位。
   - 归属口径：按 D-44 隐藏常显作者名；后续优化清单的「位于 OpenCode 下方」在实现上等价于「助手消息内部、正文之前」，不要求保留作者名。
6. **验收断言与测试接缝**：
   - 观察接缝：DOM 类名/样式、滚动容器 `scrollTop/scrollHeight`、`showPill` 状态、390px 媒体查询。
   - **前提** Code 一轮 30 条消息、正在流式，**操作**用户在底部，**预期**自动跟随；用户上滚 100px，**预期**不再跟随且出现「回到底部」；点胶囊，**预期**回到底部并恢复跟随。
   - **前提**一条已完成回复，**操作**在对话结束与执行中之间切换、再打开另一条会话，**预期**过程区始终在助手消息内、正文之前，不跳到正文下方；连续两条回复各自归属，刷新/切会话不串位。
   - **前提**切换会话/刷新，**操作**打开另一会话，**预期**滚动位置与跟随状态重置，不串位。
   - **前提** 390px 视口，**操作**查看 Code 消息区，**预期**无页面横向溢出；代码块/表格自身可横向滚动；hover 元信息常显。
   - **前提** Code 助手消息，**操作**查看 DOM，**预期**无助手气泡、无可见作者名；用户消息仍是气泡。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/useStreamFollow.test.ts apps/web/tests/CodeThread.layout.test.tsx` → 0 失败。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint && npm run build` → 退出码 0。
   - `[人工]` `[待核实]` 1280/1440/1920 + 390px、浅色/深色、真实 Code 流式 → 与原型一致。
   - 收尾：贴输出，回写账本，本地提交。

### M5 Chat 助手全宽 Markdown 与流式

1. **交付结果（人话）**：Chat 里助手回复不再是一个灰色气泡，而是全宽文档，头像和名字还在；用户消息仍是右侧气泡；表格、代码块、列表正常；群聊里两个助手先后回复也分得清；手机 390px 不横向溢出。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：M2、M4（复用 `MessageMarkdown` / `useStreamFollow`）。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 1、2、7、9、11 条；D-45；黄金样例 11、15
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 2 章 Chat 流式、第 3 章 Chat 页面、第 6.2.5、6.3 节
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（Chat 单聊/群聊、390px）
   - 代码参考：`apps/web/src/components/ChatThread.tsx`、`apps/web/src/components/BotAvatar.tsx`、`apps/web/src/App.tsx`（`chat.delta` 处理）
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 组件 | `apps/web/src/components/message/ChatMessageRow.tsx`（新增） | 助手全宽、头像+名字、Markdown；用户气泡 |
     | 接线 | `apps/web/src/components/ChatThread.tsx` | 单聊/群聊消息行；流式正文；滚动容器 ref |
     | 接线 | `apps/web/src/App.tsx` | `chat.delta` 流式文本按块渲染；不清空历史 |
     | 复用 | `MessageMarkdown`、`useStreamFollow` | 与 Code 共用 |
     | 测试 | `apps/web/tests/ChatThread.fullwidth.test.tsx`、`ChatThread.group.test.tsx`（新增） | 全宽/头像名字/用户气泡/群聊/390px |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ChatMessageRow` | `senderType` | `'owner' \| 'bot' \| 'system'` | owner 气泡；bot 全宽；system 保持现状 | `6.3` |
     | `ChatMessageRow` | `botName/avatarColor` | `string?` | 助手全宽时显示头像+名字；家人端一致 | `6.3` |
     | `ChatMessageRow` | `content` | `string` | Markdown；图片/附件保持现有渲染 | `6.3` |
     | `ChatThread` | `streamingText` | `string` | 按块渲染；首包等待显示「正在思考」 | `6.3` |
     | `useStreamFollow` | `showPill/follow` | `boolean` | 与 Code 同一规则 | `6.3` |
     | `chat.delta` | `streamId/offset` | `string?/number?` | Q-11 可选；未传走旧追加 | `6.2.5` |

5. **改动边界与禁区**：
   - 预计新增/修改：`ChatMessageRow.tsx`、`ChatThread.tsx`、`App.tsx`、`theme.css`、2 个测试；约 6～8 个文件。
   - 本片禁区：不改群聊编排/记忆提示/协作进度；不改 Chat 输入条；不引入思考过程；不改 Code；不把 Chat 助手改成纯无头像（D-45 保留头像名字）。
6. **验收断言与测试接缝**：
   - 观察接缝：ChatThread DOM、流式文本、群聊顺序、390px 媒体查询。
   - **前提**单聊一条含标题/列表/表格/代码块的助手回复，**操作**渲染并流式追加，**预期**助手全宽、头像+名字在正文上方；用户消息仍是右侧气泡；表格/代码块可横向滚动；不闪、不重复。
   - **前提**家庭群两个开放助手先后回复，**操作**模式 C 发起讨论，**预期**两条回复都有头像+名字，顺序正确，身份不混；用户消息仍气泡；记忆/模式提示不回归。
   - **前提** 390px 视口与深色模式，**操作**查看 Chat，**预期**无横向溢出；对比度正常；流式时上滚释放。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/ChatThread.fullwidth.test.tsx apps/web/tests/ChatThread.group.test.tsx` → 0 失败。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint && npm run build` → 退出码 0。
   - `[人工]` `[待核实]` 真实家庭群两助手 + 单聊 + 390px + 深色 → 与原型一致；群聊协作/记忆轻提示不回归。
   - 收尾：贴输出，回写账本，本地提交。

### M6 性能、回归与交付

> **验收结果（2026-12-10）**：用户确认整体通过。明确反馈 Code 流式/上滚、Chat 群聊 Markdown、Code Markdown + 工作日志截图；100+ 轮压测、390px/深色、旧会话、Cursor fallback 未单独留存截图，按用户整体确认计入。

1. **交付结果（人话）**：100+ 轮的 Code/Chat 会话滚动、流式、展开工作日志/思考都不卡；手机、深色、断线、旧消息全部回归；全套测试通过，交付说明写清怎么验收与回滚。
2. **范围与依赖**：仓库/目录 `apps/web` + `.docs`｜新建数据结构/表：无｜前置依赖：M1～M5。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.13 第 11 条、黄金样例 8/10/11/13/14/15/16
   - 方案设计：`.docs/NBot/02-NBot-消息体验对齐T3-方案设计.md` → 第 7 章可靠性/测试接缝、自检表
   - 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`ChatThread.tsx`、`App.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 性能 | `apps/web/src/components/message/MessageRow.tsx`（如需要） | 消息行 memo；避免流式重渲染整棵历史 |
     | 流式 | `apps/web/src/App.tsx` | `requestAnimationFrame` 合帧更新；不改变最终文本 |
     | 可选 | `apps/server` + `apps/web` | `chat.delta` 可选 `streamId/offset`（Q-11）；不做则明确记录 |
     | 文档 | `.docs/NBot/04-NBot-消息体验对齐T3-交付说明.md`（新增） | 验收步骤、限制、回滚 |
     | 清单 | `.docs/NBot/参考材料/后续优化清单.md` | P1-4 标「已处理」并附证据 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | 流式合帧 | `pendingDelta` | `string` | 每帧最多刷新一次；最终文本不丢 | `7` |
     | 消息行 memo | `props` | `message / events` | 历史消息引用不变则不重渲染 | `7` |
     | 压测 | `turns` | `number` | ≥100 轮；滚动/流式/展开 | `7` |
     | 可选 `chat.delta` | `streamId/offset` | `string?/number?` | Q-11；未做则记录「未启用」 | `6.2.5` |

5. **改动边界与禁区**：
   - 预计新增/修改：`MessageRow.tsx`（如需要）、`App.tsx`、Code/Chat 消息行、测试、交付说明、清单；约 6～10 个文件。
   - 本片禁区：不新增业务功能；不改审批/权限/记忆/群聊语义；不为了让测试过而放宽断言；不强行引入虚拟列表（只在压测不达标且用户批准后另开切片）。
6. **验收断言与测试接缝**：
   - 观察接缝：100+ 轮页面滚动/流式/展开、`npm test` 全量、构建产物、交付说明。
   - **前提** 100+ 轮 Code 与 Chat 会话，**操作**滚动到顶/底、发送新消息、展开工作日志与思考、手机 390px，**预期**无长时间卡顿、无控制台错误、无横向溢出；流式不重复、不丢段。
   - **前提**断网 10 秒恢复、旧消息 40 个 thought、Cursor 无正文、注入内容回传，**操作**按黄金样例 8/11/13/14/16 回归，**预期**离线拦截、注入不回显、Cursor 明确提示、旧消息合并、断线不重复。
   - **前提**全套命令，**操作** `npm test` / `npm run build`，**预期**全部通过；交付说明写明人工未验项。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm test` → 全量通过；记录总数。
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint && npm run build` → 退出码 0。
   - `[自动]` `[待核实]` 定向测试：`npx vitest run apps/web/tests/messageMarkdown.test.tsx apps/web/tests/codeWorkLog.test.tsx apps/web/tests/useStreamFollow.test.ts` → 0 失败。
   - `[人工]` `[待核实]` 1280/1440/1920/390px、浅色/深色、真实 Codex/Cursor/Chat 群聊 → 与原型一致；记录未验项。
   - 收尾：更新 `04` 交付说明与清单；贴新鲜输出；回写账本；本地提交。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| — | — | — | — | — |
