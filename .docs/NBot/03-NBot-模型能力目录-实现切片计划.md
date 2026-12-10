# NBot 模型能力目录实现切片计划

> **工作区根（换设备只改这一行）**：`.`（本仓库根目录，即 `NBot`）
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.11、§4（D-20~D-31）、§5（Q-01~Q-08）、§6 黄金样例 6/7 与失败样例 2
> - 方案设计：`.docs/NBot/02-NBot-模型能力目录-方案设计.md`
> - 交互原型：`.docs/NBot/原型/model-capability-prototype.html`
>
> **已确认执行模式**：`auto`｜**Git 存档策略**：`slice-auto`

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `npm run typecheck && npm run lint` `[已核实]` `[自动]`（2026-12-09 通过） | 无 |
| 共享契约 + Worker | `packages/shared`、`packages/worker` | 同上 | `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/worker` `[待核实]` `[自动]` | 无 |
| Hub 服务端 | `apps/server` | 同上 | `npm run typecheck --workspace @nbot/server` + `npm --workspace @nbot/server run db:migrate` `[待核实]` `[自动]` | 新增迁移 0016/0017，按切片顺序执行 |
| Web 前端 | `apps/web` | 同上 | `npm run typecheck --workspace @nbot/web` + 定向 vitest `[待核实]` `[自动]` | 无 |
| 全量测试 | `.` | 同上 | `npm test` `[待核实]` `[自动]`（本机全量受内存限制时按目录分批） | 无 |
| 生产构建 | `.` | 同上 | `npm run build` `[已核实]` `[自动]`（2026-12-09 通过） | 无 |
| 7 助手真机 | 主力电脑 | 同上 | `[待核实]` `[人工]`（Codex 0.175.0、Claude 2.1.337、Cursor SDK/CLI、CodeBuddy 2.190.0、agy 1.5.27、dsh 0.2.2-rc.5、OpenCode 2.4.5） | 基线已刷新：`codebuddy` 已安装；`@cursor/sdk` 未安装、`cursor-agent` 未登录 |

**环境差异与前置说明**：

- `codebuddy 2.190.0` 与 `codebuddy-acp-server` 均已安装；`@cursor/sdk` 未安装；`cursor-agent` 未登录。后两者按 Q-01/Q-06 标“环境未就绪/CLI 回退”，不阻塞 S1–S3。
- 7 助手真机证据统一由 S10 收集；缺环境的助手不得静默跳过，必须在证据表写原因。

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：严格按 `git_commit_policy=slice-auto` 执行；全档禁止 `git push`、合并主干、强推、`git reset --hard`；禁止在 `main`/`master` 直接编码；禁止明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：不得删改既有测试断言来“让测试变绿”；不得把 `.docs/NBot/原型/*.html` 拷进 `apps/`；不得改动 Chat/记忆/备份/审批权限判定；不得把 Cursor/Claude/Codex 凭据上传 Hub。
- **项目特有红线摘要**：ARM64 全栈兼容（Cursor SDK 只在 Worker 侧、使用其 `linux-arm64` 可选包）；Code 权限分级与零误改（工作区外硬阻塞、无超时自动批准）；内置 `coding_flow` 零污染；凭据脱敏与加密落盘；家人端异常只显示人话。
- **数据迁移红线**：只做向前兼容新增；历史 `code_sessions` 无 `model_options` 时按空对象/助手默认处理；偏好表不删除孤儿模型 ID。

---

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本（给人审批 + 给执行实时回写）

> **6 态进度枚举**：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。
>
> **顺序调整说明**：为保证 ACP 探测只实现一次，S5 先做“通用 ACP”，S6 再做“Claude 清单”；其余顺序与第一段确认一致，范围不变。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么（人话效果与黄金样例） | 状态 | 验收证据（日期/命令/结果） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 Codex | 目录解析 + 协议修正 + 会话应用 | `packages/shared` + `packages/worker` | — | 单测/集成可证：Sol 六档、Luna 五档、默认 Medium；`thread/start`/`turn/start` 实际透传 Ultra 生效 | 自测通过 | 2026-12-09；`npm run typecheck`、`npm run lint` 通过；`npx vitest run packages/worker/tests` 71/71 通过 |
| S2 | M1 Codex | Hub 能力刷新 + 会话校验 + `model_options` 落库 | `apps/server` | S1 | 接口返回模型级档位；非法档位 400；建会话/改设置能存能读 | 自测通过 | 2026-12-09；`npm run typecheck`、`npm run lint` 通过；`npx vitest run apps/server/tests` 33/33 通过；新增 `codeModelOptions.test.ts` |
| S3 | M1 Codex | Web 通用模型选择器 + 草稿页/会话弹层接入 | `apps/web` | S2 | 新会话选 Codex：六档/五档 + Fast 三档；选 Ultra 应用；失败有原因（黄金样例 6 前半） | 自测通过 | 2026-12-09；`npm run typecheck`、`npm run lint`、`npm run build` 通过；`npx vitest run apps/web/tests` 97/97 通过；新增 `codeModelPicker.test.tsx` |
| S4 | M2 Cursor | SDK 优先 + CLI 回退 + parameters/variants 解析 | `packages/worker` | S3 | 选 Cursor：装 SDK 显示 272K/1M + 标准/快速；没装只列模型并说明（黄金样例 6 后半） | 自测通过 | 2026-12-09；`npm run typecheck`、`npm run lint`、`npm run build` 通过；worker 75/75；`cursorSdkRuntime.test.ts` 10/10（含 CLI 回退 mock） |
| S5 | M3 ACP 通用 | `session/new` 探测 + `set_config_option` + 快照刷新 | `packages/worker` | S3 | 选 CodeBuddy/agy/dsh：模型可列；CodeBuddy 200K/1M；`fast-model` 独立带 Fast 标签；声明才显示 | 自测通过 | 2026-12-10；`npm run typecheck`、`npm run lint`、`npm run build` 通过；worker 77/77；`acpRuntime.test.ts` 10/10（含 session/new 探测、档位写回、agy CLI 回退代码） |
| S6 | M4 Claude | ACP 模型 + T3 清单映射 + stale 提示 | `packages/worker` | S5 | 选 Claude：Opus 4.6 双档 + Fast；Opus 5.5 固定 1M；清单过期有提示（黄金样例 7） | 自测通过 | 2026-12-10；`npm run typecheck`、`npm run lint`、`npm run build` 通过；worker 87/87；`claudeManifest.test.ts` 7/7、`acpRuntime.test.ts` 13/13（含清单 Reason/Context/Fast、固定 1M 标签、stale、`fastMode`→ACP `fast`、Context 1M→`[1m]` 模型后缀、草稿首轮透传）；真机 `claude-agent-acp 0.115.1` 探测佐证 Fast 仅在当前模型支持时由 provider 返回 |
| S7 | M5 OpenCode | `/config/providers` + `opencode models` 回退 | `packages/worker` | S3 | 选 OpenCode：模型与 context 可见；CLI 回退只列 ID、不伪造档位 | 自测通过 | 2026-12-10；`npm run typecheck`（worker/web）、`npm run lint`、`npm run build` 通过；worker 90/90；`opencodeServerRuntime.test.ts` 14/14（`limit.context` 只读 Context、CLI 回退仅 ID、`setOptions` 下一轮透传）；web 7/7 |
| S8 | M6 可见性 | 偏好表 + API + 能力响应合并偏好 + Claude 清单更新接口 | `apps/server` | S3、S6 | 隐藏/收藏/排序可读写；revision 冲突 409；能力响应带偏好；Claude 清单可刷新 | 自测通过 | 2026-12-10；`npm run typecheck`（shared/server/web）、`npm run lint`、`npm run build` 通过；server 33/33（`codeModelOptions` 覆盖偏好 GET、PUT revision=1、能力响应 hidden/favorite、旧 revision 409）；迁移 `0017` 在 pglite 启动时实际执行；`code.claude_manifest_refresh` RPC 已接通 |
| S9 | M6 可见性 | 设置页模型面板 + 选择器过滤/默认跳过 + 清单更新按钮 | `apps/web` | S8 | 设置里逐个开关；关掉的进“已隐藏”；收藏置顶；换端一致（黄金样例 6 设置部分） | 自测通过 | 2026-12-10；`npm run typecheck`（web）、`npm run lint`、`npm run build` 通过；web 102/102（`codeModelPicker` 8/8 覆盖隐藏过滤与收藏排序）；设置页新增「模型可见性」卡片，逐个显示/隐藏、收藏、上下排序、全部显示/隐藏、>8 模型筛选；Claude 清单检查按钮；默认模型跳过隐藏并优先收藏 |
| S10 | M7 验收 | 7 助手真机矩阵 + 交付证据 | 文档/真机 | S4–S9 | 7 个助手逐项有证据；缺环境标“环境未就绪”；失败有具体原因（黄金失败样例 2） | 自测通过（部分环境待复验） | 2026-12-10；新增 `.docs/NBot/04-NBot-模型能力目录-真机验收矩阵.md`；真实探测：Codex 8 模型（Reasoning/Speed）、agy 25 模型、Claude 9 模型 + 清单 v1、WorkBuddy 17 模型（thought_level）、dsh 11 模型（reasoning_effort）、OpenCode 44 模型（CLI 回退）、Cursor 363 个 CLI 变体（SDK 独立登录待完成，Context/Fast 暂不可用）；Claude 清单真实刷新 14 模型（MIT）；worker 90/90、server 33/33、web 102/102 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | M7 / S10（真机矩阵已更新，Cursor SDK 登录待完成） |
| 当前验收状态 | `自测通过（部分环境待复验）` |
| 当前关联审查报告状态 | M1 独立只读自审：`NO-GO` → 修复 `5112bf4`/`572a9fb` → 复评 `GO（条件）`，三个重要项已修复 |
| 本轮改动摘要与人工前置项 | S10 复测：Codex 8 模型、agy 25、Claude 9 + 清单 v1、WorkBuddy 17（thought_level）、dsh 11（reasoning_effort，修复 .cmd 空格与 DSH_HOME）、OpenCode 44（CLI 回退）、Cursor 363 个 CLI 变体；同时修正 Cursor SDK 1.5.x API 适配与 Windows CLI 调用。Cursor SDK 独立登录（`Cursor.auth.login`）仍待完成，完成后再复验 Context/Fast。worker 90/90、server 33/33、web 102/102 |
| 已启用外部降级占位 / 遗留说明 | Cursor：SDK 已装、CLI 已登录，但 SDK 独立凭据为 logged-out；OpenCode `/config/providers` 仍未返回模型；原生 Claude 暂不验证；设置页与选择器人工点检待做 |
| 下一轮续跑入口 | 完成 Cursor SDK 登录后重跑 S10 Cursor 项；其余环境补齐后进入 `wf-review` 终审 |
| 更新日期 | 2026-12-10 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| `01` §3.11-1 | 模型目录来源与 60 秒刷新 | S1、S2、S3、S4、S5、S6、S7 | 各助手探测在各自切片；Hub 缓存在 S2 |
| `01` §3.11-2 | 模型级选项，只显示声明项 | S1、S2、S3 | 描述符与校验在 S1/S2，渲染在 S3 |
| `01` §3.11-3 | 思考强度按模型、默认档、真实透传 | S1、S2、S3 | Codex 六档/五档；协议修正 S1 |
| `01` §3.11-4 | Context 默认 + 具体档位 | S3、S4、S5、S6、S7 | 各 provider 解析 + 通用 UI |
| `01` §3.11-5 | Fast 标准/快速/优先三档 | S1、S3、S4、S5、S6 | Codex serviceTier；Cursor parameters；Claude manifest；ACP 声明 |
| `01` §3.11-6 | Claude 清单来源、过期提示、手动更新 | S6、S8、S9 | S6 清单+映射；S8 更新接口；S9 按钮 |
| `01` §3.11-7 | 可见性/收藏/排序、按账号跨端 | S8、S9 | 新表 + API + 设置页 |
| `01` §3.11-8 | 默认模型跳过隐藏、历史兼容、当前会话保留 | S2、S9 | S2 空对象兼容；S9 默认与过滤 |
| `01` §3.11-9 | 会话内切换优先原地、失败重建提示 | S1、S2、S3、S4、S5、S6、S7 | SessionManager 在 S1；各 runtime 在各自切片 |
| `01` §3.11-10 | `fast-model` 独立模型 + Fast 标签 | S5、S9 | 探测/展示在 S5；可见性在 S9 |
| `01` §3.11-11 | 校验与人话提示 | S2、S3、S4、S5、S6、S7 | 400 与原因文案 |
| `01` §3.11-12 | 7 助手真机矩阵 | S10 | 缺环境标未就绪，不阻塞交付 |
| `01` D-20 | 7 助手全部完整对齐 | S1–S10 | 范围基线 |
| `01` D-21 | 只信实时探测，不猜模型 | S1、S2、S4、S5、S6、S7 | 失败只给原因 |
| `01` D-22 | Claude 用 T3 MIT 清单描述档位 | S6 | 不用于模型列表兜底 |
| `01` D-23 | Fast 统一三档 | S1、S3 | Codex serviceTier；缺失隐藏 |
| `01` D-24 | 缓存 60 秒 + 后台刷新 + 手动刷新 | S2、S3 | `?refresh=true` |
| `01` D-25 | Context 默认 + 具体档位 | S3、S4、S5、S6、S7 | 单档隐藏控件 |
| `01` D-26 | 显示/隐藏 + 收藏 + 排序全做 | S8、S9 | 含隐藏分组/批量/过滤 |
| `01` D-27 | 偏好按账号跨端 | S8、S9 | 新表按 user+agent |
| `01` D-28 | 优先原地切，失败才重建并提示 | S1、S2 | `setOptions` + `applyOptions` |
| `01` D-29 | `fast-model` 默认显示 + Fast 标签 | S5、S9 | 受可见性开关控制 |
| `01` D-30 | 本期不做自定义模型 | S1、S8、S9 | 不提供手动添加入口 |
| `01` D-31 | 7 个都验，缺环境标未就绪 | S10 | 交付说明逐条列明 |
| `01` 黄金样例 6 | Codex + Cursor 模型目录/档位/可见性 | S1、S3、S4、S8、S9 | 成功样例 |
| `01` 黄金样例 7 | Claude 清单/过期提示/跨端偏好 | S6、S9 | 成功样例 |
| `01` 黄金失败样例 2 | 取不到、清单过期、非法选项被拒 | S2、S3、S4、S5、S6、S10 | 失败样例 |
| 数据结构 | `code_sessions.model_options` | S2 | 迁移 0016 |
| 数据结构 | `code_model_preferences` | S8 | 迁移 0017 |
| 数据结构 | `CodeAgentModelDto.options` / `CodeModelOptionDescriptorDto` / `CodeModelOptionSelection` | S1 | 共享契约 |
| 接口 | `GET /api/v1/code/agents/:agentId/capabilities` | S2 | 扩展 options/catalog/stale/cwd |
| 接口 | `POST /api/v1/code/sessions` / `PATCH /api/v1/code/sessions/:id` | S2 | 增加 `modelOptions` 与校验 |
| 接口 | `GET /api/v1/code/model-preferences` + `PUT /api/v1/code/agents/:agentId/model-preferences` | S8 | 新增偏好接口 |
| 接口 | `POST /api/v1/code/agents/claude/manifest/refresh` | S8 | 手动检查更新 |
| 页面 | 新会话/会话内模型选择器 | S3 | 通用组件 |
| 页面 | 设置 → 智能体提供方 → 模型 | S9 | 开关/收藏/排序/隐藏分组 |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 M1 Codex：目录解析 + 协议修正 + 会话应用

1. **交付结果（人话）**：Codex 的模型目录能读出每个模型自己的思考强度与快速档；会话里改档位后，下一条消息真的按新档位执行，而不是被静默忽略。
2. **范围与依赖**：仓库/目录 `packages/shared`、`packages/worker`｜新建数据结构：共享 DTO（无表）｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.11 第 2、3、5、9 条；§4 D-21、D-23、D-28；§6 黄金样例 6。
   - 方案设计：`.docs/NBot/02-NBot-模型能力目录-方案设计.md` → §6.2 C1、C6、C7、C9、C10；§7。
   - 交互原型：`.docs/NBot/原型/model-capability-prototype.html`。
   - 代码参考：`packages/worker/src/runtime/codexAppServerRuntime.ts`、`packages/worker/src/runtime/types.ts`、`packages/worker/src/runtime/sessionManager.ts`、`packages/worker/src/client.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 共享契约 | `packages/shared/src/code.ts` | 新增模型选项 DTO、catalog 元数据、会话 `modelOptions` |
   | Codex 运行时 | `packages/worker/src/runtime/codexAppServerRuntime.ts` | 解析 `model/list`、构造描述符、修正 thread/turn 参数、`setOptions` |
   | 运行时契约 | `packages/worker/src/runtime/types.ts` | `SessionOptions.modelOptions`、`AgentSession.setOptions?` |
   | 会话管理 | `packages/worker/src/runtime/sessionManager.ts` | `applyOptions`：原地切 → 续接 → 新建并推 status |
   | Worker 客户端 | `packages/worker/src/client.ts` | 启动只 detect；处理 `code.session_settings.modelOptions`；`code.capabilities` 支持 cwd |
   | 单测 | `packages/worker/tests/codexAppServerRuntime.test.ts`、`runtimeContract.test.ts`、`workerCore.test.ts` | 解析/协议/应用策略 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `CodeModelOptionDescriptorDto` | `id` | `string` | 必填；`reasoningEffort`/`contextWindow`/`speed`/`variant`/`raw:<id>` | 6.2 C1 |
   | 同上 | `label` | `string` | 必填；UI 展示名 | 6.2 C1 |
   | 同上 | `kind` | `'select' \| 'boolean'` | 必填；当前实现以 select 为主 | 6.2 C1 |
   | 同上 | `role` | `'reasoning' \| 'context' \| 'speed' \| 'variant' \| 'other'` | 必填；UI/运行时按 role 识别 | 6.2 C1 |
   | 同上 | `values` | `Array<{value,label,description?}>` | select 必填；至少 1 项 | 6.2 C1 |
   | 同上 | `currentValue` | `string \| boolean \| null` | 可空；缺省表示由助手决定 | 6.2 C1 |
   | 同上 | `defaultValue` | `string \| boolean \| null` | 可空；优先用 provider 默认 | 6.2 C1 |
   | 同上 | `source` | `'provider' \| 'manifest' \| 'default'` | 必填；禁止把 default 伪装成 provider | 6.2 C1 |
   | `CodeAgentModelDto` | `options` | `CodeModelOptionDescriptorDto[]` | 可选；空数组表示没有声明档位 | 6.2 C1 |
   | `CodeModelOptionSelection` | `id` | `string` | 必填；必须属于该模型描述符 | 6.2 C1 |
   | 同上 | `value` | `string \| boolean` | 必填；必须在 values 内或 boolean | 6.2 C1 |
   | `SessionOptions` | `modelOptions` | `CodeModelOptionSelection[]` | 可选；缺省不传 | 6.2 C1 |
   | `AgentSession.setOptions` | `input` | `{ model?: string \| null; reasoningEffort?: string \| null; modelOptions?: CodeModelOptionSelection[] }` | 可选实现；失败抛 `OPTIONS_UNSUPPORTED` | 6.2 C9 |

5. **改动边界与禁区**：
   - 预计新增/修改：`packages/shared/src/code.ts`；`packages/worker/src/runtime/{types,sessionManager,codexAppServerRuntime}.ts`；`packages/worker/src/client.ts`；3 个 worker 测试文件；预计 7~9 个文件。
   - 本片禁区：不改 `apps/server`/`apps/web`；不改审批与权限；不新增自定义模型；不把 Codex 旧版兼容做成双发字段（Q-05）。
6. **验收断言与测试接缝**：
   - 观察接缝：单测输出、RPC 请求体、SessionManager 事件。
   - **前提** Codex `model/list` 返回 Sol 六档（默认 Medium）与 Luna 五档；**操作** 调用 `listCapabilities()`；**预期** Sol 的 `options[role=reasoning].values` 为六项，`defaultValue='medium'`；Luna 不含 `ultra`。
   - **前提** 选择 `ultra` + `fast`；**操作** 打开线程并发一轮；**预期** `thread/start` 含 `config.model_reasoning_effort='ultra'` 与 `serviceTier='fast'`，`turn/start` 含 `effort='ultra'` 与 `serviceTier='fast'`，不含顶层 `reasoningEffort`。
   - **前提** 运行时返回 `OPTIONS_UNSUPPORTED`；**操作** `applyOptions`；**预期** 先按 `externalRef` 续接；续接失败才新建，并推 `status` 事件“会话已重建，可能丢失部分上下文”。
   - **前提** Worker 启动；**操作** 连接 Hub；**预期** 启动只做 `detect()`，不为 7 个助手逐个创建临时会话；首次 `code.capabilities` 才探测。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` 在仓库根执行 `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/worker` → 通过标准：退出码 0、零类型错误。
   - `[自动]` `[待核实]` 在仓库根执行 `npx vitest run packages/worker/tests/codexAppServerRuntime.test.ts packages/worker/tests/runtimeContract.test.ts packages/worker/tests/workerCore.test.ts` → 通过标准：全绿。
   - 收尾：贴新鲜输出、补齐中文注释、即时回写 2.1 账本。

### S2 M1 Codex：Hub 能力刷新 + 会话校验 + `model_options` 落库

1. **交付结果（人话）**：服务端能返回带档位的模型目录，并在建会话/改设置时拒绝不存在的模型或档位；选过的档位会存进会话，刷新后还在。
2. **范围与依赖**：仓库/目录 `apps/server`｜新建数据结构：`code_sessions.model_options`（迁移 0016）｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1、2、3、8、9、11 条；D-21、D-24、D-28；黄金失败样例 2。
   - 方案设计：`02` → §6.1、§6.2 C1、C2、C4、C5、C6、C8、C9。
   - 代码参考：`apps/server/src/routes/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/tests/codeRuntimeFoundation.test.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 数据库 schema | `apps/server/src/db/schema/code.ts` | 增加 `modelOptions` jsonb |
   | 迁移 | `apps/server/drizzle/0016_code_session_model_options.sql` | `ALTER TABLE code_sessions ADD COLUMN IF NOT EXISTS model_options JSONB NOT NULL DEFAULT '{}'::jsonb` |
   | 路由 | `apps/server/src/routes/code.ts` | capabilities 扩展、建会话/设置校验与下发 |
   | Worker 通道 | `apps/server/src/ws/workerHub.ts` | 读取/缓存 capabilities 新字段 |
   | 测试 | `apps/server/tests/codeRuntimeFoundation.test.ts`、`codeCore.test.ts`、`modelCapability.test.ts` | 接口与校验 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `code_sessions` | `model_options` | jsonb | 必填；默认 `{}`；历史行不回填 | 6.1 |
   | `GET capabilities` | `refresh` | `boolean`（query） | 可选；`true` 才主动探测 | 6.2 C2 |
   | 同上 | `cwd` | `string`（query） | 可选；ACP 探测用；未传用临时目录 | 6.2 C2 |
   | `CodeAgentCapabilitiesDto` | `catalog` | `{source,fetchedAt,stale,note?,manifestVersion?}` | 可选；stale 由 Hub 重算 | 6.2 C1/C2 |
   | 建会话/设置请求 | `modelOptions` | `CodeModelOptionSelection[]` | 可选；id 必须属于该模型；值必须在 values 内 | 6.2 C4/C5 |
   | 校验失败 | `statusCode` | `400` | 模型不存在/选项不支持/值非法均 400 + `userMessage` | 6.2 C8 |
   | `code.session_settings` | `modelOptions` | `CodeModelOptionSelection[]` | 可选；Worker 离线只落库 | 6.2 C6 |

5. **改动边界与禁区**：
   - 预计新增/修改：`db/schema/code.ts`、`drizzle/0016_*.sql`、`routes/code.ts`、`ws/workerHub.ts`、3 个 server 测试；预计 6~8 个文件。
   - 本片禁区：不做偏好表（S8）；不改 Web；不放宽现有模型校验（目录为空时仍按旧逻辑允许）；不新增假模型。
6. **验收断言与测试接缝**：
   - **前提** Worker 返回带 options 的 Codex 能力；**操作** `GET /capabilities?refresh=true`；**预期** 200，`models[].options` 含 reasoning/speed，`catalog.source='codex-model-list'`。
   - **前提** 给 Luna 传 `ultra`；**操作** 建会话；**预期** 400 + 人话“该模型不支持 Ultra”；会话不创建。
   - **前提** 合法 `modelOptions`；**操作** 建会话/`PATCH`；**预期** `code_sessions.model_options` 落库，返回 DTO 含 `modelOptions`，并向 Worker 发 `code.session_settings`。
   - **前提** Worker 离线；**操作** `PATCH`；**预期** DB 更新成功，不报错；重连后以 DB 为准。
   - **前提** 旧 Worker 不返回 options；**操作** 建会话；**预期** 不因缺少描述符报错，按旧逻辑透传。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/server`。
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/codeRuntimeFoundation.test.ts apps/server/tests/codeCore.test.ts apps/server/tests/modelCapability.test.ts`。
   - `[自动·需授权]` `[待核实]` `npm --workspace @nbot/server run db:migrate`（需本地 PostgreSQL；只加列，可回滚为保留列）。

### S3 M1 Codex：Web 通用模型选择器 + 草稿页/会话弹层接入

1. **交付结果（人话）**：新会话和会话内的模型下拉换成可搜索、可刷新的选择器；每个模型右侧显示它自己的推理/上下文/快速档，选完点应用，下一条消息生效。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构：无｜前置依赖：S2。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1~5、9、11 条；D-23、D-24、D-25、D-28；黄金样例 6。
   - 方案设计：`02` → §3、§6.2 C1、C2、C4、C5、C8、C9；原型。
   - 代码参考：`apps/web/src/components/CodeDraftSession.tsx`、`AgentModelControl.tsx`、`lib/api.ts`、`codePermissionMeta.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 新组件 | `apps/web/src/components/CodeModelPicker.tsx` | 搜索/刷新/档位控件/空态/错误态/stale |
   | 草稿页 | `apps/web/src/components/CodeDraftSession.tsx` | 替换原生 `<select>`，提交 `modelOptions` |
   | 会话弹层 | `apps/web/src/components/AgentModelControl.tsx` | 会话内切换与“已重建”提示 |
   | API | `apps/web/src/lib/api.ts` | capabilities 带 cwd/refresh；建会话/设置带 modelOptions |
   | 文案 | `apps/web/src/components/codePermissionMeta.ts` | `xhigh→Extra High`、`ultra→Ultra` |
   | 测试 | `apps/web/tests/codeRuntimeUi.test.tsx`、`codeAgentSettings.test.tsx`、`codeMobileUi.test.tsx` | 三态/交互/390px |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `CodeModelPickerProps` | `agentId` | `CodeAgentId` | 必填 | 6.2 C1 |
   | 同上 | `models` | `CodeAgentModelDto[]` | 必填；可空 | 6.2 C1 |
   | 同上 | `catalog` | `CodeAgentCatalogMetaDto \| null` | 可空；显示来源/stale | 6.2 C1 |
   | 同上 | `selectedModelId` | `string` | 可空；空表示默认模型 | 6.2 C1 |
   | 同上 | `selections` | `CodeModelOptionSelection[]` | 必填；可为空 | 6.2 C1 |
   | 同上 | `onApply` | `(modelId, selections) => Promise<void>` | 必填；失败要回滚 UI | 6.2 C4/C5 |
   | 同上 | `onRefresh` | `() => Promise<void>` | 必填；刷新中禁用 | 6.2 C2 |
   | 选择器状态 | `loading` | `boolean` | 无缓存时显示加载；10 秒超时给原因 | 6.2 C2 |
   | 选择器状态 | `error` | `string \| null` | 显示未登录/超时/版本不支持；不显示假模型 | 6.2 C8 |
   | 选择器状态 | `stale` | `boolean` | 上次结果 + “可能已过期” | 6.2 C2 |

5. **改动边界与禁区**：
   - 预计新增/修改：`CodeModelPicker.tsx`（新）、`CodeDraftSession.tsx`、`AgentModelControl.tsx`、`lib/api.ts`、`codePermissionMeta.ts`、3 个 web 测试；预计 8~10 个文件。
   - 本片禁区：不做设置页偏好（S9）；不改审批/权限交互；不使用原生 `<select>` 作为最终方案；不把原型 HTML 拷进 `apps/`。
6. **验收断言与测试接缝**：
   - **前提** Codex 目录含 Sol/Luna；**操作** 打开新会话选择器；**预期** Sol 行显示六档、Luna 不显示 Ultra；右侧 chips 与当前值一致。
   - **前提** 选 Sol + Ultra + 快速；**操作** 点应用；**预期** `POST/PATCH` 请求体含 `modelOptions`，成功 toast，消息旁标签为 Ultra/快速。
   - **前提** Cursor 未登录（模拟）；**操作** 切到 Cursor；**预期** 显示“Cursor 未登录，无法获取模型”，不显示任何模型，不阻塞切回 Codex。
   - **前提** 390px 视口；**操作** 打开选择器；**预期** 不横向溢出，档位按钮可点，底部操作可见。
   - **前提** 目录无缓存；**操作** 打开选择器；**预期** 加载态 10 秒超时后显示具体原因；不发假模型。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/web`。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeRuntimeUi.test.tsx apps/web/tests/codeAgentSettings.test.tsx apps/web/tests/codeMobileUi.test.tsx`。
   - `[人工]` `[待核实]` 浏览器打开原型对照布局与文案；正式页面用 `npm run dev` 点检。

### S4 M2 Cursor：SDK 优先 + CLI 回退 + parameters/variants 解析

1. **交付结果（人话）**：Cursor 能列出真实模型；装了 Cursor SDK 时，每个模型显示 Context（如 272K / 1M）与标准/快速；没装 SDK 时只列模型并明确说明缺什么。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无｜前置依赖：S3。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1、2、4、5、9、11 条；D-21、D-25；黄金样例 6 后半。
   - 方案设计：`02` → §6.2 C7、C10；§4 Q-06。
   - 代码参考：`packages/worker/src/runtime/cursorSdkRuntime.ts`、`cursorSdkWorker.ts`、`packages/worker/tests/cursorSdkRuntime.test.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | SDK 运行时 | `packages/worker/src/runtime/cursorSdkRuntime.ts` | `models.list` → 模型 + 描述符；`setOptions` |
   | SDK 子进程 | `packages/worker/src/runtime/cursorSdkWorker.ts` | 保留 `parameters` / `variants` / `isMaxMode` |
   | 依赖 | `packages/worker/package.json` | `@cursor/sdk` 作为 optionalDependency（不内置进公开安装包） |
   | 测试 | `packages/worker/tests/cursorSdkRuntime.test.ts` | SDK/CLI/未登录三种路径 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `ModelListItem` | `parameters` | `Array<{id,displayName?,values:[{value,displayName?}]}>` | 可选；映射为 `contextWindow`/`speed`/`raw:<id>` | 6.2 C7 |
   | 同上 | `variants` | `Array<{params,displayName,description?,isDefault?,isMaxMode?}>` | 可选；用于默认值与 Max Mode | 6.2 C7 |
   | 映射 | `context` | parameter id 匹配 `/context/i` | 值保留原始字符串；展示归一化 | 6.2 C7 |
   | 映射 | `fast` / `speed` | parameter id 匹配 `/fast|speed/i` | 布尔/枚举均映射 `standard`/`fast`/`priority` | 6.2 C7 |
   | CLI 回退 | `cursor-agent models` stdout | `string` | 解析 `id<TAB>名称` 或逐行 ID；含 `Authentication required` 返回未登录 | 6.2 C10 |

5. **改动边界与禁区**：
   - 预计新增/修改：`cursorSdkRuntime.ts`、`cursorSdkWorker.ts`、`packages/worker/package.json`、测试；预计 4~5 个文件。
   - 本片禁区：不把 SDK 打包进 Hub/Web；不在未登录时伪造模型；不引入 Cursor 私有 HTTP API。
6. **验收断言与测试接缝**：
   - **前提** SDK 可用且已登录；**操作** `listCapabilities()`；**预期** 模型带 Context/Fast 描述符，`catalog.source='cursor-sdk'`。
   - **前提** SDK 缺失；**操作** `listCapabilities()`；**预期** 回退 CLI，模型只有 ID/名称，`catalog.note` 说明“SDK 未安装，无法读取上下文/快速档”。
   - **前提** CLI 未登录；**操作** `listCapabilities()`；**预期** `models=[]` + `reason='Cursor 未登录'`，不返回空列表冒充成功。
   - **前提** 选 1M + fast；**操作** `setOptions` 后发一条；**预期** SDK `ModelSelection.params` 透传，turn 使用新选择。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker`。
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/cursorSdkRuntime.test.ts`。
   - `[人工]` `[待核实]` 本机 `cursor-agent models`（当前未登录，应验证“未登录”路径）。

### S5 M3 ACP 通用：`session/new` 探测 + `set_config_option` + 快照刷新

1. **交付结果（人话）**：CodeBuddy/WorkBuddy、agy、dsh 不再“就绪但 0 个模型”；打开选择器能拿到模型，选中后能看到该模型声明的 Context/Fast，并在下一轮生效。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无｜前置依赖：S3。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1、2、4、5、9、10、11 条；D-25、D-29；黄金样例 6 设置部分。
   - 方案设计：`02` → §6.2 C7、C9、C10；§4 Q-03、Q-08。
   - 代码参考：`packages/worker/src/runtime/acpRuntime.ts`、`workbuddyRuntime.ts`、`adapters/workbuddy.ts`、`adapters/agy.ts`、`adapters/dsh.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | ACP 运行时 | `packages/worker/src/runtime/acpRuntime.ts` | `session/new` 探测、`set_config_option`、`config_option_update` 全量替换、TTL |
   | WorkBuddy | `packages/worker/src/runtime/workbuddyRuntime.ts` | `codebuddy --acp` 优先，`codebuddy-acp-server` 兼容 |
   | 适配器 | `packages/worker/src/adapters/{workbuddy,agy,dsh}.ts` | 入口与回退顺序 |
   | 测试 | `packages/worker/tests/acpRuntime.test.ts`、`workbuddyRuntime.test.ts` | 探测/写回/超时 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `configOptions[]` | `id` | `string` | `model`/`thought_level`/`context_window`/`mode` 等 | 6.2 C7 |
   | 同上 | `category` | `string` | 与 id 一起判断角色 | 6.2 C7 |
   | 同上 | `options[]` | `Array<{value,name?,label?}>` | 空数组表示不可用 | 6.2 C7 |
   | 同上 | `currentValue` | `string` | 当前模型/档位 | 6.2 C7 |
   | `session/set_config_option` | `sessionId` | `string` | 必填 | 6.2 C9 |
   | 同上 | `configId` | `string` | 必填；来自 configOptions | 6.2 C9 |
   | 同上 | `value` | `string` | 必填；必须在该 configOption 的 values 内 | 6.2 C9 |
   | `config_option_update` | `configOptions` | `array` | 完整快照；客户端整体替换，不合并旧值 | 6.2 C9 |

5. **改动边界与禁区**：
   - 预计新增/修改：`acpRuntime.ts`、`workbuddyRuntime.ts`、3 个 adapter、2 个测试；预计 6~8 个文件。
   - 本片禁区：不为 ACP 助手伪造 manifest 档位；不从 agy 模型 ID 反推 effort；不在启动时为 7 个助手逐个建会话；不阻塞发送。
6. **验收断言与测试接缝**：
   - **前提** CodeBuddy ACP 返回 `context_window` 双档；**操作** `listCapabilities()`；**预期** 模型带 Context 描述符；`set_config_option` 写 1m 后，快照 currentValue 更新。
   - **前提** `fast-model` 出现在模型目录；**操作** 渲染；**预期** 作为独立模型带 Fast 标签，不出现 Fast 开关。
   - **前提** agy 只返回模型 ID；**操作** 探测；**预期** 只列模型，不显示未声明的 Reasoning/Context。
   - **前提** `session/new` 超时；**操作** 探测；**预期** 8 秒超时、杀子进程、返回原因；不显示假模型。
   - **前提** 会话内改 Context；**操作** 下一轮；**预期** `set_config_option` 生效，`config_option_update` 全量替换描述符。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker`。
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/acpRuntime.test.ts packages/worker/tests/workbuddyRuntime.test.ts`。
   - `[人工]` `[待核实]` 本机 `codebuddy --acp` / `codebuddy-acp-server` / `agy acp` / `dsh --profile acp` 各探测一次。

### S6 M4 Claude：ACP 模型 + T3 清单映射 + stale 提示

1. **交付结果（人话）**：Claude 能列出模型，并按 T3 的清单显示 Fast 与上下文档位；清单与本地 Claude 版本不一致时明确标“可能已过期”，不假装知道。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：内置 `claudeManifest.json`｜前置依赖：S5；新增 Worker RPC `code.claude_manifest_refresh`（供 S8 调用）。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1、2、4、5、6、9、11 条；D-22、D-25；黄金样例 7。
   - 方案设计：`02` → §6.2 C7、C10；§4 Q-07。
   - 代码参考：`packages/worker/src/runtime/acpRuntime.ts`、`packages/worker/src/adapters/claude.ts`、`packages/worker/tests/acpRuntime.test.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 清单 | `packages/worker/src/runtime/claudeManifest.json` | T3 MIT 快照，含来源/版本/模型档位 |
   | 解析 | `packages/worker/src/runtime/claudeManifest.ts` | 按 ID/alias 匹配 `effort`/`contextWindow`/`fastMode` |
   | ACP 运行时 | `packages/worker/src/runtime/acpRuntime.ts` | 取 Claude 模型列表；合并清单描述符 |
   | 清单刷新 RPC | `packages/worker/src/client.ts` | `code.claude_manifest_refresh`：拉 T3 清单、写缓存、返回版本/原因 |
   | 测试 | `packages/worker/tests/acpRuntime.test.ts` 或新增 `claudeManifest.test.ts` | 匹配/过期/缺档/刷新失败 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `claudeManifest.json` | `source` | `string` | 必填；T3 仓库 URL | 6.2 C10 |
   | 同上 | `version` | `string` | 必填；清单版本 | 6.2 C10 |
   | 同上 | `updatedAt` | `string` | 必填；ISO 时间 | 6.2 C10 |
   | 同上 | `models[]` | `Array<{id,aliases?,effort?,contextWindow?,fastMode?}>` | 必填；按 ID/alias 匹配 | 6.2 C10 |
   | `CodeAgentCatalogMetaDto` | `manifestVersion` | `string` | 可空；Claude 必填 | 6.2 C1 |
   | 同上 | `stale` | `boolean` | 版本不匹配时 true | 6.2 C1/C2 |

5. **改动边界与禁区**：
   - 预计新增/修改：`claudeManifest.json`（新）、`claudeManifest.ts`（新）、`acpRuntime.ts`、`adapters/claude.ts`、1~2 个测试；预计 5~6 个文件。
   - 构建注意：`tsconfig.base.json` 已开 `resolveJsonModule`，但仍需在 `npm run build --workspace @nbot/worker` 后确认 `dist` 中存在 `claudeManifest.json`；若 tsc 未复制，补一个构建复制步骤，不能运行时找不到清单。
   - 本片禁区：不把清单当模型列表兜底；不伪造 Claude 未声明的 Fast/Context；不引入 OAuth/额度查询。
6. **验收断言与测试接缝**：
   - **前提** 清单含 Opus 4.6 双档 + Fast；**操作** 探测；**预期** `options` 含 context 200K/1M 与 speed 标准/快速。
   - **前提** Opus 5.5 固定 1M；**操作** 渲染；**预期** 不显示 Context 控件，显示“固定 1M”标签。
   - **前提** 本地 Claude 版本与清单不匹配；**操作** 探测；**预期** `catalog.stale=true` + “可能已过期”，档位仍可用。
   - **前提** 清单没有某模型；**操作** 探测；**预期** 只显示模型，不补档位。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker`。
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/acpRuntime.test.ts`（或新增 `claudeManifest.test.ts`）。
   - `[人工]` `[待核实]` 本机 Claude 2.1.337 探测一次，记录清单版本与 stale 结果。

### S7 M5 OpenCode：`/config/providers` + `opencode models` 回退

1. **交付结果（人话）**：OpenCode 能列出模型；provider 返回上下文档位时显示，取不到就不显示；不再只依赖自建 server。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：无｜前置依赖：S3。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 1、2、4、5、9、11 条；D-21、D-25。
   - 方案设计：`02` → §6.2 C7、C10。
   - 代码参考：`packages/worker/src/runtime/opencodeServerRuntime.ts`、`packages/worker/tests/opencodeServerRuntime.test.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 运行时 | `packages/worker/src/runtime/opencodeServerRuntime.ts` | `/config/providers` 解析 + CLI 回退 + `setOptions` |
   | 测试 | `packages/worker/tests/opencodeServerRuntime.test.ts` | provider/CLI/无档位 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | provider model | `id` | `string` | 必填；保持 `provider/model` | 6.2 C7 |
   | 同上 | `limit.context` / `context` / `contextWindow` | `number \| string` | 可选；多档才映射 contextWindow | 6.2 C7 |
   | 同上 | `reasoning` / `effort` 元数据 | `unknown` | 可选；声明才显示 | 6.2 C7 |
   | CLI 回退 | `opencode models` stdout | `string` | 每行 `provider/model`；只列 ID，不补档位 | 6.2 C10 |

5. **改动边界与禁区**：
   - 预计新增/修改：`opencodeServerRuntime.ts`、1 个测试；预计 2~3 个文件。
   - 本片禁区：不伪造 context/reasoning；不引入 OpenCode 私有 API；不改其他 provider。
6. **验收断言与测试接缝**：
   - **前提** `/config/providers` 返回 `limit.context` 双档；**操作** 探测；**预期** 模型带 Context 描述符。
   - **前提** server 不可用；**操作** 探测；**预期** 回退 `opencode models`，只列 ID，`catalog.note` 说明无档位。
   - **前提** 选模型；**操作** 下一轮；**预期** `setOptions` 或按新模型重建，实际生效。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/worker`。
   - `[自动]` `[待核实]` `npx vitest run packages/worker/tests/opencodeServerRuntime.test.ts`。
   - `[人工]` `[待核实]` 本机 `opencode models` 输出与 provider 探测各一次。

### S8 M6 可见性：偏好表 + API + 能力响应合并偏好 + Claude 清单更新接口

1. **交付结果（人话）**：服务端能按账号保存“哪些模型显示/隐藏、收藏、排序”，并在返回模型目录时带上这些偏好；Claude 清单也能手动触发更新。
2. **范围与依赖**：仓库/目录 `apps/server`｜新建数据结构：`code_model_preferences`（迁移 0017）｜前置依赖：S3、S6。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 6、7、8 条；D-22、D-26、D-27；§5 Q-04、Q-07。
   - 方案设计：`02` → §6.1、§6.2 C1、C2、C3、C10。
   - 代码参考：`apps/server/src/routes/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/ws/workerHub.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | schema | `apps/server/src/db/schema/code.ts` | `codeModelPreferences` 表 |
   | 迁移 | `apps/server/drizzle/0017_code_model_preferences.sql` | 建表 + 唯一约束 + 索引 |
   | 路由 | `apps/server/src/routes/code.ts` | `GET /model-preferences`、`PUT /agents/:agentId/model-preferences`；capabilities 合并偏好；Claude 清单刷新 |
   | Worker 通道 | `apps/server/src/ws/workerHub.ts` | 调 `code.claude_manifest_refresh`（新增 RPC） |
   | 测试 | `apps/server/tests/modelCapability.test.ts`、`codeRuntimeFoundation.test.ts` | 偏好/revision/合并 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `code_model_preferences` | `user_id` | uuid | 必填；FK users；on delete cascade | 6.1 |
   | 同上 | `agent_id` | varchar(24) | 必填；7 个 ID 之一 | 6.1 |
   | 同上 | `hidden_models` | jsonb | 必填；默认 `[]`；字符串数组 | 6.1 |
   | 同上 | `favorite_models` | jsonb | 必填；默认 `[]` | 6.1 |
   | 同上 | `model_order` | jsonb | 必填；默认 `[]` | 6.1 |
   | 同上 | `revision` | integer | 必填；默认 1；每次写 +1 | 6.1 |
   | `PUT /model-preferences` | `expectedRevision` | integer | 可选；不匹配返回 409 + 最新行 | 6.2 C3 |
   | capabilities 响应 | `hidden/favorite/order` | `boolean/boolean/number` | 按当前用户计算；不写回全局缓存 | 6.2 C2 |
   | `POST claude/manifest/refresh` | `version` | string | 可选；返回新版本/失败原因 | 6.2 C10 |

5. **改动边界与禁区**：
   - 预计新增/修改：`db/schema/code.ts`、`drizzle/0017_*.sql`、`routes/code.ts`、`ws/workerHub.ts`、2 个测试；预计 6~8 个文件。
   - 本片禁区：不做前端 UI（S9）；不让偏好影响 Worker 目录与合法性；不删除孤儿模型 ID；不自动执行用户未点击的清单更新。
6. **验收断言与测试接缝**：
   - **前提** 无偏好记录；**操作** `GET /model-preferences`；**预期** 7 个助手空数组 + `revision=0`。
   - **前提** `PUT` 隐藏/收藏/排序；**操作** 再次 GET；**预期** 原样返回；capabilities 响应带 `hidden/favorite/order`。
   - **前提** 两端同时改，第二端带旧 `expectedRevision`；**操作** PUT；**预期** 409 + 最新行；不覆盖第一端。
   - **前提** Claude 清单刷新成功/失败；**操作** POST；**预期** 成功返回新版本，失败保留内置快照 + 原因。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/server`。
   - `[自动]` `[待核实]` `npx vitest run apps/server/tests/modelCapability.test.ts apps/server/tests/codeRuntimeFoundation.test.ts`。
   - `[自动·需授权]` `[待核实]` `npm --workspace @nbot/server run db:migrate`（新增表，向前兼容）。

### S9 M6 可见性：设置页模型面板 + 选择器过滤/默认跳过 + 清单更新按钮

1. **交付结果（人话）**：设置里能按助手逐个开关模型、收藏、上下排序；关掉的模型从新会话选择器消失并进入“已隐藏”；换端后偏好还在；Claude 清单能手动检查更新。
2. **范围与依赖**：仓库/目录 `apps/web`｜新建数据结构：无｜前置依赖：S8。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 6、7、8 条；D-22、D-26、D-27、D-29；§5 Q-04、Q-07。
   - 方案设计：`02` → §3、§6.2 C2、C3、C10；原型设置页。
   - 代码参考：`apps/web/src/pages/SettingsPage.tsx`、`apps/web/src/components/CodeModelPicker.tsx`、`lib/api.ts`。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 设置卡片 | `apps/web/src/components/ProviderModelsCard.tsx`（新） | 助手列表 + 模型开关/收藏/排序/隐藏分组/批量/过滤 |
   | 设置页 | `apps/web/src/pages/SettingsPage.tsx` | 挂载卡片（仅主人） |
   | 选择器 | `apps/web/src/components/CodeModelPicker.tsx` | 过滤隐藏、收藏置顶、默认跳过隐藏 |
   | API | `apps/web/src/lib/api.ts` | 偏好 GET/PUT、Claude 清单刷新 |
   | 测试 | `apps/web/tests/codeAgentSettings.test.tsx`、`settingsNav.test.tsx` | 交互/空态/390px |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `ProviderModelsCardState` | `agentId` | `CodeAgentId` | 必填；当前助手 | 6.2 C3 |
   | 同上 | `filter` | `string` | 可空；模型数 >8 时显示 | 6.2 C3 |
   | 同上 | `hidden/favorites/order` | `string[]` | 来自偏好接口 | 6.2 C3 |
   | 同上 | `revision` | `number` | 每次保存 +1；409 就地刷新 | 6.2 C3 |
   | 选择器行为 | `visibleModels` | `CodeAgentModelDto[]` | 过滤 hidden；收藏置顶；按 order 排序 | 6.2 C2/C3 |
   | 默认行为 | `defaultModelId` | `string` | 目录可用时取可见排序第一；目录不可用为空 | 6.2 C2/C9 |
   | Claude 清单 | `refreshManifest` | `() => Promise<void>` | 按钮；成功更新版本，失败保留快照 | 6.2 C10 |

5. **改动边界与禁区**：
   - 预计新增/修改：`ProviderModelsCard.tsx`（新）、`SettingsPage.tsx`、`CodeModelPicker.tsx`、`CodeDraftSession.tsx`、`lib/api.ts`、2~3 个测试；预计 7~9 个文件。
   - 本片禁区：不做自定义模型；不改家人可见性；不把偏好写进 Worker；不因隐藏模型阻止当前会话继续。
6. **验收断言与测试接缝**：
   - **前提** Cursor 有 9 个模型、1 个隐藏；**操作** 打开设置；**预期** 显示过滤框、8 个可见 + 1 个“已隐藏”；点“全部显示”恢复 9 个。
   - **前提** 关闭一个模型；**操作** 回到新会话选择器；**预期** 该模型消失；已在使用它的会话仍可用并标“已隐藏”。
   - **前提** 收藏一个模型；**操作** 打开选择器；**预期** 收藏置顶；手机端同账号看到同样顺序。
   - **前提** 另一台设备刚改过；**操作** 本端保存；**预期** 409 提示 + 自动刷新，不丢另一端改动。
   - **前提** Claude 清单过期；**操作** 点“检查更新”；**预期** 成功更新版本；失败保留快照并提示。
7. **验证命令与证据边界**：
   - `[自动]` `[待核实]` `npm run typecheck --workspace @nbot/web`。
   - `[自动]` `[待核实]` `npx vitest run apps/web/tests/codeAgentSettings.test.tsx apps/web/tests/settingsNav.test.tsx apps/web/tests/codeRuntimeUi.test.tsx`。
   - `[人工]` `[待核实]` 浏览器 390px 视口点检设置页与选择器；同一账号两端对照偏好。

### S10 M7 验收：7 助手真机矩阵 + 交付证据

1. **交付结果（人话）**：7 个助手逐一有真机证据：能不能取目录、有没有档位、选了是否生效、失败是否说人话；缺环境的明确标“环境未就绪”。
2. **范围与依赖**：文档/真机｜新建数据结构：无｜前置依赖：S4–S9。
3. **必读上下文清单**：
   - 需求说明：`01` → §3.11 第 12 条；D-31；§6 黄金样例 6/7 与失败样例 2。
   - 方案设计：`02` → §7 真机矩阵；§6.2 C10。
   - 代码参考：各 runtime 与 `apps/web` 选择器。
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 证据表 | `.docs/NBot/审查/最新提测.md`（阶段 4 产出） | 记录 7 助手命令、输出、结论 |
   | 账本 | 本文件 §2.1 | 回写 S10 状态与证据 |
   | 环境说明 | 本文 §1.1 | 缺环境原因与复验条件 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | 证据行 | `agentId` | `CodeAgentId` | 7 个逐一 | 7 |
   | 同上 | `catalog` | `pass/fail/not-ready` | 模型列表可取 | 7 |
   | 同上 | `options` | `pass/fail/not-declared` | 档位可取/未声明 | 7 |
   | 同上 | `apply` | `pass/fail/not-ready` | 选后下一条生效 | 7 |
   | 同上 | `reason` | `string` | 失败/未就绪的人话原因 | 7 |

5. **改动边界与禁区**：
   - 预计新增/修改：只写文档/证据；若发现代码缺陷，回到对应切片修复，不在 S10 直接改业务代码。
   - 本片禁区：不把“未安装/未登录”写成“通过”；不伪造命令输出；不跳过 Codex/Cursor/Claude/CodeBuddy 的完整闭环。
6. **验收断言与测试接缝**：
   - **前提** 7 助手环境可用；**操作** 逐一探测 + 建会话 + 切档位 + 发一条；**预期** 目录/档位/生效三项通过。
   - **前提** CodeBuddy 未安装或 Cursor 未登录；**操作** 探测；**预期** 标“环境未就绪”并写原因，不阻塞其他助手。
   - **前提** 非法档位；**操作** 提交；**预期** 400 + 人话原因，原设置不变。
   - **前提** 目录探测超时；**操作** 打开选择器；**预期** 上次结果 + “可能已过期” + 重试。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `npm run build` → 退出码 0。
   - `[自动]` `[待核实]` 定向 vitest（S1–S9 全部测试文件）→ 全绿。
   - `[人工]` `[待核实]` 真机命令：`codex --version`、`cursor-agent models`、`claude --version`、`codebuddy --version`、`agy models`、`dsh --version`、`opencode models`；逐项记录。
   - 收尾：把证据写入 `.docs/NBot/审查/最新提测.md` 与本文件 §2.1；未做项登记到 §5。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举**：`已拍板(覆盖契约)` / `待拍板(受阻)` / `仅记录(不改契约)` / `已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-09 | S5/S6 | 为保证 ACP 探测只实现一次，S5 先做通用 ACP、S6 再做 Claude 清单；范围不变 | 补充 §2.1 顺序说明，不改需求/契约，无需回写 `01`/`02` | 仅记录(不改契约) |
| 2026-12-09 | S1–S3 | M1 独立只读自审 NO-GO；已修复跨 Agent 复用、切换 runtime_kind、失败 DTO 覆盖缓存、无缓存不探测、列表 chips 串档位、standard 不清除、Codex 假 Context、Context 默认 400、旧 Worker 兜底越界、历史默认模型固化、PATCH 换模型未清 options、探测 cwd 未授权、缺 TTL/单飞、fork 未透传 modelOptions | 按 `02` C2/C7/C9/C10 与 `03` S1–S3 验收细节整改；`01` §3.11-4 补充“只返回元数据但无可写字段时不生成切换控件”，不改变业务范围 | 仅记录(不改契约) |
| 2026-12-09 | S1–S3 | 复评 GO（条件）：① Codex 标准档用 `serviceTier:null`（0.175.0 schema 已核对 null=清除）；② 草稿页“默认模型”不再被自动选中改回第一个模型；③ 权限-only PATCH 不再用旧档位重新校验，Web 只提交真正变化的字段 | 已补 `572a9fb` 与对应断言，不改业务范围 | 仅记录(不改契约) |
| — | — | — | — | — |

---

## 6. 落盘前 6 项一致性门禁自检

| 序号 | 门禁项 | 结果与说明 |
| --- | --- | --- |
| 1 | `[需人判断]` `01` 每条核心规则与全部黄金验收样例均已映射到具体切片 | 通过：§3 覆盖矩阵逐条对应 §3.11-1~12、D-20~D-31、黄金样例 6/7 与失败样例 2 |
| 2 | `[机器可判]` `02` 每个数据对象、接口/命令、界面/交互均已落入覆盖矩阵 | 通过：`code_sessions.model_options`、`code_model_preferences`、capabilities/preferences/manifest 接口、选择器/设置页均有归属 |
| 3 | `[机器可判]` 切片依赖无环，状态图例与模板 6 态一致，第 5 节状态与 4 态枚举一致，无占位符残留 | 通过：S1→S10 线性依赖；无 `〈…〉` 残留 |
| 4 | `[需人判断]` 切片契约字段名、类型与约束和 `02` 完全一致 | 通过：字段名、类型、错误码逐项引用 §6.1/§6.2；迁移编号按切片拆分已在 `02` §6.1 注明 |
| 5 | `[需人判断]` 无未批准的静默降级，所有验证命令如实标注核实状态与执行者 | 通过：Cursor SDK/CLI、缺环境、ACP 懒加载均按 `01`/`02` 批准口径；命令标注核实状态 |
| 6 | `[机器可判]` 文首已写工作区根，各切片必读清单使用统一相对路径 + 精准节号，未重抄 `02` 公式正文，且文首已记录已确认的执行模式 | 通过：工作区根 `.`；执行模式 `auto`；无盘符绝对路径 |
