# NBot 已接入项目的清单式工作流升级 实现切片计划

> **工作区根**：`.`
> **上游事实源**：
> - 需求：`.docs/NBot/01-NBot-需求说明.md` → §3.16、D-63～D-69、Q-16～Q-17、黄金样例 23～26
> - 方案：`.docs/NBot/02-NBot-工作流项目升级-方案设计.md` → 第 1～7 章
> - 原型：`.docs/NBot/原型/2026-12-11-工作流项目升级-原型.html`
>
> **执行模式**：`auto`｜**Git 策略**：`slice-auto`（每片自测通过后本地 commit，严禁 push）

---

## 1. 环境与禁区

| 仓库/目录 | 分支 | 验证命令 | 差异 |
| --- | --- | --- | --- |
| `.` | `feat/code-workspace-redesign` | `npm run typecheck && npm run lint && npm test`；构建用 `TMP/TEMP=tmp/esbuild` | 无基线漂移 |

- **保护禁区**：不删除项目文件、不自动 commit/merge、不动 `.git`；不覆盖用户修改或无清单文件；仅主人可升级；项目目录不写清单元数据。
- **项目特有红线**：零污染、路径守卫、凭据脱敏、关键落库集成测试。

---

## 2. 切片总览与 6 态账本

| 编号 | 模块 | 切片 | 仓库/端 | 前置 | 做完能看到/点到什么 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | M1 升级判定 | Worker 分类/预览/执行 + 清单 + RPC | shared + Worker | — | 单元测试覆盖新增/更新/已是新版/已修改/无清单/上游移除/失败/幂等/版本不一致/路径穿越；预览不写盘 | 自测通过 | 2026-12-11：`npx vitest run packages/worker/tests/workflowUpgrade.test.ts` → 7 用例通过；shared/worker typecheck 与全仓 lint 通过 |
| S2 | M1 清单与接口 | Hub 表/迁移 + 预览/执行 API | Server | S1 | preview 不写库；apply 写清单；版本冲突/并发 409；旧接口兼容 | 自测通过 | 2026-12-11：`npx vitest run apps/server/tests/codeWorkflowUpgrade.test.ts` → 7 用例通过；旧 inject/GitHub/预览回归 19 用例通过；server typecheck 与全仓 lint 通过 |
| S3 | M2 用户入口 | 工作区菜单 + 预览/结果弹窗 | Web | S2 | 先看分类再确认；无更新/无清单/版本冲突状态明确；390px 不溢出 | 自测通过 | 2026-12-11：`npx vitest run apps/web/tests/workflowUpgradeModal.test.tsx` → 7 用例通过；离线/会话/工作区回归 13 用例通过；web typecheck 与全仓 lint 通过 |
| S4 | M3 收口 | 集成回归 + 真机/文档 | 全仓/文档 | S1–S3 | 全量测试通过；真实项目手改不被覆盖、未改能升级；清单落库；提测文档 | 自测通过（待人工验收） | 2026-12-11：`npm test` 96 文件 / 478 用例通过；typecheck/lint/build 通过；真实目录脚本验证手改保护、未改升级、移除保留、幂等；提测快照与人工清单已落盘 |

### 2.2 断点续跑

| 字段 | 当前记录 |
| --- | --- |
| 最近停机模块与切片 | `M3 / S4`（开发与自动化自测完成，等待人工验收） |
| 当前验收状态 | `自测通过（待人工验收）` |
| 当前关联审查报告状态 | `未触发` |
| 本轮改动摘要与人工前置项 | S1～S4 全部完成；人工项 G1～G8 已写入 `待人工测试清单.md`；生产迁移 0022 需在独立测试库验证 |
| 下一轮续跑入口 | `人工验收（G1～G8）或 /wf-review` |
| 更新日期 | 2026-12-11 |

---

## 3. 覆盖矩阵

| 来源 | 条目 | 切片 |
| --- | --- | --- |
| 需求 §3.16-1～11 | 入口/清单/分类/预览/版本守卫/失败/幂等/老项目/安全 | S1、S2、S3 |
| D-63～D-69 | 清单存 Hub、预览、老项目、移除文件、版本守卫、失败、哈希口径 | S1、S2、S3 |
| Q-16/Q-17 | 老项目不接管、预览不做全文 diff | S1、S2、S3 |
| 黄金样例 23 | 只覆盖 NBot 写入且未改文件 | S1、S2、S3、S4 |
| 黄金样例 24 | 老项目无清单只补新增 | S1、S2、S3、S4 |
| 黄金样例 25 | 预览后版本变化 409 | S1、S2、S4 |
| 黄金样例 26 | 上游移除保留、单文件失败如实报告 | S1、S2、S4 |
| 数据 | `code_workflow_injections` | S2 |
| 接口 | preview/apply RPC 与 HTTP | S1、S2 |
| 页面 | 工作区菜单、预览/结果弹窗 | S3 |

---

## 4. 切片明细

### S1 M1：Worker 分类/预览/执行 + 清单 + RPC

1. **交付**：Worker 能按清单分类 7 类文件，预览不写盘，执行只写新增/更新并返回新清单。
2. **范围**：`packages/shared` + `packages/worker`｜新数据结构：DTO；无 DB 表。
3. **必读**：01 §3.16；02 6.2 分类算法、6.3；代码参考 `workflowEngine.ts`、`client.ts`、`pathGuard.ts`。
4. **契约**：
   - `WorkflowUpgradeReport` / `WorkflowUpgradeFileReport` / `WorkflowUpgradeApplyReqSchema` 按 02 6.2。
   - `previewWorkflowUpgrade(params)` / `applyWorkflowUpgrade(params)`：`targetDir`、`sourceDir`、`bundleVersion`、`previousManifest`、`pathGuard`、`expectedBundleVersion?`。
   - Worker RPC `workflow.upgrade_preview` / `workflow.upgrade`。
5. **禁区**：不删文件、不写项目元数据、不覆盖 modified/unmanaged/removed；不改现有 `injectWorkflowSafely` 旧行为。
6. **验收**：
   - 无清单：已有文件 unmanaged，新增 add；apply 只复制新增。
   - 有清单：未改 update；已等于新版 latest；用户改 modified；上游移除 removed；目录占位 failed。
   - dryRun 零写入；apply 清单正确；重复 apply 幂等；版本不一致抛错。
   - 路径穿越/未授权目录拒绝。
7. **命令**：`npx vitest run packages/worker/tests/workflowUpgrade.test.ts`；worker/shared typecheck；lint。

### S2 M1：Hub 表/迁移 + 预览/执行 API

1. **交付**：项目清单落库；预览 API 不写库；执行 API 写清单并返回报告；版本冲突/并发 409。
2. **范围**：`apps/server`；新表 `code_workflow_injections`（迁移 0022）。
3. **必读**：02 6.1、6.2 HTTP、6.3；代码参考 `codeWorkflows.ts`、`family.ts`、`workerHub.ts`。
4. **契约**：
   - `POST /code/projects/:id/workflow-upgrade/preview` → report；不写库。
   - `POST /code/projects/:id/workflow-upgrade` `{confirmed:true, expectedBundleVersion}` → report；upsert 清单。
   - 项目级 `Set<projectId>` 单飞；先 `workflow.state` 校验版本；Worker 错误前缀 `WORKFLOW_UPGRADE_VERSION_CHANGED|` 映射 409。
   - 旧 `/inject-workflow` 保留。
5. **禁区**：不改旧接口语义；不写项目清单文件；不删除/覆盖失败项。
6. **验收**：
   - owner 200，family 403，worker offline 409；preview 不写 `code_workflow_injections`；apply 写版本/manifest/时间；版本冲突 409；同项目并发 409；旧接口回归。
7. **命令**：`npx vitest run apps/server/tests/codeWorkflowUpgrade.test.ts`；server typecheck；lint。

### S3 M2：Web 工作区菜单 + 预览/结果弹窗

1. **交付**：工作区菜单「升级已接入工作流」打开预览弹窗；分类/数量/原因；确认执行；结果与冲突状态。
2. **范围**：`apps/web`；新增 `WorkflowUpgradeModal.tsx`，改 `CodeWorkspaceList.tsx` / `App.tsx` / `api.ts`。
3. **必读**：02 第 3 章、6.2、6.3；原型。
4. **契约**：
   - API `previewCodeWorkflowUpgrade(projectId)` / `applyCodeWorkflowUpgrade(projectId, expectedBundleVersion)`。
   - Modal 状态：loading / preview / applying / result / error；无清单 warning；版本冲突“重新预览”；无 add/update 时确认禁用。
   - 390px 底部弹层、滚动、按钮固定。
5. **禁区**：不改其他工作区菜单；不把旧 `injectProjectWorkflow` 删除；不展示未分类假数据。
6. **验收**：
   - 有更新：chips 与分组正确；确认后显示结果；修改文件不显示为将更新。
   - 无更新：确认禁用；无清单：橙色提示且只新增；版本冲突：红色提示 + 重新预览。
   - 390px 不溢出；家人不渲染工作区。
7. **命令**：`npx vitest run apps/web/tests/workflowUpgradeModal.test.tsx`；web typecheck；lint。

### S4 M3：集成回归 + 真机/文档

1. **交付**：全量测试/构建通过；真实项目升级证据；提测文档与清单回写。
2. **范围**：全仓 + `.docs`。
3. **验收**：
   - `npm test` 全绿；typecheck/lint/build 通过。
   - 测试项目：手改 `AGENTS.md` 后升级，手改文件不被覆盖；未改文件升级；无清单项目只新增；重复升级幂等；上游移除保留。
   - 生产库迁移 `0022` 四列/表存在；项目目录无 NBot 清单文件。
4. **命令**：全量 `npm test`、`npm run typecheck`、`npm run lint`、`npm run build`；真机人工。
5. **收尾**：回写 2.1/2.2、提测文档、清单 P2 状态。

---

## 5. 执行变更与受阻

| 日期 | 受影响切片 | 变更/受阻 | 覆盖条款与回写 | 状态 |
| --- | --- | --- | --- | --- |
| — | — | — | — | — |
