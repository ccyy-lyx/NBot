/**
 * B2-6：会话 worktree 创建 helper。
 * 复用 B2-3 的 worker RPC 与状态字段；失败只回退主目录，不阻塞会话。
 */
import type { DbContext } from '../db/index.js';
import { withCodeNodeAuthorization } from './codeDispatchState.js';

export interface WorktreeRpcHub {
  captureCodeControlConnection?(): { nodeId: string } | null;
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
  const [project] = await deps.db.query<{ worker_node_id: string }>(
    `SELECT p.worker_node_id FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id WHERE s.id=$1`,
    [deps.sessionId]);
  if (!project) return { status: 'none' };
  return withCodeNodeAuthorization(deps.db, project.worker_node_id, () => createAuthorizedWorktree(deps, project.worker_node_id));
}

/** 目录加入 Worker 和写入 Hub 属于同一次变更，重连快照须等两边完成。 */
async function createAuthorizedWorktree(
  deps: Parameters<typeof createSessionWorktree>[0], workerNodeId: string,
): Promise<CreateSessionWorktreeResult> {
  const existing = await deps.db.query<{
    worktree_status: string;
    worktree_path: string | null;
    worktree_branch: string | null;
    worktree_base_ref: string | null;
    worktree_base_branch: string | null;
  }>(
    `SELECT worktree_status, worktree_path, worktree_branch,
            worktree_base_ref, worktree_base_branch
       FROM code_sessions WHERE id = $1`,
    [deps.sessionId]
  );
  const row = existing[0];
  if (!row) return { status: 'none' };
  if (row?.worktree_status === 'ready' && row.worktree_path) {
    return {
      status: 'ready',
      created: false,
      path: row.worktree_path,
      branch: row.worktree_branch ?? undefined,
      baseRef: row.worktree_base_ref,
      baseBranch: row.worktree_base_branch,
    };
  }

  await deps.db.query(
    `UPDATE code_sessions SET worktree_status = 'creating' WHERE id = $1`,
    [deps.sessionId]
  );
  try {
    if (deps.workerHub.captureCodeControlConnection && deps.workerHub.captureCodeControlConnection()?.nodeId !== workerNodeId) {
      throw new Error('工作区所属主力电脑未连接');
    }
    const created = await deps.workerHub.callWorkerRpc<{
      ok?: boolean;
      path?: string;
      branch?: string;
      baseRef?: string;
      baseBranch?: string;
      error?: string;
    }>(
      'worktree.create',
      { repoPath: deps.repoPath, sessionId: deps.sessionId },
      45_000
    );
    if (!created?.path || !created.branch) {
      throw new Error(created?.error || 'Worker 未返回 worktree 路径');
    }
    await deps.db.query(
      `UPDATE code_sessions
          SET worktree_path = $2, worktree_branch = $3,
              worktree_base_ref = $4, worktree_base_branch = $5,
              worktree_base_path = $6,
              worktree_status = 'ready', worktree_error = NULL,
              worktree_last_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [
        deps.sessionId,
        created.path,
        created.branch,
        created.baseRef ?? null,
        created.baseBranch ?? null,
        deps.repoPath,
      ]
    );
    await deps.db.query(
      `INSERT INTO code_messages (code_session_id, sender_type, content)
       VALUES ($1, 'system', $2)`,
      [
        deps.sessionId,
        `已创建隔离 worktree：${created.branch}（基于 ${created.baseBranch ?? 'HEAD'}）`,
      ]
    );
    return {
      status: 'ready',
      created: true,
      path: created.path,
      branch: created.branch,
      baseRef: created.baseRef ?? null,
      baseBranch: created.baseBranch ?? null,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message.slice(0, 2000) : '创建 worktree 失败';
    await deps.db.query(
      `UPDATE code_sessions
          SET worktree_status = 'failed', worktree_error = $2,
              worktree_base_path = $3,
              worktree_last_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [deps.sessionId, message, deps.repoPath]
    );
    if (deps.runId) {
      await deps.db
        .query(
          `UPDATE code_subagent_runs
              SET worktree_fallback = TRUE, updated_at = NOW()
            WHERE id = $1`,
          [deps.runId]
        )
        .catch(() => undefined);
    }
    await deps.db.query(
      `INSERT INTO code_messages (code_session_id, sender_type, content)
       VALUES ($1, 'system', $2)`,
      [
        deps.sessionId,
        `隔离 worktree 创建失败，已回退主目录（未隔离）：${message}`,
      ]
    );
    return { status: 'failed', created: false, error: message };
  }
}
