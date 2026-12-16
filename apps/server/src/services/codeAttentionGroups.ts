/**
 * 「需要你」收件箱分组投影（apps/server，S13）。
 * 职责：按首条十分钟锚点从权威来源重建分组缓存，维护整理状态/到期时点/未读汇总，
 * 并支持尾部追加与读态的增量更新；所有重建与写路径共用账号版本锁顺序。
 */
import type { DbTx } from '../db/index.js';

export type RecentKind = 'failed' | 'disconnected' | 'aborted' | 'root_completed';
export const RECENT_KINDS: readonly RecentKind[] = ['failed', 'disconnected', 'aborted', 'root_completed'];
export const RECENT_KIND_SQL = "('failed','disconnected','aborted','root_completed')";
export const CURSOR_LIFETIME_MS = 600_000;

export interface OwnerStateSnapshot {
  revision: string;
  quiet: boolean;
}

export interface ProjectionMeta {
  sourceRevision: string;
  generation: string;
  dirty: boolean;
  recentUnreadCount: string;
  validUntilText: string | null;
  validUntilMs: string | null;
}

export interface FreshProjectionContext {
  state: OwnerStateSnapshot;
  meta: ProjectionMeta;
  nowText: string;
  nowMs: number;
  /** 游标有效期上限：当前库时点起十分钟，若近期动态更早到期则取其到期时刻。 */
  expiresMs: number;
}

export type ProjectionWriteHint =
  | { kind: 'none' }
  | { kind: 'dirty' }
  | { kind: 'read'; eventIds: string[] }
  | { kind: 'recent_append'; eventId: string };

/** 单批派生分组写入完成后的批次信息；恢复测试接缝按批触发，后续按批读写可继续复用。 */
export interface ProjectionGroupBatch {
  ownerId: string;
  batchIndex: number;
  batchGroups: number;
  totalGroups: number;
}

export interface RefreshProjectionResult {
  revision: string;
  quiet: boolean;
  bumped: boolean;
  changed: boolean;
  meta: ProjectionMeta;
}

type ProjectionRow = {
  revision: string;
  quiet: boolean;
  now_text: string;
  now_ms: string;
  has_meta: boolean;
  meta_revision: string | null;
  generation: string | null;
  dirty: boolean | null;
  recent_unread_count: string | null;
  valid_until_text: string | null;
  valid_until_ms: string | null;
  expired: boolean | null;
};

function toMeta(row: ProjectionRow): ProjectionMeta {
  return {
    sourceRevision: row.meta_revision ?? '0',
    generation: row.generation ?? '0',
    dirty: Boolean(row.dirty),
    recentUnreadCount: row.recent_unread_count ?? '0',
    validUntilText: row.valid_until_text,
    validUntilMs: row.valid_until_ms,
  };
}

function isFreshRow(row: ProjectionRow): boolean {
  return Boolean(row.has_meta) && !row.dirty && row.meta_revision === row.revision && !row.expired;
}

function contextFromRow(row: ProjectionRow): FreshProjectionContext {
  const meta = toMeta(row);
  const nowMs = Number(row.now_ms);
  const untilMs = row.valid_until_ms === null ? null : Number(row.valid_until_ms);
  return {
    state: { revision: row.revision, quiet: Boolean(row.quiet) },
    meta,
    nowText: row.now_text,
    nowMs,
    expiresMs: untilMs === null ? nowMs + CURSOR_LIFETIME_MS : Math.min(nowMs + CURSOR_LIFETIME_MS, untilMs),
  };
}

const PROJECTION_SELECT = `SELECT os.revision::text AS revision, os.quiet,
    t.now::text AS now_text,
    (FLOOR(EXTRACT(EPOCH FROM t.now) * 1000))::bigint::text AS now_ms,
    m.owner_user_id IS NOT NULL AS has_meta,
    m.source_revision::text AS meta_revision,
    m.generation::text AS generation,
    m.dirty,
    m.recent_unread_count::text AS recent_unread_count,
    m.valid_until::text AS valid_until_text,
    (FLOOR(EXTRACT(EPOCH FROM m.valid_until) * 1000))::bigint::text AS valid_until_ms,
    (m.valid_until IS NOT NULL AND m.valid_until <= t.now) AS expired
  FROM code_attention_owner_state os
  CROSS JOIN (SELECT clock_timestamp() AS now) t
  LEFT JOIN code_attention_group_cache_meta m ON m.owner_user_id = os.owner_user_id
  WHERE os.owner_user_id = $1`;

/**
 * 快路径读取：短 REPEATABLE READ 事务内取得账号版本共享锁与同一库时点，
 * 只有整理状态干净、版本一致且未到期时才返回可读上下文。
 */
export async function readFreshProjectionContext(tx: DbTx, ownerId: string): Promise<FreshProjectionContext | null> {
  const [row] = await tx.query<ProjectionRow>(`${PROJECTION_SELECT} FOR SHARE OF os`, [ownerId]);
  if (!row || !isFreshRow(row)) return null;
  return contextFromRow(row);
}

/**
 * 到期来源按幂等结清收敛为最小记录（保留键与结清时点供周期对账）。
 * 必须在取得账号版本锁之前调用，遵守「先来源、后账号版本锁」的写锁顺序。
 */
export async function settleExpiredRecentEventsTx(tx: DbTx, ownerId: string): Promise<void> {
  await tx.query(
    `UPDATE code_attention_events
     SET settled_at = clock_timestamp(), settled_reason = 'expired'
     WHERE owner_user_id = $1 AND settled_at IS NULL
       AND kind IN ${RECENT_KIND_SQL}
       AND occurred_at <= clock_timestamp() - INTERVAL '7 days'`,
    [ownerId]
  );
}

/** 锁内重建入口：供读路径失效刷新、启动初始化与恢复事务共用。 */
export async function refreshOwnerProjectionTx(
  tx: DbTx,
  ownerId: string,
  options: {
    allowExpiryBump: boolean; force?: boolean; minGeneration?: string | null;
    onGroupBatchWritten?: (batch: ProjectionGroupBatch) => void | Promise<void>;
  }
): Promise<RefreshProjectionResult> {
  // 仅对仍存在的账号初始化状态行；已删除账号由外键级联收口。
  await tx.query(
    `INSERT INTO code_attention_owner_state (owner_user_id)
     SELECT id FROM users WHERE id = $1
     ON CONFLICT (owner_user_id) DO NOTHING`,
    [ownerId]
  );
  const [locked] = await tx.query<ProjectionRow>(`${PROJECTION_SELECT} FOR UPDATE OF os`, [ownerId]);
  if (!locked) throw new Error('Attention owner state missing');
  const nowText = locked.now_text;
  let stateRevision = locked.revision;
  const quiet = Boolean(locked.quiet);
  const force = Boolean(options.force);
  let bumped = false;

  if (!force && isFreshRow(locked)) {
    return {
      revision: stateRevision,
      quiet,
      bumped: false,
      changed: false,
      meta: toMeta(locked),
    };
  }

  // 干净投影跨过最早到期时点：先推进账号版本，使旧游标明确失效后再重建。
  const needsExpiryBump = Boolean(options.allowExpiryBump) && !force &&
    Boolean(locked.has_meta) && !locked.dirty &&
    locked.meta_revision === locked.revision && Boolean(locked.expired);
  if (needsExpiryBump) {
    const [advanced] = await tx.query<{ revision: string }>(
      `UPDATE code_attention_owner_state
       SET revision = revision + 1, updated_at = NOW()
       WHERE owner_user_id = $1
       RETURNING revision::text AS revision`,
      [ownerId]
    );
    stateRevision = advanced.revision;
    bumped = true;
  }

  const currentGen = locked.generation ? BigInt(locked.generation) : 0n;
  const minGen = options.minGeneration ? BigInt(options.minGeneration) : 0n;
  const nextGeneration = ((currentGen > minGen ? currentGen : minGen) + 1n).toString();

  await tx.query('DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1', [ownerId]);
  // 先建立/占用整理状态行，满足分组表对整理状态的外键；本事务提交前会写为干净版本。
  await tx.query(
    `INSERT INTO code_attention_group_cache_meta
      (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
     VALUES ($1, $2::bigint, $3::bigint, TRUE, 0, NULL)
     ON CONFLICT (owner_user_id) DO UPDATE SET
       source_revision = EXCLUDED.source_revision,
       generation = EXCLUDED.generation,
       dirty = TRUE`,
    [ownerId, stateRevision, nextGeneration]
  );
  // 锁内只读一次权威来源快照，按每条分区（会话+类别）以组首锚定十分钟遍历；保留数据库微秒精度。
  const recentRows = await tx.query<{
    id: string; code_session_id: string; kind: RecentKind;
    occurred_at_text: string; occurred_us: string; unread: boolean;
  }>(
    `SELECT e.id::text AS id, e.code_session_id::text AS code_session_id, e.kind,
       e.occurred_at::text AS occurred_at_text,
       (EXTRACT(EPOCH FROM e.occurred_at) * 1000000)::bigint::text AS occurred_us,
       (e.read_at IS NULL) AS unread
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.owner_user_id = $1 AND e.settled_at IS NULL AND e.ignored_at IS NULL
       AND e.kind IN ${RECENT_KIND_SQL}
       AND s.archived_at IS NULL
       AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
       AND e.occurred_at > $2::timestamptz - INTERVAL '7 days'
     ORDER BY e.code_session_id, e.kind, e.occurred_at, e.id`,
    [ownerId, nowText]
  );
  const windowUs = 10n * 60n * 1_000_000n;
  const groups: Array<{
    anchorId: string; sessionId: string; kind: RecentKind;
    firstAt: string; lastAt: string; sourceCount: bigint; unreadCount: bigint;
  }> = [];
  let current: (typeof groups)[number] | null = null;
  let currentEndUs = 0n;
  for (const row of recentRows) {
    const occurredUs = BigInt(row.occurred_us);
    if (
      !current || current.sessionId !== row.code_session_id || current.kind !== row.kind ||
      occurredUs > currentEndUs
    ) {
      if (current) groups.push(current);
      current = {
        anchorId: row.id, sessionId: row.code_session_id, kind: row.kind,
        firstAt: row.occurred_at_text, lastAt: row.occurred_at_text,
        sourceCount: 1n, unreadCount: row.unread ? 1n : 0n,
      };
      // 恰十分钟含在组内；超过组首十分钟的事件成为下一组锚点。
      currentEndUs = occurredUs + windowUs;
    } else {
      current.lastAt = row.occurred_at_text;
      current.sourceCount += 1n;
      if (row.unread) current.unreadCount += 1n;
    }
  }
  if (current) groups.push(current);
  let batchIndex = 0;
  for (let start = 0; start < groups.length; start += 500) {
    const chunk = groups.slice(start, start + 500);
    await tx.query(
      `INSERT INTO code_attention_recent_groups
        (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
       SELECT $1::uuid, t.anchor_id, t.code_session_id, t.kind, t.first_at, t.last_at,
         t.source_count, t.unread_count, t.generation
       FROM unnest($2::uuid[], $3::uuid[], $4::varchar[], $5::timestamptz[], $6::timestamptz[],
         $7::bigint[], $8::bigint[], $9::bigint[])
         AS t(anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)`,
      [
        ownerId, chunk.map((group) => group.anchorId), chunk.map((group) => group.sessionId),
        chunk.map((group) => group.kind), chunk.map((group) => group.firstAt), chunk.map((group) => group.lastAt),
        chunk.map((group) => group.sourceCount.toString()), chunk.map((group) => group.unreadCount.toString()),
        chunk.map(() => nextGeneration),
      ]
    );
    batchIndex += 1;
    await options.onGroupBatchWritten?.({
      ownerId, batchIndex, batchGroups: chunk.length, totalGroups: groups.length,
    });
  }

  const [stats] = await tx.query<{
    recent_unread_count: string; valid_until_text: string | null; valid_until_ms: string | null;
  }>(
    `SELECT COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL)::text AS recent_unread_count,
      MIN(e.occurred_at + INTERVAL '7 days')::text AS valid_until_text,
      (FLOOR(EXTRACT(EPOCH FROM MIN(e.occurred_at + INTERVAL '7 days')) * 1000))::bigint::text AS valid_until_ms
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.owner_user_id = $1 AND e.settled_at IS NULL
       AND e.kind IN ${RECENT_KIND_SQL}
       AND s.archived_at IS NULL
       AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
       AND e.occurred_at > $2::timestamptz - INTERVAL '7 days'`,
    [ownerId, nowText]
  );

  await tx.query(
    `INSERT INTO code_attention_group_cache_meta
      (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
     VALUES ($1, $2::bigint, $3::bigint, FALSE, $4::bigint, $5::timestamptz)
     ON CONFLICT (owner_user_id) DO UPDATE SET
       source_revision = EXCLUDED.source_revision,
       generation = EXCLUDED.generation,
       dirty = FALSE,
       recent_unread_count = EXCLUDED.recent_unread_count,
       valid_until = EXCLUDED.valid_until`,
    [ownerId, stateRevision, nextGeneration, stats?.recent_unread_count ?? '0', stats?.valid_until_text ?? null]
  );

  return {
    revision: stateRevision,
    quiet,
    bumped,
    changed: true,
    meta: {
      sourceRevision: stateRevision,
      generation: nextGeneration,
      dirty: false,
      recentUnreadCount: stats?.recent_unread_count ?? '0',
      validUntilText: stats?.valid_until_text ?? null,
      validUntilMs: stats?.valid_until_ms ?? null,
    },
  };
}

async function markProjectionDirtyTx(tx: DbTx, ownerId: string, sourceRevision: string): Promise<void> {
  await tx.query(
    `INSERT INTO code_attention_group_cache_meta
      (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
     VALUES ($1, $2::bigint, 0, TRUE, 0, NULL)
     ON CONFLICT (owner_user_id) DO UPDATE SET
       source_revision = EXCLUDED.source_revision,
       dirty = TRUE`,
    [ownerId, sourceRevision]
  );
}

async function readMetaForWrite(
  tx: DbTx,
  ownerId: string
): Promise<{
  sourceRevision: string; generation: string; dirty: boolean;
  recentUnreadCount: string; expired: boolean; nowText: string;
} | null> {
  const [row] = await tx.query<{
    source_revision: string; generation: string; dirty: boolean;
    recent_unread_count: string; expired: boolean; now_text: string;
  }>(
    `SELECT m.source_revision::text AS source_revision, m.generation::text AS generation,
      m.dirty, m.recent_unread_count::text AS recent_unread_count,
      (m.valid_until IS NOT NULL AND m.valid_until <= t.now) AS expired, t.now::text AS now_text
     FROM code_attention_group_cache_meta m
     CROSS JOIN (SELECT clock_timestamp() AS now) t
     WHERE m.owner_user_id = $1`,
    [ownerId]
  );
  if (!row) return null;
  return {
    sourceRevision: row.source_revision,
    generation: row.generation,
    dirty: Boolean(row.dirty),
    recentUnreadCount: row.recent_unread_count,
    expired: Boolean(row.expired),
    nowText: row.now_text,
  };
}

function isPreviousRevision(metaRevision: string, newRevision: string): boolean {
  try {
    return BigInt(metaRevision) === BigInt(newRevision) - 1n;
  } catch {
    return false;
  }
}

async function tryIncrementalReadUpdate(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  eventIds: string[],
  meta: { generation: string; nowText: string }
): Promise<boolean> {
  if (!eventIds.length) {
    await tx.query(
      `UPDATE code_attention_group_cache_meta
       SET source_revision = $2::bigint
       WHERE owner_user_id = $1`,
      [ownerId, newRevision]
    );
    return true;
  }
  const rows = await tx.query<{ anchor_id: string | null; count: number; has_unmatched: boolean }>(
    `WITH changed AS (
      SELECT e.id, e.code_session_id, e.kind, e.occurred_at
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.owner_user_id = $1 AND e.id = ANY($2::uuid[])
        AND e.read_at IS NOT NULL AND e.settled_at IS NULL AND e.ignored_at IS NULL
        AND e.kind IN ${RECENT_KIND_SQL}
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > $3::timestamptz - INTERVAL '7 days'
    ), mapped AS (
      SELECT c.id, g.anchor_id
      FROM changed c
      LEFT JOIN LATERAL (
        SELECT g.anchor_id
        FROM code_attention_recent_groups g
        WHERE g.owner_user_id = $1 AND g.generation = $4::bigint
          AND g.code_session_id = c.code_session_id AND g.kind = c.kind
          AND (g.first_at, g.anchor_id) <= (c.occurred_at, c.id)
          AND c.occurred_at <= g.first_at + INTERVAL '10 minutes'
        ORDER BY g.first_at DESC, g.anchor_id DESC LIMIT 1
      ) g ON TRUE
    )
    SELECT anchor_id::text AS anchor_id, COUNT(*)::int AS count,
      BOOL_OR(anchor_id IS NULL) AS has_unmatched
    FROM mapped GROUP BY anchor_id`,
    [ownerId, eventIds, meta.nowText, meta.generation]
  );
  if (!rows.length) {
    await tx.query(
      `UPDATE code_attention_group_cache_meta SET source_revision = $2::bigint WHERE owner_user_id = $1`,
      [ownerId, newRevision]
    );
    return true;
  }
  if (rows.some((row) => row.anchor_id === null || Boolean(row.has_unmatched))) return false;
  const anchors = rows.map((row) => row.anchor_id!);
  const counts = rows.map((row) => String(row.count));
  const total = rows.reduce((sum, row) => sum + Number(row.count), 0);
  const updated = await tx.query<{ anchor_id: string }>(
    `UPDATE code_attention_recent_groups g
     SET unread_count = GREATEST(0, g.unread_count - c.cnt)
     FROM unnest($2::uuid[], $3::bigint[]) AS c(anchor_id, cnt)
     WHERE g.owner_user_id = $1 AND g.generation = $4::bigint AND g.anchor_id = c.anchor_id
     RETURNING g.anchor_id::text AS anchor_id`,
    [ownerId, anchors, counts, meta.generation]
  );
  if (updated.length !== anchors.length) return false;
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         recent_unread_count = GREATEST(0, recent_unread_count - $3::bigint)
     WHERE owner_user_id = $1`,
    [ownerId, newRevision, String(total)]
  );
  return true;
}

async function tryIncrementalRecentAppend(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  eventId: string,
  meta: { generation: string; nowText: string }
): Promise<boolean> {
  const [event] = await tx.query<{
    id: string; code_session_id: string; kind: RecentKind; occurred_at_text: string;
    read_at: unknown; ignored_at: unknown; settled_at: unknown;
    archived_at: unknown; attention_archived_through_at: unknown;
    deadline_text: string; visible: boolean;
  }>(
    `SELECT e.id::text AS id, e.code_session_id, e.kind, e.occurred_at::text AS occurred_at_text,
      e.read_at, e.ignored_at, e.settled_at,
      (e.occurred_at + INTERVAL '7 days')::text AS deadline_text,
      (s.archived_at IS NULL AND e.settled_at IS NULL AND e.ignored_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > $2::timestamptz - INTERVAL '7 days') AS visible
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.id = $1 AND e.owner_user_id = $3 AND e.kind IN ${RECENT_KIND_SQL}`,
    [eventId, meta.nowText, ownerId]
  );
  if (!event) return false;
  if (!event.visible) {
    await tx.query(
      `UPDATE code_attention_group_cache_meta SET source_revision = $2::bigint WHERE owner_user_id = $1`,
      [ownerId, newRevision]
    );
    return true;
  }
  const [tail] = await tx.query<{ id: string }>(
    `SELECT e.id::text AS id
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.owner_user_id = $1 AND e.code_session_id = $2 AND e.kind = $3
       AND e.settled_at IS NULL AND e.ignored_at IS NULL
       AND s.archived_at IS NULL
       AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
       AND e.occurred_at > $4::timestamptz - INTERVAL '7 days'
     ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`,
    [ownerId, event.code_session_id, event.kind, meta.nowText]
  );
  if (!tail || tail.id !== event.id) return false;

  const [lastGroup] = await tx.query<{
    anchor_id: string; joins: boolean;
  }>(
    `SELECT anchor_id::text AS anchor_id,
      ($2::timestamptz <= first_at + INTERVAL '10 minutes') AS joins
     FROM code_attention_recent_groups
     WHERE owner_user_id = $1 AND code_session_id = $3 AND kind = $4 AND generation = $5::bigint
     ORDER BY last_at DESC, anchor_id DESC LIMIT 1`,
    [ownerId, event.occurred_at_text, event.code_session_id, event.kind, meta.generation]
  );
  const unread = event.read_at === null ? '1' : '0';
  if (lastGroup && Boolean(lastGroup.joins)) {
    await tx.query(
      `UPDATE code_attention_recent_groups
       SET last_at = $4::timestamptz,
           source_count = source_count + 1,
           unread_count = unread_count + $5::bigint
       WHERE owner_user_id = $1 AND anchor_id = $2::uuid AND generation = $3::bigint`,
      [ownerId, lastGroup.anchor_id, meta.generation, event.occurred_at_text, unread]
    );
  } else {
    await tx.query(
      `INSERT INTO code_attention_recent_groups
        (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
       VALUES ($1, $2::uuid, $3, $4, $5::timestamptz, $5::timestamptz, 1, $6::bigint, $7::bigint)`,
      [ownerId, event.id, event.code_session_id, event.kind, event.occurred_at_text, unread, meta.generation]
    );
  }
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         recent_unread_count = recent_unread_count + $3::bigint,
         valid_until = LEAST(COALESCE(valid_until, $4::timestamptz), $4::timestamptz)
     WHERE owner_user_id = $1`,
    [ownerId, newRevision, unread, event.deadline_text]
  );
  return true;
}

/**
 * 来源写入口在推进账号版本后调用：同事务更新派生分组/汇总，复杂变化持久标脏待读时重建。
 */
export async function touchProjectionAfterWrite(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  hint: ProjectionWriteHint
): Promise<void> {
  if (hint.kind === 'none') {
    await tx.query(
      `INSERT INTO code_attention_group_cache_meta
        (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
       VALUES ($1, $2::bigint, 0, TRUE, 0, NULL)
       ON CONFLICT (owner_user_id) DO UPDATE SET source_revision = EXCLUDED.source_revision`,
      [ownerId, newRevision]
    );
    return;
  }
  if (hint.kind === 'dirty') {
    await markProjectionDirtyTx(tx, ownerId, newRevision);
    return;
  }
  const meta = await readMetaForWrite(tx, ownerId);
  if (
    !meta || meta.dirty || meta.expired || !isPreviousRevision(meta.sourceRevision, newRevision)
  ) {
    await markProjectionDirtyTx(tx, ownerId, newRevision);
    return;
  }
  let applied = false;
  if (hint.kind === 'read') {
    applied = await tryIncrementalReadUpdate(tx, ownerId, newRevision, hint.eventIds, meta);
  } else {
    applied = await tryIncrementalRecentAppend(tx, ownerId, newRevision, hint.eventId, meta);
  }
  if (!applied) await markProjectionDirtyTx(tx, ownerId, newRevision);
}

/**
 * 启动初始化：为空库/旧库所有主人建立有效空投影，或强制从权威来源完整重建。
 * 不改变已对账版本，避免重启产生虚假版本跳变。
 */
export async function initializeAttentionProjectionsTx(tx: DbTx): Promise<void> {
  await tx.query(
    `INSERT INTO code_attention_owner_state (owner_user_id)
     SELECT id FROM users WHERE role = 'owner' AND status = 'active'
     ON CONFLICT (owner_user_id) DO NOTHING`
  );
  const owners = await tx.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM code_attention_owner_state ORDER BY owner_user_id'
  );
  for (const owner of owners) {
    await settleExpiredRecentEventsTx(tx, owner.owner_user_id);
    await refreshOwnerProjectionTx(tx, owner.owner_user_id, { allowExpiryBump: false, force: true });
  }
}

/**
 * 恢复事务内按恢复前代号推进新一代并重建全部主人投影（含无来源的有效空投影）。
 * 版本已由恢复流程统一推进，此处不再追加版本。
 */
export async function rebuildAttentionProjectionsForRestoreTx(
  tx: DbTx,
  preReplaceGenerations: Map<string, string>,
  options: { onGroupBatchWritten?: (batch: ProjectionGroupBatch) => void | Promise<void> } = {}
): Promise<void> {
  await tx.query(
    `INSERT INTO code_attention_owner_state (owner_user_id)
     SELECT id FROM users WHERE role = 'owner' AND status = 'active'
     ON CONFLICT (owner_user_id) DO NOTHING`
  );
  const owners = await tx.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM code_attention_owner_state ORDER BY owner_user_id'
  );
  for (const owner of owners) {
    await settleExpiredRecentEventsTx(tx, owner.owner_user_id);
    await refreshOwnerProjectionTx(tx, owner.owner_user_id, {
      allowExpiryBump: false,
      force: true,
      minGeneration: preReplaceGenerations.get(owner.owner_user_id) ?? null,
      onGroupBatchWritten: options.onGroupBatchWritten,
    });
  }
}

export async function readProjectionGenerationMap(tx: DbTx): Promise<Map<string, string>> {
  const present = await tx.query<{ present: string | null }>(
    `SELECT to_regclass('public.code_attention_group_cache_meta')::text AS present`
  );
  const map = new Map<string, string>();
  if (!present[0]?.present) return map;
  const rows = await tx.query<{ owner_user_id: string; generation: string }>(
    'SELECT owner_user_id, generation::text AS generation FROM code_attention_group_cache_meta'
  );
  for (const row of rows) map.set(row.owner_user_id, row.generation);
  return map;
}
