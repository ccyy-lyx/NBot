/**
 * 「需要你」收件箱分组投影（apps/server，S13）。
 * 职责：按首条十分钟锚点从权威来源重建分组缓存，维护整理状态/到期时点/未读汇总，
 * 并支持尾部追加、读态、受影响分区增量重算与可见性清理；所有重建与写路径共用账号版本锁顺序。
 * 全量重建与分区重算均使用固定批次按键读写，避免在账号锁内把全账号来源或分组载入内存。
 */
import type { DbTx } from '../db/index.js';

export type RecentKind = 'failed' | 'disconnected' | 'aborted' | 'root_completed';
export const RECENT_KINDS: readonly RecentKind[] = ['failed', 'disconnected', 'aborted', 'root_completed'];
export const RECENT_KIND_SQL = "('failed','disconnected','aborted','root_completed')";
export const CURSOR_LIFETIME_MS = 600_000;

// 统一固定 168 小时口径；timestamptz 的日历 7 days 在跨夏令时会多/少一小时。
const ATTENTION_WINDOW_SQL = "INTERVAL '168 hours'";
const GROUP_WINDOW_SQL = "INTERVAL '10 minutes'";
const GROUP_WINDOW_US = 600_000_000n;
// 固定批次大小：单条变化的分区读取只触达固定上限行，全量重建与清理按键分页。
const PARTITION_SOURCE_BATCH = 100;
const FULL_REBUILD_SOURCE_BATCH = 500;
const GROUP_INSERT_BATCH = 500;
const OLD_GROUP_PAGE_BATCH = 200;
const GROUP_DELETE_BATCH = 500;
export const MAX_INCREMENTAL_PARTITIONS = 200;

/**
 * 数据库投影端把静态可信时间表达式固定成 UTC、带 Z、六位微秒文本。
 * 收件箱来源、分组、到期与刷新读写共用该投影，避免 DateStyle/TimeZone 与驱动本地解析造成月份或精度漂移。
 */
export function attentionUtcTimestampText(expression: string): string {
  return `to_char((${expression}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export interface SourcePosition {
  at: string;
  us: string;
  id: string;
}

export interface RecentEventRef extends SourcePosition {
  sessionId: string;
  kind: RecentKind;
}

export interface PartitionChangeSpan {
  sessionId: string;
  kind: RecentKind;
  minAt: string;
  minUs: string;
  minId: string;
  maxAt: string;
  maxUs: string;
  maxId: string;
}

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

/** 写路径待应用的派生变更；多条来源写入可合并为一次投影更新。 */
export type ProjectionWriteHint =
  | { kind: 'none' }
  | { kind: 'dirty' }
  | { kind: 'read'; eventIds: string[] }
  | { kind: 'recent_append'; event: RecentEventRef; deadlineText: string }
  | {
      kind: 'partitions';
      spans: PartitionChangeSpan[];
      recomputeExpiry: boolean;
      /** 跨批对账仍有窗外未结清来源时保留已过期截止点，让下一次真实读取按已知剩余分区增量收口。 */
      keepExpiredValidUntil?: boolean;
      nowText?: string;
      candidateDeadlines?: string[];
      /** 仅结清/归档既有来源且只处理已存在分组的分区；没有旧组的分区无需重写，避免历史空分区逐项写查询。 */
      settlementOnly?: boolean;
    }
  | {
      kind: 'visibility';
      sessionIds: string[];
      /** 与可见性失效同事务合并的到期分区；仅在当前分类清理后统一推进一次账号版本。 */
      expirySpans?: PartitionChangeSpan[];
      expiryNowText?: string;
      expirySettlementOnly?: boolean;
    };

/** 单批派生分组写入完成后的批次信息；恢复测试接缝按批触发。 */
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

export interface ExpiredSettlement {
  ownerId: string;
  nowText: string;
  settledCount: number;
  /** 本次锁前结清的来源 ID（上限 101 条），用于同版失效帧的 affectedIds。 */
  settledIds: string[];
  /** 本次锁前结清且仍含未忽略来源的到期会话/类别分区键（至多 201 个）；仅内部合并不进入 DTO/帧。 */
  expiredPartitionKeys: string[];
  /** 未忽略到期分区超过固定上限或跨度不完整时转有界全量重建，调用方不再逐分区重算。 */
  overflow: boolean;
  /** 仅包含未忽略（曾属于分组）的到期事件，按分区给出最早与最晚变更位置。 */
  spans: PartitionChangeSpan[];
}

export function compareProjectionPositions(
  left: { us: string; id: string },
  right: { us: string; id: string }
): number {
  const leftUs = BigInt(left.us);
  const rightUs = BigInt(right.us);
  if (leftUs !== rightUs) return leftUs < rightUs ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/** 将同一分区的多个变更位置合并为最早/最晚区间，保证一次增量重算覆盖全部变化。 */
export function mergePartitionSpans(spans: PartitionChangeSpan[]): PartitionChangeSpan[] {
  const merged = new Map<string, PartitionChangeSpan>();
  for (const span of spans) {
    const key = `${span.sessionId}:${span.kind}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...span });
      continue;
    }
    if (compareProjectionPositions(
      { us: span.minUs, id: span.minId }, { us: existing.minUs, id: existing.minId }
    ) < 0) {
      existing.minAt = span.minAt;
      existing.minUs = span.minUs;
      existing.minId = span.minId;
    }
    if (compareProjectionPositions(
      { us: span.maxUs, id: span.maxId }, { us: existing.maxUs, id: existing.maxId }
    ) > 0) {
      existing.maxAt = span.maxAt;
      existing.maxUs = span.maxUs;
      existing.maxId = span.maxId;
    }
  }
  return [...merged.values()];
}

export function spanFromEventRefs(
  sessionId: string,
  kind: RecentKind,
  refs: Array<{ at: string; us: string; id: string }>
): PartitionChangeSpan | null {
  if (!refs.length) return null;
  let min = { at: refs[0]!.at, us: refs[0]!.us, id: refs[0]!.id };
  let max = { ...min };
  for (const ref of refs) {
    const candidate = { at: ref.at, us: ref.us, id: ref.id };
    if (compareProjectionPositions(candidate, min) < 0) min = candidate;
    if (compareProjectionPositions(candidate, max) > 0) max = candidate;
  }
  return {
    sessionId, kind,
    minAt: min.at, minUs: min.us, minId: min.id,
    maxAt: max.at, maxUs: max.us, maxId: max.id,
  };
}

export function singlePositionSpan(
  sessionId: string,
  kind: RecentKind,
  event: RecentEventRef
): PartitionChangeSpan {
  return {
    sessionId, kind,
    minAt: event.at, minUs: event.us, minId: event.id,
    maxAt: event.at, maxUs: event.us, maxId: event.id,
  };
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
    ${attentionUtcTimestampText('t.now')} AS now_text,
    (FLOOR(EXTRACT(EPOCH FROM t.now) * 1000))::bigint::text AS now_ms,
    m.owner_user_id IS NOT NULL AS has_meta,
    m.source_revision::text AS meta_revision,
    m.generation::text AS generation,
    m.dirty,
    m.recent_unread_count::text AS recent_unread_count,
    ${attentionUtcTimestampText('m.valid_until')} AS valid_until_text,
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
 * S25：权限代写校验前按事件 ID 稳定顺序一次锁定本次目标与同一数据库时点已到期、
 * 可能被结清的来源行；返回后续结清唯一允许更新的已锁到期集合。
 * 先锁来源再校验权限代，避免持权限锁等待归档路径已锁的来源行形成环。
 */
export async function lockAttentionSourcesForWriteTx(
  tx: DbTx,
  ownerId: string,
  nowText: string,
  targetEventIds: string[]
): Promise<string[]> {
  const rows = await tx.query<{ id: string; expired: boolean }>(
    `SELECT e.id::text AS id,
       (e.settled_at IS NULL AND e.kind IN ${RECENT_KIND_SQL}
         AND e.occurred_at <= $3::timestamptz - ${ATTENTION_WINDOW_SQL}) AS expired
     FROM code_attention_events e
     WHERE e.owner_user_id = $1
       AND (e.id = ANY($2::uuid[]) OR (
         e.settled_at IS NULL AND e.kind IN ${RECENT_KIND_SQL}
         AND e.occurred_at <= $3::timestamptz - ${ATTENTION_WINDOW_SQL}))
     ORDER BY e.id
     FOR UPDATE`,
    [ownerId, targetEventIds, nowText]
  );
  return rows.filter((row) => row.expired).map((row) => row.id);
}

/**
 * S25 M2-ENG-42：免打扰切换在同一数据库时点冻结后，按事件 ID 稳定顺序一次预锁本主人全部
 * 未结清近期来源，再从同一锁集按冻结 nowText 划出到期集合与仍有效资格集合。
 * 后续只结清/更新该已锁集合，禁止账号版本锁之后再次扫描或锁定未预锁来源。
 */
export async function lockAttentionPreferenceSourcesTx(
  tx: DbTx,
  ownerId: string,
  nowText: string
): Promise<{ eligibilityIds: string[]; expiredIds: string[] }> {
  const rows = await tx.query<{ id: string; expired: boolean }>(
    `SELECT e.id::text AS id,
       (e.occurred_at <= $2::timestamptz - ${ATTENTION_WINDOW_SQL}) AS expired
     FROM code_attention_events e
     WHERE e.owner_user_id = $1
       AND e.settled_at IS NULL
       AND e.kind IN ${RECENT_KIND_SQL}
     ORDER BY e.id
     FOR UPDATE`,
    [ownerId, nowText]
  );
  return {
    eligibilityIds: rows.filter((row) => !row.expired).map((row) => row.id),
    expiredIds: rows.filter((row) => row.expired).map((row) => row.id),
  };
}

/**
 * S25 M2-ENG-42：归档/可见性路径在更新权限单例前，按事件 ID 稳定顺序一次锁齐
 * 本次目标来源与全账号所有待结清到期来源；后续只结清/更新已锁集合，避免与 patch 形成锁环。
 */
export async function lockAttentionVisibilitySourcesTx(
  tx: DbTx,
  ownerId: string,
  nowText: string,
  sessionIds: string[]
): Promise<{ affectedIds: string[]; expiredIds: string[] }> {
  // 空会话集合代表全账号可见性变化；非空时将目标会话来源与到期来源合并为同一有序锁集合。
  const scopedSessionIds = sessionIds.length ? sessionIds : null;
  const rows = await tx.query<{ id: string; in_scope: boolean; expired: boolean }>(
    `SELECT e.id::text AS id,
       ($2::uuid[] IS NULL OR e.code_session_id = ANY($2::uuid[])) AS in_scope,
       (e.kind IN ${RECENT_KIND_SQL}
         AND e.occurred_at <= $3::timestamptz - ${ATTENTION_WINDOW_SQL}) AS expired
     FROM code_attention_events e
     WHERE e.owner_user_id = $1
       AND e.settled_at IS NULL
       AND (
         $2::uuid[] IS NULL OR e.code_session_id = ANY($2::uuid[])
         OR (e.kind IN ${RECENT_KIND_SQL}
           AND e.occurred_at <= $3::timestamptz - ${ATTENTION_WINDOW_SQL})
       )
     ORDER BY e.id
     FOR UPDATE`,
    [ownerId, scopedSessionIds, nowText]
  );
  return {
    affectedIds: rows.filter((row) => row.in_scope).map((row) => row.id),
    expiredIds: rows.filter((row) => row.expired).map((row) => row.id),
  };
}

/**
 * 到期来源按幂等结清收敛为最小记录（保留键与结清时点供周期对账）。
 * 必须在取得账号版本锁之前调用，遵守「先来源、后账号版本锁」的写锁顺序。
 * 返回按受影响分区聚合的最早/最晚位置，供调用方在账号锁内只增量重算受影响分区。
 * S25：传入已锁来源集合时只更新这些已持锁行，不新增来源锁。
 */
async function settleExpiredRecentEventsInternalTx(
  tx: DbTx,
  ownerId: string,
  nowTextInput: string | undefined,
  lockedEventIds?: string[]
): Promise<ExpiredSettlement> {
  if (lockedEventIds && lockedEventIds.length === 0) {
    return {
      ownerId,
      nowText: nowTextInput ?? '',
      settledCount: 0,
      settledIds: [],
      expiredPartitionKeys: [],
      overflow: false,
      spans: [],
    };
  }
  const lockedFilter = lockedEventIds ? ' AND e.id = ANY($3::uuid[])' : '';
  const params: unknown[] = [ownerId, nowTextInput ?? null];
  if (lockedEventIds) params.push(lockedEventIds);
  const rows = await tx.query<{
    settled_count: number;
    settled_ids: string[] | null;
    now_text: string;
    session_id: string | null;
    kind: string | null;
    min_id: string | null;
    min_at: string | null;
    min_us: string | null;
    max_id: string | null;
    max_at: string | null;
    max_us: string | null;
  }>(
    `WITH clock AS (SELECT COALESCE($2::timestamptz, clock_timestamp()) AS now_at),
     expired AS (
       SELECT e.id FROM code_attention_events e, clock
       WHERE e.owner_user_id = $1 AND e.settled_at IS NULL
         AND e.kind IN ${RECENT_KIND_SQL}
         AND e.occurred_at <= clock.now_at - ${ATTENTION_WINDOW_SQL}${lockedFilter}
     ),
     settled AS (
       UPDATE code_attention_events e
       SET settled_at = clock.now_at, settled_reason = 'expired'
       FROM clock, expired x
       WHERE e.id = x.id AND e.settled_at IS NULL
       RETURNING e.id, e.code_session_id, e.kind, e.occurred_at, e.ignored_at
     ),
     summary AS (
       SELECT COUNT(*)::int AS settled_count,
         COALESCE(ARRAY(SELECT id::text FROM settled ORDER BY occurred_at, id LIMIT 101), ARRAY[]::text[]) AS settled_ids
       FROM settled
     ),
     all_partitions AS (
       SELECT DISTINCT code_session_id, kind FROM settled
       WHERE ignored_at IS NULL
       ORDER BY code_session_id, kind LIMIT ${MAX_INCREMENTAL_PARTITIONS + 1}
     ),
     min_pos AS (
       SELECT DISTINCT ON (code_session_id, kind) code_session_id, kind, id, occurred_at
       FROM settled WHERE ignored_at IS NULL
       ORDER BY code_session_id, kind, occurred_at, id
     ),
     max_pos AS (
       SELECT DISTINCT ON (code_session_id, kind) code_session_id, kind, id, occurred_at
       FROM settled WHERE ignored_at IS NULL
       ORDER BY code_session_id, kind, occurred_at DESC, id DESC
     ),
     per_partition AS (
       SELECT p.code_session_id, p.kind,
         min_pos.id AS min_id, min_pos.occurred_at AS min_at,
         FLOOR(EXTRACT(EPOCH FROM min_pos.occurred_at) * 1000000)::bigint::text AS min_us,
         max_pos.id AS max_id, max_pos.occurred_at AS max_at,
         FLOOR(EXTRACT(EPOCH FROM max_pos.occurred_at) * 1000000)::bigint::text AS max_us
       FROM all_partitions p
       LEFT JOIN min_pos ON min_pos.code_session_id = p.code_session_id AND min_pos.kind = p.kind
       LEFT JOIN max_pos ON max_pos.code_session_id = p.code_session_id AND max_pos.kind = p.kind
       ORDER BY p.code_session_id, p.kind
     )
     SELECT s.settled_count, s.settled_ids, ${attentionUtcTimestampText('c.now_at')} AS now_text,
       p.code_session_id::text AS session_id, p.kind,
       p.min_id::text AS min_id, ${attentionUtcTimestampText('p.min_at')} AS min_at, p.min_us,
       p.max_id::text AS max_id, ${attentionUtcTimestampText('p.max_at')} AS max_at, p.max_us
     FROM summary s CROSS JOIN clock c LEFT JOIN per_partition p ON TRUE
     ORDER BY p.code_session_id, p.kind`,
    params
  );
  const first = rows[0];
  const settledCount = Number(first?.settled_count ?? 0);
  const nowText = first?.now_text ?? nowTextInput ?? '';
  const settledIds = first?.settled_ids ?? [];
  const expiredPartitionKeys: string[] = [];
  const spans: PartitionChangeSpan[] = [];
  let partitionCount = 0;
  for (const row of rows) {
    if (!row.session_id || !row.kind) continue;
    partitionCount += 1;
    expiredPartitionKeys.push(`${row.session_id}:${row.kind}`);
    if (!row.min_id || !row.min_at || !row.min_us ||
        !row.max_id || !row.max_at || !row.max_us) continue;
    if (!RECENT_KINDS.includes(row.kind as RecentKind)) continue;
    spans.push({
      sessionId: row.session_id, kind: row.kind as RecentKind,
      minAt: row.min_at, minUs: row.min_us, minId: row.min_id,
      maxAt: row.max_at, maxUs: row.max_us, maxId: row.max_id,
    });
  }
  // 截断上限与溢出判定只针对未忽略分区（已忽略来源不进入分组，无需逐分区重算）。
  // 任一应处理分区缺少完整跨度时同样回退全量，避免只重算一部分留下幽灵组。
  const overflow = partitionCount > MAX_INCREMENTAL_PARTITIONS || spans.length !== partitionCount;
  return {
    ownerId,
    nowText,
    settledCount,
    settledIds,
    expiredPartitionKeys,
    overflow,
    spans: overflow ? [] : spans,
  };
}

/** 到期结清：按现有写入口在账号版本锁前全账号结清到期来源。 */
export async function settleExpiredRecentEventsTx(
  tx: DbTx,
  ownerId: string,
  nowTextInput?: string
): Promise<ExpiredSettlement> {
  // S25 M2-ENG-42：先按 e.id 稳定顺序冻结并锁定全部到期来源，再只结清已锁集合；
  // 禁止让无界到期 UPDATE 自行按扫描顺序加锁，避免与其他来源写入口形成锁序环。
  const nowText = nowTextInput ?? (await tx.query<{ now_text: string }>(
    `SELECT ${attentionUtcTimestampText('clock_timestamp()')} AS now_text`
  ))[0]!.now_text;
  const lockedIds = (await tx.query<{ id: string }>(
    `SELECT e.id::text AS id
       FROM code_attention_events e
      WHERE e.owner_user_id = $1
        AND e.settled_at IS NULL
        AND e.kind IN ${RECENT_KIND_SQL}
        AND e.occurred_at <= $2::timestamptz - ${ATTENTION_WINDOW_SQL}
      ORDER BY e.id
      FOR UPDATE`,
    [ownerId, nowText]
  )).map((row) => row.id);
  return settleExpiredRecentEventsInternalTx(tx, ownerId, nowText, lockedIds);
}

/** S25：只结清本事务已锁定集合内的到期来源，保留原到期边界及投影统计。 */
export async function settleLockedExpiredRecentEventsTx(
  tx: DbTx,
  ownerId: string,
  nowText: string,
  lockedEventIds: string[]
): Promise<ExpiredSettlement> {
  return settleExpiredRecentEventsInternalTx(tx, ownerId, nowText, lockedEventIds);
}

type GroupInsertRow = {
  anchorId: string;
  sessionId: string;
  kind: RecentKind;
  firstAt: string;
  lastAt: string;
  sourceCount: string;
  unreadCount: string;
};

type MetaWriteState = {
  sourceRevision: string;
  generation: string;
  dirty: boolean;
  recentUnreadCount: string;
  validUntilText: string | null;
  validUntilMs: string | null;
  expired: boolean;
  nowText: string;
};

async function insertGroupBatchTx(
  tx: DbTx,
  ownerId: string,
  generation: string,
  chunk: GroupInsertRow[]
): Promise<void> {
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
      chunk.map((group) => group.sourceCount), chunk.map((group) => group.unreadCount),
      chunk.map(() => generation),
    ]
  );
}

async function computeOwnerValidUntil(
  tx: DbTx,
  ownerId: string,
  nowText: string
): Promise<{ validUntilText: string | null; validUntilMs: string | null }> {
  const [row] = await tx.query<{ valid_until_text: string | null; valid_until_ms: string | null }>(
    `SELECT ${attentionUtcTimestampText(`MIN(e.occurred_at) + ${ATTENTION_WINDOW_SQL}`)} AS valid_until_text,
       (FLOOR(EXTRACT(EPOCH FROM (MIN(e.occurred_at) + ${ATTENTION_WINDOW_SQL})) * 1000))::bigint::text AS valid_until_ms
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.owner_user_id = $1 AND e.settled_at IS NULL AND e.kind IN ${RECENT_KIND_SQL}
       AND s.archived_at IS NULL
       AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
       AND e.occurred_at > $2::timestamptz - ${ATTENTION_WINDOW_SQL}`,
    [ownerId, nowText]
  );
  return { validUntilText: row?.valid_until_text ?? null, validUntilMs: row?.valid_until_ms ?? null };
}

/** 删除可见性受影响会话的分组行：固定批次按分区键读取并删除，累计旧未读用于扣减账号汇总。 */
async function deleteVisibilityGroupsTx(
  tx: DbTx,
  ownerId: string,
  sessionIds: string[],
  kinds: readonly RecentKind[] | null
): Promise<bigint> {
  let deletedUnread = 0n;
  for (const sessionId of sessionIds) {
    for (const kind of kinds ?? RECENT_KINDS) {
      let lastAt: string | null = null;
      let lastId: string | null = null;
      for (;;) {
        const rows: Array<{ anchor_id: string; first_at_text: string; unread_count: string }> =
          await tx.query<{ anchor_id: string; first_at_text: string; unread_count: string }>(
            `SELECT anchor_id::text AS anchor_id, ${attentionUtcTimestampText('first_at')} AS first_at_text,
               unread_count::text AS unread_count
             FROM code_attention_recent_groups
             WHERE owner_user_id = $1 AND code_session_id = $2 AND kind = $3
               AND ($4::timestamptz IS NULL OR (first_at, anchor_id) > ($4::timestamptz, $5::uuid))
             ORDER BY first_at ASC, anchor_id ASC LIMIT $6`,
            [ownerId, sessionId, kind, lastAt, lastId, GROUP_DELETE_BATCH]
          );
        if (!rows.length) break;
        const ids = rows.map((row) => row.anchor_id);
        await tx.query(
          'DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1 AND anchor_id = ANY($2::uuid[])',
          [ownerId, ids]
        );
        for (const row of rows) deletedUnread += BigInt(row.unread_count);
        const last = rows[rows.length - 1]!;
        lastAt = last.first_at_text;
        lastId = last.anchor_id;
        if (rows.length < GROUP_DELETE_BATCH) break;
      }
    }
  }
  return deletedUnread;
}

type PartitionSourceRow = {
  id: string;
  occurred_at_text: string;
  occurred_us: string;
  unread: boolean;
};

type OldGroupRow = {
  anchor_id: string;
  first_at_text: string;
  first_at_us: string;
  source_count: string;
  unread_count: string;
};

/**
 * 从受影响分区最早受影响的旧组分界开始顺序重算：
 * 源行与旧组都按固定批次按键读取；越过最晚变化源后遇到相同旧锚且后继不变时复用旧尾部，不重写无关分区行。
 */
async function recomputePartitionTx(
  tx: DbTx,
  ownerId: string,
  generation: string,
  nowText: string,
  span: PartitionChangeSpan
): Promise<bigint> {
  const { sessionId, kind } = span;
  const [containing] = await tx.query<{ anchor_id: string; first_at_text: string; first_at_us: string }>(
    `SELECT anchor_id::text AS anchor_id, ${attentionUtcTimestampText('first_at')} AS first_at_text,
       (FLOOR(EXTRACT(EPOCH FROM first_at) * 1000000))::bigint::text AS first_at_us
     FROM code_attention_recent_groups
     WHERE owner_user_id = $1 AND code_session_id = $2 AND kind = $3 AND generation = $4::bigint
       AND (first_at, anchor_id) <= ($5::timestamptz, $6::uuid)
       AND $5::timestamptz <= first_at + ${GROUP_WINDOW_SQL}
     ORDER BY first_at DESC, anchor_id DESC LIMIT 1`,
    [ownerId, sessionId, kind, generation, span.minAt, span.minId]
  );
  const deleteStart = containing
    ? { at: containing.first_at_text, us: containing.first_at_us, id: containing.anchor_id }
    : { at: span.minAt, us: span.minUs, id: span.minId };
  const maxChanged = { us: span.maxUs, id: span.maxId };

  let oldBuffer: OldGroupRow[] = [];
  let oldIndex = 0;
  let oldLast: { at: string; id: string } | null = null;
  let oldExhausted = false;
  let deleteQueue: string[] = [];
  let oldDeletedUnread = 0n;
  let newInsertedUnread = 0n;
  let newGroups: GroupInsertRow[] = [];

  const flushDeletes = async () => {
    if (!deleteQueue.length) return;
    const ids = deleteQueue;
    deleteQueue = [];
    await tx.query(
      'DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1 AND anchor_id = ANY($2::uuid[]) AND generation = $3::bigint',
      [ownerId, ids, generation]
    );
  };
  const loadOld = async (): Promise<boolean> => {
    if (oldIndex < oldBuffer.length) return true;
    if (oldExhausted) return false;
    const rows = await tx.query<OldGroupRow>(
      `SELECT anchor_id::text AS anchor_id, ${attentionUtcTimestampText('first_at')} AS first_at_text,
         (FLOOR(EXTRACT(EPOCH FROM first_at) * 1000000))::bigint::text AS first_at_us,
         source_count::text AS source_count, unread_count::text AS unread_count
       FROM code_attention_recent_groups
       WHERE owner_user_id = $1 AND code_session_id = $2 AND kind = $3 AND generation = $4::bigint
         AND (first_at, anchor_id) >= ($5::timestamptz, $6::uuid)
         AND ($7::timestamptz IS NULL OR (first_at, anchor_id) > ($7::timestamptz, $8::uuid))
       ORDER BY first_at ASC, anchor_id ASC LIMIT $9`,
      [
        ownerId, sessionId, kind, generation, deleteStart.at, deleteStart.id,
        oldLast?.at ?? null, oldLast?.id ?? null, OLD_GROUP_PAGE_BATCH,
      ]
    );
    oldBuffer = rows;
    oldIndex = 0;
    if (!rows.length) {
      oldExhausted = true;
      return false;
    }
    const last = rows[rows.length - 1]!;
    oldLast = { at: last.first_at_text, id: last.anchor_id };
    if (rows.length < OLD_GROUP_PAGE_BATCH) oldExhausted = true;
    return true;
  };
  const peekOld = async (): Promise<OldGroupRow | undefined> => {
    if (!(await loadOld())) return undefined;
    return oldBuffer[oldIndex];
  };
  const popOld = async (): Promise<OldGroupRow | undefined> => {
    const row = await peekOld();
    if (!row) return undefined;
    oldIndex += 1;
    return row;
  };
  const queueOldDelete = async (row: OldGroupRow) => {
    deleteQueue.push(row.anchor_id);
    oldDeletedUnread += BigInt(row.unread_count);
    if (deleteQueue.length >= GROUP_DELETE_BATCH) await flushDeletes();
  };
  const flushGroupInserts = async () => {
    if (!newGroups.length) return;
    await flushDeletes();
    const chunk = newGroups;
    newGroups = [];
    for (const group of chunk) newInsertedUnread += BigInt(group.unreadCount);
    await insertGroupBatchTx(tx, ownerId, generation, chunk);
  };
  const emitGroup = async (group: GroupInsertRow) => {
    newGroups.push(group);
    if (newGroups.length >= GROUP_INSERT_BATCH) await flushGroupInserts();
  };
  const maybeReuseAt = async (pos: SourcePosition): Promise<boolean> => {
    for (;;) {
      const head = await peekOld();
      if (!head) return false;
      const oldPos = { at: head.first_at_text, us: head.first_at_us, id: head.anchor_id };
      const cmp = compareProjectionPositions(pos, oldPos);
      if (cmp < 0) return false;
      if (cmp === 0) {
        if (head.anchor_id === pos.id && compareProjectionPositions(pos, maxChanged) > 0) return true;
        await popOld();
        await queueOldDelete(head);
        return false;
      }
      await popOld();
      await queueOldDelete(head);
    }
  };

  let current: (GroupInsertRow & { endUs: bigint }) | null = null;
  const startGroup = (pos: SourcePosition): GroupInsertRow & { endUs: bigint } => ({
    anchorId: pos.id, sessionId, kind,
    firstAt: pos.at, lastAt: pos.at, sourceCount: '1', unreadCount: '1',
    endUs: BigInt(pos.us) + GROUP_WINDOW_US,
  });
  const finishCurrent = async () => {
    if (!current) return;
    const { endUs: _endUs, ...group } = current;
    current = null;
    await emitGroup(group);
  };

  let reused = false;
  let cursorAt = deleteStart.at;
  let cursorId = deleteStart.id;
  let firstBatch = true;
  outer: for (;;) {
    const keyCondition = firstBatch
      ? '(e.occurred_at, e.id) >= ($4::timestamptz, $5::uuid)'
      : '(e.occurred_at, e.id) > ($4::timestamptz, $5::uuid)';
    const rows = await tx.query<PartitionSourceRow>(
      `SELECT e.id::text AS id, ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
         (FLOOR(EXTRACT(EPOCH FROM e.occurred_at) * 1000000))::bigint::text AS occurred_us,
         (e.read_at IS NULL) AS unread
       FROM code_attention_events e
       JOIN code_sessions s ON s.id = e.code_session_id
       JOIN authorized_projects p ON p.id = s.project_id
       WHERE e.owner_user_id = $1 AND e.code_session_id = $2 AND e.kind = $3
         AND e.settled_at IS NULL AND e.ignored_at IS NULL
         AND s.archived_at IS NULL
         AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
         AND e.occurred_at > $6::timestamptz - ${ATTENTION_WINDOW_SQL}
         AND ${keyCondition}
       ORDER BY e.occurred_at ASC, e.id ASC LIMIT $7`,
      [ownerId, sessionId, kind, cursorAt, cursorId, nowText, PARTITION_SOURCE_BATCH]
    );
    if (!rows.length) break;
    for (const row of rows) {
      const pos: SourcePosition = { at: row.occurred_at_text, us: row.occurred_us, id: row.id };
      const occurredUs = BigInt(pos.us);
      if (!current) {
        if (await maybeReuseAt(pos)) {
          reused = true;
          break outer;
        }
        current = { ...startGroup(pos), unreadCount: row.unread ? '1' : '0' };
        continue;
      }
      if (occurredUs <= current.endUs) {
        current.lastAt = pos.at;
        current.sourceCount = (BigInt(current.sourceCount) + 1n).toString();
        if (row.unread) current.unreadCount = (BigInt(current.unreadCount) + 1n).toString();
      } else {
        await finishCurrent();
        if (await maybeReuseAt(pos)) {
          reused = true;
          break outer;
        }
        current = { ...startGroup(pos), unreadCount: row.unread ? '1' : '0' };
      }
    }
    const last = rows[rows.length - 1]!;
    cursorAt = last.occurred_at_text;
    cursorId = last.id;
    firstBatch = false;
    if (rows.length < PARTITION_SOURCE_BATCH) break;
  }

  if (!reused) {
    await finishCurrent();
    for (;;) {
      const row = await popOld();
      if (!row) break;
      await queueOldDelete(row);
    }
  }
  await flushGroupInserts();
  await flushDeletes();
  return newInsertedUnread - oldDeletedUnread;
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
        AND e.occurred_at > $3::timestamptz - ${ATTENTION_WINDOW_SQL}
    ), mapped AS (
      SELECT c.id, g.anchor_id
      FROM changed c
      LEFT JOIN LATERAL (
        SELECT g.anchor_id
        FROM code_attention_recent_groups g
        WHERE g.owner_user_id = $1 AND g.generation = $4::bigint
          AND g.code_session_id = c.code_session_id AND g.kind = c.kind
          AND (g.first_at, g.anchor_id) <= (c.occurred_at, c.id)
          AND c.occurred_at <= g.first_at + ${GROUP_WINDOW_SQL}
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
  event: RecentEventRef,
  deadlineText: string,
  meta: { generation: string; nowText: string }
): Promise<boolean> {
  const [row] = await tx.query<{ visible: boolean; unread: boolean }>(
    `SELECT (s.archived_at IS NULL AND e.settled_at IS NULL AND e.ignored_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR $2::timestamptz > s.attention_archived_through_at)
        AND $2::timestamptz > $3::timestamptz - ${ATTENTION_WINDOW_SQL}) AS visible,
        (e.read_at IS NULL) AS unread
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.id = $1 AND e.owner_user_id = $4 AND e.kind IN ${RECENT_KIND_SQL}`,
    [event.id, event.at, meta.nowText, ownerId]
  );
  if (!row) return false;
  if (!row.visible) {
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
       AND e.occurred_at > $4::timestamptz - ${ATTENTION_WINDOW_SQL}
     ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`,
    [ownerId, event.sessionId, event.kind, meta.nowText]
  );
  if (!tail || tail.id !== event.id) return false;

  const [lastGroup] = await tx.query<{ anchor_id: string; joins: boolean }>(
    `SELECT anchor_id::text AS anchor_id,
       ($2::timestamptz <= first_at + ${GROUP_WINDOW_SQL}) AS joins
     FROM code_attention_recent_groups
     WHERE owner_user_id = $1 AND code_session_id = $3 AND kind = $4 AND generation = $5::bigint
     ORDER BY last_at DESC, anchor_id DESC LIMIT 1`,
    [ownerId, event.at, event.sessionId, event.kind, meta.generation]
  );
  const unread = row.unread ? '1' : '0';
  if (lastGroup && Boolean(lastGroup.joins)) {
    await tx.query(
      `UPDATE code_attention_recent_groups
       SET last_at = $4::timestamptz,
           source_count = source_count + 1,
           unread_count = unread_count + $5::bigint
       WHERE owner_user_id = $1 AND anchor_id = $2::uuid AND generation = $3::bigint`,
      [ownerId, lastGroup.anchor_id, meta.generation, event.at, unread]
    );
  } else {
    await tx.query(
      `INSERT INTO code_attention_recent_groups
        (owner_user_id, anchor_id, code_session_id, kind, first_at, last_at, source_count, unread_count, generation)
       VALUES ($1, $2::uuid, $3, $4, $5::timestamptz, $5::timestamptz, 1, $6::bigint, $7::bigint)`,
      [ownerId, event.id, event.sessionId, event.kind, event.at, unread, meta.generation]
    );
  }
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         recent_unread_count = recent_unread_count + $3::bigint,
         valid_until = LEAST(COALESCE(valid_until, $4::timestamptz), $4::timestamptz)
     WHERE owner_user_id = $1`,
    [ownerId, newRevision, unread, deadlineText]
  );
  return true;
}

/** 过滤出当前代确实存在旧分组行的分区；仅结清既有来源时，无旧组分区无需逐项重写。 */
async function existingGroupSpans(
  tx: DbTx,
  ownerId: string,
  generation: string,
  spans: PartitionChangeSpan[]
): Promise<PartitionChangeSpan[]> {
  const merged = mergePartitionSpans(spans);
  if (!merged.length) return [];
  const rows = await tx.query<{ session_id: string; kind: string }>(
    `SELECT DISTINCT code_session_id::text AS session_id, kind
     FROM code_attention_recent_groups
     WHERE owner_user_id = $1 AND generation = $2::bigint
       AND EXISTS (
         SELECT 1 FROM unnest($3::uuid[], $4::varchar[]) AS u(session_id, kind)
         WHERE u.session_id = code_attention_recent_groups.code_session_id
           AND u.kind = code_attention_recent_groups.kind
       )`,
    [ownerId, generation, merged.map((span) => span.sessionId), merged.map((span) => span.kind)]
  );
  const keys = new Set(rows.map((row) => `${row.session_id}:${row.kind}`));
  return merged.filter((span) => keys.has(`${span.sessionId}:${span.kind}`));
}

async function applyPartitionHintToCleanMeta(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  meta: MetaWriteState,
  hint: Extract<ProjectionWriteHint, { kind: 'partitions' }>
): Promise<boolean> {
  const nowText = hint.nowText ?? meta.nowText;
  const mergedSpans = mergePartitionSpans(hint.spans);
  const spans = hint.settlementOnly
    ? await existingGroupSpans(tx, ownerId, meta.generation, mergedSpans)
    : mergedSpans;
  let deltaUnread = 0n;
  for (const span of spans) {
    deltaUnread += await recomputePartitionTx(tx, ownerId, meta.generation, nowText, span);
  }
  let newUnread = BigInt(meta.recentUnreadCount) + deltaUnread;
  if (newUnread < 0n) newUnread = 0n;
  let validUntilText = meta.validUntilText;
  if (hint.recomputeExpiry && !hint.keepExpiredValidUntil) {
    const summary = await computeOwnerValidUntil(tx, ownerId, nowText);
    validUntilText = summary.validUntilText;
  } else if (!hint.keepExpiredValidUntil && hint.candidateDeadlines?.length) {
    const [deadline] = await tx.query<{ deadline_text: string | null }>(
      `SELECT ${attentionUtcTimestampText('MIN(x)')} AS deadline_text FROM unnest($1::timestamptz[]) AS x`,
      [hint.candidateDeadlines]
    );
    const [combined] = await tx.query<{ valid_until_text: string | null }>(
      `SELECT ${attentionUtcTimestampText(
        'CASE WHEN $1::timestamptz IS NULL THEN $2::timestamptz ELSE LEAST($1::timestamptz, $2::timestamptz) END'
      )} AS valid_until_text`,
      [meta.validUntilText, deadline?.deadline_text ?? null]
    );
    validUntilText = combined?.valid_until_text ?? null;
  }
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         dirty = FALSE,
         recent_unread_count = $3::bigint,
         valid_until = $4::timestamptz
     WHERE owner_user_id = $1`,
    [ownerId, newRevision, newUnread.toString(), validUntilText]
  );
  return true;
}

async function applyVisibilityHintToCleanMeta(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  meta: MetaWriteState,
  hint: Extract<ProjectionWriteHint, { kind: 'visibility' }>
): Promise<boolean> {
  const ids = [...new Set(hint.sessionIds)].filter(Boolean).sort();
  const nowText = hint.expiryNowText ?? meta.nowText;
  const expirySpans = hint.expirySpans?.length
    ? (hint.expirySettlementOnly
      ? await existingGroupSpans(tx, ownerId, meta.generation, hint.expirySpans)
      : mergePartitionSpans(hint.expirySpans))
    : [];
  let newUnread = BigInt(meta.recentUnreadCount);
  // 先按到期分区移除旧组并扣减其未读，再清理本次可见性受影响会话，避免 A 到期被只清 B 的扣减掩盖。
  for (const span of expirySpans) {
    newUnread += await recomputePartitionTx(tx, ownerId, meta.generation, nowText, span);
  }
  const deletedUnread = await deleteVisibilityGroupsTx(tx, ownerId, ids, null);
  newUnread -= deletedUnread;
  if (newUnread < 0n) newUnread = 0n;
  const summary = await computeOwnerValidUntil(tx, ownerId, nowText);
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         dirty = FALSE,
         recent_unread_count = $3::bigint,
         valid_until = $4::timestamptz
     WHERE owner_user_id = $1`,
    [ownerId, newRevision, newUnread.toString(), summary.validUntilText]
  );
  return true;
}

async function applyProjectionHintToCleanMeta(
  tx: DbTx,
  ownerId: string,
  newRevision: string,
  meta: MetaWriteState,
  hint: ProjectionWriteHint
): Promise<boolean> {
  if (hint.kind === 'none') {
    await tx.query(
      `UPDATE code_attention_group_cache_meta SET source_revision = $2::bigint WHERE owner_user_id = $1`,
      [ownerId, newRevision]
    );
    return true;
  }
  if (hint.kind === 'dirty') return false;
  if (hint.kind === 'read') {
    return tryIncrementalReadUpdate(tx, ownerId, newRevision, hint.eventIds, {
      generation: meta.generation, nowText: meta.nowText,
    });
  }
  if (hint.kind === 'recent_append') {
    const appended = await tryIncrementalRecentAppend(
      tx, ownerId, newRevision, hint.event, hint.deadlineText,
      { generation: meta.generation, nowText: meta.nowText }
    );
    if (appended) return true;
    // 非尾部追加（迟到插入）从受影响分区分界重算，仍保留后续相同旧锚。
    return applyPartitionHintToCleanMeta(tx, ownerId, newRevision, meta, {
      kind: 'partitions',
      spans: [singlePositionSpan(hint.event.sessionId, hint.event.kind, hint.event)],
      recomputeExpiry: false,
      candidateDeadlines: [hint.deadlineText],
    });
  }
  if (hint.kind === 'partitions') {
    return applyPartitionHintToCleanMeta(tx, ownerId, newRevision, meta, hint);
  }
  return applyVisibilityHintToCleanMeta(tx, ownerId, newRevision, meta, hint);
}

/** 锁内全量重建：源行、旧分组清理与新分组写入均固定批次按键推进，内存只保留当前批与当前组。 */
async function fullRebuildOwnerProjectionTx(
  tx: DbTx,
  ownerId: string,
  options: {
    revision: string;
    generation: string;
    nowText: string;
    onGroupBatchWritten?: (batch: ProjectionGroupBatch) => void | Promise<void>;
  }
): Promise<{ recentUnreadCount: string; validUntilText: string | null; validUntilMs: string | null }> {
  await tx.query(
    `INSERT INTO code_attention_group_cache_meta
      (owner_user_id, source_revision, generation, dirty, recent_unread_count, valid_until)
     VALUES ($1, $2::bigint, $3::bigint, TRUE, 0, NULL)
     ON CONFLICT (owner_user_id) DO UPDATE SET
       source_revision = EXCLUDED.source_revision,
       generation = EXCLUDED.generation,
       dirty = TRUE`,
    [ownerId, options.revision, options.generation]
  );
  // 清理旧代分组（含历史残留）按主键键值分页删除，避免整账号大 DELETE 或整批载入内存。
  let lastAnchor: string | null = null;
  for (;;) {
    const rows: Array<{ anchor_id: string }> = await tx.query<{ anchor_id: string }>(
      `SELECT anchor_id::text AS anchor_id
       FROM code_attention_recent_groups
       WHERE owner_user_id = $1 AND ($2::uuid IS NULL OR anchor_id > $2::uuid)
       ORDER BY anchor_id ASC LIMIT $3`,
      [ownerId, lastAnchor, GROUP_DELETE_BATCH]
    );
    if (!rows.length) break;
    const ids = rows.map((row) => row.anchor_id);
    await tx.query(
      'DELETE FROM code_attention_recent_groups WHERE owner_user_id = $1 AND anchor_id = ANY($2::uuid[])',
      [ownerId, ids]
    );
    lastAnchor = ids[ids.length - 1]!;
    if (rows.length < GROUP_DELETE_BATCH) break;
  }

  let batchIndex = 0;
  let totalGroups = 0;
  let pendingGroups: GroupInsertRow[] = [];
  const flushGroups = async () => {
    if (!pendingGroups.length) return;
    const chunk = pendingGroups;
    pendingGroups = [];
    await insertGroupBatchTx(tx, ownerId, options.generation, chunk);
    batchIndex += 1;
    totalGroups += chunk.length;
    await options.onGroupBatchWritten?.({
      ownerId, batchIndex, batchGroups: chunk.length, totalGroups,
    });
  };

  let current: GroupInsertRow | null = null;
  let currentEndUs = 0n;
  let recentUnreadCount = 0n;
  let earliestOccurred: { at: string; us: string } | null = null;
  let cursor: { sessionId: string; kind: string; at: string; id: string } | null = null;
  for (;;) {
    const rows: Array<{
      id: string; code_session_id: string; kind: string;
      occurred_at_text: string; occurred_us: string; unread: boolean;
    }> = await tx.query<{
      id: string; code_session_id: string; kind: string;
      occurred_at_text: string; occurred_us: string; unread: boolean;
    }>(
      `SELECT e.id::text AS id, e.code_session_id::text AS code_session_id, e.kind,
         ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
         (FLOOR(EXTRACT(EPOCH FROM e.occurred_at) * 1000000))::bigint::text AS occurred_us,
         (e.read_at IS NULL) AS unread
       FROM code_attention_events e
       JOIN code_sessions s ON s.id = e.code_session_id
       JOIN authorized_projects p ON p.id = s.project_id
       WHERE e.owner_user_id = $1 AND e.settled_at IS NULL AND e.ignored_at IS NULL
         AND e.kind IN ${RECENT_KIND_SQL}
         AND s.archived_at IS NULL
         AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
         AND e.occurred_at > $2::timestamptz - ${ATTENTION_WINDOW_SQL}
         AND ($3::uuid IS NULL OR (e.code_session_id, e.kind, e.occurred_at, e.id)
           > ($3::uuid, $4::varchar, $5::timestamptz, $6::uuid))
       ORDER BY e.code_session_id, e.kind, e.occurred_at, e.id
       LIMIT $7`,
      [
        ownerId, options.nowText, cursor?.sessionId ?? null, cursor?.kind ?? null,
        cursor?.at ?? null, cursor?.id ?? null, FULL_REBUILD_SOURCE_BATCH,
      ]
    );
    if (!rows.length) break;
    for (const row of rows) {
      const occurredUs = BigInt(row.occurred_us);
      if (!earliestOccurred || occurredUs < BigInt(earliestOccurred.us)) {
        earliestOccurred = { at: row.occurred_at_text, us: row.occurred_us };
      }
      if (row.unread) recentUnreadCount += 1n;
      if (
        !current || current.sessionId !== row.code_session_id || current.kind !== row.kind ||
        occurredUs > currentEndUs
      ) {
        if (current) pendingGroups.push(current);
        current = {
          anchorId: row.id, sessionId: row.code_session_id, kind: row.kind as RecentKind,
          firstAt: row.occurred_at_text, lastAt: row.occurred_at_text,
          sourceCount: '1', unreadCount: row.unread ? '1' : '0',
        };
        // 恰十分钟含在组内；超过组首十分钟的事件成为下一组锚点。
        currentEndUs = occurredUs + GROUP_WINDOW_US;
      } else {
        current.lastAt = row.occurred_at_text;
        current.sourceCount = (BigInt(current.sourceCount) + 1n).toString();
        if (row.unread) current.unreadCount = (BigInt(current.unreadCount) + 1n).toString();
      }
      if (pendingGroups.length >= GROUP_INSERT_BATCH) await flushGroups();
    }
    const last = rows[rows.length - 1]!;
    cursor = {
      sessionId: last.code_session_id, kind: last.kind,
      at: last.occurred_at_text, id: last.id,
    };
    if (rows.length < FULL_REBUILD_SOURCE_BATCH) break;
  }
  if (current) pendingGroups.push(current);
  await flushGroups();

  // 已忽略仍有效且未结算的近期动态也计入最早到期时点，但不进入分组和未读汇总。
  const [ignoredEarliest] = await tx.query<{ occurred_at_text: string; occurred_us: string }>(
    `SELECT ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
       (FLOOR(EXTRACT(EPOCH FROM e.occurred_at) * 1000000))::bigint::text AS occurred_us
     FROM code_attention_events e
     JOIN code_sessions s ON s.id = e.code_session_id
     JOIN authorized_projects p ON p.id = s.project_id
     WHERE e.owner_user_id = $1 AND e.settled_at IS NULL AND e.ignored_at IS NOT NULL
       AND e.kind IN ${RECENT_KIND_SQL}
       AND s.archived_at IS NULL
       AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
       AND e.occurred_at > $2::timestamptz - ${ATTENTION_WINDOW_SQL}
     ORDER BY e.occurred_at ASC, e.id ASC LIMIT 1`,
    [ownerId, options.nowText]
  );
  if (
    ignoredEarliest &&
    (!earliestOccurred || BigInt(ignoredEarliest.occurred_us) < BigInt(earliestOccurred.us))
  ) {
    earliestOccurred = { at: ignoredEarliest.occurred_at_text, us: ignoredEarliest.occurred_us };
  }
  let validUntilText: string | null = null;
  let validUntilMs: string | null = null;
  if (earliestOccurred) {
    const [expiry] = await tx.query<{ valid_until_text: string; valid_until_ms: string }>(
      `SELECT ${attentionUtcTimestampText(`$1::timestamptz + ${ATTENTION_WINDOW_SQL}`)} AS valid_until_text,
         (FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz + ${ATTENTION_WINDOW_SQL})) * 1000))::bigint::text AS valid_until_ms`,
      [earliestOccurred.at]
    );
    validUntilText = expiry?.valid_until_text ?? null;
    validUntilMs = expiry?.valid_until_ms ?? null;
  }
  await tx.query(
    `UPDATE code_attention_group_cache_meta
     SET source_revision = $2::bigint,
         generation = $3::bigint,
         dirty = FALSE,
         recent_unread_count = $4::bigint,
         valid_until = $5::timestamptz
     WHERE owner_user_id = $1`,
    [ownerId, options.revision, options.generation, recentUnreadCount.toString(), validUntilText]
  );
  return { recentUnreadCount: recentUnreadCount.toString(), validUntilText, validUntilMs };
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

async function readMetaForWrite(tx: DbTx, ownerId: string): Promise<MetaWriteState | null> {
  const [row] = await tx.query<{
    source_revision: string; generation: string; dirty: boolean;
    recent_unread_count: string; valid_until_text: string | null;
    valid_until_ms: string | null; expired: boolean; now_text: string;
  }>(
    `SELECT m.source_revision::text AS source_revision, m.generation::text AS generation,
      m.dirty, m.recent_unread_count::text AS recent_unread_count,
      ${attentionUtcTimestampText('m.valid_until')} AS valid_until_text,
      (FLOOR(EXTRACT(EPOCH FROM m.valid_until) * 1000))::bigint::text AS valid_until_ms,
      (m.valid_until IS NOT NULL AND m.valid_until <= t.now) AS expired,
      ${attentionUtcTimestampText('t.now')} AS now_text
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
    validUntilText: row.valid_until_text,
    validUntilMs: row.valid_until_ms,
    expired: Boolean(row.expired),
    nowText: row.now_text,
  };
}

async function readProjectionMeta(tx: DbTx, ownerId: string, revision: string): Promise<ProjectionMeta> {
  const [row] = await tx.query<{
    generation: string; dirty: boolean; recent_unread_count: string;
    valid_until_text: string | null; valid_until_ms: string | null;
  }>(
    `SELECT generation::text AS generation, dirty, recent_unread_count::text AS recent_unread_count,
       ${attentionUtcTimestampText('valid_until')} AS valid_until_text,
       (FLOOR(EXTRACT(EPOCH FROM valid_until) * 1000))::bigint::text AS valid_until_ms
     FROM code_attention_group_cache_meta WHERE owner_user_id = $1`,
    [ownerId]
  );
  return {
    sourceRevision: revision,
    generation: row?.generation ?? '0',
    dirty: Boolean(row?.dirty),
    recentUnreadCount: row?.recent_unread_count ?? '0',
    validUntilText: row?.valid_until_text ?? null,
    validUntilMs: row?.valid_until_ms ?? null,
  };
}

function isPreviousRevision(metaRevision: string, newRevision: string): boolean {
  try {
    return BigInt(metaRevision) === BigInt(newRevision) - 1n;
  } catch {
    return false;
  }
}

/**
 * 锁内刷新入口：供读路径失效刷新、启动初始化与恢复事务共用。
 * 干净但到期的投影按到期受影响分区增量重算；其余初始/脏/版本不符/溢出情形使用有界分批全量重建。
 */
export async function refreshOwnerProjectionTx(
  tx: DbTx,
  ownerId: string,
  options: {
    allowExpiryBump: boolean;
    force?: boolean;
    minGeneration?: string | null;
    expiry?: ExpiredSettlement;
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

  const cleanCurrent = Boolean(locked.has_meta) && !locked.dirty && locked.meta_revision === locked.revision;
  // 干净投影跨过最早到期时点：先推进账号版本，使旧游标明确失效后再更新投影。
  const needsExpiryBump = Boolean(options.allowExpiryBump) && !force &&
    cleanCurrent && Boolean(locked.expired);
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

  const expiry = options.expiry;
  if (!force && cleanCurrent && expiry && !expiry.overflow && expiry.settledCount > 0) {
    const meta: MetaWriteState = {
      sourceRevision: locked.meta_revision ?? stateRevision,
      generation: locked.generation ?? '0',
      dirty: false,
      recentUnreadCount: locked.recent_unread_count ?? '0',
      validUntilText: locked.valid_until_text,
      validUntilMs: locked.valid_until_ms,
      expired: Boolean(locked.expired),
      nowText: expiry.nowText,
    };
    const applied = await applyPartitionHintToCleanMeta(tx, ownerId, stateRevision, meta, {
      kind: 'partitions', spans: expiry.spans, recomputeExpiry: true, nowText: expiry.nowText,
      settlementOnly: true,
    });
    if (applied) {
      const updatedMeta = await readProjectionMeta(tx, ownerId, stateRevision);
      return { revision: stateRevision, quiet, bumped, changed: true, meta: updatedMeta };
    }
  }

  const currentGen = locked.generation ? BigInt(locked.generation) : 0n;
  const minGen = options.minGeneration ? BigInt(options.minGeneration) : 0n;
  const nextGeneration = ((currentGen > minGen ? currentGen : minGen) + 1n).toString();
  const stats = await fullRebuildOwnerProjectionTx(tx, ownerId, {
    revision: stateRevision,
    generation: nextGeneration,
    nowText,
    onGroupBatchWritten: options.onGroupBatchWritten,
  });
  return {
    revision: stateRevision,
    quiet,
    bumped,
    changed: true,
    meta: {
      sourceRevision: stateRevision,
      generation: nextGeneration,
      dirty: false,
      recentUnreadCount: stats.recentUnreadCount,
      validUntilText: stats.validUntilText,
      validUntilMs: stats.validUntilMs,
    },
  };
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
  if (!meta || meta.dirty || !isPreviousRevision(meta.sourceRevision, newRevision)) {
    await markProjectionDirtyTx(tx, ownerId, newRevision);
    return;
  }
  const refreshesExpiry = hint.kind === 'visibility' ||
    (hint.kind === 'partitions' && hint.recomputeExpiry);
  if (meta.expired && !refreshesExpiry) {
    await markProjectionDirtyTx(tx, ownerId, newRevision);
    return;
  }
  const applied = await applyProjectionHintToCleanMeta(tx, ownerId, newRevision, meta, hint);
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
