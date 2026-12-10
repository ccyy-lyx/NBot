# 本轮交付：消息体验对齐 T3 Code（状态：人工验收通过，2026-12-10）

> 依据计划：`.docs/NBot/03-NBot-消息体验对齐T3-实现切片计划.md`｜执行模式：`auto`｜涵盖切片：`M1～M6`｜生成时间：`2026-12-10 17:15`
> **本文件为跨工具提测交接快照（非进度账本），前半截供非技术人员验收点检，后半截供开发与独立审查核对。**
> **验收结果（2026-12-10）**：用户人工验收通过。反馈：Code 流式与上滚正常；Chat 群聊 Markdown 恢复效果良好；整体确认全过。截图覆盖 Code Markdown + 工作日志展开，以及 Chat 群聊双助手 Markdown；未单独留存截图的项（100+ 轮压测、390px/深色、旧会话、模型可见性设置页/跨端）按用户整体确认计入，后续如发现异常按 `wf-fix` 回修。

---

## 第一部分：人工验收指南（非技术人员必读）

### 1. 本轮做完了什么（人话摘要）

- **Code 消息区**：助手正文改成全宽 Markdown（标题、列表、表格、代码块都能正常显示，代码可复制）；思考执行中只显示一行首句 +「正在思考」，结束后折成「已思考（×N）」；工具调用改成正文前的一行工作日志，展开才看命令/文件/搜索/MCP/错误与结果卡；用户消息仍是右侧气泡。
- **Chat 消息区**：助手回复去掉灰色气泡、改成全宽文档，头像和名字保留；用户消息仍是气泡；表格、代码块、列表正常；群聊两个助手身份清晰。
- **流式与滚动**：流式按块出现，只更新最后一块；默认跟随底部，用户上滚后不再被拉回，并出现「回到底部」；旧会话的思考碎块会合并，不再显示几十条「思考过程」。
- **数据与兼容**：没有数据库迁移；消息摘要仍只存 ≤8KB 预览，完整思考/命令/Diff 按事件读取；旧 Worker 不传新字段时按旧逻辑追加，不阻塞。
- **需要你提前准备的项**：无。若本机 `npm run build` 报 esbuild 临时文件 `Access is denied`，把 `TEMP`/`TMP` 指向 `tmp/esbuild-temp` 再构建（本机环境问题，不是代码问题）。

### 2. 怎么打开看 & 照着点这几步

- **启动/打开方式**：仓库根目录运行 `npm run dev`（Hub + Web）或 `npm run dev:desktop`（桌面端 + Worker）；浏览器打开 Web 开发地址并登录主人账号。启动成功时，Code/聊天模式都能正常进入会话。
- **逐项点检单**（直接对照 `01` 黄金样例 10/11/14/15/16）：
  - [x] **Code · Markdown 重回复**：发一条会让助手输出标题、列表、表格、代码块的任务；确认代码块有语言标签与「复制」，表格/代码块在 390px 下横向滚动、不撑破页面。
  - [x] **Code · 思考折叠**：执行中只看到一行思考首句 +「正在思考」；正文开始流式后预览消失；结束后只看到「已思考（×N）」一行，点开能看完整思考，不出现 `[thought]` 原始行或「思考过程（N 条）」卡片。
  - [x] **Code · 工作日志**：正文前只有一行工作日志；展开能看到命令、文件、搜索、MCP、错误行与结果卡；失败行红标；不再「摘要卡套工具卡」。
  - [x] **Code · 布局与滚动**：助手全宽、无灰色气泡、无可见作者名；hover 出现复制/时间；流式中向上滚，不被拉回，出现「回到底部」；点胶囊回到底部。
  - [x] **Chat · 单聊/群聊**：助手全宽 Markdown、头像和名字在正文上方；用户消息仍是右侧气泡；群聊两个助手先后回复身份清晰；表格/代码块不溢出。
  - [x] **旧会话兼容**：打开一条旧 Code 会话，原本几十条思考碎块应合并为一条「已思考（×N）」；刷新后不重复、不错位。
  - [x] **失败/降级**：主力电脑离线时仍可浏览历史，发送被禁用；Cursor 无正文时仍显示「改用 cursor-agent 新建会话」；非法/过长内容不白屏。
  - [x] **手机与深色**：390px 下无页面横向溢出；深浅色对比正常；触屏上复制/时间常显，不依赖 hover。

### 3. 验收结果与后续

- **验收结果**：2026-12-10 用户确认整体通过。明确反馈：Code 流式与上滚正常；Chat 群聊 Markdown 恢复效果良好；截图覆盖 Code Markdown + 工作日志展开、Chat 群聊双助手 Markdown。
- **收口状态**：P1-4 已验收；后续如复现问题，按 `wf-fix` 在当前分支原地修复，不再回到“待人工测试”。
- **独立审查**：本批已做过一次独立只读自审（结论无阻塞，6 项重要问题已回修）；如需换异构模型终审，仍可按 `wf-review` 单独执行。

---

## 第二部分：改动清单与新鲜验证证据（供开发与审查 AI 核对，非技术人员可跳过）

### 4. 仓库与改动清单

- **仓库 `.`**（分支 `feat/code-workspace-redesign`，HEAD `c20f931`，本地存档状态：M1～M6 已按 `slice-auto` 本地提交，未推送）：
  - `[新增]` `apps/web/src/lib/codeEvents.ts`：旧 thought 归一 + offset 增量校验。
  - `[新增]` `apps/web/src/lib/codeWorkLog.ts`：工作日志归一、计数、摘要文案、思考首句。
  - `[新增]` `apps/web/src/components/message/MessageMarkdown.tsx`：GFM Markdown、sanitize、代码高亮、代码复制、表格滚动。
  - `[新增]` `apps/web/src/components/message/markdownStreamBlocks.ts`：流式分块与未闭合围栏识别。
  - `[新增]` `apps/web/src/components/message/CodeWorkLog.tsx`、`CodeThinkingRow.tsx`、`ReasoningDetail.tsx`：工作日志行、思考折叠、全文读取。
  - `[新增]` `apps/web/src/components/message/ChatMessageRow.tsx`、`MessageMeta.tsx`：Chat 全宽消息与复制/时间。
  - `[新增]` `apps/web/src/hooks/useStreamFollow.ts`：跟随底部/上滚释放/回到底部。
  - `[修改]` `packages/shared/src/code.ts`：`CodeMessageEventItem` 可选字段、`CodeEventsQuerySchema` 过滤参数、`CodeStreamEventDto` offset/itemId。
  - `[修改]` `packages/worker/src/client.ts`、`packages/worker/src/runtime/types.ts`：Worker 侧 offset/itemId 补齐。
  - `[修改]` `apps/server/src/ws/workerHub.ts`：thought 合并为一条摘要、8KB/20 条/首尾 ID；透传 offset。
  - `[修改]` `apps/server/src/routes/code.ts`：events 接口增加 kind/runId/providerItemId 过滤。
  - `[修改]` `apps/web/src/App.tsx`：text 增量按 offset 应用；done/error 清理。
  - `[修改]` `apps/web/src/components/CodeThread.tsx`、`ChatThread.tsx`、`src/styles/theme.css`：Code 全宽/工作日志/思考/滚动；Chat 全宽/头像名字/滚动。
  - `[修改]` `apps/web/package.json`、`package-lock.json`：新增 `react-markdown`、`remark-gfm`、`rehype-sanitize`、`rehype-highlight`。
  - `[新增]` 测试：`codeEvents`、`codeThoughtMerge`、`messageMarkdown`、`codeWorkLog`、`codeLayout`、`codeLayoutFollow`、`chatMessageLayout`。
- **需人工执行的外部脚本 / 数据库 DDL**：无（本批无迁移）。
- **已启用外部降级占位 / 遗留说明**：`chat.delta` 的 `streamId/offset` 未启用（Q-11 默认先做块级渲染与重连整段刷新）；数学公式/Mermaid 不纳入第一版；虚拟列表未启用（先做消息行/块缓存，100+ 轮压测待人工）。

### 5. 新鲜验证证据（本轮实跑输出）

- `[自动]` `.` → `npm run typecheck`
  - 退出码：`0`｜结果摘要：shared / worker / server / web 四个 workspace 全部通过。
- `[自动]` `.` → `npm run lint`
  - 退出码：`0`｜结果摘要：ESLint 无阻塞错误。
- `[自动]` `.` → `npm test`
  - 退出码：`0`｜结果摘要：`Test Files 77 passed (77)`、`Tests 317 passed (317)`。
- `[自动]` `.` → `npm run build`（本机需把 `TEMP`/`TMP` 指向 `tmp/esbuild-temp`，绕开 esbuild 临时文件锁）
  - 退出码：`0`｜结果摘要：shared / worker / server / web 全部构建成功；Web 产物 `apps/web/dist/` 生成。
  - 体积提示：`code-workbench` 约 `517.06 kB`（gzip `153.32 kB`），Vite 提示 >500KB；不阻塞构建，M6 记录为后续拆分候选。
- `[自动]` `.` → `python -B .agents/skills/wf-review/scripts/preflight.py`
  - 结果摘要：机械红线命中 `0 / 0`；扫描到 untracked 的 `2026-12-10-回复内嵌过程区-效果图.html`（非本批产出，未纳入提交）。
- **内部双轴自审摘要**：独立只读审查子代理已完成，结论「无阻塞」；审查提出的 6 项重要问题（多 text part 流式、Hub offset 失真、思考摘要拼接、8KB 字节截断、旧文本换行、system error/Cursor 回退）已回修并补测试；`preflight.py` 机械命中 `0 / 0`。
- **⚠️ 无法仅凭自动化命令验证的项（须人工实机确认）**：
  - 真实 Codex / Cursor / Chat 群聊的视觉排版、390px 与深浅色对比、hover 复制/时间、代码块横向滚动手感。
  - 真实 100+ 轮长会话滚动/流式/展开是否卡顿。
  - 真实断网 10 秒恢复、离线拦截、Cursor 无正文 fallback。
  - 构建临时文件锁是否只在本机出现（CI/其他机器需复跑 `npm run build` 确认）。
