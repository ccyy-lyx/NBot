/** 会话规则透视，统一负责范围计算、脱敏快照读写与刷新代际。 */
import { createHash, createHmac } from 'node:crypto';
import {
  CodeAgentIdSchema, CodeWorkflowModeSchema, CONTEXT_PROJECT_HINTS, CONTEXT_SCAN_LIMITS, ContextBlockedProofSchema,
  ContextDeliverySchema, ContextExclusionIdsSchema, ContextExclusionSnapshotSchema, ContextExclusionUpdateSchema,
  ContextFailureSchema, ContextReadEvidenceSchema, ContextScanResponseSchema, ContextScanSummarySchema, WorkflowSkillIdSchema,
  type CodeSessionContext, type ContextBlockedProof, type ContextDeliveryDto, type ContextExclusionReq,
  type ContextExclusionSnapshot, type ContextFailure, type ContextPrefs, type ContextReadEvidence, type ContextScanRequest,
  type ContextScanSummary, type WorkflowItemId, type WorkflowSkillId,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError, authRevokedError, contextExclusionError } from '../lib/errors.js';
import type { AuthenticatedUser } from './authService.js';
import { applicableExclusionIds, codeStopEpoch, lockCodeDispatchSlot, withCodeSessionDispatch, type CodeDispatchConnection, type CodeDispatchSlot } from './codeDispatchState.js';
import { resolveSessionWorkdir } from './codeTurnContext.js';
import type { OccupancyConnection, WorkerHub } from '../ws/workerHub.js';

type ContextScope = Omit<ContextScanRequest, 'v' | 'scanGeneration'> & {
  settingsKey: string;
  nodeId: string;
  installId: string | null;
  workdirKind: CodeSessionContext['workdirKind'];
  archived: boolean;
};

type CachedContext = {
  scope_key: string;
  settings_key: string;
  worker_node_id: string;
  scan_generation: string;
  last_failure_code: string | null;
  snapshot: unknown;
  read_evidence: Record<string, unknown> | null;
};

const contextErrors = {
  CONTEXT_DIR_FORBIDDEN: [403, '当前工作目录已撤销授权或不在授权范围内'],
  CONTEXT_SCAN_IN_PROGRESS: [409, '正在扫描此会话的规则，请稍后再试'],
  CONTEXT_SCOPE_CHANGED: [409, '会话工作目录或设置已变化，请重新打开本次加载'],
  CONFLICT: [409, '请先恢复已归档的会话'],
  NOT_FOUND: [404, '未找到该 Code 会话'],
} as const;

export function contextError(code: keyof typeof contextErrors): AppError {
  const [statusCode, userMessage] = contextErrors[code];
  return new AppError({ statusCode, code, message: code, userMessage });
}

/** 使用与实际派发相同的 worktree 解析。目录和安装只参与服务器侧的有密钥摘要。 */
export async function loadContextScope(tx: DbTx, sessionId: string, secret: string): Promise<ContextScope> {
  const [row] = await tx.query<{
    project_id: string; worker_node_id: string; install_id: string | null; abs_path: string;
    agent_id: unknown; workflow_mode: unknown; active_workflow_skill: unknown; archived_at: unknown; bundle_version: string | null;
  }>(`SELECT s.project_id, p.worker_node_id, n.install_id, p.abs_path, s.agent_id, s.workflow_mode,
             s.active_workflow_skill, s.archived_at, b.bundle_version
        FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id JOIN worker_nodes n ON n.id=p.worker_node_id
        LEFT JOIN workflow_bundle_state b ON b.id=1 WHERE s.id=$1`, [sessionId]);
  if (!row) throw contextError('NOT_FOUND');
  const cwd = await resolveSessionWorkdir(tx, sessionId);
  const agentId = CodeAgentIdSchema.parse(row.agent_id);
  const workflowMode = CodeWorkflowModeSchema.parse(row.workflow_mode ?? 'nbot');
  const workflowSkill = WorkflowSkillIdSchema.parse(row.active_workflow_skill ?? 'auto');
  const scopeKey = createHmac('sha256', secret).update(JSON.stringify([
    sessionId, row.project_id, row.worker_node_id, row.install_id, row.abs_path, cwd,
  ])).digest('hex');
  const settingsKey = createHash('sha256').update(JSON.stringify([agentId, workflowMode, workflowSkill, row.bundle_version])).digest('hex');
  return { sessionId, cwd, projectId: row.project_id, nodeId: row.worker_node_id, installId: row.install_id,
    workdirKind: cwd === row.abs_path ? 'project' : 'worktree', agentId, workflowMode, workflowSkill, scopeKey, settingsKey,
    archived: Boolean(row.archived_at) };
}

function sameOccupancyConnection(left: OccupancyConnection, right: OccupancyConnection): boolean {
  return left.identity === right.identity && left.nodeId === right.nodeId && left.installId === right.installId &&
    left.authorizationGeneration === right.authorizationGeneration && left.ready === right.ready &&
    left.authorizedDirs.length === right.authorizedDirs.length &&
    left.authorizedDirs.every((dir, index) => dir === right.authorizedDirs[index]);
}

/**
 * 仅当权威记录证明另一在线安装占用同一项目 ID 时拒绝。
 * 不再用本地路径字符串猜测跨机共享工作区；共享网络盘物理身份协议留后续独立设计。
 * 所属安装离线或其他安装同名本地路径均允许保存偏好与版本化离线排队，实际派发仍由终检限制所属连接。
 */
export async function assertNoForeignProjectOccupancy(
  tx: DbTx,
  worker: Pick<WorkerHub, 'captureOccupancyConnection'> & {
    captureOccupancyConnections?(): OccupancyConnection[];
  },
  sessionId: string
): Promise<void> {
  const capture = (): OccupancyConnection[] => {
    if (worker.captureOccupancyConnections) return worker.captureOccupancyConnections();
    const single = worker.captureOccupancyConnection();
    return single ? [single] : [];
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // 同步捕获一份不可变连接快照集合（CLI 与各设备连接）；DB 查询只用快照节点，await 后核对仍为同一代际。
    const snapshots = capture();
    if (!snapshots.length) return;
    const [row] = await tx.query<{
      project_id: string; worker_node_id: string; abs_path: string; worktree_path: string | null; worktree_status: string | null;
    }>(
      `SELECT s.project_id, p.worker_node_id, p.abs_path, s.worktree_path, s.worktree_status
         FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id WHERE s.id=$1`, [sessionId]);
    if (!row) return;
    // 仅外来在线节点可能构成占用；本节点连接（哪怕正在对账）不触发跨机判定。
    const foreignSnapshots = snapshots.filter((snapshot) => snapshot.nodeId !== row.worker_node_id);
    if (!foreignSnapshots.length) return;
    let occupied = false;
    for (const snapshot of foreignSnapshots) {
      // 仅接受带节点身份与项目 ID 的权威运行记录；不同 node 下同路径不作为占用证据。
      const [evidence] = await tx.query<{ occupied: boolean }>(
        `SELECT (
            EXISTS (SELECT 1 FROM code_permission_rules r
                     WHERE r.worker_node_id=$1 AND r.project_id=$2 AND r.revoked_at IS NULL)
            OR EXISTS (SELECT 1 FROM code_session_context_cache c JOIN code_sessions s2 ON s2.id=c.code_session_id
                        WHERE c.worker_node_id=$1 AND s2.project_id=$2)
            OR EXISTS (SELECT 1 FROM code_turn_runs tr JOIN code_sessions s3 ON s3.id=tr.code_session_id
                        WHERE tr.worker_node_id=$1 AND s3.project_id=$2)
            OR EXISTS (SELECT 1 FROM code_event_artifacts a
                        JOIN code_session_events e ON e.code_session_id=a.code_session_id AND e.event_id=a.event_id
                        JOIN code_sessions s4 ON s4.id=e.code_session_id
                        WHERE a.worker_node_id=$1 AND s4.project_id=$2)
           ) AS occupied`, [snapshot.nodeId, row.project_id]);
      if (evidence?.occupied) {
        occupied = true;
        break;
      }
    }
    const current = capture();
    const currentForeign = current.filter((snapshot) => snapshot.nodeId !== row.worker_node_id);
    const unchanged = currentForeign.length === foreignSnapshots.length &&
      foreignSnapshots.every((snapshot) => {
        const match = currentForeign.find((candidate) => candidate.identity === snapshot.identity);
        return Boolean(match && sameOccupancyConnection(snapshot, match));
      });
    if (!unchanged) continue;
    // 连接尚未完成授权同步时不据此裁决占用，短暂换线后重取同一身份快照。
    if (foreignSnapshots.some((snapshot) => !snapshot.ready)) continue;
    if (occupied) throw contextExclusionError('WORKER_INSTALL_MISMATCH');
    return;
  }
  throw new AppError({
    statusCode: 409, code: 'WORKER_OFFLINE',
    message: 'Worker connection changed during occupancy check',
    userMessage: '主力电脑连接正在变化，请稍后重试',
  });
}

async function readCache(tx: DbTx, sessionId: string): Promise<CachedContext | undefined> {
  const [row] = await tx.query<CachedContext>(`SELECT scope_key, settings_key, worker_node_id, scan_generation::text,
    last_failure_code, snapshot, read_evidence FROM code_session_context_cache WHERE code_session_id=$1`, [sessionId]);
  return row;
}

function matchesScope(row: CachedContext | undefined, scope: ContextScope): row is CachedContext {
  return Boolean(row && row.scope_key === scope.scopeKey && row.settings_key === scope.settingsKey && row.worker_node_id === scope.nodeId);
}

function prefsOf(row: { context_prefs_revision?: string | number | null; context_session_exclusions?: unknown }): ContextPrefs {
  const selected = ContextExclusionIdsSchema.safeParse(row.context_session_exclusions ?? []);
  if (!selected.success) throw contextExclusionError('CONTEXT_EXCLUSION_INVALID');
  return { revision: String(row.context_prefs_revision ?? 0), sessionExcludedIds: selected.data };
}

export function readContextDelivery(value: unknown): ContextDeliveryDto | undefined {
  const result = ContextDeliverySchema.safeParse(value);
  return result.success ? result.data : undefined;
}

/** 校验持久化记录里的“未交外部助手”证明；旧记录缺证明或 reason 不一致一律视为无效。 */
export function storedBlockedContextProof(raw: unknown): ContextBlockedProof | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.state !== 'blocked' || !readContextDelivery(raw)) return null;
  const proof = ContextBlockedProofSchema.safeParse(record.notSubmittedToAssistant);
  if (!proof.success || proof.data.reason !== record.reason) return null;
  return proof.data;
}

export function contextExclusionIds(snapshot: ContextExclusionSnapshot | null | undefined): WorkflowItemId[] {
  return [...new Set([...(snapshot?.onceExcludedIds ?? []), ...(snapshot?.sessionExcludedIds ?? [])])];
}

export function blockedContextDelivery(clientMsgId: string, snapshot: ContextExclusionSnapshot | null,
  reason: NonNullable<ContextDeliveryDto['reason']> = 'CONTEXT_EXCLUSION_UNSUPPORTED'): ContextDeliveryDto | null {
  const ids = contextExclusionIds(snapshot);
  return ids.length ? { clientMsgId, state: 'blocked', effectiveExcludedIds: ids, includedIds: [], deliveredAt: null, reason } : null;
}

/** 新任务受理时的初始回执：有排除要求且当前可执行时显示待发送，无有效排除时为 null。 */
export function initialContextDelivery(clientMsgId: string, snapshot: ContextExclusionSnapshot | null,
  options: { supported: boolean; scopeChanged?: boolean }): ContextDeliveryDto | null {
  const ids = contextExclusionIds(snapshot);
  if (!ids.length) return null;
  if (options.scopeChanged) return blockedContextDelivery(clientMsgId, snapshot, 'CONTEXT_SCOPE_CHANGED');
  if (!options.supported) return blockedContextDelivery(clientMsgId, snapshot, 'CONTEXT_EXCLUSION_UNSUPPORTED');
  return {
    clientMsgId, state: 'pending', effectiveExcludedIds: ids, includedIds: [],
    deliveredAt: null, reason: null,
  };
}

/** 未确认送达的执行结果标记为 unknown，后续真实回执可补证为 delivered。 */
export function unknownContextDelivery(clientMsgId: string, snapshot: ContextExclusionSnapshot | null,
  existing?: ContextDeliveryDto): ContextDeliveryDto | null {
  const ids = contextExclusionIds(snapshot);
  if (!ids.length) return null;
  if (existing?.state === 'delivered' || existing?.state === 'blocked' || existing?.state === 'cancelled') return existing;
  return {
    clientMsgId, state: 'unknown', effectiveExcludedIds: ids,
    includedIds: existing?.includedIds ?? [], deliveredAt: null, reason: null,
  };
}

async function assertAvailableItems(tx: DbTx, scope: ContextScope, ids: WorkflowItemId[], skill: WorkflowSkillId): Promise<void> {
  const paths = ids.filter((id) => id in CONTEXT_PROJECT_HINTS);
  if (ids.some((id) => !paths.includes(id) && !applicableExclusionIds([id], scope.workflowMode, skill).length)) {
    throw contextExclusionError('CONTEXT_EXCLUSION_INVALID');
  }
  if (!paths.length) return;
  const row = await readCache(tx, scope.sessionId);
  const summary = ContextScanSummarySchema.safeParse(matchesScope(row, scope) && row.last_failure_code !== 'CONTEXT_DIR_FORBIDDEN' ? row.snapshot : null);
  if (scope.workflowMode !== 'nbot' || skill === 'none' || !summary.success ||
      paths.some((id) => !summary.data.addons.some((addon) => addon.id === id && addon.available))) {
    throw contextExclusionError('CONTEXT_EXCLUSION_INVALID');
  }
}

/** 只在新任务接收时冻结。数据库已有消息或队列由调用点按原始快照重放。 */
export async function freezeContextExclusions(tx: DbTx, slot: CodeDispatchSlot, secret: string,
  skill: WorkflowSkillId, request?: ContextExclusionReq): Promise<ContextExclusionSnapshot | null> {
  const prefs = prefsOf(slot);
  const sessionExcludedIds = applicableExclusionIds(prefs.sessionExcludedIds, slot.workflow_mode, skill);
  if (!request) {
    if (sessionExcludedIds.length) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
    return null;
  }
  const scope = await loadContextScope(tx, slot.id, secret);
  if (request.scopeKey !== scope.scopeKey) throw contextError('CONTEXT_SCOPE_CHANGED');
  if (request.prefsRevision !== prefs.revision) throw contextExclusionError('CONTEXT_PREFS_STALE');
  await assertAvailableItems(tx, scope, [...sessionExcludedIds, ...request.onceExcludedIds], skill);
  const onceExcludedIds = [...new Set(request.onceExcludedIds)];
  // 一次与会话两种有效排除都为空时等同旧客户端未携带排除，返回 null 走原 R8 行为。
  if (onceExcludedIds.length === 0 && sessionExcludedIds.length === 0) return null;
  return ContextExclusionSnapshotSchema.parse({ v: 1, scopeKey: scope.scopeKey,
    onceExcludedIds, sessionExcludedIds });
}

/** 系统自动生成的队列任务也冻结各自会话的选择，同一会话锁内调用。 */
export async function freezeGeneratedContextExclusions(tx: DbTx, slot: CodeDispatchSlot, secret: () => string,
  skill: WorkflowSkillId): Promise<ContextExclusionSnapshot | null> {
  const ids = applicableExclusionIds(prefsOf(slot).sessionExcludedIds, slot.workflow_mode, skill);
  if (ids.length === 0) return null;
  const scope = await loadContextScope(tx, slot.id, secret());
  return { v: 1, scopeKey: scope.scopeKey, onceExcludedIds: [], sessionExcludedIds: ids };
}

export interface FrozenDispatchExpectation {
  /** 最终实际发送的 code.run_turn 载荷，用于核对工作目录、代理与模式。 */
  payload: Record<string, unknown>;
  /** 仅在有有效排除时解析密钥；无排除任务不得因缺少密钥而阻断。 */
  secret: string | (() => string);
  stopEpoch?: string;
  /** 预占/领取时的设置指纹；最终发布事务重算后必须一致。 */
  settingsKey?: string;
}

/**
 * 唯一派发终检：调用方已持有会话锁，在最终发布事务内复核冻结范围与捕获的同一 socket。
 * 非法快照或旧协议连接一律阻断；范围/安装/目录/设置/停止代际变化抛出可重试会话错误。
 */
export async function assertFrozenContextDispatch(
  tx: DbTx,
  lockedSlot: CodeDispatchSlot,
  rawSnapshot: unknown,
  capturedConnection: CodeDispatchConnection,
  expectedPayload: FrozenDispatchExpectation
): Promise<ContextExclusionSnapshot | null> {
  if (rawSnapshot == null) return null;
  const parsed = ContextExclusionSnapshotSchema.safeParse(rawSnapshot);
  if (!parsed.success) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
  const snapshot = parsed.data;
  const ids = contextExclusionIds(snapshot);
  // 合法空快照等同旧客户端未携带排除，继续原行为。
  if (ids.length === 0) return null;
  if (capturedConnection.contextProtocol !== 1 ||
      !capturedConnection.receiptStoreId ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(capturedConnection.receiptStoreId)) {
    throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
  }
  const secret = typeof expectedPayload.secret === 'function' ? expectedPayload.secret() : expectedPayload.secret;
  const scope = await loadContextScope(tx, lockedSlot.id, secret)
    .catch(() => { throw contextError('CONTEXT_SCOPE_CHANGED'); });
  const payload = expectedPayload.payload;
  if (scope.scopeKey !== snapshot.scopeKey ||
      scope.nodeId !== lockedSlot.worker_node_id ||
      scope.nodeId !== capturedConnection.nodeId ||
      !capturedConnection.installId || scope.installId !== capturedConnection.installId ||
      (expectedPayload.stopEpoch !== undefined && codeStopEpoch(lockedSlot) !== expectedPayload.stopEpoch) ||
      (expectedPayload.settingsKey !== undefined && scope.settingsKey !== expectedPayload.settingsKey) ||
      (typeof payload.cwd === 'string' && payload.cwd !== scope.cwd) ||
      (typeof payload.agentId === 'string' && payload.agentId !== scope.agentId) ||
      (typeof payload.workflowMode === 'string' && payload.workflowMode !== scope.workflowMode)) {
    throw contextError('CONTEXT_SCOPE_CHANGED');
  }
  if (payload.contextExclusion !== undefined) {
    const payloadSnapshot = ContextExclusionSnapshotSchema.safeParse(payload.contextExclusion);
    if (!payloadSnapshot.success) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
    const sameIds = (left: WorkflowItemId[], right: WorkflowItemId[]) => {
      const a = [...new Set(left)].sort();
      const b = [...new Set(right)].sort();
      return a.length === b.length && a.every((value, index) => value === b[index]);
    };
    if (payloadSnapshot.data.scopeKey !== snapshot.scopeKey ||
        !sameIds(payloadSnapshot.data.onceExcludedIds, snapshot.onceExcludedIds) ||
        !sameIds(payloadSnapshot.data.sessionExcludedIds, snapshot.sessionExcludedIds)) {
      throw contextError('CONTEXT_SCOPE_CHANGED');
    }
  }
  return snapshot;
}

export interface ContextInjectionEvidenceInput {
  itemId: WorkflowItemId;
  at: string;
  purpose: 'injection';
}

/**
 * 将真实送达回执里的内置项读取证据并入当前范围缓存。
 * 仅更新同范围缓存；路径提示的拼装不算读取仓库文件，不进入这里。
 */
export async function recordContextInjectionEvidence(
  tx: DbTx,
  sessionId: string,
  scopeKey: string,
  readEvidence: ContextInjectionEvidenceInput[]
): Promise<void> {
  if (!readEvidence.length) return;
  const [row] = await tx.query<{ scope_key: string; snapshot: unknown; read_evidence: Record<string, unknown> | null }>(
    `SELECT scope_key, snapshot, read_evidence FROM code_session_context_cache WHERE code_session_id=$1 FOR UPDATE`, [sessionId]
  );
  if (!row || row.scope_key !== scopeKey) return;
  const previous = row.read_evidence && typeof row.read_evidence === 'object' && !Array.isArray(row.read_evidence)
    ? row.read_evidence : {};
  const evidenceMap: Record<string, ContextReadEvidence> = {};
  for (const [id, value] of Object.entries(previous)) {
    const parsed = ContextReadEvidenceSchema.safeParse(value);
    if (parsed.success) evidenceMap[id] = parsed.data;
  }
  const summary = ContextScanSummarySchema.safeParse(row.snapshot);
  const addons = summary.success
    ? summary.data.addons.map((addon) => {
        const incoming = readEvidence.filter((item) => item.itemId === addon.id)
          .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
        if (!incoming) return addon;
        const older = contextReadEvidenceOlder(evidenceMap[addon.id], addon.read);
        const latest = !older || Date.parse(incoming.at) >= Date.parse(older.lastReadAt)
          ? { lastReadAt: incoming.at, purpose: 'injection' as const } : older;
        return { ...addon, read: latest };
      })
    : [];
  for (const item of readEvidence) {
    const current = evidenceMap[item.itemId];
    if (!current || Date.parse(item.at) >= Date.parse(current.lastReadAt)) {
      evidenceMap[item.itemId] = { lastReadAt: item.at, purpose: 'injection' };
    }
  }
  const nextSnapshot = summary.success ? { ...summary.data, addons } : null;
  await tx.query(`UPDATE code_session_context_cache SET snapshot=COALESCE($2::jsonb, snapshot),
    read_evidence=$3::jsonb WHERE code_session_id=$1 AND scope_key=$4`,
  [sessionId, nextSnapshot ? JSON.stringify(nextSnapshot) : null, JSON.stringify(evidenceMap), scopeKey]);
}

function contextReadEvidenceOlder(a?: ContextReadEvidence, b?: ContextReadEvidence | null): ContextReadEvidence | null {
  if (a && b) return Date.parse(a.lastReadAt) >= Date.parse(b.lastReadAt) ? a : b;
  return a ?? b ?? null;
}

/** 证据仅按当前规则 ID 合并，丢弃旧范围以及不属于快照的自由字段。 */
function mergeReadEvidence(summary: ContextScanSummary, previous: CachedContext['read_evidence']) {
  const evidence: Record<string, ContextReadEvidence> = {};
  const merge = <T extends { id: string; read: ContextReadEvidence | null }>(entry: T): T => {
    const older = ContextReadEvidenceSchema.safeParse(previous?.[entry.id]);
    const read = older.success && (!entry.read || Date.parse(older.data.lastReadAt) > Date.parse(entry.read.lastReadAt))
      ? older.data : entry.read;
    if (read) evidence[entry.id] = read;
    return { ...entry, read };
  };
  return { snapshot: { ...summary, files: summary.files.map(merge), addons: summary.addons.map(merge) }, evidence };
}

export async function assertContextOwner(tx: DbTx, owner: AuthenticatedUser): Promise<void> {
  // 在读取和写入前复验，防止请求等待 Worker 时账号被停用。
  const [active] = await tx.query(`SELECT id FROM users WHERE id=$1 AND role='owner' AND status='active'
    AND token_version=$2 FOR SHARE`, [owner.id, owner.tokenVersion]);
  if (!active) throw authRevokedError();
}

export class CodeSessionContextService {
  private readonly inFlight = new Set<string>();

  constructor(private readonly db: DbContext, private readonly worker: WorkerHub) {}

  private connection(scope: ContextScope) {
    const perNode = typeof this.worker.captureCodeContextConnectionForNode === 'function';
    const connection = perNode
      ? this.worker.captureCodeContextConnectionForNode(scope.nodeId)
      : this.worker.captureCodeContextConnection();
    if (!connection) {
      // 目标节点无连接；若当前在线的是另一节点，仍按旧语义报安装不匹配，避免误当离线重试。
      const other = perNode ? this.worker.captureCodeDispatchConnection?.() : null;
      if (other && other.nodeId !== scope.nodeId) {
        return { workerState: 'offline', failure: 'WORKER_INSTALL_MISMATCH' } as const;
      }
      return { workerState: 'offline', failure: 'WORKER_OFFLINE' } as const;
    }
    if (connection.nodeId !== scope.nodeId || (connection.installId && connection.installId !== scope.installId)) {
      return { workerState: 'offline', failure: 'WORKER_INSTALL_MISMATCH' } as const;
    }
    if (!connection.installId) return { workerState: 'unsupported', failure: 'CONTEXT_UNSUPPORTED' } as const;
    if (perNode && !this.worker.supportsContextProtocolForNode(scope.nodeId)) {
      return { workerState: 'unsupported', failure: 'CONTEXT_UNSUPPORTED' } as const;
    }
    return { workerState: 'online', identity: connection.identity } as const;
  }

  private async dto(tx: DbTx, scope: ContextScope, source: 'cache' | 'fresh', failure?: ContextFailure): Promise<CodeSessionContext> {
    const row = await readCache(tx, scope.sessionId);
    const cached = matchesScope(row, scope) ? row : undefined;
    const lastFailure = ContextFailureSchema.safeParse(cached?.last_failure_code);
    const summary = ContextScanSummarySchema.safeParse(cached?.snapshot);
    const snapshot = summary.success && cached?.last_failure_code !== 'CONTEXT_DIR_FORBIDDEN' ? summary.data : null;
    const [preferences] = await tx.query<{ context_prefs_revision: string | null; context_session_exclusions: unknown }>(
      'SELECT context_prefs_revision::text, context_session_exclusions FROM code_sessions WHERE id=$1', [scope.sessionId]);
    const [delivery] = await tx.query<{ context_delivery: unknown }>(`SELECT context_delivery FROM (
      SELECT context_delivery, created_at FROM code_messages WHERE code_session_id=$1 AND context_delivery IS NOT NULL
        AND context_exclusion_snapshot->>'scopeKey'=$2
      UNION ALL SELECT context_delivery, created_at FROM code_send_queue WHERE code_session_id=$1 AND context_delivery IS NOT NULL
        AND context_exclusion_snapshot->>'scopeKey'=$2
    ) deliveries ORDER BY created_at DESC LIMIT 1`, [scope.sessionId, scope.scopeKey]);
    return { sessionId: scope.sessionId, scopeKey: scope.scopeKey, source: snapshot ? source : 'none',
      workerState: this.connection(scope).workerState, workdirKind: scope.workdirKind, snapshot, addons: snapshot?.addons ?? [],
      prefs: prefsOf(preferences ?? {}), failure: failure ?? (lastFailure.success ? lastFailure.data : null),
      latestDelivery: readContextDelivery(delivery?.context_delivery) ?? null };
  }

  /** 以同一个会话锁串行化偏好修改、排队确认与直接发送。 */
  public async setExclusions(sessionId: string, owner: AuthenticatedUser, input: unknown): Promise<ContextPrefs> {
    const parsed = ContextExclusionUpdateSchema.safeParse(input);
    if (!parsed.success) throw contextExclusionError('CONTEXT_EXCLUSION_INVALID');
    const { scopeKey, expectedRevision, sessionExcludedIds } = parsed.data;
    const prefs = await withCodeSessionDispatch(this.db, sessionId, () => this.db.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, sessionId);
      if (!slot) throw contextError('NOT_FOUND');
      if (slot.archived_at) throw contextError('CONFLICT');
      await assertContextOwner(tx, owner);
      await assertNoForeignProjectOccupancy(tx, this.worker, sessionId);
      const scope = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
      if (scope.scopeKey !== scopeKey) throw contextError('CONTEXT_SCOPE_CHANGED');
      const current = prefsOf(slot);
      if (current.revision !== expectedRevision) throw contextExclusionError('CONTEXT_PREFS_STALE');
      await assertAvailableItems(tx, scope, sessionExcludedIds, scope.workflowSkill);
      const ids = [...new Set(sessionExcludedIds)];
      const [updated] = await tx.query<{ revision: string }>(`UPDATE code_sessions SET context_session_exclusions=$2::jsonb,
        context_prefs_revision=COALESCE(context_prefs_revision,0)+1 WHERE id=$1 RETURNING context_prefs_revision::text AS revision`,
      [sessionId, JSON.stringify(ids)]);
      return { revision: updated.revision, sessionExcludedIds: ids };
    }));
    await assertContextOwner(this.db, owner);
    const current = await loadContextScope(this.db, sessionId, this.worker.getExpectedToken());
    if (current.scopeKey === scopeKey) this.worker.publishCodeContext(owner.id, { sessionId, scopeKey, change: 'prefs' });
    return prefs;
  }

  /** 主人查询单条任务的真实送达回执；不存在、无回执或不可见统一 404。 */
  public getDelivery(sessionId: string, owner: AuthenticatedUser, clientMsgId: string): Promise<ContextDeliveryDto> {
    return this.db.withTransaction(async (tx) => {
      await assertContextOwner(tx, owner);
      const [session] = await tx.query<{ id: string }>('SELECT id FROM code_sessions WHERE id=$1', [sessionId]);
      if (!session) throw new AppError({ statusCode: 404, code: 'NOT_FOUND',
        message: 'Context delivery not found', userMessage: '未找到该任务的送达记录' });
      const [message] = await tx.query<{ context_delivery: unknown }>(
        `SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2
           AND context_delivery IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`, [sessionId, clientMsgId]);
      const [queue] = message ? [] : await tx.query<{ context_delivery: unknown }>(
        `SELECT context_delivery FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2
           AND context_delivery IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`, [sessionId, clientMsgId]);
      const delivery = readContextDelivery(message?.context_delivery ?? queue?.context_delivery);
      if (!delivery) throw new AppError({ statusCode: 404, code: 'NOT_FOUND',
        message: 'Context delivery not found', userMessage: '未找到该任务的送达记录' });
      return delivery;
    });
  }

  /** GET 读取匹配范围的缓存，打开页面不会触发 Worker 或写入时间。 */
  public get(sessionId: string, owner: AuthenticatedUser): Promise<CodeSessionContext> {
    return this.db.withTransaction(async (tx) => {
      await assertContextOwner(tx, owner);
      const scope = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
      const result = await this.dto(tx, scope, 'cache');
      const current = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
      if (current.scopeKey !== scope.scopeKey || current.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
      return result;
    });
  }

  /** 刷新期间不持有数据库事务，回填前重新验证权限、目录、设置、安装和序列。 */
  public async scan(sessionId: string, owner: AuthenticatedUser): Promise<CodeSessionContext> {
    const gate = <T>(work: (tx: DbTx) => Promise<T>) => withCodeSessionDispatch(this.db, sessionId, () => this.db.withTransaction(work));
    let flightKey: string | undefined;
    try {
      const attempt = await gate(async (tx) => {
        if (!await lockCodeDispatchSlot(tx, sessionId)) throw contextError('NOT_FOUND');
        await assertContextOwner(tx, owner);
        const scope = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
        if (scope.archived) throw contextError('CONFLICT');
        const key = `${scope.scopeKey}:${scope.settingsKey}`;
        if (this.inFlight.has(key)) throw contextError('CONTEXT_SCAN_IN_PROGRESS');
        this.inFlight.add(key);
        flightKey = key;
        const connection = this.connection(scope);
        const [row] = await tx.query<{ scan_generation: string }>(`INSERT INTO code_session_context_cache AS cache
          (code_session_id, scope_key, settings_key, worker_node_id, last_attempt_at, scan_generation)
          VALUES ($1,$2,$3,$4,NOW(),1)
          ON CONFLICT (code_session_id) DO UPDATE SET scope_key=$2, settings_key=$3, worker_node_id=$4,
            last_attempt_at=NOW(), scan_generation=cache.scan_generation+1,
            snapshot=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.snapshot END,
            last_scanned_at=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.last_scanned_at END,
            last_failure_code=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.last_failure_code END,
            read_evidence=CASE WHEN cache.scope_key=$2 AND cache.settings_key=$3 AND cache.worker_node_id=$4 THEN cache.read_evidence ELSE '{}'::jsonb END
          RETURNING scan_generation::text`, [sessionId, scope.scopeKey, scope.settingsKey, scope.nodeId]);
        return { scope, connection, generation: row.scan_generation };
      });
      const { scope, connection, generation } = attempt;
      const result = connection.workerState === 'online' ? await this.requestScan(scope, generation, connection.identity)
        : { failure: connection.failure };
      if (result.failure === 'CONTEXT_SCOPE_CHANGED') throw contextError('CONTEXT_SCOPE_CHANGED');

      const data = await gate(async (tx) => {
        await assertContextOwner(tx, owner);
        const locked = await lockCodeDispatchSlot(tx, sessionId);
        if (!locked) throw contextError('NOT_FOUND');
        if (locked.archived_at) throw contextError('CONFLICT');
        const current = await loadContextScope(tx, sessionId, this.worker.getExpectedToken());
        const row = await readCache(tx, sessionId);
        if (!matchesScope(row, scope) || row.scan_generation !== generation || current.scopeKey !== scope.scopeKey ||
            current.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
        const live = this.connection(current);
        const usable = connection.workerState === 'online' && live.workerState === 'online' && live.identity === connection.identity;
        const summary = usable ? result.summary : undefined;
        const failure = summary ? undefined : (connection.workerState === 'online' && !usable ?
          (live.workerState === 'online' ? 'CONTEXT_SCOPE_CHANGED' : live.failure) : result.failure);
        const saved = summary ? mergeReadEvidence(summary, row.read_evidence) : null;
        const clear = failure === 'CONTEXT_DIR_FORBIDDEN';
        const updated = await tx.query(`UPDATE code_session_context_cache SET last_failure_code=$6,
          snapshot=CASE WHEN $7::jsonb IS NOT NULL THEN $7::jsonb WHEN $9::boolean THEN NULL ELSE snapshot END,
          last_scanned_at=CASE WHEN $8::timestamptz IS NOT NULL THEN $8::timestamptz WHEN $9::boolean THEN NULL ELSE last_scanned_at END,
          read_evidence=CASE WHEN $10::jsonb IS NOT NULL THEN $10::jsonb WHEN $9::boolean THEN '{}'::jsonb ELSE read_evidence END
          WHERE code_session_id=$1 AND scope_key=$2 AND settings_key=$3 AND worker_node_id=$4 AND scan_generation=$5 RETURNING code_session_id`,
        [sessionId, scope.scopeKey, scope.settingsKey, scope.nodeId, generation, failure ?? null,
          saved ? JSON.stringify(saved.snapshot) : null, summary?.lastScannedAt ?? null, clear, saved ? JSON.stringify(saved.evidence) : null]);
        if (!updated.length) throw contextError('CONTEXT_SCOPE_CHANGED');
        return this.dto(tx, current, summary ? 'fresh' : 'cache', failure);
      });
      await assertContextOwner(this.db, owner);
      const latest = await loadContextScope(this.db, sessionId, this.worker.getExpectedToken());
      if (latest.scopeKey !== scope.scopeKey || latest.settingsKey !== scope.settingsKey) throw contextError('CONTEXT_SCOPE_CHANGED');
      this.worker.publishCodeContext(owner.id, { sessionId, scopeKey: data.scopeKey, change: 'scanned' });
      if (data.failure === 'CONTEXT_DIR_FORBIDDEN') throw contextError('CONTEXT_DIR_FORBIDDEN');
      return data;
    } finally {
      if (flightKey) this.inFlight.delete(flightKey);
    }
  }

  private async requestScan(scope: ContextScope, generation: string, identity: object):
    Promise<{ summary?: ContextScanSummary; failure?: ContextFailure }> {
    const { sessionId, projectId, cwd, scopeKey, agentId, workflowMode, workflowSkill } = scope;
    const params = { v: 1, sessionId, projectId, cwd, scopeKey, agentId, workflowMode, workflowSkill, scanGeneration: generation } as const;
    try {
      // 只向会话所属原节点发扫描 RPC；CLI 保持旧四参形状，设备连接由 Hub 按节点与连接代路由。
      const response = this.worker.callWorkerRpcForNode
        ? await this.worker.callWorkerRpcForNode(
            scope.nodeId, 'code.context_scan', params, CONTEXT_SCAN_LIMITS.durationMs + 1_000, identity
          )
        : await this.worker.callWorkerRpc('code.context_scan', params, CONTEXT_SCAN_LIMITS.durationMs + 1_000, identity);
      const json = JSON.stringify(response);
      if (!json || Buffer.byteLength(json) > CONTEXT_SCAN_LIMITS.rpcBytes) return { failure: 'CONTEXT_UNSUPPORTED' };
      const parsed = ContextScanResponseSchema.safeParse(response);
      if (!parsed.success) return { failure: 'CONTEXT_UNSUPPORTED' };
      if (parsed.data.scopeKey !== scopeKey || parsed.data.scanGeneration !== generation) return { failure: 'CONTEXT_SCOPE_CHANGED' };
      if ('failure' in parsed.data) return { failure: parsed.data.failure };
      if (parsed.data.summary.files.some(({ read }) => read && read.purpose !== 'scan') ||
          parsed.data.summary.addons.some(({ read }) => read !== null)) return { failure: 'CONTEXT_UNSUPPORTED' };
      return { summary: parsed.data.summary };
    } catch (error) {
      return { failure: error instanceof AppError && error.statusCode === 504 ? 'CONTEXT_SCAN_TIMEOUT' :
        error instanceof AppError && error.code === 'WORKER_OFFLINE' ? 'WORKER_OFFLINE' : 'CONTEXT_UNSUPPORTED' };
    }
  }
}
