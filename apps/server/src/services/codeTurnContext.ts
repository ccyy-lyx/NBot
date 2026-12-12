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
  return {
    sessionId: session.id,
    projectId: session.project_id,
    agentId: session.agent_id,
    cwd: session.project_abs_path,
    prompt: input.content,
    workflowSkill: input.workflowSkill,
    permissionMode: session.permission_mode,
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
