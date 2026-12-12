# NBot 会话级 Git Worktree 隔离（B2-3）方案设计

> 对应需求：`.docs/NBot/01-NBot-GitWorktree隔离-需求说明.md`
> 对应切片计划：`.docs/NBot/03-NBot-GitWorktree隔离-实现切片计划.md`
> 日期：2026-12-12｜执行模式：`auto`

---

## 1. 现状

- Code 会话统一使用 `authorized_projects.abs_path` 作为 cwd；同一项目多会话共享目录。
- Worker 有 `PathGuard` 目录白名单与 `projects.sync_dirs`，但没有 Git worktree 能力。
- Hub 已有 Worker RPC（`callWorkerRpc`）与 Code 路由；可新增 `worktree.*` RPC。
- `code_sessions` 有项目、权限、运行态字段；没有 worktree 字段。

## 2. 总体方案

```
新建会话（勾选隔离）
  → Hub 生成 sessionId，写 worktree_creating
  → Worker worktree.create（临时目录 → 原子落位、分支、基线 ref）
  → 成功：写 worktree_path/branch/base/status=ready，PathGuard 加入目录
  → 失败：status=failed，回退主目录，系统提示

会话运行
  → code.run_turn 的 cwd = worktree_path ?? project_abs_path
  → 审批规则仍按原项目逻辑工作区

合并
  → Hub POST /sessions/:id/worktree/merge（owner）
  → Worker worktree.merge：
      主项目干净、在基线分支、无进行中操作
      git merge --no-ff <branch>
      冲突 → git merge --abort，返回 conflict + 文件列表
      成功 → 返回 merged + merge commit
  → Hub 写 status=merged
  → Worker worktree.remove（自动清理，复查风险）
      成功 → status=removed
      失败/风险 → status=cleanup_failed + 原因，保留
```

## 3. 数据模型

迁移 `0041_code_worktrees.sql`：

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS worktree_path TEXT,
  ADD COLUMN IF NOT EXISTS worktree_branch VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_base_ref VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_base_branch VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_status VARCHAR(24) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS worktree_error TEXT,
  ADD COLUMN IF NOT EXISTS worktree_last_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_code_sessions_worktree
  ON code_sessions(worktree_status)
  WHERE worktree_status <> 'none';
```

状态：`none` / `creating` / `ready` / `dirty` / `unpushed` / `merged` / `conflict` / `cleanup_failed` / `removed` / `failed`。

`CodeSessionDto` 增加 worktree 摘要；新增 `CodeWorktreeStatusDto`：
```ts
{
  sessionId, status, path, branch, baseRef, baseBranch,
  dirtyFiles, unpushedCommits, merged, referencedBy, lockedBy,
  conflictFiles, mergeCommit, error, checkedAt
}
```

## 4. Worker `WorktreeManager`

位置：`packages/worker/src/runtime/worktreeManager.ts`

```ts
export class WorktreeManager {
  constructor(options: { nbotHome: string; pathGuard: PathGuard; runGit?: GitRunner });
  async create(input: { repoPath: string; sessionId: string; baseRef?: string }): Promise<WorktreeInfo>;
  async status(input: { repoPath: string; worktreePath: string; branch: string; baseBranch: string }): Promise<WorktreeStatus>;
  async merge(input: { repoPath: string; branch: string; baseBranch: string; message: string }): Promise<MergeResult>;
  async remove(input: { repoPath: string; worktreePath: string; branch: string; force?: false }): Promise<RemoveResult>;
}
```

### 4.1 创建

1. 校验 `repoPath` 是 Git 仓库（`git rev-parse --show-toplevel`）。
2. 校验 sessionId 未创建过；分支不存在；路径不存在。
3. 在 `%NBOT_HOME%/worktrees/<repoHash>/<sessionId>` 临时目录创建（先 `.tmp-<sessionId>` 再 rename 原子落位）。
4. `git worktree add -b nbot/<short> <path> <baseRef>`；`baseRef` 默认当前 `HEAD`，`baseBranch` 记录当前分支。
5. 失败：`git worktree remove --force`（仅刚创建的临时路径）、删分支、删临时目录；返回错误。
6. 成功：`pathGuard.add(worktreePath)`；返回路径/分支/基线。

### 4.2 状态检查

- `git status --porcelain` → dirtyFiles。
- `git rev-list --count <baseRef>..<branch>` → unpushedCommits（相对基线）。
- `git merge-base --is-ancestor <branch> <baseBranch>` → merged。
- 其他会话引用：Hub 查询 `code_sessions.worktree_path` 相同且未删除。
- 被占用：Windows 下尝试打开/重命名临时文件？方案：`git worktree list --porcelain` 仍存在 + 有未终态会话引用即视为占用；不做 OS 级文件锁探测，避免误判。
- 返回 `status` 建议值：`dirty` > `unpushed` > `merged` > `ready`。

### 4.3 合并

1. 在 `repoPath` 执行：
   - `git status --porcelain` 必须为空（允许 ignored）。
   - `git rev-parse --abbrev-ref HEAD` 必须等于 `baseBranch`。
   - 无 `.git/MERGE_HEAD` / `rebase-merge` / `rebase-apply` / `CHERRY_PICK_HEAD`。
2. `git merge --no-ff <branch> -m "NBot: merge <title> (<branch>)"`。
3. 成功：返回 `merged`、`mergeCommit`。
4. 冲突：`git merge --abort`；返回 `conflict`、`conflictFiles`（`git diff --name-only --diff-filter=U`）。
5. 其他失败：`git merge --abort`（若进行中）；返回 `failed` + 脱敏错误。

### 4.4 删除

1. 再次检查 dirty/unpushed/merged/referenced/locked；任一风险 → `kept` + 原因。
2. `git worktree remove <path>`（不加 `--force`）；失败则保留。
3. `git branch -d <branch>`（已合并才允许；`-D` 禁止）。
4. 成功返回 `removed`；失败返回 `cleanup_failed`。

### 4.5 Git 执行

- 用 `execFile('git', args, { cwd, timeout: 30_000, windowsHide: true, maxBuffer: 2MB })`，不经过 shell，避免注入。
- 所有 stderr 脱敏（去掉绝对路径中的用户名？至少不写日志明文 token；路径可保留给 UI）。
- 支持空格/中文路径；长路径失败要返回明确错误。

## 5. Hub 集成

### 5.1 会话创建

- `CodeSessionCreateReqSchema` 增加 `worktree?: boolean`（默认 false）。
- Hub 创建会话时：
  - 先写 `worktree_status='creating'`。
  - 调 Worker RPC `worktree.create`（超时 30 秒）。
  - 成功：更新字段、`worktree_status='ready'`。
  - 失败：更新 `worktree_status='failed'`、`worktree_error`，会话仍创建，cwd 回退主目录；写系统消息。
- 若 Worker 离线：不创建 worktree，回退主目录并提示。

### 5.2 执行 cwd

- `codeTurnContext.loadCodeTurnSession` 查询增加 `s.worktree_path`，`project_abs_path` 改为：
  ```sql
  COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path
  ```
- 权限/审批仍用 `project_id` 与 `p.worker_node_id`。
- `projects.sync_dirs` 同步时把 `worktree_path` 一并传给 Worker；Worker `PathGuard` 加入。

### 5.3 路由

- `GET /api/v1/code/sessions/:id/worktree` → 状态；在线时调 Worker `worktree.status` 刷新，离线返回 DB 缓存。
- `POST /api/v1/code/sessions/:id/worktree/merge`（owner，二次确认 body `{ confirm: true }`）→ Worker `worktree.merge`；成功写 `merged`，然后自动调 `worktree.remove`；失败/冲突写状态并返回。
- `POST /api/v1/code/sessions/:id/worktree/cleanup`（owner）→ Worker `worktree.remove`；风险时返回 kept + reasons。
- `POST /api/v1/code/sessions/:id/worktree/keep` → 标记保留，不再自动清理。
- 所有路由仅主人；会话必须属于当前安装。

### 5.4 Worker RPC

- `worktree.create`、`worktree.status`、`worktree.merge`、`worktree.remove`。
- WorkerHub 已有 `callWorkerRpc` 超时机制；合并超时 60 秒。
- 返回结构统一 `{ ok, ... }` 或 `{ ok:false, error }`；Hub 用 AppError 转人话。

## 6. Web

- 新建会话弹层：复选框「在隔离 worktree 运行（可合并回主分支）」；默认不勾。
- 会话头部/侧栏：`隔离工作树` 徽标；worktree 面板：
  - 路径、分支、基线分支、状态、最近检查时间。
  - 「合并回主分支」按钮（二次确认，说明目标分支）。
  - 冲突时列出文件，按钮变「保留 worktree，处理冲突」。
  - 「保留」「删除」按钮；风险时禁删并显示原因。
- 合并成功后 worktree 面板显示「已合并并清理」；主项目消息流出现系统提示。
- 390px：面板可折叠，按钮不溢出。

## 7. 安全与风险

| 风险 | 缓解 |
| --- | --- |
| 合并误伤主项目 | 主项目必须干净、在基线分支、无进行中操作；二次确认；冲突立即 abort |
| 自动清理误删 | 清理前复查 dirty/unpushed/merged/referenced/locked；任一风险保留 |
| Windows 路径/占用 | `execFile` 不经过 shell；路径规范化；失败保留并提示 |
| 仓库不是 Git | 创建前 `git rev-parse`；失败回退主目录 |
| 分支已存在 | 用 sessionId 短哈希生成；冲突时失败并提示 |
| 合并提交作者 | 固定 `NBot` 信息；保留 sessionId/分支可追溯 |
| PathGuard 未授权 | 创建成功即加入白名单；Worker 重启从 DB 同步 |

## 8. 测试策略

- `packages/worker/tests/worktreeManager.test.ts`：
  - 临时 Git 仓库创建/状态/合并/删除；
  - 未提交/未推送/冲突/主项目不干净/分支已存在；
  - 空格/中文路径。
- `apps/server/tests/codeWorktree.test.ts`：
  - 创建会话勾选 worktree（fake Worker RPC）；
  - 失败回退主目录；
  - merge/cleanup 路由权限与状态；
  - 主列表/会话 DTO 带 worktree 摘要。
- `apps/web/tests/codeWorktreePanel.test.tsx`：
  - 勾选隔离、徽标、面板、合并确认、冲突列表、风险禁删。
- 全量回归 + typecheck + lint + build。

## 9. 原型

不新增独立页面；复用新建会话弹层与会话头部/侧栏卡片。若需要视觉稿，按 `wf-design` 补 HTML 到 `.docs/NBot/原型/`，严禁拷入 `apps/`。
