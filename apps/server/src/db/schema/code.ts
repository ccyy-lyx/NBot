/**
 * M5 S9 Code 核心表 Drizzle 定义（apps/server）
 * 职责：映射 worker_nodes、authorized_projects、code_sessions、code_messages、workflow_bundle_state 五张表。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  char,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { users } from './auth.js';

export const workerNodes = pgTable('worker_nodes', {
  id: uuid('id').defaultRandom().primaryKey(),
  nodeKey: varchar('node_key', { length: 64 }).notNull(),
  /** M1 S11：Worker 安装身份；旧版 Worker 首次接入前为空 */
  installId: varchar('install_id', { length: 64 }),
  hostname: varchar('hostname', { length: 128 }).notNull(),
  platform: varchar('platform', { length: 32 }).notNull(),
  online: boolean('online').notNull().default(false),
  agentsStatus: jsonb('agents_status').notNull().default({}),
  /** O9：最近一次 MCP 服务探测快照（不存凭据/参数） */
  mcpServers: jsonb('mcp_servers').notNull().default([]),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const authorizedProjects = pgTable('authorized_projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  workerNodeId: uuid('worker_node_id')
    .notNull()
    .references(() => workerNodes.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 80 }).notNull(),
  absPath: text('abs_path').notNull().unique(),
  /** O9：工作区 MCP 策略；历史工作区默认全部允许 */
  mcpPolicyMode: varchar('mcp_policy_mode', { length: 16 }).notNull().default('all'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const codeSessions = pgTable('code_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => authorizedProjects.id, { onDelete: 'cascade' }),
  agentId: varchar('agent_id', { length: 24 }).notNull(),
  title: varchar('title', { length: 120 }).notNull(),
  activeWorkflowSkill: varchar('active_workflow_skill', { length: 32 })
    .notNull()
    .default('auto'),
  status: varchar('status', { length: 24 }).notNull().default('idle'),
  /** M1 S2：当前运行轮次；终态时清空，供重连对账 */
  activeRunId: varchar('active_run_id', { length: 128 }),
  dispatchSeq: bigint('dispatch_seq', { mode: 'bigint' }).notNull().default(0n),
  activeDispatchSeq: bigint('active_dispatch_seq', { mode: 'bigint' }),
  activeDispatchClientMsgId: varchar('active_dispatch_client_msg_id', { length: 64 }),
  dispatchStopEpoch: bigint('dispatch_stop_epoch', { mode: 'bigint' }),
  dispatchStopAckEpoch: bigint('dispatch_stop_ack_epoch', { mode: 'bigint' }),
  dispatchStopRunId: varchar('dispatch_stop_run_id', { length: 128 }),
  legacyDispatchFencedAt: timestamp('legacy_dispatch_fenced_at', { withTimezone: true }),
  externalSessionRef: varchar('external_session_ref', { length: 128 }),
  permissionMode: varchar('permission_mode', { length: 16 })
    .notNull()
    .default('approval'),
  modelId: varchar('model_id', { length: 128 }),
  reasoningEffort: varchar('reasoning_effort', { length: 128 }),
  /** 模型级档位对象；历史会话默认空对象，按助手默认值处理 */
  modelOptions: jsonb('model_options').notNull().default({}),
  agentSwitchedAt: timestamp('agent_switched_at', { withTimezone: true }),
  /** S1：原生运行时绑定；历史会话默认 acp */
  runtimeKind: varchar('runtime_kind', { length: 32 }).notNull().default('acp'),
  runtimeImpl: varchar('runtime_impl', { length: 64 }),
  providerMeta: jsonb('provider_meta').notNull().default({}),
  requestedPermissionMode: varchar('requested_permission_mode', { length: 16 }),
  effectivePermissionMode: varchar('effective_permission_mode', { length: 16 }),
  /** 软归档时间；null = 未归档，历史会话默认 null */
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  attentionArchivedThroughAt: timestamp('attention_archived_through_at', { withTimezone: true }),
  attentionResolvedThroughSeq: bigint('attention_resolved_through_seq', { mode: 'bigint' }),
  attentionResolvedThroughAt: timestamp('attention_resolved_through_at', { withTimezone: true }),
  /** M1 S15：用户请求停止的时间；15 秒内 UI 显示“正在停止” */
  stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true }),
  /** O9：工作流三模式 / 联网三态 / 能力透视快照 */
  workflowMode: varchar('workflow_mode', { length: 16 }).notNull().default('nbot'),
  webSearchMode: varchar('web_search_mode', { length: 16 }).notNull().default('inherit'),
  capabilitySnapshot: jsonb('capability_snapshot').notNull().default({}),
  contextSessionExclusions: jsonb('context_session_exclusions'),
  contextPrefsRevision: bigint('context_prefs_revision', { mode: 'bigint' }),
  /** B2-1：父子会话与血缘；根会话 parent 为空、root 指向自身或为空（历史兼容） */
  parentSessionId: uuid('parent_session_id'),
  rootSessionId: uuid('root_session_id'),
  relationshipToParent: varchar('relationship_to_parent', { length: 16 }),
  delegatedFrom: jsonb('delegated_from').notNull().default({}),
  depth: integer('depth').notNull().default(0),
  /** B2-3：会话级 Git worktree；none 表示主目录运行 */
  worktreePath: text('worktree_path'),
  worktreeBranch: varchar('worktree_branch', { length: 128 }),
  worktreeBaseRef: varchar('worktree_base_ref', { length: 128 }),
  worktreeBaseBranch: varchar('worktree_base_branch', { length: 128 }),
  worktreeStatus: varchar('worktree_status', { length: 24 })
    .notNull()
    .default('none'),
  worktreeError: text('worktree_error'),
  worktreeLastCheckedAt: timestamp('worktree_last_checked_at', {
    withTimezone: true,
  }),
  /** R2：实际基线工作目录（隔离父会话派生的子任务合回父 worktree） */
  worktreeBasePath: text('worktree_base_path'),
  /** R2：用户标记保留后跳过合并后的自动清理 */
  worktreeKeep: boolean('worktree_keep').notNull().default(false),
  /** R2：父会话唤醒汇总写入/送达分离持久化，断线后可重试 */
  wakeSummaryWrittenAt: timestamp('wake_summary_written_at', {
    withTimezone: true,
  }),
  wakeDeliveredAt: timestamp('wake_delivered_at', { withTimezone: true }),
  wakeClientMsgId: varchar('wake_client_msg_id', { length: 128 }),
  /** B2-4：原生会话恢复状态与账号校验 */
  recoveryStatus: varchar('recovery_status', { length: 24 })
    .notNull()
    .default('none'),
  recoveryError: text('recovery_error'),
  recoveryCheckedAt: timestamp('recovery_checked_at', { withTimezone: true }),
  recoveryAccountHash: varchar('recovery_account_hash', { length: 128 }),
  /** R1：恢复批次号；中断/认领/放弃递增，用于条件写回防止双端覆盖 */
  recoveryBatch: bigint('recovery_batch', { mode: 'number' })
    .notNull()
    .default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_code_sessions_stop_unconfirmed').on(table.updatedAt, table.id)
    .where(sql`${table.dispatchStopEpoch} > COALESCE(${table.dispatchStopAckEpoch}, 0)`),
]);

/** 每个会话只保存当前范围最后一次成功的规则扫描。 */
export const codeSessionContextCache = pgTable('code_session_context_cache', {
  codeSessionId: uuid('code_session_id').primaryKey().references(() => codeSessions.id, { onDelete: 'cascade' }),
  scopeKey: char('scope_key', { length: 64 }).notNull(),
  settingsKey: char('settings_key', { length: 64 }).notNull(),
  workerNodeId: uuid('worker_node_id').notNull().references(() => workerNodes.id, { onDelete: 'cascade' }),
  scanGeneration: bigint('scan_generation', { mode: 'bigint' }).notNull().default(0n),
  lastScannedAt: timestamp('last_scanned_at', { withTimezone: true }),
  lastFailureCode: varchar('last_failure_code', { length: 32 }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  snapshot: jsonb('snapshot'),
  readEvidence: jsonb('read_evidence').notNull().default({}),
}, (table) => [
  index('idx_context_worker').on(table.workerNodeId),
  check('code_session_context_cache_check', sql`(${table.lastScannedAt} IS NULL) = (${table.snapshot} IS NULL)`),
]);

/** 0057：S21 旧端兼容模式标记与固定检查点；派生缓存，不进入备份并在恢复时清空。 */
export const codeAttentionLegacyCheckpoints = pgTable('code_attention_legacy_checkpoints', {
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  dataEpoch: uuid('data_epoch').notNull(),
  legacyMode: boolean('legacy_mode').notNull().default(false),
  revision: bigint('revision', { mode: 'bigint' }).notNull().default(0n),
  publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  validUntil: timestamp('valid_until', { withTimezone: true }).notNull().defaultNow(),
  snapshot: jsonb('snapshot'),
  snapshotDigest: varchar('snapshot_digest', { length: 64 }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.ownerUserId, table.dataEpoch] }),
  check('code_attention_legacy_checkpoints_revision_check', sql`${table.revision} >= 0`),
  check('code_attention_legacy_checkpoints_snapshot_check', sql`(${table.snapshot} IS NULL AND ${table.snapshotDigest} IS NULL)
    OR (${table.snapshot} IS NOT NULL AND ${table.snapshotDigest} IS NOT NULL
      AND ${table.snapshotDigest} ~ '^[0-9a-f]{64}$')`),
  check('code_attention_legacy_checkpoints_window_check', sql`${table.snapshot} IS NULL OR ${table.validUntil} > ${table.publishedAt}`),
  index('idx_attention_legacy_checkpoints_epoch').on(table.dataEpoch, table.ownerUserId),
]);

/** 0057：S21 新协议同代挂起动作的有界刷新原意图；派生数据，恢复换代时清空。 */
export const codeAttentionRefreshIntents = pgTable('code_attention_refresh_intents', {
  intentId: uuid('intent_id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull(),
  dataEpoch: uuid('data_epoch').notNull(),
  uses: integer('uses').notNull().default(1),
  firstUsedAt: timestamp('first_used_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [
  check('code_attention_refresh_intents_uses_check', sql`${table.uses} >= 1`),
  check('code_attention_refresh_intents_window_check', sql`${table.expiresAt} > ${table.firstUsedAt}`),
  index('idx_attention_refresh_intents_expiry').on(table.expiresAt),
]);

export const codeAttentionMeta = pgTable('code_attention_meta', {
  singleton: boolean('singleton').primaryKey(),
  forwardFrom: timestamp('forward_from', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [check('code_attention_meta_singleton_check', sql`${table.singleton}`)]);

/** 0055：主人权限变化单调推进的协议权限代控制记录；不进入备份也不随恢复回退。 */
export const codeAttentionPermissionState = pgTable('code_attention_permission_state', {
  singleton: boolean('singleton').primaryKey(),
  generation: bigint('generation', { mode: 'bigint' }).notNull().default(1n),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('code_attention_permission_state_singleton_check', sql`${table.singleton}`),
  check('code_attention_permission_state_generation_check', sql`${table.generation} > 0`),
]);

export const codeAttentionEvents = pgTable('code_attention_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeSessionId: uuid('code_session_id').notNull().references(() => codeSessions.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 24 }).notNull(),
  sourceKey: varchar('source_key', { length: 160 }).notNull(),
  sourceId: uuid('source_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('read_at', { withTimezone: true }),
  ignoredAt: timestamp('ignored_at', { withTimezone: true }),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  settledReason: varchar('settled_reason', { length: 32 }),
  /** 0055：所属数据代与逐来源顺序证据（旧行缺证保持空，不倒填）。 */
  dataEpoch: uuid('data_epoch'),
  bornRevision: bigint('born_revision', { mode: 'bigint' }),
  eligibilityFromRevision: bigint('eligibility_from_revision', { mode: 'bigint' }),
  eligibilityChangedRevision: bigint('eligibility_changed_revision', { mode: 'bigint' }),
}, (table) => [
  unique('code_attention_events_owner_user_id_code_session_id_source_key_key').on(table.ownerUserId, table.codeSessionId, table.sourceKey),
  check('code_attention_events_kind_check', sql`${table.kind} IN ('approval','question','failed','disconnected','aborted','root_completed')`),
  check('code_attention_events_check', sql`(${table.settledAt} IS NULL) = (${table.settledReason} IS NULL)`),
  check('code_attention_events_check1', sql`(${table.kind} IN ('approval','question')) = (${table.sourceId} IS NOT NULL)`),
  index('idx_attention_active').on(table.ownerUserId, table.occurredAt.desc(), table.id).where(sql`${table.settledAt} IS NULL`),
  index('idx_attention_active_session').on(table.codeSessionId, table.kind, table.occurredAt, table.id).where(sql`${table.settledAt} IS NULL`),
  index('idx_attention_session').on(table.codeSessionId),
  index('idx_attention_recent_source').on(table.ownerUserId, table.codeSessionId, table.kind, table.occurredAt, table.id)
    .where(sql`${table.settledAt} IS NULL AND ${table.ignoredAt} IS NULL AND ${table.kind} IN ('failed','disconnected','aborted','root_completed')`),
  index('idx_attention_pending_owner').on(table.ownerUserId, table.occurredAt.desc(), table.id.desc())
    .where(sql`${table.settledAt} IS NULL AND ${table.kind} IN ('approval','question')`),
  index('idx_attention_ignored_owner').on(table.ownerUserId, table.occurredAt.desc(), table.id.desc())
    .where(sql`${table.settledAt} IS NULL AND ${table.ignoredAt} IS NOT NULL`),
]);

export const codeAttentionOwnerState = pgTable('code_attention_owner_state', {
  ownerUserId: uuid('owner_user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  quiet: boolean('quiet').notNull().default(false),
  revision: bigint('revision', { mode: 'bigint' }).notNull().default(0n),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 0054：收件箱分组缓存整理状态，保存投影源版本、代号、脏标、未读汇总与最早到期时点。 */
export const codeAttentionGroupCacheMeta = pgTable('code_attention_group_cache_meta', {
  ownerUserId: uuid('owner_user_id').primaryKey().references(() => codeAttentionOwnerState.ownerUserId, { onDelete: 'cascade' }),
  sourceRevision: bigint('source_revision', { mode: 'bigint' }).notNull().default(0n),
  generation: bigint('generation', { mode: 'bigint' }).notNull().default(0n),
  dirty: boolean('dirty').notNull().default(true),
  recentUnreadCount: bigint('recent_unread_count', { mode: 'bigint' }).notNull().default(0n),
  validUntil: timestamp('valid_until', { withTimezone: true }),
}, (table) => [
  check('code_attention_group_cache_meta_source_revision_check', sql`${table.sourceRevision} >= 0`),
  check('code_attention_group_cache_meta_generation_check', sql`${table.generation} >= 0`),
  check('code_attention_group_cache_meta_recent_unread_count_check', sql`${table.recentUnreadCount} >= 0`),
]);

/** 0054：收件箱最近动态分组派生表，按组首锚定，列表与展开均走索引。 */
export const codeAttentionRecentGroups = pgTable('code_attention_recent_groups', {
  ownerUserId: uuid('owner_user_id').notNull().references(() => codeAttentionGroupCacheMeta.ownerUserId, { onDelete: 'cascade' }),
  anchorId: uuid('anchor_id').notNull(),
  codeSessionId: uuid('code_session_id').notNull(),
  kind: varchar('kind', { length: 24 }).notNull(),
  firstAt: timestamp('first_at', { withTimezone: true }).notNull(),
  lastAt: timestamp('last_at', { withTimezone: true }).notNull(),
  sourceCount: bigint('source_count', { mode: 'bigint' }).notNull(),
  unreadCount: bigint('unread_count', { mode: 'bigint' }).notNull(),
  generation: bigint('generation', { mode: 'bigint' }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.ownerUserId, table.anchorId] }),
  check('code_attention_recent_groups_kind_check', sql`${table.kind} IN ('failed','disconnected','aborted','root_completed')`),
  check('code_attention_recent_groups_first_at_check', sql`${table.firstAt} <= ${table.lastAt}`),
  check('code_attention_recent_groups_source_count_check', sql`${table.sourceCount} > 0`),
  check('code_attention_recent_groups_unread_count_check', sql`${table.unreadCount} >= 0 AND ${table.unreadCount} <= ${table.sourceCount}`),
  check('code_attention_recent_groups_generation_check', sql`${table.generation} >= 0`),
  index('idx_attention_groups_recent').on(table.ownerUserId, table.lastAt.desc(), table.anchorId.desc()),
  index('idx_attention_groups_session_recent').on(table.ownerUserId, table.codeSessionId, table.lastAt.desc(), table.anchorId.desc()),
  index('idx_attention_groups_search').on(table.ownerUserId, table.codeSessionId, table.kind, table.firstAt, table.anchorId),
]);

/** 0056：点击访问与固定批次；临时历史/候选/分块在恢复时从备份排除。 */
export const codeAttentionVisits = pgTable('code_attention_visits', {
  visitId: uuid('visit_id').defaultRandom().primaryKey(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sid: varchar('sid', { length: 64 }).notNull(),
  permissionGeneration: bigint('permission_generation', { mode: 'bigint' }).notNull(),
  dataEpoch: uuid('data_epoch').notNull(),
  entryId: uuid('entry_id').notNull(),
  entrySeq: bigint('entry_seq', { mode: 'bigint' }).notNull(),
  sessionId: uuid('session_id').notNull(),
  lowerRevision: bigint('lower_revision', { mode: 'bigint' }).notNull().default(0n),
  upperRevision: bigint('upper_revision', { mode: 'bigint' }).notNull(),
  hasLowerWatermark: boolean('has_lower_watermark').notNull().default(false),
  queueState: varchar('queue_state', { length: 24 }).notNull().default('queued'),
  intakeExpiresAt: timestamp('intake_expires_at', { withTimezone: true }).notNull(),
  executionExpiresAt: timestamp('execution_expires_at', { withTimezone: true }).notNull(),
  sealedAt: timestamp('sealed_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  candidateDigest: varchar('candidate_digest', { length: 64 }).notNull(),
  candidateCount: integer('candidate_count').notNull(),
  candidateChunkCount: integer('candidate_chunk_count').notNull(),
  kReceivedChunks: integer('k_received_chunks').notNull().default(0),
  scanDone: boolean('scan_done').notNull().default(false),
  scanCursorBucket: integer('scan_cursor_bucket').notNull().default(0),
  scanCursorOccurredAt: timestamp('scan_cursor_occurred_at', { withTimezone: true }),
  scanCursorId: uuid('scan_cursor_id'),
  scannedCount: bigint('scanned_count', { mode: 'bigint' }).notNull().default(0n),
  selectedIds: jsonb('selected_ids').notNull().default([]),
  budgetPlanned: boolean('budget_planned').notNull().default(false),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
  lastProgressAt: timestamp('last_progress_at', { withTimezone: true }),
  progressSteps: integer('progress_steps').notNull().default(0),
  lastChannel: smallint('last_channel'),
  lockWaitMs: bigint('lock_wait_ms', { mode: 'bigint' }).notNull().default(0n),
  lockWaitCount: integer('lock_wait_count').notNull().default(0),
  lastLockWaitMs: integer('last_lock_wait_ms').notNull().default(0),
  noProgressCount: integer('no_progress_count').notNull().default(0),
  pagesUsed: integer('pages_used').notNull().default(0),
  pageBudgetTotal: integer('page_budget_total').notNull().default(1000),
  pendingTotal: bigint('pending_total', { mode: 'bigint' }).notNull().default(0n),
  recentTotal: bigint('recent_total', { mode: 'bigint' }).notNull().default(0n),
  pendingAllowed: bigint('pending_allowed', { mode: 'bigint' }).notNull().default(0n),
  recentAllowed: bigint('recent_allowed', { mode: 'bigint' }).notNull().default(0n),
  pendingScanned: bigint('pending_scanned', { mode: 'bigint' }).notNull().default(0n),
  recentScanned: bigint('recent_scanned', { mode: 'bigint' }).notNull().default(0n),
  remainingUnconfirmed: bigint('remaining_unconfirmed', { mode: 'bigint' }).notNull().default(0n),
  budgetExhausted: boolean('budget_exhausted').notNull().default(false),
  /** 跨实例领取租约：实例 ID/令牌/通道/到期点，短工作片结束后释放，故障后按到期回收。 */
  queueLeaseInstanceId: varchar('queue_lease_instance_id', { length: 128 }),
  queueLeaseToken: uuid('queue_lease_token'),
  queueLeaseChannel: smallint('queue_lease_channel'),
  queueLeaseExpiresAt: timestamp('queue_lease_expires_at', { withTimezone: true }),
  queueClaimSeq: bigint('queue_claim_seq', { mode: 'bigint' }).notNull().default(0n),
  queueLastInstanceId: varchar('queue_last_instance_id', { length: 128 }),
  queueLastClaimedAt: timestamp('queue_last_claimed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('code_attention_visits_entry_unique').on(table.ownerUserId, table.entryId, table.entrySeq),
  index('idx_attention_visits_owner_queue').on(table.ownerUserId, table.queueState, table.createdAt, table.visitId),
  index('idx_attention_visits_owner_entry').on(table.ownerUserId, table.entryId, table.entrySeq),
  index('idx_attention_visits_session').on(table.ownerUserId, table.sessionId, table.createdAt),
]);

export const codeAttentionVisitKChunks = pgTable('code_attention_visit_k_chunks', {
  visitId: uuid('visit_id').notNull().references(() => codeAttentionVisits.visitId, { onDelete: 'cascade' }),
  chunkNo: integer('chunk_no').notNull(),
  pageProof: text('page_proof').notNull(),
  digest: varchar('digest', { length: 64 }).notNull(),
  rowCount: integer('row_count').notNull(),
  ordinalStart: integer('ordinal_start').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.visitId, table.chunkNo] }),
  unique('code_attention_visit_k_chunks_unique_digest').on(table.visitId, table.chunkNo, table.digest),
]);

export const codeAttentionVisitKItems = pgTable('code_attention_visit_k_items', {
  visitId: uuid('visit_id').notNull().references(() => codeAttentionVisits.visitId, { onDelete: 'cascade' }),
  chunkNo: integer('chunk_no').notNull(),
  kind: varchar('kind', { length: 24 }).notNull(),
  sourceId: uuid('source_id'),
  sourceEventId: uuid('source_event_id').notNull(),
  ordinal: integer('ordinal').notNull(),
}, (table) => [
  primaryKey({ columns: [table.visitId, table.sourceEventId] }),
  index('idx_attention_visit_k_items_ordinal').on(table.visitId, table.ordinal),
]);

export const codeAttentionVisitHistoryRefs = pgTable('code_attention_visit_history_refs', {
  referenceId: uuid('reference_id').defaultRandom().primaryKey(),
  visitId: uuid('visit_id').notNull().references(() => codeAttentionVisits.visitId, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 24 }).notNull(),
  sourceId: uuid('source_id'),
  sourceEventId: uuid('source_event_id').notNull(),
  sortAt: timestamp('sort_at', { withTimezone: true }).notNull(),
  sortTieId: uuid('sort_tie_id').notNull(),
  groupOptions: jsonb('group_options').notNull().default({}),
  sessionId: uuid('session_id').notNull(),
  permissionGeneration: bigint('permission_generation', { mode: 'bigint' }).notNull(),
  readAt: timestamp('read_at', { withTimezone: true }),
  ignoredAt: timestamp('ignored_at', { withTimezone: true }),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  referenceRevision: bigint('reference_revision', { mode: 'bigint' }).notNull(),
  bornRevision: bigint('born_revision', { mode: 'bigint' }),
  eligibilityFromRevision: bigint('eligibility_from_revision', { mode: 'bigint' }),
  eligibilityChangedRevision: bigint('eligibility_changed_revision', { mode: 'bigint' }),
  allowedIgnored: boolean('allowed_ignored').notNull().default(false),
}, (table) => [
  unique('code_attention_visit_history_refs_unique').on(table.visitId, table.sourceEventId),
  index('idx_attention_visit_history_refs_order').on(table.visitId, table.kind, table.sortAt, table.sortTieId),
  index('idx_attention_visit_history_refs_session').on(table.visitId, table.sessionId, table.sortAt, table.sortTieId),
]);

export const codeAttentionVisitCandidates = pgTable('code_attention_visit_candidates', {
  visitId: uuid('visit_id').notNull().references(() => codeAttentionVisits.visitId, { onDelete: 'cascade' }),
  ordinal: integer('ordinal').notNull(),
  kind: varchar('kind', { length: 24 }).notNull(),
  sourceId: uuid('source_id'),
  sourceEventId: uuid('source_event_id').notNull(),
  batchNo: integer('batch_no'),
  bornRevision: bigint('born_revision', { mode: 'bigint' }),
  eligibilityFromRevision: bigint('eligibility_from_revision', { mode: 'bigint' }),
  eligibilityChangedRevision: bigint('eligibility_changed_revision', { mode: 'bigint' }),
  eligibilityOutcome: varchar('eligibility_outcome', { length: 16 }).notNull(),
  fromK: boolean('from_k').notNull().default(false),
  allowedIgnored: boolean('allowed_ignored').notNull().default(false),
}, (table) => [
  primaryKey({ columns: [table.visitId, table.ordinal] }),
  unique('code_attention_visit_candidates_unique_event').on(table.visitId, table.sourceEventId),
  index('idx_attention_visit_candidates_batch').on(table.visitId, table.batchNo, table.ordinal),
]);

export const codeAttentionVisitBatches = pgTable('code_attention_visit_batches', {
  visitId: uuid('visit_id').notNull().references(() => codeAttentionVisits.visitId, { onDelete: 'cascade' }),
  batchNo: integer('batch_no').notNull(),
  state: varchar('state', { length: 24 }).notNull().default('pending'),
  commitTokenHash: varchar('commit_token_hash', { length: 64 }),
  permitExpiresAt: timestamp('permit_expires_at', { withTimezone: true }),
  resultRevision: bigint('result_revision', { mode: 'bigint' }),
  resultSummary: jsonb('result_summary'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  committedAt: timestamp('committed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.visitId, table.batchNo] }),
  index('idx_attention_visit_batches_state').on(table.state, table.permitExpiresAt),
]);

export const codeMessages = pgTable('code_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  senderType: varchar('sender_type', { length: 16 }).notNull(),
  workflowSkill: varchar('workflow_skill', { length: 32 }),
  /** O9：发送这条消息时的工作流模式；历史消息为空 */
  workflowMode: varchar('workflow_mode', { length: 16 }),
  content: text('content').notNull(),
  eventsJson: jsonb('events_json').notNull().default([]),
  attachments: jsonb('attachments').notNull().default([]),
  clientMsgId: varchar('client_msg_id', { length: 64 }),
  contextExclusionSnapshot: jsonb('context_exclusion_snapshot'),
  contextDelivery: jsonb('context_delivery'),
  dispatchSeq: bigint('dispatch_seq', { mode: 'bigint' }),
  dispatchTransportState: varchar('dispatch_transport_state', { length: 16 }),
  dispatchReservationId: uuid('dispatch_reservation_id'),
  dispatchStopEpoch: bigint('dispatch_stop_epoch', { mode: 'bigint' }),
  dispatchRunId: varchar('dispatch_run_id', { length: 128 }),
  dispatchReceiptStoreId: uuid('dispatch_receipt_store_id'),
  dispatchChangedAt: timestamp('dispatch_changed_at', { withTimezone: true }),
  dispatchCloseReason: varchar('dispatch_close_reason', { length: 16 }),
  /** S6：原输入不可变归属（随预占/领取原子写入，之后不被重试、扫描或新连接改写） */
  originDataEpoch: uuid('origin_data_epoch'),
  originOwnerId: uuid('origin_owner_id'),
  originSid: uuid('origin_sid'),
  originPermissionGeneration: text('origin_permission_generation'),
  targetProjectId: uuid('target_project_id'),
  targetNodeId: uuid('target_node_id'),
  targetChannel: varchar('target_channel', { length: 16 }),
  targetInstallId: uuid('target_install_id'),
  targetRevision: integer('target_revision'),
  targetDesktopSid: uuid('target_desktop_sid'),
  targetLoginGeneration: bigint('target_login_generation', { mode: 'number' }),
  /** S13：0057 遗留无归属输入的持久分类，隔离于领取/重连/恢复重放/直发去重 */
  legacyUnbound: boolean('legacy_unbound').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex('uq_code_message_dispatch_generation').on(table.codeSessionId, table.dispatchSeq)
    .where(sql`${table.dispatchSeq} IS NOT NULL AND ${table.dispatchTransportState} IS NOT NULL`),
  uniqueIndex('uq_code_message_dispatch_reservation').on(table.codeSessionId)
    .where(sql`${table.dispatchTransportState} = 'reserved' AND ${table.dispatchCloseReason} IS NULL`),
  index('idx_code_message_dispatch_reconcile').on(table.dispatchChangedAt, table.id)
    .where(sql`${table.dispatchCloseReason} IS NULL AND ${table.dispatchTransportState} IN ('reserved', 'call_pending', 'invoked', 'not_called')`),
]);

/** S1：持久化会话事件（Hub 分配 seq；eventId 幂等去重，供断线补拉） */
export const codeSessionEvents = pgTable('code_session_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  eventId: varchar('event_id', { length: 128 }).notNull(),
  kind: varchar('kind', { length: 32 }).notNull(),
  payload: jsonb('payload').notNull().default({}),
  runId: varchar('run_id', { length: 128 }),
  providerItemId: varchar('provider_item_id', { length: 128 }),
  parentId: varchar('parent_id', { length: 128 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_code_events_run_replay').on(table.codeSessionId, table.runId, table.seq)
    .where(sql`${table.runId} IS NOT NULL`),
  index('idx_code_events_run_applied_terminal').on(table.codeSessionId, table.runId, table.seq.desc())
    .where(sql`${table.runId} IS NOT NULL AND ${table.kind} IN ('done', 'error') AND ${table.payload}->>'terminalApplied' = 'true'`),
]);

/** S1：结构化提问（阻塞式请求或后续消息） */
export const codeQuestions = pgTable('code_questions', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  reqId: varchar('req_id', { length: 128 }).notNull(),
  title: text('title').notNull(),
  questionsJson: jsonb('questions_json').notNull().default([]),
  responseMode: varchar('response_mode', { length: 16 })
    .notNull()
    .default('blocking'),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  answersJson: jsonb('answers_json'),
  closedReason: text('closed_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
});

export const workflowBundleState = pgTable('workflow_bundle_state', {
  id: integer('id').primaryKey(),
  sourcePath: text('source_path').notNull().default('../AICodingWorkFlow/coding_flow'),
  sourceKind: varchar('source_kind', { length: 16 }).notNull().default('builtin'),
  bundleVersion: varchar('bundle_version', { length: 64 }).notNull(),
  upstreamRef: varchar('upstream_ref', { length: 128 }),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  lastError: text('last_error'),
  skillsJson: jsonb('skills_json').notNull(),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).defaultNow().notNull(),
});

/** 已接入项目的工作流升级清单：只记录 NBot 成功写入的文件哈希 */
export const codeWorkflowInjections = pgTable('code_workflow_injections', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => authorizedProjects.id, { onDelete: 'cascade' }),
  bundleVersion: varchar('bundle_version', { length: 64 }).notNull(),
  manifestJson: jsonb('manifest_json').notNull().default({}),
  injectedAt: timestamp('injected_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .notNull(),
  createdBy: uuid('created_by').references(() => users.id, {
    onDelete: 'set null',
  }),
});

/** M9：按工作区隔离的「总是允许」规则（只能由一次真实审批的 always_allow 产生） */
export const codePermissionRules = pgTable('code_permission_rules', {  id: uuid('id').defaultRandom().primaryKey(),
  workerNodeId: uuid('worker_node_id')
    .notNull()
    .references(() => workerNodes.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id')
    .notNull()
    .references(() => authorizedProjects.id, { onDelete: 'cascade' }),
  actionType: varchar('action_type', { length: 24 }).notNull(),
  matchKey: varchar('match_key', { length: 128 }).notNull(),
  targetPath: text('target_path'),
  commandText: text('command_text'),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  useCount: integer('use_count').notNull().default(0),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: uuid('revoked_by').references(() => users.id),
});

/** M9：审批、规则与 Agent 切换审计（历史可追溯，不随会话删除清空） */
export const codePermissionAudit = pgTable('code_permission_audit', {
  id: uuid('id').defaultRandom().primaryKey(),
  workerNodeId: uuid('worker_node_id').notNull(),
  projectId: uuid('project_id').notNull(),
  codeSessionId: uuid('code_session_id'),
  actorUserId: uuid('actor_user_id').notNull(),
  eventType: varchar('event_type', { length: 32 }).notNull(),
  actionType: varchar('action_type', { length: 24 }),
  targetPath: text('target_path'),
  commandText: text('command_text'),
  ruleId: uuid('rule_id'),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** M9：Agent 中途切换的交接摘要 */
export const codeSessionHandoffs = pgTable('code_session_handoffs', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  fromAgentId: varchar('from_agent_id', { length: 24 }).notNull(),
  toAgentId: varchar('to_agent_id', { length: 24 }).notNull(),
  summaryText: text('summary_text').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** O9 / S10：工作区 MCP 白名单（allowlist 模式下允许加载的服务） */
export const codeMcpServerPolicies = pgTable(
  'code_mcp_server_policies',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => authorizedProjects.id, { onDelete: 'cascade' }),
    serverName: varchar('server_name', { length: 128 }).notNull(),
    mode: varchar('mode', { length: 16 }).notNull().default('allow'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  }
);

/** O9 / S11：MCP 调用审计（脱敏预览；会话删除后保留） */export const codeMcpAudit = pgTable('code_mcp_audit', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id').references(() => codeSessions.id, {
    onDelete: 'set null',
  }),
  sessionTitle: varchar('session_title', { length: 120 }).notNull(),
  projectId: uuid('project_id').references(() => authorizedProjects.id, {
    onDelete: 'set null',
  }),
  eventId: varchar('event_id', { length: 128 }).notNull().unique(),
  serverName: varchar('server_name', { length: 128 }).notNull(),
  toolName: varchar('tool_name', { length: 128 }).notNull(),
  risk: varchar('risk', { length: 16 }).notNull().default('unknown'),
  status: varchar('status', { length: 32 }).notNull(),
  durationMs: integer('duration_ms'),
  argumentsPreview: text('arguments_preview').notNull().default(''),
  resultPreview: text('result_preview').notNull().default(''),
  actorUserId: uuid('actor_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** O10：Code 运行中发送的持久队列（幂等键 + FIFO 顺序） */
export const codeSendQueue = pgTable('code_send_queue', {
  contextExclusionSnapshot: jsonb('context_exclusion_snapshot'),
  contextDelivery: jsonb('context_delivery'),
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  clientMsgId: varchar('client_msg_id', { length: 64 }).notNull(),
  content: text('content').notNull(),
  workflowSkill: varchar('workflow_skill', { length: 32 }).notNull().default('auto'),
  attachments: jsonb('attachments').notNull().default([]),
  status: varchar('status', { length: 16 }).notNull().default('queued'),
  position: integer('position').notNull().default(1),
  error: text('error'),
  /** M1 S14：Worker 接收回执、运行轮次归属与重启对账 */
  workerAckAt: timestamp('worker_ack_at', { withTimezone: true }),
  runId: varchar('run_id', { length: 128 }),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
  /** R1：本次领取租约标识；回执/对账只处理同批租约，避免旧扫描覆盖新一轮 */
  leaseToken: varchar('lease_token', { length: 64 }),
  leaseVersion: bigint('lease_version', { mode: 'number' }).notNull().default(0),
  leaseTransportState: varchar('lease_transport_state', { length: 16 }),
  leaseMode: varchar('lease_mode', { length: 16 }),
  lastReceiptProbeAt: timestamp('last_receipt_probe_at', { withTimezone: true }),
  /** S6：原输入不可变归属（与直发预占共用同一快照；遗留行为空） */
  originDataEpoch: uuid('origin_data_epoch'),
  originOwnerId: uuid('origin_owner_id'),
  originSid: uuid('origin_sid'),
  originPermissionGeneration: text('origin_permission_generation'),
  targetProjectId: uuid('target_project_id'),
  targetNodeId: uuid('target_node_id'),
  targetChannel: varchar('target_channel', { length: 16 }),
  targetInstallId: uuid('target_install_id'),
  targetRevision: integer('target_revision'),
  targetDesktopSid: uuid('target_desktop_sid'),
  targetLoginGeneration: bigint('target_login_generation', { mode: 'number' }),
  /** S13：0057 遗留无归属队列输入的持久分类；封口为 canceled 后旧应用不可再领取 */
  legacyUnbound: boolean('legacy_unbound').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_code_queue_lease_expiry').on(table.lastAttemptAt, table.id)
    .where(sql`${table.status} = 'sending' AND ${table.lastAttemptAt} IS NOT NULL`),
]);

/** B2-1：子任务运行记录（父子会话、结果、幂等与重启对账的事实来源） */
export const codeSubagentRuns = pgTable('code_subagent_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  parentSessionId: uuid('parent_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  childSessionId: uuid('child_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  parentRunId: varchar('parent_run_id', { length: 128 }),
  childRunId: varchar('child_run_id', { length: 128 }),
  title: varchar('title', { length: 120 }).notNull(),
  prompt: text('prompt').notNull(),
  status: varchar('status', { length: 24 }).notNull().default('queued'),
  permissionMode: varchar('permission_mode', { length: 16 })
    .notNull()
    .default('readonly'),
  writable: boolean('writable').notNull().default(false),
  awaited: boolean('awaited').notNull().default(true),
  /** B2-6：子任务角色与 reviewer 结论 */
  role: varchar('role', { length: 16 }).notNull().default('worker'),
  verdict: varchar('verdict', { length: 16 }),
  reviewOfSessionId: uuid('review_of_session_id').references(
    () => codeSessions.id,
    { onDelete: 'set null' }
  ),
  delegatedFrom: jsonb('delegated_from').notNull().default({}),
  /** R2：可写子任务 worktree 创建失败回退父目录时置真，并写入父汇总 */
  worktreeFallback: boolean('worktree_fallback').notNull().default(false),
  resultSummary: text('result_summary'),
  errorReason: text('error_reason'),
  idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull().unique(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/** M1 S2：运行轮次快照（断线续跑/重连对账的事实来源） */
export const codeTurnRuns = pgTable('code_turn_runs', {  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  workerNodeId: uuid('worker_node_id').notNull(),
  runId: varchar('run_id', { length: 128 }).notNull(),
  /** R1：回调队列消息标识；对账按消息关联而非同会话时间窗猜测 */
  clientMsgId: varchar('client_msg_id', { length: 64 }),
  dispatchSeq: bigint('dispatch_seq', { mode: 'bigint' }),
  terminalSeq: bigint('terminal_seq', { mode: 'bigint' }),
  terminalMessageId: uuid('terminal_message_id'),
  terminalProcessedAt: timestamp('terminal_processed_at', { withTimezone: true }),
  status: varchar('status', { length: 24 }).notNull().default('running'),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
  currentTool: text('current_tool'),
  errorReason: text('error_reason'),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
}, (table) => [
  index('idx_code_runs_pending_terminal').on(table.codeSessionId, table.terminalSeq)
    .where(sql`${table.terminalSeq} IS NOT NULL AND ${table.terminalProcessedAt} IS NULL`),
]);

/** M1 S22：长输出完整内容引用（文件在 Worker 本地） */
export const codeEventArtifacts = pgTable('code_event_artifacts', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  eventId: varchar('event_id', { length: 128 }).notNull(),
  workerNodeId: uuid('worker_node_id').notNull(),
  relativePath: text('relative_path').notNull(),
  byteSize: bigint('byte_size', { mode: 'number' }).notNull().default(0),
  encoding: varchar('encoding', { length: 32 }).notNull().default('utf-8'),
  isBinary: boolean('is_binary').notNull().default(false),
  sha256: varchar('sha256', { length: 64 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
});

const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

/** 桌面端内置 Worker 设备绑定（0058）：主键为 Hub 分配的随机安装号，撤销保留墓碑。 */
export const workerDeviceBindings = pgTable('worker_device_bindings', {
  installId: uuid('install_id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  nodeId: uuid('node_id').unique().references(() => workerNodes.id, { onDelete: 'set null' }),
  boundAt: timestamp('bound_at', { withTimezone: true }),
  installationPublicKey: bytea('installation_public_key').notNull().unique(),
  hostname: varchar('hostname', { length: 128 }).notNull(),
  revision: integer('revision').notNull(),
  phase: text('phase').notNull(),
  credentialHash: bytea('credential_hash').unique(),
  attemptId: uuid('attempt_id').notNull(),
  changedAt: timestamp('changed_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('worker_device_owner_idx').on(table.ownerId, table.installId),
]);

/** 首次配对申请（0058）：(owner_id, client_request_id) 唯一并绑定原公钥指纹；取消保留墓碑与唯一后继。 */
export const workerDevicePairingRequests = pgTable('worker_device_pairing_requests', {
  installId: uuid('install_id').primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  clientRequestId: uuid('client_request_id').notNull(),
  installationPublicKey: bytea('installation_public_key').notNull(),
  publicKeyFingerprint: bytea('public_key_fingerprint').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  dataEpoch: uuid('data_epoch').notNull(),
  status: text('status').notNull(),
  previousInstallId: uuid('previous_install_id').references(
    (): AnyPgColumn => workerDevicePairingRequests.installId
  ),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
}, (table) => [
  unique('worker_device_pairing_requests_owner_key').on(table.ownerId, table.clientRequestId),
  unique('worker_device_pairing_requests_previous_unique').on(table.previousInstallId),
  uniqueIndex('uq_worker_device_pairing_active_fingerprint')
    .on(table.publicKeyFingerprint)
    .where(sql`${table.status} <> 'cancelled'`),
]);

/** 一次性签名挑战（0058）：保存 Hub 固定编码原文与上下文，原子核销；不存任何设备明文凭证。 */
export const workerDeviceChallenges = pgTable('worker_device_challenges', {
  challengeId: uuid('challenge_id').primaryKey(),
  installId: uuid('install_id')
    .notNull()
    .references(() => workerDevicePairingRequests.installId, { onDelete: 'cascade' }),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sid: uuid('sid').notNull(),
  purpose: text('purpose').notNull(),
  nonce: bytea('nonce').notNull(),
  publicKeyFingerprint: bytea('public_key_fingerprint').notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  context: jsonb('context').notNull(),
  signingBytes: bytea('signing_bytes').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_worker_device_challenges_install').on(
    table.installId,
    table.purpose,
    table.createdAt
  ),
]);

/** 安装登录代（0058/S6）：同 sid 续期与普通重连沿用当前代；新登录合规则退休旧代并登记新代，退休代不可重新登记。 */
export const workerDeviceLoginGenerations = pgTable('worker_device_login_generations', {
  installId: uuid('install_id')
    .notNull()
    .references(() => workerDeviceBindings.installId, { onDelete: 'cascade' }),
  generation: bigint('generation', { mode: 'number' }).notNull(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sid: uuid('sid').notNull(),
  dataEpoch: uuid('data_epoch').notNull(),
  permissionGeneration: text('permission_generation').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredReason: text('retired_reason'),
}, (table) => [
  primaryKey({ columns: [table.installId, table.generation] }),
  unique('worker_device_login_generations_install_sid_key').on(table.installId, table.sid),
  uniqueIndex('uq_worker_device_login_generations_active').on(table.installId)
    .where(sql`${table.retiredAt} IS NULL`),
]);


/** 停工证据一次性挑战（0058/S9）：绑定 active 安装、当前桌面 sid、原公钥指纹与目标输入/停止版本。 */
export const workerDeviceStopEvidenceChallenges = pgTable('worker_device_stop_evidence_challenges', {
  challengeId: uuid('challenge_id').primaryKey(),
  installId: uuid('install_id')
    .notNull()
    .references(() => workerDeviceBindings.installId, { onDelete: 'cascade' }),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sid: uuid('sid').notNull(),
  dataEpoch: uuid('data_epoch').notNull(),
  receiptStoreId: uuid('receipt_store_id').notNull(),
  sessionId: uuid('session_id').notNull().references(() => codeSessions.id, { onDelete: 'cascade' }),
  clientMsgId: varchar('client_msg_id', { length: 64 }).notNull(),
  dispatchSeq: bigint('dispatch_seq', { mode: 'number' }).notNull(),
  runId: varchar('run_id', { length: 128 }).notNull(),
  stopEpoch: bigint('stop_epoch', { mode: 'number' }).notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  nonce: bytea('nonce').notNull(),
  publicKeyFingerprint: bytea('public_key_fingerprint').notNull(),
  context: jsonb('context').notNull(),
  signingBytes: bytea('signing_bytes').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_worker_device_stop_evidence_challenges_install').on(
    table.installId,
    table.sessionId,
    table.clientMsgId,
    table.createdAt
  ),
]);

/** 原安装签名的停工回执（0058/S9）：按 (session_id, client_msg_id, dispatch_seq) 唯一封口，只保留摘要。 */
export const workerDeviceStopEvidenceReceipts = pgTable('worker_device_stop_evidence_receipts', {
  receiptId: uuid('receipt_id').primaryKey(),
  challengeId: uuid('challenge_id')
    .notNull()
    .unique()
    .references(() => workerDeviceStopEvidenceChallenges.challengeId, { onDelete: 'restrict' }),
  installId: uuid('install_id')
    .notNull()
    .references(() => workerDeviceBindings.installId, { onDelete: 'cascade' }),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => codeSessions.id, { onDelete: 'cascade' }),
  clientMsgId: varchar('client_msg_id', { length: 64 }).notNull(),
  dispatchSeq: bigint('dispatch_seq', { mode: 'number' }).notNull(),
  runId: varchar('run_id', { length: 128 }).notNull(),
  receiptStoreId: uuid('receipt_store_id').notNull(),
  stopEpoch: bigint('stop_epoch', { mode: 'number' }).notNull(),
  stopWatermark: bigint('stop_watermark', { mode: 'number' }).notNull(),
  outcome: text('outcome').notNull(),
  evidenceDigest: bytea('evidence_digest').notNull(),
  submittedSid: uuid('submitted_sid').notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  unique('worker_device_stop_evidence_receipts_input_key').on(
    table.sessionId,
    table.clientMsgId,
    table.dispatchSeq
  ),
  index('idx_worker_device_stop_evidence_receipts_install').on(
    table.installId,
    table.sessionId,
    table.clientMsgId
  ),
]);

/** S13 0057 遗留输入迁移分类台账：已停 / 确认未发 / 未确认，恢复后在事务内重新派生。 */
export const workerDeviceInputMigrationLedger = pgTable('worker_device_input_migration_ledger', {
  ledgerId: uuid('ledger_id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  clientMsgId: varchar('client_msg_id', { length: 64 }).notNull(),
  ownershipKind: text('ownership_kind').notNull(),
  classification: text('classification').notNull(),
  disposition: text('disposition').notNull(),
  reason: text('reason'),
  queueId: uuid('queue_id'),
  previousQueueStatus: varchar('previous_queue_status', { length: 16 }),
  queueStatusAfter: varchar('queue_status_after', { length: 16 }),
  previousCloseReason: varchar('previous_close_reason', { length: 16 }),
  messageClosed: boolean('message_closed').notNull().default(false),
  evidence: jsonb('evidence').notNull().default({}),
  dataEpoch: uuid('data_epoch'),
  migratedAt: timestamp('migrated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  unique('worker_device_input_ledger_input_key').on(table.codeSessionId, table.clientMsgId),
  index('idx_worker_device_input_migration_ledger_class').on(
    table.classification,
    table.ownershipKind,
    table.migratedAt
  ),
]);
