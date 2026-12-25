# NBot 桌面端内置 Worker 与自动配对 · 交付与交接卡（事项 74 · 阶段 6 / wf-ship 模式 A）

> 交付类型：研发团队 / 多仓上线收官交付（长期事实源，严守「引用不复制」）｜生成日期：`2026-12-24`
> 路径基准：工作区根 `desktop-bundled-worker/`；仓外审查与证据目录 `../desktop-bundled-worker-review/` 为同级目录。
> 上游索引：
> - `01` `.docs/NBot/01-NBot-桌面端内置Worker与自动配对-需求说明.md`（SHA-256 `1DDCDE6E…F61E61D`，与本卡重算一致）
> - `02` `.docs/NBot/02-NBot-桌面端内置Worker与自动配对-方案设计.md`（SHA-256 `9C5C8A41…8B2A`，与本卡重算一致）
> - `03` `.docs/NBot/03-NBot-桌面端内置Worker与自动配对-实现切片计划.md`（批次协议、账本与事件表唯一事实源）
> - 独立检查：`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md`（SHA-256 `E05265D3…BF6BC`）、`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md`（SHA-256 `BC8DEAE6…094A9`）
> - 正式双轴报告：`../desktop-bundled-worker-review/审查/模块审查/M1.md`、`M2.md`、`M3.md`、`../desktop-bundled-worker-review/审查/最新审查.md`、`../desktop-bundled-worker-review/审查/最新提测.md`
> 批次协议：`desktop-bundled-worker-auto` / `auto-review-v2` / `version=1` / `modules=[M1,M2,M3]` / `choice=standard` / 来源 `item 74 event e1075 (2026-12-22)`；完整选择原话见 `03` 文首。
> 分支与版本：`feat/desktop-bundled-worker`；第 8 轮复审回修后端 `b0de29d181198c85db891da294c562ec30ca601c`、前端 `ec9724c675db7f4a7b2bbdacbc2dd7a900205fe5`；`OVERALL-ENG-01` 根 `npm test` 闭环回修 `4cbf4752b7002cb6dabf56e7b1d08797916197df`；V5-WIN-02 前后端第 1 轮（后端 `6fbf816dd6368767916e3588c1e295402dac6e51`，19 文件；前端 `263249aee14c54215c3d83a49a7b2b692c81a71a`，42 文件）、V5-WIN-01（`7cc43df83dab9818d0e115c7127545679e8d94fa`，4 文件）与第 9 轮定向复审回修前端第 2 轮 `e4f8f2b5a12b1567f9c8231b770865cffdb1d176`（10 文件；前端累计 2 轮）仍在链上；V5-WIN-02 前端累计第 3 轮（上限终结轮）按主管派发只读攻坚蓝图 A1–A8 / B1–B6 落实 `3623ce9415d90020851a8f2fcabb37f6b6b99fe2`（6 文件：`apps/web/src/App.tsx`、`apps/web/src/hooks/useCodeSendQueue.ts`、`apps/web/src/lib/codeStatusSource.ts`、`apps/web/src/lib/api.ts`、`apps/web/tests/codeV5Win02.test.tsx`、`apps/web/tests/codeSendQueue.test.tsx`）已本地提交；随后按主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮极窄收口，修复 `M3-SPEC-10` 与 `M3-ENG-09` 的 `62c399ae4513487561a10bef212d749d7ef0a154`（3 文件：`apps/web/src/App.tsx`、`apps/web/src/lib/codeStatusSource.ts`、`apps/web/tests/codeV5Win02.test.tsx`）已本地提交，并在 `62c399a` 代码树上重编最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（333,515,381 B，`NotSigned`；新 Web 产物 `index-BpEDCdSz.js`/`code-workbench-C3Pcl44o.js`/`index-CsUR2-ih.css` 编入新 `nbot-desktop.exe` `24f15eb7…`，随包 `worker.mjs` `dd0ad540…` 未变；证据 `evidence/V5-WIN-02/r12-frontend/`），文档记录本次提交；相对 `origin/main`（`689aef73c60f9c6e876ee5247bb747db42e0208c`）领先 56 个提交（其中 M1 起点 `697eec8` 以来 55 个）。**尚未 `git push`、未合并 `main`、未触发 Android APK、未部署测试服或生产。**

---

## 0. 交付就绪状态与仓库快照（Stage 0 实查，先于落盘）

> ### 🔴 红灯阻断：本批不具备发布条件（`release_ready=false` / `ready=false` / `test_ready=false`）
> 严禁把本卡当作发布放行。以下阻断项须全部核销后，才可由研发主管按原授权推进；生产部署每次仍须主人单独批准。
>
> 1. **外部 V5 尚未完成（实质阻断，唯一未核销审查门禁）**：V5 实机首轮发现 `V5-WIN-01`（Windows 发布版 `resource_dir()` 返回 `\\?\C:\...` 逐字路径，致随包 `worker.mjs` 静默 exit 0），已按第 1 轮极窄根因修复（`7cc43df`），并叠加 V5-WIN-02 前后端第 1 轮、第 8/9 轮复审回修、`OVERALL-ENG-01` 闭环、前端累计第 3 轮攻坚蓝图 `3623ce9`（6 文件）及主人 `e1190` 特批极窄收口 `62c399a`（3 文件）后，在 `62c399a` 代码树上重编最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`；受信代码签名证书与时间戳仍缺失，最新候选 `NBot_0.1.0_x64-setup.exe`（`5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`，333,515,381 B）与 `nbot-desktop.exe`（15,557,632 B，`24f15eb7…`）均为 `NotSigned`；两台物理 Windows PC 需用新候选复测 G1–G3、托盘、运行中升级、失败回滚、断网卸载、独立 CLI 连续性。对应 `E-M1-02` / `M2-SPEC-05` / `M2-ENG-07`（同源），详见 §4。
> 2. **人工验收未完成（实质阻断）**：`03` 六态账本共 15 片，全部仍为 `自测通过`（`已验收 0` / `待人工测试 0` / `进行中 0` / `待开工 0` / `受阻 0`）；主人未执行最终验收，尚无切片进入 `待人工测试`。
> 3. **`handoff_audit.py` 机械门禁全部为 false（真实告警 + 格式不兼容并存）**：`review_gates` 为 `{模块: M1/M2/M3 全 false, 整体: false, 合并: false, 测试部署: false}`；`warnings` 含 4 份未跟踪 Tauri 生成 schema（脏工作区）、36 条宽口径脱敏告警、1 条上游模板 `TODO` 注释、事件表无法被新版协议机器解析（`E-M1-01`）、M1/M2/M3/整体合并报告被脚本判 `unknown`、计划与审查材料分属不同目录、15 片未验收/未待人工测试等。逐条原样见 §5。
> 4. **文档与口径缺口**：`03` §2.4 质量与耗时表只有「设计提前发现」列有值，其余列为空（脚本 `metrics` 对应项均为 null）；`02` §6.5 关于「失败保留原库、原数据代」的旧表述尚未回写为 `03` §5 已拍板的 S21 对齐口径；`03` §2.2 逐问题事件表是叙事格式，不能被新版脚本作为事件消费。
>
> **可以确认、但不得越界的结论**：M1、M2、M3 与整体在 `standard` 档的独立双轴审查中，**代码与自动化项 100% 清零（0 阻塞 / 0 必须修复）**（针对第 5 轮快照）；整体 14/14、M1 13/13、M2 1 条、M3 0 条 `MECH-SEC-01` 命中已逐条回源确认为误报；R4-fe 在未签名候选上通过真实生成脚本流程 27/27、GUI 4/4、Rust 105/105、V1 三项与包校验；V5 实机首轮发现 `V5-WIN-01` 后已第 1 轮极窄修复，并叠加 V5-WIN-02 前后端第 1 轮、第 8/9 轮复审回修、`OVERALL-ENG-01` 闭环、前端累计第 3 轮攻坚蓝图 `3623ce9`（6 文件）及主人 `e1190` 特批极窄收口 `62c399a`（3 文件，修 `M3-SPEC-10` 与 `M3-ENG-09`），本轮新增 4 个回归用例先红后绿（基线源码 4 failed / 32 skipped → 4 passed；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58），Web 全量 **76 文件 / 826 用例**全过，根 `npm test` 在受测提交 `62c399a` 隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME` 实跑 exit 0 / 0 failed（208 文件：207 passed / 1 skipped；1811 用例：1748 passed / 63 skipped，1465.96s），并在 `62c399a` 代码树上重编最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（333,515,381 B，`NotSigned`；`verify-worker-bundle` 9/9、`nsis-inspect` 405/405、Rust 113/113，详见 `03` §2.2 E-M3-22 与 `evidence/V5-WIN-02/r12-frontend/`），当前范围 154 路径（M3 103 路径）待主管安排独立定向复审。**但双轴正式结论仍带外部 V5 待核实项（不通过），且机械门禁与人工验收均未通过，故本批只能停在阶段 6 交付沉淀，继续保留 `release_ready=false`。**

### 0.1 仓库快照（`handoff_audit.py` 与 `git` 实查）

| 角色 | 仓库目录 | 当前分支 | HEAD | 工作区状态 | 相对基线 |
| --- | --- | --- | --- | --- | --- |
| 全栈 Monorepo（Hub + Web + Tauri 桌面端 + Worker + 共享契约） | `.` | `feat/desktop-bundled-worker` | 本次文档提交（父 `62c399a`；代码终点 `62c399a`） | ⚠️ 存在未提交改动：4 份**未跟踪**生成物 `apps/desktop/src-tauri/gen/schemas/{acl-manifests,capabilities,desktop-schema,windows-schema}.json`；已跟踪修改 0 | `origin/main` = `689aef73c6…`（领先 56 提交）；审计实际比较基线取 `03` §2.3 的 M1 起点 `697eec828b…`（领先 55 提交）；`merge-base(origin/main, HEAD)` = `689aef73c6…` |

- **涉及 SQL 脚本**：`apps/server/drizzle/0058_worker_device_bindings.sql`（仅此一份；`03` §1.2 约定为可重复执行、只扩展）。
- **模块起点**：M1 `697eec828bcada5a8ee836d8da18325d844377ca`；M2 `c1bdb4f1373f0e07036d5e2931fd38e2faa751bd`；M3 `6b7a92dab4808f6ac53f23a23cf3dd9d89314b19`。
- **受众**：按 `项目基线.md` §1 默认受众——主人侧重技术与运维部署，家人侧重低门槛日常使用；本卡第 1 节按人话写，技术证据与清单见第 2–5 节及附录。

### 0.2 模块与整体审查快照（逐模块列明范围、版本与结论）

| 范围 | 报告 | 轮次 | 快照 HEAD | 范围/指纹 | 双轴结论与余项 |
| --- | --- | --- | --- | --- | --- |
| M1 | `../desktop-bundled-worker-review/审查/模块审查/M1.md` | 第 1 轮完整审查 | `f0305992dfb4…` | 52 路径；`scope=range`；指纹 `fc0685eaa3de…` | 轴 1 通过（0/0/0）；轴 2 不通过（0 阻塞 / 重要 2 待核实：`ENG-01` 已补登记于 `03` §2.3，`ENG-02` 按 `auto-review-v2` 登记外部前提留 V5；零代码缺陷）；`MECH-SEC-01` 13/13 误报；快照缺 `auto_code_review`/`implementation`/`delivery_matched`，且 scope 为 `range` 而非 `M1` |
| M2 | `../desktop-bundled-worker-review/审查/模块审查/M2.md` | 第 2 轮定向复审（第 1 轮完整审查见 `M2-axis1.md`/`M2-axis2.md`） | `ab19c7d3e107…` | 63 路径；指纹 `1513b488b432…`；`delivery_matched=true` | 第 1 轮轴 1 阻塞 2/重要 3、轴 2 阻塞 2/重要 5/建议 1；第 2 轮 `M2-SPEC-01～04` 与 `M2-ENG-01～06` 全核销，双轴 0 阻塞 / 0 必须修复；双轴仍为 `不通过`，唯一余项 `M2-SPEC-05` / `M2-ENG-07`（外部 V5 待核实）；建议 `M2-ENG-08`（`gen/schemas`）；`MECH-SEC-01` 1 条误报 |
| M3 | `../desktop-bundled-worker-review/审查/模块审查/M3.md` | 第 5 轮定向复审（第 1 轮完整 + 第 2～4 轮见 `M3-axis*-r*.md`） | `d61f5300e815…` | 36 路径；指纹 `80f815a9d535…`；`delivery_matched=true` | 轴 1 `通过`（0/0/0，`M3-SPEC-06/07` 核销）；轴 2 不通过（0 阻塞 / 1 重要 待核实 `M2-ENG-07`，`M3-ENG-02/06` 已核销）；`MECH=0`；第 4 轮曾因 `M3-ENG-02/M3-SPEC-06` 第 3 次实质回修未过触发熔断（`E-M3-12`），主人 `e1135` 书面特批第 4 轮极窄收口（5 文件 `89ba14cf`）后第 5 轮清零 |
| 整体 | `../desktop-bundled-worker-review/审查/最新审查.md` | 第 5 轮定向复审（第 1～4 轮见 `整体-axis*-r*.md`） | `d61f5300e815…` | 107 路径（含 4 未跟踪 schema）；指纹 `dc4c559a1b6c…`；`delivery_matched=true`；contract `8921c0f2…` | 全批代码与自动化项清零；轴 1 不通过（0 阻塞 / 1 重要 待核实 `M2-SPEC-05`），轴 2 不通过（0/1/0 待核实 `M2-ENG-07`）；`MECH-SEC-01` 14/14 误报；建议进入阶段 6 交付沉淀并保留 `release_ready=false` |

- **旧版/合并报告处理说明**：上述报告为“双轴分稿合并”的详细叙事格式；其 `审查快照` 指纹经本角色只读重算全部一致（见 §5.4），且当时 `contract_digest`、工作区摘要、HEAD 审查记录更新均与第 5 轮快照一致。但脚本 `review_records.py` 不能解析该格式，机械状态按 `unknown` 保留，**本卡不以人工重算替代脚本通过**。
- **V5-WIN-01 / V5-WIN-02 修复不在上述第 5 轮审查快照内**：代码终点由 `89ba14cf` 经 `7cc43df`（V5-WIN-01 4 文件）、`6fbf816`（V5-WIN-02 后端 19 文件）、`263249a`（前端 42 文件）、`b0de29d`（后端 2 文件）、`ec9724c`（前端 13 文件）、`4cbf475`（根 `npm test` 闭环 5 文件）、`e4f8f2b`（前端第 2 轮 10 文件）前进到 `3623ce9`（前端累计第 3 轮攻坚蓝图 6 文件）与 `62c399a`（主人 `e1190` 特批极窄收口 3 文件），整体范围仍为 154 路径（M3 103 路径，含 4 份未跟踪 `gen/schemas` 与 `03`/`04` 文档）。既有双轴结论仅对旧快照有效；V5-WIN-01、V5-WIN-02 前后端各轮、前端累计第 3 轮 `3623ce9` 与 `e1190` 特批极窄收口 `62c399a` 待主管派独立定向复审，`release_ready=false` 保持不变。
- **模块报告之外的关键证据**：`../desktop-bundled-worker-review/evidence/M3/S13/07-m3-api-samples.md`、`evidence/M3/S15/README.md`（29 AC / 9 DR / G1–G3 映射）、`evidence/M3/R4-fe/README.md`。

---

## 1. 一屏人话使用指南（主人装好之后怎么用）

> 依据 `01` §§2–3、§6 与 `02` §§3–4、§6 归纳；业务原文以 `01` 为准，交互细节以 `02` 为准，本卡只做操作速览。

### 1.1 首次安装与自动配对上线

1. **装包**：双击 Windows 安装包（`NBot_0.1.0_x64-setup.exe`，当前用户安装，不需要管理员；包内自带便携 Node 与离线 WebView2 资源，新电脑不必另装 Node）。
2. **先登录，再上线**：打开桌面端，未登录时只会提示“需要主人登录”，不会启动本机代理。用主人账号登录当前中枢后，桌面端自动为这台安装登记、配对并启动本机 Worker；等“电脑状态”浮层显示**本机在线**（当前中枢已确认这台安装）才算真的上线。只看到本机进程在跑、或另一台电脑在线，都不算。
3. **首次授权目录**：上线后还没有工作目录时，浮层会显示「授权本机目录」，仍按原有方式由主人选择并授权；自动配对不会扩大任何目录权限。
4. **家人账号**：家人可以正常使用 NBot，但看不到主人的设备配对、重启或凭证入口；直接调用控制操作会被拒绝并提示需主人权限，旧设备详情与凭证不会返回。

### 1.2 在浮层里认出这台电脑

- 原有“电脑状态”浮层会显示：当前中枢、**本机**标识、安装编号（短编号冲突时自动显示更多位，操作始终指向完整编号）、在线/连接中/离线状态、最后确认时间、失败原因与重试入口。
- 正常上线只表示“可通信”；真正能接活还要等本机拿到当前中枢确认的执行许可、目录同步与对账就绪。浮层里设备清单可展开查看本机与其他已配对电脑。

### 1.3 两台同名电脑怎么区分与选择

- 两台电脑主机名相同也没关系：每台安装有独立安装编号与独立凭证，浮层用「本机」、安装编号和中枢名称区分；两台可以同时在线、各接各的工作。
- 派给书房的任务只由书房接收；书房完全退出后，书房显示离线，客厅继续在线；给书房的工作**不会**转给客厅。已有命令行 Worker 也不会被桌面端静默顶替。

### 1.4 普通聊天里怎么指定从哪台电脑读文件

- 有多台可选时，聊天里会先请你选一台；没有指定时不会替你猜。
- 选定的书房离线时，会提示书房离线；即使客厅有同名文件也不会去读。
- 只有当前主人名下恰好只有一台可寻址设备时，才沿用原来单机入口的习惯。

### 1.5 停用一台电脑（例如书房丢了）与确认重配

1. 在另一台主人设备（如客厅、手机网页的主人会话）打开设备清单，选中目标设备；二次确认时会再次显示目标名称与完整编号。
2. 停用后，书房立即停止接新任务与新本机操作；普通“重试连接”、后台自动恢复、重开桌面都不能恢复权限，会提示“需主人重新配对”。
3. 主人明确点“重新配对”后，书房先显示“等待中枢确认”，这期间不能接活；等中枢确认本次连接后才重新上线。旧凭证不会复活，客厅照常工作。

### 1.6 收起托盘、完全退出、换账号、换中枢、角色被降级

- **收起到托盘**：当前会话保持在线，工作继续；测试时收起前后各派一件标记任务，都应到原电脑原目录。
- **完全退出桌面**：结束桌面托管的 Worker 及其子进程（不会按进程名误杀独立命令行 Node）；下次打开先核验主人会话，有效会话沿用同一安装。
- **退出登录 / 切换账号 / 更改中枢地址 / 被降为家人**：本机立即封旧代并停止旧 Worker 和本机操作（本机点的退出即使断网也立即生效；静默断网最迟在 15 秒执行许可到期时停工）。
- **旧任务不会“假成功”**：已运行且确认停下的显示“已中断”，确认从未启动的显示“已取消”；证据不足时显示“待核对”或“执行结果未确认”，保留已写正文。旧排队请求不会在重连、换电脑或换账号后重新执行；需要重提时走原发送入口发一条新消息（新 `clientMsgId`）。
- **断网期间被远端降级**：本机先按断线/许可到期停工并显示离线；恢复联网并核实角色后才提示“需主人登录”。

### 1.7 升级、修复与卸载（含断网）

- **升级**：安装新版覆盖即可。安装器会先让旧桌面停派、保存回执、收回旧 Worker 并等旧进程归零，再校验完整新资源后替换；失败会恢复到完整旧版。**保留**同一安装编号、本机安全保存的设备凭证、目录授权与待补证记录，不会变成一台新设备。
- **组件缺失或损坏**：浮层提示“修复桌面安装包”，保持未上线；用完整安装包修复后再登录确认。不会偷偷用系统 Node 或开发目录补上。
- **版本不兼容**：中枢拒绝旧协议时提示更新，未上线；换匹配版本后才登记。
- **断网卸载**：可以离线卸载；卸载前钩子会先停净本产品进程，只清理本产品当前用户专属资料（安装目录与本产品身份/凭证分区），**不会**动独立命令行 Worker 的 `NBOT_HOME` 与项目文件。断网时不能替主人向中枢确认撤销，旧的远端登记可之后从另一台主人设备单独停用；重装会生成新身份，不能按主机名认领旧工作区。
- **凭证保存失败**：提示修复本机安全存储，保持未上线；不会退回到普通配置文件里明文保存。

### 1.8 独立命令行 Worker 还能用吗

- 能。已有命令行使用者继续用原有 `NBOT_HUB_WS_URL` + `NBOT_WORKER_TOKEN` / `WORKER_TOKEN` 启动独立 Worker；它与桌面端分区、进程和恢复记录互不共享。桌面登录、重启、退登、升级、卸载都只管桌面自己托管的进程，不应顶替、停止或影响独立 CLI。

### 1.9 常见提示与处理（速查）

| 看到的现象 | 意思 | 你该做什么 |
| --- | --- | --- |
| “正在连接这台电脑 / 本机离线” | 还没拿到当前中枢对本机的确认，或暂时断网/中枢无响应 | 检查中枢可达后点重试；即使另一台在线也不能代报本机在线 |
| “需要主人登录” | 未登录、会话失效，或当前身份不是主人 | 用主人账号登录当前中枢；家人只能使用普通功能 |
| “更新桌面端” | 中枢不接受当前握手/版本 | 安装新版桌面包后再试 |
| “修复桌面安装包” | 随包 Worker、Node 或资源缺失/损坏 | 用完整安装包修复/重装；期间保持未上线 |
| “修复本机安全存储” | 设备凭证无法安全保存或读取 | 修复 Windows 当前用户配置/DPAPI 存储后重试，不会明文降级 |
| “需主人重新配对” | 本机被停用/撤销，或数据恢复后原登记已失效 | 主人明确点“重新配对”，等中枢确认本机后才上线 |
| 任务显示“待核对 / 已中断 / 已取消 / 执行结果未确认” | 旧轮无法确认或已停止 | 查看已保留正文；按提示核对或重新发送新消息；不要指望旧请求自动重跑 |

> **原型说明**：`.docs/NBot/原型/桌面端自动配对/prototype.html` 的三态演示已完成使命，**可归档或清理**；正式验收以真实中枢确认与实机为准。

---

## 2. 最终候选产物与全链新鲜证据总账

### 2.1 最终候选产物（2026-12-24 本角色实查复核）

| 产物 | 路径（相对工作区根；构建产物已被 `.gitignore` 忽略） | 字节数 | SHA-256 | Authenticode / 说明 |
| --- | --- | ---: | --- | --- |
| NSIS 安装包（最新候选，含 V5-WIN-01 修复 + V5-WIN-02 前后端第 1 轮 + 第 8/9 轮复审回修 + `OVERALL-ENG-01` 闭环 + 前端累计第 3 轮攻坚蓝图 `3623ce9` + `e1190` 特批极窄收口 `62c399a`；在 `62c399a` 代码树上重编，新 Web 产物 `index-BpEDCdSz.js`/`code-workbench-C3Pcl44o.js`/`index-CsUR2-ih.css` 已编入 `nbot-desktop.exe`，随包 `worker.mjs` 未变） | `apps/desktop/src-tauri/target/release/bundle/nsis/NBot_0.1.0_x64-setup.exe` | 333,515,381 | `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` | **NotSigned**（本角色重算哈希一致；未签名，V5 待签） |
| 桌面主程序 | `apps/desktop/src-tauri/target/release/nbot-desktop.exe` | 15,557,632 | `24f15eb77df92aff7061cc1325c62b43ee9e96d85faa26fa9ed213c6b7029371` | **NotSigned**（本角色重算哈希一致；因嵌入新 Web 产物与 `bundle-manifest.json` 摘要重编） |
| 随包 Node（便携） | `apps/desktop/src-tauri/dist/resources/worker/node.exe` | 91,081,032 | `48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e` | **Valid**：CN=OpenJS Foundation；Issuer CN=Microsoft ID Verified CS EOC CA 03；时间戳 CN=Microsoft Public RSA Time Stamping Authority；版本 `v24.24.0` |
| 随包 Worker 入口 | `apps/desktop/src-tauri/dist/resources/worker/worker.mjs` | 1,068,011 | `dd0ad5406caf7a7680614e2c5cc913e4d69e759d652fb4b870c66f93ce5f11b5` | ESM 单入口（含 V5-WIN-01 入口归一化、V5-WIN-02 后端第 1 轮与 `4cbf475` `packages/worker/src/client.ts` `revokeProject` `busyAtRevoke` 快照修复——bundle 内实测含 `busyAtRevoke`/`hasInFlightWorkForRevoke`；第 9 轮与本轮第 3 轮均未改 Worker/后端，摘要未变；Claude manifest 内联、Cursor 固定子模式、内置工作流等资源由清单约定） |
| 随包清单 | `apps/desktop/src-tauri/dist/resources/worker/bundle-manifest.json` | 93,713 | `1c8642c471975956b189fdcc477ced72b5d3846d1ab355fd93c9df853eeb6bf1` | 404 个文件 / 112,087,769 B 的逐文件摘要清单（摘要已编入 `nbot-desktop.exe`；`worker/worker.mjs` 条目摘要与上表一致） |
| 最终生成的 NSIS 脚本 | `apps/desktop/src-tauri/target/release/nsis/x64/installer.nsi` | 166,585（1,558 行） | `c9b7245b7b7653113358301ef216fca112287eaa2ab83dc4de60a5b178201614` | 本角色重算哈希与行数一致；静态核对与 405/405 资源/删除对账见 `evidence/V5-WIN-02/r12-frontend/logs/13-nsis-inspect.log`（R4 模板/钩子未改动：hooks `fa9f4e49…`、template `0114eb8f…`、nbot-reinstall `14fd72fe…`、tauri.conf `db596178…`；生成脚本的资源枚举顺序随每次构建变化，资源集 405/405 一致） |
| 安装器定制源文件 | `apps/desktop/src-tauri/windows/{installer-template.nsi,installer-hooks.nsh,nbot-reinstall.nsh}` | — | 见 `evidence/M3/R4-fe/README.md` §1 | 已由 R4 提交 `89ba14cf` 定稿，未再改动 |

- **旧候选均已作废，不得用于验收**：S5 `7416f2e5…`、S12 `1a9d7a7e…`、S15 `351d6ac3…`、R1 `aecf8152…`、R2 `823b3eea…`、R3 `50ebc169…`、R4 `4161a8e4…`、V5-WIN-01 候选 `554a8d75…`、V5-WIN-02 首轮候选 `43feb575…`、第 8 轮复审回修候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`、`r9-nsis-sync` 候选 `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b`、第 9 轮候选 `dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a` 与第 3 轮攻坚蓝图候选 `93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1` 均被在 `62c399a` 代码树上重编的最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` 取代（旧候选不含本轮 `e1190` 特批极窄收口 Web 产物）。**签名会改变文件字节**：V5 必须对签名后的新候选重新记录字节数与 SHA-256，并绑定全部实机证据，不能沿用 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` 作为已签名包哈希。

### 2.2 双轴审查指纹总账（`standard` / `auto-review-v2`）

| 范围 | 轮次 | 代码与自动化项 | 报告指纹 | 外部待核实项 |
| --- | --- | --- | --- | --- |
| M1 | 1 | 0 阻塞 / 0 必须修复；0 代码缺陷 | `fc0685eaa3de655e09d8f8d30cfc74528bea3d88273571325be292398bd29100` | `ENG-02`（同源 V5）；`ENG-01` 已补登记 |
| M2 | 2 | 0 阻塞 / 0 必须修复 | `1513b488b432255432dff812c7521e7a47fb0bf8e048e9444cf08df9103120cb` | `M2-SPEC-05` / `M2-ENG-07`（V5）；建议 `M2-ENG-08` |
| M3 | 5 | 0 阻塞 / 0 必须修复 | `80f815a9d535dd2b6e960fd2422a87a626bf3c8d7451db7699e4d431b394e396` | `M2-ENG-07`（V5，结转） |
| 整体 | 5 | 0 阻塞 / 0 必须修复；107 路径；`delivery_matched=true` | `dc4c559a1b6cbd59538aa64a64a0d2d210713e58b016d1e3b27d92934e604658` | `M2-SPEC-05` / `M2-ENG-07`（V5） |

- 当前 `contract_digest` 仍为 `8921c0f209c406ca1d9813ff5832dd5c06f3478c4e15a106820bcf2cedf55ae6`（V5-WIN-01 / V5-WIN-02 只改业务/前端与 `03` §2.2 运行记录，不改契约段）；当前 HEAD 相对第 5 轮快照 HEAD `d61f530` 新增代码提交 `7cc43df`（4 文件）、`6fbf816`（19 文件）、`263249a`（42 文件）、`b0de29d`（2 文件）、`ec9724c`（13 文件）、`4cbf475`（5 文件）、`e4f8f2b`（10 文件）、`3623ce9`（6 文件）与 `62c399a`（3 文件）及文档记录；工作区摘要已变化（`only_review_updates=false`），第 5 轮双轴报告不覆盖新提交，须按 V5-WIN-01 / V5-WIN-02 受影响范围完成独立定向复审后再议发布。
- 机械复核：M1 13/13、M2 第 2 轮 1/1、M3 第 5 轮 0、整体 14/14 `MECH-SEC-01` 均逐条回源为“登录态字段/内存传递/测试夹具”类误报（详见各报告）。

### 2.3 自动化与静态验证新鲜证据

| 证据批次 | 对应候选 | 实测结果（原始日志路径见证据 README） |
| --- | --- | --- |
| **V5-WIN-01 第 1 轮修复（`7cc43df`，候选 `554a8d75…`）** | `554a8d75…` | 先红后绿：修复前旧随包 `worker.mjs` 以 `\\?\` 入口（含逐字 `node.exe`+入口）静默 exit 0、无输出；修复后标准与逐字入口均进入 `main()` 并发出 `ticket.request`，逐字 `--nbot-self-check` 工作流正常；`cargo test --locked` **113/113**（14 unit + 27 execution + 38 maintenance + 34 pairing，含新增 2 单测）；Worker 全量 **39 文件 / 267 用例** + Web 定向 **2 文件 / 37 用例** = 41 文件 / 304 passed；`verify-worker-bundle` 静态 404 文件 / 112,087,128 B + 自包含实测 + **8/8** 负例 + Windows 逐字入口回归；`nsis-inspect` PASS（405/405 资源与删除对账，模板/钩子未改）；`npm run typecheck` / `lint` / `build` 退出 0；`git diff --check 697eec8..HEAD` 退出 0；脱敏 0 命中。证据：`evidence/V5-WIN-01/README.md` |
| **V5-WIN-02 前后端第 1 轮（`6fbf816` / `263249a`，首轮候选 `43feb575…`）** | `43feb575…`（已作废） | 后端：旧 CLI 同路径工作区 `POST /projects/:id/claim` 与 `claimLegacy`、无 `installId` 汇总 `onlineDeviceInstallIds`/`preferredInstallId` 与服务端旧文案清零；后端 `codeLegacyProjectClaim` 5/5（PGlite 5/5、PG16 5/5）+ PG16 关键回归全过。前端：新增 `codeV5Win02.test.tsx` 先红后绿 4/4；Web 全量 **76 文件 / 789 用例**全过；`npm run typecheck` / `lint` / `build` 退出 0；`grep -rn '主力电脑' apps/web/src` 0 命中；重编候选 333,501,740 B `43feb575…`、`nbot-desktop.exe` 15,551,488 B `130edde1…` 仍 `NotSigned`；`verify-worker-bundle --self-test --negative-tests` 9/9、`nsis-inspect` PASS、Rust 113/113；证据 `evidence/V5-WIN-02/` |
| **第 8 轮复审回修（后端 `b0de29d` 2 文件 / 前端 `ec9724c` 13 文件，当轮候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`，已被 `r9-nsis-sync` 重编候选 `a494762c…` 取代）** | `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e` | 修复 `M3-ENG-11`（接管期间断线与换代关键窗口屏障 + 最小根因，PG16 13/13、PGlite 8/8+5 跳过）、`M3-SPEC-08`/`M3-ENG-09`（切机迟到刷新统一 `identityScope+requestSeq+selectionEpoch` 保护与已确认快照写绑定）、`M3-SPEC-09`（远程在线展示与同快照 `online && canDispatch===true` 写门禁分离，未知/待许可只读并展示等待提示）、`M3-ENG-10`（状态浮层与接管确认模态框焦点交接/约束/复位）；新增回归先红后绿 **7 failed → 11 passed**，Web 全量 **76 文件 / 796 用例**，根 `npm test` 实跑 exit 1（208 文件 / 1781 用例：1713 passed / 5 failed / 63 skipped；5 项失败均位于未改动 `apps/server/tests`，`OVERALL-ENG-01` 未闭环，详见 `03` §2.2 E-M3-18）；`typecheck`/`lint`/`build`/`build:desktop` 退出 0；重编候选 **333,516,365 B `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`**、`nbot-desktop.exe` 15,553,536 B `004406cd…` 仍 `NotSigned`；`verify-worker-bundle` 9 负例 + 逐字入口回归、`nsis-inspect` PASS（405/405）、Rust 113/113；证据 `evidence/V5-WIN-02/r9-backend/`、`evidence/V5-WIN-02/r9-frontend/` |
| **`OVERALL-ENG-01` 根 `npm test` 闭环（`4cbf475`，5 文件；该轮核对时未重编，当轮候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`，随后由 `r9-nsis-sync` 在 `4cbf475` 树上零源码改动重编为 `a494762c…`）** | `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e` → `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b` | 修复根 `npm test` 3 处后端确定失败：`subagentOrchestrator.ts` 恢复旧 Hub 入父锁前离线/未就绪快速门（后台补派不再抢显式对账派发或在 P-05 停止后多派）；`packages/worker/src/client.ts` `revokeProject` 在撤权到达时冻结 `busyAtRevoke` 快照分类（繁忙目标恒走后台清理与精确 stopEpoch ACK，`replay-revoke` 返回 `workerCleanupPending: true`）；`codeSendQueueAck.test.ts` 与 `memoryIsolation.test.ts` 以条件等待替代固定睡眠/调用瞬间采样（原断言未删未削弱）；`vitest.config.ts` 新增 `timing-suites`（`groupOrder: 0`）独占先跑 S21 真实耗时预算套件、其余项目 `groupOrder: 1` 并排除重复。先红后绿；`npm run typecheck` 与改动文件 ESLint 退出 0；受影响 PG16 8 文件 **104/104**；根 `npm test`（隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`，受测提交 `4cbf475`）**exit 0**：208 文件（207 passed / 1 skipped）、1781 用例（1718 passed / 63 skipped / 0 failed，耗时 2323.30s；timing-suites 1 文件 28 passed/17 skipped、node-suites 131 文件 894 passed/46 skipped、web-suites 76 文件 796 passed）；`grep -rn '主力电脑' apps/server/src` 0 命中；`git diff --check 697eec8..HEAD` exit 0；脱敏本轮区间 0 命中；候选 NSIS 333,516,365 B 哈希未变、`NotSigned`；证据 `evidence/V5-WIN-02/r9-overall-test/` |
| **`r9-nsis-sync` 候选 NSIS 同步重编（`4cbf475` 代码树零源码改动，2026-12-24）** | `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b` | 上一棒 `OVERALL-ENG-01`（`4cbf475`）修改的 `packages/worker/src/client.ts`（`revokeProject` 撤权繁忙 `busyAtRevoke` 快照）会编入随包 `worker.mjs`，而第 8 轮候选 `5debdf4e…` 的 `worker.mjs`（1,067,732 B `c7f1c660…`）构建于其之前；本轮在 `4cbf475` 树上零源码改动执行 `npm run build:desktop`（exit 0），新候选 `a494762c…`（333,504,319 B，318.05 MiB，`NotSigned`）；随包 `worker.mjs` 1,068,011 B `dd0ad540…`（bundle 内实测含 `busyAtRevoke`/`hasInFlightWorkForRevoke`）、`bundle-manifest.json` 93,713 B `1c8642c4…`（404 文件 / 112,087,769 B）、`nbot-desktop.exe` 15,553,536 B `f168ae7c…`（嵌入新清单摘要，`NotSigned`）、`installer.nsi` 1,558 行 166,585 B `a8266a80…`（模板/钩子未改，资源枚举顺序随构建变化）；`verify-worker-bundle --self-test --negative-tests` 全过（静态 404 文件 / 112,087,769 B、逐字入口回归、自包含实测、9/9 负例）、`nsis-inspect` PASS（405/405）、`cargo test --locked` 113/113（14+27+38+34）、`git diff --name-status 4cbf4752..HEAD` 仅 `03`/`04` 文档、`git diff --check 697eec8..HEAD` exit 0、脱敏 0 命中；证据 `evidence/V5-WIN-02/r9-nsis-sync/`；`release_ready=false` 不变 |
| **`r11-frontend` V5-WIN-02 前端累计第 3 轮攻坚蓝图落实（`3623ce9`，6 文件；重编候选 `93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1`，2026-12-24/25）** | `93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1` | 按主管派发攻坚员只读蓝图 A1–A8 / B1–B6 收口 `M3-SPEC-09` 跨 await/续期重放写路径与 `M3-ENG-09` 刷新状态/旁路许可解耦：① A1–A8 写路径（队列 `sendHead`/`enqueue` 守卫、重试与送达回执冻结、建会话草稿+首条发送/聊天交接收口、切助手阶段二权限 PATCH 守卫并明确提示「助手已切换，权限模式未保存」、目录选择器前后校验、审批/提问取最新卡片数据经 `resolveCodeSessionWriteGate` 归属门禁、停止/放弃/删除/历史语义保留、`api.ts` `beforeAuthReplay` 401 续期重放守卫）；② B1–B6 刷新解耦（状态支路与旁路列表并行统一 `isCurrent`、状态失败同步撤销许可保留展示/历史/活跃、`codeStatusSource.ts` 并行 summary/devices 并即时 `onPermitUnavailable`、设备畸形失败/空 `[]` 成功、`dispatchReady = devices !== null && summary.online === true` 全局兜底、`effectiveDispatchReady`/写门禁统一已确认可写事实、`worker.status` 离线撤销/在线仅触受守卫刷新、旁路失败保留旧结果、全部刷新入口复用链且绝不凭 `displayOnline` 授权）；③ 先红后绿：基线源码 + 新增 21 用例 `14 failed / 76 passed + 1 error` → `codeV5Win02.test.tsx` 32/32、`codeSendQueue.test.tsx` 58/58；受影响 6 套件 209/209；Web 全量 **76 文件 / 822 用例**；`npm run typecheck` / `lint` / `build` / `build:desktop` 退出 0；`grep -rn '主力电脑'` src 与 dist 0 命中；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B）、`nsis-inspect` PASS（405/405）、`cargo test --locked` 113/113（14+27+38+34）；根 `npm test`（受测代码提交 `3623ce9`，隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`）exit 0 / 0 failed（208 文件：207 passed / 1 skipped；1807 用例：1744 passed / 63 skipped，1567.09s）；重编候选 **333,521,105 B `93ded7f4…` `NotSigned`**，`nbot-desktop.exe` 15,557,632 B `69a7601e…`，`worker.mjs` 1,068,011 B `dd0ad540…` 与 `bundle-manifest.json` 93,713 B `1c8642c4…` 未变；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中；证据 `evidence/V5-WIN-02/r11-frontend/` |
| **`r12-frontend` 主人 `e1190` 特批极窄收口（`62c399a`，3 文件；重编候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`，2026-12-24）** | `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` | 仅修 `M3-SPEC-10`（首条消息成功/`queued` 迟到回执不再把已接受正文写回可发送草稿；仅 401 重放阻断或明确 4xx 拒绝保留未发正文，网络/超时/5xx 保留原 `clientMsgId` 跟踪；相邻 `onSend`/`onRetryLast` 自查无第二处）与 `M3-ENG-09`（`devicesPromise` 先于汇总返回即核对已确认/手动目标许可，失权或列表无效立即撤销旧许可，旧接管确认在汇总挂起期间即禁用且 0 次 `/claim`，真实空 `[]` + 旧 CLI 正例不误杀）；先红后绿（基线 `11ffe8e` + 新增 4 用例 `4 failed / 32 skipped` → `4 passed`；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58；Web 全量 **76 文件 / 826 用例**）；`typecheck`/`lint`/`build`/`build:desktop` 退出 0；`grep -rn '主力电脑'` src/dist 0 命中；`verify-worker-bundle` 9/9（404 文件 / 112,087,769 B）、`nsis-inspect` 405/405、`cargo test --locked` 113/113；根 `npm test`（受测代码提交 `62c399a`，隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`）exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1811 用例 1748 passed / 63 skipped，1465.96s）；重编候选 **333,515,381 B `5586459e…` `NotSigned`**，`nbot-desktop.exe` 15,557,632 B `24f15eb7…`，`worker.mjs` `dd0ad540…` 与 `bundle-manifest.json` `1c8642c4…` 未变；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中；证据 `evidence/V5-WIN-02/r12-frontend/` |
| **`r10-frontend` 第 9 轮定向复审回修前端第 2 轮（`e4f8f2b`，10 文件；重编候选 `dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a`，2026-12-24）** | `dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a` | 修复 `M3-ENG-09`/`M3-SPEC-09 A`（接管确认固化打开瞬间 mode/scope/selectionEpoch，渲染期与 `/claim` 提交前同步复核当前已确认快照 installId/许可，失许可、设备列表失败未知或切机到 B 时同步失效并禁用确认、0 次 `/claim`，恢复后可确认）、`M3-SPEC-09 B`（按会话 `projectId ∈ 已确认快照 projectIds` 核对实际归属许可，切到 B 后 A 的历史会话保留只读浏览、发送/重试/入队及其他写动作用户界面禁用并提示「该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送」，跨电脑 0 请求，切回 A 且 `canDispatch=true` 后自动解锁）与 `M3-ENG-10`（`WorkerStatusPopover` 新增 `suspendDismiss` 在接管确认打开时关闭浮层并移除 document Escape/mousedown 监听与复焦；模态内点击不失焦、busy Escape 不关闭且焦点留模态内、完成/取消后焦点经 `returnFocusFallback` 回侧栏电脑状态触发按钮）。新增 5 个回归用例（4 组，`codeV5Win02.test.tsx`）先红后绿：基线源码 5 failed / 11 skipped → 修复后 5 passed（整文件 16/16）；`codeAttentionApp.test.tsx` 1 行夹具为其会话补齐所属项目（未改断言）；Web 全量 **76 文件 / 801 用例**全过；`npm run typecheck` / `lint` / `build` / `build:desktop` 退出 0；`grep -rn '主力电脑' apps/web/src` 与 `apps/web/dist` 0 命中；根 `npm test`（隔离长路径 `TEMP/TMP` + 独立 `NBOT_HOME`，受测提交 `e4f8f2b`）**exit 0 / 0 failed**：208 文件（207 passed / 1 skipped）、1786 用例（1723 passed / 63 skipped / 0 failed，1481.10s）；`verify-worker-bundle --self-test --negative-tests` 9/9（404 文件 / 112,087,769 B、逐字入口、自包含实测）、`nsis-inspect` PASS（405/405）、`cargo test --locked` 113/113（14+27+38+34）；重编候选 **333,507,589 B `dd060e93…` `NotSigned`**，`nbot-desktop.exe` 15,554,560 B `2d3e6d2c…`（嵌入新 Web 产物，`NotSigned`），`worker.mjs` 1,068,011 B `dd0ad540…` 与 `bundle-manifest.json` 93,713 B `1c8642c4…` 未变；`git diff --check 697eec8..HEAD` exit 0；脱敏 0 命中；证据 `evidence/V5-WIN-02/r10-frontend/` |
| **R4-fe（最终候选 `4161a8e4…`，`89ba14cf`）** | `4161a8e4…` | 真实生成 `installer.nsi` 的 `Section Install`/`Section Uninstall` 流程 **27/27**（原 22 + 新增 A 卸载器被锁二次重试、B RMDir 失败补偿还原二次重试、C 首装中断换目录 B 零触碰回 A 成功、D/D2 双侧半写登记恢复）；GUI 页面回调 **4/4**（09a–09d）；`cargo test --locked` **105/105**（12 unit + 25 execution + 36 maintenance + 32 pairing）；`npm run typecheck` / `lint` / `build` 均退出 0；`verify-worker-bundle` 静态 404 文件 / 112,086,430 B + 自包含实测 + **8/8** 负例；`nsis-inspect` PASS（405/405 资源与删除对账、失败补偿顺序、`targetDir` 绑定、页面自包含）；`git diff --check 697eec8..HEAD` 退出 0；提交/证据脱敏扫描 secret hits=0、非回环 IPv4=0 |
| **S15（最终整批回归，候选 `351d6ac3…`）** | `351d6ac3…`（R4 前 5 文件安装器改动之前） | 隔离 PG16.13：`codeAttentionVisits` **22/22**（含 100,000 规模；S20 读耗时峰值 674 ms < 2500 ms 原阈值未改）、`workerDeviceMatrix` **8/8**（G1/G2/G3/DR-06 等）、`workerDeviceRestore` **6/6**、`codeAttentionProtocol` **11/11**、`codeAttentionCompatibility` **45/45**；核心服务端 suites 合计 84 passed（含 `workerDevicePairing` 22、`workerDeviceConnections` 25 等）+ `codeDispatchMigration` 6/6 + `auth` 2/2；Rust **92/92**、Worker **39/39**、Web **75 文件 / 785 用例**；V1 三项退出 0。**29 AC / 9 DR / G1–G3** 自动化与隔离真库映射见 `evidence/M3/S15/README.md` §5；所有真实双机、签名、默认防护项归入“待 V5 实机” |
| **S13（迁移/恢复/退版往返）** | `0057` 旧基线 `689aef7` 与 `0058` 新应用 | 真实旧 0057 应用 → 0058 → 受控退回旧 0057 → 再升 0058：5 条旧输入全部入台账并保留原键/正文（未发封 `canceled`，可能已发标未确认，终态保留）；旧键直发 `409`/队列 `canceled` 且零派发；回退期旧应用新写入合规键正常执行、旧键零派发；再升级新增 2 条分类且带归属新格式行不被误封；旧 0057 应用拒收 0058 逻辑备份 `422` 且原库原代不动，恢复旧 0057 逻辑备份 `200` 且 0058 表保留、可用设备凭证 0；原生 0058/0057 归档恢复、`parseToc` 触发器白名单与 `RestoreSqlPolicy` 正反例全过（详见 `evidence/M3/S13/07-m3-api-samples.md`） |
| **S5 / S12 / S14 等前期切片** | 既有候选 | 见 `03` §2.1 各片证据索引与 `../desktop-bundled-worker-review/evidence/M{1,2,3}/`；均已被后续更强证据覆盖或结转，仅作历史链留存 |

- **结果解释与边界**：R4 只改了 5 个安装器/维护相关文件（NSIS 脚本、`worker_maintenance.rs` 及测试），未改 `apps/server` 与 `apps/web`；V5-WIN-01 修复只改 Windows 路径处理与 Worker 入口比较（4 文件），未改 `apps/server`、`apps/web` 业务逻辑与安装器脚本。**但“29 AC / 9 DR / G1–G3 同一签名候选 + 两台物理 Windows PC”的最终组合证据尚未取得——正是 §4 的 V5 待核销项。**
- **新鲜度风险**：M1/M2/M3/整体第 5 轮审查报告基于 `d61f530`；第 8 轮复审报告（`M3-axis*-r8.md`、`整体-axis*-r8.md`）基于 `49f54e91`；V5-WIN-01 修复 `7cc43df`、V5-WIN-02 前后端第 1 轮 `6fbf816`/`263249a`、第 8 轮回修 `b0de29d`/`ec9724c`、`OVERALL-ENG-01` 根 `npm test` 闭环 `4cbf475`、第 9 轮回修 `e4f8f2b` 、V5-WIN-02 前端累计第 3 轮 `3623ce9` 与主人 `e1190` 特批极窄收口 `62c399a` 后代码与打包产物已变化，必须按受影响范围重新独立复审并重新核对交付范围，不得沿用旧结论。若后续再改 `01`/`02`/`03` 契约、验收场景、设计审查或业务源码，必须重新预检并追加审查。

---

## 3. 发布、成套升级与回退操作清单

> 回滚单位严格对齐 `.agents/rules/项目基线.md` §4：**云端 Hub + Web 静态包**按 ARM64 镜像/版本包整体发布与回滚（数据库迁移与应用版本分离，只做向前兼容扩展，回滚不得直接 `DROP`）；**Tauri 桌面端**按版本安装包整体安装/降级回退，不清空本机已授权目录配置；**安卓 APK** 合并 `main` 后由主管触发，本批未触发。
> 本清单为**条件执行单**：必须先完成 §4 主人 V5 验收与主管授权；当前仅本地分支 `feat/desktop-bundled-worker`，**尚未 push / 合 `main` / 触发 Android APK / 部署测试服**。

### 3.1 发布前置检查

- [ ] 主人已完成 §4 V5 实机与签名验收，并把证据交主管；`E-M1-02` / `M2-SPEC-05` / `M2-ENG-07` 已核销、`03` 账本已按实际验收更新（至少进入待人工测试/已验收口径）。
- [ ] 主管已按 `项目基线.md` §3 的 `allow_remote_push=auto-only` 与受保护主干规则，得到主人对 **push / 合并 `main`** 的本次授权（本卡不授予任何推送、合并、部署权限）。
- [ ] 若要发布签名包：已用受信证书＋时间戳对最终 `-setup.exe` 与 `nbot-desktop.exe` 签名，并**重新记录签名后 SHA-256、字节数、发行者与时间戳**；用同一签名候选完成 V5。
- [ ] 发布前已触发并验证一次加密全量数据库备份（`项目基线.md` §4）。
- [ ] 已确认本批不修改 `apps/mobile`；合并 `main` 后是否触发 Android APK 由主管按主人当次授权决定（本批未触发）。
- [ ] 已确认没有把 `apps/desktop/src-tauri/gen/schemas/` 4 份生成物、`target/`、`dist/`、`.tmp/` 或候选二进制带进提交。

### 3.2 步骤一：数据库迁移（中枢先升 `0058`，维护窗口）

| 顺序 | 仓库与精确脚本/动作 | 涉及对象（仅列名） | 幂等与版本兼容 | 回滚策略 |
| --- | --- | --- | --- | --- |
| 1 | 停旧端入队与领取、待在途写入结束（封派发）；核对并验证加密全量备份；安排维护窗口 | 旧 Hub/旧派发器；备份文件 | 先停旧端再迁移，符合 `02` §6.5 的成套升级顺序 | 若迁移前中止，直接恢复旧服务；原库未动 |
| 2 | `.` 执行 `npm run db:migrate`（或部署流程中的同版本迁移步骤），应用 `apps/server/drizzle/0058_worker_device_bindings.sql` | 新增 `worker_device_bindings`、`worker_device_pairing_requests`、`worker_device_challenges`、`worker_device_login_generations`、`worker_device_stop_evidence_challenges`、`worker_device_stop_evidence_receipts`、`worker_device_input_migration_ledger`；`code_messages` / `code_send_queue` 增加可空归属列与校验；`worker_device_bindings_node_detach` 触发器与函数；相关索引 | 只用 `IF NOT EXISTS`/可空列/新表；可重复执行；旧 CLI、项目与目录归属保持；0057 遗留未决输入按 `(code_session_id, client_msg_id)` 联查并记台账，无法证明归属的写 `legacy_unbound` 后封口（详见 `02` §6.1、`03` S13 与 `evidence/M3/S13/07-m3-api-samples.md`） | **保留新增表不 `DROP`**；退版时清票、清摘要、升 revision 保墓碑后再起 `0057`（见 §3.6） |

- 验证点（`03` V3）：迁移前后版本/原有行与归属一致；`0057→0058` 幂等；旧键直发 `409`、队列 `canceled`、旧 CLI 零执行；合法相邻输入正常；旧 `0057` 应用对含未知结构的新归档切换前拒绝且原库原代不变。
- 若发现“旧键可领、旧秘密可用、目标不明或相邻有效键失效”，**停止发布**并回滚/留库调查（`03` §1.1 V3 停止条件）。

### 3.3 步骤二：后端 Hub 与 Web 静态包成套发布（中枢先升，桌面后装）

| 顺序 | 构件 | 动作 | 发布后健康检查点 |
| --- | --- | --- | --- |
| 1 | 云端 Hub（`apps/server`，ARM64 镜像整套） | 部署与本批代码一致的镜像版本（与 `0058` 同批）；确认单进程 Hub 启动、旧连接/票已因重启失效；按既有流程启动 | 健康探针 200；服务日志无异常堆栈、无凭据明文；旧 CLI 用原环境变量能连接并接测试任务；旧项目/目录归属保留；家人调用设备管理接口返回 403；未登录 401 |
| 2 | Web 共享前端（`apps/web`） | 用 `npm run build` 重新构建（先 `npm run build` 再 `npm run build:desktop` 与之一致）；按 **整份 `dist/`（整份 ARM64 版本包）** 随 Hub 同版本发布；严禁只回切单页目录 | 现有电脑状态浮层可打开；本机/设备清单/普通聊天选机（`/read`）入口可达；纯 Web/手机不触发本机代理；家人界面不出现主人控制入口 |
| 3 | 共享契约与 Worker（`packages/shared`、`packages/worker`） | 随 Hub/桌面构建一并产出；独立 CLI 继续沿用原入口与参数，无需改环境变量 | 旧 CLI 与桌面托管 Worker 各自连接、各自接单；互不顶替 |

### 3.4 步骤三：桌面端安装新版（在 `0058` 中枢就绪之后）

1. **构建**：使用根目录入口 `npm run build` 再 `npm run build:desktop`（`项目基线.md` §2 原写 `apps/desktop` + `npm run build:desktop` 与实况漂移，见 §6 P-04）；Rust 测试在 `apps/desktop/src-tauri` 执行 `cargo test --locked`；Windows 构建机使用临时 `CARGO_HOME`/离线缓存与 `NBOT_BUNDLE_CACHE_DIR`，不在仓库创建 `.cargo/config.toml`；构建前核对 `apps/desktop/scripts/worker-bundle-lock.json` 锁定的 Node 24.24.0 归档摘要与许可证。
2. **分发**：使用 §4 V5 通过的同一签名候选包，经真实分发途径给主人安装，保留下载来源标记（Mark-of-the-Web）与哈希记录。
3. **安装**：普通用户运行 `currentUser` 的 NSIS `-setup.exe`；旧版在运行时，安装钩子先取得同用户维护锁、预停旧壳与 Job、等待归零与回执；随后校验并替换完整新资源集，失败则恢复完整旧版后解锁；保留 installId、DPAPI 密文、授权目录与待补证记录。
4. **首次打开**：先核验当前主人会话与当前中枢（不复用冷启动缓存）；有效会话沿用原安装并重新取票/待中枢确认；按既有入口重新核验本机在线。
5. **独立 CLI 正对照**：确认独立命令行 Worker 的进程、连接与接单在桌面端安装/升级/退登/退出前后连续不变。
6. **其他端**：本批未改 `apps/mobile`；Android APK 未触发，不属本次交付动作。

### 3.5 上线后冒烟点检（直接用 `01` §6 黄金样例与权限/空态）

- [ ] **G1 成功 · 全新电脑**：无 Node/源码/Worker 环境变量的 Windows 安装同签名候选，主人登录后浮层显示本机在线，中枢仅登记 1 台；在已授权工作区派一件工作由该机接收；收起到托盘连接与接单继续。（细目见 `01` §6 样例 1）
- [ ] **G2 成功 · 两台同名电脑**：同名 A/B 各接各的；A 完全退出后 A 离线、B 在线且不接 A 的任务；A 重上线后只停用 A，A 普通重试仍提示需重配，B 与独立 CLI 连续接活。（`01` §6 样例 2）
- [ ] **G3 关键失败 · 退出后旧配对才返回**：A 登录中枢 A 后不等待回执即退出，再以家人身份登录中枢 B；释放迟到回执与旧连接后，B 提示需主人权限、旧 Worker 已停、两边均不能借旧配对派新活、B 拿不到 A 的凭证与详情。（`01` §6 样例 3）
- [ ] **权限/空态/降级**：未登录、家人、旧协议、缺失/损坏组件、存储失败、中枢无响应各有明确提示且无副作用；完全访问/需审批/只读三档与区外审批保持原规则（AC-024/025）；纯 Web/手机不创建本机安装（AC-017）。
- [ ] **可观测性**：服务端与桌面日志无异常堆栈，无明文凭据、私钥、一次性票或非回环内网地址；健康探针正常；关键告警未触发；`0058` 触发器/迁移台账无错误。

### 3.6 应急反向回滚（严格按 `02` §6.5 与 `项目基线.md` §4，按顺序人工执行）

1. **封派发**：关闭/阻止旧库的派发入口，停止旧端入队与领取，必要时进入维护态；避免回退期间产生新的在途输入。
2. **停壳与 Hub、核实 Job 清空**：停止桌面壳与 Hub；确认本产品托管 Job/进程树归零；**不按进程名结束所有 `node.exe`**，独立 CLI 保持运行。
3. **退版前必做（维护事务，不可跳过）**：清空所有未决连接票；清除**全部**设备凭证摘要；对每个设备提升 `revision` 并写入/保留撤销墓碑（保留 `bound_at` 以便区分曾绑定）；核对设备、项目、目录授权与未决输入归属。此步完成后旧凭证与旧票在旧版和新版中都不可用。
4. **核对未决输入**：按 `02` §6.4、§6.5 与 `03` S13 封口旧队列与桌面输入（可信未发封 `canceled`、可能已发保留待核对/未确认）；无法证明未发的记录留隔离库；**若旧 `0057` 派发器仍能看见并领取此类记录，禁止开放旧库**。
5. **保留 `0058` 表，退回 `0057` 应用**：不要 `DROP` 新增表/列；启动与 `0057` 配套的受控 CLI；核对旧键（直发/领取/重连恢复）零执行，可能已发仍显示未确认，相邻合法输入可用；旧 `0057` 应用遇含未知结构的 `0058` 归档会在切换前拒绝（422）且原库不动；旧 `0057` 逻辑备份可成功恢复，`0058` 表保留且无可用设备凭证（详见 `02` §6.5 与 S13 证据）。
6. **桌面端降级**：按 `项目基线.md` §4 以**上一版本完整安装包**整体降级（不清空本机已授权目录配置）；降级到本批之前的桌面版本后不再托管内置 Worker，需按旧方式显式使用独立 CLI；旧设备凭证与票已被步骤 3 作废，再次升级回本批版本时须按当前身份重新核验并走显式重配（`02` §6.2、§6.5）。
7. **恢复类操作的分支口径（`03` §5 已拍板）**：切换前校验失败（422）保留原库与原 `dataEpoch`；排空进入替换阶段后的回放失败（500）回滚全部业务数据，但沿用既有 S21 防重放契约独立提交推进新 `dataEpoch`（代价：旧会话失效，失败后须重新登录）。**不得把二者混写成“任何失败都保留原数据代”**；`02` §6.5 第 219 行旧文字待回写（见附录 A）。
8. **退版后点检与再升级**：确认旧 CLI/项目可用、原会话防重跑门保留、存疑旧键零领取/零重放；若需再次升级，按 `0057→0058` 重新执行 §3.2，迁移台账会再分类回退期新写入的输入；恢复/退版后旧票与旧秘密被拒、原安装须显式重配。

---

## 4. 主人 V5 实机与签名验收清单（待核销尾巴）

### 4.1 待核销项登记（同源一组，不拆散）

| 原编号 | 范围 | 当前状态与继续依据 | 负责人 | 修复/验证时机 | 验证办法 | 撤回条件与影响 |
| --- | --- | --- | --- | --- | --- | --- |
| `E-M1-02` / `M2-SPEC-05` / `M2-ENG-07`（同源） | M1/S5、M2 门禁、M3/S15/V5、整体发布 | **待核实、未核销**；`e1114` 已批准将双实机与签名验收从 M2 阶段门延至 `M3/S15/V5` 集中验收；M1/M2/M3/整体第 5 轮报告均保留此项；这是 `release_ready=false` 的唯一实质原因 | **主人**提供受信代码签名证书与两台物理 Windows PC；**研发主管**统筹组织并核对证据 | 阶段 6 交付后、`git push`/合并 `main`/发布前；未完成前不得推进发布 | 按 §4.2 清单在两台物理 Windows PC、默认 Defender/SmartScreen、带下载标记的**同一签名候选**上完成 G1–G3、托盘、运行中升级、失败回滚、断网卸载与独立 CLI 连续性，保存发行者/时间戳/哈希/时间线/零副作用证据 | 若签名后候选哈希变化、源码或契约再变更、或任一场景失败/出现回归，须按新候选重新复核并保留 `release_ready=false`；若组合影响使原结论失效则立即撤回延期并拦截 |

**其余项均已在代码/自动化层面核销，不再挂在交付尾巴**：`ENG-01`（补登记）、M2 `M2-SPEC-01～04` / `M2-ENG-01～06`、M3 `M3-SPEC-01～05` / `M3-ENG-01～06` / `M3-ENG-02/06` 等（含 `E-M3-01～13` 事件链）。已核销记录的复盘与根因回填见 §6 与附录 B。

> **V5-WIN-01 第 1 轮极窄修复（2026-12-24，`7cc43df`，新候选 `554a8d75…`）**：V5 实机首轮发现 Windows 发布版 `resource_dir()` 为 `\\?\C:\...` 逐字路径，随包 `worker.mjs` 入口比较不相等静默 exit 0；已修复并重编候选，先红后绿与全量回归见 `../desktop-bundled-worker-review/evidence/V5-WIN-01/README.md`。该修复待主管派独立定向复审，并由主人用新候选完成双机复测；`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **V5-WIN-02 前后端第 1 轮（2026-12-24，后端 `6fbf816` 19 文件 / 前端 `263249a` 42 文件，首轮候选 `43feb575…`，333,501,740 B，`NotSigned`）**：旧 CLI 同路径工作区可在确认后由当前电脑接管并保留历史；桌面本地只认 `?installId=<本机>` 与 `desktopWorker.localOnline`/`hubStatus`，浏览器/手机远程按已配对在线电脑自动选机并支持切换；状态浮层移至左下角头像旁；`apps/web/src` 旧文案 0 命中；前端 Web 全量 76 文件 / 789 用例全过。该轮候选已被第 8 轮回修候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e` 及最新同步重编候选 `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b` 取代。
> **第 8 轮复审回修（2026-12-24，后端 `b0de29d` 2 文件 / 前端 `ec9724c` 13 文件，当轮候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`，333,516,365 B，`NotSigned`；已被最新同步重编候选 `a494762c…` 取代）**：修复切机迟到刷新回写旧电脑、远程仅在线待许可/未知许可仍可提交、状态浮层与接管确认模态框键盘焦点缺口与整仓回归缺证；先红后绿 7 failed → 11 passed，Web 全量 76 文件 / 796 用例，根 `npm test` 实跑 exit 1（1713 passed / 5 failed / 63 skipped，5 项失败均位于未改动 `apps/server`）与全套验证见 `03` §2.2 E-M3-17/E-M3-18 与 `evidence/V5-WIN-02/r9-frontend/`。该轮待主管安排第 9 轮定向复审，并由主人用新候选完成双机复测；`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **`OVERALL-ENG-01` 根 `npm test` 闭环（2026-12-24，`4cbf475` 5 文件，当轮候选 `5debdf4e588e4900994d2dd244a715e66456fa007eed8630c3bdaffecf28c36e`，333,516,365 B，`NotSigned`；随后在 `4cbf475` 代码树零源码改动同步重编为 `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b`，333,504,319 B）**：修复 `subagentOrchestrator` 旧 Hub 快速门、Worker `revokeProject` 撤权繁忙快照与两处测试时序竞态，并将 S21 真实耗时预算套件隔离为先独占运行的 `timing-suites`；根 `npm test` 在受测提交 `4cbf475` 隔离环境实跑 **exit 0 / 0 failed**（208 文件 207 passed / 1 skipped，1781 用例 1718 passed / 63 skipped），受影响 PG16 8 文件 104/104，详见 `03` §2.2 E-M3-19 与 `evidence/V5-WIN-02/r9-overall-test/`。该轮待主管安排第 9 轮定向复审，并由主人用新候选完成双机复测；`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **候选 NSIS 同步重编（2026-12-24，`4cbf475` 代码树零源码改动，最新候选 `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b`，333,504,319 B，`NotSigned`）**：`4cbf475` 修改的 `packages/worker/src/client.ts` 编入随包 `worker.mjs`；本轮仅重跑 `npm run build:desktop` 与验证（`verify-worker-bundle` 404 文件 / 9 负例、`nsis-inspect` 405/405、`cargo test --locked` 113/113），未改任何源码/测试；详见 `evidence/V5-WIN-02/r9-nsis-sync/README.md`。`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **第 9 轮定向复审回修前端第 2 轮（2026-12-24/25，前端 `e4f8f2b` 10 文件，最新候选 `dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a`，333,507,589 B，`NotSigned`）**：接管确认在打开瞬间固化目标模式/身份作用域/切机代次与目标安装号，渲染期与发 `/claim` 前同步对照当前已确认快照复核许可，目标失 `canDispatch`、设备列表失败未知或自动/手动切机到 B 时旧确认同步失效并提示「目标电脑状态已变化，请重新确认后再接管」、0 次 `/claim`；按会话实际归属（`projectId ∈ 已确认快照 projectIds`）核对写许可，切到 B 后仍可只读浏览 A 的历史会话，发送/重试/入队及其他写动作禁用并提示「该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送」，切回 A 且 `canDispatch=true` 后自动解锁；`WorkerStatusPopover` 以 `suspendDismiss` 在接管确认打开时关闭浮层、移除 document Escape/mousedown 监听并跳过复焦，模态内点击不失焦、busy Escape 不关闭焦点留模态内、完成/取消后焦点回到侧栏电脑状态触发按钮。新增 5 个回归用例先红后绿（5 failed → 5 passed；整文件 16/16），Web 全量 76 文件 / 801 用例、根 `npm test` 在 `e4f8f2b` 隔离环境 exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1786 用例 1723 passed / 63 skipped）、`typecheck`/`lint`/`build`/`build:desktop` 退出 0、`grep 主力电脑` src 与 dist 0 命中、`verify-worker-bundle` 9/9、`nsis-inspect` 405/405、Rust 113/113，详见 `03` §2.2 E-M3-20 与 `evidence/V5-WIN-02/r10-frontend/README.md`。前端累计已 2 轮，如定向复审仍未通过须先报主管派前端攻坚员再开始第 3 轮；`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **V5-WIN-02 前端累计第 3 轮攻坚蓝图落实（2026-12-24/25，前端 `3623ce9` 6 文件，最新候选 `93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1`，333,521,105 B，`NotSigned`）**：按主管派发攻坚员只读蓝图 A1–A8 收口跨 await/续期重放写路径（队列发送/入队守卫、重试与送达回执冻结、建会话草稿保留、切助手阶段二 PATCH 守卫并提示「助手已切换，权限模式未保存」、目录选择器前后校验、审批/提问最新卡片归属门禁、停止/放弃/删除/历史语义保留、`api.ts` `beforeAuthReplay` 401 重放阻断）与 B1–B6 刷新许可解耦（独立状态支路 + 旁路列表并行统一 `isCurrent`、状态失败同步撤销许可保留展示/历史/活跃、`codeStatusSource.ts` 并行 summary/devices 即时撤销与空列表/畸形/全局兜底语义、`effectiveDispatchReady`/写门禁统一已确认可写事实、`worker.status` 离线撤销/在线仅受守卫刷新、旁路失败保留旧结果、全部刷新入口复用链且绝不凭 `displayOnline` 授权）。新增 21 个回归用例（Q1–Q4 / R1–R3）先红后绿（基线源码 14 failed / 76 passed + 1 error → `codeV5Win02.test.tsx` 32/32、`codeSendQueue.test.tsx` 58/58），Web 全量 76 文件 / 822 用例、根 `npm test` 在受测代码提交 `3623ce9` 隔离环境 exit 0 / 0 failed（208 文件：207 passed / 1 skipped；1807 用例：1744 passed / 63 skipped，1567.09s）、`typecheck`/`lint`/`build`/`build:desktop` 退出 0、`grep 主力电脑` src/dist 0 命中、`verify-worker-bundle` 9/9、`nsis-inspect` 405/405、Rust 113/113，详见 `03` §2.2 E-M3-21 与 `evidence/V5-WIN-02/r11-frontend/README.md`。前端累计已达 3 轮上限终结轮，如复审仍未通过即按熔断停机；`E-M1-02` 仍未核销，`release_ready=false` 不变。
> **V5-WIN-02 前端 `e1190` 特批极窄收口（2026-12-24，前端 `62c399a` 3 文件，最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`，333,515,381 B，`NotSigned`）**：按主人 `e1190` 书面特批突破 3 轮上限仅再修 1 轮，仅修 `M3-SPEC-10`（首条消息成功/`queued` 回执在切机后迟到时不再把已接受正文写回可发送草稿，按原 `clientMsgId` 合并已提交事实；仅确定未生效的 401 重放阻断或明确 4xx 拒绝才保留未发正文，网络/超时/5xx 结果未知保留原键跟踪不落新键草稿）与 `M3-ENG-09`（设备列表先于汇总返回即核对已确认/手动目标许可，失权或列表无效立即撤销旧许可，旧接管确认在汇总挂起期间即禁用且 0 次 `/claim`，恢复由当前代完整确认状态重新赋予；真实空 `[]` + 在线旧 CLI 正例不误杀）。新增 4 个回归用例先红后绿（基线 `11ffe8e` 源码 4 failed / 32 skipped → 4 passed；`codeV5Win02.test.tsx` 36/36、`codeSendQueue.test.tsx` 58/58），Web 全量 76 文件 / 826 用例、根 `npm test` 在受测代码提交 `62c399a` 隔离环境 exit 0 / 0 failed（208 文件 207 passed / 1 skipped，1811 用例 1748 passed / 63 skipped，1465.96s）、`typecheck`/`lint`/`build`/`build:desktop` 退出 0、`grep 主力电脑` src/dist 0 命中、`verify-worker-bundle` 9/9、`nsis-inspect` 405/405、Rust 113/113，详见 `03` §2.2 E-M3-22 与 `evidence/V5-WIN-02/r12-frontend/README.md`。`E-M1-02` 仍未核销，`release_ready=false` 不变。

### 4.2 主人可直接勾选的实操步骤

> 说明：以下为 `E-M1-02` / `M2-SPEC-05` / `M2-ENG-07` 的 V5 拆解清单。**任何一项都不能用开发目录运行、模拟壳、关闭防护、仅查版本或单机结果顶替**。每项完成后保存脱敏证据（建议目录 `../desktop-bundled-worker-review/evidence/M3/S15/V5-<日期>/`）。

#### A. 签名、分发与测试环境准备

- [ ] **A1 受信代码签名与时间戳**：用受信代码签名证书对最终 `NBot_0.1.0_x64-setup.exe` 与 `nbot-desktop.exe` 签名（含时间戳服务）；用 `Get-AuthenticodeSignature` 核验两者 `Status=Valid`，记录发行者（Subject）、证书链（Issuer）、有效期与时间戳主体；**重新计算并记录签名后候选的字节数与 SHA-256**（原 `4161a8e4…`、`554a8d75…`、`43feb575…`、`5debdf4e…`、`a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b`、`dd060e934f1384f463c870d8f0ebe140b52d0b8ceb3e8cea7905b622f575d31a`、`93ded7f4d593c7a0864b7f0988838aa19df3f2387ddfe75a5074e30c892785f1` 与最新未签名候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c` 均只代表未签名版；当前待签的是 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`）。
- [ ] **A2 下载来源标记**：按真实分发途径（浏览器下载/网盘/下载页）取回签名候选，确认文件带 Mark-of-the-Web（文件属性显示“来自其他计算机”/Zone.Identifier），记录下载来源、文件名、字节数与 SHA-256。
- [ ] **A3 两台物理 Windows PC**：准备 **A（书房）与 B（客厅），设置成相同主机名**；至少 A 为干净样本：无系统 Node、无源码、无全局 npm 模块、无 Worker 环境变量、无外部编程助手、尽量未预装 WebView2；B 可预配一个已授权工作区与外部助手用于标记任务；准备隔离 Hub A/B、独立 CLI 及一个版本不匹配的 Worker 对照样本。
- [ ] **A4 默认防护开启**：全程保持默认 Defender 与 SmartScreen 开启；记录首装、运行中升级、替换失败恢复、断网卸载时的实际拦截/提示（含“仍要运行/允许”操作与提示文字）；**关闭防护或加排除项得到的结果不算 V5 证据**。如遇拦截，记录提示并判断应走“可信候选”还是“修复安装包”。

#### B. 单机首装、上线与拒绝分支

- [ ] **B1 签名首装**：普通用户双击安装器（`currentUser`，无需管理员）；观察 UAC/签名发行者显示；完成后打开桌面，未登录时应显示“需主人登录/主人登录”，本机无托管 Worker 进程，中枢无新设备登记（AC-002）。
- [ ] **B2 主人登录自动配对上线**：主人登录当前中枢，展开原电脑状态浮层：先显示“正在连接”或离线待确认，**中枢确认本机后**才显示本机在线；记录中枢名称、本机安装编号、主机名、最后确认时间；检查中枢仅登记 1 条对应安装；无系统 Node 也能上线（AC-001）；无外部助手也能上线，记录安装前后软件/进程清单（AC-029）。
- [ ] **B2b 覆盖升级兼容既有 `phase=pending` 绑定**：若中枢已有本机 `phase=pending` 绑定（此前挑战与签发 200/201 成功、本地保留原 `credential.dpapi`/`device-identity.json`），直接用新候选覆盖升级并登录；核对首次 `/ticket` 将该绑定激活为 `active`、`worker.hello` 绑定节点并上线，**无需清库或重新配对**。若绑定已撤销/数据代变化，应按既有提示由主人重新配对，不得绕过。
- [ ] **B3 组件缺失/损坏与修复**：在隔离样本或临时拷贝中分别移除/篡改随包 Worker 或资源后启动，应提示“修复桌面安装包”且保持未上线；用完整签名包修复后再登录确认上线（AC-021）。不要破坏在用的唯一安装。
- [ ] **B4 版本不兼容对照**：用不匹配握手版本的样本连接，确认提示更新、未上线；换回合规签名包后上线（AC-020），拒绝前后登记无副作用。
- [ ] **B5 安全保存失败**（AC-022）：在隔离 Windows 用户/环境中让本机安全存储写入或回读失败，确认保持未上线、无明文回退、日志/配置/提示不含设备凭证；恢复存储后按当前身份重新核验并配对。若本环境难以构造，记录“未执行+原因”，不得记通过。
- [ ] **B6 手机与纯网页**：主人用手机/纯网页登录，确认不创建本机安装、不启动本机代理；已有桌面设备仍按真实名称展示（AC-017）。

#### C. 双同名机、选机、停用、重配与身份切换

- [ ] **C1 双机同名同窗**：A/B 分别安装同一签名候选、登录同一中枢；两机浮层都能辨认“本机”（同名时安装编号加长/完整显示）；分别授权各自工作区；两机各有带独立标记的工作（AC-004/007）。
- [ ] **C2 选机与普通聊天 `/read`**：多候选时未指定会提示选电脑、不会乱读；向 A 的目录放入同名但内容不同的文件，选 A 只读到 A 的内容；A 离线时提示 A 离线，B 收到零读取请求、模型输入无 B 内容；仅一台可寻址设备时沿用单机入口（DR-03、AC-026）。
- [ ] **C3 托盘常驻**：向 A 原授权工作区在收起托盘前、后各派一件带标记任务，两件都到 A 的原目录；恢复窗口仍是同一安装（G1、AC-006）。
- [ ] **C4 完全退出与重启**：完全退出 A 后托管进程树（含子孙）归零、A 显示离线、B 仍在线且不接 A 的任务；重开 A 先核验会话，有效会话沿用同一安装并等中枢确认后上线；重启后仍只有 1 条绑定/连接（AC-005/007/028）。
- [ ] **C5 定向停用 A**：从 B（或另一台主人设备）的设备清单选 A，二次确认显示目标名称与完整编号；停用后 A 立即停止接单，旧凭证/旧票被拒，普通重试、后台重试、重开桌面都提示“需主人重新配对”；B 与独立 CLI 各自继续接活（G2、AC-008/016）。家人身份调用相关接口应被拒且不可见旧详情（AC-010）。
- [ ] **C6 明确重配 A**：A 主人明确点“重新配对”后先显示“等待中枢确认”，期间不能接单；待 A 收到本次中枢确认后上线；旧凭证仍被拒；B 不受影响（AC-009、DR-08/DR-09）。
- [ ] **C7 退出/换号/切服（关键失败样例 G3）**：在 A 登录中枢 A、配对回执尚未返回时退出；再以家人身份登录中枢 B；释放迟到的中枢 A 回执并尝试在 B 重启本机代理：B 只提示需主人权限，旧 Worker 已停止，两边均不能凭旧配对派新活，B 拿不到 A 的凭证/详情；另测切换另一个主人账号与切换中枢（AC-011/014/015）。
- [ ] **C8 断网、到期、远端降级**：A 运行带可观察标记的旧任务；本机断网后退出/换身份，确认即使无网，旧 Job 与文件标记停止增长；恢复网络并释放旧重连/旧帧后旧任务不复活、不报成功；原会话正确显示“待核对/已中断/已取消/执行结果未确认”，正文保留，重提使用新消息键（AC-012/013/027）。远端降级时记录三时点：中枢提交拒单、本机最迟 15 秒许可到期停工、复联核验后显示需主人。
- [ ] **C9 托管进程异常**：在本机关闭/终止托管 Worker（不关独立 CLI），浮层清在线并可重试；重试只拉起本安装，经中枢确认后才上线，不新增安装、不影响 CLI（AC-028）。
- [ ] **C10 权限三档**：先注册再建工作区；验证完全访问区内写/命令正常、区外必须审批；需审批模式区内写与命令的待决/拒绝/批准分别验证；只读模式拒写/删/命令；拒绝或待决时文件与命令标记零变化（AC-024/025）。
- [ ] **C11 离线偏好与真实占用**：A 离线（且无另一在线安装占用其工作区）时可浏览并保存偏好，刷新后保留；确有另一在线安装占用时按既有规则拒绝；B 无 A 的任务（AC-026）。

#### D. 安装器生命周期（升级、失败回滚、断网卸载）与安全软件观察

- [ ] **D1 运行中升级**：A 保持在线并有任务/待审批时运行签名安装包升级：确认旧壳被预停并回执、旧 Job 归零、无旧进程残留；新资源完整校验；升级保留 installId、本机密文、目录授权与待补证记录；重登后重新核验上线，不新增设备；旧任务按原归属收口。
- [ ] **D2 升级失败/中断恢复**：在隔离样本或可恢复环境注入失败（文件占用、中断、校验失败），确认安装器中止或恢复为完整旧版后释放锁；旧文件、旧卸载器、旧登记保持一致；再次运行安装器可继续完成；不要在主用机未备份时做破坏性试验。
- [ ] **D3 首装中断换目录保护**：在隔离环境首装写入切换记录后中断；改选含用户文件的另一目录重试应被明确拒绝且该目录零改动；回原目录可恢复完成；半写登记（仅单侧登记）重试可恢复而非卡死（M3-SPEC-07）。
- [ ] **D4 断网卸载**：断网状态下运行卸载；确认先停净旧壳/Job 再删除；仅清理本产品当前用户专属资料与安装目录，独立 CLI 的 `NBOT_HOME` 与项目目录不受影响；卸载后无残留进程；旧远端设备登记仍可见并可从另一台主人设备单独停用；重装生成新身份、旧工作区需重新授权（AC-016/021）。
- [ ] **D5 安全软件实时扫描观察**：留意 QQPCMgr RTP 等实时防护对新写入/恢复的 `nbot-desktop.exe` 的 **1–3 秒扫描句柄占用**——Tauri 安装器通过 Restart Manager 查询占用时可能把扫描服务视为占用者，导致静默安装/卸载直接中止（停在 `prepared`，exit 2）。记录是否遇到、提示文案、等待后重试结果；**不要用关闭防护代替验收**；若需产品侧兼容，另立事项评审。

#### E. 独立 CLI 连续性与证据归档

- [ ] **E1 独立 CLI 连续**：在 A 上先用原参数/环境变量启动独立 CLI 并接单成功；随后依次做桌面安装、登录、重启、退登、完全退出、升级、卸载、回退；全程记录 CLI 进程、连接与任务不中断、不被桌面顶替，桌面操作不停止 CLI（AC-016）。
- [ ] **E2 两机重启与脱敏复核**：两台实机重启后分别扫描安装包、普通配置、界面、日志、诊断与失败/撤销/重试输出：仅保存脱敏结论，确认无明文设备凭证、一次性票、登录令牌、私钥或真实内网地址（AC-023）。
- [ ] **E3 历史组合回归（DR-06）**：在双实机同窗场景下复核 A 停用/撤权与 B 活跃重叠时的原卡、水位、来源行、通知与旧订阅/旧链接点击零写（可结合 `evidence/M3/S15/README.md` DR-06 自动化基线）。
- [ ] **F1 证据归档**：保存每项证据：签名候选哈希/发行者/证书链/时间戳、下载来源标记、默认防护拦截结果与操作、两台机器的主机名与脱敏安装 ID、中枢版本与数据代、事件时序、任务标记、进程树/文件标记、拒绝提示与零副作用记录、CLI 正对照。
- [ ] **F2 交主管核销**：完成后交研发主管核对，更新 `03` §2.2 事件表与切片状态（`自测通过 → 待人工测试 → 已验收` 由主人确认），重跑 `preflight.py` 与 `handoff_audit.py`；核销前 `release_ready=false` 必须保留。通过后才由主管按主人当次授权决定 push、合并 `main`、触发 Android APK 或部署。

---

## 5. `handoff_audit.py` 真实运行输出摘要（原样执行，不隐瞒、不篡改）

> **快照说明**：本节为阶段 6 交付时（HEAD `c91d97f`，V5-WIN-01 修复前）的原样输出摘要，保留不改写；V5-WIN-01 修复 `7cc43df` 与 V5-WIN-02 前后端 `6fbf816`/`263249a` 后当前候选与范围见 §2.1/§2.3，`release_ready=false` 与外部 V5 待核销状态不变，正式复审与门禁须在新 HEAD 上重新运行。

### 5.1 运行命令与退出码

```text
C:/Users/Administrator/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe -B -X utf8 .agents/skills/wf-ship/scripts/handoff_audit.py --workspace . --repos . --base 689aef73c60f9c6e876ee5247bb747db42e0208c --plan '.docs/NBot/03-NBot-桌面端内置Worker与自动配对-实现切片计划.md' --module-dir '../desktop-bundled-worker-review' --json
```

- **退出码**：`0`（脚本执行成功；只读，未改动任何 Git/源码状态）。
- 注：命令传入的 `--base 689aef73…`（= `origin/main` 与 `01` §1 的源码基线）被计划 §2.3 的模块起点覆盖；脚本实际比较基线为 M1 起点 `697eec828bcada5a8ee836d8da18325d844377ca`（+35 提交）；`merge-base(origin/main, HEAD)` 为 `689aef73…`（HEAD 相对 `origin/main` 共 +36 提交，多出的一笔是计划锁定提交 `697eec8`）。

### 5.2 顶层关键结果（JSON 原值摘要）

| 键 | 实测值 |
| --- | --- |
| `ready` | `false` |
| `release_ready` | `false` |
| `test_ready` | `false` |
| `review_gates` | `{"模块":{"M1":false,"M2":false,"M3":false},"整体":false,"合并":false,"测试部署":false}` |
| `repos[0]` | `branch=feat/desktop-bundled-worker`；`head_sha=c91d97f731a9f6f13b423587229ee41a35cf3127`；`base_ref=697eec828bcada5a8ee836d8da18325d844377ca`（+35）；`dirty_tracked=[]`；`dirty_untracked` 4 项；`sql_files=[apps/server/drizzle/0058_worker_device_bindings.sql]`；`secret_hits` 36 条；`marker_hits` 1 条；`errors=[]` |
| `plan.auto_code_review` | `batch=desktop-bundled-worker-auto`、`protocol=auto-review-v2`、`version=1`、`modules=[M1,M2,M3]`、`choice=standard`、`source=item 74 event e1075 (2026-12-22)`、`quote` 与 `03` 文首逐字一致；`auto_code_review_error=null` |
| `plan.baselines` | `M1:{".":"697eec82…"}`、`M2:{".":"c1bdb4f1…"}`、`M3:{".":"6b7a92da…"}` |
| `plan.issue_event_error` | `事件号、原编号或范围无效 E-M1-01`；`issue_events={}`、`issue_states={}` |
| `plan.open_review_items` | `[]` |
| `plan.total_slices` / `counts` | 15 片；`已验收 0`、`待人工测试 0`、`自测通过 15`、`进行中 0`、`待开工 0`、`受阻 0` |
| `plan.not_accepted` | `S1(自测通过)` … `S15(自测通过)`（15 项） |
| `plan.sec5_changes_count` | 6 条（2 条 `已拍板(覆盖契约)`、4 条 `仅记录(不改契约)`） |
| `module_dir.review` | `exists=true`、`status="unknown"`、`detail="审查轮次须从 1 开始连续追加"` |
| `module_dir.module_reviews` | M1 `unknown`（`需要唯一的审查快照`）；M2/M3 `unknown`（`审查轮次须从 1 开始连续追加`） |
| `module_dir.disposition_warnings` | M1：`需要唯一的审查快照`、`事件号、原编号或范围无效 E-M1-01`；M2/M3/整体：`审查轮次须从 1 开始连续追加`、`事件号、原编号或范围无效 E-M1-01` |
| `module_dir.doc_secret_hits` | `[]`（该模块目录下 Markdown 扫描 0 条） |

> **落盘后复跑说明**：本卡写入 `.docs/NBot/` 后再次原样运行同一命令，退出码仍为 0；输出差异仅两处：`dirty_untracked` 由 4 项变为 5 项（新增本交付文档自身），`secret_hits` 仍为 36（本文件按 `.md` 规则扫描 0 命中）；`ready=false`、`release_ready=false`、`test_ready=false`、`review_gates` 全 false、`warnings` 17 条、`test_warnings` 16 条与写入前完全一致。若主管提交本文件，脏区项会消失，但请先看 §5.4 的命名提醒。

### 5.3 `test_warnings` 与 `warnings` 原样清单

**`test_warnings`（16 条）**：

1. `仓库 `.` 有 36 条脱敏告警`
2. `事件号、原编号或范围无效 E-M1-01`
3. `仍有切片未达到待人工测试状态`
4. `计划与审查材料分属不同目录，请核实交付范围`
5. `M1 审查待处理，需要唯一的审查快照`
6. `M1 需要唯一的审查快照`
7. `M1 事件号、原编号或范围无效 E-M1-01`
8. `M2 审查待处理，审查轮次须从 1 开始连续追加`
9. `M2 审查轮次须从 1 开始连续追加`
10. `M2 事件号、原编号或范围无效 E-M1-01`
11. `M3 审查待处理，审查轮次须从 1 开始连续追加`
12. `M3 审查轮次须从 1 开始连续追加`
13. `M3 事件号、原编号或范围无效 E-M1-01`
14. `整体 审查待处理，审查轮次须从 1 开始连续追加`
15. `整体 审查轮次须从 1 开始连续追加`
16. `整体 事件号、原编号或范围无效 E-M1-01`

**`warnings`（17 条；相对 `test_warnings`：多出脏工作区 1 条，并把“仍有切片未达到待人工测试状态”细化为逐片“尚未验收…”1 条）**：

1. `仓库 `.` 存在未提交改动`
2. `仓库 `.` 有 36 条脱敏告警`
3. `事件号、原编号或范围无效 E-M1-01`
4. `尚未验收 S1(自测通过), S2(自测通过), S3(自测通过), S4(自测通过), S5(自测通过), S6(自测通过), S7(自测通过), S8(自测通过), S9(自测通过), S10(自测通过), S11(自测通过), S12(自测通过), S13(自测通过), S14(自测通过), S15(自测通过)`
5. `计划与审查材料分属不同目录，请核实交付范围`
6–17. 与上方 `test_warnings` 第 5–16 条逐字相同（M1/M2/M3/整体 的 `审查待处理` 与 `审查轮次…`、`事件号、原编号或范围无效 E-M1-01` 共 12 条）

### 5.4 逐条解释与独立只读复核（哪些是实质阻断、哪些是格式/工具限制）

| 告警 / 现象 | 性质 | 解释与建议 |
| --- | --- | --- |
| 15 片全部 `自测通过`、尚未验收 | **实质阻断（流程）** | 主人最终验收未做；`e1114` 只把 V5 移到阶段 6 之后，不等于验收通过。按 §4 完成后再更新 `03` 账本与重跑脚本 |
| 仓库 `.` 存在未提交改动 | **卫生项（真实）** | Stage 0 时为 4 份未跟踪生成物 `apps/desktop/src-tauri/gen/schemas/*.json`（Tauri 自动生成，未提交；已跟踪修改为 0）；本卡落盘后复跑会另列本交付文档自身为第 5 项未跟踪文件（本卡产出，留待主管按授权提交）。建议按 §6 P-03 加入忽略约定；在忽略/清理前脚本会持续报脏区，且 `合并` 门因脏区为 false |
| 仓库 `.` 有 36 条脱敏告警 | **宽口径误报，但按规则必须亮红灯** | 已逐条回源：全部是登录态字段名、类型声明、内存传递（如 `worker_session.rs`、`worker_supervisor.rs`、`AuthContext.tsx`、`useDesktopWorker.ts`、`desktopWorker.ts`、`api.ts`、`auth.ts`）以及既有服务端对象字段/配置赋值（`app.ts`、`conversations.ts`、`backupService.ts`）与 1 处测试占位值；**未发现真实密码、API Key、私钥、设备凭证、一次性票或非回环内网地址**。`.docs` 目录扫描 0 命中。该脚本对“改动文件的整文件全行”做正则匹配，宽于审查预检的 14 条 `MECH-SEC-01`；在脚本口径下仍记为告警，不宣称 0 告警 |
| `事件号、原编号或范围无效 E-M1-01` | **记录格式不兼容（工具）** | `03` §2.2 事件表为叙事表格：`范围` 写成“M1 §2.3 逐仓基线与审查索引”等（脚本只接受 `M1/M2/M3/整体`），`动作` 是“第 1 轮实质回修（`60ed1308`）”等叙述（脚本只接受 `实质回修/补证/攻坚/人工解锁/登记延期/延期后回退/延期后回归/人工停机`），`原编号` 有多 ID 合并单元格，`结果或原因` 是证据描述而非 `通过/未过` 或指纹。首行即失败，导致 `issue_states` 为空、`disposition_metrics` 不产出、所有 `review_gates` 为 false。**不是事件不存在，是格式不被脚本消费**；详见 §6 G-09 |
| M1 `需要唯一的审查快照`；M2/M3/整体 `审查轮次须从 1 开始连续追加` | **合并报告格式不兼容（工具）** | 合并报告把同一轮的两份独立轴分稿直接拼接：M1 出现两个 `审查快照：` 行；M2/M3/整体先出现 `## 第 N 轮 定向复审`（N 为 2 或 5），脚本要求单轮结构为“唯一快照 + `## 业务契约审查` + `## 工程规范审查` + 唯一 `处置记录/待核销/已核销`”，且轮次必须从 1 连续编号。结果 4 份报告全部判 `unknown`；`metrics.模块首审样本=0`、`整体首审通过=null`、`review_gates` 全 false |
| 计划与审查材料分属不同目录 | **需人工核实（已知设计）** | `03` §1.2 明确把本批审查与证据放在仓外 `../desktop-bundled-worker-review`（避免仓内 `.docs/NBot/审查/` 其他批次同名报告冲突）；因此脚本提示核实。另注意脚本按计划目录查找“整体提测清单”时会取到 `.docs/NBot/审查/最新提测.md`（实际属另一批次“一期半成品补齐”），并非本批提测；本批 `最新提测.md` 在仓外目录，且其 `delivery_digest` 已被整体第 5 轮快照绑定 |
| 1 条 `降级桩/遗留标记` | **上游注释（非本批引入）** | `apps/desktop/src-tauri/windows/installer-template.nsi:329` 命中 `TODO`：上游 Tauri 模板注释（“remove the `choowHowToInstall` fallback in a future major version”），不位于本批新增逻辑；无降级桩/TODO 遗留于本批业务代码 |
| `metrics` 大量 null、无效时段 5 条 | **记录不完整（真实）** | `03` §2.4 质量表四行齐全但仅“设计提前发现”有值（且为带括号文本，非数值）；活动表 5 行缺开始或结束时间，无“返工”活动行、无模型用量与费用。覆盖范围与人工回核见附录 B |

**本角色补充只读复核（不替代脚本；用于说明“内容新鲜但机械格式不通过”）**：

- 01 / 02 / 验收场景 / 设计审查 四份文件的 SHA-256 与 `03` 文首锁定值逐字一致。
- 逐份抽取 `审查快照` JSON 重算 `fingerprint`：M1（`fc0685ea…`）、M2 第 2 轮（`1513b488…`）、M3 第 5 轮（`80f815a9…`）、整体第 5 轮（`dc4c559a…`）全部 `fp_ok=true`。
- 阶段 6 交付时（HEAD `c91d97f`）复核：`contract_digest` = `8921c0f209c406ca1d9813ff5832dd5c06f3478c4e15a106820bcf2cedf55ae6`，与 M3/整体第 5 轮快照一致；当时工作区摘要 = `6a70631b5de6605429c5ecb182081e3f80aa305999a3cd1130ce876e2ab7264e`，与第 5 轮快照 `dirty` 一致；`only_review_updates(d61f530..c91d97f)=true`。V5-WIN-01 修复（`7cc43df`）与 V5-WIN-02 前后端（`6fbf816`/`263249a`）后 `contract_digest` 仍为 `8921c0f2…`（本轮只改业务/前端与 `03` §2.2 运行记录，不改契约段），工作区摘要与 `implementation` 已随新提交变化，旧审查快照不覆盖新提交，待定向复审（见 §0.2 与 §2.2）。
- M1 快照 `scope` 为 `"range"`（非 `"M1"`），且缺 `auto_code_review`、`implementation`、`delivery_matched` 字段；即使修好合并格式，M1 报告仍需按新版快照补全才能通过 `verify_scope`。
- 工具层另有一处会影响后续补核：`contract_digest` 的 glob 会把 `.docs/NBot/` 下**所有批次**的 `01-*.md`（11 份）与 `02-*.md`（23 份）纳入摘要，而非仅本批两份；本批当前一致只因这些文件自第 5 轮以来未变，任何老批次 `01`/`02` 改动都会令本批快照判 stale。同类问题已并入 §6 G-09。
- **命名提醒**：本文件按派单命名为 `04-NBot-桌面端内置Worker与自动配对-交付与交接卡.md`；脚本 `review_scope.is_review_output` 只把 `04-…-交付说明.md` 识别为审查输出。若主管将其作为新提交落在本分支，未来 `preflight`/`handoff_audit` 会视该提交为“非审查记录更新”，可能令整体快照判 stale；建议在 V5 收口后提交，或一并在 G-09 工具完善中纳入该命名模式。**本角色未执行任何 `git add` / `git commit`，把提交留给主管按授权处理。**

### 5.5 `metrics` 原值摘要

```json
{
  "模块首审样本": 0,
  "模块首审通过率%": null,
  "整体首审通过": null,
  "质量记录齐全且无重复": true,
  "首审缺陷": null,
  "设计提前发现": null,
  "开发后设计遗漏": null,
  "测试后缺陷": null,
  "重复缺陷": null,
  "返工轮次": null,
  "模块平均返工轮次": null,
  "记录跨度秒": 6644.0,
  "活动耗时秒": {
    "需求初稿与材料核对，01 §6": 120.0,
    "等待主人选型及选档，e1074～e1075": 1117.0,
    "独立场景，AC §1": 212.0,
    "新增检查": 1814.0,
    "独立设计审查第 1 轮": 119.0,
    "独立设计复审第 2 轮": 240.0,
    "独立设计复审第 3 轮": 180.0,
    "续行规划、覆盖及一致性核对（派单至核验采样）": 1063.0
  },
  "无效时段": 5,
  "返工占比%": null,
  "实测模型用量": null,
  "已记录费用": null
}
```

---

## 6. 经验回流三档提案表（Stage 2 门禁 · 全自动模式：仅交主管汇总，不停机等勾选、不擅自改文件）

> 说明：本角色**未修改** `.agents/rules/项目基线.md`、`AGENTS.md`、`.agents/`、`C:/liuyx/workSpace/NBot`、`phase1-auto` 或 `coding_flow` 任何文件。以下为只读提炼的提案，待主人勾选批准后由对应维护权限角色定向回写；通用条目只提交给研发主管转 `cf工作流维护专员`，由源仓库 `coding_flow` 维护。
> 去重声明：已对照 `.agents/skills/_shared/historical-defects/README.md` 的 8 类（AUTH-01 / RACE-01 / STATE-01 / DATA-01 / IO-01 / FILE-01 / CALC-01 / TEST-01、TEST-02）与 `项目基线.md` §5 现有 19 条红线；以下均为本轮新增的可复用失效模式，不重复既有条目。已剔除一次性业务字段、单次排期与本需求验收编号。
> 通用层表述已去除产品表名、字段名、框架名、阈值与产品策略（具体踩坑事实仅放在“触发背景”列供追溯）。

### 6.1 ① 建议写入本项目 `.agents/rules/项目基线.md`（本项目专属）

| 序号 | 提炼的规则 | 触发背景（真实踩坑） | 通用性判定 | 建议回流落点 | 拟改动一句话摘要 |
| --- | --- | --- | --- | --- | --- |
| P-01 | 新增数据库触发器/函数/表进入备份恢复白名单：新增对象必须同步核对原生归档 TOC 与 SQL 回放白名单（只放行本表本函数的规范全句），并补拒绝负例与真 PG 原生归档恢复实测 | S13 实测 `0058` 触发器 `worker_device_bindings_node_detach` 被 `backupRestoreArchive.ts` `parseToc` 与 `backupRestoreSql.ts` 拒绝；M3-ENG-03 又发现首版白名单过宽（未锁定表/函数/条件句），返修一次 | 本项目专属（依赖 NBot 备份恢复器与 `0058` 对象名） | `.agents/rules/项目基线.md` §5（项目红线）＋§6（验证要求） | 在 §5 增加“新增 DB 对象须同步备份恢复白名单并跑 PG16 原生归档正反例”，指向 `02` §6.5 与 `backupRestore*.ts` |
| P-02 | 桌面安装器三文件为受控长期定制面：`installer-template.nsi`、`installer-hooks.nsh`、`nbot-reinstall.nsh`；凡改安装/升级/卸载/维护状态，必须对真实生成的 `installer.nsi` 跑流程 27 项、GUI 页面 4 项与 `nsis-inspect.mjs`；升级 Tauri 后先复核模板 include 与替换页 | M3 R2–R4 连续出现 GUI 重装页破坏性卸载、`SetOutPath` 提交边界、卸载器自删顺序、目录页绕过绑定；简化夹具曾漏掉真实 Section 后半段 | 本项目专属（具体模板文件与脚本入口） | `.agents/rules/项目基线.md` §2（补充桌面安装器验证命令）＋§5 | 把三文件列为受控定制面，并在 §2 增补 `run-flow-tests.mjs`、`run-gui-page-tests.mjs`、`nsis-inspect.mjs` 的必跑要求 |
| P-03 | Tauri 生成目录 `apps/desktop/src-tauri/gen/schemas/` 的 4 份 JSON 按生成物管理（忽略/不提交），审查与提测清单继续显式登记其存在并计入工作区指纹 | 每次重编产生 4 份未跟踪 JSON；M2-ENG-08 建议处置；`handoff_audit.py` 因此判脏工作区 | 本项目专属 | `.agents/rules/项目基线.md` §4（目录与忽略约定） | §4 登记该生成目录的忽略规则与提测登记要求，避免脏区误报或漏计范围 |
| P-04 | 刷新基线 §2 桌面构建/测试命令漂移：根 `npm run build` + `npm run build:desktop`（根定义 `npm --prefix apps/desktop run build`）；`cargo test --locked` 在 `apps/desktop/src-tauri`；使用临时 `CARGO_HOME`/离线缓存与 `NBOT_BUNDLE_CACHE_DIR`，仓库内不得生成 `.cargo/config.toml` | `03` §1.1 实查与 `项目基线.md` §2 所写（`apps/desktop` 执行 `npm run build:desktop`）不符；R1–R4 实际按根入口构建 | 本项目专属（基线事实漂移） | `.agents/rules/项目基线.md` §2 | 经主人批准后把 §2 桌面构建、Rust 测试命令与构建环境注意改为实际入口 |
| P-05 | Windows 安装器测试环境注意：实时防护对新写入/恢复可执行文件有短暂扫描句柄占用，Restart Manager 会把它当作占用者；夹具以等待/轮询规避，不得关闭防护或放宽产品断言 | R4-fe 观测 `QQPCMgr RTP Service` 占用新写入 `nbot-desktop.exe` 约 1–3 秒，导致静默安装/卸载提前 `Abort`（exit 2，停在 `prepared`）；夹具用 3 秒静置与 `rm-wait.exe` 稳定化 | 本项目专属（NBot Windows 安装器验证环境） | `.agents/rules/项目基线.md` §6（验证环境说明） | §6 记录该环境现象、夹具等待做法与“关闭防护不算取证”的口径 |
| P-06 | NBot 退版与恢复维护顺序红线：退版前必须在维护事务撤销全部设备凭证、清票、升 revision 保墓碑与 `bound_at`；保留新增表不 DROP；未决旧输入无法证明未发时隔离并禁止开放旧库；恢复统一换代、旧会话/票/旧审批决定/旧通知失效 | `02` §6.5、M3 S13 实测（旧键零执行、旧凭证 `403`/旧票 `4001`、旧应用拒新归档 `422` 保原库、新应用恢复推进新代）与 M3 终审对两类恢复失败的拍板 | 本项目专属（NBot 恢复器与设备绑定语义） | `.agents/rules/项目基线.md` §4（部署与回滚单位补充） | 在 §4 写明“退版先撤凭证与清票 → 保表退回旧版”及恢复失败/换代口径，指向 `02` §6.5、`03` §5 |

### 6.2 ② 建议上浮进公共通用工作流（`coding_flow`，由 `cf工作流维护专员` 在源仓库维护）

| 序号 | 提炼的规则 | 触发背景（真实踩坑） | 通用性判定 | 建议回流落点 | 拟改动一句话摘要 |
| --- | --- | --- | --- | --- | --- |
| G-01 | 外部命令/安装脚本返回码必须按“成功区间 / 失败区间 / 未能执行”穷举分支，不得凭记忆假定条件跳转顺序；等待循环须证明未到上限时确实继续等待；用真实生成脚本做正反流程测试，禁止只在简化夹具/宏直调上验证 | M3-ENG-01/M3-SPEC-01：Robocopy 返回 0–7 为成功却被当失败、8 为失败却进成功分支；M3-SPEC-02：等待循环首轮 `IntCmp 1 120` 的小于分支直接结束、`Sleep 250` 永不执行 | 跨项目通用 | `coding_flow`：`.agents/rules/风险识别与检查策略.md` §2（外部依赖/资源）＋ `wf-review` 工程规范检查单 | 新增“子进程/脚本返回码区间穷举、真实产物流程测试、等待循环分支验证”检查项 |
| G-02 | 安装/卸载/迁移的维护互斥门由全部入口共享（普通启动、第二个安装器、卸载程序），并持有到最终注销系统入口、删除卸载器与锁文件/目录清理结束；失败路径不得提前释放或留下半释放状态 | M3-SPEC-03：预卸载钩子返回即释放锁，主程序尚未删除时可重开桌面；M3-ENG-02：普通壳启动未参与维护锁、未拦截 `prepared/replacing`；R4 FINALIZE 收尾顺序 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（并发与竞争）＋ `wf-review` 工程检查单 | 增加“维护锁覆盖所有入口与完整事务直至最终释放”的审查与验收检查项 |
| G-03 | 不可逆清理/覆盖步骤后置或配套“提交前快照 + 失败补偿”；系统入口（卸载登记、快捷方式、卸载器）失败后须原样保留或补偿恢复，确保可沿原入口重试；不得用延迟重启或忽略返回码掩盖残留 | M3-ENG-06：升级先写新登记后校验、失败不还原旧登记，GUI 重装页破坏性卸载；M3-ENG-02/M3-SPEC-06：FINALIZE 先注销登记再删卸载器，删失败丢入口；R4 补偿重试 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（数据安全/数据演进）＋ `通用工程与表达底线.md` §4.2 | 增加“不可逆步序后置/快照补偿、失败可沿原入口重试”的通用设计要求 |
| G-04 | 中断恢复/切换记录必须绑定规范化目标位置（拒绝 `.`/`..`/尾斜杠/引号通配符/重解析点），校验、恢复、回滚、提交前均核对目标一致；半写记录仅在绑定目标一致且快照合法时优先恢复，无法安全识别时 fail-closed 保留现场；不得把旧快照镜像写向新选择的目标 | M3-SPEC-07/M3-ENG-06：首装中断后改选目录重试，恢复把旧快照 `/MIR` 到新目录清掉用户文件；半写登记重试死锁 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（数据演进/状态）＋ `.agents/skills/_shared/验证证据检查单.md` | 增加“恢复状态绑定规范目标、异目标零触碰、半写可恢复/真损坏 fail-closed”检查项 |
| G-05 | 多设备/多工作区前端选择必须 fail-closed：缺确定目标时不得回落全局在线、默认设备、他机或旧兼容入口；提交时复核当前设备身份与连接代；目录/文件操作无目标须明确提示且零请求；仅真正单候选或独立旧通道保留兼容 | M2-SPEC-02：本机未确认时目录入口省去安装号，目录落到在线的独立 CLI；DR-03：普通聊天读文件无明确目标时可能读到另一台同名文件 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（身份与权限/数据安全/相邻入口）＋ `wf-review` 前端交互检查单 | 增加“前端多目标 fail-closed、禁止跨设备回落到全局状态”的检查项 |
| G-06 | 连接不等于可执行：新设备/新通道不得沿用旧通道“已连接即可派发”语义；执行许可须绑定连接代、单调序号与单调时钟截止，并在最终写出与本地启动前复核；未知/未声明协议版本 fail-closed，兼容只留在独立旧通道；不得用历史心跳/其他实例在线补在线 | M2-SPEC-01/M2-ENG-02：设备票桌面连接未声明许可仍可派活；DR-05：首许可与 15 秒截止；M1/M2 多次强调在线≠可派 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（身份与权限/外部依赖）＋ `验证证据检查单.md` | 增加“连接态与执行许可分离、最终写出复核、旧通道兼容隔离”的通用规则 |
| G-07 | 按项/按会话分别提交的批处理中，后项失败不得吞掉前项已提交结果对应的通知/广播；逐笔保全已提交快照并在正常返回与异常退出路径发布，并补“前项提交、后项回滚”的真实故障负例 | M2-ENG-03：同节点第二个事务失败使第一个已提交会话的 4 条广播丢失；三个调用方均拿不到首个快照 | 跨项目通用 | `coding_flow`：`风险识别与检查策略.md` §2（并发与状态）＋ `验证证据检查单.md` | 增加“部分提交后的可靠发布与故障负例”检查项 |
| G-08 | 撤权/退出/降级/许可到期冻结必须分别匹配“提交者身份”与“目标执行设备身份/登录代”，不得只比对提交者；持久停工账本写失败要有界重试与重连重放，缺归零证据保持“未知”而非伪造已停；停止证据绑定原安装、原输入、原运行、停止版本与水位，旧成功帧/迟到回执不解冻 | M2-ENG-01：网页提交给 A 的任务在 A 退出后漏冻结；M2-ENG-04：停止落盘失败静默丢失恢复入口；DR-02 补证规则 | 跨项目通用（跨端/分布式任务系统） | `coding_flow`：`风险识别与检查策略.md` §2（权限与身份/状态与异常恢复）＋ `验证证据检查单.md` | 增加“双身份冻结匹配、停止账本失败重试与未知态、停止证据绑定”检查项 |
| G-09 | 交付前对审查记录、事件账本与质量统计做机器可读格式自检与生成器：事件表用固定枚举范围/动作/结果，合并报告用“单轮标题 + 唯一快照 + 双轴章节”，统计列须为数值；工具须给出字段级格式诊断而非笼统 `unknown`；整体提测清单路径与契约输入范围应由计划声明，避免跨批次误取/相互失效 | 本批 `handoff_audit.py` 实跑：`E-M1-01` 事件表因范围叙述句整体解析失败；4 份合并报告因双轴稿拼接全部 `unknown`；`§2.4` 仅 1 列非数值 → `metrics` 全 null、`review_gates` 全 false；`contract_digest` glob 纳入其他批次全部 `01-*`/`02-*`；整体提测清单固定取计划目录下另一批次文件；`is_review_output` 未识别 `04-…-交付与交接卡.md` | 跨项目通用（工作流工具与模板缺陷） | `coding_flow` 源仓库：`wf-review`/`wf-ship` 的 `review_records.py`、`issue_dispositions.py`、`review_scope.py`、`handoff_audit.py` 与 `03`/审查报告/`逐轮审查记录.md` 模板；由 `cf工作流维护专员` 修改并跑源仓库 `python -B -m unittest discover -s tests -v` | 增加记录格式 lint/生成器与字段级诊断，计划显式声明提测清单路径与契约输入，补齐交付文档命名识别 |
| G-10 | 设备级凭证安全模型：每安装独立签发、明文仅返回一次、服务端只存摘要；安全存储失败阻断且禁止明文回退；撤销留墓碑并单调升版，旧凭证/旧票即时失效；卸载只清本产品当前用户专属资料，独立 CLI 数据隔离；离线卸载不冒充已撤销，旧登记可由另一设备停用 | M1 S1–S5（首次签发/找回/摘要存储/DPAPI 失败阻断）、AC-022/023；M3 S14 卸载清理与 CLI 保留；DR-09 原安装签名证明 | 跨项目通用（桌面/边缘代理身份） | `coding_flow`：`通用工程与表达底线.md` §4.1（凭据零泄漏）＋ `风险识别与检查策略.md` §2（身份与权限） | 在通用底线补充“设备凭证一次性签发/摘要存储/失败阻断/专属清理”原则 |

### 6.3 ③ 仅本需求特例（留在 `04` 与既有契约，不进入规则）

| 序号 | 条目 | 为什么属于特例 |
| --- | --- | --- |
| T-01 | 两类恢复失败与数据代口径：切换前校验拒绝（422）保原库与原代；排空进入替换阶段后的回放失败（500）回滚业务数据，但沿用既有 S21 防重放契约独立推进新 `dataEpoch`（代价：须重新登录） | 是 NBot 既有 S21 防重放契约与本需求的对齐裁决（`03` §5 已拍板），只对本功能恢复语义生效；通用抽取见 P-06，具体条款留在 `02` §6.5 与 `03` §5 |
| T-02 | 打包与选型：便携 Node 24.24.0 固定补丁、ESM 单入口 `worker/worker.mjs`、Cursor SDK 资产锁定、Claude manifest 内联、离线 WebView2 + `currentUser` NSIS | 主人 `e1075` 拍板的产品选型与代价（`01` §4 D-01），属本需求范围与维护策略 |
| T-03 | 协议参数与字段集：Ed25519 原安装证明、DPAPI 当前用户范围、`revision`/墓碑、`attemptId`/`clientRequestId` 申请锁序、一次性票 60 秒、执行许可 5 秒/15 秒、`stopEpoch`/停止水位/补证字段等 | 本需求的具体安全协议与数据契约，已锁定在 `02` §6.1–6.5，不应写进通用层（通用层仅保留 G-06/G-08/G-10 的原则） |
| T-04 | 面向文案与验收编号体系：「本机」「需主人登录」「修复桌面安装包」「执行结果未确认」及 G1–G3、AC-001–029、DR-01–09 映射 | 本需求验收资产与交互文案，供本项目验收复用，不具跨项目复用性 |
| T-05 | 审查流程一次性裁决：`M3-ENG-02/M3-SPEC-06` 第 3 次实质回修未过后触发 3 轮上限熔断（`E-M3-12`），主人 `e1135` 书面特批唯一第 4 轮极窄收口（仅 5 文件 `89ba14cf`） | 一次性流程裁决，不构成规则；后续再遇同类应回到既有三轮上限与熔断流程 |

### 6.4 经验回流记录（Stage 3 已执行 · 主人 `e1204` 批准）

> 说明：§6 顶部「本角色未修改…」保留为 Stage 2 提案时点记录。Stage 3 按主人 `e1204` 批准仅定向回写本项目专属 `P-01～P-06` 至 `.agents/rules/项目基线.md`；未修改 `AGENTS.md`、`.agents/skills/`、业务源码、`C:/liuyx/workSpace/NBot`、`phase1-auto` 或 `coding_flow`，也未写入通用条目 `G-01～G-10` 或本需求特例 `T-01～T-05`。

| 编号 | 已沉淀的规则 | 回流目标文件 | 状态 |
| --- | --- | --- | --- |
| P-01 | 新增数据库触发器/函数/表须同步核对 `backupRestoreArchive.ts` TOC 与 `backupRestoreSql.ts` SQL 回放精准白名单（锁定表/函数规范句），补拒绝负例与隔离 PG16 原生归档恢复实测 | `.agents/rules/项目基线.md` §5 第 20 条、§6 | 已按主人 `e1204` 批准回写（2026-12-25） |
| P-02 | 安装器三文件（`installer-template.nsi`、`installer-hooks.nsh`、`nbot-reinstall.nsh`）为受控长期定制面；改安装/升级/卸载/维护逻辑须对真实生成 `installer.nsi` 跑流程测试、GUI 页面测试与 `nsis-inspect.mjs`；升级 Tauri 前先复核模板 include 与替换页 | `.agents/rules/项目基线.md` §2、§5 第 21 条 | 已按主人 `e1204` 批准回写（2026-12-25） |
| P-03 | `apps/desktop/src-tauri/gen/schemas/` 的 4 份 Tauri 生成 JSON 按生成物管理、不提交；提测与审查清单显式登记并计入工作区指纹 | `.agents/rules/项目基线.md` §4 | 已按主人 `e1204` 批准回写（2026-12-25） |
| P-04 | 对齐真实根入口 `npm run build` + `npm run build:desktop`（根定义 `npm --prefix apps/desktop run build`）、`apps/desktop/src-tauri` 下 `cargo test --locked`；临时 `CARGO_HOME`/离线缓存与 `NBOT_BUNDLE_CACHE_DIR`，仓库内不生成 `.cargo/config.toml`；补 Windows Tauri `resource_dir()` 的 `\\?\` 逐字路径归一化回归点 | `.agents/rules/项目基线.md` §2、§6 | 已按主人 `e1204` 批准回写（2026-12-25） |
| P-05 | Windows 实时防护（如 `QQPCMgr RTP Service`）对新写入/恢复可执行文件有 1–3 秒扫描句柄占用；夹具以等待/轮询稳定化，严禁关闭防护取证或放宽产品断言 | `.agents/rules/项目基线.md` §6 | 已按主人 `e1204` 批准回写（2026-12-25） |
| P-06 | 退版前在维护事务撤销全部设备凭证、清票、升 `revision` 保墓碑与 `bound_at`，保留新增表不 `DROP`；未决旧输入无法证明未发时隔离；恢复统一换代使旧会话/票/旧审批决定/旧通知失效 | `.agents/rules/项目基线.md` §4（部署与回滚单位） | 已按主人 `e1204` 批准回写（2026-12-25） |
| G-01～G-10 | 公共通用工作流提案（§6.2） | `coding_flow` 源仓库（由 `cf工作流维护专员` 维护） | 未回写；仍待研发主管转 `cf工作流维护专员` |
| T-01～T-05 | 仅本需求特例（§6.3） | 留在本卡与既有契约 | 不回流（按原提案保留） |

---

## 附录 A：变更回写、延期项台账、资料归档与原型

### A.1 `03` 第 5 节已拍板变更与回写核查

`03` §5 共 6 条：2 条 `已拍板(覆盖契约)`、4 条 `仅记录(不改契约)`。

| 条目 | 状态 | 回写 `01`/`02` 核查 |
| --- | --- | --- |
| 主人 `e1114`：将 M2 双真实 Windows PC 与签名验收（`M2-SPEC-05`/`M2-ENG-07`，同源 `E-M1-02`）延期至 `M3/S15/V5` 集中验收，立即放行进入 M3 | 已拍板(覆盖契约) | 只调整阶段门时机，未改变 `01`/`02` 的业务/设计文字 → 无需回写；本卡 §4 承接 |
| S13/M3 终审：切换前 422 保原库原代；替换阶段失败 500 回滚业务数据但沿用既有 S21 推进新 `dataEpoch` | 已拍板(覆盖契约) | **`02` §6.5 第 219 行仍写“失败保留原库、原数据代及原服务”，与拍板口径不一致，尚未回写**；执行以 `03` §5 为准。建议主管安排设计角色在下次修订 `02` 时同步刷新（本角色未改 `02`） |
| 主管 `e1093` 随包资源对齐 `worker/worker.mjs` + `worker/node.exe` | 仅记录(不改契约) | 无需回写 |
| S12 `workerHub.ts` 冻结后补发 `code.attention.changed` 的最小扩界 | 仅记录(不改契约) | 无需回写 |
| S13 `0058` 触发器备份恢复白名单最小扩界 | 仅记录(不改契约) | 无需回写（已沉淀为 P-01 建议） |
| 主人 `e1135` 特批第 4 轮极窄收口 | 仅记录(不改契约) | 无需回写 |

- 另：`02` 文首仍保留较早轮次的“待独立复核”字样与第 2 轮记录；`03` 文首已说明按相同指纹的第 5 轮报告与 `e1092` 判定定稿；建议下次修订 `02` 时顺手清理标题行，避免误读（非阻断）。

### A.2 延期、尾巴与已核销对照

| 来源与原编号 | 状态 | 说明 / 跟进 |
| --- | --- | --- |
| `E-M1-02` / `M2-SPEC-05` / `M2-ENG-07` | **未核销（延期至 V5）** | 见 §4；负责人、时机、验证与撤回条件见 §4.1；V5 实机首轮发现 `V5-WIN-01` 已修复（`7cc43df`）且 V5-WIN-02 前后端第 1 轮、第 8/9 轮回修与前端累计第 3 轮攻坚蓝图已提交（`6fbf816`/`263249a`、`b0de29d`/`ec9724c`、`4cbf475`、`e4f8f2b`、`3623ce9`、`62c399a`），仍需双机复测与签名 |
| `V5-WIN-01`（V5 实机首轮发现） | 第 1 轮极窄修复完成，待定向复审与双机复测 | `7cc43df`（4 文件）；最新候选 `5586459e01f8e515fa8dbd3c7ab8fce687ae4771347ca745bf59da01eb4de80c`（含 V5-WIN-02 前后端第 1 轮、第 8/9 轮回修、`4cbf475` `packages/worker/src/client.ts` 修复编入随包 `worker.mjs`、前端累计第 3 轮 `3623ce9` 与 `e1190` 特批极窄收口 `62c399a` 的 Web 产物）；先红后绿与全量证据 `evidence/V5-WIN-01/`、`evidence/V5-WIN-02/frontend/`、`evidence/V5-WIN-02/r9-frontend/`、`evidence/V5-WIN-02/r9-nsis-sync/`、`evidence/V5-WIN-02/r10-frontend/`、`evidence/V5-WIN-02/r11-frontend/`、`evidence/V5-WIN-02/r12-frontend/` |
| `OVERALL-ENG-01`（根 `npm test` 闭环） | 累计第 1 轮回修完成，后续各轮根 `npm test` 均 exit 0，待定向复审 | `4cbf475`（5 文件）；根 `npm test` 隔离环境 exit 0（1718 passed / 63 skipped / 0 failed），第 9 轮 `e4f8f2b`（1723 passed / 63 skipped）与 `3623ce9`、`e1190` 特批极窄收口本轮 `62c399a`（exit 0 / 0 failed（exit 0 / 0 failed（208 文件：207 passed / 1 skipped；1811 用例：1748 passed / 63 skipped，1465.96s）））持续通过；候选由 `5debdf4e…` 在 `4cbf475` 代码树零源码改动同步重编为 `a494762cadddb4b516a713a3cc73fde01c732056d5df045f9146acde7718fd7b`，再由 `e4f8f2b`/`3623ce9`/`62c399a` 依次重编；证据 `evidence/V5-WIN-02/r9-overall-test/`、`evidence/V5-WIN-02/r9-nsis-sync/`、`evidence/V5-WIN-02/r10-frontend/`、`evidence/V5-WIN-02/r11-frontend/`、`evidence/V5-WIN-02/r12-frontend/` |
| `E-M3-12`（`M3-ENG-02`/`M3-SPEC-06`）熔断 | 已由主人特批解锁并核销 | 第 4 轮极窄收口 `89ba14cf`（5 文件），第 5 轮双轴核销 |
| `M3-SPEC-06/07`、`M3-ENG-02/06` | 已核销 | R4-fe 用例 A/B/C/D/D2 + GUI 09c/09d + Rust 105/105；证据 `evidence/M3/R4-fe/` |
| `M2-ENG-08`（`gen/schemas` 建议） | 保留建议 | 建议纳入 P-03 基线处理；不影响功能 |
| 已启用外部降级占位 | 无 | `03` §2.2 记录为“无” |
| `03` §2.2 的 `ENG-01`、`M2-SPEC-01～04`、`M2-ENG-01～06`、`M3-SPEC-01～05`、`M3-ENG-01～05` 等 | 已核销 | 详见各模块合并报告与 `03` §2.2 事件表 |

### A.3 资料归档

- **独立场景**：`.docs/NBot/桌面端内置Worker与自动配对/审查/验收场景.md`（首轮固定稿，AC-001～029；后续交叉核对只在该文件 §2 追加，不回改首轮原始场景）——保留可查。
- **设计反例/设计审查**：`.docs/NBot/桌面端内置Worker与自动配对/审查/设计审查.md`（5 轮，DR-01～DR-09；第 5 轮通过）——保留可查。
- **历轮审查与证据**：`../desktop-bundled-worker-review/审查/`（模块与整体各轮分稿、合并报告、`最新提测.md`）与 `../desktop-bundled-worker-review/evidence/M1`～`M3`（含 S1–S15、R1–R4 原始日志）——保留可查，未纳入 Git 仓，随主管交接。
- **原型**：`.docs/NBot/原型/桌面端自动配对/prototype.html`——**原型已完成使命，可归档或清理**（可丢弃件，严禁拷入生产源码）。
- **临时交接卡**：本轮为模式 A 收官交付，不生成 `.docs/NBot/交接/最新交接卡.md`。
- **上游锁定指纹**：`01` `1DDCDE6E4D482CD0C5159A41B9DC4C7F03E08FFB822FA42A6E1554CE2F61E61D`；`02` `9C5C8A41D03A71007C8421731E0FE319C912BCA5313943F0D9A982E309BE8B2A`；验收场景 `E05265D3FA0DF351FBCEB492147D2FAF66C8B92FFF7EE5D646FF5D23EEBBF6BC`；设计审查 `BC8DEAE60FB2AEE65B22A947FF4AE393E7821E4AF0F55EA464C91A9FB0B094A9`（本角色重算一致）。

---

## 附录 B：质量与耗时复盘（技术附录）

> 说明：本节同时给出（1）`03` §2.4 原表登记现状、（2）`handoff_audit.py` `metrics` 原值、（3）本角色基于 `03` §2.2/§2.3 与合并报告的人工回核。**人工回核只用于复盘与交接，不改写 `03` 原表，也不冒充脚本已采集值。** 凡未记录项一律标“未采集/缺测”，不补造。

### B.1 `03` §2.4 原表（逐格如实）

| 统计对象 | 首审缺陷 | 设计提前发现 | 开发后设计遗漏 | 测试后缺陷 | 重复缺陷 | 返工轮次 | 独立代码审查次数 | 原编号实质回修数 | 人工停机原因及次数 | 仅复核原轻微缺陷次数 | 延期后回退/回归次数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| M1 | 未采集（空） | 2（DR-04、09） | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| M2 | 未采集（空） | 5（DR-02、03、05、06、08） | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| M3 | 未采集（空） | 2（DR-01、07） | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |
| 整体 | 未采集（空） | 9 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 | 未采集 |

- 脚本 `metrics`：`质量记录齐全且无重复=true`（四行齐全、无重复）；`首审缺陷`、`设计提前发现`、`开发后设计遗漏`、`测试后缺陷`、`重复缺陷`、`返工轮次` 均为 `null`（因空白或“2（DR-…）”非纯十进制）；`模块首审样本=0`、`模块首审通过率%=null`、`整体首审通过=null`、`模块平均返工轮次=null`（因合并报告未被解析出 `first_pass`）。

### B.2 人工回核（口径与依据：`03` §2.2 事件表、各模块/整体报告轮次标题与“发现数”行）

| 统计对象 | 独立审查次数（报告轮次） | 定向复审/返工轮次 | 实质回修事件数 | 按原编号实质回修（事件表口径） | 人工停机 | 纯小缺陷复审 | 延期后回退/回归 | 备注 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| M1 | 1 | 0 | 0 | — | 0 | 0 | 0 | 第 1 轮轴 1 通过；轴 2 零代码缺陷（`ENG-01` 补登记、`ENG-02` 外部前提延期） |
| M2 | 2 | 1 | 5 | `M2-ENG-01`:1；`M2-SPEC-01`/`M2-ENG-02`:1；`M2-ENG-03`:1；`M2-ENG-04`:1；`M2-SPEC-02`:1 | 0 | 0 | 0 | 第 1 轮轴 1 阻塞 2/重要 3、轴 2 阻塞 2/重要 5/建议 1；`M2-SPEC-04` 为同环境对照（0 代码回修）；`M2-SPEC-03`/`M2-ENG-06` 补证；`M2-SPEC-05`/`M2-ENG-07` 外部延期 |
| M3 | 5 | 4 | 9 | `M3-ENG-02`/`M3-SPEC-06`:4；`M3-ENG-06`/`M3-SPEC-07`:3；`M3-ENG-03`:1；`M3-SPEC-01`/`M3-ENG-01`:1；`M3-SPEC-02`:1 | 1（`E-M3-12`：三轮实质回修上限熔断；主人 `e1135` 特批第 4 轮并解锁） | 0 | 0 | 第 1 轮轴 1 阻塞 3/重要 3、轴 2 阻塞 3/重要 2/建议 1；第 4 轮为特批极窄收口；事件 `E-M3-13` 同时核销两个原编号，故事件条数 9、按原编号合计 10 |
| 整体 | 5 | 4 | 0（无独立新增事件） | — | 0 | 0 | 0 | 第 1～4 轮随 M3 修复复审；第 5 轮代码清零，仅外部 V5 待核实 |

- **首审情况**：`03` §2.4 未登记首审通过率与样本数；按报告，M1/M2/M3/整体均未在首轮取得双轴“通过”（都受代码缺陷、证据/登记缺口或外部 V5 影响），故不能给出有意义的首审通过率。M1 首审代码缺陷为 0；M2 首审发现 5 组代码缺陷（`M2-ENG-01`、`M2-SPEC-01/ENG-02`、`M2-ENG-03`、`M2-ENG-04`、`M2-SPEC-02`）外加 1 项耗时对照、1 项清单补证、1 项外部 V5、1 项建议；M3 首审 6 项阻塞（`SPEC-01/02/03`、`ENG-01/02/03`，其中 `SPEC-01` 与 `ENG-01` 同根）另加重要项（`SPEC-04` 与 `ENG-04` 同根等）与建议项。
- **测试后缺陷**：产品代码新增缺陷 0；S15 整批回归发现并修复 4 处**测试侧**缺口（未改生产源码、未放宽 2500/3000ms 读写阈值）：`codeAttentionVisits` 无签名水位用例等待 `scanDone`、跨实例公平队列等待租约两字段释放、S20 并发断言由瞬时空闲事务计数改为“长空闲事务/排队持租约”不变量（保留总事务数与读写阈值）、`codeAttentionCompatibility` 清理前主动 `CHECKPOINT` 避免 DROP 超时。M2 `M2-ENG-05` 的 S20 耗时经同机同 PG16 基线对照（基线 3493ms 失败、候选 1190/646ms 通过），未证实为 M2 引入，原断言保留。
- **重复缺陷**：`03` 未登记；人工未见跨模块重复登记（`M3-ENG-02`/`M3-SPEC-06` 与 `M3-ENG-06`/`M3-SPEC-07` 属同一原编号多轮返工，不是重复缺陷；`M3-SPEC-01`↔`M3-ENG-01`、`M3-SPEC-04`↔`M3-ENG-04` 已在报告注明跨轴同根并沿用原编号/合并处理）。
- **设计提前发现 vs 开发后遗漏**：设计提前发现 9 条（DR-01/07→M3，DR-02/03/05/06/08→M2，DR-04/09→M1）；`开发后设计遗漏` 未登记。执行期新发现的 `0058` 触发器备份白名单、恢复失败与 S21 对齐、S15 测试缺口等未归入该列，原记录见事件表。
- **模块平均返工轮次（人工口径参考，非 `03` 登记值）**：以定向复审轮次作为返工轮次时，模块行合计 5 / 3 ≈ **1.67**；整体另计 4 轮。**`03` §2.4 与脚本口径仍为未采集**。

### B.3 耗时、新增检查、模型用量与费用

- **脚本记录跨度**：`记录跨度秒 = 6644.0`（1 小时 50 分 44 秒），起止为 2026-12-22 05:36 至 07:26:44（UTC−08:00），**只覆盖需求初稿、等待选型、独立场景、设计审查与规划核对**；**不覆盖**代码实现与代码审查阶段（`03` §2.3 记 M1 起 2026-12-22 07:30 至 M3 止 2026-12-24 00:50，跨约 41 小时 20 分，但无活动级耗时记录，不能与 6644 秒混算）。
- **活动耗时并集（脚本，仅有效时段）**：需求初稿 120 s；等待主人选型及选档 1117 s（人工等待，单列）；独立场景 212 s；新增检查 1814 s（= 独立场景 212 + 设计审查 R1 119 + R2 240 + R3 180 + 续行规划 1063；其中“设计及交叉核对”“设计复审第 4、5 轮”因无起止时间未计入）；独立设计审查 R1 119 s；R2 240 s；R3 180 s；续行规划 1063 s。
- **无效时段**：5 行（缺开始或结束时间：需求与选型定稿、设计及交叉核对、设计复审第 4/5 轮、规划首次派单、路径裁决等待结束）。**返工耗时占比**：未采集（无“返工”活动行且跨度不含开发/审查段）。
- **代码阶段耗时、返工总时长**：未采集（`03` §2.4 未记录各轮审查与回修起止）。
- **模型用量与费用**：`实测模型用量 = null`、`已记录费用 = null`，项目基线 §6 声明当前无可核实自动统计来源 → **未采集**，按币种分列亦无数据。
- **跨批次比较**：未进行（本轮同风险/同口径样本不足，且 V5 未完成不能作为通过批次；不同口径不混比）。

---

## 附录 C：交付落盘自检

- 本卡仅新增 `.docs/NBot/04-NBot-桌面端内置Worker与自动配对-交付与交接卡.md` 一份文件；**未执行任何 `git add` / `git commit` / `git push` / `git merge` / `git tag`**，未改动业务源码、配置、数据库、`项目基线.md`、`AGENTS.md`、`.agents/`、权威源仓库或其他工作区。提交留给主管按授权处理（若提交，请仅提交本文件，勿带入 `apps/desktop/src-tauri/gen/schemas/`）。
- 空白与冲突标记检查：对新增文件按 `git diff --check` 同口径检查（尾随空白、行尾多余空格、冲突标记、文件末空行）无命中；详见下方“自检实录”。
- 脱敏检查：使用 `handoff_audit.py` 的 `scan_text_for_secrets(..., allow_md=True)` 对新增文件逐行扫描（与脚本 `.docs` 文档同一规则），0 命中；另以同一私网 IP 正则与令牌前缀规则复核，0 命中；全文无明文密钥、令牌、私钥、设备凭证或非回环内网地址。
- 自检实录（2026-12-24）：
  - 文件：552 行，UTF-8、LF（与本批 `03` 一致）；文件尾为单个换行。
  - 脱敏：`handoff_audit.scan_text_for_secrets(".docs", 相对路径, 全文行, allow_md=True)` → **0 命中**；`PRIVATE_IP_RE` → **0 命中**；`TOKEN_PREFIX_RE`、`PRIVATE_KEY_HEADER_RE` 均未命中（含在上述扫描内）；全文未出现真实凭据、令牌、私钥、设备凭证或非回环内网地址。
  - 空白与冲突：`git diff --no-index --check /dev/null <.docs/NBot/04-…md>` 无任何空白告警（退出码 1 仅因存在文件差异；Git 另提示 `core.autocrlf=true` 未来归一为 CRLF，非空白错误）；冲突标记 0、行尾空白 0、Tab 0。
  - Git 状态：`git status --short` 仅显示本新增文件与既有未跟踪 `apps/desktop/src-tauri/gen/`；本角色未执行任何 `git add` / `git commit` / `git push` / `git merge` / `git tag`。
  - 说明：因本文件未暂存，`git diff --check` 对未跟踪文件本不输出内容；上条以等价只读检查补足，提交前请主管再按仓库惯例复跑一次。

---

*本卡由 NBot交付沉淀员按 wf-ship 模式 A 落盘；任何后续变更须保留本卡“红灯阻断”与 `release_ready=false` 状态，直至 §4 V5 与 §5 机械门禁全部核销。*
