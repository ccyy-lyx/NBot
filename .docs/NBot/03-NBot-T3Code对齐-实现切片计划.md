# NBot T3Code 对齐实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（均基于工作区根定位；执行每个切片前只打开必读清单点名章节）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md`
> - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md`
> - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`
> **拍板日期**：2026-12-09｜**前置说明**：P0 Codex 启动 shim 修复走通道一 `wf-fix`，不计入本 03 的 12 个切片；修复前真实 Codex 验收顺延，Mock/其他 Agent 可先推进。`02` Q-01~Q-06 均为 `获批按默认推进`，无阻断开工项。
> **排期入口**：本计划已登记到 `.docs/NBot/参考材料/后续优化清单.md` 的「Code 工具可观测性与 MCP 安全（T3Code 对齐）」一节，供后续逐片排期。

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint` | 无；与 `.agents/rules/项目基线.md` 一致 |
| 全量测试 | `.` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npm test`（内存不足时分包/CI 复跑） | 无；基线注明全量运行受内存限制 |
| 生产构建 | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run build` | 无 |
| 数据库迁移 | `apps/server` | `feat/code-workspace-redesign` | `[待核实]` `[自动]` `npm run db:migrate` | 无；本轮按切片新增 `0016`~`0020` 五个迁移 |
| Worker 单测 | `packages/worker` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run build --workspace @nbot/worker`；定向 `npx vitest run packages/worker/tests/...` | 无 |
| Web 组件测试 | `apps/web` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck --workspace @nbot/web`；定向 `npx vitest run apps/web/tests/...` | 无 |

> 实查说明：`.agents/rules/项目基线.md` 有一处既有本地修改，但仓库目录、技术栈、分支与验证命令未漂移；本计划不需要刷新基线。`apps/web/tests/sidebarNav.test.tsx`、`scripts/start-code-worker.*` 等是既有未跟踪文件，不属于本计划新增。

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：严格按 `slice-auto` 执行；每个子切片自测通过且脱敏检查无误后，才在当前功能分支 `feat/code-workspace-redesign` 本地 `git commit` 存档；全档禁 `git push`、合并主干、强推、`git reset --hard`、在 `main` 直接编码。
- **保护禁区**：严禁删改 `.docs/NBot/01-NBot-需求说明.md` 既有口径、`.agents/rules/项目基线.md`、记忆/群聊/备份服务、`packages/worker/src/approvalGate.ts` 的审批语义；严禁把原型 HTML 拷进 `apps/`；严禁放宽验收断言或造假测试。
- **项目特有红线摘要**：
  1. ARM64 全栈兼容：服务端与原生依赖必须支持 `linux/arm64`。
  2. 三层记忆对话层绝对隔离：不得让 T3 对齐功能触碰记忆上下文拼装。
  3. Code 权限分级与零误改：不得改变“完全访问 / 需审批 / 只读分析”语义；MCP 白名单不得静默回退到全部允许。
  4. 内置 coding_flow 零污染：不得向目标项目写 `.agents/` 或 `AGENTS.md`；工作流模式只改注入方式。
  5. 凭据脱敏：工具参数/结果、MCP 审计、日志不得落明文 Token、API Key、私钥。
- **P0 前置**：Windows `detectBinary` 可能命中 npm 无扩展名 shim，导致 `CodexAppServerRuntime.openSession()` 报 `JSONL_RPC_EXITED`。该问题走 `wf-fix`，不在本 03 切片内；修复前 S1–S12 用 Mock/其他 Agent 验收，真实 Codex 验收顺延并登记在第 5 节。
- **迁移协作约定**：`0016`~`0020` 按 S4 → S6 → S8 → S10 → S11 顺序新增；每个切片只追加自己的 DDL，不改前序语句；统一使用默认值与 `IF NOT EXISTS` 保证可重复执行；禁止两个切片并行修改同一迁移文件。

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
| S1 | M1 工具时间线 | Worker 工具事件归一化 | `packages/shared` + `packages/worker` | — | Codex 命令/MCP/搜索/文件事件带上类型、服务名、工具名、状态、耗时和脱敏摘要；单测/fixture 可验证（黄金样例 2） | 待开工 | — |
| S2 | M1 工具时间线 | Web 本轮工具摘要 + 时间线 | `apps/web` | S1 | Codex 回复出现“本轮调用 7 个工具”和分类 chips；展开看时间线，started/completed 合并为一行（黄金样例 2） | 待开工 | — |
| S3 | M1 工具时间线 | Web 工具结果卡 | `apps/web` | S2 | 展开后看到命令输出、MCP 结果、网页来源、错误卡和文件 Diff；长内容折叠/截断（黄金样例 2） | 待开工 | — |
| S4 | M2 工作流三模式 | 工作流模式后端 | `packages/shared` + `apps/server` + `packages/worker` | — | 会话保存 `workflowMode`；NBot 模式注入规范并禁用冲突插件，原生/关闭不注入；API/单测可验证（黄金样例 4） | 待开工 | — |
| S5 | M2 工作流三模式 | 工作流模式 Web | `apps/web` | S4 | 会话顶部出现“工作流：NBot 自动”菜单；切到原生/关闭后下一条消息标签变化，历史消息保留当时标签（黄金样例 4） | 待开工 | — |
| S6 | M3 联网三态 | 联网搜索后端 | `packages/shared` + `apps/server` + `packages/worker` | S4 | 会话保存 `webSearchMode`；Codex 线程按 inherit/on/off 配置；API/单测可验证（黄金样例 2/4） | 待开工 | — |
| S7 | M3 联网三态 | 联网搜索 Web | `apps/web` | S6 | 顶部“联网：跟随助手”菜单可切三态；切换后提示“新会话生效”；Codex 不支持时置灰说明（黄金样例 2/4） | 待开工 | — |
| S8 | M4 能力透视 | 能力探测 + Hub 存储 | `packages/worker` + `apps/server` + `packages/shared` | S4、S6 | 会话初始化后上报 skills/MCP 服务/工具数；Hub 存储并在 API 返回，本次加载数据可查（黄金样例 5） | 待开工 | — |
| S9 | M4 能力透视 | 本次加载 Web | `apps/web` | S8 | 点“本次加载”看到工作流、37 技能、10 MCP、联网/权限状态；空态/探测失败有说明（黄金样例 5） | 待开工 | — |
| S10 | M5 MCP 安全 | MCP 白名单后端 | `packages/shared` + `apps/server` + `packages/worker` | S8 | 工作区可切 `all/allowlist`；白名单外 MCP 服务在 Codex 线程中工具数为 0；API/单测可验证（黄金样例 5/6） | 待开工 | — |
| S11 | M5 MCP 安全 | MCP 审计后端 | `packages/shared` + `apps/server` | S1、S8 | MCP 调用完成后写审计（服务/工具/风险/状态/耗时/脱敏预览）；审计 API 可查、分页（黄金样例 5/6） | 待开工 | — |
| S12 | M5 MCP 安全 | MCP 设置与审计 Web | `apps/web` | S10、S11 | 设置页可勾选 MCP 白名单；审计页可按服务/失败筛选；空态/无权态有文案（黄金样例 5/6） | 待开工 | — |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | —（尚未开工） |
| 当前验收状态 | `待开工` |
| 当前关联审查报告状态 | `未触发`（触发 `wf-review` 后记 `通过 / 不通过 + 日期`） |
| 本轮改动摘要与人工前置项 | P0 Codex 启动 shim 修复待走 `wf-fix`；S1–S12 可先用 Mock/其他 Agent 推进 |
| 已启用外部降级占位 / 遗留说明 | Mock Codex app-server 仅用于单测；真实 Codex 验收在 P0 修复后补 |
| 下一轮续跑入口 | `M1` / `S1` |
| 更新日期 | 2026-12-09 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 需求 §3.10.2 | 工具调用摘要、时间线、结果卡 | S1、S2、S3 | — |
| 需求 §3.10.3 | 本次加载能力透视 | S8、S9 | — |
| 需求 §3.10.4 | 工作流三模式 | S4、S5 | `disabledPluginIds` 插件 ID 需真机复验 |
| 需求 §3.10.5 | 联网搜索三态 | S6、S7 | 不支持时置灰说明，不静默假装生效 |
| 需求 §3.10.6 | MCP 白名单、审计、只读 token 建议 | S10、S11、S12 | 工具级审批/MCP 代理放二期（已拍板） |
| 需求 §3.10.7 | 明确不做完整 MCP App、MCP 代理、工具级审批、IDE 化 | — | 不设切片；D-15/D-16/D-17 已拍板 |
| 需求 §3.10.8 | 工具可读、三模式不互相污染、联网三态、MCP 审计/白名单、空态/错误态 | S1–S12 | 每片验收断言覆盖 |
| 黄金样例 2 | Code 手机远程、7 助手、同目录多会话、工作区外审批 | S1、S2、S3、S5、S7 | 增量断言：工具时间线、工作流标签、联网三态 |
| 黄金样例 4 | 内置编程工作流零污染、会话中切换 | S4、S5 | 增量断言：NBot/原生/关闭切换不写目标目录 |
| 黄金样例 5 | M9 工作区改版、完全访问、Agent 中途切换 | S8、S9、S10、S11、S12 | 增量断言：本次加载、MCP 白名单、审计 |
| 黄金样例 6 | 离线、拒绝、断线零改动 | S10、S11、S12 | 增量断言：白名单外服务不可调用、审计可追溯 |
| 数据结构 | `code_sessions.workflow_mode` | S4 | 默认 `nbot`；历史会话兼容 |
| 数据结构 | `code_sessions.web_search_mode` | S6 | 默认 `inherit`；历史会话兼容 |
| 数据结构 | `authorized_projects.mcp_policy_mode` | S10 | 默认 `all`；老工作区不突变 |
| 数据结构 | `code_mcp_server_policies` | S10 | 按工作区隔离 |
| 数据结构 | `code_mcp_audit` | S11 | 独立保留 180 天；会话删除置空 |
| 数据结构 | `worker_nodes.mcp_servers` | S8 | 最近一次探测快照 |
| 数据结构 | `code_session_events.payload.tool` | S1、S2、S3 | 复用现有事件表，不新增展示表 |
| 接口 | `PATCH /api/v1/code/sessions/:id` 增加 `workflowMode` / `webSearchMode` | S4、S6 | owner-only |
| 接口 | `GET/PUT /api/v1/code/projects/:id/mcp-policy` | S10 | owner-only |
| 接口 | `GET /api/v1/code/mcp/servers` | S8 | owner-only |
| 接口 | `GET /api/v1/code/mcp/audit` | S11 | owner-only，分页/筛选 |
| Worker 协议 | `code.run_turn` 增加 workflowMode/webSearchMode/mcpPolicy | S4、S6、S10 | 缺省值兼容旧 Worker |
| Worker 协议 | `code.stream` 增加 `payload.tool` | S1 | 旧事件按 `itemType` 兼容 |
| Worker 协议 | `capability_update` 增加 skills/mcpServers/webSearch | S8 | 探测失败只影响展示，不阻塞发消息 |
| 页面 | 工具摘要/时间线/结果卡 | S2、S3 | 原型 `t3code-alignment.html` |
| 页面 | 本次加载弹层 | S9 | 同上 |
| 页面 | 工作流菜单 | S5 | 同上 |
| 页面 | 联网菜单 | S7 | 同上 |
| 页面 | MCP 设置与审计 | S12 | 同上 |
| Q-01~Q-06 | MCP 默认 all+审计、审计 180 天、NBot 模式禁用 superpowers、不做搜索域名白名单、结果截断 8KB/4KB、MCP Apps 后置 | 全部 | 均 `获批按默认推进`，不阻断 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 M1 工具时间线：Worker 工具事件归一化

1. **交付结果（人话）**：Codex 跑命令、调 MCP、搜索、改文件时，事件里能稳定看到“这是什么工具、哪个服务、成功还是失败、用了多久、参数/结果摘要”；不显示任何明文密钥。
2. **范围与依赖**：仓库/目录 `packages/shared`、`packages/worker`｜新建数据结构/表：无（复用 `AgentEvent.payload`）｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.2`、`§3.10.8`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.4`、`§6.5`、`§7`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`packages/worker/src/runtime/codexEventNormalizer.ts`、`packages/worker/src/runtime/types.ts`、`packages/shared/src/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeToolMeta` | 定义工具元数据；S2/S3/S11 复用 |
     | 归一化 | `packages/worker/src/runtime/codexEventNormalizer.ts` → `normalizeCodexItem` | 从 Codex item 提取 `payload.tool` |
     | 运行时类型 | `packages/worker/src/runtime/types.ts` → `AgentEvent.payload` | 允许携带 `tool` |
     | 测试 | `packages/worker/tests/codexEventNormalizer.test.ts` + fixture | 覆盖 command/MCP/search/file 与脱敏/截断 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeToolMeta` | `kind` | `'command' \| 'file' \| 'mcp' \| 'search' \| 'subagent' \| 'other'` | 必填；按 itemType 映射 | `6.4.1` |
     | `CodeToolMeta` | `server` | `string \| undefined` | MCP 服务名；非 MCP 为空 | `6.4.1` |
     | `CodeToolMeta` | `name` | `string \| undefined` | MCP 工具名/命令首行/搜索 query | `6.4.1` |
     | `CodeToolMeta` | `status` | `'running' \| 'completed' \| 'failed' \| 'cancelled' \| undefined` | 优先 item.status，否则按 phase 映射 | `6.4.1` |
     | `CodeToolMeta` | `durationMs` | `number \| undefined` | 非负；缺失不伪造 0 | `6.4.1` |
     | `CodeToolMeta` | `risk` | `'read' \| 'write' \| 'unknown' \| undefined` | `readOnlyHint`/`destructiveHint` 推导 | `6.4.1` |
     | `CodeToolMeta` | `argumentsPreview` | `string \| undefined` | 脱敏后 ≤2KB；超出标 `truncated` | `6.4.3` |
     | `CodeToolMeta` | `resultPreview` | `string \| undefined` | 脱敏后 ≤4KB；超出标 `truncated` | `6.4.3` |
     | `CodeToolMeta` | `truncated` | `boolean \| undefined` | 任一预览被截断时为 true | `6.4.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`packages/worker/src/runtime/codexEventNormalizer.ts`、`packages/worker/src/runtime/types.ts`、`packages/worker/tests/codexEventNormalizer.test.ts`、fixture（约 5~6 个文件）。
   - 本片禁区：不改审批语义、不改 Hub/Web、不存完整 MCP 结果、不把 token/Authorization 写入事件。
6. **验收断言与测试接缝**：
   - 观察接缝：`normalizeCodexItem` 的函数输出 / `AgentEvent.payload.tool`。
   - **前提** Mock Codex item 包含 command、MCP、search、file 的 started/completed，**操作** 调用归一化，**预期结果** `tool.kind/server/name/status/durationMs` 正确；同一 `providerItemId` 的 started/completed 都可识别，不丢状态。
   - **前提** 参数/结果含 `Bearer xxx`、`ghp_xxx`、`sk-xxx`，**操作** 归一化，**预期结果** 预览中不出现明文；超过 2KB/4KB 时截断并标 `truncated: true`。
   - **前提** MCP item 没有 annotations，**操作** 归一化，**预期结果** `risk: 'unknown'`，不伪造 read。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/codexEventNormalizer.test.ts` → 通过标准：全部通过，无未处理异常。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/worker` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S2 M1 工具时间线：Web 本轮工具摘要 + 时间线

1. **交付结果（人话）**：Codex 每轮回复里先看到“本轮调用 N 个工具”和分类 chips；点开后按时间顺序看每个工具的状态、耗时和结果预览，不再是一堆原始 `[tool_call]` 文本。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.2`、`§3.10.3`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.4.2`、`§7`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/tests/codeRuntimeUi.test.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 组件 | `apps/web/src/components/ToolTimeline.tsx` → `ToolTimeline` | 接收事件，按 runId 分组、按 providerItemId 合并、渲染 chips/时间线 |
     | 页面集成 | `apps/web/src/components/CodeThread.tsx` | 在 agent 消息中挂载 ToolTimeline；保留 Diff/审批卡 |
     | 测试 | `apps/web/tests/toolTimeline.test.tsx` | 7 工具、合并、空态、失败态、手机换行 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ToolTimeline` | `events` | `CodeStreamEventDto[]` | 仅取 `kind='tool_call'`/`diff`/`subagent`；按 runId 分组 | `6.4.2` |
     | `ToolTimeline` | `mergedRows` | `ToolRow[]` | 同一 `providerItemId` 的 started/completed 合并；completed 覆盖 running | `6.4.2` |
     | `ToolRow` | `key` | `string` | `providerItemId ?? eventId` | `6.4.2` |
     | `ToolRow` | `tool` | `CodeToolMeta` | 缺失时按 `payload.itemType` 兼容旧事件 | `6.4.2` |
     | 摘要 chips | `counts` | `{ command, mcp, search, file, failed }` | 按合并后的行计数，不按原始事件计数 | `6.4.2` |
     | 空态 | `empty` | `boolean` | 无工具事件时显示“本轮还没有工具调用” | `3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/ToolTimeline.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/tests/toolTimeline.test.tsx`（约 3~4 个文件）。
   - 本片禁区：不做结果卡（S3）、不改 Hub/Worker、不引入第三方 UI 库、不删除既有 Diff/审批展示。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件渲染 / `ToolTimeline` 输出的 DOM 与计数。
   - **前提** 传入 7 个工具事件（2 命令、2 GitHub、1 context7、1 搜索、1 文件，其中 1 个失败），**操作** 渲染 ToolTimeline，**预期结果** 摘要显示“本轮调用 7 个工具”，chips 显示对应计数与“1 个失败”。
   - **前提** 同一 `providerItemId` 有 started 和 completed 两个事件，**操作** 渲染，**预期结果** 只显示 1 行，状态为 completed，耗时不重复。
   - **前提** 无工具事件，**操作** 渲染，**预期结果** 显示空态文案，不显示空 chips。
   - **前提** 手机宽度 390px，**操作** 渲染，**预期结果** chips 换行、时间线不横向溢出。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/toolTimeline.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S3 M1 工具时间线：Web 工具结果卡

1. **交付结果（人话）**：点开时间线里的某个工具，能看到人话结果卡：命令输出、MCP 返回摘要、网页来源、错误原因、文件 Diff；长内容折叠，不把整页刷满。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.2`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.4.3`、`§7`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/ApprovalDiffCard.tsx`、`apps/web/src/components/CodeThread.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 组件 | `apps/web/src/components/ToolResultCard.tsx` → `ToolResultCard` | 按 `tool.kind` 渲染 command/file/mcp/search/error |
     | 集成 | `apps/web/src/components/ToolTimeline.tsx` | 展开某行时渲染对应结果卡 |
     | 测试 | `apps/web/tests/toolResultCard.test.tsx` | 各类型 + 截断 + 错误态 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `ToolResultCard` | `tool.kind` | `CodeToolMeta['kind']` | 决定卡片类型；未知走 other 文本卡 | `6.4.1` |
     | `ToolResultCard` | `preview` | `string` | 已脱敏/截断；显示“已截断”标记 | `6.4.3` |
     | `ToolResultCard` | `status` | `CodeToolMeta['status']` | failed 用红色卡 + 人话建议 | `6.4.1` |
     | `ToolResultCard` | `targetPath` / `diffText` | `string \| undefined` | file 卡复用 Diff 展示；无 diff 时显示路径 | `6.4.1` |
     | `ToolResultCard` | `server` / `name` | `string \| undefined` | MCP 卡显示“服务 · 工具”标题 | `6.4.1` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/ToolResultCard.tsx`、`apps/web/src/components/ToolTimeline.tsx`、`apps/web/tests/toolResultCard.test.tsx`（约 3 个文件）。
   - 本片禁区：不做完整 MCP App/iframe；不渲染未脱敏原文；不复制审批卡逻辑，只复用 Diff 展示样式。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件渲染 / 卡片 DOM。
   - **前提** command 事件带 `commandText` 和 `resultPreview`，**操作** 渲染，**预期结果** 显示命令、输出摘要、状态/耗时。
   - **前提** MCP 事件带 `server='github'`、`name='search_repositories'`、`resultPreview`，**操作** 渲染，**预期结果** 显示“GitHub · search_repositories”和截断标记。
   - **前提** failed 事件，**操作** 渲染，**预期结果** 红色卡片 + 失败原因 + 人话建议，不显示“成功”。
   - **前提** 结果超过 4KB，**操作** 渲染，**预期结果** 显示“已截断”，不撑破布局。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/toolResultCard.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S4 M2 工作流三模式：后端

1. **交付结果（人话）**：每个 Code 会话可以保存“NBot 工作流 / 跟随助手原生 / 关闭”；NBot 模式继续注入 coding_flow 并禁用冲突的 superpowers 插件，原生/关闭不注入。
2. **范围与依赖**：仓库/目录 `packages/shared`、`apps/server`、`packages/worker`｜新建数据结构/表：`code_sessions.workflow_mode`｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.4`、`§3.10.8`、D-18
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.1.1`、`§6.2.2`、`§6.2.3`、`§6.5`、`§6.6.1`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`packages/worker/src/workflowEngine.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`、`apps/server/src/routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeWorkflowModeSchema` | `nbot/native/off` |
     | 迁移 | `apps/server/drizzle/0016_code_workflow_mode.sql` → `code_sessions.workflow_mode` | 默认 `nbot`，历史兼容 |
     | 服务端 | `apps/server/src/routes/code.ts` | 创建/更新会话接收 `workflowMode` |
     | Worker prompt | `packages/worker/src/workflowEngine.ts` → `buildWorkflowWrappedPrompt` | `nbot` 注入；native/off 跳过 |
     | Codex 运行时 | `packages/worker/src/runtime/codexAppServerRuntime.ts` | `turn/start.disabledPluginIds` + `effort` 字段对齐 |
     | 测试 | `packages/worker/tests/codexAppServerRuntime.test.ts`、`apps/server/tests/codeRuntimeFoundation.test.ts` | 模式持久化、prompt、turn 参数 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code_sessions` | `workflow_mode` | `varchar(16)` | 必填；默认 `nbot`；枚举校验 | `6.1.1` |
     | `CodeSessionDto` | `workflowMode` | `'nbot' \| 'native' \| 'off'` | 必填返回；历史缺省按 `nbot` | `6.2.2` |
     | `PATCH /code/sessions/:id` | `workflowMode` | 可选枚举 | 仅 owner；非法 400 | `6.2.3` |
     | `TurnInput` | `workflowMode` | 可选枚举 | 缺省 `nbot`；下一条消息生效 | `6.2.6` |
     | `turn/start` | `disabledPluginIds` | `string[]` | `nbot` → `['superpowers@openai-api-curated']`；native/off → `[]` | `6.5` |
     | `turn/start` | `effort` | `string \| undefined` | 替代旧 `reasoningEffort`；修复协议漂移 | `6.5` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`apps/server/drizzle/0016_code_workflow_mode.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`packages/worker/src/client.ts`、`packages/worker/src/workflowEngine.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`、`packages/worker/src/runtime/types.ts`、相关测试（约 10 个文件）。
   - 本片禁区：不改 Web；不改 MCP/联网；不改审批语义；不把插件 ID 写死到不可配置；不覆盖历史会话的既有模式（迁移默认 `nbot`）。
6. **验收断言与测试接缝**：
   - 观察接缝：API 响应 / 数据库行 / `buildWorkflowWrappedPrompt` 输出 / mock app-server 收到的 `turn/start` 参数。
   - **前提** 新建会话传 `workflowMode='native'`，**操作** 创建并读取，**预期结果** 返回 `native`，数据库行一致。
   - **前提** `workflowMode='nbot'`，**操作** 跑一轮，**预期结果** prompt 含 NBot 规范，`disabledPluginIds` 含 `superpowers@openai-api-curated`。
   - **前提** `workflowMode='off'`，**操作** 跑一轮，**预期结果** prompt 等于用户原始指令，`disabledPluginIds=[]`。
   - **前提** 家人账号调用 PATCH，**操作** 请求，**预期结果** 403，数据不变。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts apps/server/tests/codeRuntimeFoundation.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck` → 通过标准：退出码 0。
   - `[自动]` `[待核实]` `npm run db:migrate` → 通过标准：0016 迁移成功，无破坏性变更。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S5 M2 工作流三模式：Web

1. **交付结果（人话）**：Code 会话顶部出现“工作流：NBot 自动”菜单；切到“跟随助手原生”或“关闭”后，下一条消息旁显示当时模式，历史消息保留旧标签。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S4。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.4`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.2.2`、`§6.2.3`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/WorkflowSkillDropdown.tsx`、`apps/web/tests/codeWorkspaceRedesign.test.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 菜单 | `apps/web/src/components/WorkflowModeMenu.tsx` → `WorkflowModeMenu` | 三模式选择、当前项打勾、说明文案 |
     | 页面集成 | `apps/web/src/components/CodeThread.tsx` | 顶部菜单、消息标签、会话设置回调 |
     | API | `apps/web/src/lib/api.ts` | `PATCH /code/sessions/:id` 的 workflowMode |
     | 测试 | `apps/web/tests/workflowMode.test.tsx` | 切换、标签、失败回滚、手机弹层 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeThread` | `session.workflowMode` | `'nbot' \| 'native' \| 'off'` | 当前值；缺省 `nbot` | `6.2.2` |
     | `WorkflowModeMenu` | `value` | 同上 | 受控；切换立即 PATCH | `6.2.3` |
     | `WorkflowModeMenu` | `pending` | `boolean` | 请求中禁用重复提交 | `6.2.3` |
     | 消息标签 | `workflowMode` | 同上 | 用户消息旁展示当时模式；历史不重写 | `6.2.3` |
     | 错误态 | `error` | `string \| null` | PATCH 失败回滚旧值并提示 | `6.2.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/WorkflowModeMenu.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/src/lib/api.ts`、`apps/web/tests/workflowMode.test.tsx`（约 4 个文件）。
   - 本片禁区：不改 Worker/Server 契约；不删除现有 10 项工作流技能下拉；不在运行中强制中断当前轮次。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件交互 / 请求体 / 消息标签。
   - **前提** 会话 `workflowMode='nbot'`，**操作** 打开菜单选“跟随助手原生”，**预期结果** PATCH 发送 `native`，菜单打勾，toast 提示下一条生效。
   - **前提** 切换成功，**操作** 发送下一条消息，**预期结果** 消息旁标签为“跟随助手原生”；上一条旧消息标签不变。
   - **前提** PATCH 返回 500，**操作** 切换，**预期结果** 菜单回滚原值，错误提示可见，不假装成功。
   - **前提** 手机宽度 390px，**操作** 打开菜单，**预期结果** 以底部弹层展示，按钮可点。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/workflowMode.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S6 M3 联网三态：后端

1. **交付结果（人话）**：每个 Code 会话可以保存“跟随助手 / 开启 / 关闭”联网搜索；Codex 线程按该值决定是否启用原生 `web_search`，不静默改用户本机配置。
2. **范围与依赖**：仓库/目录 `packages/shared`、`apps/server`、`packages/worker`｜新建数据结构/表：`code_sessions.web_search_mode`｜前置依赖：S4。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.5`、D-19
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.1.1`、`§6.2.2`、`§6.2.3`、`§6.5`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`packages/worker/src/runtime/codexAppServerRuntime.ts`、`apps/server/src/routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeWebSearchModeSchema` | `inherit/on/off` |
     | 迁移 | `apps/server/drizzle/0017_code_web_search_mode.sql` → `code_sessions.web_search_mode` | 默认 `inherit` |
     | 服务端 | `apps/server/src/routes/code.ts` | 创建/更新会话接收 `webSearchMode` |
     | Codex 运行时 | `packages/worker/src/runtime/codexAppServerRuntime.ts` | `thread/start.config.tools.web_search` |
     | 测试 | `packages/worker/tests/codexAppServerRuntime.test.ts`、`apps/server/tests/codeRuntimeFoundation.test.ts` | 三态配置 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code_sessions` | `web_search_mode` | `varchar(16)` | 必填；默认 `inherit`；枚举校验 | `6.1.1` |
     | `CodeSessionDto` | `webSearchMode` | `'inherit' \| 'on' \| 'off'` | 必填返回；历史缺省 `inherit` | `6.2.2` |
     | `PATCH /code/sessions/:id` | `webSearchMode` | 可选枚举 | 仅 owner；非法 400 | `6.2.3` |
     | `thread/start.config` | `tools.web_search` | `boolean \| undefined` | on=true；off=false；inherit 省略 | `6.5` |
     | 响应提示 | `appliesTo` | `'next_session'` | 已运行会话修改时提示新会话生效 | `6.2.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`apps/server/drizzle/0017_code_web_search_mode.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`packages/worker/src/client.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`、`packages/worker/src/runtime/types.ts`、相关测试（约 9 个文件）。
   - 本片禁区：不改 Web；不改 MCP 策略；不默认全开；不在 Codex 不支持时假装生效。
6. **验收断言与测试接缝**：
   - 观察接缝：API 响应 / 数据库行 / mock app-server 收到的 `thread/start.config`。
   - **前提** `webSearchMode='on'`，**操作** 建线程，**预期结果** `config.tools.web_search=true`。
   - **前提** `webSearchMode='off'`，**操作** 建线程，**预期结果** `config.tools.web_search=false`。
   - **前提** `webSearchMode='inherit'`，**操作** 建线程，**预期结果** config 不含 `tools.web_search`。
   - **前提** 非法值，**操作** PATCH，**预期结果** 400，数据不变。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts apps/server/tests/codeRuntimeFoundation.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S7 M3 联网三态：Web

1. **交付结果（人话）**：Code 会话顶部出现“联网：跟随助手”菜单，可切“跟随助手 / 开启 / 关闭”；切换后提示是否新会话生效，Codex 不支持时置灰并说明。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S6。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.5`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.2.3`、`§6.5`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/lib/api.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 菜单 | `apps/web/src/components/WebSearchMenu.tsx` → `WebSearchMenu` | 三态选择、提示文案、禁用态 |
     | 页面集成 | `apps/web/src/components/CodeThread.tsx` | 顶部菜单与 session 更新 |
     | API | `apps/web/src/lib/api.ts` | PATCH `webSearchMode` |
     | 测试 | `apps/web/tests/webSearchMode.test.tsx` | 三态、提示、失败回滚、手机弹层 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `CodeThread` | `session.webSearchMode` | `'inherit' \| 'on' \| 'off'` | 当前值；缺省 `inherit` | `6.2.2` |
     | `WebSearchMenu` | `value` | 同上 | 受控；切换立即 PATCH | `6.2.3` |
     | `WebSearchMenu` | `disabledReason` | `string \| null` | 不支持时置灰并说明 | `6.2.3` |
     | 提示 | `appliesTo` | `'next_session'` | 已运行会话修改时提示 | `6.2.3` |
     | 错误态 | `error` | `string \| null` | PATCH 失败回滚旧值 | `6.2.3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/WebSearchMenu.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/src/lib/api.ts`、`apps/web/tests/webSearchMode.test.tsx`（约 4 个文件）。
   - 本片禁区：不改 Worker/Server 契约；不默认全开；不把“跟随”显示成“开启”。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件交互 / 请求体 / 提示文案。
   - **前提** 当前 `inherit`，**操作** 选“开启”，**预期结果** PATCH `on`，菜单打勾，提示“新会话生效”。
   - **前提** 选“关闭”，**操作** 查看菜单，**预期结果** 显示“关闭”，不显示“跟随”。
   - **前提** Codex 不支持，**操作** 打开菜单，**预期结果** 选项置灰 + 原因，不发送 PATCH。
   - **前提** 手机宽度 390px，**操作** 打开菜单，**预期结果** 底部弹层可点。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/webSearchMode.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S8 M4 本次加载能力透视：能力探测 + Hub 存储

1. **交付结果（人话）**：Codex 会话开始后，Worker 自动探一次“这次带了哪些技能、哪些 MCP 服务、联网开没开”，Hub 存下来，前端能查到；探测失败只提示，不阻塞发消息。
2. **范围与依赖**：仓库/目录 `packages/worker`、`apps/server`、`packages/shared`｜新建数据结构/表：`worker_nodes.mcp_servers`｜前置依赖：S4、S6。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.3`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.1.2`、`§6.2.4`、`§6.2.6`、`§6.6`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`packages/worker/src/runtime/codexAppServerRuntime.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | Worker 探测 | `packages/worker/src/runtime/codexAppServerRuntime.ts` | initialize 后调 `skills/list` + `mcpServerStatus/list` |
     | Worker 事件 | `packages/worker/src/client.ts` | 发 `capability_update` |
     | Hub 存储 | `apps/server/src/db/schema/code.ts` → `worker_nodes.mcp_servers` | JSONB 快照 |
     | 迁移 | `apps/server/drizzle/0018_worker_mcp_servers.sql` → `worker_nodes.mcp_servers` | JSONB 字段 |
     | Hub 路由 | `apps/server/src/routes/code.ts` | `GET /code/mcp/servers` |
     | 测试 | `packages/worker/tests/codexAppServerRuntime.test.ts`、`apps/server/tests/codeRuntimeFoundation.test.ts` | 探测、存储、失败降级 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `capability_update` | `workflowMode` | `'nbot' \| 'native' \| 'off'` | 当前会话值 | `6.2.6` |
     | `capability_update` | `webSearchMode` | `'inherit' \| 'on' \| 'off'` | 当前会话值 | `6.2.6` |
     | `capability_update` | `skills` | `Array<{ name: string; source?: string }>` | 探测失败为空 + reason | `6.2.6` |
     | `capability_update` | `mcpServers` | `Array<{ name: string; toolCount: number; enabled: boolean }>` | 服务名/工具数；失败为空 | `6.2.6` |
     | `capability_update` | `probedAt` | `string` | ISO 时间 | `6.2.6` |
     | `worker_nodes` | `mcp_servers` | `jsonb` | 默认 `[]`；重连覆盖 | `6.1.2` |
     | `GET /code/mcp/servers` | `items` | `McpServerDto[]` | owner-only；空态返回 `[]` | `6.2.4` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`、`packages/worker/src/client.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/drizzle/0018_worker_mcp_servers.sql`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、相关测试（约 11 个文件）。
   - 本片禁区：不改 Web 展示（S9）；不因探测失败阻塞发消息；不把 MCP token 写入快照。
6. **验收断言与测试接缝**：
   - 观察接缝：`capability_update` 事件 / `worker_nodes.mcp_servers` / API 响应。
   - **前提** mock app-server 返回 37 skills、10 MCP，**操作** 初始化会话，**预期结果** 事件含数量和名称，Hub 快照一致。
   - **前提** `skills/list` 超时，**操作** 初始化，**预期结果** 事件带空列表 + reason，会话仍可发消息。
   - **前提** 家人访问 `/code/mcp/servers`，**操作** 请求，**预期结果** 403。
   - **前提** Worker 重连，**操作** 重新探测，**预期结果** 快照覆盖，不重复累加。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts apps/server/tests/codeRuntimeFoundation.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S9 M4 本次加载能力透视：Web

1. **交付结果（人话）**：点会话顶部的“本次加载”，能看到本次用的工作流、Codex 技能数量/名称、MCP 服务和工具数、联网状态、权限；空态和探测失败有明确说明。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S8。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.3`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.2.4`、`§6.2.6`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/CodeThread.tsx`、`apps/web/src/components/CodeRuntimeBadge.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 弹层 | `apps/web/src/components/SessionCapabilitiesPopover.tsx` | 展示工作流/联网/权限/技能/MCP |
     | 页面集成 | `apps/web/src/components/CodeThread.tsx` | 顶部入口、数据加载 |
     | API | `apps/web/src/lib/api.ts` | `GET /code/mcp/servers` + session 字段 |
     | 测试 | `apps/web/tests/sessionCapabilities.test.tsx` | 正常/空/失败、手机弹层 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `SessionCapabilitiesPopover` | `session` | `CodeSessionDto` | 读取 workflowMode/webSearchMode/permissionMode | `6.2.2` |
     | `SessionCapabilitiesPopover` | `servers` | `McpServerDto[]` | 空数组显示“未探测到 MCP” | `6.2.4` |
     | `SessionCapabilitiesPopover` | `skills` | `CapabilitySkillDto[]` | 数量 + 名称 chips；>8 折叠 | `6.2.6` |
     | 失败态 | `reason` | `string \| null` | 探测失败显示原因，不伪造 0 | `6.2.6` |
     | 手机端 | `sheet` | `boolean` | 390px 用底部弹层 | `3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/SessionCapabilitiesPopover.tsx`、`apps/web/src/components/CodeThread.tsx`、`apps/web/src/lib/api.ts`、`apps/web/tests/sessionCapabilities.test.tsx`（约 4 个文件）。
   - 本片禁区：不改 Worker/Server 契约；不展示 token/完整 MCP 参数；不把探测失败显示成“0 个”。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件渲染 / 弹层内容。
   - **前提** session + 37 skills + 10 MCP，**操作** 点“本次加载”，**预期结果** 显示工作流/联网/权限/技能数/MCP 数。
   - **前提** 探测失败 reason，**操作** 打开弹层，**预期结果** 显示原因 + “稍后重试”，不显示 0。
   - **前提** 无 MCP，**操作** 打开弹层，**预期结果** 显示“未探测到 MCP”，不空白。
   - **前提** 390px，**操作** 打开，**预期结果** 底部弹层可滚动。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/sessionCapabilities.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S10 M5 MCP 安全：白名单后端

1. **交付结果（人话）**：每个工作区可以选“全部 MCP 服务”或“仅白名单”；切到白名单后，未勾选的服务在新建 Codex 会话里工具数为 0，不会被悄悄放进来。
2. **范围与依赖**：仓库/目录 `packages/shared`、`apps/server`、`packages/worker`｜新建数据结构/表：`authorized_projects.mcp_policy_mode`、`code_mcp_server_policies`｜前置依赖：S8。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.6`、D-17
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.1.2`、`§6.1.3`、`§6.2.4`、`§6.6`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/server/src/routes/code.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeMcpPolicyModeSchema` / `CodeMcpServerPolicyDto` | `all/allowlist` + server 行 |
     | 迁移 | `apps/server/drizzle/0019_code_mcp_policy.sql` | 新字段 + 新表 |
     | 服务端 | `apps/server/src/routes/code.ts` | GET/PUT mcp-policy |
     | Worker | `packages/worker/src/runtime/codexAppServerRuntime.ts` | `thread/start.config.mcp_servers.*.enabled=false` |
     | 测试 | `apps/server/tests/codeRuntimeFoundation.test.ts`、`packages/worker/tests/codexAppServerRuntime.test.ts` | 策略 CRUD + 线程配置 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `authorized_projects` | `mcp_policy_mode` | `varchar(16)` | 默认 `all`；枚举 `all/allowlist` | `6.1.2` |
     | `code_mcp_server_policies` | `project_id` | `uuid` | 必填；工作区隔离 | `6.1.3` |
     | `code_mcp_server_policies` | `server_name` | `varchar(128)` | 必填；来自探测清单 | `6.1.3` |
     | `code_mcp_server_policies` | `mode` | `varchar(16)` | 当前只允许 `allow` | `6.1.3` |
     | `GET /code/projects/:id/mcp-policy` | `mode` / `servers` | `all/allowlist` + string[] | owner-only | `6.2.4` |
     | `PUT /code/projects/:id/mcp-policy` | `mode` / `servers` | 同上 | 事务覆盖；未知 server 拒绝 | `6.2.4` |
     | `thread/start.config` | `mcp_servers[name].enabled` | `boolean` | 白名单外 false；白名单内省略/true | `6.6` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`apps/server/drizzle/0019_code_mcp_policy.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`packages/worker/src/client.ts`、`packages/worker/src/runtime/codexAppServerRuntime.ts`、`packages/worker/src/runtime/types.ts`、相关测试（约 10 个文件）。
   - 本片禁区：不做工具级审批（二期）；不改 Web（S12）；不在 `thread/start` 失败时回退“全部允许”；不把已运行会话静默切策略。
6. **验收断言与测试接缝**：
   - 观察接缝：策略 API / 数据库行 / mock app-server `thread/start.config` / `mcpServerStatus/list` 工具数。
   - **前提** 工作区 `all`，**操作** 建会话，**预期结果** config 不传禁用项，所有 MCP 加载。
   - **前提** 切 `allowlist` 只勾 `context7`，**操作** 建会话，**预期结果** `mcp_servers.github.enabled=false` 等未勾选服务被禁用；`mcpServerStatus/list` 中 github 工具数为 0。
   - **前提** PUT 未探测到的 server，**操作** 请求，**预期结果** 400，策略不变。
   - **前提** 家人请求，**操作** 请求，**预期结果** 403。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeRuntimeFoundation.test.ts packages/worker/tests/codexAppServerRuntime.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck` → 通过标准：退出码 0。
   - `[自动]` `[待核实]` `npm run db:migrate` → 通过标准：0016 迁移成功。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S11 M5 MCP 安全：审计后端

1. **交付结果（人话）**：每次 MCP 工具调用完成后，系统留一条脱敏审计：谁、哪个会话、哪个服务/工具、读写风险、成功失败、耗时、参数/结果摘要；审计可查、可分页，会话删了也能留存。
2. **范围与依赖**：仓库/目录 `packages/shared`、`apps/server`｜新建数据结构/表：`code_mcp_audit`｜前置依赖：S1、S8。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.6`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§6.1.4`、`§6.2.5`、`§6.4.3`、`§7`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 契约 | `packages/shared/src/code.ts` → `CodeMcpAuditDto` | 审计行 DTO |
     | 迁移 | `apps/server/drizzle/0020_code_mcp_audit.sql` → `code_mcp_audit` | 新表 + 索引 |
     | Hub | `apps/server/src/ws/workerHub.ts` | MCP 终态事件写审计（同事务/幂等） |
     | 路由 | `apps/server/src/routes/code.ts` | `GET /code/mcp/audit` |
     | 清理 | `apps/server/src/services/mcpAuditCleanup.ts`（新） | 180 天清理 |
     | 测试 | `apps/server/tests/codeMcpAudit.test.ts` | 写入、幂等、脱敏、筛选、清理 |

   - **输入 / 输出与持久化关键字段表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `code_mcp_audit` | `code_session_id` | `uuid \| null` | 删除会话置空；保留审计 | `6.1.4` |
     | `code_mcp_audit` | `session_title` | `varchar(120)` | 快照；删除后仍可读 | `6.1.4` |
     | `code_mcp_audit` | `event_id` | `varchar(128)` | 幂等键；与 session 唯一 | `6.1.4` |
     | `code_mcp_audit` | `server_name` / `tool_name` | `varchar(128)` | 必填 | `6.1.4` |
     | `code_mcp_audit` | `risk` | `varchar(16)` | `read/write/unknown` | `6.1.4` |
     | `code_mcp_audit` | `status` | `varchar(32)` | completed/failed/cancelled | `6.1.4` |
     | `code_mcp_audit` | `duration_ms` | `integer` | 可空；非负 | `6.1.4` |
     | `code_mcp_audit` | `arguments_preview` / `result_preview` | `text` | ≤2KB/≤4KB，脱敏 | `6.4.3` |
     | `GET /code/mcp/audit` | `sessionId/server/status/limit/cursor` | 查询 | owner-only；limit ≤200 | `6.2.5` |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`、`apps/server/drizzle/0020_code_mcp_audit.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/services/mcpAuditCleanup.ts`、`apps/server/tests/codeMcpAudit.test.ts`（约 7 个文件）。
   - 本片禁区：不改 Web（S12）；不存完整 MCP 结果；不对非 MCP 工具写审计；不在审计失败时阻塞主事件（记录日志）。
6. **验收断言与测试接缝**：
   - 观察接缝：数据库行 / API 响应 / 日志。
   - **前提** MCP `completed` 事件，**操作** Hub 处理，**预期结果** 只写 1 行；started 不写。
   - **前提** 同 `eventId` 重发，**操作** 处理两次，**预期结果** 不重复。
   - **前提** 参数含 `Bearer`/`ghp_`，**操作** 写入，**预期结果** 预览脱敏，长度合规。
   - **前提** 删除会话，**操作** 查审计，**预期结果** 行保留，`code_session_id` 为空。
   - **前提** 非主人，**操作** 查审计，**预期结果** 403。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeMcpAudit.test.ts` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S12 M5 MCP 安全：设置与审计 Web

1. **交付结果（人话）**：主人可在 Code 设置里选“全部 MCP / 仅白名单”并勾选服务；在 MCP 审计页按服务/失败筛选查看脱敏记录；空态、无权态、手机端都有明确表现。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构/表：无｜前置依赖：S10、S11。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → `§3.10.6`
   - 方案设计：`.docs/NBot/02-NBot-T3Code对齐-方案设计.md` → `§3`、`§6.2.4`、`§6.2.5`
   - 交互原型：`.docs/NBot/原型/t3code-alignment.html`
   - 代码参考：`apps/web/src/components/SettingsPage.tsx`、`apps/web/src/components/CodeThread.tsx`
4. **关键模块与输入输出契约**：
   - **核心模块/文件清单**：

     | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
     | --- | --- | --- |
     | 设置 | `apps/web/src/components/McpPolicyPanel.tsx` | 模式切换、服务器勾选、保存 |
     | 审计 | `apps/web/src/components/McpAuditPanel.tsx` | 列表、筛选、分页、空/无权 |
     | API | `apps/web/src/lib/api.ts` | mcp-policy / mcp/audit |
     | 测试 | `apps/web/tests/mcpSettingsAudit.test.tsx` | 策略、审计、空态、无权、手机 |

   - **输入 / 输出与关键状态表**：

     | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
     | --- | --- | --- | --- | --- |
     | `McpPolicyPanel` | `mode` | `'all' \| 'allowlist'` | 受控；保存 PUT | `6.2.4` |
     | `McpPolicyPanel` | `servers` | `string[]` | 仅探测到的服务；allowlist 时必选 ≥0 | `6.2.4` |
     | `McpPolicyPanel` | `appliesTo` | `'next_session'` | 保存后提示新会话生效 | `6.2.4` |
     | `McpAuditPanel` | `filters` | `{ sessionId?, server?, status? }` | 可组合；limit ≤200 | `6.2.5` |
     | `McpAuditPanel` | `items` | `CodeMcpAuditDto[]` | 空态；非主人 403 显示无权 | `6.2.5` |
     | 手机端 | `sheet` | `boolean` | 390px 用底部弹层/全宽列表 | `3` |

5. **改动边界与禁区**：
   - 预计新增/修改：`apps/web/src/components/McpPolicyPanel.tsx`、`apps/web/src/components/McpAuditPanel.tsx`、`apps/web/src/lib/api.ts`、设置入口/路由、`apps/web/tests/mcpSettingsAudit.test.tsx`（约 6 个文件）。
   - 本片禁区：不改 Worker/Server 契约；不展示完整参数/结果；不把“无权”显示成空列表；不自动为所有工作区勾选服务。
6. **验收断言与测试接缝**：
   - 观察接缝：React 组件交互 / PUT/GET 请求 / 页面状态。
   - **前提** 服务清单 10 个，**操作** 打开设置，**预期结果** 显示模式与服务复选框；默认 `all`。
   - **前提** 切 `allowlist` 勾 `context7` 保存，**操作** 新建会话，**预期结果** 设置保存成功并提示新会话生效。
   - **前提** 审计有失败行，**操作** 点“失败”筛选，**预期结果** 只显示 failed。
   - **前提** 家人访问审计，**操作** 打开，**预期结果** 显示“仅主人可查看”，不泄露数据。
   - **前提** 390px，**操作** 打开设置/审计，**预期结果** 全宽/底部弹层可操作。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/mcpSettingsAudit.test.tsx` → 通过标准：全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web` → 通过标准：退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-09 | S1–S12 | Windows `codex` 解析到 npm 无扩展名 shim，真实 Codex 启动报 `ENOENT`；建议走通道一 `wf-fix`，修复前用 Mock/其他 Agent 验收 | 不改 `01`/`02` 契约；仅影响真机验收时机 | `仅记录(不改契约)` |
| 2026-12-09 | S4、S6、S10 | Codex app-server 字段漂移：`turn/start` 用 `effort`、`disabledPluginIds`，`thread/start` 用 `config` | 已在 `02 §6.5` 记录；执行时按该节落地 | `已拍板(覆盖契约)` |
| 2026-12-09 | S10 | MCP 只做服务级白名单，不做工具级审批；MCP 代理放二期 | `01 §3.10.7` / D-17 已拍板 | `已拍板(覆盖契约)` |

---

## 6. 落盘前 6 项一致性门禁自检

| 序号 | 门禁项 | 结果与说明 |
| --- | --- | --- |
| 1 | `01` 每条核心规则与全部黄金验收样例均已映射到具体切片 | 通过：§3 覆盖矩阵映射 §3.10.2~§3.10.8 与黄金样例 2/4/5/6 |
| 2 | `02` 每个数据对象、接口/命令、界面/交互均已落入覆盖矩阵 | 通过：§3 覆盖 6.1~6.6、所有新接口与页面 |
| 3 | 切片依赖无环，状态图例与模板 6 态一致，第 5 节与 4 态枚举一致，无占位符残留 | 通过：S1→S2→S3；S4→S5；S4→S6→S7；S4/S6→S8→S9；S8→S10/S11→S12 |
| 4 | 切片契约字段名、类型与约束和 `02` 完全一致 | 通过：`workflowMode`/`webSearchMode`/`mcpPolicyMode`/`CodeToolMeta`/审计字段均对齐 `02 §6` |
| 5 | 无未批准的静默降级，验证命令如实标注核实状态与执行者 | 通过：完整 MCP App、MCP 代理、工具级审批均按 `01` D-15~D-17 明确不做；命令标 `[待核实]/[已核实]` |
| 6 | 文首写工作区根，切片必读清单使用统一相对路径 + 精准节号，未重抄 `02` 公式，文首记录执行模式 | 通过：工作区根 `.`；执行模式 `auto`；必读清单均用相对路径 + §号 |
