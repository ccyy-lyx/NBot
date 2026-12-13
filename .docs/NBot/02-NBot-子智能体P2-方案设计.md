# NBot Code 子智能体 P2/P3（子会话交互 + reviewer + 可写 worktree）方案设计

> 对应需求：`.docs/NBot/01-NBot-子智能体P2-需求说明.md`
> 对应切片计划：`.docs/NBot/03-NBot-子智能体P2-实现切片计划.md`
> 日期：2026-12-12｜执行模式：`auto`

---

## 1. 现状

- P1 已有 `SubagentOrchestrator`：创建子会话、排队/派发、终态回灌、父唤醒、级联停止、重启对账。
- `code_subagent_runs` 只有 worker 语义，没有角色/审查结论。
- `delegate_task` 只有 prompt/title/permission/model/effort。
- 可写子会话共享父目录，仅靠“同父串行”降低冲突。
- 子会话可以打开，但没有父子身份提示；运行中追问会进入子会话队列，但父会话在首个子轮次终态就会结算，存在提前唤醒。
- B2-3 worktree 创建逻辑仍在 `routes/code.ts` 内，尚未复用。

## 2. 总体方案

```
delegate_task(role?, reviewOfSessionId?)
  → 子会话 + code_subagent_runs(role, review_of_session_id)
  → 可写子任务 dispatchOne 前创建 worktree（失败回退）
  → reviewer 强制 readonly，cwd 优先被审查会话
  → 子会话运行；用户可在子会话 composer 追问
  → 追问进入 code_send_queue；当前轮终态时若仍有 queued，先不结算父任务
  → 子会话队列清空后的终态：结算 run、解析 verdict、写父会话汇总
  → 父会话唤醒并总结
```

## 3. 数据模型（迁移 `0043_code_subagent_review.sql`）

```sql
ALTER TABLE code_subagent_runs
  ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'worker',
  ADD COLUMN IF NOT EXISTS verdict VARCHAR(16),
  ADD COLUMN IF NOT EXISTS review_of_session_id UUID REFERENCES code_sessions(id);
```

- `role`：`worker` / `reviewer`。
- `verdict`：`go` / `no_go` / NULL。
- `review_of_session_id`：reviewer 审查目标；同一根任务校验。

Shared DTO：

```ts
export type CodeSubagentRole = 'worker' | 'reviewer';
export type CodeSubagentVerdict = 'go' | 'no_go';
export interface CodeSubagentRunDto {
  // ...既有字段
  role: CodeSubagentRole;
  verdict: CodeSubagentVerdict | null;
  reviewOfSessionId: string | null;
}
```

缺省旧数据：`role='worker'`、`verdict=null`、`reviewOfSessionId=null`。

## 4. 可写子会话 worktree

### 4.1 抽取共享 helper

新增 `apps/server/src/services/codeWorktree.ts`：

```ts
export async function createSessionWorktree(deps: {
  db: DbContext;
  workerHub: { callWorkerRpc<T>(method, params, timeoutMs?): Promise<T> };
  sessionId: string;
  repoPath: string;
}): Promise<{ status: 'ready' | 'failed'; path?: string; error?: string }>;
```

职责：

- 置 `worktree_status='creating'`；
- 调 `worktree.create`（45 秒）；
- 成功写路径/分支/基线/`ready` + 系统消息；
- 失败写 `failed`/错误 + 回退系统消息；
- 不抛错，调用方继续主目录。

`routes/code.ts` 的新建会话 worktree 逻辑改为调用该 helper，保持现有行为。

### 4.2 子任务接入

- `dispatchOne` 在创建 run turn 前：
  - `writable && !run.worktree_prepared`（用 `code_sessions.worktree_status` 判断）→ 调 helper，`repoPath = 父会话 project_abs_path`（若父在 worktree，则从父 worktree 再建子 worktree）；
  - 成功后重新加载 child，使 `project_abs_path` 指向 worktree；
  - 失败继续主目录，汇总/通知注明“未隔离”。
- reviewer 不创建 worktree。
- run 结算不自动合并；用户在子会话 worktree 面板操作。

## 5. reviewer

### 5.1 创建

`delegate_task` 参数：

- `role?: 'worker' | 'reviewer'`，默认 worker；
- `reviewOfSessionId?: string`。

规则：

- reviewer → `childPermission='readonly'`、`writable=false`；
- 校验 reviewOfSession：必须存在且 `root_session_id` 与父会话相同；允许父会话自身；
- 标题缺省加「审查」前缀，便于识别。

### 5.2 提示词

派发时把原始 prompt 包一层：

```
你是只读审查者。只审查、不修改文件。若需要运行只读命令，保持只读。
被审查目录：<path>
审查要求：<用户 prompt>

必须输出：
VERDICT: GO 或 VERDICT: NO-GO
随后列出问题清单（没有问题时写“无阻塞问题”）。
```

reviewer cwd：`reviewOf.project_abs_path` 优先，否则父会话 cwd。

### 5.3 结论落库

`settleChild` 在 `role==='reviewer'` 时解析：

```ts
/VERDICT\s*[:：]\s*(GO|NO[\s-]?GO)/i
```

- GO → `verdict='go'`；
- NO-GO → `verdict='no_go'`；
- 缺失 → `null`。

父会话汇总行：

```
- 《审查登录页》[审查 GO]：...
- 《审查登录页》[审查 NO-GO]：...
- 《审查登录页》[审查未给出结论]：...
```

## 6. 子会话交互与父唤醒

### 6.1 子会话身份

- `CodeThread` 增加可选 `parentSessionTitle` / `onBackToParent`。
- 当 `activeSession.parentSessionId` 存在时，顶部显示：
  「子任务《标题》 · 返回父会话」。
- 返回操作直接 `onSelectSession(parentSessionId)`。

### 6.2 子任务卡片

`CodeSubagentPanel`：

- `role='reviewer'` 显示「审查」徽标；
- `verdict` 显示 GO / NO-GO；
- 增加「追问」/「继续对话」按钮，打开子会话；运行中同样可进入，发送进入子会话队列。

### 6.3 父会话延后结算

`onTurnTerminal(childSessionId)`：

1. 查该子会话 `code_send_queue` 是否还有 `status='queued'`；
2. 有 → 直接返回，不结算 run、不唤醒父会话；子会话自己的队列会继续派发；
3. 无 → 走原 `settleChild` + `maybeWakeParent`。

注意：

- 只检查 `queued`，不检查 `sending`，避免 Worker ack 延迟导致永久等待；
- reviewer/worker 一致；
- 子会话终态后再次追问（run 已非活动）不触发结算，也不重新唤醒父会话。

## 7. Web

- `CodeSubagentPanel`：角色/结论徽标、追问入口。
- `CodeThread`：子会话顶部身份条 + 返回父会话。
- `App`：将 `parentSessionTitle` 与返回回调传给 CodeThread；子会话仍复用现有 composer 与发送队列。
- 不新增页面；390px 顶部条与按钮换行不溢出。

## 8. 安全与风险

| 风险 | 缓解 |
| --- | --- |
| reviewer 越权写文件 | 强制 readonly；权限继承取最小；UI 标注 |
| reviewOf 越界 | 同根校验；不存在/越界拒绝 |
| verdict 解析误判 | 只认明确 `VERDICT: GO/NO-GO`；缺失提示 |
| worktree 创建失败 | 回退主目录 + 系统提示；不阻塞子任务 |
| 子会话追问导致父提前唤醒 | 终态时检查 queued；有则延后 |
| 子会话无限追问 | 沿用单子任务 30 分钟超时与总数上限 |
| 父会话已唤醒后重复唤醒 | awaited=false 后不再进入唤醒批次 |
| 旧数据兼容 | role 默认 worker；verdict/reviewOf 可空 |

## 9. 测试策略

- `codeSubagentSchema.test.ts` / 新 `codeSubagentReview.test.ts`：
  - 0043 列存在；DTO 默认 worker；
  - reviewer 强制 readonly、reviewOf 同根校验、越界拒绝；
  - verdict 解析 GO/NO-GO/缺失；
  - 父汇总带结论。
- `subagentOrchestrator.test.ts`：
  - 可写子任务派发时调 `worktree.create`，更新 child cwd；
  - 创建失败回退主目录并继续；
  - 子会话有 queued 追问时父不结算，队列清空后结算。
- `codeSubagentPanel.test.tsx`：
  - 审查徽标、GO/NO-GO、追问入口。
- `codeChildSession.test.tsx`（或 CodeThread 测试）：
  - 子会话身份条与返回父会话。
- 全量回归 + typecheck + lint + build。

## 10. 原型

不新增独立页面；复用现有子任务卡片、CodeThread 顶部与 composer。若后续做团队编排看板，再按 `wf-design` 补 HTML 到 `.docs/NBot/原型/`。
