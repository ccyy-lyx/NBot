# NBot 会话级 Git Worktree 隔离（B2-3）交付说明

> 对应需求：`.docs/NBot/01-NBot-GitWorktree隔离-需求说明.md`
> 对应方案：`.docs/NBot/02-NBot-GitWorktree隔离-方案设计.md`
> 对应切片计划：`.docs/NBot/03-NBot-GitWorktree隔离-实现切片计划.md`
> 生成时间：2026-12-12｜执行模式：`auto`
>
> **发布门禁状态：🟡 待人工验收 + 待独立审查**。S1–S5 已自测通过，全量 148 个测试文件 / 661 个用例；真实 Git 仓库的隔离、合并、冲突、自动清理、Windows 路径与生产库迁移尚未由人完成，`wf-review` 尚未触发。完成第 3 节与第 10 节前，不得把本批标为“已验收/可发布”。

---

## 第一部分：使用与验收指南（非技术人员必读）

### 1. 这次做完了什么

- **新建会话可选隔离**：勾选「隔离 worktree」后，会话在独立目录与 `nbot/<短码>` 分支上运行，不再和主目录互相覆盖。
- **主目录运行不变**：不勾选时行为与以前完全一致。
- **worktree 面板**：会话内显示路径、分支、基线分支、状态、未提交/未合并/冲突文件。
- **合并回主分支**：主项目干净且在基线分支时，可一键 `git merge --no-ff` 合并回主分支；必须二次确认。
- **冲突保护**：任何冲突都会 `git merge --abort`，主项目恢复合并前状态，worktree 保留并列出冲突文件。
- **合并后自动清理**：合并成功后自动删除 worktree 与分支；清理前复查未提交/未推送/被引用，失败则保留并提示。
- **安全删除**：未提交、未推送、未合并、被其他会话引用时，清理会被阻止并说明原因。
- **失败回退**：非 Git、分支已存在、路径不可写等创建失败时，回退主目录运行并写系统提示。

### 2. 启动与准备

1. 在目标数据库执行迁移：
   ```bash
   npm run db:migrate
   ```
   确认 `0041_code_worktrees.sql` 已应用（只新增列/索引）。
2. 确认主力电脑 Worker 已更新，且本机 `git` 可执行。
3. 默认 worktree 根目录：`%NBOT_HOME%/worktrees/...`；未配置 `NBOT_HOME` 时使用 `~/.nbot`。
4. 目标项目必须是 Git 仓库；主项目合并时必须在基线分支且工作区干净。

### 3. 人工点检单

- [ ] **点检 1：两个隔离会话改同一文件**
  - A、B 都勾选隔离 worktree；两边都改 `src/app.ts`；
  - 预期：互不覆盖，各自在自己分支。
- [ ] **点检 2：合并成功并自动清理**
  - A 完成并提交；主项目干净、在基线分支；点「合并回主分支」并确认；
  - 预期：主项目出现合并提交；A 的 worktree 与分支自动删除。
- [ ] **点检 3：合并冲突**
  - A、B 改同一行；先合并 A，再合并 B；
  - 预期：B 合并冲突，主项目无半合并状态，B worktree 保留，冲突文件列表正确。
- [ ] **点检 4：主项目不干净**
  - 主项目有未提交改动时点合并；
  - 预期：拒绝合并并说明先处理未提交改动；worktree 保留。
- [ ] **点检 5：创建失败回退**
  - 用非 Git 目录、已存在分支或不可写路径测试；
  - 预期：会话仍创建成功，回退主目录，系统提示原因。
- [ ] **点检 6：删除保护**
  - 在 worktree 留未提交文件、未推送提交、未合并分支，或让另一会话引用同一路径；
  - 预期：清理被阻止并列出原因；修干净/合并后可删除。
- [ ] **点检 7：刷新与重启**
  - 刷新页面、重启 Hub/Worker；
  - 预期：worktree 路径/分支/状态仍在，可继续合并或清理。
- [ ] **点检 8：Windows 路径**
  - 仓库路径含空格/中文；worktree 根目录在 `%NBOT_HOME%`；
  - 预期：创建、运行、合并、清理均正常；长路径失败有明确提示。
- [ ] **点检 9：手机与深色模式**
  - 390px 与深色模式检查新建会话勾选、worktree 面板、合并/清理按钮；
  - 预期：不横向溢出，状态可辨，按钮可点。
- [ ] **点检 10：生产库迁移**
  - 在独立测试库执行 `npm run db:migrate`；
  - 预期：`0041` 只新增列/索引；历史会话 `worktree_status='none'`，主目录运行不变。
- [ ] **点检 11：独立审查**
  - 运行 `/wf-review 审查 @.docs/NBot/03-NBot-GitWorktree隔离-实现切片计划.md 当前待测模块`。

### 4. 测完后怎么回复

- **验收通过**：回复「worktree 隔离验收通过」。
- **发现问题**：说明哪一步现象不对，或贴 `git status` / 报错截图，我会在原地修复并复跑验证。
- **合并前请务必备份**：合并回主分支会改写主项目历史；虽然冲突会中止，仍建议先在测试仓库验证。

### 5. 已知边界

- 只支持单 Worker/单机；多 Worker、跨机 worktree 不在本批。
- 只支持普通 Git 仓库；子模块、LFS、超大仓库、受保护分支未专门验证。
- 不自动解决冲突；冲突必须人工处理。
- 合并目标是创建时记录的基线分支，不支持任意目标分支。
- 合并提交信息固定为 `NBot: merge <会话标题> (<分支>)`。
- 不做 PR/CI、reviewer、团队编排。
- Windows 文件占用（编辑器/杀毒）可能导致清理失败，方案默认保留并提示。

---

## 第二部分：技术交付与验证证据（供开发与审查 AI 核对）

### 6. 提交与改动范围

- 分支：`feat/code-workspace-redesign`
- 关键新增：
  - `apps/server/drizzle/0041_code_worktrees.sql`：worktree 字段与索引。
  - `packages/worker/src/runtime/worktreeManager.ts`：创建、状态、合并、清理。
  - `apps/web/src/components/CodeWorktreePanel.tsx`：worktree 面板。
- 关键修改：
  - `packages/shared/src/code.ts`：`worktree` 创建参数、会话 DTO、`CodeWorktreeStatusDto`。
  - `apps/server/src/routes/code.ts`：新建会话创建 worktree、`GET /worktree`、`POST /worktree/merge`、`POST /worktree/cleanup`、cwd 优先 worktree。
  - `apps/server/src/ws/workerHub.ts`：`projects.sync_dirs` 同步 worktree 路径。
  - `packages/worker/src/client.ts`：`worktree.create/status/merge/remove` RPC、PathGuard 同步。
  - `apps/web/src/components/CodeDraftSession.tsx`、`CodeThread.tsx`、`App.tsx`、`lib/api.ts`：勾选、面板、合并/清理、状态刷新。
- 数据库：**新增迁移 0041**；只新增列/索引，不改既有列语义。

### 7. 新鲜验证证据

- `[自动]` `npm run typecheck` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm run lint` → 退出码 0（全仓）
- `[自动]` `npm run build` → 退出码 0（shared / worker / server / web）
- `[自动]` `npm test` → **148 个测试文件 / 661 个用例全部通过**（2026-12-12）
- `[自动]` 专项：
  - `worktreeManager.test.ts` → 4/4（创建、脏/未推送保留、合并后可清理、冲突中止）
  - `codeWorktreeSchema.test.ts` → 3/3（DTO/cwd、请求参数、状态/合并/清理路由）
  - `codeWorktreePanel.test.tsx` → 4/4（就绪/冲突/脏/主目录）
- **未执行**：真实仓库双会话改同一文件、真实冲突合并、Windows 空格/中文路径、生产库 0041 迁移、390px/深色模式。

### 8. 审查结论与残留风险

- **独立审查**：`wf-review` 尚未触发；本文不宣称双轴审查通过。
- 建议审查重点：
  - `worktreeManager.ts` 的创建原子性、失败清理、合并前置检查、冲突 abort、删除保护；
  - `code.ts` 的 worktree 创建失败回退、二次确认、引用检查、状态更新；
  - `projects.sync_dirs` 是否包含所有活跃 worktree 且排除已删除；
  - `CodeWorktreePanel` 的确认文案与冲突禁用；
  - `0041` 迁移对历史会话的影响。
- 残余风险：
  - 合并回主分支会改写主项目历史；主项目脏检查只覆盖 `git status --porcelain`，未覆盖未跟踪但会被合并覆盖的文件；
  - Windows 文件占用/杀毒可能导致 `worktree remove` 失败；
  - 子模块/LFS/受保护分支/超大仓库未验证；
  - 清理只检查 `git status`、未推送提交、已合并、Hub 内引用；不检查 OS 进程占用；
  - 回滚应用版本后旧代码不读取 worktree 字段，会回到主目录运行，worktree 内未合并改动可能被搁置。

### 9. 发布顺序与回滚清单

#### 9.1 数据库

1. 备份后执行 `npm run db:migrate`，确认 `0041` 已应用。
2. 只新增列/索引；历史会话 `worktree_status='none'`，行为不变。
3. **回滚**：应用版本可回滚；列/索引建议保留。回滚前先合并或保留 worktree，避免改动搁置。

#### 9.2 云端 Hub + Web

1. Hub 与 Web 同版本整包发布。
2. **发布后验证**：新建会话勾选、worktree 面板、合并/冲突/清理。
3. **回滚**：重新部署上一版 Hub + Web；新列保留不影响旧代码。

#### 9.3 Tauri 桌面端 + Worker

1. 安装包含 worktree RPC 的新版本；确认 `git` 可用。
2. **回滚**：安装上一版安装包；旧 Worker 不识别 worktree RPC，新建隔离会话会失败并回退主目录（需先回滚 Hub 或关闭隔离入口）。

#### 9.4 安卓 APK

1. 按常规发布；确认新建会话勾选与 worktree 面板在 390px 可用。
2. **回滚**：安装上一稳定版 APK；云端数据不受影响。

### 10. 发布前人工门禁（未完成不得发布）

- [ ] 两个隔离会话改同一文件互不覆盖。
- [ ] 合并成功生成合并提交，worktree 与分支自动清理。
- [ ] 冲突时主项目无半合并状态，worktree 保留，冲突文件正确。
- [ ] 主项目不干净时拒绝合并。
- [ ] 创建失败回退主目录并提示。
- [ ] 未提交/未推送/未合并/被引用时清理被阻止。
- [ ] 刷新/重启后状态仍在。
- [ ] Windows 空格/中文路径可用。
- [ ] 390px 与深色模式点检通过。
- [ ] 独立测试库执行 `0041` 迁移。
- [ ] `wf-review` 双轴审查通过，结论写入 `.docs/NBot/审查/最新审查.md`。

### 11. 原型归档说明

- 本批复用现有新建会话弹层、会话头部与卡片样式，未新增独立 HTML 原型。
- 若后续要做 worktree 管理中心，按 `wf-design` 补效果图；严禁把 `.docs/NBot/原型/` 的 HTML 拷入 `apps/`。

### 12. 经验回流记录

- 2026-12-12 本批实施中形成的可复用经验：
  - worktree 必须建在仓库外（`%NBOT_HOME%`），否则会污染目标目录；
  - 合并前必须检查主项目干净、在基线分支、无进行中 Git 操作；
  - 冲突必须 `merge --abort`，不能把主项目留在半合并状态；
  - “已合并”应优先于“相对基线未推送”，否则合并后永远无法清理；
  - 删除前必须复查未提交、未推送、已合并、被引用；任一风险保留；
  - RPC 失败也要回传 `data`，否则冲突文件/保留原因会被错误层吞掉；
  - Web 面板必须对旧服务端/测试 mock 的部分字段做兜底，避免 `dirtyFiles` 缺失直接崩溃。
