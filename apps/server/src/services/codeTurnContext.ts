/**
 * Code 轮次派发上下文（apps/server）
 * 职责：集中构造 code.run_turn 载荷，避免路由与 Hub 自动派活两处字段漂移。
 */
import {
  ContextExclusionIdsSchema,
  type ContextExclusionSnapshot,
  type WorkflowItemId,
} from '@nbot/shared';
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
import { AppError, contextExclusionError } from '../lib/errors.js';
import { applicableExclusionIds, requireContextDispatchReady } from './codeDispatchState.js';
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
  context_prefs_revision?: string | null;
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
  contextExclusion?: ContextExclusionSnapshot | null;
}

/** 自动生成的运行使用自身会话偏好。旧任务的 NULL 快照仍以任务原始选择为准。 */
export function generatedContextExclusionIds(value: unknown, mode: unknown, skill: WorkflowSkillId): WorkflowItemId[] {
  const parsed = ContextExclusionIdsSchema.safeParse(value ?? []);
  if (!parsed.success) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
  return applicableExclusionIds(parsed.data, mode, skill);
}

export async function assertRecoveryContextDispatch(tx: DbTx, sessionId: string, mode: unknown, skill: WorkflowSkillId): Promise<void> {
  const [row] = await tx.query<{ context_session_exclusions: unknown; context_exclusion_snapshot: unknown }>(
    `SELECT s.context_session_exclusions, COALESCE(m.context_exclusion_snapshot,q.context_exclusion_snapshot) AS context_exclusion_snapshot
       FROM code_sessions s LEFT JOIN LATERAL (
         SELECT client_msg_id FROM code_messages WHERE code_session_id=s.id AND sender_type='owner'
         ORDER BY created_at DESC,id DESC LIMIT 1
       ) previous ON TRUE
       LEFT JOIN code_messages m ON m.code_session_id=s.id AND m.client_msg_id=COALESCE(s.active_dispatch_client_msg_id,previous.client_msg_id)
       LEFT JOIN code_send_queue q ON q.code_session_id=s.id AND q.client_msg_id=COALESCE(s.active_dispatch_client_msg_id,previous.client_msg_id)
      WHERE s.id=$1`, [sessionId]);
  requireContextDispatchReady(row?.context_exclusion_snapshot);
  if (generatedContextExclusionIds(row?.context_session_exclusions, mode, skill).length) {
    throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
  }
}

/** 发送前二次确认准备载荷所依赖的会话配置。 */
export function sameCodeTurnSettings(before: CodeTurnSessionRow, after: CodeTurnSessionRow): boolean {
  return before.project_id === after.project_id && before.worker_node_id === after.worker_node_id &&
    before.project_abs_path === after.project_abs_path && before.agent_id === after.agent_id &&
    before.external_session_ref === after.external_session_ref && before.permission_mode === after.permission_mode &&
    before.model_id === after.model_id && before.reasoning_effort === after.reasoning_effort &&
    JSON.stringify(before.model_options) === JSON.stringify(after.model_options) &&
    before.runtime_kind === after.runtime_kind && before.workflow_mode === after.workflow_mode &&
    before.web_search_mode === after.web_search_mode && before.active_workflow_skill === after.active_workflow_skill &&
    (before.recovery_status !== 'recovering' || before.context_prefs_revision === after.context_prefs_revision);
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
            s.archived_at, s.stop_requested_at, s.active_run_id, s.recovery_status, s.context_prefs_revision::text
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
  return (await resolveEffectivePermissions(db, { sessionId })).get(sessionId) ?? 'readonly';
}

/** 握手与单会话派发使用同一条父链权限规则。 */
export async function resolveEffectivePermissions(
  db: DbTx,
  owner: { sessionId: string } | { nodeId: string } | { subtreeId: string }
): Promise<Map<string, CodePermissionMode>> {
  const rows = await db.query<{
    session_id: string;
    permission_mode: CodePermissionMode;
    role: string | null;
  }>(
    `WITH RECURSIVE ${'subtreeId' in owner ? `affected AS (
       SELECT id FROM code_sessions WHERE id=$1
       UNION SELECT s.id FROM code_sessions s JOIN affected a ON s.parent_session_id=a.id
     ), ` : ''}chain AS (
       SELECT s.id AS session_id, s.id, s.parent_session_id, s.permission_mode, 0 AS depth
         FROM code_sessions s
        WHERE ${'sessionId' in owner ? 's.id = $1' : 'subtreeId' in owner ? 's.id IN (SELECT id FROM affected)' :
          's.project_id IN (SELECT id FROM authorized_projects WHERE worker_node_id = $1)'}
       UNION ALL
       SELECT chain.session_id, s.id, s.parent_session_id, s.permission_mode, chain.depth + 1
         FROM code_sessions s
         JOIN chain ON s.id = chain.parent_session_id
        WHERE chain.depth < 6
     )
     SELECT chain.session_id, chain.permission_mode, r.role
       FROM chain
       LEFT JOIN LATERAL (
         SELECT role FROM code_subagent_runs
          WHERE child_session_id = chain.id
          ORDER BY created_at DESC LIMIT 1
       ) r ON TRUE
      ORDER BY chain.session_id, chain.depth`,
    ['sessionId' in owner ? owner.sessionId : 'subtreeId' in owner ? owner.subtreeId : owner.nodeId]
  );
  const permissions = new Map<string, CodePermissionMode>();
  for (const row of rows) {
    const effective = permissions.get(row.session_id) ?? 'full';
    const mode = row.role === 'reviewer' ? 'readonly' : row.permission_mode ?? 'readonly';
    permissions.set(row.session_id, PERMISSION_RANK[mode] < PERMISSION_RANK[effective] ? mode : effective);
  }
  return permissions;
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
  requireContextDispatchReady(input.contextExclusion);
  if (session.recovery_status === 'recovering' && input.clientMsgId === `recovery:${session.id}` && input.content === '') {
    await assertRecoveryContextDispatch(db, session.id, session.workflow_mode, input.workflowSkill);
  }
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
    ...(input.contextExclusion ? { contextExclusion: input.contextExclusion } : {}),
    ...(input.leaseToken ? { leaseToken: input.leaseToken } : {}),
  };
}
