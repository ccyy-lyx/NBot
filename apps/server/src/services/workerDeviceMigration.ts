/**
 * 桌面端内置 Worker 遗留输入迁移与恢复隔离服务（apps/server，M3/S13）
 * 职责：
 * 1) 0057→0058（含保表回退后再升级）时，把所有“原归属缺任一适用字段”的未决旧输入持久标记
 *    `legacy_unbound`，按证据分流为「已停 / 确认未发 / 未确认」并写入台账；
 * 2) 对确认未发与未确认的旧队列行以 0057 可识别的既有终态 `canceled` 封口，保留正文、原去重键与
 *    执行证据；可能已发者同时为原会话建立防重跑门；
 * 3) 备份恢复在隔离目标提交前调用同一分类器，并对保留原归属但已过数据代的待核对输入作同等隔离。
 * 约束：分类器幂等；只读既有列判断，不改写原归属字段；不记录秘密。
 */
import type { DbContext, DbTx } from '../db/index.js';

/** 原归属失效但证据证明尚未交接时的取消原因（与派发器共用同一文案）。 */
export const OWNERSHIP_INVALID_CANCEL_REASON =
  '原提交身份或目标电脑登录已失效，任务已取消，请重新提交新任务';

/** 原归属失效且可能已交接时禁止重派的原因（保留正文、原键与运输证据）。 */
export const OWNERSHIP_POSSIBLY_SENT_REASON =
  '原提交身份或目标电脑登录已失效，任务可能已执行，已禁止重派，等待核对执行结果';

/** 0057 遗留输入：可信原生行确认从未发出时的队列封口原因。 */
export const LEGACY_UNBOUND_UNSENT_REASON = '归属不明，未发出（升级时未发出）';

/** 0057 遗留输入：可能已发或无法证明未发时的队列封口原因。 */
export const LEGACY_UNBOUND_UNCONFIRMED_REASON = '禁止重派，先前执行结果未确认';

/** 0057 遗留输入：已有终态/取消事实但队列仍停在可领取态时的封口原因。 */
export const LEGACY_UNBOUND_TERMINAL_SEAL_REASON = '旧输入已有终态或取消记录，已封口，不再重派';

/** 原输入不可变归属列的完整清单（与 0058 检查约束一致：全空代表遗留未归属）。 */
const OWNERSHIP_COLUMNS = [
  'origin_data_epoch',
  'origin_owner_id',
  'origin_sid',
  'origin_permission_generation',
  'target_project_id',
  'target_node_id',
  'target_channel',
  'target_install_id',
  'target_revision',
  'target_desktop_sid',
  'target_login_generation',
] as const;

function allOwnershipNullSql(alias: string): string {
  return OWNERSHIP_COLUMNS.map((column) => `${alias}.${column} IS NULL`).join(' AND ');
}

const TERMINAL_RUN_STATUSES = new Set([
  'done',
  'error',
  'aborted',
  'failed',
  'canceled',
  'timeout',
  'interrupted',
  'interrupted_offline',
  'superseded',
]);

export interface HandoffEvidenceInput {
  dispatch_seq?: string | number | null;
  dispatch_transport_state?: string | null;
  dispatch_run_id?: string | null;
}

export interface QueueHandoffEvidence {
  run_id?: string | null;
  lease_transport_state?: string | null;
  attempts?: string | number | null;
  status?: string | null;
}

/**
 * 判断输入是否可能已交接给 Worker。
 * 仅当持久证据明确表明从未调用传输时返回 not_handed_off；其余未知/已发布状态保守按 possibly_sent。
 */
export function ownedInputHandoffState(
  input: HandoffEvidenceInput | undefined,
  queue?: QueueHandoffEvidence | undefined
): 'not_handed_off' | 'possibly_sent' {
  const state = input?.dispatch_transport_state ?? null;
  const seq = input?.dispatch_seq ?? null;
  if (input?.dispatch_run_id) return 'possibly_sent';
  if (state === 'call_pending' || state === 'invoked' || state === 'acknowledged') {
    return 'possibly_sent';
  }
  if (seq !== null && state === null) return 'possibly_sent';
  if (seq !== null && state === 'not_called') {
    return 'not_handed_off';
  }
  if (
    seq === null &&
    (state === null || state === 'unstarted' || state === 'reserved' || state === 'not_called')
  ) {
    if (queue) {
      if (queue.run_id) return 'possibly_sent';
      if (
        queue.lease_transport_state === 'call_pending' ||
        queue.lease_transport_state === 'invoked'
      ) {
        return 'possibly_sent';
      }
      // 旧记录缺少运输状态且有领取痕迹：按未知处理。
      if (queue.lease_transport_state == null && Number(queue.attempts ?? 0) > 0 && state == null) {
        return 'possibly_sent';
      }
    }
    return 'not_handed_off';
  }
  return 'possibly_sent';
}

/**
 * 原归属失效且证据证明从未交接时，条件封口队列项一次。
 * 保留正文与原键：只在状态仍为 queued/sending、run_id 为空且消息无调用痕迹时更新。
 */
export async function cancelUnsentQueueDispatchTx(
  tx: DbTx,
  input: { queueId: string; sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const reason = input.reason ?? OWNERSHIP_INVALID_CANCEL_REASON;
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_send_queue q
        SET status = 'canceled', error = $4, lease_token = NULL, lease_transport_state = NULL,
            lease_mode = NULL, updated_at = NOW()
      WHERE q.id = $1::uuid AND q.code_session_id = $2::uuid AND q.client_msg_id = $3
        AND q.status IN ('queued', 'sending') AND q.run_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM code_messages m
           WHERE m.code_session_id = q.code_session_id AND m.client_msg_id = q.client_msg_id
             AND (m.dispatch_transport_state IN ('call_pending', 'invoked', 'acknowledged')
                  OR (m.dispatch_seq IS NOT NULL AND m.dispatch_transport_state IS NULL)
                  OR m.dispatch_run_id IS NOT NULL)
        )
      RETURNING q.id`,
    [input.queueId, input.sessionId, input.clientMsgId, reason]
  );
  if (!canceled) return false;
  // 原消息同键保留：仅封口从未交接的预占，不删除正文。
  await tx.query(
    `UPDATE code_messages
        SET dispatch_close_reason = 'canceled', dispatch_reservation_id = NULL, dispatch_changed_at = NOW()
      WHERE code_session_id = $1::uuid AND client_msg_id = $2
        AND dispatch_close_reason IS NULL AND dispatch_run_id IS NULL
        AND dispatch_transport_state IN ('reserved', 'unstarted', 'not_called')
        AND (dispatch_seq IS NULL OR dispatch_transport_state = 'not_called')`,
    [input.sessionId, input.clientMsgId]
  );
  return true;
}

/**
 * 归属失效且可能已交接时禁止重派：保留队列正文、原键和运输证据（消息行不改），
 * 仅把队列项条件封为取消以释放后续合法输入，等待补证核对原执行结果。
 */
export async function cancelPossiblySentQueueDispatchTx(
  tx: DbTx,
  input: { queueId: string; sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const reason = input.reason ?? OWNERSHIP_POSSIBLY_SENT_REASON;
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_send_queue
        SET status = 'canceled', error = $4, lease_token = NULL, lease_transport_state = NULL,
            lease_mode = NULL, updated_at = NOW()
      WHERE id = $1::uuid AND code_session_id = $2::uuid AND client_msg_id = $3
        AND status IN ('queued', 'sending')
      RETURNING id`,
    [input.queueId, input.sessionId, input.clientMsgId, reason]
  );
  if (!canceled) return false;
  await fenceSessionForPossiblySentTx(tx, {
    sessionId: input.sessionId,
    clientMsgId: input.clientMsgId,
  });
  return true;
}

/** S9/S13：可能已发的旧输入为原会话建立待确认停止版本与防重跑门。 */
async function fenceSessionForPossiblySentTx(
  tx: DbTx,
  input: { sessionId: string; clientMsgId: string }
): Promise<void> {
  await tx.query(
    `UPDATE code_sessions s
        SET dispatch_stop_epoch = CASE
              WHEN COALESCE(s.dispatch_stop_epoch, 0) > COALESCE(s.dispatch_stop_ack_epoch, 0)
                THEN s.dispatch_stop_epoch
              ELSE COALESCE(s.dispatch_stop_epoch, 0) + 1
            END,
            dispatch_stop_run_id = COALESCE(
              s.dispatch_stop_run_id,
              s.active_run_id,
              (SELECT m.dispatch_run_id
                 FROM code_messages m
                WHERE m.code_session_id = s.id AND m.client_msg_id = $2
                LIMIT 1),
              (SELECT r.run_id
                 FROM code_turn_runs r
                WHERE r.code_session_id = s.id
                  AND r.client_msg_id = $2
                ORDER BY r.started_at DESC
                LIMIT 1)
            ),
            legacy_dispatch_fenced_at = COALESCE(s.legacy_dispatch_fenced_at, NOW()),
            updated_at = NOW()
      WHERE s.id = $1::uuid`,
    [input.sessionId, input.clientMsgId]
  );
}

/**
 * 直发预占在从未交接时因原归属失效条件封口一次：保留正文与原键，供同键入队去重与用户新键重提。
 */
export async function cancelUnsentDirectInputTx(
  tx: DbTx,
  input: { sessionId: string; clientMsgId: string; reason?: string }
): Promise<boolean> {
  const [canceled] = await tx.query<{ id: string }>(
    `UPDATE code_messages
        SET dispatch_close_reason = 'canceled', dispatch_reservation_id = NULL,
            dispatch_transport_state = CASE WHEN dispatch_transport_state = 'reserved'
              THEN 'not_called' ELSE dispatch_transport_state END,
            dispatch_changed_at = NOW()
      WHERE code_session_id = $1::uuid AND client_msg_id = $2
        AND dispatch_close_reason IS NULL AND dispatch_run_id IS NULL
        AND dispatch_transport_state IN ('reserved', 'unstarted', 'not_called')
        AND (dispatch_seq IS NULL OR dispatch_transport_state = 'not_called')
      RETURNING id`,
    [input.sessionId, input.clientMsgId]
  );
  return Boolean(canceled);
}

export interface LegacyMigrationSummary {
  skipped: boolean;
  scanned: number;
  alreadyStopped: number;
  confirmedUnsent: number;
  unconfirmed: number;
  sealedQueues: number;
}

const EMPTY_SUMMARY: LegacyMigrationSummary = {
  skipped: false,
  scanned: 0,
  alreadyStopped: 0,
  confirmedUnsent: 0,
  unconfirmed: 0,
  sealedQueues: 0,
};

/** 0058 迁移是否已提供 S13 结构（旧库尚未升级到含 S13 的 0058 时跳过）。 */
export async function isLegacyMigrationSchemaReady(
  db: DbContext | DbTx
): Promise<boolean> {
  const [row] = await db.query<{
    ledger: string | null;
    queue_col: boolean;
    message_col: boolean;
  }>(
    `SELECT to_regclass('public.worker_device_input_migration_ledger')::text AS ledger,
            EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'code_send_queue'
                       AND column_name = 'legacy_unbound') AS queue_col,
            EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'code_messages'
                       AND column_name = 'legacy_unbound') AS message_col`
  );
  return Boolean(row?.ledger && row.queue_col && row.message_col);
}

interface QueueRecord {
  id: string;
  code_session_id: string;
  client_msg_id: string;
  status: string;
  attempts: number;
  lease_version: string | number;
  last_attempt_at: Date | string | null;
  lease_token: string | null;
  lease_transport_state: string | null;
  lease_mode: string | null;
  run_id: string | null;
  worker_ack_at: Date | string | null;
  last_receipt_probe_at: Date | string | null;
  last_error: string | null;
  error: string | null;
  legacy_unbound: boolean;
  origin_owned: boolean;
}

interface MessageRecord {
  id: string;
  code_session_id: string;
  client_msg_id: string;
  sender_type: string;
  dispatch_seq: string | number | null;
  dispatch_transport_state: string | null;
  dispatch_reservation_id: string | null;
  dispatch_run_id: string | null;
  dispatch_receipt_store_id: string | null;
  dispatch_close_reason: string | null;
  legacy_unbound: boolean;
  origin_owned: boolean;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
}

function buildEvidence(
  queue: QueueRecord | undefined,
  message: MessageRecord | undefined,
  runs: Array<Record<string, unknown>>,
  session: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    queue: queue
      ? {
          status: queue.status,
          attempts: Number(queue.attempts ?? 0),
          leaseVersion: Number(queue.lease_version ?? 0),
          lastAttemptAt: iso(queue.last_attempt_at),
          hasLeaseToken: queue.lease_token != null,
          leaseTransportState: queue.lease_transport_state,
          leaseMode: queue.lease_mode,
          runId: queue.run_id,
          workerAckAt: iso(queue.worker_ack_at),
          lastReceiptProbeAt: iso(queue.last_receipt_probe_at),
          lastError: queue.last_error,
          error: queue.error,
        }
      : null,
    message: message
      ? {
          transportState: message.dispatch_transport_state,
          dispatchSeq: message.dispatch_seq == null ? null : String(message.dispatch_seq),
          runId: message.dispatch_run_id,
          hasReservation: message.dispatch_reservation_id != null,
          hasReceiptStore: message.dispatch_receipt_store_id != null,
          closeReason: message.dispatch_close_reason,
        }
      : null,
    runs: runs.map((run) => ({
      runId: run.run_id ?? null,
      status: run.status ?? null,
      dispatchSeq: run.dispatch_seq == null ? null : String(run.dispatch_seq),
      terminalSeq: run.terminal_seq == null ? null : String(run.terminal_seq),
      ended: run.ended_at != null,
    })),
    session: session
      ? {
          status: session.status ?? null,
          hasActiveRun: session.active_run_id != null,
          activeDispatchClientMsgId: session.active_dispatch_client_msg_id ?? null,
          stopEpoch: session.dispatch_stop_epoch == null ? null : String(session.dispatch_stop_epoch),
          stopAckEpoch: session.dispatch_stop_ack_epoch == null ? null : String(session.dispatch_stop_ack_epoch),
          legacyFenced: session.legacy_dispatch_fenced_at != null,
        }
      : null,
    ...extra,
  };
}

type Classification = 'already_stopped' | 'confirmed_unsent' | 'unconfirmed';

interface LedgerInsertInput {
  sessionId: string;
  clientMsgId: string;
  ownershipKind: 'legacy_unbound' | 'owned_stale';
  classification: Classification;
  disposition: 'kept_terminal' | 'sealed_canceled' | 'sealed_unconfirmed';
  reason: string;
  queue?: QueueRecord;
  previousQueueStatus: string | null;
  queueStatusAfter: string | null;
  previousCloseReason: string | null;
  messageClosed: boolean;
  evidence: Record<string, unknown>;
  dataEpoch: string | null;
}

async function insertLedgerTx(tx: DbTx, input: LedgerInsertInput): Promise<void> {
  await tx.query(
    `INSERT INTO worker_device_input_migration_ledger
       (code_session_id, client_msg_id, ownership_kind, classification, disposition, reason,
        queue_id, previous_queue_status, queue_status_after, previous_close_reason, message_closed,
        evidence, data_epoch)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8, $9, $10, $11, $12::jsonb, $13::uuid)
     ON CONFLICT (code_session_id, client_msg_id) DO NOTHING`,
    [
      input.sessionId,
      input.clientMsgId,
      input.ownershipKind,
      input.classification,
      input.disposition,
      input.reason,
      input.queue?.id ?? null,
      input.previousQueueStatus,
      input.queueStatusAfter,
      input.previousCloseReason,
      input.messageClosed,
      JSON.stringify(input.evidence),
      input.dataEpoch,
    ]
  );
}

async function currentDataEpochTx(tx: DbTx): Promise<string | null> {
  const [row] = await tx.query<{ data_epoch: string | null }>(
    'SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton'
  );
  return row?.data_epoch ?? null;
}

function isTerminalRun(run: Record<string, unknown>): boolean {
  if (run.terminal_seq != null || run.ended_at != null) return true;
  return typeof run.status === 'string' && TERMINAL_RUN_STATUSES.has(run.status);
}

interface InputSnapshot {
  sessionId: string;
  clientMsgId: string;
  session: Record<string, unknown> | undefined;
  queue: QueueRecord | undefined;
  message: MessageRecord | undefined;
  runs: Array<Record<string, unknown>>;
  unbound: boolean;
  owned: boolean;
}

async function loadInputSnapshotTx(
  tx: DbTx,
  sessionId: string,
  clientMsgId: string
): Promise<InputSnapshot> {
  const [session] = await tx.query<Record<string, unknown>>(
    `SELECT s.id::text AS id, s.status, s.active_run_id, s.active_dispatch_client_msg_id,
            s.dispatch_stop_epoch, s.dispatch_stop_ack_epoch, s.dispatch_stop_run_id,
            s.legacy_dispatch_fenced_at
       FROM code_sessions s WHERE s.id = $1::uuid FOR UPDATE`,
    [sessionId]
  );
  const [queueRow] = await tx.query<Record<string, unknown>>(
    `SELECT q.id::text AS id, q.code_session_id::text AS code_session_id, q.client_msg_id,
            q.status, q.attempts, q.lease_version::text AS lease_version, q.last_attempt_at,
            q.lease_token, q.lease_transport_state, q.lease_mode, q.run_id, q.worker_ack_at,
            q.last_receipt_probe_at, q.last_error, q.error, q.legacy_unbound,
            (q.origin_data_epoch IS NOT NULL) AS origin_owned
       FROM code_send_queue q
      WHERE q.code_session_id = $1::uuid AND q.client_msg_id = $2
      FOR UPDATE`,
    [sessionId, clientMsgId]
  );
  const queue = queueRow as unknown as QueueRecord | undefined;
  const [messageRow] = await tx.query<Record<string, unknown>>(
    `SELECT m.id::text AS id, m.code_session_id::text AS code_session_id, m.client_msg_id,
            m.sender_type, m.dispatch_seq::text AS dispatch_seq, m.dispatch_transport_state,
            m.dispatch_reservation_id::text AS dispatch_reservation_id, m.dispatch_run_id,
            m.dispatch_receipt_store_id::text AS dispatch_receipt_store_id,
            m.dispatch_close_reason, m.legacy_unbound,
            (m.origin_data_epoch IS NOT NULL) AS origin_owned
       FROM code_messages m
      WHERE m.code_session_id = $1::uuid AND m.client_msg_id = $2
      FOR UPDATE`,
    [sessionId, clientMsgId]
  );
  const message = messageRow as unknown as MessageRecord | undefined;
  const runs = await tx.query<Record<string, unknown>>(
    `SELECT r.run_id, r.status, r.dispatch_seq::text AS dispatch_seq, r.terminal_seq::text AS terminal_seq,
            r.ended_at
       FROM code_turn_runs r
      WHERE r.code_session_id = $1::uuid AND r.client_msg_id = $2
      ORDER BY r.started_at ASC`,
    [sessionId, clientMsgId]
  );
  const unbound =
    (queue != null && !queue.origin_owned) || (message != null && !message.origin_owned);
  const owned =
    (queue != null && queue.origin_owned) || (message != null && message.origin_owned);
  return { sessionId, clientMsgId, session, queue, message, runs, unbound, owned };
}

function terminalFact(snapshot: InputSnapshot): string | null {
  const { queue, message, runs } = snapshot;
  if (queue && (queue.status === 'sent' || queue.status === 'canceled')) {
    return `queue:${queue.status}`;
  }
  if (message?.dispatch_close_reason) {
    return `message:${message.dispatch_close_reason}`;
  }
  const terminalRun = runs.find((run) => isTerminalRun(run));
  if (terminalRun) return `run:${String(terminalRun.status ?? 'terminal')}`;
  return null;
}

/** 可信 0057 原生未发判据：队列表零尝试零租约零回执，且同键无预占/发送/运行痕迹。 */
function isTrustedUnsentNative(snapshot: InputSnapshot): boolean {
  const { queue, message, runs, session, clientMsgId } = snapshot;
  if (!queue) return false;
  if (queue.status !== 'queued') return false;
  if (Number(queue.attempts ?? 0) !== 0) return false;
  if (Number(queue.lease_version ?? 0) !== 0) return false;
  if (queue.last_attempt_at != null) return false;
  if (queue.lease_token != null) return false;
  if (queue.lease_transport_state != null) return false;
  if (queue.lease_mode != null) return false;
  if (queue.run_id != null) return false;
  if (queue.worker_ack_at != null) return false;
  if (queue.last_receipt_probe_at != null) return false;
  if (queue.last_error != null) return false;
  if (queue.error != null) return false;
  if (message) {
    if (message.dispatch_seq != null) return false;
    if (message.dispatch_transport_state != null && message.dispatch_transport_state !== 'unstarted') {
      return false;
    }
    if (message.dispatch_reservation_id != null) return false;
    if (message.dispatch_run_id != null) return false;
    if (message.dispatch_receipt_store_id != null) return false;
    if (message.dispatch_close_reason != null) return false;
    if (message.sender_type !== 'owner') return false;
  }
  if (runs.length > 0) return false;
  if (
    session?.active_dispatch_client_msg_id != null &&
    String(session.active_dispatch_client_msg_id) === clientMsgId
  ) {
    return false;
  }
  return true;
}

/**
 * 识别先前已由本迁移封口的旧输入（例如恢复 0058 备份时自带 legacy_unbound 与封口原因），
 * 依据原封口原因恢复台账分类，避免重复分类把「确认未发/未确认」误记为「已停」。
 */
function detectPriorLegacySeal(snapshot: InputSnapshot): Classification | null {
  const { queue, message, session, clientMsgId } = snapshot;
  if (queue?.legacy_unbound && queue.status === 'canceled') {
    if (queue.error === LEGACY_UNBOUND_UNSENT_REASON) return 'confirmed_unsent';
    if (queue.error === LEGACY_UNBOUND_UNCONFIRMED_REASON) return 'unconfirmed';
    if (queue.error === LEGACY_UNBOUND_TERMINAL_SEAL_REASON) return 'already_stopped';
  }
  if (!queue && message?.legacy_unbound) {
    if (terminalFact(snapshot)) return 'already_stopped';
    if (message.dispatch_close_reason === 'canceled') {
      const fenced =
        session?.legacy_dispatch_fenced_at != null ||
        (session?.active_dispatch_client_msg_id != null &&
          String(session.active_dispatch_client_msg_id) === clientMsgId);
      return fenced ? 'unconfirmed' : 'already_stopped';
    }
  }
  return null;
}

/** 对一个已确认缺原归属的旧输入分类并封口（事务内，调用方已锁行）。 */
async function classifyLegacySnapshotTx(
  tx: DbTx,
  snapshot: InputSnapshot,
  dataEpoch: string | null
): Promise<{ classification: Classification; sealedQueue: boolean }> {
  const { sessionId, clientMsgId, queue, message } = snapshot;
  const previousQueueStatus = queue?.status ?? null;
  const previousCloseReason = message?.dispatch_close_reason ?? null;
  const priorSeal = detectPriorLegacySeal(snapshot);
  if (priorSeal) {
    // 恢复自 0058 已迁移备份：保留原封口证据，仅重建台账并补齐必要门禁，不重复改写正文与终态。
    if (queue && !queue.legacy_unbound) {
      await tx.query(
        `UPDATE code_send_queue SET legacy_unbound = TRUE, updated_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [queue.id, sessionId]
      );
    }
    if (message && !message.legacy_unbound) {
      await tx.query(
        `UPDATE code_messages SET legacy_unbound = TRUE, dispatch_changed_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [message.id, sessionId]
      );
    }
    if (priorSeal === 'confirmed_unsent' && message && message.dispatch_close_reason == null) {
      await tx.query(
        `UPDATE code_messages SET dispatch_close_reason = 'canceled', dispatch_changed_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid AND dispatch_close_reason IS NULL`,
        [message.id, sessionId]
      );
    }
    if (priorSeal === 'unconfirmed') {
      if (message && message.dispatch_close_reason == null) {
        await tx.query(
          `UPDATE code_messages SET dispatch_close_reason = 'canceled', dispatch_changed_at = NOW()
            WHERE id = $1::uuid AND code_session_id = $2::uuid AND dispatch_close_reason IS NULL`,
          [message.id, sessionId]
        );
      }
      await fenceSessionForPossiblySentTx(tx, { sessionId, clientMsgId });
    }
    const priorReason =
      priorSeal === 'confirmed_unsent'
        ? LEGACY_UNBOUND_UNSENT_REASON
        : priorSeal === 'unconfirmed'
          ? LEGACY_UNBOUND_UNCONFIRMED_REASON
          : queue?.error === LEGACY_UNBOUND_TERMINAL_SEAL_REASON
            ? LEGACY_UNBOUND_TERMINAL_SEAL_REASON
            : `已有终态或取消记录，保留原状（${terminalFact(snapshot) ?? 'prior_seal'}）`;
    await insertLedgerTx(tx, {
      sessionId,
      clientMsgId,
      ownershipKind: 'legacy_unbound',
      classification: priorSeal,
      disposition:
        priorSeal === 'confirmed_unsent'
          ? 'sealed_canceled'
          : priorSeal === 'unconfirmed'
            ? 'sealed_unconfirmed'
            : 'kept_terminal',
      reason: priorReason,
      queue,
      previousQueueStatus,
      queueStatusAfter: previousQueueStatus,
      previousCloseReason,
      messageClosed: priorSeal !== 'already_stopped' && Boolean(message),
      evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
        priorSeal: true,
        preservedReason: priorReason,
      }),
      dataEpoch,
    });
    return { classification: priorSeal, sealedQueue: false };
  }
  const terminal = terminalFact(snapshot);

  if (terminal) {
    let sealedQueue = false;
    if (queue) {
      if (queue.status === 'queued' || queue.status === 'sending') {
        await tx.query(
          `UPDATE code_send_queue
              SET status = 'canceled', error = $3, legacy_unbound = TRUE, updated_at = NOW()
            WHERE id = $1::uuid AND code_session_id = $2::uuid`,
          [queue.id, sessionId, LEGACY_UNBOUND_TERMINAL_SEAL_REASON]
        );
        sealedQueue = true;
      } else if (!queue.legacy_unbound) {
        await tx.query(
          `UPDATE code_send_queue SET legacy_unbound = TRUE, updated_at = NOW()
            WHERE id = $1::uuid AND code_session_id = $2::uuid`,
          [queue.id, sessionId]
        );
      }
    }
    if (message && !message.legacy_unbound) {
      await tx.query(
        `UPDATE code_messages SET legacy_unbound = TRUE,
                dispatch_changed_at = COALESCE(dispatch_changed_at, NOW())
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [message.id, sessionId]
      );
    }
    await insertLedgerTx(tx, {
      sessionId,
      clientMsgId,
      ownershipKind: 'legacy_unbound',
      classification: 'already_stopped',
      disposition: sealedQueue ? 'sealed_canceled' : 'kept_terminal',
      reason: sealedQueue
        ? LEGACY_UNBOUND_TERMINAL_SEAL_REASON
        : `已有终态或取消记录，保留原状（${terminal}）`,
      queue,
      previousQueueStatus,
      queueStatusAfter: sealedQueue ? 'canceled' : previousQueueStatus,
      previousCloseReason,
      messageClosed: false,
      evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
        terminalFact: terminal,
        queueSealed: sealedQueue,
      }),
      dataEpoch,
    });
    return { classification: 'already_stopped', sealedQueue };
  }

  if (isTrustedUnsentNative(snapshot)) {
    await tx.query(
      `UPDATE code_send_queue
          SET status = 'canceled', error = $3, legacy_unbound = TRUE, updated_at = NOW()
        WHERE id = $1::uuid AND code_session_id = $2::uuid`,
      [queue!.id, sessionId, LEGACY_UNBOUND_UNSENT_REASON]
    );
    if (message) {
      await tx.query(
        `UPDATE code_messages
            SET legacy_unbound = TRUE,
                dispatch_close_reason = COALESCE(dispatch_close_reason, 'canceled'),
                dispatch_changed_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [message.id, sessionId]
      );
    }
    await insertLedgerTx(tx, {
      sessionId,
      clientMsgId,
      ownershipKind: 'legacy_unbound',
      classification: 'confirmed_unsent',
      disposition: 'sealed_canceled',
      reason: LEGACY_UNBOUND_UNSENT_REASON,
      queue,
      previousQueueStatus,
      queueStatusAfter: 'canceled',
      previousCloseReason,
      messageClosed: Boolean(message),
      evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
        proof: 'native_0057_zero_attempts_zero_lease_no_other_trace',
      }),
      dataEpoch,
    });
    return { classification: 'confirmed_unsent', sealedQueue: true };
  }

  // 其余一律按可能已发处理：队列封口、保留执行证据、原会话建立防重跑门。
  if (queue) {
    if (queue.status === 'queued' || queue.status === 'sending') {
      await tx.query(
        `UPDATE code_send_queue
            SET status = 'canceled', error = $3, legacy_unbound = TRUE, updated_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [queue.id, sessionId, LEGACY_UNBOUND_UNCONFIRMED_REASON]
      );
    } else if (!queue.legacy_unbound) {
      await tx.query(
        `UPDATE code_send_queue SET legacy_unbound = TRUE, updated_at = NOW()
          WHERE id = $1::uuid AND code_session_id = $2::uuid`,
        [queue.id, sessionId]
      );
    }
  }
  if (message) {
    await tx.query(
      `UPDATE code_messages
          SET legacy_unbound = TRUE,
              dispatch_close_reason = COALESCE(dispatch_close_reason, 'canceled'),
              dispatch_changed_at = NOW()
        WHERE id = $1::uuid AND code_session_id = $2::uuid`,
      [message.id, sessionId]
    );
  }
  await fenceSessionForPossiblySentTx(tx, { sessionId, clientMsgId });
  await insertLedgerTx(tx, {
    sessionId,
    clientMsgId,
    ownershipKind: 'legacy_unbound',
    classification: 'unconfirmed',
    disposition: 'sealed_unconfirmed',
    reason: LEGACY_UNBOUND_UNCONFIRMED_REASON,
    queue,
    previousQueueStatus,
    queueStatusAfter: queue ? 'canceled' : null,
    previousCloseReason,
    messageClosed: Boolean(message),
    evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
      proof: 'unconfirmed_possible_handoff_or_missing_evidence',
    }),
    dataEpoch,
  });
  return { classification: 'unconfirmed', sealedQueue: Boolean(queue) };
}

/** 恢复后保留原归属但数据代已变化的待核对输入：隔离但绝不改写原归属列。 */
async function isolateOwnedStaleSnapshotTx(
  tx: DbTx,
  snapshot: InputSnapshot,
  dataEpoch: string | null
): Promise<Classification | null> {
  if (terminalFact(snapshot)) return null;
  const { sessionId, clientMsgId, queue, message } = snapshot;
  const previousQueueStatus = queue?.status ?? null;
  const previousCloseReason = message?.dispatch_close_reason ?? null;
  const handoff = ownedInputHandoffState(
    message
      ? {
          dispatch_seq: message.dispatch_seq,
          dispatch_transport_state: message.dispatch_transport_state,
          dispatch_run_id: message.dispatch_run_id,
        }
      : undefined,
    queue
      ? {
          run_id: queue.run_id,
          lease_transport_state: queue.lease_transport_state,
          attempts: queue.attempts,
          status: queue.status,
        }
      : undefined
  );
  const queuePending = Boolean(queue && (queue.status === 'queued' || queue.status === 'sending'));

  if (queuePending && queue) {
    let sealed = false;
    if (handoff === 'not_handed_off') {
      sealed = await cancelUnsentQueueDispatchTx(tx, {
        queueId: queue.id,
        sessionId,
        clientMsgId,
        reason: OWNERSHIP_INVALID_CANCEL_REASON,
      });
    }
    if (!sealed) {
      sealed = await cancelPossiblySentQueueDispatchTx(tx, {
        queueId: queue.id,
        sessionId,
        clientMsgId,
        reason: OWNERSHIP_POSSIBLY_SENT_REASON,
      });
    }
    const messageTracesHandoff = Boolean(
      message &&
        (message.dispatch_run_id != null ||
          ['call_pending', 'invoked', 'acknowledged'].includes(message.dispatch_transport_state ?? '') ||
          (message.dispatch_seq != null && message.dispatch_transport_state == null))
    );
    const classification: Classification =
      sealed && handoff === 'not_handed_off' && !messageTracesHandoff
        ? 'confirmed_unsent'
        : 'unconfirmed';
    await insertLedgerTx(tx, {
      sessionId,
      clientMsgId,
      ownershipKind: 'owned_stale',
      classification,
      disposition: classification === 'confirmed_unsent' ? 'sealed_canceled' : 'sealed_unconfirmed',
      reason: classification === 'confirmed_unsent'
        ? OWNERSHIP_INVALID_CANCEL_REASON
        : OWNERSHIP_POSSIBLY_SENT_REASON,
      queue,
      previousQueueStatus,
      queueStatusAfter: sealed ? 'canceled' : previousQueueStatus,
      previousCloseReason,
      messageClosed: false,
      evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
        handoff,
        reason: 'restore_data_epoch_changed',
      }),
      dataEpoch,
    });
    return classification;
  }

  if (message) {
    if (handoff === 'not_handed_off') {
      const canceled = await cancelUnsentDirectInputTx(tx, {
        sessionId,
        clientMsgId,
        reason: OWNERSHIP_INVALID_CANCEL_REASON,
      });
      await insertLedgerTx(tx, {
        sessionId,
        clientMsgId,
        ownershipKind: 'owned_stale',
        classification: 'confirmed_unsent',
        disposition: 'sealed_canceled',
        reason: OWNERSHIP_INVALID_CANCEL_REASON,
        queue,
        previousQueueStatus,
        queueStatusAfter: previousQueueStatus,
        previousCloseReason,
        messageClosed: canceled,
        evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
          handoff,
          reason: 'restore_data_epoch_changed',
        }),
        dataEpoch,
      });
      return 'confirmed_unsent';
    }
    // 可能已发且无队列：保留原消息待核对，只为原会话建立防重跑门。
    await fenceSessionForPossiblySentTx(tx, { sessionId, clientMsgId });
    await insertLedgerTx(tx, {
      sessionId,
      clientMsgId,
      ownershipKind: 'owned_stale',
      classification: 'unconfirmed',
      disposition: 'sealed_unconfirmed',
      reason: OWNERSHIP_POSSIBLY_SENT_REASON,
      queue,
      previousQueueStatus,
      queueStatusAfter: previousQueueStatus,
      previousCloseReason,
      messageClosed: false,
      evidence: buildEvidence(queue, message, snapshot.runs, snapshot.session, {
        handoff,
        reason: 'restore_data_epoch_changed',
      }),
      dataEpoch,
    });
    return 'unconfirmed';
  }
  return null;
}

async function selectCandidateKeysTx(
  tx: DbTx,
  includeOwnedStale: boolean
): Promise<Array<{ code_session_id: string; client_msg_id: string }>> {
  const ownedPart = includeOwnedStale
    ? `
      UNION
      SELECT q.code_session_id, q.client_msg_id
        FROM code_send_queue q
       WHERE q.origin_data_epoch IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM worker_device_input_migration_ledger l
                          WHERE l.code_session_id = q.code_session_id AND l.client_msg_id = q.client_msg_id)
      UNION
      SELECT m.code_session_id, m.client_msg_id
        FROM code_messages m
       WHERE m.client_msg_id IS NOT NULL AND m.sender_type = 'owner' AND m.origin_data_epoch IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM worker_device_input_migration_ledger l
                          WHERE l.code_session_id = m.code_session_id AND l.client_msg_id = m.client_msg_id)`
    : '';
  return tx.query<{ code_session_id: string; client_msg_id: string }>(
    `WITH keys AS (
       SELECT q.code_session_id, q.client_msg_id
         FROM code_send_queue q
        WHERE ${allOwnershipNullSql('q')}
          AND NOT EXISTS (SELECT 1 FROM worker_device_input_migration_ledger l
                           WHERE l.code_session_id = q.code_session_id AND l.client_msg_id = q.client_msg_id)
       UNION
       SELECT m.code_session_id, m.client_msg_id
         FROM code_messages m
        WHERE m.client_msg_id IS NOT NULL AND m.sender_type = 'owner'
          AND ${allOwnershipNullSql('m')}
          AND NOT EXISTS (SELECT 1 FROM worker_device_input_migration_ledger l
                           WHERE l.code_session_id = m.code_session_id AND l.client_msg_id = m.client_msg_id)
       ${ownedPart}
     )
     SELECT code_session_id::text AS code_session_id, client_msg_id
       FROM keys
      ORDER BY code_session_id, client_msg_id`,
    []
  );
}

async function classifyInputsTx(
  tx: DbTx,
  options: { includeOwnedStale: boolean }
): Promise<LegacyMigrationSummary> {
  const summary: LegacyMigrationSummary = { ...EMPTY_SUMMARY };
  const dataEpoch = await currentDataEpochTx(tx);
  const keys = await selectCandidateKeysTx(tx, options.includeOwnedStale);
  summary.scanned = keys.length;
  for (const key of keys) {
    const snapshot = await loadInputSnapshotTx(tx, key.code_session_id, key.client_msg_id);
    if (!snapshot.queue && !snapshot.message) continue;
    if (snapshot.unbound) {
      const result = await classifyLegacySnapshotTx(tx, snapshot, dataEpoch);
      if (result.classification === 'already_stopped') summary.alreadyStopped += 1;
      else if (result.classification === 'confirmed_unsent') summary.confirmedUnsent += 1;
      else summary.unconfirmed += 1;
      if (result.sealedQueue) summary.sealedQueues += 1;
    } else if (options.includeOwnedStale && snapshot.owned) {
      const classification = await isolateOwnedStaleSnapshotTx(tx, snapshot, dataEpoch);
      if (classification === 'confirmed_unsent') summary.confirmedUnsent += 1;
      else if (classification === 'unconfirmed') summary.unconfirmed += 1;
    }
  }
  return summary;
}

/**
 * 执行一次幂等的 0057 遗留输入迁移分类（app 启动与 db:migrate 收尾调用）。
 * 使用单一事务与咨询锁，确保旧端写入已停止时不会出现半分类状态。
 */
export async function runWorkerDeviceLegacyMigration(
  db: DbContext
): Promise<LegacyMigrationSummary> {
  if (!(await isLegacyMigrationSchemaReady(db))) {
    return { ...EMPTY_SUMMARY, skipped: true };
  }
  return db.withTransaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      'worker_device_legacy_migration',
    ]);
    return classifyInputsTx(tx, { includeOwnedStale: false });
  });
}

/**
 * 恢复事务内调用：清空旧台账，按恢复后的数据重新分类遗留输入，并对保留原归属但
 * 数据代已过期的待核对输入做隔离（保留正文、原键、原归属与执行证据）。
 */
export async function settleRestoredDispatchInputsTx(
  tx: DbTx
): Promise<LegacyMigrationSummary> {
  if (!(await isLegacyMigrationSchemaReady(tx))) {
    return { ...EMPTY_SUMMARY, skipped: true };
  }
  await tx.query('DELETE FROM worker_device_input_migration_ledger');
  return classifyInputsTx(tx, { includeOwnedStale: true });
}

/** 导出封口原因，供路由与测试共用（避免文案漂移）。 */
export const LEGACY_MIGRATION_REASONS = {
  unsent: LEGACY_UNBOUND_UNSENT_REASON,
  unconfirmed: LEGACY_UNBOUND_UNCONFIRMED_REASON,
  terminalSeal: LEGACY_UNBOUND_TERMINAL_SEAL_REASON,
  ownershipInvalid: OWNERSHIP_INVALID_CANCEL_REASON,
  ownershipPossiblySent: OWNERSHIP_POSSIBLY_SENT_REASON,
} as const;
