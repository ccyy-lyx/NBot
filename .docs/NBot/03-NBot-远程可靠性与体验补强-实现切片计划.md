# NBot 远程可靠性与体验补强实现切片计划

> **工作区根**：`.`
> **上游唯一事实源**：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.17、D-70～D-78、Q-18～Q-20、黄金样例 17～19 / 失败样例 8
> - 方案设计：`.docs/NBot/02-NBot-远程可靠性与体验补强-方案设计.md`
> - 交互原型：`.docs/NBot/原型/2026-12-11-远程可靠性与体验补强-效果图.html`
>
> **已确认执行模式**：`auto` 全自动直出｜**Git 存档策略**：`slice-auto`

> **批准记录（2026-12-11）**：用户确认两批串行（先 3.17 后 3.18）、`auto` 全自动、D-70～D-84 默认口径全部接受。本文件已具备开工条件；执行时按切片顺序推进，进度实时回写 2.1 账本。

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign`（当前）；目标沿用此分支或新建 `feat/remote-reliability` | `[已核实]` `[自动]` `npm run typecheck && npm run lint` | 分支与基线一致；当前有未提交的用户改动（头像/图标/聊天等），本批只新增文档与定向代码，不碰这些文件、不提交它们 |
| 云端 Hub | `apps/server` | 同上 | `[已核实]` `[自动]` `npm run test --workspace apps/server`（或定向 vitest） | 无差异 |
| 本地 Worker | `packages/worker` | 同上 | `[已核实]` `[自动]` `npm run test --workspace packages/worker`（或定向 vitest） | 无差异 |
| 共享前端 | `apps/web` | 同上 | `[已核实]` `[自动]` `npm run test --workspace apps/web`（或定向 vitest） | 无差异 |
| 生产构建 | `.` | 同上 | `[已核实]` `[自动]` `npm run build` | 本机临时目录权限问题沿用既有绕过方式，不写入业务代码 |

> 当前 HEAD：`40146ba feat: 完成后续优化十项 O1-O10`。当前工作区有未提交改动，执行时按文件范围隔离，绝不把用户改动混入本批提交。

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：严格按 `slice-auto` 每个子切片自测通过后本地提交；全档禁 `git push`、合并主干、强推、在主干直接编码；禁写明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：不改 `../AICodingWorkFlow/coding_flow`；不把原型 HTML 拷入 `apps/`；不覆盖当前未提交的用户改动；不放宽验收断言、不造假测试、不偷砍需求。
- **项目特有红线摘要**：
  - Code 权限分级与零误改：不自动批准、不自动重放已执行工具、工作区外审批硬阻塞。
  - 长内容摘要与按需读取：完整命令/Diff 留在事件/artifact，前端只存摘要预览；二进制/UTF-16 按附件。
  - Provider 事件统一脱敏：入库与广播前统一脱敏，审批必要内容按审批链路保留。
  - 软归档服务端闭环：归档会话禁止发送/改设置/分叉，永久删除只允许已归档。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本（给人审批 + 给执行实时回写）

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。
> 当前 3.17 主批次 M1–M8 全部完成并进入 `待人工测试`；3.18 模型服务商设置与能力测试待开工。全量测试与构建尚未跑，见 `审查/最新提测.md`。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 远程连接与续跑 | Hub 断线宽限状态机 | server | — | Worker 断线 90 秒内显示「重连中」，running 会话不被立即中断；超时才标离线（黄金样例 17） | 待人工测试 | 2026-12-11：`workerReconnectGrace` 2/2；server typecheck 通过 |
| S2 | M1 远程连接与续跑 | Hub 运行轮次快照与 state API | server | S1 | `GET /sessions/:id/state` 能返回当前 run、最后事件序号、待审批/待提问与 Worker 连接态 | 待人工测试 | 2026-12-11：`codeSessionState` 2/2；迁移 0027；server typecheck 通过 |
| S3 | M1 远程连接与续跑 | Worker 事件缓冲与补发 | worker | S1 | 断线期间的持久事件不丢，重连按 eventId/seq 补发，重复事件被去重（黄金样例 17） | 待人工测试 | 2026-12-11：`workerEventReplay` 1/1；worker/server typecheck、lint 通过 |
| S4 | M1 远程连接与续跑 | Web 探活与对账 | web | S2、S3 | ping/pong、回前台/切网探活、syncing 态与暂停发送；断线 60 秒后恢复能补齐消息/审批（黄金样例 17） | 待人工测试 | 2026-12-11：`wsConnectionState` 3/3；authShell 5/5；web typecheck、lint 通过 |
| S5 | M1 远程连接与续跑 | Web 重连 UI 与端到端 | web | S4 | 显示「重连中/正在同步/已恢复/离线」；缓存 running 不先显示 Done；假 Hub/Worker 集成测试通过 | 待人工测试 | 2026-12-11：`codeRuntimeUi` 5/5；web typecheck、lint 通过 |
| S6 | M2 审批/提问闭环 | Worker 审批撤回与回执 | worker | — | ACP 工具撤回时发出关闭事件；收到决议后回执，不消费旧决议（黄金样例 18） | 待人工测试 | 2026-12-11：`codeApprovalLifecycle` 2/2；approvalGate 2/2 |
| S7 | M2 审批/提问闭环 | Hub 审批撤回/回执/MCP 字段 | server | S6 | 待决审批按工具调用关闭并跨端同步；显示「已提交/已收到/待对账」；审批卡有 MCP server/tool（黄金样例 18） | 待人工测试 | 2026-12-11：`codeApprovalLifecycle` 覆盖 MCP/ack/withdrawn；迁移 0028 |
| S8 | M2 审批/提问闭环 | Hub 待回答分流 | server | — | 有待回答提问时普通消息/插话返回 409 并定位提问卡；回答绑定提问 ID，只生效一次（黄金样例 18） | 待人工测试 | 2026-12-11：`codeApprovalLifecycle` 409 PENDING_QUESTION 用例通过 |
| S9 | M2 审批/提问闭环 | Web 审批/提问展示 | web | S7、S8 | 审批卡显示 MCP/撤回/待对账；提问卡可定位、显示已回答/关闭；旧审批不能二次点 | 待人工测试 | 2026-12-11：`codeRuntimeUi` 6/6；待回答发送 409 提示已接 |
| S10 | M3 安装身份 | Worker 安装 ID | worker | — | Worker 首次启动生成并持久化 `installId`，重连/重启不变；注册时上报 | 待人工测试 | 2026-12-11：`installIdentity` 2/2；worker typecheck 通过 |
| S11 | M3 安装身份 | Hub 安装身份与迁移 | server | S10 | `worker_nodes` 支持安装身份；旧 Worker 兼容认领；同名重装可共存为历史安装（失败样例 8） | 待人工测试 | 2026-12-11：迁移 0029；`workerInstallIdentity` 覆盖同名重装 |
| S12 | M3 安装身份 | Hub 授权与派活校验 | server | S11 | 新安装看不到旧安装的工作区/待发任务/审批；派活校验安装归属，不串数据（失败样例 8） | 待人工测试 | 2026-12-11：`workerInstallIdentity` 覆盖新安装空项目/旧会话只读/派活 409 |
| S13 | M3 安装身份 | Web 授权提示 | web | S12 | 新安装显示「尚未授权任何工作区」与重新授权入口；旧安装离线标历史安装 | 待人工测试 | 2026-12-11：`codeWorkspaceRedesign` 4/4；空态文案已加安装说明 |
| S14 | M4 队列与停止 | Hub 队列回执与重启对账 | server | S1、S2 | `sending/sent` 回执、runId 归属、重启对账；杀 App 后队列恢复且不重复发送 | 待人工测试 | 2026-12-11：`codeSendQueueAck` 1/1；web 队列 8/8；迁移 0030 |
| S15 | M4 队列与停止 | Worker 接收/终止回执 | worker | S14 | 收到消息回执、轮次终止回执；停止后不再接受下一条直到确认 | 待人工测试 | 2026-12-11：`codeSessionStopping` 1/1；停止窗口 409 与 force 清空 |
| S16 | M4 队列与停止 | Web 队列/停止 UI | web | S14、S15 | 显示队列条数/逐条取消/正在停止/待确认；超时可强制结束并二次确认 | 待人工测试 | 2026-12-11：`codeRuntimeUi` 7/7；正在停止状态条与 15 秒待确认 |
| S17 | M5 Chat 用量 | 共享契约 | shared | — | 用量 DTO、用途枚举、未知/成功/失败状态在前后端统一 | 待人工测试 | 2026-12-11：`usage.ts` 类型；前后端 typecheck 通过 |
| S18 | M5 Chat 用量 | 服务端账本与采集 | server | S17 | 每次上游调用（普通/群聊/摘要/记忆/重试）写一条账本；无 usage 显示未知，不补 0 | 待人工测试 | 2026-12-11：`chatUsage` 4/4；迁移 0032；5 个调用点接入 |
| S19 | M5 Chat 用量 | 服务端聚合 API | server | S18 | 按时间/成员/会话/Bot/模型/用途聚合；主人全部、家人本人；无权限 403 | 待人工测试 | 2026-12-11：`chatUsage` 覆盖汇总/分组/未知；主人/家人权限走 authUser |
| S20 | M5 Chat 用量 | Web 用量页 | web | S19 | 总输入/输出/缓存 Token、未知数、分组表、空态与无权限说明（补充场景 30） | 待人工测试 | 2026-12-11：`chatUsageCard` 2/2；设置页新增「用量」目录 |
| S21 | M6 长输出 | Worker artifact 落盘 | worker | — | 超限命令/Diff 完整内容脱敏后落本地；UTF-16/二进制标记；Hub 只拿引用 | 待人工测试 | 2026-12-11：`codeArtifact` 1/1；`eventArtifact` 30 天清理 |
| S22 | M6 长输出 | Hub artifact API | server | S21 | 按 eventId 读取完整内容；Worker 离线给明确原因；会话删除/30 天清理 | 待人工测试 | 2026-12-11：迁移 0033；单事件读取返回 70KB 完整内容 |
| S23 | M6 长输出 | Web artifact 展示 | web | S22 | 截断内容可「查看完整内容」；5MB 输出不卡前端；二进制下载 | 待人工测试 | 2026-12-11：复用现有「展开完整输出」；单事件返回完整内容；`codeTurnSummary` 7/7 |
| S24 | M7 小项 | 图片历史版本缓存 | web | — | 图片历史滚动不重复下载/解码；同图不同版本正确区分 | 待人工测试 | 2026-12-11：现有图片为 data URL；补 `loading=lazy` / `decoding=async`，无重复网络请求 |
| S25 | M7 小项 | Windows 桌面 CLI 探测 | worker | — | 只装 Microsoft Store 版 Codex / OpenCode Desktop 时也能发现入口并显示来源 | 待人工测试 | 2026-12-11：`binaryDetect` 3/3；Store/Desktop 候选路径 |
| S26 | M8 恢复会话 | 恢复上次 Code 会话 | web | — | 进入 Code 模式回到上次有效会话；显式链接优先；归档/删除给兜底 | 待人工测试 | 2026-12-11：`lastCodeSession` 2/2；按安装节点隔离 |

### 2.2 断点续跑记录（由阶段 4 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | `M8 / S26`（主批次全部完成，待人工测试） |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `未触发` |
| 本轮改动摘要与人工前置项 | S24–S26：图片 lazy/async、Windows Store/Desktop CLI 探测、最近 Code 会话按安装节点恢复 |
| 已启用外部降级占位 / 遗留说明 | 图片为 data URL，未新增对象缓存；二进制 artifact 仅标记未单独下载 UI |
| 下一轮续跑入口 | 3.18 `B1 / S27`（3.17 验收通过后） |
| 更新日期 | 2026-12-11 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目 | 归属切片 | 备注 |
| --- | --- | --- | --- |
| 01 §3.17 规则 2～3 | 断线宽限、重连对账、运行快照 | S1～S5 | 黄金样例 17 |
| 01 §3.17 规则 4～5 | 审批撤回、待回答分流、审批回执 | S6～S9 | 黄金样例 18 |
| 01 §3.17 规则 6 | 安装身份、同名重装不继承 | S10～S13 | 失败样例 8 |
| 01 §3.17 规则 7～8 | 队列回执、停止确认 | S14～S16 | 与 S1/S2 共用状态机 |
| 01 §3.17 规则 9 | Chat Token 用量 | S17～S20 | 补充场景 30 |
| 01 §3.17 规则 10 | 长输出完整内容 | S21～S23 | 既有 64KB/256KB 预览保留 |
| 01 §3.17 规则 11 | 图片缓存、Windows CLI、恢复会话 | S24～S26 | 低风险体验项 |
| 02 第 6.1 节 | `code_turn_runs`、`worker_nodes.install_id`、`code_sessions`、`code_approvals`、`code_send_queue`、`chat_usage_ledger`、`code_event_artifacts` | S1、S2、S7、S11、S14、S18、S22 | 迁移只做向前兼容新增 |
| 02 第 6.2 节 | `state` API、stop、approval ack、artifact API、usage API、WS 健康检查 | S2、S4、S7、S8、S15、S19、S22 | 沿用现有 `/api/v1` 与 RPC |
| 02 第 6.3 节 | Hub/Worker/Web/Shared 落点 | 全部 | 不新增部署单元 |

---

## 4. 切片明细（待总览批准后展开）

> 按 `wf-plan` 两段式门禁，本节当前只保留**每片的边界与验收要点**；字段级契约、精确文件清单与逐条断言在总览批准后补齐并落盘终稿。执行 AI 不得在本节未补齐前开工。

### M1 远程连接与续跑

- **S1 Hub 断线宽限状态机**：新增 `reconnecting` 连接态与 90 秒 timer；断线不立即改 running；超时才走现有 `handleWorkerOffline`；`worker.status` 广播 state/graceRemainingMs。验证：假 WS 断开 30/90/120 秒，会话状态与广播正确。
- **S2 Hub 运行轮次快照与 state API**：新增 `code_turn_runs` 与 `code_sessions.active_run_id`；`GET /code/sessions/:id/state` 返回 session/run/lastSeq/pending/worker。验证：PGlite 迁移、快照字段、权限。
- **S3 Worker 事件缓冲与补发**：持久事件按 eventId 缓冲 90 秒；重连发送 `worker.replay`；Hub 按 eventId 去重并按 seq 补发；stream delta 不缓冲。验证：重复/乱序/断线 60 秒。
- **S4 Web 探活与对账**：`wsClient` ping nonce/pong、`lastPongAt`、2 周期超时、`visibilitychange/online/resume` 探活；`syncing` 态暂停发送；`reconcileCodeState` 拉 state + events + 待决卡。验证：假 WS、事件乱序、页面隐藏/恢复。
- **S5 Web 重连 UI 与端到端**：连接条四态、同步期禁用发送、缓存 running 不先显示 Done；假 Hub/Worker 集成测试覆盖黄金样例 17。

### M2 审批/提问闭环

- **S6 Worker 审批撤回与回执**：ACP `tool_call_update` 的取消/失败/完成归一为 `code.approval.withdrawn`；收到 Hub 决议后回 `code.approval_ack`。验证：ACP mock、撤回后旧决议不消费。
- **S7 Hub 审批撤回/回执/MCP 字段**：`code_approvals` 新列与 `withdrawn` 状态；关闭待决、广播、409；`delivery_status` 状态机；MCP server/tool 入库。验证：并发决议、断线重连、脱敏。
- **S8 Hub 待回答分流**：发送/插话前查 pending question，返回 409 `PENDING_QUESTION` 与 questionId；回答绑定提问 ID，事务内只成功一次。验证：并发回答、插话与回答同时到达。
- **S9 Web 审批/提问展示**：审批卡 MCP/撤回/待对账；提问卡高亮/定位/已回答/已关闭；旧审批按钮禁用。验证：组件测试 + 390px。

### M3 安装身份

- **S10 Worker 安装 ID**：`NBOT_HOME/install.json` 持久化 UUID；注册/重连上报；损坏时重建并日志。验证：重启保持、文件损坏。
- **S11 Hub 安装身份与迁移**：`worker_nodes.install_id`、去 `node_key` 唯一、部分唯一索引；注册认领旧行/新增历史安装。验证：旧 Worker 兼容、同名新安装共存。
- **S12 Hub 授权与派活校验**：项目同步/派活/审批校验 `worker_node_id` 与当前连接；移除 `getActiveNodeId() ?? session.worker_node_id` 兜底；旧安装保留历史。验证：同名 B 不接 A 的目录/任务/审批（失败样例 8）。
- **S13 Web 授权提示**：新安装空工作区提示 + 重新授权入口；旧安装离线标「历史安装」。验证：组件测试、390px。

### M4 队列与停止

- **S14 Hub 队列回执与重启对账**：`code_send_queue` 新列与 `sending/sent`；`clientMsgId` 唯一、命中已入库消息返回 `deduplicated`；重启按 `sending` 对账；取消按项 ID。验证：回执丢失、Hub 重启、两端并发。
- **S15 Worker 接收/终止回执**：接收消息 ack、轮次终止 ack、停止请求后拒绝下一条直到确认。验证：延迟终止、重复 ack。
- **S16 Web 队列/停止 UI**：hydrate、逐条取消、正在停止、15 秒待确认、强制结束二次确认。验证：组件测试 + 假 Worker。

### M5 Chat 用量

- **S17 共享契约**：`ChatUsagePurpose/Status`、`ChatUsageDto`、聚合 DTO、未知字段。验证：类型与 schema 兼容。
- **S18 服务端账本与采集**：`chat_usage_ledger` 迁移；`streamLlmReply` 接收 context 并解析 OpenAI/Anthropic usage；普通/群聊/摘要/记忆/重试分别记；失败不阻塞聊天。验证：mock 流、无 usage、重试关联。
- **S19 服务端聚合 API**：`GET /usage/chat` 与 `/summary`；主人全部/家人本人；空态与未知计数。验证：权限、分页、聚合公式 U-01～U-05。
- **S20 Web 用量页**：总览卡 + 分组表 + 时间筛选 + 未知提示 + 空态/无权限。验证：组件测试、390px、深色。

### M6 长输出

- **S21 Worker artifact 落盘**：超限内容脱敏后写 `NBOT_HOME/code-artifacts/...`；UTF-16/BOM/二进制检测；返回 relativePath/byteSize/encoding/sha256。验证：5MB、UTF-16、二进制、保留期。
- **S22 Hub artifact API**：`code_event_artifacts` 表；`GET .../artifact` 校验会话归属并调 Worker RPC；Worker 离线 409；30 天清理。验证：权限、离线、删除级联。
- **S23 Web artifact 展示**：`ToolResultCard` 增加查看完整内容/下载；文本弹窗、二进制下载、5MB 不卡；`content-visibility`/折叠。验证：组件测试、大输出。

### M7 小项

- **S24 图片历史版本缓存**：按附件 id + 版本/hash 缓存 objectURL，LRU 上限；会话切换/删除释放。验证：重复渲染不重复请求、版本变化刷新。
- **S25 Windows 桌面 CLI 探测**：`detectBinary` 增加 Microsoft Store Codex、OpenCode Desktop 已知路径与来源标签；`where` 优先。验证：临时目录/假 PATH、无安装回退。

### M8 恢复会话

- **S26 恢复上次 Code 会话**：`localStorage` 按设备 + 工作区记忆；进入 Code 无显式目标时恢复；显式 `sessionId`/通知优先；归档/删除提示并回退。验证：正常、归档、删除、显式链接。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| — | — | 尚未开工 | — | — |

---

## 6. 总览批准记录（已批准 2026-12-11）

1. **切片拆分顺序与粒度**：已批准；M1 远程连接 → M2 审批/提问 → M3 安装身份 → M4 队列/停止 → M5 Chat 用量 → M6 长输出 → M7 小项 → M8 恢复会话；共 26 片。
2. **执行模式**：已批准 `auto` 全自动直出；每片跑新鲜验证，每模块内部预检与只读自审，全部绿灯后交付。
3. **批次关系**：已批准先做本批（3.17），收口后再做 3.18 模型服务商设置与能力测试。
4. **当前用户未提交改动**：本批不碰、不提交；按文件范围隔离，提交前只暂存本批文件。
