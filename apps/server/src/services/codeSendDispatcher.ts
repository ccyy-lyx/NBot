/**
 * Hub 侧 Code 发送队列自动派活（apps/server）
 * 职责：
 * 1) 原子领取队首并派发 code.run_turn，结束“只能靠前端 flush”的历史；
 * 2) 轮次终态 / Worker 上线 / 定时期对账，保证前端关闭、Hub 重启后仍能推进；
 * 3) sending 租约与重试上限，避免回执丢失导致永久卡住或无限重发。
 */
import type { CodeAttachmentMetaDto, ContextExclusionSnapshot } from '@nbot/shared';
import { ContextExclusionSnapshotSchema, redactSensitiveText } from '@nbot/shared';
import type { WorkflowSkillId } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import type { ClientHub } from '../ws/clientHub.js';
import {
  findActivePendingQuestion, hasActivePendingApproval, invalidatePendingAttentionSources, publishAttentionChange,
  reconcileStaleWaitingStateTx, recordRunAttention, sourceActivitySql, withAttentionWriteBatch,
} from './codeAttention.js';
import {
  captureCodeDispatchConnection, closeActiveCodeDispatch, codeDispatchBlocked, codeRunFrame, codeStopEpoch, codeStopPending,
  hasPendingChildFollowup, hasPendingCodeTerminal,
  hasPendingSubagentStop, lockCodeDispatchSlot, markCodeDispatchNotCalled, publishCodeDispatch, readCodeDispatchInput,
  recordCodeDispatchInvoked, sendCodeDispatchStop, sendToCapturedWorker, withCodeNodeAuthorization,
  withCodeSessionDispatch, writeCodeDispatchStop, EXPIRED_DISPATCH_RECEIPT,
  type CodeDispatchConnection, type CodeDispatchFrame, type CodeDispatchInput, type CodeDispatchSlot,
} from './codeDispatchState.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  loadHandoffSummary,
  loadCodeTurnSession,
  resolveEffectivePermission,
  resolveSessionWorkdir,
  sameCodeTurnSettings,
  type CodeMcpRuntimeConfig,
  type CodeTurnSessionRow,
} from './codeTurnContext.js';
import {
  assertFrozenContextDispatch, blockedContextDelivery, contextExclusionIds, initialContextDelivery, loadContextScope,
  readContextDelivery, storedBlockedContextProof, unknownContextDelivery,
} from './codeSessionContext.js';
import {
  OWNERSHIP_INVALID_CANCEL_REASON,
  OWNERSHIP_POSSIBLY_SENT_REASON,
  cancelPossiblySentQueueDispatchTx,
  cancelUnsentDirectInputTx,
  cancelUnsentQueueDispatchTx,
  lockTargetInstallBeforeSessionSlot,
  ownedInputHandoffState,
  readOwnershipFromInput,
  readOwnershipRow,
  readDeviceBindingByNode,
  sameOwnership,
  validateOwnedDispatchTx,
  type DispatchOwnership,
  type OwnershipRowState,
} from './workerDeviceDispatch.js';

export type DispatchOutcome =
  | 'dispatched'
  | 'empty'
  | 'busy'
  | 'offline'
  | 'blocked'
  | 'failed';

interface QueuedSendRow extends Record<string, unknown> {
  id: string;
  code_session_id: string;
  client_msg_id: string;
  content: string;
  workflow_skill: WorkflowSkillId;
  attachments: CodeAttachmentMetaDto[];
  position: number | string;
  attempts: number | string;
  /** R1：本次领取租约标识 */
  lease_token?: string | null;
  lease_version: number | string;
  lease_transport_state: string | null;
  lease_mode: 'run' | 'receipt' | null;
  run_id: string | null;
  last_receipt_probe_at: Date | string | null;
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

interface StaleSendingRow extends QueuedSendRow {
  run_id: string | null;
  last_attempt_at: Date | string | null;
  lease_version: number | string;
}

/** 直发超期后的结算回调只在后台有界执行，避免拖住全局租约扫描。 */
interface PendingDispatchInterrupt {
  key: string;
  sessionId: string;
  clientMsgId: string;
}

const DEFAULT_INTERRUPT_CONCURRENCY = 2;
const DEFAULT_INTERRUPT_QUEUE_LIMIT = 64;

interface DispatcherLogger {
  warn(obj: Record<string, unknown>, message?: string): void;
  error(obj: Record<string, unknown>, message?: string): void;
}

export interface CodeSendDispatcherDeps {
  db: DbContext;
  workerHub: {
    isOnline(): boolean;
    isQueueDispatchReady?(): boolean;
    getActiveNodeId(): string | null;
    getExpectedToken?(): string;
    captureCodeDispatchConnection?(): CodeDispatchConnection | null;
    /** S6：按目标节点解析连接（CLI 单槽或该节点桌面设备活连接） */
    captureCodeDispatchConnectionForNode?(nodeId: string): CodeDispatchConnection | null;
    getDispatchableNodeIds?(): string[];
    isRunDispatchReadyForNode?(nodeId: string): boolean;
    supportsContextProtocol?(): boolean;
    sendToWorker(type: string, payload: Record<string, unknown>): void;
    sendToCapturedWorker?(connection: CodeDispatchConnection, frame: CodeDispatchFrame): boolean;
  };
  clientHub: Partial<Pick<ClientHub, 'sendCodeAttentionChanged'>> & {
    broadcastToRole(role: 'owner', type: string, payload: unknown): void;
  };
  logger: DispatcherLogger;
  /** 本次 Worker 连接的上线对账完成后才允许自动领取。 */
  canDispatch?: () => boolean;
  retryWorkerReconcile?: () => void;
  /** sending 无回执的租约；默认 90 秒 */
  leaseMs?: number;
  /** 自动派发上限；默认 3 次 */
  maxAttempts?: number;
  /** 对账周期；默认 30 秒 */
  sweepIntervalMs?: number;
  /** B2-1：nbot-code MCP 注入；未配置时不注入 */
  mcp?: CodeMcpRuntimeConfig;
  /** R2：队列取消/耗尽后通知子任务编排器重新结算 */
  onQueueChanged?: (sessionId: string) => void;
  beforeSweep?: () => Promise<void>;
  onDispatchInterrupted?: (sessionId: string, clientMsgId: string) => Promise<void>;
  /** 直发超期结算后台任务并发上限；默认 2，确保不会无界并发 */
  interruptConcurrency?: number;
  /** 直发超期结算待办队列上限；默认 64，超出时保留数据库封口证据等待定时对账补偿 */
  interruptQueueLimit?: number;
  maintenance?: import('./backupRestoreMaintenance.js').BackupRestoreMaintenance;
}

export interface ReconcileResult {
  sent: number;
  retried: number;
  canceled: number;
  dispatched: number;
}

type DeliveryChange = { clientMsgId: string; scopeKey: string };

type ClaimResult =
  | { outcome: 'empty' | 'busy' | 'offline' | 'blocked'; deliveryChange?: DeliveryChange }
  | {
      outcome: 'ownership_canceled';
      queueId: string;
      clientMsgId: string;
      reason: string;
    }
  | {
      outcome: 'claimed';
      session: CodeTurnSessionRow;
      item: QueuedSendRow;
      stopEpoch: string;
      mode: 'run' | 'receipt';
      settingsKey?: string;
      deliveryChange?: DeliveryChange;
      originalReceiptStoreId: string | null;
      legacyReceiptInput: boolean;
      ownership: DispatchOwnership | null;
      connection: CodeDispatchConnection;
    };

const QUEUE_CANCEL_NOTICE = '排队任务派发超时，已取消，请重发';

/** 合并队列行与原消息行的原归属：损坏或两者不一致一律视为不可信，任一为空时沿用另一方。 */
function combineQueueInputOwnership(
  queueState: OwnershipRowState,
  inputState: OwnershipRowState
): { ok: true; ownership: DispatchOwnership | null } | { ok: false } {
  if (queueState.kind === 'malformed' || inputState.kind === 'malformed') return { ok: false };
  if (queueState.kind === 'owned' && inputState.kind === 'owned') {
    return sameOwnership(queueState.ownership, inputState.ownership)
      ? { ok: true, ownership: queueState.ownership }
      : { ok: false };
  }
  if (queueState.kind === 'owned') return { ok: true, ownership: queueState.ownership };
  if (inputState.kind === 'owned') return { ok: true, ownership: inputState.ownership };
  return { ok: true, ownership: null };
}

/** S-B05：即时派发失败与租约超时共用的重试上限 */
export const CODE_SEND_MAX_ATTEMPTS = 3;

/**
 * 单一派活入口。同一会话的 dispatchNext 串行执行，避免重复领取。
 */
export class CodeSendDispatcher {
  private readonly db: DbContext;
  private readonly workerHub: CodeSendDispatcherDeps['workerHub'];
  private readonly clientHub: CodeSendDispatcherDeps['clientHub'];
  private readonly logger: DispatcherLogger;
  private readonly canDispatch?: () => boolean;
  private readonly retryWorkerReconcile?: () => void;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly sweepIntervalMs: number;
  private readonly mcp?: CodeMcpRuntimeConfig;
  private readonly onQueueChanged?: (sessionId: string) => void;
  private readonly beforeSweep?: () => Promise<void>;
  private readonly onDispatchInterrupted?: CodeSendDispatcherDeps['onDispatchInterrupted'];
  private readonly interruptConcurrency: number;
  private readonly interruptQueueLimit: number;
  /** 直发超期结算的后台待办队列：登记即返回，FIFO 有界执行 */
  private readonly interruptQueue: PendingDispatchInterrupt[] = [];
  /** 去重键同时覆盖排队中与在途任务，避免同一超期消息重复登记 */
  private readonly interruptKeys = new Set<string>();
  private readonly interruptTasks = new Set<Promise<void>>();
  private interruptRunning = 0;
  private stopped = false;
  private readonly chains = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  private reconcilePromise: Promise<ReconcileResult> | null = null;
  private paused = false;
  private readonly maintenance?: CodeSendDispatcherDeps['maintenance'];

  constructor(deps: CodeSendDispatcherDeps) {
    this.maintenance = deps.maintenance;
    this.db = deps.db;
    this.workerHub = deps.workerHub;
    this.clientHub = deps.clientHub;
    this.logger = deps.logger;
    this.canDispatch = deps.canDispatch;
    this.retryWorkerReconcile = deps.retryWorkerReconcile;
    this.leaseMs = deps.leaseMs ?? 90_000;
    this.maxAttempts = deps.maxAttempts ?? CODE_SEND_MAX_ATTEMPTS;
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 30_000;
    this.mcp = deps.mcp;
    this.onQueueChanged = deps.onQueueChanged;
    this.beforeSweep = deps.beforeSweep;
    this.onDispatchInterrupted = deps.onDispatchInterrupted;
    this.interruptConcurrency = Math.max(1, Math.floor(deps.interruptConcurrency ?? DEFAULT_INTERRUPT_CONCURRENCY));
    this.interruptQueueLimit = Math.max(1, Math.floor(deps.interruptQueueLimit ?? DEFAULT_INTERRUPT_QUEUE_LIMIT));
  }

  /** 恢复预检通过后暂停队列派发与租约对账，等待在途串行链全部收尾。 */
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    await this.waitForIdle();
  }

  resumeAfterRestore(): void {
    this.paused = false;
  }

  private isPaused(): boolean {
    return this.paused || Boolean(this.maintenance?.isBlocked);
  }

  private async waitForIdle(): Promise<void> {
    for (;;) {
      const pending = [...this.chains.values(), ...this.interruptTasks];
      if (this.reconcilePromise) pending.push(this.reconcilePromise.then(() => undefined));
      if (!pending.length) {
        if (this.interruptRunning === 0 && this.interruptQueue.length === 0) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      await Promise.allSettled(pending);
    }
  }

  /**
   * 等待已登记的直发超期结算任务全部收尾（排队与在途）。
   * 任务内部已记录失败日志，不会向外抛出；供维护排空、关闭前验证与补偿测试使用。
   */
  async drainPendingSettlements(): Promise<void> {
    for (;;) {
      const pending = [...this.interruptTasks];
      if (!pending.length) {
        if (this.interruptRunning === 0 && this.interruptQueue.length === 0) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }
      await Promise.allSettled(pending);
    }
  }

  /** 尝试派发某会话队首；同一会话串行，重复调用安全 */
  async dispatchNext(sessionId: string): Promise<DispatchOutcome> {
    if (this.isPaused()) return 'offline';
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const current = previous.then(() => this.dispatchOnce(sessionId));
    const tracked = current.then(
      () => undefined,
      () => undefined
    );
    this.chains.set(sessionId, tracked);
    void tracked.then(() => {
      if (this.chains.get(sessionId) === tracked) {
        this.chains.delete(sessionId);
      }
    });
    try {
      return await current;
    } catch (err) {
      this.logger.warn(
        {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Hub 自动派活失败'
      );
      return 'failed';
    }
  }

  /** Hub 启动 / Worker 上线后补派所有空闲会话的队首 */
  async dispatchAllIdle(limit = 20): Promise<number> {
    if (this.isPaused()) return 0;
    let nodeIds: string[];
    if (this.workerHub.getDispatchableNodeIds) {
      nodeIds = this.workerHub.getDispatchableNodeIds();
      if (!nodeIds.length) return 0;
    } else {
      if (!this.isWorkerReady()) return 0;
      const active = this.workerHub.getActiveNodeId();
      nodeIds = active ? [active] : [];
      if (!nodeIds.length) return 0;
    }
    // E-M02：候选 SQL 内先排除真实活动待批/待答、恢复门禁、非当前安装的会话；
    // 仅由旧 pending 遗留的 waiting_approval 不再挡住后续可派发任务。
    const rows = await this.db.query<{ id: string }>(
      `SELECT s.id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.archived_at IS NULL
          AND p.worker_node_id = ANY($2::uuid[])
          AND COALESCE(s.dispatch_stop_epoch, 0) = COALESCE(s.dispatch_stop_ack_epoch, 0)
          AND s.status NOT IN ('waiting_subagent', 'interrupted_offline')
          AND NOT EXISTS (
            SELECT 1 FROM code_approvals a
             WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')}
          )
          AND NOT EXISTS (
            SELECT 1 FROM code_questions q
             WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')}
          )
          AND s.recovery_status NOT IN ('pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required')
          AND EXISTS (
            SELECT 1 FROM code_send_queue q
             WHERE q.code_session_id = s.id AND q.status = 'queued'
               AND (s.status <> 'running' OR q.client_msg_id = s.active_dispatch_client_msg_id)
          )
           AND NOT EXISTS (
             SELECT 1 FROM code_send_queue q
              WHERE q.code_session_id = s.id AND q.status = 'sending'
           )
        ORDER BY s.updated_at ASC
        LIMIT $1`,
      [
        Math.max(1, Math.min(100, Math.floor(limit))),
        nodeIds,
      ]
    );
    let dispatched = 0;
    for (const row of rows) {
      const outcome = await this.dispatchNext(row.id);
      if (outcome === 'dispatched') dispatched += 1;
    }
    return dispatched;
  }

  /** 租约与重启对账：超时 sending 判 sent / 重试 / 取消；空闲 queued 补派 */
  async reconcileSweep(nowMs = Date.now()): Promise<ReconcileResult> {
    const result: ReconcileResult = {
      sent: 0,
      retried: 0,
      canceled: 0,
      dispatched: 0,
    };
    if (this.reconciling || this.isPaused()) return result;
    if (this.workerHub.isOnline() && this.canDispatch?.() === false) {
      this.retryWorkerReconcile?.();
      const deviceNodes = (this.workerHub.getDispatchableNodeIds?.() ?? [])
        .filter((id) => id !== this.workerHub.getActiveNodeId());
      if (!deviceNodes.length) return result;
    }
    this.reconciling = true;
    const run = this.runReconcileSweep(nowMs).finally(() => {
      this.reconciling = false;
      this.reconcilePromise = null;
    });
    this.reconcilePromise = run;
    return run;
  }

  private async runReconcileSweep(nowMs: number): Promise<ReconcileResult> {
    const result: ReconcileResult = {
      sent: 0,
      retried: 0,
      canceled: 0,
      dispatched: 0,
    };
    try {
      await this.beforeSweep?.();
      const cutoff = new Date(nowMs - this.leaseMs);
      await this.reconcileDirectReservations(cutoff, new Date(nowMs - 2 * this.leaseMs));
      const rows = await this.db.query<StaleSendingRow>(
        `SELECT id, code_session_id, client_msg_id, content, workflow_skill,
                attachments, position, attempts, run_id, last_attempt_at, lease_token,
                lease_version, lease_transport_state, lease_mode, last_receipt_probe_at,
                context_exclusion_snapshot, context_delivery,
                origin_data_epoch::text AS origin_data_epoch, origin_owner_id::text AS origin_owner_id,
                origin_sid::text AS origin_sid, origin_permission_generation,
                target_project_id::text AS target_project_id, target_node_id::text AS target_node_id,
                target_channel, target_install_id::text AS target_install_id, target_revision,
                target_desktop_sid::text AS target_desktop_sid, target_login_generation::text AS target_login_generation
           FROM code_send_queue
          WHERE status = 'sending'
            AND last_attempt_at IS NOT NULL
            AND last_attempt_at < $1
          ORDER BY last_attempt_at ASC, id ASC
          LIMIT 50`,
        [cutoff]
      );
      const retrySessions = new Set<string>();
      for (const row of rows) {
        const outcome = await this.reconcileSendingItem(row, cutoff);
        if (outcome?.status === 'sent') {
          result.sent += 1;
          this.broadcast({ ...row, run_id: outcome.runId }, 'sent', null);
        } else if (outcome?.status === 'canceled') {
          result.canceled += 1;
          this.notifyCanceled(row, outcome.reason);
        } else if (outcome?.status === 'queued') {
          result.retried += 1;
          retrySessions.add(row.code_session_id);
          this.broadcast(row, 'queued', null);
        }
      }
      for (const sessionId of retrySessions) {
        const outcome = await this.dispatchNext(sessionId);
        if (outcome === 'dispatched') result.dispatched += 1;
      }
      result.dispatched += await this.dispatchAllIdle();
      return result;
    } finally {
      // 由外层 reconcileSweep 统一清理 reconciling 标记
    }
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    void this.reconcileSweep().catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Hub 队列启动对账失败'
      );
    });
    this.timer = setInterval(() => {
      void this.reconcileSweep().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Hub 队列定时对账失败'
        );
      });
    }, this.sweepIntervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * 停止定时对账。关闭时安全中止尚未开始的直发超期结算并记录数量；
   * 已开始的任务自行收尾且错误照常记日志，数据库中的超期封口证据保留给下次启动对账补偿。
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopped = true;
    if (this.interruptQueue.length > 0) {
      const dropped = this.interruptQueue.splice(0, this.interruptQueue.length);
      for (const item of dropped) this.interruptKeys.delete(item.key);
      this.logger.warn(
        { dropped: dropped.length },
        '关闭时中止未开始的直发超期结算，保留数据库证据等待下次启动对账'
      );
    }
  }

  /**
   * 直发预占超期后的结算回调只登记有界、去重的后台任务并立即返回，
   * 绝不阻塞全局租约扫描去等待父会话锁或慢 Git 准备；失败时数据库超期封口证据仍在，
   * 由子任务编排的定时对账补偿重试。
   */
  private enqueueDispatchInterrupted(sessionId: string, clientMsgId: string): void {
    if (!this.onDispatchInterrupted || this.stopped) return;
    const key = `${sessionId}\u0000${clientMsgId}`;
    if (this.interruptKeys.has(key)) return;
    if (this.interruptQueue.length >= this.interruptQueueLimit) {
      this.logger.warn(
        { sessionId },
        '直发超期结算队列已满，保留数据库证据等待定时对账补偿'
      );
      return;
    }
    this.interruptKeys.add(key);
    this.interruptQueue.push({ key, sessionId, clientMsgId });
    this.pumpInterruptQueue();
  }

  private pumpInterruptQueue(): void {
    while (!this.stopped && this.interruptRunning < this.interruptConcurrency && this.interruptQueue.length > 0) {
      const item = this.interruptQueue.shift()!;
      this.interruptRunning += 1;
      const task = Promise.resolve().then(async () => {
        try {
          await this.onDispatchInterrupted?.(item.sessionId, item.clientMsgId);
        } catch (error) {
          this.logger.warn(
            {
              sessionId: item.sessionId,
              errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            },
            '直发超期结算失败，保留数据库证据等待定时对账补偿'
          );
        } finally {
          this.interruptRunning -= 1;
          this.interruptKeys.delete(item.key);
          this.pumpInterruptQueue();
        }
      });
      this.interruptTasks.add(task);
      void task.finally(() => {
        this.interruptTasks.delete(task);
      });
    }
  }

  private isWorkerReady(): boolean {
    return !this.isPaused() && this.workerHub.isOnline() && (this.workerHub.isQueueDispatchReady?.() ?? true) && Boolean(this.workerHub.getActiveNodeId()) &&
      (this.canDispatch?.() ?? true);
  }

  /** 读取会话所属项目节点；会话不存在时返回 null。 */
  private async sessionNodeId(sessionId: string): Promise<string | null> {
    const [row] = await this.db.query<{ node_id: string | null }>(
      `SELECT p.worker_node_id::text AS node_id
         FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1::uuid`,
      [sessionId]
    );
    return row?.node_id ?? null;
  }

  /** 按目标节点捕获当前可派发连接：优先节点级解析，旧测试夹具回退全局单槽。 */
  private captureConnectionForNode(nodeId: string): CodeDispatchConnection | null {
    if (this.workerHub.captureCodeDispatchConnectionForNode) {
      return this.workerHub.captureCodeDispatchConnectionForNode(nodeId);
    }
    const legacy = captureCodeDispatchConnection(this.workerHub);
    return legacy && legacy.nodeId === nodeId ? legacy : null;
  }

  /** 节点级派发就绪：CLI 保持原全局资格门，桌面按该节点登记就绪连接判断。 */
  private nodeDispatchReady(nodeId: string, connection: CodeDispatchConnection): boolean {
    if (this.isPaused()) return false;
    if (this.workerHub.captureCodeDispatchConnectionForNode) {
      const resolved = this.workerHub.captureCodeDispatchConnectionForNode(nodeId);
      if (!resolved || resolved.identity !== connection.identity) return false;
      if (resolved.channel === 'cli') {
        return this.workerHub.getActiveNodeId() === nodeId && this.isWorkerReady() &&
          (this.workerHub.isRunDispatchReadyForNode?.(nodeId) ?? true);
      }
      return this.workerHub.isRunDispatchReadyForNode
        ? this.workerHub.isRunDispatchReadyForNode(nodeId)
        : true;
    }
    return this.isWorkerReady() && this.workerHub.getActiveNodeId() === nodeId;
  }

  /**
   * 派发门顺序：桌面目标节点先节点授权门 G 再会话门 S；
   * CLI 原通道保持既有仅 S 门行为（不阻塞既有入站/授权同步路径）。
   */
  private async withNodeAndSessionGates<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const nodeId = await this.sessionNodeId(sessionId);
    if (!nodeId) return withCodeSessionDispatch(this.db, sessionId, work);
    const binding = await readDeviceBindingByNode(this.db, nodeId);
    if (!binding) return withCodeSessionDispatch(this.db, sessionId, work);
    return withCodeNodeAuthorization(this.db, nodeId, () => withCodeSessionDispatch(this.db, sessionId, work));
  }

  private async dispatchOnce(sessionId: string): Promise<DispatchOutcome> {
    if (this.isPaused()) return 'offline';
    const sessionNodeId = await this.sessionNodeId(sessionId);
    if (!sessionNodeId) return 'empty';
    const previewConnection = this.captureConnectionForNode(sessionNodeId);
    if (!previewConnection || !this.nodeDispatchReady(sessionNodeId, previewConnection)) return 'offline';
    const claimed = await this.withNodeAndSessionGates(sessionId, () =>
      this.db.withTransaction((tx) => this.claimHead(tx, sessionId, sessionNodeId)));
    if (claimed.outcome === 'ownership_canceled') {
      this.broadcast({
        id: claimed.queueId, code_session_id: sessionId, client_msg_id: claimed.clientMsgId,
      }, 'canceled', claimed.reason);
      this.onQueueChanged?.(sessionId);
      return this.dispatchOnce(sessionId);
    }
    if (claimed.outcome !== 'claimed') {
      if (claimed.deliveryChange) this.broadcastDeliveryChange(sessionId, claimed.deliveryChange);
      return claimed.outcome;
    }
    if (claimed.deliveryChange) this.broadcastDeliveryChange(sessionId, claimed.deliveryChange);

    const { item, session, stopEpoch, mode, settingsKey, originalReceiptStoreId, legacyReceiptInput, ownership } = claimed;
    const contextExclusion = ContextExclusionSnapshotSchema.safeParse(item.context_exclusion_snapshot);
    let published = false;
    try {
      // 收据查询同样走只读准备阶段，保持历史对账在载荷准备窗口中的一致行为；绝不因此发运行帧。
      const payload = await buildCodeRunTurnPayload(this.db, session, {
        content: item.content, workflowSkill: item.workflow_skill, attachments: item.attachments ?? [],
        clientMsgId: item.client_msg_id, leaseToken: item.lease_token,
        contextExclusion: contextExclusion.success ? contextExclusion.data : null,
        handoffSummary: await loadHandoffSummary(this.db, sessionId),
        mcpServers: buildCodeMcpServers(this.mcp, sessionId, item.client_msg_id),
      });
      // 预先验证可编码性。发帧阶段只携带这些值和已知的字符串身份。
      JSON.stringify(payload);
      const outcome = await this.withNodeAndSessionGates(sessionId, async () => {
        const connection = this.captureConnectionForNode(sessionNodeId);
        if (!connection || connection.nodeId !== sessionNodeId || !this.nodeDispatchReady(sessionNodeId, connection)) return 'offline';
        const result = await this.db.withTransaction(async (tx) => {
          const target = await lockTargetInstallBeforeSessionSlot(tx, sessionId);
          const slot = await lockCodeDispatchSlot(tx, sessionId);
          const current = await this.lockLease(tx, item);
          if (!slot || !current) return 'empty';
          const input = await readCodeDispatchInput(tx, sessionId, item.client_msg_id);
          if (!input) return 'blocked';
          const delivered = await this.findDelivery(tx, current, input, slot);
          if (delivered) return { delivered };
          if (codeStopEpoch(slot) !== stopEpoch || connection.nodeId !== slot.worker_node_id ||
              await this.blocked(tx, slot) || this.classifyClaimMode(input, current, slot, true) !== mode) return 'blocked';
          // S6：最终发布事务内核验原归属、目标安装/登录代与当前连接，失效绝不发帧。
          const inputOwnership = readOwnershipFromInput(input);
          let ownershipValid = true;
          if (ownership === null) {
            ownershipValid = inputOwnership.kind === 'none' && target.binding === null;
          } else if (inputOwnership.kind !== 'owned' || !sameOwnership(inputOwnership.ownership, ownership)) {
            ownershipValid = false;
          } else {
            const check = await validateOwnedDispatchTx(tx, {
              sessionId, ownership, binding: target.binding, connection, requireConnection: true,
            });
            ownershipValid = check.ok;
          }
          if (!ownershipValid) {
            const reason = ownedInputHandoffState(input, current) === 'not_handed_off' &&
              await cancelUnsentQueueDispatchTx(tx, { queueId: item.id, sessionId, clientMsgId: item.client_msg_id })
              ? OWNERSHIP_INVALID_CANCEL_REASON : OWNERSHIP_POSSIBLY_SENT_REASON;
            if (reason === OWNERSHIP_POSSIBLY_SENT_REASON) {
              await cancelPossiblySentQueueDispatchTx(tx, {
                queueId: item.id, sessionId, clientMsgId: item.client_msg_id, reason,
              });
            }
            await this.writeCancelNotice(tx, current, reason);
            return { ownershipCanceled: reason };
          }
          const authoritativeSnapshot = input.context_exclusion_snapshot ?? current.context_exclusion_snapshot;
          const parsedAuthoritative = authoritativeSnapshot == null
            ? null : ContextExclusionSnapshotSchema.safeParse(authoritativeSnapshot);
          const markBlocked = async (reason: 'CONTEXT_EXCLUSION_UNSUPPORTED' | 'CONTEXT_SCOPE_CHANGED') => {
            if (!parsedAuthoritative?.success || contextExclusionIds(parsedAuthoritative.data).length === 0) return;
            const blocked = blockedContextDelivery(item.client_msg_id, parsedAuthoritative.data, reason);
            if (!blocked) return;
            const serialized = JSON.stringify(blocked);
            await tx.query(`UPDATE code_send_queue SET context_delivery=$2::jsonb, updated_at=NOW()
              WHERE id=$1 AND (context_delivery IS NULL OR context_delivery->>'state' NOT IN ('delivered','cancelled'))
                AND context_delivery->'notSubmittedToAssistant' IS NULL`,
            [item.id, serialized]);
            await tx.query(`UPDATE code_messages SET context_delivery=$3::jsonb
              WHERE code_session_id=$1 AND client_msg_id=$2
                AND (context_delivery IS NULL OR context_delivery->>'state' NOT IN ('delivered','cancelled'))
                AND context_delivery->'notSubmittedToAssistant' IS NULL`,
            [sessionId, item.client_msg_id, serialized]);
          };
          if (mode === 'run') {
            if ((input.context_exclusion_snapshot == null) !== (current.context_exclusion_snapshot == null)) {
              await markBlocked('CONTEXT_SCOPE_CHANGED');
              return 'blocked';
            }
            const latest = await loadCodeTurnSession(tx, sessionId);
            if (!latest || !sameCodeTurnSettings(session, latest) ||
                payload.cwd !== await resolveSessionWorkdir(tx, sessionId) ||
                payload.permissionMode !== await resolveEffectivePermission(tx, sessionId)) {
              await markBlocked('CONTEXT_SCOPE_CHANGED');
              return 'blocked';
            }
            // 最终发布事务内重取权威输入与最新范围，失配则保留阻断队列绝不发帧。
            try {
              await assertFrozenContextDispatch(tx, slot, authoritativeSnapshot, connection, {
                payload, secret: () => this.workerHub.getExpectedToken?.() ?? '', stopEpoch, settingsKey,
              });
            } catch (error) {
              const reason = (error as { code?: string } | null)?.code === 'CONTEXT_EXCLUSION_UNSUPPORTED'
                ? 'CONTEXT_EXCLUSION_UNSUPPORTED' : 'CONTEXT_SCOPE_CHANGED';
              await markBlocked(reason);
              return 'blocked';
            }
            const frozenSnapshot = ContextExclusionSnapshotSchema.safeParse(authoritativeSnapshot);
            if (frozenSnapshot.success && contextExclusionIds(frozenSnapshot.data).length &&
                connection.contextProtocol !== 1) {
              await markBlocked('CONTEXT_EXCLUSION_UNSUPPORTED');
              return 'blocked';
            }
          }

          let seq = input.dispatch_seq === null ? null : String(input.dispatch_seq);
          const firstCall = mode === 'run' && (seq === null || input.dispatch_transport_state === 'not_called');
          if (mode === 'run' && firstCall) {
            seq = await publishCodeDispatch(tx, sessionId, item.client_msg_id, stopEpoch, connection.receiptStoreId);
            await tx.query('UPDATE code_sessions SET active_workflow_skill = $2 WHERE id = $1', [sessionId, item.workflow_skill]);
          }
          await tx.query(
            `UPDATE code_send_queue SET lease_transport_state = 'call_pending', updated_at = NOW() WHERE id = $1`, [item.id]
          );
          return { seq, firstCall };
        });
        if (result && typeof result === 'object' && 'ownershipCanceled' in result) {
          const reason = typeof result.ownershipCanceled === 'string'
            ? result.ownershipCanceled : OWNERSHIP_INVALID_CANCEL_REASON;
          this.broadcast(item, 'canceled', reason);
          this.onQueueChanged?.(sessionId);
          return 'ownership_canceled';
        }
        if (typeof result === 'string' || 'delivered' in result) return result;
        published = true;
        // 发帧前通过捕获时的同一 socket 做同步终检；运行门失败只返还尚未调用的租约。
        if (mode === 'run' && result.seq !== null) {
          const sent = this.nodeDispatchReady(sessionNodeId, connection) && sendToCapturedWorker(this.workerHub, connection, {
            type: 'code.run_turn', payload: codeRunFrame(payload, connection, result.seq, stopEpoch),
          });
          if (!sent) {
            await this.refundLocked(item, 'Worker 连接已变化，等待补派', result.firstCall ? result.seq : null, stopEpoch);
            return 'refunded';
          }
        } else if (mode === 'receipt') {
          const connectionStore = connection.receiptStoreId?.toLowerCase() ?? null;
          const originalStore = originalReceiptStoreId?.toLowerCase() ?? null;
          // 只向绑定原节点且收据存储匹配的连接查询；旧协议无记录存储时仅同节点兼容查询。
          const storeMatches = originalStore
            ? Boolean(connectionStore && connectionStore === originalStore)
            : legacyReceiptInput;
          if (storeMatches && connection.receiptStoreId) {
            const sent = sendToCapturedWorker(this.workerHub, connection, {
              type: 'code.queue_receipt_probe',
              payload: {
                sessionId, clientMsgId: item.client_msg_id, leaseToken: item.lease_token,
                receiptStoreId: connection.receiptStoreId, ...(result.seq ? { dispatchSeq: result.seq } : {}),
              },
            });
            if (!sent) {
              await this.refundLocked(item, 'Worker 连接已变化，等待补派', null, stopEpoch);
              return 'refunded';
            }
          } else {
            // 原安装离线/收据存储不匹配：保持未知等待，绝不向新存储查询或重发运行帧。
            await this.refundLocked(item, '等待原收据存储连接', null, stopEpoch);
            return 'refunded';
          }
        } else {
          await this.refundLocked(item, 'Worker 连接已变化，等待补派', null, stopEpoch);
          return 'refunded';
        }
        await this.db.withTransaction(async (tx) => {
          await lockTargetInstallBeforeSessionSlot(tx, sessionId);
          await lockCodeDispatchSlot(tx, sessionId);
          if (!await this.lockLease(tx, item)) return;
          await tx.query("UPDATE code_send_queue SET lease_transport_state = 'invoked' WHERE id = $1", [item.id]);
          if (result.firstCall && result.seq) await recordCodeDispatchInvoked(tx, sessionId, item.client_msg_id, result.seq, stopEpoch);
        }).catch((error: unknown) => this.logger.warn({ sessionId, err: error }, '队列发帧已调用，等待送达确认'));
        return 'dispatched';
      });
      if (outcome === 'ownership_canceled') return this.dispatchOnce(sessionId);
      if (typeof outcome === 'object') {
        this.broadcast({ ...item, run_id: outcome.delivered }, 'sent', null);
        return this.dispatchOnce(sessionId);
      }
      if (outcome === 'dispatched') this.broadcast(item, 'sending', null);
      if (outcome === 'offline' || outcome === 'blocked') await this.refund(item, '发送资格已变化，等待补派');
      if (outcome === 'refunded') {
        this.broadcast(item, 'queued', 'Worker 连接已变化，等待补派');
        return 'offline';
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? redactSensitiveText(error.message).slice(0, 1000) : '派发失败';
      // 已提交的发布无法凭异常否认，只有仍处于 reserved 的同一租约可返还额度。
      if (!published) await this.refund(item, message);
      this.logger.warn({ sessionId, errorDetail: message }, '队列派发结果待对账');
      return 'failed';
    }
  }

  private broadcastDeliveryChange(sessionId: string, change: DeliveryChange): void {
    this.clientHub.broadcastToRole('owner', 'code.context.changed', {
      sessionId, scopeKey: change.scopeKey, change: 'delivery', clientMsgId: change.clientMsgId,
    });
  }

  private inSession<T>(sessionId: string, work: (tx: DbTx) => Promise<T>): Promise<T> {
    return withCodeSessionDispatch(this.db, sessionId, () => this.db.withTransaction(work));
  }

  private async blocked(tx: DbTx, slot: CodeDispatchSlot): Promise<boolean> {
    // 领取与最终发布共用统一活动谓词：旧 pending/已决历史不拦，真正活动待批/待答仍拦。
    await reconcileStaleWaitingStateTx(tx, slot);
    if (codeDispatchBlocked(slot) || await hasPendingCodeTerminal(tx, slot.id) || await hasPendingSubagentStop(tx, slot.id) ||
        await hasPendingChildFollowup(tx, slot.id) || await hasActivePendingApproval(tx, slot.id)) return true;
    return Boolean(await findActivePendingQuestion(tx, slot.id));
  }

  /**
   * 行锁下先区分三态：从未调用（run）、可能已调用（receipt 只查原收据）、
   * 或明确未交助手证明（由调用方提前闭锁）。水位/停止版本变化绝不重发。
   */
  private classifyClaimMode(
    input: CodeDispatchInput | undefined, item: QueuedSendRow, slot: CodeDispatchSlot, alreadyClaimed = false
  ): 'run' | 'receipt' | 'busy' {
    const priorAttempts = Number(item.attempts) -
      (alreadyClaimed && (item.lease_mode === 'run' || item.lease_mode === 'receipt') ? 1 : 0);
    const canAttempt = priorAttempts < this.maxAttempts;
    const state = input?.dispatch_transport_state ?? null;
    const seq = input?.dispatch_seq ?? null;
    const waiting = slot.status === 'running' || slot.active_run_id !== null || slot.active_dispatch_seq !== null ||
      slot.active_dispatch_client_msg_id !== null;
    if (input?.dispatch_close_reason) return 'receipt';
    if (seq !== null && input) {
      if (state === 'not_called') {
        const sameWatermark = input.dispatch_stop_epoch != null &&
          String(slot.dispatch_seq) === String(seq) && codeStopEpoch(slot) === String(input.dispatch_stop_epoch);
        const noRun = !input.dispatch_run_id && !item.run_id && !slot.active_run_id;
        return !waiting && noRun && sameWatermark && canAttempt ? 'run' : 'receipt';
      }
      // call_pending / invoked / acknowledged 或状态缺失：可能已调用传输，只能查原收据。
      return 'receipt';
    }
    if (state !== null && state !== 'unstarted' && state !== 'reserved') return 'receipt';
    if (state === null && (priorAttempts > 0 || item.run_id)) return 'receipt';
    if ((state === 'unstarted' || state === 'reserved') && (item.run_id || input?.dispatch_run_id)) return 'receipt';
    if (waiting) return 'busy';
    return canAttempt ? 'run' : 'receipt';
  }

  /** 可能已调用的旧代际保留/置 unknown；绝不按新目录或设置改写成 blocked。 */
  private async markReceiptUnknown(
    tx: DbTx, sessionId: string, head: QueuedSendRow, input: CodeDispatchInput | undefined,
    snapshot: ContextExclusionSnapshot | null, messageRaw: unknown
  ): Promise<DeliveryChange | undefined> {
    const ids = contextExclusionIds(snapshot);
    if (!ids.length) return undefined;
    let changed = false;
    const queueExisting = readContextDelivery(head.context_delivery);
    const queueProof = storedBlockedContextProof(head.context_delivery);
    if (queueExisting?.state !== 'delivered' && queueExisting?.state !== 'cancelled' && !queueProof) {
      const base = queueExisting && ['pending', 'unknown'].includes(queueExisting.state) ? queueExisting : undefined;
      const unknown = unknownContextDelivery(head.client_msg_id, snapshot, base);
      if (unknown) {
        const [updated] = await tx.query<{ id: string }>(
          `UPDATE code_send_queue SET context_delivery=$2::jsonb
            WHERE id=$1 AND context_delivery IS DISTINCT FROM $2::jsonb
              AND (context_delivery IS NULL OR context_delivery->>'state' IN ('pending','blocked','unknown'))
              AND context_delivery->'notSubmittedToAssistant' IS NULL RETURNING id`,
          [head.id, JSON.stringify(unknown)]
        );
        changed = Boolean(updated) || changed;
      }
    }
    if (input) {
      const messageExisting = readContextDelivery(messageRaw);
      const messageProof = storedBlockedContextProof(messageRaw);
      if (messageExisting?.state !== 'delivered' && messageExisting?.state !== 'cancelled' && !messageProof) {
        const base = messageExisting && ['pending', 'unknown'].includes(messageExisting.state) ? messageExisting : undefined;
        const unknown = unknownContextDelivery(head.client_msg_id, snapshot, base);
        if (unknown) {
          const [updated] = await tx.query<{ id: string }>(
            `UPDATE code_messages SET context_delivery=$3::jsonb
              WHERE code_session_id=$1 AND client_msg_id=$2 AND context_delivery IS DISTINCT FROM $3::jsonb
                AND (context_delivery IS NULL OR context_delivery->>'state' IN ('pending','blocked','unknown'))
                AND context_delivery->'notSubmittedToAssistant' IS NULL RETURNING id`,
            [sessionId, head.client_msg_id, JSON.stringify(unknown)]
          );
          changed = Boolean(updated) || changed;
        }
      }
    }
    return changed && snapshot ? { clientMsgId: head.client_msg_id, scopeKey: snapshot.scopeKey } : undefined;
  }

  private async claimHead(tx: DbTx, sessionId: string, sessionNodeId?: string): Promise<ClaimResult> {
    // 安装锁先于会话行锁；S6 设备目标与 CLI 原通道共用同一领取路径。
    const target = await lockTargetInstallBeforeSessionSlot(tx, sessionId);
    const slot = await lockCodeDispatchSlot(tx, sessionId);
    if (!slot) return { outcome: 'empty' };
    const connection = this.captureConnectionForNode(slot.worker_node_id);
    if (!connection || slot.worker_node_id !== connection.nodeId ||
        (sessionNodeId && slot.worker_node_id !== sessionNodeId)) return { outcome: 'offline' };
    if (!this.nodeDispatchReady(slot.worker_node_id, connection)) return { outcome: 'offline' };
    if (await this.blocked(tx, slot)) return { outcome: 'blocked' };
    const [head] = await tx.query<QueuedSendRow>(
      `SELECT * FROM code_send_queue WHERE code_session_id = $1 AND status = 'queued'
          AND NOT EXISTS (SELECT 1 FROM code_send_queue WHERE code_session_id = $1 AND status = 'sending')
        ORDER BY position, created_at, id LIMIT 1 FOR UPDATE`, [sessionId]
    );
    if (!head) return { outcome: 'empty' };
    const input = await readCodeDispatchInput(tx, sessionId, head.client_msg_id);
    const ownershipShape = combineQueueInputOwnership(
      readOwnershipRow(head as unknown as Record<string, unknown>),
      readOwnershipFromInput(input)
    );
    let effectiveOwnership: DispatchOwnership | null = null;
    let ownershipValid = ownershipShape.ok;
    if (ownershipShape.ok) {
      effectiveOwnership = ownershipShape.ownership;
      if (effectiveOwnership === null) {
        ownershipValid = target.binding === null;
      } else {
        const check = await validateOwnedDispatchTx(tx, {
          sessionId, ownership: effectiveOwnership, binding: target.binding, connection, requireConnection: true,
        });
        ownershipValid = check.ok;
      }
    }
    if (!ownershipValid) {
      const reason = ownedInputHandoffState(input, head) === 'not_handed_off' &&
        await cancelUnsentQueueDispatchTx(tx, { queueId: head.id, sessionId, clientMsgId: head.client_msg_id })
        ? OWNERSHIP_INVALID_CANCEL_REASON : OWNERSHIP_POSSIBLY_SENT_REASON;
      if (reason === OWNERSHIP_POSSIBLY_SENT_REASON) {
        await cancelPossiblySentQueueDispatchTx(tx, {
          queueId: head.id, sessionId, clientMsgId: head.client_msg_id, reason,
        });
      }
      await this.writeCancelNotice(tx, head, reason);
      return { outcome: 'ownership_canceled', queueId: head.id, clientMsgId: head.client_msg_id, reason };
    }
    const snapshot = input?.context_exclusion_snapshot ?? head.context_exclusion_snapshot;
    const parsedSnapshot = snapshot == null ? null : ContextExclusionSnapshotSchema.safeParse(snapshot);
    if (parsedSnapshot && !parsedSnapshot.success) {
      // 非法存量快照保持阻断，绝不交给外部执行。
      return { outcome: 'blocked' };
    }
    const frozenSnapshot = parsedSnapshot?.success ? parsedSnapshot.data : null;
    const excludedIds = contextExclusionIds(frozenSnapshot);
    // C：带 schema 校验“未交外部助手”证明的阻断项保持闭锁，不读新范围也不重写证明。
    const queueDelivery = readContextDelivery(head.context_delivery);
    const messageDeliveryExisting = readContextDelivery(input?.context_delivery);
    if (queueDelivery?.state === 'cancelled' || messageDeliveryExisting?.state === 'cancelled') return { outcome: 'blocked' };
    if (storedBlockedContextProof(head.context_delivery) || storedBlockedContextProof(input?.context_delivery)) {
      return { outcome: 'blocked' };
    }
    // 三态分类必须先于读取新 scope 与写 delivery，避免把可能已调用的旧代际改写成 blocked。
    let mode: 'run' | 'receipt' | 'busy' = this.classifyClaimMode(input, head, slot);
    let busyAfterExcludedCheck = false;
    const freshUncalled = input?.dispatch_seq == null && !input?.dispatch_close_reason &&
      (!input || input.dispatch_transport_state == null || ['unstarted', 'reserved'].includes(input.dispatch_transport_state));
    if (mode === 'busy') {
      // 新且未调用的带排除任务先按 A 态核对能力/范围，再让位给当前会话占用。
      if (excludedIds.length > 0 && freshUncalled) {
        mode = 'run';
        busyAfterExcludedCheck = true;
      } else {
        return { outcome: 'busy' };
      }
    }
    let settingsKey: string | undefined;
    let deliveryChange: DeliveryChange | undefined;
    if (mode === 'receipt') {
      deliveryChange = await this.markReceiptUnknown(tx, sessionId, head, input, frozenSnapshot, input?.context_delivery);
    } else if (excludedIds.length > 0) {
      // 带排除要求的任务只在同归属且支持送达协议的新 Worker 上执行；否则保留在队首，不计重试。
      const secret = this.workerHub.getExpectedToken?.();
      let scopeChanged = false;
      if (secret) {
        try {
          const scope = await loadContextScope(tx, sessionId, secret);
          scopeChanged = scope.scopeKey !== frozenSnapshot!.scopeKey ||
            scope.nodeId !== connection.nodeId ||
            !connection.installId || scope.installId !== connection.installId;
          settingsKey = scope.settingsKey;
        } catch {
          scopeChanged = true;
        }
      }
      const supported = connection.contextProtocol === 1 && Boolean(connection.receiptStoreId);
      const delivery = scopeChanged
        ? blockedContextDelivery(head.client_msg_id, frozenSnapshot, 'CONTEXT_SCOPE_CHANGED')
        : supported
          ? initialContextDelivery(head.client_msg_id, frozenSnapshot, { supported: true, scopeChanged: false })
          : blockedContextDelivery(head.client_msg_id, frozenSnapshot, 'CONTEXT_EXCLUSION_UNSUPPORTED');
      let changed = false;
      if (delivery) {
        const serialized = JSON.stringify(delivery);
        const [updated] = await tx.query<{ id: string }>(`UPDATE code_send_queue SET context_delivery=$2::jsonb
          WHERE id=$1 AND context_delivery IS DISTINCT FROM $2::jsonb
            AND (context_delivery IS NULL OR context_delivery->>'state' NOT IN ('delivered','cancelled'))
            AND context_delivery->'notSubmittedToAssistant' IS NULL RETURNING id`, [head.id, serialized]);
        const [messageUpdated] = await tx.query<{ id: string }>(`UPDATE code_messages SET context_delivery=$3::jsonb
          WHERE code_session_id=$1 AND client_msg_id=$2 AND context_delivery IS DISTINCT FROM $3::jsonb
            AND (context_delivery IS NULL OR context_delivery->>'state' IN ('pending','blocked','unknown'))
            AND context_delivery->'notSubmittedToAssistant' IS NULL
          RETURNING id`, [sessionId, head.client_msg_id, serialized]);
        changed = Boolean(updated) || Boolean(messageUpdated);
      }
      if (!supported || scopeChanged) {
        return { outcome: 'blocked', ...(changed ? { deliveryChange: {
          clientMsgId: head.client_msg_id, scopeKey: frozenSnapshot!.scopeKey,
        } } : {}) };
      }
      if (changed) deliveryChange = { clientMsgId: head.client_msg_id, scopeKey: frozenSnapshot!.scopeKey };
    }
    if (busyAfterExcludedCheck) return { outcome: 'busy' };
    const session = await loadCodeTurnSession(tx, sessionId);
    if (!session) return { outcome: 'empty' };
    const stopEpoch = codeStopEpoch(slot);
    const messageDelivery = mode === 'run'
      ? initialContextDelivery(head.client_msg_id, frozenSnapshot, { supported: true, scopeChanged: false })
      : unknownContextDelivery(head.client_msg_id, frozenSnapshot);
    const ownershipValues = effectiveOwnership
      ? [
          effectiveOwnership.originDataEpoch, effectiveOwnership.originOwnerId, effectiveOwnership.originSid,
          effectiveOwnership.originPermissionGeneration, effectiveOwnership.targetProjectId,
          effectiveOwnership.targetNodeId, effectiveOwnership.targetChannel, effectiveOwnership.targetInstallId,
          effectiveOwnership.targetRevision, effectiveOwnership.targetDesktopSid, effectiveOwnership.targetLoginGeneration,
        ]
      : [null, null, null, null, null, null, null, null, null, null, null];
    await tx.query(
      `INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments,
                                 client_msg_id, dispatch_transport_state, dispatch_changed_at, context_exclusion_snapshot, context_delivery,
                                 origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id,
                                 target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid,
                                 target_login_generation)
       VALUES ($1, 'owner', $2, $3, $4, $5::jsonb, $6, $7, NOW(), $8::jsonb, $9::jsonb,
               $10::uuid, $11::uuid, $12::uuid, $13::text, $14::uuid, $15::uuid, $16::text, $17::uuid, $18::integer, $19::uuid, $20::bigint)
       ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO UPDATE
         SET origin_data_epoch = COALESCE(code_messages.origin_data_epoch, EXCLUDED.origin_data_epoch),
             origin_owner_id = COALESCE(code_messages.origin_owner_id, EXCLUDED.origin_owner_id),
             origin_sid = COALESCE(code_messages.origin_sid, EXCLUDED.origin_sid),
             origin_permission_generation = COALESCE(code_messages.origin_permission_generation, EXCLUDED.origin_permission_generation),
             target_project_id = COALESCE(code_messages.target_project_id, EXCLUDED.target_project_id),
             target_node_id = COALESCE(code_messages.target_node_id, EXCLUDED.target_node_id),
             target_channel = COALESCE(code_messages.target_channel, EXCLUDED.target_channel),
             target_install_id = COALESCE(code_messages.target_install_id, EXCLUDED.target_install_id),
             target_revision = COALESCE(code_messages.target_revision, EXCLUDED.target_revision),
             target_desktop_sid = COALESCE(code_messages.target_desktop_sid, EXCLUDED.target_desktop_sid),
             target_login_generation = COALESCE(code_messages.target_login_generation, EXCLUDED.target_login_generation),
             context_exclusion_snapshot = COALESCE(code_messages.context_exclusion_snapshot, EXCLUDED.context_exclusion_snapshot),
             context_delivery = CASE
               WHEN code_messages.context_delivery IS NULL THEN EXCLUDED.context_delivery
               WHEN code_messages.context_delivery->>'state' IN ('delivered','cancelled')
                 OR code_messages.context_delivery->'notSubmittedToAssistant' IS NOT NULL THEN code_messages.context_delivery
               WHEN code_messages.context_delivery->>'state' IN ('pending','blocked','unknown')
                 THEN COALESCE(EXCLUDED.context_delivery, code_messages.context_delivery)
               ELSE code_messages.context_delivery END`,
      [sessionId, head.workflow_skill, session.workflow_mode ?? 'nbot', head.content,
        JSON.stringify(head.attachments ?? []), head.client_msg_id, mode === 'run' ? 'unstarted' : null,
        snapshot == null ? null : JSON.stringify(snapshot),
        messageDelivery ? JSON.stringify(messageDelivery) : null, ...ownershipValues]
    );
    const [item] = await tx.query<QueuedSendRow>(
      `UPDATE code_send_queue SET status = 'sending', attempts = attempts + 1,
            lease_token = gen_random_uuid()::text, lease_version = lease_version + 1, lease_mode = $2::varchar,
            lease_transport_state = 'reserved', last_error = NULL, last_attempt_at = NOW(),
            last_receipt_probe_at = CASE WHEN $2::varchar = 'receipt' THEN COALESCE(last_receipt_probe_at, NOW()) ELSE last_receipt_probe_at END,
            updated_at = NOW() WHERE id = $1 RETURNING *`, [head.id, mode]
    );
    return { outcome: 'claimed', session, item: { ...item, context_exclusion_snapshot: snapshot }, stopEpoch, mode, settingsKey,
      ...(deliveryChange ? { deliveryChange } : {}),
      originalReceiptStoreId: input?.dispatch_receipt_store_id?.toLowerCase() ?? null,
      legacyReceiptInput: !input || input.dispatch_transport_state == null,
      ownership: effectiveOwnership, connection };
  }

  private async lockLease(tx: DbTx, item: QueuedSendRow): Promise<QueuedSendRow | undefined> {
    const [current] = await tx.query<QueuedSendRow>(
      `SELECT * FROM code_send_queue WHERE id = $1 AND status = 'sending'
        AND lease_token IS NOT DISTINCT FROM $2::text AND lease_version = $3 FOR UPDATE`,
      [item.id, item.lease_token ?? null, item.lease_version]
    );
    return current;
  }

  private async refund(item: QueuedSendRow, reason: string): Promise<void> {
    const changed = await this.withNodeAndSessionGates(item.code_session_id, () => this.refundLocked(item, reason));
    if (changed) this.broadcast(item, 'queued', reason);
  }

  private async refundLocked(item: QueuedSendRow, reason: string, seq?: string | null, stopEpoch?: string): Promise<boolean> {
    return this.db.withTransaction(async (tx) => {
      await lockTargetInstallBeforeSessionSlot(tx, item.code_session_id);
      await lockCodeDispatchSlot(tx, item.code_session_id);
      const current = await this.lockLease(tx, item);
      if (!current || (current.lease_transport_state !== 'reserved' &&
          !(stopEpoch !== undefined && current.lease_transport_state === 'call_pending'))) return false;
      await tx.query(
        `UPDATE code_send_queue SET status = 'queued', last_error = $2, lease_token = NULL,
                attempts = GREATEST(0, attempts - CASE WHEN lease_mode IN ('run','receipt') THEN 1 ELSE 0 END),
                last_receipt_probe_at = CASE WHEN lease_mode = 'receipt' THEN NULL ELSE last_receipt_probe_at END,
                lease_transport_state = NULL, lease_mode = NULL, updated_at = NOW() WHERE id = $1`, [item.id, reason]
      );
      if (seq && stopEpoch !== undefined) await markCodeDispatchNotCalled(tx, item.code_session_id, item.client_msg_id, seq, stopEpoch, true);
      return true;
    });
  }

  /** 送达凭据依据精确输入或已绑定的历史快照，绝不据此发放活动归属。 */
  private async findDelivery(tx: DbTx, item: QueuedSendRow, input: CodeDispatchInput | undefined, slot: CodeDispatchSlot) {
    const activeRun = slot.active_dispatch_client_msg_id === item.client_msg_id ? slot.active_run_id : null;
    const recorded = input?.dispatch_run_id ?? item.run_id ?? activeRun;
    if ((item.run_id && item.run_id !== recorded) || (activeRun && activeRun !== recorded)) return null;
    if (!recorded && input?.dispatch_transport_state != null) return null;
    // 0044 已保存消息键，但队列可能尚未收到 run_id。只认同安装唯一关联，绝不按时间挑一轮。
    const snapshots = await tx.query<{ run_id: string; client_msg_id: string | null; worker_node_id: string; dispatch_seq: string | null }>(
      `SELECT run_id, client_msg_id, worker_node_id, dispatch_seq::text FROM code_turn_runs
        WHERE code_session_id = $1 AND ${recorded ? 'run_id' : 'client_msg_id'} = $2 LIMIT 2`,
      [item.code_session_id, recorded ?? item.client_msg_id]
    );
    const [snapshot] = snapshots;
    if (snapshots.length !== 1 || snapshot.worker_node_id !== slot.worker_node_id ||
        (snapshot.client_msg_id !== item.client_msg_id && !(snapshot.client_msg_id == null && input?.dispatch_run_id === recorded)) ||
        (snapshot.dispatch_seq != null && input?.dispatch_seq != null && snapshot.dispatch_seq !== String(input.dispatch_seq))) return null;
    const knownRunId = snapshot.run_id;
    const [sent] = await tx.query<{ id: string }>(
      `UPDATE code_send_queue SET status = 'sent', worker_ack_at = COALESCE(worker_ack_at, NOW()), run_id = $2,
          lease_token = NULL, lease_transport_state = NULL, lease_mode = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'sending' RETURNING id`, [item.id, knownRunId]
    );
    if (!sent) return null;
    if (item.client_msg_id.startsWith('subagent-wake:')) await tx.query(
      `UPDATE code_sessions SET wake_delivered_at = COALESCE(wake_delivered_at, NOW())
        WHERE id = $1 AND wake_client_msg_id = $2`, [item.code_session_id, item.client_msg_id]
    );
    return knownRunId;
  }

  private async reconcileSendingItem(item: StaleSendingRow, cutoff: Date) {
    return this.withNodeAndSessionGates(item.code_session_id, async () => {
      const batched = await this.db.withTransaction((tx) => withAttentionWriteBatch(tx, async () => {
        const target = await lockTargetInstallBeforeSessionSlot(tx, item.code_session_id);
        const slot = await lockCodeDispatchSlot(tx, item.code_session_id);
        const current = await this.lockLease(tx, item);
        if (!slot || !current) return null;
        const [expired] = await tx.query('SELECT id FROM code_send_queue WHERE id = $1 AND last_attempt_at < $2', [item.id, cutoff]);
        if (!expired) return null;
        const input = await readCodeDispatchInput(tx, item.code_session_id, item.client_msg_id);
        const runId = await this.findDelivery(tx, item, input, slot);
        if (runId) return { status: 'sent' as const, runId };
        const connection = this.captureConnectionForNode(slot.worker_node_id);
        const ownershipShape = combineQueueInputOwnership(
          readOwnershipRow(current as unknown as Record<string, unknown>),
          readOwnershipFromInput(input)
        );
        let ownershipValid = ownershipShape.ok;
        if (ownershipShape.ok) {
          if (ownershipShape.ownership === null) {
            ownershipValid = target.binding === null;
          } else {
            const check = await validateOwnedDispatchTx(tx, {
              sessionId: item.code_session_id,
              ownership: ownershipShape.ownership,
              binding: target.binding,
              connection,
              requireConnection: false,
            });
            ownershipValid = check.ok;
          }
        }
        if (!ownershipValid) {
          const notHanded = ownedInputHandoffState(input, current) === 'not_handed_off';
          const reason = notHanded && await cancelUnsentQueueDispatchTx(tx, {
            queueId: item.id, sessionId: item.code_session_id, clientMsgId: item.client_msg_id,
          }) ? OWNERSHIP_INVALID_CANCEL_REASON : OWNERSHIP_POSSIBLY_SENT_REASON;
          if (reason === OWNERSHIP_POSSIBLY_SENT_REASON) {
            const quarantined = await cancelPossiblySentQueueDispatchTx(tx, {
              queueId: item.id, sessionId: item.code_session_id, clientMsgId: item.client_msg_id, reason,
            });
            if (!quarantined) return null;
          }
          await this.writeCancelNotice(tx, current, reason);
          return { status: 'canceled' as const, reason, stop: null, deliveryChange: null };
        }
        const uncalled = current.lease_transport_state === 'reserved';
        const legacy = current.lease_transport_state === null;
        if ((!uncalled && current.lease_mode === 'receipt') || legacy ||
            (!uncalled && Number(current.attempts) >= this.maxAttempts && !input?.dispatch_close_reason)) {
          const reason = legacy || current.lease_mode === 'receipt'
            ? '排队任务执行结果未知，已停止自动重发' : QUEUE_CANCEL_NOTICE;
          // 活动原轮耗尽时，先保存停止版本，后续任务等待 Worker 确认。
          const stop = slot.active_dispatch_client_msg_id === item.client_msg_id
            ? await writeCodeDispatchStop(tx, item.code_session_id, true) : null;
          await tx.query(
            `UPDATE code_send_queue SET status = 'canceled', error = $2, lease_token = NULL,
                    lease_transport_state = NULL, lease_mode = NULL, updated_at = NOW() WHERE id = $1`, [item.id, reason]
          );
          let deliveryChange: { scopeKey: string } | null = null;
          const snapshot = ContextExclusionSnapshotSchema.safeParse(
            current.context_exclusion_snapshot ?? item.context_exclusion_snapshot
          );
          if (snapshot.success && contextExclusionIds(snapshot.data).length) {
            const existing = readContextDelivery(current.context_delivery);
            const unknown = unknownContextDelivery(item.client_msg_id, snapshot.data, existing);
            if (unknown && (!existing || existing.state === 'pending')) {
              await tx.query(`UPDATE code_send_queue SET context_delivery=$2::jsonb WHERE id=$1`, [item.id, JSON.stringify(unknown)]);
              await tx.query(`UPDATE code_messages SET context_delivery=$3::jsonb
                WHERE code_session_id=$1 AND client_msg_id=$2`, [item.code_session_id, item.client_msg_id, JSON.stringify(unknown)]);
              deliveryChange = { scopeKey: snapshot.data.scopeKey };
            }
          }
          await this.writeCancelNotice(tx, item, reason);
          return { status: 'canceled' as const, reason, stop, deliveryChange };
        }
        await tx.query(
          `UPDATE code_send_queue SET status = 'queued', lease_token = NULL,
                  attempts = GREATEST(0, attempts - CASE WHEN $2 AND lease_mode IN ('run','receipt') THEN 1 ELSE 0 END),
                  last_receipt_probe_at = CASE WHEN $2 AND lease_mode = 'receipt' THEN NULL ELSE last_receipt_probe_at END,
                  lease_transport_state = NULL, lease_mode = NULL, last_error = 'Worker 未确认，等待对账', updated_at = NOW()
            WHERE id = $1`, [item.id, uncalled]
        );
        return { status: 'queued' as const };
      }));
      const inner = batched.result;
      const result = inner && inner.status === 'canceled' && inner.stop
        ? { ...inner, stop: { ...inner.stop, attention: batched.change ?? inner.stop.attention } }
        : inner;
      if (result?.status === 'canceled' && result.stop) sendCodeDispatchStop(this.workerHub, result.stop);
      if (result?.status === 'canceled' && result.deliveryChange) {
        this.clientHub.broadcastToRole('owner', 'code.context.changed', {
          sessionId: item.code_session_id, scopeKey: result.deliveryChange.scopeKey,
          change: 'delivery', clientMsgId: item.client_msg_id,
        });
      }
      return result;
    });
  }

  private async reconcileDirectReservations(cutoff: Date, expiredBefore: Date): Promise<void> {
    const pending = await this.db.query<{ code_session_id: string; client_msg_id: string }>(
      `SELECT m.code_session_id, m.client_msg_id FROM code_messages m
        WHERE m.dispatch_close_reason IS NULL AND m.dispatch_changed_at < $1
          AND m.dispatch_transport_state IN ('reserved', 'call_pending', 'invoked', 'not_called')
          AND NOT EXISTS (SELECT 1 FROM code_send_queue q WHERE q.code_session_id = m.code_session_id AND q.client_msg_id = m.client_msg_id)
        ORDER BY m.dispatch_changed_at, m.id LIMIT 50`, [cutoff]
    );
    for (const item of pending) {
      const sessionId = item.code_session_id;
      await this.withNodeAndSessionGates(sessionId, async () => {
        const query = await this.db.withTransaction(async (tx) => {
          const target = await lockTargetInstallBeforeSessionSlot(tx, sessionId);
          const slot = await lockCodeDispatchSlot(tx, sessionId);
          const input = await readCodeDispatchInput(tx, sessionId, item.client_msg_id);
          if (!slot || !input || codeStopPending(slot) || input.dispatch_close_reason || !input.dispatch_changed_at ||
              new Date(input.dispatch_changed_at) >= cutoff) return null;
          const connection = this.captureConnectionForNode(slot.worker_node_id);
          const ownership = readOwnershipFromInput(input);
          let ownershipValid = ownership.kind !== 'malformed';
          if (ownership.kind === 'owned') {
            const check = await validateOwnedDispatchTx(tx, {
              sessionId, ownership: ownership.ownership, binding: target.binding, connection, requireConnection: false,
            });
            ownershipValid = check.ok;
          } else if (ownership.kind === 'none') {
            ownershipValid = target.binding === null;
          }
          if (!ownershipValid) {
            // 原归属失效：从未交接过（仍 reserved 且无序号）才条件取消一次；可能已发保持原样等待补证。
            if (input.dispatch_transport_state === 'reserved' && input.dispatch_seq === null &&
                ownedInputHandoffState(input) === 'not_handed_off') {
              await cancelUnsentDirectInputTx(tx, { sessionId, clientMsgId: item.client_msg_id });
            }
            return null;
          }
          if (input.dispatch_transport_state === 'reserved' && input.dispatch_seq === null) {
            await tx.query(`UPDATE code_messages SET dispatch_transport_state = 'unstarted', dispatch_reservation_id = NULL,
              dispatch_changed_at = NOW() WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, item.client_msg_id]);
            return null;
          }
          if (input.dispatch_transport_state === 'not_called' || slot.active_dispatch_client_msg_id !== item.client_msg_id ||
              !input.dispatch_seq || (input.dispatch_transport_state !== 'call_pending' && input.dispatch_transport_state !== 'invoked')) return null;
          if (new Date(input.dispatch_changed_at) < expiredBefore) {
            await closeActiveCodeDispatch(tx, sessionId, 'interrupted');
            await tx.query(`UPDATE code_sessions SET status = 'interrupted_offline',
                legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()), recovery_batch = recovery_batch + 1,
                recovery_status = 'pending', updated_at = NOW() WHERE id = $1`, [sessionId]);
            // 封口和过期证据一起提交。Hub 重启后仍可按精确输入结算子任务。
            await tx.query(`UPDATE code_messages SET dispatch_transport_state=$3
              WHERE code_session_id=$1 AND client_msg_id=$2 AND dispatch_close_reason='interrupted'`,
            [sessionId, item.client_msg_id, EXPIRED_DISPATCH_RECEIPT]);
            await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content)
              VALUES ($1, 'system', '主力电脑未确认收到直发任务，执行结果未知。请检查本地改动后恢复会话。')`, [sessionId]);
            let deliveryChange: { scopeKey: string } | null = null;
            const snapshot = ContextExclusionSnapshotSchema.safeParse(input.context_exclusion_snapshot);
            if (snapshot.success && contextExclusionIds(snapshot.data).length) {
              const [messageRow] = await tx.query<{ context_delivery: unknown }>(
                `SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2`,
                [sessionId, item.client_msg_id]
              );
              const existing = readContextDelivery(messageRow?.context_delivery);
              const unknown = unknownContextDelivery(item.client_msg_id, snapshot.data, existing);
              if (unknown && (!existing || existing.state === 'pending')) {
                await tx.query(`UPDATE code_messages SET context_delivery=$3::jsonb
                  WHERE code_session_id=$1 AND client_msg_id=$2`,
                [sessionId, item.client_msg_id, JSON.stringify(unknown)]);
                deliveryChange = { scopeKey: snapshot.data.scopeKey };
              }
            }
            const batched = await withAttentionWriteBatch(tx, async () => {
              await invalidatePendingAttentionSources(tx, sessionId, 'offline');
              await recordRunAttention(tx, sessionId, 'disconnected', {
                dispatchSeq: input.dispatch_seq, runId: slot.active_run_id,
              });
            });
            return { interrupted: true, attention: batched.change, deliveryChange } as const;
          }
          if (connection?.receiptStoreId && connection.nodeId === slot.worker_node_id &&
              connection.receiptStoreId === input.dispatch_receipt_store_id) {
            return { seq: String(input.dispatch_seq), connection };
          }
          return null;
        });
        if (query && 'seq' in query && query.connection) {
          try {
            sendToCapturedWorker(this.workerHub, query.connection, {
              type: 'code.queue_receipt_probe',
              payload: {
                sessionId, clientMsgId: item.client_msg_id, receiptStoreId: query.connection.receiptStoreId,
                dispatchSeq: query.seq,
              },
            });
          } catch (error) {
            this.logger.warn({ sessionId, err: error }, '直发回执查询待续');
          }
        }
        return query && 'interrupted' in query ? query : null;
      }).then(async (interrupted) => {
        if (!interrupted) return;
        publishAttentionChange(this.clientHub, interrupted.attention);
        if (interrupted.deliveryChange) {
          this.clientHub.broadcastToRole('owner', 'code.context.changed', {
            sessionId, scopeKey: interrupted.deliveryChange.scopeKey,
            change: 'delivery', clientMsgId: item.client_msg_id,
          });
        }
        this.clientHub.broadcastToRole('owner', 'code.session.status', { sessionId, status: 'interrupted_offline' });
        // 只登记后台结算并立即返回，避免等待父会话锁/慢 Git 准备拖住全局租约扫描。
        this.enqueueDispatchInterrupted(sessionId, item.client_msg_id);
      });
    }
  }

  private async writeCancelNotice(tx: DbTx, item: QueuedSendRow, reason: string): Promise<void> {
    await tx.query(
      `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
       VALUES ($1, 'system', $2, $3) ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
      [item.code_session_id, `${reason}（${item.id.slice(0, 8)}）`, `queue-canceled:${item.id}`]
    );
  }

  private notifyCanceled(item: QueuedSendRow, reason: string): void {
    this.broadcast(item, 'canceled', reason);
    this.onQueueChanged?.(item.code_session_id);
  }

  private broadcast(
    item: Pick<QueuedSendRow, 'id' | 'code_session_id' | 'client_msg_id'> & {
      run_id?: string | null;
    },
    status: 'queued' | 'sending' | 'sent' | 'canceled',
    error: string | null
  ): void {
    this.clientHub.broadcastToRole('owner', 'code.queue.updated', {
      sessionId: item.code_session_id,
      itemId: item.id,
      clientMsgId: item.client_msg_id,
      status,
      runId: item.run_id ?? null,
      error,
    });
  }
}
