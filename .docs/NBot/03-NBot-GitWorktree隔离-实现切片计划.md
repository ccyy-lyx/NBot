# NBot 会话级 Git Worktree 隔离（B2-3）实现切片计划

> **工作区根**：`D:\works\workspace\myProject\NBot`
> **上游事实源**：
> - 需求：`.docs/NBot/01-NBot-GitWorktree隔离-需求说明.md`
> - 方案：`.docs/NBot/02-NBot-GitWorktree隔离-方案设计.md`
>
> **执行模式**：`auto`｜**Git 策略**：`slice-auto`（每片自测通过后本地提交，不 push）

---

## 1. 执行禁区

- 不改现有审批门禁、权限分级、消息终态、B2-1 子智能体语义。
- 合并回主分支必须二次确认；冲突立即 abort；禁止自动解决冲突。
- 清理默认保守：任一风险保留；禁止 `git worktree remove --force` 清理用户 worktree。
- 禁止把 worktree 建在目标仓库内；统一放 `%NBOT_HOME%/worktrees/`。
- 严禁明文 token/私钥入库；Git 错误日志需脱敏。

---

## 2. 切片总览与进度账本

> 6 态：`待开工` / `进行中` / `自测通过` / `待人工测试` / `已验收` / `受阻`。

| 编号 | 切片标题 | 端 | 前置 | 人话效果 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | worktree 数据模型 + 新建会话勾选 + cwd/PathGuard | shared / server / worker | — | 新建会话可勾选隔离；勾选后会话用独立目录执行；失败回退主目录 | 自测通过 | 2026-12-12；`codeWorktreeSchema.test.ts` 2/2、`worktreeManager.test.ts` 2/2；typecheck/eslint 通过 |
| S2 | Worker `WorktreeManager` 创建/状态/安全删除 | worker | S1 | 能为会话建独立 worktree 与分支；能看脏/未推送/已合并；风险时保留 | 自测通过 | 2026-12-12；`worktreeManager.test.ts` 3/3、`codeWorktreeSchema.test.ts` 3/3；typecheck/eslint 通过 |
| S3 | 合并回主分支 + 冲突中止 + 自动清理 | worker / server | S2 | 主项目干净时可一键合并；冲突保留 worktree；成功后自动清理 | 自测通过 | 2026-12-12；`worktreeManager.test.ts` 4/4、`codeWorktreeSchema.test.ts` 3/3；typecheck/eslint 通过 |
| S4 | Web worktree 徽标/面板/合并/删除 | web | S1、S3 | 会话显示隔离工作树；可看状态、合并、保留、删除；冲突有列表 | 自测通过 | 2026-12-12；`codeWorktreePanel.test.tsx` 4/4；web 60 文件 / 323 用例；typecheck/eslint 通过 |
| S5 | 全量回归 + 交付说明 + 人工验收 | 全仓 | S1–S4 | 全量通过；04 与待测清单同步；人工验收项列清 | 待人工测试 | 2026-12-12；`04-NBot-GitWorktree隔离-交付说明.md`、`待人工测试清单.md` L 节；全量 148 文件 / 661 用例；typecheck/lint/build 通过 |

### 断点记录

| 字段 | 当前 |
| --- | --- |
| 最近停机模块与切片 | S1–S5 已完成；全量 148 文件 / 661 用例，进入人工验收 |
| 当前验收状态 | `待人工测试`（S5）；人工点检通过后再标 `已验收` |
| 审查状态 | `未触发`（建议下一步运行 `wf-review`） |
| 下一轮入口 | `S5 人工验收` / `wf-review` |
| 更新日期 | 2026-12-12 |

---

## 3. 覆盖矩阵

| 条目 | 切片 |
| --- | --- |
| R-01 默认主目录、显式勾选 | S1、S4 |
| R-02 worktree 位置/分支/基线 | S1、S2 |
| R-03 执行 cwd / 审批逻辑工作区 | S1 |
| R-04 合并前置检查 | S3 |
| R-05 merge --no-ff + 冲突 abort | S3 |
| R-06 合并成功自动清理 | S3 |
| R-07 删除保护 | S2、S3 |
| R-08 创建失败回退 | S1、S4 |
| R-09 Windows 路径 | S1、S2 |
| R-10 状态持久化 | S1、S4 |
| R-11 二次确认 | S3、S4 |
| R-12 子会话继承 | 后续 B2-6 |

---

## 4. 切片明细

### S1 数据模型 + 新建会话勾选 + cwd/PathGuard

1. **交付结果**：新建会话可勾选「隔离 worktree」；勾选后执行目录用 worktree；创建失败回退主目录并提示。
2. **范围**：`0041_code_worktrees.sql`、`packages/shared/src/code.ts`、`apps/server/src/db/schema/code.ts`、`apps/server/src/routes/code.ts`、`apps/server/src/services/codeTurnContext.ts`、`packages/worker/src/client.ts`（PathGuard 同步）、`CodeSessionCreateReq`。
3. **验收**：
   - 迁移可执行；历史会话 `worktree_status='none'`。
   - `worktree=true` 时会话创建后带 worktree 字段；失败回退主目录。
   - `code.run_turn` 的 cwd 优先 worktree 路径。
   - Worker `projects.sync_dirs` 包含 worktree 路径。
   - 测试 `codeWorktreeSchema.test.ts` + typecheck/eslint。

### S2 Worker `WorktreeManager` 创建/状态/安全删除

1. **交付结果**：Worker 能为会话建独立 worktree 与分支；能看脏/未推送/已合并；风险时保留。
2. **范围**：`packages/worker/src/runtime/worktreeManager.ts`、`client.ts` RPC `worktree.create/status/remove`、Worker 测试。
3. **验收**：
   - 临时 Git 仓库创建成功；分支/路径/基线正确。
   - 未提交、未推送、分支已存在、非 Git、路径占用均有明确结果。
   - 删除前检查 dirty/unpushed/merged/referenced；风险保留。
   - 空格/中文路径。
   - 测试 `worktreeManager.test.ts`。

### S3 合并回主分支 + 冲突中止 + 自动清理

1. **交付结果**：主项目干净时可一键合并；冲突保留 worktree 并列出文件；成功后自动清理。
2. **范围**：`worktreeManager.merge`、Hub 路由 `GET /worktree`、`POST /worktree/merge`、`POST /worktree/cleanup`、`POST /worktree/keep`、Worker RPC。
3. **验收**：
   - 主项目 dirty / 不在基线分支 / 有进行中操作 → 拒绝。
   - 合并成功生成 merge commit；自动清理成功/失败状态正确。
   - 冲突 `merge --abort`，主项目干净，worktree 保留，冲突文件列表。
   - 路由仅 owner；二次确认；错误转人话。
   - 测试 `codeWorktree.test.ts`。

### S4 Web worktree 徽标/面板/合并/删除

1. **交付结果**：会话显示「隔离工作树」；面板可看路径/分支/状态；可合并/保留/删除；冲突有列表。
2. **范围**：`CodeWorkspaceList`、`CodeThread`、新建会话弹层、`CodeWorktreePanel.tsx`、`App.tsx`、`lib/api.ts`。
3. **验收**：
   - 新建会话可勾选；默认不勾。
   - 徽标/面板/合并确认/冲突列表/风险禁删。
   - 390px 不溢出。
   - 测试 `codeWorktreePanel.test.tsx`。

### S5 收尾

1. **交付结果**：全量通过；04 交付说明与待测清单 L 节；人工验收项列清。
2. **范围**：全仓 + `.docs/NBot/04-NBot-GitWorktree隔离-交付说明.md`、`待人工测试清单.md` L 节、总账/清单。
3. **验收**：
   - `npm run typecheck && npm run lint`、`npm run build`、`npm test` 全绿。
   - 文档核对无占位符、无明文密钥。
   - 人工门禁：两个隔离会话改同一文件、合并成功自动清理、冲突保留、主项目 dirty 拒绝、创建失败回退、Windows 路径。

---

## 5. 执行中变更与受阻登记

| 日期 | 切片 | 描述 | 覆盖条款 | 状态 |
| --- | --- | --- | --- | --- |
| 2026-12-12 | S1–S5 | 新建 01/02/03；用户拍板包含合并回主分支、合并成功后自动清理 | 不覆盖；新增 | `仅记录(不改契约)` |
| 2026-12-12 | S1 | 已新增 `0041` worktree 字段、`CodeSessionCreateReq.worktree`、Worker `worktree.create`、cwd 优先 worktree、PathGuard/`projects.sync_dirs` 同步、创建失败回退；`codeWorktreeSchema.test.ts` 2/2、`worktreeManager.test.ts` 2/2；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S2 | 已新增 `worktree.status` / `worktree.remove` RPC、脏/未推送/已合并判定、风险保留、Hub `GET /worktree` 与 `POST /worktree/cleanup`；`worktreeManager.test.ts` 3/3、`codeWorktreeSchema.test.ts` 3/3；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S3 | 已新增 `mergeWorktree`：主项目干净/基线分支/无进行中操作检查、`merge --no-ff`、冲突 abort、合并后自动清理；Hub `POST /worktree/merge` 二次确认；`worktreeManager.test.ts` 4/4、`codeWorktreeSchema.test.ts` 3/3；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S4 | 已新增新建会话「隔离 worktree」勾选、`CodeWorktreePanel`、状态/路径/分支/脏/冲突展示、合并/清理确认、App 状态刷新；`codeWorktreePanel.test.tsx` 4/4；web 60 文件 / 323 用例；typecheck/eslint 通过 | 不覆盖；按 `01`/`02` 实现 | `仅记录(不改契约)` |
| 2026-12-12 | S5 | 已新增 `04` 交付说明、待测清单 L 节；全量 148 文件 / 661 用例；typecheck/lint/build 通过；真实 Git 仓库/冲突/Windows 路径/生产迁移待人工验收 | 不覆盖；发布门禁见 `04` 第 10 节 | `仅记录(不改契约)` |
