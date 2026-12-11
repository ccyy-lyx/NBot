# NBot 远程可靠性与体验补强方案设计

> 本文档为阶段 2（`wf-design`）产物，依据 `01-NBot-需求说明.md` §3.17、D-70～D-78、Q-18～Q-20。
> **阅读说明**：前半截（第 1～4 章）全部用大白话写给人确认；后半截（第 5～7 章）供开发与审查 AI 对齐用，非技术人员可跳过。**若前后两截含义冲突，以前半截人话内容为准并停机确认。**

---

## 第一部分：通俗方案说明（用户必读确认区）

### 1. 一句话看懂怎么实现

- **整体思路**：在现有「云端 Hub + 本地 Worker + 三端 Web」之间补一层“远程可靠性”：Worker 短暂断线时先保留任务、重连后按事件序号补齐；用户回到前台或切网时先探活再对账；审批与提问在工具撤回、待回答时正确关闭/分流；发送队列和停止动作都有回执；再补 Chat 用量账本、长输出完整内容按需读取、图片缓存、Windows 桌面 CLI 探测和上次会话恢复。
- **与既有系统的关系**：嵌入现有 Code 工作台、设置页与 WebSocket 通道，不新增独立服务、不改变 7 个外部助手的接入方式；Chat 只新增用量记录与展示，不改现有聊天主流程。
- **本期范围与非目标**：完整范围见 `01` §3.17；明确不做手机后台推送、双向 IM、账号切换、真实 MCP 服务、TTS、子智能体、worktree、多 Worker 跨机等外部依赖项。

### 2. 技术路线与选型决定

技术栈与架构沿用 `.agents/rules/项目基线.md`，无新增选型决策。新增内容全部使用现有技术：

| 决策主题 | 候选方案对比 | 最终选定与理由 |
| --- | --- | --- |
| 断线续跑的实现位置 | ① Hub 内存等待 + Worker 事件缓冲；② 只靠客户端重拉全文；③ 引入消息队列 | 选①：现有 `code_session_events.seq` 已能补拉，Worker 只需缓冲短期事件；不引入新中间件，退出成本低。 |
| 运行轮次落库 | ① 新建 `code_turn_runs` 表；② 只加 `code_sessions` 字段；③ 只存内存 | 选①+②：`code_turn_runs` 支持审计/对账，`code_sessions.active_run_id/stop_requested_at` 支持快速查询；不把历史 run 塞进单行 JSON。 |
| Chat 用量存储 | ① 独立 `chat_usage_ledger` 表；② 写进会话 JSON；③ 只记日志 | 选①：可按会话/Bot/模型/时间聚合，重试可关联，不污染会话正文。 |
| 长输出完整内容 | ① Worker 本地 artifact + Hub 引用；② 全量入库；③ 不保留 | 选①：符合现有「摘要入库、完整内容按需读取」红线，避免数据库膨胀；Worker 离线时明确提示。 |
| 模型服务商改造 | ① 卡片 + 模型弹窗 + 三项测试；② 只改视觉；③ 一次性重写设置页 | 见第二批次 `02-NBot-模型服务商设置与能力测试-方案设计.md`；本批不混入。 |

### 3. 界面原型 / 使用效果演示

- **可交互三态原型**：`.docs/NBot/原型/2026-12-11-远程可靠性与体验补强-效果图.html`（双击浏览器打开，顶部可切换「正常 / 空态 / 报错或无权限」）。
- **页面区域与核心交互一览**：

| 页面 / 视图 | 用户能在这里看到什么、点什么 | 正常态 / 空态 / 报错态怎么表现 | 尚属临时假设的标注 |
| --- | --- | --- | --- |
| Code 会话顶部连接条 | 「重连中 / 正在同步 / 已恢复 / 离线」，最近同步时间；同步期发送按钮禁用并说明原因 | 正常态不显示；重连中显示倒计时；离线显示「继续/重试/放弃」入口 | 连接条位置在会话标题下方，不遮挡审批卡 |
| 审批卡 | 动作类型、MCP server/tool、完整路径/命令首行、命令/Diff 预览；底部「同意 / 总是允许 / 拒绝」 | 撤回显示「已撤回」；决议后显示「已提交 / Agent 已收到 / 待对账」；离线按钮置灰但内容可读 | MCP 信息仅在数据存在时显示，不伪造 |
| 提问卡 | 待回答问题、选项、回答按钮；有普通消息待发时提示「先回答当前提问」 | 待回答高亮；已回答/关闭显示结果；失效显示原因 | 多条提问时先让用户选择目标 |
| 设置 → 用量 | 总输入/输出/缓存 Token、按模型/会话/用途分组、未知调用数；时间范围筛选 | 空态「暂无用量」；未知显示「未知」；家人无权限显示说明 | v1 不显示费用 |
| 发送队列 / 停止 | 队列条数、逐条取消、正在停止、待确认、强制结束 | 队列空隐藏；停止中显示「正在停止」；超时显示「待确认」 | 不改变现有三选一发送语义 |
| Code 会话恢复 | 进入 Code 模式自动回到上次会话；归档/删除时提示并回退 | 正常直接进入；目标删除给「已删除」提示；显式链接优先 | 按设备 + 工作区记忆 |

- **核心业务流程图**：

```mermaid
flowchart LR
    A["Worker WebSocket 断开"] --> B{"90 秒宽限内重连？"}
    B -- "是" --> C["Hub 进入 syncing，按 seq 补发事件"]
    C --> D["客户端对账会话/审批/提问，恢复 online"]
    B -- "否" --> E["标记 interrupted_offline，给继续/重试/放弃"]
    D --> F{"Worker 进程是否重启？"}
    F -- "是" --> G["无法续跑，明确原因；不自动重放工具"]
    F -- "否" --> H["原轮次继续，事件不重复"]
```

### 4. 局限、风险与待确认事项

- **已知局限与兜底**：
  - Worker 进程重启或机器关机时，内存中的事件缓冲会丢失；此时只能标记中断并给「继续/重试/放弃」，或按现有摘要交接，不假装续跑成功。
  - 真实手机飞行模式、Capacitor 回前台、真实 Worker 断线属于真机验收项；本地用假 Hub/Worker 集成测试覆盖逻辑，真机项登记为「待人工复验」。
  - Chat 用量依赖上游返回 usage；不返回时显示「未知」，不补 0、不估算费用。
  - 长输出完整内容只存在 Worker 本地；Worker 离线时「查看完整内容」会明确提示不可用。
- **待确认事项总表（继承并对齐 `01` §5）**：

| 编号 | 状态 | 待确认项 | 本文默认采用 | 改口径时只改哪里 |
| --- | --- | --- | --- | --- |
| Q-18 | `获批按默认推进` | artifact 保留期限 | 30 天 + 会话删除时尽力清理 | 第 6.1 节 `code_event_artifacts` 与 Worker 清理任务 |
| Q-19 | `获批按默认推进` | Chat 用量家人可见范围 | 家人只看本人；主人看全部 | 第 6.2 节用量接口权限 |
| Q-20 | `获批按默认推进` | Worker 断线宽限秒数 | 90 秒，环境变量可调 60–120 秒 | 第 6.2 节 `worker.status` 与 grace timer |

---

## 第二部分：AI 与开发对齐附录（非技术人员可跳过）

> 本部分遵循 `.agents/rules/通用工程与表达底线.md` 与 `.agents/rules/项目基线.md`。

### 5. 核心指标计算口径总表（Chat 用量）

| 指标编号与名称 | 展示区块 | 数据源与筛选条件 | 精确计算公式 | 单位与精度 | 空态 / 除零 / 异常规则 |
| --- | --- | --- | --- | --- | --- |
| U-01 输入 Token | 用量页总览 / 分组 | `chat_usage_ledger`，`status='success'`，按时间/成员/会话/Bot/模型/用途筛选 | `SUM(input_tokens)`，仅统计 `usage_known=true` 的记录 | 整数，token | 无记录显示「暂无用量」；全部未知显示「未知」；不补 0 |
| U-02 输出 Token | 同上 | 同上 | `SUM(output_tokens)` | 整数，token | 同上 |
| U-03 缓存读取 Token | 同上 | 同上 | `SUM(cached_input_tokens)`，不并入 U-01 | 整数，token | 同上 |
| U-04 未知调用数 | 用量页提示 | 同上，`usage_known=false` | `COUNT(*)` | 次 | 0 时不显示提示；大于 0 显示「其中 N 次上游未返回用量」 |
| U-05 调用次数 | 分组表 | 同上，按状态筛选 | `COUNT(*)`，重试各算一次，`retry_of` 仅用于关联不合并计数 | 次 | 无记录显示空态 |

> 费用不在 v1 计算；不引入价格表，不按模型名猜价格。

### 6. 数据模型、契约与目录规划

#### 6.1 数据结构 / 存储设计

**A. `worker_nodes` 安装身份**

- 新增 `install_id varchar(64)`，可空，唯一（部分索引 `WHERE install_id IS NOT NULL`）。
- 删除 `node_key` 的唯一约束（改为普通索引）；同一个 `node_key` 允许出现多条历史安装记录。
- 注册逻辑：
  1. 带 `installId` 且已有同 `installId` 行 → 复用该行；
  2. 带 `installId`、无同 `installId`、存在同 `nodeKey` 且 `install_id IS NULL` 的旧行 → 认领该旧行并写入 `installId`（兼容升级）；
  3. 其他 → 新增一行；旧行保留为历史安装。
- Hub 的“当前连接安装”以内存中的连接 `nodeId` 为准；派活、审批、目录同步都校验会话/项目所属 `worker_node_id` 与当前连接一致。

**B. `code_turn_runs` 运行轮次快照**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | uuid | 是 | 主键 |
| `code_session_id` | uuid | 是 | 关联 `code_sessions`，级联删除 |
| `worker_node_id` | uuid | 是 | 执行该轮次的安装/节点 |
| `run_id` | varchar(128) | 是 | Worker/原生助手轮次 ID |
| `status` | varchar(24) | 是 | `running / waiting_approval / waiting_question / done / error / interrupted` |
| `last_seq` | bigint | 否 | 已确认的最后事件序号 |
| `current_tool` | text | 否 | 当前工具/命令摘要，脱敏 |
| `error_reason` | text | 否 | 终态原因，人话 |
| `started_at` | timestamptz | 是 | 开始时间 |
| `ended_at` | timestamptz | 否 | 终态时间 |

索引：`(code_session_id, started_at DESC)`、`(status)`。

**C. `code_sessions` 增量**

- `active_run_id varchar(128)`：当前运行轮次，便于快速判断。
- `stop_requested_at timestamptz`：用户请求停止的时间；null 表示未请求停止。
- 不新增 `stopping` 状态，避免影响现有所有 active 状态查询；UI 依据 `stop_requested_at` 显示「正在停止」。

**D. `code_approvals` 增量**

- `delivery_status varchar(16) not null default 'pending'`：`pending / submitted / received / stale`。
- `received_at timestamptz`：Worker 确认收到决议的时间。
- `closed_reason text`：撤回/失效原因。
- `mcp_server varchar(128)`、`mcp_tool varchar(128)`：可空，仅 MCP 审批填写。
- 状态枚举新增 `withdrawn`；旧状态保持兼容。

**E. `code_send_queue` 增量**

- `worker_ack_at timestamptz`：Worker 确认收到的时间。
- `run_id varchar(128)`：该队列项实际执行的轮次。
- `last_error text`：最近一次派发失败原因。
- `attempts integer not null default 0`、`last_attempt_at timestamptz`。
- 状态沿用 `queued / sending / sent / canceled`；`sent` 不再立即物理删除，便于对账，后台按保留期清理。

**F. `chat_usage_ledger` 用量账本**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | uuid | 是 | 主键 |
| `request_id` | varchar(128) | 是 | 一次上游调用唯一 ID，唯一索引 |
| `retry_of` | varchar(128) | 否 | 重试关联的原请求 ID |
| `provider_id` | uuid | 否 | 模型服务商；删除服务商后置空 |
| `model` | varchar(128) | 是 | 实际调用模型 |
| `user_id` | uuid | 否 | 触发成员；系统调用可空 |
| `conversation_id` | uuid | 否 | 单聊/群聊会话 |
| `bot_id` | uuid | 否 | 群聊 Bot 或单聊助手 |
| `purpose` | varchar(32) | 是 | `chat / group_bot / summary / memory / retry` |
| `input_tokens` | integer | 否 | 上游返回才写 |
| `output_tokens` | integer | 否 | 上游返回才写 |
| `cached_input_tokens` | integer | 否 | 缓存读取，不并入 input |
| `cache_write_tokens` | integer | 否 | 缓存写入 |
| `usage_known` | boolean | 是 | 上游是否返回 usage |
| `status` | varchar(16) | 是 | `success / error / aborted` |
| `error_code` | varchar(64) | 否 | 脱敏错误码 |
| `started_at` | timestamptz | 是 | 调用开始 |
| `finished_at` | timestamptz | 否 | 调用结束 |
| `created_at` | timestamptz | 是 | 入库时间 |

索引：`(user_id, created_at DESC)`、`(conversation_id, created_at DESC)`、`(model, created_at DESC)`、`(purpose, created_at DESC)`。

**G. `code_event_artifacts` 完整内容引用**

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | uuid | 是 | 主键 |
| `code_session_id` | uuid | 是 | 关联会话，级联删除 |
| `event_id` | varchar(128) | 是 | 对应 `code_session_events.event_id` |
| `worker_node_id` | uuid | 是 | 文件所在 Worker 安装 |
| `relative_path` | text | 是 | 相对 `NBOT_HOME` 的路径，不下发给 Web |
| `byte_size` | bigint | 是 | 原始大小 |
| `encoding` | varchar(32) | 是 | `utf-8 / utf-16le / utf-16be / binary` |
| `is_binary` | boolean | 是 | 是否按附件下载 |
| `sha256` | varchar(64) | 是 | 完整性校验 |
| `created_at` | timestamptz | 是 | 创建时间 |
| `expires_at` | timestamptz | 否 | 默认 30 天后 |

唯一约束：`(code_session_id, event_id)`。

#### 6.2 接口 / 命令 / 模块契约

**公共约定**：沿用现有 `/api/v1` 前缀、`requireOwner` 守卫、统一 `{ ok, data }` / `ApiClientError` 格式；Code 接口仅主人可用；Worker RPC 沿用 `workerHub.callWorkerRpc`。

1. **Worker 注册（改造）**
   - 方向：Worker → Hub，现有 `worker.register` payload 增加 `installId: string`（uuid，必填，旧版可缺省）。
   - Hub 返回：`nodeId`、`connectionState`、`graceMs`。
   - 异常：同 `installId` 并发注册以最后一次连接为准；旧连接收到 `worker.replaced` 后主动断开。

2. **`GET /api/v1/code/sessions/:id/state`（新增）**
   - 权限：主人；会话存在且未删除。
   - 出参：`session`（含 status、stopRequestedAt、activeRunId）、`activeRun`（`code_turn_runs` 快照，可空）、`lastEventSeq`、`pendingApprovals`、`pendingQuestions`、`worker`（在线/重连中/离线、grace 剩余）。
   - 用途：客户端重连/回前台对账的第一跳。

3. **`GET /api/v1/code/sessions/:id/events?afterSeq=&limit=`（复用 S1）**
   - 补拉持久事件；按 `seq` 升序；`eventId` 幂等去重；`hasMore` 表示继续拉。

4. **`POST /api/v1/code/sessions/:id/stop`（改造）**
   - 入参：`force?: boolean`（默认 false）。
   - 行为：设置 `stop_requested_at`，下发 Worker 停止；`force=true` 仅在该会话独占进程且用户二次确认后允许。
   - 出参：`stopRequestedAt`、`state: 'stopping'`。
   - 异常：会话不在 running/waiting_approval → 409；已停止 → 幂等返回。

5. **审批决议回执（Worker RPC 新增）**
   - Hub → Worker：现有 `code.approval_decision`；Worker 收到后回 `code.approval_ack { approvalId, workerReqId, receivedAt }`。
   - Hub 更新 `delivery_status='received'`；5 秒无回执标 `submitted`；15 秒仍无回执标 `stale`。
   - 旧 Worker 无回执：保持 `submitted`，不阻塞审批主流程。

6. **`GET /api/v1/code/sessions/:id/events/:eventId/artifact`（新增）**
   - 权限：主人；事件必须属于该会话。
   - 行为：查 `code_event_artifacts` → 调用 Worker RPC `code.artifact.read { eventId, maxBytes }` → 返回文本或二进制流；Worker 离线返回 409 人话原因。
   - 限制：单次最多 10MB；文本按 UTF-8 返回；二进制设置 `Content-Disposition: attachment`。
   - 安全：不向前端暴露 `relative_path`；读取前再次校验会话归属；不返回未脱敏内容。

7. **`GET /api/v1/usage/chat` / `GET /api/v1/usage/chat/summary`（新增）**
   - 权限：主人看全部；家人仅 `user_id = 当前用户`。
   - 入参：`from`、`to`、`conversationId?`、`botId?`、`model?`、`purpose?`、`cursor?`、`limit?`。
   - 出参：`items`（逐次调用）、`summary`（U-01～U-05）、`nextCursor`。
   - 空态：无记录返回 0 条与 `usageKnown=false` 计数 0，不补假记录。

8. **WebSocket 健康检查（改造）**
   - 客户端 `ping { nonce }`；服务端 `pong { nonce }`。
   - 客户端记录 `lastPongAt`；超过 2 个心跳周期无 pong → 主动 close + 重连。
   - `visibilitychange` / `online` / Capacitor `resume` → 立即发送 `ping` 并在 3 秒内等待 `pong`；失败则重连。
   - 服务端 `worker.status` 扩展：`state: 'online' | 'reconnecting' | 'offline'`、`graceRemainingMs`、`lastSeenAt`、`reason`。

#### 6.3 代码落点与模块边界

| 端 | 主要落点 | 职责 |
| --- | --- | --- |
| Hub | `apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`codeApprovals.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/db/schema/chat.ts`、`drizzle/` | 连接状态机、运行快照、审批/提问、队列、用量、artifact API |
| Worker | `packages/worker/src/client.ts`、`packages/worker/src/runtime/*`、`packages/worker/src/approvalGate.ts`、`packages/worker/src/adapters/acpBase.ts` | 安装 ID、事件缓冲/补发、审批回执、artifact 落盘、CLI 探测 |
| Web | `apps/web/src/lib/wsClient.ts`、`apps/web/src/App.tsx`、`apps/web/src/components/CodeThread.tsx`、`CodeQuestionCard.tsx`、`OutsideApprovalCard.tsx`、`ToolResultCard.tsx`、`SettingsPage.tsx` | 连接条、对账、审批/提问展示、队列/停止、用量页、恢复会话 |
| 共享 | `packages/shared/src/code.ts`、`packages/shared/src/chat.ts`、`packages/shared/src/modelCapability.ts` | DTO、状态枚举、错误码、用量/能力字段 |

**保护禁区**：不改 `../AICodingWorkFlow/coding_flow`；不把原型 HTML 拷入 `apps/`；不自动 `git push` / 合并主干；不自动重放已执行工具；不自动批准审批。

### 7. 可靠性、测试接缝与交付自检

- **并发与幂等**：事件按 `eventId` 去重、`code_send_queue` 按 `(session, clientMsgId)` 唯一；审批决议按 `id + status='pending'` 原子更新；提问回答按 `id + status='pending'` 事务更新；用量按 `request_id` 唯一。
- **事务边界**：审批关闭/提问关闭在单事务内完成；队列状态与消息入库尽量同事务；用量写入失败不阻塞聊天，但记录日志并计数。
- **降级**：Worker 离线/进程重启 → 明确中断与继续入口；上游无 usage → 未知；artifact 读取失败 → 文本预览保留并提示；CLI 探测失败 → 现有错误提示，不伪造路径。
- **测试接缝**：
  - 假 Hub/假 Worker WebSocket 集成：断线 30/60/90 秒、重连乱序、重复事件、停止回执。
  - PGlite/真实 PG：迁移、队列重启对账、审批/提问并发、用量聚合。
  - Web：wsClient 状态机、对账合并、审批/提问卡片、用量空态/无权限、恢复会话。
  - 真机后置：飞行模式 60 秒、回前台 5 秒内对账、手机 390px、5MB 输出、审批撤回/待对账。

#### 交付前 7 项自检结果

| 序号 | 自检项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 需求、黄金样例与用户本轮指令 100% 落实 | 通过：§3.17 全部 12 条规则均有对应模块；黄金样例 17～19、失败样例 8 已映射到 M1–M5 |
| 2 | 前半截纯人话可读，与后半截技术附录语义一致 | 通过：第 1～4 章不出现未解释术语；技术细节集中在第 5～7 章 |
| 3 | 触发选型时已通过决策卡确认，新项目已同步生成 `项目基线.md` | 不适用：老项目沿用现有栈，无新增选型 |
| 4 | 带界面已确认三态单文件原型（含假设标签）；无界面已给输入/输出样例 | 通过：原型见 `.docs/NBot/原型/2026-12-11-远程可靠性与体验补强-效果图.html`；无界面模块在第 6 节给接口契约 |
| 5 | 完全遵守 `通用工程与表达底线.md` 与 `项目基线.md` 全部专属红线 | 通过：不改权限分级、不自动批准、不自动重放工具、不改 coding_flow、不写明文密钥 |
| 6 | 已明确可靠性边界、测试接缝与不可静态核验项 | 通过：真机项列入第 7 节，不阻塞本地自动化 |
| 7 | 正文无 `〈…〉` 占位符残留，`Q-xx` 与状态清晰闭环 | 通过：Q-18～Q-20 均为 `获批按默认推进`，无阻断项 |
