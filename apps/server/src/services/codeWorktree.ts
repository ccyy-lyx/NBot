/**
 * B2-6：会话 worktree 创建 helper。
 * 复用 B2-3 的 worker RPC 与状态字段；失败只回退主目录，不阻塞会话。
 */
import type { DbContext } from '../db/index.js';
import { redactSensitiveText } from '@nbot/shared';
import { withCodeNodeAuthorization, withCodeSessionDispatch } from './codeDispatchState.js';

export interface WorktreeRpcHub {
  captureCodeControlConnection?(): { nodeId: string; identity: object } | null;
  supportsWorktreePreparation?(identity: object): boolean;
  grantProjectDirectory?(nodeId: string, absPath: string): Promise<void>;
  callWorkerRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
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

/** 为会话创建或复用 worktree；调用方负责确认 repoPath 合法 */
export async function createSessionWorktree(deps: {
  db: DbContext;
  workerHub: WorktreeRpcHub;
  sessionId: string;
  repoPath: string;
  /** R2：子任务运行记录；创建失败时写入未隔离标记 */
  runId?: string;
}): Promise<CreateSessionWorktreeResult> {
  return withCodeSessionDispatch(deps.db, `worktree-prepare:${deps.sessionId}`, () => createAuthorizedWorktree(deps));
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
  const [claimed] = await deps.db.query(`UPDATE code_sessions SET worktree_status='creating', worktree_base_path=$2
    WHERE id=$1 RETURNING id`, [deps.sessionId, repoPath]);
  if (!claimed) return { status: 'none' };
  try {
    const connection = deps.workerHub.captureCodeControlConnection?.();
    if (deps.workerHub.captureCodeControlConnection && connection?.nodeId !== row.worker_node_id) {
      throw new Error('工作区所属主力电脑未连接');
    }
    const prepareOnly = Boolean(connection && deps.workerHub.supportsWorktreePreparation?.(connection.identity));
    const created = await deps.workerHub.callWorkerRpc<{
      ok?: boolean;
      created?: boolean;
      path?: string;
      branch?: string;
      baseRef?: string;
      baseBranch?: string;
      error?: string;
    }>(
      'worktree.create',
      { repoPath, sessionId: deps.sessionId, projectId: row.project_id, prepareOnly },
      45_000
    );
    if (created?.ok === false || !created?.path || !created.branch) {
      throw new Error(created?.error || 'Worker 未返回 worktree 路径');
    }
    const { path, branch, baseRef, baseBranch } = created;
    return await withCodeNodeAuthorization(deps.db, row.worker_node_id, async () => {
      const [saved] = await deps.db.query(`UPDATE code_sessions SET worktree_path=$2, worktree_branch=$3,
        worktree_base_ref=$4, worktree_base_branch=$5 WHERE id=$1 AND worktree_status='creating' RETURNING id`,
      [deps.sessionId, path, branch, baseRef ?? null, baseBranch ?? null]);
      if (!saved) return { status: 'none' };
      // 创建状态继续拦住派发，直到本机确认增量授权或换线等待快照。
      await deps.workerHub.grantProjectDirectory?.(row.worker_node_id, path);
      return deps.db.withTransaction(async (tx) => {
        const [ready] = await tx.query(`UPDATE code_sessions SET worktree_status='ready', worktree_error=NULL,
          worktree_last_checked_at=NOW(), updated_at=NOW() WHERE id=$1 AND worktree_status='creating' RETURNING id`, [deps.sessionId]);
        if (!ready) return { status: 'none' };
        await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content)
          VALUES ($1, 'system', $2)`, [deps.sessionId, `已创建隔离 worktree：${branch}（基于 ${baseBranch ?? 'HEAD'}）`]);
        return { status: 'ready', created: created.created !== false, path, branch, baseRef: baseRef ?? null, baseBranch: baseBranch ?? null };
      });
    });
  } catch (err) {
    const message =
      err instanceof Error ? redactSensitiveText(err.message).slice(0, 2000) : '创建 worktree 失败';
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
}
