import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  ErrorCode,
  type AttentionAction,
  type AttentionKind,
  type CodeAttentionChanged,
  type CodeAttentionCountsDto,
  type CodeAttentionEventDto,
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
export type AttentionView = 'all' | 'pending' | 'recent' | 'ignored';
type Change = CodeAttentionChanged & { ownerId: string };
type DateValue = Date | string;
type EventRow = {
  id: string; code_session_id: string; kind: AttentionKind; source_id: string | null;
  occurred_at: DateValue; read_at: DateValue | null; ignored_at: DateValue | null;
};
type State = { revision: string; quiet: boolean };
type ListQuery = { view: AttentionView; sessionId?: string; limit: number; cursor?: string };
type Cursor = { ownerId: string; scope: string; revision: string; anchor: string };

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

async function advanceRevision(tx: DbTx, ownerId: string, affectedIds: string[], refetchAll = false): Promise<Change> {
  const [row] = await tx.query<{ revision: string }>(`INSERT INTO code_attention_owner_state (owner_user_id, revision)
    VALUES ($1, 1) ON CONFLICT (owner_user_id) DO UPDATE SET
    revision = code_attention_owner_state.revision + 1, updated_at = NOW() RETURNING revision::text`, [ownerId]);
  const all = refetchAll || affectedIds.length > 100;
  return { ownerId, revision: row.revision, affectedIds: all ? [] : affectedIds, refetchAll: all };
}

export function publishAttentionChange(hub: ClientHub, change: Change | undefined): void {
  if (!change) return;
  const { ownerId, ...payload } = change;
  hub.sendCodeAttentionChanged(ownerId, payload);
}

/** 来源入口持有会话锁。重复上报只能命中同一个来源键。 */
export async function recordPendingAttention(tx: DbTx, sessionId: string, kind: PendingKind, sourceId: string): Promise<Change | undefined> {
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
export async function settlePendingAttention(tx: DbTx, sessionId: string, sourceIds: string[],
  reason: 'source_resolved' | 'source_invalid'): Promise<Change | undefined> {
  if (!sourceIds.length) return;
  const rows = await tx.query<{ id: string; owner_user_id: string }>(`UPDATE code_attention_events
    SET settled_at = NOW(), settled_reason = $3
    WHERE code_session_id = $1 AND source_id = ANY($2::uuid[]) AND settled_at IS NULL RETURNING id, owner_user_id`,
  [sessionId, sourceIds, reason]);
  if (rows.length) return advanceRevision(tx, rows[0].owner_user_id, rows.map(({ id }) => id));
}

async function rowsForOwner(tx: DbTx, ownerId: string): Promise<EventRow[]> {
  return tx.query<EventRow>(`SELECT e.id, e.code_session_id, e.kind, e.source_id, e.occurred_at, e.read_at,
    e.ignored_at ${EVENT_SCOPE}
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

export class CodeAttentionService {
  private readonly cursorKey = randomBytes(32);

  constructor(private readonly db: DbContext, private readonly hub: ClientHub) {}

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
      if (cursor.ownerId === ownerId && cursor.scope === scope && cursor.revision === revision) return cursor.anchor;
    } catch {
      // 畸形、过期和不匹配的游标统一要求重新获取快照。
    }
    throw staleCursor();
  }

  private page<T extends { id: string }>(items: T[], limit: number, ownerId: string, scope: string,
    revision: string, cursor?: string): { items: T[]; next: string | null } {
    const anchor = this.anchor(cursor, ownerId, scope, revision);
    const index = anchor === undefined ? -1 : items.findIndex(({ id }) => id === anchor);
    if (anchor !== undefined && index === -1) throw staleCursor();
    const page = items.slice(index + 1, index + 1 + limit);
    const last = page.at(-1);
    return { items: page, next: last && index + 1 + limit < items.length
      ? this.seal({ ownerId, scope, revision, anchor: last.id }) : null };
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
      if (query.view === 'all' && query.cursor) throw staleCursor();
      const scope = `${query.view}:${query.sessionId ?? ''}`;
      const page = query.view === 'all' ? null : this.page(query.view === 'pending' ? pending : query.view === 'ignored' ? ignored : [],
        query.limit, ownerId, scope, state.revision, query.cursor);
      return { ...state, counts: countEvents(all, state.quiet), recent: [],
        pending: (query.view === 'all' ? pending.slice(0, query.limit) : query.view === 'pending' ? page!.items : []).map(asDto),
        ignored: (query.view === 'all' ? ignored.slice(0, query.limit) : query.view === 'ignored' ? page!.items : []).map(asDto),
        nextCursor: page?.next ?? null };
    });
  }

  counts(ownerId: string): Promise<State & { counts: CodeAttentionCountsDto }> {
    return this.snapshot(async (tx) => {
      const state = await readState(tx, ownerId);
      return { ...state, counts: countEvents(await rowsForOwner(tx, ownerId), state.quiet) };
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
      return { state, changed: changed && changed.revision !== '0', counts: countEvents(await rowsForOwner(tx, ownerId), state.quiet) };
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
      return { change, revision: state.revision, changedIds, counts: countEvents(await rowsForOwner(tx, ownerId), state.quiet) };
    });
    const { change, ...data } = result;
    publishAttentionChange(this.hub, change);
    return data;
  }
}
