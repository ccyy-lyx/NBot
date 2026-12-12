# NBot 原生进程所有权恢复与继续会话（B2-4）方案设计

> 对应需求：`.docs/NBot/01-NBot-原生进程恢复-需求说明.md`
> 对应切片计划：`.docs/NBot/03-NBot-原生进程恢复-实现切片计划.md`
> 日期：2026-12-12｜执行模式：`auto`

---

## 1. 现状

- Worker 的 `SessionManager` 按 `nbotSessionId` 在内存中复用原生会话；进程退出后按 `externalRef` `resumeSession`。
- 原生运行时（Codex app-server / ACP / OpenCode / Cursor SDK）各自启动子进程；Worker 崩溃时子进程可能残留。
- 没有持久化的进程所有权；新 Worker 不知道旧进程是否存在、是否属于本安装。
- `code_sessions` 有 `external_session_ref`、`status`、`active_run_id`，没有恢复状态/账号校验字段。
- 现有 `sessionManager.ensure` 已有 resume 逻辑，但无 90 秒恢复超时、无账号阻断、无摘要接力。

## 2. 总体方案

```
Worker 启动
  → ProcessRegistry.load()
  → 对每条记录：
       PID 存在 + 启动时间匹配 + installId 相同
         → 安全停止进程树（taskkill /T /F 或 SIGTERM→SIGKILL）
         → 从注册表删除
       否则 → 视为已退出/PID 复用，不杀，清理记录
  → 广播 worker.recovery.orphans（记日志/事件）

Hub 收到 Worker 在线
  → 找 interrupted_offline/failed 且有 externalRef 的会话
  → 逐个调用 Worker RPC code.recovery.resume（90s 超时）
       Worker：
         - 检查 provider 账号指纹
         - 不一致/unknown 且未 force → 返回 blocked
         - 一致/force → sessionManager.ensure(resumeRef) 
         - 成功 → 返回 recovered
         - 超时/失败 → 返回 failed
  → Hub 更新 code_sessions.recovery_status / recovery_error
  → 广播 code.recovery.updated

UI：
  - blocked → 显示账号不一致/无法校验 + 「仍然继续」「放弃并新建」
  - failed → 「重试恢复」「新建并带摘要」
  - recovered → 恢复横幅消失
```

## 3. 数据模型

### 3.1 Worker 进程注册表

位置：`%NBOT_HOME%/processes.json`（原子写：临时文件 + rename）。

```ts
interface ProcessEntry {
  pid: number;
  /** 进程启动时间（ISO 或平台原始值），用于防 PID 复用 */
  startedAt: string;
  installId: string;
  sessionId: string;
  runtimeKind: RuntimeKind;
  externalRef: string | null;
  cwd: string;
  accountFingerprint: string | null; // 哈希/脱敏 ID
  updatedAt: string;
}
interface ProcessRegistryFile { version: 1; entries: ProcessEntry[] }
```

- 启动/打开原生会话时注册；正常关闭时删除；Worker 退出时尽量清理。
- 同一 sessionId 只保留一条；同 PID 复用但 startedAt 不一致视为不同进程。

### 3.2 Hub 会话恢复字段（迁移 `0042_code_recovery.sql`）

```sql
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS recovery_status VARCHAR(24) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS recovery_error TEXT,
  ADD COLUMN IF NOT EXISTS recovery_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovery_account_hash VARCHAR(128);
```

状态：`none` / `recovering` / `recovered` / `recovery_blocked` / `recovery_failed` / `reset_required`。

`CodeSessionDto` 增加 recovery 摘要；新增 `CodeRecoveryStatusDto`。

## 4. Worker 实现

### 4.1 `ProcessRegistry`

位置：`packages/worker/src/runtime/processRegistry.ts`

```ts
class ProcessRegistry {
  constructor(options: { nbotHome: string; installId: string; now?: () => Date });
  async load(): Promise<void>;
  async register(entry: Omit<ProcessEntry, 'installId' | 'updatedAt'>): Promise<void>;
  async remove(sessionId: string): Promise<void>;
  async list(): Promise<ProcessEntry[]>;
  async reconcile(): Promise<{ stopped: string[]; alive: string[]; skipped: string[] }>;
}
```

- `isAlive(pid)`：`process.kill(pid, 0)`；`EPERM` 视为活着。
- `getStartTime(pid)`：
  - Windows：`wmic process where processid=<pid> get creationdate /value` 或 PowerShell `Get-CimInstance`；失败返回 null。
  - POSIX：`/proc/<pid>/stat` 第 22 字段；失败返回 null。
- `stopTree(pid)`：Windows `taskkill /pid <pid> /T /F`；POSIX `process.kill(-pid, 'SIGTERM')` → 等待 2 秒 → `SIGKILL`；失败记录错误。
- `reconcile` 只停止 `installId` 相同且 `pid + startedAt` 匹配的条目；其他只清理记录。

### 4.2 启动恢复

- Worker `start()` 时先 `registry.reconcile()`，再连接 Hub。
- 连接后 Hub 触发 `code.recovery.resume`；Worker 侧：
  - 读取 `externalRef`；若无 → `failed`（无法恢复）。
  - `runtime.getAccountFingerprint?()`：
    - 返回 `{ fingerprint, label? }` 且与注册表/上次哈希不同 → `blocked`（除非 `forceAccount=true`）。
    - 未实现/失败 → `blocked`（reason `unknown`）。
  - `sessionManager.ensure(runtime, options, resumeRef)`，外层 90 秒超时。
  - 成功 → 更新注册表（新 pid/startedAt/account）→ `recovered`。
  - 失败/超时 → `failed`；不新建会话、不重发上一轮。
- `code.recovery.resume` RPC 参数：`sessionId`、`externalRef`、`runtimeKind`、`cwd`、`expectedAccountHash?`、`forceAccount?`。
- 结果：`{ status: 'recovered'|'blocked'|'failed', accountHash?, reason? }`。

### 4.3 账号指纹

- `AgentRuntime` 增加可选 `getAccountFingerprint?(): Promise<{ fingerprint: string; label?: string } | null>`。
- Codex app-server：优先 `account/read` 或 `getAuthStatus` 的 account id/email；哈希后返回。
- ACP/Claude/OpenCode/Cursor：能取则取；不能取返回 null → unknown → blocked。
- 指纹只存 SHA-256 前 16 位，不存明文。

### 4.4 工具不重放

- 恢复只调用 `resumeSession`/`ensure`，绝不重新发送 `code.run_turn` 或上一轮工具。
- 如果崩溃时有工具正在执行，Hub 写系统提示「工具 X 结果未知」；用户可手动重试。
- `clientMsgId` 幂等继续兜底，防止 Hub 重发造成重复执行。

## 5. Hub 实现

### 5.1 Worker 上线

- `WorkerHub` 在 hello 在线广播后：
  - 调 `code.recovery.resume` 对每个待恢复会话（最多 5 个并发，避免启动风暴）。
  - 待恢复会话：`external_session_ref IS NOT NULL` 且 `status IN ('interrupted_offline','failed')` 且 `recovery_status NOT IN ('recovered')`。
- 单会话 90 秒超时；失败写 `recovery_failed`。
- 恢复成功后：会话 `status='idle'`（或保持中断前状态？以安全为准：idle），`recovery_status='recovered'`，写系统消息「已恢复上次原生会话」。
- blocked：`recovery_status='recovery_blocked'`、`recovery_error`；会话保持 `interrupted_offline`；广播。

### 5.2 路由

- `GET /api/v1/code/sessions/:id/recovery` → 状态。
- `POST /api/v1/code/sessions/:id/recovery/confirm`（owner）→ 调 Worker `code.recovery.resume`，`forceAccount=true`。
- `POST /api/v1/code/sessions/:id/recovery/retry`（owner）→ 调 resume，非 force。
- `POST /api/v1/code/sessions/:id/recovery/abandon`（owner）→ 生成最近消息摘要，`recovery_status='reset_required'`，提示用户新建会话；不自动新建。
- 所有路由校验会话归属当前安装；重复确认幂等（已 recovered 直接返回）。

### 5.3 事件

- `code.recovery.updated`：`{ sessionId, status, error, accountLabel?, checkedAt }`，仅 owner。
- UI 在会话列表/线程顶部显示恢复横幅。

## 6. Web

- 恢复横幅：
  - `recovering`：黄色「正在恢复上次原生会话…」
  - `blocked`：橙色「账号不一致/无法校验」+「仍然继续」「放弃并新建」
  - `failed`：红色「恢复失败」+「重试恢复」「新建并带摘要」
  - `recovered`：绿色短暂提示后消失
- 会话列表徽标：恢复中/恢复失败。
- 操作二次确认；不做自动重试。

## 7. 安全与风险

| 风险 | 缓解 |
| --- | --- |
| 误杀其他进程 | 只杀 installId 相同且 PID+启动时间匹配；其他不杀 |
| PID 复用 | 启动时间校验；不匹配不杀 |
| 账号串号 | 账号指纹不一致/unknown 默认 blocked；用户明确确认才 force |
| 恢复超时 | 90 秒；失败不自动新建、不重放 |
| 工具重放 | 恢复只 resume，不重发 turn；clientMsgId 幂等 |
| 进程停止失败 | 阻止恢复并提示；不继续新轮次 |
| 注册表损坏 | 读取失败视为空表并备份原文件；不杀任何进程 |

## 8. 测试策略

- `packages/worker/tests/processRegistry.test.ts`：
  - 注册/删除/原子写；
  - PID 不存在、启动时间不匹配不杀；
  - 同 installId + 匹配才停止（用 mock spawn/kill）。
- `packages/worker/tests/nativeRecovery.test.ts`：
  - resume 成功；90 秒超时；账号不一致/unknown blocked；force 继续；工具不重放。
- `apps/server/tests/codeRecovery.test.ts`：
  - Worker 上线触发恢复；状态落库/广播；
  - confirm/retry/abandon 路由与幂等；
  - 恢复失败摘要。
- `apps/web/tests/codeRecoveryBanner.test.tsx`：
  - 四种状态、确认/放弃/重试按钮。
- 全量回归 + typecheck + lint + build。

## 9. 原型

不新增独立页面；复用现有会话顶部提示条与状态徽标。若需要恢复流程视觉稿，按 `wf-design` 补 HTML 到 `.docs/NBot/原型/`，严禁拷入 `apps/`。
