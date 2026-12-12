/**
 * B2-4：原生会话恢复（Hub 侧）。
 * 只 resume 原生会话，不重发上一轮、不重放工具。
 */
import type { CodeRecoveryDto, CodeRecoveryStatus } from '@nbot/shared';
import type { DbContext } from '../db/index.js';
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
  id: string;
  title: string;
  status: string;
  external_session_ref: string | null;
  recovery_status: CodeRecoveryStatus;
  recovery_error: string | null;
  recovery_account_hash: string | null;
  recovery_checked_at: Date | string | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function toRecoveryDto(row: RecoverySessionRow): CodeRecoveryDto {
  return {
    sessionId: row.id,
    status: row.recovery_status ?? 'none',
    error: row.recovery_error,
    accountHash: row.recovery_account_hash,
    checkedAt: toIso(row.recovery_checked_at),
  };
}

async function loadRecoveryRow(
  db: DbContext,
  sessionId: string
): Promise<RecoverySessionRow | null> {
  const rows = await db.query<RecoverySessionRow & Record<string, unknown>>(
    `SELECT id, title, status, external_session_ref, recovery_status,
            recovery_error, recovery_account_hash, recovery_checked_at
       FROM code_sessions WHERE id = $1`,
    [sessionId]
  );
  return rows[0] ?? null;
}

/** 最近消息摘要；用于失败/放弃时接力上下文，不重放工具 */
async function loadRecentSummary(
  db: DbContext,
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

export async function recoverSession(
  deps: RecoveryDeps,
  sessionId: string,
  options: { forceAccount?: boolean } = {}
): Promise<CodeRecoveryDto> {
  const row = await loadRecoveryRow(deps.db, sessionId);
  if (!row) throw new Error('会话不存在');
  // R-10：已恢复会话重复确认/重试不再触发 resume
  if (row.recovery_status === 'recovered') {
    return toRecoveryDto(row);
  }
  if (!row.external_session_ref) {
    await deps.db.query(
      `UPDATE code_sessions
          SET recovery_status = 'recovery_failed',
              recovery_error = '缺少原生会话引用，无法恢复',
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId]
    );
    await writeFailureNotice(
      deps,
      sessionId,
      row.recovery_status,
      '缺少原生会话引用，无法恢复'
    );
    return toRecoveryDto({
      ...row,
      recovery_status: 'recovery_failed',
      recovery_error: '缺少原生会话引用，无法恢复',
      recovery_checked_at: new Date(),
    });
  }
  if (!deps.workerHub.isOnline()) {
    await deps.db.query(
      `UPDATE code_sessions
          SET recovery_status = 'recovery_failed',
              recovery_error = '主力电脑离线，无法恢复',
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId]
    );
    await writeFailureNotice(
      deps,
      sessionId,
      row.recovery_status,
      '主力电脑离线，无法恢复'
    );
    return toRecoveryDto({
      ...row,
      recovery_status: 'recovery_failed',
      recovery_error: '主力电脑离线，无法恢复',
    });
  }
  await deps.db.query(
    `UPDATE code_sessions
        SET recovery_status = 'recovering', recovery_error = NULL,
            recovery_checked_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [sessionId]
  );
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
        externalRef: row.external_session_ref,
        forceAccount: options.forceAccount === true,
        expectedAccountHash: row.recovery_account_hash,
      },
      90_000
    );
    const status: CodeRecoveryStatus =
      result.status === 'recovered'
        ? 'recovered'
        : result.status === 'blocked'
          ? 'recovery_blocked'
          : 'recovery_failed';
    await deps.db.query(
      `UPDATE code_sessions
          SET recovery_status = $2, recovery_error = $3,
              recovery_account_hash = COALESCE($4, recovery_account_hash),
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId, status, result.reason ?? null, result.accountHash ?? null]
    );
    if (status === 'recovered') {
      await deps.db.query(
        `UPDATE code_sessions SET status = 'idle', updated_at = NOW()
          WHERE id = $1`,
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
        row.recovery_status,
        result.reason ?? '恢复失败'
      );
    }
    const dto: CodeRecoveryDto = {
      sessionId,
      status,
      error: result.reason ?? null,
      accountHash: result.accountHash ?? row.recovery_account_hash,
      checkedAt: new Date().toISOString(),
    };
    deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
    return dto;
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 2000) : '恢复失败';
    await deps.db.query(
      `UPDATE code_sessions
          SET recovery_status = 'recovery_failed', recovery_error = $2,
              recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId, message]
    );
    await writeFailureNotice(deps, sessionId, row.recovery_status, message);
    const dto: CodeRecoveryDto = {
      sessionId,
      status: 'recovery_failed',
      error: message,
      accountHash: row.recovery_account_hash,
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
  const rows = await deps.db.query<{ id: string }>(
    `SELECT id FROM code_sessions
      WHERE external_session_ref IS NOT NULL
        AND status IN ('interrupted_offline', 'failed')
        AND recovery_status NOT IN ('recovered', 'recovering')
      ORDER BY updated_at ASC
      LIMIT $1`,
    [limit]
  );
  let recovered = 0;
  for (const row of rows) {
    const dto = await recoverSession(deps, row.id).catch(() => null);
    if (dto?.status === 'recovered') recovered += 1;
  }
  return recovered;
}

export async function abandonRecovery(
  deps: RecoveryDeps,
  sessionId: string
): Promise<CodeRecoveryDto> {
  const existing = await loadRecoveryRow(deps.db, sessionId);
  if (!existing) throw new Error('会话不存在');
  // R-10：已放弃时重复点击不再重复写摘要
  if (existing.recovery_status === 'reset_required') {
    return toRecoveryDto(existing);
  }
  const summary = await loadRecentSummary(deps.db, sessionId);
  await deps.db.query(
    `INSERT INTO code_messages (code_session_id, sender_type, content)
     VALUES ($1, 'system', $2)`,
    [
      sessionId,
      `已放弃恢复上次原生会话。最近上下文摘要：\n${summary || '（无可用消息）'}`,
    ]
  );
  await deps.db.query(
    `UPDATE code_sessions
        SET recovery_status = 'reset_required', recovery_checked_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [sessionId]
  );
  const dto: CodeRecoveryDto = {
    sessionId,
    status: 'reset_required',
    error: null,
    accountHash: null,
    checkedAt: new Date().toISOString(),
  };
  deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', dto);
  return dto;
}
