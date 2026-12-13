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
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  resolveSessionWorkdir,
  type CodeMcpRuntimeConfig,
  type CodeTurnSessionRow,
} from './codeTurnContext.js';
import { createSessionWorktree } from './codeWorktree.js';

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
    getActiveNodeId(): string | null;
    sendToWorker(type: string, payload: Record<string, unknown>): void;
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
    errorReason: row.error_reason,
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
  private readonly chains = new Map<string, Promise<void>>();
  /** R5：已取消子任务的进程内即时标记，关闭配置读取/构造载荷后的最后发送窗口 */
  private readonly cancelledRuns = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: SubagentOrchestratorDeps) {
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
  }

  /** R2/S-B10：运行期定时扫描超时子任务；重启时由 reconcile 再扫一次 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.expireTimedOutRuns().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '子任务超时扫描失败'
        );
      });
    }, 60_000);
    (this.timer as unknown as { unref?: () => void }).unref?.();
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
    const created = await this.db.withTransaction(async (tx) => {
      const parentRows = await tx.query<SessionRow & Record<string, unknown>>(
        `SELECT s.id, s.project_id, p.worker_node_id, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.status,
                s.external_session_ref, s.permission_mode, s.model_id,
                s.reasoning_effort, s.model_options, s.runtime_kind,
                s.workflow_mode, s.web_search_mode, s.archived_at,
                s.stop_requested_at, s.active_run_id, s.depth,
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
      );      if (Number(countRows[0]?.cnt ?? 0) >= this.limits.maxTotal) {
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
                s.model_options, s.runtime_kind, s.runtime_impl, s.provider_meta,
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
    });

    this.clientHub.broadcastToRole('owner', 'code.subagent.updated', {
      parentSessionId: created.run.parentSessionId,
      run: created.run,
    });
    void this.dispatchReadyChildren(created.run.parentSessionId).catch(
      () => undefined
    );
    return created;
  }

  /** 派发当前满足条件的 queued 子任务 */
  async dispatchReadyChildren(parentSessionId: string): Promise<number> {
    if (!this.workerHub.isOnline()) return 0;
    return this.withParentLock(parentSessionId, async () => {
      const parentRows = await this.db.query<{ status: string }>(
        `SELECT status FROM code_sessions WHERE id = $1`,
        [parentSessionId]
      );
      const parentStatus = parentRows[0]?.status;
      if (!parentStatus) return 0;
      const runs = await this.db.query<SubagentRow>(
        `SELECT * FROM code_subagent_runs
          WHERE parent_session_id = $1 AND status = 'queued'
          ORDER BY created_at ASC`,
        [parentSessionId]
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
    clientMsgId?: string | null
  ): Promise<void> {
    // R5/S-B11：只有匹配当前唤醒消息的真实运行记录才标记已送达
    await this.db
      .query(
        `UPDATE code_sessions s
            SET wake_delivered_at = COALESCE(s.wake_delivered_at, NOW()),
                updated_at = NOW()
          WHERE s.id = $1
            AND s.wake_client_msg_id IS NOT NULL
            AND s.wake_delivered_at IS NULL
            AND (
              ($2::text IS NOT NULL AND $2::text = s.wake_client_msg_id)
              OR EXISTS (
                SELECT 1 FROM code_turn_runs r
                 WHERE r.code_session_id = s.id
                   AND r.client_msg_id = s.wake_client_msg_id
              )
            )`,
        [sessionId, clientMsgId ?? null]
      )
      .catch(() => undefined);
    const childRows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status IN ('running', 'waiting_approval', 'waiting_question')
        ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );
    if (childRows[0]) {
      // B2-6：本层追问（queued/sending）或下层子任务未收口时先不结算；
      // onTurnTerminal 表示本轮已经结束，忽略 DB 中尚未刷新为 idle 的活动状态
      if (
        !(await this.hasPendingSettlementWork(sessionId, {
          ignoreActiveTurn: true,
        }))
      ) {
        await this.settleChild(childRows[0], kind);
      }
    }
    const parentRows = await this.db.query<{ id: string }>(
      `SELECT id FROM code_subagent_runs WHERE parent_session_id = $1 LIMIT 1`,
      [sessionId]
    );
    if (parentRows[0]) {
      await this.onParentTurnTerminal(sessionId, kind);
    }
  }

  /**
   * R2/S-B12：追问队列变化（删除/取消/耗尽）后重新判定子任务结算与父唤醒。
   */
  async onQueueChanged(sessionId: string): Promise<void> {
    const childRows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status IN ('running', 'waiting_approval', 'waiting_question')
        ORDER BY created_at DESC LIMIT 1`,
      [sessionId]
    );
    if (childRows[0] && !(await this.hasPendingSettlementWork(sessionId))) {
      const session = await this.loadSession(sessionId);
      const kind: 'done' | 'error' =
        session?.status === 'failed' ? 'error' : 'done';
      await this.settleChild(childRows[0], kind);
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
    sessionId: string,
    options: { ignoreActiveTurn?: boolean } = {}
  ): Promise<boolean> {
    const queued = await this.db.query<{ id: string }>(
      `SELECT id FROM code_send_queue
        WHERE code_session_id = $1 AND status IN ('queued', 'sending')
        LIMIT 1`,
      [sessionId]
    );
    if (queued[0]) return true;
    const recovery = await this.db.query<{ id: string }>(
      `SELECT id FROM code_sessions
        WHERE id = $1
          AND recovery_status IN ('pending', 'recovering', 'recovery_blocked', 'recovery_failed')
        LIMIT 1`,
      [sessionId]
    );
    if (recovery[0]) return true;
    const activeTurn = options.ignoreActiveTurn
      ? []
      : await this.db.query<{ id: string }>(
          `SELECT id FROM code_sessions
            WHERE id = $1
              AND (status IN ('running', 'waiting_approval', 'waiting_question')
                   OR active_run_id IS NOT NULL)
            LIMIT 1`,
          [sessionId]
        );
    if (activeTurn[0]) return true;
    const descendants = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_subagent_runs
        WHERE parent_session_id = $1 AND awaited = TRUE
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
      [sessionId]
    );
    return Number(descendants[0]?.cnt ?? 0) > 0;
  }

  async onParentTurnTerminal(
    parentSessionId: string,
    kind: 'done' | 'error'
  ): Promise<void> {
    if (kind === 'error') {
      await this.cancelChildren(parentSessionId);
      return;
    }
    const activeRows = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_subagent_runs
        WHERE parent_session_id = $1 AND awaited = TRUE
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
      [parentSessionId]
    );
    const activeCount = Number(activeRows[0]?.cnt ?? 0);
    if (activeCount > 0) {
      await this.db.query(
        `UPDATE code_sessions SET status = 'waiting_subagent', updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('aborted', 'interrupted_offline')`,
        [parentSessionId]
      );
      await this.dispatchReadyChildren(parentSessionId);
      this.broadcastStatus(parentSessionId, 'waiting_subagent');
      return;
    }
    await this.maybeWakeParent(parentSessionId);
  }

  /** 停父会话时取消全部未终态子任务 */
  async cancelChildren(parentSessionId: string): Promise<number> {
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE parent_session_id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        ORDER BY created_at ASC`,
      [parentSessionId]
    );
    let canceled = 0;
    for (const run of rows) {
      if (await this.cancelRun(run, '父会话已停止')) canceled += 1;
    }
    return canceled;
  }

  /** 停单个子会话 */
  async cancelChildSession(childSessionId: string): Promise<boolean> {
    const rows = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE child_session_id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        ORDER BY created_at DESC LIMIT 1`,
      [childSessionId]
    );
    return rows[0] ? this.cancelRun(rows[0], '用户停止') : false;
  }

  /** Worker 掉线：所有活动子任务置中断，父会话置失败并写提示 */
  async onWorkerOffline(nodeId: string | null): Promise<void> {
    const rows = await this.db.query<SubagentRow>(
      `SELECT r.* FROM code_subagent_runs r
        JOIN code_sessions s ON s.id = r.child_session_id
        JOIN authorized_projects p ON p.id = s.project_id
       WHERE r.status IN ('running', 'waiting_approval', 'waiting_question')
         ${nodeId ? 'AND p.worker_node_id = $1' : ''}`,
      nodeId ? [nodeId] : []
    );
    for (const run of rows) {
      await this.db.query(
        `UPDATE code_subagent_runs
            SET status = 'interrupted_offline', error_reason = '主力电脑掉线，子任务中断',
                ended_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
        [run.id]
      );
      await this.db.query(
        `UPDATE code_sessions
            SET status = 'interrupted_offline', updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('idle', 'failed', 'aborted')`,
        [run.child_session_id]
      );
      await this.appendParentNotice(
        run,
        `子任务《${run.title}》因主力电脑掉线中断`
      );
      await this.db.query(
        `UPDATE code_sessions
            SET status = 'failed', updated_at = NOW()
          WHERE id = $1 AND status = 'waiting_subagent'`,
        [run.parent_session_id]
      );
      this.broadcast(
        { ...run, status: 'interrupted_offline' },
        run.parent_session_id
      );
    }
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
      const updated = await this.db.query<SubagentRow>(
        `UPDATE code_subagent_runs
            SET status = 'timeout',
                error_reason = '子任务超过 30 分钟未完成，已超时取消',
                ended_at = NOW(), updated_at = NOW()
          WHERE id = $1
            AND status IN ('running', 'waiting_approval', 'waiting_question')
          RETURNING *`,
        [run.id]
      );
      if (!updated[0]) continue;
      expired += 1;
      await this.db.query(
        `UPDATE code_sessions
            SET status = 'aborted', active_run_id = NULL, updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('idle', 'failed')`,
        [updated[0].child_session_id]
      );
      if (this.workerHub.isOnline()) {
        try {
          this.workerHub.sendToWorker('code.abort_session', {
            sessionId: updated[0].child_session_id,
          });
        } catch {
          // 掉线由 Worker 上线对账兜底
        }
      }
      await this.appendParentNotice(
        updated[0],
        `子任务《${updated[0].title}》超时未完成，已取消；不会自动重放`
      );
      this.broadcast(updated[0], updated[0].parent_session_id);
      parents.add(updated[0].parent_session_id);
    }
    for (const parentId of parents) {
      void this.dispatchReadyChildren(parentId)
        .then(() => this.maybeWakeParent(parentId))
        .catch(() => undefined);
    }
    return expired;
  }

  /** B2-1 S5：Hub 重启/Worker 上线后对账；不重复执行已完成子任务 */
  async reconcile(): Promise<void> {
    await this.expireTimedOutRuns().catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        '重启对账扫描子任务超时失败'
      );
    });
    const queuedParents = await this.db.query<{ parent_session_id: string }>(
      `SELECT DISTINCT parent_session_id FROM code_subagent_runs
        WHERE status = 'queued'`
    );
    for (const row of queuedParents) {
      await this.dispatchReadyChildren(row.parent_session_id).catch((err) => {
        this.logger.warn(
          {
            parentSessionId: row.parent_session_id,
            err: err instanceof Error ? err.message : String(err),
          },
          '重启对账派发子任务失败'
        );
      });
    }

    const stale = await this.db.query<SubagentRow>(
      `SELECT r.* FROM code_subagent_runs r
        JOIN code_sessions s ON s.id = r.child_session_id
       WHERE r.status = 'running'
         AND s.active_run_id IS NULL
         AND r.updated_at < NOW() - INTERVAL '2 minutes'`
    );
    for (const run of stale) {
      const updated = await this.db.query<SubagentRow>(
        `UPDATE code_subagent_runs
            SET status = 'interrupted_offline',
                error_reason = 'Hub 重启后未找到运行快照',
                ended_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status = 'running'
          RETURNING *`,
        [run.id]
      );
      if (!updated[0]) continue;
      await this.db.query(
        `UPDATE code_sessions SET status = 'interrupted_offline', updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('idle', 'failed', 'aborted')`,
        [run.child_session_id]
      );
      await this.appendParentNotice(
        updated[0],
        `子任务《${updated[0].title}》重启对账失败：未找到运行快照，请重发`
      );
      await this.db.query(
        `UPDATE code_sessions SET status = 'failed', updated_at = NOW()
          WHERE id = $1 AND status = 'waiting_subagent'`,
        [run.parent_session_id]
      );
      this.broadcast(updated[0], updated[0].parent_session_id);
    }

    const parents = await this.db.query<{ parent_session_id: string }>(
      `SELECT DISTINCT parent_session_id FROM code_subagent_runs
        WHERE awaited = TRUE`
    );
    for (const row of parents) {
      await this.maybeWakeParent(row.parent_session_id).catch((err) => {
        this.logger.warn(
          {
            parentSessionId: row.parent_session_id,
            err: err instanceof Error ? err.message : String(err),
          },
          '重启对账唤醒父会话失败'
        );
      });
    }

    // R2/S-B11：汇总已写但唤醒未送达的父会话，上线后重试发送且不重复写汇总
    const undelivered = await this.db.query<{ id: string }>(
      `SELECT id FROM code_sessions
        WHERE wake_summary_written_at IS NOT NULL
          AND wake_delivered_at IS NULL
          AND status IN ('waiting_subagent', 'idle')
        ORDER BY updated_at ASC
        LIMIT 20`
    );
    for (const row of undelivered) {
      await this.maybeWakeParent(row.id).catch((err) => {
        this.logger.warn(
          {
            parentSessionId: row.id,
            err: err instanceof Error ? err.message : String(err),
          },
          '重启对账补发父会话唤醒失败'
        );
      });
    }
  }

  private async dispatchOne(run: SubagentRow): Promise<boolean> {
    const claimed = await this.db.query<SubagentRow>(
      `UPDATE code_subagent_runs
          SET status = 'running', started_at = COALESCE(started_at, NOW()),
              updated_at = NOW()
        WHERE id = $1 AND status = 'queued'
        RETURNING *`,
      [run.id]
    );
    if (!claimed[0]) return false;
    let child = await this.loadSession(claimed[0].child_session_id);
    if (!child) {
      await this.failRun(claimed[0], '子会话不存在');
      return false;
    }
    // B2-6：子会话默认继承父会话当前有效目录（父在 worktree 时也随之可见）
    const parent = await this.loadSession(claimed[0].parent_session_id);
    const basePath = parent
      ? await resolveSessionWorkdir(this.db, parent.id).catch(
          () => parent.project_abs_path
        )
      : child.project_abs_path;
    if (parent) {
      child = { ...child, project_abs_path: basePath };
    }
    // B2-6：reviewer 审查目标优先；越界在创建时已拒绝
    if (claimed[0].role === 'reviewer' && claimed[0].review_of_session_id) {
      const target = await this.loadSession(claimed[0].review_of_session_id);
      if (target) {
        const targetCwd = await resolveSessionWorkdir(
          this.db,
          target.id
        ).catch(() => target.project_abs_path);
        child = { ...child, project_abs_path: targetCwd };
      }
    }
    // B2-6：可写子任务自动隔离；失败由 helper 回退父目录并写提示
    let createdWorktree: { path: string; branch: string } | null = null;
    if (claimed[0].writable && claimed[0].role !== 'reviewer') {
      const worktree = await createSessionWorktree({
        db: this.db,
        workerHub: this.workerHub,
        sessionId: child.id,
        repoPath: basePath,
        runId: claimed[0].id,
      });
      if (worktree.status === 'ready' && worktree.created && worktree.path && worktree.branch) {
        createdWorktree = { path: worktree.path, branch: worktree.branch };
      }
      if (worktree.status === 'failed') {
        await this.appendParentNotice(
          claimed[0],
          `子任务《${claimed[0].title}》隔离目录创建失败，已回退主目录运行（未隔离）：${worktree.error ?? '未知原因'}`
        );
      }
      const refreshed = await this.loadSession(child.id);
      if (refreshed) child = refreshed;
    }
    // R2/E-B09：目录准备期间可能已被取消；发送前原子复核领取批次仍为 running
    const stillRunning = await this.db.query<{ id: string }>(
      `SELECT id FROM code_subagent_runs WHERE id = $1 AND status = 'running' LIMIT 1`,
      [claimed[0].id]
    );
    if (!stillRunning[0]) {
      if (createdWorktree) {
        await this.removeUnusedWorktree(child.id, createdWorktree);
      }
      return false;
    }
    const runPrompt =
      claimed[0].role === 'reviewer'
        ? buildReviewerPrompt(claimed[0].prompt, child.project_abs_path)
        : claimed[0].prompt;
    const payload = await buildCodeRunTurnPayload(this.db, child, {
      content: runPrompt,
      workflowSkill: child.active_workflow_skill,
      attachments: [],
      clientMsgId: `subagent-run:${claimed[0].id}`,
      mcpServers: buildCodeMcpServers(
        this.mcp,
        child.id,
        `subagent-run:${claimed[0].id}`
      ),
    });
    // R5/E-B09：载荷构造完成后再次复核取消标记与 DB 运行态
    if (this.cancelledRuns.has(claimed[0].id)) {
      if (createdWorktree) {
        await this.removeUnusedWorktree(child.id, createdWorktree);
      }
      return false;
    }
    const afterBuild = await this.db.query<{ id: string }>(
      `SELECT id FROM code_subagent_runs WHERE id = $1 AND status = 'running' LIMIT 1`,
      [claimed[0].id]
    );
    if (!afterBuild[0]) {
      if (createdWorktree) {
        await this.removeUnusedWorktree(child.id, createdWorktree);
      }
      return false;
    }
    try {
      const activated = await this.db.query<{ id: string }>(
        `UPDATE code_sessions
            SET status = 'running', updated_at = NOW()
          WHERE id = $1 AND status NOT IN ('aborted', 'archived')
          RETURNING id`,
        [child.id]
      );
      if (!activated[0]) {
        if (createdWorktree) {
          await this.removeUnusedWorktree(child.id, createdWorktree);
        }
        return false;
      }
      await this.db.query(
        `INSERT INTO code_messages
           (code_session_id, sender_type, workflow_skill, workflow_mode, content, client_msg_id)
         VALUES ($1, 'owner', $2, $3, $4, $5)
         ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
        [
          child.id,
          child.active_workflow_skill,
          child.workflow_mode ?? 'nbot',
          runPrompt,
          `subagent-run:${claimed[0].id}`,
        ]
      );
      // R5/E-B09：真正下发前做最后一次取消复核
      if (this.cancelledRuns.has(claimed[0].id)) {
        if (createdWorktree) {
          await this.removeUnusedWorktree(child.id, createdWorktree);
        }
        return false;
      }
      this.workerHub.sendToWorker('code.run_turn', payload);
      this.broadcast(claimed[0], claimed[0].parent_session_id);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 1000) : '派发失败';
      await this.db.query(
        `UPDATE code_subagent_runs
            SET status = 'queued', error_reason = $2, updated_at = NOW()
          WHERE id = $1 AND status = 'running'`,
        [claimed[0].id, message]
      );
      await this.db.query(
        `UPDATE code_sessions SET status = 'idle', updated_at = NOW()
          WHERE id = $1 AND status = 'running' AND active_run_id IS NULL`,
        [child.id]
      );
      this.logger.warn(
        { parentSessionId: run.parent_session_id, runId: run.id, err: message },
        '子任务派发失败'
      );
      return false;
    }
  }

  /** R2/E-B09：取消竞态中刚创建但未使用的 worktree 尽量回收，失败保留状态 */
  private async removeUnusedWorktree(
    sessionId: string,
    worktree: { path: string; branch: string }
  ): Promise<void> {
    const rows = await this.db.query<{
      project_abs_path: string;
      worktree_base_path: string | null;
      worktree_base_ref: string | null;
      worktree_base_branch: string | null;
    }>(
      `SELECT p.abs_path AS project_abs_path, s.worktree_base_path,
              s.worktree_base_ref, s.worktree_base_branch
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [sessionId]
    );
    const row = rows[0];
    if (!row) return;
    try {
      const result = await this.workerHub.callWorkerRpc<{
        removed: boolean;
        kept?: boolean;
        reasons?: string[];
      }>(
        'worktree.remove',
        {
          repoPath: row.worktree_base_path ?? row.project_abs_path,
          worktreePath: worktree.path,
          branch: worktree.branch,
          baseRef: row.worktree_base_ref ?? '',
          baseBranch: row.worktree_base_branch ?? 'HEAD',
          sessionId,
        },
        30_000
      );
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
  }

  private async settleChild(
    run: SubagentRow,
    kind: 'done' | 'error'
  ): Promise<void> {
    const child = await this.loadSession(run.child_session_id);
    if (!child) return;
    const messageRows = await this.db.query<{ content: string }>(
      `SELECT content FROM code_messages
        WHERE code_session_id = $1 AND sender_type = $2
        ORDER BY created_at DESC LIMIT 1`,
      [run.child_session_id, kind === 'done' ? 'agent' : 'system']
    );
    const summary =
      kind === 'done'
        ? (messageRows[0]?.content ?? '').slice(0, 4000)
        : null;
    const errorReason =
      kind === 'error'
        ? (messageRows[0]?.content ?? '子任务执行失败').slice(0, 2000)
        : null;
    const status: CodeSubagentStatus = kind === 'done' ? 'done' : 'failed';
    const verdict =
      run.role === 'reviewer' ? parseReviewerVerdict(summary) : null;
    const updated = await this.db.query<SubagentRow>(
      `UPDATE code_subagent_runs
          SET status = $2, result_summary = COALESCE($3, result_summary),
              error_reason = COALESCE($4, error_reason),
              verdict = $5, ended_at = NOW(), updated_at = NOW()
        WHERE id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        RETURNING *`,
      [run.id, status, summary, errorReason, verdict]
    );
    if (!updated[0]) return;
    const tag = reviewTag(updated[0]);
    await this.appendParentNotice(
      updated[0],
      status === 'done'
        ? `子任务《${updated[0].title}》已完成${tag}${summary ? `：${summary.slice(0, 500)}` : ''}`
        : `子任务《${updated[0].title}》失败${tag}：${errorReason ?? '未知原因'}`
    );
    this.broadcast(updated[0], updated[0].parent_session_id);
    this.clientHub.broadcastToRole('owner', 'code.subagent.completed', {
      parentSessionId: updated[0].parent_session_id,
      childSessionId: updated[0].child_session_id,
      status,
      summary: summary ?? errorReason,
    });
    await this.dispatchReadyChildren(updated[0].parent_session_id);
    await this.maybeWakeParent(updated[0].parent_session_id);
  }

  private async maybeWakeParent(parentSessionId: string): Promise<void> {
    await this.withParentLock(parentSessionId, () =>
      this.maybeWakeParentLocked(parentSessionId)
    );
  }

  private async maybeWakeParentLocked(
    parentSessionId: string
  ): Promise<void> {
    const pendingRows = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_subagent_runs
        WHERE parent_session_id = $1 AND awaited = TRUE
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')`,
      [parentSessionId]
    );
    if (Number(pendingRows[0]?.cnt ?? 0) > 0) return;
    const runs = await this.db.query<SubagentRow>(
      `SELECT * FROM code_subagent_runs
        WHERE parent_session_id = $1 AND awaited = TRUE
        ORDER BY created_at ASC`,
      [parentSessionId]
    );
    if (runs.length === 0) return;
    const parent = await this.loadSession(parentSessionId);
    if (!parent) return;
    if (
      parent.status !== 'waiting_subagent' &&
      parent.status !== 'idle'
    ) {
      return;
    }
    // R2/S-B12：本层还有排队追问时先派发，队列耗尽后再唤醒父会话
    const queued = await this.db.query<{ id: string }>(
      `SELECT id FROM code_send_queue
        WHERE code_session_id = $1 AND status IN ('queued', 'sending')
        LIMIT 1`,
      [parentSessionId]
    );
    if (queued[0]) {
      if (parent.status === 'waiting_subagent') {
        await this.db.query(
          `UPDATE code_sessions SET status = 'idle', updated_at = NOW()
            WHERE id = $1 AND status = 'waiting_subagent'`,
          [parentSessionId]
        );
      }
      await this.requestDispatch?.(parentSessionId).catch(() => undefined);
      return;
    }
    const batchHash = this.batchHash(runs.map((run) => run.id));
    const clientMsgId = `subagent-wake:${batchHash}`;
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
    try {
      // 汇总消息与唤醒送达分开持久化：先写汇总，再单独记录送达成功
      const existing = await this.db.query<{ id: string }>(
        `SELECT id FROM code_messages
          WHERE code_session_id = $1 AND client_msg_id = $2 LIMIT 1`,
        [parentSessionId, clientMsgId]
      );
      if (!existing[0]) {
        await this.db.query(
          `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
           VALUES ($1, 'system', $2, $3)
           ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
          [parentSessionId, notice, clientMsgId]
        );
      }
      await this.db.query(
        `UPDATE code_sessions
            SET wake_summary_written_at = COALESCE(wake_summary_written_at, NOW()),
                wake_client_msg_id = $2, updated_at = NOW()
          WHERE id = $1`,
        [parentSessionId, clientMsgId]
      );
      const delivery = await this.db.query<{
        wake_delivered_at: Date | string | null;
        wake_client_msg_id: string | null;
      }>(
        `SELECT wake_delivered_at, wake_client_msg_id FROM code_sessions WHERE id = $1`,
        [parentSessionId]
      );
      if (
        delivery[0]?.wake_delivered_at &&
        delivery[0].wake_client_msg_id === clientMsgId
      ) {
        return;
      }
      // R5/S-B11：唤醒走可靠队列，由 Worker 回执后再写 wake_delivered_at
      const queueRow = await this.db.query<{
        id: string;
        status: string;
      }>(
        `SELECT id, status FROM code_send_queue
          WHERE code_session_id = $1 AND client_msg_id = $2 LIMIT 1`,
        [parentSessionId, clientMsgId]
      );
      if (!queueRow[0]) {
        await this.db.query(
          `INSERT INTO code_send_queue
             (code_session_id, client_msg_id, content, workflow_skill, attachments, position)
           VALUES ($1, $2, $3, $4, '[]'::jsonb,
                   COALESCE((SELECT MAX(position) FROM code_send_queue WHERE code_session_id = $1), 0) + 1)`,
          [
            parentSessionId,
            clientMsgId,
            prompt,
            parent.active_workflow_skill,
          ]
        );
      } else if (
        queueRow[0].status === 'canceled' ||
        queueRow[0].status === 'failed'
      ) {
        await this.db.query(
          `UPDATE code_send_queue
              SET status = 'queued', content = $3, error = NULL, last_error = NULL,
                  attempts = 0, lease_token = NULL,
                  position = COALESCE((SELECT MAX(position) FROM code_send_queue WHERE code_session_id = $1), 0) + 1,
                  updated_at = NOW()
            WHERE id = $2`,
          [parentSessionId, queueRow[0].id, prompt]
        );
      }
      const toIdle = await this.db.query<{ id: string }>(
        `UPDATE code_sessions SET status = 'idle', updated_at = NOW()
          WHERE id = $1 AND status = 'waiting_subagent'
          RETURNING id`,
        [parentSessionId]
      );
      if (toIdle[0]) {
        this.broadcastStatus(parentSessionId, 'idle');
      }
      await this.requestDispatch?.(parentSessionId).catch(() => undefined);
    } catch (err) {
      this.logger.warn(
        {
          parentSessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        '父会话唤醒失败'
      );
      await this.db.query(
        `UPDATE code_sessions SET status = 'waiting_subagent', updated_at = NOW()
          WHERE id = $1 AND status = 'running' AND active_run_id IS NULL`,
        [parentSessionId]
      );
    }
  }

  private async cancelRun(run: SubagentRow, reason: string): Promise<boolean> {
    this.cancelledRuns.add(run.id);
    const updated = await this.db.query<SubagentRow>(
      `UPDATE code_subagent_runs
          SET status = 'canceled', error_reason = $2, ended_at = NOW(), updated_at = NOW()
        WHERE id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        RETURNING *`,
      [run.id, reason]
    );
    if (!updated[0]) return false;
    await this.db.query(
      `UPDATE code_sessions SET status = 'aborted', updated_at = NOW()
        WHERE id = $1 AND status NOT IN ('idle', 'failed')`,
      [run.child_session_id]
    );
    if (this.workerHub.isOnline()) {
      try {
        this.workerHub.sendToWorker('code.abort_session', {
          sessionId: run.child_session_id,
        });
      } catch {
        // 瞬时离线由掉线结算兜底
      }
    }
    await this.appendParentNotice(
      updated[0],
      `子任务《${updated[0].title}》已取消：${reason}`
    );
    this.broadcast(updated[0], updated[0].parent_session_id);
    // R2/S-B11：单子取消后走同一结算入口，推进下一个子任务或唤醒父会话
    // 不阻塞取消请求：目录准备持锁期间也能先完成取消状态转换
    void this.dispatchReadyChildren(updated[0].parent_session_id)
      .then(() => this.maybeWakeParent(updated[0].parent_session_id))
      .catch(() => undefined);
    return true;
  }

  private async failRun(run: SubagentRow, reason: string): Promise<void> {
    const updated = await this.db.query<SubagentRow>(
      `UPDATE code_subagent_runs
          SET status = 'failed', error_reason = $2, ended_at = NOW(), updated_at = NOW()
        WHERE id = $1
          AND status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
        RETURNING *`,
      [run.id, reason]
    );
    if (!updated[0]) return;
    await this.db.query(
      `UPDATE code_sessions SET status = 'failed', updated_at = NOW()
        WHERE id = $1 AND status NOT IN ('idle', 'failed', 'aborted')`,
      [run.child_session_id]
    );
    await this.appendParentNotice(run, `子任务《${run.title}》失败：${reason}`);
    this.broadcast(updated[0], updated[0].parent_session_id);
    void this.dispatchReadyChildren(updated[0].parent_session_id)
      .then(() => this.maybeWakeParent(updated[0].parent_session_id))
      .catch(() => undefined);
  }

  private async appendParentNotice(
    run: SubagentRow,
    content: string
  ): Promise<void> {
    await this.db
      .query(
        `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
         VALUES ($1, 'system', $2, $3)
         ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
        [
          run.parent_session_id,
          content,
          `subagent-notice:${run.id}:${this.batchHash([content])}`,
        ]
      )
      .catch(() => undefined);
  }

  private async loadSession(
    sessionId: string
  ): Promise<CodeTurnSessionRow | null> {
    const rows = await this.db.query<CodeTurnSessionRow & Record<string, unknown>>(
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
