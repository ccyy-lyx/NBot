/**
 * Hub 侧 Code 发送队列自动派活（apps/server）
 * 职责：
 * 1) 原子领取队首并派发 code.run_turn，结束“只能靠前端 flush”的历史；
 * 2) 轮次终态 / Worker 上线 / 定时期对账，保证前端关闭、Hub 重启后仍能推进；
 * 3) sending 租约与重试上限，避免回执丢失导致永久卡住或无限重发。
 */
import type { CodeAttachmentMetaDto } from '@nbot/shared';
import { redactSensitiveText } from '@nbot/shared';
import type { WorkflowSkillId } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import {
  bindQueuedRun,
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  loadHandoffSummary,
  recordCodeDispatch,
  resetIdleAfterQueueDispatch,
  type CodeMcpRuntimeConfig,
  type CodeTurnSessionRow,
} from './codeTurnContext.js';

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
}

interface StaleSendingRow extends QueuedSendRow {
  run_id: string | null;
  last_attempt_at: Date | string | null;
  lease_version: number | string;
}

interface DeliverySnapshot extends Record<string, unknown> {
  run_id: string;
  status: 'running' | 'done' | 'error' | 'superseded';
}

interface DispatcherLogger {
  warn(obj: Record<string, unknown>, message?: string): void;
  error(obj: Record<string, unknown>, message?: string): void;
}

export interface CodeSendDispatcherDeps {
  db: DbContext;
  workerHub: {
    isOnline(): boolean;
    getActiveNodeId(): string | null;
    sendToWorker(type: string, payload: Record<string, unknown>): void;
  };
  clientHub: {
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
}

export interface ReconcileResult {
  sent: number;
  retried: number;
  canceled: number;
  dispatched: number;
}

type ClaimResult =
  | { outcome: 'empty' | 'busy' | 'offline' | 'blocked' }
  | {
      outcome: 'claimed';
      session: CodeTurnSessionRow & { worktree_status?: string };
      item: QueuedSendRow;
      handoffSummary?: string;
    };

const QUEUE_CANCEL_NOTICE = '排队任务派发超时，已取消，请重发';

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
  private readonly chains = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;

  constructor(deps: CodeSendDispatcherDeps) {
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
  }

  /** 尝试派发某会话队首；同一会话串行，重复调用安全 */
  async dispatchNext(sessionId: string): Promise<DispatchOutcome> {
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
    if (!this.isWorkerReady()) return 0;
    // E-M02：候选 SQL 内先排除待答问题、恢复门禁、非当前安装的会话，
    // 避免不可派发的旧会话长期占满一页导致后面的任务饿死。
    const rows = await this.db.query<{ id: string }>(
      `SELECT s.id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.archived_at IS NULL
          AND p.worker_node_id = $2
          AND s.active_run_id IS NULL
          AND s.status NOT IN ('running', 'waiting_approval', 'waiting_subagent')
          AND s.recovery_status NOT IN ('pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required')
          AND NOT EXISTS (
            SELECT 1 FROM code_questions q
             WHERE q.code_session_id = s.id AND q.status = 'pending'
          )
          AND EXISTS (
            SELECT 1 FROM code_send_queue q
             WHERE q.code_session_id = s.id AND q.status = 'queued'
          )
           AND NOT EXISTS (
             SELECT 1 FROM code_send_queue q
              WHERE q.code_session_id = s.id AND q.status = 'sending'
           )
        ORDER BY s.updated_at ASC
        LIMIT $1`,
      [
        Math.max(1, Math.min(100, Math.floor(limit))),
        this.workerHub.getActiveNodeId(),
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
    if (this.reconciling) return result;
    if (this.workerHub.isOnline() && this.canDispatch?.() === false) {
      this.retryWorkerReconcile?.();
      return result;
    }
    this.reconciling = true;
    try {
      const cutoff = new Date(nowMs - this.leaseMs);
      const rows = await this.db.query<StaleSendingRow>(
        `SELECT id, code_session_id, client_msg_id, content, workflow_skill,
                attachments, position, attempts, run_id, last_attempt_at, lease_token,
                lease_version
           FROM code_send_queue
          WHERE status = 'sending'
            AND last_attempt_at IS NOT NULL
            AND last_attempt_at < $1
          ORDER BY last_attempt_at ASC
          LIMIT 50`,
        [cutoff]
      );
      const retrySessions = new Set<string>();
      for (const row of rows) {
        // R5/0044：升级前旧格式在途项无法证明未执行，绝不自动重派
        const legacy = !row.lease_token && Number(row.lease_version ?? 0) === 0;
        const outcome = await this.reconcileSendingItem(row, legacy || Number(row.attempts) >= this.maxAttempts);
        if (outcome?.status === 'sent') {
          result.sent += 1;
          this.broadcast({ ...row, run_id: outcome.runId }, 'sent', null);
        } else if (outcome?.status === 'canceled') {
          result.canceled += 1;
          await this.notifyCanceled(row, legacy
            ? '升级前在途排队任务执行结果未知，已暂停自动重发，请确认后重发'
            : QUEUE_CANCEL_NOTICE);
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
      this.reconciling = false;
    }
  }

  start(): void {
    if (this.timer) return;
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

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private isWorkerReady(): boolean {
    return this.workerHub.isOnline() && Boolean(this.workerHub.getActiveNodeId()) &&
      (this.canDispatch?.() ?? true);
  }

  private async dispatchOnce(sessionId: string): Promise<DispatchOutcome> {
    if (!this.isWorkerReady()) return 'offline';
    const claimed = await this.db.withTransaction((tx) =>
      this.claimHead(tx, sessionId)
    );
    if (claimed.outcome !== 'claimed') return claimed.outcome;

    let transportCalled = false;
    let transportReturned = false;
    try {
      const payload = await buildCodeRunTurnPayload(this.db, claimed.session, {
        content: claimed.item.content,
        workflowSkill: claimed.item.workflow_skill,
        attachments: claimed.item.attachments ?? [],
        clientMsgId: claimed.item.client_msg_id,
        leaseToken: claimed.item.lease_token ?? null,
        handoffSummary: claimed.handoffSummary,
        mcpServers: buildCodeMcpServers(
          this.mcp,
          claimed.session.id,
          claimed.item.client_msg_id
        ),
      });
      const outcome = await this.db.withTransaction(async (tx) => {
        // 与终态和回执共用会话锁，确认旧领取仍有效后才同步调用传输。
        await this.lockSession(tx, sessionId);
        const [current] = await tx.query<{ run_id: string | null }>(
          `SELECT run_id FROM code_send_queue
            WHERE id = $1 AND status = 'sending' AND lease_token = $2 FOR UPDATE`,
          [claimed.item.id, claimed.item.lease_token]
        );
        if (!current) return 'empty';
        const evidence = await this.findDelivery(tx, { ...claimed.item, run_id: current.run_id });
        if (evidence) return evidence;
        if (!this.isWorkerReady() || claimed.session.worker_node_id !== this.workerHub.getActiveNodeId()) {
          return 'offline';
        }
        await recordCodeDispatch(tx, sessionId, claimed.item.client_msg_id);
        if (!this.isWorkerReady() || claimed.session.worker_node_id !== this.workerHub.getActiveNodeId()) {
          throw new Error('Worker 连接已变化，等待补派');
        }
        transportCalled = true;
        try {
          this.workerHub.sendToWorker('code.run_turn', payload);
        } catch (error) {
          return { transportError: error };
        }
        transportReturned = true;
        return 'dispatched';
      });
      if (typeof outcome === 'object') {
        if ('transportError' in outcome) throw outcome.transportError;
        if (!outcome.sent) return 'blocked';
        this.broadcast({ ...claimed.item, run_id: outcome.runId }, 'sent', null);
        return this.dispatchOnce(sessionId);
      }
      if (outcome === 'offline') {
        await this.revertToQueued(claimed.item, 'Worker 连接已变化，等待补派', true);
        return 'offline';
      }
      if (outcome === 'dispatched') this.broadcast(claimed.item, 'sending', null);
      return outcome;
    } catch (err) {
      // 传输已返回成功时，以回执或快照结算，避免数据库提交异常触发重发。
      if (transportReturned) throw err;
      const message =
        err instanceof Error ? redactSensitiveText(err.message).slice(0, 1000) : '派发失败';
      // 发送前查库异常和连接门禁退让一样，只撤销本次领取并返还额度。
      await this.revertToQueued(claimed.item, message, !transportCalled);
      return 'failed';
    }
  }

  private async claimHead(tx: DbTx, sessionId: string): Promise<ClaimResult> {
    const sessions = await tx.query<CodeTurnSessionRow & Record<string, unknown>>(
      `SELECT s.id, s.project_id, p.worker_node_id, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
              s.agent_id, s.active_workflow_skill, s.status, s.external_session_ref,
              s.permission_mode, s.model_id, s.reasoning_effort, s.model_options,
              s.runtime_kind, s.workflow_mode, s.web_search_mode,
              s.archived_at, s.stop_requested_at, s.active_run_id,
              s.recovery_status, s.worktree_status
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1
        FOR UPDATE OF s`,
      [sessionId]
    );
    const session = sessions[0];
    if (!session) return { outcome: 'empty' };
    if (session.archived_at) return { outcome: 'blocked' };
    if (
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      session.status === 'waiting_subagent' ||
      session.active_run_id
    ) {
      return { outcome: 'busy' };
    }
    // B2-4：恢复未完成（待恢复/账号阻断/失败/恢复中/已放弃）时禁止直接派发
    if (
      session.recovery_status === 'pending' ||
      session.recovery_status === 'recovering' ||
      session.recovery_status === 'recovery_blocked' ||
      session.recovery_status === 'recovery_failed' ||
      session.recovery_status === 'reset_required'
    ) {
      return { outcome: 'blocked' };
    }
    // R2：worktree 创建/清理互斥期间不派发
    if ((session as { worktree_status?: string }).worktree_status === 'creating') {
      return { outcome: 'blocked' };
    }
    if (session.stop_requested_at) {
      const stopAt = new Date(session.stop_requested_at).getTime();
      if (Number.isFinite(stopAt) && Date.now() - stopAt < 15_000) {
        return { outcome: 'blocked' };
      }
    }
    const pendingQuestions = await tx.query<{ id: string }>(
      `SELECT id FROM code_questions
        WHERE code_session_id = $1 AND status = 'pending'
        LIMIT 1`,
      [sessionId]
    );
    if (pendingQuestions[0]) return { outcome: 'blocked' };
    if (session.worker_node_id !== this.workerHub.getActiveNodeId()) {
      return { outcome: 'offline' };
    }

    // R8：会话可能已标为空闲，仍须让在途项先收到回执或完成租约对账。
    const rows = await tx.query<QueuedSendRow>(
      `UPDATE code_send_queue
          SET status = 'sending',
              attempts = attempts + 1,
              last_attempt_at = NOW(),
              last_error = NULL,
              lease_token = gen_random_uuid()::text,
              lease_version = lease_version + 1,
              updated_at = NOW()
        WHERE id = (
          SELECT id FROM code_send_queue
           WHERE code_session_id = $1 AND status = 'queued'
              AND NOT EXISTS (
                SELECT 1 FROM code_send_queue q
                 WHERE q.code_session_id = $1 AND q.status = 'sending'
              )
           ORDER BY position ASC, created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
          AND status = 'queued'
        RETURNING id, code_session_id, client_msg_id, content, workflow_skill,
                  attachments, position, attempts, lease_token`,
      [sessionId]
    );
    const item = rows[0];
    if (!item) return { outcome: 'empty' };

    const handoffSummary = await loadHandoffSummary(tx, sessionId);
    await tx.query(
      `INSERT INTO code_messages
         (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments, client_msg_id)
       VALUES ($1, 'owner', $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
      [
        sessionId,
        item.workflow_skill,
        session.workflow_mode ?? 'nbot',
        item.content,
        JSON.stringify(item.attachments ?? []),
        item.client_msg_id,
      ]
    );
    await tx.query(
      `UPDATE code_sessions
          SET active_workflow_skill = $1, status = 'running', updated_at = NOW()
        WHERE id = $2`,
      [item.workflow_skill, sessionId]
    );
    return { outcome: 'claimed', session, item, handoffSummary };
  }

  private async revertToQueued(
    item: QueuedSendRow,
    message: string,
    refundAttempt = false
  ): Promise<void> {
    // S-B05：即时派发失败和租约超时共用同一重试上限，超限直接取消并释放队首
    if (!refundAttempt && Number(item.attempts ?? 1) >= this.maxAttempts) {
      await this.cancelItem(item, `${QUEUE_CANCEL_NOTICE}：${message}`);
      return;
    }
    let applied = true;
    try {
      await this.db.withTransaction(async (tx) => {
        await this.lockSession(tx, item.code_session_id);
        const rows = await tx.query<{ id: string }>(
          `UPDATE code_send_queue
              SET status = 'queued', last_error = $2, lease_token = NULL,
                  attempts = attempts - $4, updated_at = NOW()
            WHERE id = $1 AND status = 'sending'
              AND lease_token IS NOT DISTINCT FROM $3::text
            RETURNING id`,
          [item.id, message, item.lease_token ?? null, refundAttempt ? 1 : 0]
        );
        if (rows.length === 0) {
          applied = false;
          return;
        }
        await resetIdleAfterQueueDispatch(tx, item.code_session_id, item.client_msg_id);
      });
    } catch (err) {
      applied = false;
      this.logger.error(
        {
          sessionId: item.code_session_id,
          itemId: item.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'Hub 队列派发失败后回滚异常'
      );
    }
    if (!applied) return;
    this.broadcast(item, 'queued', message);
  }

  private async markSent(
    tx: DbTx,
    item: Pick<QueuedSendRow, 'id' | 'code_session_id' | 'client_msg_id' | 'lease_token'>,
    runId: string
  ): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE code_send_queue
          SET status = 'sent', run_id = $2, worker_ack_at = COALESCE(worker_ack_at, NOW()),
              lease_token = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'sending'
          AND lease_token IS NOT DISTINCT FROM $3::text
        RETURNING id`,
      [item.id, runId, item.lease_token ?? null]
    );
    if (rows.length === 0) return false;
    // R6/S-B11：租约对账确认唤醒已执行时，同步补记送达，避免重启后重复唤醒
    if (item.client_msg_id.startsWith('subagent-wake:')) {
      await tx.query(
          `UPDATE code_sessions
              SET wake_delivered_at = COALESCE(wake_delivered_at, NOW()),
                  updated_at = NOW()
            WHERE id = $1 AND wake_client_msg_id = $2
              AND wake_delivered_at IS NULL`,
          [item.code_session_id, item.client_msg_id]
        );
    }
    return true;
  }

  private async reconcileSendingItem(item: StaleSendingRow, shouldCancel: boolean) {
    return this.db.withTransaction(async (tx) => {
      await this.lockSession(tx, item.code_session_id);
      const [current] = await tx.query<{ run_id: string | null }>(
        `SELECT run_id FROM code_send_queue
          WHERE id = $1 AND status = 'sending' AND lease_token IS NOT DISTINCT FROM $2::text
          FOR UPDATE`,
        [item.id, item.lease_token ?? null]
      );
      if (!current) return null;
      // 在同一把会话锁内确认送达或退还租约，流事件不能插入两步之间。
      const evidence = await this.findDelivery(tx, { ...item, run_id: current.run_id });
      if (evidence) return evidence.sent ? { status: 'sent' as const, runId: evidence.runId } : null;
      if (shouldCancel) return await this.cancelLockedItem(tx, item) ? { status: 'canceled' as const } : null;
      await tx.query(
        `UPDATE code_send_queue SET status = 'queued', lease_token = NULL,
            last_error = 'Worker 未确认，自动重试', updated_at = NOW() WHERE id = $1`,
        [item.id]
      );
      await resetIdleAfterQueueDispatch(tx, item.code_session_id, item.client_msg_id);
      return { status: 'queued' as const };
    });
  }

  /** 仍在执行的轮次须绑定活动槽位，旧轮证据只结清在途队列。 */
  private async findDelivery(tx: DbTx, item: QueuedSendRow & { run_id: string | null }) {
    const [snapshot] = await tx.query<DeliverySnapshot>(
      `SELECT run_id, status FROM code_turn_runs
        WHERE code_session_id = $1 AND (client_msg_id = $2 OR run_id = $3)
           AND status IN ('running', 'done', 'error', 'superseded')
        ORDER BY (run_id IS NOT DISTINCT FROM $3::varchar) DESC, started_at DESC LIMIT 1`,
      [item.code_session_id, item.client_msg_id, item.run_id]
    );
    const runId = snapshot?.run_id ?? item.run_id;
    if (!runId) return null;
    const ownership = snapshot && snapshot.status !== 'running'
      ? 'retired'
      : await bindQueuedRun(tx, item.code_session_id, runId, item.client_msg_id);
    if (ownership === 'blocked') {
      return { runId, sent: false };
    }
    const sent = await this.markSent(tx, item, runId);
    if (ownership === 'retired' && sent) {
      await resetIdleAfterQueueDispatch(tx, item.code_session_id, item.client_msg_id);
    }
    return { runId, sent };
  }

  private async cancelItem(
    item: QueuedSendRow,
    reason = QUEUE_CANCEL_NOTICE
  ): Promise<boolean> {
    const canceled = await this.db.withTransaction(async (tx) => {
      await this.lockSession(tx, item.code_session_id);
      return this.cancelLockedItem(tx, item);
    });
    if (canceled) await this.notifyCanceled(item, reason);
    return canceled;
  }

  private async cancelLockedItem(tx: DbTx, item: QueuedSendRow): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
        `UPDATE code_send_queue
            SET status = 'canceled', error = $2, lease_token = NULL,
                updated_at = NOW()
          WHERE id = $1 AND status = 'sending'
            AND lease_token IS NOT DISTINCT FROM $3::text
          RETURNING id`,
        [item.id, QUEUE_CANCEL_NOTICE, item.lease_token ?? null]
      );
    if (rows.length === 0) return false;
    await resetIdleAfterQueueDispatch(tx, item.code_session_id, item.client_msg_id);
    return true;
  }

  private async notifyCanceled(item: QueuedSendRow, reason: string): Promise<void> {
    const notice = `${reason}（${item.id.slice(0, 8)}）`;
    try {
      await this.db.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content)
         SELECT $1, 'system', $2
          WHERE NOT EXISTS (
            SELECT 1 FROM code_messages
             WHERE code_session_id = $1 AND sender_type = 'system' AND content = $2
          )`,
        [item.code_session_id, notice]
      );
    } catch (err) {
      this.logger.warn(
        {
          sessionId: item.code_session_id,
          itemId: item.id,
          err: err instanceof Error ? err.message : String(err),
        },
        '写入队列取消失败提示异常'
      );
    }
    this.broadcast(item, 'canceled', reason);
    // R2/S-B12：追问取消后触发子任务结算/父唤醒判定
    this.onQueueChanged?.(item.code_session_id);
  }

  /** 与回执及流事件使用同一锁顺序，避免队列回滚抢占已落库终态。 */
  private async lockSession(tx: DbTx, sessionId: string): Promise<void> {
    await tx.query('SELECT id FROM code_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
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
