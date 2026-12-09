# NBot Code 原生适配器实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.6、§3.9、§5 Q-01、§6 黄金成功样例 2/4/5 与「电脑离线拦截、审批拒绝/久未回应保护与语音故障人话兜底」失败样例
> - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §1~§7
> - 承接计划：`.docs/NBot/03-NBot-M9-Code工作区改版-实现切片计划.md`
> - 项目基线：`.agents/rules/项目基线.md`（2026-12-09 已刷新 Git/命令/工具链条目）
>
> **已确认执行模式**：`auto` 全自动直出｜**Git 存档策略**：`slice-auto`（仅功能分支本地提交，严禁 `git push`、合并主干、强推）
> **执行前置**：按 M9 原计划完成 S3/S4a/S5/S6，按 §1.3 对齐执行契约后进入 S1。首个手机闭环 S3 还依赖 M9 S7；M9 S4b 由原生适配器 S15 在 S14 后承接。原生适配器切片均待开工。
> **本期补充**：DeepSeek Harness 的默认 ACP 与可选 SDK 分别按固定版本验收；Claude Code 通过 S16 接入持久 ACP 并验证原生续接。S15 编号及其 S14 后的顺序照原计划执行。

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 单仓 Monorepo | `.` | 当前 `feat/code-workspace-redesign`；M9 收尾后从该分支切出 `feat/code-native-adapters` | `[已核实]` `[自动]` `npm run typecheck`（2026-12-09 通过） | 基线原写「Git 待初始化」已过期，2026-12-09 已刷新；无其他漂移 |
| 语法 / 风格 | `.` | 同上 | `[已核实]` `[自动]` `npm run lint`（2026-12-09 通过） | 无 |
| 生产构建 | `.` | 同上 | `[已核实]` `[自动]` `npm run build`（2026-12-09 通过） | 无 |
| 定向单元/集成测试 | `.` | 同上 | `[待核实]` `[自动]` `npx vitest run <本切片测试文件>` | 本机全量 `npm test` 曾出现 PGlite OOM；切片按文件分批运行，必要时交 CI 复跑 |
| 数据库迁移 | `.` | 同上 | `[待核实]` `[自动]` `npm run db:migrate`，分别指向临时 PGlite 和测试 PostgreSQL 16 | 记录实际数据库驱动。验证空库、带历史数据的 0014 升级和回退旧应用 |
| Codex app-server | `.` | — | `[已核实]` `[人工]` `codex app-server --help` 返回子命令；`[待核实]` `[人工]` 初始化、原生请求与权限实测 | 版本锁定按 02 Q-02；本机 PATH 缺 `codex-acp`，回退链单独验收 |
| OpenCode server | `.` | — | `[已核实]` `[人工]` `opencode serve --help` 返回子命令；`[待核实]` `[人工]` 对照锁定版本探测服务与事件 | 本机记录为 v2.4.5；S4 先固定 v2 契约，1.x 按支持清单选路 |
| Cursor | `.` | — | `[已核实]` `[自动]` `Get-Command cursor-agent` 可定位；`[待核实]` `[人工]` 验证本机 ACP、SDK 版本、套餐、登录与权限行为 | S6 前做探测决策；SDK 依赖按探测结果接入 |
| WorkBuddy CLI | `.` | — | `[待核实]` `[人工]` 工具与本机登录就绪后验证 `codebuddy --acp` | 本机 PATH 缺 `codebuddy`；S9 可先做模拟，真机待复验按 01 §5 Q-01 记账 |
| Claude Code / agy / dsh | `.` | — | `[已核实]` `[自动]` `Get-Command claude, agy, dsh` 可定位；`[待核实]` `[人工]` 各自 ACP 握手与权限实测 | 本机 PATH 缺 `claude-agent-acp`，当前 `claude` 只对应既有只读 CLI 兜底 |

### 1.2 本次执行禁区快照（不可突破）

> 完整规则见 [通用工程与表达底线.md](../../.agents/rules/通用工程与表达底线.md) 与 `.agents/rules/项目基线.md`。

- **M9 前置**：S1 依赖 M9 S3 权限引擎、S4a Agent 切换与摘要交接、S5 工作区入口、S6 审批和配置 UI。S3 手机端验收依赖 M9 S7。S4b 的模型能力接线在本计划 S15 交付。执行时核对 M9 账本和提交。
- **Git 红线**：按 `slice-auto` 仅本地提交；禁 `git push`、合并主干、强推、`git reset --hard`、无确认删除重要文件。
- **安全红线**：不打印/提交明文密钥、Token、私钥、真实生产 IP；provider 凭据只留在主力电脑 Worker，不写入 Hub 数据库或前端；附件不长期存 Hub。
- **保护禁区**：不删改 `.agents/skills/**`、`AGENTS.md`、`.agents/rules/项目基线.md` 业务红线；`.docs/NBot/原型/**` 只作视觉基线，严禁拷进 `apps/`；`../AICodingWorkFlow/coding_flow` 只读；不向目标项目写 `.agents/` 或 `AGENTS.md`。
- **范围红线**：本期聚焦现有原生适配与 Claude 持久 ACP。Agent 中途切换交接复用 M9 S4a。Antigravity Python SDK、WorkBuddy HTTP API/SDK、DeepSeek SDK 默认通道、T3 Code 级 worktree/PR/checkpoint UI、完整 OS 级沙箱见 §3.4；下一批候选见 [.docs/NBot/参考材料/后续优化清单.md](参考材料/后续优化清单.md)。
- **兼容红线**：旧 ACP 会话、旧审批卡、聊天/群聊/三层记忆/家庭隔离/备份的既有接口与页面全部保持可用；历史会话 `runtime_kind` 默认 `acp`，不静默改行为。
- **迁移红线**：0015 按 02 扩展原有表；持久化事件表用独立增量迁移，落点在 S1 细化并回写 02。保留历史数据和旧应用读取路径，迁移失败停止推进。

### 1.3 开工前对齐项

本节记录需要同步到 `.docs/NBot/02-NBot-Code原生适配器-方案设计.md` 的条款。阶段 4 前，按 01 已确认的产品规则和第 5 节的补充范围回写 02，并核对本计划 §4、§7、§8 的实施契约。按通道真实探测能力；证据不足时显示待验证或不可用原因。

| 回写位置 | 需确认并落盘的契约 | 最早验证切片 |
| --- | --- | --- |
| 02 §2、§6.2.3、§6.2.4 | 以 01 §3.6 为准定义新旧会话默认值、用户所选与实际生效权限。工作区外操作执行前拦截。只开放在目标宿主证实可兑现的模式。Cursor 交互式审批先验证本机 ACP，SDK 按实测开放模式。 | S2/S3、S6、S8、S13、S16 |
| 02 §2、§4 Q-04、§6.2.3–§6.2.5、§7 样例 5 | DeepSeek Harness ACP 验真实单次审批、逐轮取消、目标会话关闭及恢复，结构化提问留给支持的通道。SDK 审批和问答为显式协商能力，单独证明执行前绑定及进程级安全收尾后才开放。 | S8/S10/S12/S13/S14 |
| 02 §1、§2、§6.2.1–§6.2.5、§6.2.7、§6.3、§7 | 增补 Claude Code 持久 ACP。复用 S8 和 S1 的会话绑定，验证同一原生 ID 的多轮、Worker 重启续接、审批及安全收尾。旧 ACP 和只读 CLI 各自展示和验证。 | S16/S12/S14 |
| 02 §6.1、§6.2.1、§6.2.2、§6.2.5 | Hub 为持久事件分配会话游标。Worker 稳定事件 ID、待发缓冲与提交确认支持重发去重；已落库与仍未采集的事件有明确边界。补充首轮原生 ID 绑定、同会话单轮、历史补拉与原生续接。 | S1–S3 |
| 02 §6.2.1、§6.2.3、§6.2.5 | 按助手、运行时实现、Worker、账号配置和工作区绑定原生会话 ID。已有会话走既有绑定，明确尚未提交的请求如何回退、结果未知如何中断提示、跨通道如何摘要交接。 | S1–S3 |
| 02 §3、§6.2.1、§6.2.2、§7 | 能力目录支持会话级更新、类型化原生动作、结构化问答和有归属的事件。按版本、通道、宿主及权限标注支持状态。首个 Web 切片前按 Q-08 核对新增区域的正常、无数据和报错三态。 | S1、S3 |

实现参考采用固定版本的 [T3 Code Provider 设计](https://github.com/pingdotgg/t3code/blob/db982ed7f4ddab607432382cd5b49574cdb6d28d/docs/internals/03_providers.md#L19-L42)、[T3 Code 协议录制与生命周期测试](https://github.com/pingdotgg/t3code/blob/db982ed7f4ddab607432382cd5b49574cdb6d28d/docs/internals/03_providers.md#L56-L98) 和 [Orca 的通道续接约束](https://github.com/stablyai/orca/blob/f9f97b66f138ce45b00fa39b9473257de15b0ce2/docs/site/content/docs/agents/native-chat.mdx#L68-L114)。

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
| S1 | M1 统一底座 | 会话绑定、能力接口与事件持久化 | `packages/shared` + `apps/server` + `packages/worker` | §1.3；M9 S3/S4a/S5/S6 | 旧会话照常；模拟运行时可完成三轮并恢复；重复事件只入库一次；能查询通道及当前能力 | 自测通过 | 2026-12-09 · `0015_code_runtime.sql` 迁移、`code_session_events`/`code_questions` 建表；`runtimeContract` 4/4、`codeRuntimeFoundation` 1/1；typecheck/lint/build 通过；commit `805b1c2` |
| S2 | M2 Codex | Worker app-server 原生运行时 | `packages/worker` | S1 | 模拟 app-server 跑通 3 轮上下文、切模型/思考、审批、异步提问、取消、重启 resume；真实 Codex 探测冒烟 | 自测通过 | 2026-12-09 · `codexAppServerRuntime` 8/8（三轮/审批/提问/取消/重启 resume/不可用显式）；Mock fixture 回放；真机探测待人工复验 |
| S3 | M2 Codex | 首个桌面和手机真机闭环 | `apps/server` + `apps/web` | S2；M9 S7 | 真机三轮、切模型、区外审批、提问、断线补拉、恢复与可解释回退走通（02 黄金样例 1） | 自测通过 | 2026-12-09 · `codeRuntimeStream` 1/1（事件补拉/提问 409/provider optionId/分叉）、`codeRuntimeUi` 4/4；runtime 徽标、计划、用量、子代理、提问卡；真机闭环待人工 |
| S4 | M3 OpenCode | Worker server+SDK 运行时 | `packages/worker` | S3 | 锁定 OpenCode 版本并实测 HTTP/SSE；支持新建/恢复/fork、审批、用量、压缩和子会话 | 自测通过 | 2026-12-09 · `opencodeServerRuntime` 12/12（SSE/resume/fork/permission/usage/compaction/subagent/interrupt/版本门禁）；真实 v2.4.5 待人工复验 |
| S5 | M3 OpenCode | Hub + Web 端到端 | `apps/server` + `apps/web` | S3/S4 | 选模型/Agent、执行原生命令或技能、fork 会话、看审批 Diff、用量、压缩及子会话（02 黄金样例 2） | 自测通过 | 2026-12-09 · 能力目录驱动模型/Agent、用量/压缩/子会话、审批 Diff、`POST /sessions/:id/fork` + Web 分叉按钮、`codeRuntimeStream` 覆盖；原生命令/技能入口尚未接入（见 §5 记录） |
| S6 | M4 Cursor | 本机 ACP/SDK 通道验证与适配 | `packages/worker` | S3 | 主力机验证两个通道的权限和恢复；可用通道完成多轮；SDK 无法兑现的模式显示原因 | 自测通过 | 2026-12-09 · `cursorSdkRuntime` 8/8（多轮/resume/模型/审批/取消/进程回收/SDK 缺失 fail-closed）；`@cursor/sdk` 未安装，真机待复验 |
| S7 | M4 Cursor | Hub + Web 端到端 | `apps/server` + `apps/web` | S3/S6 | 展示实际通道，能审批、恢复或明确提示摘要续接；验证已获支持的 SDK 能力及安全回退（02 黄金样例 3） | 自测通过 | 2026-12-09 · 通用 `CodeRuntimeBadge` 展示 native/ACP/fallback 与原因、模型选择沿用 M9 弹层；`codeRuntimeUi` 覆盖 fallback；真机 SDK 能力待复验 |
| S8 | M5 ACP 深适配 | Worker ACP 通用层 + agy/dsh | `packages/worker` | S3 | agy 验模型/模式、图片和提问；dsh ACP 验模型/思考强度、单次审批、取消、关闭及原生续接 | 自测通过 | 2026-12-09 · `acpRuntime` 8/8（三轮/resume/权限/elicitation/取消/关闭回放/dsh automation-only）；真机 agy/dsh 待人工 |
| S9 | M5 ACP 深适配 | Worker WorkBuddy tool proxy | `packages/worker` | S8 | `codebuddy --acp` 的 fs 读/写、终端、commands、config options、Agent Teams、按 session id 恢复（模拟验收） | 自测通过 | 2026-12-09 · `workbuddyRuntime` 5/5（fs 读写/拒绝零改动/路径穿越/终端执行/缺失显式）；已安装官方 `@tencent-ai/codebuddy-code@2.190.0`，真实 `codebuddy-acp-server@0.2.0-beta.16` 完成 ACP 握手/session-new，回读 21 模型/7 权限模式/8 思考档；真实 prompt 当前上游返回 `end_turn` 无文本并报 `Accessed finalOutput before agent run is completed`，commands/config/团队与真实写入待上游修复后复验 |
| S10 | M5 ACP 深适配 | Hub + Web 三助手统一接入 | `apps/server` + `apps/web` | S3/S8/S9 | 按各自通道展示能力；dsh 默认 ACP 可审批和停止；WorkBuddy 命令、配置、团队事件可用；真实图片在 S11 验收 | 自测通过 | 2026-12-09 · 通用提问/审批/徽标/能力目录已接入；WorkBuddy 命令、配置与 Agent Teams 的原生 UI 入口尚未接入（见 §5 记录）；dsh 默认 ACP 保持可用 |
| S11 | M6 横切能力 | 附件 + 工作流目录 | `packages/worker` + `apps/server` + `apps/web` | S3/S5/S7/S10 | 真实图片和文件可按能力发送，项目目录零污染；覆盖 Cursor、agy 及工作流切换（01 样例 4、02 样例 4 图片部分） | 自测通过 | 2026-12-09 · `attachments` 7/7 + `workflowBundleMount` 3/3；Hub 附件中转、Web 选择/上传/移除、Worker `%NBOT_HOME%/attachments`；真实图片传输与真机零污染待人工复验 |
| S12 | M6 横切能力 | 多助手恢复、断线补拉与空闲回收 | `packages/worker` + `apps/server` + `apps/web` | S3/S5/S7/S10/S16 | 各通道独立验证恢复和补拉；Claude 重启后保留原上下文，dsh ACP 分别验证停止本轮和关闭会话 | 自测通过 | 2026-12-09 · `SessionManager` 30 分钟空闲/审批保活/断线清理、Hub 游标补拉与 eventId 去重、`code.session_ref` 早期绑定；多通道真机重启待人工 |
| S13 | M7 可选能力 | dsh SDK 观测与交互（默认关闭） | `packages/worker` + `apps/server` + `apps/web` | S8/S10/S12 | SDK 单独验证审批、结构化提问、子代理事件和进程收尾；门禁未通过时显示具体原因，ACP 可继续使用 | 自测通过 | 2026-12-09 · `dshSdkRuntime` 3/3：默认 `DSH_SDK_DISABLED`，门禁缺项逐项原因，缺已验证 worker 入口不报告可用；ACP 默认链路不受影响 |
| S14 | M8 交付 | 7 助手真机矩阵、兼容回归与文档 | 全仓 | S1–S12、S16；S13 启用则实测，否则验禁用状态 | 逐助手验证权限和实际能力；Claude 持久 ACP 和 dsh ACP 必验；完成迁移、回归与手机端验收 | 受阻 | 2026-12-09 · 自动化全绿（worker 12 文件/67 用例、server 18 文件/31 用例、web 19 文件/81 用例）；Claude ACP 真实握手与只读提示通过，CodeBuddy 真实 prompt 仍有上游 `finalOutput` 问题；`@cursor/sdk` 未安装，7 助手真机矩阵、真实图片、手机/桌面与真实 PostgreSQL 16 未完成 |
| S15 | M9 补充 | M9 S4b 模型能力/思考强度接线 | `packages/worker` + `apps/server` + `apps/web` | S14（原生能力稳定后） | 用原生能力目录渲染模型/思考强度/权限，取不到显示默认或不可用原因，不伪造 | 自测通过 | 2026-12-09 · Worker 探测合并 `AgentCapabilities` 到 agents_status；Hub `GET /agents/:id/capabilities` 与模型/强度校验沿用；Web 模型弹层复用能力目录，空态/原因可见；7 助手真机回归并入 S14 |
| S16 | M10 Claude Code | 持久 ACP 与真实续接 | `packages/worker` + `apps/server` + `apps/web` | S8 | 同一 Claude 原生会话多轮派活，重启 Worker 后按原生 ID 继续，审批按实际权限显示与执行 | 自测通过 | 2026-12-09 · `createClaudeAcpRuntime` + `acpRuntime` 8/8（三轮/resume/审批/关闭回放）；已安装官方 `@agentclientprotocol/claude-agent-acp@0.115.1`，`claude` 2.1.337 已登录；真实 ACP 握手/session-new/能力回读通过，只读提示返回 `OK`。同一原生 ID 多轮、Worker 重启续接与真实审批仍待人工复验 |

执行按依赖排序。S8 完成后可执行 S16。S12、S14 均以 S16 为前置，S15 仍在 S14 之后。

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | 全自动批次已完成 S1–S13、S15、S16 的代码与自动化自测；S14 因本机缺少 `codebuddy`、`claude-agent-acp` 与真机矩阵条件登记 `受阻` |
| 当前验收状态 | `待人工测试`（S1–S13/S15/S16）；S14 `受阻` |
| 当前关联审查报告状态 | `未触发`（可运行 `wf-review` 做双轴终审） |
| 本轮改动摘要与人工前置项 | 原生运行时（Codex/OpenCode/Cursor/ACP/WorkBuddy/Claude/dsh 门禁）、持久事件与补拉、能力目录、提问卡、运行时徽标、计划/用量/子代理、附件中转、OpenCode 分叉、Agent 切换兼容；人工前置：安装并登录 `codebuddy`、`claude-agent-acp`，准备真实 7 助手与手机/桌面矩阵 |
| 已启用外部降级占位 / 遗留说明 | Cursor SDK 未安装（fail-closed 回退 ACP）；dsh SDK 默认关闭（门禁未通过）；Claude `claude-agent-acp@0.115.1` 已安装并完成真实 ACP 握手/只读提示；WorkBuddy 官方 CLI 已安装并完成真实 ACP 握手/能力回读，但 prompt 文本为空且上游报 `finalOutput` 错误，待复验；WorkBuddy 命令/配置/Agent Teams 与 OpenCode 命令/技能的原生 UI 入口尚未接入；02 §1.3 的回写与真实通道证据随 S14 补齐 |
| 下一轮续跑入口 | S14 真机矩阵与 02 §1.3 回写；随后按 §5 记录补齐 OpenCode 命令/技能与 WorkBuddy 命令/配置/团队 UI |
| 更新日期 | 2026-12-09 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

### 3.1 数据对象、接口、命令与模块

| 来源类型 | 条目（功能规则 / 数据结构 / 接口或命令 / 模块） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 数据结构 | `code_sessions.runtime_kind` varchar(32) default `acp` + 索引 | S1 | 02 §6.1；历史行默认 `acp` |
| 数据结构 | `code_sessions.provider_meta`、`external_session_ref` | S1/S2/S16 | 02 §6.1、§6.2.5；持久化通道绑定及外部 ID，凭据留在 Worker |
| 数据结构 | 持久化会话事件、Worker 待发记录 | S1 存储 / S3 串通 / S12 多通道验证 | §1.3；稳定事件身份、Hub 游标、持久化确认和去重 |
| 数据结构 | `code_messages.attachments` jsonb default `[]` | S1 建列 / S11 读写 | 02 §6.1；S1 不做附件业务验收 |
| 数据结构 | `code_approvals.provider_req_id` varchar(128) + 索引 | S1 建列 / S3 写入 | 02 §6.1；与 `worker_req_id` 区分 |
| 数据结构 | `code_approvals.provider_option_id` varchar(128) | S1 建列 / S3 写入 | 02 §6.1；保留 provider 原始选项 |
| 数据结构 | `code_approvals.options_json` jsonb default `[]` | S1 建列 / S3 写入 | 02 §6.1；保留 kind/label，不只挑第一个 allow |
| 数据存储 | 附件落盘 `%NBOT_HOME%/attachments/<sessionId>/<uuid>` | S11 | 02 §6.1；不写目标仓库，Hub 只临时中转 |
| 接口 | `AgentRuntime` / `AgentSession` / `SessionOptions` / `TurnInput` | S1 | 02 §6.2.1；所有 provider 统一实现 |
| 接口 | `AgentEvent` 通用事件、会话级更新、类型化原生扩展 | S1 定义 / S3/S5/S7/S10/S13 消费 | 02 §6.2.1、§1.3；Worker 标记事件来源，Hub 落库时分配游标 |
| 接口 | `code.run_turn` 新增 `runtimeKind/sessionRef/model/reasoningEffort/permissionMode/attachments/workflowSkill` | S1 协议 / S3/S5/S7/S10 使用 | 02 §6.2.2；缺省按 agentId/会话值 |
| 接口 | `code.stream` 结构化事件、来源标识、持久化游标与补拉 | S1 协议 / S3 首次闭环 / S5/S7/S10/S12/S13 复用 | 02 §6.2.2、§1.3；兼容旧消息流 |
| 接口 | 能力接口和会话级能力更新 | S1 契约 / S3/S5/S7/S10 使用 | 02 §6.2.2、§1.3；被动查询，离线或未知附原因 |
| 接口 | 类型化原生动作与会话配置 | S1 契约 / S3 Codex 问答 / S5 OpenCode 命令、技能、fork / S10 WorkBuddy 命令、配置、团队 | 02 §6.2.1、§7；用户入口、原生响应和回读证据 |
| 接口 | `POST /api/v1/code/sessions/:id/attachments` | S11 | 02 §6.2.2；multipart 或 base64 |
| 接口 | `POST /api/v1/code/questions/:id/answer` | S3 建立 / S10/S13 按各 Agent 和通道能力复用 | 02 §6.2.2；保持原生请求归属，断线关闭失效请求 |
| 接口 | `POST /api/v1/code/approvals/:id/decision` 扩展 `optionId/feedback` | S3 建立 / S10/S13/S16 按各通道复用 | 02 §6.2.2；禁止超时自动批准 |
| Provider 契约 | Codex `thread/start`、`thread/resume`、`thread/fork`、`turn/start`、审批、异步提问、`turn/interrupt`、`model/list` | S2/S3 | 02 §6.2.3；锁版本 + 健康检查 + ACP 回退 |
| Provider 契约 | OpenCode 版本化 HTTP/SSE、会话、fork、权限、模型/Agent/命令/技能 | S4/S5 | §1.3、02 §6.2.3；v2.4.5 核对 `permission.asked` / `session.permission.reply`；每线程服务隔离 |
| Provider 契约 | Cursor 本机 ACP、SDK 各自的多轮、模型、续接和实测权限 | S6/S7 | §1.3；各通道独立验收，回退遵守会话绑定 |
| Provider 契约 | ACP 生命周期、审批、配置、按 Agent 声明的交互能力 | S8/S9/S10/S16 | 02 §6.2.3、§1.3；agy、WorkBuddy 和 Claude 复用通用层，按各自握手声明启用 |
| Provider 契约 | dsh ACP（默认）模型/思考、单次审批、取消、关闭及续接 | S8/S10/S12/S14 | 固定版 `0.2.2-rc.5`；结构化提问、原生模式选择和旧历史重放由能力矩阵标记不可用 |
| Provider 契约 | dsh SDK（可选）审批、结构化问答、子代理事件、进程级收尾 | S13/S14 | 按握手协商；默认关闭，权限和断线收尾待证明时保持禁用 |
| Provider 契约 | Claude Code 持久 `claude-agent-acp`、原生 ID、恢复及审批 | S16/S12/S14 | 上层 `runtimeKind='acp'`；以实际实现、账号配置、Worker、工作区和原生 ID 做绑定 |
| 权限映射 | 用户所选权限、实际权限、原因与通道适用范围 | S1/S2/S4/S6/S8/S9/S13/S16 / S14 回归 | 01 §3.6、§1.3；仅提供已验证、可兑现的模式 |
| 权限边界 | 区外操作在执行层暂停，由 NBot 审批、记审计 | S1/S2/S4/S6/S8/S9/S13/S16 | 02 §6.2.4 / Q-06；逐通道验证区内、区外、只读、撤销和断线 |
| 审批规则 | `allow_always` 仍由 NBot 按工作区+工具+标准化路径+完整命令精确匹配 | M9 S3（外部前置）/ S3/S5/S7/S10 复用 | 02 §6.2.4；不把 provider 宽泛 allow 规则直接透传 |
| 会话生命周期 | `SessionManager` 单会话单轮次、断线收尾、确实空闲 30 分钟后回收 | S1/S3 基础 / S12 覆盖各通道 | 02 §6.2.5、§1.3 |
| 会话恢复 | 原生续接、历史补拉、摘要交接 | S2/S3/S4/S6/S8/S9/S12/S16 | 绑定相同时尝试原生续接；失效显示原因，重复历史去重 |
| 工作流 | 解压到 `%NBOT_HOME%/workflows/coding_flow/<bundleVersion>/`，只读挂载；不支持额外目录则完整文本注入 | S11 | 02 §6.2.6；零污染 |
| 附件 | Hub 临时接收 → Worker 落盘 → 按 provider 能力传 native image/resource 或绝对路径 | S11 | 02 §6.2.6；不复制进项目、不长期存 Hub |
| 认证 | Codex/OpenCode/Cursor/Antigravity/dsh/WorkBuddy/Claude Code 本机凭据 | S2/S4/S6/S8/S9/S13/S16 + S14 人工 | 02 §6.2.7；OAuth 只在主力电脑浏览器，凭据不上传 Hub |
| 模块 | `packages/worker/src/runtime/types.ts`、`sessionManager.ts`、`eventNormalizer.ts`、`approvalRouter.ts` | S1 | 02 §6.3；运行时统一层 |
| 模块 | `workflowBundle.ts`、`attachments.ts` | S11 | 02 §6.3；零污染与附件 |
| 模块 | `acpRuntime.ts`、`codexAppServerRuntime.ts`、`opencodeServerRuntime.ts`、`cursorSdkRuntime.ts` + `cursorSdkWorker.ts`、`dshSdkRuntime.ts` | S2/S4/S6/S8/S13 | 02 §6.3；旧 `adapters/*` 保留为 ACP 回退 |
| 模块 | `packages/worker/src/runtime/claudeAcpRuntime.ts`、共享 ACP 层和运行时注册 | S16 | 绑定 Claude 持久 ACP，与旧 ACP 和只读 CLI 区分实际路由 |
| 模块 | `packages/shared/src/code.ts`、`apps/server/src/db/schema/*`、`0015_code_runtime.sql`、`routes/code.ts`、`workerHub.ts` | S1 | 02 §6.3；Hub/Worker 协议与迁移 |
| 模块 | `CodeThread.tsx`、`ApprovalDiffCard.tsx`、新增 `CodeRuntimeBadge.tsx`、`CodePlanPanel.tsx`、`CodeQuestionCard.tsx`、`CodeUsageBadge.tsx` | S3/S5/S7/S10/S11 | 02 §6.3；前端复用 |

### 3.2 页面 / 交互覆盖

| 来源 | 页面 / 视图 | 用户看到/点到什么 | 归属切片 |
| --- | --- | --- | --- |
| 02 §3 | 新会话页 | 工作区、Agent、模型、思考强度、权限、工作流；runtime 徽标（原生/ACP/回退）；空态「该助手未提供模型列表，使用默认模型」；报错显示具体原因 | S3/S5/S7/S10 |
| 02 §3 | Code 会话页 | 消息流、工具调用、计划/待办、真实 Diff、命令全文、用量、子代理、附件 | S3/S5/S7/S10/S11 |
| 02 §3 | 审批卡 | 操作类型、路径、命令、Diff 与原生选项按实际通道提供；断线关闭失效请求 | S3/S10/S13/S16 |
| 02 §3 | 提问卡 | 原生支持时展示问题组、选项、自定义回答与结束原因；dsh ACP 权限卡单列，SDK 问答按协商能力展示 | S3/S10/S13 |
| 02 §3 | 模型/权限弹层 | 模型、思考强度、权限模式、当前 runtime；不支持组合禁用并说明 | S3/S5/S7/S10 |
| 01 §6 样例 2 | 手机远程派活 / 同目录多会话 / 逐次审批 | 离线禁用、并发提醒、批准前零改动、三端同步 | S3/S5/S7/S10/S16/S14 |
| 01 §6 样例 4 | 内置工作流零污染 | 下拉默认自动分流、10 项描述、随时切换、项目目录不被写 `.agents`/`AGENTS.md` | S11/S14 |
| 01 §6 样例 5 | M9 工作区改版回归 | 模式切换、完全访问、区外三选一、总是允许/撤销、Agent 切换、手机端 | M9 已完成部分 + S14 回归 |
| 01 §6 失败样例 | 离线 / 拒绝 / 久未回应 / 语音故障 | 离线禁用、拒绝零改动、10 分钟不自动批准、语音人话兜底 | S1/S3/S12/S14 |

### 3.3 黄金验收样例映射

| 样例 | 关键断言 | 归属切片 |
| --- | --- | --- |
| 02 §7-1 Codex | 同一 NBot 会话连续 3 轮不丢上下文；切模型/effort；审批显示完整命令；Worker 重启后 `thread/resume` 继续 | S2/S3 |
| 02 §7-2 OpenCode | session resume/fork；模型/agent；permission diff；命令/技能；usage/compaction；子会话可见 | S4/S5 |
| 02 §7 样例 3 Cursor | 按 S6 真机证据支持多轮、模型、Diff、权限和恢复；SDK 不可用时显示实际回退状态和原因 | S6/S7 |
| 02 §7-4 Antigravity | 官方 `agy acp`；resume；模型/思考；提问；权限；真实图片传输 | S8/S10；图片 S11 |
| 02 §7-5 dsh | ACP 真机验模型/思考、单次审批、逐轮取消、关闭及同原生 ID 续接；SDK 按协商结果独立验审批、结构化提问、子代理和进程收尾 | S8/S10/S12/S13/S14 |
| 01 §6 样例 2 · Claude Code 补充 | 持久 ACP 实际派活，同一原生 ID 多轮和重启续接，原生审批、拒绝与断线收尾 | S16/S12/S14 |
| 02 §7-6 WorkBuddy | `codebuddy --acp`；tool proxy fs 读写/终端；commands；config options；Agent Teams；按 session id 恢复 | S9/S10 |
| 01 §6 样例 1 | Chat 语音派活与三层隐私绝对隔离；不属本计划新增范围；S14 回归既有 `chatDmAndVoice`/`memoryIsolation` | S14 |
| 01 §6 样例 2 | 7 助手可用、同目录多会话并行、逐次审批、批准前零改动 | S3/S5/S7/S10/S16/S14 |
| 01 §6 样例 3 | 群聊模式 B/C、沉默跳过、防烧钱硬打断；不属本计划新增范围；S14 回归既有 `groupOrchestrator`/`groupCollabUi` | S14 |
| 01 §6 样例 4 | 工作流免命令触发、随时切换、clean-repo 零污染 | S11/S14 |
| 01 §6 样例 5 | M9 工作区/权限/规则/Agent 切换/手机端回归 | M9（外部前置）+ S14 |
| 01 §6 失败样例 | 离线拦截、拒绝零改动、久未回应不自动批准、语音人话兜底 | S1/S3/S12/S14 |
| 01 §6 补充场景 | 新成员冷启动空态、被移除成员/越权访问拦截；不属本计划新增范围；S14 回归既有 `authShell`/权限测试 | S14 |

### 3.4 明确不纳入本计划（02 §1 非目标 / 已拍板降级）

| 条目 | 处理 | 依据 |
| --- | --- | --- |
| Antigravity Python SDK 侧车 | 不纳入；agy 走官方 ACP | 02 §1 非目标 |
| WorkBuddy HTTP API / Agent SDK / `--serve` daemon | 不纳入；本期只做 `--acp` 深适配 | 02 §1 非目标 / Q-05 |
| DeepSeek SDK 作为默认通道 | S13 为可选观测与交互通道，默认关闭，按 S13 的门禁启用 | 02 §1 非目标 / Q-04 |
| T3 Code 级 worktree / PR / checkpoint UI | 不纳入 | 02 §1 非目标 |
| 完整 OS 级沙箱 | 不纳入；工作区外以 provider 原生 sandbox/permission 为执行层 | 02 §1 非目标 / Q-06 |
| Agent 中途切换交接 | 复用 M9 S4a；S14 验 Codex→Claude 摘要交接 | 02 §1 非目标 / M9 03 |
| Claude Code 扩展操作 | 本期 S16 聚焦持久 ACP、多轮、续接和审批；额外原生操作按后续优化清单排期 | §1.3、§8 S16 |
| Chat / 群聊 / 三层记忆 / 家庭隔离 / 备份 | 不新增、不改既有接口；S14 回归既有自动化与页面测试 | 01 既有需求；02 §1 明确只改 Code 工作台 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

> **通用执行约定**：每个切片开始前先读本切片「必读上下文」点名章节；每片完成后立即回写 2.1 账本与 2.2 断点记录；每个 M 分组收尾跑一次 `npm run typecheck && npm run lint && npm run build`；测试按文件分批运行，避免本机 PGlite OOM。
> **字段表约定**：共享 DTO 的字段在 S1（运行时/协议）与 S3（事件/提问/审批）逐字段定义；后续切片引用这些定义，只列切片特有字段。复合行表示一个操作契约，不改变 `02` 的字段名/类型。

### S1 M1 统一底座：会话绑定、能力接口与事件持久化

1. **交付结果（人话）**：旧会话照常。用模拟运行时验证三轮和恢复，能查询会话实际通道与能力，重发事件时历史只记一份。
2. **范围与依赖**：仓库/目录 `.`（`packages/shared`、`apps/server`、`packages/worker`）｜数据结构：0015、独立事件增量迁移与 Worker 持久待发记录｜前置依赖：§1.3、M9 S3/S4a/S5/S6。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §5 Q-01、§6 失败样例
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.1、§6.2.1、§6.2.2、§6.2.4、§6.2.5、§6.3
   - 承接计划：`.docs/NBot/03-NBot-M9-Code工作区改版-实现切片计划.md` → S1/S2/S3/S4a/S5/S6；M9 S4b 对应本计划 §7 S15。
   - 代码参考（老项目）：`packages/shared/src/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/db/schema/approvals.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/ws/workerHub.ts`、`packages/worker/src/client.ts`、`packages/worker/src/adapters/acpBase.ts`、`apps/server/tests/codePermissions.test.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 共享契约 | `packages/shared/src/code.ts` → `RuntimeKind`、`AgentCapabilities`、`AgentEventDto`、附件/提问/审批选项 DTO | 被 Worker、Hub、Web 共用；不引入 provider 私有类型 |
     | 数据库迁移 | `apps/server/drizzle/0015_code_runtime.sql`、独立事件迁移 | 0015 保留原有列扩展；事件表按会话和事件身份唯一；旧应用可读历史 |
     | Drizzle 映射 | `apps/server/src/db/schema/code.ts`、`approvals.ts` | 与 0015 字段同步；旧字段保留 |
     | Hub 能力接口 | `apps/server/src/routes/code.ts` → `GET /api/v1/code/agents/:agentId/capabilities` | 读 Worker 缓存；不创建会话；provider 不支持返回默认 + 原因 |
     | Hub 协议 | `apps/server/src/ws/workerHub.ts` → `code.stream` / `code.run_turn` | 新增事件类型与 seq；透传运行时字段；旧 ACP 兼容 |
     | 运行时契约 | `packages/worker/src/runtime/types.ts` → `AgentRuntime`、`AgentSession`、`SessionOptions`、`TurnInput` | 统一 provider 生命周期；不依赖具体 provider |
     | 会话管理 | `packages/worker/src/runtime/sessionManager.ts` → `SessionManager` | `nbotSessionId -> AgentSession`、单 turn、空闲回收、断线清理 |
     | 事件归一 | `packages/worker/src/runtime/eventNormalizer.ts` → `normalizeAgentEvent` | 映射通用事件并保留原生归属；游标由 Hub 分配 |
     | 运行时注册 | `packages/worker/src/runtime/index.ts` → `createRuntimeRegistry` | 按 Agent 和实现标识选路；区分官方 ACP、旧 ACP 和只读 CLI |
     | Worker 接线 | `packages/worker/src/client.ts`、Worker 数据目录的持久待发记录 | 通过 SessionManager 运行；新协议重发未确认事件，旧协议走现行路径 |
     | 测试 | `packages/worker/tests/runtimeContract.test.ts`、`apps/server/tests/codeRuntimeFoundation.test.ts` | Mock 运行时契约、迁移/能力接口/seq |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `RuntimeKind` | `runtimeKind` | `'acp' / 'codex-app-server' / 'opencode-server' / 'cursor-sdk' / 'dsh-sdk'` | 保留兼容分类。界面和路由读取实际实现及通道，明确显示只读 CLI；历史缺绑定行走旧实现 | `6.1` / §1.3 |
     | `code_sessions.runtime_kind` | `runtime_kind` | varchar(32) not null default `acp` | 建索引 `idx_code_sessions_runtime`；不删旧列 | `6.1` |
     | `code_sessions.provider_meta` | `provider_meta` | jsonb not null default `{}` | 只存 provider 版本/认证状态/模型缓存/元数据；严禁存 token | `6.1` |
     | `code_messages.attachments` | `attachments` | jsonb not null default `[]` | S1 只建列；S11 再做读写、大小/类型/路径穿越校验 | `6.1` |
     | `code_approvals.provider_req_id` | `provider_req_id` | varchar(128) null | 建索引 `idx_code_approvals_provider_req`；与 `worker_req_id` 区分 | `6.1` |
     | `code_approvals.provider_option_id` | `provider_option_id` | varchar(128) null | 保留 provider 原始 optionId；可空 | `6.1` |
     | `code_approvals.options_json` | `options_json` | jsonb not null default `[]` | 保留 kind/label；不裁剪、不只挑第一个 allow | `6.1` |
     | `AgentRuntime` | `id` | `CodeAgentId` | 必填；与 `agentId` 一致 | `6.2.1` |
     | `AgentRuntime` | `runtimeKind` | `RuntimeKind` | 必填；实现类固定 | `6.2.1` |
     | `AgentRuntime` | `detect` | `() => Promise<RuntimeStatus>` | 失败返回 ready=false + reason | `6.2.1` |
     | `AgentRuntime` | `openSession` | `(opts: SessionOptions) => Promise<AgentSession>` | cwd 过 PathGuard；失败显式错误 | `6.2.1` |
     | `AgentRuntime` | `resumeSession` | `(ref: string, opts: SessionOptions) => Promise<AgentSession>` | ref 为空/失效显式错误；不静默新建 | `6.2.1` |
     | `AgentRuntime` | `listCapabilities` | `() => Promise<AgentCapabilities>` | 失败返回默认 + 原因 | `6.2.1` |
     | `AgentSession` | `externalRef` | `string` | 必填；provider thread/session id | `6.2.1` |
     | `AgentSession` | `send` | `(input: TurnInput) => AsyncIterable<AgentEvent>` | 单活动轮次；轮次外子任务、异步提问走会话级事件 | `6.2.1` / §1.3 |
     | `AgentSession` | `respondApproval` | `(reqId: string, decision: ApprovalDecision) => Promise<void>` | 保留 provider optionId；拒绝/断线零改动 | `6.2.1`/`6.2.4` |
     | `AgentSession` | `respondQuestion` | `? (reqId: string, answer: QuestionAnswer) => Promise<void>` | 可选；无提问返回 not found；断线拒绝 | `6.2.1` |
     | `AgentSession` | `cancel` | `() => Promise<void>` | 必填；停当前 turn | `6.2.1` |
     | `AgentSession` | `close` | `() => Promise<void>` | 必填；回收进程树；保留 externalRef | `6.2.1` |
     | `SessionOptions` | `cwd` | `string` | 必填；必须过 PathGuard | `6.2.1` |
     | `SessionOptions` | `model` | `string` | 可空；缺省用 provider 默认 | `6.2.1` |
     | `SessionOptions` | `reasoningEffort` | `string` | 可空；缺省用 provider 默认 | `6.2.1` |
     | `SessionOptions` | `permissionMode` | `'full' / 'approval' / 'readonly'` | 新协议必传实际权限；历史会话沿用原值；旧协议按已存策略兼容。新会话默认选择按 01 §3.6 | `6.2.1` / §1.3 |
     | `SessionOptions` | `mcpServers` | `unknown[]` | 默认空；provider 不支持时显式提示 | `6.2.1` |
     | `SessionOptions` | `additionalDirectories` | `string[]` | 默认空；工作流目录只读挂载 | `6.2.1` |
     | `SessionOptions` | `workflowBundleDir` | `string` | 可空；NBot 数据目录 | `6.2.1` |
     | `SessionOptions` | `attachmentsDir` | `string` | 可空；NBot 数据目录 | `6.2.1` |
     | `TurnInput` | `text` | `string` | 正文或有效附件至少一项；纯图片按通道能力受理（S11 验证） | `6.2.1` |
     | `TurnInput` | `attachments` | `AttachmentMeta[]` | 默认空；S11 完整校验 | `6.2.1` |
     | `TurnInput` | `workflowSkill` | `WorkflowSkillId` | 必填；沿用现有 | `6.2.1` |
     | `TurnInput` | `systemContext` | `string` | 可空；不写目标项目 | `6.2.1` |
     | `AgentEvent` | `kind` | 判别联合 | 保留 02 通用事件；Diff 从工具事件投影，为上下文压缩、能力变化等定义类型化事件 | `6.2.1` / §1.3 |
     | `AgentEvent` | `eventId` | `string` | 重发时保持同一标识 | §1.3 |
     | `AgentEvent` | `runId` | 标识 | 关联原生与 NBot 轮次；会话级事件有明确来源绑定 | §1.3 |
     | `AgentEvent` | `providerItemId` | 标识 | 保留原生操作及请求关联 | §1.3 |
     | `AgentEvent` | `parentId` | 标识 | 父任务或父 Agent；后台事件按原归属更新 | §1.3 |
     | 能力目录 | `actions` | 有版本的类型化操作描述 | 按通道、版本、宿主、权限声明支持、待验证或不可用；会话启动后可更新 | §1.3 |
     | 运行时绑定 | Agent、实现、Worker、账号配置、工作区 | 标识组合 | 与原生 ID 同步持久化；旧无绑定行走旧适配器；凭据仅留 Worker | §1.3 |
     | `GET capabilities` | `refresh?` | `boolean` | 可选；不创建会话 | `6.2.2` |
     | `GET capabilities` | `models[]` | `CodeAgentModelDto[]` | 可为空；空态显示默认 | `6.2.2` |
     | `GET capabilities` | `modes[]` | `string[]` | 可为空；按 provider 能力 | `6.2.2` |
     | `GET capabilities` | `efforts[]` | `string[]` | 可为空；按 provider 能力 | `6.2.2` |
     | `GET capabilities` | `runtimeKind` | `RuntimeKind` | 必填；与 Worker 缓存一致 | `6.2.2` |
     | `GET capabilities` | `reason` | `string` | 可选；provider 不支持/失败原因 | `6.2.2` |
     | `code.run_turn` | `runtimeKind` | `RuntimeKind` | 已有会话按实际绑定；新会话按通道支持和所选权限选路 | `6.2.2` / §1.3 |
     | `code.run_turn` | `sessionRef` | `string` | 绑定相同才尝试原生续接；失效或不匹配时提示可用的继续方式 | `6.2.2` / §1.3 |
     | `code.run_turn` | `model` | `string` | 可选；缺省用会话值 | `6.2.2` |
     | `code.run_turn` | `reasoningEffort` | `string` | 可选；缺省用会话值 | `6.2.2` |
     | `code.run_turn` | `permissionMode` | `'full' \| 'approval' \| 'readonly'` | 可选；缺省用会话值 | `6.2.2` |
     | `code.run_turn` | `attachments` | `AttachmentMeta[]` | 可选；默认空 | `6.2.2` |
     | `code.run_turn` | `workflowSkill` | `WorkflowSkillId` | 必填；沿用现有 | `6.2.2` |
     | `code.stream` | `kind` | `plan \| diff \| usage \| question \| subagent \| approval_request`（新增） | 旧 5 类保留；本片先透传/落库 | `6.2.2` |
     | `code.stream` | `seq` | `number` | Hub 写事务为会话分配游标，提交后广播并 ACK；补拉使用持久游标 | `6.2.2` / §1.3 |

   Hub 幂等接收，重复事件返回原游标。Worker 先保存已采集的事件，收到提交回执后清理待发记录。新协议协商成功后开放重放。待发队列上限、保留期和超限提示写入 02，事件尚未被采集或超出可恢复边界时显示缺口。未知通知保留脱敏、限长诊断，未知审批路径拒绝放行。

5. **改动边界与禁区**：
   - S1 落共享契约、存储和模拟验收。Codex 实际运行时在 S2，首个客户端补拉闭环在 S3。文件范围见本片核心模块表。
   - 本片禁区：不实现任何 provider 原生协议（S2 起）；不改 M9 权限引擎与规则 UI；不动聊天/记忆/家庭隔离/备份；不写目标项目目录；不把附件长期存 Hub；不引入 Python sidecar。
6. **验收断言与测试接缝**：
   - **前提** 临时空库及含历史消息、会话、审批、规则的 0014 数据库，**操作** 分别迁移，再用旧应用读取升级库，**预期结果** 新字段和事件约束可用，旧数据和历史权限可读。
   - **前提** owner 已登录且 Worker 离线，**操作** 查询能力，**预期结果** 返回已知绑定和离线原因。非 owner 拒绝，非法 Agent 返回 400；后台查询不创建会话、不触发登录或项目 hooks/MCP。
   - **前提** Mock 运行时已注册，**操作** `openSession` → 连续 3 次 `send` → `close` → `resumeSession` → `send`，**预期结果** 3 轮上下文保留；seq 从 1 单调递增；恢复后 `externalRef` 不变；无重复事件。
   - **前提** 审批请求已发出，**操作** `respondApproval('allow_once')` / `reject`，**预期结果** 仅在 allow 时放行；无任何超时自动批准；断线时全部挂起审批以 abort 结束。
   - **前提** 旧 ACP 会话测试，**操作** 运行 `workerCore.test.ts` / `codeCore.test.ts`，**预期结果** 既有用例全部通过，不回归。
   - **前提** 首轮拿到原生 ID、Hub 已提交事件但 ACK 丢失，**操作** 重启 Worker 并重发，**预期结果** 原生 ID 已在可用时尽早保存，重复事件只有一个游标，可补发未确认事件。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` 执行目录 `.`：`npm run typecheck` → 通过标准：全工作区零类型错误、退出码 0（2026-12-09 已通过，新代码需再次通过）。
   - `[已核实]` `[自动]` 执行目录 `.`：`npm run lint` → 通过标准：零阻塞错误、退出码 0。
   - `[待核实]` `[自动]` 执行目录 `.`：`npx vitest run packages/worker/tests/runtimeContract.test.ts apps/server/tests/codeRuntimeFoundation.test.ts` → 通过标准：全部通过；PGlite 按文件单实例运行，避免 OOM。
   - `[待核实]` `[自动]` `.`：在隔离的测试配置中分别执行 `npm run db:migrate`；日志显示预期 PGlite 或 PostgreSQL 16 驱动，新迁移应用，0014 数据和应用回退读取均通过。
   - 收尾：贴新鲜输出、按规范补齐业务代码中文注释、即时回写 2.1 账本。

### S2 M2 Codex：Worker app-server 原生运行时

1. **交付结果（人话）**：Codex 通过官方 app-server 保留原生上下文。按所选权限暂停相关操作，可切模型、回答中途提问和停止任务。用模拟和实录验收协议，S3 验收整条真机链路。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无（复用 S1）｜前置依赖：S1。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1、§6.2.3（Codex 行）、§6.2.4（Codex 列）、§6.2.5、§6.2.7（Codex 行）、§7 样例 1；本计划 §1.3。
   - 代码参考：`packages/worker/src/adapters/acpBase.ts`、`packages/worker/src/client.ts`、`packages/worker/src/approvalGate.ts`、`packages/worker/tests/workerCore.test.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Codex 运行时 | `packages/worker/src/runtime/codexAppServerRuntime.ts` → `CodexAppServerRuntime` | 启动/健康检查 `codex app-server`；JSONL JSON-RPC；thread/turn；审批/提问；模型 |
     | JSONL RPC | `packages/worker/src/runtime/jsonlRpc.ts` → `JsonlRpcClient` | 行缓冲、请求/响应、通知、stderr 限长、进程树回收 |
     | 事件归一 | `packages/worker/src/runtime/codexEventNormalizer.ts` | `item/*`、`turn/*` → `AgentEvent`；保留 item id |
     | 注册 | `packages/worker/src/runtime/index.ts` | 注册 `codex-app-server`；ACP 回退入口显式 |
     | 测试 | `packages/worker/tests/codexAppServerRuntime.test.ts` + `tests/fixtures/mockCodexAppServer.mjs` | 模拟 3 轮、审批、提问、取消、重启 resume |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodexAppServerRuntime` | `runtimeKind` | `'codex-app-server'` | 固定值；能力接口返回 | `6.1`/`6.2.3` |
     | `openSession` | `thread/start` | JSON-RPC | cwd 必须过 PathGuard；返回 `externalRef=threadId` | `6.2.3` |
     | `resumeSession` | `thread/resume` | JSON-RPC | `externalRef` 失效时返回显式错误，不静默新建 | `6.2.3` |
     | `fork`（可选） | `thread/fork` | JSON-RPC | 可选能力；复制 thread；失败显式错误 | `6.2.3` |
     | `send` | `turn/start` | JSON-RPC | 仅一个活动 turn；`signal` 取消时发 `turn/interrupt` | `6.2.3` |
     | `respondApproval` | 命令、文件、已声明的通用权限审批 | provider 请求 | 保留 JSON-RPC 请求 ID 与原生决策。扩大的 provider 规则不作为 NBot 工作区规则执行 | `6.2.3`/`6.2.4` |
     | `respondQuestion` | 阻塞式交互请求、异步消息式提问 | provider 请求 | 阻塞式回原请求；异步式按会话投递后续消息；使用原生题目/选项 ID | `6.2.3` / §1.3 |
     | `cancel` | `turn/interrupt` | JSON-RPC | 必须停当前 turn；不杀整个 app-server（除非 close） | `6.2.3` |
     | `close` | 子进程退出 | 进程 | 回收进程树；保留 `externalRef` 供下次 resume | `6.2.5` |
     | `listCapabilities` | `model/list` + config | JSON-RPC | 失败返回默认模型 + 原因；不伪造模型 | `6.2.2` |
     | 权限映射 | 所选模式与实际生效模式 | provider sandbox 与审批策略 | 在锁定版本通过 §1.3 的执行前拦截验证。按需审批和自动评审各按实测语义暴露 | `6.2.4` / §1.3 |
     | 认证 | `~/.codex` / `CODEX_API_KEY` / `OPENAI_API_KEY` | 本机 | 复用本机凭据；不把 token 上传 Hub；失败显示具体原因 | `6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`codexAppServerRuntime.ts`、`jsonlRpc.ts`、`codexEventNormalizer.ts`、`runtime/index.ts`、测试与 fixture；约 6 个文件。
   - 本片禁区：不改 Hub/Web；不改旧 `adapters/codex.ts`（保留 ACP 回退）；不把 Codex token 写入日志；不自动批准；不实现 T3 worktree/PR。
6. **验收断言与测试接缝**：
   - **前提** Mock app-server 正常启动，**操作** 同一 thread 连续 3 个 `turn/start`，**预期结果** 第 2/3 轮能读到前文；`externalRef` 不变；事件 seq 单调。
   - **前提** 切换模型/effort，**操作** `send`，**预期结果** 请求参数包含新模型/effort；能力列表与 UI 返回值一致。
   - **前提** Mock 发出命令审批，**操作** 不决议 10 分钟（测试用短时钟验证无定时器）/ `reject`，**预期结果** 永不自动批准；拒绝后文件零改动；`allow_once` 后仅本次放行。
   - **前提** 录制帧包含多问题表单及原轮次已结束的异步问题，**操作** 分别回复，**预期结果** 阻塞式回复恢复对应轮次，异步答复走同会话的新消息路径；未支持的交互有明确收尾结果。
   - **前提** turn 刚提交、已经开始或卡在审批，**操作** 取消，**预期结果** 取消作用于原轮次；迟到的审批无法放行，关闭后原生续接按能力验证。
   - **前提** 关闭子进程后重启，**操作** `resumeSession(threadId)`，**预期结果** 上下文保留；若 provider 不支持则返回显式错误。
   - **前提** `codex app-server` 不可用，**操作** `detect` / `openSession`，**预期结果** 返回 `CODEX_APP_SERVER_UNAVAILABLE` 与原因，由 S3 按统一策略验证可用的回退或不可用状态。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts` → 通过标准：全部通过。
   - `[待核实]` `[人工]` `.`：固定实际 Codex 版本，录制脱敏初始化、三轮、区内/区外写与命令、拒绝和取消，覆盖锁定版本开放的通用权限请求与 MCP 表单，验证停止早于 turn started 时能收尾。需要登录或可用额度时登记 01 §5 Q-01。
   - 收尾：贴新鲜输出、回写账本。

### S3 M2 Codex：首个桌面和手机真机闭环

1. **交付结果（人话）**：桌面或手机新建 Codex 会话后，连续 3 轮对话不丢上下文；可以切换模型和思考强度；审批卡显示完整命令/真实 Diff；Codex 中途提问可以在卡片上回答；Worker 重启后自动恢复上次线程；会话顶部显示 `codex-app-server` 徽标；模型/计划/用量/子代理按真实事件展示。
2. **范围与依赖**：仓库/目录 `apps/server` + `apps/web`｜新建数据结构：无（复用 S1/S2）｜前置依赖：S2、M9 S7；新增区域三态先按 §1.3 核对。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §3、§6.2.2、§6.2.5、§6.3、§7 样例 1；本计划 §1.3。
   - 代码参考：`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/routes/codeApprovals.ts`、`apps/web/src/App.tsx`（`code.stream` 分支）、`apps/web/src/components/CodeThread.tsx`、`ApprovalDiffCard.tsx`、`WorkerStatusPopover.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Hub 事件及补拉 | `apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts` | 复用 S1 持久事件与游标；提供 owner 会话补拉和重连水位 |
     | Hub 能力/提问 | `apps/server/src/routes/code.ts` | `capabilities` 读 Worker 缓存；`POST /questions/:id/answer`；`code.run_turn` 新字段 |
     | Hub 审批 | `apps/server/src/routes/codeApprovals.ts` | 接收 `optionId/feedback`；映射 provider option；保持 fail-closed |
     | Web 主视图 | `apps/web/src/components/CodeThread.tsx` | 运行时徽标、计划面板、提问卡、用量、子代理、附件入口 |
     | Web 组件 | `apps/web/src/components/CodeRuntimeBadge.tsx`、`CodePlanPanel.tsx`、`CodeQuestionCard.tsx`、`CodeUsageBadge.tsx` | 新增展示组件；不复制 M9 原型 HTML |
     | Web 状态 | `apps/web/src/App.tsx`、`apps/web/src/lib/api.ts`、`apps/web/src/lib/wsClient.ts` | 按游标衔接补拉和实时流；展示通道、问答、能力和错误状态 |
     | 审批卡 | `apps/web/src/components/ApprovalDiffCard.tsx` | 按 provider options 渲染；allow_once/allow_always/reject/拒绝并反馈 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code.stream` | `kind` | `plan \| diff \| usage \| question \| subagent \| approval_request` | 新 6 类；旧 `text/thought/tool_call/done/error` 保留 | `6.2.2` |
     | `code.stream` | `seq` | number | S1 Hub 游标；Web 缓存实时事件直到追到补拉水位，重复游标只投影一次 | `6.2.2` / §1.3 |
     | 发送幂等 | `clientMsgId` | `string` | 沿用现有唯一索引；重复不重复派发 | `6.2.2` |
     | 离线拦截 | `409 WORKER_OFFLINE` | 状态 | 电脑离线时拒绝发送；不排队、不入库 | `6.2.2` |
     | `CodeQuestionDto` | `id` | `string` | 必填；提问唯一标识 | `6.2.2` |
     | `CodeQuestionDto` | `codeSessionId` | `string` | 必填；归属会话 | `6.2.2` |
     | `CodeQuestionDto` | `reqId` | `string` | 必填；provider 请求 ID | `6.2.2` |
     | `CodeQuestionDto` | `title` | `string` | 必填；问题标题/正文 | `6.2.2` |
     | `CodeQuestionDto` | `questions[]` | 结构化问题组 | 保留原生 question ID、选项 ID、自定义答复和必填字段 | `6.2.2` / §1.3 |
     | `CodeQuestionDto` | `responseMode` | 阻塞式请求 / 后续消息 | 异步提问在同一会话且绑定仍有效时可在原轮次结束后回答 | §1.3 |
     | `CodeQuestionDto` | `status` | `'pending' \| 'answered' \| 'closed'` | 实现细节，02 未固定枚举；断线拒绝并说明 | `6.2.2` |
     | `POST /questions/:id/answer` | `answers` | 按题目 ID 的结构化答案 | 校验已声明的输入字段、原生选项 ID、请求状态及会话绑定 | `6.2.2` / §1.3 |
     | `POST /questions/:id/answer` | 响应幂等 | 状态 | 同一请求的重复提交只处理一次；已关闭、过期或绑定失配显示原因 | §1.3 |
     | `POST /approvals/:id/decision` | `decision` | `string` | 必填；按 scope 校验允许值 | `6.2.2` |
     | `POST /approvals/:id/decision` | `optionId` | `string` | 可空；保留 provider 原始 optionId | `6.2.2` |
     | `POST /approvals/:id/decision` | `feedback` | `string` | 可空；拒绝并反馈原因 | `6.2.2` |
     | `CodeSessionDto` | `runtimeKind` | `RuntimeKind` | 旧字段保留；历史会话 `acp` | `6.1` |
     | `CodeSessionDto` | `providerMeta` | 只读视图 | 对外只展示允许字段，凭据与本地账号目录不回传 | `6.1` |
     | `CodeSessionDto` | `requestedPermissionMode` | 权限模式 | 保留用户所选配置，正常新会话默认 `full` | 01 §3.6 / §1.3 |
     | `CodeSessionDto` | `effectivePermissionMode` | 权限模式或不可用 | 实际通道可兑现的权限；更严格模式须显式提示并由用户确认或按既有获批的回退口径执行 | §1.3 |
     | `AgentCapabilities` | `models[]` | `CodeAgentModelDto[]` | 可为空；无列表显示默认 + 原因 | `6.2.2` |
     | `AgentCapabilities` | `modes[]` | `string[]` | 可为空；按 provider 能力 | `6.2.2` |
     | `AgentCapabilities` | `efforts[]` | `string[]` | 可为空；按 provider 能力 | `6.2.2` |
     | `AgentCapabilities` | `runtimeKind` | `RuntimeKind` | 必填；与 Worker 缓存一致 | `6.2.2` |
     | `AgentCapabilities` | `reason` | `string` | 可空；空态/失败原因 | `6.2.2` |
     | 审批卡选项 | `kind` | `string` | 至少保留 allow_once/allow_always/reject_once/reject_always/other | `6.2.4` |
     | 审批卡选项 | `label` | `string` | provider 原始文案；可翻译但不改语义 | `6.2.4` |
     | 审批卡选项 | `optionId` | `string` | provider 原始 ID；不得伪造 | `6.2.4` |
     | 运行时徽标 | 实际通道 + provider label | UI 状态 | 区分原生、官方 ACP、旧 ACP、只读 CLI；有回退时附原因 | `3`/`6.2.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`workerHub.ts`、`routes/code.ts`、`routes/codeApprovals.ts`、`CodeThread.tsx`、`ApprovalDiffCard.tsx`、4 个新组件、`App.tsx`、`api.ts`、2 个测试文件；约 12 个文件。
   - 本片禁区：不实现 OpenCode/Cursor/ACP（后续切片）；不改 M9 规则/权限弹层；不复制原型 HTML；不在前端保存 provider token；不自动批准；不改聊天/记忆/备份页面。
6. **验收断言与测试接缝**：
   - **前提** Codex Mock 运行时已接 Hub，**操作** 同一会话连续 3 轮，**预期结果** 消息流完整、上下文不丢；顶部徽标 `codex-app-server`；刷新页面后历史仍在。
   - **前提** 切换模型/effort，**操作** 发下一条，**预期结果** 请求参数与 UI 选择一致；不支持组合禁用并说明。
   - **前提** 审批请求，**操作** 查看卡片，**预期结果** 显示操作类型、真实路径、完整命令/Unified Diff、provider options；`reject` 后本地零改动；断线 fail-closed。
   - **前提** Codex 先后发出阻塞式多问题和异步提问，**操作** 回答、重复提交或断线，**预期结果** 两类回复走各自通道，答案保持原生 ID；同一请求只处理一次，断线收尾可见。
   - **前提** 首轮取得绑定后挂起区外审批，**操作** 断开 Worker、重启与补拉，**预期结果** 已落库及待发可恢复事件只显示一次；待审批动作未执行，已执行改动可见，迟到决议被拒绝；用户发下一条时续接原线程或看到真实失败原因。
   - **前提** 桌面和手机同时发送不同消息，**操作** 验证同会话派发，**预期结果** 第二条提示有任务在运行；显式取消后可继续，旧轮次结束事件与审批不得污染新一轮；同目录不同会话可并行。
   - **前提** 已知原生启动失败或提交结果未知，**操作** 触发回退，**预期结果** 仅在证明尚未执行时选择满足同一权限的备用通道；结果未知时显示中断并保留历史，转用其他通道的摘要交接需确认。
   - **前提** 旧 ACP 会话，**操作** 打开/发消息，**预期结果** 仍可用，徽标显示 ACP，不回归。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run apps/server/tests/codeRuntimeStream.test.ts apps/web/tests/codeRuntimeUi.test.tsx` → 通过标准：全部通过。
   - `[待核实]` `[人工]` `.`：通过 `npm run dev` 接入 Worker，在桌面与手机真机验证 02 §7 样例 1、区外三选一和撤销、首轮断线与重复事件。另核对已验证的回退通道及缺失时的提示。S3 核心真机闭环通过后开 S4/S6/S8。
   - 收尾：贴新鲜输出、回写账本。

### S4 M3 OpenCode：Worker server+SDK 运行时

1. **交付结果（人话）**：OpenCode 走官方 `opencode serve` + SDK；同一会话能新建、恢复、分叉；权限请求带真实 Diff；能看到用量/压缩状态和子会话；取消能立刻停；Worker 重启后能恢复。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无（复用 S1）｜前置依赖：S3。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1、§6.2.3（OpenCode 行）、§6.2.4、§6.2.5、§6.2.7、§7 样例 2；本计划 §1.3。
   - 代码参考：`packages/worker/src/adapters/opencode.ts`、`acpBase.ts`、`client.ts`、`approvalGate.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | OpenCode 运行时 | `packages/worker/src/runtime/opencodeServerRuntime.ts` → `OpenCodeServerRuntime` | server 生命周期、SDK/HTTP、session、permission、usage、子会话 |
     | SSE 解析 | `packages/worker/src/runtime/opencodeSse.ts` → `parseOpenCodeSse` | 事件流解析、断线重连、seq/去重 |
     | 注册 | `packages/worker/src/runtime/index.ts` | 注册 `opencode-server`；ACP 回退 |
     | 测试 | `packages/worker/tests/opencodeServerRuntime.test.ts` + `tests/fixtures/mockOpenCodeServer.mjs` | 模拟 server/SSE；resume/fork/permission/usage |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `OpenCodeServerRuntime` | `runtimeKind` | `'opencode-server'` | 固定值；能力接口返回 | `6.1`/`6.2.3` |
     | server 生命周期 | `hostname` / `port` / `password` | 本机 | 默认 `127.0.0.1` + 随机端口；密码只在本机生成/保存；每线程一个 server | `6.2.3`/`6.2.7` |
     | `openSession` | `session.create` | HTTP/SDK | cwd 必须过 PathGuard；返回 `externalRef=sessionId` | `6.2.3` |
     | `resumeSession` | v2.4.5 `session.get` 后向原 ID 发送下一轮 | HTTP/SDK | 验证原上下文和绑定；失效时显式错误 | `6.2.3` / §1.3 |
     | `fork`（可选） | `session.fork` | HTTP/SDK | 可选能力；父子会话；父会话不受影响 | `6.2.3` |
     | `send` | `session.prompt` | HTTP/SDK | v2 接收回执表示已入队；终态以带归属的执行事件和原生历史为准 | `6.2.3` / §1.3 |
     | `listCapabilities` | models / agents / commands / skills | HTTP/SDK | 通过版本能力列出操作；动态配置只用于当前通道 | `6.2.3` / §1.3 |
     | 原生动作 | v2.4.5 `session.command` / `experimental.session.skill` | HTTP/SDK | 根据锁定版本和实测开放；按同一权限检查执行，留原生响应与回读证据 | §1.3 |
     | `cancel` | v2.4.5 `session.interrupt` | HTTP/SDK | 验证目标轮次停止与挂起请求收尾；1.x 行为按各自接口 | `6.2.3` / §1.3 |
     | 审批 | v2.4.5 `permission.asked` → `session.permission.reply` | SSE/HTTP | 锁定版本的真实请求 ID、action/resources 与回应；1.x 走独立的兼容分支或已验证 ACP | `6.2.3` / §1.3 |
     | 用量/压缩 | `usage` / `compaction` | 事件 | 缺失显示「未提供」，不补假 0 | `5`/`6.2.3` |
     | 子会话 | `session.child` / subagent | 事件 | 子会话可见；父子关系保留 | `6.2.3` |
     | 权限映射 | 区内、区外、需审批和只读规则 | provider mode | 用锁定版本和权限组合真机证明；NBot 永久规则核准当前原生请求时按单次回应 | `6.2.4` / §1.3 |
     | 认证 | `opencode auth login` / provider env | 本机 | 复用本机凭据；server 密码不上传 Hub | `6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`opencodeServerRuntime.ts`、`opencodeSse.ts`、`runtime/index.ts`、测试与 fixture；约 5 个文件。
   - 本片禁区：不改 Hub/Web（S5）；不改旧 `adapters/opencode.ts`（保留 ACP 回退）；不把 server 密码写日志；不自动批准；不支持 1.x 时显式提示。
6. **验收断言与测试接缝**：
   - **前提** Mock server 正常，**操作** open → 3 轮 prompt → resume，**预期结果** 上下文保留；sessionId 不变。
   - **前提** fork，**操作** `session.fork`，**预期结果** 新 session 可见，父会话不受影响。
   - **前提** permission diff，**操作** allow/reject，**预期结果** allow 后仅本次执行；reject 零改动；选项保留 kind/label。
   - **前提** usage/compaction 事件，**操作** 发送，**预期结果** 事件归一为 `usage`；缺失时显示「未提供」。
   - **前提** 子会话事件，**操作** 触发，**预期结果** `subagent` 事件带 parentId；UI 可见（S5 验收）。
   - **前提** v2 运行中，**操作** 中断当前会话，**预期结果** 目标轮次确认停止，挂起请求收尾，原会话在有效绑定内可继续。
   - **前提** 版本低于最低支持，**操作** detect，**预期结果** 返回 `OPENCODE_VERSION_UNSUPPORTED` + 原因。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/opencodeServerRuntime.test.ts`。
   - `[待核实]` `[人工]` `.`：按锁定版本验服务握手、恢复、权限和并发。对照 v2.4.5 的 [权限事件](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/schema/src/permission.ts)、[回复接口](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/protocol/src/groups/permission.ts) 和 [会话接口](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/protocol/src/groups/session.ts) 留脱敏实录，记录独立进程的启动、内存及回收。
   - 收尾：贴新鲜输出、回写账本。

### S5 M3 OpenCode：Hub + Web 端到端

1. **交付结果（人话）**：会话页可以把 Agent 切到 OpenCode 并选模型/agent；权限请求能看到真实 Diff；用量/压缩状态和子会话可见；恢复后上下文不断；顶部显示 `opencode-server`。
2. **范围与依赖**：仓库/目录 `apps/server` + `apps/web`｜新建数据结构：无｜前置依赖：S3/S4。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §3、§6.2.2、§6.2.3（OpenCode 行）、§6.2.4、§7 样例 2；本计划 §1.3。
   - 代码参考：S3 新增的 `CodeRuntimeBadge`/`CodeQuestionCard`/`CodeUsageBadge`、`CodeThread.tsx`、`App.tsx`、`routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Hub 能力及原生操作 | `apps/server/src/routes/code.ts` | 列出模型、Agent、命令、技能和当前有效选项；接入 fork 和调用原生命令的操作 |
     | Hub 事件 | `apps/server/src/ws/workerHub.ts` | usage/compaction/subagent/permission 事件落库与广播 |
     | Web 选择器 | `apps/web/src/components/WorkerStatusPopover.tsx` / `CodeThread.tsx` | Agent/模型/agent 选择；能力空态 |
     | Web 展示 | `CodeThread.tsx`、`CodeUsageBadge.tsx`、`CodeRuntimeBadge.tsx` | 用量/压缩、子会话、runtime 徽标 |
     | 测试 | `apps/web/tests/opencodeUi.test.tsx`、`apps/server/tests/opencodeCapabilities.test.ts` | 选择器/事件/空态 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `AgentCapabilities` | `models[]` / `modes[]` / `efforts[]` / `runtimeKind` / `reason` | DTO | OpenCode models/agents/commands；无列表显示默认 + 原因 | `6.2.2` |
     | `code.run_turn` | `runtimeKind='opencode-server'` / `sessionRef` / `model` | WS payload | 与会话设置一致；缺省按 agentId | `6.2.2` |
     | `usage` 事件 | `inputTokens` / `outputTokens` / `totalTokens` / `cost` | 事件 | 缺失显示「未提供」，不补假 0 | `5`/`6.2.1` |
     | `subagent` 事件 | `id` / `parentId` / `title` / `status` | 事件 | started/finished；子会话可见 | `6.2.1` |
     | 权限 diff | `path` / `diff` / `options[]` | 事件 | 复用审批卡；provider option 保留 | `6.2.3` |
     | 运行时徽标 | `opencode-server` / `acp` / `fallback` | UI 状态 | 回退显示原因，不静默 | `3` |
     | 空态 | 无模型列表 | UI | 「该助手未提供模型列表，使用默认模型」 | `3` |
     | 报错态 | 认证失败 / 版本不支持 / 断线 | UI | 区分 provider 断线、认证失败、审批拒绝；人话文案 | `3`/`6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`routes/code.ts`、`workerHub.ts`、`WorkerStatusPopover.tsx`、`CodeThread.tsx`、`CodeUsageBadge.tsx`、`CodeRuntimeBadge.tsx`、`App.tsx`、测试；约 8 个文件。
   - 本片禁区：不改 OpenCode 运行时（S4）；不实现 Cursor/ACP；不把 `opencode` 密码/凭据写前端；不自动批准。
6. **验收断言与测试接缝**：
   - **前提** OpenCode 会话，**操作** 连续 2 轮 + resume，**预期结果** 上下文保留；徽标 `opencode-server`。
   - **前提** 切换模型/agent，**操作** 发下一条，**预期结果** 请求参数与 UI 一致；不支持组合禁用并说明。
   - **前提** permission diff，**操作** 查看/批准/拒绝，**预期结果** 卡片显示真实 Diff；拒绝零改动。
   - **前提** usage/compaction，**操作** 发送，**预期结果** 展示 token/费用/压缩状态；缺失「未提供」。
   - **前提** 子会话，**操作** 触发，**预期结果** 子会话可见、父子关系正确。
   - **前提** OpenCode 声明支持命令、技能和 fork，**操作** 从会话入口执行一项已发现的命令或技能，并 fork 到独立会话，**预期结果** 请求抵达真实 provider，新会话可发下一轮，原会话与历史保持可用。
   - **前提** 原生服务在提交前不可用，**操作** 采用符合所选权限的 ACP 备用通道，**预期结果** 显示实际通道和回退原因。已经提交或提交结果未知时保持中断状态，原消息保留。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run apps/server/tests/opencodeCapabilities.test.ts apps/web/tests/opencodeUi.test.tsx`。
   - `[待核实]` `[人工]` `.`：真实 `opencode serve` + 02 §7-2 黄金样例 → 通过标准：resume/fork/permission/usage/子会话可见。
   - 收尾：贴新鲜输出、回写账本。

### S6 M4 Cursor：本机 ACP/SDK 通道验证与适配

1. **交付结果（人话）**：主力电脑验证 Cursor 哪个通道能继续原会话、切模型并接住远程审批。交互式审批先验本机 ACP，SDK 开放其已实测通过的模式。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无（复用 S1）｜前置依赖：S3，并先完成 §1.3 的 Cursor 预检。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1、§6.2.3（Cursor 行）、§6.2.4、§6.2.5、§6.2.7、§7 样例 3；本计划 §1.3。
   - 代码参考：`packages/worker/src/adapters/cursor.ts`、`client.ts`、`approvalGate.ts`
   - 实机对照：[Orca 本机 Cursor ACP](https://github.com/stablyai/orca/blob/f9f97b66f138ce45b00fa39b9473257de15b0ce2/src/main/cursor/cursor-acp-launch-spec.ts#L20-L44)；[本地 SDK 权限和 Auto-review](https://docs.grok.com/build/agents-window/sdk/typescript#auto-review)。先在目标 Windows 宿主记录 CLI、SDK 版本、电脑登录、SDK 凭据或套餐、沙箱及回调证据；将选路和模式表同步 02。
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Cursor 通道 | `packages/worker/src/runtime/cursorSdkRuntime.ts`、本机 ACP 入口 | 按实测权限选路；SDK 实现多轮和已验证能力，ACP 使用宿主登录与实际协议握手 |
     | SDK 子进程 | `packages/worker/src/runtime/cursorSdkWorker.ts` | 在独立进程加载 `@cursor/sdk`；stdout 只走协议；stderr 限长 |
     | 注册 | `packages/worker/src/runtime/index.ts` | 分开绑定 SDK 与 ACP。回退只在 §1.3 定义的安全时点执行 |
     | 测试 | `packages/worker/tests/cursorSdkRuntime.test.ts` + `tests/fixtures/mockCursorSdkWorker.mjs` | 多轮、模型切换、审批 diff、回退 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CursorSdkRuntime` | `runtimeKind` | `'cursor-sdk'` | 固定值；能力接口返回 | `6.1`/`6.2.3` |
     | `openSession` | SDK local agent open | SDK | cwd 必须过 PathGuard；返回 `externalRef` | `6.2.3` |
     | `resumeSession` | 已验证通道的 resume | ACP / SDK | 恢复条件包含通道与账号配置一致。SDK 按原文档和版本验证模型、MCP 等必要配置是否需重传 | `6.2.3` / §1.3 |
     | `send` | SDK send/stream | SDK | 单 turn；取消调 SDK cancel | `6.2.3` |
     | 审批 | ACP 权限请求；SDK 以版本实测为准 | provider 请求 | 保存原生 optionId；无人工接管证据的 SDK 模式保持不可用；Auto-review 不作为远程人工审批 | `6.2.4` / §1.3 |
     | `respondQuestion`（如有） | SDK question（如有） | 回调 | 可选能力；无提问返回 not found；断线拒绝 | `6.2.3` |
     | `listCapabilities` | `Cursor.models.list()` | SDK | 失败返回默认 + 原因 | `6.2.2` |
     | 权限映射 | 所选模式、实际模式和不可用原因 | provider mode | 在对应宿主验证区内/区外写与运行命令、只读、拒绝、撤销和断线，按可兑现范围开放 | `6.2.4` / §1.3 |
     | 认证 | ACP 复用宿主登录；SDK 按版本要求提供独立凭据 | 本机 | 验证实际可用性；不把凭据上传 Hub | `6.2.7` |
     | 回退原因 | `CURSOR_SDK_UNAVAILABLE` / `CURSOR_SDK_QUOTA` | 错误码 | UI 明确提示；不假装 native | `6.2.3`/`3` |

5. **改动边界与禁区**：
   - 变更包括 Cursor 通道适配、运行时注册和测试；SDK 依赖和子进程仅在预检通过并确定支持模式后接入。
   - 本片禁区：不改 Hub/Web（S7）；不改旧 `adapters/cursor.ts`（保留 ACP 回退）；不把 API Key 写日志；不自动批准；不引入 Python sidecar。
6. **验收断言与测试接缝**：
   - **前提** Mock SDK worker，**操作** open → 2 轮 → resume，**预期结果** 上下文保留；`externalRef` 不变。
   - **前提** 切模型，**操作** send，**预期结果** SDK 参数更新；能力列表一致。
   - **前提** 审批 diff，**操作** allow/reject，**预期结果** allow 仅本次；reject 零改动；选项保留。
   - **前提** SDK 不支持所选权限或启动失败，**操作** 建立会话，**预期结果** 仅在请求尚未执行且 ACP 通过该模式验证时回退，实际通道和原因可见。现有 SDK ID 不交给 ACP。
   - **前提** 取消/关闭，**操作** cancel/close，**预期结果** 子进程回收；无残留。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动·需授权]` `.`：`npm install @cursor/sdk --workspace @nbot/worker`（安装前向用户确认版本/公测限制）。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/cursorSdkRuntime.test.ts`。
   - `[待核实]` `[人工]` `.`：真实本机 ACP 与获支持的 SDK 分别验证登录、两轮对话和续接、模型、权限与安全中断。如果 SDK 纳入 Windows 交付，验证安装包中 SDK 子进程和所需依赖。受套餐或版本限制按 02 Q-01 和 01 §5 Q-01 登记。
   - 收尾：贴新鲜输出、回写账本。

### S7 M4 Cursor：Hub + Web 端到端

1. **交付结果（人话）**：桌面和手机显示 Cursor 实际通道与可用模式，能多轮执行、审批和续接。通道改变时保留消息历史，用户能看到哪种方式可继续。
2. **范围与依赖**：仓库/目录 `apps/server` + `apps/web`｜新建数据结构：无｜前置依赖：S3/S6。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §3、§6.2.2、§6.2.3（Cursor 行）、§6.2.4、§7 样例 3；本计划 §1.3。
   - 代码参考：S3 的 `CodeRuntimeBadge.tsx`、`CodeThread.tsx`、`App.tsx`、`routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Hub 能力 | `apps/server/src/routes/code.ts` | Cursor models/能力；`runtimeKind='cursor-sdk'`；回退原因 |
     | Hub 事件 | `apps/server/src/ws/workerHub.ts` | 回退/错误事件落库与广播 |
     | Web 徽标 | `CodeRuntimeBadge.tsx` / `CodeThread.tsx` | native/ACP/fallback 三态 |
     | Web 提示 | `CodeThread.tsx` / `App.tsx` | 回退提示、原消息保留、模型选择 |
     | 测试 | `apps/web/tests/cursorUi.test.tsx` | 回退/模型/审批 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `AgentCapabilities` | `models[]` / `runtimeKind` / `reason` | DTO | Cursor 模型；失败返回默认 + 原因 | `6.2.2` |
     | `code.run_turn` | `runtimeKind` / `sessionRef` / `model` | WS payload | 已有会话按实际绑定，新会话按 S6 的能力和权限选路 | `6.2.2` / §1.3 |
     | 运行时徽标 | `cursor-sdk` / `acp` / `fallback` | UI 状态 | 回退显示原因；不静默 | `3` |
     | 回退提示 | 实际通道 + 原因 + 可继续方式 | UI 文案 | 已改用 ACP 时再展示回退成功；结果未知时显示需核对，摘要交接需确认 | `3` / §1.3 |
     | 审批卡 | `diff` / `options[]` | 事件 | 复用 S3 审批卡 | `6.2.4` |
     | 空态/报错 | 无模型列表 / 认证失败 / 套餐限制 | UI | 人话文案；不暴露英文堆栈/密钥 | `3`/`6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`routes/code.ts`、`workerHub.ts`、`CodeRuntimeBadge.tsx`、`CodeThread.tsx`、`App.tsx`、测试；约 6 个文件。
   - 本片禁区：不改 Cursor 运行时（S6）；不实现 ACP 深适配；不自动回退而不提示；不把 API Key 写前端。
6. **验收断言与测试接缝**：
   - **前提** ACP 或 SDK 通道已获支持，**操作** 在对应通道完成两轮和恢复，**预期结果** 展示实际通道，原生上下文由该通道续接。
   - **前提** 切模型，**操作** 发下一条，**预期结果** 请求参数与 UI 一致。
   - **前提** SDK 失败，**操作** 分别模拟提交前失败和提交结果未知，**预期结果** 前者仅回退到已验证通道；后者提示中断，保留原消息并明确摘要续接选项。
   - **前提** 审批 diff，**操作** 查看/批准/拒绝，**预期结果** 真实 Diff；拒绝零改动。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run apps/web/tests/cursorUi.test.tsx`。
   - `[待核实]` `[人工]` `.`：按 S6 的支持矩阵验证 Cursor ACP、符合要求的 SDK 能力和回退；没有真机证据的 SDK 项列不可用或待复验。
   - 收尾：贴新鲜输出、回写账本。

### S8 M5 ACP 深适配：Worker ACP 通用层 + agy/dsh

1. **交付结果（人话）**：agy 与 dsh 使用官方持久 ACP。agy 按实际能力展示模式和结构化提问。dsh 默认通道可选模型与思考强度，在单次工具审批后执行，能停止当前轮次、继续原会话或关闭会话。图片上传实测见 S11。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无（复用 S1）｜前置依赖：S3。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1、§6.2.3（ACP 行）、§6.2.4、§6.2.5、§6.2.7、§7 样例 4/5；本计划 §1.3。
   - 代码参考：`packages/worker/src/adapters/acpBase.ts`、`agy.ts`、`dsh.ts`、`client.ts`、`approvalGate.ts`
   - 版本基准：[DeepSeek Harness `0.2.2-rc.5` ACP 协议与收尾](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/acp/acp/README.md#L49-L100)。记录实际运行版本，更新后重新验能力与权限。
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | ACP 运行时 | `packages/worker/src/runtime/acpRuntime.ts` → `AcpRuntime` | 持久 ACP 子进程；session/new/resume/load/prompt/cancel/close；config/mode；权限；elicitation；usage |
     | ACP 事件归一 | `packages/worker/src/runtime/acpEventNormalizer.ts` | `session/update`、permission、elicitation、usage → `AgentEvent` |
     | agy 适配 | `packages/worker/src/runtime/agyRuntime.ts` | 官方 `agy acp`；OAuth/API Key；模型/模式 |
     | dsh 适配 | `packages/worker/src/runtime/dshAcpRuntime.ts` | 官方 `dsh --profile acp`；`DSH_HOME` 隔离；automation-only 提示 |
     | 注册 | `packages/worker/src/runtime/index.ts` | 官方持久 ACP 与旧 ACP 保持不同实现标识；按初始化广告协商支持的协议和扩展 |
     | 测试 | `packages/worker/tests/acpRuntime.test.ts`、`packages/worker/tests/fixtures/` 下的 agy 与 dsh 脱敏帧 | 按 Agent 单独录制和回放，覆盖握手、续接、工具审批、取消和关闭；问答仅给已声明的路径 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `AcpRuntime` | `runtimeKind` | `'acp'` | 上层协议分类；实际路由按 Agent、官方持久实现和账号配置 | `6.1`/`6.2.3` |
     | `openSession` | `session/new` | ACP | cwd 必须过 PathGuard；`mcpServers:[]` 默认 | `6.2.3` |
     | `resumeSession` | `session/resume` / `session/load` | ACP | 按桥接协商选择。dsh 用 resume 恢复上下文，旧消息由 Hub 补拉；引用失效显式提示 | `6.2.3`/`6.2.5` |
     | `send` | `session/prompt` | ACP | 单 turn；内容块支持 text/image/resource | `6.2.3` |
     | `listCapabilities` | models/configOptions/modes | ACP | dsh 独立声明 `model` 和 `reasoning_effort`；各 Agent 模式与问题支持以握手和响应为准 | `6.2.2`/`6.2.3` |
     | `cancel` / `close` | `session/cancel` / `session/close` | ACP | dsh 逐轮取消后保留会话。关闭目标会话时排空已提交更新、释放其后台子任务、刷新持久化；其他会话各自运行 | `6.2.3`/`6.2.5` |
     | 审批 | `session/request_permission` | ACP | 保留原生请求、选项和可核实的操作范围。dsh 只按单次选择回应；NBot 持久规则按本次精确命中后回应 | `6.2.3`/`6.2.4` |
     | 提问 | `elicitation/create` 或已声明的扩展 | ACP | agy 等支持时转换为结构化问题；dsh ACP 工具审批使用独立权限卡 | `6.2.3` / §1.3 |
     | 用量 | usage 事件 | ACP | 缺失「未提供」，不补假 0 | `5`/`6.2.1` |
     | 权限映射 | agy、dsh 的实际策略 | provider mode | 能力由版本、宿主与执行行为验证，启用模式遵循 §1.3 | `6.2.4` / §1.3 |
     | 认证 | `agy` 缓存/`GEMINI_API_KEY`；`DEEPSEEK_API_KEY`/dsh 配置 | 本机 | OAuth 只在主力电脑浏览器；不上传 Hub | `6.2.7` |
     | dsh ACP 能力提示 | automation-only | 能力状态 | 默认使用 ACP，提供模型/思考强度及真实审批、取消、关闭、续接。原生 modes、结构化提问、历史回放等标为不可用 | `6.2.3` / §1.3 |

5. **改动边界与禁区**：
   - 预计新增/修改：`acpRuntime.ts`、`acpEventNormalizer.ts`、`agyRuntime.ts`、`dshAcpRuntime.ts`、`runtime/index.ts`、测试/fixture；约 7 个文件。
   - 本片禁区：不改 Hub/Web（S10）；不改旧 `adapters/acpBase.ts` 的兼容行为（保留回退）；不引入 Antigravity Python SDK；不把 OAuth/Token 写日志；不自动批准。
6. **验收断言与测试接缝**：
   - **前提** Mock ACP，**操作** open → prompt → resume，**预期结果** 上下文保留；`externalRef` 不变。
   - **前提** agy 与 dsh 各自通过握手，**操作** 切模型和配置，**预期结果** agy 按声明变更模式；dsh 只提交模型、思考强度等已声明配置，其他功能显示具体原因。
   - **前提** 图片内容块，**操作** 发送，**预期结果** 以 native image/resource 或路径传递；不写项目目录。
   - **前提** agy 提问及 dsh 工具审批各自发出，**操作** 回答或拒绝，**预期结果** agy 才走结构化答复，dsh 走一次审批；拒绝或断线时待执行的操作保持未执行。
   - **前提** permission，**操作** allow/reject，**预期结果** 保留 optionId/kind；拒绝零改动。
   - **前提** agy/dsh 真实探测，**操作** detect，**预期结果** 返回版本/认证状态；失败原因人话化。
   - **前提** agy/dsh 已登录，**操作** 真机验证权限与恢复，**预期结果** 通道、版本及证据可核对。dsh 原生续接和 Hub 历史补拉分别断言。
   - **前提** dsh ACP 有正在执行的轮次和后台子任务，**操作** 先取消轮次，再发一条进入原会话，最后关闭目标会话，**预期结果** 取消只停止对应活动，关闭收尾目标会话及后代、刷持久化，其他并发会话保留。按同一绑定恢复时保留上下文；Hub 历史补拉独立验收。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/acpRuntime.test.ts`。
   - `[待核实]` `[人工]` 主力开发机：agy 分别验模型/模式、提问、审批和续接，OAuth 按 Q-03。dsh ACP 单独跑模型/思考、单次审批、轮次取消后继续、关闭和重启续接，记录版本、实际权限及后台收尾。
   - 收尾：贴新鲜输出、回写账本。

### S9 M5 ACP 深适配：Worker WorkBuddy tool proxy

1. **交付结果（人话）**：WorkBuddy 走 `codebuddy --acp`；它的工具代理能读写文件、执行终端命令，全部经过 NBot 审批；commands、config options、Agent Teams 可用；按 session id 恢复；先以模拟 ACP 验收，真机待 `codebuddy` 安装。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无｜前置依赖：S8。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.3（WorkBuddy）、§6.2.4、§6.2.5、§6.2.7、§7 样例 6；本计划 §1.3。
   - 代码参考：`packages/worker/src/adapters/workbuddy.ts`、`acpBase.ts`、`acpRuntime.ts`（S8）、`approvalGate.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | WorkBuddy 运行时 | `packages/worker/src/runtime/workbuddyRuntime.ts` | `codebuddy --acp`；tool proxy；commands；config options；Agent Teams |
     | Tool proxy | `packages/worker/src/runtime/workbuddyToolProxy.ts` | `fs.readTextFile` / `fs.writeTextFile` / `terminal`；PathGuard + 审批；结果回传 |
     | 注册 | `packages/worker/src/runtime/index.ts` | WorkBuddy 持久 ACP 和旧路径使用不同实现标识 |
     | 测试 | `packages/worker/tests/workbuddyRuntime.test.ts` + `tests/fixtures/mockWorkbuddyAcp.mjs` | fs/terminal/commands/config/Agent Teams/resume |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `WorkBuddyRuntime` | `runtimeKind` | `'acp'` | WorkBuddy 使用独立实现标识；运行时身份与 UI 读同一绑定 | `6.1`/`6.2.3` |
     | `openSession` | `session/new` / `session/resume` | ACP | 按 session id 恢复；失效显式错误 | `6.2.3` |
     | `fs.readTextFile` | `path` → `content` | tool proxy | PathGuard + 工作区外审批；只读也要审计 | `6.2.3`/`6.2.4` |
     | `fs.writeTextFile` | `path` / `content` | tool proxy | 拒绝/断线零改动；审批后落盘 | `6.2.3`/`6.2.4` |
     | `terminal` | `command` / `cwd` | tool proxy | 完整命令审批；工作区外按策略；零自动批准 | `6.2.3`/`6.2.4` |
     | commands | `commands[]` | ACP | 可用命令列表；空态说明 | `6.2.3` |
     | config options | `configOptions[]` | ACP | 模式/模型等；不支持禁用并说明 | `6.2.3` |
     | Agent Teams | `_meta` / team events | ACP vendor | 子代理/团队事件转 `subagent` | `6.2.3` |
     | 权限映射 | WorkBuddy 原生模式及工具代理 | provider mode | 确认真实文件、终端走执行前权限校验后才开放；代理能力之外的工具也要验证 | `6.2.4` / §1.3 |
     | 认证 | `CODEBUDDY_API_KEY` / 本机登录 | 本机 | 复用本机；不上传 Hub；失败人话提示 | `6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`workbuddyRuntime.ts`、`workbuddyToolProxy.ts`、`runtime/index.ts`、测试/fixture；约 5 个文件。
   - 本片禁区：不做 WorkBuddy HTTP API / `--serve` / Agent SDK（Q-05）；不改 Hub/Web（S10）；不把 tool proxy 变成绕过审批的直写通道；不自动批准。
6. **验收断言与测试接缝**：
   - **前提** Mock WorkBuddy ACP，**操作** `fs.readTextFile`，**预期结果** 返回文件内容；区外读取按策略审批/拒绝。
   - **前提** `fs.writeTextFile`，**操作** allow/reject，**预期结果** allow 后落盘；reject 零改动；路径穿越拒绝。
   - **前提** `terminal`，**操作** allow/reject，**预期结果** 完整命令审批；reject 不执行。
   - **前提** commands/config options，**操作** 读取/切换，**预期结果** 列表与切换结果正确；不支持显式说明。
   - **前提** Agent Teams 事件，**操作** 触发，**预期结果** `subagent` 事件带 parentId/status。
   - **前提** session resume，**操作** 关闭后按 id 恢复，**预期结果** 上下文保留；不支持显式提示。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/workbuddyRuntime.test.ts`。
   - `[待核实]` `[人工]` `.`：工具和授权就绪后运行 `codebuddy --acp`；验证实际权限、命令/配置、团队和续接。依赖缺失按 01 §5 Q-01 记录。
   - 收尾：贴新鲜输出、回写账本。

### S10 M5 ACP 深适配：Hub + Web 三助手统一接入

1. **交付结果（人话）**：三助手的界面按真实通道能力显示。agy 提供已验证的原生问答；WorkBuddy 提供命令、动态配置和团队事件；dsh 默认 ACP 提供模型、思考强度、工具审批、停止和原生续接。图片展示先用夹具验证，真实上传由 S11 验收。
2. **范围与依赖**：仓库/目录 `apps/server` + `apps/web`｜新建数据结构：无｜前置依赖：S3/S8/S9。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §3、§6.2.2、§6.2.3（ACP 行）、§6.2.4、§6.2.6、§7 样例 4/5/6；本计划 §1.3。
   - 代码参考：S3 的 `CodeRuntimeBadge`/`CodeQuestionCard`/`CodeUsageBadge`、S8/S9 的运行时、`CodeThread.tsx`、`App.tsx`、`routes/code.ts`、`workerHub.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Hub 能力 | `apps/server/src/routes/code.ts` | 按 ACP Agent 和通道展示已声明模型/思考、模式、问答及权限；dsh ACP 模式与结构化提问为不可用，SDK 能力由 S13 独立提供 |
     | Hub 提问/审批 | `routes/code.ts`、`routes/codeApprovals.ts` | `question` 回答；provider option；fail-closed |
     | Web 三助手 | `CodeThread.tsx`、`WorkerStatusPopover.tsx` | 模型/模式选择；空态/报错态；runtime 徽标 |
     | Web 提问/原生能力 | `CodeQuestionCard.tsx`、会话的命令、配置和子任务区域 | 复用 S3 问答与审批；为 WorkBuddy 命令和配置接入实际动作；图片只验证 DTO 预览 |
     | 测试 | `apps/server/tests/acpCapabilities.test.ts`、`apps/web/tests/acpUi.test.tsx` | 三助手能力/提问/图片/徽标 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `AgentCapabilities` | `models[]` / `modes[]` / `efforts[]` / `runtimeKind` / `reason` | DTO | agy/WorkBuddy/dsh 各自能力；空态默认 + 原因 | `6.2.2` |
     | `code.run_turn` | 通道、续接引用、模型、思考强度、实际权限 | WS payload | 复用 S1 绑定与权限字段；已有会话按绑定选路 | `6.2.2` / §1.3 |
     | 提问卡 | `reqId` / `title` / `options[]` / `schema?` | 事件/DTO | 有结构化提问能力的通道才展示；dsh ACP 请求走单次工具审批，和问答分开 | `6.2.1`/`6.2.3` |
     | 图片附件 | `id` / `name` / `mime` / `size` | 脱敏 DTO | 仅协议夹具和预览；Worker 本地路径仅供内部。S11 验实际传输 | `6.2.6` |
     | 用量 | `inputTokens` / `outputTokens` / `totalTokens` / `cost` | 事件 | 缺失「未提供」，不补假 0 | `5` |
     | 徽标 | `acp` + provider label / `fallback` | UI 状态 | 不静默降级；回退原因可读 | `3` |
     | WorkBuddy 审批 | `fs` / `terminal` / `command` options | 事件 | 复用审批卡；保留 provider option | `6.2.3`/`6.2.4` |
     | 空态/报错 | 无模型 / 认证失败 / automation-only | UI | 人话文案；不暴露英文堆栈/密钥 | `3`/`6.2.7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`routes/code.ts`、`workerHub.ts`、`CodeThread.tsx`、`WorkerStatusPopover.tsx`、`CodeQuestionCard.tsx`、`CodeRuntimeBadge.tsx`、`App.tsx`、测试；约 8 个文件。
   - 本片禁区：不改 S8/S9 运行时；不实现 S11 附件完整链路（本片只接图片展示/传输入口）；不实现 dsh SDK（S13）；不自动批准。
6. **验收断言与测试接缝**：
   - **前提** agy 会话和图片协议夹具，**操作** 切模型/模式、回复提问、检查图片元数据显示，**预期结果** 配置实参正确，问题可答，预览可读；真实图片发送验收在 S11。
   - **前提** WorkBuddy 会话，**操作** 触发 fs/terminal 审批，**预期结果** 审批卡显示完整命令/Diff；拒绝零改动。
   - **前提** WorkBuddy 声明命令、配置和团队能力，**操作** 执行一项真实命令、切换一项配置并观察团队，**预期结果** 原生响应可读，设置生效，子任务有正确归属。
   - **前提** dsh 默认 ACP，**操作** 切模型或思考强度、拒绝一次权限请求、停止当前轮次后再发消息，**预期结果** 权限卡与提问卡区分，取消后上下文与原生 ID 保留，原生模式和结构化提问能力显示不可用。
   - **前提** 三助手能力为空，**操作** 打开模型弹层，**预期结果** 显示默认 + 原因；不支持组合禁用。
   - **前提** 旧 ACP 会话，**操作** 打开，**预期结果** 徽标 ACP；不回归。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run apps/server/tests/acpCapabilities.test.ts apps/web/tests/acpUi.test.tsx`。
   - `[待核实]` `[人工]` 主力开发机：按 02 样例 4/5/6 及 §1.3 的分通道契约实测。dsh ACP 验模型/思考、单次审批、停止后续接；SDK 用 S13 独立验收，真实图片由 S11 验收。
   - 收尾：贴新鲜输出、回写账本。

### S11 M6 横切能力：附件 + 工作流目录

1. **交付结果（人话）**：可以给 Code 会话发图片/文件，附件只落在 NBot 数据目录，不写目标项目；内置工作流解压到 NBot 数据目录并只读挂载，prompt 只给路径和入口；不支持额外目录的助手（如 dsh）回退完整文本注入，不截断；目标项目始终零污染。
2. **范围与依赖**：仓库/目录 `packages/worker` + `apps/server` + `apps/web`｜新建数据结构：复用 S1 的 `code_messages.attachments`｜前置依赖：S3/S5/S7/S10。
3. **必读上下文清单**：
   - 方案设计：`.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1、§6.2.6、§6.3、§7 样例 4；本计划 §1.3。
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.5、§6 黄金成功样例 4。
   - 代码参考：`packages/worker/src/workflowEngine.ts`、`packages/worker/src/pathGuard.ts`、`apps/server/src/routes/code.ts`、`apps/web/src/components/ComposerBar.tsx`、`CodeThread.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 附件运行时 | `packages/worker/src/runtime/attachments.ts` → `AttachmentStore` | 接收、落盘、mime/大小/路径穿越校验、清理 |
     | 工作流目录 | `packages/worker/src/runtime/workflowBundle.ts` → `WorkflowBundleMount` | 解压到 `%NBOT_HOME%/workflows/...`；只读；additionalDirectories；回退文本注入 |
     | Hub 附件接口 | `apps/server/src/routes/code.ts` → `POST /api/v1/code/sessions/:id/attachments` | 临时接收/转存 Worker；不长期存 Hub |
     | Web 附件 | `ComposerBar.tsx`、`CodeThread.tsx` | 选择/预览/发送/错误提示 |
     | 测试 | `packages/worker/tests/attachments.test.ts`、`packages/worker/tests/workflowBundleMount.test.ts`、`apps/server/tests/attachments.test.ts` | 大小/类型/穿越/零污染 |

   - **关键输入 / 输出与持久化字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code_messages.attachments` | `id` / `name` / `mime` / `size` / `localPath` / `remoteRef` | jsonb 数组 | 默认 `[]`；只存元数据；不存大文件内容 | `6.1` |
     | 附件上传 | multipart / base64 | HTTP | 校验大小/类型；转存 Worker；不写项目目录 | `6.2.2` |
     | 附件落盘 | `%NBOT_HOME%/attachments/<sessionId>/<uuid>` | 文件路径 | 不写目标仓库；路径穿越拒绝；任务结束按配置保留/清理 | `6.1` |
     | 附件限制 | `maxSize` / `allowedMime` | 配置 | 超限 400；mime 校验；错误人话化 | `6.2.2`/`7` |
     | 工作流目录 | `%NBOT_HOME%/workflows/coding_flow/<bundleVersion>/` | 目录 | 只读；校验 bundle；不写目标仓库 | `6.2.6` |
     | `additionalDirectories` | 数组 | provider 参数 | 支持则挂载工作流目录；不支持回退文本注入 | `6.2.6` |
     | 回退注入 | `finalPrompt` | 文本 | 完整文本注入，不截断；resources/scripts 给路径说明 | `6.2.6` |
     | 附件传输 | `native image` / `resource` / 绝对路径 | provider 参数 | 按 provider 能力；不复制进项目 | `6.2.6` |
     | 零污染断言 | 目标目录无 `.agents/` / `AGENTS.md` | 测试断言 | clean-repo 前后文件列表一致 | `6.2.6`/`7` |

5. **改动边界与禁区**：
   - 预计新增/修改：`attachments.ts`、`workflowBundle.ts`、`runtime/types.ts`（`attachmentsDir`/`workflowBundleDir` 接线）、`routes/code.ts`、`ComposerBar.tsx`、`CodeThread.tsx`、`api.ts`、测试；约 10 个文件。
   - 本片禁区：不把附件写进目标项目；不长期存 Hub；不改 `../AICodingWorkFlow/coding_flow`；不跳过 mime/大小校验；不把工作流目录做成可写。
6. **验收断言与测试接缝**：
   - **前提** 在 agy、Cursor 的已验证通道选择真实图片并另外选择文件，**操作** 发带文字和纯图片的消息，**预期结果** 支持时 Agent 能识别内容，附件仅落 NBot 数据目录，项目无新增文件，历史可读。通道不支持图片时给出能力提示，保留用户已输入内容。
   - **前提** 超大/不支持 mime，**操作** 发送，**预期结果** 400 + 人话提示；不落盘。
   - **前提** 路径穿越 `../`，**操作** 发送，**预期结果** 拒绝；不写任何文件。
   - **前提** clean-repo + 内置工作流，**操作** 发消息，**预期结果** 工作流解压到 NBot 数据目录；clean-repo 无 `.agents/`/`AGENTS.md`；prompt 含路径/入口。
   - **前提** dsh 单 workspace，**操作** 发消息，**预期结果** 回退完整文本注入，不截断；仍不写项目。
   - **前提** 项目已有自身规则，**操作** 在同一会话切换默认工作流、指定技能和自由对话，**预期结果** 各条消息标明实际工作流，保留项目规则优先级；发送后项目和工作流只读目录均无额外改动。
   - **前提** 附件清理配置，**操作** 任务结束，**预期结果** 按配置保留/清理；不误删其他会话附件。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/attachments.test.ts packages/worker/tests/workflowBundleMount.test.ts apps/server/tests/attachments.test.ts`。
   - `[待核实]` `[人工]` `.`：agy、Cursor 各走已验证通道的真图操作，另在 clean-repo 验证 01 样例 4。通过标准为 Agent 能读取支持附件，目标项目和 NBot 只读工作流目录均无额外改动。
   - 收尾：贴新鲜输出、回写账本。

### S12 M6 横切能力：多助手恢复、断线补拉与空闲回收

1. **交付结果（人话）**：用各 Agent 验证重新打开页面、重启 Worker 后的补拉和续接。确实空闲 30 分钟后释放运行时，待审批或后台有子任务时继续保留。续接失效时用户能看到中断原因与可用的继续方式。
2. **范围与依赖**：仓库/目录 `packages/worker` + `apps/server` + `apps/web`｜复用 S1 的持久事件和 S3 的补拉｜前置依赖：S3/S5/S7/S10/S16。
3. **必读上下文清单**：
   - `.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.2、§6.2.5、§7；本计划 §1.3、§4 S1–S3/S8 及 §8 S16。
   - `.docs/NBot/01-NBot-需求说明.md` → §3.6、§6 失败样例；[Orca 的空闲回收条件](https://github.com/stablyai/orca/blob/f9f97b66f138ce45b00fa39b9473257de15b0ce2/docs/site/content/docs/agents/hibernation.mdx#L15-L30)。
   - `packages/worker/src/runtime/sessionManager.ts`（S1）、`packages/worker/src/client.ts`、`apps/server/src/ws/workerHub.ts`、`apps/web/src/lib/wsClient.ts`。
4. **关键模块与输入输出契约**：

   | 场景 | 模块或状态 | 预期行为 |
   | --- | --- | --- |
   | 真正空闲 | `SessionManager` / `idleTimeoutMs` | 最后活动后 30 分钟，且没有活动轮次、未处理的问答/审批或后台任务时回收。保留原生引用；新消息按绑定续接。 |
   | 页面到 Hub 断线 | `wsClient.ts` / `afterSeq` | 重订阅时用持久游标补拉，实时流按 S3 水位接续；旧游标超出保留期明确提示并刷新持久快照。 |
   | Worker 到 Hub 断线 | `client.ts`、`approvalGate.ts` / `interrupted_offline` | 中止未完成轮次，关闭已失效的审批和问答，拒绝新派活。重连时补发已采集的待确认事件，使用相同事件 ID。已执行改动可见，未批准的动作保持未执行。 |
   | Provider 退出 | `SessionManager`、`workerHub.ts` | 关闭失效请求；核对原生快照和已接收事件。无法补齐的区间提示缺口，结果未知的操作等待用户处理。 |
   | 原生续接或摘要交接 | 原生 ID、实际绑定 / `session_reset_required` | 同通道续接验证原上下文。历史补拉读取 Hub，和原生协议是否重播历史独立。原生引用失效、换通道或不支持续接时明确提示，经确认后新建并转交摘要。 |

5. **改动边界与禁区**：复用 S1–S3 的通用协议，S14 登记各助手与实际通道证据，明确区分 Claude 持久 ACP、旧 ACP 与 dsh ACP。离线与进程退出均不得产生跨轮次的迟到授权。
6. **验收断言与测试接缝**：
   - fake timers 走满 30 分钟后真正空闲的进程回收。同一测试再覆盖等待审批、等待回答和主轮结束后子 Agent 仍活跃三种情况，进程保持，最终结果可见。
   - 逐有权限的真实通道验证页面重连、Worker 断开或重启、provider 中断。覆盖已落库和已采集待发事件的重发去重、迟到审批、实时与补拉重叠和不可恢复缺口。
   - dsh ACP 分别验逐轮取消后的继续、关闭目标会话后的子任务收尾、原生恢复和独立的 Hub 历史回读。Cursor SDK 与 ACP 的引用用各自通道绑定验证。
   - Claude 持久 ACP 按 S16 绑定实际实施。Worker 重启续接后第一条新消息可使用旧约束，原生会话 ID 一致。协议恢复重放和 Hub 补拉同时发生时，历史展示只出现一次，旧轮次授权不再生效。旧无可信绑定会话按原行为和提示验收。
   - Worker 在线时审批等待 10 分钟仍 pending；主动拒绝、取消或 Worker 离线才按对应原因收尾。待批准操作未执行。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`，通过标准为退出码 0。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/sessionLifecycle.test.ts apps/server/tests/codeReplay.test.ts apps/web/tests/codeReplay.test.tsx`，通过标准为各类断线、空闲时钟、迟到请求、补拉和旧协议测试通过。
   - `[待核实]` `[人工]` 开发机和手机：模拟重启和断网，记录通道、版本、稳定游标、文件状态及不可恢复区间。

### S13 M7 可选能力：dsh SDK 观测与交互（默认关闭）

1. **交付结果（人话）**：dsh 默认用 ACP。通过执行前拦截和断线安全收尾验证的 SDK 通道，可提供真实审批、结构化提问和子代理事件。条件缺失时开关禁用并显示原因。
2. **范围与依赖**：仓库/目录 `packages/worker` + `apps/server` + `apps/web`｜复用 S1 的 `runtime_kind='dsh-sdk'`｜前置依赖：S8/S10/S12。
3. **必读上下文清单**：
   - `.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.3（dsh SDK）、§6.2.4、§6.2.7、§7 样例 5、Q-04/Q-06；本计划 §1.3。
   - 固定版本参考：[SDK 审批、结构化问答和事件](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/sdk/protocol/README.md#L23-L65)、[SDK 关闭边界](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/sdk/protocol/README.md#L113-L121)。
   - `.docs/NBot/01-NBot-需求说明.md` → §3.6。
   - `packages/worker/src/runtime/dshAcpRuntime.ts`（S8）、`packages/worker/src/runtime/index.ts`、`apps/web/src/components/CodeThread.tsx`。
4. **关键模块与输入输出契约**：

   | 角色 | 路径或字段 | 契约 |
   | --- | --- | --- |
   | 启用条件 | `enabled` / `reason` | 默认 `false`；Worker 和 Hub 下发给 UI 同一支持状态，启动前也在 Worker 强制校验。 |
   | 可选运行时 | `packages/worker/src/runtime/dshSdkRuntime.ts` | 目标宿主通过执行前拦截和断线门禁后，按会话隔离 SDK 运行时；把事件关联到正确的上下文和子 Agent，停止本会话不会影响并发会话。 |
   | SDK 审批 | `initialize.approvalRequests` / `approval/request` | 显式启用后才开放。以可信、执行前事件绑定原生调用 ID 和待执行路径或命令；只靠工具名或描述不能授权。无法绑定时拒绝操作并保持该模式禁用。 |
   | SDK 问答 | `initialize.capabilities.userQuestions` / `user-question/ask` | 显式启用后保留每题原生 ID 与完整答复，按会话和请求校验；关闭、断线或取消的请求丢弃迟到响应。问答关闭与停止执行分别处理。 |
   | SDK 停止 | `shutdown` / 运行时退出 | `0.2.2-rc.5` 没有逐轮取消或逐会话关闭方法。按进程级收尾验证待审请求、问答、子任务与已采集事件；仅停止目标运行时。每个权限模式都要实测，`full` 也适用。 |
   | 回退 | `DSH_SDK_UNAVAILABLE` | 已知尚未提交时可使用验证过的 ACP；结果未知时提示中断，保留各通道的原生会话绑定。 |

5. **改动边界与禁区**：按 §1.3 在本片前确认是否具备执行证据。能力不成立时验收默认 ACP 与明确禁用状态，登记 SDK 为待复验或留待后续设计。
6. **验收断言与测试接缝**：
   - 默认关闭时可通过 ACP 发起任务，SDK 状态或开关显示真实限制。
   - 尝试开启缺保护的模式仍保持禁用；直接请求启动也被 Worker 拒绝。
   - 启用后的实测分开验证审批的单次同意/拒绝、结构化提问与撤回、子代理事件归属、SDK 退出或断线后的请求和子任务收尾。迟到决议不得放行，没有明确提交结果的请求不重发。门禁未通过时验证禁用原因及 ACP 默认链路。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`，通过标准为退出码 0。
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/dshSdkRuntime.test.ts apps/web/tests/dshSdkUi.test.tsx`。回放固定版本 SDK 的审批、问答和事件帧，断言能力协商、绑定失败拒绝、重复响应去重和进程级停止；同时核对 ACP 默认可用。
   - `[待核实]` `[人工]` 开发机：门禁通过时真实 SDK 冒烟并记录；缺证据时验证开关禁用和真实 ACP 继续可用。

### S14 M8 交付：7 助手真机矩阵、兼容回归与文档

1. **交付结果（人话）**：7 个外部助手逐项验证能有效派活，标明实际通道、版本、能力及待复验项。保留聊天、记忆、家庭隔离、备份与已有 Code 会话的回归证据，完成升级、回退、手机审批和使用说明。
2. **范围与依赖**：仓库/目录 `.`｜新建数据结构：无｜前置依赖：S1–S12、S16；S13 纳入可用能力时须有实测，否则验证禁用状态和 dsh ACP。
3. **必读上下文清单**：
   - `.docs/NBot/01-NBot-需求说明.md` → §5 Q-01、§6 黄金成功样例 2/4/5 及失败样例。
   - `.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.7、§6.3、§7；本计划 §1.3、§3。
   - `.docs/NBot/03-NBot-M9-Code工作区改版-实现切片计划.md` → S8 回归清单。
   - `.agents/rules/项目基线.md` → §2、§3、§4、§5。
4. **七助手真机矩阵**：

   记录测试日期、主力机 OS、版本、实际通道、实际权限、账号就绪状态、操作和结果、证据位置、受阻原因与复验条件。真机列按「通过 / 待验证 / 受阻」登记，切片仍使用 §2.1 六态。以下各项先满足 01 黄金样例 2 的有效派活，再按各自通道验收增量能力。

   | 助手 | 计划通道 | 差异化验收与现有待复验项 |
   | --- | --- | --- |
   | Codex | app-server；可用时复验 ACP，再验只读 CLI 的标识和限制 | 02 样例 1，三轮、模型/思考、结构化问答、真实审批、续接与断线；本机 PATH 缺 `codex-acp`。 |
   | OpenCode | 锁定版本的 server + SDK | 02 样例 2，模型/Agent、原生命令与技能、fork、权限 Diff、用量、压缩、子会话及恢复。 |
   | Cursor | 经 S6 验证的本机 ACP 或 SDK | 02 样例 3 与 §1.3，分别记录通道的多轮、模型、Diff、权限、恢复和回退；真实图片见 S11。 |
   | Antigravity | 官方 `agy acp` | 02 样例 4，宿主登录、续接、模型/思考、图片、提问和权限。 |
   | dsh | 官方 `dsh --profile acp`；SDK 单列可选 | ACP 验模型/思考、一次审批、取消后继续、关闭收尾、原生续接和独立补拉。SDK 实测审批、结构化提问、子代理与进程级收尾，或记录禁用原因并回归 ACP。 |
   | WorkBuddy | `codebuddy --acp` | 02 样例 6，文件/终端工具代理、命令、配置、团队事件和恢复。当前 PATH 缺 `codebuddy`，等待安装与登录后复验。 |
   | Claude Code | S16 持久 `claude-agent-acp` | 真实 ACP 多轮、同一原生 ID、Worker 重启续接、原生审批和断线收尾。同时验 M9 Codex→Claude 摘要交接。入口缺失登记受阻；旧 ACP 和只读 CLI 另记兼容结果。 |

5. **改动边界与禁区**：整理使用说明、发布回退步骤和实测证据。01 §5 Q-01 允许已授权助手先完成测试，缺授权或依赖的对应项保持待复验，七助手验收保持开放。
6. **验收断言与测试接缝**：
   - 全仓类型、检查、测试和构建均成功。保留聊天、语音兜底、三层记忆、家庭隔离和备份回归。
   - PGlite、真实 PostgreSQL 16 分别验证空库和带旧消息、审批规则、会话的 0014 升级；验证应用回退后旧数据可读，已存新运行时的会话显示可用范围。
   - 七助手逐项实际派活。桌面和手机验证同目录双会话并行、真实审批、拒绝和撤销、在线等待 10 分钟、Worker 断线及 Agent 摘要交接。覆盖历史会话兼容和工作流规则优先级、切换与零污染。
   - Claude 必测 S16 真机续接。dsh ACP 为必验，SDK 启用才统计其原生交互；禁用时保留原因与 ACP 回归。模拟和只读兜底证据分别登记，缺失的必验项待复验。
7. **验证命令与证据边界**：
   - `[已核实]` `[自动]` `.`：`npm run typecheck`、`npm run lint`、`npm run build`，以本次退出码 0 为准。
   - `[待核实]` `[自动]` `.`：`npm test` 或完整分批覆盖，记录测试文件、退出状态与总数。
   - `[待核实]` `[自动]` `.`：`npm run db:migrate` 分别指向临时 PGlite 和测试 PostgreSQL 16；记录驱动、迁移、历史回读和升级回退结果。
   - `[待核实]` `[人工]` 主力电脑、桌面、手机：按矩阵记录具体操作；其他宿主仅按实际支持范围记录。检查输出及文档脱敏，回写账本。

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-09 | 全部 | 原 M9 前置口径写为 S3/S6。现按 §1.2 以 M9 S3/S4a/S5/S6 为 S1 前置，S3 手机闭环再依赖 M9 S7 | 修正依赖；M9 S4b 由 S15 接续 | `已废止` |
| 2026-12-09 | 全部 | 用户拍板：阶段 4 采用 `auto` 全自动模式，Git `slice-auto`，仅本地提交 | 与项目基线一致；无需回写 | `已拍板(覆盖契约)` |
| 2026-12-09 | 全部 | 已刷新 `.agents/rules/项目基线.md` 的 Git 初始化状态、当前分支、`typecheck/lint/build` 核实状态、Node/npm/vitest 版本与 `codebuddy` 缺失记录 | 不改业务红线；无需回写 01/02 | `仅记录(不改契约)` |
| 2026-12-09 | S1 前 | M9 S2 自测通过并存档 `7412d88`，其余切片状态以 M9 原账本为准 | 实施前按 §1.2 核对 | `仅记录(不改契约)` |
| 2026-12-09 | S9/S14 | 本机 PATH 缺 `codebuddy`；S9 可模拟，S14 等实际通道安装与登录后复验 | 01 §5 Q-01、02 Q-05 | `仅记录(不改契约)` |
| 2026-12-09 | S6/S7/S14 | 本机 `@cursor/sdk` 尚未安装；S6 预检本机 ACP 和 SDK 的实际权限、版本、套餐及凭据 | 通道及模式按 §1.3 同步 02 | `仅记录(不改契约)` |
| 2026-12-09 | S1–S14 | 用户同意按计划审查建议调整切片。S1–S3 建立权限、恢复和回退，后续按真实能力扩展，S14 保留七助手验收 | 与 02 的同步项集中在 §1.3，阶段 4 前回写。01 已定产品规则延续 | `已拍板(覆盖契约)` |
| 2026-12-09 | S2/S16/S14 | 既有实查记录 PATH 缺 `codex-acp`、`claude-agent-acp`。执行时重新探测，缺失按各切片登记待复验 | 只读 CLI 单独记录；真实 ACP 结果按 S16/S14 验收 | `仅记录(不改契约)` |
| 2026-12-09 | S8/S10/S12/S13/S14/S16 | 用户同意将 dsh ACP/SDK 版本契约修正与 Claude 持久 ACP 纳入本期。S16 在 S8 后、S12/S14 前执行。 | §1.3 列明 02 回写点；01 原有权限和七助手验收口径适用 | `已拍板(覆盖契约)` |
| 2026-12-09 | S1–S13/S15/S16 | 原生运行时、持久事件、能力目录、提问卡、附件中转与分叉已落码并通过定向/全量自动化；真实外部助手登录与真机矩阵未完成。 | 不改契约；真机证据待 S14 补齐 | `仅记录(不改契约)` |
| 2026-12-09 | S5/S10 | OpenCode 原生命令/技能入口、WorkBuddy commands/config options/Agent Teams 的原生 UI 尚未接入；运行时尚无对应执行方法或 UI 动作面板。 | 后续补充，不改变既有验收口径 | `仅记录(不改契约)` |
| 2026-12-09 | S14 | 本机缺 `codebuddy` 与 `claude-agent-acp`，真实 7 助手矩阵、手机/桌面真机与 02 §1.3 回写未完成，S14 置 `受阻`。 | 01 §5 Q-01 / 02 Q-05；安装登录后复验 | `待拍板(受阻)` |

---

## 6. 最终交付清单

- [ ] §1.3 已同步 02，M9 前置到位；按六态记录各必选切片的结果。S13 的真机能力或禁用状态有证据。
- [ ] S3 真机闭环通过；S16 Claude 持久 ACP 派活、原生审批、同一原生 ID 的多轮和重启续接通过；S12 覆盖各通道的原生续接、历史补拉、摘要交接和迟到授权。
- [ ] dsh 默认 ACP 的单次审批、取消后继续、关闭收尾和独立原生续接通过。S13 启用时有 SDK 审批、问答、子代理和进程级收尾证据；关闭时有原因和 ACP 回归证据。
- [ ] S14 七助手逐个完成有效派活；02 样例 1–6、01 黄金成功样例 2/4/5 与失败样例有对应结果。待复验的必验项继续登记，全部闭环后由用户验收。
- [ ] 全仓 `typecheck`、`lint`、`test`、`build` 本次执行通过；测试分批时核对完整文件清单。
- [ ] PGlite 与 PostgreSQL 16 的空库、0014 数据升级和应用回退回读通过。
- [ ] 主力机、桌面和手机三端验证权限、并行会话、工作流切换、图片附件与零污染。
- [ ] README 及交付说明记录使用、升级、回退和复验入口；完成凭据脱敏。

---

## 7. 后续补充：M9 S4b 模型能力 / 思考强度接线（原生适配器完成后）

> **来源**：`.docs/NBot/03-NBot-M9-Code工作区改版-实现切片计划.md` S4b。
> **状态**：待开工（本计划 S15）；前置为 S1 能力目录、S2 Codex、S4 OpenCode、S6 Cursor、S8/S9/S10 ACP 深适配、S14 七助手真机回归全部完成。
> **目的**：原生适配器能力目录稳定后，一次性把模型列表、思考强度、权限能力接到 M9 的会话设置与模型弹层，不再单独维护旧的 ACP 探测。

**范围**

1. 用原生 `AgentCapabilities/ModelCatalog` 填充 `CodeAgentStatusDto.models/reasoningEfforts/modelListSource/modelListNote`，Worker hello/心跳上报，Hub `/code/status` 原样返回。
2. 会话创建、`PATCH /code/sessions/:id/settings`、`switch-agent` 统一用同一能力目录校验 `modelId/reasoningEffort/permissionMode`；取不到时只显示默认模型或不可用原因，**不伪造模型**。
3. Web 新会话页/模型弹层按能力目录渲染模型、思考强度、权限；不支持的选项隐藏或禁用并显示原因；保留 runtime 徽标。
4. 覆盖 7 助手与各自回退通道；补能力目录单测、会话设置 API 测试和模型弹层 UI 测试。

**验收**

- 每个可用 Agent 的模型/思考强度来自实际通道；未登录、关闭或版本不支持时显示不可用原因。
- 不支持的模型/强度不能提交；默认模型回退可用；切换 Agent 后模型/强度按新助手能力重置。
- 7 助手真机矩阵与 M9 会话设置/切换/审批回归通过。
- 完成后回写 M9 03 台账 S4b 为「已验收」，把证据同步到 `01` Q-01 与 M9 02，并**及时更新 `.docs/NBot/参考材料/后续优化清单.md`**（将本条标记完成/移出待办）。

**与 S14 的边界**：S14 只验证运行时与七助手闭环，不把模型 UI 作为前置；S4b 作为 S14 之后的补充切片执行，避免阻塞原生适配器主线。

---

## 8. 本期增量切片

### S16 M10 Claude Code：持久 ACP 与真实续接

1. **交付结果（人话）**：让 Claude Code 在同一个原生会话连续接任务。重启 Worker 后能沿用原话题和约束继续做，涉及敏感操作时显示审批并等待用户决定。
2. **范围与依赖**：仓库/目录 `packages/worker` + `apps/server` + `apps/web`｜数据结构：复用 S1 会话绑定、审批字段及持久事件｜前置依赖：S8。S12、S14 依赖本片；S15 在 S14 后执行。
3. **必读上下文清单**：
   - `.docs/NBot/01-NBot-需求说明.md` → §3.5、§3.6、§3.9、§5 Q-01、§6 黄金成功样例 2/5 与失败样例。
   - `.docs/NBot/02-NBot-Code原生适配器-方案设计.md` → §6.2.1–§6.2.5、§6.2.7、§6.3 与 §7；按本计划 §1.3 回写全链路支持口径。
   - `.docs/NBot/03-NBot-M9-Code工作区改版-实现切片计划.md` → S4a；本计划 §4 S1/S3/S8，S12 与 S14。
   - `packages/worker/src/adapters/claude.ts`、`packages/worker/src/adapters/acpBase.ts`、`packages/worker/src/client.ts`、`apps/server/src/routes/code.ts`。
   - [ACP 会话协商](https://agentclientprotocol.com/protocol/v1/session-setup) · [Claude ACP 上游恢复实现](https://github.com/agentclientprotocol/claude-agent-acp/blob/c94ba9e31134568551781f197c2348e887fd397c/src/v1/acp-agent.ts#L2307-L2367)。实现前记录本机实际 bridge 版本和握手能力。
4. **关键模块与输入输出契约**：

   | 对象 | 字段或入口 | 约束与行为 |
   | --- | --- | --- |
   | Claude 持久 ACP | `packages/worker/src/runtime/claudeAcpRuntime.ts`、S8 通用运行时和注册 | 复用 `claude-agent-acp`，按会话绑定管理进程并给持久实现独立标识。上层 `RuntimeKind` 沿用 `acp`。 |
   | 会话绑定 | `external_session_ref` | 首次取得可用原生 ID 后尽早按 S1 契约持久化；Hub 确认绑定后才对外显示可恢复。旧轮次迟到记录不得覆盖新绑定。 |
   | 会话绑定 | `provider_meta` | 按 Agent、实际实现、Worker、账号配置和授权工作区校验恢复资格。缺少可信绑定的历史行按原路径运行或提示显式交接。 |
   | 多轮与重启 | `session/new` / `session/prompt` | 首轮创建，连续轮次复用原生 ID。请求只对当前绑定和轮次生效。 |
   | 原生续接 | `session/resume` 或 `session/load` | 按实际协商启用。若加载会重放历史，历史帧用只读路径去重，同一事件不重复展示，也不重放审批或工具操作。续接失败显示原因，由用户确认可用的继续方式。 |
   | 真实审批 | `session/request_permission` | 将请求关联到当前会话、轮次、实际命令或路径与原生选项。按 01 §3.6 与 S1/S3 规则处理拒绝、撤销、断线和迟到决议。以真实执行前拦截证据确定可用权限模式。 |
   | 结束与回收 | 停止、关闭与空闲 | 按实际协商的协议和进程收尾处理，关闭已失效的授权请求，保留可恢复绑定；空闲回收及故障覆盖见 S12。 |
   | Web/Hub 展示 | 运行时徽标、通用审批卡和恢复提示 | 复用 S3 展示实际的 Claude 持久 ACP、旧 ACP 或只读 CLI 以及各自可用状态。 |
   | M9 交接 | 原有 S4a 摘要 | 切入 Claude 时为新绑定创建原生会话，交接摘要注入一次。后续多轮与重启沿用同一个 Claude 原生 ID，旧 Agent 已失效的事件不写回。 |

5. **改动边界与禁区**：复用共用运行时和现有审批界面，验证真实可用的权限范围。模型和思考强度接线由 S15 承接。Claude 专属 SDK、团队 UI、检查点等高级入口列为后续评估。保留旧会话历史、旧审批和显式只读降级。凭据只留在主力开发机。
6. **验收断言与测试接缝**：
   - **真机多轮与重启**：第一轮提供一个可检查的上下文约束，第二轮继续；关闭并重启 Worker 后第三轮追问。三轮使用同一 Claude 原生 ID，回复仍使用该约束；历史与审批没有重复展示。
   - **审批与收尾**：在隔离测试目录通过 Claude 持久 ACP 验一次批准与拒绝，核对审批前无相应改动，批准只执行当前请求，拒绝无相应改动。审批中模拟断线，晚到批准不放行，已执行结果仍可读。
   - **M9 与历史兼容**：验证 Codex→Claude 的摘要只交接一次，后续即时多轮和重启续接复用 Claude 原生 ID。模拟旧 Agent 迟到帧、旧行缺可信绑定、引用失效及只读兜底，分别核对界面状态和历史。
   - **环境就绪**：按实际 `claude-agent-acp` 版本、本机登录、工作区和权限记录证据。入口缺失时标记真机受阻，Mock、旧 ACP 和只读 CLI 结果分别记账，S16 真机闭环保留待复验。
7. **验证命令与证据边界**：
   - `[待核实]` `[自动]` `.`：`npx vitest run packages/worker/tests/claudeAcpRuntime.test.ts apps/server/tests/codeClaudeRuntime.test.ts apps/web/tests/codeRuntimeUi.test.tsx`，以会话绑定、恢复重放、权限和既有兼容断言通过为准。
   - `[已核实]` `[自动]` `.`：`npm run typecheck` / `npm run lint`，以本次退出码 0 为准。
   - `[待核实]` `[人工]` 主力开发机、桌面与手机：按上述场景验真实桥版本、三轮、重启续接、审批和旧路径提示；采集脱敏日志和原生会话 ID 关联证据。
