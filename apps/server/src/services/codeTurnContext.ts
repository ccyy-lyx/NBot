/**
 * Code 轮次派发上下文（apps/server）
 * 职责：集中构造 code.run_turn 载荷，避免路由与 Hub 自动派活两处字段漂移。
 */
import type {
  CodeAgentId,
  CodeAttachmentMetaDto,
  CodeMcpPolicyDto,
  CodeMcpPolicyMode,
  CodeModelOptionSelection,
  CodePermissionMode,
  CodeRecoveryStatus,
  CodeWebSearchMode,
  CodeWorkflowMode,
  RuntimeKind,
  WorkflowSkillId,
} from '@nbot/shared';
import type { DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { signSubagentToken } from './subagentToken.js';

/** B2-1：Code 会话 MCP 注入配置；未配置时不注入 nbot-code */
export interface CodeMcpRuntimeConfig {
  secret: string;
  enabled: boolean;
  /** token 有效期；默认 2 小时 */
  ttlMs?: number;
}

export function buildCodeMcpServers(
  config: CodeMcpRuntimeConfig | undefined,
  sessionId: string,
  clientMsgId: string | null | undefined
): unknown[] {
  if (!config?.enabled || !config.secret) return [];
  const expiresAt = Date.now() + (config.ttlMs ?? 2 * 60 * 60_000);
  const token = signSubagentToken(config.secret, {
    sid: sessionId,
    cid: clientMsgId ?? null,
    expiresAt,
  });
  return [
    {
      name: 'nbot-code',
      type: 'http',
      transport: 'http',
      url: '/api/v1/code/mcp',
      headers: { Authorization: `Bearer ${token}` },
    },
  ];
}

export interface CodeTurnSessionRow {
  id: string;
  project_id: string;
  worker_node_id: string;
  project_abs_path: string;
  agent_id: CodeAgentId;
  active_workflow_skill: WorkflowSkillId;
  status: string;
  external_session_ref: string | null;
  permission_mode: CodePermissionMode;
  model_id: string | null;
  reasoning_effort: string | null;
  model_options?: Record<string, unknown> | null;
  runtime_kind: RuntimeKind;
  workflow_mode?: CodeWorkflowMode | null;
  web_search_mode?: CodeWebSearchMode | null;
  archived_at: Date | string | null;
  stop_requested_at?: Date | string | null;
  active_run_id?: string | null;
  /** B2-4：恢复未完成时禁止派发新轮次 */
  recovery_status?: CodeRecoveryStatus | null;
}

export interface CodeTurnPayloadInput {
  content: string;
  workflowSkill: WorkflowSkillId;
  attachments: CodeAttachmentMetaDto[];
  clientMsgId?: string;
  /** R1：队列领取租约标识，Worker ack 原样回传，Hub 只确认同批租约 */
  leaseToken?: string | null;
  handoffSummary?: string;
  /** B2-1：nbot-code MCP 配置；缺省不注入 */
  mcpServers?: unknown[];
}

/** JSONB 对象 -> DTO 数组；旧会话空对象返回空数组 */
export function recordToModelOptions(
  raw: Record<string, unknown> | null | undefined
): CodeModelOptionSelection[] {
  if (!raw || typeof raw !== 'object') return [];
  const result: CodeModelOptionSelection[] = [];
  for (const [id, value] of Object.entries(raw)) {
    if (!id.trim()) continue;
    if (typeof value === 'string' || typeof value === 'boolean') {
      result.push({ id, value });
    }
  }
  // JSONB 不保证键顺序；按 UI 角色顺序稳定输出，避免每次刷新档位跳动
  const roleOrder = ['reasoningEffort', 'contextWindow', 'speed', 'variant'];
  result.sort((a, b) => {
    const ai = roleOrder.indexOf(a.id);
    const bi = roleOrder.indexOf(b.id);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.id.localeCompare(b.id);
  });
  return result;
}

/** O9：读取工作区 MCP 策略；缺省 all，未探测到服务时返回空数组 */
export async function getMcpPolicy(
  db: DbTx,
  projectId: string
): Promise<CodeMcpPolicyDto> {
  const projectRows = await db.query<{ mcp_policy_mode: CodeMcpPolicyMode }>(
    `SELECT mcp_policy_mode FROM authorized_projects WHERE id = $1`,
    [projectId]
  );
  const serverRows = await db.query<{ server_name: string }>(
    `SELECT server_name FROM code_mcp_server_policies WHERE project_id = $1 ORDER BY server_name`,
    [projectId]
  );
  return {
    mode: projectRows[0]?.mcp_policy_mode ?? 'all',
    servers: serverRows.map((row) => row.server_name),
  };
}

/** 读取会话 + 项目绝对路径；调用方负责存在性与归属校验 */
export async function loadCodeTurnSession(
  db: DbTx,
  sessionId: string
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

const PERMISSION_RANK: Record<CodePermissionMode, number> = {
  readonly: 0,
  approval: 1,
  full: 2,
};

/**
 * R2/S-B14：统一解析会话有效工作目录。
 * 顺序：reviewer 审查目标 → 自身有效 worktree → 父会话有效目录 → 项目主目录。
 * 已清理/失败的 worktree 不再参与解析；creating 期间拒绝派发。
 */
export async function resolveSessionWorkdir(
  db: DbTx,
  sessionId: string,
  depth = 0
): Promise<string> {
  if (depth > 6) {
    throw new AppError({
      statusCode: 409,
      code: 'VALIDATION_ERROR',
      message: 'Session lineage is too deep',
      userMessage: '会话血缘层级异常，无法确定工作目录',
    });
  }
  const rows = await db.query<{
    id: string;
    parent_session_id: string | null;
    role: string | null;
    review_of_session_id: string | null;
    worktree_path: string | null;
    worktree_status: string;
    project_abs_path: string;
  }>(
    `WITH RECURSIVE chain AS (
       SELECT id, parent_session_id, project_id, worktree_path, worktree_status, 0 AS depth
         FROM code_sessions WHERE id = $1
       UNION ALL
       SELECT s.id, s.parent_session_id, s.project_id, s.worktree_path, s.worktree_status,
              chain.depth + 1
         FROM code_sessions s
         JOIN chain ON s.id = chain.parent_session_id
        WHERE chain.depth < 6
     )
     SELECT chain.id, chain.parent_session_id, chain.worktree_path,
            chain.worktree_status, p.abs_path AS project_abs_path,
            r.role, r.review_of_session_id
       FROM chain
       JOIN authorized_projects p ON p.id = chain.project_id
       LEFT JOIN LATERAL (
         SELECT role, review_of_session_id FROM code_subagent_runs
          WHERE child_session_id = chain.id
          ORDER BY created_at DESC LIMIT 1
       ) r ON TRUE
      ORDER BY chain.depth ASC`,
    [sessionId]
  );
  if (rows.length === 0) {
    throw new AppError({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: `Code session ${sessionId} not found`,
      userMessage: '未找到该 Code 会话',
    });
  }
  const self = rows[0];
  if (self.role === 'reviewer' && self.review_of_session_id) {
    return resolveSessionWorkdir(db, self.review_of_session_id, depth + 1);
  }
  for (const row of rows) {
    if (row.worktree_status === 'creating') {
      throw new AppError({
        statusCode: 409,
        code: 'SESSION_BUSY',
        message: 'Worktree is being created',
        userMessage: '隔离目录正在创建，请稍后再发送',
      });
    }
    if (
      row.worktree_path &&
      row.worktree_status !== 'removed' &&
      row.worktree_status !== 'failed' &&
      row.worktree_status !== 'none'
    ) {
      return row.worktree_path;
    }
  }
  return self.project_abs_path;
}

/**
 * R2/E-B05：从持久化角色与父链推导有效权限；reviewer 永远只读，子任务不超过父上限。
 */
export async function resolveEffectivePermission(
  db: DbTx,
  sessionId: string
): Promise<CodePermissionMode> {
  const rows = await db.query<{
    id: string;
    permission_mode: CodePermissionMode;
    depth: number | string;
    role: string | null;
  }>(
    `WITH RECURSIVE chain AS (
       SELECT id, parent_session_id, permission_mode, 0 AS depth
         FROM code_sessions WHERE id = $1
       UNION ALL
       SELECT s.id, s.parent_session_id, s.permission_mode, chain.depth + 1
         FROM code_sessions s
         JOIN chain ON s.id = chain.parent_session_id
        WHERE chain.depth < 6
     )
     SELECT chain.id, chain.permission_mode, chain.depth, r.role
       FROM chain
       LEFT JOIN LATERAL (
         SELECT role FROM code_subagent_runs
          WHERE child_session_id = chain.id
          ORDER BY created_at DESC LIMIT 1
       ) r ON TRUE
      ORDER BY chain.depth ASC`,
    [sessionId]
  );
  if (rows.length === 0) return 'readonly';
  let effective: CodePermissionMode = 'full';
  for (const row of rows) {
    if (row.role === 'reviewer') return 'readonly';
    const mode = row.permission_mode ?? 'readonly';
    if (PERMISSION_RANK[mode] < PERMISSION_RANK[effective]) {
      effective = mode;
    }
  }
  return effective;
}

/** M9 S4a：切换 Agent 后，仅在下一条用户消息携带一次交接摘要；之后不重复灌入 */
export async function loadHandoffSummary(
  db: DbTx,
  sessionId: string
): Promise<string | undefined> {
  const lastHandoff = await db.query<{
    summary_text: string;
    created_at: Date | string;
  }>(
    `SELECT summary_text, created_at FROM code_session_handoffs
      WHERE code_session_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [sessionId]
  );
  if (!lastHandoff[0]) return undefined;
  const laterOwnerMessage = await db.query<{ id: string }>(
    `SELECT id FROM code_messages
      WHERE code_session_id = $1 AND sender_type = 'owner' AND created_at > $2
      LIMIT 1`,
    [sessionId, lastHandoff[0].created_at]
  );
  if (laterOwnerMessage.length > 0) return undefined;
  return lastHandoff[0].summary_text;
}

/** 统一构造 code.run_turn 载荷 */
export async function buildCodeRunTurnPayload(
  db: DbTx,
  session: CodeTurnSessionRow,
  input: CodeTurnPayloadInput
): Promise<Record<string, unknown>> {
  const cwd = await resolveSessionWorkdir(db, session.id);
  const permissionMode = await resolveEffectivePermission(db, session.id);
  return {
    sessionId: session.id,
    projectId: session.project_id,
    agentId: session.agent_id,
    cwd,
    prompt: input.content,
    workflowSkill: input.workflowSkill,
    permissionMode,
    runtimeKind: session.runtime_kind,
    sessionRef: session.external_session_ref,
    model: session.model_id,
    reasoningEffort: session.reasoning_effort,
    modelOptions: recordToModelOptions(session.model_options),
    workflowMode: session.workflow_mode ?? 'nbot',
    webSearchMode: session.web_search_mode ?? 'inherit',
    mcpPolicy: await getMcpPolicy(db, session.project_id),
    mcpServers: input.mcpServers ?? [],
    attachments: input.attachments,
    handoffSummary: input.handoffSummary,
    clientMsgId: input.clientMsgId,
    ...(input.leaseToken ? { leaseToken: input.leaseToken } : {}),
  };
}

/** 在会话锁内、调用传输前登记派发。领取与写入输入可以早于实际发送。 */
export async function recordCodeDispatch(tx: DbTx, sessionId: string, clientMsgId: string): Promise<void> {
  await tx.query(
    `WITH dispatched AS (
       UPDATE code_sessions
          SET dispatch_seq = dispatch_seq + 1, active_dispatch_seq = dispatch_seq + 1,
              active_run_id = NULL, status = 'running', updated_at = NOW()
        WHERE id = $1
        RETURNING dispatch_seq
     )
     UPDATE code_messages m SET dispatch_seq = dispatched.dispatch_seq
       FROM dispatched WHERE m.code_session_id = $1 AND m.client_msg_id = $2`,
    [sessionId, clientMsgId]
  );
}

/** 只有本次领取或派发留下的临时运行态可以回退。 */
export async function resetIdleAfterQueueDispatch(tx: DbTx, sessionId: string, clientMsgId: string): Promise<void> {
  await tx.query(
    `UPDATE code_sessions SET status = 'idle', active_dispatch_seq = NULL, updated_at = NOW()
      WHERE id = $1 AND status = 'running' AND active_run_id IS NULL
        AND (active_dispatch_seq IS NULL OR active_dispatch_seq = (
          SELECT dispatch_seq FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2
        ))`,
    [sessionId, clientMsgId]
  );
}

/** 有派发世代的轮次按持久归属裁决，历史快照沿用原有对账依据。 */
export async function isRetiredCodeRun(
  tx: DbTx,
  sessionId: string,
  runId: string,
  clientMsgId: string | null
): Promise<boolean> {
  const [terminal] = await tx.query<{ retired: boolean }>(
    `WITH candidate AS (
       SELECT r.status, r.started_at, m.created_at,
              COALESCE(r.dispatch_seq, m.dispatch_seq) AS dispatch_seq,
              s.dispatch_seq AS latest_dispatch_seq, s.active_dispatch_seq, s.active_run_id
         FROM code_sessions s
         LEFT JOIN code_turn_runs r ON r.code_session_id = s.id AND r.run_id = $2
         LEFT JOIN code_messages m ON m.code_session_id = s.id AND m.client_msg_id = COALESCE($3, r.client_msg_id)
        WHERE s.id = $1
    )
    SELECT COALESCE(candidate.status = 'superseded', FALSE)
      OR (candidate.dispatch_seq IS NOT NULL AND (
        candidate.dispatch_seq < candidate.latest_dispatch_seq OR
        (candidate.active_dispatch_seq IS NULL AND candidate.active_run_id IS DISTINCT FROM $2)
      )) OR EXISTS (
       SELECT 1 FROM code_session_events e
       LEFT JOIN code_turn_runs finished
         ON finished.code_session_id = e.code_session_id AND finished.run_id = e.run_id
       LEFT JOIN code_messages finished_input
         ON finished_input.code_session_id = e.code_session_id AND finished_input.client_msg_id = finished.client_msg_id
      WHERE e.code_session_id = $1 AND e.kind IN ('done', 'error')
        AND e.payload->>'terminalApplied' = 'true'
        AND (e.run_id = $2 OR (candidate.dispatch_seq IS NULL AND
          COALESCE(finished_input.created_at, finished.started_at) > COALESCE(candidate.created_at, candidate.started_at)))
    ) AS retired FROM candidate`,
    [sessionId, runId, clientMsgId]
  );
  return terminal?.retired === true;
}

/** 活动轮次接管时持久化替换关系，覆盖后续轮次未发终态就断线的情况。 */
export async function retireReplacedCodeRuns(tx: DbTx, sessionId: string, runId: string): Promise<void> {
  await tx.query(
    `UPDATE code_turn_runs previous
        SET status = 'superseded', ended_at = COALESCE(previous.ended_at, clock_timestamp())
       FROM code_turn_runs latest
       LEFT JOIN code_messages latest_input
         ON latest_input.code_session_id = latest.code_session_id AND latest_input.client_msg_id = latest.client_msg_id
      WHERE latest.code_session_id = $1 AND latest.run_id = $2
        AND previous.code_session_id = latest.code_session_id AND previous.run_id <> latest.run_id
        AND previous.status = 'running'
        AND CASE WHEN previous.dispatch_seq IS NOT NULL AND latest.dispatch_seq IS NOT NULL
          THEN previous.dispatch_seq < latest.dispatch_seq
          ELSE COALESCE((SELECT m.created_at FROM code_messages m
                          WHERE m.code_session_id = previous.code_session_id AND m.client_msg_id = previous.client_msg_id),
                        previous.started_at) < COALESCE(latest_input.created_at, latest.started_at)
        END`,
    [sessionId, runId]
  );
}

/** 调用方先锁会话行。已结束或被替换的轮次只能结清送达。 */
export async function bindQueuedRun(
  tx: DbTx,
  sessionId: string,
  runId: string,
  clientMsgId: string
): Promise<'bound' | 'retired' | 'blocked'> {
  if (await isRetiredCodeRun(tx, sessionId, runId, clientMsgId)) return 'retired';
  const [bound] = await tx.query<{ replaced: boolean }>(
    `UPDATE code_sessions s
        SET active_run_id = $2, status = CASE WHEN s.active_run_id = $2 THEN s.status ELSE 'running' END,
            updated_at = NOW()
       FROM code_sessions old
      WHERE s.id = $1 AND old.id = s.id AND (
        s.active_run_id = $2 OR (s.active_run_id IS NULL AND s.status IN ('running', 'idle', 'failed'))
      ) RETURNING old.active_run_id IS NULL AS replaced`,
    [sessionId, runId]
  );
  if (!bound) return 'blocked';
  if (bound.replaced) await retireReplacedCodeRuns(tx, sessionId, runId);
  return 'bound';
}
