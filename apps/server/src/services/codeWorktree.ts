/**
 * B2-6：会话 worktree 创建 helper。
 * 复用 B2-3 的 worker RPC 与状态字段；失败只回退主目录，不阻塞会话。
 *
 * R8-ENG-4：
 * - Git 准备期间绝不持有安装授权锁 G，也不持有数据库行锁；撤权/删除先提交持久围栏（会话/项目删除、撤权待办）。
 * - 回包后先落盘可重放的归属/清理意图（安装级 worker_nodes.agents_status），再在安装授权锁 G 内复验
 *   项目仍在、会话与 preparation 操作身份匹配；失配或保存/授权/末事务失败时绝不丢失在途 Git 结果。
 * - 清理重放只回收“本次创建”且干净、准备身份匹配的隔离目录；未知、非本次创建或有本机改动的目录只保留并标记待人工处理。
 */
import { randomUUID } from 'node:crypto';
import type { DbContext, DbTx } from '../db/index.js';
import { redactSensitiveText } from '@nbot/shared';
import { withCodeNodeAuthorization, withCodeSessionDispatch } from './codeDispatchState.js';

/** 安装级持久清理意图（worker_nodes.agents_status），与撤权待办并列并随心跳/重连保留。 */
export const WORKTREE_CLEANUPS_KEY = 'pendingCodeWorktreeCleanups';
/** 会话 preparation 代际（code_sessions.provider_meta），用于回包后核对是否仍为同一次准备。 */
export const WORKTREE_PREPARATION_KEY = 'nbotWorktreePreparation';
const WORKTREE_CLEANUP_REPLAY_LIMIT = 8;
const WORKTREE_REMOVE_TIMEOUT_MS = 30_000;
const WORKTREE_MANUAL_REASON = /未提交|未推送|未合并|尚未合并|改动|身份|不匹配|已存在|不在本机隔离目录根内|缺少/;

export interface WorktreeRpcHub {
  captureCodeControlConnection?(): { nodeId: string; identity: object; installId?: string | null } | null;
  captureCodeControlConnectionForNode?(nodeId: string): { nodeId: string; identity: object; installId?: string | null } | null;
  supportsWorktreePreparation?(identity: object): boolean;
  grantProjectDirectory?(nodeId: string, absPath: string): Promise<void>;
  callWorkerRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  callWorkerRpcForNode?<T>(
    nodeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    expectedIdentity?: object
  ): Promise<T>;
}

export interface CreateSessionWorktreeResult {
  status: 'ready' | 'failed' | 'none';
  /** 本次调用是否新建了 worktree（用于取消竞态时回收未使用的目录） */
  created?: boolean;
  path?: string;
  branch?: string;
  baseRef?: string | null;
  baseBranch?: string | null;
  error?: string;
}

/** 可持久重放的隔离目录归属/清理意图：记录操作身份、安装、项目、路径、分支与是否本次创建。 */
export interface CodeWorktreeCleanupIntent {
  operationId: string;
  installId: string | null;
  workerNodeId: string;
  projectId: string;
  sessionId: string;
  repoPath: string;
  path: string;
  branch: string;
  baseRef: string | null;
  baseBranch: string | null;
  created: boolean;
  state: 'pending' | 'manual';
  reason: string;
  manualReasons?: string[];
  recordedAt: string;
  attempts: number;
  lastError?: string;
}

interface WorktreeCreateReply {
  ok?: boolean;
  created?: boolean;
  path?: string;
  branch?: string;
  baseRef?: string;
  baseBranch?: string;
  error?: string;
}

interface WorktreeRemoveReply {
  removed?: boolean;
  kept?: boolean;
  reasons?: string[];
  authorizedDirs?: string[];
}

/** 登记/更新准备结果的持久清理意图（可重放，跨撤权与进程重启保留）。 */
export async function recordWorktreeCleanupIntent(
  db: DbTx, nodeId: string, intent: CodeWorktreeCleanupIntent
): Promise<void> {
  await db.query(
    `UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${WORKTREE_CLEANUPS_KEY}}',
       COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb))
     WHERE id=$1`,
    [nodeId, intent.operationId, JSON.stringify(intent)]
  );
}

/** 仅重放仍为 pending 的意图；manual 记录永久保留供人工处理，不自动盲删。 */
export async function listWorktreeCleanupIntents(
  db: DbTx, nodeId: string
): Promise<CodeWorktreeCleanupIntent[]> {
  const [row] = await db.query<{ pending: Record<string, CodeWorktreeCleanupIntent> | null }>(
    `SELECT agents_status->'${WORKTREE_CLEANUPS_KEY}' AS pending FROM worker_nodes WHERE id=$1`, [nodeId]
  );
  return Object.values(row?.pending ?? {})
    .filter((intent): intent is CodeWorktreeCleanupIntent =>
      Boolean(intent) && typeof intent.operationId === 'string' && typeof intent.path === 'string')
    .sort((left, right) => String(left.recordedAt ?? '').localeCompare(String(right.recordedAt ?? '')));
}

export async function removeWorktreeCleanupIntent(
  db: DbTx, nodeId: string, operationId: string
): Promise<void> {
  await db.query(
    `UPDATE worker_nodes SET agents_status = jsonb_set(agents_status, '{${WORKTREE_CLEANUPS_KEY}}',
       COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}', '{}'::jsonb) - $2::text)
     WHERE id=$1`,
    [nodeId, operationId]
  );
}

export async function saveWorktreeCleanupIntent(
  db: DbTx, intent: CodeWorktreeCleanupIntent
): Promise<void> {
  await recordWorktreeCleanupIntent(db, intent.workerNodeId, intent);
}

/** 为会话创建或复用 worktree；调用方负责确认 repoPath 合法 */
export async function createSessionWorktree(deps: {
  db: DbContext;
  workerHub: WorktreeRpcHub;
  sessionId: string;
  repoPath: string;
  /** R2：子任务运行记录；创建失败时写入未隔离标记 */
  runId?: string;
}): Promise<CreateSessionWorktreeResult> {
  // preparation 门只串行同一会话的准备，不持有会话派发门 S 等 45 秒 Git：
  // 取消/撤权先落持久围栏，回包后在安装授权门 G 内按 operationId 复验并收口。
  return withCodeSessionDispatch(deps.db, `worktree-prepare:${deps.sessionId}`, () => createAuthorizedWorktree(deps));
}

/** 标记失败并回退主目录（保持原有系统提示与子任务未隔离标记）。 */
async function failWorktreePreparation(
  deps: Parameters<typeof createSessionWorktree>[0], message: string
): Promise<CreateSessionWorktreeResult> {
  return deps.db.withTransaction(async (tx) => {
    const [failed] = await tx.query(`UPDATE code_sessions SET worktree_status='failed', worktree_error=$2,
        worktree_last_checked_at=NOW(), updated_at=NOW() WHERE id=$1 AND worktree_status='creating' RETURNING id`, [deps.sessionId, message]);
    if (!failed) return { status: 'none' };
    if (deps.runId) await tx.query(`UPDATE code_subagent_runs SET worktree_fallback=TRUE, updated_at=NOW() WHERE id=$1`, [deps.runId]);
    await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content)
      VALUES ($1, 'system', $2)`, [deps.sessionId, `隔离 worktree 创建失败，已回退主目录（未隔离）：${message}`]);
    return { status: 'failed', created: false, error: message };
  });
}

function redactedMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? redactSensitiveText(error.message).slice(0, 2000) : fallback;
}

/**
 * 收口一条持久清理意图：
 * - 会话已恢复拥有该路径（ready/merged/cleanup_failed）或已标记 removed：收敛意图，不删目录；
 * - 同一路径另有 preparation 在进行：保留意图待后续重放；
 * - 仅本次创建（created=true）才调用 Worker 无主准备目录安全清理（preparedOnly）；
 * - 非本次创建、用户改动、未知/身份不匹配等一律保留目录并转 manual 待人工处理；暂时性故障保留 pending 重试。
 */
async function reconcileWorktreeCleanupIntent(deps: {
  db: DbContext;
  workerHub: WorktreeRpcHub;
  timeoutMs?: number;
}, intent: CodeWorktreeCleanupIntent): Promise<void> {
  const owners = await deps.db.query<{
    id: string;
    worktree_status: string;
    prep_operation: string | null;
  }>(
    `SELECT s.id, s.worktree_status,
            s.provider_meta->'${WORKTREE_PREPARATION_KEY}'->>'operationId' AS prep_operation
       FROM code_sessions s WHERE s.worktree_path = $1`, [intent.path]
  );
  const active = owners.find((row) => !['removed', 'failed'].includes(row.worktree_status));
  if (active) {
    if (active.worktree_status === 'creating' && active.prep_operation !== intent.operationId) return;
    await removeWorktreeCleanupIntent(deps.db, intent.workerNodeId, intent.operationId);
    return;
  }
  if (owners.length > 0 && owners.every((row) => row.worktree_status === 'removed')) {
    await removeWorktreeCleanupIntent(deps.db, intent.workerNodeId, intent.operationId);
    return;
  }
  if (intent.state === 'manual') return;
  if (!intent.created) {
    await saveWorktreeCleanupIntent(deps.db, {
      ...intent, state: 'manual', reason: 'not-created-this-operation',
      manualReasons: ['非本次创建，保留隔离目录待人工处理'], attempts: intent.attempts + 1,
    }).catch(() => undefined);
    return;
  }
  let result: WorktreeRemoveReply;
  const params = {
    repoPath: intent.repoPath,
    worktreePath: intent.path,
    branch: intent.branch,
    baseRef: intent.baseRef ?? '',
    baseBranch: intent.baseBranch ?? 'HEAD',
    sessionId: intent.sessionId,
    preparedOnly: true,
  };
  try {
    result = deps.workerHub.callWorkerRpcForNode
      ? await deps.workerHub.callWorkerRpcForNode<WorktreeRemoveReply>(
          intent.workerNodeId, 'worktree.remove', params, deps.timeoutMs ?? WORKTREE_REMOVE_TIMEOUT_MS
        )
      : await deps.workerHub.callWorkerRpc<WorktreeRemoveReply>(
          'worktree.remove', params, deps.timeoutMs ?? WORKTREE_REMOVE_TIMEOUT_MS
        );
  } catch (error) {
    await saveWorktreeCleanupIntent(deps.db, {
      ...intent, attempts: intent.attempts + 1,
      lastError: redactedMessage(error, '隔离目录清理重放失败'),
    }).catch(() => undefined);
    return;
  }
  if (result?.removed) {
    await removeWorktreeCleanupIntent(deps.db, intent.workerNodeId, intent.operationId);
    return;
  }
  const reasons = Array.isArray(result?.reasons) && result.reasons.length
    ? result.reasons : ['清理隔离目录未确认'];
  if (reasons.some((reason) => reason.includes('目录不存在'))) {
    await removeWorktreeCleanupIntent(deps.db, intent.workerNodeId, intent.operationId);
    return;
  }
  const manual = reasons.some((reason) => WORKTREE_MANUAL_REASON.test(reason));
  await saveWorktreeCleanupIntent(deps.db, manual
    ? { ...intent, state: 'manual', attempts: intent.attempts + 1, manualReasons: reasons, lastError: reasons.join('；') }
    : { ...intent, attempts: intent.attempts + 1, lastError: reasons.join('；') }
  ).catch(() => undefined);
}

/** R8-ENG-4：重连/周期补偿时重放该安装持久化的隔离目录清理意图，返回本轮处理的待办数。 */
export async function replayWorktreeCleanupIntents(deps: {
  db: DbContext;
  workerHub: WorktreeRpcHub;
  nodeId: string;
  limit?: number;
  timeoutMs?: number;
}): Promise<number> {
  const intents = await listWorktreeCleanupIntents(deps.db, deps.nodeId);
  let processed = 0;
  for (const intent of intents.slice(0, deps.limit ?? WORKTREE_CLEANUP_REPLAY_LIMIT)) {
    if (intent.state === 'manual') continue;
    await reconcileWorktreeCleanupIntent(deps, intent).catch(() => undefined);
    processed += 1;
  }
  return processed;
}

/** Git 准备在安装锁外进行。只有成功落库的目录才加入安装的白名单。 */
async function createAuthorizedWorktree(deps: Parameters<typeof createSessionWorktree>[0]): Promise<CreateSessionWorktreeResult> {
  const existing = await deps.db.query<{
    worker_node_id: string;
    project_id: string;
    worktree_status: string;
    worktree_path: string | null;
    worktree_branch: string | null;
    worktree_base_ref: string | null;
    worktree_base_branch: string | null;
    worktree_base_path: string | null;
  }>(
    `SELECT p.worker_node_id, s.project_id, s.worktree_status, s.worktree_path, s.worktree_branch,
            s.worktree_base_ref, s.worktree_base_branch, s.worktree_base_path
       FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id WHERE s.id = $1`,
    [deps.sessionId]
  );
  const row = existing[0];
  if (!row) return { status: 'none' };
  if (row.worktree_status === 'ready' && row.worktree_path) {
    return {
      status: 'ready',
      created: false,
      path: row.worktree_path,
      branch: row.worktree_branch ?? undefined,
      baseRef: row.worktree_base_ref,
      baseBranch: row.worktree_base_branch,
    };
  }
  const repoPath = row.worktree_base_path ?? deps.repoPath;
  const operationId = randomUUID();
  const [claimed] = await deps.db.query(`UPDATE code_sessions SET worktree_status='creating', worktree_base_path=$2,
      provider_meta = COALESCE(provider_meta, '{}'::jsonb) || jsonb_build_object('${WORKTREE_PREPARATION_KEY}', $3::jsonb),
      updated_at=NOW()
    WHERE id=$1 AND EXISTS (SELECT 1 FROM authorized_projects p WHERE p.id=code_sessions.project_id)
    RETURNING id`,
  [deps.sessionId, repoPath, JSON.stringify({ operationId, startedAt: new Date().toISOString() })]);
  if (!claimed) return { status: 'none' };
  let installId: string | null = null;
  let prepared: { path: string; branch: string; baseRef: string | null; baseBranch: string | null; created: boolean };
  try {
    const connection = deps.workerHub.captureCodeControlConnectionForNode
      ? deps.workerHub.captureCodeControlConnectionForNode(row.worker_node_id)
      : deps.workerHub.captureCodeControlConnection?.();
    if (deps.workerHub.captureCodeControlConnection && connection?.nodeId !== row.worker_node_id) {
      throw new Error('工作区所属主力电脑未连接');
    }
    installId = connection?.installId ?? null;
    const prepareOnly = Boolean(connection && deps.workerHub.supportsWorktreePreparation?.(connection.identity));
    const params = { repoPath, sessionId: deps.sessionId, projectId: row.project_id, prepareOnly };
    const created = deps.workerHub.callWorkerRpcForNode
      ? await deps.workerHub.callWorkerRpcForNode<WorktreeCreateReply>(
          row.worker_node_id, 'worktree.create', params, 45_000, connection?.identity
        )
      : await deps.workerHub.callWorkerRpc<WorktreeCreateReply>('worktree.create', params, 45_000);
    if (created?.ok === false || !created?.path || !created.branch) {
      throw new Error(created?.error || 'Worker 未返回 worktree 路径');
    }
    prepared = {
      path: created.path,
      branch: created.branch,
      baseRef: created.baseRef ?? null,
      baseBranch: created.baseBranch ?? null,
      // 旧 Hub 的创建回包没有 created 字段，沿用原有判定：仅明确 false 才视为复用。
      created: created.created !== false,
    };
  } catch (err) {
    const message = redactedMessage(err, '创建 worktree 失败');
    const replyData = (err as { data?: Partial<WorktreeCreateReply> } | null)?.data;
    if (replyData?.path && replyData.branch) {
      // 回包失败但携带已保留目录信息（如撤权时目录有改动被保留）：记录待人工处理意图，绝不丢弃或盲删。
      await recordWorktreeCleanupIntent(deps.db, row.worker_node_id, {
        operationId, installId, workerNodeId: row.worker_node_id, projectId: row.project_id,
        sessionId: deps.sessionId, repoPath, path: replyData.path, branch: replyData.branch,
        baseRef: replyData.baseRef ?? null, baseBranch: replyData.baseBranch ?? null,
        created: replyData.created === true, state: 'manual', reason: 'create-reply-failure-kept',
        manualReasons: [message], recordedAt: new Date().toISOString(), attempts: 0,
      }).catch(() => undefined);
    }
    return failWorktreePreparation(deps, message);
  }
  const intent: CodeWorktreeCleanupIntent = {
    operationId, installId, workerNodeId: row.worker_node_id, projectId: row.project_id,
    sessionId: deps.sessionId, repoPath, path: prepared.path, branch: prepared.branch,
    baseRef: prepared.baseRef, baseBranch: prepared.baseBranch, created: prepared.created,
    state: 'pending', reason: 'prepared', recordedAt: new Date().toISOString(), attempts: 0,
  };
  try {
    // 先落盘持久归属/清理意图，再争取所有权；任一步失败都可重放收口，绝不丢在途结果。
    await recordWorktreeCleanupIntent(deps.db, row.worker_node_id, intent);
    const outcome = await withCodeNodeAuthorization(deps.db, row.worker_node_id, async () => {
      // 授权安装锁 G 内复验项目仍在、会话与 preparation 操作身份匹配。
      const [current] = await deps.db.query<{
        project_id: string;
        worktree_status: string;
        prep_operation: string | null;
        worker_node_id: string;
      }>(
        `SELECT s.project_id, s.worktree_status,
                s.provider_meta->'${WORKTREE_PREPARATION_KEY}'->>'operationId' AS prep_operation,
                p.worker_node_id
           FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id WHERE s.id = $1`,
        [deps.sessionId]
      );
      if (!current || current.project_id !== row.project_id || current.worker_node_id !== row.worker_node_id ||
          current.worktree_status !== 'creating' || current.prep_operation !== operationId) {
        return { kind: 'fenced' as const };
      }
      const [saved] = await deps.db.query(
        `UPDATE code_sessions SET worktree_path=$2, worktree_branch=$3,
            worktree_base_ref=$4, worktree_base_branch=$5, updated_at=NOW()
          WHERE id=$1 AND worktree_status='creating'
            AND provider_meta->'${WORKTREE_PREPARATION_KEY}'->>'operationId'=$6 RETURNING id`,
        [deps.sessionId, prepared.path, prepared.branch, prepared.baseRef, prepared.baseBranch, operationId]
      );
      if (!saved) return { kind: 'fenced' as const };
      // 创建状态继续拦住派发，直到本机确认增量授权或换线等待快照。
      await deps.workerHub.grantProjectDirectory?.(row.worker_node_id, prepared.path);
      const ready = await deps.db.withTransaction(async (tx) => {
        const [rowReady] = await tx.query(`UPDATE code_sessions SET worktree_status='ready', worktree_error=NULL,
            worktree_last_checked_at=NOW(), updated_at=NOW()
          WHERE id=$1 AND worktree_status='creating'
            AND provider_meta->'${WORKTREE_PREPARATION_KEY}'->>'operationId'=$2
            AND worktree_path=$3 RETURNING id`,
        [deps.sessionId, operationId, prepared.path]);
        if (!rowReady) return { kind: 'fenced' as const };
        await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content)
          VALUES ($1, 'system', $2)`, [deps.sessionId, `已创建隔离 worktree：${prepared.branch}（基于 ${prepared.baseBranch ?? 'HEAD'}）`]);
        return {
          kind: 'ready' as const,
          result: {
            status: 'ready' as const, created: prepared.created, path: prepared.path, branch: prepared.branch,
            baseRef: prepared.baseRef, baseBranch: prepared.baseBranch,
          },
        };
      });
      return ready;
    });
    if (outcome.kind === 'ready') {
      // 归属已在 code_sessions 持久落库，清理意图随之收敛。
      await removeWorktreeCleanupIntent(deps.db, row.worker_node_id, operationId).catch(() => undefined);
      return outcome.result;
    }
    // 被撤权/删除围栏或准备代际变化：G 已释放，按持久意图安全清理（仅本次创建且干净才删）。
    await reconcileWorktreeCleanupIntent(deps, intent).catch(() => undefined);
    return { status: 'none' };
  } catch (err) {
    const message = redactedMessage(err, '创建 worktree 失败');
    const failed = await failWorktreePreparation(deps, message);
    await reconcileWorktreeCleanupIntent(deps, intent).catch(() => undefined);
    return failed;
  }
}
