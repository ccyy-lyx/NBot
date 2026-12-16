# NBot 一期半成品补齐实现切片计划

> **工作区根** `.`（批次 2 的独立开发副本）
> **上游事实源** `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md`、`.docs/NBot/02-NBot-一期半成品补齐-方案设计.md`。
>
> **已确认执行模式** `auto`，切片顺序、粒度及相应代价记为**已拍板（全自动接受推荐及对应代价）**。每片自测通过并核对脱敏（确保文件和日志没有泄露敏感信息）后本地存档，Git 存档策略为 `slice-auto`。本轮依据主管事项 10 的 e331、e333、e364，设计版本见 §1.1。

## 人话总览

三项功能的首轮实现落在 **S1～S10**。下方保留每项的演示入口与既有自测记录。本轮第 3、4 步的回修从 S11 开始。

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

三组的操作入口和三态示例可在原型（用假数据演示的界面样板）里查看。[三态原型](原型/2026-12-14-一期半成品补齐-原型.html)

### 批次 2 第二轮回修 · 第 3、4 步

隔离副本现有数据库脚本到 `0052`，项目基线的分支与本机命令版本差异见 §1.1。01 与已验收的 02 无阻断冲突，Q-04～Q-06 按默认方案推进。两次 0052 验证各自在隔离环境启用和恢复。升级 `0053` 时，备份兼容和收件箱读写随这一版一起启用，PDF 拿到这版预留字段后再启用新的读写判定。

| 编号 | 功能模块分组 | 切片标题 | 所属仓库/端 | 前置依赖 | 做完你能看到/点到什么（含对应黄金样例） |
| --- | --- | --- | --- | --- | --- |
| S11 | M4 备份与恢复 | 恢复时暂停业务，断线后查结果 | NBot Hub、共享界面 | S10、已核验的第 2 步 `74ddaab` | 主人在原设置确认恢复。还在核实时，备份记录会说「正在确认恢复结果」。核实后可重新打开恢复后的聊天，或继续使用原来的聊天。恢复后可复点 M1-A/C、M2-C。 |
| S12 | M4 备份与恢复 | 从同一入口恢复大归档 | NBot Hub | S11 | 存入测试备份目标的大聊天备份能完整恢复。中断并确认未保存后，原聊天和原权限仍能使用。已发 PDF 卡片随历史保留，重新使用原文须再选文件。复点 M1-A/C，覆盖 C-B04、C-I01。 |
| S13 | M2「需要你」 | 升级或恢复后按组翻页 | NBot Hub、共享界面联测 | S12，承接 S4/S5/S6 | 两次接近的失败合为一组，09:11 的失败另列。忽略、归档或到期后重新取清单。换设备仍看得到正确待办和已读状态，家人直接访问会被拒绝。覆盖 M2-A/B/C、E-B04、E-I01、E-I02。 |
| S14 | M1 聊天 PDF | 超时后草稿不能再发送 | NBot Hub、共享界面联测 | S13，承接 S1/S2/S3 | 两次上传保存失败后仍能重传。超时的草稿无法发送，遇到重启可按提示重新选文件。含图的公开 PDF 仍可读到文字，已发消息卡可查看。覆盖 M1-A/B/C、C-B03 和 Q-04。 |

覆盖矩阵保留三组功能、数据、界面和九条黄金样例，并为两种恢复格式、收件箱分页及 PDF 重启补齐可执行的验收索引。[01 需求说明 §3、§6](01-NBot-一期半成品补齐-需求说明.md) · [02 方案设计 T-05、T-06、§3～4、§6～7](02-NBot-一期半成品补齐-方案设计.md)

## 1. 环境实查与执行期禁区（非技术人员可跳过）

### 1.1 仓库与验证命令

| 项目 | 实查结果 |
| --- | --- |
| 分支与起点 | 本轮隔离分支 `feat/phase1-auto-batch`，HEAD `74ddaab38bedf2ed9150f8663b408976fc9b6bb4`。首轮规划起点为 `c12b448aa7b755bafc1ad6b21a3aa003a2925a5f`，当时迁移到 `0049`。基线登记的当前分支仍是 `feat/code-workspace-redesign`。 |
| 目录与配置 | 单仓。根 `package.json` 管理 `apps/server`、`apps/web`、`packages/shared`、`packages/worker`，`vitest.config.ts` 定义 `node-suites` 和 `web-suites`。桌面和安卓共用 Web 界面。本轮 `apps/server/drizzle` 最高为 `0052_code_context_cache.sql`，`deploy/Dockerfile.server` 在运行镜像安装 PostgreSQL 16 官方客户端。 |
| 已验收的设计 | 读取当时尚未提交的 02，SHA-256 为 `769d645f4dacaad8406a1f9d195f13a7c552d71265f3e06405ce304952461697`，与主管事项 10 e364 一致。01 第 5 节和 02 第 4 节无阻断开工项。 |
| 本机版本差异 | 默认 PATH（命令查找顺序）为 Node 22.23.4，另实查 Node 24.18.0 与 Vitest 3.2.7 可用，npm 为 11.16.0。基线登记 Node 24.12.0 和 npm 11.21.3。执行时选 Node 24，再检查实际版本。基线差异列入 §5。 |
| 外部验证环境 | 当前 PATH 未找到 `psql`、`pg_dump`、`pg_restore` 或 `docker`。已查实测试工具可选用回环 PostgreSQL，历史真库证据见 §2.1。新回修的 PostgreSQL 16.13、ARM64（云端使用的处理器架构）和实机验收按 Q-05 取证。 |

表内命令均从工作区根 `.` 执行，除非另行标注。已有命令的历史核实与本轮业务验收分别记账。

| 用途 | 命令与核实状态 | 通过标准 |
| --- | --- | --- |
| 首轮规划基线抽检 | `[已核实] [自动]` `npm test -- --project node-suites apps/server/tests/codeDispatchMigration.test.ts` | 首轮规划时 1 个文件、5 个用例通过，退出码 0。 |
| 本轮工具版本实查 | `[已核实] [自动]` `node --version`、`npm --version`，另用已安装的 Node 24 执行 `node node_modules/vitest/vitest.mjs --version` | 分别看到默认 Node 22.23.4、npm 11.16.0、Node 24.18.0 下的 Vitest 3.2.7。 |
| 阶段 4 通用检查 | `[已核实，见基线 §2] [自动]` `npm run typecheck`、`npm run lint`、`npm test`、`npm run build` | 每片跑类型检查和 §4 指定测试，模块末片补 lint，批次收尾实跑四条并记录退出码 0。 |
| 真实 PostgreSQL 16 复验 | `[待核实] [自动·需授权]` 在隔离回环 PostgreSQL 16 集群配置现有测试入口 `NBOT_DISPATCH_TEST_POSTGRES_URL` 后执行 `npm test -- --project node-suites apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/chatPdf.integration.test.ts apps/server/tests/codeAttention.integration.test.ts apps/server/tests/codeContextScan.integration.test.ts apps/server/tests/codeContextDelivery.integration.test.ts`。隔离空库另可配置 `DATABASE_URL` 执行 `npm run db:migrate`。 | 复用 `apps/server/tests/dispatchDatabase.ts` 的隔离库建库与清理。确认驱动为 PostgreSQL 16，空库和 `0049` 升级都过，关键事务断言同样通过。 |
| 三端操作确认 | `[待核实] [人工]` `npm run dev`，桌面联测另用 `npm run dev:desktop` | 发起 §2.3 的操作，记录浏览器、Tauri 桌面端和安卓设备的观察结果。 |

完整基线见项目及通用规则。[项目基线 §2～5](../../.agents/rules/项目基线.md) · [通用工程与表达底线 §4](../../.agents/rules/通用工程与表达底线.md)

### 1.2 本次执行边界

- 本工作区仅做本地切片提交，禁止推送、合并 `main`、部署或接触主工作区。规划阶段只编写本文件。阶段 4 修改范围见各片文件清单，计数含本账本和测试文件。超出边界仍须维持每片最多 20 个文件，按 §5 记录调整。
- Chat 保留会话与个人记忆隔离。Code 保留原审批、授权目录和归档门禁。规则检查只读。数据落库、响应与广播走同一受控字段白名单，模型或外部助手替身只捕获测试输入，真实 PDF 正文、实际派发文本和原始规则正文均不得进常规日志。
- `01` §5 的 Q-01～Q-03 继承已获批范围。阶段 4/5 对账时以 §2.1 的初始状态继续执行。遇到需求冲突、技术方案失效或同一问题连续三轮修复未果，把当前片置为 `受阻`，在 §5 记录实证。
- 第二轮按事项 10 e331/e333 执行，限隔离副本内的本地存档。涉及恢复、迁移、故障注入和性能的验收使用隔离 PostgreSQL 16.13 或 PGlite，测试模型、备份目标与 `NBOT_HOME` 均隔离。两项已批准的实现局限和跨机目录身份证据边界见 §5。

## 2. 垂直切片依赖、6 态进度账本与断点续跑

### 2.1 进度账本

六个状态为 `待开工`、`进行中`、`自测通过`、`待人工测试`、`已验收`、`受阻`。单片过定向检查后记 `自测通过`。整批过内部审查和全量验证后进入 `待人工测试`。人工明确验收且当前批次审查无阻断后才能写 `已验收`。受阻的证据与续跑条件登记在 §5。

依赖按表从上到下，每步只依赖排在它前面的步骤。S3、S6、S10 的历史后端契约验收记录继续沿用。S11、S12 依次在 `0052` 验证恢复，S13 一次验收 `0053`、备份兼容、收件箱分组读写，S14 在 S13 通过后启用 PDF 决议。每片记录真实接口、持久化和权限证据后再推进。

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
| S11 | M4 备份与恢复 | Hub、共享界面 | S10、`74ddaab` | 主人从恢复记录看到成功、确认未保存或待核验，M1-A/C、M2-C 回归 | 19，含 02 同次存档时 20 | 待前端 | 2026-12-15，Node 24.18.0、Vitest 3.2.7、npm 11.16.0。§4 S11 命令在 PGlite 退出 0：2 文件 6 过、10 跳过（均为 PostgreSQL 专属）；在新建一次性回环 PostgreSQL 16.13（同版 `pg_dump`/`pg_restore`，配置 `NBOT_DISPATCH_TEST_POSTGRES_URL`）退出 0：2 文件 16 过、0 跳过。`npm run typecheck`、`npm run lint`、`npm run build`、`git diff --check` 均退出 0。真实接口证据：成功 200 `{run.status:"success",errorDetail:null}`，校验失败 422 且未进入维护，确认未提交/回滚确认 500 且 `errorDetail="恢复未完成，原有记录保留"`，待核验 503 与记录投影 `status:"running",errorDetail="正在确认恢复结果"`，重复恢复 409，维护期业务/配置 503、健康 200、主人记录查询 200，家人备份记录与收件箱 403 且零相关实时帧；旧 WS 关闭码 1012，恢复后新连接重新鉴权。覆盖原生 0052 与旧 0049 归档、逻辑 0052、专用连接与共享池同 PID 四项设置不变、锁释放、锁等待≤5 秒、提交前/回滚回执/提交回执丢失、控制连接不可用、PGlite 持久库重启与 PG 重启续查、草稿清理、历史 PDF 卡片保留、收件箱版本推进及 `M1-A/C`、`M2-C` 回归。前端两文件及浏览器验收待前端工程师。 |
| S12 | M4 备份与恢复 | Hub | S11 | 原入口恢复真实大归档，核对历史及隔离连接，M1-A/C、C-B04、C-I01 | 12 | 待开工 | 待跑 §4 S12 大归档、TLS 和有界内存验收。 |
| S13 | M2 需要你 | Hub、三端回归 | S12（承接 S4/S5/S6） | 旧备份恢复后清单按组翻页，状态同步、到期及时、家人无权，M2-A/B/C | 20 | 待开工 | 待跑 §4 S13 迁移、备份兼容、并发和性能验收。 |
| S14 | M1 聊天 PDF | Hub、界面回归 | S13（承接 S1/S2/S3） | 超时后附件无法再发，按提示重传，含图公开 PDF 可读文字，M1-A/B/C | 13 | 待开工 | 待跑 §4 S14 提交回执、重启、含图读取和 ARM64 验收。 |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | 第二轮第 3 步 S11 后端完成并本地存档；`apps/web` 两文件（`BackupSettingsCard.tsx`、`backupCard.test.tsx`）待前端工程师。 |
| 当前验收状态 | S11 后端自测通过、待前端；S12～S14 `待开工`。S1～S10 保留历史状态和证据。 |
| 当前关联审查报告状态 | `d2e4659` 双轴审查不通过。C-B03、C-B04、C-I01、E-B04、E-I01、E-I02 的回修证据按新切片收集，待全批回修冻结后发起模式 C 双轴复审。 |
| 首轮提测记录 | 首轮回修的主动标读、阻断队列取消和空排除已补回归，`f9bddf1` 修复先前全仓暴露的问题。Node 24 单进程全仓 181 文件、1112 项通过，PostgreSQL 16.13 核心路径通过。并行曾有一项记忆通知等待断言失败，单文件及单进程全仓复验通过。0050 升级用例允许合法 0052，真实迁移和旧行校验通过。 [最新提测](审查/最新提测.md) |
| 本轮改动摘要与待核验项 | S11 后端按 02 §6.6 落地维护门与代际隔离、专用连接单事务、提交凭证与启动/查询/重启核验、草稿与收件箱状态恢复，02 原字节随本地存档；前端两文件及浏览器验收待前端工程师。其余隔离真库性能、ARM64 PDF 和三端实机核验见 §4、Q-05～Q-06。运维回退先暂停 Code 派发并对账，数据库结构向前保留。 [02 §6.5](02-NBot-一期半成品补齐-方案设计.md#65-使用和回滚) |
| 下一轮续跑入口 | 前端工程师补齐 S11 两文件与前端验收后，S11 整片待人工测试；随后以 `wf-execute` 从 S12 接续。S11、S12 在 0052 通过，才联验 S13 的完整发布单元。S14 和其余已批准回修完成、全仓复验通过后，冻结新提交并更新提测与复审。 |
| 更新日期 | 2026-12-15 |

### 2.3 模块独立演示和末片回归

| 模块与末片 | 正常 | 无数据 | 报错或无权 |
| --- | --- | --- | --- |
| M1 · S3 | 家人单聊问 PDF，主人家庭群点名发 PDF，两位成员看到同一附件卡。 | 未选文件仍能发文字。扫描件显示未提取到文字和换图片办法。 | 用另一个成员或群引用草稿，服务端拒绝，问题文字和其他附件仍可用。 |
| M2 · S6 | 主人用两台设备读、批、答，展开同类异常，从已忽略区撤销。 | 最后一条待办结清后显示空清单，数量按当前可见事项更新。 | 取数失败显示重试。家人尝试直接打开时无列表、计数或实时信号。 |
| M3 · S10 | 看规则关系和时间，排队和直接发送各一条，比较实际送达结果。 | 新会话显示尚无扫描记录。无可选项的模式显示当前没有 NBot 附加项。 | 本机离线时显示失败和上次成功结果。无权时隐藏结果。使用不支持排除的通道，任务保持阻断。 |
| M4 · S12、S13 的备份兼容复验 | 从原设置恢复加密备份，检查还原的聊天和主人的待办。 | 恢复没有聊天和待办的有效备份，清单为空。 | 损坏归档在写入前拒绝。中断先核验，备份记录显示确认后的结果，待核验期间暂停业务。 |
| M2 · S13 | 展开 09:00 和 09:06 的同组动态，09:11 另列。换设备看到一致的已读、待办和忽略状态。 | 没有事项时显示空清单。 | 首条到期、会话归档或他端改动后重新打开清单。家人无列表、计数或实时信号。 |
| M1 · S14 | 有效草稿可带问题发送，已发卡片可在重启后看到。 | 扫描件提示换图片。 | 超时附件不可发，仍可编辑问题，重启中断后可重传。越权访问不泄露草稿。 |

每个末片同时运行本模块真实落库集成及前端测试，具体组合命令见 §4。[01 需求说明 §6](01-NBot-一期半成品补齐-需求说明.md#6-黄金验收样例与验收场景贯穿六阶段) · [02 方案设计 §3、§7](02-NBot-一期半成品补齐-方案设计.md)

## 3. 需求与设计覆盖矩阵

### 3.1 九条黄金样例

| 样例与需求位置 | 后端验收片及集成测试文件 | 末片及前端测试文件 |
| --- | --- | --- |
| M1-A · `01` §6.1.1 单聊问集合时间 | S2 · `apps/server/tests/chatPdf.integration.test.ts`。S11/S12 验恢复保留卡片与回答，S14 验重启后有效草稿仍可单聊发送。 | S3、S14 回归 · `apps/web/tests/chatPdf.test.tsx` |
| M1-B · `01` §6.1.2 家庭群点名 | S2、S14 回归 · `apps/server/tests/chatPdf.integration.test.ts`，核验成功门禁下群内点名、权限与消息卡。 | S3、S14 回归 · `apps/web/tests/chatPdf.test.tsx` |
| M1-C · `01` §6.1.3 越权引用 | S1 验读取、S2 验提交。S11/S12 验恢复后会话权限，S13 验旧行兼容，S14 验尝试身份、GET、重复 POST、发送与绑定 · `apps/server/tests/chatPdfDrafts.integration.test.ts`、`apps/server/tests/chatPdf.integration.test.ts`、计划新增的 `apps/server/tests/chatPdfPublication.integration.test.ts`。 | S3、S14 回归 · `apps/web/tests/chatPdf.test.tsx` |
| M2-A · `01` §6.2.1 换端审批和提问 | S4、S13 回归 · `apps/server/tests/codeAttention.integration.test.ts`，恢复后再验证读态、真审批并发、重放和计数。 | S6、S13 回归 · `apps/web/tests/codeAttentionInbox.test.tsx`、`apps/web/tests/codeAttentionApp.test.tsx` |
| M2-B · `01` §6.2.2 异常聚合与结清 | S5、S13 回归 · `apps/server/tests/codeAttention.integration.test.ts`，按首条折叠、展开、忽略、恢复结清及到期。 | S6、S13 回归 · `apps/web/tests/codeAttentionInbox.test.tsx`、`apps/web/tests/codeAttentionApp.test.tsx` |
| M2-C · `01` §6.2.3 家人探查 | S4 验列表、计数、写入和实时信号，S5 补分组，S11 验等待期间与恢复后权限，S13 复验全部入口 · `apps/server/tests/codeAttention.integration.test.ts`、计划新增的 `apps/server/tests/backupRestoreMaintenance.integration.test.ts`。 | S6、S13 回归 · `apps/web/tests/codeAttentionApp.test.tsx` |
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
| `01` §3.4、§5。`02` §4、§6.4～6.5、§7 | 扫描件用图片入口，网页读取继续用公开链接，手机重新打开同步。四份迁移支持旧数据与新库，阶段 4/5 验证版本兼容和回滚。 | S3、S6、S10。迁移分别为 S1、S4、S7、S13，S14 使用 `0053` 的 PDF 列。 |
| `02` T-05、§3、§6.6 | 原设置「恢复备份」及记录。`GET`、`PUT /api/v1/settings/backup`，`POST /api/v1/backups/restore`、`GET /api/v1/backups/runs`、`POST /api/v1/backups/run`、维护期 `GET /api/v1/health`。`backup_configs`、`backup_runs`、`_nbot_migrations`、维护门和恢复核验。 | S11 交付确定结果与权限入口，S12 复用同一路径进行有界预检及流式回放。 |
| `02` §6.4、§6.6 | `NBOTBK01`、`pg_custom`、`nbot_logical_v1`，`pg_dump`、`pg_restore`、`applyPendingMigrationsInTx`，专用 PostgreSQL 会话与 PGlite 逻辑恢复。保留权威源、临时草稿和派生行排除、精确迁移清单及提交凭证。 | S11/S12 完成 `0052` 链路，S13 同一单元接入 `0053` 及全部归档兼容。 |
| `02` T-06、§5.3、§6.4 | `code_attention_group_cache_meta`、`code_attention_recent_groups`、分组和源事件索引。列表、预览、展开、待办、忽略、计数与两条 PATCH 接口走同一版本的投影及源事实，`409 ATTENTION_CURSOR_STALE` 和 `code.attention.changed` 驱动铃铛刷新。 | S13 承接 S4/S5 写读和 S6 现有界面。 |
| `02` §4 Q-04、§5.2 回修交接、§6.4、§7 | `chat_pdf_drafts.attempt_id`、`publication_sealed`，旧行双空兼容。上传、本人查询、重复提交、准备发送和绑定核对同一尝试，原界面提示中断并支持重传。已发消息的 `meta.pdf` 卡片保留。 | S13 随 `0053` 预留可空列，S14 承接 S1～S3 启用决议和重启清理。 |

HTTP、客户端 WebSocket（实时连接）及 Worker RPC（服务端向本机程序发的请求）共用规则见 `02` §5.1。M1 草稿走上传进度和本人的 HTTP 状态查询，M1/M2 没有新增 Worker RPC。M3 的 RPC 复用 `rpc.request` / `rpc.response` 信封。[02 方案设计 §5.1～5.4](02-NBot-一期半成品补齐-方案设计.md#5-开发附录非技术人员可跳过)

### 3.3 第二轮回修验收索引

| 方案来源 | 必须留存的验收证据 | 切片 |
| --- | --- | --- |
| `02` §7 R2-11 大归档与长指令（C-B04） | 真实导出、加密、测试目标和恢复入口完整往返。实际展开 COPY 超过 256 MiB、长普通语句过暂存阈值，记录内容摘要、TLS、回压与内存。 | S12 |
| `02` §7 R2-11 中断与连接隔离（C-I01） | 持锁、断流、非零退出、取消、迁移/重建故障和回执丢失前后，核对数据、序列、约束、草稿、迁移、清理和共享连接。 | S11 验事务与恢复门，S12 验流及子进程，S13 补重建故障。 |
| `02` §7 R2-11 提交结果核验 | 提交前、提交成功但回执未达、回滚不明、控制连接不可用及重启，用原 UUID 确认三种结果和是否允许接纳。 | S11，S12/S13 接续复验。 |
| `02` §7 R2-11/12 迁移与备份兼容（E-B04、E-I01） | `0049`～`0053` 原生归档、旧应用夹带派生行、未来或损坏归档，以及 PG/PGlite 的历史迁移与逻辑备份。比较两种格式的恢复后权威数据和失败前后摘要。 | S13 主验，S12 提供 `0052` 前的兼容链路。 |
| `02` §7 R2-12 分组语义、并发与性能（E-I02） | M2-A/B/C、组首和成员、旧分页 409、同版无重漏，5,000/10,000 条的线上同款 SQL 执行计划及实测延迟。 | S13 |
| `02` §7 第 4 步 PDF（C-B03、Q-04）及 e333 第 4 步 | 名额回收、压住确认回执的 504、重启前后门禁及擦密文、旧行与已发卡片兼容、含图公开 PDF 文字和解析资源证据。 | S13 验可空列，S14 跑 R2-9/10 及 M1-A/B/C。 |

## 4. 切片明细（非技术人员可跳过）

每片从仓库根读取列出的资料。文件清单按目录列出，每个文件只计一次，均计入当前计划的进度回写。定向命令从 `.` 执行。S1～S10 的定向命令原定 `[待核实] [自动]`，历史实跑证据见 §2.1。S11～S14 按各片标注的核实状态与执行者执行。退出码 0 且该片列出的断言实际执行才算通过。把真实库、权限、实时连接或实际助手输入的结果与前端测试分别记到 §2.1。涉及 Worker 归属时先启动 Worker 并等待注册，再创建项目和会话，测试的 `NBOT_HOME` 单独隔离。重启场景使用可重新打开的隔离测试库和必要的 Worker 本地状态。PGlite 回归及 PostgreSQL 16 复验入口见 §1.1。[02 方案设计 §7](02-NBot-一期半成品补齐-方案设计.md#7-测试观察点与验收矩阵)

下列 S1～S10 的设计说明和通过记录作为历史保留。执行本轮回修时，S11/S12 接续 S1 的备份与恢复清理，S13 接续 S4/S5 的收件箱读写并复用 S6 界面，S14 接续 S1/S2/S3 的 PDF 上传和发送。对应契约覆盖条款见 §5。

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

### S11 · 恢复时暂停业务，断线后查结果（第 3 步，R2-11）

- **结果、范围与依赖。** 从已通过第 2 步定向复验的 `74ddaab` 接续 S10。主人从原设置恢复当前支持的 `0052` 及以前备份，可以根据原恢复记录确认成功、确认未保存或继续核验。原生和逻辑 PostgreSQL 都切到专用连接，PGlite 逻辑恢复沿单引擎事务。S11 验收使用 `0052` 和既有可恢复范围的归档。超出现有展开预检容量的归档在写入前退出，由 S12 在同一入口联验大归档及长语句。
- **必读。** `.agents/rules/项目基线.md` §2、§4、§5.5、§5.11。需求 `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.1.4～6、§3.2.4～6、§6.1.1、§6.1.3、§6.2.3。方案 `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` T-05、§3 恢复样例、§4、§6.4～6.5、§6.6 的「入口、维护与预检」「截止、失败与提交回执丢失」、§7 的 R2-11 中断和提交结果行。复用 `apps/server/src/app.ts` 的启动/退出接线和 `apps/server/src/db/index.ts` 的 `DbTx`、迁移执行器。
- **文件边界（19，若同次存档已验收的 02 则 20）。** `apps/server/src/` 下 `app.ts`、`db/index.ts`、拟新增 `db/backupRestoreConnection.ts`、`routes/backups.ts`、`services/backupService.ts`、拟新增 `services/backupRestoreMaintenance.ts`、`services/chatPdfDrafts.ts`、`services/codeAttention.ts`、`services/codeSendDispatcher.ts`、`services/subagentOrchestrator.ts`、`services/botScheduleService.ts`、`services/familyDateReminderService.ts`、`ws/clientHub.ts`、`ws/workerHub.ts`。另计 `apps/web/src/components/BackupSettingsCard.tsx`、`apps/web/tests/backupCard.test.tsx`、`apps/server/tests/backupService.test.ts`、拟新增 `apps/server/tests/backupRestoreMaintenance.integration.test.ts` 和本计划。02 随同存档时使用 e364 的原字节。本片沿用已有备份 DTO、路径、鉴权和状态枚举。

| 契约（`02` §6.6） | 字段 | 类型与约束 |
| --- | --- | --- |
| `POST /api/v1/backups/restore` | `objectKey` | `string`，沿用既有对象键校验。仅主人可请求。 |
| `POST /api/v1/backups/restore` | `confirmed` | 字面值 `true`，沿用二次确认。 |
| `200` 成功信封 | `run` | `BackupRunDto`，仅在本次提交已明确后返回。 |
| `GET /api/v1/backups/runs` | `items` | `BackupRunDto[]`，沿用已有记录列表。 |
| `GET /api/v1/backups/runs` | `lastFailedRun` | `BackupRunDto \| null`，沿用已有失败记录约定，未确认结果保留处理中语义。 |
| `backup_runs` | `id` | `UUID`，本次恢复唯一凭证，重启及再次核验沿用原值。 |
| `backup_runs` | `status` | `running`、`success`、`failed`，继续使用已有枚举。待核验时主人看到固定「正在确认恢复结果」。 |
| `backup_runs` | `size_bytes` | `BIGINT`，预检后记录本次已验证的字节长度。 |
| `backup_runs` | `sha256_hex` | `VARCHAR(64)`，本次归档摘要，独立控制连接与原 UUID 一起核对。 |
| `backup_runs` | `error_detail` | 既有 `TEXT`，承载内部待核验标记。对外投影固定中文提示。 |

- **事务与维护。** 预检通过后关闭业务 HTTP、实时接纳和后台写入。`app.ts` 管理业务入口与代际。暂停定时调度及 Code 派发，排空已接纳的事务、进行中的 PDF 上传和读取、暂存资料持有者及清理任务。接线复用单聊与群聊的取消、记忆及标题后台任务的 `waitForIdle`。在 WS 和后台回调入口绑定接纳时的代际，在写路径复查，丢弃恢复前入队的帧和迟到回调。健康检查和授权的恢复记录查询可用，重复恢复由原入口返回 `409`。加密校验失败用 `422`，确认未提交的执行失败用原 `500`，结果不明用 `503`。界面在断网或本地请求超时时从原记录重查，配置请求被维护挡住时仍能单独查记录。只有核实未保存后才显示原记录保留。权限变化后按现有登录和鉴权重新访问。
- **连接、截止和凭证。** 同一数据库配置新建 `pg.Client` 并持数据库级会话独占锁。原生与逻辑各在这条物理连接上运行一次 `BEGIN`，清理、回放、缺失迁移和审计成功写入同事务。专用事务明确控制超时、`search_path`、`row_security` 与 `synchronous_commit=on`，结束销毁连接。接纳时以单调钟固定每次默认 10 分钟预算，工作截止 9 分 45 秒，留 5 秒清理、10 秒核验。锁等待单次至多 5 秒且受余量约束。按 02 §6.6 可在启动时经实测调整有限总预算。事务前在 `running` 审计行持久化预检摘要、大小及待核验标记，事务内同 UUID 转 `success`。正常确认成功或确认回滚后清理并开放。回执不明时由独立限时控制连接等待同一锁，查 UUID、摘要及迁移清单，`success` 且证据一致时确认保存。锁已取得且同一凭证仍为 `running` 时确认未提交并记失败。证据缺失或控制连接不可用时继续关门，可由启动或原记录查询再次核验。启动先找待核验凭证，再放行迁移、对账和调度，新库无备份表走正常初始化。PGlite 用独占引擎结束事务后核验，持久库重启后续查同一凭证。PDF 草稿行在恢复事务内清理。
- **验收。** 在隔离真库分别截住 `COMMIT` 发送前、服务端已提交但客户端未收回执、回滚确认前及控制连接不可用，观察三态、持久审计、仅主人可读、重复恢复 `409`、锁释放与重启可续查。再用持锁、依赖迁移失败、连接中断和可取消路径确认写入、草稿行、关键序列、迁移及约束随事务一起提交或保全。模拟旧 WS、在途 PDF 与后台回调迟到，核对恢复前后的库、通知和权限。M1-A/C 复核正常聊天历史的卡片与回答、旧草稿的访问门禁及失败回退，M2-C 验家人取备份记录和收件箱均拒绝，零相关实时帧。隔离库对比恢复前后同一共享池 backend PID 的 `statement_timeout`、`lock_timeout`、`row_security` 与 `search_path`，另记录恢复 PID。原界面点选虚构备份演示正常、空态、未提交及待核验。
- **验证。** 目录 `.`。`[待核实] [自动]` `npm test -- --project node-suites --maxWorkers=1 apps/server/tests/backupService.test.ts apps/server/tests/backupRestoreMaintenance.integration.test.ts` 用 PGlite 验证含持久库重开的逻辑分支。`[待核实] [自动·需授权]` 配置隔离 `NBOT_DISPATCH_TEST_POSTGRES_URL`，以 PostgreSQL 16.13 复跑同一命令，且锁、事务及回执专属场景全部实际执行。`[待核实] [自动]` `npm test -- --project web-suites apps/web/tests/backupCard.test.tsx` 验原入口、断线查证与文案。均须退出 0，逐项记录处于维护时的接口结果和三态证据。

### S12 · 大归档分段恢复与连接隔离（第 3 步，R2-11）

- **结果、范围与依赖。** S11 的维护、专用连接与提交核验通过后，继续在 `0052` 的完整应用上接入有界归档处理。主人从同一设置页可完成大归档恢复，并在确认失败后继续使用原来的聊天。S12 本身可启动、生成两种备份并恢复当前支持的版本，给 S13 提供已实测的原生和逻辑恢复链路。
- **必读。** `.agents/rules/项目基线.md` §2、§4、§5.1、§5.5、§5.11。需求 `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §3.1.4～6、§6.1.1、§6.1.3。方案 `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` T-05、§4、§6.5、§6.6 全节、§7 的 R2-11 大归档与中断行。代码参考 `apps/server/src/services/backupService.ts` 的导出、远端对象读取，`apps/server/src/db/index.ts` 的 `applyPendingMigrationsInTx` 及 `deploy/Dockerfile.server` 的官方客户端。
- **文件边界（12）。** `apps/server/package.json`、`package-lock.json`。`apps/server/src/` 下 `app.ts`、`db/index.ts`、`db/backupRestoreConnection.ts`、`lib/crypto.ts`、`services/backupService.ts`、拟新增 `services/backupRestoreArchive.ts`、`services/backupRestoreSql.ts`。另计 `apps/server/tests/backupService.test.ts`、拟新增 `apps/server/tests/backupRestoreStreaming.integration.test.ts`、本计划。测试复用 `apps/server/tests/dispatchDatabase.ts` 的回环隔离，TLS 测试使用同一隔离集群与测试证书。

| 契约（`02` §6.6） | 字段或边界 | 类型与约束 |
| --- | --- | --- |
| 加密外层 | 魔数 | `NBOTBK01`，核对已有 SHA-256 和 AES-256-GCM 认证标签后才解包及调用归档工具。 |
| 备份信封 | `format` | `'pg_custom' \| 'nbot_logical_v1'`。原外层和格式保持兼容。 |
| 备份信封 | `exportedAt` | `string`，既有导出时间字段。 |
| 原生备份信封 | `pgDumpBase64` | `string`，解码后的压缩归档限 256 MiB，外层按 Base64、JSON 和 gzip 的合法上界留空间。 |
| 逻辑备份信封 | `tables` | 既有按表名映射来源行的对象，继续使用逻辑来源范围和格式。 |
| 归档迁移登记 | `filename` | 本地按序迁移文件名。预检是连续、唯一前缀，回放后完全匹配，补迁移后核对完整清单。 |

- **预检与分段回放。** 对下载、认证、解包和解码采用有界缓冲或私有加密暂存。固定调用 PostgreSQL 16 的 `pg_restore --list`，目录限 4 MiB、30 秒，只提取 `_nbot_migrations` 数据做前缀预检，按本地文件数及列宽限制元数据。校验目录、对象、模式、版本和必需表。保留 `backup_configs`、`backup_runs` 及其附属对象。预检后执行固定参数的 `pg_restore --clean --if-exists --no-owner --no-acl --file=-`，由增量词法分析识别顶层语句、引号、注释及 dollar quote，验证配对控制行，其他客户端命令、外部程序 COPY、归档自行提交及未支持语法一律拒绝。保留 UTF-8 跨块状态。真实 COPY 数据按字节查结束行，保留长行、转义和 CRLF，锁定纯 JS `pg-copy-streams`，上下游用 `pipeline` 回压，缓冲量级 64 KiB。单条普通语句超过 1 MiB 用私有加密暂存，并在同一专用 Client 以正确 UTF-8 帧长度分块回放，等待实际结果和 `ReadyForQuery` 再切换到下一语句或 COPY。测试覆盖 TLS。容量按真实协议上界与临时空间控制，1 MiB 仅触发暂存。
- **提交与清理。** 按 S11 的工作截止和维护门清理故障。回放读取、移交、数据库响应和 `pg_restore` 正常退出都要确认。过滤归档里的各类超时设置，按剩余时间在事务内设 `statement_timeout` 和 `lock_timeout`，COPY 在途由数据库设置与外层单调截止共同约束。补迁移前显式切回 `public`，只允许归档改变本次重建的序列。失败或取消时限时停流、回收子进程、尝试取消数据库执行和回滚。超过清理期限即销毁传输并等待确认旧事务退出，之后按 S11 核验是否开放。两种格式继续排除 PDF 草稿，存在的临时草稿在事务内清除。暂存使用进程内密钥、限权目录，完成、失败与重启都清理。诊断仅记录阶段、错误枚举、耗时和计数，子进程错误流持续抽走并至多保留 2 KiB 作脱敏归类。
- **验收。** C-B04 走 PostgreSQL 16.13 真 Hub、`pg_dump`、加密备份和本机隔离对象目标，经原恢复入口读回压缩不超 256 MiB、实际 COPY 展开超过 256 MiB 的归档。匹配行数、稳定摘要、迁移版本和序列，分别记录输入暂存及回放阶段的 Hub/子进程峰值 RSS，扩大展开数据后回放缓冲仍有界。真实执行超过 1 MiB 的合法普通语句，采集字节计数、回压和 TLS 证据。另跑假 COPY 字样、跨块 UTF-8、长行、终止行及普通语句混排，缺失终止、断流或子进程非零退出按 C-I01 回退，确认库快照、池同 PID 四项设置、独立恢复 PID 及资源清理。M1-A/C 复核原聊天卡片与授权，恢复后没有可引用的旧草稿。跑逻辑旧版及原生 `0049`～`0052`、同版、未来版本和损坏回归，供 S13 在此基础上加验 `0053`。
- **验证。** 目录 `.`。`[待核实] [自动·需授权]` 配置回环 PostgreSQL 16.13 测试入口及 TLS 夹具，核对 `pg_dump --version`、`pg_restore --version` 后运行 `npm test -- --project node-suites --cache=false --maxWorkers=1 --testTimeout 720000 apps/server/tests/backupRestoreStreaming.integration.test.ts apps/server/tests/backupService.test.ts apps/server/tests/backupRestoreMaintenance.integration.test.ts`。须退出 0 且大归档、长 SQL、TLS 及中断场景实际运行，附原始大小、摘要、耗时、峰值和连接证据。`[待核实] [自动]` 用 PGlite 执行 `npm test -- --project node-suites --maxWorkers=1 apps/server/tests/backupService.test.ts apps/server/tests/backupRestoreMaintenance.integration.test.ts`，逻辑兼容场景均通过。

### S13 · `0053`、兼容备份与「需要你」索引分页（第 3 步，R2-11/12）

- **结果、范围与依赖。** S12 通过后，承接 S4/S5 现有待办与最近动态，复用 S6 界面。主人升级或恢复备份后可以打开正确的清单、展开分组继续翻页。推出同一个发布单元，包含 `0053` 迁移、Drizzle schema、两种备份的读写兼容，以及分组读取、写入、失效和重建。两张派生表和源事件索引随片生效，PDF 仅预留两个可空列。模块以历史归档恢复后的首屏和真实分页构成闭环。
- **必读。** `.agents/rules/项目基线.md` §2、§4、§5.5、§5.9、§5.11、§5.14。需求 `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.2、§4 D-04～D-06、§6.1.3、§6.2。方案 `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` T-06、§5.3 全节、§6.2、§6.4～6.5、§6.6 的「有界执行与同一事务的写入顺序」第 1、5 条、§7 的兼容、语义并发及性能三行。实现起点为 `apps/server/src/services/codeAttention.ts` 的来源入口、`advanceRevision`、分批对账以及现有列表、展开和计数。
- **文件边界（20）。** 拟新增 `apps/server/drizzle/0053_code_attention_groups.sql`。`apps/server/src/` 下 `db/schema/chat.ts`、`db/schema/code.ts`、`app.ts`、`routes/codeAttention.ts`、`routes/code.ts`、`routes/codeApprovals.ts`、`services/codeAttention.ts`、拟新增 `services/codeAttentionGroups.ts`、`services/backupService.ts`、`services/backupRestoreArchive.ts`、`services/codeProjectRevocations.ts`、`ws/workerHub.ts`、`services/codeDispatchState.ts`、`services/codeRecovery.ts`、`services/codeSendDispatcher.ts`。另计 `apps/server/tests/backupService.test.ts`、`apps/server/tests/codeAttention.integration.test.ts`、拟新增 `apps/server/tests/codeAttentionPerformance.integration.test.ts`、本计划。迁移历史文件及 S6 界面测试直接复用。源状态写入通过已接入的公用入口集中更新，实查新增旁路时按下方的文件边界规则处理。

| 契约（`02` §5.3、§6.4） | 字段 | 类型与约束 |
| --- | --- | --- |
| `code_attention_group_cache_meta` | `owner_user_id` | `UUID` 主键，引用 `code_attention_owner_state` 并级联删除。 |
| `code_attention_group_cache_meta` | `source_revision` | 非空 `BIGINT`，对应同一账号的源状态版本。 |
| `code_attention_group_cache_meta` | `generation` | 非空 `BIGINT`，完整重建替换到新一代。 |
| `code_attention_group_cache_meta` | `dirty` | 非空 `BOOLEAN`，脏表必须先在锁内复查、更新。 |
| `code_attention_group_cache_meta` | `recent_unread_count` | 非空 `BIGINT`，同一投影版本的近期未读来源条数。 |
| `code_attention_group_cache_meta` | `valid_until` | 可空 `TIMESTAMPTZ`，含已忽略或免打扰隐藏动态的最早到期时点，无有效近期动态时为空。 |
| `code_attention_recent_groups` | `owner_user_id` | `UUID`，复合主键首列，引用整理状态并级联删除。 |
| `code_attention_recent_groups` | `anchor_id` | `UUID`，复合主键次列，取当前组首条来源 ID。 |
| `code_attention_recent_groups` | `code_session_id` | 非空 `UUID`，读取时校验当前会话和权限。 |
| `code_attention_recent_groups` | `kind` | 非空 `VARCHAR(24)`，限定 `failed`、`disconnected`、`aborted`、`root_completed`。 |
| `code_attention_recent_groups` | `first_at` | 非空 `TIMESTAMPTZ`，组首发生时点，保留库精度。 |
| `code_attention_recent_groups` | `last_at` | 非空 `TIMESTAMPTZ`，末条发生时点，`first_at <= last_at`。 |
| `code_attention_recent_groups` | `source_count` | 非空 `BIGINT`，大于 0。 |
| `code_attention_recent_groups` | `unread_count` | 非空 `BIGINT`，在 0 与 `source_count` 之间，含两端。 |
| `code_attention_recent_groups` | `generation` | 非空 `BIGINT`，与读到的整理状态同一代。 |
| `chat_pdf_drafts` | `attempt_id` | 可空 `UUID DEFAULT NULL`，无回填。 |
| `chat_pdf_drafts` | `publication_sealed` | 可空 `BOOLEAN DEFAULT NULL`，无回填，双空按旧版语义读取。 |
| 列表和分组 | `limit` | 缺省 30、最大 100，索引取 `limit+1` 判断是否还有后页。 |
| 列表和分组 | `cursor` | 可选不透明字符串，限定账号、视图、会话和当前版本。有效期至多 10 分钟，遇到更早到期时点从其截止。 |
| `CodeAttentionListDto`、分组请求、`CodeAttentionChanged` | `revision` | 十进制 `string`，恢复后推进到至少替换前与归档版本较大值再加一。旧分页按原 `409 ATTENTION_CURSOR_STALE`。 |
| `CodeAttentionGroupDto` | `id` | `string`，当前快照的组首事件 UUID。 |
| `CodeAttentionGroupDto` | `cursor` | `string \| null`，分组内续页使用来源排序键。 |
| `CodeAttentionChanged` | `affectedIds` | `string[]`，至多 100，普遍失效或到期时为空数组。 |
| `CodeAttentionChanged` | `refetchAll` | `boolean`，可见性、到期和批量回填发 `true`。 |

- **分组与分页。** 权威源为事件、账号状态、启用时点和原事项的可见性。按主人、会话、类别分区，以 `(occurred_at,id)` 升序、组首锚定十分钟，恰好十分钟含在该组，同刻 UUID 决定顺序。按 §6.4 建账号及单会话的 `(last_at,anchor_id)` 倒序列表索引、分区首锚搜索索引和源事件部分索引，组表只持对整理状态的外键。先点查 `(owner_user_id,anchor_id)` 再按来源的时点和 UUID 查展开，预览由 `LATERAL` 按组限量，待办和已忽略走源事件索引。列表、预览、展开复查当前主人、项目、会话权限和归档截止。动态未读取同版汇总，待办量核对原审批、提问状态，包含被忽略的有效待办。免打扰保留待办和原读态。保留公开 DTO 字段及现有铃铛入口。
- **失效和锁序。** 回填、原待办与运行业务写、读态、忽略/撤销、结清、归档/取消、删除、撤权、免打扰一旦改变来源、可见性或收件箱响应状态，就在来源事务推进 `revision` 并更新派生数据或持久标为 `dirty`。遗留跨事务投影先在原事务标记失效，再由对账读取已提交来源。锁序先会话、原事项和来源，再按 ID 取账号版本锁，取账号锁后只读一致来源快照及写派生行。尾部追加走最后一组，读态更新组内计数。迟到、删除首锚、忽略等改动从最早受影响组向后计算，越过最后变动源后遇到相同旧锚且后续来源未变才复用。使用固定批次，重建失败给可重试的中文错误。读取在可取共享行锁的短 `REPEATABLE READ` 事务中用同一版本、同一 DB `clock_timestamp()` 检查列表、组和计数。`valid_until` 等号即到期，已忽略视图也按时失效。读到到期、脏或版本不符，先结束读快照，再按原锁序重建并提交新版本，随后才给旧游标 `409`。请求并发复查、快照冲突有限重试，返回前再核对最早到期。发布失效信号仅到匹配账号及角色的主人，原客户端重拉首屏和计数。
- **发布和恢复。** 原生保留两表定义，导出排除两表数据及 PDF 草稿数据，继续排除备份配置与审计表及其附属对象。逻辑只导出权威表，保留 `code_attention_events`、`code_attention_owner_state`、`code_attention_meta`、`code_session_context_cache` 的读态、忽略、免打扰、启用时间、扫描与读证据。原生预检增加 `0053` 两表对账，事务按逆依赖精确先处理分组、整理状态再处理既有依赖，以 TOC（归档的对象目录）过滤两表与草稿的数据，保留定义。逻辑事务先清派生行和草稿，再恢复权威数据，缺旧元数据补齐。两种格式均忽略旧应用归档夹带的派生行。原生按真实缺项补 `0050`～`0053`，核对完整清单、表、列、索引与约束。两路均在提交前对账权威源、重建、推进版本作废旧游标，与恢复确认共同提交。启动空库和旧库重新升级时先对账再重建后开放，包括无来源的有效空投影。应用退回旧版时保留表、列和索引，`0053` 归档由认识该迁移的 Hub 恢复。按 §6.5 暂停 Code 派发、对账排除任务、排空 PDF 后回退。重升强制重建。
- **验收。** E-B04、E-I01 在 PostgreSQL 16.13 用实际迁移截止生成 `0049`/`0050`/`0051`/`0052`/`0053` 原生归档，覆盖同版、由回退旧应用生成的含派生行归档、未来和损坏归档、兼容依赖和重建故障。两种数据库跑空库、`0049` 和 `0052` 升级、旧逻辑缺键、现版逻辑排除派生行，逐名校验迁移顺序与全清单，重复迁移为空。`0052` 升级样例在迁移前留一条有效可读 PDF 草稿，迁移后验证两列双空、本人仍能读取和绑定、他人仍拒绝。恢复样例保留历史聊天、读态、忽略、免打扰和扫描证据。恢复后草稿为空，旧游标失效，首屏取权威结果，缺旧来源的条目按 §5.3 的可核实范围承接。注入重建故障后核对业务摘要、序列、约束、草稿和版本登记，确认保全恢复前快照并按 S11 核验审计结果。
- **黄金样例与性能。** E-I02 用真实 API 和运行状态机写入条目，与按顺序遍历的参考结果逐组比较首锚、成员和未读。M2-A 正常网络下真三端在服务端确认后 5 秒内重取一致结果，打开清单保持读态，审批双端一胜，提问处理后归零，旧源重放不复活。M2-B 按 09:00、09:06、09:11、另一会话 09:07 展开，忽略与撤销可见，失败的恢复保留而成功只结清相关会话。覆盖同刻 UUID、恰十分钟、迟到插入、删除首锚带动后续组、跨类型、七天等号、免打扰和已忽略。两个翻页请求中穿插写入、撤权或跨到期时点，旧页 `409`，同版本无重复遗漏，新写入不会被重建覆盖。M2-C 家人零列表、数量、详情、状态改动和实时帧。PG 16.13 经真实入口分别造 5,000 和 10,000 条，覆盖高密单分区及多会话、多类别、多组。保存实际查询路径的列表、预览、展开、待办、忽略、计数 `EXPLAIN (ANALYZE, BUFFERS)`、扫描行数与循环、首屏/续页/详情 p50/p95。热查询按索引限页且目标为毫秒级，单独记录冷重建、到期和普通追加、数据分布及硬件。PGlite 复核功能和迁移。
- **验证。** 目录 `.`。`[待核实] [自动]` 按 PGlite 执行 `npm test -- --project node-suites --maxWorkers=1 apps/server/tests/backupService.test.ts apps/server/tests/codeAttention.integration.test.ts apps/server/tests/codeDispatchMigration.test.ts apps/server/tests/codeContextScan.integration.test.ts apps/server/tests/chatPdfDrafts.integration.test.ts`。`[待核实] [自动·需授权]` 配置隔离 PG 16.13 的 `NBOT_DISPATCH_TEST_POSTGRES_URL`，复跑同一命令，再执行 `npm test -- --project node-suites --cache=false --maxWorkers=1 --testTimeout 900000 apps/server/tests/codeAttentionPerformance.integration.test.ts apps/server/tests/backupRestoreMaintenance.integration.test.ts`。须退出 0，迁移、归档、并发和两个数据量的性能用例实际执行。有当前切片的表、索引、约束、执行计划、时延、三态和恢复证据。`[待核实] [自动]` `npm test -- --project web-suites apps/web/tests/codeAttentionInbox.test.tsx apps/web/tests/codeAttentionApp.test.tsx`，验证过期重取、前台同步和 M2-A/B/C。历史迁移断言保留精确顺序及实际表结构检查。

### S14 · PDF 上传决议、重启及公开链接回归（第 4 步，R2-9/10）

- **结果、范围与依赖。** 等 S13 的 `0053` 发布单元通过，再复用 S11 维护门并接续 S1/S2/S3 的 PDF 上传、发送和页面提示。有效 PDF 可以问答，超时后的草稿无法再读出可发送结果，成功后若在封存前重启，提示中断并允许重新选文件。含图公开 PDF 可继续提取已有文字。使用现有 `worker_threads`、`pdf-parse` 和 `pdfjs-dist`，解析资源限于已批准的 JS 能力边界，详见 §5。
- **必读。** `.agents/rules/项目基线.md` §2、§5.1、§5.2、§5.5、§5.11。需求 `.docs/NBot/01-NBot-一期半成品补齐-需求说明.md` §2.3、§3.1、§4 D-01～D-03、§6.1。方案 `.docs/NBot/02-NBot-一期半成品补齐-方案设计.md` §4 Q-04、§5.2 的「上传、临时持有和交付」及第 3、4 步交接、§6.1、§6.4 的 `chat_pdf_drafts` 新列、§6.5、§6.6 的维护与清理、§7 的 M1 与回修 PDF 行。公开 PDF 兼容复用 `apps/server/src/services/chatLinkReader.ts` 与 `apps/server/tests/chatLinkReader.test.ts`。
- **文件边界（13）。** `apps/server/src/` 下 `app.ts`、`routes/conversations.ts`、`services/chatPdfDrafts.ts`、`services/chatPdfReader.ts`、`services/chatPdfReaderThread.ts`、`services/chatLinkReader.ts`、`services/groupOrchestrator.ts`。`apps/server/tests/` 下 `chatPdfDrafts.integration.test.ts`、`chatPdf.integration.test.ts`、`chatPdfFixture.ts`、`chatLinkReader.test.ts`、拟新增 `chatPdfPublication.integration.test.ts`。另计本计划。沿用 S13 列和既有前端、远程地址访问和模型权限守卫。

| 契约（`02` §5.2、§6.4） | 字段或状态 | 类型与约束 |
| --- | --- | --- |
| `chat_pdf_drafts` | `attempt_id` | 可空 `UUID`，新上传写唯一尝试 ID，旧版双空行按旧成功状态兼容。 |
| `chat_pdf_drafts` | `publication_sealed` | 可空 `BOOLEAN`，新上传初始 `false`，仅同一次成功决议可写 `true`。 |
| `chat_pdf_drafts` | `text_ciphertext` | 可空 `BYTEA`，超时、撤销或重启中断按尝试身份清理未封存密文，绑定事务消费。 |
| `chat_pdf_drafts` | `expires_at` | `TIMESTAMPTZ`，未发草稿最多 30 分钟，到时立即阻止读取和绑定。 |
| 本次上传内部决议 | 决议状态 | 从 `pending` 仅一次转成功或超时，基于收完整文件后 10 秒的单调时间，包含等待数据库提交回执。 |
| `ChatPdfDraftDto` | `status` | 既有 `PdfReadStatus`，未经确认的 `readable` 不能对外发布或绑定。 |
| `ChatPdfDraftDto` | `failure` | `PdfFailure \| null`。超时仍为 `504 PDF_TIMEOUT`，重启发现未封存的新行按 `PDF_INTERRUPTED`。 |
| `SendMessageReqSchema` | `pdfDraftId` | 可选 UUID，绑定前与锁内核对尝试、权限、有效期、取消及已绑定状态。 |
| `ChatMessageDto` 的消息元数据 | `pdf` | 可选 `ChatPdfCardDto`，重启保留已发卡片。 |

- **名额与决议。** 创建草稿事务移交前由请求释放本次名额，后台接手后在实际退出时释放。关闭和恢复一起等待启动中的事务及已移交任务，继续沿 S11 截止和清理路径。结果先落为未封存。收到明确提交回执且在期限内赢得成功决议后，同实例只向确切尝试开放，其他实例只信持久封存。成功决议才可按尝试 ID 和当前行条件封存，成功可见性的生命周期与上传名额分别收口。超时先关读与绑定，再条件擦除未封存的本次密文。迟到回执、更新失败或提交不明都不能成为发布证据。GET、重复 POST、准备发送和绑定统一校验同一决议及行条件。启动把未封存的新行按中断处理，已封存且有效的草稿按原规则可用，已发卡片与历史应答仍可查看。恢复前暂停上传与读取并排空资料持有者，事务内清空草稿。
- **解析与公开链接。** 保留本地 5,000,000 字节、50 页、10 秒、16,000 UTF-8 字节与扫描件图片提示。复用现有引擎的只读文本路径，合法且与文字无关的图像可跳过像素展开，识别不了或无法安全处理的流按现有中文失败处理。公开链接按原网络和体积门禁，回归 51 页、8,000 汉字与小于 1 MB 的带图样本读到标题，原地址和重定向校验照常执行。记录实际解析预算、取消与线程退出、进程 RSS、V8 外部内存和 `ArrayBuffer` 峰值，以及仍无法覆盖的引擎内部资源边界。
- **验收。** PostgreSQL 16.13 真库分别令两次创建草稿的提交失败，第三次仍可上传，随后关闭和恢复均能完成。阻住解析结果的实际提交回执过 10 秒，分别在 504 前后并发 GET、相同 ID 重复 POST 和发送，验证无 `readable`、无成功绑定、无新增消息和模型调用。放行迟到回执及立即重启后仍无法消费，密文最终清空。另验成功回执与封存之间重启变 `PDF_INTERRUPTED`（Q-04），封存后的正常草稿在 30 分钟内和权限有效时能发送，取消、撤权、到期、并发重复上传及恢复时的两类在途任务均正确收口。M1-A 实际替身模型只读低信任段，答东门 08:40，M1-B 授权点名助手答晚饭 18:30，另两类助手零调用。M1-C 复核跨人跨群、未知草稿及准备发送与绑定的拒绝和隐私，回原会话仍有权时可继续。核对旧行双空、发过的卡片、现行文本裁切及 ARM64 实际解析。
- **验证。** 目录 `.`。`[待核实] [自动]` `npm test -- --project node-suites --maxWorkers=1 apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/chatPdf.integration.test.ts apps/server/tests/chatLinkReader.test.ts`。`[待核实] [自动·需授权]` 配置隔离 PG 16.13 后执行 `npm test -- --project node-suites --cache=false --maxWorkers=1 --testTimeout 720000 apps/server/tests/chatPdfPublication.integration.test.ts apps/server/tests/chatPdfDrafts.integration.test.ts apps/server/tests/chatPdf.integration.test.ts apps/server/tests/chatLinkReader.test.ts apps/server/tests/backupRestoreMaintenance.integration.test.ts`，确认真实提交回执、重启和恢复用例实际执行。`[待核实] [自动]` `npm test -- --project web-suites apps/web/tests/chatPdf.test.tsx`，复核出错保留问题、重传和已发卡片。以上用例均须退出 0。`[待核实] [自动·需授权]` 在隔离 ARM64 环境执行 `docker build --platform linux/arm64 -f deploy/Dockerfile.server -t nbot-phase1-pdf-arm64 .` 和 `docker run --rm --platform linux/arm64 nbot-phase1-pdf-arm64 node -p process.arch`，期望退出 0 和 `arm64`。沿同锁文件复跑上述定向解析用例，用该镜像实际上传本地样例、读取隔离公开测试链接的含图样例，保留读出的文字和资源结果。`[待核实] [人工]` 在隔离 Web、Tauri 和安卓依 §2.3 点检选择、重试、群聊权限与历史卡片。

每个新增切片在 `.` 执行 `[待核实] [自动]` `npm run typecheck` 与 `git diff --check`，均退出 0 并对照本片文件清单回写 §2.1。批次收尾在 `.` 以 `[待核实] [自动·需授权]` 隔离 PG 16.13 跑 `npm test -- --cache=false --maxWorkers=1`，再以 `[待核实] [自动]` 执行 `npm run lint`、`npm run build`，要求退出 0 并按库、系统和用例标注实际覆盖及跳过项。文件估算包含测试和账本。超过 20 文件先调整 §5，只有能在 `0052` 独立启动、备份、恢复并通过相应断言的公共工作可前置。`0053`、相应 schema、兼容备份、分组读写及其关键验收同一单元通过后，再进入 S14。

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
| 2026-12-15 | S11～S14 | 回修顺序与 `auto` 已拍板（全自动接受推荐及对应代价）。按事项 10 e331/e333 修清 10 项真实缺陷并重新双轴复审。本文件同步其中第 3 步和第 4 步的验收与依赖。第 2 步已在 `74ddaab` 主管定向复验。 | 02 以 e364 验收的版本为准。01 延续原定稿。第 3 步在 0052 先验 S11、S12，再验 S13 全单元，之后 S14 启用。 | `已拍板(覆盖契约)` |
| 2026-12-15 | S1、S11、S12 | T-05 将原设置的恢复入口接入维护、专用连接、分段回放和持久提交核验。确认结果后开放业务，待核验用原记录及同一 UUID 继续对账。 | 执行以 §4 S11/S12 与 `02` T-05、§6.6、§7 为准，覆盖 S1 旧的恢复清理安排。 | `已拍板(覆盖契约)` |
| 2026-12-15 | S4、S5、S6、S13 | 按首条分组、索引分页、同事务失效与在线到期。`0053`、schema、原生/逻辑备份兼容及分组读写作为同一发布单元。 | 覆盖 S4/S5 既有聚合与翻页实现口径，S6 继续复用原界面及契约。见 `02` T-06、§5.3、§6.4～6.6 和 §7。 | `已拍板(覆盖契约)` |
| 2026-12-15 | S1、S2、S13、S14 | Q-04 获批按默认推进。第 3 步预留两列，第 4 步启用尝试身份和封存。成功已回包而未封存时遇重启，草稿显示中断并允许重传。已封存且有效的草稿及已发卡片按原权限使用。 | 覆盖 S1/S2 的可读草稿发布、绑定和启动清理条款。沿用 `02` §4、§5.2、§6.4、§7。 | `已拍板(覆盖契约)` |
| 2026-12-15 | S7、S9、S14 | e331/e333 批准两项实现局限。目录扫描使用现有 Node 文件能力，无法证实跨平台句柄身份的读取按已授权范围和部分未检查口径处理，无跨平台原生 C/Rust 插件。PDF 复用现有解析引擎和线程，可证实的解析路径按预算验证，独立系统进程配额及引擎内部所有分配点的硬上限超出这次承诺。跨机共享目录的物理身份只依据可信归属，路径相同仍须按同连接与实际授权判定。 | 审查保留这些证据边界。S14 仍需交付含图公开 PDF 读字、超时门禁和 ARM64 实际资源观察。适用依据为事项 10 e331/e333、`02` §4、§5.2、§5.4、§7。 | `已拍板(覆盖契约)` |
| 2026-12-15 | S11～S14 | 当前分支和 Node/npm 版本与基线存在 §1.1 所列差异。新条目初始态统一写模板的 `待开工`，首轮账本中自测通过与既有核验记录留档。 | 工作区基线沿用当前版本，按此次授权在 §1.1 记录差异。 | `仅记录(不改契约)` |
| 2026-12-15 | S11～S14 | Q-05 待核实，按默认推进。当前 PATH 未找到 PostgreSQL 客户端和 Docker。默认复用经授权的隔离回环 PostgreSQL 16.13、测试 TLS 和 ARM64 环境，PGlite 先验逻辑和迁移，三端实机另记。 | 按 §4 指定命令取新证据，记录实际版本、证据路径、跳过项与未验证项。 | `仅记录(不改契约)` |
| 2026-12-15 | S11～S13 | Q-06 待核实，按默认推进。恢复默认总期限 10 分钟，清理和核验按 02 预留。磁盘、内存及热查询实测值待拿到代表规模的真库结果。 | 按 `02` §6.6、§7 记录规模及硬件，实测后仅在 02 允许的范围内校准有限启动预算。 | `仅记录(不改契约)` |
| 2026-12-15 | S11 | S11 后端完成隔离验证：维护门与代际隔离、原生/逻辑专用连接单事务、数据库级会话锁、提交凭证核验与重启续查、权限与草稿/收件箱版本推进；按授权在系统临时目录独立子目录准备并核对 PostgreSQL 16.13 工具，测试后停止临时服务，工具不进入项目或分发。 | 02 原字节随 S11 本地存档；`apps/web` 两文件待前端工程师；未改动 `01`/`02` 契约及 §4 规划。 | `仅记录(不改契约)` |
