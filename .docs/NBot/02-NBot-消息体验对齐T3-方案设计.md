# NBot 消息体验对齐 T3 Code 方案设计

> 本文档为阶段 2（`wf-design`）产物，依据唯一需求事实源：`.docs/NBot/01-NBot-需求说明.md` §3.13 与 D-43～D-51、Q-11～Q-12。
> **阅读说明**：前半截（第 1~4 章）全部用大白话写给人确认；后半截（第 5~7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**
> 交互原型：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`（零依赖单文件，双击浏览器打开；顶部可切「正常 / 空态 / 报错」、Code / Chat、桌面 / 手机 390px、浅色 / 深色、执行中演示）。
> 视觉基线：原型已由用户于 2026-12-10 确认，作为 `wf-plan` / `wf-execute` / `wf-review` 的对照件。

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：Code 的每一轮继续把原始事件完整存下来，但界面不再把思考碎块、工具卡片堆在正文里。用户消息仍是右侧气泡；助手正文变成全宽 Markdown 文档；思考与工具收成正文上方的一行「工作日志」，执行中只露一行思考首句，结束后折成「已思考（×N）」，点开才看全文。Chat 只去掉助手灰色气泡、改成全宽文档，保留头像和名字，用户消息仍是气泡。
- **与既有系统的关系**：复用现有 `code_messages`、`code_session_events`、WS `code.stream` 与 Chat 的 `chat.delta` 链路；不新建表、不新增部署单元、不改审批/权限/记忆/群聊编排；只扩展可选字段与前端展示层。
- **本期范围与非目标**：完整业务范围见 `01` §3.13（13 条规则）；明确不做见 §3.13 第 13 条（不抄 T3 的 MCP App、citation、per-message fork/reply、artifact、朗读、模型选择器、worktree/subagent UI；不做完整 turn-item 表迁移；不做会话搜索；虚拟列表按性能切片再评估）。

### 2. 技术路线与选型决定

> 技术栈与架构沿用 `.agents/rules/项目基线.md`（TypeScript + React 19 + Vite 6 + Tailwind v4 + PostgreSQL 16），无新增独立部署单元、无数据库迁移。

| 决策主题 | 候选方案对比（打开方式 / 成本 / 局限 / 退出成本） | 最终选定与理由 |
| --- | --- | --- |
| 正文 Markdown 渲染 | **A（推荐）**：`react-markdown` + `remark-gfm` + `rehype-sanitize` + `rehype-highlight`；React 19 直接用，GFM 表格/代码高亮/链接/列表开箱即用，无 `dangerouslySetInnerHTML`；体积约 50–70KB gzip。B：`marked` + `DOMPurify` + `highlight.js`，更小更快，但 React 接线、复制按钮与 sanitize 要自己维护。C：自研最小渲染器，零依赖但边界多、维护成本最高。 | 选 **A**（D-51，用户明确选定）。安全边界清楚、维护成本低；全部收在 `MessageMarkdown` 组件后面，以后换库只改一处。数学公式与 Mermaid 不纳入第一版。 |
| 流式协议 | **A（推荐）**：保留现有 `code.stream` / `chat.delta`，增加可选 `itemId` / `offset` / `runId`；前端按 offset 校验，不匹配就 resync。B：只做前端分块渲染，不补 offset；改动最小，但丢包/乱序只能等 done 后整段重拉。C：新建完整 turn-item 表并迁移；最接近 T3，但本批成本过高。 | 选 **A**。旧 Worker 不传新字段时按现状追加，不阻塞；新 Worker 传 offset 后具备幂等与断线恢复能力。 |
| 思考碎块归一 | **A（推荐）**：Hub 在写入 `code_messages.events_json` 时，把同一 `runId + providerItemId` 的相邻 thought delta 合并为一条 reasoning 摘要（预览 ≤8KB，保留 `eventIds` / `eventCount`）；全文仍按事件表读取。B：只在前端合并；不改 Hub，但历史消息和首屏仍会拿到大量碎块。C：新建 reasoning 表；最干净但需要迁移。 | 选 **A**。不改表结构，符合项目基线第 10 条「events_json 只存摘要、全文按事件读取」；旧消息由前端兜底合并。 |
| Chat 流式 | **A（推荐）**：先做块级 Markdown 渲染与重连后整段刷新；`chat.delta` 顺带增加可选 `streamId` / `offset`，低风险提升幂等。B：本批完整补 offset 与逐条重放。C：Chat 不动。 | 选 **A**（Q-11 默认推进）。Chat 目前没有 reasoning 事件，重点是可读性与不闪；offset 作为可选增强，不阻塞 Code。 |
| 消息布局 | **A（推荐）**：Code 完全按 T3；Chat 助手全宽、保留头像名字；用户消息仍是右侧气泡。B：两端都保留气泡。C：只改过程区。 | 选 **A**（D-44 / D-45，用户确认原型）。 |

**新增依赖（仅前端）**：`react-markdown`、`remark-gfm`、`rehype-sanitize`、`rehype-highlight`；代码高亮样式使用 `highlight.js` 自带主题并在 NBot 主题变量下覆盖。构建后需记录 gzip 体积变化，超过预算时再评估按需加载。

### 3. 界面原型 / 使用效果演示

- **可交互三态原型**：`.docs/NBot/原型/2026-12-10-消息体验对齐T3-效果图.html`
- **已确认的视觉基线**：Code 助手全宽无气泡、工作日志在正文前；Chat 助手全宽保留头像与名字；思考执行中一行预览、结束后折叠；代码块带语言标签与复制；表格/代码块手机端横向滚动；用户上滚释放跟随并出现「回到底部」。

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| Code 会话消息区 | 用户气泡；一行工作日志（时长、命令数、文件数、其他操作）；一行「已思考（×N）」；过程区与正文同属一条回复，执行中到结束顺序一致；助手 Markdown 正文；hover 出复制/时间；点工作日志/思考展开明细；代码块复制 | 正常：见黄金样例 10；空态：只显示「这里还没有消息」与输入区；报错：离线横幅 + 可执行原因，不显示英文堆栈 | 摘要保留四项计数；旧消息无法识别时显示「未记录」；hover 才显示复制/时间 |
| Code 执行中 | 一行思考首句预览 +「正在思考」；正文开始流式后预览隐藏；当前动作行；「回到底部」按需出现 | 正常：一行预览不铺屏；断线：显示「正在同步」，不重复已出现段落；无正文：只更新状态条，不生成「本轮完成」气泡 | 思考首句取第一句/加粗标题；正文开始后隐藏预览 |
| Code 工作日志展开 | 命令、文件、搜索、MCP、错误按发生顺序列成行；失败红标；结果卡只在展开时出现 | 正常：行式明细，不再「摘要卡套工具卡」；旧消息：降级为文本行并标「旧记录」；失败：给原因与结果卡入口 | 旧消息相邻 thought 合并为一条；不伪造命令/文件计数 |
| Code 思考展开 | 「已思考（×N）」点开后显示完整思考，内部滚动、贴底跟随；超长时分段加载 | 正常：完整思考按原顺序；超长：先显示预览并可继续加载；加载失败：给「重试」 | 全文按事件读取；单条预览 ≤8KB |
| Chat 会话消息区 | 用户气泡；助手全宽 Markdown，头像 + 名字在正文上方；代码块/表格/链接；hover 出复制/时间 | 正常：见黄金样例 11；空态：引导文案；报错：语音/网络失败给人话提示 | Chat 助手全宽、保留头像名字；不引入思考过程 |
| 手机 390px | 单列消息；代码块/表格横向滚动；工作日志摘要截断；「回到底部」不挡输入区 | 正常：不横向溢出；空态：输入区可用；报错：离线/失败提示可读 | 手机端元信息常显，不依赖 hover |

> 2026-12-10 用户确认：思考与工作日志不脱离回复；执行中到结束位置一致。本条合并自《后续优化清单》「Code 回复内嵌思考过程与执行摘要」，不单独立项，随 M3/M4 验收。

**核心业务流程图：**

```mermaid
flowchart LR
    U["用户发送任务"] --> W["Worker 产生 text / thought / tool / diff 事件"]
    W --> H["Hub 缓冲事件"]
    H --> DB["code_session_events：逐条存原始 delta"]
    H --> M["code_messages.events_json：思考合并为一条预览"]
    H --> WS["WS code.stream：带 itemId / offset / runId"]
    WS --> F["前端按 itemId + offset 应用"]
    F --> MD["MessageMarkdown：按空行分块，只重渲染最后一块"]
    F --> WL["CodeWorkLog / CodeThinkingRow：默认折叠"]
    F --> SC["跟随滚动 / 回到底部"]
    F -->|"展开已思考"| API["GET /code/sessions/:id/events?kind=thought&runId=..."]
    API --> DB
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - 旧 Worker 不传 `itemId/offset`：前端按原顺序追加；`done` 后整段刷新，不重复。
  - 旧消息的 thought 是碎块：前端按 `providerItemId` 合并；缺失时只合并相邻 thought；无法识别的工具事件降级为文本行并标「旧记录」。
  - 思考全文可能很长：消息摘要只存 ≤8KB 预览，展开时优先按 `eventIds`（≤20）或 `firstEventId` / `lastEventId` 读取；缺失时按 `runId + providerItemId` 读取事件表；读取上限 256KB，超出标注「已截断」。
  - 外部链接/图片：默认不允许原始 HTML；链接只允许 `http/https`，外链新窗口打开并带 `noopener noreferrer`；图片只允许 `https` 与 NBot 附件地址。
  - Chat 断线：先显示「正在同步」，恢复后重拉整段；不保证逐字无缝，但不重复、不丢最终正文。
  - 超长会话：第一版做消息行 memo 与块级缓存；100+ 轮压测不达标再开虚拟列表切片。
- **待确认事项总表（继承并对齐 `01` 第 5 节）**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-11 | `获批按默认推进` | Chat 流式是否也引入条目/偏移与断线补发协议 | Chat 先做块级渲染与重连后整段刷新；`chat.delta` 顺带增加可选 `streamId/offset`，不阻塞 Code | 只改 `apps/server` Chat 流与 `ChatThread` 的流式应用逻辑 |
| Q-12 | `获批按默认推进` | 旧消息思考事件的合并粒度 | 优先按 `providerItemId` 合并；缺失时合并相邻 thought；保留 `eventIds` 供展开 | 只改前端 `normalizeLegacyEvents` 与 Hub 合并函数 |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。重点红线：第 10 条「`events_json` 只存摘要（单项 ≤8KB），全文按事件读取」；第 11 条「关键落库路径必须有集成测试」。

### 5. 核心指标计算口径总表

> 本批不新增统计报表；工作日志沿用 `02-NBot-Code会话体验-方案设计.md` §5 的 M-01～M-05 口径（工作时长、命令数、文件数、其他工具数、失败数），只改变呈现顺序与样式，不重算公式。新增两条展示口径：

| 指标编号与名称 | 展示区块 | 数据源与筛选条件 | 精确计算公式 | 单位与精度 | 空态 / 异常规则 |
| --- | --- | --- | --- | --- | --- |
| M-06 思考条数 | 「已思考（×N）」 | 合并后的 reasoning 条目，不是 thought delta | 同一 `runId + providerItemId` 的相邻 thought 合并为 1 条；缺失 `providerItemId` 时只合并相邻 thought；事件被工具事件打断则新起一条 | 条 | 没有思考不显示该行；旧消息无法识别时按合并后的条数显示，不伪造 |
| M-07 思考全文长度 | 思考展开区 | `code_session_events` 中 `kind=thought` 的 `content` 拼接 | 按 `seq` 升序拼接；若后一条以已有全文为前缀则视为累计文本并替换，否则追加 | 字符 / KB | 超过 256KB 截断并标注「已截断」；读取失败显示重试，不显示空白成功 |

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**不新增表、不做 DDL 迁移。** `code_session_events` 继续逐条保存原始 delta（现有 `run_id` / `provider_item_id` 已够用）；`code_messages.events_json` 保存展示摘要。需要扩展的是共享 DTO 与 WS payload 的**可选字段**，旧数据/旧 Worker 缺省即按旧逻辑降级。

**共享 DTO（`packages/shared/src/code.ts`）：**

| 字段 | 类型 | 必填 | 业务含义 | 兼容规则 |
| --- | --- | --- | --- | --- |
| `CodeMessageEventItem.runId` | `string?` | 否 | 事件所属轮次 | 旧消息缺失；前端按消息内相邻顺序处理 |
| `CodeMessageEventItem.itemType` | `'reasoning' \| 'text' \| 'tool' \| 'diff' \| 'error'?` | 否 | 归一后的条目类型 | 缺失时按 `kind` + `tool` 推断 |
| `CodeMessageEventItem.status` | `'running' \| 'completed' \| 'failed' \| 'cancelled'?` | 否 | 工具/思考状态 | 缺失按 `completed`，但不伪造耗时 |
| `CodeMessageEventItem.streaming` | `boolean?` | 否 | 是否仍在流式 | 仅实时事件使用 |
| `CodeMessageEventItem.offset` | `number?` | 否 | 文本已累计长度（UTF-16） | 缺失时按追加处理 |
| `CodeMessageEventItem.eventIds` | `string[]?` | 否 | 合并后的原始事件 ID（最多 20 条） | 用于展开时按 ID 读取；超过 20 条只保留前 20 条与首尾 ID |
| `CodeMessageEventItem.firstEventId` | `string?` | 否 | 合并组第一条原始事件 ID | 与 `lastEventId` 一起用于按 seq 范围读取全文 |
| `CodeMessageEventItem.lastEventId` | `string?` | 否 | 合并组最后一条原始事件 ID | 与 `firstEventId` 一起用于按 seq 范围读取全文 |
| `CodeMessageEventItem.eventCount` | `number?` | 否 | 合并前的 delta 条数 | 用于「×N」；缺失时按 1 条 |
| `CodeMessageEventItem.truncated` | `boolean?` | 否 | 摘要是否被截断 | 为 true 时展开按钮提示「加载完整思考」 |

**合并后的 reasoning 摘要示例（`events_json` 单项）：**

```json
{
  "kind": "thought",
  "itemType": "reasoning",
  "runId": "run-20261210-01",
  "providerItemId": "part-thought-1",
  "eventId": "oc-thought-first",
  "eventIds": ["oc-thought-first", "oc-thought-2", "oc-thought-3"],
  "firstEventId": "oc-thought-first",
  "lastEventId": "oc-thought-last",
  "eventCount": 12,
  "title": "Thought",
  "detail": "先复现两个失败用例，确认失败都落在 refresh token 过期后的重试分支……",
  "truncated": true,
  "timestamp": "2026-12-10T06:32:11.000Z"
}
```

> `detail` 最多 8KB（按 UTF-8 字节截断，与项目基线一致）；`eventIds` 最多保留 20 条；超过 20 条时保留 `firstEventId` / `lastEventId` / `eventCount`，全文仍不进 `events_json`。

**WS 契约扩展（全部可选）：**

```json
// code.stream
{
  "type": "code.stream",
  "payload": {
    "sessionId": "…",
    "eventId": "…",
    "kind": "text",
    "itemId": "part-text-1",
    "itemType": "text",
    "runId": "run-…",
    "offset": 120,
    "content": "……"
  }
}
```

```json
// chat.delta
{
  "type": "chat.delta",
  "payload": {
    "conversationId": "…",
    "streamId": "stream-…",
    "offset": 48,
    "delta": "……"
  }
}
```

- `offset` 是**已累计文本长度**，不是本次增量长度；前端用 `previousText.length === offset` 校验。
- 旧 Worker/旧 Hub 不传 `itemId/offset` 时，前端按现有字符串追加；不报错。
- `chat.delta` 的 `streamId/offset` 属于 Q-11 可选增强；未传时 Chat 仍按现有逻辑追加。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**：沿用 `/api/v1` 前缀、`guards.requireOwner`、`createSuccess` 统一返回；错误用 `AppError` + 人话 `userMessage`。本批只改读接口与 WS payload，不改发送/审批/权限语义。

##### 6.2.1 扩展现有事件补拉接口（不新增路径）

`GET /api/v1/code/sessions/:id/events`

- **权限**：仅主人；非主人 403；会话不存在 404；归档会话可读。
- **新增查询参数**（`CodeEventsQuerySchema`）：
  - `kind?: string`（如 `thought`；只允许白名单）；
  - `runId?: string`（≤128）；
  - `providerItemId?: string`（≤128）。
- **出参**：沿用 `CodeStreamReplayDto`（`items / lastSeq / hasMore`），每条含 `content`、`runId`、`providerItemId`、`seq`。
- **核心逻辑**：在现有 `WHERE code_session_id = $1 AND seq > $2` 后追加可选过滤；按 `seq ASC, limit` 返回；`eventId` 单条读取逻辑不变。
- **前端用法**：展开「已思考」时，优先按 `eventIds` 读取（≤20 条）；超过 20 条时用 `firstEventId` / `lastEventId` 对应的 seq 范围读取；两者都缺失时按 `kind=thought&runId=…&providerItemId=…&limit=500&afterSeq=…` 分页拼接。拼接用 M-07 的累计文本兼容规则。
- **异常**：超过 256KB 截断并返回 `truncated: true`；读取失败给「重试」，不显示空白成功。

##### 6.2.2 消息列表接口（不变）

`GET /api/v1/code/sessions/:id/messages` 保持现有出参；区别只在 Hub 写入时已把 thought 合并为一条摘要。旧消息原样返回，由前端 `normalizeLegacyEvents` 兜底。

##### 6.2.3 发送接口（不变）

`POST /api/v1/code/sessions/:id/messages` 入参/出参不变；流式仍走 WS。

##### 6.2.4 WS `code.stream`（扩展可选字段）

- 新增 `itemId`、`itemType`、`offset`、`runId`（均可选）。
- Worker 在每个 text delta 上带 `itemId`（provider 的 part/item ID）与累计 `offset`；thought 同理。
- Hub 原样透传并落 `code_session_events`；对 `text` 继续累计 `buf.text`，对 `thought` 做合并摘要（`eventIds` 最多 20 条，始终更新 `firstEventId`/`lastEventId`/`eventCount`）。
- 前端：`applyStreamTextPart` 按 `itemId` 分别维护文本与累计长度；同一 item 内 `offset` 不匹配才标记 `needsResync`，`done` 后重拉；无 offset 走旧追加。

##### 6.2.5 WS `chat.delta`（可选增强）

- 新增 `streamId`、`offset`（可选）；服务端在每次推 delta 时带累计长度。
- 前端：同 `code.stream` 的 offset 校验；未传时走旧逻辑。
- 若 Q-11 改成“本批不做”，只保留前端块级渲染，删除本小节字段即可，不影响其他切片。

#### 6.3 代码落点与模块边界

| 层 | 目录 / 文件 | 职责 | 禁止 |
| --- | --- | --- | --- |
| 共享契约 | `packages/shared/src/code.ts` | `CodeMessageEventItem` 可选字段、`CodeEventsQuerySchema` 过滤参数、WS payload 类型 | 不改审批/会话 DTO 语义 |
| Hub | `apps/server/src/ws/workerHub.ts` | thought 合并、text/thought offset 透传、`events_json` 摘要写入 | 不把全文塞进 `events_json`；不改终态正文规则 |
| Hub | `apps/server/src/routes/code.ts` | `events` 接口增加 `kind/runId/providerItemId` 过滤 | 不新增写接口；不改权限 |
| Worker | `packages/worker/src/client.ts`、各 runtime 的 `emitEvent` | 为 text/thought 带 `itemId`/`offset`/`runId` | 不改 provider 协议；旧 runtime 缺字段时允许 |
| Web | `apps/web/src/components/message/MessageMarkdown.tsx` | Markdown 渲染、分块、代码块、表格、sanitize | 不渲染原始 HTML；不放业务请求 |
| Web | `apps/web/src/components/message/markdownStreamBlocks.ts` | 按空行切块，保证块内 Markdown 完整 | 不处理 document-wide 语法时直接整段渲染 |
| Web | `apps/web/src/components/CodeWorkLog.tsx` | 工作日志摘要、展开明细、失败行、结果卡入口 | 不伪造计数；不把原始 `[thought]` 铺开 |
| Web | `apps/web/src/components/CodeThinkingRow.tsx` | 执行中一行预览、结束后「已思考（×N）」、展开全文 | 不把思考拼进正文；不按 delta 显示条数 |
| Web | `apps/web/src/components/ChatMessageRow.tsx` | Chat 助手全宽、头像名字、Markdown；用户气泡 | 不改群聊编排/记忆提示 |
| Web | `apps/web/src/hooks/useStreamFollow.ts` | 跟随底部、上滚释放、「回到底部」 | 不抢用户滚动；不在切换会话时串位 |
| Web | `apps/web/src/components/CodeThread.tsx`、`ChatThread.tsx` | 接线与布局；Code 工作日志在正文前；Chat 助手全宽 | 不改输入条、审批卡、计划面板语义 |

**Markdown 渲染管线（固定顺序）**：

1. `react-markdown` 解析；
2. `remark-gfm` 支持表格、任务列表、删除线；
3. `rehype-sanitize` 过滤原始 HTML 与危险协议（schema 允许 `code/span` 的 `className` 以保留高亮类）；
4. `rehype-highlight` 生成代码高亮；
5. NBot 的 `components` 覆盖 `pre/code/a/table/img`：代码块外层加语言标签与复制按钮；表格套横向滚动容器；外链加 `target="_blank" rel="noopener noreferrer"`；图片只允许 `https` 与 NBot 附件地址。

> 顺序不能颠倒：先 sanitize 再 highlight，否则高亮类会被过滤；如果后续发现 schema 需要放宽，必须补 XSS 测试（`javascript:`、`data:`、`onerror=`、原始 `<script>`）。

**流式分块规则**：按空行切块，代码围栏内不切；列表/缩进/引用等续行不切；遇到原始 HTML、脚注、数学等 document-wide 语法时返回 `null`，整段渲染。已完成块用 `memo` 缓存，流式只重渲染最后一块；未闭合代码围栏先按纯文本/预览显示，闭合后再按代码块渲染。

**前端复用约定**：`MessageMarkdown` 与 `useStreamFollow` 由 Code / Chat 共用；Code 专用 `CodeWorkLog` / `CodeThinkingRow`；不把 T3 的组件目录、i18n、虚拟列表整包搬入。T3 Code 为 MIT；如直接复用其 `splitMarkdownBlocks` 思路或代码片段，在文件头保留来源与版权说明。

### 7. 可靠性、测试接缝与交付自检

- **可靠性与安全设计**：
  - **流式幂等**：`itemId + offset` 校验；不匹配不硬拼，标记 `needsResync`，`done` 后重拉消息与事件；重复 `eventId` 由 Hub 现有幂等去重。
  - **思考合并**：Hub 在写入 `events_json` 前按 `runId + providerItemId` 合并；单条 `detail` ≤8KB；`eventIds` ≤20，并保留 `firstEventId`/`lastEventId`/`eventCount`；合并不改变 `code_session_events` 原始记录。旧消息前端兜底合并，幂等可重入。
  - **全文读取**：只读、主人权限、按 `seq` 分页；256KB 上限；失败可重试；不把全文写入消息摘要。
  - **Markdown 安全**：`rehype-sanitize` + `skipHtml`；链接协议白名单；外链 `target="_blank" rel="noopener noreferrer"`；图片只允许 `https` 与 NBot 附件；代码块内容按文本渲染，不执行。
  - **滚动**：只在本轮正在流式且用户位于底部附近时跟随；用户上滚立即释放；切换会话重置；归档只读不自动跟随。
  - **性能**：消息行 `memo`；Markdown 已完成块缓存；流式文本用 `requestAnimationFrame` 合并更新；100+ 轮压测；不达标再开虚拟列表切片。
  - **离线/断线**：离线不发送；重连显示「正在同步」，恢复后重拉；不重复已出现段落；不把思考当正文。
- **核心测试接缝（Seam）**：

| 对应 `01` 黄金样例 | 自动化观察入口 | 必须断言 | 无法自动化、转人工 |
| --- | --- | --- | --- |
| 样例 10（Code Markdown / 思考折叠 / 工作日志） | `MessageMarkdown` 单测与组件测试；`workerHub` 集成测试；`CodeThread` 组件测试 | 80 个 thought delta → 1 条「已思考（×12 或实际数）」；工作日志在正文前；表格/代码块渲染；未闭合围栏不闪；复制内容正确 | 1280/1440/1920 与 390px 真机视觉；深色对比度 |
| 样例 11（Chat 全宽 / 群聊 Markdown） | `ChatThread` 组件测试；`MessageMarkdown` 表格/代码块测试 | 助手全宽 + 头像名字；用户气泡；表格/代码块不撑破；两个助手身份清晰 | 群聊滚动、手机输入法、长消息阅读 |
| 样例 14（流式中断 / 重复 / 旧消息） | Hub 集成测试 + 前端 `applyStreamTextPart` 单测 | offset 不匹配触发 resync；重复事件不重复；旧 40 个 thought 合并为 1；旧工具降级文本行 | 真实 WS 断网 10 秒的时序 |
| 样例 15（Chat 群聊） | `ChatThread` 组件测试 | 头像/名字、顺序、Markdown、滚动 | 390px 真机 |
| 样例 16（长过程 / 失败） | `CodeWorkLog` 单测 + `workerHub` 集成 | 失败红标、结果卡入口、计数不伪造 | 长日志展开性能 |

- **实现切片建议（阶段 3 已细化为 M1～M6，见 `03`）**：
  1. **M1 数据与流式契约**：shared DTO 可选字段；Worker 带 `itemId/offset/runId`；Hub thought 合并 + events 过滤；旧消息兜底；单测/集成测试。
  2. **M2 Code 正文 Markdown**：引入依赖；`MessageMarkdown` + `markdownStreamBlocks` + 代码块/表格/链接/sanitize；先接 Code 正文。
  3. **M3 Code 工作日志与思考**：`CodeWorkLog` / `CodeThinkingRow`；顺序、折叠、失败行、结果卡入口；替换现有 `CodeTurnSummary` / `CodeMessageProcess`。
  4. **M4 Code 布局与滚动**：Code 全宽无气泡、hover 元信息；`useStreamFollow`；手机 390px。
  5. **M5 Chat 全宽 Markdown**：`ChatMessageRow`、头像名字、群聊、流式分块与滚动；复用 M2/M4 组件。
  6. **M6 性能与收口**：消息行 memo、块缓存、rAF 合帧、100+ 轮压测；全套回归与交付说明；`chat.delta` offset 作为 Q-11 可选增强。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实（推翻项已回写 `01`） | 通过。§3.13 与 D-43～D-51 已落盘；黄金样例 14～16 已补；原型已确认。 |
| 2 | 前半截纯人话可读，与后半截技术附录语义完全一致 | 通过。前半截只讲看到/点到什么；后半截字段与接口只服务同一行为。 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 通过。Markdown 选型 A 已由用户确认并写入 D-51；老项目沿用既有基线，无新部署单元。 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过。原型路径见文首，含正常/空态/报错、Code/Chat、390px、深色与执行中演示；黄色虚线为假设标签。 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过。无 DB 迁移；`events_json` 单项 ≤8KB；全文按事件读取；Markdown sanitize；不改审批/权限/记忆/群聊语义。 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过。见第 7 章表格；真机视觉/断网时序转人工。 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过。Q-11/Q-12 待阶段 3 确认，均标 `获批按默认推进`；D-51 已闭环。 |
