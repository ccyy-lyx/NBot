# NBot 一期半成品补齐实现切片计划

> **工作区根** `.`（批次 2 的独立开发副本）
>
> **已确认执行模式** `已拍板（全自动模式锁定 auto 执行）`。每片自测通过并核对脱敏（确保文件和日志没有泄露敏感信息）后本地存档，Git 存档策略为 `slice-auto`。

## 人话总览

三项功能分 **10 个切片（可单独验证的小步）**。每项先验服务端和本机程序能给出什么结果，再接上你实际点到的界面。每项做完，都可以单独演示有内容、没有内容和出错三种情况。

### M1 · B1-3 聊天 PDF

主人和家人在自己参加的聊天里选 PDF（固定版式文档），读得出文字就能直接问。发送前看得到文件和群聊范围提示。选到扫描件、读失败或误引用别人的附件时，会收到对应提示，原来打好的问题可以继续编辑。

| 切片 | 做完能看到或点到什么 |
| --- | --- |
| S1 · 选文件并读取 | 用测试入口提交文件，可看到读取结果，扫描件会提示转图片，取消后可以换文件。 |
| S2 · 带文件发消息 | 用测试入口在单聊问集合时间，在群里点名问晚饭时间。同群另一人或从另一个群引用草稿会被拒绝。 |
| S3 · 聊天界面联调 | 在输入区选文件、看上传和读取进度、发问并查看消息卡。没有文件时可照常聊天，失败时可移除附件再继续。 |

### M2 · B3-3「需要你」收件箱

主人在手机、电脑和网页打开同一份清单。读过的审批仍可处理，处理完才移出。短时间里同一会话的同类异常可以展开看，也能从「已忽略」找回。家人没有入口，直接访问也会被拒绝。

| 切片 | 做完能看到或点到什么 |
| --- | --- |
| S4 · 待审批和待回答 | 用测试入口看到同一审批只记一次，换个设备能读到相同状态，处理后会移出。 |
| S5 · 最近动态和恢复结清 | 用测试入口展开两次异常，忽略其中一条。会话确实恢复后，清掉该会话的旧异常。 |
| S6 · 铃铛与收件箱联调 | 点铃铛、打开会话、展开、忽略或撤销。没有事项时显示空清单，取数失败时有提示和重试入口。 |

### M3 · B3-8 Code 规则透视与「本次不注入」

主人在 Code（编程工作台）的「本次加载」查看本轮会用到的项目规则。可以选择这条任务或本会话少带哪些 NBot 附加项，并核对实际发出的结果。外部助手自行读取的规则会单独提示。首次打开可手动扫描，运行助手的电脑离线时仍能看到有权限查看的上次结果和时间。

| 切片 | 做完能看到或点到什么 |
| --- | --- |
| S7 · 扫描当前工作目录 | 用测试入口查看重复、覆盖和可能冲突，刷新失败时仍看到旧时间，首次则显示暂无记录。 |
| S8 · 保存这条任务的选择 | 用测试入口保存会话选择并提交排队任务，查看冻结的本次选择。旧设备或不符合条件的任务会被拦住。 |
| S9 · 核对实际送达 | 用测试入口发两条任务，核对实际发给助手的内容和回执，看到一次性排除只影响第一条。 |
| S10 · 本次加载界面联调 | 打开弹层看规则和时间，选一次或会话排除，查看待发、已送达或被拦住的结果。外部自行读取的项目只有说明。 |

阶段 4 以三组功能各自的完整演示和测试结果交接。阶段 3 的计划依据是需求的范围、已拍板决策、真实验收样例，以及方案的界面、接口、数据库变更和测试约定。三组的操作入口和三态示例可直接在原型（用假数据演示的界面样板）里查看。[01 需求说明 §2、§4、§6](01-NBot-一期半成品补齐-需求说明.md) · [02 方案设计 §3、§5～7](02-NBot-一期半成品补齐-方案设计.md) · [三态原型](原型/2026-12-14-一期半成品补齐-原型.html)

## 1. 环境实查与执行期禁区（非技术人员可跳过）

### 1.1 仓库与验证命令

| 项目 | 实查结果 |
| --- | --- |
| 分支与起点 | 当前和目标均为 `feat/phase1-auto-batch`，规划起点 `c12b448aa7b755bafc1ad6b21a3aa003a2925a5f`。基线记载的是此前另一条功能分支。`02` §5.1 的 `fc5086e` 到当前起点只有方案和原型两个文档变更。 |
| 目录与配置 | 单仓。`apps/server`、`apps/web`、`packages/shared`、`packages/worker` 由根 `package.json` 管理，`vitest.config.ts` 定义 `node-suites` 和 `web-suites`。桌面和安卓共用 Web 界面。`apps/server/drizzle` 最高为 `0049_code_dispatch_state_machine.sql`。 |
| 本机版本差异 | 默认 PATH（命令查找顺序）先找到 Node 22.23.4，另已实查 Node 24.18.0 可用。npm 当前为 11.16.0。阶段 4 按基线用 Node 24 启动，开工时用 `node --version`、`npm --version` 检查实际选中版本。版本和分支实查差异列入 §5 备查。 |
| 外部验证环境 | 当前命令查找顺序中未见 `psql` 或 `docker`。PostgreSQL 16、ARM64（云端使用的处理器架构）和桌面、安卓实机结果列为待核实，阶段 4/5 在获准的隔离环境取证。 |

表内命令均从工作区根 `.` 执行，除非另行标注。已有命令的历史核实与本轮业务验收分别记账。

| 用途 | 命令与核实状态 | 通过标准 |
| --- | --- | --- |
| 本轮基线抽检 | `[已核实] [自动]` `npm test -- --project node-suites apps/server/tests/codeDispatchMigration.test.ts` | 规划时 1 个文件、5 个用例通过，退出码 0。 |
| 阶段 4 通用检查 | `[已核实，见基线 §2] [自动]` `npm run typecheck`、`npm run lint`、`npm test`、`npm run build` | 每片跑类型检查和 §4 指定测试，模块末片补 lint，批次收尾实跑四条并记录退出码 0。 |
| 真实 PostgreSQL 16 复验 | `[待核实] [自动·需授权]` 在隔离回环 PostgreSQL 16 集群配置现有测试入口 `NBOT_DISPATCH_TEST_POSTGRES_URL` 后执行 `npm test -- --project node-suites apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/chatPdf.integration.test.ts apps/server/tests/codeAttention.integration.test.ts apps/server/tests/codeContextScan.integration.test.ts apps/server/tests/codeContextDelivery.integration.test.ts`。隔离空库另可配置 `DATABASE_URL` 执行 `npm run db:migrate`。 | 复用 `apps/server/tests/dispatchDatabase.ts` 的隔离库建库与清理。确认驱动为 PostgreSQL 16，空库和 `0049` 升级都过，关键事务断言同样通过。 |
| 三端操作确认 | `[待核实] [人工]` `npm run dev`，桌面联测另用 `npm run dev:desktop` | 发起 §2.3 的操作，记录浏览器、Tauri 桌面端和安卓设备的观察结果。 |

完整基线见项目及通用规则。[项目基线 §2～5](../../.agents/rules/项目基线.md) · [通用工程与表达底线 §4](../../.agents/rules/通用工程与表达底线.md)

### 1.2 本次执行边界

- 本工作区仅做本地切片提交，禁止推送、合并 `main`、部署或接触主工作区。规划阶段只编写本文件。阶段 4 修改范围见各片文件清单，计数含本账本和测试文件。超出边界仍须维持每片最多 20 个文件，按 §5 记录调整。
- Chat 保留会话与个人记忆隔离。Code 保留原审批、授权目录和归档门禁。规则检查只读。数据落库、响应与广播走同一受控字段白名单，模型或外部助手替身只捕获测试输入，真实 PDF 正文、实际派发文本和原始规则正文均不得进常规日志。
- `01` §5 的 Q-01～Q-03 继承已获批范围。阶段 4/5 对账时以 §2.1 的初始状态继续执行。遇到需求冲突、技术方案失效或同一问题连续三轮修复未果，把当前片置为 `受阻`，在 §5 记录实证。

## 2. 垂直切片依赖、6 态进度账本与断点续跑

### 2.1 进度账本

六个状态为 `待开发`、`进行中`、`自测通过`、`待人工测试`、`已验收`、`受阻`。本批按派工要求将模板的初始态 `待开工` 记为 `待开发`，阶段 4 定位首个待开始切片时按同一状态处理。单片过定向检查后记 `自测通过`。整批过内部审查和全量验证后进入 `待人工测试`。人工明确验收且当前批次审查无阻断后才能写 `已验收`。

依赖按表从上到下，形成 DAG（每步只依赖排在它前面的步骤）。S3、S6、S10 的前置片都须经过研发主管的后端契约验收，记录真实接口、写入和权限证据后再交前端联调。按此顺序，迁移也按号进入本地分支。

| 编号 | 功能模块 | 仓库内负责端 | 前置 | 对应可演示结果 | 文件数 | 状态 | 验收证据 |
| --- | --- | --- | --- | --- | ---: | --- | --- |
| S1 | M1 聊天 PDF | 共享、服务端 | 无 | 上传、读取、扫描件或失败反馈，M1-C 的草稿读取门禁 | 19 | 自测通过 | Node 24.18.0、npm 11.16.0。`npm run typecheck` 退出 0。§4 S1 三文件定向测试 PGlite 19 过、1 跳过，回环 PostgreSQL 16.13 20 过，两次退出 0。两种驱动均覆盖空库、0049 升级与草稿写读，PostgreSQL 另实跑 `pg_dump` 核对临时表仅保留结构。 |
| S2 | M1 聊天 PDF | 共享、服务端 | S1 | 单聊问答、群聊点名、拒绝越权发送，M1-A/B/C | 7 | 自测通过 | Node 24.18.0、npm 11.16.0。`npm run typecheck`、`npm run lint`、`git diff --check` 均退出 0。§4 S2 四文件定向测试 23 过（PDF 发送 9、草稿 11、群聊 2、单聊与语音 1），退出 0。回环 PostgreSQL 16.13 复跑 S2 四文件及备份、链接回归，共 6 文件 32 过，退出 0。真实权限、落库、双端广播和替身模型输入均已核对。 |
| S3 | M1 聊天 PDF | 界面、模块回归 | S2 | 在输入区完成选文件至消息卡的全过程，M1-A/B/C | 10 | 自测通过 | 2026-12-14，Node 24.18.0、npm 11.16.0。`npm run typecheck`、`npm run lint`、`git diff --check` 均退出 0。§4 S3 六文件命令在隔离 PostgreSQL 16.13 下退出 0，共 39 过、0 跳过（后端 29、前端 10），含原生 `pg_dump`、真实落库和 WebSocket 成员隔离。前端覆盖 M1-A/B/C、快流终态、空态、扫描件转图片、重试、图文共存和换会话。Edge 实测 390/1280 像素的文件选择、明暗主题与三态，使用替身接口和虚构文件。 |
| S4 | M2 需要你 | 共享、服务端 | S3 | 待办去重、已读与处理、主人门禁，M2-A/C | 12 | 自测通过 | Node 24.18.0。`npm run typecheck`、`git diff --check` 退出 0。§4 S4 三文件定向测试在 PGlite 和回环 PostgreSQL 16.13 各 6 过，两次退出 0。覆盖空库、0050 升级、三端实时同步、审批并发、提问结清、重启与家人拒绝。 |
| S5 | M2 需要你 | 服务端 | S4 | 异常展开、忽略与恢复结清，M2-B | 13 | 自测通过 | Node 24.18.0。`npm run typecheck`、`npm run lint`、`git diff --check` 和只读预检均退出 0。§4 S5 四文件在回环 PostgreSQL 16.13 全部 49 过，退出 0。PGlite 合跑 S4 与 S5 共六文件 50 过、2 跳过（两条 PostgreSQL 专属并发检查已在 PostgreSQL 跑过），退出 0。覆盖分组、恢复成功/失败、归档、撤权、七天边界、历史接续和迟到帧。 |
| S6 | M2 需要你 | 界面、模块回归 | S5 | 铃铛、三端同步、若无待办可看到空清单，M2-A/B/C | 12 | 自测通过 | 2026-12-15，Node 24.18.0、npm 11.16.0。回环 PostgreSQL 16.13 上用 `npm test --` 合跑 §4 S6 四文件和 §5 新增两份迁移回归，共 41 过、0 跳过，退出 0。其中收件箱定向 25 过、PDF 草稿 11 过、派发迁移 5 过。`npm run typecheck`、`npm run lint`、`npm run build`、`git diff --check` 和只读预检均退出 0。修复前全仓 `npm test` 为 1022 过、3 跳过、2 失败，失败的 0049、0048 升级用例均在本轮定向复验通过。M2-A/B/C 验证三条主人连接在确认后五秒内各自重取一致状态、家人零收件箱帧，并覆盖旧版本响应、游标失效和直开拒绝。无头 Edge 使用替身响应，验证 390px 和 1280px 明暗主题的正常、空清单、失败及重试。 |
| S7 | M3 本次加载 | 共享、服务端、Worker | S6 | 看规则关系和上次结果，M3-A 与 M3-C 的读、扫门禁 | 13 | 自测通过 | Node 24.18.0、npm 11.16.0。§4 S7 三文件定向测试在 PGlite 和回环 PostgreSQL 16.13 各 7 过、退出 0。`npm run typecheck` 与 `git diff --check` 退出 0。覆盖空库、0051 升级、实际 Worker 授权只读、三类关系与时间、跨端与重启、迟到代际、范围切换、撤权和 Windows junction。 |
| S8 | M3 本次加载 | 共享、服务端 | S7 | 保存偏好、冻结任务选择，拒绝无效选项，M3-B/C | 11 | 自测通过 | Node 24.18.0、npm 11.16.0。PGlite 与回环 PostgreSQL 16.13 定向各 16 过、退出 0（冻结集成 5、自动派发 1、派发状态 10）。最终 PostgreSQL 合跑 S7/S8 共 23 过、退出 0。`npm run typecheck`、`npm run lint`、`git diff --check` 退出 0。实际请求与数据库覆盖偏好并发、换范围、重试、取消重提、老队列、家人零写入和父子会话双门禁。 |
| S9 | M3 本次加载 | 服务端、Worker | S8 | 发出任务并核对排除回执，M3-B/C | 18 | 自测通过 | 2026-12-15，Node 24.18.0、npm 11.16.0。`npm test -- --project node-suites apps/server/tests/codeContextDelivery.integration.test.ts packages/worker/tests/clientContextDelivery.test.ts packages/worker/tests/clientDispatchState.test.ts packages/worker/tests/workflowBundleMount.test.ts packages/worker/tests/workflowPreview.test.ts` 5 文件 28 过、0 跳过、退出 0；`npm run typecheck`、`npm run lint`、`git diff --check` 退出 0。真实 Hub/Worker 与原生/旧适配器替身核对最终输入字节：首条无技能与路径提示、后条恢复技能仍排路径、其他会话不受影响；直接/队列/回退/租约回补/恢复补派/自动生成均按冻结快照送达，`readEvidence` 仅记真实注入的内置项；交接摘要、不透明续接、非 NBot 模式、非法快照与旧 Worker 均在接触助手前阻断。送达回执真实落库并推送主人，`unknown` 可补证为 `delivered` 且不可回退；错代际、错节点/收据、假回执被拒，重复收据幂等。`CLAUDE.md` 原生读取与 NBot 路径提示独立，家人零读取零实时帧。 |
| S10 | M3 本次加载 | 界面、模块回归 | S9 | 看扫描结果、设置排除、核对真实送达，M3-A/B/C | 12 | 自测通过 | Node 24.18.0、PostgreSQL 16.13。修复后 S10 定向 7 文件 34 项及全仓 180 文件 1054 项通过、均退出 0；类型检查、lint、构建、`git diff --check` 退出 0。Edge 390px/1280px 明暗三态 12 组和失权 2 项通过。M1～M3 的 S1～S10 自测就绪，待阶段 5 双轴独立审查及人工验收。 [最新提测](审查/最新提测.md) |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | M3 / S10 本次加载、排除选择与实际送达 |
| 当前验收状态 | 阶段 5 首轮回修已完成自测：Node 24 单进程全仓 181 文件、1112 项通过，PostgreSQL 16.13 真库关键路径通过；待研发主管冻结并发起模式 C 复审及人工验收。 |
| 当前关联审查报告状态 | `d2e4659` 双轴审查不通过；本轮回修落点见最新提测，模式 C 复审尚未执行。 |
| 本轮改动摘要与人工前置项 | 主动标读、阻断队列取消及空排除对接已补回归；后端 `f9bddf1` 修复此前全仓暴露的问题。并行全仓曾有记忆通知等待断言失败，单文件和单进程全仓复跑通过，详见提测。 |
| 已启用外部降级占位 / 遗留说明 | 收件箱的 0050 升级用例已允许合法 0052，真实迁移记录和旧数据断言均通过。R8 父子队列冲突处理见 §5。Tauri、安卓实机与 ARM64 PDF 提取核验待后续实机点检。回退先暂停派发并对账，保留迁移表与列。 [02 §6.5](02-NBot-一期半成品补齐-方案设计.md#65-使用和回滚) |
| 下一轮续跑入口 | 研发主管冻结当前提交范围，发起模式 C 双轴复审并安排人工点检。 |
| 更新日期 | 2026-12-15 |

### 2.3 模块独立演示和末片回归

| 模块与末片 | 正常 | 无数据 | 报错或无权 |
| --- | --- | --- | --- |
| M1 · S3 | 家人单聊问 PDF，主人家庭群点名发 PDF，两位成员看到同一附件卡。 | 未选文件仍能发文字。扫描件显示未提取到文字和换图片办法。 | 用另一个成员或群引用草稿，服务端拒绝，问题文字和其他附件仍可用。 |
| M2 · S6 | 主人用两台设备读、批、答，展开同类异常，从已忽略区撤销。 | 最后一条待办结清后显示空清单，数量按当前可见事项更新。 | 取数失败显示重试。家人尝试直接打开时无列表、计数或实时信号。 |
| M3 · S10 | 看规则关系和时间，排队和直接发送各一条，比较实际送达结果。 | 新会话显示尚无扫描记录。无可选项的模式显示当前没有 NBot 附加项。 | 本机离线时显示失败和上次成功结果。无权时隐藏结果。使用不支持排除的通道，任务保持阻断。 |

每个末片同时运行本模块真实落库集成及前端测试，具体组合命令见 §4。[01 需求说明 §6](01-NBot-一期半成品补齐-需求说明.md#6-黄金验收样例与验收场景贯穿六阶段) · [02 方案设计 §3、§7](02-NBot-一期半成品补齐-方案设计.md)

## 3. 需求与设计覆盖矩阵

### 3.1 九条黄金样例

| 样例与需求位置 | 后端验收片及集成测试文件 | 末片及前端测试文件 |
| --- | --- | --- |
| M1-A · `01` §6.1.1 单聊问集合时间 | S2 · `apps/server/tests/chatPdf.integration.test.ts` | S3 · `apps/web/tests/chatPdf.test.tsx` |
| M1-B · `01` §6.1.2 家庭群点名 | S2 · `apps/server/tests/chatPdf.integration.test.ts` | S3 · `apps/web/tests/chatPdf.test.tsx` |
| M1-C · `01` §6.1.3 越权引用 | S1 验读取、S2 验提交 · `apps/server/tests/chatPdfDrafts.integration.test.ts`、`apps/server/tests/chatPdf.integration.test.ts` | S3 · `apps/web/tests/chatPdf.test.tsx` |
| M2-A · `01` §6.2.1 换端审批和提问 | S4 · `apps/server/tests/codeAttention.integration.test.ts` | S6 · `apps/web/tests/codeAttentionInbox.test.tsx`、`apps/web/tests/codeAttentionApp.test.tsx` |
| M2-B · `01` §6.2.2 异常聚合与结清 | S5 · `apps/server/tests/codeAttention.integration.test.ts` | S6 · `apps/web/tests/codeAttentionInbox.test.tsx`、`apps/web/tests/codeAttentionApp.test.tsx` |
| M2-C · `01` §6.2.3 家人探查 | S4 验列表、计数、写入和实时信号，S5 补分组 · `apps/server/tests/codeAttention.integration.test.ts` | S6 · `apps/web/tests/codeAttentionApp.test.tsx` |
| M3-A · `01` §6.3.1 冲突与缓存 | S7 · `apps/server/tests/codeContextScan.integration.test.ts` | S10 · `apps/web/tests/codeSessionContext.test.tsx` |
| M3-B · `01` §6.3.2 一次和会话级排除 | S8 验保存、S9 验送达 · `apps/server/tests/codeContextDelivery.integration.test.ts` | S10 · `apps/web/tests/codeSessionContextApp.test.tsx` |
| M3-C · `01` §6.3.3 外部规则不可拦截 | S7 验展示、读与扫，S8/S9 验排除、发送与回执 · `apps/server/tests/codeContextScan.integration.test.ts`、`apps/server/tests/codeContextDelivery.integration.test.ts` | S10 · `apps/web/tests/codeSessionContext.test.tsx`、`apps/web/tests/codeSessionContextApp.test.tsx` |

### 3.2 功能、迁移及契约索引

HTTP 路径统一带完整 `/api/v1` 前缀。同一契约的完整字段、枚举和错误字典以 `02` §5.1～5.4 为准，§4 只列出各片必须检查的关键字段。

| 来源 | 数据、入口或界面 | 归属切片 |
| --- | --- | --- |
| `01` §2、§3.1、D-01～03。`02` §5.2、§6.1 | `0050_chat_pdf_drafts.sql`、`chat_pdf_drafts`、`chat_messages.pdf_send_draft_id`。`POST`、`GET`、`DELETE /api/v1/conversations/:cid/pdf-drafts/:draftId`、`ChatPdfDraftDto`、备份排除及回滚清理 | S1（绑定关联在 S2 使用） |
| `02` §5.2 | `POST`、`GET /api/v1/conversations/:cid/messages`，`/api/v1/conversations/:cid/stop`，`ChatPdfSendResult`、`ChatPdfCardDto`、`SendMessageReqSchema`，`chat.message`、`chat.delta`、`chat.done`、`chat.error`、`chat.stopped`、`group.collab.state` | S2，S3 消费消息与流 |
| `02` §3、§5.2 | 聊天附加文件、上传进度和结果、取消与重试、上传说明、群可见范围、消息卡和既有图片/链接入口 | S3 |
| `01` §2、§3.2、D-04～06。`02` §5.3、§6.2 | `0051_code_attention.sql`。`code_attention_meta`、`code_attention_events`、`code_attention_owner_state`、`code_sessions` 截止点。`GET /api/v1/code/attention`、`GET /api/v1/code/attention/counts`、`PATCH /api/v1/code/attention/events`、`PATCH /api/v1/code/attention/preferences`、`code.attention.changed`。原 `/api/v1/code/approvals/:id/decision` 与 `/api/v1/code/questions/:id/answer` 决定原事项结果。 | S4，S5 接上终态、保留期、回填和动态分组 |
| `02` §5.3、§6.2 | `GET /api/v1/code/attention/groups/:id`、`CodeAttentionGroupDto`、恢复事务、停止/断线、派发中断、归档/取消归档/删除、撤权 | S5 |
| `02` §3、§5.3 | 铃铛、待办和最近动态、主动标读、会话直达、忽略及撤销、免打扰、重连及前台同步 | S6 |
| `01` §2、§3.3、D-07～08。`02` §5.4、§6.3 | `0052_code_context_cache.sql`、`code_session_context_cache`。`GET /api/v1/code/sessions/:id/context`、`POST /api/v1/code/sessions/:id/context/scan`、`CodeSessionContext`、Worker 注册 `contextProtocol`、`code.context_scan`、`code.context.changed` 的 `scanned` | S7，S8/S9 补齐偏好与送达字段来源 |
| `01` §3.3、D-09。`02` §5.4、§6.3 | `PUT /api/v1/code/sessions/:id/context/exclusions`。`POST /api/v1/code/sessions/:id/messages`、`POST /api/v1/code/sessions/:id/send-queue`、`DELETE /api/v1/code/sessions/:id/send-queue/:itemId`。`ContextPrefs`、`ContextExclusionReq`、`ContextExclusionSnapshot`。`code_sessions` 偏好列与 `code_messages`、`code_send_queue` 选择和送达列。`code.context.changed` 的 `prefs` | S8，迁移随 S7 落地 |
| `02` §5.4、§6.3 | `GET /api/v1/code/sessions/:id/context/deliveries/:clientMsgId`、`ContextDeliveryDto`、`code.run_turn`、`code.context.delivery`、`code.context.changed` 的 `delivery`。`workflow.preview_injection`、`/api/v1/code/workflow/injection-preview` 的既有用途与执行路径边界 | S9 |
| `02` §3、§5.4 | 「本次加载」、扫描范围和时间、一次性和会话级选择、发送及排队、阻断及送达、外部规则提示 | S10 |
| `01` §3.4、§5。`02` §4、§6.4～6.5、§7 | 扫描件用图片入口，网页读取继续用公开链接，手机重新打开同步。三份迁移支持旧数据与新库，阶段 4/5 验证版本兼容和回滚步骤。 | S3、S6、S10。迁移分别为 S1、S4、S7 |

HTTP、客户端 WebSocket（实时连接）及 Worker RPC（服务端向本机程序发的请求）共用规则见 `02` §5.1。M1 草稿走上传进度和本人的 HTTP 状态查询，M1/M2 没有新增 Worker RPC。M3 的 RPC 复用 `rpc.request` / `rpc.response` 信封。[02 方案设计 §5.1～5.4](02-NBot-一期半成品补齐-方案设计.md#5-开发附录非技术人员可跳过)

## 4. 切片明细（非技术人员可跳过）

每片从仓库根读取列出的资料。文件清单按目录列出，每个文件只计一次，均另含当前计划的进度回写。可读现有实现和测试模板。所有定向命令从 `.` 执行，均为 `[待核实] [自动]`，退出码 0 且各片列出的断言实际执行才算通过。末片把真实库、权限、实时连接或实际助手输入的结果与前端测试分别记到 §2.1。涉及 Worker 归属时先启动 Worker 并等待注册，再创建项目和会话，测试的 `NBOT_HOME` 单独隔离。重启场景使用可重新打开的隔离测试库和必要的 Worker 本地状态。现有 DB 入口用 PGlite，PostgreSQL 16 复验见 §1.1。[02 方案设计 §7](02-NBot-一期半成品补齐-方案设计.md#7-测试观察点与验收矩阵)

### S1 · 聊天选文件并读取

- **结果、范围与依赖。** 无前置。真实上传后能查询自己的草稿或取消。随片落 `0050_chat_pdf_drafts.sql`、`chat_pdf_drafts` 和 `chat_messages.pdf_send_draft_id`。复用 Fastify multipart、既有加密和远程 PDF 读取入口。解析用有上限、可终止的独立线程。会话成员退出或归档、启动和定期清理、`pg_dump` 与逻辑备份排除、恢复前停任务及清理均在本片闭环。消息绑定由 S2 接入。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.1、D-01～03、§6.1.3～4 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.1～5.2、§6.1、§6.4、§7 · 参考 `apps/server/src/services/chatLinkReader.ts`、`apps/server/src/services/backupService.ts`。
- **文件边界（15）。** `apps/server/drizzle/0050_chat_pdf_drafts.sql` · `packages/shared/src/chat.ts` · `apps/server/src/` 下 `db/schema/chat.ts`、`app.ts`、`lib/errors.ts`、`routes/conversations.ts`、`routes/family.ts`、`services/chatPdfDrafts.ts`、`services/chatPdfReader.ts`、`services/chatPdfReaderThread.ts`、`services/chatLinkReader.ts`、`services/backupService.ts` · `apps/server/tests/` 下 `chatPdfDrafts.integration.test.ts`、`backupService.test.ts` · 本计划。读取器测试用运行时生成的虚构 PDF，原件无磁盘持久路径。

| 契约（`02` §5.2、§6.1） | 字段 | 类型与约束 |
| --- | --- | --- |
| `POST /api/v1/conversations/:cid/pdf-drafts/:draftId` | `file` | 唯一 multipart 文件，`draftId` 是客户端首次选择时生成的 UUID |
| `ChatPdfDraftDto` | `draftId` | `string`，同一上传用于查询和网络重放 |
| `ChatPdfDraftDto` | `displayName` | `string`，去路径后脱敏，最多 120 UTF-8 字节 |
| `ChatPdfDraftDto` | `sizeBytes` | `number` |
| `ChatPdfDraftDto` | `pageCount` | `number \| null` |
| `ChatPdfDraftDto` | `status` | `PdfReadStatus`，`uploading`、`reading`、`readable`、`no_text`、`unread` |
| `ChatPdfDraftDto` | `truncated` | `boolean` |
| `ChatPdfDraftDto` | `expiresAt` | `string`，UTC ISO 8601 |
| `ChatPdfDraftDto` | `failure` | `PdfFailure \| null`，沿用 §5.2 七项枚举 |
| 草稿表 | `state` | §6.1 另含 `cancelled`、`bound`，这两项不进入草稿 DTO |

- **验收。** `chatPdfDrafts.integration.test.ts` 用真实成员登录和落库验证上传、轮询、取消、到期和 M1-C 的读取子场景。乙同群、甲跨群及未知草稿统一 `403 PDF_ATTACHMENT_FORBIDDEN`，响应无文件名、状态或正文。验证 5,000,000/5,000,001 字节、50/51 页、16,000/16,001 UTF-8 字节和完整多字节字符，扫描件 `no_text`，加密、损坏、超时和中断分类，10 秒期限终止解析，取消/归档和解析返回的竞争不会复活草稿。空库和 `0049` 增量迁移、重启清理、两路备份和恢复清理均留验证证据。远程 PDF 地址与重定向边界保持现有回归。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/backupService.test.ts apps/server/tests/chatLinkReader.test.ts`

### S2 · 单聊和群聊带 PDF 发消息

- **结果、范围与依赖。** S1 后。现有发消息接口可把一个可读草稿原子绑定到一条消息，并仅给获准的本轮助手用。复用 `assertConversationMember`、`activeDmStreams`、`clientMsgId`、群编排和终止清理。会话、成员及草稿同事务保护。消费清密文，失败回滚，已发重放不再次调用模型。工具、记忆和其他增强路径按 `02` §5.2 限制。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.1、§6.1 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.1～5.2、§6.1、§7 · 参考 `apps/server/src/routes/conversations.ts`、`apps/server/src/services/groupOrchestrator.ts`、`apps/server/src/ws/clientHub.ts`。
- **文件边界（10）。** `packages/shared/src/chat.ts` · `apps/server/src/` 下 `routes/conversations.ts`、`services/chatPdfDrafts.ts`、`services/groupOrchestrator.ts`、`services/chatToolLoop.ts`、`ws/clientHub.ts` · `apps/server/tests/` 下 `chatPdf.integration.test.ts`、`groupOrchestrator.test.ts`、`chatDmAndVoice.test.ts` · 本计划。

| 契约（`02` §5.2） | 字段 | 类型与约束 |
| --- | --- | --- |
| `SendMessageReqSchema` | `pdfDraftId` | 可选 UUID，与 `images` 共存，允许只发 PDF |
| `ChatPdfSendResult` | `userMessage` | `ChatMessageDto` |
| `ChatPdfSendResult` | `deduplicated` | 可选 `true`，同发送者同草稿的幂等重放 |
| `ChatPdfSendResult` | `streamId` | 可选 `string` |
| `ChatPdfSendResult` | `collabRunId` | 可选 `string` |
| `ChatMessageDto` 的消息元数据 | `pdf` | 可选 `ChatPdfCardDto`，`chat.message` 信封不加新顶层字段 |
| `ChatPdfCardDto` | `kind` | `'pdf'` |
| `ChatPdfCardDto` | `source` | `'local_upload'` |
| `ChatPdfCardDto` | `displayName` | `string`，沿草稿展示名 |
| `ChatPdfCardDto` | `sizeBytes` | `number` |
| `ChatPdfCardDto` | `pageCount` | `number` |
| `ChatPdfCardDto` | `status` | `'readable'` |
| `ChatPdfCardDto` | `truncated` | `boolean` |

- **验收。** `chatPdf.integration.test.ts` 中 M1-A 用家人单聊发 3 页样例，实际接收的替身模型输入含东门与 08:40，文档内诱导字样被隔在低信任资料段，无工具派发、私聊访问或附件原文入历史。M1-B 用两个真实成员连接核查同一卡片，家庭群实际接收「晚饭 18:30」的只有合格点名助手，未点名及 `owner_only` 零调用，另覆盖既有 B/C 协作及取消。M1-C 分别由乙同群和甲跨群提交，统一 403、零消息、零调用，无信息泄露，甲回原群可发。真实库断言绑定上限、双击/重放、撤权、过期、事务失败和组协作失败，模型终态、无触发或停止会释放资料。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/chatPdf.integration.test.ts apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/groupOrchestrator.test.ts apps/server/tests/chatDmAndVoice.test.ts`

### S3 · 聊天 PDF 界面与模块回归

- **结果、范围与依赖。** S2 通过后端验收后接入聊天输入区、群聊告知和消息行。沿用文字、图片和群聊点名，失败留输入，成功卡片在历史和实时消息一致。新增界面测试并补齐真实链路模块回归。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §3.1、§6.1 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §3、§5.2、§6.4～6.5、§7 · `.docs/NBot/原型/2026-12-14-一期半成品补齐-原型.html` 的 M1 界面 · 参考 `apps/web/src/components/ComposerBar.tsx`、`apps/web/src/components/message/ChatMessageRow.tsx`。
- **文件边界（10）。** `apps/web/src/` 下 `App.tsx`、`lib/api.ts`、`hooks/useChatPdfDraft.ts`、`components/ComposerBar.tsx`、`components/ChatThread.tsx`、`components/message/ChatMessageRow.tsx` · `apps/web/tests/chatPdf.test.tsx` · `apps/server/tests/` 下 `chatPdf.integration.test.ts`、`chatPdfDrafts.integration.test.ts` · 本计划。

| 绑定契约（`02` §5.2） | 字段或状态 | 界面行为 |
| --- | --- | --- |
| 上传进度 | `uploading` | 用 XHR（能报告上传进度的浏览器请求）显示进度 |
| `ChatPdfDraftDto` | `status` | 查询显示 `reading`、`readable`、`no_text`、`unread`。只允许 `readable` 附件随消息发送 |
| `ChatPdfDraftDto` | `failure` | 固定中文提示。明确重试用新 UUID，普通状态查询复用同一 UUID |
| 消息元数据 | `meta.pdf` | 显示文件名、来源和状态。切换消息不延用旧附件 |

- **验收。** `chatPdf.test.tsx` 跑 M1-A/B/C 从选文件到显示结果的过程。上传和群可见告知早于发送。单聊回答显示东门、08:40 和来源，群聊显示晚饭 18:30 和两成员的同一张卡片。无权响应无附件元数据且输入文字保留，无附件和扫描件时的操作可用。真实回归再跑两个落库文件，含实际发送输入、两成员实时帧及后续轮次无旧资料。按 §2.3 实际演示三态和三端文件选择。
- **定向验证。** `npm test -- apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/chatPdf.integration.test.ts apps/server/tests/backupService.test.ts apps/server/tests/chatLinkReader.test.ts apps/web/tests/chatPdf.test.tsx apps/web/tests/chatDmVoice.test.tsx`
- **ARM64 观察。** `[待核实] [自动·需授权]` 在已具备 ARM64 的隔离构建机执行 `docker build --platform linux/arm64 -f deploy/Dockerfile.server -t nbot-phase1-pdf-arm64 .`，随后 `docker run --rm --platform linux/arm64 nbot-phase1-pdf-arm64 node -p process.arch`，期望 `arm64`。在同架构隔离测试环境重跑 S1 的本地/远程解析测试，采用与目标构建相同的 Node 及锁文件，另用建好的本地目标镜像验证真实上传和公开测试链接读取同一虚构文本。记录产物内解析器执行及两段可读结果。[02 方案设计 §7](02-NBot-一期半成品补齐-方案设计.md#7-测试观察点与验收矩阵)

### S4 · 主人待审批、待回答的记账和同步

- **结果、范围与依赖。** S3 后。先建 `0051_code_attention.sql` 的账号版本、来源事件、启用时间及会话截止点。接待办来源 upsert、原审批/提问决定及状态更新，建立可用的主人列表、计数和写接口。动态投影及展开在 S5 接齐。按真实来源验证合法、去重和结清。提交后按当前主人账号及角色发送失效提醒。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.2、D-04～06、§6.2.1、§6.2.3 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.1、§5.3、§6.2、§6.4、§7 · 参考 `apps/server/src/routes/codeApprovals.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/ws/clientHub.ts`。
- **文件边界（12）。** `apps/server/drizzle/0051_code_attention.sql` · `packages/shared/src/code.ts` · `apps/server/src/` 下 `app.ts`、`db/schema/code.ts`、`routes/code.ts`、`routes/codeApprovals.ts`、`routes/codeAttention.ts`、`services/codeAttention.ts`、`ws/clientHub.ts`、`ws/workerHub.ts` · `apps/server/tests/codeAttention.integration.test.ts` · 本计划。

| 契约（`02` §5.3、§6.2） | 字段 | 类型与约束 |
| --- | --- | --- |
| `CodeAttentionEventDto` | `kind` | `AttentionKind`，`approval`、`question`、`failed`、`disconnected`、`aborted`、`root_completed` |
| `CodeAttentionEventDto` | `sourceId` | `string \| null`，仅待办类型提供原事项 UUID |
| `CodeAttentionEventDto` | `readAt` | `string \| null`，已读的有效待办仍存在 |
| `CodeAttentionEventDto` | `ignoredAt` | `string \| null`，忽略只改清单状态 |
| `CodeAttentionListDto`、`CodeAttentionChanged` | `revision` | `string`，账号十进制版本，写入与投影一起提交 |
| `PATCH /api/v1/code/attention/events` | `action` | `AttentionAction`，`read`、`ignore`、`unignore` |
| `PATCH /api/v1/code/attention/events` | `ids` | `UUID[]`，标读 1～100 项，忽略或撤销仅 1 项 |
| `PATCH /api/v1/code/attention/preferences` | `quiet` | `boolean`，按主人账号保存 |
| `CodeAttentionChanged` | `affectedIds` | `string[]`，最多 100 个公开行 ID |
| `CodeAttentionChanged` | `refetchAll` | `boolean`，可见性变化或批量回填配空 `affectedIds` |

- **验收。** `codeAttention.integration.test.ts` 的 M2-A 用 Worker 权威入口重复报同审批和一条提问，真库只留两条，主人三个真实客户端连接同步。会话打开后精确行 ID 标读，读后待办仍在。两端同时决定审批只有一胜，回答后归零，重连、重启和旧帧重放不回退。M2-C 持家人真令牌读取列表/计数或发写入请求被拒，应用内实时连接零 `code.attention.*` 帧，主人版本和库状态不动。检查旧数据、不透明游标、时间、固定标题、权限及敏感来源未入 DTO。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/codeAttention.integration.test.ts apps/server/tests/codeApprovalLifecycle.test.ts apps/server/tests/codeQuestionLifecycle.test.ts`

### S5 · 最近动态、归档与异常结清

- **结果、范围与依赖。** S4 后。按权威终态生成独立事件，展开同会话同类异常并将忽略与真正恢复区别开。启动先对账再开放，对保留时限、失效来源及已处理截止点做周期性对账。原状态机承认的终态、会话可见性、删除级联、锁序和读版本统一测试。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §3.2、D-04～06、§6.2.2～4 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.3、§6.2、§6.4、§7 · 参考 `apps/server/src/services/codeDispatchState.ts`、`apps/server/src/services/codeRecovery.ts`、`apps/server/src/services/codeProjectRevocations.ts`。
- **文件边界（12）。** `apps/server/src/` 下 `app.ts`、`routes/code.ts`、`routes/codeAttention.ts`、`routes/codeApprovals.ts`、`services/codeAttention.ts`、`services/codeDispatchState.ts`、`services/codeRecovery.ts`、`services/codeProjectRevocations.ts`、`services/codeSendDispatcher.ts`、`ws/workerHub.ts` · `apps/server/tests/codeAttention.integration.test.ts` · 本计划。

| 契约（`02` §5.3、§6.2） | 字段 | 类型与约束 |
| --- | --- | --- |
| `/api/v1/code/attention` 查询 | `view` | `all`、`pending`、`recent`、`ignored`，默认 `all` |
| `/api/v1/code/attention` 查询 | `sessionId` | 可选会话 UUID，仍按可见性过滤 |
| 列表和分组查询 | `limit` | 默认 30、最多 100 |
| 列表和分组查询 | `cursor` | 可选服务器不透明游标，过期返回 `409 ATTENTION_CURSOR_STALE` |
| 分组查询 | `revision` | 当前快照版本，十进制字符串 |
| `CodeAttentionGroupDto` | `id` | `string`，当前快照首条来源事件 ID |
| `CodeAttentionGroupDto` | `kind` | `Exclude<AttentionKind, 'approval' \| 'question'>` |
| `CodeAttentionGroupDto` | `sourceCount` | `number`，按同会话同类型、组首锚定 10 分钟内的源项数 |
| `CodeAttentionGroupDto` | `items` | `CodeAttentionEventDto[]`，只返回可见源项 |
| `CodeAttentionCountsDto` | `unreadCount` | `number`，默认可见未读来源条数 |
| `CodeAttentionCountsDto` | `pendingCount` | `number`，有效待办数，含忽略待办 |
| `CodeAttentionCountsDto` | `ignoredPendingCount` | `number`，忽略待办数 |

- **验收。** `codeAttention.integration.test.ts` 的 M2-B 通过真实状态机写入 09:00、09:06、另一会话 09:07 和第一会话 09:11 的运行结局，断言按组首锚定和真实来源计数。忽略同一条后另端前台重拉，已忽略仍可撤销。真实恢复成功只结清对应旧来源，恢复失败仍显示。验证归档、取消归档及撤权、删除级联、7 天边界、启动承接/并发、迟到帧和重启均不复活，根任务与子任务完成能区分。M2-C 新增家人分组读拒绝和可见性变更仅通知主人，补免打扰保留真实待办与两种计数。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/codeAttention.integration.test.ts apps/server/tests/codeRecovery.test.ts apps/server/tests/codeSessionLifecycle.test.ts apps/server/tests/codeDispatchInbound.test.ts`

### S6 · 铃铛和收件箱跨设备联调

- **结果、范围与依赖。** S5 通过后端验收后接入主人铃铛、会话直达、分组展开、已忽略与免打扰。设备在线时处理实时失效信号，重连或手机前台重新取数据，忽略旧版本异步响应。批准及回答仍跳原会话。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §3.2、§6.2 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §3、§5.3、§6.4、§7 · `.docs/NBot/原型/2026-12-14-一期半成品补齐-原型.html` 的 M2 界面 · 参考 `apps/web/src/components/CodeAttentionInbox.tsx`、`apps/web/src/components/CodeWorkbench.tsx`。
- **文件边界（10）。** `apps/web/src/` 下 `App.tsx`、`lib/api.ts`、`lib/wsClient.ts`、`hooks/useCodeAttention.ts`、`components/CodeAttentionInbox.tsx`、`components/CodeWorkbench.tsx` · `apps/web/tests/` 下 `codeAttentionInbox.test.tsx`、`codeAttentionApp.test.tsx` · `apps/server/tests/codeAttention.integration.test.ts` · 本计划。

| 绑定契约（`02` §5.3） | 字段 | 界面行为 |
| --- | --- | --- |
| `CodeAttentionListDto` | `revision` | 仅采用当前或更新快照，游标过期重取首屏 |
| `CodeAttentionListDto` | `quiet` | 收起最近动态，保留待办和读态 |
| `CodeAttentionListDto` | `pending` | 保留仍需处理的已读待办 |
| `CodeAttentionListDto` | `recent` | 可展开同类型动态 |
| `CodeAttentionListDto` | `ignored` | 可撤销忽略 |
| `CodeAttentionChanged` | `refetchAll` | 权限或批量变更后重拉当前视图与计数 |

- **验收。** 两个前端测试覆盖 M2-A 开铃铛不标读、打开会话才标读、换端审批/回答只移除对应项，M2-B 展开、忽略、撤销、前台恢复及免打扰，M2-C 无铃铛和计数且直开拒绝时清理旧快照。真库联测用三条客户端连接，断言服务端确认后 5 秒内对端重取后显示正确状态，重启和重连结果一致。按 §2.3 演示正常、清单为空及失败后重试。
- **定向验证。** `npm test -- apps/server/tests/codeAttention.integration.test.ts apps/web/tests/codeAttentionInbox.test.tsx apps/web/tests/codeAttentionApp.test.tsx apps/web/tests/codeMobileUi.test.tsx`

### S7 · 查看当前工作目录的规则关系和扫描历史

- **结果、范围与依赖。** S6 后。随 `0052_code_context_cache.sql` 一次新增扫描缓存以及后续 S8/S9 使用的可空列。Hub 解析实际 worktree，按归属调用 Worker。Worker 只读扫描并归纳摘要。Hub 按范围、设置和代际保存。GET 可读匹配的旧结果，刷新成功才变更成功时间。路径归属、扫描预算、脱敏和回填顺序按 `02` §5.4 执行。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.3、D-07～08、§6.3.1、§6.3.3～4 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.1、§5.4 的扫描和 RPC、§6.3～6.4、§7 · 参考 `apps/server/src/services/codeWorktree.ts`、`packages/worker/src/pathGuard.ts`、`packages/worker/src/runtime/contextFiles.ts`。
- **文件边界（13）。** `apps/server/drizzle/0052_code_context_cache.sql` · `packages/shared/src/` 下 `code.ts`、`codeContext.ts`、`index.ts` · `apps/server/src/` 下 `db/schema/code.ts`、`routes/code.ts`、`services/codeSessionContext.ts`、`ws/workerHub.ts`、`ws/clientHub.ts` · `packages/worker/src/` 下 `client.ts`、`runtime/contextFiles.ts` · `apps/server/tests/codeContextScan.integration.test.ts` · 本计划。

| 契约（`02` §5.4、§6.3） | 字段 | 类型与约束 |
| --- | --- | --- |
| `WorkerRegisterPayload` | `contextProtocol` | 可选字面值 `1`，绑定当前安装、节点和连接 |
| `code.context_scan` | `v` | 字面值 `1` |
| `code.context_scan` | `cwd` | 会话的实际工作目录，仅授权 Worker 可见 |
| `code.context_scan` | `scopeKey` | Hub 产生的不透明范围键，响应必须匹配 |
| `code.context_scan` | `scanGeneration` | 请求和响应一致，在 Hub 检查是否还是当前代际 |
| `CodeSessionContext` | `source` | `'none' \| 'cache' \| 'fresh'` |
| `CodeSessionContext` | `workerState` | `'online' \| 'offline' \| 'unsupported'` |
| `CodeSessionContext` | `workdirKind` | `'project' \| 'worktree'` |
| `CodeSessionContext` | `snapshot` | `ContextScanSummary \| null` |
| `CodeSessionContext` | `failure` | `ContextFailure \| null`，固定枚举见 §5.4 |
| `ContextScanSummary` | `lastScannedAt` | `string`，仅成功扫描更新时间 |
| `ContextScanSummary` | `coverage` | `'complete' \| 'partial'` |
| `RuleSummary` | `fileMtime` | `string`，文件修改时间 |
| `RuleSummary` | `read` | `ContextReadEvidence \| null` |
| `RuleSummary` | `externalReadAt` | `null`，外部读取时间未知 |
| `ContextReadEvidence` | `lastReadAt` | `string`，实际成功读取的证据时间 |
| `ContextReadEvidence` | `purpose` | `'scan' \| 'injection'`，本片接 `scan` |
| `RuleRelation` | `kind` | `'duplicate' \| 'overrides' \| 'possible_conflict'` |
| `RuleRelation` | `basis` | `'same_requirement' \| 'project_over_nbot' \| 'external_priority_unverified'` |

- **验收。** `codeContextScan.integration.test.ts` 先真实注册 Worker，再创建工作区和会话。M3-A 用隔离规则目录得到提交检查重复、日志规则可能冲突、项目约定优先依据。验证换端、重启、离线、重新刷新和目录/设置变化分别保持或替换正确快照。区分三种时间，查看缓存不更新实读。迟到 RPC、换范围和权限收回不写旧结果。覆盖软链接、Windows junction、同名文件、不同助手范围、读取预算和失败只保留同范围旧缓存。M3-C 断言 `CLAUDE.md` 的原生文件行和实际存在的 NBot 附加提示可以分开，家人不能读或扫描。真实 RPC、HTTP、WebSocket、库和日志仅保留各自允许的字段。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/codeContextScan.integration.test.ts packages/worker/tests/contextFiles.test.ts apps/server/tests/workerInstallIdentity.test.ts`

### S8 · 保存排除偏好，冻结任务选择

- **结果、范围与依赖。** S7 后。在会话锁内写偏好和版本，直接发送/入队按同锁校验快照。队列项保存提交当时的范围和两种选择，预检失败留原输入。沿原取消入口只处理确认未派发的队列项。S8 的联调范围到冻结与阻断。S9 接通能力校验和送达证据前，带有效排除要求的任务不进入外部执行。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.3.4～5、D-09、§6.3.2～3 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.1、§5.4 的 HTTP 和排除规则第 1～2 条、§6.3～6.4、§7 · 参考 `apps/server/src/services/codeDispatchState.ts`、`apps/server/src/services/codeSendDispatcher.ts`。
- **文件边界（11）。** `packages/shared/src/` 下 `code.ts`、`codeContext.ts` · `apps/server/src/` 下 `lib/errors.ts`、`routes/code.ts`、`services/codeSessionContext.ts`、`services/codeTurnContext.ts`、`services/codeSendDispatcher.ts`、`services/codeDispatchState.ts`、`services/subagentOrchestrator.ts` · `apps/server/tests/codeContextDelivery.integration.test.ts` · 本计划。

| 契约（`02` §5.4、§6.3） | 字段 | 类型与约束 |
| --- | --- | --- |
| `ContextPrefs` | `revision` | `string`，十进制版本，旧库 `NULL` 按 0 |
| `ContextPrefs` / `PUT /api/v1/code/sessions/:id/context/exclusions` 请求 | `sessionExcludedIds` | `WorkflowItemId[]`，请求最多 16 条，整个集合替换 |
| `PUT /api/v1/code/sessions/:id/context/exclusions` | `scopeKey` | 当前范围键 |
| `PUT /api/v1/code/sessions/:id/context/exclusions` | `expectedRevision` | 当前预期版本 |
| 发送及入队请求 | `contextExclusion` | 可选 `ContextExclusionReq` |
| `ContextExclusionReq` | `scopeKey` | `string`，原范围必须仍有效 |
| `ContextExclusionReq` | `prefsRevision` | `string`，按当前偏好版本校验 |
| `ContextExclusionReq` | `onceExcludedIds` | `WorkflowItemId[]`，最多 16 项 |
| `ContextExclusionSnapshot` | `v` | 字面值 `1` |
| `ContextExclusionSnapshot` | `scopeKey` | `string` |
| `ContextExclusionSnapshot` | `onceExcludedIds` | `WorkflowItemId[]`，保留本次来源 |
| `ContextExclusionSnapshot` | `sessionExcludedIds` | `WorkflowItemId[]`，保留本会话来源 |
| `ContextAddonDto` | `id` | `WorkflowItemId`，`builtin.entry`、`builtin.general`、`builtin.skill:${WorkflowSkillId}`（模板字面类型）、`project.hint:agents`、`project.hint:baseline`、`project.hint:claude` |

- **验收。** `codeContextDelivery.integration.test.ts` 的 M3-B 验证队列真库含冻结的一次技能和会话路径，偏好后来改动、重连、重试和重复提交仍保留原集合，旧无快照队列不事后套用当前选择。真实请求验证偏好版本竞态、范围切换、域外路径项、上限、旧客户端/旧 Worker、取消后新 ID 提交及未完成态双门禁。无有效排除时旧行为可用。M3-C 验原生行 ID 与其他非法 ID 返回 `422 CONTEXT_EXCLUSION_INVALID`，家人实际调用设置与发送拒绝，库和派发无写入。实际助手输入交 S9 验证。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/codeContextDelivery.integration.test.ts apps/server/tests/codeSendQueueAutoDispatch.test.ts apps/server/tests/codeDispatchState.test.ts`

### S9 · 运行前核验排除，记录实际送达

- **结果、范围与依赖。** S8 后。直接、队列、恢复补派及生成任务统一取冻结选择并派发。实际传给外部助手之前，以同一过滤后的片段清单检查替代文本、路径和挂载。支持通道确认接收后持久化证据，不能确认安全排除就先阻断。查送达接口和失效帧只公开摘要。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §3.3.4～5、D-09、§6.3.2～3 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §5.4 的 RPC、实时及排除四条、§6.3～6.5、§7 · 参考 `apps/server/src/services/codeTurnContext.ts`、`packages/worker/src/workflowEngine.ts`、`packages/worker/src/runtime/dispatchReceiptStore.ts`。
- **文件边界（20）。** `apps/server/src/` 下 `routes/code.ts`、`services/codeSessionContext.ts`、`services/codeTurnContext.ts`、`services/codeSendDispatcher.ts`、`services/codeRecovery.ts`、`services/subagentOrchestrator.ts`、`services/codeDispatchState.ts`、`ws/workerHub.ts` · `packages/worker/src/` 下 `client.ts`、`workflowEngine.ts`、`runtime/sessionManager.ts`、`runtime/codexAppServerRuntime.ts`、`runtime/workflowBundle.ts`、`runtime/dispatchReceiptStore.ts`、`runtime/agentTurnQueue.ts`、`runtime/types.ts`、`runtime/contextFiles.ts` · `apps/server/tests/codeContextDelivery.integration.test.ts` · `packages/worker/tests/clientContextDelivery.test.ts` · 本计划。适配器的隐式入口逐一检查，经已列的共同执行入口统一接线或阻断。若实查必须改其他文件，先按 §5 重拆并保持后端验收在前端之前。

| 契约（`02` §5.4、§6.3） | 字段 | 类型与约束 |
| --- | --- | --- |
| `code.run_turn` | `contextExclusion` | 可选 `ContextExclusionSnapshot`，同任务跨代际复用真实持久记录 |
| 原发送响应及队列项 | `contextDelivery` | 可选 `ContextDeliveryDto` |
| `ContextDeliveryDto` | `clientMsgId` | `string`，查询接口沿用 1～64 字符 |
| `ContextDeliveryDto` | `state` | `'pending' \| 'blocked' \| 'delivered' \| 'cancelled' \| 'unknown'` |
| `ContextDeliveryDto` | `effectiveExcludedIds` | `WorkflowItemId[]`，送达时须与已排除集合完全匹配 |
| `ContextDeliveryDto` | `includedIds` | `WorkflowItemId[]`，与已排除项互斥 |
| `ContextDeliveryDto` | `deliveredAt` | `string \| null`，实际确认时间 |
| `ContextDeliveryDto` | `reason` | `'CONTEXT_EXCLUSION_UNSUPPORTED' \| 'CONTEXT_SCOPE_CHANGED' \| null` |
| `code.context.delivery` | `delivery` | `ContextDeliveryDto` 的送达/阻断分支，按原派发身份守卫校验 |
| `code.context.delivery` | `readEvidence` | 最多 16 条 `{itemId,at,purpose:'injection'}`，只认真实读取 |
| `code.context.changed` | `change` | `'scanned' \| 'prefs' \| 'delivery'`，本片接 `delivery` |
| `code.context.changed` | `clientMsgId` | 可选 `string`，更新对应任务 |

- **验收。** `codeContextDelivery.integration.test.ts` 的 M3-B 启动真实 Hub/Worker 通道，分别用原生及旧适配器的替身接收最终输入字节，验证首条两项均无、后条恢复技能但仍排路径、其他会话无影响。覆盖实际派发、重试/回退、租约回补、恢复与自动生成路径，无替代摘要或间接挂载，仓库字节不变。不安全路径零次接触外部助手。只有适配器接收证据才能标 `delivered`。`unknown` 可补证且不得倒退已确认送达，旧代际/错节点/假回执被拒，重复收据幂等。M3-C 中外部助手原生读取和 NBot 路径提示独立，真实读与送达各有唯一证据。`clientContextDelivery.test.ts` 对每条允许的派发通道和阻断边界补定向验证。
- **定向验证。** `npm test -- --project node-suites apps/server/tests/codeContextDelivery.integration.test.ts packages/worker/tests/clientContextDelivery.test.ts packages/worker/tests/clientDispatchState.test.ts packages/worker/tests/workflowBundleMount.test.ts packages/worker/tests/workflowPreview.test.ts`

### S10 · 本次加载、发送选择与实际送达联调

- **结果、范围与依赖。** S9 通过后端验收后，复用 `SessionCapabilitiesPopover` 与 Code 发送区。显示扫描、读取、文件修改和外部时点，区分范围变化、缓存、无数据、错误。用户确认发送后绑定选择，入队成功重置一次项，会话选择保留，切会话时读取目标状态。阻断提示保留输入或队列，只有确认尚未派发的任务才可按原取消流程明确重提。
- **必读。** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.3、§6.3 · `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §3、§5.4、§6.4～6.5、§7 · `.docs/NBot/原型/2026-12-14-一期半成品补齐-原型.html` 的 M3 界面 · 参考 `apps/web/src/components/SessionCapabilitiesPopover.tsx`、`apps/web/src/hooks/useCodeSendQueue.ts`。
- **文件边界（12）。** `apps/web/src/` 下 `App.tsx`、`lib/api.ts`、`lib/wsClient.ts`、`hooks/useCodeSessionContext.ts`、`hooks/useCodeSendQueue.ts`、`components/SessionCapabilitiesPopover.tsx`、`components/CodeWorkbench.tsx` · `apps/web/tests/` 下 `codeSessionContext.test.tsx`、`codeSessionContextApp.test.tsx` · `apps/server/tests/` 下 `codeContextScan.integration.test.ts`、`codeContextDelivery.integration.test.ts` · 本计划。

| 绑定契约（`02` §5.4） | 字段 | 界面行为 |
| --- | --- | --- |
| `CodeSessionContext` | `scopeKey` | 旧范围结果及写入响应不覆盖当前会话范围 |
| `CodeSessionContext` | `snapshot` | 缓存标上次结果。`null` 提示尚无扫描记录 |
| `CodeSessionContext` | `failure` | 可恢复时保留匹配缓存和时间。失权时隐藏结果 |
| `CodeSessionContext` | `addons` | 只允许真实可控的附加项选取，空集合显示无 NBot 附加项 |
| `CodeSessionContext` | `prefs` | 使用服务端版本保存会话选择，过期后拉取并提醒确认 |
| `CodeSessionContext` | `latestDelivery` | 读取最近送达摘要，待发、阻断和已送达分别展示 |
| `ContextDeliveryDto` | `state` | 给出当前证据状态，预览和队列确认不能被显示为已执行 |

- **验收。** `codeSessionContext.test.tsx` 跑 M3-A 的三类关系、三时点、扫描中、离线旧结果、首次空态及成功更新，跑 M3-C 的原生行无开关，只有 NBot 路径提示可选。`codeSessionContextApp.test.tsx` 跑 M3-B 的一次和会话选择、直接/排队一致、回执待发/阻断/送达、换会话隔离与明确重提，跑 M3-C 的家人直接访问无权且无旧内容。真库回归两个集成文件，查实际 Worker 请求、授权扫描、去敏缓存以及适配器输入/落库回执与页面一致。按 §2.3 单独演示三态，并在隔离环境验证旧客户端/Worker 与回滚护栏。[02 方案设计 §6.5、§7](02-NBot-一期半成品补齐-方案设计.md)
- **定向验证。** `npm test -- apps/server/tests/codeContextScan.integration.test.ts apps/server/tests/codeContextDelivery.integration.test.ts packages/worker/tests/clientContextDelivery.test.ts apps/web/tests/codeSessionContext.test.tsx apps/web/tests/codeSessionContextApp.test.tsx apps/web/tests/codeQueueComposer.test.tsx apps/web/tests/codeInjectionPreview.test.tsx`

阶段 4 每片通过后在 §2.1 回写日期、命令、经过的路径和结果，按 §1.2 核对脱敏及改动范围，再作本地存档。模块验收完成后可按 §2.3 操作复现。发布与回退操作依据设计 §6.5。需要回退应用时先暂停 Code 派发并对账带排除要求的任务，保留新增数据库结构并清理隔离的 PDF 临时资料。[02 方案设计 §6.5](02-NBot-一期半成品补齐-方案设计.md#65-使用和回滚)

## 5. 执行中变更与受阻登记

状态严格使用 `已拍板(覆盖契约)`、`待拍板(受阻)`、`仅记录(不改契约)`、`已废止`。经确认的覆盖条款优先于旧切片文字。受阻条目需裁决后续跑。保留被替代的条目和替代依据。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-14 | S1～S10 | 批次指定 `feat/phase1-auto-batch`。默认 PATH 先找到 Node 22.23.4，另有 Node 24.18.0。现有验证脚本可用，阶段 4 选用 Node 24。 | §1.1 记录实查，当前无需回写需求或设计。基线刷新留主管决定。 | `仅记录(不改契约)` |
| 2026-12-14 | S1～S10 | 派工锁定 `auto`，进度账本初始态按派工写 `待开发`。 | §2.1 记录与模板的命名对应，无需回写 `01` 或 `02`。 | `仅记录(不改契约)` |
| 2026-12-14 | S1 | 复用 `lib/crypto.ts` 的认证加密并新增可选 AAD；同步补 `chatLinkReader.test.ts`、复用 PDF 测试生成器及回环测试库清理。 | 按 §4 文件边界调整规则登记，合计 19 个文件，接口及验收范围沿用 `01`、`02`。 | `仅记录(不改契约)` |
| 2026-12-14 | S2 | 只读预检的凭据命中经源码复核为已有生图调用传入运行时 `target.apiKey`，此处代码随外层事务交付流程缩进。 | 没有硬编码凭据。机械预检退出 0。 | `仅记录(不改契约)` |
| 2026-12-14 | S5 | 增改定向回归 `apps/server/tests/codeDispatchInbound.test.ts`，共 13 个文件。停止确认触发自动恢复时，手动重试可能先读到恢复中，测试等待持久终态并继续核对仅有一批恢复请求。 | 只调整测试的并发观察时点，仍要求恢复成功及唯一重试。 | `仅记录(不改契约)` |
| 2026-12-15 | S6 | 研发主管批准纳入 `apps/server/tests/chatPdfDrafts.integration.test.ts` 与 `apps/server/tests/codeDispatchMigration.test.ts`，实际边界共 12 个文件。全仓回归发现旧用例假设仅应用下一份迁移，合法增量 0051 触发失败，后续 0052 也会触发同类问题。 | 继续核验目标迁移、升级后表列和索引、历史行、派发世代、租约及重复执行。允许同批应用后续迁移，无需回写 `01` 或 `02`。 | `仅记录(不改契约)` |
| 2026-12-15 | S7/S8 | 补充回归共 51 例，50 过、1 失败，退出 1。`codeAttention.integration.test.ts` 的 0050 升级用例在核对迁移名称时预期只应用 0051，实际顺序为 0051、0052。PDF 草稿 11 例、原生恢复 8 例、子任务编排 26 例及收件箱其余 5 例通过。 | 保留两片既定文件范围，待研发主管处理收件箱历史用例。S7 定向已在两种数据库验证空库与从 0051 升级至 0052。 | `仅记录(不改契约)` |
| 2026-12-15 | S9 | 实际改动 18 个文件（服务端 7、Worker 8、两份定向测试与本计划）：新增送达回执持久化、`unknown` 单调补证和 `GET /context/deliveries/:clientMsgId`；Worker 侧按过滤片段重新渲染并核验最终输入，交接摘要、不透明续接、非 NBot 模式和非法快照在执行前阻断。离线队列显示阻断，能力恢复后由派发器转回待发。 | 未改 `01`/`02` 契约与数据库结构，仍按 §4 S9 的 20 文件上限和 M3-B/C 验收。 | `仅记录(不改契约)` |
| 2026-12-15 | S10 | 全自动采用现有桌面弹层和手机底部面板，规则快照与发送共用当前会话状态。使用已有删除入口确认取消，保留输入及附件供主人按当前选择重新排队。此次边界 12 个文件，含获准的 `codeAttention.integration.test.ts` 和跨工具提测快照，两份 S7/S9 集成测试直接复用。 | 0050 升级用例改为断言实际迁移包含 `0051_code_attention.sql`，允许同批应用合法的 0052。继续核验原会话、待回答事项、收件箱新字段及重复迁移。`01`、`02` 与本计划第 4 节契约沿用。 | `仅记录(不改契约)` |
| 2026-12-15 | S10 | 本机以已安装的 Node 24.18.0 执行，回环 PostgreSQL 16.13 与浏览器隔离在系统临时目录。全仓首跑暴露 Windows 短路径授权比较和缺少原生导出工具，已使用同一临时目录的完整路径并在其中补齐可执行工具复验。 | 基线当前分支仍记此前功能分支。批次实际分支及本轮环境见 §2.2 与提测快照。基线刷新留研发主管决定。 | `仅记录(不改契约)` |
| 2026-12-15 | S8/S10 | 全仓现有 `apps/server/tests/codeR5Integration.test.ts:312` 曾等待 `r8-r3-follow` 派发超时，原 `337c13d` 基准代码只读复跑同一用例也超时。后端提交 `e76c1095f1569bb488da1f9c38fcef351e4574d0` 将子会话追问门禁收窄至有排除快照或排除不受支持的场景，恢复普通追问的既有级联。 | 研发主管验收后端定向 50 项通过；未更改 `01`/`02` 契约，也未放宽 R8 测试。批次最终全仓结果以 §2.1 和最新提测为准。 | `仅记录(不改契约)` |
| 2026-12-15 | S10 | 全仓复验通过后，本轮测试临时目录的删除命令被执行环境策略拒绝，原始提示为 `blocked by policy`；研发主管清理后复核该目录不存在。 | 本轮 PostgreSQL 及监听已停止，仓库 `.tmp` 不存在；不改变 `01`/`02` 业务契约。 | `仅记录(不改契约)` |
| 2026-12-15 | S1～S10，阶段 5 首轮回修 | 后端提交 `3f18bac`、`1215b33`、`036b50c`、`242ff08`、`b1f0ccc`；前端主动标读、阻断取消及提测交接由包含本记录的前端提交承载。全仓测试 19 项失败，代表性后端用例单独复现，已报研发主管处理。 | 沿用 `01`/`02` 契约；本记录不构成审查通过或用户验收。全仓失败明细与续跑命令见最新提测。 | `仅记录(不改契约)` |
| 2026-12-15 | S1～S10，阶段 5 首轮回修续跑 | 后端提交 `f9bddf1` 回修无排除派发、断线门禁、游标和完成投影；前端主动标读及阻断取消由包含本记录的本地提交承载。 | 沿用 `01`/`02` 契约；最终验证及审查状态以最新提测与后续模式 C 复审为准。 | `仅记录(不改契约)` |
