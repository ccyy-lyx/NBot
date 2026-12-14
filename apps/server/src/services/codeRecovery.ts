/**
 * B2-4：原生会话恢复（Hub 侧）。
 * 只 resume 原生会话，不重发上一轮、不重放工具。
 *
 * R1 增强：
 * - 恢复状态按会话行锁 + 恢复批次做条件写回，双端同时确认/放弃不会互相覆盖；
 * - 中断即进入 pending 门禁，登录恢复优先于队列派活；
 * - 恢复入口校验会话所属安装与当前在线 Worker；
 * - 放弃后自动扫描永久排除 reset_required。
 */
import type { CodeRecoveryDto, CodeRecoveryStatus } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  loadCodeTurnSession,
  type CodeMcpRuntimeConfig,
} from './codeTurnContext.js';

export interface RecoveryWorkerHub {
  isOnline(): boolean;
  callWorkerRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  /** R1：会话所属安装必须与当前在线节点一致 */
  getActiveNodeId?(): string | null;
}

export interface RecoveryClientHub {
  broadcastToRole(role: 'owner', type: string, payload: unknown): void;
}

export interface RecoveryDeps {
  db: DbContext;
  workerHub: RecoveryWorkerHub;
  clientHub: RecoveryClientHub;
  mcp?: CodeMcpRuntimeConfig;
}

interface RecoverySessionRow {
  [key: string]: unknown;
  id: string;
  title: string;
  status: string;
  external_session_ref: string | null;
  recovery_status: CodeRecoveryStatus;
  recovery_error: string | null;
  recovery_account_hash: string | null;
  recovery_checked_at: Date | string | null;
  recovery_batch: number | string;
  worker_node_id: string | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function toRecoveryDto(
  row: Pick<
    RecoverySessionRow,
    | 'id'
    | 'recovery_status'
    | 'recovery_error'
    | 'recovery_account_hash'
    | 'recovery_checked_at'
  >
): CodeRecoveryDto {
  return {
    sessionId: row.id,
    status: row.recovery_status ?? 'none',
    error: row.recovery_error,
    accountHash: row.recovery_account_hash,
    checkedAt: toIso(row.recovery_checked_at),
  };
}

const RECOVERY_SELECT = `SELECT s.id, s.title, s.status, s.external_session_ref,
        s.recovery_status, s.recovery_error, s.recovery_account_hash,
        s.recovery_checked_at, s.recovery_batch, p.worker_node_id
   FROM code_sessions s
   LEFT JOIN authorized_projects p ON p.id = s.project_id`;

async function loadRecoveryRow(
  db: DbContext,
  sessionId: string
): Promise<RecoverySessionRow | null> {
  const rows = await db.query<RecoverySessionRow>(
    `${RECOVERY_SELECT} WHERE s.id = $1`,
    [sessionId]
  );
  return rows[0] ?? null;
}

/** 最近消息摘要；用于失败/放弃时接力上下文，不重放工具 */
async function loadRecentSummary(
  db: DbContext | DbTx,
  sessionId: string,
  maxChars = 4000
): Promise<string> {
  const rows = await db.query<{ content: string }>(
    `SELECT content FROM code_messages
      WHERE code_session_id = $1
      ORDER BY created_at DESC LIMIT 20`,
    [sessionId]
  );
  return rows
    .map((row) => row.content.trim())
    .filter(Boolean)
    .reverse()
    .join('\n')
    .slice(0, maxChars);
}

/** 恢复失败只写一次系统提示；重复重试不刷屏 */
async function writeFailureNotice(
  deps: RecoveryDeps,
  sessionId: string,
  previousStatus: CodeRecoveryStatus,
  error: string
): Promise<void> {
  if (previousStatus === 'recovery_failed') return;
  const summary = await loadRecentSummary(deps.db, sessionId, 2000);
  await deps.db.query(
    `INSERT INTO code_messages (code_session_id, sender_type, content)
     VALUES ($1, 'system', $2)`,
    [
      sessionId,
      `恢复原生会话失败：${error}\n崩溃前正在执行的工具结果未知，不会自动重放。可重试恢复或放弃后新建。\n最近上下文摘要：\n${summary || '（无可用消息）'}`,
    ]
  );
}

async function broadcastAndPersistBlocked(
  deps: RecoveryDeps,
  sessionId: string,
  error: string
): Promise<CodeRecoveryDto> {
  await deps.db.query(
    `UPDATE code_sessions
        SET recovery_status = 'recovery_blocked', recovery_error = $2,
            recovery_checked_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND recovery_status <> 'reset_required'`,
    [sessionId, error]
  );
  const row = await loadRecoveryRow(deps.db, sessionId);
  const dto = row
    ? toRecoveryDto(row)
    : {
        sessionId,
        status: 'recovery_blocked' as const,
        error,
        accountHash: null,
        checkedAt: new Date().toISOString(),
      };
  deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
  return dto;
}

/**
 * R1：原子认领一次恢复。
 * 只有 pending / recovery_failed 可认领；recovering / reset_required / recovered 原样返回。
 */
async function claimRecovery(
  deps: RecoveryDeps,
  sessionId: string
): Promise<{ row: RecoverySessionRow; batch: number | null } | null> {
  return deps.db.withTransaction(async (tx) => {
    const rows = await tx.query<RecoverySessionRow>(
      `${RECOVERY_SELECT} WHERE s.id = $1 FOR UPDATE OF s`,
      [sessionId]
    );
    const row = rows[0];
    if (!row) return null;
    if (
      row.recovery_status === 'recovering' ||
      row.recovery_status === 'recovered' ||
      row.recovery_status === 'reset_required'
    ) {
      return { row, batch: null };
    }
    const updated = await tx.query<{ recovery_batch: string | number }>(
      `UPDATE code_sessions
          SET recovery_status = 'recovering', recovery_error = NULL,
              recovery_batch = recovery_batch + 1,
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING recovery_batch`,
      [sessionId]
    );
    return {
      row: {
        ...row,
        recovery_status: 'recovering',
        recovery_error: null,
        recovery_batch: updated[0]?.recovery_batch ?? Number(row.recovery_batch) + 1,
      },
      batch: Number(updated[0]?.recovery_batch ?? Number(row.recovery_batch) + 1),
    };
  });
}

/** R1：只有仍处于本次恢复批次且仍在 recovering 时才允许写回结果 */
async function finalizeRecovery(
  deps: RecoveryDeps,
  sessionId: string,
  batch: number,
  status: CodeRecoveryStatus,
  error: string | null,
  accountHash: string | null
): Promise<boolean> {
  const rows = await deps.db.query<{ id: string }>(
    `UPDATE code_sessions
        SET recovery_status = $2, recovery_error = $3,
            recovery_account_hash = COALESCE($4, recovery_account_hash),
            recovery_checked_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND recovery_status = 'recovering' AND recovery_batch = $5
      RETURNING id`,
    [sessionId, status, error, accountHash, batch]
  );
  return rows.length > 0;
}

export async function recoverSession(
  deps: RecoveryDeps,
  sessionId: string,
  options: { forceAccount?: boolean } = {}
): Promise<CodeRecoveryDto> {
  const existing = await loadRecoveryRow(deps.db, sessionId);
  if (!existing) throw new Error('会话不存在');
  // R-10：已恢复/已放弃/恢复中重复点击不再触发 resume
  if (
    existing.recovery_status === 'recovered' ||
    existing.recovery_status === 'recovering' ||
    existing.recovery_status === 'reset_required'
  ) {
    return toRecoveryDto(existing);
  }
  // R1：会话必须属于当前在线的 Worker 安装
  const activeNodeId = deps.workerHub.getActiveNodeId?.() ?? null;
  if (!activeNodeId || existing.worker_node_id !== activeNodeId) {
    return broadcastAndPersistBlocked(
      deps,
      sessionId,
      '该会话不属于当前在线的电脑，无法在此安装恢复'
    );
  }
  if (!existing.external_session_ref) {
    // R5/E-B10：仅当仍是同一恢复批次且未被放弃时才写失败
    const updated = await deps.db.query<{ id: string }>(
      `UPDATE code_sessions
          SET recovery_status = 'recovery_failed',
              recovery_error = '缺少原生会话引用，无法恢复',
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1
          AND recovery_status <> 'reset_required'
          AND recovery_batch = $2
        RETURNING id`,
      [sessionId, existing.recovery_batch]
    );
    if (!updated[0]) {
      const latest = await loadRecoveryRow(deps.db, sessionId);
      if (!latest) throw new Error('会话不存在');
      return toRecoveryDto(latest);
    }
    await writeFailureNotice(
      deps,
      sessionId,
      existing.recovery_status,
      '缺少原生会话引用，无法恢复'
    );
    return toRecoveryDto({
      ...existing,
      recovery_status: 'recovery_failed',
      recovery_error: '缺少原生会话引用，无法恢复',
      recovery_checked_at: new Date(),
    });
  }
  if (!deps.workerHub.isOnline()) {
    // 离线时不认领批次也不改状态，保留 pending，等 Worker 上线自动恢复
    return toRecoveryDto({
      ...existing,
      recovery_error: '主力电脑离线，无法恢复',
    });
  }

  const claimed = await claimRecovery(deps, sessionId);
  if (!claimed) throw new Error('会话不存在');
  if (claimed.batch === null) return toRecoveryDto(claimed.row);
  const batch = claimed.batch;

  deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', {
    sessionId,
    status: 'recovering',
    error: null,
    checkedAt: new Date().toISOString(),
  });
  try {
    const session = await loadCodeTurnSession(deps.db, sessionId);
    if (!session) throw new Error('会话不存在');
    const payload = await buildCodeRunTurnPayload(deps.db, session, {
      content: '',
      workflowSkill: session.active_workflow_skill,
      attachments: [],
      clientMsgId: `recovery:${sessionId}`,
      mcpServers: buildCodeMcpServers(
        deps.mcp,
        sessionId,
        `recovery:${sessionId}`
      ),
    });
    const result = await deps.workerHub.callWorkerRpc<{
      status: 'recovered' | 'blocked' | 'failed';
      reason?: string;
      accountHash?: string | null;
    }>(
      'code.recovery.resume',
      {
        ...payload,
        externalRef: existing.external_session_ref,
        forceAccount: options.forceAccount === true,
        expectedAccountHash: existing.recovery_account_hash,
      },
      90_000
    );
    const status: CodeRecoveryStatus =
      result.status === 'recovered'
        ? 'recovered'
        : result.status === 'blocked'
          ? 'recovery_blocked'
          : 'recovery_failed';
    const applied = await finalizeRecovery(
      deps,
      sessionId,
      batch,
      status,
      result.reason ?? null,
      result.accountHash ?? null
    );
    if (!applied) {
      // 已被另一端放弃或发起新一轮恢复：丢弃本次迟到结果，不覆盖状态
      const latest = await loadRecoveryRow(deps.db, sessionId);
      return latest
        ? toRecoveryDto(latest)
        : {
            sessionId,
            status,
            error: result.reason ?? null,
            accountHash: result.accountHash ?? null,
            checkedAt: new Date().toISOString(),
          };
    }
    if (status === 'recovered') {
      await deps.db.query(
        `UPDATE code_sessions
            SET status = 'idle', active_run_id = NULL, active_dispatch_seq = NULL, updated_at = NOW()
          WHERE id = $1 AND status IN ('interrupted_offline', 'failed')`,
        [sessionId]
      );
      await deps.db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         VALUES ($1, 'system', $2)`,
        [
          sessionId,
          '已恢复上次原生会话；如崩溃时有工具正在执行，其结果未知且不会自动重放，请确认后再继续。',
        ]
      );
    } else if (status === 'recovery_failed') {
      await writeFailureNotice(
        deps,
        sessionId,
        existing.recovery_status,
        result.reason ?? '恢复失败'
      );
    }
    const dto: CodeRecoveryDto = {
      sessionId,
      status,
      error: result.reason ?? null,
      accountHash: result.accountHash ?? existing.recovery_account_hash,
      checkedAt: new Date().toISOString(),
    };
    deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
    return dto;
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 2000) : '恢复失败';
    const applied = await finalizeRecovery(
      deps,
      sessionId,
      batch,
      'recovery_failed',
      message,
      null
    );
    if (applied) {
      await writeFailureNotice(deps, sessionId, existing.recovery_status, message);
    }
    const latest = applied ? null : await loadRecoveryRow(deps.db, sessionId);
    const dto: CodeRecoveryDto = latest
      ? toRecoveryDto(latest)
      : {
          sessionId,
          status: 'recovery_failed',
          error: message,
          accountHash: existing.recovery_account_hash,
          checkedAt: new Date().toISOString(),
        };
    deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
    return dto;
  }
}

export async function recoverPendingSessions(
  deps: RecoveryDeps,
  limit = 5
): Promise<number> {
  if (!deps.workerHub.isOnline()) return 0;
  const activeNodeId = deps.workerHub.getActiveNodeId?.() ?? null;
  if (!activeNodeId) return 0;
  const pageSize = Math.max(1, Math.min(20, Math.floor(limit)));
  let recovered = 0;
  let processed = 0;
  // 分页处理，避免一次上线只恢复第一页导致其余 pending 会话长期不可派发
  while (processed < 50) {
    const rows = await deps.db.query<{ id: string }>(
      `SELECT s.id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.external_session_ref IS NOT NULL
          AND s.status IN ('interrupted_offline', 'failed')
          AND p.worker_node_id = $2
          AND (
            s.recovery_status = 'pending'
            OR (s.recovery_status = 'none' AND s.status IN ('interrupted_offline', 'failed'))
          )
        ORDER BY s.updated_at ASC
        LIMIT $1`,
      [pageSize, activeNodeId]
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      const dto = await recoverSession(deps, row.id).catch(() => null);
      processed += 1;
      if (dto?.status === 'recovered') recovered += 1;
    }
    if (rows.length < pageSize) break;
  }
  return recovered;
}

async function loadAbandonSummary(
  db: DbContext,
  sessionId: string
): Promise<string> {
  const rows = await db.query<{ content: string }>(
    `SELECT content FROM code_messages
      WHERE code_session_id = $1 AND sender_type = 'system'
        AND content LIKE '已放弃恢复上次原生会话。最近上下文摘要：%'
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId]
  );
  const saved = rows[0]?.content.split('最近上下文摘要：')[1]?.trim();
  if (saved) return saved;
  return (await loadRecentSummary(db, sessionId, 4000)) || '（无可用消息）';
}

export async function abandonRecovery(
  deps: RecoveryDeps,
  sessionId: string
): Promise<CodeRecoveryDto> {
  const existing = await loadRecoveryRow(deps.db, sessionId);
  if (!existing) throw new Error('会话不存在');
  // R-10：已放弃时重复点击不再重复写摘要，但仍返回最新终态与摘要
  if (existing.recovery_status === 'reset_required') {
    const summary = await loadAbandonSummary(deps.db, sessionId);
    return { ...toRecoveryDto(existing), handoffSummary: summary };
  }
  // 摘要先在事务外读取，真正写入时在行锁内复核状态，双端同时放弃只生效一次
  const summary = await loadRecentSummary(deps.db, sessionId, 4000);
  const result = await deps.db.withTransaction(async (tx) => {
    const rows = await tx.query<{
      id: string;
      recovery_status: CodeRecoveryStatus;
    }>(
      `SELECT id, recovery_status FROM code_sessions WHERE id = $1 FOR UPDATE`,
      [sessionId]
    );
    const row = rows[0];
    if (!row) return { applied: false as const };
    if (row.recovery_status === 'reset_required') {
      return { applied: false as const };
    }
    await tx.query(
      `UPDATE code_sessions
          SET recovery_status = 'reset_required', recovery_error = NULL,
              recovery_batch = recovery_batch + 1,
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId]
    );
    await tx.query(
      `INSERT INTO code_messages (code_session_id, sender_type, content)
       VALUES ($1, 'system', $2)`,
      [
        sessionId,
        `已放弃恢复上次原生会话。最近上下文摘要：\n${summary || '（无可用消息）'}`,
      ]
    );
    return { applied: true as const };
  });
  if (!result.applied) {
    // 并发后进事务必须回读数据库最新终态，绝不能返回事务前旧 pending
    const latest = await loadRecoveryRow(deps.db, sessionId);
    if (!latest) throw new Error('会话不存在');
    const latestSummary = await loadAbandonSummary(deps.db, sessionId);
    return { ...toRecoveryDto(latest), handoffSummary: latestSummary };
  }
  const dto: CodeRecoveryDto = {
    sessionId,
    status: 'reset_required',
    error: null,
    accountHash: null,
    checkedAt: new Date().toISOString(),
    // R4/S-M03：给前端“放弃并新建”直接带入上下文
    handoffSummary: summary || '（无可用消息）',
  };
  deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
  return dto;
}
