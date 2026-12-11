# NBot 内置工作流 GitHub 手动更新 实现切片计划

> **工作区根（换设备只改这一行）**：`.`
> **上游唯一事实源**（以下均基于工作区根定位，执行每个切片前只打开必读清单点名章节，不重抄公式）：
> - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15、D-58～D-62、Q-13～Q-15、第 6 节黄金样例 19～22
> - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 第 1～4 章、6.1、6.2、6.3、第 7 章
> - 交互原型：`.docs/NBot/原型/2026-12-11-工作流GitHub同步-原型.html`
>
> **已确认执行模式**：`auto 全自动直出`｜**Git 存档策略**：`slice-auto`（每个切片自测通过后本地 commit，严禁 push）

---

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查（以真实目录为准）

| 角色/仓库 | 相对路径 | 当前/目标分支 | 实际验证命令（含核实状态与执行者） | 与项目基线的差异说明 |
| --- | --- | --- | --- | --- |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run typecheck && npm run lint` | 无差异；当前 HEAD `9d19d17` |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm test`（本机内存紧张时 `npm test -- --maxWorkers=2`） | 当前基线 85 文件 / 395 用例；本次预计新增 4 个测试文件 |
| 全栈 Monorepo | `.` | `feat/code-workspace-redesign` | `[已核实]` `[自动]` `npm run build`（需 `TMP`/`TEMP` 指向 `tmp/esbuild`，绕过本机默认临时目录权限） | 已知环境问题，非本次改动 |
| 数据库迁移 | `apps/server` | 同上 | `[待核实]` `[自动]` `npm run db:migrate` | 本批新增 `0021_workflow_bundle_github.sql`；服务端测试使用 PGlite 自动跑迁移，不依赖真实 PostgreSQL |
| 真机 GitHub 检查 | `apps/desktop` / Worker | 同上 | `[待核实]` `[人工]` 在设置页真实点击「从 GitHub 检查更新」 | 外部网络依赖，放入 S7 人工点检 |

### 1.2 本次执行禁区快照（不可突破）

- **安全与 Git 红线**：严格按 `slice-auto` 执行；全档禁 `git push`、合并主干、强推与在 `main`/`master` 直接编码；禁写明文密钥、Token、私钥或真实生产 IP。
- **保护禁区**：不改 Chat/Code 会话、审批、记忆、群聊与项目接入；不把原型 HTML 拷进 `apps/`；不改 `workflowEngine` 的注入/零污染行为；不写目标项目 `.agents/` 或 `AGENTS.md`。
- **项目特有红线摘要**：内置 `coding_flow` 零污染；Code 权限分级零误改；凭据脱敏与加密落盘；外部入口必须主人权限；关键落库路径要有集成测试。
- **外部依赖红线**：只允许固定 `https://github.com/ccyy-lyx/coding_flow` 的 `main`；不接任意 URL、私有仓库 token、后台定时或启动联网检查。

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
| S1 | M1 检查更新闭环 | GitHub 拉取 + 本机缓存 + 状态文件 | Worker | — | 用假 GitHub 返回能生成 `cf-...` 缓存；403/404/超时/缺文件/符号链接/超大包都被拒绝并给人话原因；单元测试全绿 | 自测通过 | 2026-12-11：`npx vitest run packages/worker/tests/githubWorkflowSource.test.ts packages/worker/tests/workflowState.test.ts` → 2 文件 / 14 用例通过；worker typecheck 与全仓 lint 通过 |
| S2 | M1 检查更新闭环 | 共享契约 + 迁移 + 检查更新接口 | shared + Hub | S1 | `GET /code/workflows` 返回来源/版本/SHA/时间/错误；`POST /check-github` 成功落库、失败保留旧版本并写 `last_error`；API 测试全绿 | 自测通过 | 2026-12-11：`npx vitest run apps/server/tests/codeWorkflowsGithub.test.ts` → 6 用例通过；`codeCore` / `codeWorkflowPreview` 回归通过；server typecheck 与全仓 lint 通过 |
| S3 | M1 检查更新闭环 | 设置页检查更新卡片 | Web | S2 | 设置页看到来源/版本/SHA/上次检查；点按钮成功显示新版本，失败显示原因且旧版本不变；390px 不溢出（黄金样例 19、21） | 自测通过 | 2026-12-11：`npx vitest run apps/web/tests/codeWorkflowGithub.test.tsx` → 6 用例通过；`settingsNav` / `codeInjectionPreview` 回归通过；web typecheck 与全仓 lint 通过 |
| S4 | M2 回滚与重启 | Worker 检查/回滚 + 启动加载 | Worker | S1 | 检查更新 RPC 能拉取并切换 GitHub 版本；点回滚后用内置；重启后仍内置；再次检查成功可切回 GitHub；缓存保留；单元测试全绿（黄金样例 20） | 自测通过 | 2026-12-11：`npx vitest run packages/worker/tests/clientWorkflowState.test.ts` → 5 用例通过；`workerCore` / `clientReconnect` / `workflowBundleMount` / `workflowState` 回归通过；worker typecheck 与全仓 lint 通过 |
| S5 | M2 回滚与重启 | 回滚接口 + GET 同步 + 错误落库 | Hub | S2、S4 | `POST /use-builtin` 可用；Worker 重启后 GET 能同步真实来源；失败检查写入 `last_error`/检查时间；API 测试全绿 | 自测通过 | 2026-12-11：`npx vitest run apps/server/tests/codeWorkflowsGithub.test.ts` → 14 用例通过；server typecheck 与全仓 lint 通过 |
| S6 | M2 回滚与重启 | 回滚按钮 + 四态展示 + 无权 | Web | S3、S5 | 可回滚；GitHub/缓存/内置/本地四种来源显示正确；空态/报错/家人 403 符合原型；390px 不溢出（黄金样例 20、22） | 自测通过 | 2026-12-11：`npx vitest run apps/web/tests/codeWorkflowGithub.test.tsx` → 12 用例通过；web typecheck 与全仓 lint 通过；390px 真实视觉点检留 S7 |
| S7 | M3 收口 | 全量回归 + 真机验收 + 文档回写 | 全仓/文档 | S1–S6 | 全量测试通过；真实 GitHub `main` 拉取、断网/404、重启 Worker、回滚重启各跑一遍；清单与交付文档回写 | 待人工测试 | 2026-12-11：`npm test` 90 文件 / 452 用例通过；typecheck / lint / build 通过；真实 GitHub 当前出口 IP 返回 403 限流，成功链路待主力电脑网络复验 |

### 2.2 断点续跑记录（由阶段 4 `wf-execute` 自动维护）

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | `M3 / S7`（自动化回归通过；真实 GitHub / 390px / 生产迁移待人工） |
| 当前验收状态 | `待人工测试` |
| 当前关联审查报告状态 | `内部自审通过（M1 阻塞/重要、M2 有条件通过的重要项均已回修）` |
| 本轮改动摘要与人工前置项 | S1–S7 全部实现；人工项：真实 GitHub 成功拉取、Worker 重启缓存/回滚、390px 视觉、生产 PostgreSQL 迁移 |
| 已启用外部降级占位 / 遗留说明 | 当前出口 IP 被 GitHub 限流（403），真实成功链路待主力电脑网络复验；旧缓存目录本批不自动删除（Q-14） |
| 下一轮续跑入口 | `S7 人工点检` |
| 更新日期 | 2026-12-11 |

---

## 3. 需求与设计覆盖矩阵（防漏项核对）

| 来源类型 | 条目（功能规则 / 黄金样例 / 数据结构 / 接口或命令 / 页面） | 归属切片 | 备注（含获批降级说明） |
| --- | --- | --- | --- |
| 需求 §3.15-1 | 设置页入口与主人权限 | S2、S3、S5、S6 | 家人 403；页面不渲染 |
| 需求 §3.15-2 | 固定仓库 / main / Worker 直连 / 仅手动 | S1、S2、S5 | 不接受任意 URL、私有 token、后台定时 |
| 需求 §3.15-3 | 拉取范围与未知技能资源化 | S1、S2 | 动态 `AGENTS.md + .agents/**`；下拉仍为 10 项 |
| 需求 §3.15-4 | 10 文件校验 / 5MB / 15s / 路径安全 / 失败原因 | S1、S2 | 错误映射进入接口与页面 |
| 需求 §3.15-5 | 全量哈希缓存 / 启动优先缓存 / 不联网 | S1、S4 | 复用 P1-1 的 `WorkflowBundleMount.prepare` |
| 需求 §3.15-6 | 校验通过立即启用 / 下一条消息生效 / 不中断 | S2、S3、S4 | D-58；运行中轮次不打断 |
| 需求 §3.15-7 | 回滚内置 / 持久化 / 缓存保留 | S4、S5、S6 | D-59；重启仍内置 |
| 需求 §3.15-8 | 来源/版本/SHA/上次检查/失败原因/忙碌态 | S2、S3、S5、S6 | 四态展示与原型一致 |
| 需求 §3.15-9 | 本地源目录兜底与兼容 | S3、S5、S6 | 现有 `workflow.refresh` 保留 |
| 需求 §3.15-10 | `workflow_bundle_state` 四列 | S2 | 迁移 `0021`，旧数据默认 builtin |
| 需求 §3.15-11 | 本批不做清单 | 全片 | 不新增范围 |
| D-58 | 校验通过立即启用 | S2、S3 | — |
| D-59 | 回滚持久化 | S4、S5、S6 | — |
| D-60 | 动态同步范围 | S1、S2 | 未知技能只作资源 |
| D-61 | 固定仓库 / main / 仅手动 / SHA | S1、S2、S5 | — |
| D-62 | 扩展现有卡片 / 保留本地兜底 | S3、S6 | — |
| Q-13 | 未知技能不进入下拉 | S1、S2 | 获批按默认推进 |
| Q-14 | 旧缓存不自动删除 | S1、S4 | 获批按默认推进 |
| Q-15 | 限流 / 仓库不可用保留旧版本 | S1、S2 | 获批按默认推进 |
| 黄金成功样例 19 | 从 GitHub 检查并启用 | S2、S3、S7 | 检查成功 + 已是最新 |
| 黄金成功样例 20 | 回滚后重启仍内置 | S4、S5、S6、S7 | 回滚 + 重启 + 再切回 |
| 黄金失败样例 6 | 断网/404/缺文件保留旧版本 | S1、S2、S3、S7 | 错误原因 + 本地兜底 |
| 补充场景 22 | 家人看不到入口 | S6 | 接口 403 + 页面不渲染 |
| 数据结构 | 本地 `active.json` | S1、S4 | 原子写、损坏回退 |
| 数据结构 | `workflow_bundle_state` 四列 | S2 | 迁移 0021 |
| 接口 | `GET /code/workflows` 新字段与 Worker 同步 | S2、S5 | 旧字段保留 |
| 接口 | `POST /code/workflows/check-github` | S2 | 失败落库 |
| 接口 | `POST /code/workflows/use-builtin` | S5 | 回滚 |
| 接口 | `POST /code/workflows/refresh` 兼容扩展 | S5 | `source_kind=local` |
| Worker RPC | `workflow.check_github` / `workflow.state` / `workflow.use_builtin` | S1、S4 | 单飞锁 |
| 页面 | 工作流卡片四态与按钮 | S3、S6 | 原型 + 390px |

---

## 4. 切片明细（供执行 AI 按干净会话独立实现，非技术人员可跳过）

### S1 M1：GitHub 拉取 + 本机缓存 + 状态文件（Worker）

1. **交付结果（人话）**：Worker 能从一个模拟的 GitHub 仓库拉取受管文件，校验后生成 `cf-...` 本机缓存，并把来源状态写入 `active.json`；所有危险/失败输入都被拒绝且原因可读。
2. **范围与依赖**：仓库/目录 `packages/worker`｜新建数据结构：`active.json` 本地状态、GitHub 快照内存结构｜前置依赖：无。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-2～§3.15-5、§3.15-9、§3.15-10、Q-13～Q-15
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 6.1-A、6.2「GitHub 拉取模块」、6.3、第 7 章
   - 代码参考：`packages/worker/src/runtime/workflowBundle.ts`、`packages/worker/src/workflowEngine.ts`、`packages/worker/src/runtime/claudeManifest.ts`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 拉取模块 | `packages/worker/src/runtime/githubWorkflowSource.ts` → `fetchGithubWorkflowSnapshot` | 调 GitHub 提交/文件树/原始文件接口；过滤、限流、超时、大小、路径安全；返回快照 |
   | 错误类型 | 同上 → `GithubWorkflowError` | 稳定错误码 + 人话 message，供 RPC/设置页映射 |
   | 状态存储 | `packages/worker/src/runtime/workflowState.ts` → `readActiveWorkflowState` / `writeActiveWorkflowState` / `loadWorkflowBundleForState` | 读写 `active.json`；安全版本目录；启动加载与回退 |
   | 缓存复用 | `packages/worker/src/runtime/workflowBundle.ts` → `WorkflowBundleMount.prepare` | 把下载临时目录复制为 `cf-<hash>` 只读缓存 |
   | 校验复用 | `packages/worker/src/workflowEngine.ts` → `validateAndLoadWorkflowBundle` | 10 个核心文件校验、全量哈希、注入正文 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `GithubWorkflowSnapshot` | `commitSha` | `string` | 40/64 位十六进制；`main@<7 位>` 来源 | 6.2 |
   | 同上 | `treeSha` | `string` | 用于文件树接口 | 6.2 |
   | 同上 | `files` | `Array<{ path: string; content: Buffer }>` | 仅 `AGENTS.md` 与 `.agents/**`；路径安全 | 6.2 |
   | 同上 | `totalBytes` | `number` | ≤ 5MB；超限失败 | 6.2 |
   | `WorkflowActiveState` | `sourceKind` | `'github' \| 'cache' \| 'builtin' \| 'local'` | 写入文件；读取时校验枚举 | 6.1-A |
   | 同上 | `bundleVersion` | `string` | 安全版本正则；缓存目录名 | 6.1-A |
   | 同上 | `sourcePath` | `string` | 当前实际加载目录 | 6.1-A |
   | 同上 | `upstreamRef` | `string \| null` | `main@<sha>` 或 null | 6.1-A |
   | 同上 | `checkedAt` | `string` | ISO 时间 | 6.1-A |
   | 同上 | `lastError` | `string \| null` | 人话原因；成功清空 | 6.1-A |

5. **改动边界与禁区**：
   - 预计新增：`githubWorkflowSource.ts`、`workflowState.ts`、`githubWorkflowSource.test.ts`、`workflowState.test.ts`；预计修改：无或仅导出类型。
   - 本片禁区：不接真实 Hub/Web；不改 `client.ts` 启动流程（放 S4）；不在测试中访问真实 GitHub；不把下载内容写入目标项目。
6. **验收断言与测试接缝**：
   - 观察接缝：模块函数输出、缓存目录、`active.json`、错误码。
   - **前提** 假 `fetchImpl` 返回 `commits/main`、`git/trees` 与 27 个 raw 文件，**操作** 调用 `fetchGithubWorkflowSnapshot`，**预期** 返回快照；`WorkflowBundleMount.prepare` 生成 `cf-...` 目录；`validateAndLoadWorkflowBundle` 通过；技能仍为 10 项。
   - **前提** 假返回 403/429/404/超时/缺 `wf-plan/SKILL.md`/树 truncated/符号链接/子模块/`../` 路径/6MB 包，**操作** 同上，**预期** 分别抛出稳定错误码与中文原因，且不生成缓存目录。
   - **前提** `active.json` 写入后读取，**操作** 读回；再写入损坏 JSON，**预期** 读回失败并回退 null/builtin，不抛未捕获异常。
   - **前提** 上游含未知 `.agents/skills/new-skill/SKILL.md`，**操作** 拉取并 prepare，**预期** 文件被复制为资源，但 `skills` 元数据仍为 10 项。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run packages/worker/tests/githubWorkflowSource.test.ts packages/worker/tests/workflowState.test.ts` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/worker && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S2 M1：共享契约 + 迁移 + 检查更新接口（shared + Hub）

1. **交付结果（人话）**：设置页能通过接口拿到来源/版本/提交短号/上次检查/失败原因；点「检查更新」后接口调用 Worker 并落库，失败时旧版本不变、错误原因可查。
2. **范围与依赖**：`packages/shared` + `apps/server`｜新建数据结构：`workflow_bundle_state` 四列（迁移 0021）｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-1、§3.15-4、§3.15-8、§3.15-10、D-58、D-61、Q-15、黄金样例 19/21
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 6.1-B、6.2 DTO/HTTP、6.3、第 7 章
   - 代码参考：`apps/server/src/routes/codeWorkflows.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/ws/workerHub.ts`、`packages/shared/src/code.ts`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 共享契约 | `packages/shared/src/code.ts` → `WorkflowSourceKind` / `WorkflowBundleDto` | 四来源枚举与 DTO 新字段；旧字段保留 |
   | 表结构 | `apps/server/src/db/schema/code.ts` → `workflowBundleState` | 四列定义 |
   | 迁移 | `apps/server/drizzle/0021_workflow_bundle_github.sql` | `ADD COLUMN IF NOT EXISTS`，向前兼容 |
   | 路由 | `apps/server/src/routes/codeWorkflows.ts` → `toBundleDto` / `ensureWorkflowBundleRow` / `upsertWorkflowState` / `GET` / `POST check-github` | 权限、Worker RPC、落库、错误映射 |
   | 测试 | `apps/server/tests/codeWorkflowsGithub.test.ts` | 测试替身注入 WorkerHub，覆盖成功/失败/越权 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `WorkflowBundleDto` | `sourceKind` | `WorkflowSourceKind` | 四来源；旧响应缺省 `builtin` | 6.2 |
   | 同上 | `upstreamRef` | `string \| null` | `main@<7 位>` 或 null | 6.2 |
   | 同上 | `lastCheckedAt` | `string \| null` | ISO；无检查为 null | 6.2 |
   | 同上 | `lastError` | `string \| null` | 人话原因；成功清空 | 6.2 |
   | 路由 | `GET /api/v1/code/workflows` | `WorkflowBundleDto` | 主人；Worker 在线同步，离线回退 DB | 6.2 |
   | 路由 | `POST /api/v1/code/workflows/check-github` | `WorkflowBundleDto` | 主人；失败写 `last_checked_at/last_error` 后返回人话错误 | 6.2 |
   | DB | `source_kind` | `varchar(16)` | 默认 `builtin`；四枚举 | 6.1-B |
   | DB | `upstream_ref` | `varchar(128)` | 可空 | 6.1-B |
   | DB | `last_checked_at` | `timestamptz` | 可空 | 6.1-B |
   | DB | `last_error` | `text` | 可空 | 6.1-B |

5. **改动边界与禁区**：
   - 预计修改：`packages/shared/src/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/codeWorkflows.ts`；新增迁移与测试。
   - 本片禁区：不改 Web；不改 Worker 实现（用测试替身）；不改现有本地刷新语义（S5 扩展）。
6. **验收断言与测试接缝**：
   - **前提** 主人登录、DB 空行、假 Worker 返回成功状态，**操作** `POST /check-github`，**预期** 200；DB `source_kind=github`、`upstream_ref=main@a5dd882`、`last_checked_at` 非空、`last_error` 为空。
   - **前提** 假 Worker 返回失败，**操作** 同上，**预期** 4xx/5xx 且人话原因；DB 旧版本/旧来源不变，`last_checked_at` 更新、`last_error` 非空。
   - **前提** 家人登录，**操作** 两个接口，**预期** 403；不泄露仓库地址/版本/错误详情。
   - **前提** 旧 DB 行没有新列值，**操作** `GET`，**预期** `sourceKind='builtin'`、其余 null，不报错。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/server/tests/codeWorkflowsGithub.test.ts` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/shared && npm run typecheck --workspace @nbot/server && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S3 M1：设置页检查更新卡片（Web）

1. **交付结果（人话）**：设置页工作流卡片显示四种来源、版本、提交短号、上次检查与失败原因；点「从 GitHub 检查更新」能成功刷新或保留旧版本并提示原因；390px 不溢出。
2. **范围与依赖**：`apps/web`｜新建数据结构：无｜前置依赖：S2。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-1、§3.15-6、§3.15-8、D-58、D-62、黄金样例 19/21
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 第 3 章原型、6.2 HTTP、6.3、第 7 章
   - 交互原型：`.docs/NBot/原型/2026-12-11-工作流GitHub同步-原型.html`
   - 代码参考：`apps/web/src/components/NotifyChannelCard.tsx`、`apps/web/src/lib/api.ts`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | API 客户端 | `apps/web/src/lib/api.ts` → `checkCodeWorkflowsGithub` | POST 检查更新；返回 DTO |
   | 卡片 | `apps/web/src/components/NotifyChannelCard.tsx` | 状态展示、按钮、忙碌/禁用、成功/错误提示；保留本地兜底 |
   | 测试 | `apps/web/tests/codeWorkflowGithub.test.tsx` | Mock API，覆盖四态与 390px |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | 卡片状态 | `workflowBusy` | `boolean` | 检查/刷新期间禁用全部工作流操作 | 3 |
   | 卡片状态 | `wfNotice` | `string \| null` | 成功提示；新版本/SHA/时间 | 3 |
   | 卡片状态 | `wfError` | `string \| null` | 失败原因；保留旧版本 | 3 |
   | 来源标签 | `sourceKind` | `github \| cache \| builtin \| local` | 中文标签；未知/缺省 builtin | 6.2 |
   | 展示 | `upstreamRef` | `string \| null` | 仅 github/cache 显示 `main@<sha>` | 6.2 |
5. **改动边界与禁区**：
   - 预计修改：`apps/web/src/lib/api.ts`、`apps/web/src/components/NotifyChannelCard.tsx`；新增测试。
   - 本片禁区：不改后端/Worker；不改原生 `<select>` 或其他设置卡片；不把原型 HTML 拷进生产源码。
6. **验收断言与测试接缝**：
   - **前提** Mock `GET` 返回 GitHub 来源，**操作** 渲染卡片，**预期** 显示「GitHub」、版本、`main@a5dd882`、上次检查时间。
   - **前提** Mock `POST /check-github` 成功返回新版本，**操作** 点按钮，**预期** 成功提示；版本/SHA/时间更新；按钮恢复。
   - **前提** Mock 返回 400 人话错误，**操作** 点按钮，**预期** 红色原因提示；旧版本/来源不变；本地兜底仍可用。
   - **前提** 390px 视口，**操作** 渲染四态，**预期** 无横向溢出；按钮可点；家人卡片不渲染。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/web/tests/codeWorkflowGithub.test.tsx` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S4 M2：Worker 检查/回滚 + 启动加载（Worker）

1. **交付结果（人话）**：Worker 的 `workflow.check_github` 能把 GitHub 受管文件拉取、校验并切到本机缓存；启动时能按 `active.json` 加载上次 GitHub 缓存或本地源目录；回滚到内置后重启仍用内置；再次检查成功可切回 GitHub；缓存保留。
2. **范围与依赖**：`packages/worker`｜新建数据结构：无（复用 S1 的 `active.json`）｜前置依赖：S1。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-5～§3.15-7、D-59、Q-14、黄金样例 20
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 6.1-A、6.2 Worker RPC、6.3、第 7 章
   - 代码参考：`packages/worker/src/client.ts`、`packages/worker/src/runtime/workflowState.ts`、`packages/worker/src/runtime/workflowBundle.ts`、`packages/worker/src/runtime/githubWorkflowSource.ts`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 启动加载 | `packages/worker/src/client.ts` 构造函数 | 读 `active.json`；加载 github/cache/local/builtin；失败回退内置 |
   | 检查 RPC | `client.ts` → `workflow.check_github` | 单飞拉取、临时目录、prepare 缓存、二次校验、切换、写 `active.json`；失败只写 lastError |
   | 状态 RPC | `client.ts` → `workflow.state` | 返回当前 state + skills；不联网 |
   | 回滚 RPC | `client.ts` → `workflow.use_builtin` | 加载内置、切换、写 `active.json`；缓存保留 |
   | 本地刷新扩展 | `client.ts` → `workflow.refresh` | 成功后写 `sourceKind=local` |
   | 测试 | `packages/worker/tests/clientWorkflowState.test.ts` | 检查/启动/回滚/重启/缓存损坏/单飞 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | RPC `workflow.check_github` | `state` / `skills` | `WorkflowActiveState` + 10 项技能 | 成功 `sourceKind=github`；失败保留旧 bundle 并抛人话错误 | 6.2 |
   | RPC `workflow.state` | `state` | `WorkflowActiveState` | 当前内存状态 | 6.2 |
   | RPC `workflow.use_builtin` | `state` | `WorkflowActiveState` | `sourceKind=builtin`；写盘 | 6.2 |
   | RPC `workflow.refresh` | `state` | `WorkflowActiveState` | `sourceKind=local`；保留旧字段 | 6.2 |
5. **改动边界与禁区**：
   - 预计修改：`packages/worker/src/client.ts`、`packages/worker/src/runtime/workflowState.ts`；新增测试。
   - 本片禁区：不改 Hub/Web；不删除旧缓存；不在启动时联网；不改现有 `workflow.refresh` 的文件校验语义。
6. **验收断言与测试接缝**：
   - **前提** `active.json` 指向有效 github 缓存，**操作** 启动 Worker，**预期** `getBundle()` 为缓存内容；`workflow.state` 返回 `sourceKind=cache` 或 `github`（按加载语义）。
   - **前提** `active.json` 指向损坏/不存在缓存，**操作** 启动，**预期** 回退内置，`lastError` 有明确原因，不抛未捕获异常。
   - **前提** 当前 github，**操作** `workflow.use_builtin`，**预期** 立即内置；再次构造 Worker（重启），**预期** 仍内置；缓存目录仍存在。
   - **前提** 回滚后，**操作** `workflow.check_github` 成功，**预期** 切回 github；`sourceKind=github`，SHA 正确。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run packages/worker/tests/clientWorkflowState.test.ts packages/worker/tests/workflowState.test.ts` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/worker && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S5 M2：回滚接口 + GET 同步 + 错误落库（Hub）

1. **交付结果（人话）**：设置页能点「回滚到内置」；Worker 重启后打开设置页，来源会同步成真实状态；失败的检查会留下检查时间与原因，旧版本不变；本地源目录刷新标记为 `local`。
2. **范围与依赖**：`apps/server`｜新建数据结构：无（复用 S2 的四列）｜前置依赖：S2、S4。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-7～§3.15-9、D-59、D-62、黄金样例 20/22
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 6.2 HTTP、6.3、第 7 章
   - 代码参考：`apps/server/src/routes/codeWorkflows.ts`、`apps/server/src/ws/workerHub.ts`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | 回滚路由 | `codeWorkflows.ts` → `POST /use-builtin` | 调 Worker、upsert DB、返回 DTO |
   | GET 同步 | `codeWorkflows.ts` → `GET /workflows` | Worker 在线时 `workflow.state`（2s）同步；离线回退 DB |
   | 本地刷新 | `codeWorkflows.ts` → `POST /refresh` | 保留旧逻辑；写 `source_kind=local`、`upstream_ref=NULL`、`last_checked_at` |
   | 测试 | `apps/server/tests/codeWorkflowsGithub.test.ts` | 回滚、GET 同步、失败落库、本地刷新 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | `POST /use-builtin` | 出参 | `WorkflowBundleDto` | `sourceKind=builtin`、`upstreamRef=null`、`lastError=null` | 6.2 |
   | `GET /workflows` | 同步 | `workflow.state` | 2 秒超时；失败回退 DB | 6.2 |
   | `POST /refresh` | `sourceKind` | `local` | 旧字段保持；`last_checked_at` 更新 | 6.2 |
5. **改动边界与禁区**：
   - 预计修改：`apps/server/src/routes/codeWorkflows.ts`；扩展 S2 测试。
   - 本片禁区：不改 Worker 内部（S4 已提供 RPC）；不改 Web；不删除缓存；不改零污染接入。
6. **验收断言与测试接缝**：
   - **前提** 假 Worker 返回内置状态，**操作** `POST /use-builtin`，**预期** 200；DB `source_kind=builtin`、`upstream_ref=NULL`、`last_error=NULL`。
   - **前提** Worker 在线且状态为 github，**操作** `GET /workflows`，**预期** 返回真实来源；DB 同步更新。
   - **前提** Worker 离线，**操作** `GET`，**预期** 返回 DB 上次状态，不报 500。
   - **前提** 本地源目录刷新成功，**操作** `POST /refresh`，**预期** `source_kind=local`、`upstream_ref=NULL`、`last_checked_at` 更新。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/server/tests/codeWorkflowsGithub.test.ts` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/server && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S6 M2：回滚按钮 + 四态展示 + 无权（Web）

1. **交付结果（人话）**：设置页可回滚；GitHub/本机缓存/随仓内置/本地源目录四种来源显示正确；空态、报错、家人 403 与原型一致；390px 不溢出。
2. **范围与依赖**：`apps/web`｜新建数据结构：无｜前置依赖：S3、S5。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15-1、§3.15-7～§3.15-9、D-59、D-62、黄金样例 20/22
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 第 3 章原型、6.2 HTTP、6.3、第 7 章
   - 交互原型：`.docs/NBot/原型/2026-12-11-工作流GitHub同步-原型.html`
4. **关键模块与输入输出契约**：

   | 角色 | 相对路径与模块/类/组件名 | 核心职责与协作对象 |
   | --- | --- | --- |
   | API 客户端 | `apps/web/src/lib/api.ts` → `useBuiltinCodeWorkflows` | POST 回滚；返回 DTO |
   | 卡片 | `NotifyChannelCard.tsx` | 回滚按钮、四来源标签、空态/错误/无权、390px |
   | 测试 | `apps/web/tests/codeWorkflowGithub.test.tsx` | 扩展四态与回滚 |

   | 对象/契约名 | 字段或状态名 | 类型 | 校验 / 约束 / 边界说明 | 对应 `02` 节号 |
   | --- | --- | --- | --- | --- |
   | 来源标签 | `sourceKind` | 四枚举 | 中文标签与圆点颜色 | 6.2 |
   | 回滚按钮 | `disabled` | `boolean` | `builtin` 或忙碌时禁用 | 3 |
   | 空态 | `lastCheckedAt` | `null` | 显示「尚未检查」 | 3 |
   | 错误态 | `lastError` | `string \| null` | 红色原因 + 保留版本 | 3 |
5. **改动边界与禁区**：
   - 预计修改：`apps/web/src/lib/api.ts`、`apps/web/src/components/NotifyChannelCard.tsx`；扩展测试。
   - 本片禁区：不改后端/Worker；不改其他设置卡片；不引入新视觉风格（沿用原型与主题变量）。
6. **验收断言与测试接缝**：
   - **前提** Mock `GET` 返回 `builtin`，**操作** 渲染，**预期** 来源「随仓内置」、SHA 为「—」、回滚禁用。
   - **前提** 当前 `github`，**操作** 点「回滚到内置」并 Mock 成功，**预期** 来源/版本更新；成功提示；回滚禁用。
   - **前提** Mock `lastError` 非空，**操作** 渲染，**预期** 红色原因与「已保留当前版本」；本地兜底仍可用。
   - **前提** 家人账号，**操作** 渲染，**预期** 工作流卡片不渲染；直接请求 403 的提示由接口测试覆盖。
   - **前提** 390px，**操作** 四态，**预期** 无横向溢出。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npx vitest run apps/web/tests/codeWorkflowGithub.test.tsx` → 全部通过。
   - `[自动]` `[已核实]` `npm run typecheck --workspace @nbot/web && npm run lint` → 退出码 0。
   - 收尾：贴新鲜输出、补中文注释、即时回写 2.1 账本。

### S7 M3：全量回归 + 真机验收 + 文档回写（全仓/文档）

1. **交付结果（人话）**：整套功能在真实 GitHub、断网/404、重启 Worker、回滚重启四种场景下都符合预期；全量测试与构建通过；清单与本批交付文档回写完成。
2. **范围与依赖**：全仓 + `.docs/`｜新建数据结构：无｜前置依赖：S1–S6。
3. **必读上下文清单**：
   - 需求说明：`.docs/NBot/01-NBot-需求说明.md` → §3.15、黄金样例 19～22
   - 方案设计：`.docs/NBot/02-NBot-工作流GitHub同步-方案设计.md` → 第 7 章
   - 交互原型：`.docs/NBot/原型/2026-12-11-工作流GitHub同步-原型.html`
4. **关键模块与输入输出契约**：
   - 无新增业务模块；本片只做回归、真机证据与文档。
   - 文档：`.docs/NBot/参考材料/后续优化清单.md` 回写 P1-2 状态；`.docs/NBot/04-NBot-工作流GitHub同步-交付说明.md`（若阶段 6 需要）。
5. **改动边界与禁区**：
   - 预计修改：文档与测试证据；必要时修补 S1–S6 缺陷。
   - 本片禁区：不新增功能；不扩大范围；不自动 push；不删除旧缓存（Q-14）。
6. **验收断言与测试接缝**：
   - **前提** 全量代码，**操作** `npm run typecheck && npm run lint && npm run build && npm test`，**预期** 全部通过（构建用 `TMP/TEMP=tmp/esbuild`）。
   - **前提** 真实主力电脑与网络，**操作** 设置页点「从 GitHub 检查更新」，**预期** 显示 `main@<sha>`、新版本、时间；再点一次显示「已是最新」。
   - **前提** 断网/模拟 404/上游缺核心文件，**操作** 检查更新，**预期** 旧版本不变，显示人话原因；本地源目录刷新仍可用。
   - **前提** 重启 Worker，**操作** 打开设置，**预期** 仍显示上次 GitHub 缓存；点回滚并重启，**预期** 仍内置；再次检查成功切回 GitHub。
   - **前提** 家人账号，**操作** 打开设置/直接请求，**预期** 卡片不渲染/403。
7. **验证命令与证据边界**：
   - `[自动]` `[已核实]` `npm run typecheck && npm run lint` → 退出码 0。
   - `[自动]` `[已核实]` `$env:TMP='tmp/esbuild'; $env:TEMP='tmp/esbuild'; npm run build` → 退出码 0；仅保留既有 chunk 警告。
   - `[自动]` `[已核实]` `npm test` → 全部通过；记录文件/用例数。
   - `[人工]` `[待核实]` 真实 GitHub、断网/404、重启、回滚四项真机点检 → 记录截图/结果。
   - 收尾：回写 2.1 账本、清单 P1-2 状态；输出交付摘要与人工点检清单。

---

## 5. 执行中变更与受阻登记

> **4 态严格枚举（防状态含糊）**：
> - `已拍板(覆盖契约)`：经用户明确确认，执行与审查期**优先覆盖第 4 节旧条款**
> - `待拍板(受阻)`：当前受阻项，须等待用户裁决后才能继续相关切片
> - `仅记录(不改契约)`：纯实现备忘或过程日志，**不得改变任何需求或契约边界**
> - `已废止`：已被后续新决议替代的旧记录

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态（4 态选一） |
| --- | --- | --- | --- | --- |
| 2026-12-11 | S1–S4 | M1 独立审查发现 Worker 未实现 `workflow.check_github`；已在 S4 按 02 6.2 补齐并接入启动/回滚，M1 端到端链路接通；同时修复超时/大小、`sourceKind`、并发覆盖与错误脱敏问题 | 与 02 6.2 一致，不需回写 01/02 | 仅记录(不改契约) |
