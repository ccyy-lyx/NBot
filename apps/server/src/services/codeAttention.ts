import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  ErrorCode,
  type AttentionAction,
  type AttentionKind,
  type CodeAttentionChanged,
  type CodeAttentionCountsDto,
  type CodeAttentionEventDto,
  type CodeAttentionGroupDto,
  type CodeAttentionListDto,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { ClientHub } from '../ws/clientHub.js';

const TITLES: Record<AttentionKind, string> = {
  approval: '待审批', question: '待回答', failed: '运行失败',
  disconnected: '连接中断', aborted: '运行已中止', root_completed: '根任务完成',
};
type PendingKind = 'approval' | 'question';
type RecentKind = Exclude<AttentionKind, PendingKind>;
export type AttentionView = 'all' | 'pending' | 'recent' | 'ignored';
export type AttentionChange = CodeAttentionChanged & { ownerId: string };
type SourceIds = { approvalIds?: string[]; questionIds?: string[] };
type DateValue = Date | string;
type EventRow = {
  id: string; code_session_id: string; kind: AttentionKind; source_id: string | null;
  occurred_at: DateValue; occurred_at_text: string; read_at: DateValue | null; ignored_at: DateValue | null;
};
type State = { revision: string; quiet: boolean };
type ListQuery = { view: AttentionView; sessionId?: string; limit: number; cursor?: string };
type Cursor = {
  ownerId: string; scope: string; revision: string;
  anchor: string; anchorAt: string; expires: number;
};
type CursorAnchor = { id: string; at: string };
type RunSource = { dispatchSeq?: string | number | null; runId?: string | null; at?: string | null };

const RECONCILE_INTERVAL = 60_000;
const CURSOR_LIFETIME = 600_000;
// 周期对账按会话 keyset 分批并限制单次总量；启动承接会沿游标循环直至本轮完成。
const RECONCILE_BATCH_SESSIONS = 20;
const RECONCILE_SWEEP_MAX_SESSIONS = 100;

// 查询与更新共用可见性条件。离线项目仍可访问，撤权项目随授权行移除。
const EVENT_SCOPE = `FROM code_attention_events e
  JOIN code_sessions s ON s.id = e.code_session_id
  JOIN authorized_projects p ON p.id = s.project_id
  LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
  LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id`;
const VISIBLE = `s.archived_at IS NULL AND
  (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)`;
const ACTIVE = `e.settled_at IS NULL AND CASE e.kind
  WHEN 'approval' THEN COALESCE(a.status = 'pending', FALSE)
  WHEN 'question' THEN COALESCE(q.status = 'pending', FALSE)
  ELSE e.occurred_at > NOW() - INTERVAL '7 days' END`;
const EVENT_COLUMNS = `e.id, e.code_session_id, e.kind, e.source_id, e.occurred_at,
  e.occurred_at::text AS occurred_at_text, e.read_at, e.ignored_at`;

function asDto(row: EventRow): CodeAttentionEventDto {
  return {
    id: row.id, sessionId: row.code_session_id, kind: row.kind, title: TITLES[row.kind],
    sourceId: row.source_id, occurredAt: new Date(row.occurred_at).toISOString(),
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    ignoredAt: row.ignored_at ? new Date(row.ignored_at).toISOString() : null,
  };
}

function staleCursor(): AppError {
  return new AppError({ statusCode: 409, code: 'ATTENTION_CURSOR_STALE',
    message: 'Attention snapshot has changed', userMessage: '收件箱已更新，请重新打开列表' });
}

function missing(): AppError {
  return new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
    message: 'Attention resource not found', userMessage: '未找到该收件箱事项或会话' });
}

async function readState(tx: DbTx, ownerId: string): Promise<State> {
  const [row] = await tx.query<State>(`SELECT revision::text AS revision, quiet
    FROM code_attention_owner_state WHERE owner_user_id = $1`, [ownerId]);
  return row ?? { revision: '0', quiet: false };
}

async function advanceRevision(tx: DbTx, ownerId: string, affectedIds: string[], refetchAll = false): Promise<AttentionChange> {
  const [row] = await tx.query<{ revision: string }>(`INSERT INTO code_attention_owner_state (owner_user_id, revision)
    VALUES ($1, 1) ON CONFLICT (owner_user_id) DO UPDATE SET
    revision = code_attention_owner_state.revision + 1, updated_at = NOW() RETURNING revision::text`, [ownerId]);
  const all = refetchAll || affectedIds.length > 100;
  return { ownerId, revision: row.revision, affectedIds: all ? [] : affectedIds, refetchAll: all };
}

export function publishAttentionChange(hub: Partial<Pick<ClientHub, 'sendCodeAttentionChanged'>>, change: AttentionChange | undefined): void {
  if (!change) return;
  const { ownerId, ...payload } = change;
  hub.sendCodeAttentionChanged?.(ownerId, payload);
}

/** 来源入口持有会话锁。重复上报只能命中同一个来源键。 */
export async function recordPendingAttention(tx: DbTx, sessionId: string, kind: PendingKind, sourceId: string): Promise<AttentionChange | undefined> {
  const sourceTable = kind === 'approval' ? 'code_approvals' : 'code_questions';
  const [event] = await tx.query<{ id: string; owner_user_id: string }>(`INSERT INTO code_attention_events
    (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
    SELECT u.id, s.id, $2, $3, source.id, source.created_at FROM users u CROSS JOIN code_sessions s
    JOIN authorized_projects p ON p.id = s.project_id
    JOIN ${sourceTable} source ON source.code_session_id = s.id AND source.id = $4 AND source.status = 'pending'
    WHERE u.role = 'owner' AND u.status = 'active' AND s.id = $1 AND s.archived_at IS NULL
      AND (source.created_at > s.attention_archived_through_at OR s.attention_archived_through_at IS NULL)
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING RETURNING id, owner_user_id`,
  [sessionId, kind, `${kind}:${sourceId}`, sourceId]);
  if (event) return advanceRevision(tx, event.owner_user_id, [event.id]);
}

/** 原始来源状态已在同一事务提交前更新。 */
export async function settlePendingAttention(tx: DbTx, sessionId: string, { approvalIds = [], questionIds = [] }: SourceIds,
  reason: 'source_resolved' | 'source_invalid'): Promise<AttentionChange | undefined> {
  if (!approvalIds.length && !questionIds.length) return;
  const rows = await tx.query<{ id: string; owner_user_id: string }>(`UPDATE code_attention_events
    SET settled_at = NOW(), settled_reason = $4
    WHERE code_session_id = $1 AND settled_at IS NULL AND (
      (kind = 'approval' AND source_id = ANY($2::uuid[])) OR (kind = 'question' AND source_id = ANY($3::uuid[])))
    RETURNING id, owner_user_id`, [sessionId, approvalIds, questionIds, reason]);
  if (rows.length) return advanceRevision(tx, rows[0].owner_user_id, rows.map(({ id }) => id));
}

/** 在权威状态机事务内取派发证据，客户端或 Worker 给出的时间不会进入投影。 */
export async function recordRunAttention(tx: DbTx, sessionId: string, kind: RecentKind, source: RunSource,
  refetchAll = false): Promise<AttentionChange | undefined> {
  if (source.dispatchSeq == null && !source.runId) return;
  const [identity] = await tx.query<{ dispatch_seq: string | null; run_id: string | null }>(`SELECT
    COALESCE(r.dispatch_seq, m.dispatch_seq)::text AS dispatch_seq, r.run_id
    FROM code_sessions s
    LEFT JOIN code_turn_runs r ON r.code_session_id = s.id AND r.run_id = $3
    LEFT JOIN code_messages m ON m.code_session_id = s.id AND m.sender_type = 'owner' AND
      ((m.dispatch_seq = $2 AND m.dispatch_transport_state IN ('invoked','call_pending','acknowledged','receipt_expired'))
      OR (r.client_msg_id IS NOT NULL AND m.client_msg_id = r.client_msg_id AND m.dispatch_seq IS NOT NULL))
    WHERE s.id = $1 AND (r.id IS NOT NULL OR m.id IS NOT NULL)
      AND ($2::bigint IS NULL OR r.dispatch_seq IS NULL OR r.dispatch_seq = $2)
    ORDER BY m.dispatch_seq DESC NULLS LAST LIMIT 1`, [sessionId, source.dispatchSeq ?? null, source.runId ?? null]);
  if (!identity) return;
  const key = identity.dispatch_seq !== null ? `run:seq:${identity.dispatch_seq}`
    : `run:legacy:${createHash('sha256').update(identity.run_id!).digest('hex')}`;
  const [event] = await tx.query<{ id: string; owner_user_id: string }>(`INSERT INTO code_attention_events
    (owner_user_id, code_session_id, kind, source_key, occurred_at)
    SELECT u.id, s.id, $2::text, $3, time.occurred_at FROM users u CROSS JOIN code_sessions s
    JOIN authorized_projects p ON p.id = s.project_id CROSS JOIN code_attention_meta meta
    CROSS JOIN LATERAL (SELECT COALESCE($5::timestamptz, NOW()) AS occurred_at) time
    WHERE u.role = 'owner' AND u.status = 'active' AND s.id = $1 AND s.archived_at IS NULL
      AND time.occurred_at > NOW() - INTERVAL '7 days'
      AND time.occurred_at > COALESCE(s.attention_archived_through_at, '-infinity')
      AND CASE WHEN $2::text = 'root_completed' THEN s.parent_session_id IS NULL AND time.occurred_at >= meta.forward_from
        WHEN $4::bigint IS NOT NULL THEN $4 > COALESCE(s.attention_resolved_through_seq, -1)
        ELSE time.occurred_at > COALESCE(s.attention_resolved_through_at, '-infinity') END
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING RETURNING id, owner_user_id`,
  [sessionId, kind, key, identity.dispatch_seq, source.at ?? null]);
  if (event) return advanceRevision(tx, event.owner_user_id, [event.id], refetchAll);
}

/**
 * 根任务结清后才投影唯一一条 root_completed：
 * 必须仍在根会话、当前派发轮次、无未终态 awaited 子任务、非等待汇总、无未完成汇总队列，
 * 汇总轮还需属于会话当前批次。重复终态与重放由稳定运行来源键幂等吸收。
 */
export async function projectRootCompletion(tx: DbTx, sessionId: string, terminal: {
  runId: string; clientMsgId?: string | null; seq?: string | number | null;
}): Promise<AttentionChange | undefined> {
  const [row] = await tx.query<{ dispatch_seq: string; ended_at_text: string | null }>(`SELECT r.dispatch_seq::text AS dispatch_seq,
      r.ended_at::text AS ended_at_text
    FROM code_sessions s
    JOIN code_turn_runs r ON r.code_session_id = s.id AND r.run_id = $2
    WHERE s.id = $1
      AND s.parent_session_id IS NULL
      AND s.archived_at IS NULL
      AND s.status NOT IN ('waiting_subagent','aborted','interrupted_offline','failed')
      AND s.active_run_id IS NULL
      AND s.active_dispatch_seq IS NULL
      AND s.active_dispatch_client_msg_id IS NULL
      AND r.status = 'done'
      AND r.terminal_processed_at IS NULL
      AND ($3::bigint IS NULL OR r.terminal_seq = $3)
      AND (r.dispatch_seq = s.dispatch_seq OR (r.dispatch_seq IS NULL AND s.dispatch_seq = 0))
      AND ($4::text IS NULL OR r.client_msg_id IS NULL OR r.client_msg_id = $4)
      AND CASE WHEN $4::text LIKE 'subagent-wake:%' THEN r.client_msg_id = $4 AND s.wake_client_msg_id = $4
        ELSE TRUE END
      AND NOT EXISTS (SELECT 1 FROM code_subagent_runs sr
        WHERE sr.parent_session_id = s.id AND sr.awaited = TRUE
          AND sr.status NOT IN ('done','failed','canceled','timeout','interrupted_offline'))
      AND NOT EXISTS (SELECT 1 FROM code_send_queue q
        WHERE q.code_session_id = s.id AND q.client_msg_id LIKE 'subagent-wake:%'
          AND q.status IN ('queued','sending'))
    LIMIT 1`, [sessionId, terminal.runId, terminal.seq ?? null, terminal.clientMsgId ?? null]);
  if (!row) return;
  // 用真实终态时间投影，历史重放中早于 forward_from 的完成不得冒充新一轮完成。
  return recordRunAttention(tx, sessionId, 'root_completed',
    { dispatchSeq: row.dispatch_seq, runId: terminal.runId, at: row.ended_at_text }, false);
}

/** 成功推进会话截止点，即使旧来源还没有投影行也不会在重启后出现。 */
export async function resolveRunAttention(tx: DbTx, sessionId: string, dispatchSeq: string | number | null,
  reason: 'recovered' | 'newer_success', runId: string | null = null): Promise<AttentionChange | undefined> {
  await tx.query(`UPDATE code_sessions SET attention_resolved_through_seq = GREATEST(attention_resolved_through_seq,
    CASE WHEN $3 = 'recovered' THEN $2::bigint WHEN $2::bigint >= 1 THEN $2::bigint - 1 END),
    attention_resolved_through_at = GREATEST(attention_resolved_through_at, CASE WHEN $3 = 'recovered' THEN NOW() ELSE
      COALESCE((SELECT created_at FROM code_messages WHERE code_session_id = $1 AND dispatch_seq = $2::bigint AND sender_type = 'owner'
        ORDER BY created_at LIMIT 1), (SELECT started_at FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $4)) END)
    WHERE id = $1`, [sessionId, dispatchSeq, reason, runId]);
  const rows = await tx.query<{ owner_user_id: string; id: string }>(`UPDATE code_attention_events e
    SET settled_at = NOW(), settled_reason = $2 FROM code_sessions s
    WHERE s.id = $1 AND e.code_session_id = s.id AND e.settled_at IS NULL AND e.kind IN ('failed','disconnected','aborted')
      AND CASE WHEN e.source_key LIKE 'run:seq:%' THEN substring(e.source_key FROM 9)::bigint <= s.attention_resolved_through_seq
        ELSE e.occurred_at <= s.attention_resolved_through_at END RETURNING e.owner_user_id, e.id`, [sessionId, reason]);
  if (rows.length) return advanceRevision(tx, rows[0].owner_user_id, rows.map(({ id }) => id));
}

/** 只合并同一事务内的变化，用最终提交版本发送一次通知。 */
export function mergeAttentionChanges(...changes: Array<AttentionChange | undefined>): AttentionChange | undefined {
  const committed = changes.filter((change): change is AttentionChange => Boolean(change));
  const last = committed.at(-1);
  if (!last) return;
  const affectedIds = [...new Set(committed.flatMap((change) => change.affectedIds))];
  const refetchAll = affectedIds.length > 100 || committed.some((change) => change.refetchAll);
  return { ownerId: last.ownerId, revision: last.revision, refetchAll, affectedIds: refetchAll ? [] : affectedIds };
}

export async function invalidateAttentionVisibility(tx: DbTx): Promise<AttentionChange | undefined> {
  const [owner] = await tx.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' AND status = 'active'");
  if (owner) return advanceRevision(tx, owner.id, [], true);
}

export async function archiveAttention(tx: DbTx, sessionId: string): Promise<AttentionChange | undefined> {
  await tx.query(`UPDATE code_attention_events SET settled_at = NOW(), settled_reason = 'archived'
    WHERE code_session_id = $1 AND settled_at IS NULL`, [sessionId]);
  return invalidateAttentionVisibility(tx);
}

export async function invalidatePendingAttentionSources(tx: DbTx, sessionId: string, reason: 'terminal' | 'offline', answering: string[] = []) {
  const approvals = await tx.query<{ id: string }>(`UPDATE code_approvals SET status = $2, decided_at = NOW(), closed_reason = $3
    WHERE code_session_id = $1 AND status = 'pending' RETURNING id`,
  [sessionId, reason === 'offline' ? 'interrupted_offline' : 'withdrawn', reason === 'offline' ? '连接中断，审批失效' : '运行已结束，审批失效']);
  const questions = await tx.query<{ id: string }>(`UPDATE code_questions SET status = 'closed', closed_reason = $2, answered_at = NOW()
    WHERE code_session_id = $1 AND status = 'pending' AND NOT (id = ANY($3::uuid[])) RETURNING id`,
  [sessionId, reason === 'offline' ? '连接中断，提问失效' : '运行已结束，提问失效', answering]);
  return settlePendingAttention(tx, sessionId,
    { approvalIds: approvals.map(({ id }) => id), questionIds: questions.map(({ id }) => id) }, 'source_invalid');
}

// ---------- 集合对账：每批会话一次事务，会话行锁、事件结算、待办承接与版本推进均集合化 ----------

type ReconcileSlot = {
  id: string; archived_at: DateValue | null; attention_archived_through_at: DateValue | null;
  status: string; recovery_status: string; dispatch_seq: string; worker_node_id: string;
};

type ReconcileRecoveryCandidate = {
  session_id: string; kind: RecentKind; occurred_at: DateValue;
  identity_seq: string | null; identity_run_id: string | null;
};

/** 单批失败整批回滚；调用方只在提交成功后才推进续跑游标。 */
async function reconcileSessionsBatch(tx: DbTx, rawSessionIds: string[]): Promise<AttentionChange[]> {
  const sessionIds = [...new Set(rawSessionIds)].sort();
  if (!sessionIds.length) return [];
  const slots = await tx.query<ReconcileSlot>(`SELECT s.id, s.archived_at, s.attention_archived_through_at,
      s.status, s.recovery_status, s.dispatch_seq::text AS dispatch_seq, p.worker_node_id
    FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
    WHERE s.id = ANY($1::uuid[]) ORDER BY s.id FOR UPDATE OF s`, [sessionIds]);
  if (!slots.length) return [];

  const cutoffRows = await tx.query<{ id: string; attention_archived_through_at: DateValue | null }>(`UPDATE code_sessions s SET
      attention_archived_through_at = GREATEST(s.attention_archived_through_at, s.archived_at,
        (SELECT MAX(created_at) FROM code_permission_audit WHERE code_session_id = s.id
          AND event_type IN ('code_session.archive','code_session.unarchive')))
    WHERE s.id = ANY($1::uuid[]) AND (s.archived_at IS NOT NULL OR EXISTS (SELECT 1 FROM code_permission_audit
      WHERE code_session_id = s.id AND event_type IN ('code_session.archive','code_session.unarchive')))
    RETURNING s.id, s.attention_archived_through_at`, [sessionIds]);
  const cutoffMap = new Map(cutoffRows.map((row) => [row.id, row.attention_archived_through_at]));
  for (const slot of slots) if (cutoffMap.has(slot.id)) slot.attention_archived_through_at = cutoffMap.get(slot.id) ?? null;

  const settled = await tx.query<{ id: string; owner_user_id: string }>(`UPDATE code_attention_events e SET
      settled_at = NOW(), settled_reason = CASE
        WHEN s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at THEN 'archived'
        WHEN e.source_id IS NOT NULL THEN 'source_invalid' ELSE 'expired' END
    FROM code_sessions s WHERE s.id = ANY($1::uuid[]) AND e.code_session_id = s.id AND e.settled_at IS NULL AND (
      s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at OR
      (e.kind = 'approval' AND NOT EXISTS (SELECT 1 FROM code_approvals a WHERE a.id = e.source_id AND a.code_session_id = s.id AND a.status = 'pending')) OR
      (e.kind = 'question' AND NOT EXISTS (SELECT 1 FROM code_questions q WHERE q.id = e.source_id AND q.code_session_id = s.id AND q.status = 'pending')) OR
      (e.source_id IS NULL AND e.occurred_at <= NOW() - INTERVAL '7 days'))
    RETURNING e.id, e.owner_user_id`, [sessionIds]);

  const pendingInserted = await tx.query<{ id: string; owner_user_id: string }>(`INSERT INTO code_attention_events
      (owner_user_id, code_session_id, kind, source_key, source_id, occurred_at)
    SELECT u.id, s.id, src.kind, src.kind || ':' || src.id::text, src.id, src.created_at
    FROM code_sessions s
    JOIN authorized_projects p ON p.id = s.project_id
    CROSS JOIN users u
    CROSS JOIN LATERAL (
      SELECT 'approval'::text AS kind, a.id, a.created_at FROM code_approvals a
       WHERE a.code_session_id = s.id AND a.status = 'pending'
      UNION ALL
      SELECT 'question'::text, q.id, q.created_at FROM code_questions q
       WHERE q.code_session_id = s.id AND q.status = 'pending'
    ) src
    WHERE s.id = ANY($1::uuid[]) AND u.role = 'owner' AND u.status = 'active'
      AND s.archived_at IS NULL AND s.status NOT IN ('aborted','interrupted_offline','failed')
      AND (s.attention_archived_through_at IS NULL OR src.created_at > s.attention_archived_through_at)
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING
    RETURNING id, owner_user_id`, [sessionIds]);

  let recoveryInserted: Array<{ id: string; owner_user_id: string }> = [];
  const recoveryIds = slots.filter((slot) => !slot.archived_at &&
    ['aborted', 'interrupted_offline', 'failed'].includes(slot.status)).map((slot) => slot.id);
  if (recoveryIds.length) {
    const candidates = await tx.query<ReconcileRecoveryCandidate>(`
      WITH raw_candidates AS (
        SELECT s.id AS session_id,
          CASE r.status WHEN 'error' THEN 'failed' WHEN 'interrupted' THEN 'disconnected' ELSE 'aborted' END AS kind,
          r.dispatch_seq, r.run_id, r.ended_at AS occurred_at
        FROM code_sessions s
        JOIN authorized_projects p ON p.id = s.project_id
        JOIN code_turn_runs r ON r.code_session_id = s.id
        WHERE s.id = ANY($1::uuid[]) AND s.archived_at IS NULL AND s.status IN ('aborted','interrupted_offline','failed')
          AND r.worker_node_id = p.worker_node_id AND (
            (r.status = 'error' AND EXISTS (SELECT 1 FROM code_session_events e WHERE e.code_session_id = r.code_session_id
              AND e.run_id = r.run_id AND e.kind = 'error' AND e.payload->>'terminalApplied' = 'true'
              AND (r.terminal_seq IS NULL OR e.seq = r.terminal_seq)))
            OR r.status IN ('aborted','interrupted'))
        UNION ALL
        SELECT s.id,
          CASE m.dispatch_close_reason WHEN 'interrupted' THEN 'disconnected' ELSE 'aborted' END,
          m.dispatch_seq, m.dispatch_run_id, m.dispatch_changed_at
        FROM code_sessions s
        JOIN authorized_projects p ON p.id = s.project_id
        JOIN code_messages m ON m.code_session_id = s.id
        WHERE s.id = ANY($1::uuid[]) AND s.archived_at IS NULL AND s.status IN ('aborted','interrupted_offline','failed')
          AND m.sender_type = 'owner' AND m.dispatch_seq IS NOT NULL
          AND m.dispatch_close_reason IN ('aborted','interrupted')
          AND m.dispatch_transport_state IN ('call_pending','invoked','acknowledged','receipt_expired')
      ),
      picked AS (
        SELECT DISTINCT ON (c.session_id) c.session_id, c.kind, c.dispatch_seq, c.run_id, c.occurred_at
        FROM raw_candidates c JOIN code_sessions s ON s.id = c.session_id
        WHERE c.occurred_at > NOW() - INTERVAL '7 days'
          AND c.kind::text = (CASE s.status WHEN 'interrupted_offline' THEN 'disconnected' ELSE s.status END)::text
          AND (c.dispatch_seq = s.dispatch_seq OR (c.dispatch_seq IS NULL AND s.dispatch_seq = 0))
          AND (s.recovery_status <> 'recovered' OR EXISTS (SELECT 1 FROM code_sessions s2 WHERE s2.id = s.id
            AND (c.dispatch_seq > s2.attention_resolved_through_seq OR
              (c.dispatch_seq IS NULL AND c.occurred_at > s2.attention_resolved_through_at))))
        ORDER BY c.session_id, c.occurred_at DESC, c.run_id NULLS LAST
      )
      SELECT picked.session_id, picked.kind, picked.occurred_at,
        ident.dispatch_seq::text AS identity_seq, ident.run_id AS identity_run_id
      FROM picked
      LEFT JOIN LATERAL (
        SELECT COALESCE(r.dispatch_seq, m.dispatch_seq) AS dispatch_seq, r.run_id
        FROM code_sessions s
        LEFT JOIN code_turn_runs r ON r.code_session_id = s.id AND r.run_id = picked.run_id
        LEFT JOIN code_messages m ON m.code_session_id = s.id AND m.sender_type = 'owner'
          AND ((m.dispatch_seq = picked.dispatch_seq
              AND m.dispatch_transport_state IN ('invoked','call_pending','acknowledged','receipt_expired'))
            OR (r.client_msg_id IS NOT NULL AND m.client_msg_id = r.client_msg_id AND m.dispatch_seq IS NOT NULL))
        WHERE s.id = picked.session_id AND (r.id IS NOT NULL OR m.id IS NOT NULL)
          AND (picked.dispatch_seq IS NULL OR r.dispatch_seq IS NULL OR r.dispatch_seq = picked.dispatch_seq)
        ORDER BY m.dispatch_seq DESC NULLS LAST LIMIT 1
      ) ident ON TRUE`, [recoveryIds]);
    const rows: Array<{ sessionId: string; kind: RecentKind; key: string; occurredAt: DateValue; seq: string | null }> = [];
    for (const candidate of candidates) {
      if (candidate.identity_seq !== null) {
        rows.push({ sessionId: candidate.session_id, kind: candidate.kind, key: `run:seq:${candidate.identity_seq}`,
          occurredAt: candidate.occurred_at, seq: candidate.identity_seq });
      } else if (candidate.identity_run_id) {
        rows.push({ sessionId: candidate.session_id, kind: candidate.kind,
          key: `run:legacy:${createHash('sha256').update(candidate.identity_run_id).digest('hex')}`,
          occurredAt: candidate.occurred_at, seq: null });
      }
    }
    if (rows.length) {
      recoveryInserted = await tx.query<{ id: string; owner_user_id: string }>(`INSERT INTO code_attention_events
          (owner_user_id, code_session_id, kind, source_key, occurred_at)
        SELECT u.id, s.id, v.kind, v.source_key, v.occurred_at
        FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[], $5::text[])
          AS v(session_id, kind, source_key, occurred_at, identity_seq)
        JOIN code_sessions s ON s.id = v.session_id
        JOIN authorized_projects p ON p.id = s.project_id
        CROSS JOIN users u
        WHERE u.role = 'owner' AND u.status = 'active' AND s.archived_at IS NULL
          AND v.occurred_at > NOW() - INTERVAL '7 days'
          AND v.occurred_at > COALESCE(s.attention_archived_through_at, '-infinity')
          AND CASE WHEN v.identity_seq IS NOT NULL THEN v.identity_seq::bigint > COALESCE(s.attention_resolved_through_seq, -1)
            ELSE v.occurred_at > COALESCE(s.attention_resolved_through_at, '-infinity') END
        ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING
        RETURNING id, owner_user_id`, [
        rows.map((row) => row.sessionId), rows.map((row) => row.kind), rows.map((row) => row.key),
        rows.map((row) => row.occurredAt), rows.map((row) => row.seq),
      ]);
    }
  }

  const byOwner = new Map<string, string[]>();
  for (const row of [...settled, ...pendingInserted, ...recoveryInserted]) {
    const ids = byOwner.get(row.owner_user_id) ?? [];
    ids.push(row.id);
    byOwner.set(row.owner_user_id, ids);
  }
  const changes: AttentionChange[] = [];
  for (const [ownerId, ids] of byOwner) changes.push(await advanceRevision(tx, ownerId, ids, true));
  return changes;
}

type RecentGroupRow = {
  id: string; code_session_id: string; kind: RecentKind;
  first_at: DateValue; first_at_text: string; last_at: DateValue; last_at_text: string;
  source_count: number | string; unread_count: number | string;
};

function expiresFromMin(minExpires: string | null): number {
  const now = Date.now();
  const fallback = now + CURSOR_LIFETIME;
  if (minExpires == null) return fallback;
  const parsed = Number(minExpires);
  return Number.isFinite(parsed) ? Math.min(fallback, parsed) : fallback;
}

async function countOwnerEvents(tx: DbTx, ownerId: string, quiet: boolean): Promise<CodeAttentionCountsDto> {
  const [row] = await tx.query<{ unread: string; pending: string; ignored_pending: string }>(`SELECT
    COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL AND (e.source_id IS NOT NULL OR NOT $2::boolean)) AS unread,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL) AS pending,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL AND e.ignored_at IS NOT NULL) AS ignored_pending
    ${EVENT_SCOPE} WHERE e.owner_user_id = $1 AND ${VISIBLE} AND ${ACTIVE}`, [ownerId, quiet]);
  return { unreadCount: Number(row.unread), pendingCount: Number(row.pending), ignoredPendingCount: Number(row.ignored_pending) };
}

async function ownerStats(tx: DbTx, ownerId: string, quiet: boolean): Promise<{ counts: CodeAttentionCountsDto; expires: number }> {
  const [row] = await tx.query<{ unread: string; pending: string; ignored_pending: string; min_expires_ms: string | null }>(`SELECT
    COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL AND (e.source_id IS NOT NULL OR NOT $2::boolean)) AS unread,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL) AS pending,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL AND e.ignored_at IS NOT NULL) AS ignored_pending,
    (EXTRACT(EPOCH FROM MIN(e.occurred_at + INTERVAL '7 days')
      FILTER (WHERE e.kind NOT IN ('approval','question'))) * 1000)::bigint::text AS min_expires_ms
    ${EVENT_SCOPE} WHERE e.owner_user_id = $1 AND ${VISIBLE} AND ${ACTIVE}`, [ownerId, quiet]);
  return {
    counts: { unreadCount: Number(row.unread), pendingCount: Number(row.pending), ignoredPendingCount: Number(row.ignored_pending) },
    expires: expiresFromMin(row.min_expires_ms),
  };
}

async function ownerExpires(tx: DbTx, ownerId: string): Promise<number> {
  const [row] = await tx.query<{ min_expires_ms: string | null }>(`SELECT
    (EXTRACT(EPOCH FROM MIN(e.occurred_at + INTERVAL '7 days')
      FILTER (WHERE e.kind NOT IN ('approval','question'))) * 1000)::bigint::text AS min_expires_ms
    ${EVENT_SCOPE} WHERE e.owner_user_id = $1 AND ${VISIBLE} AND ${ACTIVE}`, [ownerId]);
  return expiresFromMin(row?.min_expires_ms ?? null);
}

async function queryEventPage(tx: DbTx, ownerId: string, options: {
  sessionId?: string; kind: 'pending' | 'ignored'; anchor?: CursorAnchor; limit: number;
}): Promise<{ rows: EventRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId];
  let index = 2;
  let sessionSql = '';
  if (options.sessionId) {
    sessionSql = `e.code_session_id = $${index++}`;
    params.push(options.sessionId);
  }
  let anchorSql = '';
  if (options.anchor) {
    anchorSql = `AND (e.occurred_at, e.id) < ($${index}::timestamptz, $${index + 1}::uuid)`;
    params.push(options.anchor.at, options.anchor.id);
    index += 2;
  }
  const condition = options.kind === 'pending'
    ? "e.kind IN ('approval','question') AND e.ignored_at IS NULL"
    : 'e.ignored_at IS NOT NULL';
  params.push(options.limit + 1);
  const rows = await tx.query<EventRow>(`SELECT ${EVENT_COLUMNS} ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND ${sessionSql ? `${sessionSql} AND ` : ''}${VISIBLE} AND ${ACTIVE}
      AND ${condition} ${anchorSql}
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT $${index}`, params);
  return { rows, hasMore: rows.length > options.limit };
}

async function eventAnchorExists(tx: DbTx, ownerId: string, options: {
  sessionId?: string; kind: 'pending' | 'ignored'; anchor: CursorAnchor;
}): Promise<boolean> {
  const params: unknown[] = [ownerId, options.anchor.id, options.anchor.at];
  let index = 4;
  let sessionSql = '';
  if (options.sessionId) {
    sessionSql = `AND e.code_session_id = $${index++}`;
    params.push(options.sessionId);
  }
  const condition = options.kind === 'pending'
    ? "e.kind IN ('approval','question') AND e.ignored_at IS NULL"
    : 'e.ignored_at IS NOT NULL';
  const [row] = await tx.query<{ id: string }>(`SELECT e.id ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND e.id = $2 AND e.occurred_at = $3::timestamptz
      ${sessionSql} AND ${VISIBLE} AND ${ACTIVE} AND ${condition} LIMIT 1`, params);
  return Boolean(row);
}

async function queryRecentGroups(tx: DbTx, ownerId: string, options: {
  sessionId?: string; anchor?: CursorAnchor; limit: number;
}): Promise<{ groups: RecentGroupRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId];
  let index = 2;
  let sessionSql = '';
  if (options.sessionId) {
    sessionSql = `AND e.code_session_id = $${index++}`;
    params.push(options.sessionId);
  }
  let anchorSql = '';
  if (options.anchor) {
    anchorSql = `WHERE (last_at, group_id) < ($${index}::timestamptz, $${index + 1}::uuid)`;
    params.push(options.anchor.at, options.anchor.id);
    index += 2;
  }
  params.push(options.limit + 1);
  const rows = await tx.query<RecentGroupRow>(`WITH RECURSIVE ordered AS (
      SELECT e.id, e.code_session_id, e.kind, e.occurred_at, e.read_at,
        ROW_NUMBER() OVER (PARTITION BY e.code_session_id, e.kind ORDER BY e.occurred_at, e.id) AS rn
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.owner_user_id = $1 AND e.settled_at IS NULL
        AND e.kind NOT IN ('approval','question') AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - INTERVAL '7 days'
        ${sessionSql}
    ), walked AS (
      SELECT o.id, o.code_session_id, o.kind, o.occurred_at, o.read_at, o.rn,
        o.id AS group_id, o.occurred_at AS anchor_at
      FROM ordered o WHERE o.rn = 1
      UNION ALL
      SELECT o.id, o.code_session_id, o.kind, o.occurred_at, o.read_at, o.rn,
        CASE WHEN o.occurred_at <= w.anchor_at + INTERVAL '10 minutes' THEN w.group_id ELSE o.id END,
        CASE WHEN o.occurred_at <= w.anchor_at + INTERVAL '10 minutes' THEN w.anchor_at ELSE o.occurred_at END
      FROM walked w
      JOIN ordered o ON o.code_session_id = w.code_session_id AND o.kind = w.kind AND o.rn = w.rn + 1
    ), grouped AS (
      SELECT group_id, code_session_id, kind, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at,
        COUNT(*)::int AS source_count, COUNT(*) FILTER (WHERE read_at IS NULL)::int AS unread_count
      FROM walked GROUP BY group_id, code_session_id, kind
    )
    SELECT group_id::text AS id, code_session_id, kind, first_at, first_at::text AS first_at_text,
      last_at, last_at::text AS last_at_text, source_count, unread_count
    FROM grouped ${anchorSql}
    ORDER BY last_at DESC, group_id DESC LIMIT $${index}`, params);
  return { groups: rows, hasMore: rows.length > options.limit };
}

async function queryRecentGroupItems(tx: DbTx, ownerId: string, groups: RecentGroupRow[],
  perGroupLimit: number): Promise<Array<EventRow & { group_id: string }>> {
  if (!groups.length) return [];
  return tx.query<EventRow & { group_id: string }>(`WITH g AS (
      SELECT t.anchor_id, t.session_id, t.kind, t.anchor_at_text::timestamptz AS anchor_at
      FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::text[])
        AS t(anchor_id, session_id, kind, anchor_at_text)
    ), ranked AS (
      SELECT g.anchor_id::text AS group_id, e.id, e.code_session_id, e.kind, e.source_id, e.occurred_at,
        e.occurred_at::text AS occurred_at_text, e.read_at, e.ignored_at,
        ROW_NUMBER() OVER (PARTITION BY g.anchor_id ORDER BY e.occurred_at, e.id) AS rn
      FROM g
      JOIN code_sessions s ON s.id = g.session_id
      JOIN authorized_projects p ON p.id = s.project_id
      JOIN code_attention_events e ON e.code_session_id = g.session_id
        AND e.kind = g.kind::varchar
        AND (e.occurred_at, e.id) >= (g.anchor_at, g.anchor_id)
        AND e.occurred_at <= g.anchor_at + INTERVAL '10 minutes'
      WHERE e.owner_user_id = $1 AND e.settled_at IS NULL
        AND e.kind NOT IN ('approval','question') AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - INTERVAL '7 days'
    )
    SELECT group_id, id, code_session_id, kind, source_id, occurred_at, occurred_at_text, read_at, ignored_at
    FROM ranked WHERE rn <= $6
    ORDER BY group_id, occurred_at, id`, [
    ownerId, groups.map((g) => g.id), groups.map((g) => g.code_session_id),
    groups.map((g) => g.kind), groups.map((g) => g.first_at_text), perGroupLimit,
  ]);
}

async function queryRecentGroupByAnchor(tx: DbTx, ownerId: string, id: string): Promise<RecentGroupRow | undefined> {
  const [row] = await tx.query<RecentGroupRow>(`WITH RECURSIVE target AS (
      SELECT e.id, e.code_session_id, e.kind, e.occurred_at
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.id = $2 AND e.owner_user_id = $1 AND e.settled_at IS NULL
        AND e.kind NOT IN ('approval','question') AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - INTERVAL '7 days'
    ), ordered AS (
      SELECT e.id, e.occurred_at, e.read_at,
        ROW_NUMBER() OVER (ORDER BY e.occurred_at, e.id) AS rn
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      JOIN target t ON e.code_session_id = t.code_session_id AND e.kind = t.kind
      WHERE e.owner_user_id = $1 AND e.settled_at IS NULL
        AND e.kind NOT IN ('approval','question') AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - INTERVAL '7 days'
    ), walked AS (
      SELECT o.id, o.occurred_at, o.read_at, o.rn, o.id AS group_id, o.occurred_at AS anchor_at
      FROM ordered o WHERE o.rn = 1
      UNION ALL
      SELECT o.id, o.occurred_at, o.read_at, o.rn,
        CASE WHEN o.occurred_at <= w.anchor_at + INTERVAL '10 minutes' THEN w.group_id ELSE o.id END,
        CASE WHEN o.occurred_at <= w.anchor_at + INTERVAL '10 minutes' THEN w.anchor_at ELSE o.occurred_at END
      FROM walked w JOIN ordered o ON o.rn = w.rn + 1
    ), grouped AS (
      SELECT group_id, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at,
        COUNT(*)::int AS source_count, COUNT(*) FILTER (WHERE read_at IS NULL)::int AS unread_count
      FROM walked GROUP BY group_id
    )
    SELECT g.group_id::text AS id, t.code_session_id, t.kind, g.first_at, g.first_at::text AS first_at_text,
      g.last_at, g.last_at::text AS last_at_text, g.source_count, g.unread_count
    FROM grouped g JOIN target t ON t.id = g.group_id`, [ownerId, id]);
  return row;
}

async function groupAnchorExists(tx: DbTx, ownerId: string, group: RecentGroupRow, anchor: CursorAnchor): Promise<boolean> {
  const [row] = await tx.query<{ id: string }>(`SELECT e.id ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND e.code_session_id = $2 AND e.kind = $3
      AND e.id = $4 AND e.occurred_at = $5::timestamptz
      AND (e.occurred_at, e.id) >= ($6::timestamptz, $7::uuid)
      AND e.occurred_at <= $6::timestamptz + INTERVAL '10 minutes'
      AND e.settled_at IS NULL AND e.ignored_at IS NULL
      AND e.kind NOT IN ('approval','question') AND ${VISIBLE} AND ${ACTIVE}
    LIMIT 1`, [ownerId, group.code_session_id, group.kind, anchor.id, anchor.at, group.first_at_text, group.id]);
  return Boolean(row);
}

async function queryGroupItems(tx: DbTx, ownerId: string, group: RecentGroupRow, options: {
  anchor?: CursorAnchor; limit: number;
}): Promise<{ rows: EventRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId, group.code_session_id, group.kind, group.first_at_text, group.id];
  let index = 6;
  let anchorSql = '';
  if (options.anchor) {
    anchorSql = `AND (e.occurred_at, e.id) > ($${index}::timestamptz, $${index + 1}::uuid)`;
    params.push(options.anchor.at, options.anchor.id);
    index += 2;
  }
  params.push(options.limit + 1);
  const rows = await tx.query<EventRow>(`SELECT ${EVENT_COLUMNS} ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND e.code_session_id = $2 AND e.kind = $3
      AND (e.occurred_at, e.id) >= ($4::timestamptz, $5::uuid)
      AND e.occurred_at <= $4::timestamptz + INTERVAL '10 minutes'
      AND ${VISIBLE} AND ${ACTIVE}
      AND e.kind NOT IN ('approval','question') AND e.ignored_at IS NULL
      ${anchorSql}
    ORDER BY e.occurred_at ASC, e.id ASC LIMIT $${index}`, params);
  return { rows, hasMore: rows.length > options.limit };
}

/**
 * 恢复事务内按 §5.3 顺序先对账权威来源，再交由后续分组重建消费；
 * 使用调用方专用恢复连接事务，不自行另开事务或提交。
 */
export async function reconcileAttentionForRestore(tx: DbTx): Promise<void> {
  let cursor: string | null = null;
  const batchSize = 50;
  for (;;) {
    const sessionRows: Array<{ id: string }> = await tx.query<{ id: string }>(
      `SELECT s.id FROM code_sessions s
        WHERE ($1::uuid IS NULL OR s.id > $1) AND (
          (s.archived_at IS NULL AND (EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND a.status = 'pending')
            OR EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND q.status = 'pending')
            OR (s.status IN ('failed','aborted','interrupted_offline') AND s.updated_at > NOW() - INTERVAL '7 days')))
          OR (s.archived_at IS NOT NULL AND s.attention_archived_through_at IS NULL)
          OR EXISTS (SELECT 1 FROM code_attention_events e WHERE e.code_session_id = s.id AND e.settled_at IS NULL)
        ) ORDER BY s.id LIMIT $2`,
      [cursor, batchSize]
    );
    if (!sessionRows.length) return;
    const ids: string[] = sessionRows.map((row: { id: string }) => row.id);
    await reconcileSessionsBatch(tx, ids);
    cursor = ids[ids.length - 1]!;
    if (sessionRows.length < batchSize) return;
  }
}

/**
 * 恢复后把账号收件箱版本至少推进到「替换前与归档较大值 + 1」，
 * 保证旧分页游标与旧客户端快照作废；归档中的免打扰等状态保持原值。
 */
export async function advanceAttentionRevisionsAfterRestore(
  tx: DbTx,
  preReplaceRevisions: Map<string, string>
): Promise<void> {
  const currentRows = await tx.query<{ owner_user_id: string; revision: string }>(
    `SELECT owner_user_id, revision::text AS revision FROM code_attention_owner_state`
  );
  const currentMap = new Map(currentRows.map((row) => [row.owner_user_id, row.revision]));
  const owners = new Set<string>(preReplaceRevisions.keys());
  for (const row of currentRows) owners.add(row.owner_user_id);
  const activeOwners = await tx.query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'owner' AND status = 'active'`
  );
  for (const owner of activeOwners) owners.add(owner.id);
  for (const ownerId of owners) {
    const users = await tx.query<{ id: string }>(`SELECT id FROM users WHERE id = $1`, [ownerId]);
    if (!users.length) continue;
    let max = 0n;
    const current = currentMap.get(ownerId) ?? '0';
    const previous = preReplaceRevisions.get(ownerId) ?? '0';
    try {
      if (BigInt(current) > max) max = BigInt(current);
      if (BigInt(previous) > max) max = BigInt(previous);
    } catch {
      max = 0n;
    }
    const next = (max + 1n).toString();
    await tx.query(
      `INSERT INTO code_attention_owner_state (owner_user_id, revision)
       VALUES ($1, $2::bigint)
       ON CONFLICT (owner_user_id) DO UPDATE SET
         revision = EXCLUDED.revision, updated_at = NOW()`,
      [ownerId, next]
    );
  }
}

export class CodeAttentionService {
  private readonly cursorKey = randomBytes(32);
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  private reconcileCursor: string | null = null;
  private paused = false;

  constructor(private readonly db: DbContext, private readonly hub: ClientHub,
    private readonly withSession: <T>(sessionId: string, work: () => Promise<T>) => Promise<T>) {}

  async start(onError: () => void): Promise<void> {
    if (this.timer) return;
    await this.reconcile();
    this.timer = setInterval(() => {
      if (this.paused || this.sweep) return;
      this.sweep = this.reconcile({ maxSessions: RECONCILE_SWEEP_MAX_SESSIONS })
        .catch(onError).finally(() => { this.sweep = undefined; });
    }, RECONCILE_INTERVAL);
    this.timer.unref();
  }

  /** 恢复前暂停定期对账并等待在途批次结束；恢复结束后再开放定时器。 */
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    await this.sweep;
  }

  resumeAfterRestore(): void {
    this.paused = false;
  }

  async close(): Promise<void> {
    this.paused = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.sweep;
  }

  private withSessions<T>(sessionIds: string[], work: () => Promise<T>): Promise<T> {
    return [...new Set(sessionIds)].sort().reduceRight<() => Promise<T>>(
      (next, id) => () => this.withSession(id, next), work)();
  }

  /** 周期对账按会话 keyset 限量推进；游标只在批次提交成功后推进，失败可从原批续跑。 */
  private async reconcile(options: { maxSessions?: number } = {}): Promise<void> {
    const maxSessions = options.maxSessions ?? Number.POSITIVE_INFINITY;
    let processed = 0;
    while (processed < maxSessions) {
      const wanted = Math.min(RECONCILE_BATCH_SESSIONS, maxSessions - processed);
      const sessions = await this.db.query<{ id: string }>(`SELECT s.id FROM code_sessions s
        WHERE ($1::uuid IS NULL OR s.id > $1) AND (
          (s.archived_at IS NULL AND (EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND a.status = 'pending')
            OR EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND q.status = 'pending')
            OR (s.status IN ('failed','aborted','interrupted_offline') AND s.updated_at > NOW() - INTERVAL '7 days')))
          OR (s.archived_at IS NOT NULL AND s.attention_archived_through_at IS NULL)
          OR EXISTS (SELECT 1 FROM code_attention_events e WHERE e.code_session_id = s.id AND e.settled_at IS NULL)
        ) ORDER BY s.id LIMIT $2`, [this.reconcileCursor, wanted]);
      if (!sessions.length) { this.reconcileCursor = null; return; }
      const ids = sessions.map(({ id }) => id);
      const changes = await this.withSessions(ids, () =>
        this.db.withTransaction((tx) => reconcileSessionsBatch(tx, ids)));
      for (const change of changes) publishAttentionChange(this.hub, change);
      processed += ids.length;
      this.reconcileCursor = ids.at(-1)!;
      if (sessions.length < wanted) { this.reconcileCursor = null; return; }
    }
  }

  // PostgreSQL 的默认 READ COMMITTED 会为每条语句取新快照。
  private snapshot<T>(read: (tx: DbTx) => Promise<T>): Promise<T> {
    return this.db.withTransaction(async (tx) => {
      await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return read(tx);
    });
  }

  private seal(cursor: Cursor): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cursorKey, nonce);
    const data = Buffer.concat([cipher.update(JSON.stringify(cursor)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url');
  }

  private anchor(token: string | undefined, ownerId: string, scope: string, revision: string): CursorAnchor | undefined {
    if (!token) return;
    try {
      const bytes = Buffer.from(token, 'base64url');
      // 拒绝非规范 base64url：尾部填充位被改写时解码字节不变，但必须判为篡改。
      if (bytes.toString('base64url') !== token) throw staleCursor();
      const decoder = createDecipheriv('aes-256-gcm', this.cursorKey, bytes.subarray(0, 12));
      decoder.setAuthTag(bytes.subarray(12, 28));
      const cursor = JSON.parse(Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]).toString()) as Cursor;
      if (cursor.ownerId === ownerId && cursor.scope === scope && cursor.revision === revision &&
          typeof cursor.anchor === 'string' && typeof cursor.anchorAt === 'string' && Date.now() < cursor.expires) {
        return { id: cursor.anchor, at: cursor.anchorAt };
      }
    } catch {
      // 畸形、过期和不匹配的游标统一要求重新获取快照。
    }
    throw staleCursor();
  }

  private pageCursor(ownerId: string, scope: string, revision: string, expires: number,
    last: { id: string; at: string }): string {
    return this.seal({ ownerId, scope, revision, anchor: last.id, anchorAt: last.at, expires });
  }

  private groupDto(group: RecentGroupRow, items: EventRow[], ownerId: string, revision: string,
    expires: number): CodeAttentionGroupDto {
    const sourceCount = Number(group.source_count);
    const last = items.at(-1);
    return {
      id: group.id, sessionId: group.code_session_id, kind: group.kind,
      firstAt: new Date(group.first_at).toISOString(), lastAt: new Date(group.last_at).toISOString(),
      sourceCount, unreadCount: Number(group.unread_count),
      items: items.map(asDto),
      cursor: last && sourceCount > items.length
        ? this.pageCursor(ownerId, `group:${group.id}`, revision, expires, { id: last.id, at: last.occurred_at_text })
        : null,
    };
  }

  list(ownerId: string, query: ListQuery): Promise<CodeAttentionListDto> {
    return this.snapshot(async (tx) => {
      if (query.sessionId) {
        const [session] = await tx.query(`SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1 AND s.archived_at IS NULL`, [query.sessionId]);
        if (!session) throw missing();
      }
      if (query.view === 'all' && query.cursor) throw staleCursor();
      const state = await readState(tx, ownerId);
      const stats = await ownerStats(tx, ownerId, state.quiet);
      const scope = `${query.view}:${query.sessionId ?? ''}`;
      const anchor = query.view === 'all' ? undefined : this.anchor(query.cursor, ownerId, scope, state.revision);
      const limit = query.limit;

      if (query.view === 'all') {
        const pendingPage = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: 'pending', limit });
        const ignoredPage = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: 'ignored', limit });
        let recent: CodeAttentionGroupDto[] = [];
        if (!state.quiet) {
          const groupPage = await queryRecentGroups(tx, ownerId, { sessionId: query.sessionId, limit });
          const groups = groupPage.groups.slice(0, limit);
          const itemRows = await queryRecentGroupItems(tx, ownerId, groups, limit);
          const itemsByGroup = new Map<string, EventRow[]>();
          for (const row of itemRows) {
            const list = itemsByGroup.get(row.group_id) ?? [];
            list.push(row);
            itemsByGroup.set(row.group_id, list);
          }
          recent = groups.map((group) => this.groupDto(group, itemsByGroup.get(group.id) ?? [],
            ownerId, state.revision, stats.expires));
        }
        return { ...state, counts: stats.counts,
          pending: pendingPage.rows.slice(0, limit).map(asDto), recent, ignored: ignoredPage.rows.slice(0, limit).map(asDto),
          nextCursor: null };
      }

      if (query.view === 'pending' || query.view === 'ignored') {
        if (anchor && !(await eventAnchorExists(tx, ownerId,
          { sessionId: query.sessionId, kind: query.view, anchor }))) throw staleCursor();
        const page = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: query.view, anchor, limit });
        const rows = page.rows.slice(0, limit);
        const last = rows.at(-1);
        const next = page.hasMore && last
          ? this.pageCursor(ownerId, scope, state.revision, stats.expires,
            { id: last.id, at: last.occurred_at_text }) : null;
        return { ...state, counts: stats.counts,
          pending: query.view === 'pending' ? rows.map(asDto) : [],
          recent: [],
          ignored: query.view === 'ignored' ? rows.map(asDto) : [],
          nextCursor: next };
      }

      if (state.quiet) {
        if (query.cursor) throw staleCursor();
        return { ...state, counts: stats.counts, pending: [], recent: [], ignored: [], nextCursor: null };
      }
      const groupPage = await queryRecentGroups(tx, ownerId,
        { sessionId: query.sessionId, anchor, limit });
      const groups = groupPage.groups.slice(0, limit);
      const itemRows = await queryRecentGroupItems(tx, ownerId, groups, limit);
      const itemsByGroup = new Map<string, EventRow[]>();
      for (const row of itemRows) {
        const list = itemsByGroup.get(row.group_id) ?? [];
        list.push(row);
        itemsByGroup.set(row.group_id, list);
      }
      const recent = groups.map((group) => this.groupDto(group, itemsByGroup.get(group.id) ?? [],
        ownerId, state.revision, stats.expires));
      const lastGroup = groups.at(-1);
      const next = groupPage.hasMore && lastGroup
        ? this.pageCursor(ownerId, scope, state.revision, stats.expires,
          { id: lastGroup.id, at: lastGroup.last_at_text }) : null;
      return { ...state, counts: stats.counts, pending: [], recent, ignored: [], nextCursor: next };
    });
  }

  group(ownerId: string, id: string, query: { revision: string; limit: number; cursor?: string }): Promise<CodeAttentionGroupDto> {
    return this.snapshot(async (tx) => {
      const state = await readState(tx, ownerId);
      if (query.revision !== state.revision) throw staleCursor();
      if (state.quiet) throw missing();
      const group = await queryRecentGroupByAnchor(tx, ownerId, id);
      if (!group) throw missing();
      const scope = `group:${group.id}`;
      const anchor = this.anchor(query.cursor, ownerId, scope, state.revision);
      if (anchor && !(await groupAnchorExists(tx, ownerId, group, anchor))) throw staleCursor();
      const expires = await ownerExpires(tx, ownerId);
      const page = await queryGroupItems(tx, ownerId, group, { anchor, limit: query.limit });
      const rows = page.rows.slice(0, query.limit);
      const last = rows.at(-1);
      const next = page.hasMore && last
        ? this.pageCursor(ownerId, scope, state.revision, expires, { id: last.id, at: last.occurred_at_text }) : null;
      return {
        id: group.id, sessionId: group.code_session_id, kind: group.kind,
        firstAt: new Date(group.first_at).toISOString(), lastAt: new Date(group.last_at).toISOString(),
        sourceCount: Number(group.source_count), unreadCount: Number(group.unread_count),
        items: rows.map(asDto), cursor: next,
      };
    });
  }

  counts(ownerId: string): Promise<State & { counts: CodeAttentionCountsDto }> {
    return this.snapshot(async (tx) => {
      const state = await readState(tx, ownerId);
      return { ...state, counts: await countOwnerEvents(tx, ownerId, state.quiet) };
    });
  }

  async preference(ownerId: string, quiet: boolean): Promise<State & { counts: CodeAttentionCountsDto }> {
    const result = await this.db.withTransaction(async (tx) => {
      // 默认关闭免打扰，首次显式关闭也保持初始版本。
      const [changed] = await tx.query<{ revision: string }>(`INSERT INTO code_attention_owner_state (owner_user_id, revision, quiet)
        VALUES ($1, CASE WHEN $2 THEN 1 ELSE 0 END, $2) ON CONFLICT (owner_user_id) DO UPDATE SET
        quiet = EXCLUDED.quiet, revision = code_attention_owner_state.revision + 1, updated_at = NOW()
        WHERE code_attention_owner_state.quiet IS DISTINCT FROM EXCLUDED.quiet
        RETURNING revision::text`, [ownerId, quiet]);
      const [state] = await tx.query<State>(`SELECT revision::text AS revision, quiet FROM code_attention_owner_state
        WHERE owner_user_id = $1 FOR UPDATE`, [ownerId]);
      return { state, changed: changed && changed.revision !== '0', counts: await countOwnerEvents(tx, ownerId, state.quiet) };
    });
    if (result.changed) publishAttentionChange(this.hub, { ownerId, revision: result.state.revision, affectedIds: [], refetchAll: true });
    return { ...result.state, counts: result.counts };
  }

  async patch(ownerId: string, action: AttentionAction, ids: string[]) {
    const result = await this.db.withTransaction(async (tx) => {
      // 会话行按固定顺序先于事件和账号版本锁。锁后重新查询来源与可见性。
      await tx.query(`SELECT s.id FROM code_sessions s WHERE EXISTS (SELECT 1 FROM code_attention_events e
        WHERE e.code_session_id = s.id AND e.owner_user_id = $1 AND e.id = ANY($2::uuid[])) ORDER BY s.id FOR UPDATE`, [ownerId, ids]);
      const eligible = await tx.query<{ id: string; active: boolean }>(`SELECT e.id, (${ACTIVE}) AS active ${EVENT_SCOPE}
        WHERE e.owner_user_id = $1 AND e.id = ANY($2::uuid[]) AND ${VISIBLE}`, [ownerId, ids]);
      if (ids.length === 1) {
        if (!eligible.length) throw missing();
        if (!eligible[0].active) throw new AppError({ statusCode: 409, code: ErrorCode.ALREADY_RESOLVED,
          message: 'Attention source already resolved', userMessage: '该事项已处理，请刷新收件箱' });
      }
      const activeIds = eligible.filter(({ active }) => active).map(({ id }) => id);
      const column = action === 'read' ? 'read_at' : 'ignored_at';
      const unignore = action === 'unignore';
      const changed = await tx.query<{ id: string }>(`UPDATE code_attention_events SET ${column} = ${unignore ? 'NULL' : 'NOW()'}
        WHERE id = ANY($1::uuid[]) AND ${column} IS ${unignore ? 'NOT ' : ''}NULL RETURNING id`, [activeIds]);
      const changedIds = changed.map(({ id }) => id).sort();
      const change = changedIds.length ? await advanceRevision(tx, ownerId, changedIds) : undefined;
      // 即使幂等更新也锁住当前账号版本，使响应版本和计数一致。
      if (!change) await tx.query(`INSERT INTO code_attention_owner_state (owner_user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [ownerId]);
      const [state] = await tx.query<State>(`SELECT revision::text AS revision, quiet FROM code_attention_owner_state
        WHERE owner_user_id = $1 FOR UPDATE`, [ownerId]);
      return { change, revision: state.revision, changedIds, counts: await countOwnerEvents(tx, ownerId, state.quiet) };
    });
    const { change, ...data } = result;
    publishAttentionChange(this.hub, change);
    return data;
  }
}
