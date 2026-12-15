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
  occurred_at: DateValue; read_at: DateValue | null; ignored_at: DateValue | null;
  occurred_us: string;
};
type State = { revision: string; quiet: boolean };
type ListQuery = { view: AttentionView; sessionId?: string; limit: number; cursor?: string };
type Cursor = { ownerId: string; scope: string; revision: string; anchor: string; expires: number };
type RunSource = { dispatchSeq?: string | number | null; runId?: string | null; at?: string | null };

const WINDOW_US = 600_000_000n;
const RECONCILE_INTERVAL = 60_000;
const CURSOR_LIFETIME = 600_000;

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

/** 历史异常只从当前仍未恢复的会话及已持久化的终态承接。 */
async function reconcileSession(tx: DbTx, sessionId: string): Promise<AttentionChange | undefined> {
  // 对账在进程内会话门下执行，并用相同的数据库会话行锁复核已提交事实。
  const [slot] = await tx.query<{ archived_at: DateValue | null; attention_archived_through_at: DateValue | null;
    status: string; recovery_status: string; worker_node_id: string; dispatch_seq: string }>(`SELECT s.archived_at,
    s.attention_archived_through_at, s.status, s.recovery_status, p.worker_node_id, s.dispatch_seq::text
    FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id WHERE s.id = $1 FOR UPDATE OF s`, [sessionId]);
  if (!slot) return;
  if (slot.archived_at || !slot.attention_archived_through_at) {
    await tx.query(`UPDATE code_sessions s SET attention_archived_through_at = GREATEST(s.attention_archived_through_at, s.archived_at,
      (SELECT MAX(created_at) FROM code_permission_audit WHERE code_session_id = $1 AND event_type IN ('code_session.archive','code_session.unarchive')))
      WHERE s.id = $1 AND (s.archived_at IS NOT NULL OR EXISTS (SELECT 1 FROM code_permission_audit
        WHERE code_session_id = $1 AND event_type IN ('code_session.archive','code_session.unarchive')))`, [sessionId]);
  }
  const rows = await tx.query<{ id: string; owner_user_id: string }>(`UPDATE code_attention_events e SET
    settled_at = NOW(), settled_reason = CASE WHEN s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at THEN 'archived'
      WHEN e.source_id IS NOT NULL THEN 'source_invalid' ELSE 'expired' END
    FROM code_sessions s WHERE s.id = $1 AND e.code_session_id = s.id AND e.settled_at IS NULL AND (
      s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at OR
      (e.kind = 'approval' AND NOT EXISTS (SELECT 1 FROM code_approvals a WHERE a.id = e.source_id AND a.code_session_id = s.id AND a.status = 'pending')) OR
      (e.kind = 'question' AND NOT EXISTS (SELECT 1 FROM code_questions q WHERE q.id = e.source_id AND q.code_session_id = s.id AND q.status = 'pending')) OR
      (e.source_id IS NULL AND e.occurred_at <= NOW() - INTERVAL '7 days')) RETURNING e.id, e.owner_user_id`, [sessionId]);
  const settled = rows.length ? await advanceRevision(tx, rows[0].owner_user_id, [], true) : undefined;
  if (slot.archived_at) return settled;

  const pending = await tx.query<{ id: string; kind: PendingKind }>(`SELECT id, 'approval' AS kind
    FROM code_approvals WHERE code_session_id = $1 AND status = 'pending' UNION ALL
    SELECT id, 'question' FROM code_questions WHERE code_session_id = $1 AND status = 'pending'`, [sessionId]);
  const changes = [settled];
  for (const { id, kind } of pending) {
    // 中断前遗留的旧卡可在原会话核对，只有仍有效的来源进入收件箱。
    if (slot.status === 'aborted' || slot.status === 'interrupted_offline' || slot.status === 'failed') break;
    changes.push(await recordPendingAttention(tx, sessionId, kind, id));
  }
  if (['aborted', 'interrupted_offline', 'failed'].includes(slot.status)) {
    const [source] = await tx.query<{ kind: RecentKind; dispatch_seq: string | null; run_id: string | null; occurred_at: string }>(`
      WITH candidates AS (
        SELECT CASE r.status WHEN 'error' THEN 'failed' WHEN 'interrupted' THEN 'disconnected' ELSE 'aborted' END AS kind,
          r.dispatch_seq, r.run_id, r.ended_at AS occurred_at
        FROM code_turn_runs r WHERE r.code_session_id = $1 AND r.worker_node_id = $2 AND (
          (r.status = 'error' AND EXISTS (SELECT 1 FROM code_session_events e WHERE e.code_session_id = r.code_session_id
            AND e.run_id = r.run_id AND e.kind = 'error' AND e.payload->>'terminalApplied' = 'true'
            AND (r.terminal_seq IS NULL OR e.seq = r.terminal_seq))) OR r.status IN ('aborted','interrupted'))
        UNION ALL
        SELECT CASE m.dispatch_close_reason WHEN 'interrupted' THEN 'disconnected' ELSE 'aborted' END,
          m.dispatch_seq, m.dispatch_run_id, m.dispatch_changed_at FROM code_messages m
        WHERE m.code_session_id = $1 AND m.sender_type = 'owner' AND m.dispatch_seq IS NOT NULL
          AND m.dispatch_close_reason IN ('aborted','interrupted')
          AND m.dispatch_transport_state IN ('call_pending','invoked','acknowledged','receipt_expired')
      ) SELECT kind, candidate.dispatch_seq::text, run_id, occurred_at::text FROM candidates candidate
      WHERE occurred_at > NOW() - INTERVAL '7 days' AND kind = $3
        AND (dispatch_seq = $4 OR (dispatch_seq IS NULL AND $4::bigint = 0))
        AND ($5 <> 'recovered' OR EXISTS (SELECT 1 FROM code_sessions s WHERE s.id = $1
          AND (candidate.dispatch_seq > s.attention_resolved_through_seq OR
            (candidate.dispatch_seq IS NULL AND candidate.occurred_at > s.attention_resolved_through_at))))
      ORDER BY occurred_at DESC, run_id NULLS LAST LIMIT 1`, [sessionId, slot.worker_node_id,
      slot.status === 'interrupted_offline' ? 'disconnected' : slot.status, slot.dispatch_seq, slot.recovery_status]);
    if (source) changes.push(await recordRunAttention(tx, sessionId, source.kind,
      { dispatchSeq: source.dispatch_seq, runId: source.run_id, at: source.occurred_at }, true));
  }
  const change = mergeAttentionChanges(...changes);
  if (change) return { ...change, refetchAll: true, affectedIds: [] };
}

async function rowsForOwner(tx: DbTx, ownerId: string): Promise<EventRow[]> {
  return tx.query<EventRow>(`SELECT e.id, e.code_session_id, e.kind, e.source_id, e.occurred_at, e.read_at,
    e.ignored_at, (EXTRACT(EPOCH FROM e.occurred_at) * 1000000)::bigint::text AS occurred_us ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND ${VISIBLE} AND ${ACTIVE} ORDER BY e.occurred_at DESC, e.id DESC`, [ownerId]);
}

const isPending = (row: EventRow) => row.kind === 'approval' || row.kind === 'question';

function countEvents(rows: EventRow[], quiet: boolean): CodeAttentionCountsDto {
  const counts = { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 };
  for (const row of rows) {
    const pending = isPending(row);
    if (pending) {
      counts.pendingCount += 1;
      if (row.ignored_at) counts.ignoredPendingCount += 1;
    }
    if (!row.read_at && !row.ignored_at && (pending || !quiet)) counts.unreadCount += 1;
  }
  return counts;
}

async function countOwnerEvents(tx: DbTx, ownerId: string, quiet: boolean): Promise<CodeAttentionCountsDto> {
  const [row] = await tx.query<{ unread: string; pending: string; ignored_pending: string }>(`SELECT
    COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL AND (e.source_id IS NOT NULL OR NOT $2::boolean)) AS unread,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL) AS pending,
    COUNT(*) FILTER (WHERE e.source_id IS NOT NULL AND e.ignored_at IS NOT NULL) AS ignored_pending
    ${EVENT_SCOPE} WHERE e.owner_user_id = $1 AND ${VISIBLE} AND ${ACTIVE}`, [ownerId, quiet]);
  return { unreadCount: Number(row.unread), pendingCount: Number(row.pending), ignoredPendingCount: Number(row.ignored_pending) };
}

type Group = { id: string; rows: EventRow[] };

function groupRecent(rows: EventRow[]): Group[] {
  const active = new Map<string, Group>();
  const groups: Group[] = [];
  for (const row of rows.slice().reverse()) {
    if (row.ignored_at || isPending(row)) continue;
    const key = `${row.code_session_id}:${row.kind}`;
    const previous = active.get(key);
    if (previous && BigInt(row.occurred_us) - BigInt(previous.rows[0].occurred_us) <= WINDOW_US) {
      previous.rows.push(row);
    } else {
      const group = { id: row.id, rows: [row] };
      active.set(key, group);
      groups.push(group);
    }
  }
  return groups.sort((a, b) => {
    const left = BigInt(a.rows.at(-1)!.occurred_us);
    const right = BigInt(b.rows.at(-1)!.occurred_us);
    return left === right ? b.id.localeCompare(a.id) : left > right ? -1 : 1;
  });
}

export class CodeAttentionService {
  private readonly cursorKey = randomBytes(32);
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;

  constructor(private readonly db: DbContext, private readonly hub: ClientHub,
    private readonly withSession: <T>(sessionId: string, work: () => Promise<T>) => Promise<T>) {}

  async start(onError: () => void): Promise<void> {
    await this.reconcile();
    this.timer = setInterval(() => {
      if (this.sweep) return;
      this.sweep = this.reconcile().catch(onError).finally(() => { this.sweep = undefined; });
    }, RECONCILE_INTERVAL);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.sweep;
  }

  private async reconcile(): Promise<void> {
    let after: string | null = null;
    for (;;) {
      const sessions: Array<{ id: string }> = await this.db.query<{ id: string }>(`SELECT s.id FROM code_sessions s
        WHERE ($1::uuid IS NULL OR s.id > $1) AND (
          (s.archived_at IS NULL AND (EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND a.status = 'pending')
            OR EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND q.status = 'pending')
            OR (s.status IN ('failed','aborted','interrupted_offline') AND s.updated_at > NOW() - INTERVAL '7 days')))
          OR (s.archived_at IS NOT NULL AND s.attention_archived_through_at IS NULL)
          OR EXISTS (SELECT 1 FROM code_attention_events e WHERE e.code_session_id = s.id AND e.settled_at IS NULL)
        ) ORDER BY s.id LIMIT 100`, [after]);
      for (const { id } of sessions) {
        const change = await this.withSession(id, () => this.db.withTransaction((tx) => reconcileSession(tx, id)));
        publishAttentionChange(this.hub, change);
      }
      if (sessions.length < 100) return;
      after = sessions.at(-1)!.id;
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

  private anchor(token: string | undefined, ownerId: string, scope: string, revision: string): string | undefined {
    if (!token) return;
    try {
      const bytes = Buffer.from(token, 'base64url');
      const decoder = createDecipheriv('aes-256-gcm', this.cursorKey, bytes.subarray(0, 12));
      decoder.setAuthTag(bytes.subarray(12, 28));
      const cursor = JSON.parse(Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]).toString()) as Cursor;
      if (cursor.ownerId === ownerId && cursor.scope === scope && cursor.revision === revision && Date.now() < cursor.expires) return cursor.anchor;
    } catch {
      // 畸形、过期和不匹配的游标统一要求重新获取快照。
    }
    throw staleCursor();
  }

  private page<T extends { id: string }>(items: T[], limit: number, ownerId: string, scope: string,
    revision: string, expires: number, cursor?: string): { items: T[]; next: string | null } {
    const anchor = this.anchor(cursor, ownerId, scope, revision);
    const index = anchor === undefined ? -1 : items.findIndex(({ id }) => id === anchor);
    if (anchor !== undefined && index === -1) throw staleCursor();
    const page = items.slice(index + 1, index + 1 + limit);
    const last = page.at(-1);
    return { items: page, next: last && index + 1 + limit < items.length
      ? this.seal({ ownerId, scope, revision, anchor: last.id, expires }) : null };
  }

  private groupDto(group: Group, ownerId: string, revision: string, limit: number, expires: number, cursor?: string): CodeAttentionGroupDto {
    const first = asDto(group.rows[0]);
    const last = asDto(group.rows.at(-1)!);
    const page = this.page(group.rows, limit, ownerId, `group:${group.id}`, revision, expires, cursor);
    return { id: group.id, sessionId: first.sessionId, kind: first.kind as RecentKind, firstAt: first.occurredAt, lastAt: last.occurredAt,
      sourceCount: group.rows.length, unreadCount: group.rows.filter((row) => !row.read_at).length,
      items: page.items.map(asDto), cursor: page.next };
  }

  private expires(rows: EventRow[]): number {
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    return rows.reduce((expiry, row) => isPending(row) ? expiry : Math.min(expiry, new Date(row.occurred_at).getTime() + weekMs),
      Date.now() + CURSOR_LIFETIME);
  }

  list(ownerId: string, query: ListQuery): Promise<CodeAttentionListDto> {
    return this.snapshot(async (tx) => {
      if (query.sessionId) {
        const [session] = await tx.query(`SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1 AND s.archived_at IS NULL`, [query.sessionId]);
        if (!session) throw missing();
      }
      const state = await readState(tx, ownerId);
      const all = await rowsForOwner(tx, ownerId);
      const rows = query.sessionId ? all.filter((row) => row.code_session_id === query.sessionId) : all;
      const pending = rows.filter((row) => isPending(row) && !row.ignored_at);
      const ignored = rows.filter((row) => row.ignored_at);
      const recent = state.quiet ? [] : groupRecent(rows);
      if (query.view === 'all' && query.cursor) throw staleCursor();
      const scope = `${query.view}:${query.sessionId ?? ''}`;
      const expires = this.expires(all);
      const page = <T extends { id: string }>(items: T[], view: Exclude<AttentionView, 'all'>) => {
        if (query.view === 'all') return { items: items.slice(0, query.limit), next: null };
        if (query.view !== view) return { items: [], next: null };
        return this.page(items, query.limit, ownerId, scope, state.revision, expires, query.cursor);
      };
      const pendingPage = page(pending, 'pending');
      const ignoredPage = page(ignored, 'ignored');
      const recentPage = page(recent, 'recent');
      return { ...state, counts: countEvents(all, state.quiet),
        pending: pendingPage.items.map(asDto), ignored: ignoredPage.items.map(asDto),
        recent: recentPage.items.map((group) => this.groupDto(group, ownerId, state.revision, query.limit, expires)),
        nextCursor: pendingPage.next ?? recentPage.next ?? ignoredPage.next };
    });
  }

  group(ownerId: string, id: string, query: { revision: string; limit: number; cursor?: string }): Promise<CodeAttentionGroupDto> {
    return this.snapshot(async (tx) => {
      const state = await readState(tx, ownerId);
      if (query.revision !== state.revision) throw staleCursor();
      if (state.quiet) throw missing();
      const rows = await rowsForOwner(tx, ownerId);
      const group = groupRecent(rows).find((item) => item.id === id);
      if (!group) throw missing();
      return this.groupDto(group, ownerId, state.revision, query.limit, this.expires(rows), query.cursor);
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
