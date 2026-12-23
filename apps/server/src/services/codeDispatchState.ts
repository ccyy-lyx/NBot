import type { DbContext, DbTx } from '../db/index.js';
import { ContextExclusionSnapshotSchema, type WorkflowItemId, type WorkflowSkillId } from '@nbot/shared';
import { contextExclusionError } from '../lib/errors.js';
import {
  invalidatePendingAttentionSources, recordRunAttention, settlePendingAttention, withAttentionWriteBatch, type AttentionChange,
} from './codeAttention.js';

const sessionGates = new WeakMap<DbContext, Map<string, Promise<void>>>();

/** 同一写入 Hub 内，所有会话派发状态变更共用这一串行入口。 */
export async function withCodeSessionDispatch<T>(db: DbContext, sessionId: string, work: () => Promise<T>): Promise<T> {
  let gates = sessionGates.get(db);
  if (!gates) {
    gates = new Map();
    sessionGates.set(db, gates);
  }
  const previous = gates.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  gates.set(sessionId, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (gates.get(sessionId) === current) gates.delete(sessionId);
  }
}

export function withCodeSessionDispatches<T>(db: DbContext, sessionIds: string[], work: () => Promise<T>): Promise<T> {
  return [...new Set(sessionIds)].sort().reduceRight<() => Promise<T>>(
    (next, id) => () => withCodeSessionDispatch(db, id, next), work
  )();
}

export function withCodeNodeAuthorization<T>(db: DbContext, nodeId: string, work: () => Promise<T>): Promise<T> {
  return withCodeSessionDispatch(db, `worker-authorization:${nodeId}`, work);
}

export interface CodeDispatchConnection {
  identity: object;
  nodeId: string;
  receiptStoreId: string | null;
  /** 与当前 socket 同快照的安装标识、排除能力；旧 Worker 为 null。 */
  installId?: string | null;
  contextProtocol?: 1 | null;
  /** S6：桌面设备连接的原安装、登录与版本快照；CLI 连接可缺省。 */
  channel?: 'cli' | 'desktop';
  connectionId?: string | null;
  ownerId?: string | null;
  sid?: string | null;
  revision?: number | null;
  loginGeneration?: string | null;
}

export interface CodeDispatchFrame {
  type: string;
  payload: Record<string, unknown>;
}

interface CodeDispatchTransport {
  isOnline(): boolean;
  isRunDispatchReady?(): boolean;
  getActiveNodeId?(): string | null;
  captureCodeDispatchConnection?(): CodeDispatchConnection | null;
  captureCodeControlConnection?(): CodeDispatchConnection | null;
  sendToWorker(type: string, payload: Record<string, unknown>): void;
  sendToCapturedWorker?(connection: CodeDispatchConnection, frame: CodeDispatchFrame): boolean;
  publishCodeAttention?(change: AttentionChange | undefined): void;
}

/** 只通过捕获时的同一 socket 发送；检查与发送之间不得有 await，连接变化返回 false。 */
export function sendToCapturedWorker(
  worker: CodeDispatchTransport, connection: CodeDispatchConnection, frame: CodeDispatchFrame
): boolean {
  if (worker.sendToCapturedWorker) return worker.sendToCapturedWorker(connection, frame);
  // 先同步序列化，再复核对齐同一连接身份；运行帧额外复核运行门，控制帧/收据探针沿用控制语义。
  JSON.stringify({ type: frame.type, payload: frame.payload });
  const isRun = frame.type === 'code.run_turn';
  const current = isRun ? captureCodeDispatchConnection(worker) : captureCodeControlConnection(worker);
  if (!current || current.identity !== connection.identity || current.nodeId !== connection.nodeId ||
      (current.installId ?? null) !== (connection.installId ?? null) ||
      current.receiptStoreId !== connection.receiptStoreId ||
      (current.contextProtocol ?? null) !== (connection.contextProtocol ?? null) ||
      (connection.channel && (current.channel ?? null) !== connection.channel) ||
      (connection.connectionId && (current.connectionId ?? null) !== connection.connectionId) ||
      (connection.ownerId && (current.ownerId ?? null) !== connection.ownerId) ||
      (connection.sid && (current.sid ?? null) !== connection.sid) ||
      (connection.revision != null && current.revision !== connection.revision) ||
      (connection.loginGeneration &&
        (current.loginGeneration ?? null) !== connection.loginGeneration) ||
      (isRun && worker.isRunDispatchReady && !worker.isRunDispatchReady())) return false;
  worker.sendToWorker(frame.type, frame.payload);
  return true;
}

function captureCodeControlConnection(worker: CodeDispatchTransport): CodeDispatchConnection | null {
  return worker.captureCodeControlConnection ? worker.captureCodeControlConnection() : captureCodeDispatchConnection(worker);
}

export function codeRunFrame(
  payload: Record<string, unknown>, connection: CodeDispatchConnection, dispatchSeq: string, stopEpoch: string
): Record<string, unknown> {
  return connection.receiptStoreId
    ? { ...payload, dispatchSeq, stopEpoch, receiptStoreId: connection.receiptStoreId }
    : payload;
}

export function captureCodeDispatchConnection(worker: CodeDispatchTransport): CodeDispatchConnection | null {
  if (worker.captureCodeDispatchConnection) return worker.captureCodeDispatchConnection();
  const nodeId = worker.getActiveNodeId?.();
  return worker.isOnline() && nodeId ? { identity: worker, nodeId, receiptStoreId: null } : null;
}

export interface CodeDispatchSlot extends Record<string, unknown> {
  id: string;
  project_id?: string;
  worker_node_id: string;
  status: string;
  archived_at: Date | string | null;
  stop_requested_at: Date | string | null;
  dispatch_seq: string | number;
  dispatch_stop_epoch: string | number | null;
  dispatch_stop_ack_epoch: string | number | null;
  dispatch_stop_run_id: string | null;
  active_dispatch_seq: string | number | null;
  active_dispatch_client_msg_id: string | null;
  active_run_id: string | null;
  legacy_dispatch_fenced_at: Date | string | null;
  recovery_status: string | null;
  provider_meta?: Record<string, unknown> | null;
  worktree_status: string;
  context_session_exclusions?: unknown;
  context_prefs_revision?: string | number | null;
}

export async function lockCodeDispatchSlot(tx: DbTx, sessionId: string): Promise<CodeDispatchSlot | undefined> {
  const [slot] = await tx.query<CodeDispatchSlot>(
    `SELECT s.*, p.worker_node_id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
      WHERE s.id = $1 FOR UPDATE OF s`, [sessionId]
  );
  return slot;
}

export function codeStopEpoch(slot: Pick<CodeDispatchSlot, 'dispatch_stop_epoch'>): string {
  return String(slot.dispatch_stop_epoch ?? 0);
}

export function codeStopPending(slot: CodeDispatchSlot): boolean {
  return codeStopEpoch(slot) !== String(slot.dispatch_stop_ack_epoch ?? 0);
}

export function codeDispatchBlocked(slot: CodeDispatchSlot): boolean {
  return Boolean(slot.archived_at) || codeStopPending(slot) || slot.worktree_status === 'creating' ||
    ['waiting_approval', 'waiting_subagent', 'interrupted_offline'].includes(slot.status) ||
    ['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required'].includes(slot.recovery_status ?? '') ||
    Boolean(slot.stop_requested_at && Date.now() - new Date(slot.stop_requested_at).getTime() < 15_000);
}

/** 冻结时只应用当前模式与技能实际可能附加的项目。已选路径保持保守保护，直到主人确认新范围。 */
export function applicableExclusionIds(ids: WorkflowItemId[], mode: unknown, skill: WorkflowSkillId): WorkflowItemId[] {
  if (mode === 'native' || mode === 'off' || skill === 'none') return [];
  return [...new Set(ids)].filter((id) => id.startsWith('project.hint:') ||
    (skill === 'auto' ? id === 'builtin.entry' : id === 'builtin.general' || id === `builtin.skill:${skill}`));
}

/** 快照是否带有效排除（非法存量也返回 true）；S9 由派发入口据此检查能力与范围。 */
export function hasFrozenContextExclusions(snapshot: unknown): boolean {
  if (snapshot == null) return false;
  const parsed = ContextExclusionSnapshotSchema.safeParse(snapshot);
  return !parsed.success || parsed.data.onceExcludedIds.length + parsed.data.sessionExcludedIds.length > 0;
}

/** 只校验快照结构；能力与范围在真正派发入队前由当前 Worker 连接决定。 */
export function requireContextDispatchReady(snapshot: unknown): void {
  if (snapshot == null) return;
  if (!ContextExclusionSnapshotSchema.safeParse(snapshot).success) {
    throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
  }
}

export const PENDING_SUBAGENT_STOP = '父会话已停止，正在结束子任务';
export const PENDING_DIRECT_SUBAGENT_STOP = '子会话已停止，正在结束本次任务';
export const PENDING_SUBAGENT_STOPS = [PENDING_SUBAGENT_STOP, PENDING_DIRECT_SUBAGENT_STOP];
export const EXPIRED_DISPATCH_RECEIPT = 'receipt_expired';

export interface CodeExpiredDispatchInput {
  clientMsgId: string;
  dispatchSeq: string;
  stopEpoch: string | null;
  runId: string | null;
}

/**
 * 已发布但因送达回执超期封口（receipt_expired）的输入仍可能在 Worker 执行，不能当作未启动。
 * 精确结束或停止证明只认：同一输入的终态轮次、明确未交外部助手证明，
 * 或该输入发布代际之后更高停止版本已获确认；过期封口自身写入的 interrupted 轮次与旧版本确认都不算。
 */
export function unprovenExpiredDispatchSql(sessionAlias: string, messageAlias: string): string {
  const s = sessionAlias;
  const m = messageAlias;
  return `(
    ${m}.dispatch_seq IS NOT NULL
    AND ${m}.dispatch_transport_state = '${EXPIRED_DISPATCH_RECEIPT}'
    AND NOT (
      COALESCE(${m}.context_delivery->'notSubmittedToAssistant'->>'v', '') = '1'
      AND ${m}.context_delivery->'notSubmittedToAssistant'->>'notSubmittedToAssistant' = 'true'
    )
    AND NOT EXISTS (
      SELECT 1 FROM code_turn_runs ended_run
      WHERE ended_run.code_session_id = ${m}.code_session_id
        AND ended_run.client_msg_id = ${m}.client_msg_id
        AND (ended_run.dispatch_seq IS NULL OR ended_run.dispatch_seq = ${m}.dispatch_seq)
        AND (${m}.dispatch_run_id IS NULL OR ended_run.run_id = ${m}.dispatch_run_id)
        AND ended_run.status IN ('done', 'error', 'aborted', 'failed', 'canceled', 'timeout', 'interrupted_offline')
    )
    AND NOT (
      ${m}.dispatch_stop_epoch IS NOT NULL
      AND COALESCE(${s}.dispatch_stop_epoch, 0) > ${m}.dispatch_stop_epoch
      AND COALESCE(${s}.dispatch_stop_ack_epoch, 0) >= COALESCE(${s}.dispatch_stop_epoch, 0)
    )
  )`;
}

/** 会话行已锁定时读取尚无精确停止证明的过期未知送达输入，并保留唯一可确认的 runId 与输入身份。 */
export async function findUnprovenExpiredCodeDispatches(tx: DbTx, sessionId: string): Promise<CodeExpiredDispatchInput[]> {
  const rows = await tx.query<{
    client_msg_id: string;
    dispatch_seq: string;
    dispatch_stop_epoch: string | number | null;
    run_id: string | null;
  }>(
    `SELECT m.client_msg_id, m.dispatch_seq::text AS dispatch_seq, m.dispatch_stop_epoch,
            COALESCE(
              m.dispatch_run_id,
              (SELECT CASE WHEN COUNT(DISTINCT r.run_id) = 1 THEN MIN(r.run_id) END
                 FROM code_turn_runs r
                WHERE r.code_session_id = m.code_session_id
                  AND r.client_msg_id = m.client_msg_id
                  AND (r.dispatch_seq IS NULL OR r.dispatch_seq = m.dispatch_seq))
            ) AS run_id
       FROM code_sessions s JOIN code_messages m ON m.code_session_id = s.id
      WHERE s.id = $1 AND ${unprovenExpiredDispatchSql('s', 'm')}
      ORDER BY m.dispatch_seq, m.client_msg_id, m.id
      FOR UPDATE OF m`, [sessionId]);
  const seen = new Set<string>();
  const inputs: CodeExpiredDispatchInput[] = [];
  for (const row of rows) {
    const key = `${row.client_msg_id}\u0000${row.dispatch_seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    inputs.push({
      clientMsgId: row.client_msg_id,
      dispatchSeq: row.dispatch_seq,
      stopEpoch: row.dispatch_stop_epoch == null ? null : String(row.dispatch_stop_epoch),
      runId: row.run_id,
    });
  }
  return inputs;
}

// 恢复的运输状态不属于对外的 provider 元数据。旧版本没有这个标记，仍按可能送达处理。
export const RECOVERY_DISPATCH_KEY = 'nbotRecoveryDispatch';
type RecoveryTransport = 'preparing' | 'call_pending' | 'settled';

export function recoveryTransport(slot: Pick<CodeDispatchSlot, 'provider_meta' | 'recovery_status'>): RecoveryTransport {
  const state = slot.provider_meta?.[RECOVERY_DISPATCH_KEY] as { state?: RecoveryTransport } | undefined;
  if (state?.state) return state.state;
  return slot.recovery_status === 'recovering' ? 'call_pending' : 'settled';
}

/** 级联标记写入后，子会话等待自己的停止事务，期间不能取得新的执行资格。 */
export async function hasPendingSubagentStop(tx: DbTx, sessionId: string): Promise<boolean> {
  return hasPendingSubagentStops(tx, [sessionId]);
}

/**
 * 子会话追问涉及上下文排除（携带冻结排除快照）或因排除不支持被阻断时，
 * 父会话不能绕过等待状态开启下一轮；常规无排除的 R8 追问仍按既有级联契约放行。
 */
export async function hasPendingChildFollowup(tx: DbTx, sessionId: string): Promise<boolean> {
  const [pending] = await tx.query(`SELECT q.id FROM code_subagent_runs r
    JOIN code_send_queue q ON q.code_session_id=r.child_session_id
    WHERE r.parent_session_id=$1 AND r.awaited AND r.status IN ('queued','running','waiting_approval','waiting_question')
      AND q.status IN ('queued','sending') AND q.client_msg_id NOT LIKE 'subagent-wake:%'
      AND (r.error_reason = 'CONTEXT_EXCLUSION_UNSUPPORTED' OR CASE
        WHEN q.context_exclusion_snapshot IS NULL THEN FALSE
        WHEN jsonb_typeof(q.context_exclusion_snapshot) = 'object'
          AND q.context_exclusion_snapshot->'v' = '1'::jsonb
          AND jsonb_typeof(q.context_exclusion_snapshot->'scopeKey') = 'string'
          AND q.context_exclusion_snapshot->>'scopeKey' ~ '^[0-9a-f]{64}$'
          AND q.context_exclusion_snapshot->'onceExcludedIds' = '[]'::jsonb
          AND q.context_exclusion_snapshot->'sessionExcludedIds' = '[]'::jsonb THEN FALSE
        ELSE TRUE END) LIMIT 1`, [sessionId]);
  return Boolean(pending);
}

export async function hasPendingSubagentStops(tx: DbTx, sessionIds: string[]): Promise<boolean> {
  if (sessionIds.length === 0) return false;
  const [pending] = await tx.query(
    `SELECT id FROM code_subagent_runs WHERE child_session_id=ANY($1::uuid[]) AND error_reason=ANY($2::text[])
       AND status IN ('queued','running','waiting_approval','waiting_question') LIMIT 1`, [sessionIds, PENDING_SUBAGENT_STOPS]
  );
  return Boolean(pending);
}

export async function hasPendingCodeTerminal(tx: DbTx, sessionId: string): Promise<boolean> {
  const [pending] = await tx.query(
    `SELECT terminal_seq FROM code_turn_runs WHERE code_session_id = $1
       AND terminal_seq IS NOT NULL AND terminal_processed_at IS NULL LIMIT 1`, [sessionId]
  );
  return Boolean(pending);
}

export interface CodeDispatchInput extends Record<string, unknown> {
  dispatch_seq: string | number | null;
  dispatch_stop_epoch: string | number | null;
  dispatch_reservation_id: string | null;
  dispatch_run_id: string | null;
  dispatch_transport_state: string | null;
  dispatch_receipt_store_id: string | null;
  dispatch_close_reason: string | null;
  dispatch_changed_at: Date | string | null;
  context_exclusion_snapshot?: unknown;
  context_delivery?: unknown;
  /** S6：原输入不可变归属（遗留行为空） */
  origin_data_epoch?: string | null;
  origin_owner_id?: string | null;
  origin_sid?: string | null;
  origin_permission_generation?: string | null;
  target_project_id?: string | null;
  target_node_id?: string | null;
  target_channel?: string | null;
  target_install_id?: string | null;
  target_revision?: number | string | null;
  target_desktop_sid?: string | null;
  target_login_generation?: string | number | null;
}

export async function readCodeDispatchInput(tx: DbTx, sessionId: string, clientMsgId: string): Promise<CodeDispatchInput | undefined> {
  const [input] = await tx.query<CodeDispatchInput>(
    `SELECT dispatch_seq, dispatch_stop_epoch, dispatch_reservation_id, dispatch_run_id, dispatch_transport_state,
            dispatch_receipt_store_id, dispatch_close_reason, dispatch_changed_at, context_exclusion_snapshot, context_delivery,
            origin_data_epoch::text AS origin_data_epoch, origin_owner_id::text AS origin_owner_id,
            origin_sid::text AS origin_sid, origin_permission_generation,
            target_project_id::text AS target_project_id, target_node_id::text AS target_node_id, target_channel,
            target_install_id::text AS target_install_id, target_revision,
            target_desktop_sid::text AS target_desktop_sid, target_login_generation::text AS target_login_generation
       FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2 FOR UPDATE`, [sessionId, clientMsgId]
  );
  return input;
}

type CloseReason = 'done' | 'error' | 'aborted' | 'superseded' | 'interrupted' | 'canceled';

export async function closeActiveCodeDispatch(tx: DbTx, sessionId: string, reason: CloseReason): Promise<void> {
  const [slot] = await tx.query<Pick<CodeDispatchSlot, 'active_dispatch_seq' | 'active_run_id' | 'active_dispatch_client_msg_id'>>(
    'SELECT active_dispatch_seq, active_run_id, active_dispatch_client_msg_id FROM code_sessions WHERE id = $1', [sessionId]
  );
  if (!slot) return;
  if (slot.active_dispatch_client_msg_id) {
    await tx.query(
      `UPDATE code_messages SET dispatch_close_reason = $4, dispatch_changed_at = NOW(), dispatch_reservation_id = NULL
         WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_seq = $3 AND dispatch_close_reason IS NULL`,
      [sessionId, slot.active_dispatch_client_msg_id, slot.active_dispatch_seq, reason]
    );
  } else if (slot.active_run_id) {
    await tx.query(
      `UPDATE code_messages m SET dispatch_close_reason = $3, dispatch_changed_at = NOW()
        WHERE m.code_session_id = $1 AND m.dispatch_close_reason IS NULL AND m.client_msg_id = (
          SELECT r.client_msg_id FROM code_turn_runs r WHERE r.code_session_id = $1 AND r.run_id = $2
        )`, [sessionId, slot.active_run_id, reason]
    );
  }
  if (slot.active_run_id) {
    await tx.query(
      `UPDATE code_turn_runs SET status = $3, ended_at = COALESCE(ended_at, NOW())
         WHERE code_session_id = $1 AND run_id = $2 AND status IN ('running', 'waiting_approval', 'waiting_question')`,
      [sessionId, slot.active_run_id, reason === 'canceled' ? 'aborted' : reason]
    );
  }
  await tx.query(
    `UPDATE code_sessions SET active_dispatch_seq = NULL, active_dispatch_client_msg_id = NULL, active_run_id = NULL
      WHERE id = $1`, [sessionId]
  );
}

/** 调用方已在 G 内锁 S，随后提交本轮身份才允许发送。 */
export async function publishCodeDispatch(
  tx: DbTx, sessionId: string, clientMsgId: string, stopEpoch: string, receiptStoreId: string | null
): Promise<string> {
  const input = await readCodeDispatchInput(tx, sessionId, clientMsgId);
  if (!input || input.dispatch_close_reason !== null) throw new Error('派发输入不存在或已关闭');
  if (input.context_exclusion_snapshot != null && !ContextExclusionSnapshotSchema.safeParse(input.context_exclusion_snapshot).success) {
    throw new Error('派发输入的排除快照无效');
  }
  // 已分配的世代只在证明从未调用且仍拥有水位时可重用。
  if (input.dispatch_seq !== null && (input.dispatch_transport_state !== 'not_called' ||
      input.dispatch_run_id || String(input.dispatch_stop_epoch) !== stopEpoch)) {
    throw new Error('不能重新发布已有派发世代的输入');
  }
  await closeActiveCodeDispatch(tx, sessionId, 'superseded');
  const [published] = await tx.query<{ dispatch_seq: string }>(
    `UPDATE code_sessions SET dispatch_seq = COALESCE($3::bigint, dispatch_seq + 1),
            active_dispatch_seq = COALESCE($3::bigint, dispatch_seq + 1), active_dispatch_client_msg_id = $2,
            status = 'running', updated_at = NOW()
      WHERE id = $1 AND ($3::bigint IS NULL OR (dispatch_seq = $3 AND COALESCE(dispatch_stop_epoch, 0) = $4))
      RETURNING dispatch_seq::text`, [sessionId, clientMsgId, input.dispatch_seq, stopEpoch]
  );
  if (!published) throw new Error('派发世代已被替换');
  await tx.query(
    `UPDATE code_messages SET dispatch_seq = $3, dispatch_stop_epoch = $4,
            dispatch_receipt_store_id = $5, dispatch_transport_state = 'call_pending',
            dispatch_reservation_id = NULL, dispatch_changed_at = NOW()
      WHERE code_session_id = $1 AND client_msg_id = $2`,
    [sessionId, clientMsgId, published.dispatch_seq, stopEpoch, receiptStoreId]
  );
  return published.dispatch_seq;
}

export async function recordCodeDispatchInvoked(
  db: DbTx, sessionId: string, clientMsgId: string, seq: string, stopEpoch: string
): Promise<void> {
  await db.query(
    `UPDATE code_messages SET dispatch_transport_state = 'invoked', dispatch_changed_at = NOW()
      WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_seq = $3 AND dispatch_stop_epoch = $4
        AND dispatch_transport_state = 'call_pending' AND dispatch_close_reason IS NULL`,
    [sessionId, clientMsgId, seq, stopEpoch]
  );
}

/** 首次发布后脱离连接，撤销当前槽位并保留该输入的世代与被替换的旧轮。 */
export async function markCodeDispatchNotCalled(
  tx: DbTx, sessionId: string, clientMsgId: string, seq: string, stopEpoch: string, canRetry: boolean,
  replaced?: Pick<CodeDispatchSlot, 'active_dispatch_seq' | 'active_dispatch_client_msg_id' | 'active_run_id'>
): Promise<AttentionChange | undefined> {
  const [changed] = await tx.query<{ id: string }>(
    `UPDATE code_messages SET dispatch_transport_state = 'not_called', dispatch_changed_at = NOW(),
            dispatch_close_reason = CASE WHEN $5 THEN NULL ELSE 'canceled' END
      WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_seq = $3 AND dispatch_stop_epoch = $4
        AND dispatch_transport_state = 'call_pending' AND dispatch_close_reason IS NULL RETURNING id`,
    [sessionId, clientMsgId, seq, stopEpoch, canRetry]
  );
  if (!changed) return;
  // B 尚未调用传输，Worker 也就没有机会用 B 接替 A。保留 A 的封口并单独要求本机确认退出。
  if (replaced && (replaced.active_run_id || replaced.active_dispatch_seq != null || replaced.active_dispatch_client_msg_id)) {
    const [interrupted] = await tx.query(
      `UPDATE code_sessions SET active_dispatch_seq = NULL, active_dispatch_client_msg_id = NULL, active_run_id = NULL,
              status = 'interrupted_offline', dispatch_stop_epoch = $4::bigint + 1, dispatch_stop_run_id = $5,
              legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()), recovery_batch = recovery_batch + 1,
              recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
              updated_at = NOW()
        WHERE id = $1 AND active_dispatch_client_msg_id = $2 AND active_dispatch_seq = $3
          AND COALESCE(dispatch_stop_epoch, 0) = $4 AND active_run_id IS NULL RETURNING id`,
      [sessionId, clientMsgId, seq, stopEpoch, replaced.active_run_id]
    );
    if (interrupted) {
      const batched = await withAttentionWriteBatch(tx, async () => {
        await invalidatePendingAttentionSources(tx, sessionId, 'offline');
        await recordRunAttention(tx, sessionId, 'disconnected', {
          dispatchSeq: replaced.active_dispatch_seq, runId: replaced.active_run_id,
        });
      });
      return batched.change;
    }
    return;
  }
  await tx.query(
    `UPDATE code_sessions SET active_dispatch_seq = NULL, active_dispatch_client_msg_id = NULL, active_run_id = NULL,
            status = 'idle', updated_at = NOW()
      WHERE id = $1 AND active_dispatch_client_msg_id = $2 AND active_dispatch_seq = $3
        AND COALESCE(dispatch_stop_epoch, 0) = $4 AND active_run_id IS NULL`, [sessionId, clientMsgId, seq, stopEpoch]
  );
}

export async function settleCodeStop(tx: DbTx, sessionId: string, stopEpoch: string, runId?: string | null): Promise<boolean> {
  const [row] = await tx.query<{ id: string }>(
    `UPDATE code_sessions SET dispatch_stop_ack_epoch = $2, dispatch_stop_run_id = NULL,
            provider_meta = COALESCE(provider_meta, '{}'::jsonb) || jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'settled')),
            status = CASE WHEN status='interrupted_offline' AND recovery_status='none'
              AND external_session_ref IS NULL THEN 'idle' ELSE status END, updated_at = NOW()
      WHERE id = $1 AND dispatch_stop_epoch = $2 AND dispatch_stop_epoch > COALESCE(dispatch_stop_ack_epoch, 0)
        AND (dispatch_stop_run_id IS NULL OR dispatch_stop_run_id = $3)
      RETURNING id`, [sessionId, stopEpoch, runId ?? null]
  );
  if (row) await closeActiveCodeDispatch(tx, sessionId, 'aborted');
  return Boolean(row);
}

export interface CodeStopResult {
  sessionId: string;
  epoch: string;
  runId: string | null;
  stopRequestedAt: Date | string | null;
  needsAck: boolean;
  workerNodeId: string;
  abortedApprovalIds: string[];
  closedQuestionIds: string[];
  canceledQueue: Array<{ id: string; client_msg_id: string; run_id: string | null; error: string }>;
  expiredInputs?: CodeExpiredDispatchInput[];
  attention?: AttentionChange;
}

/** 父停止与被取消批次一起提交。每个子会话随后单独取锁，重启也能按原记录继续收口。 */
export async function writeCodeStopWithCascade(tx: DbTx, sessionId: string, force: boolean) {
  if (!await lockCodeDispatchSlot(tx, sessionId)) return null;
  // 子任务取消也会锁账号版本。先锁子任务行，再结清收件箱，保持同一锁序。
  const targets = await tx.query<{ id: string }>(
    `WITH RECURSIVE tree AS (
       SELECT id FROM code_sessions WHERE id = $1
       UNION ALL SELECT s.id FROM code_sessions s JOIN tree t ON s.parent_session_id = t.id
     ), targets AS (
       SELECT r.id FROM code_subagent_runs r JOIN tree t ON t.id=r.child_session_id
         WHERE r.status IN ('queued','running','waiting_approval','waiting_question') ORDER BY r.id FOR UPDATE OF r
     )
     UPDATE code_subagent_runs r SET error_reason=CASE
          WHEN r.child_session_id=$1 AND r.error_reason IS DISTINCT FROM $2 THEN $3 ELSE $2 END,
          updated_at=NOW() FROM targets t
       WHERE r.id=t.id RETURNING r.id`, [sessionId, PENDING_SUBAGENT_STOP, PENDING_DIRECT_SUBAGENT_STOP]
  );
  const stop = await writeCodeDispatchStop(tx, sessionId, force);
  return stop && { ...stop, canceledRunIds: targets.map((target) => target.id) };
}

export async function writeCodeDispatchStop(tx: DbTx, sessionId: string, force: boolean,
  requireWorkerAck = false, projectsBeingRemoved = false): Promise<CodeStopResult | null> {
  const slot = await lockCodeDispatchSlot(tx, sessionId);
  if (!slot) return null;
  const alreadyPending = codeStopPending(slot);
  const epoch = alreadyPending ? codeStopEpoch(slot) : String(BigInt(codeStopEpoch(slot)) + 1n);
  const [lease] = await tx.query<{ id: string; client_msg_id: string; lease_transport_state: string | null }>(
    `SELECT id, client_msg_id, lease_transport_state FROM code_send_queue WHERE code_session_id = $1 AND status = 'sending'
      ORDER BY position, created_at, id LIMIT 1 FOR UPDATE`, [sessionId]
  );
  const active = slot.active_dispatch_client_msg_id
    ? await readCodeDispatchInput(tx, sessionId, slot.active_dispatch_client_msg_id) : undefined;
  // 过期未知送达的已发布输入仍需物理停止证据；已待确认的停止保留原版本与 runId，不中途改写。
  const expiredInputs = await findUnprovenExpiredCodeDispatches(tx, sessionId);
  const expiredRunIds = [...new Set(expiredInputs.flatMap(({ runId }) => runId ? [runId] : []))];
  const expiredRunId = expiredRunIds.length === 1 ? expiredRunIds[0]! : null;
  const runId = alreadyPending
    ? slot.dispatch_stop_run_id
    : slot.active_run_id ?? slot.dispatch_stop_run_id ?? expiredRunId;
  // 恢复 RPC 可能已经交给本机，此时没有活动槽也必须同步新停止版本。
  const recoveryState = recoveryTransport(slot);
  const needsAck = requireWorkerAck || alreadyPending || expiredInputs.length > 0 ||
    recoveryState === 'call_pending' || Boolean(runId || (active &&
    ['call_pending', 'invoked', 'acknowledged'].includes(active.dispatch_transport_state ?? '')) ||
    (lease && lease.lease_transport_state === null));

  const canceledQueue = await tx.query<CodeStopResult['canceledQueue'][number]>(
    `UPDATE code_send_queue SET status = 'canceled', error = '会话已停止', lease_token = NULL,
            attempts = GREATEST(0, attempts - CASE WHEN lease_transport_state = 'reserved' AND lease_mode = 'run' THEN 1 ELSE 0 END),
            lease_transport_state = NULL, lease_mode = NULL, updated_at = NOW()
      WHERE code_session_id = $1 AND (id = $2 OR client_msg_id = $3) AND status IN ('queued', 'sending')
      RETURNING id, client_msg_id, run_id, error`, [sessionId, lease?.id ?? null, slot.active_dispatch_client_msg_id]
  );
  await tx.query(
    `UPDATE code_messages SET dispatch_transport_state = 'unstarted', dispatch_close_reason = 'aborted',
            dispatch_changed_at = NOW(), dispatch_reservation_id = NULL
      WHERE code_session_id = $1 AND dispatch_close_reason IS NULL AND dispatch_seq IS NULL
        AND (dispatch_transport_state = 'reserved' OR client_msg_id = $2)`, [sessionId, lease?.client_msg_id ?? null]
  );
  const locallyConfirmed = !needsAck;
  if (locallyConfirmed) await closeActiveCodeDispatch(tx, sessionId, 'aborted');
  const [updated] = await tx.query<{ stop_requested_at: Date | string | null }>(
    `UPDATE code_sessions SET status = 'aborted', dispatch_stop_epoch = $2,
            dispatch_stop_ack_epoch = CASE WHEN $3 THEN dispatch_stop_ack_epoch ELSE $2::bigint END,
            dispatch_stop_run_id = $4, stop_requested_at = CASE WHEN $5 THEN NULL ELSE COALESCE(stop_requested_at, NOW()) END,
            provider_meta = CASE WHEN $7::boolean THEN provider_meta ||
              jsonb_build_object('${RECOVERY_DISPATCH_KEY}', jsonb_build_object('state', 'settled')) ELSE provider_meta END,
            legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
            recovery_batch = recovery_batch + CASE WHEN $6 THEN 1 ELSE 0 END,
            recovery_status = CASE WHEN recovery_status = 'recovering' THEN 'pending' ELSE recovery_status END,
            updated_at = NOW() WHERE id = $1 RETURNING stop_requested_at`,
    [sessionId, epoch, needsAck, runId, force, !alreadyPending, locallyConfirmed || recoveryState === 'preparing']
  );
  // 只中止仍有效的待决原单；截止点前的旧 pending 保持真实状态，不因停止被伪装成已决。
  const approvals = await tx.query<{ id: string }>(
    `UPDATE code_approvals a SET status = 'aborted', decided_at = NOW()
       FROM code_sessions s
      WHERE a.code_session_id = $1 AND s.id = a.code_session_id AND a.status = 'pending'
        AND (s.attention_archived_through_at IS NULL OR a.created_at > s.attention_archived_through_at)
      RETURNING a.id`, [sessionId]
  );
  const questions = await tx.query<{ id: string }>(`UPDATE code_questions q SET status = 'closed',
      closed_reason = '会话已中止，提问失效', answered_at = NOW()
    FROM code_sessions s
    WHERE q.code_session_id = $1 AND s.id = q.code_session_id AND q.status = 'pending'
      AND (s.attention_archived_through_at IS NULL OR q.created_at > s.attention_archived_through_at)
    RETURNING q.id`, [sessionId]);
  const abortedApprovalIds = approvals.map(({ id }) => id);
  const closedQuestionIds = questions.map(({ id }) => id);
  // 撤权会在同一事务级联删除事件，账号版本在整个项目处理结束后统一推进。
  let attention;
  if (!projectsBeingRemoved) {
    const batched = await withAttentionWriteBatch(tx, async () => {
      await settlePendingAttention(tx, sessionId, { approvalIds: abortedApprovalIds, questionIds: closedQuestionIds }, 'source_invalid');
      if (!alreadyPending) {
        await recordRunAttention(tx, sessionId, 'aborted', {
          dispatchSeq: slot.active_dispatch_seq, runId: slot.active_run_id,
        });
      }
    });
    attention = batched.change;
  }
  return { sessionId, epoch, runId, stopRequestedAt: updated.stop_requested_at, needsAck,
    workerNodeId: slot.worker_node_id, canceledQueue, abortedApprovalIds, closedQuestionIds,
    ...(expiredInputs.length ? { expiredInputs } : {}), attention };
}

export function sendCodeDispatchStop(
  worker: CodeDispatchTransport, result: Pick<CodeStopResult, 'sessionId' | 'epoch' | 'runId' | 'workerNodeId' | 'attention'>
): void {
  if (result.attention) worker.publishCodeAttention?.(result.attention);
  const connection = captureCodeControlConnection(worker);
  if (!connection || connection.nodeId !== result.workerNodeId) return;
  try {
    worker.sendToWorker('code.abort_session', {
      sessionId: result.sessionId, stopEpoch: result.epoch, ...(result.runId ? { runId: result.runId } : {}),
    });
  } catch {
    // 未确认版本仍在，由上线和定期对账继续同步。
  }
}

export function abortCodeDispatch(db: DbContext, worker: CodeDispatchTransport, sessionId: string, force: boolean) {
  return withCodeSessionDispatch(db, sessionId, async () => {
    const result = await db.withTransaction((tx) => writeCodeStopWithCascade(tx, sessionId, force));
    if (result) sendCodeDispatchStop(worker, result);
    return result;
  });
}

/** 同一安装重连或定时对账时，重送尚待本机确认的停止版本。 */
export async function retryCodeDispatchStops(db: DbContext, worker: CodeDispatchTransport): Promise<void> {
  const connection = captureCodeControlConnection(worker);
  if (!connection) return;
  const pending = await db.query<{ id: string }>(
    `SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
      WHERE p.worker_node_id = $1 AND s.archived_at IS NULL AND (
        s.dispatch_stop_epoch > COALESCE(s.dispatch_stop_ack_epoch, 0) OR
        (s.status='interrupted_offline' AND s.recovery_status='none' AND s.external_session_ref IS NULL
          AND COALESCE(s.dispatch_stop_epoch,0)=0 AND COALESCE(s.dispatch_stop_ack_epoch,0)=0))
      ORDER BY s.updated_at, s.id LIMIT 50`, [connection.nodeId]
  );
  for (const { id } of pending) await withCodeSessionDispatch(db, id, async () => {
    const stopped = await db.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, id);
      if (!slot || slot.archived_at || slot.worker_node_id !== connection.nodeId) return null;
      let epoch = codeStopEpoch(slot);
      if (!codeStopPending(slot)) {
        // 升级前的中断记录没有停止版本，向原安装确认后才可把队首恢复为空闲可派。
        if (epoch !== '0' || slot.status !== 'interrupted_offline' || slot.recovery_status !== 'none' || slot.external_session_ref) return null;
        await tx.query('UPDATE code_sessions SET dispatch_stop_epoch=1, updated_at=NOW() WHERE id=$1', [id]);
        epoch = '1';
      }
      return { sessionId: id, epoch, runId: slot.dispatch_stop_run_id, workerNodeId: slot.worker_node_id };
    });
    if (stopped) sendCodeDispatchStop(worker, stopped);
  });
}
