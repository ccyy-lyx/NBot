# NBot 原生进程所有权恢复与继续会话（B2-4）实现切片计划

> **工作区根**：`D:\works\workspace\myProject\NBot`
> **上游事实源**：
> - 需求：`.docs/NBot/01-NBot-原生进程恢复-需求说明.md`
> - 方案：`.docs/NBot/02-NBot-原生进程恢复-方案设计.md`
>
> **执行模式**：`auto`｜**Git 策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 执行禁区

- 只停止 `installId` 相同且 PID+启动时间匹配的进程；严禁按 PID 盲杀。
- 账号不一致/无法校验默认阻止；只有用户显式确认才 force resume。
- 恢复流程不重发上一轮、不重放工具；`clientMsgId` 幂等继续兜底。
- 不自动新建会话；失败/放弃时由用户选择。
- 不改审批门禁、权限分级、消息终态、worktree 语义。

---

## 2. 切片总览与进度账本

| 编号 | 切片标题 | 端 | 前置 | 人话效果 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | 进程注册表 + 启动对账/安全停止 | worker | — | Worker 重启后识别并停止本安装遗留原生进程，不误杀其他进程 | 自测通过 | 2026-12-12；`processRegistry.test.ts` 4/4（含并发保存）；typecheck/eslint 通过 |
| S2 | 账号指纹 + Hub 恢复状态/确认路由 | worker / server / shared | S1 | 账号不一致或无法校验时阻止恢复；用户可确认继续或放弃 | 自测通过 | 2026-12-12；`0042_code_recovery.sql`、recovery DTO/路由/事件、Codex 账号哈希；`codeRecovery.test.ts` 3/3、Codex 指纹测试通过；全量 150 文件 / 669 用例；typecheck/eslint 通过 |
| S3 | 90 秒 resume + 摘要接力 + 不重放 | worker / server | S2 | 恢复成功继续原会话；超时/失败明确提示，不自动新建、不重放工具 | 自测通过 | 2026-12-12；Worker 恢复超时与迟到会话回收、成功只 resume 不发轮次、账号阻断；失败摘要与工具未知提示；`nativeRecovery.test.ts` 3/3、`codeRecovery.test.ts` 5/5；全量 151 文件 / 674 用例；typecheck/eslint 通过 |
| S4 | Web 恢复横幅/确认/放弃/重试 | web | S2、S3 | 四种恢复状态可见，可确认继续、重试或放弃新建 | 自测通过 | 2026-12-12；`CodeRecoveryBanner` 五态展示、二次确认、4 秒自动收起；App 拉取/WS 更新/确认/重试/放弃接线；`codeRecoveryBanner.test.tsx` 4/4；web 61 文件 / 327 用例；typecheck/eslint 通过 |
| S5 | 全量回归 + 交付说明 + 人工验收 | 全仓 | S1–S4 | 全量通过；04 与 M 节验收清单同步 | 待人工测试 | 2026-12-12；`04-NBot-原生进程恢复-交付说明.md`、`待人工测试清单.md` M 节；全量 152 文件 / 679 用例；typecheck/lint/build 通过 |

### 断点记录

| 字段 | 当前 |
| --- | --- |
| 最近停机模块与切片 | S1–S5 已完成；全量 152 文件 / 679 用例，进入人工验收 |
| 当前验收状态 | `待人工测试`（S5）；人工点检通过后再标 `已验收` |
| 审查状态 | `未触发`（建议下一步运行 `wf-review`） |
| 下一轮入口 | `S5 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 覆盖矩阵

| 条目 | 切片 |
| --- | --- |
| R-01 启动先对账 | S1 |
| R-02 仅同安装+PID+启动时间匹配才杀 | S1 |
| R-03 进程树停止与失败阻止 | S1 |
| R-04 账号指纹不一致/unknown 阻止 | S2 |
| R-05 90 秒 resume 超时 | S3 |
| R-06 恢复状态落库 | S2、S3 |
| R-07 工具不重放/摘要 | S3 |
| R-08 Hub 重启不杀 Worker | S3 |
| R-09 指纹只存哈希 | S2 |
| R-10 幂等 | S2、S3 |
| R-11 用户选择重试/新建 | S3、S4 |

---

## 4. 切片明细

### S1 进程注册表 + 启动对账

1. **交付结果**：Worker 重启后识别本安装遗留原生进程并安全停止；不存在/PID 复用不误杀。
2. **范围**：`packages/worker/src/runtime/processRegistry.ts`、`client.ts` start/close 注册与清理、Worker 测试。
3. **验收**：
   - 原子写 `%NBOT_HOME%/processes.json`；注册/删除/读取。
   - `installId` 不同、PID 不存在、启动时间不匹配 → 不杀，只清理记录。
   - 同安装 + 匹配 → 进程树停止；失败记录并阻止后续恢复。
   - 注册表损坏 → 备份并视为空表，不杀进程。
   - 测试 `processRegistry.test.ts`。

### S2 账号指纹 + Hub 恢复状态/确认

1. **交付结果**：账号不一致/无法校验时阻止恢复；用户可确认继续或放弃。
2. **范围**：`0042_code_recovery.sql`、shared recovery DTO、`AgentRuntime.getAccountFingerprint?`、Worker `code.recovery.resume`、Hub 路由/事件、`CodeRecoveryStatusDto`。
3. **验收**：
   - 指纹只存哈希；不一致/unknown 返回 blocked。
   - `GET /recovery`、`POST /confirm`、`POST /retry`、`POST /abandon` 幂等、owner-only。
   - `code.recovery.updated` 广播。
   - 测试 `codeRecovery.test.ts`（服务/路由层）。

### S3 90 秒 resume + 摘要接力 + 不重放

1. **交付结果**：恢复成功继续原会话；超时/失败明确提示，不自动新建、不重放工具。
2. **范围**：`sessionManager.ensure` 恢复超时、Hub Worker 上线恢复编排、最近消息摘要、工具未知提示。
3. **验收**：
   - resume 成功 `recovered`、会话 idle、写系统消息。
   - 90 秒超时 `recovery_failed`；不自动新建。
   - 不调用任何上一轮工具；`clientMsgId` 幂等。
   - 摘要包含最近上下文与未知工具提示。
   - 测试 `nativeRecovery.test.ts`。

### S4 Web 恢复横幅

1. **交付结果**：四种恢复状态可见，可确认继续、重试或放弃新建。
2. **范围**：`CodeRecoveryBanner.tsx`、`CodeThread`、`CodeWorkspaceList`、`App.tsx`、`lib/api.ts`。
3. **验收**：
   - recovering/blocked/failed/recovered 文案与按钮。
   - blocked 二次确认；failed 重试/放弃；recovered 短暂提示。
   - 390px/深色模式不溢出。
   - 测试 `codeRecoveryBanner.test.tsx`。

### S5 收尾

1. **交付结果**：全量通过；04 交付说明与 M 节验收清单；总账/清单同步。
2. **范围**：全仓 + `04-NBot-原生进程恢复-交付说明.md`、`待人工测试清单.md` M 节。
3. **验收**：
   - `npm run typecheck && npm run lint`、`npm run build`、`npm test` 全绿。
   - 文档无占位符、无明文凭据。
   - 人工门禁：Worker 崩溃/重启、旧进程停止、账号不一致、90 秒超时、工具不重放、Hub 重启不杀 Worker。

---

## 5. 执行中变更与受阻登记

| 日期 | 切片 | 描述 | 覆盖条款 | 状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S5 | 新建 01/02/03；用户拍板停旧进程再 resume、账号不一致阻止并要求确认 | 不覆盖；新增 | `仅记录(不改契约)` |
| 2026-12-12 | S1 | 已新增 `ProcessRegistry`：`%NBOT_HOME%/processes.json` 原子写、installId/PID/启动时间匹配、安全停止进程树、损坏备份；Worker start 先对账、runNativeTurn 注册、idle/stop 清理；`processRegistry.test.ts` 4/4；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | 已新增 `0042_code_recovery.sql`、`CodeRecoveryDto`、`GET /recovery` 与 confirm/retry/abandon 路由、Worker `code.recovery.resume`、Codex `account/read` 账号哈希、`code.session_account` 落库、Worker 上线恢复对账；`codeRecovery.test.ts` 3/3、Codex 指纹测试通过、`processRegistry.test.ts` 4/4；全量 150 文件 / 669 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S1 修复 | 全量回归发现并行测试共享 `~/.nbot/processes.json` 导致原子写 rename 失败；已改为测试隔离 NBOT_HOME、同实例保存串行化、唯一临时文件、停止时只移除本 Worker 会话；补并发保存单测 | 不覆盖；修复 S1 实现缺陷 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | 已新增 Worker 恢复超时（默认 90 秒，可注入测试值）、超时后迟到会话回收、恢复成功只 resume 不发轮次；Hub 失败摘要与“工具结果未知、不自动重放”提示、失败提示去重、Worker 上线批量恢复；`nativeRecovery.test.ts` 3/3、`codeRecovery.test.ts` 5/5；全量 151 文件 / 674 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已新增 `CodeRecoveryBanner`：recovering/blocked/failed/recovered/reset_required 展示、账号/放弃二次确认、4 秒自动收起；App 切换会话拉取恢复状态、订阅 `code.recovery.updated`、确认/重试/放弃接线并刷新消息；`codeRecoveryBanner.test.tsx` 4/4；web 61 文件 / 327 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已新增 04 交付说明与 M 节验收清单；补恢复未完成发送/队列门禁（直接发送 409、队列不派发）；全量 152 文件 / 679 用例；typecheck/lint/build 通过；真实崩溃/账号/超时/迁移待人工验收 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
