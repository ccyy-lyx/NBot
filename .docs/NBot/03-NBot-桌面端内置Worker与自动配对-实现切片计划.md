---
auto_code_review: {"batch":"desktop-bundled-worker-auto","protocol":"auto-review-v2","version":1,"modules":["M1","M2","M3"],"choice":"standard","source":"item 74 event e1075 (2026-12-22)","quote":"3 标准（推荐）· 采用两项推荐需求方案: 查目标行为、异常、相邻入口与跨模块回归，同一审查员分两次各审一轴"}
---

# NBot 桌面端内置 Worker 与自动配对实现切片计划

> **工作区根**：`.`（`desktop-bundled-worker` 的 Git 根目录）。下文路径均相对此根。
> **已确认执行模式**：`auto` 全自动。主管续行派单接受推荐拆分。审查选项由主人在 `e1075` 回答 `e1073` 的四选题。
> **Git 存档策略**：`slice-auto`，验证及脱敏通过后由阶段 4 执行者在 `feat/desktop-bundled-worker` 逐片本地存档。本批授权止于本地存档。推送、合并、部署均留待整批收口后由主管请示主人。

装好后，主人登录就能在原来的电脑状态入口认出本机。两台电脑同名也各接各的工作。退出、换账号或换中枢时，电脑会先停止旧工作。安装升级或中枢恢复后，仍能分清哪台电脑、哪件工作和哪份授权有效。

**锁定输入**。第 5 轮独立设计审查准许开工，DR-01～DR-09 已核销，待核销和新增均为 0。`02` 文首的待复核字样是较早轮次的记录，本批定稿状态按相同指纹的第 5 轮报告及 `e1092` 判定。`01` §5 无待裁决项。场景 AC-013 和 AC-027 的观察口径由锁定 `02` §4、§6.4、§7 收口。

| 输入 | 工作区相对路径 | SHA-256 |
| --- | --- | --- |
| 01 | `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` | `1DDCDE6E4D482CD0C5159A41B9DC4C7F03E08FFB822FA42A6E1554CE2F61E61D` |
| 02 | `.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` | `9C5C8A41D03A71007C8421731E0FE319C912BCA5313943F0D9A982E309BE8B2A` |
| AC | `.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md` | `E05265D3FA0DF351FBCEB492147D2FAF66C8B92FFF7EE5D646FF5D23EEBBF6BC` |
| DR | `.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` | `BC8DEAE60FB2AEE65B22A947FF4AE393E7821E4AF0F55EA464C91A9FB0B094A9` |
| 原型 | `.docs/NBot/原型/桌面端自动配对/prototype.html` | 三态演示，§3 重配等待以真实中枢确认验收 |

## 1. 环境实查与执行期禁区

### 1.1 仓库与验证命令实查

单 Git 仓 `.`，源码起点 `689aef73c60f9c6e876ee5247bb747db42e0208c`，实查分支 `feat/desktop-bundled-worker`，上游文档为工作区待归档材料。`apps/server`、`apps/web`、`apps/desktop`、`packages/shared`、`packages/worker` 均为同仓。实际现状为单连接 Hub、最新迁移 `0057`、Tauri `targets: all` 且没有随包 Worker 声明，均为本轮预期改动。基线 §2 桌面构建的目录与命令组合有漂移，根目录 `package.json` 定义 `build:desktop`，桌面子目录定义 `build`。计划使用根入口，基线刷新交主管裁决。

下表 `[已核实]` 表示在配置中核到入口，阶段 4 保存本批运行结果。真实专项使用隔离数据和测试账号。预计新增的测试文件在 §4 逐片注明。

| 编号 | 执行目录、命令或人工入口 | 通过标准、观测条件与负例 |
| --- | --- | --- |
| V1 | `.` `[已核实]` `[自动]` `npm run typecheck`、`npm run lint`、`npm run build` | 三个命令分别退出 0，Web、Hub、Worker 产物齐全。保留版本、结果与诊断，漏编目标或错误退出均失败。服务器构建保持 `linux/arm64`。 |
| V2 | `.` `[已核实]` `[自动]` `npm test`；定向执行 `npm test --` 后接 §4 指定文件 | 输出退出码、文件及用例计数、跳过原因。实际运行正反例，命中必需断言的跳过、空跑和纯 mock 对关键写路径均无效。 |
| V3 | `.` `[已核实]` `[自动]` `npm run db:migrate` | 连接经核对的隔离 PG16。保留迁移前后版本、原有行/归属和拒绝反例；验证 0057 对照、0058 正向及保表退版。出现目标不明、旧键可领、旧秘密可用或相邻有效键失效，停止。 |
| V4 | `.` `[已核实]` `[自动·需授权]` `npm run build:desktop` | Windows x64 Rust/Node 构建机。产出实际 NSIS `-setup.exe`，验证随包清单与必需资源。缺件、签名无效或默认保护拦截须记录实际结果。`cargo test --locked` 从 `apps/desktop/src-tauri` 执行 `[待核实]` `[自动]`，以命中 Rust 用例且成功为通过。 |
| V5 | `.` `[待核实]` `[人工]` 两台 Windows 候选包实机，隔离 Hub A/B、独立 CLI 和版本不符的对照 Worker | 至少一台无系统 Node、源码、全局模块、Worker 环境变量、外部助手或预装 WebView2；另备已配置助手和目录的样本做标记任务。记录安装包哈希与下载来源标记、签名发行者及时间戳、默认 Defender/SmartScreen 结果、组件和子进程树。关防护、开发态、仅查 `--version` 或没有第二台实机均不能顶替要求对应的证据。 |
| V6 | `.` `[已核实]` `[自动]` `python .agents/skills/wf-review/scripts/preflight.py --workspace . --repos . --mode module --plan ".docs/NBot/03-NBot-桌面端内置Worker与自动配对-实现切片计划.md" --module M1 --json` | 每模块以实录编号替换 `M1`，整批用 `整体` 并核对首模块实录基线及真实 HEAD。关联提测时追加 `--delivery` 指向对应快照。归档真实范围、变更清单和指纹。错头、错基线、受保护路径或过期证据不放行。 |
| V7 | `.` `[已核实]` `[自动]` `python .agents/skills/wf-ship/scripts/handoff_audit.py --workspace . --repos . --base 689aef73c60f9c6e876ee5247bb747db42e0208c --plan ".docs/NBot/03-NBot-桌面端内置Worker与自动配对-实现切片计划.md" --module-dir "../desktop-bundled-worker-review" --json` | 核对脚本识别的批次、双轴及本批提测/审查的路径和指纹。提测读 `test_ready`/`test_warnings`，发布读 `release_ready`/`warnings`（`ready` 同发布）。缺失、失败、未知或过期证据按实际保留；旧批报告和单轴通过均不充数。 |

### 1.2 本次执行禁区快照

- 遵守根 `AGENTS.md` §§一、三，`.agents/rules/通用工程与表达底线.md` §§4、6，`.agents/rules/风险识别与检查策略.md` §§1–4，`.agents/rules/项目基线.md` §§3–6。测试先注册再建项目，隔离 `NBOT_HOME` 与 Windows 用户状态。日志、响应、诊断、包、环境与工作记录均不保留可复用秘密，证据仅保留脱敏标识与断言。
- 禁止扩展目录权限、替其他安装接活、分发外部助手、改动工作流权威源或写入未获授权目录。远程与构建产物对外分发遵循本批本地授权。签名身份、Windows 实机、带下载来源标记候选包及默认系统保护为外部实测前提，主管确认相应环境和构建授权后取证。外部条件欠缺只登记受阻范围及原因。
- `0058` 在本批几个切片内逐步完善，隔离验证各切片从真实 `0057` 快照重新应用该切片版本。对外可用的成套候选以最终完整 `0058` 为准。退版保新增结构并验证真实旧程序，应用、安装器和数据代分别取证。
- §4 拟新增路径标「新」，所有列举路径各计 1，含迁移、锁文件与测试。边界外新增入口或路径须由主管先核对预算与覆盖。§2.1 单序列放行，同一时间只执行一个切片。
- `../desktop-bundled-worker-review` 是本批独立本地证据目录，保留 `审查/最新提测.md`、`审查/模块审查/M1.md` 至 `M3.md`、`审查/最新审查.md` 及证据。§2.3 记录这些实际路径。`V6 --delivery` 传对应相对路径。选择独立目录是因为仓内 `.docs/NBot/审查/` 已有其他批次的同名报告，仓内新增报告也会参与工作区指纹。开发存档在本分支，报告与证据保留在独立本地目录并随主管提测交接。

### 1.3 模块风险与检查要求

| 模块 | 参与仓库 | 风险及方案依据 | 场景与设计审查 | 审查深度 | 专项、共享调用方与提测边界 |
| --- | --- | --- | --- | --- | --- |
| M1 登录配对并认出本机 | `.` | AUTH-01、RACE-01、DATA-01、IO-01、FILE-01、TEST-01。`02` §6.1–4、§7。凭证安全、假在线、首次申请与回执乱序 | AC-001～005、010、016～023、028～029；DR-04、07、09 | 完整+专项 | 主管验设备 API、`/auth/me`、v3 握手和指定状态；Windows 单机装包、DPAPI、挂起首回执和 CLI 正对照。共享认证、Worker 入口与浮层。模块演示可独立装包、配对并核对本机上线；桌面执行入口在 M2 门禁全齐后才开放。 |
| M2 按电脑派活、停用和换身份停工 | `.` | AUTH-01、STATE-01、RACE-01、IO-01、DATA-01。`02` §6.1–4、§7。路由错机、离线失权、旧轮重复执行 | AC-006～017、023～028；DR-01～03、05～06、08～09 | 完整+专项 | 前置 M1 双轴放行。主管验真实直发/队列/RPC、撤销、许可和补证。双节点加 CLI、断网和迟到帧、权限三级、普通 Chat `/read`、原卡和通知。共享 `code*`、子代理、目录权限、AuthContext、收件箱。包内证据覆盖三条黄金样例，恢复引发的跨模块变体在 M3 复核。 |
| M3 成套升级、回退与恢复 | `.` | DATA-01、STATE-01、FILE-01、TEST-01。`02` §6.3、§6.5、§7。旧备份、旧队列、退版程序和安装器 | AC-005、008、009、016、019～023、026～029；DR-01、02、04、06、07、09 | 完整+专项 | 前置 M2 双轴放行。主管先验 PG16 真库切换、备份与失效入口；Windows 安装升级/断网卸载/失败恢复，原生与逻辑备份隔离试恢复。共享备份、旧 CLI、AuthContext、收件箱、原轮证据。最终同一候选重跑三条黄金样例、29 AC、9 DR，核对 M1/M2 到整批的实际范围与回归。 |

三个模块共同采用 `standard`。同一代码审查员在两个独立干净会话中分别执行需求验收轴和工程质量轴，模块及整体均各落结论。关注目标、失败、相邻入口、共享调用方、跨模块结果与上表强制专项。模块先由主管核验真实 API，随后才解锁本模块前端/Tauri 切片。每组结束先联调重编 NSIS，再完成双轴；两轴通过且范围对账后进入下一组。

## 2. 切片总览、6 态进度账本与断点续跑槽位

### 2.1 切片总览与进度账本

`待开工` 尚未开始；`进行中` 实现中；`自测通过` 本片新鲜验证通过；`待人工测试` 整批按规则达到人工提测；`已验收` 仅凭主人明确通过；`受阻` 前置证据或修复门未满足并登记 §5。

记号 G1、G2、G3 分别为 `01` §6 黄金样例 1、2、3。表中依赖为直接前置，M1/M2/M3 的 API 验收及模块双轴门见 §1.3。

| 编号 | 功能模块分组 | 切片标题 | 仓库/端 | 前置依赖 | 做完你能看到/点到什么 | 状态 | 验收证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 本机配对 | 主人能领用与找回自己的登记 | `.` Hub | 无 | 首次办理丢回执时查回同一台；家人看不到管理资料（AC-010、019） | 自测通过 | `5980ec47`，`evidence/M1/S1/`（PGlite 10/10，PG16.13 22/22） |
| S2 | M1 本机配对 | 确认本机连接 | `.` Hub/Worker | S1 | 本机握手通过才显示在线，客厅在线不能代报；旧 CLI 仍可连接（AC-003、016、020） | 自测通过 | `a8a298df`，`evidence/M1/S2/`（PG16.13+PGlite 33/33，M1 API 门已签） |
| S3 | M1 本机配对 | 桌面安全保存并管住本机进程 | `.` Windows/Worker | S2，主管验 M1 API | 主人登录后仅启一份，保存失败不启动，完全退出后进程消失（AC-004、005、022、028） | 自测通过 | `72b25d6f`，`evidence/M1/S3/`（`cargo test --locked` 36/36，Worker+bridge 11/11） |
| S4 | M1 本机配对 | 浮层认出这台电脑 | `.` Web/桌面 | S3 | 原入口看当前中枢、本机和错误原因；手机和浏览器登录不触发本机代理（AC-002、003、017） | 自测通过 | `5bcda96b`，`evidence/M1/S4/`（S4 21/21，全量 Web 73/73 729/729） |
| S5 | M1 本机配对 | 无系统 Node 也能从安装包上线 | `.` 安装器/Worker/Windows | S4 | 双击候选包并登录就认得本机，缺组件提示修复（G1 上线，AC-001、021、029） | 自测通过 | `f0305992`，`evidence/M1/S5/`（NSIS 333MB `7416f2e5…`，空 PATH + 8/8 负例，Rust 44/44） |
| S6 | M2 双机工作与停工 | 任务锁定原电脑和原登录 | `.` Hub | S5，M1 双轴通过 | 直发与入队记住目标；原资格失效后旧单不能换台执行（G2/G3，AC-007、027） | 自测通过 | `b95d2fd`，`evidence/M2/S6/`（PG16.13 6/6+30/30+50/50+47/47，0057→0058 幂等） |
| S7 | M2 双机工作与停工 | 审批、停止和恢复都指向同一电脑 | `.` Hub | S6 | A 离线时仍能浏览和改偏好；审批、目录、停止与子代理只指向原目标（AC-024～027） | 自测通过 | `7aeaa69`，`evidence/M2/S7/`（10/17 文件，PG16.13 5/5+59/59+24/24，旧调用对账） |
| S8 | M2 双机工作与停工 | 普通聊天从选定电脑读文件 | `.` Hub | S7 | 两台同名电脑有同名文件时，聊天只读选定那台；目标离线给出清楚提示（DR-03） | 自测通过 | `53eb305`，`evidence/M2/S8/`（6/6 文件，PG16.13 8/8+34/34，Worker 6/6） |
| S9 | M2 双机工作与停工 | 只停指定电脑并认得原停工记录 | `.` Hub | S8 | 停用书房后客厅能接活；书房回原中枢可查原轮结局（G2/G3，AC-008、013、027） | 自测通过 | `5691928`，`evidence/M2/S9/`（16/16 文件，PG16.13 71/71，27 样本过 M2 API 门） |
| S10 | M2 双机工作与停工 | 断网、到期和切换身份时停工 | `.` Windows/Worker | S9，主管验 M2 API | 退出和换中枢先停止旧进程；重连后只核对原任务，迟到结果不能复活（G3，AC-011～015、027） | 自测通过 | `fbdc7a4`，`evidence/M2/S10/`（13/15 文件，Rust 66/66×8 稳定，Worker 265/265） |
| S11 | M2 双机工作与停工 | 主人选目标、停用和明确重配 | `.` Web/桌面 | S10 | 从客厅停用书房；书房确认重配后先等待，认到自己的新连接才上线（G2，AC-007～010） | 自测通过 | `5e10feb`，`evidence/M2/S11/`（9/12 文件，定向 43/43，全量 Web 75/772） |
| S12 | M2 双机工作与停工 | 用候选包双机联调 | `.` 集成验证/Windows | S11 | 两台同名机和 CLI 各接自己的标记；旧单不重跑，原卡和通知保持各自归属（G1～G3，DR-06） | 自测通过 | `fb2f7e9`，`evidence/M2/S12/`（矩阵 6/6 PGlite+PG16，候选 NSIS `1a9d7a7e…`；注 S20 既存耗时抖动待裁） |
| S13 | M3 成套升级与恢复 | 带旧队列和旧备份升级、退回再升级 | `.` Hub/数据 | S12，M2 双轴通过 | 能查看旧键与正文，存疑输入不会被旧程序领取，原 CLI 项目仍可工作（DR-01、04） | 自测通过 | `4a35468`，`evidence/M3/S13/`（15/17 文件，PG16 往返 5/5+旧逻辑 6/6+原生触发器全过，M3 API 门已签） |
| S14 | M3 成套升级与恢复 | 恢复后明确重配，安装更新先停净 | `.` Windows/Worker/Web | S13，主管验 M3 API | 更新保留同一安装；中枢确实恢复删行时由主人确认重配；断网卸载只清本产品资料（AC-005、009、016、019、021） | 自测通过 | `f94b53f`，`evidence/M3/S14/`（12/12 文件，Rust 92/92，Web 75/785，`makensis 3.13` 通过） |
| S15 | M3 成套升级与恢复 | 同一最终安装包验证并交接 | `.` 整批集成/Windows | S14 | 候选包在普通 Windows 用户下通过首装、升级、回退和双机验收，留下可复测记录（G1～G3） | 自测通过 | `72ec634`，`evidence/M3/S15/`（NSIS `351d6ac3…` 含 hooks，PG16 全套+S20 `674ms`+Rust 92/92+Web 785/785；V5 双实机/签名待主人） |

### 2.2 断点续跑记录

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | `M3` + `整体` V5-WIN-02 前端 `e1190` 特批极窄收口（`62c399ae4513487561a10bef212d749d7ef0a154`，3 文件：`apps/web/src/App.tsx`、`apps/web/src/lib/codeStatusSource.ts`、`apps/web/tests/codeV5Win02.test.tsx`；父 `11ffe8e`；文档记录本次提交）：按主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮，仅修 `M3-SPEC-10` 与 `M3-ENG-09` 两处极窄前端缺陷——① `M3-SPEC-10`（`App.tsx` `handleCreateDraftSession`）：严格区分「未发被阻断/确定未被 Hub 接受」与「Hub 已返回成功或 `queued` 回执」；切机后才到的成功/`queued` 回执在同身份作用域下按原 `clientMsgId` 合并已提交事实（`applyCodeSendSuccess` / `retainServerQueuedCodeSend`+`applyCodeQueuedMessage`），绝不再把已接受正文写回可发送草稿（若该会话草稿恰为已接受正文则清空），且不抢切用户当前已选的电脑 B；仅 401 重放阻断或明确 4xx 拒绝（排除 408/429/`outcomeUnknown`）才保留未发正文供后续发送；网络/超时/5xx 结果未知保留原 `clientMsgId` 发送跟踪对账、绝不悄然落成新键草稿；自查相邻 `onSend`/`onRetryLast` 无第二处迟到成功/`queued` 回执误恢复草稿。② `M3-ENG-09`（`codeStatusSource.ts` `resolveRemoteCodeStatus`）：`devicesPromise` 先行 resolve 时立即核对已确认目标与手动目标（缺失/非 active/离线/`canDispatch !== true`）或设备列表格式无效，当场同步调用 `onPermitUnavailable` 撤销旧许可，不再等待挂起的 `summaryPromise`；已打开的 `LegacyProjectClaimDialog` 立刻禁用确认且 0 次 `/claim`、A 历史仍可读；恢复由当前代完整确认的状态响应重新赋予；真实空 `[]` + 在线旧 CLI 正例不误杀。③ 先红后绿：基线 `11ffe8e` 源码 + 新增 4 用例（`M3-SPEC-10` 成功迟到、`queued` 迟到、`M3-ENG-09` 引擎多变体、App 三变体）`4 failed / 32 skipped` → 修复后 `4 passed`；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58；Web 全量 **76 文件 / 826 用例**；`npm run typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑'` `apps/web/src` 与 `apps/web/dist` 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B）、`nsis-inspect` 405/405、`cargo test --locked` 113/113；重编候选 NSIS `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（333,515,381 B，`NotSigned`；`nbot-desktop.exe` 15,557,632 B `24f15eb7…`，嵌入新 Web 产物 `index-BpEDCdSz.js`/`code-workbench-C3Pcl44o.js`/`index-CsUR2-ih.css`；`worker.mjs` `dd0ad540…` 与 `bundle-manifest.json` `1c8642c4…` 未变）；根 `npm test` 在受测代码提交 `62c399a` 隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME` 实跑 exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1811 用例 1748 passed / 63 skipped，1465.96s）；证据 `evidence/V5-WIN-02/r12-frontend/`）；此前 V5-WIN-01、V5-WIN-02 各轮与 `OVERALL-ENG-01` 闭环见 E-M3-14～21，第 9 轮候选 `dd060e93…` 与 r11 候选 `93ded7f4…` 已被本轮候选取代；待主管安排独立复审与主人 V5 双实机签名验收 |
| 当前验收状态 | `待人工测试`（V5-WIN-01、V5-WIN-02 前后端各轮、第 8/9 轮复审回修、`OVERALL-ENG-01` 根 `npm test` 闭环、前端累计第 3 轮 `3623ce9` 与 `e1190` 特批极窄收口 `62c399a` 均完成；待主管安排独立复审；最新候选 NSIS `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`，333,515,381 B，`NotSigned`；Web 全量 76 文件 / 826 用例全过；根 `npm test` 在受测代码提交 `62c399a` 隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME` 下实跑 exit 0 / 0 failed（208 文件：207 passed / 1 skipped；1811 用例：1748 passed / 63 skipped，1465.96s）；`release_ready=false`，仍待主管安排独立复审与主人 V5 双实机与受信签名验收） |
| 批次审查选择与范围 | 文首 `desktop-bundled-worker-auto` v1，`standard`；M1 `fc0685ea…`、M2 第 2 轮 `1513b488…`、M3 第 5 轮 `80f815a9…`、整体第 5 轮 `dc4c559a…`（均 `delivery_matched=true`；上述报告基于 `d61f530`，不覆盖 V5-WIN-01、V5-WIN-02 前后端第 1 轮、第 8/9 轮复审回修及 `OVERALL-ENG-01` 闭环，待独立定向复审；不覆盖 V5-WIN-02 前端累计第 3 轮 `3623ce9`（6 文件）与 `e1190` 特批极窄收口 `62c399a`（3 文件），同待定向复审） |
| 当前关联审查报告状态 | `M1.md`、`M2.md`、`M3.md` 与整批 `最新审查.md` 已合稿归档（第 5 轮全批代码与自动化项清零，14/14 `MECH-SEC-01` 误报，保留外部 V5 待核实）；V5-WIN-01、V5-WIN-02 前后端各轮、前端累计第 3 轮 `3623ce9` 与 `e1190` 特批极窄收口 `62c399a` 待主管派独立审查/定向复审 |
| 本轮改动摘要与人工前置 | 本轮按主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮极窄收口，仅改 2 个前端生产文件 `apps/web/src/App.tsx`、`apps/web/src/lib/codeStatusSource.ts` 与测试 `apps/web/tests/codeV5Win02.test.tsx`（`62c399ae4513487561a10bef212d749d7ef0a154`，3 文件，父 `11ffe8e`；未改 `apps/server/`、`packages/worker/`、`apps/desktop/src-tauri/`、`useCodeSendQueue.ts`、`api.ts` 与安装器脚本）：① `M3-SPEC-10`：`handleCreateDraftSession` 首条消息成功/`queued` 迟到回执不再把已接受正文恢复为可发送草稿，按原 `clientMsgId` 合并已提交事实；仅确定未生效（401 重放阻断或明确 4xx 拒绝）才保留未发正文，网络/超时/5xx 结果未知保留原 `clientMsgId` 跟踪不落新键草稿；相邻 `onSend`/`onRetryLast` 自查无第二处。② `M3-ENG-09`：`resolveRemoteCodeStatus` 在 `devicesPromise` 先行返回时立即核对已确认/手动目标许可，缺失/非 active/离线/`canDispatch !== true` 或列表格式无效即当场调用 `onPermitUnavailable` 撤销旧许可，旧接管确认在汇总挂起期间即禁用且 0 次 `/claim`；恢复由当前代完整确认状态重新赋予，真实空 `[]` + 旧 CLI 正例不误杀。③ 先红后绿（基线 `11ffe8e` 源码 + 新增 4 用例 `4 failed / 32 skipped` → `4 passed`；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58；Web 全量 **76 文件 / 826 用例**）；`typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑'` src/dist 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9、`nsis-inspect` 405/405、`cargo test --locked` 113/113；重编候选 NSIS `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（333,515,381 B，`NotSigned`；`nbot-desktop.exe` 15,557,632 B `24f15eb7…`，嵌入新 Web 产物 `index-BpEDCdSz.js`/`code-workbench-C3Pcl44o.js`/`index-CsUR2-ih.css`；`worker.mjs` `dd0ad540…` 与 `bundle-manifest.json` `1c8642c4…` 未变）；根 `npm test` 在受测代码提交 `62c399a` 隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME` 实跑 exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1811 用例 1748 passed / 63 skipped，1465.96s）；`git diff --check 697eec8..HEAD` exit 0、脱敏 0 命中；此前各轮详情见 E-M3-14～21 |
| 已启用外部降级占位 | 无 |
| 下一轮续跑入口 | 主管安排定向复审（覆盖 V5-WIN-01、V5-WIN-02 前后端第 1 轮、第 8/9 轮复审回修、`OVERALL-ENG-01` 根 `npm test` 闭环 `4cbf475`、前端累计第 3 轮 `3623ce9` 与 `e1190` 特批极窄收口 `62c399a`；`M3-SPEC-10` 为 r11 新发现首轮修复，`M3-ENG-09` 为 `e1190` 特批第 4 轮；本轮为特批唯一 1 轮极窄收口，若仍未通过须按熔断/主管裁决，不得自行开始下一轮）→ 主人用新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` 在双机覆盖升级复测（既有 `phase=pending` 绑定经 `/ticket` 自动转 `active`，无需清库）→ 最终验收与授权 |
| 更新日期 | 2026-12-24 |

从第一次实际失败起按原编号追加事件。双轴同根因共享原编号，补证与实质回修分开。两次实质回修未过先攻坚，写根因、尝试、调用方和定向验证；第三次未过立即停机。只有风险策略 §1.2 五条证据齐备且主管登记，才允许延期确证的轻微缺陷。后续模块与整体核对累积影响，条件失效按原编号撤回延期。阶段 2 的 DR 作为验证输入，不预填为代码问题。

| 事件号 | 原编号 | 范围 | 动作 | 结果或原因 | 证据 |
| --- | --- | --- | --- | --- | --- |
| E-M1-01 | `ENG-01` | M1 §2.3 逐仓基线与审查索引 | 主管补证登记（计 0 次实质回修） | 已登记 M1 起点 `697eec828bcada5a8ee836d8da18325d844377ca`、HEAD `f0305992dfb49a6f77b2b3a030f58d23a4ce8bab`、52 路径、`dirty={}`、指纹 `fc0685ea…` 与 `M1.md` / `最新提测.md` 索引 | `../desktop-bundled-worker-review/审查/模块审查/M1.md` |
| E-M1-02 | `ENG-02` | M1/S5 发行签名与干净 Windows VM 实机安装链（V4/V5） | 按 `auto-review-v2` 风险策略 §1.2 登记外部前提延期（原轴 2 待核实结论保留，不宣称 release_ready） | **范围**：NSIS `-setup.exe` 与 `nbot-desktop.exe` 代码签名、Defender/SmartScreen、双真实 Windows 实机首装/登录配对/篡改修复/升级卸载。**依据**：开发机无受信代码签名证书与干净双实机 VM，已通过清单/SHA-256/清 PATH 自包含/8 条篡改负例与 Rust 44/44（S5 证据）。**责任人**：主人提供签名证书与实机环境，主管统筹 `NBot实施工程师`。**修复/验证时机**：`M3 / S14–S15`（V5）。**验证办法**：按 `03` V4/V5 实跑签名校验与双实机黄金样例 G1–G3；未完成前严禁标 `release_ready=true`。 | `../desktop-bundled-worker-review/evidence/M1/S5/README.md`、`M1-axis2.md` |
| E-M2-01 | `M2-ENG-01` | `workerHub.ts:2206` 桌面退出/许可失效冻结匹配 | 第 1 轮实质回修（`60ed1308`） | 拆分提交者失权与目标桌面失权；红→绿证实网页提交给 A 的任务在 A 退出/许可到期后正确冻结并可补证，B 连续工作不受影响 | `../desktop-bundled-worker-review/evidence/M2/R1-be/README.md` |
| E-M2-02 | `M2-SPEC-01` / `M2-ENG-02` | `workerHub.ts` 设备票桌面连接许可门 | 第 1 轮实质回修（`60ed1308`） | 强制所有设备票桌面连接持有本代已确认 `executionPermit` 才开放 `canDispatch`/派发/可执行 RPC；旧无许可仅允许连接/查询，CLI 正对照保持；PG16 7 文件 81/81 全过 | `../desktop-bundled-worker-review/evidence/M2/R1-be/README.md` |
| E-M2-03 | `M2-ENG-03` | `workerHub.ts` 同节点部分冻结提交后广播 | 第 1 轮实质回修（`60ed1308`） | 逐笔保全已提交快照并在退出/`finally` 发布；PG16 触发器红→绿证实第 2 会话回滚时第 1 会话 4 条广播仍发出，失效端仅收退出帧 | `../desktop-bundled-worker-review/evidence/M2/R1-be/README.md` |
| E-M2-04 | `M2-ENG-04` | `worker_supervisor.rs` / `worker_execution.rs` 停工落盘失败恢复 | 第 1 轮实质回修（`73a818ed`） | 新增 `ledger_finalize_stop_with_proof` 与 `PendingStopRecovery`，有界重试/重连重放，缺归零证据置 `unknown` 不伪造已停；Rust `cargo test --locked` 69/69 | `../desktop-bundled-worker-review/evidence/M2/R1-fe/README.md` |
| E-M2-05 | `M2-SPEC-02` | `App.tsx` / `AddWorkspaceDialog.tsx` / `desktopBridge.ts` 本机目录防回落 | 第 1 轮实质回修（`73a818ed`） | 桌面缺确定本机 `installId` 时主窗口与浮层均失败关闭并二次核验，零项目请求/零目录选择器；定向 56/56、Web 全量 75/782 全过 | `../desktop-bundled-worker-review/evidence/M2/R1-fe/README.md` |
| E-M2-06 | `M2-SPEC-04` / `M2-ENG-05` | `codeAttentionVisits.integration.test.ts:2228` S20 PG16 耗时 | 同环境对照证据（计 0 次代码回修，待第 2 轮复核） | 同机同 PG16.13 基线 `c1bdb4f1` 正式 run2 达 `3493ms`（FAIL）、诊断 `3424ms`（FAIL）；候选 `60ed1308` 正式 run3/4 为 `1190ms`/`644ms`（PASS）；`attention` 源码/测试零 diff，未放宽阈值 | `../desktop-bundled-worker-review/evidence/M2/R1-be/s20/` |
| E-M2-07 | `M2-SPEC-03` / `M2-ENG-06` | 仓外 `审查/最新提测.md` M2 逐路径对账 | 主管补证（计 0 次实质回修） | 即将按最新 `preflight.py` 全路径清单刷新并验证 `delivery_matched=true` | `../desktop-bundled-worker-review/审查/最新提测.md` |
| E-M2-08 | `M2-SPEC-05` / `M2-ENG-07` | M2 候选双真实 Windows 实机 G1–G3 与签名 | 沿用 `E-M1-02` 外部前提（保留原待核实，留 M3/S15/V5） | 本机无受信发布签名证书与两台物理 Windows PC；自动化矩阵、候选 `1a9d7a7e…` 自包含验证已存证，未标 `release_ready=true` | `../desktop-bundled-worker-review/evidence/M2/S12/README.md` |
| E-M3-01 | `M3-ENG-03` | `backupRestoreArchive.ts` / `backupRestoreSql.ts` 触发器精确白名单 | 第 1 轮实质回修（`5df7b3cf`） | `parseToc` 精确绑定 `worker_device_bindings_node_detach`，`RestoreSqlPolicy` 锁定规范 `CREATE`/`DROP TRIGGER` 全句并拒绝偏离；PG16 `restore` 6/6、`migration` 1/1、`maintenance` 10/10 | `../desktop-bundled-worker-review/evidence/M3/R1-be/README.md` |
| E-M3-02 | `M3-SPEC-05` | 退版前先撤销旧设备凭证完整往返实证 | 主管补证（计 0 次实质回修） | 隔离 PG16.13 单事务清未决票与全部摘要、`revision 1→2`、保 `bound_at` → 真旧 `0057` 零执行 → 再升 `0058` 旧凭证 `403`/旧票 `4001` 零新连接，CLI 正对照持续 | `../desktop-bundled-worker-review/evidence/M3/R1-be/s13-roundtrip-revoked-evidence.log` |
| E-M3-03 | `M3-SPEC-01` / `M3-ENG-01` | `installer-hooks.nsh` Robocopy 返回码分支倒置与旧版备份完整性 | 第 1 轮实质回修（`7c2fcf3a`） | 修复 `IntCmp`：`0–7` 成功、`>=8`/非数值失败；legacy 4 文件 SHA-256 快照与独立 `verify-restore` 校验，仅 exe 负例拒绝 | `../desktop-bundled-worker-review/evidence/M3/R1-fe/README.md` |
| E-M3-04 | `M3-SPEC-02` | `installer-hooks.nsh` 预停回执等待循环 | 第 1 轮实质回修（`7c2fcf3a`） | 修正循环真实 `Sleep 250` 至截止；700ms 延迟回执 `766ms` 通过、无回执 `30000ms` 超时并清残留请求与回执 | `../desktop-bundled-worker-review/evidence/M3/R1-fe/README.md` |
| E-M3-05 | `M3-SPEC-03` / `M3-ENG-02` | `main.rs` / `installer-hooks.nsh` 维护锁、启动门禁与原子切换顺序 | 第 1 轮实质回修（`7c2fcf3a`） | 普通壳启动参与维护锁并拦截 `prepared`/`replacing`/损坏态；原子写状态、先验证预停再替换、卸载持锁至清理完；Rust `96/96`、新 NSIS `aecf8152…`（405 资源/8 负例） | `../desktop-bundled-worker-review/evidence/M3/R1-fe/README.md` |
| E-M3-06 | `M3-ENG-05` | `worker_maintenance.rs:1514` EOF 多余空行 | 建议清理（计 0 次实质回修） | 已清理，`git diff --check 697eec8..HEAD` 退出 0 | `../desktop-bundled-worker-review/evidence/M3/R1-fe/README.md` |
| E-M3-07 | `M3-SPEC-04` / `M3-ENG-04` | `backupService.ts` 逻辑恢复切换后失败推进 `dataEpoch` | 已拍板对齐既有 S21 防重放契约（计 0 次代码回修） | 区分「切换前预检 422 拒绝：保原库与原代」vs「排空进入替换阶段后失败 500：业务数据全回滚，保留既有 S21 推进新代防旧会话重放（代价是失败后须重登）」；见 `03 §5` | `codeAttentionCompatibility.integration.test.ts:3955` |
| E-M3-08 | `M3-SPEC-03` / `M3-ENG-02` | `installer-hooks.nsh` + `installer-template.nsi` 卸载全流程持维护锁 | 第 2 轮实质回修（`e62e9560`） | `PREUNINSTALL` 持锁贯穿 `Section Uninstall` 删除主程序/405 资源/目录（失败即 Abort），`POSTUNINSTALL` 验净后清理专属资料并逐项检查返回值，最后删锁文件释放；6 项真实卸载探针 P1–P5 全阶段阻断普通壳重开 | `../desktop-bundled-worker-review/evidence/M3/R2-fe/README.md` |
| E-M3-09 | `M3-ENG-06` | `tauri.conf.json` + `installer-template.nsi` + `nbot-reinstall.nsh` 非破坏性 GUI 升版 | 第 1 轮实质回修（`e62e9560`） | 替换默认 `pages/reinstall.nsh`，定制页零 `Exec`/破坏卸载，所有 GUI 升版统一经 `PREINSTALL` 备份→`POSTINSTALL` 校验或完整回滚（407 文件哈希还原）；新候选 NSIS `823b3eea…`（405 资源/8 负例） | `../desktop-bundled-worker-review/evidence/M3/R2-fe/README.md` |
| E-M3-10 | `M3-ENG-02` / `M3-SPEC-06` | `installer-template.nsi` + `installer-hooks.nsh` + `worker_maintenance.rs` 卸载重试闭环 | 强制升级 `NBot攻坚员`（前端模式只读 `msg_70b4d377122d`）→ 第 3 轮实质回修（`2bcb29bb`，上限终结轮） | `PRECOMMITUNINSTALL` 验净并清资料（失败完整保留 `uninstall.exe` 与 Windows 卸载登记可二次原途径重试），`FINALIZEUNINSTALL` 最后删快捷方式/登记/`uninstall.exe`/空目录/锁文件并释放；22 项真实生成 Section 流程全过 | `../desktop-bundled-worker-review/evidence/M3/R3-fe/README.md` |
| E-M3-11 | `M3-ENG-06` / `M3-SPEC-07` | `installer-template.nsi` + `nbot-reinstall.nsh` + `worker_maintenance.rs` 升版提交边界与防改目录 | 同攻坚蓝图 → 第 2 轮实质回修（`2bcb29bb`） | `SetOutPath` 后移至 `PREINSTALL` 核验后；`VERIFYINSTALL`→`PREREGISTER` 快照→`WriteUninstaller`→`POSTINSTALL` 回读 `commit-install` 或完整回滚旧文件/旧卸载器/旧登记（fresh 失败保护用户预存文件且零登记）；统一探测跳过已有安装目录页并拒静默 `/D=` 改目录；Rust `102/102`、新候选 NSIS `50ebc169…` | `../desktop-bundled-worker-review/evidence/M3/R3-fe/README.md` |
| E-M3-12 | `M3-ENG-02` / `M3-SPEC-06` | 第 4 轮复审触发 3 轮实质回修上限熔断 | 停机登记报主人（严禁擅自派第 4 轮） | 22/22 常规占用二次重试与回滚全过；仅源码审出两处双故障边缘：① `FINALIZE` 先注销注册表再删 `uninstall.exe`，若后者恰被占用会丢系统入口；② 首次安装写登记前崩溃、重试换另一目录时未绑定原目录可能对新目录执行 `/MIR`。已挂「需要你」卡片请主人拍板 | `M3-axis1-r4.md`、`M3-axis2-r4.md` |
| E-M3-13 | `M3-ENG-02` / `M3-SPEC-06`、`M3-ENG-06` / `M3-SPEC-07` | 主人 `e1135` 书面特批第 4 轮极窄收口（5 文件 `89ba14cf`） | 第 4 轮特批实质回修（`M3-ENG-06/SPEC-07` 第 3 轮） | ① `FINALIZE` 暂存卸载器→先受检删卸载器/空目录→再注销登记（任一步失败补偿还原，用例 A/B 解锁沿 `UninstallString` 二次重试通过）；② `SwitchRecord` 绑定规范 `targetDir` 且 `PREINSTALL` 先恢复有效快照下的半写登记（用例 C 异目录 B 零触碰、用例 D/D2 双侧半写恢复、GUI 09c/09d 通过）；27/27 + GUI 4/4 + Rust `105/105` + 新 NSIS `4161a8e4…` | `../desktop-bundled-worker-review/evidence/M3/R4-fe/README.md` |
| E-M3-14 | `V5-WIN-01` | M3/S15 V5 实机：Windows 发布版逐字路径致随包 Worker 静默退出 | 第 1 轮极窄根因修复（`7cc43df`，4 文件） | 根因：Tauri 2.13.1 `app.path().resource_dir()` 返回 `\\?\C:\...`，看护器原样传入 `node.exe`/`worker.mjs`，`cli.ts` 入口比较 `fileURLToPath(import.meta.url)` 与 `argv[1]` 不相等→不进 `main()`、静默 exit 0→壳进 `worker_exited` 退避、界面显示离线。修复：① `worker_supervisor.rs` 新增纯函数逐字路径归一化（`\\?\UNC\`→`\\`、`\\?\<盘符>:\`→`<盘符>:\`；归一化后 UTF-16 码元 ≥260 保留原前缀；其他逐字/畸形形态原样），在 `set_resource_dir`、`resolve_bundled_worker_launch`（含维护校验共用入口）、严格策略入口与 `production_storage_root`（`cwd`/`NBOT_HOME` 来源）统一应用；② `packages/worker/src/cli.ts` 入口比较前归一化两端逐字前缀，再按平台 `resolve` 与 Windows 大小写归一比较；③ `verify-worker-bundle.mjs` 自检新增标准/逐字入口 `ticket.request` 与逐字 `--nbot-self-check` 工作流回归。先红后绿：修复前旧随包 `worker.mjs` 以 `\\?\` 入口 exit 0 且无输出；修复后逐字入口与逐字 node+entry 均进入 `main()` 并发出 `ticket.request`，逐字自检 workflow 正常；`cargo test --locked` 113/113、Worker 全量 39 文件 267/267 + Web 定向 2 文件 37/37、`verify-worker-bundle` 404 文件/8 负例全过、新候选 NSIS `554a8d75…`（333,499,745 B，`NotSigned`，`nsis-inspect` PASS）。全局排查无第二处传给 Node/Worker 的 `\\?\` 路径源；`phase=pending` 升级后经 `/ticket` 自动激活并 hello 绑定节点，无需清库 | `../desktop-bundled-worker-review/evidence/V5-WIN-01/README.md` |
| E-M3-15 | `V5-WIN-02` | 后端第 1 轮：旧 CLI 工作区接管 + 远程/设备状态契约 +「主力电脑」文案清理（`6fbf816`，19 文件） | 第 1 轮实现与自测（待主管安排独立代码审查/定向复审） | ① 新增 `POST /api/v1/code/projects/:id/claim`（body `{installId}`，仅主人，家人 403）；`POST /api/v1/code/projects` 支持 `claimLegacy?: boolean`，命中「无任何 `worker_device_bindings` 行的离线旧 CLI 节点同路径项目」且未确认时返回 409 `LEGACY_PROJECT_CLAIMABLE` + 顶层 `projectId`，确认后在目标节点授权门 + 单事务内原子改绑 `worker_node_id`，保留原项目 `id` 与历史 `code_sessions`；旧 CLI 在线、跨已配对桌面设备、目标 pending/revoked/离线/登录撤销/非本人、目标节点路径冲突均硬拒；两在线桌面并发接管恰好一 200 一 409；② `GET /api/v1/code/status` 无 `installId` 增加只读汇总 `onlineDeviceInstallIds`/`preferredInstallId`（按节点/安装号稳定排序），`online` 保持仅 CLI 语义、`?installId=` 严格单设备语义不变，无节点占位 `hostname` 改 `未连接电脑`；纯桌面在线（无 CLI）全链路实测通过；③ 服务端源码 `主力电脑` 清零并对齐既有测试断言（未删断言），前端待同步哨兵见契约文档；新增 `codeLegacyProjectClaim.integration.test.ts` 5/5（PGlite 5/5、PG16.13 5/5），PG16 关键回归 `workerDeviceMatrix 8/8`、`codeAttentionProtocol 11/11`、`workerDeviceRestore 6/6`、`codeAttentionVisits 22/22`（首跑 S20 时序抖动 1 失败，重跑 22/22）、`codeAttentionCompatibility 45/45`（首跑因后台任务超时 PG 被杀，重启 PG 后 45/45），`npm run typecheck` exit 0，脱敏扫描 0 命中（详见后端 README 与日志） | `../desktop-bundled-worker-review/evidence/V5-WIN-02/backend/README.md`、`../desktop-bundled-worker-review/evidence/V5-WIN-02/backend/api-contract.md` |
| E-M3-16 | `V5-WIN-02` | 前端第 1 轮：状态数据源/浮层位置/文案清理/旧工作区接管确认（`263249a`，42 文件） | 第 1 轮实现与自测（待主管安排独立代码审查/定向复审） | 先红后绿：新增 `codeV5Win02.test.tsx` 4/4（桌面本地只认 `?installId=` 与 `localOnline` 并自动刷新；远程自动选机/切换/发消息；`LEGACY_PROJECT_CLAIMABLE` 取消零 `/claim`、确认调用 `POST /api/v1/code/projects/:id/claim`）；Web 全量 76 文件 / 789 用例全过，`npm run typecheck` / `lint` / `build` 退出 0；`grep -rn '主力电脑' apps/web/src` 0 命中；重编候选 NSIS `43feb575…`（333,501,740 B，`NotSigned`）；`verify-worker-bundle --self-test --negative-tests` 9/9、`nsis-inspect` PASS、Rust `cargo test --locked` 113/113 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/frontend/README.md` |
| E-M3-17 | `M3-ENG-11` | 后端第 8 轮复审回修：旧 CLI 工作区接管竞争窗口与 PG16 屏障补证（`b0de29d`，2 文件） | 第 1 轮实质回修（前 0 轮；待第 9 轮定向复审） | 修复 3 处真实窗口：`/claim` 与 `claimLegacy` 先锁项目行并在锁内以 `FOR SHARE` 复核目标绑定与登录会话（提交前退登/换代返回既有 409 且归属不变）；旧 CLI 节点行 `FOR SHARE` 阻塞重连快照写入，重连后不再含已改绑目录；新增 `grantVerifiedClaimDirectory` 在已持节点授权闸内独立短事务二次复核后再发 `projects.add_dir`，已撤销则跳过补发。API 契约无变化；先红后绿（基线 4 failed / 4 passed / 5 skipped → PG16 13/13）；PGlite 8/8+5 skip；受影响 PG16 5 文件 66/66；`npm run typecheck`、改动文件 ESLint 退出 0；脱敏 `49f54e9..HEAD` 0 命中 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r9-backend/README.md` |
| E-M3-18 | `M3-SPEC-08` / `M3-ENG-09`、`M3-SPEC-09`、`M3-ENG-10`、`OVERALL-ENG-01` | 前端第 8 轮复审回修：切机迟到刷新/写绑定、执行许可门禁、弹层与模态焦点及整仓回归（`ec9724c`，13 文件；父 `b0de29d`） | 第 1 轮实质回修与补证（前 0 轮；待第 9 轮定向复审） | ① `refreshCodeWorkspace` 统一 `identityScope` + 单调 `requestSeq` + `selectionEpoch` 守卫并在所有状态提交前复核；手动切机/身份切换递增代次并清空已确认快照，添加目录/新建会话/发送/接管确认绑定当前已确认快照，接管两次 await 与 catch/finally 携带身份与确认实例守卫；② 远程展示在线与写门禁分离，仅同快照 `online===true && canDispatch===true`（旧 CLI 全局兼容回退除外）可写，待许可/未知时禁用新建会话、草稿提交、发消息与接管创建并展示「电脑已连接，正在确认执行许可，请稍候」，自动选机优先 `canDispatch===true`，`worker-devices` 失败只读；③ `WorkerStatusPopover` 打开聚焦首个可聚焦控件或面板、Tab 在电脑/操作间流转、Escape/外部点击/操作关闭后恢复触发按钮焦点；`LegacyProjectClaimDialog` 初始聚焦、Tab/Shift+Tab 陷阱、非忙碌 Escape 取消、关闭恢复触发焦点；④ 新增 7 个纯键盘/可控延迟回归用例，先红后绿（基线 7 failed / 4 passed → 11 passed），Web 全量 76 文件 / 796 用例全过；`typecheck`/`lint`/`build`/`build:desktop` 退出 0；`verify-worker-bundle` 9 负例、`nsis-inspect` 405/405、Rust 113/113；重编候选 NSIS `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`（333,516,365 B，`NotSigned`）；根 `npm test` 实跑 exit 1：208 文件（node-suites 132 文件 917/985 通过、5 失败、63 跳过；web-suites 76 文件 796/796 通过）、总 1713 passed / 5 failed / 63 skipped，5 失败均位于未改动的 `apps/server/tests`（`subagentOrchestrator` 2、`codeAttentionCompatibility` S21 1、`memoryIsolation` 1、`codeSendQueueAck` 1），`OVERALL-ENG-01` 未闭环 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r9-frontend/README.md` |
| E-M3-19 | `OVERALL-ENG-01` | 根 `npm test` 3 处后端确定失败闭环回修（`4cbf475`，5 文件） | 累计第 1 轮实质回修（前 0 轮；待第 9 轮定向复审） | ① `apps/server/src/services/subagentOrchestrator.ts`：`7aeaa69` 将旧 Hub 离线/未就绪快速门移入父锁内，创建子任务触发的后台补派在测试夹具离线时排队、锁内观察到恢复在线后抢在显式对账派发之前执行（`只读子任务可并行` 实得 0 期望 3）或在 P-05 停止后多派一帧；恢复旧 Hub（无 `captureCodeDispatchConnectionForNode`）入锁前快速门，生产 WorkerHub 不受影响；② `packages/worker/src/client.ts`：`revokeProject` 先主动中止在途轮次再判繁忙，轮次在 `beginStops` 落盘期间收尾后被误判空闲、跳过延迟清理确认而当场回报 `stoppedSessionIds`，致 `replay-revoke` 服务端缺 `workerCleanupPending`；改为撤权到达时冻结 `busyAtRevoke` 快照分类（繁忙目标恒走后台清理与精确 stopEpoch ACK）；③ `apps/server/tests/codeSendQueueAck.test.ts` 修既有竞态：重放撤权就绪态改为调用瞬间记录、重连场景空列表断言改为有界 `vi.waitFor`（原断言未删除/未削弱）；`apps/server/tests/memoryIsolation.test.ts` 以 `ws.connected`/`memory.extracted` 条件等待替代固定睡眠（原断言全部保留）；`vitest.config.ts` 新增 `timing-suites`（`sequence.groupOrder: 0`）独占先跑真实耗时预算 S21 套件、`node-suites`/`web-suites` 置 `groupOrder: 1` 并从 node-suites 排除重复；先红后绿（基线 `subagentOrchestrator` 2 failed/33 passed、`replay-revoke` 确定性失败、S21 负载下 1 项预算违规、`memoryIsolation` 漏收事件 → 各目标与整文件全过，S21 空闲 0 违规）；`npm run typecheck`、改动文件 ESLint exit 0；受影响 PG16 8 文件 104/104；根 `npm test` 隔离长路径 `TEMP/TMP`+独立 `NBOT_HOME` 实跑 exit 0：208 文件 207 passed / 1 skipped、1781 用例 1718 passed / 63 skipped / 0 failed（timing-suites 1 文件 28 passed/17 skipped、node-suites 131 文件 894 passed/46 skipped、web-suites 76 文件 796 passed）；`grep -rn '主力电脑' apps/server/src` 0 命中；`git diff --check 697eec8..HEAD` exit 0；脱敏本轮区间 0 命中；候选 NSIS `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e` 333,516,365 B 哈希未变 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r9-overall-test/README.md` |
| E-M3-20 | `M3-ENG-09` / `M3-SPEC-09`、`M3-ENG-10` | 第 9 轮定向复审回修前端第 2 轮：接管确认快照/许可同步复核、历史会话归属许可与浮层→模态焦点移交（`e4f8f2b`，10 文件；父 `0dbb624`） | 累计第 2 轮实质回修（前有第 8 轮 `ec9724c` 1 轮；仍待定向复审，若仍未通过须先派前端攻坚员方可开始第 3 轮） | ① M3-ENG-09/M3-SPEC-09 A：`LegacyClaimRequest` 固化打开瞬间 mode/scope/selectionEpoch，渲染期 `evaluateLegacyClaimTarget` 对照当前已确认快照复核（远程快照 installId 逐项一致且 `dispatchReady===true`；本地 `localOnline===true` 且本地目录目标 ready/installId 匹配）；目标失 `canDispatch`、`worker-devices` 失败未知、自动/手动选机切到 B 或作用域/代次变化时旧确认同步失效（弹窗内提示「目标电脑状态已变化，请重新确认后再接管」并禁用确认），`handleConfirmLegacyClaim` 发 `/claim` 前再次同步复核，任一不满足即阻断且 0 次请求；恢复后可重新确认；② M3-SPEC-09 B：以会话 `projectId ∈ 已确认快照 projectIds` 判定实际归属（`isCodeSessionOnTargetDevice` 供界面、`resolveCodeSessionWriteGate` 供提交）；切到 B 后仍可只读浏览 A 的历史会话，但发送/重试/入队/继续队首/自动排空/WS flush 及审批决议、回答提问、恢复、worktree、分叉、会话设置/模式/模型快选均按会话归属拦截（0 请求），界面提示「该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送」（`apps/web/src` 与 `dist` 均无「主力电脑」），切回 A 且 A 恢复 `canDispatch===true` 后自动解锁；③ M3-ENG-10：`WorkerStatusPopover` 新增 `suspendDismiss`，模态打开时关闭浮层、移除 document keydown Escape/mousedown 外点监听并跳过复焦；`LegacyProjectClaimDialog` 新增 `returnFocusFallback`/`confirmDisabled`/`targetNotice`，模态内点击不失焦、busy Escape `preventDefault`/`stopPropagation` 不关闭且焦点留模态内、完成/取消后经 `statusPopoverTriggerElement` 焦点回侧栏电脑状态触发按钮；④ 先红后绿：基线源码 + 新增 5 用例（4 组）5 failed / 11 skipped → 5 passed（整文件 16/16）；`codeAttentionApp.test.tsx` 1 行夹具为其会话补齐所属项目（未改断言）；Web 全量 76 文件 / 801 用例全过；`npm run typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑' apps/web/src` 与 `apps/web/dist` 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B、逐字入口、自包含）、`nsis-inspect` 405/405、Rust `cargo test --locked` 113/113；重编候选 NSIS `dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a`（333,507,589 B，318.06 MiB，`NotSigned`），`nbot-desktop.exe` 15,554,560 B `2d3e6d2c…`（`NotSigned`，嵌入新 Web 产物 `index-Bt0SMu0L.js`/`code-workbench-BvLqjGXA.js`/`index-CsUR2-ih.css`），随包 `worker.mjs` 1,068,011 B `dd0ad540…` 与 `bundle-manifest.json` `93,713 B` `1c8642c4…`（404 文件 / 112,087,769 B）未变；根 `npm test` 在受测提交 `e4f8f2b` 隔离长路径 TEMP/TMP + 独立 NBOT_HOME 实跑 exit 0：208 文件（207 passed / 1 skipped）、1786 用例（1723 passed / 63 skipped / 0 failed，1481.10s）；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r10-frontend/README.md` |
| E-M3-21 | `M3-SPEC-09` / `M3-ENG-09` | 前端累计第 3 轮（上限终结轮）：按主管派发攻坚蓝图 A1–A8 / B1–B6 收口跨 await 写路径与刷新许可解耦（`3623ce9`，6 文件；父 `05841ba`） | 累计第 3 轮实质回修（前有 `ec9724c`、`e4f8f2b`；待主管安排复审，第三次仍未通过即熔断停机） | ① A1–A8 写路径收口：`useCodeSendQueue` 入口与发送前守卫（`captureSendHeadGuard`/`captureEnqueueGuard`）、队列保留队首/`clientMsgId`/状态与零 POST；`onRetryLast` 固化作用域/代次/身份/目标指纹并复核送达回执；`handleCreateDraftSession` 校验已确认快照/响应/原目标，失权保留登记会话与正文草稿只读且零首发；`handleApplyCodeSettings` 阶段一/二守卫，失权零 PATCH 并提示「助手已切换，权限模式未保存」；目录选择器前后 `verifyLocalTarget` 校验，失权零目录 POST/不弹旧接管框，恢复携带本机 `installId` 授权一次；审批/提问最新卡片 ref 经 `resolveCodeSessionWriteGate` 归属门禁，切 B 零决定/零回答；停止/放弃/删除/历史只读语义保留；`api.ts` `beforeAuthReplay` + `AUTH_REPLAY_BLOCKED` 401 续期重放守卫，失效保留首个 401 零重放、许可有效恰好重放一次。② B1–B6 刷新解耦：`refreshCodeWorkspace` 独立异步状态支路 + `Promise.allSettled` 旁路列表统一 `isCurrent`；状态失败同步撤销许可保留展示/历史/活跃；`codeStatusSource.ts` 并行 summary/devices 即时 `onPermitUnavailable`、设备畸形失败/空 `[]` 成功、`dispatchReady = devices !== null && summary.online === true` 全局兜底；`effectiveDispatchReady`/写门禁统一已确认可写事实，`worker.status` 离线撤销/在线仅受守卫刷新；旁路失败保留旧结果；全部刷新入口复用链且绝不凭 `displayOnline` 授权。③ 先红后绿：基线源码 + 新增 21 用例（Q1–Q4 / R1–R3）`14 failed / 76 passed` + 1 error → `codeV5Win02.test.tsx` 32/32、`codeSendQueue.test.tsx` 58/58；受影响 6 套件 209/209；Web 全量 **76 文件 / 822 用例**；`npm run typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑'` src/dist 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B）、`nsis-inspect` 405/405、`cargo test --locked` 113/113；重编候选 NSIS `93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1`（333,521,105 B，`NotSigned`；`nbot-desktop.exe` 15,557,632 B `69a7601e…` 嵌入新 Web 产物、`worker.mjs` `dd0ad540…` 与 `bundle-manifest.json` `1c8642c4…` 未变）；根 `npm test`（受测代码提交 `3623ce9`，隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`）exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1807 用例 1744 passed / 63 skipped，1567.09s）；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r11-frontend/README.md` |
| E-M3-22 | `M3-SPEC-10` / `M3-ENG-09` | 前端 `e1190` 特批极窄收口（仅 2 生产文件 + 测试，`62c399ae4513487561a10bef212d749d7ef0a154`，3 文件；父 `11ffe8e`） | 特批第 4 轮实质回修（`M3-ENG-09` 前有 `ec9724c`、`e4f8f2b`、`3623ce9` 累计 3 轮；`M3-SPEC-10` 为 r11 新发现首轮；主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮） | ① `M3-SPEC-10`：`handleCreateDraftSession` 成功/`queued` 迟到回执在同身份作用域按原 `clientMsgId` 合并已提交事实，不再写回可新键重提草稿（若草稿恰为已接受正文则清空），不抢切电脑 B；仅 401 重放阻断或明确 4xx 拒绝保留未发正文，网络/超时/5xx 保留原键跟踪；自查 `onSend`/`onRetryLast` 无第二处。② `M3-ENG-09`：`resolveRemoteCodeStatus` 在 `devicesPromise` 先返回时立即核对已确认/手动目标许可，失权/缺失/离线/非 active/格式无效当场 `onPermitUnavailable`，旧确认在 `summaryPromise` 挂起期间即禁用且 0 次 `/claim`、历史可读；恢复由完整确认状态重新赋予；真实空 `[]` + 在线旧 CLI 正例不误杀。③ 先红后绿：基线 `11ffe8e` 源码 + 新增 4 用例 `4 failed / 32 skipped` → `4 passed`；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58；Web 全量 **76 文件 / 826 用例**；`npm run typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑'` src/dist 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B）、`nsis-inspect` 405/405、`cargo test --locked` 113/113（14+27+38+34）；重编候选 NSIS `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（333,515,381 B，`NotSigned`；`nbot-desktop.exe` 15,557,632 B `24f15eb7…`；`worker.mjs` `dd0ad540…` 与 `bundle-manifest.json` `1c8642c4…` 未变）；根 `npm test`（受测代码提交 `62c399a`，隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`）exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1811 用例 1748 passed / 63 skipped，1465.96s）；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中 | `../desktop-bundled-worker-review/evidence/V5-WIN-02/r12-frontend/README.md` |

### 2.3 模块基线与审查索引

各模块首次改动前按仓追加实际完整 SHA、工作区隔离状态及带时区起点。续跑保留原起点。模块和整批均核对两轴指纹、实际提测范围、运行版本、阻断和待核销编号。

| 模块 | 仓库 | 起始提交 | 起始工作区 | 开始时间 | 结束时间 | 审查索引与轮次 | 结论与指纹 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M1 | `.` | `697eec828bcada5a8ee836d8da18325d844377ca` | 干净 | 2026-12-22T07:30-08:00 | 2026-12-22T14:46-08:00 | `../desktop-bundled-worker-review/审查/模块审查/M1.md`（第 1 轮，HEAD `f0305992`） | 轴 1 `通过`（0/0/0）；轴 2 零代码缺陷（`ENG-01` 已补登记、`ENG-02` 外部前提延期至 M3/V5，保留原待核实记录）；指纹 `fc0685eaa3de655e09d8f8d30cfc74528bea3d88273571325be292398bd29100` |
| M2 | `.` | `c1bdb4f1373f0e07036d5e2931fd38e2faa751bd` | 干净 | 2026-12-22T15:03-08:00 | 2026-12-23T06:11-08:00 | `../desktop-bundled-worker-review/审查/模块审查/M2.md`（第 2 轮，代码终点 `73a818ed`） | 双轴 0 阻塞 / 0 必须修复（`M2-SPEC-01～04` 与 `M2-ENG-01～06` 全核销，`MECH-SEC-01` 误报）；仅余外部前提 `M2-SPEC-05`/`M2-ENG-07` 待主人拍板并入 M3/V5；指纹 `1513b488b432255432dff812c7521e7a47fb0bf8e048e9444cf08df9103120cb`（`delivery_matched=true`） |
| M3 | `.` | `6b7a92dab4808f6ac53f23a23cf3dd9d89314b19` | 干净 | 2026-12-23T06:14-08:00 | 2026-12-24T00:50-08:00 | `../desktop-bundled-worker-review/审查/模块审查/M3.md`（第 5 轮，代码终点 `89ba14cf`） | 双轴 0 阻塞 / 0 必须修复（轴 1 `通过` 0/0/0，`M3-SPEC-06/07` 与 `M3-ENG-02/06` 全核销，`MECH=0`）；整体 107 路径 `14/14` `MECH-SEC-01` 误报，仅余外部 V5 `M2-SPEC-05`/`M2-ENG-07`；M3 指纹 `80f815a9…`、整体指纹 `dc4c559a…`（双双 `delivery_matched=true`） |

### 2.4 质量和耗时记录

设计提前发现按首要实施归属记一项，整体按原编号去重。时间保留已核实的并行活动，无精确时点或用量的值留空。代码阶段统计由独立审查与 §2.2 实际事件回填。

| 统计对象 | 首审缺陷 | 设计提前发现 | 开发后设计遗漏 | 测试后缺陷 | 重复缺陷 | 返工轮次 | 独立代码审查次数 | 原编号实质回修数 | 人工停机原因及次数 | 仅复核原轻微缺陷次数 | 延期后回退/回归次数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| M1 | | 2（DR-04、09） | | | | | | | | | |
| M2 | | 5（DR-02、03、05、06、08） | | | | | | | | | |
| M3 | | 2（DR-01、07） | | | | | | | | | |
| 整体 | | 9 | | | | | | | | | |

| 活动范围 | 活动 | 开始 | 结束 | 新增检查 | 模型 | 输入量 | 输出量 | 费用 | 币种 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 整体 | 需求初稿与材料核对，01 §6 | 2026-12-22T05:36-08:00 | 2026-12-22T05:38-08:00 | | | | | | |
| 整体 | 等待主人选型及选档，e1074～e1075 | 2026-12-22T05:39:55-08:00 | 2026-12-22T05:58:32-08:00 | | | | | | |
| 整体 | 需求与选型定稿，01 §4、§6 | | 2026-12-22T06:00-08:00 | | | | | | |
| 整体 | 独立场景，AC §1 | 2026-12-22T06:02:32-08:00 | 2026-12-22T06:06:04-08:00 | 是 | | | | | |
| 整体 | 设计及交叉核对，e1082～e1083 | | | 是 | | | | | |
| 整体 | 独立设计审查第 1 轮 | 2026-12-22T06:17:32-08:00 | 2026-12-22T06:19:31-08:00 | 是 | | | | | |
| 整体 | 独立设计复审第 2 轮 | 2026-12-22T06:30-08:00 | 2026-12-22T06:34-08:00 | 是 | | | | | |
| 整体 | 独立设计复审第 3 轮 | 2026-12-22T06:44-08:00 | 2026-12-22T06:47-08:00 | 是 | | | | | |
| 整体 | 独立设计复审第 4、5 轮，e1090、e1092 | | | 是 | | | | | |
| 整体 | 规划首次派单，`msg_0cfc6867d8ea` | 2026-12-22T07:05:52-08:00 | | | | | | | |
| 整体 | 路径裁决等待结束，`msg_ccfe485c870d` | | 2026-12-22T07:09:01-08:00 | | | | | | |
| 整体 | 续行规划、覆盖及一致性核对（派单至核验采样） | 2026-12-22T07:09:01-08:00 | 2026-12-22T07:26:44-08:00 | 是 | | | | | |

## 3. 需求与设计覆盖矩阵

### 3.1 黄金样例和独立场景

| 来源类型 | 条目 | 归属切片 | 观察入口与禁止结果 |
| --- | --- | --- | --- |
| 黄金成功 1 | G1 全新书房电脑登录、授权目录接单、托盘常驻 | S2、S5、S6、S10、S12、S15 | 无 Node 或源码的实装且登记唯一，授权目录任务到 A，收托盘后任务连续。PID 与他机在线均不代替实证。 |
| 黄金成功 2 | G2 双同名机独立在线、退出和停用 | S6、S9～S12、S15 | A 退出不转 B，A 重上线后只停 A；普通重试失败，B 的正对照继续。 |
| 黄金失败 | G3 A 旧配对迟到，B 家人登录 | S1、S3、S4、S9～S12、S15 | 证实旧回执确实送达；旧身份本机无执行，两端零新派发，B 重启受拒、无 A 的凭证与详情。 |
| 独立场景 | AC-001 | S5、S15 | 无系统 Node 等首装，Hub 仅一份对应登记。 |
| 独立场景 | AC-002 | S3、S4、S5 | 未登录和缓存失效各测，进程和登记均不新增。 |
| 独立场景 | AC-003 | S2、S4、S5 | 压住本机确认时保持未上线；他机已在线作对照。 |
| 独立场景 | AC-004 | S1、S3、S5、S12 | 并行登录和重试、重开桌面，单进程、单绑定、单有效连接、标记任务仅一次。 |
| 独立场景 | AC-005 | S3、S5、S14、S15 | 完全退出树归零；有效会话复用安装，失效缓存不拉起。 |
| 独立场景 | AC-006 | S10、S12 | 向已授权书房派两个托盘前后标记，保持原安装。 |
| 独立场景 | AC-007 | S6、S11、S12 | A、B 同名同窗在线，A 退出后 B 不收到 A 标记。 |
| 独立场景 | AC-008 | S9、S11、S12、S15 | A 重上线后撤 A，旧凭证/后台/重开均不可自动恢复；B 和 CLI 连续。 |
| 独立场景 | AC-009 | S1、S9～S12、S14 | 确认重配等待本次确认，原私钥正例，旧版本、他机和旧挑战负例。 |
| 独立场景 | AC-010 | S1、S3、S4、S11 | 未登录、家人直接控制均拒，旧详情和秘密不可见；主人正对照。 |
| 独立场景 | AC-011 | S3、S4、S10、S12 | 放行 A 迟到回执，B 家人重启仍拒；A、B 均无旧任务。 |
| 独立场景 | AC-012 | S3、S10、S12 | 物理断网退出，Job 及文件标记停止；旧重连抵达也不恢复执行。 |
| 独立场景 | AC-013 | S9、S10、S12 | 降级提交中枢封单；静默断网许可到期本机停；复联核实后显示无权。 |
| 独立场景 | AC-014 | S3、S10、S11、S12 | 旧主人进程先停，新主人另验权；旧账号目录、详情和回执不串入。 |
| 独立场景 | AC-015 | S3、S10、S12 | 切 B 等 B 自己确认；释放 A 回执后只有 B 可按自身授权派活。 |
| 独立场景 | AC-016 | S2、S5、S12～S15 | CLI 原启动参数及独立进程保存，装包、重启、退登、卸载、回退均有接单对照。 |
| 独立场景 | AC-017 | S1、S4、S11、S12 | 手机、浏览器保持已有远程入口；无本机配对、无登记或后台启动副作用。 |
| 独立场景 | AC-018 | S1～S5、S10、S12 | 首连无响应和活跃后断网分别复测。只用本身份原登记恢复，B 不代报。 |
| 独立场景 | AC-019 | S1、S3、S5、S13、S15 | 真提交再丢首挑战和签发应答；重叠重试只见一个有效绑定、连接、进程和任务。 |
| 独立场景 | AC-020 | S2、S4、S5、S15 | 旧/不匹配协议提示更新，拒绝前后登记状态保持；合规包正例。 |
| 独立场景 | AC-021 | S5、S14、S15 | 缺失、损坏各测；完整修复后真实注册。 |
| 独立场景 | AC-022 | S3、S5、S15 | Windows 安全存储写入失败可观测，无取票和明文回退，恢复后只核对原分区。 |
| 独立场景 | AC-023 | S1、S3、S5、S11、S12、S15 | 两机重启，扫描包、UI、诊断、日志、文件及失败/重配输出，仅保存脱敏结论。 |
| 独立场景 | AC-024 | S7、S10、S12 | 完全访问区内允许，区外审批；待决、超时、拒绝、旧规则不匹配时零写入。 |
| 独立场景 | AC-025 | S7、S10、S12 | 需审批区内写及命令各测授权与拒绝；只读禁止写、删、运行。 |
| 独立场景 | AC-026 | S6、S7、S11、S12、S15 | A 离线偏好仍持久化；B 无 A 任务；真实另一在线安装占用触发拒绝。 |
| 独立场景 | AC-027 | S6、S7、S9、S10、S12、S13、S15 | 已开始标记停止，旧排队无执行，原正文、未确认和去重保留；重提新键并遵守原门禁。 |
| 独立场景 | AC-028 | S3、S4、S5、S10、S15 | 真实终止托管进程后清在线；重试只恢复本安装并等确认。 |
| 独立场景 | AC-029 | S5、S15 | 全新样本未装助手也上线；工具和进程清单前后比对。 |

### 3.2 设计、反例与迁移覆盖

| 来源类型 | 条目 | 归属切片 | 观察入口与禁止结果 |
| --- | --- | --- | --- |
| DR | DR-01 原队列身份、遗留和退版封口 | S6、S9、S10、S13、S15 | 真实 0057→0058→0057→0058。未发与可能已发区别收口，原键直发、领取和重连均不可执行，相邻合法请求和新键有正证据。 |
| DR | DR-02 只补原轮停工事实 | S9、S10、S12、S15 | 新有效 sid 加原安装当前凭证/签名补旧轮。错设备/账号/轮次/水位/结果、挑战后换发与重复提交分别核对门、正文和终态。 |
| DR | DR-03 普通聊天 `/read` 定向 | S7、S8、S11、S12、S15 | 两机同名文件不同标记；固定 A 后切 B、A 失效与突变回包不能把 B 或旧代内容送模型。单 CLI 无选择器正例，同路径项目 409。 |
| DR | DR-04 数据恢复及首次挑战丢响应 | S1、S2、S3、S5、S13～S15 | 首挑战提交后丢应答并重启，过期前后同键原号；签发/取消两种顺序。首次未 hello、置空、同号导回与恢复删行并排比较，旧票不能启动。 |
| DR | DR-05 许可首确认与退出截止 | S2、S9、S10、S12、S15 | 丢首应答/确认、短抖动、真实 close、恰逢截止、晚应答分别验证；未武装/未确认时零首帧，到期本机 Job 停止。 |
| DR | DR-06 一期收件箱双机组合回归 | S7、S12、S13、S15 | 复用 `02` §7 列明的历史 S15～S25 夹具。确认 A 停止/撤权与 B 实际工作重叠，核原卡、水位、来源行、组数、订阅、两机收发及脱敏通知。 |
| DR | DR-07 安装器与 Windows 防护 | S5、S14、S15 | 当前用户 NSIS、签名、下载来源标记、默认防护，首装、预停失败、中断恢复及断网卸载，独立 CLI 持续。 |
| DR | DR-08 确认重配后先等待 | S11、S12 | 确认后等本机真实确认，期间不可执行，B 不变；取消和无权用例保留。 |
| DR | DR-09 原安装签名证明 | S1、S3、S9～S12、S14 | 原私钥与标准库正验，B/异账户/重放负验，丢原私钥显式撤旧建新，原项目不移绑，新装不能补旧轮。 |
| 数据 | `worker_device_bindings`、安装号/公钥、绑定节点、版本、摘要、阶段与墓碑；申请、挑战与票 | S1、S2、S9、S13 | PG16 真实事务查唯一性、摘要/过期、节点固定、遗留丢行。旧票仅从当前进程内存对账。 |
| 数据 | `pendingPairing`、DPAPI 密文、分区、代际、Job 与进程控制、注册及停工账本 | S3、S5、S10、S14 | 安全存储失败、旧代异步写、断网、重启、崩溃及换代记录，原 CLI 目录独立。 |
| 数据 | 节点连接及 RPC/授权上下文、原输入归属、停工挑战与证据、派发许可 | S2、S6～S10、S12 | 项目原归属、同门序列化、正文、恢复门、活动 socket 与水位真实对照。 |
| 数据 | 0057/0058 逻辑与原生档、备份清单、恢复 `dataEpoch`、旧订阅与访问缓存 | S13～S15 | 切换失败保原库；成功以新代隔离旧身份、连接、决定、访问、通知和未决输入。 |
| API/命令 | `/api/v1/code/worker-devices`：`GET /`、`GET /:installId`、`POST /challenges`、`POST /:installId/issue`、`POST /:installId/ticket`；首次申请查询/取消/后继 | S1、S2、S3 | 401/403/404、旧版 409、同 attempt 去重、一份凭证与原号。验证实现依据 §6.2 明确请求样本。 |
| API/命令 | `POST /:installId/revoke`、`POST /:installId/stop-evidence` 两步、执行许可与确认 | S9、S10、S11 | 撤销提交后新派发封门，停工证据仅对匹配旧轮，首许可前不出帧。 |
| API/命令 | `/api/v1/auth/me`、`/ws/worker`、`worker.hello`、`worker.registered`、`GET /api/v1/code/status`；CLI 原启动入口 | S2～S5、S12、S15 | 连接与在线仅看当前安装和连接；现有 v3、旧 CLI 与旧 DTO 保持兼容。 |
| API/命令 | `sync_worker_session`、`get_worker_runtime_status`、`restart_worker_runtime`、明确重配/停用、私有票交付和维护/退出 | S3、S5、S10、S11、S14 | 可信主窗口和当前会话门；不向前端或子进程暴露长期秘密、自由执行参数。 |
| API/命令 | 授权目录、直接发送、队列、审批、停止、工作树、子代理、恢复、聊天 `/read`/`chat.read_file` | S6～S8、S10～S12 | 目标、socket、权限代、项目对应；无目标显示默认与写拒绝分别验证，原工作区隔离。 |
| 页面/操作 | 现有浮层、本机/当前中枢/最后确认、空态/无权/失效、修复/重试、列表与定向确认、目录选择、旧轮查看/重提、托盘/退出 | S3～S5、S10～S12、S14 | 操作前后比对完整安装号；状态由 Hub 当前确认驱动；不可借 UI 隐藏代替真实权限拒绝。 |
| 状态 | 冷启动/失效→验主人；首次/待确认→取票→注册→可派发 | S1～S5、S9、S10 | 首次应答丢失仍保原申请；在线与拥有首份有效许可分别观察。 |
| 状态 | 在线→抖动/断开→重连；撤销→明确重配 | S2、S9～S12 | 短抖动原许可有效才连续；断开/到期封代；普通重试不能恢复撤销，重配确证后才上线。 |
| 状态 | 退登/换账号/切服/降级/退出；收托盘；静默断网远端降级 | S3～S5、S9～S12 | 前台切换等待壳停止；远端提交、本机截止、角色复联分三个观测点。 |
| 状态 | 原工作待核对→中断/取消或未确认归档→新键重提 | S6、S9、S10、S12、S13 | 本机无证据不改终态；原正文保留，无正文不造成功气泡。无关会话继续。 |
| 历史 | AUTH-01、STATE-01、RACE-01、IO-01、DATA-01、FILE-01、TEST-01 | S1～S15 | `.agents/skills/_shared/historical-defects/README.md` 及对应类别；`02` §7 风险表、上方 DR 矩阵及各片证据共同覆盖。 |

## 4. 切片明细（技术附录，可跳过）

每片均读 `.agents/rules/项目基线.md` §§5–6、`.agents/rules/风险识别与检查策略.md` §§1–2 及 `.agents/skills/_shared/验证证据检查单.md` 的触发、观察、反证要求。验证目录和通过准则按 §1.1 的 V 编号。定向命令的测试文件尚待新增时，命令按 `[待核实]` 登记。以下路径边界用于范围核对，未列入的业务文件须先核对计划范围。§3 中相关字段约束按指定 `02` 节核对。

### S1 主人能领用与找回自己的登记（M1）

- **范围** `.` Hub，预计 10 文件，无前置。`apps/server/drizzle/0058_worker_device_bindings.sql`（新）、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/workerDevices.ts`（新）、`apps/server/src/services/workerDevicePairing.ts`（新）、`apps/server/src/app.ts`、`apps/server/src/plugins/auth.ts`、`apps/server/src/routes/auth.ts`、`apps/server/src/db/index.ts`、`apps/server/tests/workerDevicePairing.integration.test.ts`（新）、`packages/shared/src/workerDevices.ts`（新）。本片落首用绑定、申请及挑战持久结构。实查迁移器按 SQL 文件名扫描，使用 `_nbot_migrations` 记账。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–4；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.1–2、6.5 第 207 行、7 第 275、277–278 行；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 3、5 轮。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 绑定 | `install_id` | UUID | 由 Hub 分配的主键，§6.1 |
| 绑定 | `owner_id` | UUID | 必填，用户级联删除，§6.1 |
| 绑定 | `node_id` | UUID 或 null | 独占，节点删除置空，§6.1 |
| 绑定 | `bound_at` | timestamptz 或 null | 首次 hello 后不可清，§6.1、6.5 |
| 绑定 | `installation_public_key` | bytea | 必填，唯一且换发不可替换，§6.1–2 |
| 绑定 | `hostname` | varchar(128) | 必填，只作描述，§6.1 |
| 绑定 | `revision` | integer | 正整数，换发/撤销单调增加，§6.1 |
| 绑定 | `phase` | text | `pending`、`active`、`revoked`，§6.1 |
| 绑定 | `credential_hash` | bytea 或 null | 非撤销态 32 字节唯一，撤销态空，§6.1 |
| 绑定 | `attempt_id` | UUID | 必填，§6.1 |
| 绑定 | `changed_at` | timestamptz | 必填，默认数据库当前时间，§6.1 |
| 申请 | `clientRequestId` | UUID | 发送前存，服务端按认证主人与键唯一，绑定原公钥指纹，§6.2、6.5 |
| Issue/Proof | `expectedRevision` | 非负整数 | 首次为 0，更新恰好等于库版本，§6.2 |
| Issue | `attemptId` | UUID | 随机，先持久化，单次固定；重复提交返回已处理，§6.2 |
| Issue | `intent` | 枚举 | `initial`、`recoverPending`、`repair`，仅允许各自前置，§6.2 |
| Issue | `previousAttemptId` | UUID | `recoverPending` 必填且须匹配本机与库旧申请，§6.2 |
| Issue | `hostname` | 字符串 | 去控制字符，1–128 字符，§6.2 |
| Issue | `installationProof` | 对象 | 必含 `challengeId`、`signature`，按原公钥使用标准 Ed25519 验签，§6.2 |
| Issue/Proof | `credential` | base64url 字符串 | 32 字节随机值，签发成功仅回一次，取票仅壳提交，§6.2 |
| 挑战 | `challengeId` | 标识 | 一次消费，按原申请和用途核验，§6.2 |
| 挑战 | `signingBytes` | 编码数据 | 按 Hub 固定编码与保存上下文签验，§6.2 |
| 挑战 | `expiresAt` | UTC 时间 | 过期只在原申请续发，旧挑战失效，§6.2 |

- **验收与实测** V2 定向 `apps/server/tests/workerDevicePairing.integration.test.ts`，V3 真实 PG16。事务提交后才切断首挑战应答；到期前后同键取原号，验证同键不同指纹、重复签发、取消与签发两顺序、同账号他机、异账户及网页/手机签发拒绝。比较申请、绑定、版本和摘要，禁止重新回秘密、静默领新号或变更旧节点。S3/S5 重启桌面完成实链闭环。

### S2 确认本机连接（M1）

- **范围** `.` Hub/Worker，预计 12 文件，依赖 S1。`apps/server/src/ws/workerHub.ts`、`apps/server/src/app.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/routes/workerDevices.ts`、`apps/server/src/services/workerDevicePairing.ts`、`apps/server/src/services/workerDeviceConnections.ts`（新）、`packages/shared/src/workerDevices.ts`、`packages/worker/src/client.ts`、`packages/worker/src/cli.ts`、`apps/server/tests/workerInstallIdentity.test.ts`、`apps/server/tests/workerDeviceConnections.integration.test.ts`（新）、`packages/worker/tests/workerDeviceConnection.test.ts`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.1–2、6.4 第 162–171 行、6.5 第 203–205 行。保留 CLI 认证与旧展示调用方，独立设备连接仅登记和查询，完整目标执行门在 M2 收齐后才开放。既有 CLI 派发沿用其原通道和资格。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| Hello | `authorizationSync` | 数字 | 与 3 精确相等；校验先于注册，§6.4 |
| DeviceStatus / registered | `installId` | UUID | 匹配当前票、绑定和 hello，§6.2、6.4 |
| DeviceStatus / registered | `workerNodeId` | UUID；状态可 null | 首次绑定后固定，§6.4、6.5 |
| DeviceStatus | `hostname` | 字符串 | 只显示已核对目标，§6.2 |
| DeviceStatus | `phase` | 枚举 | `pending`、`active`、`revoked`，§6.2 |
| DeviceStatus / registered | `revision` | 正整数 | 连接发布前复验，§6.2、6.4 |
| DeviceStatus | `online` | 布尔 | 活连接成立，历史 DB 心跳不能代替，§6.4 |
| DeviceStatus / ticket / registered | `connectionId` | UUID；未连接的状态可 null | 随机连接标识，核对连接对象及代际，§6.2、6.4 |
| DeviceStatus | `lastSeenAt` | ISO 时间或 null | 当前连接与历史最后见到时刻分别解释，§6.2 |
| Ticket | `ticket` | 不透明高熵秘密 | 当前 Hub 内存摘要、一次消费，§6.2 |
| Ticket | `expiresAt` | UTC 时间 | 60 秒，§6.2 |
| 状态查询 | `installId` | 可选 UUID | 桌面必传，无节点时助手/项目为空，§6.4 |

- **验收与实测** V2 定向 `apps/server/tests/workerInstallIdentity.test.ts`、`apps/server/tests/workerDeviceConnections.integration.test.ts`、`packages/worker/tests/workerDeviceConnection.test.ts`，V3。经实际 WebSocket 验缺协议值、1/2/未知及错误票，多次重连、过期/重复/混用票、邻机旧 close、旧 CLI 同号和新旧节点碰撞。就绪前无注册替换与派发侧效应。主管以 S1/S2 实际响应、连接与真库结果签 M1 API 门，含身份失败分支。

### S3 桌面安全保存并管住本机进程（M1）

- **范围** `.` Windows/Worker，预计 12 文件，依赖 S2 和主管 API 通过。`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/Cargo.lock`、`apps/desktop/src-tauri/src/main.rs`、`apps/desktop/src-tauri/src/worker_supervisor.rs`、`apps/desktop/src-tauri/src/worker_pairing.rs`（新）、`apps/desktop/src-tauri/src/worker_storage.rs`（新）、`apps/desktop/src-tauri/src/worker_session.rs`（新）、`apps/desktop/src-tauri/src/worker_job.rs`（新）、`apps/desktop/src-tauri/src/worker_pipe.rs`（新）、`apps/desktop/src-tauri/tests/worker_pairing.rs`（新）、`packages/worker/src/client.ts`、`packages/worker/src/cli.ts`。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.1 第 95 行、6.2 第 137–145 行、6.3 第 152–154 行、6.5 第 207 行；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 5 轮。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 本机未决申请 | `clientRequestId` | UUID | 与 `attemptId`、数据代、原公钥指纹在发请求前原子存，§6.5 |
| 本机未决申请 | `attemptId` | UUID | 原申请稳定不变，§6.5 |
| 本机未决申请 | `installId` | UUID，首次应答前可无 | 找回原号后先持久化，再发送 issue，§6.5 |
| 壳会话 | `bootNonce` | 启动标识 | 本次壳启动隔离，§6.3 |
| 壳会话 | `generation` | 代际标识 | 异步提交须复核 §6.3 完整代际，§6.2–3 |
| 壳会话 | `serviceGeneration` | 服务代标识 | 切服失效，§6.3 |
| 壳会话 | `loginInstanceId` | 登录实例标识 | 旧窗口/旧登录不能覆盖，§6.3 |
| 壳会话 | `sid` | 当前会话标识 | Rust 从同基址 `/auth/me` 复核，§6.2 |
| 壳会话 | `userId` | 用户标识 | 对齐当前 owner，分区隔离，§6.2–3 |
| 壳会话 | `role` | 角色 | 当下有效主人可启动，§6.2–3 |
| 壳会话 | `dataEpoch` | 数据代标识 | 拒绝恢复前代际，§6.3、6.5 |
| 壳会话 | `permissionGeneration` | 权限代标识 | 经当前服务复验，§6.2–3 |
| 壳会话 | `base` | 规范化服务基址 | 核验与发签发/取票请求限当前选中 Hub，§6.2–3 |
| 壳会话 | `installId` | 安装 UUID | 使用当前 Hub、主人对应分区，§6.3 |
| 壳状态 | `state` | 状态 | 只读脱敏状态；无权仅通俗原因，§6.2 |
| 私有管道 | `ticket` | 一次性票 | 只交对应 Job，排除长凭证、token，§6.3 |

- **验收与实测** V4 Rust 测试、V5 Windows 开发环节针对性验证，S5 用实装复演。实际 DPAPI 保存失败和回读异常应阻止取票，查看日志、文件及子进程环境的脱敏结论。分别在写入、建 Job、收到回执前挂起再切代；发布边界靠当前窗口句柄与提交时精确复核。真实验证 Job 挂起分配、只回收托管树、独立 CLI 连续、晚回执零写其它分区。CAS 式重复控制收敛到原进程。

### S4 浮层认出这台电脑（M1）

- **范围** `.` Web/桌面，预计 6 文件，依赖 S3。`apps/web/src/context/AuthContext.tsx`、`apps/web/src/components/WorkerStatusPopover.tsx`、`apps/web/src/lib/api.ts`、`apps/web/src/lib/desktopWorker.ts`（新）、`apps/web/src/hooks/useDesktopWorker.ts`（新）、`apps/web/src/components/WorkerStatusPopover.test.tsx`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§1–3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§3–4、6.2 第 145 行、6.3 第 153 行、6.4 第 164、170–171 行；`.docs/NBot/原型/桌面端自动配对/prototype.html` 三态。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 壳状态 | `generation` | 代际标识 | 过代事件不更新现窗口，§6.2–3 |
| 壳状态 | `installId` | 可选 UUID | 显示和请求取当前分区，§6.2 |
| 壳状态 | `connectionId` | 可选 UUID | 与注册、目标查询一致才显示本机在线，§6.4 |
| 壳状态 | `state` | 状态 | 等待、离线、无权与失败按锁定交互，§3、6.2 |
| 壳状态 | `reasonCode` | 可选原因标识 | 脱敏，家人无主人详情，§3、6.2 |
| 壳状态 | `lastConfirmedAt` | 可选确认时间 | 仅展示当前安装已确认事实，§3、6.2 |

- **验收与实测** V2 定向 `apps/web/src/components/WorkerStatusPopover.test.tsx`，V1，V5 真实桌面联调。用同 sid 自然续期和不同身份切换作正反例，缓存、旧 401、旧 ready/close 与他机在线都不能覆盖新窗口。手机、纯 Web 界面用真实认证样本核对零本机启动。共享 AuthContext 不扩散桌面凭证。

### S5 无系统 Node 也能从安装包上线（M1）

- **范围** `.` 构建、Worker、Windows，预计 14 文件，依赖 S4。`apps/desktop/package.json`、`apps/desktop/scripts/prepare-worker-bundle.mjs`（新）、`apps/desktop/scripts/worker-bundle-lock.json`（新）、`apps/desktop/scripts/verify-worker-bundle.mjs`（新）、`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/src-tauri/build.rs`、`apps/desktop/src-tauri/src/main.rs`、`apps/desktop/src-tauri/src/worker_supervisor.rs`、`packages/worker/src/cli.ts`、`packages/worker/src/runtime/cursorSdkRuntime.ts`、`packages/worker/src/runtime/claudeManifest.ts`、`packages/worker/src/runtime/workflowBundle.ts`、`packages/worker/package.json`、`package-lock.json`。生成包和便携二进制作为证据/构建产物管理。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§3–4、6 G1；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §6.3 第 149–158 行、§7.1 AC-001/021/029；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 2 轮 DR-07。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 发布资源 | `worker/worker.mjs` | 固定相对路径 | ESM 单入口及固定 Cursor 子模式，封入 required JS，§6.3 |
| 发布资源 | `worker/node.exe` | 固定相对路径 | 锁定 Windows x64 Node 24 补丁版、可信来源摘要与许可证，§6.3 |
| 发布资源 | 内置工作流 | 只读目录资源 | 保留目录语义，运行时按清单定址，§6.3 |
| 发布资源 | Claude manifest | 构建数据 | 内联，§6.3 |
| 发布资源 | Cursor 资产 | 明示资产清单 | 锁文件固定 SDK 与平台件，§6.3 |
| 安装器 | `currentUser` | NSIS 安装范围 | x64 `-setup.exe`，含离线 WebView2 资源，§6.3 |

- **验收与实测** V4、V5。校验来源、签名、许可证、资源摘要与依赖清单；实际执行 Cursor 子入口、读 Claude 与工作流、执行 `node:sqlite`。空白样本先演示上线；拆掉或损坏组件后只提示修复，恢复完整包后上线。验证发布版对 PATH、仓库、`NBOT_NODE_BIN`/`NBOT_WORKER_ENTRY` 回退的拒绝，独立 CLI 照常；M3 执行升级/卸载完整矩阵。联调取证后进 M1 双轴。

### S6 任务锁定原电脑和原登录（M2）

- **范围** `.` Hub，预计 11 文件，依赖 S5 及 M1 双轴通过。`apps/server/drizzle/0058_worker_device_bindings.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/services/codeSendDispatcher.ts`、`apps/server/src/services/codeDispatchState.ts`、`apps/server/src/services/workerDeviceDispatch.ts`（新）、`apps/server/src/ws/workerHub.ts`、`packages/shared/src/workerDevices.ts`、`apps/server/tests/codeSendDispatcher.test.ts`、`apps/server/tests/codeDispatchInbound.test.ts`、`apps/server/tests/codeDeviceDispatch.integration.test.ts`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6 G2/G3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.1 第 97–109 行、6.4 第 168、172–174、189–199 行；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 4 轮 DR-01。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 原输入 | `sessionId` | 会话标识 | 与 `clientMsgId` 原子保存不可变归属，§6.1 |
| 原输入 | `clientMsgId` | 输入标识 | 原键保持去重；合规重提使用新键，§6.1、6.4 |
| 原输入 | `dataEpoch` | 数据代 | 绑定原 Hub 与数据代，§6.1 |
| 提交者 | `ownerId` | 主体标识 | 取服务端身份，§6.1 |
| 提交者 | `sid` | 会话标识 | 冻结提交时 sid；与目标桌面 sid 分开，§6.1 |
| 提交者 | 权限代 | 代际标识 | 冻结后写出前回验，§6.1 |
| 目标 | 项目标识 | 项目标识 | 从会话/项目反查，§6.1、6.4 |
| 目标 | `nodeId` | 节点标识 | 与项目原归属及 registry 对齐，§6.1、6.4 |
| 目标 | 通道类型 | CLI 或桌面 | CLI 不填桌面字段，§6.1 |
| 目标桌面 | `installId` | UUID | 当前目标授权对应，§6.1 |
| 目标桌面 | `revision` | 正整数 | 写出前核对版本，§6.1 |
| 目标桌面 | `sid` | 会话标识 | 原目标 sid，§6.1 |
| 目标桌面 | 安装登录代 | 持久代际标识 | 原代退休后拒绝，普通重连/同 sid 续期保持，§6.1 |
| 派发 | `dispatchSeq` | 派发序号 | 首帧前与可能已发标记落盘，§6.1、6.4 |

- **验收与实测** V2 定向 `apps/server/tests/codeDeviceDispatch.integration.test.ts`、`apps/server/tests/codeSendDispatcher.test.ts`、`apps/server/tests/codeDispatchInbound.test.ts`，V3。真实入队、领取、直发预占及最终 socket 写出对照。先注册再建项目；旧权限代、跨节点入站、迟到成功、发前崩溃及可能已发场景保留正文和原键。保持 G→S 锁序、双发送门与 CLI 原资格。回退证明集中 S13。

### S7 审批、停止和恢复都指向同一电脑（M2）

- **范围** `.` Hub，预计 17 文件，依赖 S6。`apps/server/src/routes/code.ts`、`apps/server/src/routes/codeApprovals.ts`、`apps/server/src/routes/codeWorkflows.ts`、`apps/server/src/services/codeSessionContext.ts`、`apps/server/src/services/codeRecovery.ts`、`apps/server/src/services/subagentOrchestrator.ts`、`apps/server/src/services/codeWorktree.ts`、`apps/server/src/services/workerDeviceDispatch.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/app.ts`、`apps/server/tests/codeApprovals.test.ts`、`apps/server/tests/codeR1ReconnectWs.test.ts`、`apps/server/tests/codePermissions.test.ts`、`apps/server/tests/codeWorkflowsGithub.test.ts`、`apps/server/tests/codeSubagentMcp.test.ts`、`apps/server/tests/workerInstallIdentity.test.ts`、`apps/server/tests/codeDeviceRpc.integration.test.ts`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §6.4 第 166–174 行、§7 DR-06；`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md` §1.1 AC-024～027。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 目录目标 | `installId` | 可选 UUID | 桌面必传；多候选缺目标 409，§6.4 |
| 目录记录 | `abs_path` | 路径 | 仍唯一，冲突 409，保原归属，§6.4 |
| 连接上下文 | `nodeId` | 节点标识 | 从授权项目和 socket 反查，§6.4 |
| 连接上下文 | `authorizationGeneration` | 代际标识 | 回执、晚到事件及撤权游标只属本代，§6.4 |
| 连接上下文 | `ready` | 布尔 | 目录同步、对账和执行门要求另查，§6.4 |

- **验收与实测** V2 定向 `apps/server/tests/codeDeviceRpc.integration.test.ts`、`apps/server/tests/codePermissions.test.ts`、`apps/server/tests/codeApprovals.test.ts`、`apps/server/tests/codeR1ReconnectWs.test.ts`。真实数据库与连接，逐点对账 `getActiveNodeId`、`isOnline`、`send` 旧调用，包括流程、停止、工作树、子代理和恢复。A 失联后旧审批/旧 RPC 不写，B 可正常递交。无占用时可修改离线偏好，真实占用和同路径冲突分别拒绝；三级本地审批的实机写入在 S10/S12 复核。

### S8 普通聊天从选定电脑读文件（M2）

- **范围** `.` Hub，预计 6 文件，依赖 S7。`apps/server/src/routes/conversations.ts`、`apps/server/src/app.ts`、`apps/server/src/ws/workerHub.ts`、`packages/shared/src/workerDevices.ts`、`apps/server/tests/chatReadDevice.integration.test.ts`（新）、`packages/worker/tests/chatReadFile.test.ts`。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §2；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §4、§6.4 第 176 行；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 2 轮 DR-03。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| `/read` 请求 | `targetNodeId` | 可选节点标识 | 固定到本请求，须属于会话可访问目标，§6.4 |
| `/read` 请求 | `installId` | 目标为桌面时的安装 UUID | 解析当前 Hub、主人与有效绑定，§6.4 |
| `/read` 回包 | 目标连接代 | 代际标识 | 从实际回包到送模型之前再次校验，§6.4 |

- **验收与实测** V2 定向 `apps/server/tests/chatReadDevice.integration.test.ts`、`packages/worker/tests/chatReadFile.test.ts`。两个已授权目录放同名但不同标记文件，解析 A 后真实暂停，切 B、断 A、撤目录权后放回包。模型接缝记录实际送入内容与 B 的请求次数；A 离线、多候选、零候选及既有绑定失效时不得回退，单 CLI 旧调用为正对照。S11 贯通选设备操作。

### S9 只停指定电脑并认得原停工记录（M2）

- **范围** `.` Hub，预计 16 文件，依赖 S8。`apps/server/drizzle/0058_worker_device_bindings.sql`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/workerDevices.ts`、`apps/server/src/routes/auth.ts`、`apps/server/src/routes/family.ts`、`apps/server/src/plugins/auth.ts`、`apps/server/src/services/workerDevicePairing.ts`、`apps/server/src/services/workerDeviceDispatch.ts`、`apps/server/src/services/workerDeviceStopEvidence.ts`（新）、`apps/server/src/ws/workerHub.ts`、`apps/server/src/ws/clientHub.ts`、`apps/server/src/app.ts`、`packages/shared/src/workerDevices.ts`、`apps/server/tests/workerDeviceStopEvidence.integration.test.ts`（新）、`apps/server/tests/workerDeviceConnections.integration.test.ts`、`apps/server/tests/auth.test.ts`。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6 G2/G3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.2、6.4 第 172、178–199 行、7 第 268、275–276 行。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 撤销 | `expectedRevision` | 非负整数 | 同已撤代幂等，过期遇换发 409，§6.2 |
| 目标状态 | `canDispatch` | 布尔 | 本代首份确认、授权、目录、对账全齐才真，§6.4 |
| 许可 | 序号 | 单调递增 | 连接代与请求序号绑定，Hub 期限锚定挑战发出，§6.4 |
| 停工证据 | `receiptStoreId` | 账本标识 | 对应原 Job 和持久登记，§6.4 |
| 停工证据 | `sessionId` | 会话标识 | 当前 Hub 待核对的精确原会话，§6.4 |
| 停工证据 | `clientMsgId` | 输入标识 | 精确原输入，§6.4 |
| 停工证据 | `dispatchSeq` | 派发序号 | 匹配原派发，§6.4 |
| 停工证据 | `runId` | 运行标识 | 匹配原轮，§6.4 |
| 停工证据 | `stopEpoch` | 停止版本 | 只接受当前挑战锁定版本，§6.4 |
| 停工证据 | 停止水位 | 原账本水位 | 持久核对后随签名回传，§6.4 |
| 停工证据 | 结果 | 停止事实 | 已运行且已停才 `interrupted`；已证实未启动才 `canceled`，§6.4 |
| 停工证据 | 证据摘要 | 摘要 | 纳入规范签名，按原公钥与当前 active 版本及凭证校验，§6.4 |

- **验收与实测** V2 定向 `apps/server/tests/workerDeviceStopEvidence.integration.test.ts`、`apps/server/tests/workerDeviceConnections.integration.test.ts`、`apps/server/tests/auth.test.ts`，V3。撤销与 socket 写出争同一节点门，确认提交前后顺序，角色及 sid 失效范围真实观测。分别压首份许可应答和确认，设计到期不发首帧。补证挑战与提交都检查新 sid、原公钥及当前绑定；错设备、错轮、错水位、换发、重复与缺证不改变原正文或门。主管以 S6～S9 的真实 API、PG、帧、拒绝与相邻 CLI 样本验 M2 API 门。

### S10 断网、到期和切换身份时停工（M2）

- **范围** `.` Windows/Worker，预计 15 文件，依赖 S9 和主管 API 通过。`apps/desktop/src-tauri/src/main.rs`、`apps/desktop/src-tauri/src/worker_supervisor.rs`、`apps/desktop/src-tauri/src/worker_pairing.rs`、`apps/desktop/src-tauri/src/worker_session.rs`、`apps/desktop/src-tauri/src/worker_job.rs`、`apps/desktop/src-tauri/src/worker_pipe.rs`、`apps/desktop/src-tauri/src/worker_storage.rs`、`apps/desktop/src-tauri/src/worker_execution.rs`（新）、`apps/desktop/src-tauri/tests/worker_execution.rs`（新）、`packages/worker/src/client.ts`、`packages/worker/src/runtime/dispatchReceiptStore.ts`、`packages/worker/src/runtime/processRegistry.ts`、`packages/worker/src/runtime/sessionManager.ts`、`packages/worker/tests/approvalGate.test.ts`、`packages/worker/tests/workerDeviceExecution.test.ts`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.3 第 152–154 行、6.4 第 178–199 行、7 状态表；`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md` §1.1 AC-006、011～015、024～027。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 执行许可 | 连接代 | 当前连接代 | 各端独立单调时钟，旧代应答禁止使用，§6.4 |
| 执行许可 | 序号 | 单调递增 | 每 5 秒请求；从发出算 15 秒，等于截止即过期，§6.4 |
| 停工账本 | Job 实例 | 本产品当前用户进程组 | 执行前持久关联 S9 的原键字段，真实活动进程归零后写停止事实，§6.4 |
| 停工账本 | 停止水位 | 原账本水位 | 先持久推进到原轮挑战水位才提交；缺证保未知，§6.4 |

- **验收与实测** V4、V2 定向 `packages/worker/tests/workerDeviceExecution.test.ts`、`packages/worker/tests/approvalGate.test.ts`，V5。证明原任务运行标记先增长再停止、Job 树归零、新旧队列和终态不串；记录首许可、最后获准请求、本机截止、角色提交及复联时点。故意丢确认、在截止前/后恢复、真正 close、忽略晚帧和失败落盘。只读、授权内外、拒绝与超时查真实文件/命令。

### S11 主人选目标、停用和明确重配（M2）

- **范围** `.` Web/桌面，预计 12 文件，依赖 S10。`apps/web/src/App.tsx`、`apps/web/src/components/AppShell.tsx`、`apps/web/src/components/WorkerStatusPopover.tsx`、`apps/web/src/context/AuthContext.tsx`、`apps/web/src/hooks/useDesktopWorker.ts`、`apps/web/src/lib/desktopWorker.ts`、`apps/web/src/lib/desktopBridge.ts`、`apps/web/src/lib/api.ts`、`apps/web/src/components/WorkerDevicePicker.tsx`（新）、`apps/web/src/hooks/useChatWorkerTarget.ts`（新）、`apps/web/src/components/WorkerStatusPopover.test.tsx`、`apps/web/src/components/ChatWorkerTarget.test.tsx`（新）。覆盖 `App.tsx` 的实际聊天发送、目录入口及 `desktopBridge.ts` 的原生目录调用。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6 G2/G3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§3–4、6.2、6.4 第 170–176、189–199 行；`.docs/NBot/原型/桌面端自动配对/prototype.html` 停用与等待。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 设备操作 | `installId` | UUID | 显示可缩写，冲突多显示几位，操作完整编号，§3、6.2 |
| 设备操作 | `expectedRevision` | 非负整数 | 确认记录目标版本，冲突重读，§6.2 |
| 聊天目标 | `targetNodeId` | 可选节点标识 | 明确用户选定目标后贯穿本次消息，§6.4 |
| 聊天目标 | `installId` | 桌面目标 UUID | 当前选定归属，禁止其他设备内容混入，§6.4 |
| 停用重配 | 等待中枢确认 | 用户可观察状态 | 确认后仍等待，仅本安装本连接确认后上线，§3 |

- **验收与实测** V2 定向两份本片 `.test.tsx`，V1，V5 实际二次确认链路。A/B 同名显示、选定 A 再切换选择、取消、过期 409、家人调用与原轮重提分开验证。记录请求的完整 ID 和目标状态。旧身份清场完成才展示新身份。普通重试仅恢复连接，不重提旧输入。

### S12 用候选包双机联调（M2）

- **范围** `.` 验证，预计 5 文件，依赖 S11。`apps/server/tests/codeAttention.integration.test.ts`、`apps/server/tests/codeAttentionProtocol.integration.test.ts`、`apps/server/tests/codeAttentionVisits.integration.test.ts`、`apps/server/tests/codeAttentionReviewFixes.integration.test.ts`、`apps/server/tests/workerDeviceMatrix.integration.test.ts`（新）。复用已有夹具和原断言。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §6；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §7 DR-06 及三个黄金样例相应状态、§7.1；`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md` §§1.1–1.2。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 组合证据 | 来源归属 | 节点、账号、数据代 | 实际 A/B 时间窗重叠，核原卡、来源行和组计数，§7 DR-06 |
| 组合证据 | 水位 | 实际访问批次界限 | 只核销本批确证旧来源，新来源保持未读，§7 DR-06 |
| 组合证据 | 通知引用 | 不透明引用 | 有效点击准确命中，旧通知失败零写且无正文泄露，§7 DR-06 |

- **验收与实测** V1–V5。V2 运行上列五文件并重跑 S6～S11 定向。运行业务跨机组合：S15/17/18 历史来源重投影和双发送门，S19/20/22 原卡、水位、部分失败及重试，S24/25 通知和同 sid/换代。S16/21/23 的实际恢复切换随最终实现由 S13/S15 复跑；M2 先验证已有恢复边界与当前 B 正样本。重编同指纹候选包，真正完成 G1～G3，进 M2 双轴。

### S13 带旧队列和旧备份升级、退回再升级（M3）

- **范围** `.` Hub/PG16，预计 15 文件，依赖 S12 和 M2 双轴通过。`apps/server/drizzle/0058_worker_device_bindings.sql`、`apps/server/src/db/index.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/services/backupService.ts`、`apps/server/src/services/workerDevicePairing.ts`、`apps/server/src/services/workerDeviceDispatch.ts`、`apps/server/src/services/workerDeviceMigration.ts`（新）、`apps/server/src/routes/code.ts`、`apps/server/src/ws/workerHub.ts`、`apps/server/src/ws/clientHub.ts`、`apps/server/src/app.ts`、`apps/server/tests/backupRestoreMaintenance.integration.test.ts`、`apps/server/tests/codeDispatchMigration.test.ts`、`apps/server/tests/workerDeviceMigration.integration.test.ts`（新）、`apps/server/tests/workerDeviceRestore.integration.test.ts`（新）。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.1 第 101–109 行、6.5、7 第 274、277–278 行及 DR-06；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 4、5 轮。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 旧输入 | `legacy_unbound` | 持久分类 | 任何适用归属不明即隔离，防回退重派，§6.1 |
| 旧输入 | `attempts` | 既有计数 | 可信原生行值为 0 才进入未发候选，§6.1 |
| 旧输入 | `lease_version` | 既有计数 | 首次领取事务递增，为 0 才进入未发候选，§6.1 |
| 旧输入 | `last_attempt_at` | 时间或 null | 与租约均空且无其他动作证据才可确认未发，§6.1 |
| 绑定 | `bound_at` | timestamptz 或 null | 永久保留曾绑定事实，§6.5 |
| 绑定 | `node_id` | UUID 或 null | 外键置空触发撤销换代；同 UUID 导回不补绑，§6.5 |
| 恢复 | `dataEpoch` | 数据代 | 隔离目标产生新代，失败保持原代与原库，§6.5 |

- **验收与实测** V3，V2 定向上列三份测试，真实旧应用/受控 CLI 访问。原生与逻辑分别验证 0057/0058 清单、未知结构拒绝、切换失败保原库、旧应用保表读旧逻辑备份，删除节点、删用户、同 UUID 重导及首次票已取但尚无 hello 对照。验证 `0057→0058→0057→0058` 实际直发、领取和重连旧键零执行，相邻合规 CLI 可执行，回退中写的新旧格式再升级均按原证据分流。台账区分已停、确认未发和未确认；验证恢复后旧会话/票/决定/旧通知零写。主管查真迁移、旧应用和恢复失效 API 快照后过 M3 API 门。

### S14 恢复后明确重配，安装更新先停净（M3）

- **范围** `.` Windows/Worker/Web，预计 12 文件，依赖 S13 和主管 API 通过。`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/src-tauri/src/main.rs`、`apps/desktop/src-tauri/src/worker_supervisor.rs`、`apps/desktop/src-tauri/src/worker_pairing.rs`、`apps/desktop/src-tauri/src/worker_storage.rs`、`apps/desktop/src-tauri/src/worker_session.rs`、`apps/desktop/src-tauri/src/worker_maintenance.rs`（新）、`apps/desktop/src-tauri/windows/installer-hooks.nsh`（新）、`apps/desktop/src-tauri/tests/worker_maintenance.rs`（新）、`apps/web/src/context/AuthContext.tsx`、`apps/web/src/components/WorkerStatusPopover.tsx`、`apps/web/src/components/WorkerStatusPopover.test.tsx`。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §3；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.3 第 154–158 行、6.5 第 203–219 行、7.1 AC-005/009/016/021；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 2 轮 DR-07、第 5 轮 DR-04。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| `pendingPairing` | `clientRequestId` | UUID | 暂时 404/离线仍沿原申请，不开新号，§6.5 |
| 已绑定分区 | `dataEpoch` | 数据代 | 真恢复删行且旧申请失效后，须主人明确重配，§6.5 |
| 维护 | 安装模式 | 更新或卸载 | 同用户维护锁、预停回执、旧树归零，§6.3 |
| 维护 | 版本切换记录 | 持久维护记录 | 完整新旧资源集，失败恢复完整同版后解锁，§6.3 |

- **验收与实测** V4、V5，V2 定向 `apps/web/src/components/WorkerStatusPopover.test.tsx`。模拟真实更新中断、旧版无法可靠确认、文件替换失败、断网普通用户卸载。记录旧壳和子孙均退出、密文和安装号升级时保留、卸载仅清专属资料、遗留远端登记可单独停用。备份恢复缺行、他人 404、首次未决 404 产生不同出口，不把旧凭证、项目授权或旧轮补证归给新安装。

### S15 同一最终安装包验证并交接（M3）

- **范围** `.` 整批集成/Windows，预计 6 文件，依赖 S14。`apps/server/tests/workerDeviceMatrix.integration.test.ts`、`apps/server/tests/workerDeviceRestore.integration.test.ts`、`apps/server/tests/codeAttentionProtocol.integration.test.ts`、`apps/server/tests/codeAttentionVisits.integration.test.ts`、`apps/server/tests/codeAttentionCompatibility.integration.test.ts`、`apps/desktop/scripts/verify-worker-bundle.mjs`。阶段 4/5 的账本、报告和脱敏证据按 §2 追加，与源码需改范围分别核对。
- **必读** `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md` §§2–3、6；`.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md` §§6.3–6.5、7、7.1；`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md` §§1.1–1.2；`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md` 第 1～5 轮。

| 对象 | 字段 | 类型 | 约束及来源 |
| --- | --- | --- | --- |
| 候选包证据 | SHA-256 | 包及所需资源摘要 | 关联实际候选和现场环境，§6.3 |
| 候选包证据 | 签名状态 | 发行者、时间戳和链 | 记录默认保护和下载来源；隔离/无效对应修复或可信候选，§6.3 |
| 整批证据 | 版本和数据代 | 安装包、Hub、CLI、数据库实际值 | 以同一候选复测 §3，保留旧版正/反对照，§6.5、7 |

- **验收与实测** V1～V7。真实 PC 运行签名 NSIS 首装、托盘、运行中更新、失败恢复、断网卸载；隔离 PG16 实行逻辑与原生恢复，叠加 A/B 窗口复核历史 S15～S25 全组，含 S16/21/23 的旧代订阅、原链接、点击和决定。G1～G3、29 AC 和 9 DR 全部有新鲜证据，含覆盖、旧版本、安装器保护和恢复失败负例。按实际版本、工作区范围、哈希、脱敏证据生成提测快照，完成 M3 双轴和整体独立双轴；由主管核对提测门并交主人实测。

## 5. 执行中变更与受阻登记

状态枚举 `已拍板(覆盖契约)`、`待拍板(受阻)`、`仅记录(不改契约)`、`已废止`。

| 日期 | 受影响切片 | 变更或受阻描述 | 覆盖条款与是否需回写 `01`/`02` | 处理状态 |
| --- | --- | --- | --- | --- |
| 2026-12-22 | S5、S14、S15 | 主管 `e1093` / `msg_ccfe485c870d` 裁决。原派单 `resources/worker/cli.js` 引用旧看护器回退路径，随包资源与验收对齐 `worker/worker.mjs` + `worker/node.exe`。 | 执行锁定 `02` §6.3 第 149–151 行；沿用第 5 轮审查，无需回写 `01`/`02`。 | 仅记录(不改契约) |
| 2026-12-23 | S12 | DR-06 双机重叠联调捕获 `apps/server/src/ws/workerHub.ts` `freezeDeviceNodeSessionsLocked` 丢弃 `withAttentionWriteBatch` 返回 `change`，导致撤销/退出/降级/许可失效冻结后漏发 `code.attention.changed` 及终止卡片广播。主管批准最小扩界 5→6 文件（新增 `workerHub.ts`），参照 `handleWorkerOffline` 事务提交后补发并守住原 DR-06 断言。 | 落实 `02` §213 及 DR-06；无需回写 `01`/`02`。 | 仅记录(不改契约) |
| 2026-12-23 | S12、M2 门禁、S15 | 主人 `e1114` 回答 `e1112`：M2 双轴代码缺陷已清零，批准将同候选双真实 Windows PC G1–G3 与签名验收（`M2-SPEC-05`/`M2-ENG-07`，同源 `E-M1-02`）一并延期至 `M3/S15/V5` 集中验收，立即放行进入 M3；未完成前严禁标 `release_ready=true`。 | 调整 M2→M3 阶段门验证时机（不删减最终验收要求）；无需回写 `01`/`02`。 | 已拍板(覆盖契约) |
| 2026-12-23 | S13 | PG16.13 实测 `0058` 触发器 `worker_device_bindings_node_detach` 进入 `pg_dump --format=custom` 后被两处既有解析拒绝。主管核准最小扩界 15→17 文件（实际改动 15 文件）：`backupRestoreArchive.ts` `parseToc` 仅放行 `public.worker_device_bindings` 合法 `TRIGGER`；`backupRestoreSql.ts` `RestoreSqlPolicy.classifyTokens` 仅放行同表且 `EXECUTE FUNCTION public.worker_device_bindings_revoke_on_node_detach()` 的 `DROP/CREATE TRIGGER`，均补拒绝负例。 | 兼容既有 `0058` 触发器原生备份恢复，不放宽安全白名单；无需回写 `01`/`02`。 | 仅记录(不改契约) |
| 2026-12-23 | S13、M3 终审 | 已拍板（全自动接受推荐及对应代价）对齐 `M3-SPEC-04`/`M3-ENG-04` 与既有 S21 防重放契约：切换前校验拒绝（422）保留原库与原 `dataEpoch`；排空进入替换阶段后的回放失败（500）回滚全部业务数据，**沿用既有 S21 独立提交推进新 `dataEpoch`** 以杜绝旧会话/旧令牌重放，代价是切换后失败须重新登录。不削弱 `codeAttentionCompatibility:3955/4002` 防重放断言。 | 澄清 `02 §6.5` 与 `03 S13` 对两类恢复失败的区分表述（以 S21 既有安全实现为准）。 | 已拍板(覆盖契约) |
| 2026-12-23 | M3 终审 | 主人 `e1135` 书面特批突破 3 轮上限做唯一 1 轮极窄收口（`89ba14cf`，仅修 `M3-ENG-02/SPEC-06` `FINALIZE` 删除与补偿顺序、`M3-ENG-06/SPEC-07` `targetDir` 绑定与半写登记优先恢复并补 4 项故障实测）。 | 仅授权本次极窄收口（不改既有业务契约，后续若仍未过再报主人）。 | 仅记录(不改契约) |
| 2026-12-24 | M3 终审 | 主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮极窄收口（`62c399ae4513487561a10bef212d749d7ef0a154`，3 文件，仅修 `M3-SPEC-10` 首条消息成功/`queued` 迟到回执不再恢复可发送草稿、`M3-ENG-09` 设备列表先于汇总返回失权立即撤销旧许可）。 | 仅授权本次极窄收口（不改既有业务契约，后续若仍未过再报主人）。 | 仅记录(不改契约) |
