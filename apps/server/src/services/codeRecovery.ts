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
import { closeActiveCodeDispatch, hasPendingSubagentStop, RECOVERY_DISPATCH_KEY, recoveryTransport, withCodeSessionDispatch } from './codeDispatchState.js';
import { publishAttentionChange, resolveRunAttention, type AttentionChange } from './codeAttention.js';
import type { ClientHub } from '../ws/clientHub.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  loadCodeTurnSession,
  resolveEffectivePermission,
  resolveSessionWorkdir,
  sameCodeTurnSettings,
  type CodeMcpRuntimeConfig,
} from './codeTurnContext.js';

// 旧 Worker 在账号检查阶段使用固定回报，其他失败依旧需要等待执行结束的证据。
const LEGACY_RECOVERY_ACCOUNT_REJECTIONS = new Set([
  '无法校验 provider 账号',
  '缺少上次记录的 provider 账号指纹，需用户确认后继续',
  'provider 账号与上次不一致',
]);

export interface RecoveryWorkerHub {
  isOnline(): boolean;
  callWorkerRpc<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  /** R1：会话所属安装必须与当前在线节点一致 */
  getActiveNodeId?(): string | null;
  captureCodeDispatchConnection?(): { identity: object; nodeId: string; receiptStoreId?: string | null } | null;
  /** S7：按会话所属节点解析连接；CLI 或该节点的设备活连接。 */
  captureCodeDispatchConnectionForNode?(nodeId: string): {
    identity: object; nodeId: string; receiptStoreId?: string | null; channel?: string; installId?: string | null;
  } | null;
  callWorkerRpcForNode?<T>(
    nodeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    expectedIdentity?: object
  ): Promise<T>;
  /** S7：当前可恢复的在线节点（CLI 与已登记设备）。 */
  getOnlineNodeIds?(): string[];
}

export interface RecoveryClientHub extends Partial<Pick<ClientHub, 'sendCodeAttentionChanged'>> {
  broadcastToRole(role: 'owner', type: string, payload: unknown): void;
}

export interface RecoveryDeps {
  db: DbContext;
  workerHub: RecoveryWorkerHub;
  clientHub: RecoveryClientHub;
  mcp?: CodeMcpRuntimeConfig;
  onRecovered?: (sessionId: string) => Promise<void>;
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
  archived_at: Date | string | null;
  dispatch_seq: number | string;
  stop_epoch: string;
  stop_ack_epoch: string;
  provider_meta: Record<string, unknown>;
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
        s.recovery_checked_at, s.recovery_batch, p.worker_node_id, s.archived_at, s.dispatch_seq,
        COALESCE(s.dispatch_stop_epoch, 0)::text AS stop_epoch,
        COALESCE(s.dispatch_stop_ack_epoch, 0)::text AS stop_ack_epoch, s.provider_meta
   FROM code_sessions s
   LEFT JOIN authorized_projects p ON p.id = s.project_id`;

async function loadRecoveryRow(
  db: DbTx,
  sessionId: string,
  lock = false
): Promise<RecoverySessionRow | null> {
  const rows = await db.query<RecoverySessionRow>(
    `${RECOVERY_SELECT} WHERE s.id = $1${lock ? ' FOR UPDATE OF s' : ''}`,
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
  tx: DbTx,
  sessionId: string,
  previousStatus: CodeRecoveryStatus,
  error: string
): Promise<void> {
  if (previousStatus === 'recovery_failed') return;
  const summary = await loadRecentSummary(tx, sessionId, 2000);
  await tx.query(
    `INSERT INTO code_messages (code_session_id, sender_type, content)
     VALUES ($1, 'system', $2)`,
    [
      sessionId,
      `恢复原生会话失败：${error}\n崩溃前正在执行的工具结果未知，不会自动重放。可重试恢复或放弃后新建。\n最近上下文摘要：\n${summary || '（无可用消息）'}`,
    ]
  );
}

function hasRecoverySource(row: RecoverySessionRow): boolean {
  return !row.archived_at && ['interrupted_offline', 'failed', 'aborted'].includes(row.status) &&
    (row.status !== 'aborted' || ['pending', 'recovering', 'recovery_failed', 'recovery_blocked'].includes(row.recovery_status));
}

type RecoveryClaim =
  | { action: 'read' | 'notify'; dto: CodeRecoveryDto }
  | { action: 'resume'; row: RecoverySessionRow; previousStatus: CodeRecoveryStatus; connection: object;
      previousMayHaveStarted: boolean; receiptStoreId?: string | null };

/** 恢复与停止共用 G/S，领取时固定安装、批次和停止世代。 */
function claimRecovery(deps: RecoveryDeps, sessionId: string): Promise<RecoveryClaim> {
  return withCodeSessionDispatch(deps.db, sessionId, () => deps.db.withTransaction(async (tx) => {
    const row = await loadRecoveryRow(tx, sessionId, true);
    if (!row) throw new Error('会话不存在');
    if (!hasRecoverySource(row) || row.stop_epoch !== row.stop_ack_epoch ||
        ['recovering', 'recovered', 'reset_required'].includes(row.recovery_status) || await hasPendingSubagentStop(tx, sessionId)) {
      return { action: 'read', dto: toRecoveryDto(row) };
    }
    if (!deps.workerHub.isOnline() && !deps.workerHub.captureCodeDispatchConnectionForNode) {
      return { action: 'read', dto: { ...toRecoveryDto(row), error: '主力电脑离线，无法恢复' } };
    }
    let connection: { identity: object; nodeId: string; receiptStoreId?: string | null } | null = null;
    let wrongInstall = false;
    let offlineMessage: string | null = null;
    if (deps.workerHub.captureCodeDispatchConnectionForNode) {
      const targetNodeId = row.worker_node_id;
      connection = targetNodeId
        ? deps.workerHub.captureCodeDispatchConnectionForNode(targetNodeId)
        : null;
      if (!connection) {
        // 目标节点无活连接：设备绑定节点离线绝不写状态；旧单槽 CLI 若被另一安装占用则保留原 blocked 语义。
        const otherActive = deps.workerHub.captureCodeDispatchConnection?.();
        const [bound] = targetNodeId
          ? await tx.query('SELECT 1 FROM worker_device_bindings WHERE node_id = $1', [targetNodeId])
          : [];
        if (!bound && targetNodeId && otherActive && otherActive.nodeId !== targetNodeId) {
          wrongInstall = true;
        } else {
          offlineMessage = '目标电脑离线，无法恢复';
        }
      } else if (targetNodeId && connection.nodeId !== targetNodeId) {
        wrongInstall = true;
      }
    } else {
      if (!deps.workerHub.isOnline()) {
        return { action: 'read', dto: { ...toRecoveryDto(row), error: '主力电脑离线，无法恢复' } };
      }
      connection = deps.workerHub.captureCodeDispatchConnection?.() ?? null;
      if (deps.workerHub.captureCodeDispatchConnection && !connection) {
        return { action: 'read', dto: toRecoveryDto(row) };
      }
      const activeNodeId = connection?.nodeId ?? deps.workerHub.getActiveNodeId?.();
      wrongInstall = !activeNodeId || activeNodeId !== row.worker_node_id;
    }
    if (offlineMessage) {
      return { action: 'read', dto: { ...toRecoveryDto(row), error: offlineMessage } };
    }
    if (wrongInstall || !row.external_session_ref) {
      const status = wrongInstall ? 'recovery_blocked' : 'recovery_failed';
      const error = wrongInstall ? '该会话不属于当前在线的电脑，无法在此安装恢复' : '缺少原生会话引用，无法恢复';
      const [checked] = await tx.query<Pick<RecoverySessionRow, 'recovery_checked_at'>>(
        `UPDATE code_sessions SET recovery_status = $2, recovery_error = $3, recovery_checked_at = NOW(), updated_at = NOW()
          WHERE id = $1 RETURNING recovery_checked_at`, [sessionId, status, error]
      );
      if (!wrongInstall) await writeFailureNotice(tx, sessionId, row.recovery_status, error);
      return { action: 'notify', dto: toRecoveryDto({ ...row, ...checked, recovery_status: status, recovery_error: error }) };
    }
    const previousMayHaveStarted = recoveryTransport(row) === 'call_pending';
    const [updated] = await tx.query<Pick<RecoverySessionRow, 'recovery_batch' | 'recovery_checked_at'>>(
      `UPDATE code_sessions SET recovery_status = 'recovering', recovery_error = NULL,
          provider_meta = provider_meta || jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', $2::text)),
          recovery_batch = recovery_batch + 1, recovery_checked_at = NOW(), updated_at = NOW()
        WHERE id = $1 RETURNING recovery_batch, recovery_checked_at`,
      [sessionId, previousMayHaveStarted ? 'call_pending' : 'preparing']
    );
    return {
      action: 'resume', connection: connection?.identity ?? deps.workerHub, previousMayHaveStarted,
      receiptStoreId: connection?.receiptStoreId,
      previousStatus: row.recovery_status, row: { ...row, ...updated, recovery_status: 'recovering', recovery_error: null },
    };
  }));
}

function isCurrentRecovery(row: RecoverySessionRow | null, claim: RecoverySessionRow): row is RecoverySessionRow {
  return row !== null && hasRecoverySource(row) && row.recovery_status === 'recovering' &&
    String(row.recovery_batch) === String(claim.recovery_batch) && row.stop_epoch === claim.stop_epoch &&
    row.stop_ack_epoch === claim.stop_epoch && String(row.dispatch_seq) === String(claim.dispatch_seq) &&
    row.worker_node_id === claim.worker_node_id && row.external_session_ref === claim.external_session_ref;
}

/** 恢复结果、封口和用户提示同事务提交。旧批次不得清掉后来取得的活动槽。 */
function finalizeRecovery(
  deps: RecoveryDeps,
  claim: Extract<RecoveryClaim, { action: 'resume' }>,
  status: CodeRecoveryStatus,
  error: string | null,
  accountHash: string | null,
  confirmedNotStarted: boolean
): Promise<{ dto: CodeRecoveryDto; applied: boolean; attention?: AttentionChange }> {
  const sessionId = claim.row.id;
  return withCodeSessionDispatch(deps.db, sessionId, () => deps.db.withTransaction(async (tx) => {
    const row = await loadRecoveryRow(tx, sessionId, true);
    if (!row) throw new Error('会话不存在');
    if (!isCurrentRecovery(row, claim.row)) return { dto: toRecoveryDto(row), applied: false };
    if (status === 'recovered') {
      const stillConnected = deps.workerHub.captureCodeDispatchConnectionForNode
        ? Boolean(claim.row.worker_node_id &&
            deps.workerHub.captureCodeDispatchConnectionForNode(claim.row.worker_node_id)?.identity === claim.connection)
        : (deps.workerHub.captureCodeDispatchConnection?.()?.identity ?? deps.workerHub) === claim.connection;
      if (!stillConnected) {
        const [pending] = await tx.query<Pick<RecoverySessionRow, 'recovery_checked_at'>>(
          `UPDATE code_sessions SET recovery_status = 'pending', recovery_batch = recovery_batch + 1,
              provider_meta = provider_meta || jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'settled')),
              recovery_checked_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING recovery_checked_at`, [sessionId]
        );
        return { dto: toRecoveryDto({ ...row, ...pending, recovery_status: 'pending' }), applied: true };
      }
    }
    if (status === 'recovered') {
      await closeActiveCodeDispatch(tx, sessionId, 'interrupted');
      await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, 'system', $2)`, [
        sessionId, '已恢复上次原生会话；如崩溃时有工具正在执行，其结果未知且不会自动重放，请确认后再继续。',
      ]);
    } else if (status === 'recovery_failed') {
      await writeFailureNotice(tx, sessionId, claim.previousStatus, error ?? '恢复失败');
    }
    const [result] = await tx.query<Pick<RecoverySessionRow, 'id' | 'recovery_status' | 'recovery_error' | 'recovery_account_hash' | 'recovery_checked_at'>>(
      `UPDATE code_sessions SET recovery_status = $2::varchar, recovery_error = $3,
          recovery_account_hash = COALESCE($4, recovery_account_hash), recovery_checked_at = NOW(),
          provider_meta = CASE WHEN $2::varchar = 'recovered' OR $5::boolean THEN provider_meta ||
            jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'settled')) ELSE provider_meta END,
          status = CASE WHEN $2::varchar = 'recovered' AND status <> 'aborted' THEN 'idle' ELSE status END,
          legacy_dispatch_fenced_at = CASE WHEN $2::varchar = 'recovered' THEN COALESCE(legacy_dispatch_fenced_at, NOW()) ELSE legacy_dispatch_fenced_at END,
          updated_at = NOW() WHERE id = $1
        RETURNING id, recovery_status, recovery_error, recovery_account_hash, recovery_checked_at`,
      [sessionId, status, error, accountHash, confirmedNotStarted && !claim.previousMayHaveStarted]
    );
    const attention = status === 'recovered' ? await resolveRunAttention(tx, sessionId, row.dispatch_seq, 'recovered') : undefined;
    return { dto: toRecoveryDto(result), applied: true, attention };
  }));
}

export async function recoverSession(
  deps: RecoveryDeps,
  sessionId: string,
  options: { forceAccount?: boolean } = {}
): Promise<CodeRecoveryDto> {
  const claimed = await claimRecovery(deps, sessionId);
  if (claimed.action !== 'resume') {
    if (claimed.action === 'notify') {
      deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', claimed.dto);
    }
    return claimed.dto;
  }
  deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', toRecoveryDto(claimed.row));
  type ResumeResult = { status: 'recovered' | 'blocked' | 'failed'; reason?: string; accountHash?: string | null; notStarted?: boolean };
  let outcome: ResumeResult;
  let confirmedNotStarted = false;
  try {
    const session = await loadCodeTurnSession(deps.db, sessionId);
    if (!session) throw new Error('会话不存在');
    const clientMsgId = `recovery:${sessionId}`;
    const payload = await buildCodeRunTurnPayload(deps.db, session, {
      content: '', workflowSkill: session.active_workflow_skill, attachments: [], clientMsgId,
      mcpServers: buildCodeMcpServers(deps.mcp, sessionId, clientMsgId),
    });
    const started = await withCodeSessionDispatch(deps.db, sessionId, async () => {
      const targetNodeId = claimed.row.worker_node_id;
      const connected = () => deps.workerHub.captureCodeDispatchConnectionForNode
        ? Boolean(targetNodeId &&
            deps.workerHub.captureCodeDispatchConnectionForNode(targetNodeId)?.identity === claimed.connection)
        : deps.workerHub.isOnline() &&
          (deps.workerHub.captureCodeDispatchConnection?.()?.identity ?? deps.workerHub) === claimed.connection;
      const current = await deps.db.withTransaction(async (tx) => {
        const row = await loadRecoveryRow(tx, sessionId, true);
        if (!isCurrentRecovery(row, claimed.row)) return row;
        if (await hasPendingSubagentStop(tx, sessionId)) return null;
        if (!connected()) return null;
        const updated = await loadCodeTurnSession(tx, sessionId);
        if (!updated || !sameCodeTurnSettings(session, updated) ||
            payload.permissionMode !== await resolveEffectivePermission(tx, sessionId) ||
            payload.cwd !== await resolveSessionWorkdir(tx, sessionId)) {
          throw new Error('恢复期间会话设置已变化，请重新恢复');
        }
        // 写入发送边界后调用即视为可能送达。若这次确认未调用，只能恢复到写入前的证据状态。
        const [sending] = await tx.query<{ provider_meta: Record<string, unknown> }>(
          `UPDATE code_sessions SET provider_meta = provider_meta ||
              jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'call_pending'))
            WHERE id=$1 AND recovery_batch=$2 AND recovery_status='recovering' RETURNING provider_meta`,
          [sessionId, claimed.row.recovery_batch]
        );
        if (!sending) return null;
        return row;
      });
      if (!current) throw new Error('会话不存在');
      if (!isCurrentRecovery(current, claimed.row)) return { dto: toRecoveryDto(current) };
      if (!connected()) {
        if (recoveryTransport(current) === 'preparing') {
          await deps.db.query(`UPDATE code_sessions SET provider_meta = provider_meta ||
            jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'preparing'))
            WHERE id=$1 AND recovery_batch=$2 AND recovery_status='recovering'`, [sessionId, current.recovery_batch]);
        }
        throw new Error('Worker 连接已变更，需重新恢复');
      }
      const resumeParams = {
        ...payload,
        externalRef: current.external_session_ref,
        forceAccount: options.forceAccount === true,
        expectedAccountHash: current.recovery_account_hash,
        stopEpoch: current.stop_epoch,
        ...(claimed.receiptStoreId ? { receiptStoreId: claimed.receiptStoreId, stopAckEpoch: current.stop_ack_epoch } : {}),
      };
      // 指向会话所属原节点；CLI 保持三参调用形状，设备连接由 Hub 按节点路由。
      const reply = deps.workerHub.callWorkerRpcForNode && current.worker_node_id
        ? deps.workerHub.callWorkerRpcForNode<ResumeResult>(
            current.worker_node_id, 'code.recovery.resume', resumeParams, 90_000
          )
        : deps.workerHub.callWorkerRpc<ResumeResult>('code.recovery.resume', resumeParams, 90_000);
      return { reply };
    });
    if (started.dto) return started.dto;
    outcome = await started.reply;
    confirmedNotStarted = outcome.notStarted === true || (outcome.status === 'blocked' &&
      LEGACY_RECOVERY_ACCOUNT_REJECTIONS.has(outcome.reason ?? ''));
  } catch (error) {
    outcome = { status: 'failed', reason: error instanceof Error ? error.message.slice(0, 2000) : '恢复失败' };
  }
  const status = outcome.status === 'recovered' ? 'recovered' : outcome.status === 'blocked' ? 'recovery_blocked' : 'recovery_failed';
  const result = await finalizeRecovery(deps, claimed, status, outcome.reason ?? null, outcome.accountHash ?? null, confirmedNotStarted);
  publishAttentionChange(deps.clientHub, result.attention);
  if (result.applied) deps.clientHub.broadcastToRole('owner', 'code.recovery.updated', result.dto);
  if (result.applied && result.dto.status === 'recovered') await deps.onRecovered?.(sessionId);
  return result.dto;
}

export async function recoverPendingSessions(
  deps: RecoveryDeps,
  limit = 5,
  onlyNodeIds?: string[]
): Promise<number> {
  const pageSize = Math.max(1, Math.min(20, Math.floor(limit)));
  let activeNodeIds: string[];
  if (deps.workerHub.getOnlineNodeIds) {
    activeNodeIds = onlyNodeIds ?? deps.workerHub.getOnlineNodeIds();
    // 明确限定节点时只恢复该节点，但必须仍是当前在线连接。
    if (onlyNodeIds) {
      const online = new Set(deps.workerHub.getOnlineNodeIds());
      activeNodeIds = onlyNodeIds.filter((nodeId) => online.has(nodeId));
    }
  } else {
    if (!deps.workerHub.isOnline()) return 0;
    const activeNodeId = deps.workerHub.getActiveNodeId?.() ?? null;
    if (!activeNodeId) return 0;
    activeNodeIds = [activeNodeId];
  }
  if (!activeNodeIds.length) return 0;
  let recovered = 0;
  let processed = 0;
  for (const activeNodeId of activeNodeIds) {
    // 分页处理，避免一次上线只恢复第一页导致其余 pending 会话长期不可派发
    while (processed < 50) {
      const rows = await deps.db.query<{ id: string }>(
        `SELECT s.id
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.external_session_ref IS NOT NULL
            AND s.archived_at IS NULL
            AND s.status IN ('interrupted_offline', 'failed', 'aborted')
            AND COALESCE(s.dispatch_stop_epoch, 0) = COALESCE(s.dispatch_stop_ack_epoch, 0)
            AND p.worker_node_id = $2
            AND (
              s.recovery_status = 'pending'
              OR (s.recovery_status = 'none' AND s.status IN ('interrupted_offline', 'failed'))
            )
          ORDER BY s.updated_at ASC, s.id ASC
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
  const result = await withCodeSessionDispatch(deps.db, sessionId, () => deps.db.withTransaction(async (tx) => {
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
              legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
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
  }));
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
