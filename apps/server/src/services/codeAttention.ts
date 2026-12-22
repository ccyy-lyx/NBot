import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  ErrorCode,
  type AttentionAction,
  type AttentionKind,
  type AttentionPageProofIdentity,
  type AttentionWatermarkDto,
  type CodeAttentionChanged,
  type CodeAttentionCountsDto,
  type CodeAttentionEventDto,
  type CodeAttentionGroupDto,
  type CodeAttentionListDto,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { ClientHub } from '../ws/clientHub.js';
import {
  MAX_INCREMENTAL_PARTITIONS,
  RECENT_KINDS,
  RECENT_KIND_SQL,
  attentionUtcTimestampText,
  initializeAttentionProjectionsTx,
  lockAttentionPreferenceSourcesTx,
  lockAttentionSourcesForWriteTx,
  lockAttentionVisibilitySourcesTx,
  mergePartitionSpans,
  readFreshProjectionContext,
  refreshOwnerProjectionTx,
  settleExpiredRecentEventsTx,
  settleLockedExpiredRecentEventsTx,
  singlePositionSpan,
  touchProjectionAfterWrite,
  type ExpiredSettlement,
  type FreshProjectionContext,
  type PartitionChangeSpan,
  type ProjectionWriteHint,
  type RecentEventRef,
  type RecentKind,
} from './codeAttentionGroups.js';
import { isUnambiguousLogicalTemporalText } from './backupRestoreSql.js';
import {
  advancePermissionGeneration,
  computePermissionGeneration,
  issueAttentionWatermarkTx,
  readDataEpoch,
  recordEligibilityChangeTx,
  resolveProtocolSigningSecret,
  type AttentionProtocolActor,
} from './codeAttentionProtocol.js';
import { CodeAttentionVisitsService, issueAttentionPageProofTx } from './codeAttentionVisits.js';
import {
  ATTENTION_COMPAT_ERRORS,
  CodeAttentionCompatibilityService,
  isCurrentAttentionProtocol,
  isLegacyAttentionOwner,
  LEGACY_SNAPSHOT_EVENT_LIMIT,
  LEGACY_SNAPSHOT_GROUP_ITEM_LIMIT,
  LEGACY_SNAPSHOT_GROUP_LIMIT,
  type LegacyAnchor,
  type LegacySnapshotBuild,
  type LegacySnapshotData,
} from './codeAttentionCompatibility.js';

const TITLES: Record<AttentionKind, string> = {
  approval: '待审批', question: '待回答', failed: '运行失败',
  disconnected: '连接中断', aborted: '运行已中止', root_completed: '根任务完成',
};
type PendingKind = 'approval' | 'question';
export type AttentionView = 'all' | 'pending' | 'recent' | 'ignored';
export type AttentionChange = CodeAttentionChanged & {
  ownerId: string;
  dataEpoch?: string;
  /** S21 连续更新内部元数据：只用于发布合并/观测与兼容队列边界，不进入线上帧。 */
  committedAt?: string;
  observedSourceVersion?: string;
  /** 形成此次失效信号时的权限代；发送交接必须与当前权威代一致，否则只发空 ID 全量失效。 */
  permissionGeneration?: string;
};
type RevisionEvidence = {
  bornEventIds?: string[];
  visibleEventIds?: string[];
  hiddenEventIds?: string[];
};
type SourceIds = { approvalIds?: string[]; questionIds?: string[] };
type EventRow = {
  id: string; code_session_id: string; kind: AttentionKind; source_id: string | null;
  occurred_at_text: string; read_at_text: string | null; ignored_at_text: string | null;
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
const ATTENTION_CURSOR_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 周期对账按会话 keyset 分批并限制单次总量；启动承接会沿游标循环直至本轮完成。
const RECONCILE_BATCH_SESSIONS = 20;
const RECONCILE_SWEEP_MAX_SESSIONS = 100;
// 近期动态统一固定 168 小时口径，避免跨夏令时的日历 7 days 偏移。
const ATTENTION_WINDOW_SQL = "INTERVAL '168 hours'";
// S17 统一原事项资格：已中止/离线/失败的轮次不再承接任何旧待决原单。
const INACTIVE_SOURCE_SESSION_STATUSES = `('aborted','interrupted_offline','failed')`;

/**
 * S17 服务端共享的原事项活动谓词（审批/提问、读取、收件箱、决议/回答与两条发送链共用）。
 * 授权由调用方 JOIN authorized_projects 保证；此处判定会话未归档、原单真实 pending、
 * 来源确证晚于归档截止点（恰等截止点归旧项）且所属轮次仍具处理资格。
 */
export function sourceActivitySql(sessionAlias: string, sourceAlias: string): string {
  return `(${sessionAlias}.archived_at IS NULL AND ${sourceAlias}.status = 'pending'
    AND (${sessionAlias}.attention_archived_through_at IS NULL OR ${sourceAlias}.created_at > ${sessionAlias}.attention_archived_through_at)
    AND ${sessionAlias}.status NOT IN ${INACTIVE_SOURCE_SESSION_STATUSES})`;
}

/** 获权读取分类：只有活动卡可展示动作或参与发送门禁，其余一律只读历史。 */
export function sourceCardClassSql(sessionAlias: string, sourceAlias: string): string {
  return `CASE WHEN ${sourceActivitySql(sessionAlias, sourceAlias)} THEN 'active' ELSE 'history' END`;
}

/** 历史失效原因：归档/截止点或轮次被取代，均不把旧 pending 改写成已决结果。 */
export function sourceInactiveReasonSql(sessionAlias: string, sourceAlias: string): string {
  return `CASE WHEN ${sourceActivitySql(sessionAlias, sourceAlias)} THEN NULL
    WHEN ${sessionAlias}.archived_at IS NOT NULL
      OR (${sessionAlias}.attention_archived_through_at IS NOT NULL AND ${sourceAlias}.created_at <= ${sessionAlias}.attention_archived_through_at)
      THEN 'archived'
    WHEN ${sourceAlias}.status = 'pending' THEN 'superseded'
    ELSE NULL END`;
}

/** 查询会话当前仍有效的第一条待回答提问（含项目授权与会话可见性）。 */
export async function findActivePendingQuestion(
  tx: DbTx | DbContext,
  sessionId: string
): Promise<{ id: string; title: string | null } | undefined> {
  const [row] = await tx.query<{ id: string; title: string | null }>(
    `SELECT q.id, q.title FROM code_questions q
       JOIN code_sessions s ON s.id = q.code_session_id
       JOIN authorized_projects p ON p.id = s.project_id
      WHERE q.code_session_id = $1 AND ${sourceActivitySql('s', 'q')}
      ORDER BY q.created_at ASC LIMIT 1`,
    [sessionId]
  );
  return row;
}

/** 会话是否存在仍有效的待审批原单（旧 pending/已决历史不阻断发送）。 */
export async function hasActivePendingApproval(
  tx: DbTx | DbContext,
  sessionId: string
): Promise<boolean> {
  const [row] = await tx.query<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM code_approvals a
         JOIN code_sessions s ON s.id = a.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE a.code_session_id = $1 AND ${sourceActivitySql('s', 'a')}
     ) AS active`,
    [sessionId]
  );
  return Boolean(row?.active);
}

/** 会话是否存在仍有效的待回答原单（旧 pending/已决历史不阻断发送）。 */
export async function hasActivePendingQuestion(
  tx: DbTx | DbContext,
  sessionId: string
): Promise<boolean> {
  return Boolean(await findActivePendingQuestion(tx, sessionId));
}

/** 等待态整理可写入的合法会话目标：code_sessions 的 CHECK 与共享状态枚举均不含 waiting_question。 */
export type WaitingSessionTarget = 'idle' | 'running' | 'waiting_approval';

/** 等待态判定结果：明确无需更新，或给出收窄后的合法会话状态，防止写入 undefined 或非法值。 */
export type WaitingStatusDecision = { update: false } | { update: true; status: WaitingSessionTarget };

export type WaitingStateFacts = {
  id: string; status: string; archived: boolean; has_active_run: boolean;
  stop_pending: boolean; stop_recent: boolean; recovery_blocked: boolean;
  active_approval: boolean; active_question: boolean; active_subagent: boolean;
};

/** 锁内读取会话真实来源、运行/子任务与停止/恢复事实，避免用过期字段推断等待状态。 */
const WAITING_STATE_FACTS_SQL = `s.id, s.status,
  (s.archived_at IS NOT NULL) AS archived,
  (s.active_run_id IS NOT NULL OR s.active_dispatch_seq IS NOT NULL OR s.active_dispatch_client_msg_id IS NOT NULL) AS has_active_run,
  (COALESCE(s.dispatch_stop_epoch, 0) <> COALESCE(s.dispatch_stop_ack_epoch, 0)) AS stop_pending,
  (s.stop_requested_at IS NOT NULL AND s.stop_requested_at > NOW() - INTERVAL '15 seconds') AS stop_recent,
  (s.recovery_status IN ('pending','recovering','recovery_blocked','recovery_failed','reset_required')) AS recovery_blocked,
  EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')}) AS active_approval,
  EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')}) AS active_question,
  EXISTS (SELECT 1 FROM code_subagent_runs sr WHERE sr.parent_session_id = s.id
    AND sr.status IN ('queued','running','waiting_approval','waiting_question')) AS active_subagent`;

/**
 * 仅根据锁内真实来源、运行指针与安全门决定等待态是否更新。
 * waiting_question 只用于轮次/子任务（兼容为输入，永不写回 code_sessions）；待答独立由活动原单、计数与服务端拦截表达。
 * 仍有活动审批时保持/回到 waiting_approval；无活动审批且无强保护时，任一真实运行指针存在回 running，均无回 idle。
 */
export function nextWaitingStatus(status: string, facts: WaitingStateFacts): WaitingStatusDecision {
  if (facts.archived) return { update: false };
  if (status !== 'waiting_approval' && status !== 'waiting_question') return { update: false };
  // 停止未确认、近期停止、恢复未完成或在途子任务期间保守维持等待状态，交由现有安全门与解除后的独立对账。
  if (facts.stop_pending || facts.stop_recent || facts.recovery_blocked || facts.active_subagent) {
    return { update: false };
  }
  const target: WaitingSessionTarget = facts.active_approval
    ? 'waiting_approval'
    : facts.has_active_run ? 'running' : 'idle';
  return target === status ? { update: false } : { update: true, status: target };
}

/** 周期/启动/恢复对账选择需要检查的会话：含仅由失效旧来源遗留的等待状态。 */
const STALE_WAITING_SELECTION_SQL = `(s.archived_at IS NULL AND (
  (s.status = 'waiting_approval' AND NOT EXISTS (
    SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')}))
  OR (s.status = 'waiting_question' AND NOT EXISTS (
    SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')}))
))`;

/**
 * 清除仅由已失效原单留下的 waiting_approval/waiting_question 派生阻塞。
 * 调用方已持有会话行锁；锁内重验真实来源、运行/子任务、停止与恢复事实，
 * 仅在没有其他真实事实时纠正状态，保留运行、子任务、恢复与停止限制。
 */
export async function reconcileStaleWaitingStateTx(
  tx: DbTx,
  slot: {
    id: string; status: string; archived_at?: unknown;
    active_run_id?: string | null; active_dispatch_seq?: unknown;
  }
): Promise<string> {
  if (slot.archived_at) return slot.status;
  if (slot.status !== 'waiting_approval' && slot.status !== 'waiting_question') return slot.status;
  const [facts] = await tx.query<WaitingStateFacts>(
    `SELECT ${WAITING_STATE_FACTS_SQL}
       FROM code_sessions s
       JOIN authorized_projects p ON p.id = s.project_id
      WHERE s.id = $1`,
    [slot.id]
  );
  if (!facts) return slot.status;
  if (slot.status !== facts.status) slot.status = facts.status;
  if (facts.status !== 'waiting_approval' && facts.status !== 'waiting_question') return facts.status;
  const decision = nextWaitingStatus(facts.status, facts);
  if (decision.update) {
    await tx.query(
      `UPDATE code_sessions SET status = $2, updated_at = NOW() WHERE id = $1 AND status = $3`,
      [slot.id, decision.status, facts.status]
    );
    slot.status = decision.status;
  }
  return slot.status;
}

// 查询与更新共用可见性条件。离线项目仍可访问，撤权项目随授权行移除。
const EVENT_SCOPE = `FROM code_attention_events e
  JOIN code_sessions s ON s.id = e.code_session_id
  JOIN authorized_projects p ON p.id = s.project_id
  LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
  LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id`;
const VISIBLE = `s.archived_at IS NULL AND
  (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)`;
// 与分组投影共用同一数据库时点，避免语句间时间漂移造成计数和翻页不一致。
const activeSql = (nowParam: string) => `e.settled_at IS NULL AND CASE e.kind
  WHEN 'approval' THEN COALESCE(a.status = 'pending', FALSE) AND s.status NOT IN ${INACTIVE_SOURCE_SESSION_STATUSES}
  WHEN 'question' THEN COALESCE(q.status = 'pending', FALSE) AND s.status NOT IN ${INACTIVE_SOURCE_SESSION_STATUSES}
  ELSE e.occurred_at > ${nowParam}::timestamptz - ${ATTENTION_WINDOW_SQL} END`;
const EVENT_COLUMNS = `e.id, e.code_session_id, e.kind, e.source_id,
  ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
  ${attentionUtcTimestampText('e.read_at')} AS read_at_text,
  ${attentionUtcTimestampText('e.ignored_at')} AS ignored_at_text`;

function invalidAttentionTimestamp(): AppError {
  return new AppError({
    statusCode: 500, code: ErrorCode.INTERNAL_ERROR,
    message: 'Attention timestamp projection invalid',
    userMessage: '收件箱暂时无法读取，请稍后重试',
  });
}

/**
 * 数据库投影固定为 UTC 六位微秒文本；对外 DTO 保持原 UTC 三位毫秒格式。
 * 非规范文本安全失败，不把错误时间静默变成 1970、null 或另一月份。
 */
function attentionClientTimestamp(value: string): string {
  if (typeof value !== 'string' || !isUnambiguousLogicalTemporalText('timestamp with time zone', value, 2)) {
    throw invalidAttentionTimestamp();
  }
  return `${value.slice(0, 23)}Z`;
}

function attentionClientNullableTimestamp(value: string | null): string | null {
  // 只有数据库真实 null 保留空值；其余必须符合规范 UTC 文本。
  return value === null ? null : attentionClientTimestamp(value);
}

function asDto(row: EventRow): CodeAttentionEventDto {
  return {
    id: row.id, sessionId: row.code_session_id, kind: row.kind, title: TITLES[row.kind],
    sourceId: row.source_id, occurredAt: attentionClientTimestamp(row.occurred_at_text),
    readAt: attentionClientNullableTimestamp(row.read_at_text),
    ignoredAt: attentionClientNullableTimestamp(row.ignored_at_text),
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

function mergeProjectionWriteHints(hints: ProjectionWriteHint[]): ProjectionWriteHint {
  const active = hints.filter((hint) => hint.kind !== 'none');
  if (!active.length) return { kind: 'none' };
  if (active.some((hint) => hint.kind === 'dirty')) return { kind: 'dirty' };
  if (active.some((hint) => hint.kind === 'visibility')) {
    if (active.some((hint) => hint.kind !== 'visibility')) return { kind: 'dirty' };
    const ids = new Set<string>();
    for (const hint of active) {
      if (hint.kind === 'visibility') for (const id of hint.sessionIds) ids.add(id);
    }
    return { kind: 'visibility', sessionIds: [...ids].sort() };
  }
  if (active.some((hint) => hint.kind === 'read')) {
    if (active.some((hint) => hint.kind !== 'read')) return { kind: 'dirty' };
    const ids = new Set<string>();
    for (const hint of active) {
      if (hint.kind === 'read') for (const id of hint.eventIds) ids.add(id);
    }
    return { kind: 'read', eventIds: [...ids] };
  }
  if (active.length === 1 && active[0]!.kind === 'recent_append') return active[0]!;
  const spans: PartitionChangeSpan[] = [];
  let recomputeExpiry = false;
  let keepExpiredValidUntil = false;
  let nowText: string | undefined;
  let settlementOnly = true;
  const candidateDeadlines: string[] = [];
  for (const hint of active) {
    if (hint.kind === 'partitions') {
      spans.push(...hint.spans);
      if (hint.recomputeExpiry) recomputeExpiry = true;
      if (hint.keepExpiredValidUntil) keepExpiredValidUntil = true;
      if (!nowText && hint.nowText) nowText = hint.nowText;
      if (hint.candidateDeadlines) candidateDeadlines.push(...hint.candidateDeadlines);
      if (hint.settlementOnly !== true) settlementOnly = false;
    } else if (hint.kind === 'recent_append') {
      spans.push(singlePositionSpan(hint.event.sessionId, hint.event.kind, hint.event));
      candidateDeadlines.push(hint.deadlineText);
      settlementOnly = false;
    } else {
      return { kind: 'dirty' };
    }
  }
  if (!spans.length && !recomputeExpiry) return { kind: 'none' };
  return {
    kind: 'partitions',
    spans: mergePartitionSpans(spans),
    recomputeExpiry,
    ...(keepExpiredValidUntil ? { keepExpiredValidUntil: true } : {}),
    ...(nowText ? { nowText } : {}),
    ...(candidateDeadlines.length ? { candidateDeadlines } : {}),
    ...(settlementOnly && spans.length ? { settlementOnly: true } : {}),
  };
}

type AttentionMutationRecord = {
  ownerId: string;
  affectedIds: string[];
  refetchAll: boolean;
  hint: ProjectionWriteHint;
  evidence?: RevisionEvidence;
};
const attentionWriteBatches = new WeakMap<DbTx, { mutations: AttentionMutationRecord[] }>();

/**
 * 同一事务的多次来源写入先全部落源表，再在包装结束时统一取一次账号版本锁并应用投影。
 * 禁止在任一来源写锁之前先取账号锁，保证与到期/标读等路径的锁序一致。
 */
export async function withAttentionWriteBatch<T>(
  tx: DbTx,
  work: () => Promise<T>
): Promise<{ result: T; change: AttentionChange | undefined }> {
  if (attentionWriteBatches.has(tx)) {
    const result = await work();
    return { result, change: undefined };
  }
  const batch = { mutations: [] as AttentionMutationRecord[] };
  attentionWriteBatches.set(tx, batch);
  try {
    const result = await work();
    let change: AttentionChange | undefined;
    if (batch.mutations.length) {
      const byOwner = new Map<string, AttentionMutationRecord[]>();
      for (const mutation of batch.mutations) {
        const list = byOwner.get(mutation.ownerId) ?? [];
        list.push(mutation);
        byOwner.set(mutation.ownerId, list);
      }
      for (const ownerId of [...byOwner.keys()].sort()) {
        const list = byOwner.get(ownerId)!;
        const affectedIds = [...new Set(list.flatMap((mutation) => mutation.affectedIds))];
        const refetchAll = list.some((mutation) => mutation.refetchAll);
        const hint = mergeProjectionWriteHints(list.map((mutation) => mutation.hint));
        const evidence = mergeRevisionEvidence(list.map((mutation) => mutation.evidence));
        change = await advanceRevisionNoBatch(tx, ownerId, affectedIds, refetchAll, hint, { evidence });
      }
    }
    return { result, change };
  } finally {
    attentionWriteBatches.delete(tx);
  }
}

/** 读取本次读态变化涉及的有效分区位置，与到期清理在账号版本锁前合并成同一次分区重算。 */
async function spansForEventIds(tx: DbTx, ownerId: string, eventIds: string[]): Promise<PartitionChangeSpan[]> {
  if (!eventIds.length) return [];
  const rows = await tx.query<{ id: string; session_id: string; kind: string; at: string; us: string }>(
    `SELECT e.id::text AS id, e.code_session_id::text AS session_id, e.kind,
        ${attentionUtcTimestampText('e.occurred_at')} AS at,
        (FLOOR(EXTRACT(EPOCH FROM e.occurred_at) * 1000000))::bigint::text AS us
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.owner_user_id = $1 AND e.id = ANY($2::uuid[]) AND e.kind IN ${RECENT_KIND_SQL}
        AND e.read_at IS NOT NULL AND e.settled_at IS NULL AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > NOW() - ${ATTENTION_WINDOW_SQL}`,
    [ownerId, eventIds]
  );
  return rows.map((row) => ({
    sessionId: row.session_id, kind: row.kind as RecentKind,
    minAt: row.at, minUs: row.us, minId: row.id,
    maxAt: row.at, maxUs: row.us, maxId: row.id,
  }));
}

function mergeRevisionEvidence(records: Array<RevisionEvidence | undefined>): RevisionEvidence | undefined {
  const born = new Set<string>();
  const visible = new Set<string>();
  const hidden = new Set<string>();
  for (const record of records) {
    if (!record) continue;
    for (const id of record.bornEventIds ?? []) born.add(id);
    for (const id of record.visibleEventIds ?? []) visible.add(id);
    for (const id of record.hiddenEventIds ?? []) hidden.add(id);
  }
  if (!born.size && !visible.size && !hidden.size) return undefined;
  return {
    ...(born.size ? { bornEventIds: [...born].sort() } : {}),
    ...(visible.size ? { visibleEventIds: [...visible].sort() } : {}),
    ...(hidden.size ? { hiddenEventIds: [...hidden].sort() } : {}),
  };
}

/**
 * 顺序证据与资格切换在账号版本锁之后只更新本事务已插入或已加锁的来源行，
 * 不在此处新取未锁来源锁，保持“来源先写、账号版本锁最后”的锁序。
 */
async function applyRevisionEvidence(
  tx: DbTx,
  ownerId: string,
  revision: string,
  dataEpoch: string,
  evidence: RevisionEvidence | undefined
): Promise<void> {
  if (!evidence) return;
  const born = evidence.bornEventIds ?? [];
  const visible = evidence.visibleEventIds ?? [];
  const hidden = evidence.hiddenEventIds ?? [];
  const all = [...new Set([...born, ...visible, ...hidden])];
  if (!all.length) return;
  // 合并为一条受控更新：出生行写所属代与出生/资格起点；重新可见行刷新起点；隐藏/结清行只推进最近切换。
  await tx.query(
    `UPDATE code_attention_events
        SET data_epoch = CASE WHEN id = ANY($4::uuid[]) THEN $5::uuid ELSE data_epoch END,
            born_revision = CASE WHEN id = ANY($4::uuid[]) THEN COALESCE(born_revision, $2::bigint) ELSE born_revision END,
            eligibility_from_revision = CASE WHEN id = ANY($3::uuid[]) OR id = ANY($4::uuid[])
              THEN $2::bigint ELSE eligibility_from_revision END,
            eligibility_changed_revision = $2::bigint
      WHERE id = ANY($1::uuid[]) AND owner_user_id = $6`,
    [all, revision, visible, born, dataEpoch, ownerId]
  );
}

/** 将账号锁前已结清的到期分区并入本次写入提示；内部键仅用于合并，不进入任何对外 DTO。 */
async function mergeExpiryIntoWriteHint(
  tx: DbTx,
  ownerId: string,
  hint: ProjectionWriteHint,
  expiry: ExpiredSettlement
): Promise<ProjectionWriteHint> {
  if (expiry.settledCount <= 0) return hint;
  if (hint.kind === 'dirty' || expiry.overflow) return { kind: 'dirty' };
  if (hint.kind === 'none') {
    return {
      kind: 'partitions', spans: expiry.spans, recomputeExpiry: true,
      nowText: expiry.nowText, settlementOnly: true,
    };
  }
  if (hint.kind === 'visibility') {
    return {
      ...hint, expirySpans: expiry.spans, expiryNowText: expiry.nowText, expirySettlementOnly: true,
    };
  }
  if (hint.kind === 'partitions') {
    return {
      kind: 'partitions',
      spans: mergePartitionSpans([...hint.spans, ...expiry.spans]),
      recomputeExpiry: true,
      nowText: expiry.nowText,
      ...(hint.settlementOnly === true ? { settlementOnly: true } : {}),
    };
  }
  if (hint.kind === 'recent_append') {
    return {
      kind: 'partitions',
      spans: mergePartitionSpans([
        ...expiry.spans,
        singlePositionSpan(hint.event.sessionId, hint.event.kind, hint.event),
      ]),
      recomputeExpiry: true,
      nowText: expiry.nowText,
    };
  }
  const readSpans = await spansForEventIds(tx, ownerId, hint.eventIds);
  return {
    kind: 'partitions',
    spans: mergePartitionSpans([...expiry.spans, ...readSpans]),
    recomputeExpiry: true,
    nowText: expiry.nowText,
    ...(readSpans.length === 0 ? { settlementOnly: true } : {}),
  };
}

async function advanceRevisionNoBatch(
  tx: DbTx,
  ownerId: string,
  affectedIds: string[],
  refetchAll = false,
  hint: ProjectionWriteHint = { kind: 'dirty' },
  options: { settleExpiry?: boolean; expiry?: ExpiredSettlement; evidence?: RevisionEvidence } = {}
): Promise<AttentionChange> {
  // 先来源后账号版本锁：所有写入口都在取得账号版本锁前合并本事务时点已跨 168 小时的分区。
  // 周期对账按批自己处理选中会话的到期来源，避免单批锁内扩大到全账号历史。
  let mergedHint = hint;
  let combinedIds = affectedIds;
  const evidence = options.evidence;
  // S25：调用方已在权限单例之前锁齐并结清的到期集合只做提示合并，禁止再次无界扫描来源。
  const prelockedExpiry = options.expiry;
  if (prelockedExpiry) {
    if (prelockedExpiry.settledCount > 0) {
      mergedHint = await mergeExpiryIntoWriteHint(tx, ownerId, hint, prelockedExpiry);
      combinedIds = [...new Set([...affectedIds, ...prelockedExpiry.settledIds])];
    }
  } else if (options.settleExpiry !== false) {
    // settleExpiredRecentEventsTx 内部先按 e.id 锁齐到期来源，再只结清已锁集合。
    const expiry = await settleExpiredRecentEventsTx(tx, ownerId);
    if (expiry.settledCount > 0) {
      mergedHint = await mergeExpiryIntoWriteHint(tx, ownerId, hint, expiry);
      combinedIds = [...new Set([...affectedIds, ...expiry.settledIds])];
    }
  }
  const [row] = await tx.query<{
    revision: string; data_epoch: string; committed_at: string; permission_generation: string;
  }>(`INSERT INTO code_attention_owner_state (owner_user_id, revision)
    VALUES ($1, 1) ON CONFLICT (owner_user_id) DO UPDATE SET
    revision = code_attention_owner_state.revision + 1, updated_at = NOW()
    RETURNING revision::text AS revision,
      (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS committed_at,
      (SELECT (p.generation * 1000000 + u.token_version)::text
         FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1) AS permission_generation`, [ownerId]);
  // 账号版本锁之后只写派生缓存/标脏与本事务已加锁来源的顺序证据，保证同事务提交时投影可追踪到该版本。
  await touchProjectionAfterWrite(tx, ownerId, row.revision, mergedHint);
  await applyRevisionEvidence(tx, ownerId, row.revision, row.data_epoch, evidence);
  const all = refetchAll || combinedIds.length > 100;
  if (!row.permission_generation) throw new Error('code_attention_permission_state control record is missing');
  return {
    ownerId, revision: row.revision, affectedIds: all ? [] : combinedIds, refetchAll: all,
    dataEpoch: row.data_epoch, committedAt: row.committed_at, observedSourceVersion: row.revision,
    permissionGeneration: row.permission_generation,
  };
}

/** 读取当前事务一致的权限代（持久基数与用户令牌版本组合），用于带外失效信号的权限边界。 */
async function readOwnerPermissionGeneration(tx: DbTx, ownerId: string): Promise<string> {
  const [row] = await tx.query<{ permission_generation: string }>(
    `SELECT (p.generation * 1000000 + u.token_version)::text AS permission_generation
       FROM code_attention_permission_state p CROSS JOIN users u
      WHERE u.id = $1`, [ownerId]
  );
  if (!row?.permission_generation) throw new Error('code_attention_permission_state control record is missing');
  return row.permission_generation;
}

async function advanceRevision(
  tx: DbTx,
  ownerId: string,
  affectedIds: string[],
  refetchAll = false,
  hint: ProjectionWriteHint = { kind: 'dirty' },
  evidence?: RevisionEvidence
): Promise<AttentionChange | undefined> {
  const batch = attentionWriteBatches.get(tx);
  if (batch) {
    batch.mutations.push({ ownerId, affectedIds, refetchAll, hint, evidence });
    return undefined;
  }
  return advanceRevisionNoBatch(tx, ownerId, affectedIds, refetchAll, hint, { evidence });
}

export function publishAttentionChange(hub: Partial<Pick<ClientHub, 'sendCodeAttentionChanged'>>, change: AttentionChange | undefined): void {
  if (!change) return;
  // ownerId 仅用于内部路由；时序/权限边界既作第三参传给真实 ClientHub，也随载荷保留供既有恢复回调中继透传，
  // ClientHub 组帧时只输出公开白名单字段，不让这些内部元数据进入线上帧。
  const { ownerId, committedAt, observedSourceVersion, permissionGeneration, ...publicFields } = change;
  const meta = {
    ...(committedAt ? { committedAt } : {}),
    ...(observedSourceVersion ? { observedSourceVersion } : {}),
    ...(permissionGeneration ? { permissionGeneration } : {}),
  };
  hub.sendCodeAttentionChanged?.(ownerId, { ...publicFields, ...meta }, meta);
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
      AND s.status NOT IN ${INACTIVE_SOURCE_SESSION_STATUSES}
      AND (source.created_at > s.attention_archived_through_at OR s.attention_archived_through_at IS NULL)
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING RETURNING id, owner_user_id`,
  [sessionId, kind, `${kind}:${sourceId}`, sourceId]);
  if (event) return advanceRevision(tx, event.owner_user_id, [event.id], false, { kind: 'none' },
    { bornEventIds: [event.id] });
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
  if (rows.length) return advanceRevision(tx, rows[0].owner_user_id, rows.map(({ id }) => id), false, { kind: 'none' },
    { hiddenEventIds: rows.map(({ id }) => id) });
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
  const [event] = await tx.query<{
    id: string; owner_user_id: string; occurred_at_text: string; occurred_us: string; deadline_text: string;
  }>(`INSERT INTO code_attention_events
    (owner_user_id, code_session_id, kind, source_key, occurred_at)
    SELECT u.id, s.id, $2::text, $3, time.occurred_at FROM users u CROSS JOIN code_sessions s
    JOIN authorized_projects p ON p.id = s.project_id CROSS JOIN code_attention_meta meta
    CROSS JOIN LATERAL (SELECT COALESCE($5::timestamptz, NOW()) AS occurred_at) time
    WHERE u.role = 'owner' AND u.status = 'active' AND s.id = $1 AND s.archived_at IS NULL
      AND time.occurred_at > NOW() - ${ATTENTION_WINDOW_SQL}
      AND time.occurred_at > COALESCE(s.attention_archived_through_at, '-infinity')
      AND CASE WHEN $2::text = 'root_completed' THEN s.parent_session_id IS NULL AND time.occurred_at >= meta.forward_from
        WHEN $4::bigint IS NOT NULL THEN $4 > COALESCE(s.attention_resolved_through_seq, -1)
        ELSE time.occurred_at > COALESCE(s.attention_resolved_through_at, '-infinity') END
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING
    RETURNING id, owner_user_id, ${attentionUtcTimestampText('occurred_at')} AS occurred_at_text,
      (FLOOR(EXTRACT(EPOCH FROM occurred_at) * 1000000))::bigint::text AS occurred_us,
      ${attentionUtcTimestampText(`occurred_at + ${ATTENTION_WINDOW_SQL}`)} AS deadline_text`,
  [sessionId, kind, key, identity.dispatch_seq, source.at ?? null]);
  if (event) {
    const eventRef: RecentEventRef = {
      id: event.id, sessionId, kind,
      at: event.occurred_at_text, us: event.occurred_us,
    };
    return advanceRevision(tx, event.owner_user_id, [event.id], refetchAll, {
      kind: 'recent_append', event: eventRef, deadlineText: event.deadline_text,
    }, { bornEventIds: [event.id] });
  }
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
      ${attentionUtcTimestampText('r.ended_at')} AS ended_at_text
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
  const rows = await tx.query<{
    owner_user_id: string; total_count: number; changed_ids: string[] | null;
    session_id: string | null; kind: string | null;
    min_id: string | null; min_at: string | null; min_us: string | null;
    max_id: string | null; max_at: string | null; max_us: string | null;
  }>(
    `WITH settled AS (
       UPDATE code_attention_events e
       SET settled_at = NOW(), settled_reason = $2
       FROM code_sessions s
       WHERE s.id = $1 AND e.code_session_id = s.id AND e.settled_at IS NULL
         AND e.kind IN ('failed','disconnected','aborted')
         AND CASE WHEN e.source_key LIKE 'run:seq:%'
           THEN substring(e.source_key FROM 9)::bigint <= s.attention_resolved_through_seq
           ELSE e.occurred_at <= s.attention_resolved_through_at END
       RETURNING e.id, e.owner_user_id, e.code_session_id, e.kind, e.occurred_at, e.ignored_at
     ),
     owner_summary AS (
       SELECT owner_user_id, COUNT(*)::int AS total_count,
         CASE WHEN COUNT(*) <= 100 THEN ARRAY_AGG(id::text) ELSE NULL END AS changed_ids
       FROM settled GROUP BY owner_user_id
     ),
     min_pos AS (
       SELECT DISTINCT ON (owner_user_id, code_session_id, kind)
         owner_user_id, code_session_id, kind, id, occurred_at
       FROM settled WHERE ignored_at IS NULL
       ORDER BY owner_user_id, code_session_id, kind, occurred_at, id
     ),
     max_pos AS (
       SELECT DISTINCT ON (owner_user_id, code_session_id, kind)
         owner_user_id, code_session_id, kind, id, occurred_at
       FROM settled WHERE ignored_at IS NULL
       ORDER BY owner_user_id, code_session_id, kind, occurred_at DESC, id DESC
     ),
     partitions AS (
       SELECT min_pos.owner_user_id, min_pos.code_session_id, min_pos.kind,
         min_pos.id AS min_id, min_pos.occurred_at AS min_at,
         (FLOOR(EXTRACT(EPOCH FROM min_pos.occurred_at) * 1000000))::bigint::text AS min_us,
         max_pos.id AS max_id, max_pos.occurred_at AS max_at,
         (FLOOR(EXTRACT(EPOCH FROM max_pos.occurred_at) * 1000000))::bigint::text AS max_us
       FROM min_pos
       JOIN max_pos ON max_pos.owner_user_id = min_pos.owner_user_id
         AND max_pos.code_session_id = min_pos.code_session_id AND max_pos.kind = min_pos.kind
       ORDER BY min_pos.owner_user_id, min_pos.code_session_id, min_pos.kind
       LIMIT ${MAX_INCREMENTAL_PARTITIONS + 1}
     )
     SELECT o.owner_user_id::text AS owner_user_id, o.total_count, o.changed_ids,
       p.code_session_id::text AS session_id, p.kind,
       p.min_id::text AS min_id, ${attentionUtcTimestampText('p.min_at')} AS min_at, p.min_us,
       p.max_id::text AS max_id, ${attentionUtcTimestampText('p.max_at')} AS max_at, p.max_us
     FROM owner_summary o LEFT JOIN partitions p ON p.owner_user_id = o.owner_user_id
     ORDER BY o.owner_user_id, session_id, kind`,
    [sessionId, reason]
  );
  let lastChange: AttentionChange | undefined;
  const ownerIds = [...new Set(rows.map((row) => row.owner_user_id))];
  for (const ownerId of ownerIds) {
    const ownerRows = rows.filter((row) => row.owner_user_id === ownerId);
    const summary = ownerRows[0]!;
    const total = Number(summary.total_count);
    const affectedIds = total > 100 ? [] : (summary.changed_ids ?? []);
    const spans: PartitionChangeSpan[] = [];
    for (const row of ownerRows) {
      if (!row.session_id || !row.kind || !row.min_id || !row.min_at || !row.min_us ||
          !row.max_id || !row.max_at || !row.max_us) continue;
      if (!RECENT_KINDS.includes(row.kind as RecentKind)) continue;
      spans.push({
        sessionId: row.session_id, kind: row.kind as RecentKind,
        minAt: row.min_at, minUs: row.min_us, minId: row.min_id,
        maxAt: row.max_at, maxUs: row.max_us, maxId: row.max_id,
      });
    }
    const hint: ProjectionWriteHint = spans.length > MAX_INCREMENTAL_PARTITIONS
      ? { kind: 'dirty' }
      : {
          kind: 'partitions', spans: mergePartitionSpans(spans), recomputeExpiry: true,
          settlementOnly: true,
        };
    const change = await advanceRevision(tx, ownerId, affectedIds, total > 100, hint,
      affectedIds.length ? { hiddenEventIds: affectedIds } : undefined);
    if (change) lastChange = change;
  }
  return lastChange;
}

/** 只合并同一事务内的变化，用最终提交版本发送一次通知。 */
export function mergeAttentionChanges(...changes: Array<AttentionChange | undefined>): AttentionChange | undefined {
  const committed = changes.filter((change): change is AttentionChange => Boolean(change));
  const last = committed.at(-1);
  if (!last) return;
  const affectedIds = [...new Set(committed.flatMap((change) => change.affectedIds))];
  const refetchAll = affectedIds.length > 100 || committed.some((change) => change.refetchAll);
  const committedTimes = committed.map((change) => change.committedAt)
    .filter((value): value is string => typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value)))
    .sort((left, right) => Date.parse(left) - Date.parse(right));
  const observedVersions = committed.map((change) => change.observedSourceVersion)
    .filter((value): value is string => Boolean(value));
  const observed = observedVersions.reduce(
    (max, value) => (BigInt(value) > BigInt(max) ? value : max),
    observedVersions[0] ?? last.revision
  );
  const permissionGeneration = [...committed].reverse()
    .find((change) => Boolean(change.permissionGeneration))?.permissionGeneration;
  const dataEpoch = [...committed].reverse().find((change) => Boolean(change.dataEpoch))?.dataEpoch;
  return {
    ownerId: last.ownerId,
    revision: last.revision,
    refetchAll,
    affectedIds: refetchAll ? [] : affectedIds,
    ...(dataEpoch ? { dataEpoch } : {}),
    ...(committedTimes.length ? { committedAt: committedTimes[0] } : {}),
    observedSourceVersion: observed,
    ...(permissionGeneration ? { permissionGeneration } : {}),
  };
}

export async function invalidateAttentionVisibility(
  tx: DbTx,
  options: { sessionIds?: string[] | null; evidence?: RevisionEvidence; archivedSessionId?: string } = {}
): Promise<AttentionChange | undefined> {
  const [owner] = await tx.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' AND status = 'active' ORDER BY id LIMIT 1");
  if (!owner) return;
  const sessionIds = [...new Set(options.sessionIds ?? [])].filter(Boolean).sort();
  const hint: ProjectionWriteHint = sessionIds.length
    ? { kind: 'visibility', sessionIds }
    : { kind: 'dirty' };
  const nowText = await dbNowText(tx);
  // S25 M2-ENG-42：统一锁序为会话锁（调用方已取）→ 目标来源与全账号到期来源按 e.id 一次锁齐
  // → 权限单例更新 → 活动主人行；之后只结清/更新本事务已锁集合，避免持权限锁等待外部到期来源。
  const locked = await lockAttentionVisibilitySourcesTx(tx, owner.id, nowText, sessionIds);
  let archivedIds: string[] = [];
  if (options.archivedSessionId) {
    // 归档只结清本事务已锁的归档会话来源，不新增未锁来源锁。
    const settled = await tx.query<{ id: string }>(
      `UPDATE code_attention_events SET settled_at = NOW(), settled_reason = 'archived'
        WHERE owner_user_id = $1 AND code_session_id = $2 AND settled_at IS NULL AND id = ANY($3::uuid[])
        RETURNING id::text AS id`,
      [owner.id, options.archivedSessionId, locked.affectedIds]
    );
    archivedIds = settled.map(({ id }) => id);
  }
  const archivedSet = new Set(archivedIds);
  const visibleIds = locked.affectedIds.filter((id) => !archivedSet.has(id));
  const evidence = mergeRevisionEvidence([
    options.evidence,
    archivedIds.length ? { hiddenEventIds: archivedIds } : undefined,
    visibleIds.length ? { visibleEventIds: visibleIds } : undefined,
  ]);
  // 项目撤权/恢复、会话归档/取消归档或删除可见性变化同时推进单调权限代。
  await advancePermissionGeneration(tx);
  await tx.query(
    `SELECT id FROM users WHERE id = $1 AND role = 'owner' AND status = 'active' FOR SHARE`,
    [owner.id]
  );
  const expiry = await settleLockedExpiredRecentEventsTx(tx, owner.id, nowText, locked.expiredIds);
  return advanceRevisionNoBatch(tx, owner.id, [], true, hint, {
    settleExpiry: false, expiry, evidence,
  });
}

export async function archiveAttention(tx: DbTx, sessionId: string): Promise<AttentionChange | undefined> {
  return invalidateAttentionVisibility(tx, {
    sessionIds: [sessionId],
    archivedSessionId: sessionId,
  });
}

export async function invalidatePendingAttentionSources(tx: DbTx, sessionId: string, reason: 'terminal' | 'offline', answering: string[] = []) {
  // 只关闭当前仍有效的待决原单；归档截止点前的旧 pending 保留真实状态，不改写成已决。
  const approvals = await tx.query<{ id: string }>(`UPDATE code_approvals a SET status = $2, decided_at = NOW(), closed_reason = $3
    FROM code_sessions s
    WHERE a.code_session_id = $1 AND s.id = a.code_session_id AND a.status = 'pending'
      AND (s.attention_archived_through_at IS NULL OR a.created_at > s.attention_archived_through_at)
    RETURNING a.id`,
  [sessionId, reason === 'offline' ? 'interrupted_offline' : 'withdrawn', reason === 'offline' ? '连接中断，审批失效' : '运行已结束，审批失效']);
  const questions = await tx.query<{ id: string }>(`UPDATE code_questions q SET status = 'closed', closed_reason = $2, answered_at = NOW()
    FROM code_sessions s
    WHERE q.code_session_id = $1 AND s.id = q.code_session_id AND q.status = 'pending' AND NOT (q.id = ANY($3::uuid[]))
      AND (s.attention_archived_through_at IS NULL OR q.created_at > s.attention_archived_through_at)
    RETURNING q.id`,
  [sessionId, reason === 'offline' ? '连接中断，提问失效' : '运行已结束，提问失效', answering]);
  return settlePendingAttention(tx, sessionId,
    { approvalIds: approvals.map(({ id }) => id), questionIds: questions.map(({ id }) => id) }, 'source_invalid');
}

// ---------- 集合对账：每批会话一次事务，会话行锁、事件结算、待办承接与版本推进均集合化 ----------

type ReconcileSlot = {
  id: string; archived_at: string | null; attention_archived_through_at: string | null;
  status: string; recovery_status: string; dispatch_seq: string; worker_node_id: string;
  active_run_id?: string | null; active_dispatch_seq?: string | number | null;
};

type ReconcileRecoveryCandidate = {
  // 历史承接的运行时点直接使用数据库文本，禁止转 JS Date 后按毫秒截断回填。
  session_id: string; kind: RecentKind; occurred_at: string;
  identity_seq: string | null; identity_run_id: string | null;
};

/** 单批失败整批回滚；调用方只在提交成功后才推进续跑游标。 */
async function reconcileSessionsBatch(tx: DbTx, rawSessionIds: string[]): Promise<AttentionChange[]> {
  const sessionIds = [...new Set(rawSessionIds)].sort();
  if (!sessionIds.length) return [];
  const slots = await tx.query<ReconcileSlot>(`SELECT s.id,
      ${attentionUtcTimestampText('s.archived_at')} AS archived_at,
      ${attentionUtcTimestampText('s.attention_archived_through_at')} AS attention_archived_through_at,
      s.status, s.recovery_status, s.dispatch_seq::text AS dispatch_seq, p.worker_node_id,
      s.active_run_id, s.active_dispatch_seq
    FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
    WHERE s.id = ANY($1::uuid[]) ORDER BY s.id FOR UPDATE OF s`, [sessionIds]);
  if (!slots.length) return [];

  const cutoffRows = await tx.query<{ id: string; attention_archived_through_at: string | null }>(`UPDATE code_sessions s SET
      attention_archived_through_at = GREATEST(s.attention_archived_through_at, s.archived_at,
        (SELECT MAX(created_at) FROM code_permission_audit WHERE code_session_id = s.id
          AND event_type IN ('code_session.archive','code_session.unarchive')))
    WHERE s.id = ANY($1::uuid[]) AND (s.archived_at IS NOT NULL OR EXISTS (SELECT 1 FROM code_permission_audit
      WHERE code_session_id = s.id AND event_type IN ('code_session.archive','code_session.unarchive')))
    RETURNING s.id, ${attentionUtcTimestampText('s.attention_archived_through_at')} AS attention_archived_through_at`, [sessionIds]);
  const cutoffMap = new Map(cutoffRows.map((row) => [row.id, row.attention_archived_through_at]));
  for (const slot of slots) if (cutoffMap.has(slot.id)) slot.attention_archived_through_at = cutoffMap.get(slot.id) ?? null;

  const settled = await tx.query<{ id: string; owner_user_id: string; kind: string }>(`UPDATE code_attention_events e SET
      settled_at = NOW(), settled_reason = CASE
        WHEN s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at THEN 'archived'
        WHEN e.source_id IS NOT NULL OR (e.kind IN ('approval','question') AND s.status IN ${INACTIVE_SOURCE_SESSION_STATUSES}) THEN 'source_invalid'
        ELSE 'expired' END
    FROM code_sessions s WHERE s.id = ANY($1::uuid[]) AND e.code_session_id = s.id AND e.settled_at IS NULL AND (
      s.archived_at IS NOT NULL OR e.occurred_at <= s.attention_archived_through_at OR
      (e.kind IN ('approval','question') AND s.status IN ${INACTIVE_SOURCE_SESSION_STATUSES}) OR
      (e.kind = 'approval' AND NOT EXISTS (SELECT 1 FROM code_approvals a WHERE a.id = e.source_id AND a.code_session_id = s.id AND a.status = 'pending')) OR
      (e.kind = 'question' AND NOT EXISTS (SELECT 1 FROM code_questions q WHERE q.id = e.source_id AND q.code_session_id = s.id AND q.status = 'pending')) OR
      (e.source_id IS NULL AND e.occurred_at <= NOW() - ${ATTENTION_WINDOW_SQL}))
    RETURNING e.id, e.owner_user_id, e.kind`, [sessionIds]);

  const pendingInserted = await tx.query<{ id: string; owner_user_id: string; kind: string }>(`INSERT INTO code_attention_events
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
      AND s.archived_at IS NULL AND s.status NOT IN ${INACTIVE_SOURCE_SESSION_STATUSES}
      AND (s.attention_archived_through_at IS NULL OR src.created_at > s.attention_archived_through_at)
    ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING
    RETURNING id, owner_user_id, kind`, [sessionIds]);

  let recoveryInserted: Array<{ id: string; owner_user_id: string; kind: string }> = [];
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
        WHERE c.occurred_at > NOW() - ${ATTENTION_WINDOW_SQL}
          AND c.kind::text = (CASE s.status WHEN 'interrupted_offline' THEN 'disconnected' ELSE s.status END)::text
          AND (c.dispatch_seq = s.dispatch_seq OR (c.dispatch_seq IS NULL AND s.dispatch_seq = 0))
          AND (s.recovery_status <> 'recovered' OR EXISTS (SELECT 1 FROM code_sessions s2 WHERE s2.id = s.id
            AND (c.dispatch_seq > s2.attention_resolved_through_seq OR
              (c.dispatch_seq IS NULL AND c.occurred_at > s2.attention_resolved_through_at))))
        ORDER BY c.session_id, c.occurred_at DESC, c.run_id NULLS LAST
      )
      SELECT picked.session_id, picked.kind, ${attentionUtcTimestampText('picked.occurred_at')} AS occurred_at,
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
    const rows: Array<{ sessionId: string; kind: RecentKind; key: string; occurredAt: string; seq: string | null }> = [];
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
      recoveryInserted = await tx.query<{ id: string; owner_user_id: string; kind: string }>(`INSERT INTO code_attention_events
          (owner_user_id, code_session_id, kind, source_key, occurred_at)
        SELECT u.id, s.id, v.kind, v.source_key, v.occurred_at
        FROM unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[], $5::text[])
          AS v(session_id, kind, source_key, occurred_at, identity_seq)
        JOIN code_sessions s ON s.id = v.session_id
        JOIN authorized_projects p ON p.id = s.project_id
        CROSS JOIN users u
        WHERE u.role = 'owner' AND u.status = 'active' AND s.archived_at IS NULL
          AND v.occurred_at > NOW() - ${ATTENTION_WINDOW_SQL}
          AND v.occurred_at > COALESCE(s.attention_archived_through_at, '-infinity')
          AND CASE WHEN v.identity_seq IS NOT NULL THEN v.identity_seq::bigint > COALESCE(s.attention_resolved_through_seq, -1)
            ELSE v.occurred_at > COALESCE(s.attention_resolved_through_at, '-infinity') END
        ON CONFLICT (owner_user_id, code_session_id, source_key) DO NOTHING
        RETURNING id, owner_user_id, kind`, [
        rows.map((row) => row.sessionId), rows.map((row) => row.kind), rows.map((row) => row.key),
        rows.map((row) => row.occurredAt), rows.map((row) => row.seq),
      ]);
    }
  }

  // 升级/对账时集合化清除仅由旧待决原单留下的等待状态；其他运行、子任务、恢复与停止限制保持不变。
  const waitingSlots = slots.filter((slot) => !slot.archived_at &&
    (slot.status === 'waiting_approval' || slot.status === 'waiting_question'));
  if (waitingSlots.length) {
    const waitingFacts = await tx.query<WaitingStateFacts>(
      `SELECT ${WAITING_STATE_FACTS_SQL}
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = ANY($1::uuid[])`,
      [waitingSlots.map((slot) => slot.id)]
    );
    const factsById = new Map(waitingFacts.map((facts) => [facts.id, facts]));
    const updates: Array<{ id: string; nextStatus: WaitingSessionTarget; expectedStatus: string }> = [];
    for (const slot of waitingSlots) {
      const facts = factsById.get(slot.id);
      if (!facts) continue;
      if (slot.status !== facts.status) slot.status = facts.status;
      if (facts.status !== 'waiting_approval' && facts.status !== 'waiting_question') continue;
      const decision = nextWaitingStatus(facts.status, facts);
      if (decision.update) {
        updates.push({ id: slot.id, nextStatus: decision.status, expectedStatus: facts.status });
        slot.status = decision.status;
      }
    }
    if (updates.length) {
      await tx.query(
        `UPDATE code_sessions s SET status = v.next_status, updated_at = NOW()
           FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, next_status, expected_status)
          WHERE s.id = v.id AND s.status = v.expected_status`,
        [
          updates.map((update) => update.id),
          updates.map((update) => update.nextStatus),
          updates.map((update) => update.expectedStatus),
        ]
      );
    }
  }

  const changedRows = [...settled, ...pendingInserted, ...recoveryInserted] as Array<{
    id: string; owner_user_id: string; kind: string;
  }>;
  const byOwner = new Map<string, string[]>();
  for (const row of changedRows) {
    const ids = byOwner.get(row.owner_user_id) ?? [];
    ids.push(row.id);
    byOwner.set(row.owner_user_id, ids);
  }
  const recentChangedIds = [...settled, ...recoveryInserted]
    .filter((row) => RECENT_KINDS.includes(row.kind as RecentKind)).map((row) => row.id);
  const recoveryIdSet = new Set(recoveryInserted.map((row) => row.id));
  const recentByOwner = new Map<string, {
    spans: PartitionChangeSpan[]; settlementOnly: boolean;
  }>();
  if (recentChangedIds.length) {
    const recentRows = await tx.query<{
      id: string; owner_user_id: string; code_session_id: string; kind: string;
      at: string; us: string; group_visible: boolean;
    }>(`SELECT id::text AS id, owner_user_id::text AS owner_user_id, code_session_id::text AS code_session_id,
          kind, ${attentionUtcTimestampText('occurred_at')} AS at,
          (FLOOR(EXTRACT(EPOCH FROM occurred_at) * 1000000))::bigint::text AS us,
          (ignored_at IS NULL) AS group_visible
        FROM code_attention_events
        WHERE id = ANY($1::uuid[]) AND kind IN ${RECENT_KIND_SQL}`,
    [recentChangedIds]);
    for (const row of recentRows) {
      const entry = recentByOwner.get(row.owner_user_id) ?? { spans: [], settlementOnly: true };
      if (row.group_visible) {
        entry.spans.push({
          sessionId: row.code_session_id, kind: row.kind as RecentKind,
          minAt: row.at, minUs: row.us, minId: row.id,
          maxAt: row.at, maxUs: row.us, maxId: row.id,
        });
      }
      if (recoveryIdSet.has(row.id)) entry.settlementOnly = false;
      recentByOwner.set(row.owner_user_id, entry);
    }
  }
  const changes: AttentionChange[] = [];
  for (const [ownerId, ids] of byOwner) {
    const recent = recentByOwner.get(ownerId);
    let hint: ProjectionWriteHint;
    if (!recent) {
      hint = { kind: 'none' };
    } else if (recent.spans.length > MAX_INCREMENTAL_PARTITIONS) {
      hint = { kind: 'dirty' };
    } else {
      // 本批只重算本批已结清来源的受影响分区，不把整账号标脏。
      // 若账号仍有窗外未结清来源，保留已过期截止点（不提前清脏），下一次真实读取按已知剩余分区增量收口。
      const [leftover] = await tx.query<{ leftover: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM code_attention_events e
           WHERE e.owner_user_id = $1 AND e.settled_at IS NULL AND e.kind IN ${RECENT_KIND_SQL}
             AND e.occurred_at <= NOW() - ${ATTENTION_WINDOW_SQL}
         ) AS leftover`, [ownerId]
      );
      hint = {
        kind: 'partitions',
        spans: mergePartitionSpans(recent.spans),
        recomputeExpiry: true,
        ...(leftover?.leftover ? { keepExpiredValidUntil: true } : {}),
        ...(recent.settlementOnly ? { settlementOnly: true } : {}),
      };
    }
    const ownerInserted = [...pendingInserted, ...recoveryInserted]
      .filter((row) => row.owner_user_id === ownerId).map(({ id }) => id);
    changes.push(await advanceRevisionNoBatch(tx, ownerId, ids, true, hint, {
      settleExpiry: false,
      // 后台对账只为新承接来源写出生/资格起点；自然到期结清不额外写逐行资格切换。
      evidence: ownerInserted.length ? { bornEventIds: ownerInserted } : undefined,
    }));
  }
  return changes;
}

type RecentGroupRow = {
  id: string; code_session_id: string; kind: RecentKind;
  first_at_text: string; last_at_text: string;
  source_count: number | string; unread_count: number | string;
};

async function dbNowText(tx: DbTx): Promise<string> {
  const [row] = await tx.query<{ now_text: string }>(
    `SELECT ${attentionUtcTimestampText('clock_timestamp()')} AS now_text`
  );
  return row.now_text;
}

/** 待办计数来自权威事项状态，近期未读来自同版本整理状态，合并为同一快照计数。 */
async function ownerCounts(tx: DbTx, ownerId: string, quiet: boolean, recentUnread: string, nowText: string) {
  const [row] = await tx.query<{ pending_unread: string; pending: string; ignored_pending: string }>(`SELECT
    COUNT(*) FILTER (WHERE e.ignored_at IS NULL AND e.read_at IS NULL) AS pending_unread,
    COUNT(*) AS pending,
    COUNT(*) FILTER (WHERE e.ignored_at IS NOT NULL) AS ignored_pending
    ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND e.kind IN ('approval','question') AND ${VISIBLE} AND ${activeSql('$2')}`,
  [ownerId, nowText]);
  const counts: CodeAttentionCountsDto = {
    unreadCount: Number(row.pending_unread) + (quiet ? 0 : Number(recentUnread)),
    pendingCount: Number(row.pending),
    ignoredPendingCount: Number(row.ignored_pending),
  };
  return counts;
}

async function queryEventPage(tx: DbTx, ownerId: string, options: {
  sessionId?: string; kind: 'pending' | 'ignored'; anchor?: CursorAnchor; limit: number; nowText: string;
}): Promise<{ rows: EventRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId, options.nowText];
  let index = 3;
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
    WHERE e.owner_user_id = $1 AND ${sessionSql ? `${sessionSql} AND ` : ''}${VISIBLE} AND ${activeSql('$2')}
      AND ${condition} ${anchorSql}
    ORDER BY e.occurred_at DESC, e.id DESC LIMIT $${index}`, params);
  return { rows, hasMore: rows.length > options.limit };
}

async function eventAnchorExists(tx: DbTx, ownerId: string, options: {
  sessionId?: string; kind: 'pending' | 'ignored'; anchor: CursorAnchor; nowText: string;
}): Promise<boolean> {
  const params: unknown[] = [ownerId, options.nowText, options.anchor.id, options.anchor.at];
  let index = 5;
  let sessionSql = '';
  if (options.sessionId) {
    sessionSql = `AND e.code_session_id = $${index++}`;
    params.push(options.sessionId);
  }
  const condition = options.kind === 'pending'
    ? "e.kind IN ('approval','question') AND e.ignored_at IS NULL"
    : 'e.ignored_at IS NOT NULL';
  const [row] = await tx.query<{ id: string }>(`SELECT e.id ${EVENT_SCOPE}
    WHERE e.owner_user_id = $1 AND e.id = $3 AND e.occurred_at = $4::timestamptz
      ${sessionSql} AND ${VISIBLE} AND ${activeSql('$2')} AND ${condition} LIMIT 1`, params);
  return Boolean(row);
}

/** 最近动态列表直接读取分组缓存；仍连接会话与项目复查当前可见范围。 */
async function queryCachedGroups(tx: DbTx, ownerId: string, options: {
  generation: string; sessionId?: string; anchor?: CursorAnchor; limit: number;
}): Promise<{ groups: RecentGroupRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId, options.generation];
  let index = 3;
  let sessionSql = '';
  if (options.sessionId) {
    sessionSql = `AND g.code_session_id = $${index++}`;
    params.push(options.sessionId);
  }
  let anchorSql = '';
  if (options.anchor) {
    anchorSql = `AND (g.last_at, g.anchor_id) < ($${index}::timestamptz, $${index + 1}::uuid)`;
    params.push(options.anchor.at, options.anchor.id);
    index += 2;
  }
  params.push(options.limit + 1);
  const rows = await tx.query<RecentGroupRow>(`SELECT g.anchor_id::text AS id, g.code_session_id, g.kind,
      ${attentionUtcTimestampText('g.first_at')} AS first_at_text,
      ${attentionUtcTimestampText('g.last_at')} AS last_at_text,
      g.source_count, g.unread_count
    FROM code_attention_recent_groups g
    JOIN code_sessions s ON s.id = g.code_session_id
    JOIN authorized_projects p ON p.id = s.project_id
    WHERE g.owner_user_id = $1 AND g.generation = $2::bigint
      AND g.kind IN ${RECENT_KIND_SQL}
      AND s.archived_at IS NULL
      AND (s.attention_archived_through_at IS NULL OR g.first_at > s.attention_archived_through_at)
      ${sessionSql} ${anchorSql}
    ORDER BY g.last_at DESC, g.anchor_id DESC LIMIT $${index}`, params);
  return { groups: rows, hasMore: rows.length > options.limit };
}

/** 首屏预览按组使用 LATERAL 从来源索引限量取前若干条，避免逐组往返。 */
async function queryCachedGroupPreviews(tx: DbTx, ownerId: string, groups: RecentGroupRow[],
  perGroupLimit: number, nowText: string): Promise<Array<EventRow & { group_id: string }>> {
  if (!groups.length) return [];
  return tx.query<EventRow & { group_id: string }>(`WITH target AS (
      SELECT t.anchor_id, t.session_id, t.kind, t.first_at_text::timestamptz AS first_at
      FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::text[])
        AS t(anchor_id, session_id, kind, first_at_text)
    )
    SELECT t.anchor_id::text AS group_id, e.id, e.code_session_id, e.kind, e.source_id,
      ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
      ${attentionUtcTimestampText('e.read_at')} AS read_at_text,
      ${attentionUtcTimestampText('e.ignored_at')} AS ignored_at_text
    FROM target t
    CROSS JOIN LATERAL (
      SELECT e.id, e.code_session_id, e.kind, e.source_id, e.occurred_at, e.read_at, e.ignored_at
      FROM code_attention_events e
      JOIN code_sessions s ON s.id = e.code_session_id
      JOIN authorized_projects p ON p.id = s.project_id
      WHERE e.owner_user_id = $1 AND e.code_session_id = t.session_id AND e.kind = t.kind
        AND e.settled_at IS NULL AND e.ignored_at IS NULL
        AND s.archived_at IS NULL
        AND (s.attention_archived_through_at IS NULL OR e.occurred_at > s.attention_archived_through_at)
        AND e.occurred_at > $6::timestamptz - ${ATTENTION_WINDOW_SQL}
        AND (e.occurred_at, e.id) >= (t.first_at, t.anchor_id)
        AND e.occurred_at <= t.first_at + INTERVAL '10 minutes'
      ORDER BY e.occurred_at ASC, e.id ASC
      LIMIT $7
    ) e
    ORDER BY t.anchor_id, e.occurred_at, e.id`, [
    ownerId, groups.map((g) => g.id), groups.map((g) => g.code_session_id),
    groups.map((g) => g.kind), groups.map((g) => g.first_at_text), nowText, perGroupLimit,
  ]);
}

async function queryCachedGroupByAnchor(tx: DbTx, ownerId: string, generation: string,
  id: string): Promise<RecentGroupRow | undefined> {
  const [row] = await tx.query<RecentGroupRow>(`SELECT g.anchor_id::text AS id, g.code_session_id, g.kind,
      ${attentionUtcTimestampText('g.first_at')} AS first_at_text,
      ${attentionUtcTimestampText('g.last_at')} AS last_at_text,
      g.source_count, g.unread_count
    FROM code_attention_recent_groups g
    JOIN code_sessions s ON s.id = g.code_session_id
    JOIN authorized_projects p ON p.id = s.project_id
    WHERE g.owner_user_id = $1 AND g.generation = $2::bigint AND g.anchor_id = $3::uuid
      AND g.kind IN ${RECENT_KIND_SQL}
      AND s.archived_at IS NULL
      AND (s.attention_archived_through_at IS NULL OR g.first_at > s.attention_archived_through_at)`,
  [ownerId, generation, id]);
  return row;
}

async function queryGroupItems(tx: DbTx, ownerId: string, group: RecentGroupRow, options: {
  anchor?: CursorAnchor; limit: number; nowText: string;
}): Promise<{ rows: EventRow[]; hasMore: boolean }> {
  const params: unknown[] = [ownerId, group.code_session_id, group.kind, group.first_at_text, group.id, options.nowText];
  let index = 7;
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
      AND ${VISIBLE} AND ${activeSql('$6')}
      AND e.kind IN ${RECENT_KIND_SQL} AND e.ignored_at IS NULL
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
          (s.archived_at IS NULL AND (EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')})
            OR EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')})
            OR (s.status IN ('failed','aborted','interrupted_offline') AND s.updated_at > NOW() - ${ATTENTION_WINDOW_SQL})))
          OR (s.archived_at IS NOT NULL AND s.attention_archived_through_at IS NULL)
          OR EXISTS (SELECT 1 FROM code_attention_events e WHERE e.code_session_id = s.id AND e.settled_at IS NULL)
          OR ${STALE_WAITING_SELECTION_SQL}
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

function rebuildProjectionError(): AppError {
  return new AppError({
    statusCode: 503,
    code: 'ATTENTION_REBUILD_FAILED',
    message: 'Attention projection rebuild failed',
    userMessage: '收件箱整理失败，请稍后重试',
  });
}

function isRetryableSnapshotError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '40001' || code === '40P01' || code === '55P03';
}

/**
 * S20 固定批次的原子读提交：只推进已经由命中的 eligible 事件（调用前已更新 read_at），
 * 同事务合并到期、推进账号版本、更新投影并返回同版计数与待发布变更。
 */
export async function commitVisitReadsTx(
  tx: DbTx,
  ownerId: string,
  eventIds: string[]
): Promise<{
  revision: string;
  changedIds: string[];
  counts: CodeAttentionCountsDto;
  dataEpoch: string;
  change?: AttentionChange;
}> {
  const nowText = await dbNowText(tx);
  if (!eventIds.length) {
    const [state] = await tx.query<{ revision: string; quiet: boolean; recent_unread_count: string }>(
      `SELECT COALESCE(os.revision, 0)::text AS revision, COALESCE(os.quiet, FALSE) AS quiet,
          COALESCE(meta.recent_unread_count, 0)::text AS recent_unread_count
         FROM (SELECT 1) AS anchor
         LEFT JOIN code_attention_owner_state os ON os.owner_user_id = $1
         LEFT JOIN code_attention_group_cache_meta meta ON meta.owner_user_id = $1`,
      [ownerId]
    );
    const counts = await ownerCounts(tx, ownerId, Boolean(state?.quiet),
      state?.recent_unread_count ?? '0', nowText);
    return {
      revision: state?.revision ?? '0', changedIds: [], counts,
      dataEpoch: await readDataEpoch(tx),
    };
  }
  const expiry = await settleExpiredRecentEventsTx(tx, ownerId, nowText);
  const changedIds = [...eventIds].sort();
  const spans = await spansForEventIds(tx, ownerId, changedIds);
  let hint: ProjectionWriteHint;
  let fullInvalidation = false;
  if (expiry.settledCount > 0) {
    fullInvalidation = true;
    hint = expiry.overflow
      ? { kind: 'dirty' }
      : {
          kind: 'partitions',
          spans: mergePartitionSpans([...expiry.spans, ...spans]),
          recomputeExpiry: true,
          nowText,
          settlementOnly: spans.length === 0,
        };
  } else if (spans.length === 0) {
    hint = { kind: 'read', eventIds: changedIds };
  } else {
    hint = { kind: 'partitions', spans: mergePartitionSpans(spans), recomputeExpiry: false };
  }
  const evidence = expiry.settledCount > 0 ? { hiddenEventIds: expiry.settledIds } : undefined;
  const change = await advanceRevisionNoBatch(tx, ownerId, changedIds, false, hint, {
    settleExpiry: false, evidence,
  });
  const refreshed = await refreshOwnerProjectionTx(tx, ownerId, { allowExpiryBump: false });
  const dataEpoch = change.dataEpoch ?? await readDataEpoch(tx);
  const counts = await ownerCounts(tx, ownerId, refreshed.quiet, refreshed.meta.recentUnreadCount, nowText);
  const publishChange: AttentionChange = fullInvalidation
    ? { ...change, ownerId, revision: refreshed.revision, affectedIds: [], refetchAll: true, dataEpoch }
    : { ...change, ownerId, revision: refreshed.revision, dataEpoch };
  return { revision: refreshed.revision, changedIds, counts, dataEpoch, change: publishChange };
}

/** S25：显式数据代缺失或不匹配当前控制记录时固定 409，须在任何业务写前抛出。 */
function staleDataEpoch(): AppError {
  return new AppError({
    statusCode: 409,
    code: ATTENTION_COMPAT_ERRORS.DATA_EPOCH_STALE,
    message: 'Attention write data epoch is stale',
    userMessage: '登录状态已过期，请重新打开页面或重新登录',
  });
}

/** S25：显式权限代缺失、非活动主人或与当前真实权限代不符时固定 409，须在任何业务写前抛出。 */
export const ATTENTION_PERMISSION_GENERATION_STALE = 'ATTENTION_PERMISSION_GENERATION_STALE';

function stalePermissionGeneration(): AppError {
  return new AppError({
    statusCode: 409,
    code: ATTENTION_PERMISSION_GENERATION_STALE,
    message: 'Attention write permission generation is stale',
    userMessage: '当前权限已变化，请重新打开页面或重新登录',
  });
}

export class CodeAttentionService {
  private readonly cursorKey = randomBytes(32);
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  private reconcileCursor: string | null = null;
  private paused = false;
  readonly visits: CodeAttentionVisitsService;
  readonly compat: CodeAttentionCompatibilityService;

  constructor(private readonly db: DbContext, private readonly hub: ClientHub,
    private readonly withSession: <T>(sessionId: string, work: () => Promise<T>) => Promise<T>) {
    this.visits = new CodeAttentionVisitsService(this.db, {
      commitReads: async (tx, ownerId, eventIds) => {
        const committed = await commitVisitReadsTx(tx, ownerId, eventIds);
        return {
          ...committed,
          change: committed.change
            ? {
                ownerId: committed.change.ownerId,
                revision: committed.change.revision,
                affectedIds: committed.change.affectedIds,
                refetchAll: committed.change.refetchAll,
                dataEpoch: committed.change.dataEpoch ?? committed.dataEpoch,
                ...(committed.change.committedAt ? { committedAt: committed.change.committedAt } : {}),
                ...(committed.change.observedSourceVersion
                  ? { observedSourceVersion: committed.change.observedSourceVersion } : {}),
                ...(committed.change.permissionGeneration
                  ? { permissionGeneration: committed.change.permissionGeneration } : {}),
              }
            : undefined,
        };
      },
      publishChange: (change) => publishAttentionChange(this.hub, change as AttentionChange | undefined),
    });
    const driverHub = this.hub as unknown as {
      isDeliveryOpen?: () => boolean;
      sendLegacyAttentionCheckpoint?: (
        ownerId: string,
        payload: { revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch: string }
      ) => void;
      attachCompatibility?: (compat: CodeAttentionCompatibilityService) => void;
    };
    this.compat = new CodeAttentionCompatibilityService(
      this.db,
      {
        isDeliveryOpen: () => driverHub.isDeliveryOpen?.() ?? true,
        sendLegacyAttentionCheckpoint: (ownerId, payload) => {
          driverHub.sendLegacyAttentionCheckpoint?.(ownerId, payload);
        },
      },
      {
        buildSnapshot: (ownerId, sessionId) => this.buildLegacySnapshot(ownerId, sessionId),
        validateSnapshot: (ownerId, snapshot, sessionId) =>
          this.validateLegacySnapshot(ownerId, snapshot, sessionId),
        validateSnapshotAuthority: (ownerId, snapshot) =>
          this.validateLegacySnapshotAuthority(ownerId, snapshot),
        // 深分页复用既有真实读取：同版会话筛选、原 404、组内续页与游标都走同一投影事务。
        readLiveList: (ownerId, query) => this.list(ownerId, query),
        sessionAvailable: (ownerId, sessionId) => this.isLegacySessionAvailable(ownerId, sessionId),
        readGroup: (ownerId, id, query) => this.group(ownerId, id, query),
        sealListCursor: (ownerId, scope, revision, anchor) => this.sealLegacyListCursor(
          ownerId, scope, revision, anchor
        ),
      }
    );
    driverHub.attachCompatibility?.(this.compat);
  }

  async start(onError: () => void): Promise<void> {
    if (this.timer) return;
    this.compat.start();
    await this.reconcile();
    // 先对账再强制重建全部主人投影（含无来源有效空投影），完成后才开放定时与读取。
    await this.db.withTransaction((tx) => initializeAttentionProjectionsTx(tx));
    const configured = Number(process.env.NBOT_ATTENTION_RECONCILE_INTERVAL_MS);
    const reconcileIntervalMs = Number.isFinite(configured) && configured >= 1_000 ? configured : RECONCILE_INTERVAL;
    this.timer = setInterval(() => {
      if (this.paused || this.sweep) return;
      this.sweep = this.reconcile({ maxSessions: RECONCILE_SWEEP_MAX_SESSIONS })
        .catch(onError).finally(() => { this.sweep = undefined; });
    }, reconcileIntervalMs);
    this.timer.unref();
  }

  /** 恢复前暂停定期对账并等待在途批次结束；恢复结束后再开放定时器。 */
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    await this.compat.pauseAndDrain();
    await this.visits.pauseAndDrain();
    await this.sweep;
  }

  resumeAfterRestore(): void {
    this.paused = false;
    this.compat.resumeAfterRestore();
    this.visits.resumeAfterRestore();
  }

  async close(): Promise<void> {
    this.paused = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.compat.close();
    await this.visits.closeService();
    await this.sweep;
  }

  /** 旧协议操作被保护版观察到后登记旧端模式（由路由在旧 read 固定 422 前调用）。 */
  async markLegacyClient(ownerId: string): Promise<void> {
    await this.compat.markLegacyClient(ownerId);
  }

  /** 仅当请求未声明当前协议能力且主人已登记旧端模式时走固定检查点；其余保持当前协议读。 */
  async isLegacyClientRequest(ownerId: string, headers: Record<string, unknown> | undefined): Promise<boolean> {
    if (isCurrentAttentionProtocol(headers)) return false;
    return isLegacyAttentionOwner(this.db, ownerId);
  }

  async legacyList(
    ownerId: string,
    query: { view: 'all' | 'pending' | 'recent' | 'ignored'; sessionId?: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    return this.compat.list(ownerId, query, actor);
  }

  async legacyCounts(ownerId: string, actor: AttentionProtocolActor) {
    return this.compat.counts(ownerId, actor);
  }

  async legacyGroup(
    ownerId: string,
    id: string,
    query: { revision: string; limit: number; cursor?: string },
    actor: AttentionProtocolActor
  ) {
    return this.compat.group(ownerId, id, query, actor);
  }

  /** 旧端会话筛选首查的资格检查：不存在、无授权或已归档都返回原 404。 */
  async isLegacySessionAvailable(_ownerId: string, sessionId: string): Promise<boolean> {
    const [session] = await this.db.query<{ id: string }>(
      `SELECT s.id FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1 AND s.archived_at IS NULL`,
      [sessionId]
    );
    return Boolean(session);
  }

  /** 构建旧端指定读取范围的有界首屏：先按真实会话资格筛选再截断，公开 DTO 与版本/计数/上下文。 */
  private async buildLegacySnapshot(ownerId: string, sessionId?: string): Promise<LegacySnapshotBuild> {
    return this.withFreshSnapshot(ownerId, async (tx, ctx): Promise<LegacySnapshotBuild> => {
      const { state, meta } = ctx;
      const counts = await ownerCounts(tx, ownerId, state.quiet, meta.recentUnreadCount, ctx.nowText);
      const pendingPage = await queryEventPage(tx, ownerId, {
        sessionId, kind: 'pending', limit: LEGACY_SNAPSHOT_EVENT_LIMIT + 1, nowText: ctx.nowText,
      });
      const pendingRows = pendingPage.rows.slice(0, LEGACY_SNAPSHOT_EVENT_LIMIT);
      const ignoredPage = await queryEventPage(tx, ownerId, {
        sessionId, kind: 'ignored', limit: LEGACY_SNAPSHOT_EVENT_LIMIT + 1, nowText: ctx.nowText,
      });
      const ignoredRows = ignoredPage.rows.slice(0, LEGACY_SNAPSHOT_EVENT_LIMIT);
      let recent: CodeAttentionListDto['recent'] = [];
      let recentTruncated = false;
      let recentItemsTruncated = false;
      const recentItemAnchors: Record<string, LegacyAnchor[]> = {};
      let groupRows: Array<{ id: string; last_at_text: string }> = [];
      if (!state.quiet) {
        const groupPage = await queryCachedGroups(tx, ownerId, {
          generation: meta.generation, sessionId, limit: LEGACY_SNAPSHOT_GROUP_LIMIT + 1,
        });
        const groups = groupPage.groups.slice(0, LEGACY_SNAPSHOT_GROUP_LIMIT);
        groupRows = groups.map((group) => ({ id: group.id, last_at_text: group.last_at_text }));
        recentTruncated = groupPage.hasMore;
        const itemRows = await queryCachedGroupPreviews(
          tx, ownerId, groups, LEGACY_SNAPSHOT_GROUP_ITEM_LIMIT, ctx.nowText
        );
        const itemsByGroup = this.groupPreviewMap(itemRows);
        recent = groups.map((group) => {
          const rows = (itemsByGroup.get(group.id) ?? []).slice(0, LEGACY_SNAPSHOT_GROUP_ITEM_LIMIT);
          const items = rows.map(asDto);
          recentItemAnchors[group.id] = rows.map((row) => ({ id: row.id, at: row.occurred_at_text }));
          if (Number(group.source_count) > rows.length) recentItemsTruncated = true;
          return {
            id: group.id,
            sessionId: group.code_session_id,
            kind: group.kind,
            firstAt: attentionClientTimestamp(group.first_at_text),
            lastAt: attentionClientTimestamp(group.last_at_text),
            sourceCount: Number(group.source_count),
            unreadCount: Number(group.unread_count),
            items,
            cursor: null,
          };
        });
      }
      const dataEpoch = await readDataEpoch(tx);
      const [ownerPerm] = await tx.query<{ token_version: number; permission_base: string }>(
        `SELECT u.token_version, p.generation::text AS permission_base
           FROM users u CROSS JOIN code_attention_permission_state p
          WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'`,
        [ownerId]
      );
      if (!ownerPerm) throw rebuildProjectionError();
      return {
        revision: state.revision,
        quiet: state.quiet,
        counts,
        dataEpoch,
        permissionGeneration: computePermissionGeneration(ownerPerm.permission_base, ownerPerm.token_version),
        capturedAt: ctx.nowText,
        scope: {
          pending: pendingRows.map(asDto),
          pendingAnchors: pendingRows.map((row) => ({ id: row.id, at: row.occurred_at_text })),
          ignored: ignoredRows.map(asDto),
          ignoredAnchors: ignoredRows.map((row) => ({ id: row.id, at: row.occurred_at_text })),
          recent,
          recentAnchors: groupRows.map((group) => ({ id: group.id, at: group.last_at_text })),
          recentItemAnchors,
          truncated: {
            pending: pendingPage.hasMore,
            ignored: ignoredPage.hasMore,
            recent: recentTruncated,
            recentItems: recentItemsTruncated,
          },
        },
      };
    });
  }

  /** 用首屏末项的真实微秒锚点签发与深分页一致的游标（10 分钟安全窗）。 */
  private sealLegacyListCursor(
    ownerId: string,
    scope: string,
    revision: string,
    anchor: { id: string; at: string }
  ): string {
    return this.pageCursor(ownerId, scope, revision, Date.now() + 10 * 60_000, anchor);
  }


  /** 读取检查点复核所需的权威控制上下文；任一不符返回 null。 */
  private async legacySnapshotControl(ownerId: string, snapshot: LegacySnapshotData) {
    const [control] = await this.db.query<{
      data_epoch: string; permission_base: string; token_version: number; role: string; status: string;
      quiet: boolean | null; expiry_due: boolean | null; now_text: string;
    }>(
      `WITH now AS (SELECT clock_timestamp() AS ts)
       SELECT (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
         (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_base,
         u.token_version, u.role, u.status,
         (SELECT quiet FROM code_attention_owner_state WHERE owner_user_id = u.id) AS quiet,
         (SELECT valid_until IS NOT NULL AND valid_until <= (SELECT ts FROM now)
            FROM code_attention_group_cache_meta WHERE owner_user_id = u.id) AS expiry_due,
         to_char((SELECT ts FROM now) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now_text
       FROM users u WHERE u.id = $1`,
      [ownerId]
    );
    if (!control || control.role !== 'owner' || control.status !== 'active') return null;
    if (control.data_epoch !== snapshot.dataEpoch) return null;
    if (computePermissionGeneration(control.permission_base, control.token_version) !== snapshot.permissionGeneration) {
      return null;
    }
    if (Boolean(control.quiet) !== snapshot.quiet) return null;
    if (control.expiry_due) return null;
    return control;
  }

  /** 仅复核检查点权威上下文：主人登录、数据代、权限代、免打扰与投影有效期。 */
  private async validateLegacySnapshotAuthority(
    ownerId: string,
    snapshot: LegacySnapshotData
  ): Promise<boolean> {
    try {
      return (await this.legacySnapshotControl(ownerId, snapshot)) !== null;
    } catch {
      return false;
    }
  }

  /** 每次旧端读取独立核验授权、归档截止、到期与来源资格；失效立即废弃检查点并重建。 */
  private async validateLegacySnapshot(
    ownerId: string,
    snapshot: LegacySnapshotData,
    sessionId?: string
  ): Promise<boolean> {
    try {
      const control = await this.legacySnapshotControl(ownerId, snapshot);
      if (!control) return false;
      const eventIds = [...new Set([
        ...(snapshot.scopes[sessionId ?? '']?.pending ?? []).map((item) => item.id),
        ...(snapshot.scopes[sessionId ?? '']?.ignored ?? []).map((item) => item.id),
        ...(snapshot.scopes[sessionId ?? '']?.recent ?? []).flatMap((group) => group.items.map((item) => item.id)),
      ])];
      const sessionIds = [...new Set([
        ...(snapshot.scopes[sessionId ?? '']?.pending ?? []).map((item) => item.sessionId),
        ...(snapshot.scopes[sessionId ?? '']?.ignored ?? []).map((item) => item.sessionId),
        ...(snapshot.scopes[sessionId ?? '']?.recent ?? []).map((group) => group.sessionId),
      ])];
      if (sessionIds.length) {
        const [sessions] = await this.db.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
            WHERE s.id = ANY($1::uuid[]) AND s.archived_at IS NULL`,
          [sessionIds]
        );
        if (Number(sessions?.count ?? 0) !== sessionIds.length) return false;
      }
      if (eventIds.length) {
        const [events] = await this.db.query<{ count: number }>(
          `SELECT COUNT(DISTINCT e.id)::int AS count
             FROM code_attention_events e
             JOIN code_sessions s ON s.id = e.code_session_id
             JOIN authorized_projects p ON p.id = s.project_id
             LEFT JOIN code_approvals a ON e.kind = 'approval' AND a.id = e.source_id AND a.code_session_id = s.id
             LEFT JOIN code_questions q ON e.kind = 'question' AND q.id = e.source_id AND q.code_session_id = s.id
            WHERE e.owner_user_id = $1 AND e.id = ANY($2::uuid[])
              AND ${VISIBLE} AND ${activeSql('$3')} AND e.settled_at IS NULL`,
          [ownerId, eventIds, control.now_text]
        );
        if (Number(events?.count ?? 0) !== eventIds.length) return false;
      }
      return true;
    } catch {
      return false;
    }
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
          (s.archived_at IS NULL AND (EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')})
            OR EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')})
            OR (s.status IN ('failed','aborted','interrupted_offline') AND s.updated_at > NOW() - ${ATTENTION_WINDOW_SQL})))
          OR (s.archived_at IS NOT NULL AND s.attention_archived_through_at IS NULL)
          OR EXISTS (SELECT 1 FROM code_attention_events e WHERE e.code_session_id = s.id AND e.settled_at IS NULL)
          OR ${STALE_WAITING_SELECTION_SQL}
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

  /**
   * 读快路径：短 REPEATABLE READ 事务内持账号版本共享锁，以同一数据库时点检查投影；
   * 发现到期、脏或版本不符先结束快照，再按锁序重建提交，随后重试读取（旧游标将得到 409）。
   */
  private async withWatermarkResult<T extends object>(
    exec: DbTx | DbContext,
    actor: AttentionProtocolActor | undefined,
    result: T,
    revision: string,
    page?: { kind: string; id: string; items: AttentionPageProofIdentity[] }
  ): Promise<T & Partial<AttentionWatermarkDto> & { dataEpoch?: string; permissionGeneration?: string; pageProof?: string; pageProofExpiresAt?: string }> {
    if (!actor || actor.role !== 'owner') return result;
    const watermark = await issueAttentionWatermarkTx(
      exec,
      resolveProtocolSigningSecret(this.db),
      actor,
      { watermark: revision }
    );
    const proof = await issueAttentionPageProofTx(exec, resolveProtocolSigningSecret(this.db), actor, {
      dataEpoch: watermark.dataEpoch, permissionGeneration: watermark.permissionGeneration,
    }, {
      kind: page?.kind ?? 'response',
      id: page?.id ?? 'attention',
      revision,
      items: page?.items ?? [],
    });
    const combined = {
      ...result,
      dataEpoch: watermark.dataEpoch,
      permissionGeneration: watermark.permissionGeneration,
      watermark: watermark.watermark,
      watermarkSignature: watermark.watermarkSignature,
      watermarkSnapshotAt: watermark.watermarkSnapshotAt,
      watermarkValidUntil: watermark.watermarkValidUntil,
    };
    // pageProof 作为响应头传递，不改变既有列表/计数正文形状；非枚举属性只供 HTTP 路由取头。
    Object.defineProperty(combined, 'pageProof', { value: proof.pageProof, enumerable: false, configurable: true });
    Object.defineProperty(combined, 'pageProofExpiresAt', { value: proof.pageProofExpiresAt, enumerable: false, configurable: true });
    return combined;
  }

  private async withFreshSnapshot<T>(
    ownerId: string,
    read: (tx: DbTx, ctx: FreshProjectionContext) => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const outcome = await this.db.withTransaction(async (tx) => {
          await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          const ctx = await readFreshProjectionContext(tx, ownerId);
          if (!ctx) return { stale: true as const };
          const value = await read(tx, ctx);
          // 返回前按数据库当前时点复核最早到期，跨越边界则重走重建再给结果。
          if (ctx.meta.validUntilText !== null) {
            const [check] = await tx.query<{ fresh: boolean }>(
              'SELECT $1::timestamptz > clock_timestamp() AS fresh',
              [ctx.meta.validUntilText]
            );
            if (!check?.fresh) return { stale: true as const };
          }
          return { stale: false as const, value };
        });
        if (!outcome.stale) return outcome.value;
        await this.refreshOwner(ownerId, true);
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (isRetryableSnapshotError(error) && attempt < 4) continue;
        throw rebuildProjectionError();
      }
    }
    throw rebuildProjectionError();
  }

  private async refreshOwner(ownerId: string, allowExpiryBump: boolean) {
    try {
      const result = await this.db.withTransaction(async (tx) => {
        // 到期结清先于账号版本锁，避免读路径反向等待来源写锁；锁内只增量重算受影响分区。
        const expiry = await settleExpiredRecentEventsTx(tx, ownerId);
        const refreshed = await refreshOwnerProjectionTx(tx, ownerId, { allowExpiryBump, expiry });
        const dataEpoch = await readDataEpoch(tx);
        if (refreshed.bumped && expiry.settledCount > 0) {
          // 到期结清行已被本事务更新并持有行锁；账号锁后只更新这些已锁行的资格切换证据。
          await applyRevisionEvidence(tx, ownerId, refreshed.revision, dataEpoch, {
            hiddenEventIds: expiry.settledIds,
          });
        }
        return {
          ...refreshed, dataEpoch, permissionGeneration: await readOwnerPermissionGeneration(tx, ownerId),
          committedAt: refreshed.bumped ? await dbNowText(tx) : undefined,
        };
      });
      if (result.bumped) {
        publishAttentionChange(this.hub, {
          ownerId, revision: result.revision, affectedIds: [], refetchAll: true, dataEpoch: result.dataEpoch,
          ...(result.committedAt ? { committedAt: result.committedAt } : {}),
          observedSourceVersion: result.revision,
          permissionGeneration: result.permissionGeneration,
        });
      }
      return result;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw rebuildProjectionError();
    }
  }

  private seal(cursor: Cursor): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cursorKey, nonce);
    const data = Buffer.concat([cipher.update(JSON.stringify(cursor)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url');
  }

  private anchor(token: string | undefined, ownerId: string, scope: string, revision: string,
    nowMs: number): CursorAnchor | undefined {
    if (!token) return;
    try {
      const bytes = Buffer.from(token, 'base64url');
      // 拒绝非规范 base64url：尾部填充位被改写时解码字节不变，但必须判为篡改。
      if (bytes.toString('base64url') !== token) throw staleCursor();
      const decoder = createDecipheriv('aes-256-gcm', this.cursorKey, bytes.subarray(0, 12));
      decoder.setAuthTag(bytes.subarray(12, 28));
      const cursor = JSON.parse(Buffer.concat([decoder.update(bytes.subarray(28)), decoder.final()]).toString()) as Cursor;
      // 锚点保留原微秒精度：接受规范 UTC 或旧版无歧义 ISO+时区文本；畸形/歧义锚点按失效游标返回 409。
      if (cursor.ownerId === ownerId && cursor.scope === scope && cursor.revision === revision &&
          typeof cursor.anchor === 'string' && ATTENTION_CURSOR_UUID.test(cursor.anchor) &&
          typeof cursor.anchorAt === 'string' &&
          isUnambiguousLogicalTemporalText('timestamp with time zone', cursor.anchorAt, 1) &&
          typeof cursor.expires === 'number' && Number.isFinite(cursor.expires) && nowMs < cursor.expires) {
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
      firstAt: attentionClientTimestamp(group.first_at_text),
      lastAt: attentionClientTimestamp(group.last_at_text),
      sourceCount, unreadCount: Number(group.unread_count),
      items: items.map(asDto),
      cursor: last && sourceCount > items.length
        ? this.pageCursor(ownerId, `group:${group.id}`, revision, expires, { id: last.id, at: last.occurred_at_text })
        : null,
    };
  }

  private groupPreviewMap(rows: Array<EventRow & { group_id: string }>): Map<string, EventRow[]> {
    const map = new Map<string, EventRow[]>();
    for (const row of rows) {
      const list = map.get(row.group_id) ?? [];
      list.push(row);
      map.set(row.group_id, list);
    }
    return map;
  }

  async list(ownerId: string, query: ListQuery, actor?: AttentionProtocolActor) {
    const result = await this.withFreshSnapshot(ownerId, async (tx, ctx): Promise<CodeAttentionListDto> => {
      const { state, meta } = ctx;
      // 旧续页先按账号版本/有效期核验游标并统一作废；普通首查才按会话可见性返回 404。
      if (query.view === 'all' && query.cursor) throw staleCursor();
      const scope = `${query.view}:${query.sessionId ?? ''}`;
      const anchor = query.view === 'all'
        ? undefined : this.anchor(query.cursor, ownerId, scope, state.revision, ctx.nowMs);
      if (query.sessionId) {
        const [session] = await tx.query(`SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1 AND s.archived_at IS NULL`, [query.sessionId]);
        if (!session) {
          if (query.cursor) throw staleCursor();
          throw missing();
        }
      }
      const limit = query.limit;
      const counts = await ownerCounts(tx, ownerId, state.quiet, meta.recentUnreadCount, ctx.nowText);

      if (query.view === 'all') {
        const pendingPage = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: 'pending', limit, nowText: ctx.nowText });
        const ignoredPage = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: 'ignored', limit, nowText: ctx.nowText });
        let recent: CodeAttentionGroupDto[] = [];
        if (!state.quiet) {
          const groupPage = await queryCachedGroups(tx, ownerId,
            { generation: meta.generation, sessionId: query.sessionId, limit });
          const groups = groupPage.groups.slice(0, limit);
          const itemRows = await queryCachedGroupPreviews(tx, ownerId, groups, limit, ctx.nowText);
          const itemsByGroup = this.groupPreviewMap(itemRows);
          recent = groups.map((group) => this.groupDto(group, itemsByGroup.get(group.id) ?? [],
            ownerId, state.revision, ctx.expiresMs));
        }
        return { ...state, counts,
          pending: pendingPage.rows.slice(0, limit).map(asDto), recent,
          ignored: ignoredPage.rows.slice(0, limit).map(asDto), nextCursor: null };
      }

      if (query.view === 'pending' || query.view === 'ignored') {
        if (anchor && !(await eventAnchorExists(tx, ownerId,
          { sessionId: query.sessionId, kind: query.view, anchor, nowText: ctx.nowText }))) throw staleCursor();
        const page = await queryEventPage(tx, ownerId,
          { sessionId: query.sessionId, kind: query.view, anchor, limit, nowText: ctx.nowText });
        const rows = page.rows.slice(0, limit);
        const last = rows.at(-1);
        const next = page.hasMore && last
          ? this.pageCursor(ownerId, scope, state.revision, ctx.expiresMs,
            { id: last.id, at: last.occurred_at_text }) : null;
        return { ...state, counts,
          pending: query.view === 'pending' ? rows.map(asDto) : [],
          recent: [],
          ignored: query.view === 'ignored' ? rows.map(asDto) : [],
          nextCursor: next };
      }

      if (state.quiet) {
        if (query.cursor) throw staleCursor();
        return { ...state, counts, pending: [], recent: [], ignored: [], nextCursor: null };
      }
      const groupPage = await queryCachedGroups(tx, ownerId,
        { generation: meta.generation, sessionId: query.sessionId, anchor, limit });
      const groups = groupPage.groups.slice(0, limit);
      const itemRows = await queryCachedGroupPreviews(tx, ownerId, groups, limit, ctx.nowText);
      const itemsByGroup = this.groupPreviewMap(itemRows);
      const recent = groups.map((group) => this.groupDto(group, itemsByGroup.get(group.id) ?? [],
        ownerId, state.revision, ctx.expiresMs));
      const lastGroup = groups.at(-1);
      const next = groupPage.hasMore && lastGroup
        ? this.pageCursor(ownerId, scope, state.revision, ctx.expiresMs,
          { id: lastGroup.id, at: lastGroup.last_at_text }) : null;
      return { ...state, counts, pending: [], recent, ignored: [], nextCursor: next };
    });
    const pageItems: AttentionPageProofIdentity[] = [
      ...result.pending,
      ...result.recent.flatMap((group) => group.items),
    ].filter((item) => item.readAt === null && item.ignoredAt === null)
      .map((item) => ({ kind: item.kind, sourceId: item.sourceId ?? null, sourceEventId: item.id }));
    return this.withWatermarkResult(this.db, actor, result, result.revision, {
      kind: 'list', id: `list:${query.view}:${query.sessionId ?? ''}`, items: pageItems,
    });
  }

  async group(ownerId: string, id: string, query: { revision: string; limit: number; cursor?: string },
    actor?: AttentionProtocolActor) {
    const result = await this.withFreshSnapshot(ownerId, async (tx, ctx): Promise<CodeAttentionGroupDto> => {
      const { state, meta } = ctx;
      if (query.revision !== state.revision) throw staleCursor();
      if (state.quiet) throw missing();
      const group = await queryCachedGroupByAnchor(tx, ownerId, meta.generation, id);
      if (!group) throw missing();
      const scope = `group:${group.id}`;
      const anchor = this.anchor(query.cursor, ownerId, scope, state.revision, ctx.nowMs);
      const page = await queryGroupItems(tx, ownerId, group,
        { anchor, limit: query.limit, nowText: ctx.nowText });
      const rows = page.rows.slice(0, query.limit);
      const last = rows.at(-1);
      const next = page.hasMore && last
        ? this.pageCursor(ownerId, scope, state.revision, ctx.expiresMs,
          { id: last.id, at: last.occurred_at_text }) : null;
      return {
        id: group.id, sessionId: group.code_session_id, kind: group.kind,
        firstAt: attentionClientTimestamp(group.first_at_text),
        lastAt: attentionClientTimestamp(group.last_at_text),
        sourceCount: Number(group.source_count), unreadCount: Number(group.unread_count),
        items: rows.map(asDto), cursor: next,
      };
    });
    const pageItems: AttentionPageProofIdentity[] = result.items
      .filter((item) => item.readAt === null && item.ignoredAt === null)
      .map((item) => ({ kind: item.kind, sourceId: item.sourceId ?? null, sourceEventId: item.id }));
    return this.withWatermarkResult(this.db, actor, result, query.revision, {
      kind: 'group', id: `group:${id}`, items: pageItems,
    });
  }

  async counts(ownerId: string, actor?: AttentionProtocolActor) {
    const result = await this.withFreshSnapshot(ownerId, async (tx, ctx) => ({
      ...ctx.state,
      counts: await ownerCounts(tx, ownerId, ctx.state.quiet, ctx.meta.recentUnreadCount, ctx.nowText),
    }));
    return this.withWatermarkResult(this.db, actor, result, result.revision, {
      kind: 'counts', id: `counts:${result.revision}`, items: [],
    });
  }

  async preference(ownerId: string, quiet: boolean): Promise<State & { counts: CodeAttentionCountsDto }> {
    const result = await this.db.withTransaction(async (tx) => {
      const nowText = await dbNowText(tx);
      // S25 M2-ENG-42：同一数据库时点按 e.id 一次预锁全部未结清近期来源，避免免打扰分段取锁与其他写入口成环。
      const locked = await lockAttentionPreferenceSourcesTx(tx, ownerId, nowText);
      // 从同一锁集按冻结 nowText 分出到期集合；先只结清锁内到期行，再取账号版本锁。
      const expiry = await settleLockedExpiredRecentEventsTx(tx, ownerId, nowText, locked.expiredIds);
      // 默认关闭免打扰，首次显式关闭也保持初始版本。
      const [changed] = await tx.query<{ revision: string; committed_at: string }>(`INSERT INTO code_attention_owner_state (owner_user_id, revision, quiet)
        VALUES ($1, CASE WHEN $2 THEN 1 ELSE 0 END, $2) ON CONFLICT (owner_user_id) DO UPDATE SET
        quiet = EXCLUDED.quiet, revision = code_attention_owner_state.revision + 1, updated_at = NOW()
        WHERE code_attention_owner_state.quiet IS DISTINCT FROM EXCLUDED.quiet
        RETURNING revision::text AS revision,
          to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS committed_at`, [ownerId, quiet]);
      const [state] = await tx.query<State>(`SELECT revision::text AS revision, quiet FROM code_attention_owner_state
        WHERE owner_user_id = $1 FOR UPDATE`, [ownerId]);
      const actuallyChanged = Boolean(changed) && changed.revision !== '0';
      // 同一事务的偏好变更与到期清理共用一次版本推进与一次全量失效通知。
      let refreshed;
      if (actuallyChanged) {
        const hint: ProjectionWriteHint = expiry.settledCount > 0
          ? (expiry.overflow
            ? { kind: 'dirty' }
            : { kind: 'partitions', spans: expiry.spans, recomputeExpiry: true, nowText, settlementOnly: true })
          : { kind: 'none' };
        await touchProjectionAfterWrite(tx, ownerId, state.revision, hint);
        refreshed = await refreshOwnerProjectionTx(tx, ownerId, { allowExpiryBump: false });
      } else {
        refreshed = await refreshOwnerProjectionTx(tx, ownerId, { allowExpiryBump: true, expiry });
      }
      if (actuallyChanged || refreshed.bumped) {
        const dataEpoch = await readDataEpoch(tx);
        // 仅在事务内实际发生切换时记录资格变更；只更新事务开始时已预锁的仍有效来源。
        if (actuallyChanged && locked.eligibilityIds.length) {
          // 新 quiet=true 时近期动态隐藏（仅记录切换）；quiet=false 重新可见（刷新资格起点）。
          await recordEligibilityChangeTx(tx, locked.eligibilityIds, refreshed.revision, { visible: !quiet });
        }
        if (expiry.settledCount > 0) {
          await applyRevisionEvidence(tx, ownerId, refreshed.revision, dataEpoch, {
            hiddenEventIds: expiry.settledIds,
          });
        }
      }
      const dataEpoch = await readDataEpoch(tx);
      const counts = await ownerCounts(tx, ownerId, refreshed.quiet, refreshed.meta.recentUnreadCount, nowText);
      const [txClock] = await tx.query<{ committed_at: string; permission_generation: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS committed_at,
                (SELECT (p.generation * 1000000 + u.token_version)::text
                   FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1) AS permission_generation`,
        [ownerId]
      );
      if (!txClock?.permission_generation) throw new Error('code_attention_permission_state control record is missing');
      return {
        revision: refreshed.revision, quiet: refreshed.quiet, counts, dataEpoch,
        publish: actuallyChanged || refreshed.bumped,
        committedAt: changed?.committed_at ?? txClock?.committed_at,
        permissionGeneration: txClock.permission_generation,
      };
    });
    if (result.publish) {
      publishAttentionChange(this.hub, {
        ownerId, revision: result.revision, affectedIds: [], refetchAll: true, dataEpoch: result.dataEpoch,
        ...(result.committedAt ? { committedAt: result.committedAt } : {}),
        observedSourceVersion: result.revision,
        permissionGeneration: result.permissionGeneration,
      });
    }
    return { revision: result.revision, quiet: result.quiet, counts: result.counts };
  }

  async patch(
    ownerId: string,
    action: AttentionAction,
    ids: string[],
    expectedDataEpoch?: string,
    expectedPermissionGeneration?: string
  ) {
    const result = await this.db.withTransaction(async (tx) => {
      // S25：显式数据代/权限代时先以共享锁核对数据代并持有到事务结束，与恢复换代更新串行；
      // 必须在首次写入/结清到期项之前完成，缺失或不匹配固定 409 且零业务副作用。
      if (expectedDataEpoch !== undefined || expectedPermissionGeneration !== undefined) {
        const [epochRow] = await tx.query<{ data_epoch: string }>(
          `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton FOR SHARE`
        );
        if (expectedDataEpoch === undefined || !epochRow?.data_epoch || epochRow.data_epoch !== expectedDataEpoch) {
          throw staleDataEpoch();
        }
      }
      const nowText = await dbNowText(tx);
      // 会话行按固定顺序先于事件和账号版本锁。锁后重新查询来源与可见性。
      await tx.query(`SELECT s.id FROM code_sessions s WHERE EXISTS (SELECT 1 FROM code_attention_events e
        WHERE e.code_session_id = s.id AND e.owner_user_id = $1 AND e.id = ANY($2::uuid[])) ORDER BY s.id FOR UPDATE`, [ownerId, ids]);
      // S25：权限代核对前按事件 ID 稳定顺序锁住本次目标与同一库时点到期、可能被结清的来源行；
      // 核对通过后只结清这批已锁来源，避免持权限锁再等待归档路径已锁的来源行。
      const lockedExpiredIds = await lockAttentionSourcesForWriteTx(tx, ownerId, nowText, ids);
      if (expectedPermissionGeneration !== undefined) {
        const [permissionState] = await tx.query<{ generation: string }>(
          `SELECT generation::text AS generation FROM code_attention_permission_state WHERE singleton FOR SHARE`
        );
        const [ownerPermission] = await tx.query<{
          token_version: number; role: string; status: string;
        }>(
          `SELECT token_version::int AS token_version, role, status FROM users WHERE id = $1 FOR SHARE`,
          [ownerId]
        );
        if (!permissionState?.generation || !ownerPermission ||
            ownerPermission.role !== 'owner' || ownerPermission.status !== 'active') {
          throw stalePermissionGeneration();
        }
        // 锁内按当前持久基数与活动主人令牌版本组合核对权限代，锁持有到事务结束。
        if (computePermissionGeneration(permissionState.generation, ownerPermission.token_version) !==
            expectedPermissionGeneration) {
          throw stalePermissionGeneration();
        }
      }
      // 到期来源在账号版本锁之前结清，读态/忽略更新随后才取账号锁；只更新已锁集合内来源。
      const expiry = await settleLockedExpiredRecentEventsTx(tx, ownerId, nowText, lockedExpiredIds);
      const eligible = await tx.query<{
        id: string; active: boolean; code_session_id: string; kind: string;
        occurred_at_text: string; occurred_us: string;
      }>(`SELECT e.id::text AS id, (${activeSql('$2')}) AS active,
          e.code_session_id::text AS code_session_id, e.kind,
          ${attentionUtcTimestampText('e.occurred_at')} AS occurred_at_text,
          (FLOOR(EXTRACT(EPOCH FROM e.occurred_at) * 1000000))::bigint::text AS occurred_us
        ${EVENT_SCOPE}
        WHERE e.owner_user_id = $1 AND e.id = ANY($3::uuid[]) AND ${VISIBLE}`, [ownerId, nowText, ids]);
      if (ids.length === 1) {
        if (!eligible.length) throw missing();
        if (!eligible[0].active) throw new AppError({ statusCode: 409, code: ErrorCode.ALREADY_RESOLVED,
          message: 'Attention source already resolved', userMessage: '该事项已处理，请刷新收件箱' });
      }
      const activeIds = eligible.filter(({ active }) => active).map(({ id }) => id);
      const column = action === 'read' ? 'read_at' : 'ignored_at';
      const unignore = action === 'unignore';
      const changed = await tx.query<{ id: string }>(`UPDATE code_attention_events SET ${column} = ${unignore ? 'NULL' : 'NOW()'}
        WHERE id = ANY($1::uuid[]) AND ${column} IS ${unignore ? 'NOT ' : ''}NULL RETURNING id::text AS id`, [activeIds]);
      const changedIds = changed.map(({ id }) => id).sort();
      const eligibleById = new Map(eligible.map((row) => [row.id, row]));
      const spans: PartitionChangeSpan[] = [];
      for (const id of changedIds) {
        const row = eligibleById.get(id);
        if (!row || !RECENT_KINDS.includes(row.kind as RecentKind)) continue;
        spans.push({
          sessionId: row.code_session_id, kind: row.kind as RecentKind,
          minAt: row.occurred_at_text, minUs: row.occurred_us, minId: id,
          maxAt: row.occurred_at_text, maxUs: row.occurred_us, maxId: id,
        });
      }
      let change: AttentionChange | undefined;
      let fullInvalidation = false;
      if (changedIds.length) {
        let hint: ProjectionWriteHint;
        if (expiry.settledCount > 0) {
          // 标读/忽略与到期同事务发生时，投影一次更新且对外只发一条全量失效帧。
          fullInvalidation = true;
          hint = expiry.overflow
            ? { kind: 'dirty' }
            : {
                kind: 'partitions',
                spans: mergePartitionSpans([...expiry.spans, ...spans]),
                recomputeExpiry: true,
                nowText,
                settlementOnly: spans.length === 0,
              };
        } else if (action === 'read') {
          hint = { kind: 'read', eventIds: changedIds };
        } else if (spans.length) {
          hint = { kind: 'partitions', spans: mergePartitionSpans(spans), recomputeExpiry: false };
        } else {
          hint = { kind: 'none' };
        }
        const evidence = mergeRevisionEvidence([
          action === 'ignore' && changedIds.length ? { hiddenEventIds: changedIds } : undefined,
          action === 'unignore' && changedIds.length ? { visibleEventIds: changedIds } : undefined,
          expiry.settledCount > 0 ? { hiddenEventIds: expiry.settledIds } : undefined,
        ]);
        change = await advanceRevisionNoBatch(tx, ownerId, changedIds, false, hint, {
          evidence, settleExpiry: false,
        });
      }
      // 写接口返回同版计数：锁内完成派生更新或重建后再读取，避免返回旧投影汇总。
      const refreshed = await refreshOwnerProjectionTx(tx, ownerId, {
        allowExpiryBump: !change,
        expiry: change ? undefined : expiry,
      });
      const dataEpoch = change?.dataEpoch ?? await readDataEpoch(tx);
      if (!change && refreshed.bumped && expiry.settledCount > 0) {
        await applyRevisionEvidence(tx, ownerId, refreshed.revision, dataEpoch, {
          hiddenEventIds: expiry.settledIds,
        });
      }
      const counts = await ownerCounts(tx, ownerId, refreshed.quiet, refreshed.meta.recentUnreadCount, nowText);
      const [txClock] = await tx.query<{ committed_at: string; permission_generation: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS committed_at,
                (SELECT (p.generation * 1000000 + u.token_version)::text
                   FROM code_attention_permission_state p CROSS JOIN users u WHERE u.id = $1) AS permission_generation`,
        [ownerId]
      );
      const permissionGeneration = txClock?.permission_generation ?? change?.permissionGeneration;
      if (!permissionGeneration) throw new Error('code_attention_permission_state control record is missing');
      return {
        change, revision: refreshed.revision, changedIds, counts, dataEpoch,
        fullInvalidation,
        expiryBump: !change && refreshed.bumped,
        committedAt: change?.committedAt ?? txClock?.committed_at,
        permissionGeneration,
      };
    });
    if (result.change && result.fullInvalidation) {
      publishAttentionChange(this.hub, {
        ownerId, revision: result.revision, affectedIds: [], refetchAll: true, dataEpoch: result.dataEpoch,
        ...(result.committedAt ? { committedAt: result.committedAt } : {}),
        observedSourceVersion: result.revision,
        permissionGeneration: result.permissionGeneration,
      });
    } else if (result.change) {
      publishAttentionChange(this.hub, {
        ...result.change, revision: result.revision,
        ...(result.change.permissionGeneration ? {} : { permissionGeneration: result.permissionGeneration }),
      });
    } else if (result.expiryBump) {
      publishAttentionChange(this.hub, {
        ownerId, revision: result.revision, affectedIds: [], refetchAll: true, dataEpoch: result.dataEpoch,
        ...(result.committedAt ? { committedAt: result.committedAt } : {}),
        observedSourceVersion: result.revision,
        permissionGeneration: result.permissionGeneration,
      });
    }
    return { revision: result.revision, changedIds: result.changedIds, counts: result.counts };
  }
}
