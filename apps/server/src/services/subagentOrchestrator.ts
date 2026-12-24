/**
 * Code 子智能体编排（apps/server）
 * 职责：
 * 1) 创建父子会话与子任务运行记录；
 * 2) 只读并行 / 可写串行派发；
 * 3) 父会话等待、子任务终态结算、结果回灌与自动唤醒；
 * 4) 级联停止与 Worker 掉线结算。
 */
import type {
  CodePermissionMode,
  CodeSubagentRole,
  CodeSubagentRunDto,
  CodeSubagentStatus,
  CodeSubagentVerdict,
  ContextExclusionSnapshot,
  WorkflowSkillId,
} from '@nbot/shared';
import { ContextExclusionSnapshotSchema, redactSensitiveText } from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError, contextExclusionError } from '../lib/errors.js';
import {
  captureCodeDispatchConnection, closeActiveCodeDispatch, codeDispatchBlocked, codeRunFrame,
  codeStopEpoch, codeStopPending, hasPendingCodeTerminal, hasPendingSubagentStops, lockCodeDispatchSlot, markCodeDispatchNotCalled,
  EXPIRED_DISPATCH_RECEIPT, PENDING_DIRECT_SUBAGENT_STOP, PENDING_SUBAGENT_STOPS, RECOVERY_DISPATCH_KEY,
  publishCodeDispatch, readCodeDispatchInput, recordCodeDispatchInvoked, sendCodeDispatchStop, sendToCapturedWorker,
  withCodeSessionDispatch, withCodeSessionDispatches, withCodeNodeAuthorization, writeCodeDispatchStop,
  type CodeDispatchConnection, type CodeDispatchSlot, type CodeStopResult,
} from './codeDispatchState.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  resolveEffectivePermission,
  resolveSessionWorkdir,
  sameCodeTurnSettings,
  type CodeMcpRuntimeConfig,
  type CodeTurnSessionRow,
} from './codeTurnContext.js';
import {
  assertFrozenContextDispatch, blockedContextDelivery, contextExclusionIds, freezeGeneratedContextExclusions,
  initialContextDelivery, loadContextScope,
} from './codeSessionContext.js';
import { createSessionWorktree, WORKTREE_PREPARATION_KEY } from './codeWorktree.js';

export interface SubagentLimits {
  maxDepth: number;
  maxTotal: number;
  maxReadonlyParallel: number;
  maxWritableParallel: number;
  timeoutMs: number;
}

export interface SubagentOrchestratorDeps {
  db: DbContext;
  workerHub: {
    isOnline(): boolean;
    isRunDispatchReady?(): boolean;
    getConnectionState?(): 'online' | 'reconnecting' | 'offline';
    getActiveNodeId(): string | null;
    getExpectedToken?(): string;
    captureCodeDispatchConnection?(): CodeDispatchConnection | null;
    captureCodeControlConnection?(): CodeDispatchConnection | null;
    /** S7：按原项目节点解析连接与 RPC，避免多机时落到任意活跃节点。 */
    captureCodeDispatchConnectionForNode?(nodeId: string): CodeDispatchConnection | null;
    captureCodeControlConnectionForNode?(nodeId: string): CodeDispatchConnection | null;
    getOnlineNodeIds?(): string[];
    isRunDispatchReadyForNode?(nodeId: string): boolean;
    callWorkerRpcForNode?<T>(
      nodeId: string,
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
      expectedIdentity?: object
    ): Promise<T>;
    sendDispatchStop?(
      result: Pick<CodeStopResult, 'sessionId' | 'epoch' | 'runId' | 'workerNodeId' | 'attention'>
    ): boolean;
    beginAuthorizationDirectoryChange?(nodeId: string): number | undefined;
    completeAuthorizationDirectoryChange?(
      nodeId: string, expected: { identity: object; installId?: string | null } | null, authorizedDirs?: unknown
    ): void;
    supportsContextProtocol?(): boolean;
    sendToWorker(type: string, payload: Record<string, unknown>): void;
    sendToCapturedWorker?(connection: CodeDispatchConnection, frame: { type: string; payload: Record<string, unknown> }): boolean;
    callWorkerRpc<T>(
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number
    ): Promise<T>;
  };
  clientHub: {
    broadcastToRole(role: 'owner', type: string, payload: unknown): void;
  };
  logger: {
    warn(obj: Record<string, unknown>, message?: string): void;
    error(obj: Record<string, unknown>, message?: string): void;
  };
  limits?: Partial<SubagentLimits>;
  /** B2-1：nbot-code MCP 注入；未配置时不注入 */
  mcp?: CodeMcpRuntimeConfig;
  /** R2：父会话有排队追问时先请求 Hub 队列派发，队列清空后再唤醒 */
  requestDispatch?: (sessionId: string) => Promise<void>;
  onSessionAborted?: (sessionId: string, approvalIds: string[], questionIds: string[]) => Promise<void>;
  maintenance?: import('./backupRestoreMaintenance.js').BackupRestoreMaintenance;
}

export interface CreateDelegatedTaskInput {
  parentSessionId: string;
  parentClientMsgId?: string | null;
  parentRunId?: string | null;
  prompt: string;
  title?: string;
  permissionMode?: CodePermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
  /** B2-6：worker / reviewer；reviewer 强制只读 */
  role?: CodeSubagentRole;
  /** B2-6：reviewer 审查目标会话；必须同根 */
  reviewOfSessionId?: string | null;
  idempotencyKey: string;
  delegatedFrom?: Record<string, unknown>;
}

interface SessionRow extends CodeTurnSessionRow {
  title: string;
  depth: number | string;
  root_session_id: string | null;
  parent_session_id: string | null;
}

interface SubagentRow extends Record<string, unknown> {
  id: string;
  parent_session_id: string;
  child_session_id: string;
  parent_run_id: string | null;
  child_run_id: string | null;
  title: string;
  prompt: string;
  status: CodeSubagentStatus;
  permission_mode: CodePermissionMode;
  writable: boolean;
  awaited: boolean;
  role: CodeSubagentRole;
  verdict: CodeSubagentVerdict | null;
  review_of_session_id: string | null;
  worktree_fallback: boolean;
  result_summary: string | null;
  error_reason: string | null;
  delegated_from?: { dispatchPreparation?: { stopEpoch: string } } | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const PERMISSION_RANK: Record<CodePermissionMode, number> = {
  readonly: 0,
  approval: 1,
  full: 2,
};

/** 接收超期子任务收口前要复核的恢复门禁状态；仅对可恢复（存在原生会话引用）的子会话生效。 */
const PENDING_RECOVERY_STATUSES: readonly string[] = [
  'pending',
  'recovering',
  'recovery_blocked',
  'recovery_failed',
];

async function ancestorSessionIds(db: DbTx, sessionId: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(`WITH RECURSIVE lineage AS (
      SELECT id, parent_session_id FROM code_sessions WHERE id=$1
      UNION SELECT s.id, s.parent_session_id FROM code_sessions s JOIN lineage l ON s.id=l.parent_session_id
    ) SELECT id FROM lineage ORDER BY id`, [sessionId]);
  return rows.map(({ id }) => id);
}

async function lockSubagentAncestors(tx: DbTx, sessionIds: string[]): Promise<Map<string, CodeDispatchSlot> | null> {
  const sessions = new Map<string, CodeDispatchSlot>();
  for (const id of sessionIds) {
    const slot = await lockCodeDispatchSlot(tx, id);
    if (!slot) return null;
    sessions.set(id, slot);
  }
  return sessions;
}

async function subagentAncestorsAllowDispatch(tx: DbTx, ancestors: CodeDispatchSlot[], parentId: string): Promise<boolean> {
  // 已结清的上层停止只影响被标记的旧批次，已完成的子会话仍可独立开始新一轮。
  return ancestors.every((slot) => !slot.archived_at && !codeStopPending(slot) &&
    (slot.id !== parentId || (slot.status !== 'aborted' && slot.status !== 'interrupted_offline'))) &&
    !await hasPendingSubagentStops(tx, ancestors.map(({ id }) => id));
}

function minPermission(
  parent: CodePermissionMode,
  requested: CodePermissionMode | undefined
): CodePermissionMode {
  if (!requested) return parent;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[parent]
    ? requested
    : parent;
}

/** B2-6：解析 reviewer 结论；只认明确的 VERDICT: GO / NO-GO */
export function parseReviewerVerdict(
  summary: string | null | undefined
): CodeSubagentVerdict | null {
  if (!summary) return null;
  const match = summary.match(/VERDICT\s*[:：]\s*(GO|NO[\s-]?GO)/i);
  if (!match) return null;
  return /^NO/i.test(match[1]) ? 'no_go' : 'go';
}

function reviewTag(row: Pick<SubagentRow, 'role' | 'verdict'>): string {
  if (row.role !== 'reviewer') return '';
  if (row.verdict === 'go') return '[审查 GO]';
  if (row.verdict === 'no_go') return '[审查 NO-GO]';
  return '[审查未给出明确结论]';
}

/** B2-6：reviewer 固定提示词；只读、必须给出明确结论 */
function buildReviewerPrompt(prompt: string, cwd: string): string {
  return [
    '你是只读审查者。只审查、不修改文件；如运行命令必须保持只读。',
    `被审查目录：${cwd}`,
    `审查要求：${prompt}`,
    '',
    '必须输出：',
    'VERDICT: GO 或 VERDICT: NO-GO',
    '随后列出问题清单；没有阻塞问题时写“无阻塞问题”。',
  ].join('\n');
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toSubagentRunDto(row: SubagentRow): CodeSubagentRunDto {
  return {
    id: row.id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    parentRunId: row.parent_run_id,
    childRunId: row.child_run_id,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    permissionMode: row.permission_mode,
    writable: Boolean(row.writable),
    awaited: Boolean(row.awaited),
    role: row.role ?? 'worker',
    verdict: row.verdict ?? null,
    reviewOfSessionId: row.review_of_session_id ?? null,
    worktreeFallback: Boolean(row.worktree_fallback),
    resultSummary: row.result_summary,
    errorReason: row.status === 'done' ? null : row.error_reason,
    startedAt: toIso(row.started_at),
    endedAt: toIso(row.ended_at),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

/**
 * 子智能体编排服务。同一父会话的派发/结算串行，避免重复唤醒。
 */
export class SubagentOrchestrator {
  private readonly db: DbContext;
  private readonly workerHub: SubagentOrchestratorDeps['workerHub'];
  private readonly clientHub: SubagentOrchestratorDeps['clientHub'];
  private readonly logger: SubagentOrchestratorDeps['logger'];
  private readonly limits: SubagentLimits;
  private readonly mcp?: CodeMcpRuntimeConfig;
  private readonly requestDispatch?: (sessionId: string) => Promise<void>;
  private readonly onSessionAborted?: SubagentOrchestratorDeps['onSessionAborted'];
  private readonly chains = new Map<string, Promise<void>>();
  private readonly preparingChildren = new Set<string>();
  private childScan: Promise<void> | null = null;
  private childScanCursor: { nodeId: string; parentId: string } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private paused = false;
  private readonly maintenance?: SubagentOrchestratorDeps['maintenance'];
  private readonly activeTasks = new Set<Promise<unknown>>();

  constructor(deps: SubagentOrchestratorDeps) {
    this.maintenance = deps.maintenance;
    this.db = deps.db;
    this.workerHub = deps.workerHub;
    this.clientHub = deps.clientHub;
    this.logger = deps.logger;
    this.limits = {
      maxDepth: 2,
      maxTotal: 10,
      maxReadonlyParallel: 3,
      maxWritableParallel: 1,
      timeoutMs: 30 * 60_000,
      ...deps.limits,
    };
    this.mcp = deps.mcp;
    this.requestDispatch = deps.requestDispatch;
    this.onSessionAborted = deps.onSessionAborted;
  }

  private isPaused(): boolean {
    return this.paused || Boolean(this.maintenance?.isBlocked);
  }

  private trackTask<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.then(
      (value) => value,
      (error) => {
        throw error;
      }
    ).catch((error) => {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        '子任务后台任务失败'
      );
      return undefined as T;
    });
    const guard = tracked.then(() => undefined, () => undefined);
    this.activeTasks.add(guard);
    void guard.finally(() => this.activeTasks.delete(guard));
    return tracked;
  }

  /** 恢复前暂停后台对账与补派，并等待在途串行链和后台任务退出。 */
  async pauseAndDrain(): Promise<void> {
    this.paused = true;
    for (;;) {
      const pending: Array<Promise<unknown>> = [...this.activeTasks, ...this.chains.values()];
      if (this.childScan) pending.push(this.childScan);
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  resumeAfterRestore(): void {
    this.paused = false;
  }

  /** R2/S-B10：运行期定时扫描超时子任务；重启时由 reconcile 再扫一次 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.isPaused()) return;
      this.trackTask(this.reconcileDispatches()).catch(() => undefined);
    }, 60_000);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** 运行中的 Hub 也会核对未发布的子任务，避免一直占着运行名额。 */
  async reconcileDispatches(): Promise<void> {
    if (this.isPaused()) return;
    await this.finishStoppedRuns();
    await this.reconcileOrphanedRunsForDispatch();
    await this.expireTimedOutRuns();
    await this.reconcileAwaitedParents();
    await this.dispatchQueuedChildren();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 创建子会话与子任务；同一幂等键返回已有记录 */
  async createDelegatedTask(
    input: CreateDelegatedTaskInput
  ): Promise<{ run: CodeSubagentRunDto; childSessionId: string }> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new AppError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Subagent prompt is blank',
        userMessage: '子任务内容不能为空',
      });
    }
    const role: CodeSubagentRole =
      input.role === 'reviewer' ? 'reviewer' : 'worker';
    const rawTitle = input.title?.trim() || prompt.slice(0, 40);
    const title = (
      role === 'reviewer' && !input.title?.trim()
        ? `审查：${rawTitle}`
        : rawTitle
    ).slice(0, 120);
    const ancestorIds = await ancestorSessionIds(this.db, input.parentSessionId);
    const created = await withCodeSessionDispatches(this.db, ancestorIds, () => this.db.withTransaction(async (tx) => {
      // 与根停止共享祖先行锁，避免资格读取后等待外键而越过已提交的级联快照。
      const ancestors = await lockSubagentAncestors(tx, ancestorIds);
      const parentRows = await tx.query<SessionRow & Record<string, unknown>>(
        `SELECT s.id, s.project_id, p.worker_node_id, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.status,
                s.external_session_ref, s.permission_mode, s.model_id,
                s.reasoning_effort, s.model_options, s.runtime_kind,
                s.workflow_mode, s.web_search_mode, s.archived_at,
                s.stop_requested_at, s.active_run_id, s.depth,
                s.dispatch_stop_epoch, s.dispatch_stop_ack_epoch,
                s.parent_session_id, s.root_session_id
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1
          FOR UPDATE OF s`,
        [input.parentSessionId]
      );
      const parent = parentRows[0];
      if (!parent) {
        throw new AppError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Code session ${input.parentSessionId} not found`,
          userMessage: '未找到父会话',
        });
      }
      if (parent.archived_at) {
        throw new AppError({
          statusCode: 409,
          code: 'VALIDATION_ERROR',
          message: 'Parent session is archived',
          userMessage: '父会话已归档，不能派生子任务',
        });
      }
      if (!ancestors || !await subagentAncestorsAllowDispatch(tx, [...ancestors.values()], parent.id)) {
        throw new AppError({ statusCode: 409, code: 'SESSION_BUSY', message: 'Parent session is stopping', userMessage: '父会话正在停止' });
      }
      if (parent.status !== 'running') {
        throw new AppError({
          statusCode: 409,
          code: 'SESSION_BUSY',
          message: `Parent session is ${parent.status}`,
          userMessage: '父会话当前不在执行中，无法派生子任务',
        });
      }
      if (Number(parent.depth ?? 0) >= this.limits.maxDepth) {
        throw new AppError({
          statusCode: 409,
          code: 'VALIDATION_ERROR',
          message: 'Subagent depth limit reached',
          userMessage: `子任务最多支持 ${this.limits.maxDepth} 层`,
        });
      }

      // B2-6：reviewer 只能审查同一根任务下的会话；允许父会话自身
      if (role === 'reviewer' && input.reviewOfSessionId) {
        const targetRows = await tx.query<{
          id: string;
          root_session_id: string | null;
          archived_at: Date | string | null;
        }>(
          `SELECT id, root_session_id, archived_at FROM code_sessions WHERE id = $1`,
          [input.reviewOfSessionId]
        );
        const target = targetRows[0];
        const parentRoot = parent.root_session_id ?? parent.id;
        const targetRoot = target?.root_session_id ?? target?.id ?? '';
        if (!target || target.archived_at || targetRoot !== parentRoot) {
          throw new AppError({
            statusCode: 409,
            code: 'VALIDATION_ERROR',
            message: 'Review target is not in the same root task',
            userMessage: '只能审查同一根任务下的会话；目标不存在、已归档或跨根',
          });
        }
      }

      const existing = await tx.query<SubagentRow>(
        `SELECT * FROM code_subagent_runs WHERE idempotency_key = $1`,
        [input.idempotencyKey]
      );
      if (existing[0]) {
        return {
          run: toSubagentRunDto(existing[0]),
          childSessionId: existing[0].child_session_id,
        };
      }

      const countRows = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM code_subagent_runs WHERE parent_session_id = $1`,
        [input.parentSessionId]
      );
      if (Number(countRows[0]?.cnt ?? 0) >= this.limits.maxTotal) {
        throw new AppError({
          statusCode: 409,
          code: 'VALIDATION_ERROR',
          message: 'Subagent total limit reached',
          userMessage: `同一父会话最多派发 ${this.limits.maxTotal} 个子任务`,
        });
      }

      // R5/S-B11：新一批子任务开始时重置上一批的汇总/送达标记
      const pendingAwaited = await tx.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM code_subagent_runs
          WHERE parent_session_id = $1 AND awaited = TRUE
            AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
        [input.parentSessionId]
      );
      if (Number(pendingAwaited[0]?.cnt ?? 0) === 0) {
        await tx.query(
          `UPDATE code_sessions
              SET wake_summary_written_at = NULL, wake_delivered_at = NULL,
                  wake_client_msg_id = NULL, updated_at = NOW()
            WHERE id = $1`,
          [input.parentSessionId]
        );
      }

      const childPermission =
        role === 'reviewer'
          ? 'readonly'
          : minPermission(parent.permission_mode, input.permissionMode);
      const writable = role !== 'reviewer' && childPermission !== 'readonly';
      const delegatedFrom = {
        parentSessionId: parent.id,
        parentClientMsgId: input.parentClientMsgId ?? null,
        parentRunId: input.parentRunId ?? null,
        trigger: 'delegate_task',
        role,
        reviewOfSessionId: input.reviewOfSessionId ?? null,
        ...(input.delegatedFrom ?? {}),
      };

      const childRows = await tx.query<SessionRow & Record<string, unknown>>(
        `INSERT INTO code_sessions
           (project_id, agent_id, title, status, permission_mode,
            requested_permission_mode, effective_permission_mode,
            model_id, reasoning_effort, model_options,
            runtime_kind, runtime_impl, provider_meta,
            workflow_mode, web_search_mode, capability_snapshot,
            parent_session_id, root_session_id, relationship_to_parent,
            delegated_from, depth)
         SELECT s.project_id, s.agent_id, $2, 'idle', $3, $3, $3,
                COALESCE($4, s.model_id), COALESCE($5, s.reasoning_effort),
                s.model_options, s.runtime_kind, s.runtime_impl,
                s.provider_meta - '${RECOVERY_DISPATCH_KEY}' - '${WORKTREE_PREPARATION_KEY}',
                s.workflow_mode, s.web_search_mode, s.capability_snapshot,
                s.id, COALESCE(s.root_session_id, s.id), 'subagent',
                $6::jsonb, s.depth + 1
           FROM code_sessions s
          WHERE s.id = $1
          RETURNING id, project_id, agent_id,
                    title, active_workflow_skill, status, external_session_ref,
                    permission_mode, model_id, reasoning_effort, model_options,
                    runtime_kind, workflow_mode, web_search_mode, archived_at,
                    stop_requested_at, active_run_id, depth,
                    parent_session_id, root_session_id`,
        [
          parent.id,
          title,
          childPermission,
          input.modelId ?? null,
          input.reasoningEffort ?? null,
          JSON.stringify(delegatedFrom),
        ]
      );
      const child = childRows[0];
      if (!child) {
        throw new AppError({
          statusCode: 500,
          code: 'INTERNAL_ERROR',
          message: 'Failed to create child session',
          userMessage: '创建子会话失败，请稍后重试',
        });
      }

      const runRows = await tx.query<SubagentRow>(
        `INSERT INTO code_subagent_runs
           (parent_session_id, child_session_id, parent_run_id, title, prompt,
            status, permission_mode, writable, awaited, role, review_of_session_id,
            delegated_from, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, TRUE, $8, $9, $10::jsonb, $11)
         RETURNING *`,
        [
          parent.id,
          child.id,
          input.parentRunId ?? null,
          title,
          prompt,
          childPermission,
          writable,
          role,
          input.reviewOfSessionId ?? null,
          JSON.stringify(delegatedFrom),
          input.idempotencyKey,
        ]
      );
      const run = runRows[0];
      const notice = `已派生子任务《${title}》${
        role === 'reviewer'
          ? '（审查，只读）'
          : writable
            ? '（可写，将串行执行）'
            : '（只读）'
      }`;
      await tx.query(
        `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
         VALUES ($1, 'system', $2, $3)
         ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
        [parent.id, notice, `subagent-created:${run.id}`]
      );
      return { run: toSubagentRunDto(run), childSessionId: child.id };
    }));

    this.clientHub.broadcastToRole('owner', 'code.subagent.updated', {
      parentSessionId: created.run.parentSessionId,
      run: created.run,
    });
    this.trackTask(this.dispatchReadyChildren(created.run.parentSessionId)).catch(() => undefined);
    return created;
  }

  /** 派发当前满足条件的 queued 子任务 */
  async dispatchReadyChildren(parentSessionId: string): Promise<number> {
    if (this.isPaused()) return 0;
    // 旧 Hub 无按节点能力时保留原单机快速门：离线或未就绪时在入父锁前直接返回 0，
    // 避免创建子任务触发的后台补派排队到锁内后才观察到刚恢复的在线态，抢在显式对账派发之前执行。
    if (typeof this.workerHub.captureCodeDispatchConnectionForNode !== 'function' &&
        (!this.workerHub.isOnline() || this.workerHub.isRunDispatchReady?.() === false)) return 0;
    return this.withParentLock(parentSessionId, async () => {
      const parentRows = await this.db.query<{ status: string; worker_node_id: string }>(
        `SELECT s.status, p.worker_node_id FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id WHERE s.id = $1`,
        [parentSessionId]
      );
      const parentStatus = parentRows[0]?.status;
      if (!parentStatus || parentStatus === 'aborted' || parentStatus === 'interrupted_offline') return 0;
      if (typeof this.workerHub.captureCodeDispatchConnectionForNode === 'function') {
        // S7：只按父/子会话所属原节点可执行性派发，原节点离线时等待，绝不改投另一台电脑。
        const nodeId = parentRows[0]?.worker_node_id;
        if (!nodeId || !this.workerHub.captureCodeDispatchConnectionForNode(nodeId)) return 0;
        if (this.workerHub.isRunDispatchReadyForNode && !this.workerHub.isRunDispatchReadyForNode(nodeId)) return 0;
      } else if (!this.workerHub.isOnline() || this.workerHub.isRunDispatchReady?.() === false) {
        return 0;
      }
      const runs = await this.db.query<SubagentRow>(
        `SELECT * FROM code_subagent_runs
          WHERE parent_session_id = $1 AND status = 'queued' AND NOT COALESCE(error_reason = ANY($2::text[]), FALSE)
          ORDER BY created_at ASC`,
        [parentSessionId, PENDING_SUBAGENT_STOPS]
      );
      if (runs.length === 0) return 0;

      const activeRows = await this.db.query<{
        writable: boolean;
        status: string;
        cnt: string | number;
      }>(
        `SELECT writable, status, COUNT(*) AS cnt
           FROM code_subagent_runs
          WHERE parent_session_id = $1
            AND status IN ('running', 'waiting_approval', 'waiting_question')
          GROUP BY writable, status`,
        [parentSessionId]
      );
      let readonlyRunning = 0;
      let writableRunning = 0;
      for (const row of activeRows) {
        const count = Number(row.cnt);
        if (row.writable) writableRunning += count;
        else readonlyRunning += count;
      }

      let dispatched = 0;
      for (const run of runs) {
        const writable = Boolean(run.writable);
        if (writable) {
          if (parentStatus === 'running' || parentStatus === 'waiting_approval') {
            continue;
          }
          if (writableRunning >= this.limits.maxWritableParallel) continue;
        } else if (readonlyRunning >= this.limits.maxReadonlyParallel) {
          continue;
        }
        const ok = await this.dispatchOne(run);
        if (!ok) continue;
        dispatched += 1;
        if (writable) writableRunning += 1;
        else readonlyRunning += 1;
      }
      return dispatched;
    });
  }

  /** Worker 轮次终态：先结算子会话，再处理父会话等待/唤醒 */
  async onTurnTerminal(
    sessionId: string,
    kind: 'done' | 'error',
    clientMsgId?: string | null,
    terminalRunId?: string | null,
    terminalSeq?: string | null
  ): Promise<void> {
    if (this.isPaused()) return;
    const valid = await withCodeSessionDispatch(this.db, sessionId, () => this.db.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, sessionId);
      if (!slot || codeStopPending(slot) || (slot.active_run_id && slot.active_run_id !== terminalRunId) ||
          (terminalRunId && !await this.isLatestTerminalRun(tx, sessionId, terminalRunId, terminalSeq))) return false;
      // 当前批次的唤醒只确认精确消息键。
      if (clientMsgId) await tx.query(
        `UPDATE code_sessions SET wake_delivered_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND wake_client_msg_id = $2 AND wake_delivered_at IS NULL`, [sessionId, clientMsgId]
      );
      return true;
    }));
    if (!valid) return;
    // 失败轮次先收口下层，再检查本层是否可结算。否则上层会一直等仍在运行的孙任务。
    if (kind === 'error') {
      await this.onParentTurnTerminal(sessionId, kind, terminalRunId, terminalSeq);
    }
    const childRows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status IN ('running', 'waiting_approval', 'waiting_question')
        ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );
    if (childRows[0]) {
      await this.settleChild(childRows[0], kind, { turnEnded: true, terminalRunId, terminalSeq });
    }
    if (kind === 'error') return;
    const parentRows = await this.db.query<{ id: string }>(
      `SELECT id FROM code_subagent_runs WHERE parent_session_id = $1 LIMIT 1`,
      [sessionId]
    );
    if (parentRows[0]) {
      await this.onParentTurnTerminal(sessionId, kind, terminalRunId, terminalSeq);
    }
  }

  /**
   * R2/S-B12：追问队列变化（删除/取消/耗尽）后重新判定子任务结算与父唤醒。
   */
  async onQueueChanged(sessionId: string): Promise<void> {
    if (this.isPaused()) return;
    const childRows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status IN ('running', 'waiting_approval', 'waiting_question')
        ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );
    if (childRows[0]) {
      await this.settleChild(childRows[0]);
    }
    const isParent = await this.db.query<{ id: string }>(
      `SELECT id FROM code_subagent_runs WHERE parent_session_id = $1 LIMIT 1`,
      [sessionId]
    );
    if (isParent[0]) {
      await this.maybeWakeParent(sessionId);
    }
  }

  /** 本层追问（queued/sending）、待恢复门禁或下层未终态子任务任一存在即视为未收口 */
  private async hasPendingSettlementWork(
    tx: DbTx,
    sessionId: string,
    options: {
      /** true 表示刚收到终态帧，DB 里的 running 可能只是尚未刷新的本轮状态 */
      turnEnded?: boolean;
      terminalRunId?: string | null;
    } = {}
  ): Promise<boolean> {
    const queued = await tx.query<{ id: string }>(
      `SELECT id FROM code_send_queue
        WHERE code_session_id = $1 AND status IN ('queued', 'sending')
        LIMIT 1`,
      [sessionId]
    );
    if (queued[0]) return true;
    const recovery = await tx.query<{ id: string }>(
      `SELECT id FROM code_sessions
        WHERE id = $1
          AND recovery_status IN ('pending', 'recovering', 'recovery_blocked', 'recovery_failed')
        LIMIT 1`,
      [sessionId]
    );
    if (recovery[0]) return true;
    // R6/S-B12：本次终态只能收口同一 run；若 active_run_id 已指向新追问轮次，
    // 即使 status=running 也必须继续等待，严禁提前结算子任务并唤醒父会话。
    const activeTurn = await tx.query<{
      status: string;
      active_run_id: string | null;
    }>(
      `SELECT status, active_run_id FROM code_sessions WHERE id = $1 LIMIT 1`,
      [sessionId]
    );
    const current = activeTurn[0];
    if (current) {
      const activeRunId = current.active_run_id ?? null;
      if (activeRunId) {
        // active_run_id 已指向别的轮次：一定有新追问在执行。
        if (!options.terminalRunId || activeRunId !== options.terminalRunId) {
          return true;
        }
      } else if (
        !options.turnEnded &&
        (current.status === 'running' ||
          current.status === 'waiting_approval' ||
          current.status === 'waiting_question')
      ) {
        // 队列变化不是轮次终态：status=running 就是正在执行，必须继续等待。
        return true;
      }
    }
    const descendants = await tx.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_subagent_runs
        WHERE parent_session_id = $1 AND awaited = TRUE
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
      [sessionId]
    );
    return Number(descendants[0]?.cnt ?? 0) > 0;
  }

  async onParentTurnTerminal(
    parentSessionId: string,
    kind: 'done' | 'error',
    terminalRunId?: string | null,
    terminalSeq?: string | null
  ): Promise<void> {
    if (this.isPaused()) return;
    const outcome = await withCodeSessionDispatch(this.db, parentSessionId, () => this.db.withTransaction(async (tx) => {
      const session = await lockCodeDispatchSlot(tx, parentSessionId);
      // 等待写入与追问回执、父汇总锁住同一会话，迟到终态不能覆盖新轮次。
      if (!session || codeStopPending(session) || (session.active_run_id && session.active_run_id !== terminalRunId) ||
          (terminalRunId && !(await this.isLatestTerminalRun(tx, parentSessionId, terminalRunId, terminalSeq)))) {
        return { action: 'ignore' as const };
      }
      if (kind === 'error') {
        // 当前轮失败后取消本会话的下层编排。早先轮次派出的任务也可能尚未结束。
        const runs = await tx.query<SubagentRow>(
          `WITH RECURSIVE descendants AS (
             SELECT id, 1 AS level FROM code_sessions WHERE parent_session_id = $1
             UNION ALL
             SELECT s.id, d.level + 1 FROM code_sessions s JOIN descendants d ON s.parent_session_id = d.id
           )
           SELECT r.* FROM code_subagent_runs r JOIN descendants d ON d.id = r.child_session_id
            WHERE r.status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
            ORDER BY d.level, r.created_at`,
          [parentSessionId]
        );
        return { action: 'cancel' as const, runs };
      }
      const updated = await tx.query<{ id: string }>(
        `UPDATE code_sessions SET status = 'waiting_subagent', updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('aborted', 'interrupted_offline')
            AND NOT EXISTS (
              SELECT 1 FROM code_send_queue
               WHERE code_session_id = $1 AND status IN ('queued', 'sending')
                 AND client_msg_id NOT LIKE 'subagent-wake:%'
            )
            AND EXISTS (
              SELECT 1 FROM code_subagent_runs
               WHERE parent_session_id = $1 AND awaited = TRUE
                 AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
            ) RETURNING id`,
        [parentSessionId]
      );
      return { action: updated.length ? 'wait' as const : 'wake' as const };
    }));
    if (outcome.action === 'ignore') return;
    if (outcome.action === 'cancel') {
      // 整棵下层编排都在取消，期间不要推进同批待派任务或生成下层唤醒。
      await this.cancelRuns(outcome.runs, false);
      return;
    }
    if (outcome.action === 'wait') {
      await this.dispatchReadyChildren(parentSessionId);
      this.broadcastStatus(parentSessionId, 'waiting_subagent');
      return;
    }
    await this.maybeWakeParent(parentSessionId);
  }

  /** 停父会话时取消全部未终态子任务 */
  async cancelChildren(parentSessionId: string): Promise<number> {
    const runs = await this.db.query<SubagentRow>(
      `WITH RECURSIVE descendants AS (
         SELECT id, 1 AS level FROM code_sessions WHERE parent_session_id = $1
         UNION ALL
         SELECT s.id, d.level + 1 FROM code_sessions s JOIN descendants d ON s.parent_session_id = d.id
       )
       SELECT r.* FROM code_subagent_runs r JOIN descendants d ON d.id = r.child_session_id
        WHERE r.status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        ORDER BY d.level, r.created_at, r.id`,
      [parentSessionId]
    );
    return this.cancelRuns(runs);
  }

  /** 只消费停止事务中标记的编排记录，重启后从尚未结清的标记恢复。 */
  async finishStoppedRuns(runIds?: string[]): Promise<void> {
    if (runIds?.length === 0) return;
    const rows = await this.db.query<SubagentRow>(
      `SELECT r.* FROM code_subagent_runs r JOIN code_sessions s ON s.id=r.child_session_id
        WHERE r.error_reason=ANY($2::text[]) AND r.status IN ('queued','running','waiting_approval','waiting_question')
          AND ($1::uuid[] IS NULL OR r.id=ANY($1)) ORDER BY s.depth, r.created_at, r.id`, [runIds ?? null, PENDING_SUBAGENT_STOPS]
    );
    for (const run of rows) {
      await this.cancelRun(run, '父会话已停止', false, undefined, false, true);
    }
  }

  private async cancelRuns(rows: SubagentRow[], advanceParent = false): Promise<number> {
    let canceled = 0;
    for (const run of rows) {
      if (await this.cancelRun(run, '父会话已停止', advanceParent)) canceled += 1;
    }
    return canceled;
  }

  /** 停单个子会话 */
  async cancelChildSession(childSessionId: string, alreadyStopped = false): Promise<boolean> {
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        ORDER BY created_at DESC LIMIT 1`,
      [childSessionId]
    );
    return rows[0] ? this.cancelRun(rows[0], alreadyStopped ? '父会话已停止' : '用户停止', true, undefined, alreadyStopped) : false;
  }

  /** Worker 掉线：所有活动子任务置中断，父会话置失败并写提示 */
  async onWorkerOffline(nodeId: string | null): Promise<void> {
    if (this.isPaused()) return;
    const rows = await this.db.query<SubagentRow>(
      `SELECT r.* FROM code_subagent_runs r
        JOIN code_sessions s ON s.id = r.child_session_id
        JOIN authorized_projects p ON p.id = s.project_id
       WHERE r.status IN ('running', 'waiting_approval', 'waiting_question')
         ${nodeId ? 'AND p.worker_node_id = $1' : ''}`,
      nodeId ? [nodeId] : []
    );
    for (const run of rows) {
      const updated = await this.interruptChildRun(run, '目标电脑掉线，子任务中断', false, nodeId);
      if (!updated) continue;
      await this.appendParentNotice(
        updated,
        `子任务《${run.title}》因目标电脑掉线中断`
      );
      await this.failWaitingParent(run.parent_session_id);
      this.broadcast(updated, updated.parent_session_id);
    }
  }

  /** 未收到任务或接收对账到期时，按当前输入结算子任务及父会话等待。 */
  async onSessionDispatchInterrupted(childSessionId: string, expiredClientMsgId?: string): Promise<void> {
    if (this.isPaused()) return;
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs WHERE child_session_id = $1
        AND status IN ('running', 'waiting_approval', 'waiting_question') ORDER BY created_at DESC LIMIT 1`,
      [childSessionId]
    );
    const run = rows[0];
    if (!run) return;
    if (expiredClientMsgId) {
      if (expiredClientMsgId === `subagent-run:${run.id}`) await this.settleExpiredChildReceipt(run);
      return;
    }
    const prepared = run.delegated_from?.dispatchPreparation;
    if (prepared && await this.requeueUnsentChild(run, `subagent-run:${run.id}`, '子任务准备未发布，等待补派', prepared.stopEpoch)) return;
    const reason = '本机没有该派发任务的接收记录';
    const updated = await this.interruptChildRun(run, reason, false);
    if (!updated) return;
    await this.appendParentNotice(updated, `子任务《${run.title}》已中断：${reason}`);
    // 该会话刚完成启动对账，子任务补派需等待 Hub 连接级对账完全放行。
    await this.maybeWakeParent(run.parent_session_id);
    this.broadcast(updated, run.parent_session_id);
  }

  async listSubagents(parentSessionId: string): Promise<CodeSubagentRunDto[]> {
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE parent_session_id = $1
        ORDER BY created_at ASC`,
      [parentSessionId]
    );
    return rows.map(toSubagentRunDto);
  }

  /**
   * R2/S-B10：按持久化起跑时间幂等结算 30 分钟超时子任务。
   */
  async expireTimedOutRuns(nowMs = Date.now()): Promise<number> {
    const cutoff = new Date(nowMs - this.limits.timeoutMs);
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE status IN ('running', 'waiting_approval', 'waiting_question')
          AND COALESCE(started_at, updated_at, created_at) < $1
        ORDER BY created_at ASC
        LIMIT 50`,
      [cutoff]
    );
    let expired = 0;
    const parents = new Set<string>();
    for (const run of rows) {
      if (await this.cancelRun(run, '子任务超过 30 分钟未完成，已超时取消', false, cutoff)) {
        expired += 1;
        parents.add(run.parent_session_id);
      }
    }
    for (const parentId of parents) {
      this.trackTask(this.dispatchReadyChildren(parentId)
        .then(() => this.maybeWakeParent(parentId))).catch(() => undefined);
    }
    return expired;
  }

  /** B2-1 S5：Hub 重启/Worker 上线后对账；不重复执行已完成子任务 */
  async reconcile(dispatchQueued = true): Promise<void> {
    if (this.isPaused()) return;
    await this.finishStoppedRuns();
    await this.reconcileOrphanedRunsForDispatch();
    await this.expireTimedOutRuns().catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        '重启对账扫描子任务超时失败'
      );
    });
    await this.reconcileAwaitedParents();

    // R8：补派所有仍有待发唤醒的父会话，不要求匹配最新批次标记。
    // 队首领取会等待同会话的在途项结清。
    const undelivered = await this.db.query<{ id: string }>(
      `SELECT DISTINCT s.id
         FROM code_sessions s
         JOIN code_send_queue q ON q.code_session_id = s.id
        WHERE q.client_msg_id LIKE 'subagent-wake:%'
          AND q.status = 'queued'
          AND s.status IN ('waiting_subagent', 'idle')
          AND NOT EXISTS (
            SELECT 1 FROM code_send_queue pending
             WHERE pending.code_session_id = s.id AND pending.status = 'sending'
          )
        ORDER BY s.id
        LIMIT 20`
    );
    for (const row of undelivered) {
      await this.requestDispatch?.(row.id).catch((err) => {
        this.logger.warn(
          {
            parentSessionId: row.id,
            err: err instanceof Error ? err.message : String(err),
          },
          '重启对账补发父会话唤醒失败'
        );
      });
    }
    if (dispatchQueued) await this.dispatchQueuedChildren();
  }

  async reconcileOrphanedRunsForDispatch(): Promise<void> {
    const stale = await this.db.query<SubagentRow & { receipt_expired: boolean }>(
      `SELECT r.*, COALESCE(m.dispatch_transport_state=$2 AND m.dispatch_close_reason='interrupted', FALSE) AS receipt_expired
       FROM code_subagent_runs r
        JOIN code_sessions s ON s.id = r.child_session_id
        LEFT JOIN code_messages m ON m.code_session_id=r.child_session_id AND m.client_msg_id='subagent-run:' || r.id
       WHERE (r.status IN ('running','waiting_approval','waiting_question') AND m.dispatch_transport_state=$2 AND m.dispatch_close_reason='interrupted'
                AND NOT COALESCE(r.error_reason=ANY($3::text[]), FALSE))
          OR (r.status='running' AND s.active_run_id IS NULL AND s.active_dispatch_seq IS NULL
              AND r.updated_at < NOW() - INTERVAL '2 minutes' AND NOT (r.id=ANY($1::uuid[])))
       ORDER BY receipt_expired DESC, r.updated_at, r.id LIMIT 20`, [[...this.preparingChildren], EXPIRED_DISPATCH_RECEIPT, PENDING_SUBAGENT_STOPS]
    );
    for (const run of stale) {
      if (run.receipt_expired) {
        await this.settleExpiredChildReceipt(run);
        continue;
      }
      const prepared = run.delegated_from?.dispatchPreparation;
      if (prepared) {
        // 保留已建目录供同一任务复用。只有精确输入证明未发布时才返还名额。
        if (await this.requeueUnsentChild(run, `subagent-run:${run.id}`, '子任务准备未发布，等待补派', prepared.stopEpoch, true)) continue;
      }
      const reason = prepared ? '子任务执行结果未知' : '子任务对账未找到运行快照';
      const updated = await this.interruptChildRun(run, reason, true);
      if (!updated) continue;
      if (prepared) await this.maybeWakeParent(run.parent_session_id);
      else await this.failWaitingParent(run.parent_session_id);
      this.broadcast(updated, updated.parent_session_id);
    }

  }

  /** 连接级对账期间只核对状态，等运行门打开后再按父会话补派。 */
  dispatchQueuedChildren(): Promise<void> {
    if (this.isPaused()) return Promise.resolve();
    if (this.workerHub.getOnlineNodeIds && this.workerHub.captureCodeDispatchConnectionForNode) {
      const nodes = this.workerHub.getOnlineNodeIds().filter((nodeId) =>
        Boolean(this.workerHub.captureCodeDispatchConnectionForNode!(nodeId)) &&
        (this.workerHub.isRunDispatchReadyForNode?.(nodeId) ?? true)
      );
      if (!nodes.length) return Promise.resolve();
      this.childScan ??= (async () => {
        for (const nodeId of nodes) {
          if (this.isPaused()) return;
          const stillReady = Boolean(this.workerHub.captureCodeDispatchConnectionForNode?.(nodeId)) &&
            (this.workerHub.isRunDispatchReadyForNode?.(nodeId) ?? true);
          if (!stillReady) continue;
          await this.scanQueuedChildren(nodeId);
        }
      })().finally(() => { this.childScan = null; });
      return this.childScan;
    }
    const nodeId = captureCodeDispatchConnection(this.workerHub)?.nodeId;
    if (!nodeId || this.workerHub.isRunDispatchReady?.() === false) return Promise.resolve();
    this.childScan ??= this.scanQueuedChildren(nodeId).finally(() => { this.childScan = null; });
    return this.childScan;
  }

  private async scanQueuedChildren(nodeId: string): Promise<void> {
    const cursor = this.childScanCursor?.nodeId === nodeId ? this.childScanCursor.parentId : null;
    const stillReady = () => this.workerHub.captureCodeDispatchConnectionForNode
      ? Boolean(this.workerHub.captureCodeDispatchConnectionForNode(nodeId) &&
          (this.workerHub.isRunDispatchReadyForNode?.(nodeId) ?? true))
      : captureCodeDispatchConnection(this.workerHub)?.nodeId === nodeId;
    const queuedParents = await this.db.query<{ parent_session_id: string }>(
      `SELECT DISTINCT r.parent_session_id FROM code_subagent_runs r
        JOIN code_sessions s ON s.id=r.parent_session_id JOIN authorized_projects p ON p.id=s.project_id
        WHERE r.status='queued' AND p.worker_node_id=$1 AND ($2::uuid IS NULL OR r.parent_session_id>$2)
          AND NOT COALESCE(r.error_reason = ANY($3::text[]), FALSE)
        ORDER BY r.parent_session_id LIMIT 20`, [nodeId, cursor, PENDING_SUBAGENT_STOPS]
    );
    for (const { parent_session_id } of queuedParents) {
      if (!stillReady()) return;
      this.childScanCursor = { nodeId, parentId: parent_session_id };
      await this.dispatchReadyChildren(parent_session_id).catch((err) => {
        this.logger.warn({ parentSessionId: parent_session_id, err }, '重启对账派发子任务失败');
      });
    }
    if (queuedParents.length < 20) this.childScanCursor = null;
  }

  /** 唤醒事务失败时保留 awaited，重连或下次定期对账会重新构建批次。 */
  private async reconcileAwaitedParents(): Promise<void> {
    const parents = await this.db.query<{ parent_session_id: string }>(
      `SELECT DISTINCT parent_session_id FROM code_subagent_runs WHERE awaited = TRUE`
    );
    const errors: unknown[] = [];
    for (const { parent_session_id } of parents) {
      await this.maybeWakeParent(parent_session_id).catch((error) => { errors.push(error); });
    }
    if (errors.length) throw errors[0];
  }

  private async dispatchOne(run: SubagentRow): Promise<boolean> {
    const childSessionId = run.child_session_id;
    const runClientMsgId = `subagent-run:${run.id}`;
    const perNode = typeof this.workerHub.captureCodeDispatchConnectionForNode === 'function';
    let targetNodeId: string | null = null;
    if (perNode) {
      const [nodeRow] = await this.db.query<{ worker_node_id: string }>(
        `SELECT p.worker_node_id FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id WHERE s.id=$1`,
        [childSessionId]
      );
      targetNodeId = nodeRow?.worker_node_id ?? null;
    }
    const resolveConnection = (): CodeDispatchConnection | null => perNode
      ? (targetNodeId ? this.workerHub.captureCodeDispatchConnectionForNode!(targetNodeId) : null)
      : captureCodeDispatchConnection(this.workerHub);
    const initialConnection = resolveConnection();
    if (!initialConnection) return false;
    let connection: CodeDispatchConnection = initialConnection;
    const sessionIds = await ancestorSessionIds(this.db, childSessionId);
    const reservation = await withCodeSessionDispatches(this.db, sessionIds, () => this.db.withTransaction(async (tx) => {
      const sessions = await lockSubagentAncestors(tx, sessionIds);
      const slot = sessions?.get(childSessionId);
      const ancestors = [...(sessions?.values() ?? [])].filter((entry) => entry.id !== childSessionId);
      if (!sessions?.has(run.parent_session_id) || !await subagentAncestorsAllowDispatch(tx, ancestors, run.parent_session_id)) return null;
      if (!slot || slot.status !== 'idle' || slot.worker_node_id !== connection.nodeId || codeDispatchBlocked(slot) ||
          slot.active_dispatch_seq !== null || slot.active_run_id || await hasPendingCodeTerminal(tx, childSessionId)) return null;
      const existing = await readCodeDispatchInput(tx, childSessionId, runClientMsgId);
      const stopEpochBefore = codeStopEpoch(slot);
      if (existing?.dispatch_close_reason) return null;
      if (existing?.dispatch_seq != null) {
        // 已分配世代的补派必须仍持有原水位与停止版本且确为未调用；否则不重发也不新建代际。
        const reusable = existing.dispatch_transport_state === 'not_called' && !existing.dispatch_run_id &&
          existing.dispatch_stop_epoch != null && String(existing.dispatch_stop_epoch) === stopEpochBefore &&
          String(slot.dispatch_seq) === String(existing.dispatch_seq);
        if (!reusable) {
          if (existing.dispatch_transport_state === 'not_called') {
            const frozenExisting = ContextExclusionSnapshotSchema.safeParse(existing.context_exclusion_snapshot);
            if (frozenExisting.success && contextExclusionIds(frozenExisting.data).length > 0) {
              const blocked = blockedContextDelivery(runClientMsgId, frozenExisting.data, 'CONTEXT_SCOPE_CHANGED');
              if (blocked) {
                await tx.query(`UPDATE code_messages SET context_delivery=$3::jsonb
                  WHERE code_session_id=$1 AND client_msg_id=$2
                    AND (context_delivery IS NULL OR context_delivery->>'state' IN ('pending','blocked','unknown'))
                    AND context_delivery->'notSubmittedToAssistant' IS NULL`,
                [childSessionId, runClientMsgId, JSON.stringify(blocked)]);
              }
            }
            await tx.query(`UPDATE code_subagent_runs SET error_reason=$2 WHERE id=$1 AND status='queued'
              AND NOT COALESCE(error_reason=ANY($3::text[]),FALSE)`, [run.id, 'CONTEXT_SCOPE_CHANGED', PENDING_SUBAGENT_STOPS]);
          }
          return null;
        }
      } else if (existing && existing.dispatch_transport_state != null &&
          !['unstarted', 'not_called'].includes(existing.dispatch_transport_state)) {
        return null;
      }
      const skill = slot.active_workflow_skill as WorkflowSkillId;
      const frozen = existing ? null : await freezeGeneratedContextExclusions(tx, slot, () => this.contextScopeSecret(), skill);
      const rawSnapshot = existing ? existing.context_exclusion_snapshot : frozen;
      const parsedSnapshot = rawSnapshot == null ? null : ContextExclusionSnapshotSchema.safeParse(rawSnapshot);
      if (parsedSnapshot && !parsedSnapshot.success) {
        await tx.query(`UPDATE code_subagent_runs SET error_reason='CONTEXT_EXCLUSION_UNSUPPORTED' WHERE id=$1 AND status='queued'
          AND NOT COALESCE(error_reason=ANY($2::text[]),FALSE)`, [run.id, PENDING_SUBAGENT_STOPS]);
        return null;
      }
      const contextExclusion: ContextExclusionSnapshot | null = parsedSnapshot?.success ? parsedSnapshot.data : null;
      let reservationSettingsKey: string | undefined;
      if (contextExclusionIds(contextExclusion).length > 0) {
        let scopeChanged = false;
        try {
          const scope = await loadContextScope(tx, childSessionId, this.contextScopeSecret());
          scopeChanged = scope.scopeKey !== contextExclusion!.scopeKey ||
            scope.nodeId !== connection.nodeId ||
            !connection.installId || scope.installId !== connection.installId;
          reservationSettingsKey = scope.settingsKey;
        } catch {
          scopeChanged = true;
        }
        const supported = connection.contextProtocol === 1 && Boolean(connection.receiptStoreId);
        if (scopeChanged || !supported) {
          // 子任务还没领取运行名额，先固定它看到的选择；无能力时保留队列项并稳定阻断，重连补派不重冻。
          const reason = scopeChanged ? 'CONTEXT_SCOPE_CHANGED' : 'CONTEXT_EXCLUSION_UNSUPPORTED';
          const delivery = blockedContextDelivery(runClientMsgId, contextExclusion, reason);
          await tx.query(`INSERT INTO code_messages (code_session_id,sender_type,workflow_skill,workflow_mode,content,
            client_msg_id,dispatch_transport_state,context_exclusion_snapshot,context_delivery)
            VALUES ($1,'owner',$2,$3,$4,$5,'unstarted',$6::jsonb,$7::jsonb)
            ON CONFLICT (code_session_id,client_msg_id) WHERE client_msg_id IS NOT NULL DO UPDATE
              SET context_exclusion_snapshot=COALESCE(code_messages.context_exclusion_snapshot,EXCLUDED.context_exclusion_snapshot),
                  context_delivery=CASE
                    WHEN code_messages.context_delivery IS NULL THEN EXCLUDED.context_delivery
                    WHEN code_messages.context_delivery->>'state' IN ('delivered','cancelled')
                      OR code_messages.context_delivery->'notSubmittedToAssistant' IS NOT NULL THEN code_messages.context_delivery
                    WHEN code_messages.context_delivery->>'state' IN ('pending','blocked','unknown')
                      THEN COALESCE(EXCLUDED.context_delivery, code_messages.context_delivery)
                    ELSE code_messages.context_delivery END`,
          [childSessionId, skill, slot.workflow_mode ?? 'nbot', run.prompt, runClientMsgId,
            JSON.stringify(contextExclusion), delivery ? JSON.stringify(delivery) : null]);
          await tx.query(`UPDATE code_subagent_runs SET error_reason=$2 WHERE id=$1 AND status='queued'
            AND NOT COALESCE(error_reason=ANY($3::text[]),FALSE)`, [run.id, reason, PENDING_SUBAGENT_STOPS]);
          return null;
        }
      }
      const [claimed] = await tx.query<SubagentRow>(
        `UPDATE code_subagent_runs SET status = 'running', started_at = COALESCE(started_at, NOW()),
            delegated_from = CASE WHEN delegated_from->'dispatchPreparation' IS NULL
              THEN COALESCE(delegated_from, '{}'::jsonb) ||
                jsonb_build_object('dispatchPreparation', jsonb_build_object('stopEpoch', $3::text))
              ELSE delegated_from END,
            error_reason = NULL, updated_at = NOW() WHERE id = $1 AND status = 'queued'
            AND NOT COALESCE(error_reason = ANY($2::text[]), FALSE) RETURNING *`, [run.id, PENDING_SUBAGENT_STOPS, codeStopEpoch(slot)]
      );
      return claimed ? { claimed, stopEpoch: codeStopEpoch(slot),
        ancestorEpochs: new Map(ancestors.map((entry) => [entry.id, codeStopEpoch(entry)])), contextExclusion, reservationSettingsKey,
        hadExistingInput: Boolean(existing) } : null;
    }));
    if (!reservation) return false;
    const { claimed, stopEpoch, ancestorEpochs, reservationSettingsKey, hadExistingInput } = reservation;
    let contextExclusion = reservation.contextExclusion;
    const runId = claimed.id;
    this.preparingChildren.add(runId);
    let child: CodeTurnSessionRow | null = null;
    let createdWorktree: { path: string; branch: string } | null = null;
    let phase: 'prepare' | 'beforeSend' = 'prepare';
    let publishedSeq: string | null = null;
    const discardUnusedWorktree = async (worktree: { path: string; branch: string }) => {
      // 若冻结 scope 对应的正是这个工作副本，保留目录供同一任务补派，避免删后换 cwd 静默重放。
      if (contextExclusion && contextExclusionIds(contextExclusion).length > 0) {
        const currentScope = await loadContextScope(this.db, childSessionId, this.contextScopeSecret()).catch(() => null);
        if (currentScope?.scopeKey === contextExclusion.scopeKey) return;
      }
      await this.removeUnusedWorktree(childSessionId, worktree);
    };
    try {
      child = await this.loadSession(childSessionId);
      if (!child) {
        await this.failRun(claimed, '子会话不存在');
        return false;
      }
      // B2-6：子会话默认继承父会话当前有效目录（父在 worktree 时也随之可见）
      const parent = await this.loadSession(claimed.parent_session_id);
      const basePath = parent
        ? await resolveSessionWorkdir(this.db, parent.id).catch(
            () => parent.project_abs_path
          )
        : child.project_abs_path;
      if (parent) {
        child = { ...child, project_abs_path: basePath };
      }
      // B2-6：reviewer 审查目标优先；越界在创建时已拒绝
      if (claimed.role === 'reviewer' && claimed.review_of_session_id) {
        const target = await this.loadSession(claimed.review_of_session_id);
        if (target) {
          const targetCwd = await resolveSessionWorkdir(
            this.db,
            target.id
          ).catch(() => target.project_abs_path);
          child = { ...child, project_abs_path: targetCwd };
        }
      }
      // B2-6：可写子任务自动隔离；失败由 helper 回退父目录并写提示
      if (claimed.writable && claimed.role !== 'reviewer') {
        const worktree = await createSessionWorktree({
          db: this.db,
          workerHub: this.workerHub,
          sessionId: child.id,
          repoPath: basePath,
          runId,
        });
        if (
          worktree.status === 'ready' &&
          worktree.created &&
          worktree.path &&
          worktree.branch
        ) {
          createdWorktree = { path: worktree.path, branch: worktree.branch };
        }
        if (worktree.status === 'failed') {
          await this.appendParentNotice(
            claimed,
            `子任务《${claimed.title}》隔离目录创建失败，已回退主目录运行（未隔离）：${worktree.error ?? '未知原因'}`
          );
        }
        const refreshed = await this.loadSession(child.id);
        if (refreshed) child = refreshed;
      }
      if (!hadExistingInput && contextExclusion && contextExclusionIds(contextExclusion).length > 0) {
        // 首次派发尚未落消息行：冻结范围以实际 worktree/cwd 为准，后续补派固定复用这份快照。
        const refreshedSnapshot = await withCodeSessionDispatches(this.db, sessionIds, () => this.db.withTransaction(async (tx) => {
          const lockedSessions = await lockSubagentAncestors(tx, sessionIds);
          const lockedSlot = lockedSessions?.get(childSessionId);
          if (!lockedSlot) return null;
          return freezeGeneratedContextExclusions(tx, lockedSlot, () => this.contextScopeSecret(),
            lockedSlot.active_workflow_skill as WorkflowSkillId);
        }));
        contextExclusion = refreshedSnapshot;
      }
      const runPrompt =
        claimed.role === 'reviewer'
          ? buildReviewerPrompt(claimed.prompt, child.project_abs_path)
          : claimed.prompt;
      const payload = await buildCodeRunTurnPayload(this.db, child, {
        content: runPrompt,
        workflowSkill: child.active_workflow_skill,
        attachments: [],
        clientMsgId: runClientMsgId,
        mcpServers: buildCodeMcpServers(this.mcp, child.id, runClientMsgId),
        contextExclusion,
      });
      const prepared = child;
      phase = 'beforeSend';
      if (perNode) {
        // 准备期间可能换线：最终发布与发送须绑定目标节点当前同一连接代。
        const fresh = resolveConnection();
        if (!fresh || fresh.nodeId !== targetNodeId) throw new Error('子任务所属电脑连接已变更');
        if (this.workerHub.isRunDispatchReadyForNode && targetNodeId &&
            !this.workerHub.isRunDispatchReadyForNode(targetNodeId)) {
          throw new Error('子任务所属电脑尚未就绪');
        }
        connection = fresh;
      }
      const dispatched = await withCodeSessionDispatches(this.db, sessionIds, async () => {
        const published = await this.db.withTransaction(async (tx) => {
          const sessions = await lockSubagentAncestors(tx, sessionIds);
          const slot = sessions?.get(childSessionId);
          if (!slot || codeStopEpoch(slot) !== stopEpoch) return null;
          if (slot.status !== 'idle' || slot.active_dispatch_seq !== null || slot.active_run_id ||
              slot.worker_node_id !== connection.nodeId || codeDispatchBlocked(slot) ||
              await hasPendingCodeTerminal(tx, childSessionId)) throw new Error('子会话暂不可派发');
          const [locked] = await tx.query<{ status: string }>(
            `SELECT status FROM code_subagent_runs WHERE id = $1 AND NOT COALESCE(error_reason = ANY($2::text[]), FALSE) FOR UPDATE`, [runId, PENDING_SUBAGENT_STOPS]
          );
          if (locked?.status !== 'running') return null;
          const ancestors = [...(sessions?.values() ?? [])].filter((entry) => entry.id !== childSessionId);
          if (ancestors.some((entry) => codeStopEpoch(entry) !== ancestorEpochs.get(entry.id)) ||
              !await subagentAncestorsAllowDispatch(tx, ancestors, run.parent_session_id)) {
            // 已占名额但尚未发布。级联标记由停止对账消费，其余预占由读回返还。
            throw new Error('祖先会话的停止资格已变化');
          }
          if (contextExclusion && contextExclusionIds(contextExclusion).length &&
              (connection.contextProtocol !== 1 || !connection.receiptStoreId)) {
            throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
          }
          const [pendingQuestion] = await tx.query(
            `SELECT id FROM code_questions WHERE code_session_id = $1 AND status = 'pending' LIMIT 1`, [childSessionId]
          );
          const current = await this.loadSession(childSessionId, tx);
          if (pendingQuestion || !current || !sameCodeTurnSettings(prepared, current) ||
              payload.cwd !== await resolveSessionWorkdir(tx, childSessionId) ||
              payload.permissionMode !== await resolveEffectivePermission(tx, childSessionId)) {
            throw new Error('子会话派发设置已变化');
          }
          const messageDelivery = initialContextDelivery(runClientMsgId, contextExclusion,
            { supported: true, scopeChanged: false });
          await tx.query(
            `INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode, content,
                    client_msg_id, dispatch_stop_epoch, dispatch_transport_state, dispatch_changed_at,
                    context_exclusion_snapshot, context_delivery)
             VALUES ($1, 'owner', $2, $3, $4, $5, $6, 'unstarted', NOW(), $7::jsonb, $8::jsonb)
             ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO UPDATE
               SET context_exclusion_snapshot=COALESCE(code_messages.context_exclusion_snapshot,EXCLUDED.context_exclusion_snapshot),
                   context_delivery=CASE
                     WHEN code_messages.context_delivery IS NULL THEN EXCLUDED.context_delivery
                     WHEN code_messages.context_delivery->>'state' IN ('delivered','cancelled')
                       OR code_messages.context_delivery->'notSubmittedToAssistant' IS NOT NULL THEN code_messages.context_delivery
                     WHEN code_messages.context_delivery->>'state' IN ('pending','blocked','unknown')
                       THEN COALESCE(EXCLUDED.context_delivery, code_messages.context_delivery)
                     ELSE code_messages.context_delivery END`,
            [childSessionId, prepared.active_workflow_skill, prepared.workflow_mode ?? 'nbot', runPrompt, runClientMsgId, stopEpoch,
              contextExclusion ? JSON.stringify(contextExclusion) : null,
              messageDelivery ? JSON.stringify(messageDelivery) : null]
          );
          const input = await readCodeDispatchInput(tx, childSessionId, runClientMsgId);
          if (!input) return null;
          // 最终发布事务内以权威输入与最新范围终检；身份或目录变化不发布，回滚后返还预占。
          await assertFrozenContextDispatch(tx, slot, input.context_exclusion_snapshot, connection, {
            payload, secret: () => this.contextScopeSecret(), stopEpoch, settingsKey: reservationSettingsKey,
          });
          const seq = await publishCodeDispatch(tx, childSessionId, runClientMsgId, stopEpoch, connection.receiptStoreId);
          return { seq, frame: codeRunFrame(payload, connection, seq, stopEpoch) };
        });
        if (!published) return false;
        publishedSeq = published.seq;
        const sent = sendToCapturedWorker(this.workerHub, connection, { type: 'code.run_turn', payload: published.frame });
        if (!sent) {
          await this.db.withTransaction(async (tx) => {
            await lockCodeDispatchSlot(tx, childSessionId);
            await markCodeDispatchNotCalled(tx, childSessionId, runClientMsgId, published.seq, stopEpoch, true);
            // 保留原输入与冻结快照，后续补派按原停止版本/水位复用，不再按当前偏好重新冻结。
            await tx.query(`UPDATE code_subagent_runs SET status = 'queued', started_at = NULL,
                error_reason = 'WORKER_OFFLINE_BEFORE_SEND', updated_at = NOW() WHERE id = $1 AND status = 'running'
                AND NOT COALESCE(error_reason = ANY($2::text[]), FALSE)`, [runId, PENDING_SUBAGENT_STOPS]);
          });
          return false;
        }
        await recordCodeDispatchInvoked(this.db, childSessionId, runClientMsgId, published.seq, stopEpoch);
        return true;
      });
      if (!dispatched) {
        if (createdWorktree) await discardUnusedWorktree(createdWorktree);
        return false;
      }
      this.broadcast(claimed, claimed.parent_session_id);
      return true;
    } catch (err) {
      const message =
        err instanceof Error ? redactSensitiveText(err.message).slice(0, 1000) : '派发失败';
      if (publishedSeq !== null) {
        // 已调用传输，保留运行名额与输入，由 Worker 终态或对账结算。
        this.logger.warn(
          { parentSessionId: run.parent_session_id, runId, errorDetail: message },
          '子任务发送结果待确认'
        );
        return true;
      }
      if (phase === 'beforeSend') {
        // 提交响应丢失不能证明事务已回滚。读回失败同样保留名额和目录，等待后续对账。
        const requeued = await this.requeueUnsentChild(claimed, runClientMsgId, message, stopEpoch).catch(() => false);
        if (!requeued) {
          this.logger.warn({ parentSessionId: run.parent_session_id, runId, errorDetail: message }, '子任务发布结果待对账');
          return true;
        }
        if (createdWorktree && child) {
          await discardUnusedWorktree(createdWorktree).catch(
            () => undefined
          );
        }
        this.logger.warn(
          {
            parentSessionId: run.parent_session_id,
            runId: run.id,
            errorDetail: message,
            requeued,
          },
          '子任务发送失败，已退回队列等待补派'
        );
        return false;
      }
      // R6：读取目录/构造载荷等前置失败也必须释放运行名额，绝不把 run 留在 running。
      const current = await this.db
        .query<{ status: string }>(
          `SELECT status FROM code_subagent_runs WHERE id = $1`,
          [runId]
        )
        .catch(() => []);
      if (current[0]?.status === 'running') {
        await this.failRun(claimed, `派发准备失败：${message}`).catch(
          () => undefined
        );
      }
      if (createdWorktree && child) {
        await discardUnusedWorktree(createdWorktree).catch(
          () => undefined
        );
      }
      this.logger.warn(
        { parentSessionId: run.parent_session_id, runId: run.id, errorDetail: message },
        '子任务派发失败'
      );
      return false;
    } finally {
      this.preparingChildren.delete(runId);
    }
  }

  /** R7/E-B09：确定未下发的子任务回退 queued，并原子清理会话状态与未发出消息 */
  private async requeueUnsentChild(
    run: SubagentRow,
    clientMsgId: string,
    reason: string,
    stopEpoch: string,
    requireStale = false
  ): Promise<boolean> {
    const updated = await withCodeSessionDispatch(this.db, run.child_session_id, () => this.db.withTransaction(async (tx) => {
      if (requireStale && this.preparingChildren.has(run.id)) return null;
      const slot = await lockCodeDispatchSlot(tx, run.child_session_id);
      if (!slot || codeStopEpoch(slot) !== stopEpoch || codeStopPending(slot) || slot.status === 'aborted') return null;
      const [current] = await tx.query(
        `SELECT id FROM code_subagent_runs WHERE id=$1 AND child_session_id=$2 AND status='running'
          AND NOT COALESCE(error_reason = ANY($3::text[]), FALSE)
          AND (NOT $4::boolean OR updated_at < NOW() - INTERVAL '2 minutes') FOR UPDATE`,
        [run.id, run.child_session_id, PENDING_SUBAGENT_STOPS, requireStale]
      );
      if (!current) return null;
      const input = await readCodeDispatchInput(tx, run.child_session_id, clientMsgId);
      if (input && (input.dispatch_close_reason || input.dispatch_run_id ||
          !['unstarted', 'not_called'].includes(input.dispatch_transport_state ?? ''))) return null;
      if (slot.active_dispatch_seq != null || slot.active_run_id || slot.active_dispatch_client_msg_id) return null;
      if (requireStale && slot.worktree_status === 'creating') {
        // Hub 在创建期间退出。允许 helper 按原有 worktree 身份重新检查或创建。
        await tx.query(`UPDATE code_sessions SET worktree_status='none' WHERE id=$1`, [run.child_session_id]);
      }
      if (String(slot.dispatch_seq) === '0' && slot.active_dispatch_seq === null && slot.status === 'running') {
        await tx.query("UPDATE code_sessions SET status = 'idle', updated_at = NOW() WHERE id = $1", [run.child_session_id]);
      }
      const rows = await tx.query<SubagentRow>(
        `UPDATE code_subagent_runs
            SET status = 'queued', error_reason = $2, started_at = NULL,
                updated_at = NOW()
          WHERE id = $1 AND status = 'running'
          RETURNING *`,
        [run.id, reason.slice(0, 1000)]
      );
      // 已存在输入与冻结快照必须保留，补派按原身份校验水位/停止版本后复用。
      return rows[0] ?? null;
    }));
    if (updated) this.broadcast(updated, updated.parent_session_id);
    return Boolean(updated);
  }

  /** R2/E-B09：取消竞态中刚创建但未使用的 worktree 尽量回收，失败保留状态 */
  private async removeUnusedWorktree(
    sessionId: string,
    worktree: { path: string; branch: string }
  ): Promise<void> {
    const rows = await this.db.query<{
      project_abs_path: string;
      worker_node_id: string;
      worktree_base_path: string | null;
      worktree_base_ref: string | null;
      worktree_base_branch: string | null;
    }>(
      `SELECT p.abs_path AS project_abs_path, p.worker_node_id, s.worktree_base_path,
              s.worktree_base_ref, s.worktree_base_branch
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [sessionId]
    );
    const row = rows[0];
    if (!row) return;
    // R8-ENG-6：回收与全量授权快照/撤权共享安装级串行门控与授权版本，避免旧快照复装已清理目录。
    await withCodeNodeAuthorization(this.db, row.worker_node_id, async () => {
      try {
        const connection = this.workerHub.captureCodeControlConnectionForNode
          ? this.workerHub.captureCodeControlConnectionForNode(row.worker_node_id)
          : this.workerHub.captureCodeControlConnection?.() ?? null;
        const version = this.workerHub.beginAuthorizationDirectoryChange?.(row.worker_node_id);
        const params = {
          repoPath: row.worktree_base_path ?? row.project_abs_path,
          worktreePath: worktree.path,
          branch: worktree.branch,
          baseRef: row.worktree_base_ref ?? '',
          baseBranch: row.worktree_base_branch ?? 'HEAD',
          sessionId,
          ...(version !== undefined ? { authorizationVersion: version } : {}),
        };
        const result = this.workerHub.callWorkerRpcForNode
          ? await this.workerHub.callWorkerRpcForNode<{
              removed: boolean;
              kept?: boolean;
              reasons?: string[];
              authorizedDirs?: unknown;
            }>(row.worker_node_id, 'worktree.remove', params, 30_000, connection?.identity)
          : await this.workerHub.callWorkerRpc<{
              removed: boolean;
              kept?: boolean;
              reasons?: string[];
              authorizedDirs?: unknown;
            }>('worktree.remove', params, 30_000);
        this.workerHub.completeAuthorizationDirectoryChange?.(row.worker_node_id, connection, result.authorizedDirs);
        await this.db.query(
          `UPDATE code_sessions
              SET worktree_status = $2, worktree_error = $3,
                  worktree_last_checked_at = NOW(), updated_at = NOW()
            WHERE id = $1`,
          [
            sessionId,
            result.removed ? 'removed' : 'cleanup_failed',
            result.removed
              ? null
              : (result.reasons ?? ['未使用的隔离目录回收失败']).join('；'),
          ]
        );
      } catch {
        // 回收失败只保留状态，不影响取消结果
      }
    });
  }

  private async settleChild(
    run: SubagentRow,
    terminalKind?: 'done' | 'error',
    options: { turnEnded?: boolean; terminalRunId?: string | null; terminalSeq?: string | null } = {}
  ): Promise<void> {
    const result = await withCodeSessionDispatch(this.db, run.child_session_id, () => this.db.withTransaction(async (tx) => {
      const child = await lockCodeDispatchSlot(tx, run.child_session_id);
      if (!child || codeStopPending(child)) return null;
      // 精确输入已按接收超期封口时执行结果未知，统一交回过期结算判定；
      // 即使收到迟到终态也不能按 done/failed 标成已完成或已安全停止。
      const input = await readCodeDispatchInput(tx, run.child_session_id, `subagent-run:${run.id}`);
      if (input?.dispatch_close_reason === 'interrupted' && input.dispatch_transport_state === EXPIRED_DISPATCH_RECEIPT) {
        return { expired: true as const };
      }
      if (await this.hasPendingSettlementWork(tx, run.child_session_id, options)) return null;
      const [current] = await tx.query('SELECT id FROM code_subagent_runs WHERE id = $1 AND NOT COALESCE(error_reason = ANY($2::text[]), FALSE) FOR UPDATE',
        [run.id, PENDING_SUBAGENT_STOPS]);
      if (!current) return null;
      if (options.terminalRunId && !(await this.isLatestTerminalRun(tx, run.child_session_id, options.terminalRunId, options.terminalSeq))) {
        return null;
      }
      const kind = terminalKind ?? (child.status === 'failed' ? 'error' : 'done');
      const message = await this.loadTerminalMessage(tx, run.child_session_id, kind, child.dispatch_seq, options.terminalRunId, options.terminalSeq);
      const summary = kind === 'done' ? (message?.content ?? '').slice(0, 4000) : null;
      const errorReason = kind === 'error' ? (message?.content ?? '子任务执行失败').slice(0, 2000) : null;
      const status: CodeSubagentStatus = kind === 'done' ? 'done' : 'failed';
      const verdict = run.role === 'reviewer' ? parseReviewerVerdict(summary) : null;
      const [updated] = await tx.query<SubagentRow>(
        `UPDATE code_subagent_runs
            SET status = $2, result_summary = COALESCE($3, result_summary),
                error_reason = $4, verdict = $5, ended_at = NOW(), updated_at = NOW()
          WHERE id = $1
            AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
          RETURNING *`,
        [run.id, status, summary, errorReason, verdict]
      );
      return updated ? { updated, status, summary, errorReason } : null;
    }));
    if (result && 'expired' in result) {
      // 已释放子会话 G 门后再进入父子双会话过期结算，避免重入锁。
      await this.settleExpiredChildReceipt(run);
      return;
    }
    if (!result) return;
    const { updated, status, summary, errorReason } = result;
    const tag = reviewTag(updated);
    await this.appendParentNotice(
      updated,
      status === 'done'
        ? `子任务《${updated.title}》已完成${tag}${summary ? `：${summary.slice(0, 500)}` : ''}`
        : `子任务《${updated.title}》失败${tag}：${errorReason ?? '未知原因'}`
    );
    this.broadcast(updated, updated.parent_session_id);
    this.clientHub.broadcastToRole('owner', 'code.subagent.completed', {
      parentSessionId: updated.parent_session_id,
      childSessionId: updated.child_session_id,
      status,
      summary: summary ?? errorReason,
    });
    await this.dispatchReadyChildren(updated.parent_session_id);
    await this.maybeWakeParent(updated.parent_session_id);
  }

  /** 终态身份按 runId 点查，高水位和停止版本淘汰迟到的结算。 */
  private async isLatestTerminalRun(tx: DbTx, sessionId: string, terminalRunId: string, terminalSeq?: string | null): Promise<boolean> {
    const [terminal] = await tx.query<{ current: boolean }>(
      `SELECT (r.dispatch_seq IS NULL OR r.dispatch_seq = s.dispatch_seq)
          AND (m.dispatch_stop_epoch IS NULL OR m.dispatch_stop_epoch = COALESCE(s.dispatch_stop_epoch, 0))
          AND ($3::bigint IS NULL OR r.terminal_seq = $3) AS current
        FROM code_turn_runs r JOIN code_sessions s ON s.id = r.code_session_id
        LEFT JOIN code_messages m ON m.code_session_id = r.code_session_id AND m.client_msg_id = r.client_msg_id
        WHERE r.code_session_id = $1 AND r.run_id = $2`, [sessionId, terminalRunId, terminalSeq ?? null]
    );
    // 历史无持久终态游标的内部回调保留原转接行为。
    return terminal ? terminal.current === true : terminalSeq == null;
  }

  private async loadTerminalMessage(tx: DbTx, sessionId: string, kind: 'done' | 'error', dispatchSeq: number | string,
    terminalRunId?: string | null, terminalSeq?: string | null): Promise<{ content: string } | undefined> {
    if (terminalRunId || terminalSeq || BigInt(dispatchSeq) > 0n) {
      const [message] = terminalRunId
        ? await tx.query<{ content: string }>(
          `SELECT m.content FROM code_turn_runs r JOIN code_messages m ON m.id = r.terminal_message_id
            WHERE r.code_session_id = $1 AND r.run_id = $2 AND ($3::bigint IS NULL OR r.terminal_seq = $3)`,
          [sessionId, terminalRunId, terminalSeq ?? null]
        )
        : await tx.query<{ content: string }>(
          `SELECT result.content FROM code_messages input
            JOIN code_turn_runs r ON r.code_session_id = input.code_session_id AND r.run_id = input.dispatch_run_id
            JOIN code_messages result ON result.id = r.terminal_message_id
            WHERE input.code_session_id = $1 AND input.dispatch_seq = $2 AND input.dispatch_transport_state IS NOT NULL`,
          [sessionId, dispatchSeq]
        );
      if (message || terminalSeq || !terminalRunId) return message;
      const [legacy] = await tx.query<{ content: string }>(
        `SELECT NULLIF(payload->>'content', '') AS content FROM code_session_events
          WHERE code_session_id = $1 AND run_id = $2 AND kind IN ('done', 'error') AND payload->>'terminalApplied' = 'true'
          ORDER BY seq DESC LIMIT 1`, [sessionId, terminalRunId]
      );
      return legacy;
    }
    const [legacy] = await tx.query<{ content: string }>(
      `SELECT content FROM code_messages WHERE code_session_id = $1 AND sender_type = $2 ORDER BY created_at DESC LIMIT 1`,
      [sessionId, kind === 'done' ? 'agent' : 'system']
    );
    return legacy;
  }

  /** 有效阻断证明已在事务内终结自动子任务：提交后广播并推进兄弟派发/父会话唤醒。 */
  public async onBlockedProofRun(runId: string): Promise<void> {
    if (this.isPaused()) return;
    const rows = await this.db.query<SubagentRow>('SELECT * FROM code_subagent_runs WHERE id=$1', [runId]);
    const run = rows[0];
    if (!run || run.status !== 'failed' ||
        !['CONTEXT_EXCLUSION_UNSUPPORTED', 'CONTEXT_SCOPE_CHANGED'].includes(run.error_reason ?? '')) return;
    this.broadcast(run, run.parent_session_id);
    this.clientHub.broadcastToRole('owner', 'code.subagent.completed', {
      parentSessionId: run.parent_session_id,
      childSessionId: run.child_session_id,
      status: 'failed',
      summary: run.error_reason,
    });
    await this.dispatchReadyChildren(run.parent_session_id);
    await this.maybeWakeParent(run.parent_session_id);
  }

  private async maybeWakeParent(parentSessionId: string): Promise<void> {
    await this.withParentLock(parentSessionId, () =>
      this.maybeWakeParentLocked(parentSessionId)
    );
  }

  private async maybeWakeParentLocked(
    parentSessionId: string
  ): Promise<void> {
    if (this.isPaused()) return;
    let toIdle = false;
    let shouldDispatch = false;
    try {
      const outcome = await withCodeSessionDispatch(this.db, parentSessionId, () => this.db.withTransaction(async (tx) => {
        // R6/S-B11：锁定父会话后在同一事务内完成批次结算、汇总入队与标记清零
        const parent = await lockCodeDispatchSlot(tx, parentSessionId);
        if (!parent || parent.active_run_id || parent.active_dispatch_seq !== null ||
            String(parent.dispatch_stop_epoch ?? 0) !== String(parent.dispatch_stop_ack_epoch ?? 0) ||
            ['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required'].includes(parent.recovery_status ?? '')) {
          return { action: 'skip' as const };
        }
        if (parent.status !== 'waiting_subagent' && parent.status !== 'idle') {
          return { action: 'skip' as const };
        }
        const pendingRows = await tx.query<{ cnt: string | number }>(
          `SELECT COUNT(*) AS cnt FROM code_subagent_runs
            WHERE parent_session_id = $1 AND awaited = TRUE
              AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
          [parentSessionId]
        );
        if (Number(pendingRows[0]?.cnt ?? 0) > 0) {
          return { action: 'skip' as const };
        }
        // R2/S-B12：本层仍有用户追问排队时先派发，队列耗尽后再汇总；
        // 唤醒自身的队列项不重复算作追问，避免旧批次唤醒挡住新批次。
        const queued = await tx.query<{ id: string }>(
          `SELECT id FROM code_send_queue
            WHERE code_session_id = $1 AND status IN ('queued', 'sending')
              AND client_msg_id NOT LIKE 'subagent-wake:%'
            LIMIT 1`,
          [parentSessionId]
        );
        if (queued[0]) {
          const idled = await tx.query<{ id: string }>(
            `UPDATE code_sessions SET status = 'idle', updated_at = NOW()
              WHERE id = $1 AND status = 'waiting_subagent'
              RETURNING id`,
            [parentSessionId]
          );
          return {
            action: 'dispatch' as const,
            toIdle: Boolean(idled[0]),
          };
        }
        const runs = await tx.query<SubagentRow>(
          `SELECT * FROM code_subagent_runs
            WHERE parent_session_id = $1 AND awaited = TRUE
              AND status IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
            ORDER BY created_at ASC`,
          [parentSessionId]
        );
        if (runs.length === 0) return { action: 'skip' as const };
        const batchRunIds = runs.map((run) => run.id);
        const clientMsgId = `subagent-wake:${this.batchHash(batchRunIds)}`;
        const summary = runs
          .map((run) => {
            const result =
              run.status === 'done'
                ? run.result_summary?.slice(0, 800) ?? '已完成'
                : `未完成（${run.status}）：${run.error_reason ?? '无详情'}`;
            return `- 《${run.title}》${reviewTag(run)}${
              run.worktree_fallback ? '（未隔离，已回退主目录）' : ''
            }${result}`;
          })
          .join('\n');
        const prompt = `以下是子任务结果，请向用户总结并继续原任务；不要重复执行已完成的子任务。\n\n${summary}`;
        const notice = `子任务已全部结束，正在唤醒父会话；\n${summary}`;
        // R7：各批次唤醒各自保留在队列中按 FIFO 依次送达，绝不取消尚未送达的旧批次。
        await tx.query(
          `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
           VALUES ($1, 'system', $2, $3)
           ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
          [parentSessionId, notice, clientMsgId]
        );
        // R5/S-B11：唤醒走可靠队列；此处只入队，送达由 Worker 回执/真实运行记录确认。
        const snapshot = await freezeGeneratedContextExclusions(tx, parent, () => this.contextScopeSecret(), parent.active_workflow_skill as WorkflowSkillId);
        let delivery = null;
        if (snapshot && contextExclusionIds(snapshot).length) {
          let scopeChanged = false;
          try {
            scopeChanged = (await loadContextScope(tx, parent.id, this.contextScopeSecret())).scopeKey !== snapshot.scopeKey;
          } catch {
            scopeChanged = true;
          }
          const connection = this.workerHub.captureCodeDispatchConnectionForNode
            ? this.workerHub.captureCodeDispatchConnectionForNode(parent.worker_node_id)
            : captureCodeDispatchConnection(this.workerHub);
          delivery = initialContextDelivery(clientMsgId, snapshot, {
            supported: connection?.contextProtocol === 1 && Boolean(connection.receiptStoreId), scopeChanged,
          });
        }
        await tx.query(
          `INSERT INTO code_send_queue
             (code_session_id, client_msg_id, content, workflow_skill, attachments, position, context_exclusion_snapshot, context_delivery)
           VALUES ($1, $2, $3, $4, '[]'::jsonb,
                   COALESCE((SELECT MAX(position) FROM code_send_queue WHERE code_session_id = $1), 0) + 1, $5::jsonb, $6::jsonb)
           ON CONFLICT (code_session_id, client_msg_id) DO NOTHING`,
          [parentSessionId, clientMsgId, prompt, parent.active_workflow_skill, snapshot ? JSON.stringify(snapshot) : null,
            delivery ? JSON.stringify(delivery) : null]
        );
        // 只结清本批精确子任务，绝不清掉新一批的 awaited。
        await tx.query(
          `UPDATE code_subagent_runs
              SET awaited = FALSE, updated_at = NOW()
            WHERE id = ANY($1::uuid[]) AND awaited = TRUE`,
          [batchRunIds]
        );
        await tx.query(
          `UPDATE code_sessions
              SET wake_summary_written_at = NOW(),
                  wake_delivered_at = NULL,
                  wake_client_msg_id = $2,
                  status = CASE WHEN status = 'waiting_subagent' THEN 'idle' ELSE status END,
                  updated_at = NOW()
            WHERE id = $1`,
          [parentSessionId, clientMsgId]
        );
        return {
          action: 'wake' as const,
          toIdle: parent.status === 'waiting_subagent',
        };
      }));
      if (outcome.action === 'skip') return;
      toIdle = outcome.toIdle;
      shouldDispatch = true;
    } catch (err) {
      this.logger.warn(
        {
          parentSessionId,
          errorDetail: redactSensitiveText(err instanceof Error ? err.message : String(err)),
        },
        '父会话唤醒失败'
      );
      throw err;
    }
    if (toIdle) {
      this.broadcastStatus(parentSessionId, 'idle');
    }
    if (shouldDispatch) {
      await this.requestDispatch?.(parentSessionId).catch(() => undefined);
    }
  }

  private async cancelRun(run: SubagentRow, reason: string, advanceParent = true, timedOutBefore?: Date,
    alreadyStopped = false, consumeStopMarker = false): Promise<boolean> {
    const childId = run.child_session_id;
    // 取消和起跑都以持久停止版本与子任务行状态为准。
    const updated = await withCodeSessionDispatch(this.db, childId, async () => {
      const result = await this.db.withTransaction(async (tx) => {
        const slot = await lockCodeDispatchSlot(tx, childId);
      if (!slot || (alreadyStopped && slot.status !== 'aborted')) return null;
        const [current] = await tx.query<SubagentRow>(
          `SELECT * FROM code_subagent_runs WHERE id = $1
            AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
            AND ($2::timestamptz IS NULL OR (status <> 'queued' AND COALESCE(started_at, updated_at, created_at) < $2))
            FOR UPDATE`, [run.id, timedOutBefore ?? null]
        );
        if (!current) return null;
        if (consumeStopMarker && !PENDING_SUBAGENT_STOPS.includes(current.error_reason ?? '')) return null;
        if (timedOutBefore && (await readCodeDispatchInput(tx, childId, `subagent-run:${run.id}`))?.dispatch_transport_state === EXPIRED_DISPATCH_RECEIPT) {
          return null;
        }
        const direct = consumeStopMarker ? current.error_reason === PENDING_DIRECT_SUBAGENT_STOP : advanceParent;
        const status = timedOutBefore ? 'timeout' : 'canceled';
        const [changed] = await tx.query<SubagentRow>(
          `UPDATE code_subagent_runs SET status = $2, error_reason = $3, ended_at = NOW(), updated_at = NOW()
            WHERE id = $1 RETURNING *`, [run.id, status, reason]
        );
        const stopped = consumeStopMarker ? direct || slot.status === 'aborted' : alreadyStopped;
        const stop = stopped ? null : await writeCodeDispatchStop(tx, childId, true);
        if (!stopped && !stop) return null;
        const canceled = await tx.query<CodeStopResult['canceledQueue'][number]>(
          `UPDATE code_send_queue SET status = 'canceled', error = $2, lease_token = NULL,
              lease_transport_state = NULL, lease_mode = NULL, updated_at = NOW()
            WHERE code_session_id = $1 AND (($3::boolean AND status = 'queued') OR id = ANY($4::uuid[]))
            RETURNING id, client_msg_id, run_id, error`,
          [childId, reason, !direct || Boolean(timedOutBefore), stop?.canceledQueue.map(({ id }) => id) ?? []]
        );
        return { run: changed, stop, canceled, advanceParent: direct };
      });
      if (result?.stop) {
        if (this.workerHub.sendDispatchStop) this.workerHub.sendDispatchStop(result.stop);
        else sendCodeDispatchStop(this.workerHub, result.stop);
      }
      return result;
    });
    if (!updated) return false;
    const { stop } = updated;
    for (const item of updated.canceled) {
      this.clientHub.broadcastToRole('owner', 'code.queue.updated', {
        sessionId: childId, itemId: item.id, clientMsgId: item.client_msg_id,
        status: 'canceled', runId: item.run_id, error: item.error,
      });
    }
    if (stop) await this.onSessionAborted?.(childId, stop.abortedApprovalIds, stop.closedQuestionIds);
    await this.appendParentNotice(updated.run, timedOutBefore
      ? `子任务《${updated.run.title}》超时未完成，已取消；不会自动重放`
      : `子任务《${updated.run.title}》已取消：${reason}`);
    this.broadcast(updated.run, updated.run.parent_session_id);
    if (updated.advanceParent) {
      this.trackTask(this.dispatchReadyChildren(updated.run.parent_session_id)
        .then(() => this.maybeWakeParent(updated.run.parent_session_id))).catch(() => undefined);
    }
    return true;
  }

  private async failRun(run: SubagentRow, reason: string): Promise<void> {
    const updated = await withCodeSessionDispatch(this.db, run.child_session_id, () => this.db.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, run.child_session_id);
      if (!slot || slot.status === 'aborted' || codeStopPending(slot)) return null;
      const [changed] = await tx.query<SubagentRow>(
        `UPDATE code_subagent_runs
            SET status = 'failed', error_reason = $2, ended_at = NOW(), updated_at = NOW()
          WHERE id = $1
            AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
            AND NOT COALESCE(error_reason = ANY($3::text[]), FALSE)
          RETURNING *`, [run.id, reason, PENDING_SUBAGENT_STOPS]
      );
      if (changed && slot.active_dispatch_seq === null && !slot.active_run_id && slot.status !== 'idle') {
        await tx.query(`UPDATE code_sessions SET status = 'failed', updated_at = NOW() WHERE id = $1`, [run.child_session_id]);
      }
      return changed ?? null;
    }));
    if (!updated) return;
    await this.appendParentNotice(run, `子任务《${run.title}》失败：${reason}`);
    this.broadcast(updated, updated.parent_session_id);
    this.trackTask(this.dispatchReadyChildren(updated.parent_session_id)
      .then(() => this.maybeWakeParent(updated.parent_session_id))).catch(() => undefined);
  }

  private async interruptChildRun(run: SubagentRow, reason: string, requireMissingRun: boolean,
    offlineNodeId?: string | null): Promise<SubagentRow | null> {
    const ids = requireMissingRun ? [run.child_session_id, run.parent_session_id].sort() : [run.child_session_id];
    return withCodeSessionDispatches(this.db, ids, () => this.db.withTransaction(async (tx) => {
      const slot = (await lockSubagentAncestors(tx, ids))?.get(run.child_session_id);
      if (!slot || slot.status === 'aborted' || (codeStopPending(slot) && slot.status !== 'interrupted_offline') ||
          (offlineNodeId && slot.worker_node_id !== offlineNodeId) ||
          (!requireMissingRun && this.workerHub.getConnectionState?.() === 'online' && slot.status !== 'interrupted_offline') ||
          (requireMissingRun && (this.preparingChildren.has(run.id) || slot.active_run_id || slot.active_dispatch_seq !== null ||
            await hasPendingCodeTerminal(tx, run.child_session_id)))) return null;
      // 已封口的接收超期由批次对账结算，离线和无快照扫描都要保留这份证据。
      const input = await readCodeDispatchInput(tx, run.child_session_id, `subagent-run:${run.id}`);
      if (input?.dispatch_transport_state === EXPIRED_DISPATCH_RECEIPT ||
          (requireMissingRun && run.delegated_from?.dispatchPreparation && input?.dispatch_close_reason !== 'interrupted')) return null;
      const [updated] = await tx.query<SubagentRow>(
        `UPDATE code_subagent_runs SET status = 'interrupted_offline', error_reason = $2,
            ended_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status IN ('running', 'waiting_approval', 'waiting_question')
            AND (NOT $3::boolean OR updated_at < NOW() - INTERVAL '2 minutes')
            AND NOT COALESCE(error_reason = ANY($4::text[]), FALSE)
          RETURNING *`, [run.id, reason, requireMissingRun, PENDING_SUBAGENT_STOPS]
      );
      if (!updated) return null;
      if (slot.status !== 'interrupted_offline') {
        await closeActiveCodeDispatch(tx, run.child_session_id, 'interrupted');
        await tx.query(
          `UPDATE code_sessions SET status = 'interrupted_offline',
              legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
              recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
              recovery_batch = recovery_batch + 1, updated_at = NOW() WHERE id = $1`, [run.child_session_id]
        );
      }
      if (requireMissingRun) await this.appendParentNotice(updated, `子任务《${updated.title}》已中断：${reason}`, tx);
      return updated;
    }));
  }

  /**
   * 接收超期子任务的幂等结算。在父/子会话 G/S 锁内锁定精确输入、run 与子会话自己的队列，
   * 并复核正在执行的追问轮次、活动后代与恢复门禁：
   * - 任一未收口时只保留 awaited 与可重放超期证据，绝不改写 run 或提前唤醒/汇总父会话；
   * - 追问结清、后代终结且恢复门禁解除后，由队列复查或定时对账再次进入并幂等收口；
   * - 未知执行只能结为 interrupted_offline（结果未知），绝不标成 done/failed/canceled。
   */
  private async settleExpiredChildReceipt(run: SubagentRow): Promise<void> {
    const ids = [run.parent_session_id, run.child_session_id].sort();
    const outcome = await withCodeSessionDispatches(this.db, ids, () => this.db.withTransaction(async (tx) => {
      const sessions = await lockSubagentAncestors(tx, ids);
      if (!sessions) return { action: 'none' as const };
      const childSlot = sessions.get(run.child_session_id);
      if (!childSlot) return { action: 'none' as const };
      // 锁序 G/S → Q → M → R：先锁子会话自己的追问队列，避免与取消/派发交错。
      const queued = await tx.query<{ id: string }>(
        `SELECT id FROM code_send_queue
          WHERE code_session_id = $1 AND status IN ('queued', 'sending')
          ORDER BY position, created_at, id FOR UPDATE`,
        [run.child_session_id]
      );
      const input = await readCodeDispatchInput(tx, run.child_session_id, `subagent-run:${run.id}`);
      if (input?.dispatch_close_reason !== 'interrupted' || input.dispatch_transport_state !== EXPIRED_DISPATCH_RECEIPT) {
        return { action: 'none' as const };
      }
      const [current] = await tx.query<SubagentRow>(
        'SELECT * FROM code_subagent_runs WHERE id = $1 FOR UPDATE', [run.id]
      );
      if (!current) return { action: 'none' as const };
      // 子队列未决追问、正在执行的追问轮次、活动后代或恢复门禁任一存在：保留超期证据等待重试。
      const childTurnActive = Boolean(childSlot.active_run_id) || childSlot.active_dispatch_seq !== null ||
        childSlot.active_dispatch_client_msg_id !== null ||
        ['running', 'waiting_approval', 'waiting_question'].includes(childSlot.status);
      if (queued[0] || childTurnActive) return { action: 'defer' as const };
      const descendants = await tx.query<{ id: string }>(
        `SELECT id FROM code_subagent_runs
          WHERE parent_session_id = $1 AND awaited = TRUE
            AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
          LIMIT 1`,
        [run.child_session_id]
      );
      if (descendants[0]) return { action: 'defer' as const };
      if (PENDING_RECOVERY_STATUSES.includes(childSlot.recovery_status ?? '')) {
        // 没有原生会话引用的 pending 只是过期封口留下的状态，无法被恢复领取，不应永久拦住父会话收口。
        const [childSession] = await tx.query<{ external_session_ref: string | null }>(
          'SELECT external_session_ref FROM code_sessions WHERE id = $1', [run.child_session_id]
        );
        if (childSession?.external_session_ref) return { action: 'defer' as const };
      }
      if (!['running', 'waiting_approval', 'waiting_question'].includes(current.status) ||
          PENDING_SUBAGENT_STOPS.includes(current.error_reason ?? '')) {
        return { action: 'already' as const };
      }
      const reason = '接收对账已到期，子任务执行结果未知';
      const [changed] = await tx.query<SubagentRow>(`UPDATE code_subagent_runs SET status='interrupted_offline',
        error_reason=$2, ended_at=NOW(), updated_at=NOW()
        WHERE id=$1 AND status IN ('running','waiting_approval','waiting_question')
          AND NOT COALESCE(error_reason = ANY($3::text[]), FALSE) RETURNING *`, [run.id, reason, PENDING_SUBAGENT_STOPS]);
      if (changed) await this.appendParentNotice(changed, `子任务《${changed.title}》已中断：${reason}`, tx);
      return changed ? { action: 'settled' as const, run: changed } : { action: 'already' as const };
    }));
    if (outcome.action === 'none' || outcome.action === 'defer') return;
    if (outcome.action === 'settled') this.broadcast(outcome.run, outcome.run.parent_session_id);
    await this.maybeWakeParent(run.parent_session_id);
    this.trackTask(this.dispatchReadyChildren(run.parent_session_id)).catch((error: unknown) => {
      this.logger.warn({ errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) }, '子任务对账后补派失败');
    });
  }

  private async failWaitingParent(parentSessionId: string): Promise<void> {
    await withCodeSessionDispatch(this.db, parentSessionId, async () => {
      const updated = await this.db.withTransaction(async (tx) => {
        const slot = await lockCodeDispatchSlot(tx, parentSessionId);
        if (!slot || slot.status !== 'waiting_subagent' || slot.active_run_id || slot.active_dispatch_seq !== null || codeStopPending(slot)) return false;
        await tx.query(`UPDATE code_sessions SET status = 'failed', updated_at = NOW() WHERE id = $1`, [parentSessionId]);
        return true;
      });
      if (updated) this.broadcastStatus(parentSessionId, 'failed');
    });
  }

  private async appendParentNotice(
    run: SubagentRow,
    content: string,
    db: DbTx = this.db,
  ): Promise<void> {
    const write = db
      .query(
        `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
         VALUES ($1, 'system', $2, $3)
         ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
        [
          run.parent_session_id,
          content,
          `subagent-notice:${run.id}:${this.batchHash([content])}`,
        ]
      );
    if (db === this.db) await write.catch(() => undefined);
    else await write;
  }

  private async loadSession(
    sessionId: string,
    db: DbTx = this.db
  ): Promise<CodeTurnSessionRow | null> {
    const rows = await db.query<CodeTurnSessionRow & Record<string, unknown>>(
      `SELECT s.id, s.project_id, p.worker_node_id, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
              s.agent_id, s.active_workflow_skill, s.status, s.external_session_ref,
              s.permission_mode, s.model_id, s.reasoning_effort, s.model_options,
              s.runtime_kind, s.workflow_mode, s.web_search_mode,
              s.archived_at, s.stop_requested_at, s.active_run_id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [sessionId]
    );
    return rows[0] ?? null;
  }

  private batchHash(ids: string[]): string {
    const text = [...ids].sort().join(',');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  private contextScopeSecret(): string {
    const secret = this.workerHub.getExpectedToken?.();
    if (!secret) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
    return secret;
  }

  private broadcast(run: SubagentRow, parentSessionId: string): void {
    this.clientHub.broadcastToRole('owner', 'code.subagent.updated', {
      parentSessionId,
      run: toSubagentRunDto(run),
    });
  }

  private broadcastStatus(sessionId: string, status: string): void {
    this.clientHub.broadcastToRole('owner', 'code.session.status', {
      sessionId,
      status,
    });
  }

  private async withParentLock<T>(
    parentSessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.chains.get(parentSessionId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => gate);
    this.chains.set(
      parentSessionId,
      current.then(
        () => undefined,
        () => undefined
      )
    );
    await previous;
    try {
      return await fn();
    } finally {
      release();
      const tracked = this.chains.get(parentSessionId);
      if (tracked) {
        void tracked.then(() => {
          if (this.chains.get(parentSessionId) === tracked) {
            this.chains.delete(parentSessionId);
          }
        });
      }
    }
  }
}
