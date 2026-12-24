/**
 * Code 远程工作台核心路由（apps/server，全部严格限制仅主人访问）
 * 职责：
 * 1) 暴露目标电脑在线态、7 大外部代码助手状态与授权项目目录管理；
 * 2) 落实离线硬拦截（409 WORKER_OFFLINE，绝不悄悄排队）但离线允许完整浏览历史消息与改动；
 * 3) 支持同目录多会话并行并实时返回 concurrentWarningCount 覆盖提醒计数，支持会话中途随时切换内置工作流技能。
 */
import type { FastifyInstance } from 'fastify';
import {
  AuthorizedProjectCreateReqSchema,
  CodeProjectClaimReqSchema,
  CODE_AGENT_IDS,
  CODE_RUNTIME_LABELS,
  CodeEventsQuerySchema,
  CodeMcpPolicyUpdateReqSchema,
  CodeQuestionAnswerReqSchema,
  CodeSendMessageReqSchema,
  CodeSendQueueLookupQuerySchema,
  ContextExclusionReqSchema,
  ContextExclusionSnapshotSchema,
  CodeSessionCreateReqSchema,
  CodeSessionSettingsReqSchema,
  CodeSessionSwitchAgentReqSchema,
  CodeModelPreferencesUpdateReqSchema,
  createError,
  createSuccess,
  ErrorCode,
  redactSensitiveText,
  UuidSchema,
  type AuthorizedProjectDto,
  type CodeAgentCapabilitiesDto,
  type CodeAgentId,
  type CodeAgentModelDto,
  type CodeAgentStatusDto,
  type CodeAttachmentMetaDto,
  type CodeCapabilitySnapshotDto,
  type CodeMcpAuditDto,
  type CodeMessageDto,
  type CodeSendMessageQueuedDto,
  type CodeSendMessageReq,
  type CodeMessageEventItem,
  type CodeModelOptionSelection,
  type CodeModelPreferencesDto,
  type CodeModelPreferencesListDto,
  type CodePermissionMode,
  type CodePermissionRuleDto,
  type CodeQuestionDto,
  type CodeQueuedSendDto,
  type CodeSendQueueDeleteDto,
  type CodeSendQueueListDto,
  type CodeSendQueueLookupDto,
  type CodeRecoveryStatus,
  type CodeSessionDto,
  type CodeSessionStatus,
  type CodeSubagentRunDto,
  type CodeStreamEventDto,
  type CodeStreamReplayDto,
  type CodeWebSearchMode,
  type CodeWorkspaceStatusDto,
  type CodeWorkflowMode,
  type CodeWorktreeStatus,
  type CodeWorktreeStatusDto,
  type ContextDeliveryDto,
  type RuntimeKind,
  type WorkflowSkillId,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError, contextExclusionError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import {
  archiveAttention, findActivePendingQuestion, hasActivePendingApproval, invalidateAttentionVisibility,
  reconcileStaleWaitingStateTx, recordPendingAttention, settlePendingAttention,
  sourceActivitySql, sourceCardClassSql, sourceInactiveReasonSql,
} from '../services/codeAttention.js';
import type { ClientHub } from '../ws/clientHub.js';
import type { CodeSendDispatcher } from '../services/codeSendDispatcher.js';
import {
  captureCodeDispatchConnection, codeDispatchBlocked, codeRunFrame, codeStopEpoch, codeStopPending,
  hasPendingChildFollowup, hasPendingCodeTerminal, hasPendingSubagentStop, lockCodeDispatchSlot, markCodeDispatchNotCalled, publishCodeDispatch,
  readCodeDispatchInput, recordCodeDispatchInvoked, sendToCapturedWorker, unprovenExpiredDispatchSql,
  withCodeSessionDispatch, withCodeSessionDispatches, withCodeNodeAuthorization, RECOVERY_DISPATCH_KEY,
  writeCodeDispatchStop, writeCodeStopWithCascade, type CodeDispatchConnection, type CodeDispatchSlot, type CodeStopResult,
} from '../services/codeDispatchState.js';
import {
  captureNewInputOwnershipTx,
  cancelUnsentDirectInputTx,
  dispatchOwnershipError,
  lockTargetInstallBeforeSessionSlot,
  ownedInputHandoffState,
  ownershipInsertValues,
  readDeviceBindingByNode,
  readOwnershipFromInput,
  requireSubmitter,
  validateOwnedDispatchTx,
  type DispatchOwnership,
  type LockedDeviceBinding,
} from '../services/workerDeviceDispatch.js';
import type { SubagentOrchestrator } from '../services/subagentOrchestrator.js';
import {
  abandonRecovery,
  recoverSession,
  toRecoveryDto,
} from '../services/codeRecovery.js';
import { createSessionWorktree, WORKTREE_PREPARATION_KEY } from '../services/codeWorktree.js';
import {
  assertFrozenContextDispatch, assertNoForeignProjectOccupancy, CodeSessionContextService, contextError, contextExclusionIds,
  freezeContextExclusions, initialContextDelivery, loadContextScope, readContextDelivery,
} from '../services/codeSessionContext.js';
import { findProjectRevocationNode, persistProjectRevocation, PROJECT_REVOCATIONS_KEY } from '../services/codeProjectRevocations.js';
import {
  buildCodeMcpServers,
  buildCodeRunTurnPayload,
  getMcpPolicy,
  loadCodeTurnSession,
  loadHandoffSummary,
  recordToModelOptions,
  resolveEffectivePermission,
  resolveEffectivePermissions,
  resolveSessionWorkdir,
  sameCodeTurnSettings,
  type CodeMcpRuntimeConfig,
} from '../services/codeTurnContext.js';
import {
  buildDefaultAgentsStatus,
  WorkerRpcRejection,
  type WorkerHub,
  type WorkerNodeConnection,
} from '../ws/workerHub.js';

interface WorkerNodeRow {
  id: string;
  node_key: string;
  hostname: string;
  platform: string;
  online: boolean;
  agents_status: Record<string, Partial<CodeAgentStatusDto>>;
  last_seen_at: Date | string;
}

interface ProjectRow {
  id: string;
  worker_node_id: string;
  name: string;
  abs_path: string;
  active_count?: string | number;
  created_at: Date | string;
}

/** 接管校验使用的设备绑定快照（与 worker_device_bindings 列名对应） */
interface DeviceBindingSnapshot extends Record<string, unknown> {
  install_id: string;
  owner_id: string;
  node_id: string | null;
  phase: string;
  bound_at: Date | string | null;
  revision: number;
}

interface SessionJoinedRow {
  id: string;
  project_id: string;
  worker_node_id: string;
  project_name: string;
  project_abs_path: string;
  agent_id: CodeAgentId;
  title: string;
  active_workflow_skill: WorkflowSkillId;
  status: CodeSessionStatus;
  external_session_ref: string | null;
  permission_mode: CodePermissionMode;
  model_id: string | null;
  reasoning_effort: string | null;
  /** 模型级档位对象：{ reasoningEffort: 'ultra', speed: 'fast' } */
  model_options?: Record<string, unknown> | null;
  agent_switched_at: Date | string | null;
  runtime_kind: RuntimeKind;
  runtime_impl: string | null;
  provider_meta: Record<string, unknown>;
  requested_permission_mode: CodePermissionMode | null;
  effective_permission_mode: CodePermissionMode | null;
  archived_at: Date | string | null;
  stop_requested_at?: Date | string | null;
  /** O9：工作流 / 联网 / 能力快照；旧查询缺失时按默认值处理 */
  workflow_mode?: CodeWorkflowMode | null;
  web_search_mode?: CodeWebSearchMode | null;
  capability_snapshot?: Record<string, unknown> | null;
  /** B2-1：父子会话与血缘 */
  parent_session_id?: string | null;
  root_session_id?: string | null;
  relationship_to_parent?: 'subagent' | 'fork' | null;
  delegated_from?: Record<string, unknown> | null;
  depth?: number | string | null;
  subagent_count?: number | string | null;
  awaiting_subagent_count?: number | string | null;
  /** B2-3：worktree 摘要 */
  worktree_status?: CodeWorktreeStatus | null;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  worktree_base_branch?: string | null;
  worktree_error?: string | null;
  /** B2-4：恢复状态 */
  recovery_status?: CodeRecoveryStatus | null;
  recovery_error?: string | null;
  recovery_checked_at?: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ModelPreferenceRow extends Record<string, unknown> {
  agent_id: string;
  hidden_models: string[] | null;
  favorite_models: string[] | null;
  model_order: string[] | null;
  revision: number | string;
  updated_at: Date | string;
}

interface QueuedSendRow {
  [key: string]: unknown;
  id: string;
  code_session_id: string;
  client_msg_id: string;
  content: string;
  workflow_skill: WorkflowSkillId;
  attachments: CodeAttachmentMetaDto[];
  status: CodeQueuedSendDto['status'];
  position: number | string;
  error: string | null;
  worker_ack_at?: Date | string | null;
  run_id?: string | null;
  attempts?: number | string | null;
  last_attempt_at?: Date | string | null;
  last_error?: string | null;
  context_delivery?: unknown;
  created_at: Date | string;
}

interface McpAuditRow {
  [key: string]: unknown;
  id: string;  code_session_id: string | null;
  session_title: string;
  project_id: string | null;
  event_id: string;
  server_name: string;
  tool_name: string;
  risk: 'read' | 'write' | 'unknown';
  status: 'completed' | 'failed' | 'cancelled';
  duration_ms: number | string | null;
  arguments_preview: string;
  result_preview: string;
  actor_user_id: string | null;
  created_at: Date | string;
}

/** 归档/删除生命周期所需的会话裸字段 */interface LifecycleSessionRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  worker_node_id: string;
  title: string;
  agent_id: CodeAgentId;
  status: CodeSessionStatus;
  archived_at: Date | string | null;
}

/** 无记录时返回默认空偏好；revision=0 让前端首次保存可走 expectedRevision=0 */
function emptyModelPreferences(agentId: CodeAgentId): CodeModelPreferencesDto {
  return {
    agentId,
    hiddenModels: [],
    favoriteModels: [],
    modelOrder: [],
    revision: 0,
    updatedAt: '',
  };
}

function toModelPreferences(
  agentId: CodeAgentId,
  row: ModelPreferenceRow | undefined
): CodeModelPreferencesDto {
  if (!row) return emptyModelPreferences(agentId);
  return {
    agentId,
    hiddenModels: Array.isArray(row.hidden_models) ? row.hidden_models : [],
    favoriteModels: Array.isArray(row.favorite_models)
      ? row.favorite_models
      : [],
    modelOrder: Array.isArray(row.model_order) ? row.model_order : [],
    revision: Number(row.revision) || 0,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at ?? ''),
  };
}

/** 把账号偏好注入能力目录；隐藏项保留在列表里，只打 hidden 标记 */
function applyModelPreferences(
  capabilities: CodeAgentCapabilitiesDto,
  preferences: CodeModelPreferencesDto
): CodeAgentCapabilitiesDto {
  // 偏好快照始终下发：选择器保存时需要完整的 hidden/favorite/order 与 revision，
  // 只靠每个模型上的布尔标记无法还原隐藏项和自定义排序。
  if (
    preferences.hiddenModels.length === 0 &&
    preferences.favoriteModels.length === 0 &&
    preferences.modelOrder.length === 0
  ) {
    return { ...capabilities, modelPreferences: preferences };
  }
  const hidden = new Set(preferences.hiddenModels);
  const favorite = new Set(preferences.favoriteModels);
  const orderIndex = new Map(
    preferences.modelOrder.map((modelId, index) => [modelId, index])
  );
  return {
    ...capabilities,
    modelPreferences: preferences,
    models: capabilities.models.map((model) => ({
      ...model,
      hidden: hidden.has(model.id),
      favorite: favorite.has(model.id),
      ...(orderIndex.has(model.id)
        ? { order: orderIndex.get(model.id) ?? 0 }
        : {}),
    })),
  };
}

/** 读取当前账号对单个助手的偏好；无记录返回 revision=0 默认值 */
async function loadModelPreferences(
  dbContext: DbContext,
  userId: string,
  agentId: CodeAgentId
): Promise<CodeModelPreferencesDto> {
  const rows = await dbContext.query<ModelPreferenceRow>(
    `SELECT agent_id, hidden_models, favorite_models, model_order, revision, updated_at
     FROM code_model_preferences
     WHERE user_id = $1 AND agent_id = $2`,
    [userId, agentId]
  );
  return toModelPreferences(agentId, rows[0]);
}

interface PermissionRuleJoinedRow {
  id: string;
  worker_node_id: string;
  project_id: string;
  project_name: string;
  action_type: CodePermissionRuleDto['actionType'];
  match_key: string;
  target_path: string | null;
  command_text: string | null;
  created_by: string;
  created_at: Date | string;
  last_used_at: Date | string | null;
  use_count: number | string;
  revoked_at: Date | string | null;
}

interface CodeMessageRow {
  id: string;
  code_session_id: string;
  sender_type: 'owner' | 'agent' | 'system';
  workflow_skill: WorkflowSkillId | null;
  workflow_mode?: CodeWorkflowMode | null;
  content: string;
  events_json: CodeMessageEventItem[];
  attachments?: CodeAttachmentMetaDto[];
  client_msg_id: string | null;
  context_delivery?: unknown;
  created_at: Date | string;
}

interface CodeQuestionRow {
  [key: string]: unknown;
  id: string;
  code_session_id: string;
  req_id: string;
  title: string;
  questions_json: CodeQuestionDto['questions'];
  response_mode: CodeQuestionDto['responseMode'];
  status: CodeQuestionDto['status'];
  answers_json: CodeQuestionDto['answers'];
  closed_reason: string | null;
  created_at: Date | string;
  answered_at: Date | string | null;
  card_class: 'active' | 'history';
  inactive_reason?: 'archived' | 'superseded' | 'unavailable' | null;
  source_active?: boolean;
}

interface CodeSessionEventRow {
  [key: string]: unknown;
  seq: string | number;
  event_id: string;
  kind: string;
  payload: Record<string, unknown>;
  run_id: string | null;
  provider_item_id: string | null;
  parent_id: string | null;
  created_at: Date | string;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

/** DTO 数组 -> JSONB 对象；只保留字符串/布尔值，非法项丢弃 */
function modelOptionsToRecord(
  selections: CodeModelOptionSelection[] | undefined
): Record<string, string | boolean> {
  const record: Record<string, string | boolean> = {};
  for (const selection of selections ?? []) {
    const id = selection?.id?.trim();
    if (!id) continue;
    if (typeof selection.value === 'string' || typeof selection.value === 'boolean') {
      record[id] = selection.value;
    }
  }
  return record;
}

/** 每个助手默认原生通道；切换 Agent 时也必须同步更新，不能沿用旧 Agent 的 runtime_kind */
function defaultRuntimeKindForAgent(agentId: CodeAgentId): RuntimeKind {
  if (agentId === 'codex') return 'codex-app-server';
  if (agentId === 'opencode') return 'opencode-server';
  if (agentId === 'cursor') return 'cursor-sdk';
  if (agentId === 'dsh') return 'acp';
  return 'acp';
}

/** 从档位选择中取思考强度，兼容旧的 reasoningEffort 字段 */
function reasoningFromOptions(
  options: CodeModelOptionSelection[] | undefined
): string | null {
  const match = (options ?? []).find(
    (selection) => selection.id === 'reasoningEffort'
  );
  return typeof match?.value === 'string' && match.value.trim()
    ? match.value.trim()
    : null;
}

/** 校验档位属于该模型声明的范围；目录没有描述符时按旧逻辑放行 */
function assertModelOptions(
  model: CodeAgentModelDto | undefined,
  options: CodeModelOptionSelection[] | undefined
): void {
  if (!options || options.length === 0) return;
  // 旧 Worker/旧缓存没有 options 字段：无法校验，按旧逻辑放行
  if (!model || model.options == null) return;
  const descriptors = model.options;
  if (descriptors.length === 0) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: `Model ${model.id} declares no options`,
      userMessage: '该模型没有声明额外档位，请移除所选档位后重试',
    });
  }
  for (const selection of options) {
    const descriptor = descriptors.find((item) => item.id === selection.id);
    if (!descriptor) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: `Model option ${selection.id} is not declared by model ${model?.id ?? 'unknown'}`,
        userMessage: '该模型不支持这个选项，请从可选档位中选择',
      });
    }
    if (descriptor.kind === 'boolean') {
      if (typeof selection.value !== 'boolean') {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Model option ${selection.id} expects boolean`,
          userMessage: '该选项只接受开/关两种值',
        });
      }
      continue;
    }
    const allowed = descriptor.values?.some(
      (value) => value.value === selection.value
    );
    if (!allowed) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: `Model option ${selection.id} does not accept ${String(selection.value)}`,
        userMessage: '该模型不支持这个档位，请从可选值中选择',
      });
    }
  }
}

/** O10：持久队列行转 DTO；附件只保留元数据 */
function toQueuedSendDto(row: QueuedSendRow): CodeQueuedSendDto {
  const contextDelivery = readContextDelivery(row.context_delivery);
  return {
    id: row.id,
    sessionId: row.code_session_id,
    clientMsgId: row.client_msg_id,
    content: row.content,
    workflowSkill: row.workflow_skill,
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    status: row.status,
    position: Number(row.position) || 1,
    error: row.error,
    workerAckAt: row.worker_ack_at ? toIso(row.worker_ack_at) : null,
    runId: row.run_id ?? null,
    attempts: Number(row.attempts ?? 0),
    lastAttemptAt: row.last_attempt_at ? toIso(row.last_attempt_at) : null,
    lastError: row.last_error ?? null,
    ...(contextDelivery ? { contextDelivery } : {}),
    createdAt: toIso(row.created_at),
  };
}

function toMcpAuditDto(row: McpAuditRow): CodeMcpAuditDto {  return {
    id: row.id,
    codeSessionId: row.code_session_id,
    sessionTitle: row.session_title,
    projectId: row.project_id,
    eventId: row.event_id,
    serverName: row.server_name,
    toolName: row.tool_name,
    risk: row.risk,
    status: row.status,
    durationMs:
      row.duration_ms === null || row.duration_ms === undefined
        ? null
        : Math.max(0, Number(row.duration_ms) || 0),
    argumentsPreview: row.arguments_preview ?? '',
    resultPreview: row.result_preview ?? '',
    actorUserId: row.actor_user_id,
    createdAt: toIso(row.created_at),
  };
}

/** O9：能力快照只接受白名单字段；旧数据/缺字段返回 null，前端显示未探测 */
function toCapabilitySnapshot(
  value: Record<string, unknown> | null | undefined
): CodeCapabilitySnapshotDto | null {
  if (!value || typeof value !== 'object') return null;
  const skills = Array.isArray(value.skills)
    ? value.skills
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name.slice(0, 128) : '',
          ...(typeof item.source === 'string' ? { source: item.source.slice(0, 64) } : {}),
        }))
        .filter((item) => item.name)
    : [];
  const mcpServers = Array.isArray(value.mcpServers)
    ? value.mcpServers
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name.slice(0, 128) : '',
          toolCount: typeof item.toolCount === 'number' && item.toolCount >= 0 ? item.toolCount : 0,
          enabled: item.enabled !== false,
        }))
        .filter((item) => item.name)
    : [];
  const probedAt = typeof value.probedAt === 'string' ? value.probedAt : null;
  if (skills.length === 0 && mcpServers.length === 0 && !probedAt) return null;
  return {
    skills,
    mcpServers,
    ...(value.workflowMode === 'nbot' || value.workflowMode === 'native' || value.workflowMode === 'off'
      ? { workflowMode: value.workflowMode }
      : {}),
    ...(value.webSearchMode === 'inherit' || value.webSearchMode === 'on' || value.webSearchMode === 'off'
      ? { webSearchMode: value.webSearchMode }
      : {}),
    ...(typeof value.webSearchSupported === 'boolean'
      ? { webSearchSupported: value.webSearchSupported }
      : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason.slice(0, 300) } : {}),
    probedAt,
  };
}

function toSessionDto(row: SessionJoinedRow): CodeSessionDto {
  const runtimeKind: RuntimeKind = row.runtime_kind ?? 'acp';
  const runtimeImpl = row.runtime_impl ?? null;
  const providerMeta = sanitizeProviderMeta(row.provider_meta);
  const isFallback = runtimeImpl === 'fallback-acp';
  const badge = isFallback
    ? 'fallback'
    : runtimeKind === 'acp'
      ? 'acp'
      : runtimeKind === 'cursor-sdk' && !runtimeImpl
        ? 'fallback'
        : 'native';
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    projectAbsPath: row.project_abs_path,
    agentId: row.agent_id,
    title: row.title,
    activeWorkflowSkill: row.active_workflow_skill,
    status: row.status,
    externalSessionRef: row.external_session_ref,
    permissionMode: row.permission_mode,
    requestedPermissionMode:
      row.requested_permission_mode ?? row.permission_mode,
    effectivePermissionMode:
      row.effective_permission_mode ?? row.permission_mode,
    modelId: row.model_id,
    reasoningEffort: row.reasoning_effort,
    modelOptions: recordToModelOptions(row.model_options),
    runtimeKind,
    runtimeImpl,
    runtimeLabel: CODE_RUNTIME_LABELS[runtimeKind],
    runtimeBadge: badge,
    runtimeReason: isFallback
      ? typeof providerMeta.runtimeReason === 'string'
        ? providerMeta.runtimeReason
        : '原生通道不可用，已回退'
      : null,
    providerMeta,
    agentSwitchedAt: row.agent_switched_at ? toIso(row.agent_switched_at) : null,
    archivedAt: row.archived_at ? toIso(row.archived_at) : null,
    stopRequestedAt: row.stop_requested_at ? toIso(row.stop_requested_at) : null,
    workflowMode: row.workflow_mode ?? 'nbot',
    webSearchMode: row.web_search_mode ?? 'inherit',
    capabilitySnapshot: toCapabilitySnapshot(row.capability_snapshot),
    parentSessionId: row.parent_session_id ?? null,
    rootSessionId: row.root_session_id ?? row.id,
    relationshipToParent: row.relationship_to_parent ?? null,
    depth: Number(row.depth ?? 0),
    ...(row.subagent_count !== undefined && row.subagent_count !== null
      ? { subagentCount: Number(row.subagent_count) }
      : {}),
    ...(row.awaiting_subagent_count !== undefined &&
    row.awaiting_subagent_count !== null
      ? { awaitingSubagentCount: Number(row.awaiting_subagent_count) }
      : {}),
    worktreeStatus: row.worktree_status ?? 'none',
    worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null,
    worktreeBaseBranch: row.worktree_base_branch ?? null,
    worktreeError: row.worktree_error ?? null,
    recoveryStatus: row.recovery_status ?? 'none',
    recoveryError: row.recovery_error ?? null,
    recoveryCheckedAt: row.recovery_checked_at
      ? toIso(row.recovery_checked_at)
      : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** 只对外暴露允许字段：凭据、账号目录与环境变量一律剔除 */
function sanitizeProviderMeta(
  raw: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const blocked = /token|secret|password|credential|apikey|api_key|auth|env/i;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === RECOVERY_DISPATCH_KEY || key === WORKTREE_PREPARATION_KEY || blocked.test(key)) continue;
    if (typeof value === 'string' && value.length > 512) {
      result[key] = value.slice(0, 512);
    } else if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      result[key] = value;
    } else if (Array.isArray(value)) {
      result[key] = value.slice(0, 32);
    }
  }
  return result;
}

function toPermissionRuleDto(row: PermissionRuleJoinedRow): CodePermissionRuleDto {
  return {
    id: row.id,
    workerNodeId: row.worker_node_id,
    projectId: row.project_id,
    projectName: row.project_name,
    actionType: row.action_type,
    matchKey: row.match_key,
    targetPath: row.target_path,
    commandText: row.command_text,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    lastUsedAt: row.last_used_at ? toIso(row.last_used_at) : null,
    useCount: Number(row.use_count ?? 0),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
  };
}

function toMessageDto(row: CodeMessageRow): CodeMessageDto {
  const contextDelivery = readContextDelivery(row.context_delivery);
  return {
    id: row.id,
    codeSessionId: row.code_session_id,
    senderType: row.sender_type,
    workflowSkill: row.workflow_skill,
    workflowMode: row.workflow_mode ?? null,
    content: row.content,
    events: Array.isArray(row.events_json) ? row.events_json : [],
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    clientMsgId: row.client_msg_id,
    ...(contextDelivery ? { contextDelivery } : {}),
    createdAt: toIso(row.created_at),
  };
}

function toQuestionDto(row: CodeQuestionRow): CodeQuestionDto {
  if (row.card_class !== 'active' && row.card_class !== 'history') {
    throw new AppError({
      statusCode: 500, code: ErrorCode.INTERNAL_ERROR,
      message: 'Question cardClass projection missing', userMessage: '提问卡暂时无法读取，请稍后重试',
    });
  }
  const cardClass = row.card_class;
  return {
    id: row.id,
    cardClass,
    ...(row.inactive_reason ? { inactiveReason: row.inactive_reason } : {}),
    codeSessionId: row.code_session_id,
    reqId: row.req_id,
    title: row.title,
    questions: Array.isArray(row.questions_json) ? row.questions_json : [],
    responseMode: row.response_mode === 'followup' ? 'followup' : 'blocking',
    status: row.status,
    answers: row.answers_json ?? null,
    closedReason: row.closed_reason,
    createdAt: toIso(row.created_at),
    answeredAt: row.answered_at ? toIso(row.answered_at) : null,
  };
}

export interface CodeRoutesOptions {
  /** S10 注册：查询待处理审批总数供状态面板置顶提醒 */
  getPendingApprovalsCount?: () => Promise<number>;
  /** S10 注册：会话中止时同步将全部待处理审批置为 aborted 并广播给主人 */
  onSessionAborted?: (sessionId: string, approvalIds?: string[], questionIds?: string[]) => Promise<void>;
  onQueueCanceled?: (result: CodeStopResult) => void;
  /** B2-5：Hub 侧队列自动派活；未注入时保持旧行为 */
  dispatcher?: CodeSendDispatcher;
  isRunDispatchReady?: () => boolean;
  /** B2-1：子智能体编排；未注入时不提供子任务能力 */
  subagentOrchestrator?: SubagentOrchestrator;
  /** B2-1：nbot-code MCP 注入；未配置时不注入 */
  mcp?: CodeMcpRuntimeConfig;
}

function directDispatchBusy(sessionId: string): AppError {
  return new AppError({ statusCode: 409, code: ErrorCode.SESSION_BUSY,
    message: `Session ${sessionId} cannot authorize this dispatch`, userMessage: '会话状态已变化，请稍后再发送' });
}

/** S17：归档截止前遗留/失效的旧提问不是已回答或关闭结果，固定返回不可操作冲突。 */
function inactiveQuestionError(): AppError {
  return new AppError({ statusCode: 409, code: ErrorCode.VALIDATION_ERROR,
    message: 'Question is no longer active', userMessage: '该旧提问已失效，不能再回答' });
}

function parseCodeTaskInput(value: unknown): CodeSendMessageReq {
  // 排除项为独立业务校验，和普通消息格式错误使用不同的固定码。
  if (value && typeof value === 'object' && 'contextExclusion' in value && value.contextExclusion !== undefined &&
      !ContextExclusionReqSchema.safeParse(value.contextExclusion).success) throw contextExclusionError('CONTEXT_EXCLUSION_INVALID');
  return CodeSendMessageReqSchema.parse(value);
}

/** 按目标节点捕获当前可派发连接；桌面节点仅返回已登记就绪的设备活连接。 */
function captureRouteConnection(workerHub: WorkerHub, nodeId: string): CodeDispatchConnection | null {
  return workerHub.captureCodeDispatchConnectionForNode(nodeId);
}

/** S7：真实 Hub 具备按节点控制连接、RPC 与单向帧能力；单机测试桩保持旧调用形状。 */
function hasPerNodeRouting(workerHub: WorkerHub): boolean {
  return typeof workerHub.captureCodeControlConnectionForNode === 'function' &&
    typeof workerHub.callWorkerRpcForNode === 'function' &&
    typeof workerHub.sendToNodeControlConnection === 'function' &&
    !isLegacyRouteHub(workerHub);
}

function isLegacyRouteHub(workerHub: WorkerHub): boolean {
  return workerHub.isOnline() && workerHub.getActiveNodeId() === null;
}

function targetControlConnection(workerHub: WorkerHub, nodeId: string): WorkerNodeConnection | null {
  return workerHub.captureCodeControlConnectionForNode?.(nodeId) ?? null;
}

function isNodeControlCurrent(
  workerHub: WorkerHub,
  nodeId: string,
  connection: WorkerNodeConnection | null
): boolean {
  if (!connection) return false;
  const current = targetControlConnection(workerHub, nodeId);
  return Boolean(
    current &&
    current.nodeId === nodeId &&
    current.identity === connection.identity &&
    (current.connectionId ?? null) === (connection.connectionId ?? null) &&
    (current.loginGeneration ?? null) === (connection.loginGeneration ?? null)
  );
}

function sendNodeControlIfCurrent(
  workerHub: WorkerHub,
  nodeId: string,
  connection: WorkerNodeConnection | null,
  type: string,
  payload: Record<string, unknown>
): boolean {
  if (!connection || !isNodeControlCurrent(workerHub, nodeId, connection)) return false;
  try {
    return workerHub.sendToNodeControlConnection(connection, type, payload);
  } catch {
    return false;
  }
}

function foreignInstallError(label: string): AppError {
  return new AppError({
    statusCode: 409,
    code: ErrorCode.VALIDATION_ERROR,
    message: `Active worker install does not own target ${label}`,
    userMessage: `该${label}属于另一台安装，请在当前安装重新授权后再试`,
  });
}

/** 目标节点有连接时放行；若另一在线节点占用而原目标离线则沿用“另一台安装”拒绝，绝不改投。 */
function assertNoForeignActiveNodeOwns(workerHub: WorkerHub, nodeId: string, label: string): void {
  if (!hasPerNodeRouting(workerHub)) {
    const active = workerHub.getActiveNodeId();
    if (active && active !== nodeId) throw foreignInstallError(label);
    return;
  }
  if (targetControlConnection(workerHub, nodeId)) return;
  if (isLegacyRouteHub(workerHub)) return;
  const onlineIds = workerHub.getOnlineNodeIds?.() ?? [];
  const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
  if (onlineIds.some((id) => id !== nodeId) || (active && active !== nodeId)) {
    throw foreignInstallError(label);
  }
}

/** 自动清理前复核：目标节点连接仍在原节点；原目标无连接且其他节点在线视为已切换。 */
function nodeSwitchedAway(workerHub: WorkerHub, nodeId: string): boolean {
  if (!hasPerNodeRouting(workerHub)) {
    const active = workerHub.getActiveNodeId();
    return Boolean(active && active !== nodeId);
  }
  if (targetControlConnection(workerHub, nodeId)) return false;
  if (isLegacyRouteHub(workerHub)) return false;
  const onlineIds = workerHub.getOnlineNodeIds?.() ?? [];
  if (onlineIds.some((id) => id !== nodeId)) return true;
  const active = workerHub.getActiveNodeId();
  return Boolean(workerHub.isOnline() && active && active !== nodeId);
}

function isTargetNodeOnline(workerHub: WorkerHub, nodeId: string): boolean {
  if (hasPerNodeRouting(workerHub)) return Boolean(targetControlConnection(workerHub, nodeId));
  return workerHub.isOnline() && (workerHub.getActiveNodeId() === null || workerHub.getActiveNodeId() === nodeId);
}

function isDesktopConnectionForBinding(
  connection: CodeDispatchConnection | null,
  binding: LockedDeviceBinding
): connection is CodeDispatchConnection {
  return Boolean(
    connection &&
    connection.channel === 'desktop' &&
    connection.nodeId === binding.nodeId &&
    connection.installId === binding.installId &&
    connection.ownerId === binding.ownerId &&
    connection.revision === binding.revision &&
    connection.sid &&
    connection.loginGeneration
  );
}

/**
 * S6：桌面目标节点先过节点授权门 G 再过会话门 S；CLI 原通道保持既有仅 S 门行为，
 * 避免入队等旧调用在 CLI 授权快照同步期间被阻塞。
 */
async function withTargetSessionGates<T>(
  db: DbContext,
  nodeId: string,
  sessionId: string,
  work: () => Promise<T>,
  knownBinding?: LockedDeviceBinding | null
): Promise<T> {
  const binding = knownBinding === undefined ? await readDeviceBindingByNode(db, nodeId) : knownBinding;
  if (!binding) return withCodeSessionDispatch(db, sessionId, work);
  return withCodeNodeAuthorization(db, nodeId, () => withCodeSessionDispatch(db, sessionId, work));
}


async function checkDirectDispatch(tx: DbTx, session: CodeDispatchSlot, isRunDispatchReady = true): Promise<void> {
  if (session.worktree_status === 'creating') {
    throw new AppError({ statusCode: 409, code: ErrorCode.SESSION_BUSY,
      message: `Session ${session.id} worktree is being prepared`, userMessage: '隔离目录正在准备，请稍后再发送' });
  }
  if (['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required'].includes(session.recovery_status ?? '')) {
    throw new AppError({ statusCode: 409, code: ErrorCode.SESSION_BUSY,
      message: `Session ${session.id} native recovery is not resolved`,
      userMessage: '上次原生会话尚未恢复完成，请先确认继续、重试恢复或放弃后新建会话' });
  }
  if (!isRunDispatchReady) throw directDispatchBusy(session.id);
  // 仅由已失效原单遗留的 waiting_approval 先按统一活动谓词清掉，再判断其他真实门禁。
  await reconcileStaleWaitingStateTx(tx, session);
  if (codeDispatchBlocked(session) || await hasPendingCodeTerminal(tx, session.id) || await hasPendingSubagentStop(tx, session.id) ||
      await hasPendingChildFollowup(tx, session.id) || await hasActivePendingApproval(tx, session.id)) {
    throw directDispatchBusy(session.id);
  }
  const question = await findActivePendingQuestion(tx, session.id);
  if (question) throw new AppError({ statusCode: 409, code: ErrorCode.PENDING_QUESTION,
    message: `Session ${session.id} has pending question`, userMessage: `请先回答助手提问「${question.title ?? '待回答'}」后再发送` });
}

export function registerCodeRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards,
  workerHub: WorkerHub,
  options: CodeRoutesOptions = {}
): void {
  /**
   * M1 S12：派活/改设置前校验“当前连接的安装”就是工作区/会话所属安装。
   * 同名机器重装后，新安装不会接管旧安装的目录、任务与审批。
   */
  const assertActiveInstallOwns = (workerNodeId: string, label: string): void => {
    assertNoForeignActiveNodeOwns(workerHub, workerNodeId, label);
  };
  // S3：Worker 发来原生提问后先落库，再只向主人三端广播提问卡（断线后仍可看到未决提问）
  if (workerHub.hooks) {
    workerHub.hooks.onQuestionRequested = async (req) => {
    const result = await dbContext.withTransaction(async (tx) => {
    const slot = await lockCodeDispatchSlot(tx, req.sessionId);
    if (!slot || slot.archived_at || codeStopPending(slot) ||
        !['running', 'waiting_approval', 'waiting_question'].includes(slot.status) ||
        ['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required'].includes(slot.recovery_status ?? '')) return;
    const loadExisting = () => tx.query<CodeQuestionRow>(
      `SELECT q.id, q.code_session_id, q.req_id, q.title, q.questions_json, q.response_mode,
              q.status, q.answers_json, q.closed_reason, q.created_at, q.answered_at,
              ${sourceCardClassSql('s', 'q')} AS card_class,
              ${sourceInactiveReasonSql('s', 'q')} AS inactive_reason
         FROM code_questions q
         JOIN code_sessions s ON s.id = q.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE q.code_session_id = $1 AND q.req_id = $2`,
      [req.sessionId, req.reqId]
    );
    let row = (await loadExisting())[0];
    if (!row) {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO code_questions
           (code_session_id, req_id, title, questions_json, response_mode, status)
         VALUES ($1, $2, $3, $4::jsonb, $5, 'pending')
         ON CONFLICT (code_session_id, req_id) DO NOTHING
         RETURNING id`,
        [
          req.sessionId,
          req.reqId,
          req.title,
          JSON.stringify(req.questions),
          req.responseMode ?? 'blocking',
        ]
      );
      if (!inserted[0]) return;
      row = (await loadExisting())[0];
    }
    if (!row || row.status !== 'pending' || row.card_class !== 'active') return;
    const attention = await recordPendingAttention(tx, req.sessionId, 'question', row.id);
    return { row, attention };
    });
    if (!result) return;
    return () => {
      workerHub.publishCodeAttention(result.attention);
      workerHub.broadcastToOwner('code.question.requested', toQuestionDto(result.row) as unknown as Record<string, unknown>);
    };
    };
  }

  /** M9 S4a：用确定性模板生成 Agent 交接摘要（不调用大模型、不含密钥、最长 4KB） */
  async function buildHandoffSummary(
    session: SessionJoinedRow & { project_abs_path: string }
  ): Promise<string> {
    const truncate = (text: string, max: number) =>
      text.length > max ? `${text.slice(0, max)}…` : text;
    const messages = await dbContext.query<{
      sender_type: string;
      content: string;
    }>(
      `SELECT sender_type, content FROM code_messages
       WHERE code_session_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [session.id]
    );
    const ownerMessages = messages
      .filter((m) => m.sender_type === 'owner')
      .slice(0, 4)
      .reverse();
    const agentMessages = messages
      .filter((m) => m.sender_type === 'agent')
      .slice(0, 3)
      .reverse();
    const approvals = await dbContext.query<{
      action_type: string;
      target_path: string | null;
      command_text: string | null;
    }>(
      `SELECT action_type, target_path, command_text FROM code_approvals
       WHERE code_session_id = $1 AND status = 'approved'
       ORDER BY decided_at DESC
       LIMIT 8`,
      [session.id]
    );
    const previous = await dbContext.query<{
      from_agent_id: string;
      to_agent_id: string;
    }>(
      `SELECT from_agent_id, to_agent_id FROM code_session_handoffs
       WHERE code_session_id = $1
       ORDER BY created_at DESC
       LIMIT 3`,
      [session.id]
    );
    const permissionLabel =
      session.permission_mode === 'full'
        ? '完全访问（工作区内免审批，工作区外逐次询问）'
        : session.permission_mode === 'readonly'
          ? '只读分析（不写文件、不执行命令）'
          : '需审批（工作区内与工作区外均逐次审批）';
    const lines: string[] = [
      '你是接手 NBot Code 会话的外部代码助手。以下是由 NBot 生成的交接摘要：',
      `- 工作区：${session.project_abs_path}`,
      `- 会话标题：${session.title}`,
      `- 当前权限：${permissionLabel}`,
      `- 当前工作流：${session.active_workflow_skill}`,
    ];
    if (ownerMessages.length > 0) {
      lines.push('- 原任务/最近用户消息：');
      ownerMessages.forEach((m, i) => {
        lines.push(`  ${i + 1}. ${truncate(m.content, 400)}`);
      });
    }
    if (agentMessages.length > 0) {
      lines.push('- 前一位助手最近进展：');
      agentMessages.forEach((m, i) => {
        lines.push(`  ${i + 1}. ${truncate(m.content, 400)}`);
      });
    }
    if (approvals.length > 0) {
      lines.push('- 已批准的改动：');
      approvals.forEach((a) => {
        lines.push(
          `  - ${a.action_type}: ${a.target_path ?? a.command_text ?? ''}`
        );
      });
    }
    if (previous.length > 0) {
      lines.push(
        `- 此前切换：${previous
          .map((p) => `${p.from_agent_id}→${p.to_agent_id}`)
          .join('；')}`
      );
    }
    lines.push(
      '请在以上基础上继续，不要重复已经完成的改动；写文件或执行命令仍按当前权限策略处理。'
    );
    return truncate(lines.join('\n'), 4000);
  }

  /** 在线时优先用 WorkerHub 内存快照（含按需探测的模型目录），离线时回退 DB 上次状态 */
  const resolveAgentsStatus = (
    raw?: Record<string, Partial<CodeAgentStatusDto>>
  ): Record<CodeAgentId, CodeAgentStatusDto> => {
    // 测试替身可能没有内存快照方法，运行时降级到 DB 快照
    const cached =
      workerHub.isOnline() &&
      typeof (
        workerHub as unknown as {
          getLastAgentsStatus?: () => Record<
            CodeAgentId,
            CodeAgentStatusDto
          > | null;
        }
      ).getLastAgentsStatus === 'function'
        ? workerHub.getLastAgentsStatus()
        : null;
    return cached ?? buildDefaultAgentsStatus(raw);
  };

  /** S7：按目标节点取助手状态；仅目标节点是当前在线 CLI 时使用其内存快照，其余用该节点 DB 快照。 */
  const resolveNodeAgentsStatus = (
    nodeId: string,
    raw?: Record<string, Partial<CodeAgentStatusDto>>
  ): Record<CodeAgentId, CodeAgentStatusDto> => {
    if (workerHub.isOnline() && workerHub.getActiveNodeId() === nodeId) {
      return resolveAgentsStatus(raw);
    }
    return buildDefaultAgentsStatus(raw);
  };

  /** S7：按目标节点发控制面 RPC；旧单机桩走 callWorkerRpc，真实 Hub 按节点连接路由。 */
  const callRouteRpc = <T>(
    nodeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    expectedIdentity?: object
  ): Promise<T> => {
    if (hasPerNodeRouting(workerHub) && !isLegacyRouteHub(workerHub)) {
      return workerHub.callWorkerRpcForNode<T>(nodeId, method, params, timeoutMs, expectedIdentity);
    }
    return timeoutMs === undefined
      ? workerHub.callWorkerRpc<T>(method, params)
      : workerHub.callWorkerRpc<T>(method, params, timeoutMs);
  };

  /**
   * 接管目标桌面设备的统一前置校验：归属当前主人、绑定 active 且已确认、活连接在线且与绑定行一致、
   * 目标登录会话 revoked_at 为空。任何一项不满足都拒绝接管（其他主人的记录按 404 隐藏）。
   */
  const resolveClaimTargetDevice = async (
    ownerId: string,
    installId: string,
    db: DbContext | DbTx = dbContext,
    lockRows = false
  ): Promise<{ installId: string; nodeId: string; live: { sid: string; ownerId: string; nodeId: string } }> => {
    // 接管事务内以 FOR SHARE 锁住绑定行与登录行：与停用/换代/退登写入冲突，锁内复核结果保持到提交。
    const binding = (
      await db.query<DeviceBindingSnapshot>(
        `SELECT install_id::text AS install_id, owner_id::text AS owner_id, node_id::text AS node_id,
                phase, bound_at, revision
           FROM worker_device_bindings WHERE install_id = $1::uuid${lockRows ? ' FOR SHARE' : ''}`,
        [installId]
      )
    )[0];
    if (!binding || binding.owner_id !== ownerId) {
      throw new AppError({
        statusCode: 404,
        code: ErrorCode.NOT_FOUND,
        message: 'Worker device binding not found',
        userMessage: '未找到这台电脑的配对记录',
      });
    }
    if (binding.phase === 'revoked') {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Target desktop device is revoked',
        userMessage: '这台电脑已停用，请重新配对后再试',
      });
    }
    if (binding.phase !== 'active' || !binding.bound_at || !binding.node_id) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Target desktop device is not active',
        userMessage: '这台电脑尚未完成配对确认，请重新确认上线',
      });
    }
    // 在线只认与绑定阶段/版本/节点一致的当前活连接，不使用历史 DB 心跳或其他电脑的连接。
    const live = workerHub.getLiveDeviceConnection(installId);
    if (
      !live ||
      live.nodeId !== binding.node_id ||
      live.revision !== Number(binding.revision) ||
      live.ownerId !== ownerId
    ) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Target desktop device is offline',
        userMessage: '这台电脑当前离线，请先打开并登录 NBot 后再试',
      });
    }
    // 目标设备当前登录会话必须未撤销（revoked_at IS NULL），避免撤权瞬间仍被用于接管目录。
    const [session] = await db.query<{ revoked_at: Date | string | null }>(
      `SELECT revoked_at FROM user_sessions WHERE id = $1::uuid AND user_id = $2::uuid${lockRows ? ' FOR SHARE' : ''}`,
      [live.sid, ownerId]
    );
    if (!session || session.revoked_at !== null) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Target desktop login session is no longer valid',
        userMessage: '这台电脑的登录已失效，请在本机重新登录后再试',
      });
    }
    return { installId, nodeId: binding.node_id, live: { sid: live.sid, ownerId: live.ownerId, nodeId: live.nodeId } };
  };

  /**
   * 接管事务提交后的目录授权：调用方已持有目标节点授权门；在第二个短事务内用 FOR SHARE 复核目标登录、
   * 设备绑定与活连接，仍有效时在锁内同步发出 projects.add_dir（锁持有到本事务结束，退登/停用/换代写入须等待）。
   * 若提交到补发之间目标已失效（例如退登事务已在等锁），返回 false 并跳过补发，绝不向已过期/撤销连接下发授权帧。
   */
  const grantVerifiedClaimDirectory = async (input: {
    ownerId: string;
    installId: string;
    nodeId: string;
    absPath: string;
  }): Promise<boolean> => {
    try {
      await dbContext.withTransaction(async (tx) => {
        const target = await resolveClaimTargetDevice(input.ownerId, input.installId, tx, true);
        if (target.nodeId !== input.nodeId) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Target desktop device binding changed',
            userMessage: '这台电脑的配对状态已变化，请刷新后重试',
          });
        }
        // 桌面设备分支在本次调用内同步完成 socket 写帧；锁持有到提交，撤销写入无法插进复核与发帧之间。
        await workerHub.grantProjectDirectory(input.nodeId, input.absPath);
      });
      return true;
    } catch (error) {
      if (error instanceof AppError && (error.statusCode === 404 || error.statusCode === 409)) return false;
      throw error;
    }
  };

  /** 遗留 CLI 节点判定：该节点没有任何设备绑定行（含已撤销墓碑），才允许被桌面设备接管。 */
  const legacyNodeHasNoDeviceBinding = async (
    db: DbContext | DbTx,
    nodeId: string
  ): Promise<boolean> => {
    const rows = await db.query<{ found: number }>(
      `SELECT 1 AS found FROM worker_device_bindings WHERE node_id = $1::uuid LIMIT 1`,
      [nodeId]
    );
    return rows.length === 0;
  };

  /**
   * 在目标节点授权门与单事务内，把旧命令行遗留项目原子改绑到目标桌面节点：
   * 只有「原节点无任何设备绑定 + 旧 CLI 离线 + 目标设备活连接在线 + 同节点无路径冲突」才更新 worker_node_id；
   * 保留原项目 id 与全部历史 code_sessions，提交后向目标设备补发目录授权。
   */
  const claimLegacyProjectForDevice = async (input: {
    projectId: string;
    ownerId: string;
    installId: string;
    targetNodeId: string;
  }): Promise<{ row: ProjectRow; previousNodeId: string; alreadyOwned: boolean }> =>
    withCodeNodeAuthorization(dbContext, input.targetNodeId, async () => {
      const result = await dbContext.withTransaction(async (tx) => {
        // 先锁项目行，再在锁内复核目标登录会话、设备绑定与活连接，避免读取后到提交前的撤销/换代被沿用。
        const [project] = await tx.query<ProjectRow & Record<string, unknown>>(
          `SELECT id, worker_node_id, name, abs_path, created_at
             FROM authorized_projects WHERE id = $1::uuid FOR UPDATE`,
          [input.projectId]
        );
        if (!project) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Authorized project ${input.projectId} not found`,
            userMessage: '未找到该授权项目目录',
          });
        }
        const target = await resolveClaimTargetDevice(input.ownerId, input.installId, tx, true);
        if (target.nodeId !== input.targetNodeId) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Target desktop device binding changed',
            userMessage: '这台电脑的配对状态已变化，请刷新后重试',
          });
        }
        const previousNodeId = project.worker_node_id;
        if (previousNodeId === input.targetNodeId) {
          return { row: project, previousNodeId, alreadyOwned: true };
        }
        // 严格条件 1：只允许接管没有设备绑定行的旧命令行节点，绝不接管另一台已配对桌面设备的工作区。
        if (!(await legacyNodeHasNoDeviceBinding(tx, previousNodeId))) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Project directory belongs to another paired desktop device',
            userMessage: '该目录已授权给另一台已配对的电脑，不能由这台电脑接管',
          });
        }
        // 与旧 CLI 重连握手写入 worker_nodes 串行：旧节点行 FOR SHARE 持有到提交，
        // 使并发重连的授权快照在提交后读取权威归属，不沿用已改绑给桌面设备的目录。
        await tx.query('SELECT id FROM worker_nodes WHERE id = $1::uuid FOR SHARE', [previousNodeId]);
        // 严格条件 2：旧命令行节点仍在线连接时拒绝接管，避免同一工作区同时被两台电脑使用。
        if (isTargetNodeOnline(workerHub, previousNodeId)) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Legacy CLI worker for the project is still online',
            userMessage: '原命令行电脑仍在线，请先断开旧命令行后再接管该目录',
          });
        }
        // 严格条件 4：目标节点下不得存在同路径的另一个工作区（abs_path 全局唯一约束之外的双重校验）。
        const [conflict] = await tx.query<{ id: string }>(
          `SELECT id FROM authorized_projects
            WHERE worker_node_id = $1::uuid AND abs_path = $2 AND id <> $3::uuid LIMIT 1`,
          [input.targetNodeId, project.abs_path, project.id]
        );
        if (conflict) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.CONFLICT,
            message: 'Project path conflicts on target node',
            userMessage: '这台电脑上已存在相同路径的工作区，请勿重复接管',
          });
        }
        const [updated] = await tx.query<ProjectRow & Record<string, unknown>>(
          `UPDATE authorized_projects SET worker_node_id = $1::uuid WHERE id = $2::uuid
           RETURNING id, worker_node_id, name, abs_path, created_at`,
          [input.targetNodeId, project.id]
        );
        return { row: updated, previousNodeId, alreadyOwned: false };
      });
      await grantVerifiedClaimDirectory({
        ownerId: input.ownerId,
        installId: input.installId,
        nodeId: input.targetNodeId,
        absPath: result.row.abs_path,
      });
      return result;
    });

  /** 接管接口返回的项目 DTO：按当前项目归属实时统计活跃会话数。 */
  const toClaimedProjectDto = async (row: ProjectRow): Promise<AuthorizedProjectDto> => {
    const [count] = await dbContext.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM code_sessions
        WHERE project_id = $1::uuid AND archived_at IS NULL
          AND status IN ('running', 'waiting_approval', 'waiting_subagent')`,
      [row.id]
    );
    return {
      id: row.id,
      workerNodeId: row.worker_node_id,
      name: row.name,
      absPath: row.abs_path,
      activeSessionCount: Number(count?.cnt ?? 0),
      createdAt: toIso(row.created_at),
    };
  };

  // B2-2：agy 等活动锁初始快照（仅主人）
  app.get(
    '/api/v1/code/agent-activity',
    { preHandler: [guards.requireOwner] },
    async () => createSuccess({ items: workerHub.getAgentActivities() })
  );

  // 1. 查询目标电脑在线状态、7 助手状态与授权项目目录（仅主人）
  app.get(
    '/api/v1/code/status',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const rawInstallId = (request.query as { installId?: unknown } | undefined)
        ?.installId;
      if (rawInstallId !== undefined) {
        if (typeof rawInstallId !== 'string' || !rawInstallId.trim()) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'installId query must be a UUID string',
            userMessage: '设备标识格式不正确',
          });
        }
        const installId = UuidSchema.parse(rawInstallId.trim()).toLowerCase();
        const ownerId = request.authUser!.id;
        const pendingApprovalsCount =
          (await options.getPendingApprovalsCount?.()) ?? 0;
        const projectsForNode = async (
          nodeId: string | null
        ): Promise<AuthorizedProjectDto[]> => {
          if (!nodeId) return [];
          const projRows = await dbContext.query<ProjectRow & Record<string, unknown>>(
            `SELECT p.id, p.worker_node_id, p.name, p.abs_path, p.created_at,
                    COUNT(s.id) FILTER (WHERE s.status IN ('running', 'waiting_approval', 'waiting_subagent')) AS active_count
               FROM authorized_projects p
               LEFT JOIN code_sessions s ON s.project_id = p.id AND s.archived_at IS NULL
              WHERE p.worker_node_id = $1
              GROUP BY p.id
              ORDER BY p.created_at ASC`,
            [nodeId]
          );
          return projRows.map((p) => ({
            id: p.id,
            workerNodeId: p.worker_node_id,
            name: p.name,
            absPath: p.abs_path,
            activeSessionCount: Number(p.active_count ?? 0),
            createdAt: toIso(p.created_at),
          }));
        };

        // 其他主人的设备记录按 404 隐藏，不泄露主机名、节点或项目。
        const [binding] = await dbContext.query<{
          owner_id: string;
          node_id: string | null;
          hostname: string;
          phase: string;
          revision: number;
        }>(
          `SELECT owner_id::text AS owner_id, node_id::text AS node_id, hostname, phase, revision
             FROM worker_device_bindings
            WHERE install_id = $1::uuid`,
          [installId]
        );
        if (binding && binding.owner_id !== ownerId) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: 'Worker device not found',
            userMessage: '没有找到这台电脑的配对记录',
          });
        }

        if (binding) {
          const node = binding.node_id
            ? (
                await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
                  `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
                     FROM worker_nodes WHERE id = $1::uuid`,
                  [binding.node_id]
                )
              )[0]
            : undefined;
          // 设备在线只认当前活连接，且必须与绑定阶段/版本/节点一致；不使用历史 DB 心跳或他家连接。
          const live = workerHub.getLiveDeviceConnection(installId);
          const online = Boolean(
            live &&
              binding.phase === 'active' &&
              binding.node_id !== null &&
              live.nodeId === binding.node_id &&
              live.revision === binding.revision &&
              live.ownerId === ownerId
          );
          const dto: CodeWorkspaceStatusDto = {
            online,
            nodeId: node?.id ?? null,
            nodeKey: node?.node_key ?? 'primary-pc',
            // 节点只在首次合规 hello 后存在；未绑定节点前不把配对记录里的描述名当作在线主机名。
            hostname: node?.hostname ?? '未连接电脑',
            platform: node?.platform ?? 'unknown',
            lastSeenAt:
              online && live
                ? new Date(live.lastSeenAtMs).toISOString()
                : node
                  ? toIso(node.last_seen_at)
                  : null,
            agents: buildDefaultAgentsStatus(node?.agents_status),
            projects: await projectsForNode(node?.id ?? null),
            pendingApprovalsCount,
          };
          return createSuccess(dto);
        }

        // 非设备绑定：兼容按安装号查询旧 CLI 节点；无对应节点时助手与项目为空结构。
        const node = (
          await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
            `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
               FROM worker_nodes
              WHERE install_id = $1
              LIMIT 1`,
            [installId]
          )
        )[0];
        if (!node) {
          const empty: CodeWorkspaceStatusDto = {
            online: false,
            nodeId: null,
            nodeKey: 'primary-pc',
            hostname: '未连接电脑',
            platform: 'unknown',
            lastSeenAt: null,
            agents: buildDefaultAgentsStatus(undefined),
            projects: [],
            pendingApprovalsCount,
          };
          return createSuccess(empty);
        }
        const cliOnline =
          workerHub.isOnline() && workerHub.getActiveNodeId() === node.id;
        const cliDto: CodeWorkspaceStatusDto = {
          online: cliOnline,
          nodeId: node.id,
          nodeKey: node.node_key,
          hostname: node.hostname,
          platform: node.platform,
          lastSeenAt: toIso(node.last_seen_at),
          agents: buildDefaultAgentsStatus(node.agents_status),
          projects: await projectsForNode(node.id),
          pendingApprovalsCount,
        };
        return createSuccess(cliDto);
      }

      // 无选择器的旧调用方：有老 CLI 节点优先（在线者最先），否则按稳定节点 ID，
      // 避免设备节点因更新时间较新抢占旧全局展示；旧全局在线只由 CLI 通道决定。
      const activeNodeId = workerHub.getActiveNodeId();
      const nodeRows = await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
        `SELECT n.id, n.node_key, n.hostname, n.platform, n.online, n.agents_status, n.last_seen_at
           FROM worker_nodes n
          ORDER BY CASE
                     WHEN n.id = $1::uuid THEN 0
                     WHEN NOT EXISTS (
                       SELECT 1 FROM worker_device_bindings b WHERE b.node_id = n.id
                     ) THEN 1
                     ELSE 2
                   END,
                   n.id ASC
          LIMIT 1`,
        [activeNodeId]
      );
      const node = nodeRows[0];
      const online =
        workerHub.isOnline() &&
        (activeNodeId === null || node === undefined || node.id === activeNodeId);
      const agents = resolveAgentsStatus(
        node?.agents_status
      );
      const displayNodeId = activeNodeId ?? node?.id ?? null;
      const projRows = displayNodeId
        ? await dbContext.query<ProjectRow & Record<string, unknown>>(
            `SELECT p.id, p.worker_node_id, p.name, p.abs_path, p.created_at,
                    COUNT(s.id) FILTER (WHERE s.status IN ('running', 'waiting_approval', 'waiting_subagent')) AS active_count
             FROM authorized_projects p
             LEFT JOIN code_sessions s ON s.project_id = p.id AND s.archived_at IS NULL
             WHERE p.worker_node_id = $1
             GROUP BY p.id
             ORDER BY p.created_at ASC`,
            [displayNodeId]
          )
        : await dbContext.query<ProjectRow & Record<string, unknown>>(
            `SELECT p.id, p.worker_node_id, p.name, p.abs_path, p.created_at,
                    COUNT(s.id) FILTER (WHERE s.status IN ('running', 'waiting_approval', 'waiting_subagent')) AS active_count
             FROM authorized_projects p
             LEFT JOIN code_sessions s ON s.project_id = p.id AND s.archived_at IS NULL
             GROUP BY p.id
             ORDER BY p.created_at ASC`
          );

      const projects: AuthorizedProjectDto[] = projRows.map((p) => ({
        id: p.id,
        workerNodeId: p.worker_node_id,
        name: p.name,
        absPath: p.abs_path,
        activeSessionCount: Number(p.active_count ?? 0),
        createdAt: toIso(p.created_at),
      }));

      const pendingApprovalsCount =
        (await options.getPendingApprovalsCount?.()) ?? 0;

      // 无 installId 的旧调用方只按 CLI 通道判断全局 online；桌面端一律改用 ?installId=<本机>。
      // 浏览器/手机远程端用只读汇总字段确定当前在线的已配对桌面设备，再按 preferredInstallId 定向查询。
      const ownerId = request.authUser!.id;
      const activeBindingRows = await dbContext.query<DeviceBindingSnapshot>(
        `SELECT install_id::text AS install_id, owner_id::text AS owner_id, node_id::text AS node_id,
                phase, bound_at, revision
           FROM worker_device_bindings
          WHERE owner_id = $1::uuid AND phase = 'active' AND node_id IS NOT NULL AND bound_at IS NOT NULL
          ORDER BY node_id ASC, install_id ASC`,
        [ownerId]
      );
      const onlineDeviceInstallIds = activeBindingRows
        .filter((binding) => {
          const live = workerHub.getLiveDeviceConnection(binding.install_id);
          return Boolean(
            live &&
            binding.node_id !== null &&
            live.nodeId === binding.node_id &&
            live.revision === Number(binding.revision) &&
            live.ownerId === ownerId
          );
        })
        .map((binding) => ({ installId: binding.install_id, nodeId: binding.node_id! }))
        .sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.installId.localeCompare(b.installId))
        .map(({ installId }) => installId);

      const dto: CodeWorkspaceStatusDto = {
        online,
        nodeId: node?.id ?? null,
        nodeKey: node?.node_key ?? 'primary-pc',
        hostname: node?.hostname ?? '未连接电脑',
        platform: node?.platform ?? 'unknown',
        lastSeenAt: node ? toIso(node.last_seen_at) : null,
        agents,
        projects,
        pendingApprovalsCount,
        onlineDeviceInstallIds,
        preferredInstallId: onlineDeviceInstallIds[0] ?? null,
      };
      return createSuccess(dto);
    }
  );

  // 2. 注册已授权本地项目目录（仅主人）
  app.post(
    '/api/v1/code/projects',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = AuthorizedProjectCreateReqSchema.parse(request.body);
      const rawBody = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>) : null;
      const rawInstallId = rawBody?.installId != null
        ? UuidSchema.parse(rawBody.installId).toLowerCase()
        : null;
      const claimLegacy = body.claimLegacy === true;
      if (claimLegacy && !rawInstallId) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'claimLegacy requires installId',
          userMessage: '接管旧命令行工作区时必须指定目标电脑标识',
        });
      }

      if (rawInstallId) {
        const ownerId = request.authUser!.id;
        const [bindingRow] = await dbContext.query<{
          install_id: string; owner_id: string; node_id: string | null; phase: string; bound_at: Date | string | null;
        }>(
          `SELECT install_id::text AS install_id, owner_id::text AS owner_id, node_id::text AS node_id, phase, bound_at
             FROM worker_device_bindings WHERE install_id = $1::uuid`,
          [rawInstallId]
        );
        if (!bindingRow || bindingRow.owner_id !== ownerId) {
          throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
            message: 'Worker device binding not found', userMessage: '未找到这台电脑的配对记录' });
        }
        if (bindingRow.phase !== 'active' || !bindingRow.bound_at || !bindingRow.node_id) {
          throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
            message: 'Target desktop device is not active', userMessage: '这台电脑尚未完成配对确认，请重新确认上线' });
        }
        const nodeId = bindingRow.node_id;
        const outcome = await withCodeNodeAuthorization(dbContext, nodeId, async () => {
          const result = await dbContext.withTransaction(async (tx) => {
            const lockedBinding = await readDeviceBindingByNode(tx, nodeId);
            if (!lockedBinding || lockedBinding.phase !== 'active' || !lockedBinding.hasBoundAt ||
                lockedBinding.ownerId !== ownerId || lockedBinding.installId !== rawInstallId) {
              throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
                message: 'Target desktop device binding changed', userMessage: '这台电脑的配对状态已变化，请刷新后重试' });
            }
            const [existing] = await tx.query<ProjectRow & Record<string, unknown>>(
              `SELECT id, worker_node_id, name, abs_path, created_at FROM authorized_projects WHERE abs_path = $1 FOR UPDATE`,
              [body.absPath]
            );
            if (existing) {
              if (existing.worker_node_id === nodeId) {
                return { kind: 'project' as const, row: existing, created: false as const };
              }
              // 目标路径已授权给其他节点：只有「无设备绑定的旧命令行节点 + 旧 CLI 离线」才可接管。
              if (!(await legacyNodeHasNoDeviceBinding(tx, existing.worker_node_id))) {
                throw new AppError({ statusCode: 409, code: ErrorCode.CONFLICT,
                  message: 'Project directory already authorized on another node',
                  userMessage: '该目录已授权给另一台电脑，不能移到这台电脑' });
              }
              // 与旧 CLI 重连握手写入 worker_nodes 串行：旧节点行 FOR SHARE 持有到提交，
              // 使并发重连的授权快照在提交后读取权威归属，不沿用已改绑给桌面设备的目录。
              await tx.query('SELECT id FROM worker_nodes WHERE id = $1::uuid FOR SHARE', [existing.worker_node_id]);
              if (isTargetNodeOnline(workerHub, existing.worker_node_id)) {
                throw new AppError({ statusCode: 409, code: ErrorCode.CONFLICT,
                  message: 'Legacy CLI project directory is still online',
                  userMessage: '原命令行电脑仍在线，请先断开旧命令行后再试' });
              }
              // 目标设备必须真实在线且登录未撤销，方可提示或执行接管；锁内复核覆盖等待项目行锁期间的撤销或换代。
              const target = await resolveClaimTargetDevice(ownerId, rawInstallId, tx, true);
              if (target.nodeId !== nodeId) {
                throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
                  message: 'Target desktop device binding changed', userMessage: '这台电脑的配对状态已变化，请刷新后重试' });
              }
              if (!claimLegacy) {
                // 未确认接管：保持原归属不变，只返回可读标记与项目号供前端提示一键接管。
                return { kind: 'claimable' as const, project: existing };
              }
              const [conflict] = await tx.query<{ id: string }>(
                `SELECT id FROM authorized_projects
                  WHERE worker_node_id = $1::uuid AND abs_path = $2 AND id <> $3::uuid LIMIT 1`,
                [nodeId, existing.abs_path, existing.id]
              );
              if (conflict) {
                throw new AppError({ statusCode: 409, code: ErrorCode.CONFLICT,
                  message: 'Project path conflicts on target node',
                  userMessage: '这台电脑上已存在相同路径的工作区，请勿重复接管' });
              }
              // 原子接管：只改归属节点，保留原项目 id 与全部历史 code_sessions。
              const [updated] = await tx.query<ProjectRow & Record<string, unknown>>(
                `UPDATE authorized_projects SET worker_node_id = $1::uuid WHERE id = $2::uuid
                 RETURNING id, worker_node_id, name, abs_path, created_at`,
                [nodeId, existing.id]
              );
              return { kind: 'project' as const, row: updated, created: false as const };
            }
            const [inserted] = await tx.query<ProjectRow & Record<string, unknown>>(
              `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, $2, $3)
               RETURNING id, worker_node_id, name, abs_path, created_at`,
              [nodeId, body.name, body.absPath]
            );
            return { kind: 'project' as const, row: inserted, created: true as const };
          });
          if (result.kind === 'claimable') return result;
          if (!result.created) {
            // 已存在路径（接管或幂等重复）：提交后在节点门内复核目标授权再补发目录授权。
            await grantVerifiedClaimDirectory({
              ownerId,
              installId: rawInstallId,
              nodeId,
              absPath: result.row.abs_path,
            });
          } else {
            await workerHub.grantProjectDirectory(nodeId, result.row.abs_path);
          }
          return result;
        });
        if (outcome.kind === 'claimable') {
          return reply.status(409).send({
            ...createError(
              'LEGACY_PROJECT_CLAIMABLE',
              'Legacy CLI project directory can be claimed by this desktop device',
              '发现旧命令行留下的同路径工作区，可由这台电脑接管；原有会话记录会保留'
            ),
            projectId: outcome.project.id,
          });
        }
        const dto: AuthorizedProjectDto = {
          id: outcome.row.id,
          workerNodeId: outcome.row.worker_node_id,
          name: outcome.row.name,
          absPath: outcome.row.abs_path,
          activeSessionCount: 0,
          createdAt: toIso(outcome.row.created_at),
        };
        return reply.status(outcome.created ? 201 : 200).send(createSuccess(dto));
      }

      let selectedNodeId: string | null = null;
      if (!rawInstallId && hasPerNodeRouting(workerHub)) {
        // S7：多候选（已激活设备绑定 + 在线 CLI）缺 installId 时返回 409 TARGET_REQUIRED，绝不猜目标。
        const deviceRows = await dbContext.query<{ node_id: string }>(
          `SELECT b.node_id::text AS node_id FROM worker_device_bindings b
            WHERE b.phase = 'active' AND b.node_id IS NOT NULL AND b.bound_at IS NOT NULL
              AND b.owner_id::text = $1`,
          [request.authUser!.id]
        );
        const candidates = new Set<string>(deviceRows.map(({ node_id }) => node_id));
        const activeCliNode = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
        if (activeCliNode) candidates.add(activeCliNode);
        if (candidates.size > 1) {
          throw new AppError({
            statusCode: 409,
            code: 'TARGET_REQUIRED',
            message: 'Multiple registered worker targets; installId is required',
            userMessage: '检测到多台已登记的电脑，请先选择要在哪台电脑上授权该目录',
          });
        }
        if (candidates.size === 1) selectedNodeId = [...candidates][0];
      }
      const nodeId = selectedNodeId ?? await withCodeSessionDispatch(dbContext, 'worker-project-registration', async () => {
        const activeNodeId = workerHub.getActiveNodeId();
        if (activeNodeId) return activeNodeId;
        const [existingNode] = await dbContext.query<{ id: string }>(
          `SELECT id FROM worker_nodes WHERE install_id IS NULL ORDER BY updated_at DESC LIMIT 1`
        );
        if (existingNode) return existingNode.id;
        const [createdNode] = await dbContext.query<{ id: string }>(
          `INSERT INTO worker_nodes (node_key, hostname, platform, online)
           VALUES ('primary-pc', 'dev-pc', 'unknown', FALSE) RETURNING id`
        );
        return createdNode.id;
      });

      const registeredNodeId = nodeId;
      const { row, created } = await withCodeNodeAuthorization(dbContext, registeredNodeId, async () => {
        const [existing] = await dbContext.query<ProjectRow & Record<string, unknown>>(
          `SELECT id, worker_node_id, name, abs_path, created_at FROM authorized_projects WHERE abs_path = $1`, [body.absPath]
        );
        if (existing) {
          if (existing.worker_node_id === registeredNodeId) {
            await workerHub.grantProjectDirectory(registeredNodeId, existing.abs_path);
            return { row: existing, created: false };
          }
          // 无选择器老调用方兼容（S6 换线后旧客户端）：同一路径已存在时原样返回原归属项目，不改绑、不发授权帧。
          // 显式 installId 的桌面建目录在前面分支已按 abs_path 冲突返回 409；多候选缺目标也在上方返回 409 TARGET_REQUIRED。
          return { row: existing, created: false };
        }
        const [inserted] = await dbContext.query<ProjectRow & Record<string, unknown>>(
          `INSERT INTO authorized_projects (worker_node_id, name, abs_path) VALUES ($1, $2, $3)
           RETURNING id, worker_node_id, name, abs_path, created_at`, [registeredNodeId, body.name, body.absPath]
        );
        await workerHub.grantProjectDirectory(registeredNodeId, inserted.abs_path);
        return { row: inserted, created: true };
      });

      const dto: AuthorizedProjectDto = {
        id: row.id,
        workerNodeId: row.worker_node_id,
        name: row.name,
        absPath: row.abs_path,
        activeSessionCount: 0,
        createdAt: toIso(row.created_at),
      };
      return reply.status(created ? 201 : 200).send(createSuccess(dto));
    }
  );

  // 2.1 显式接管旧命令行遗留工作区（仅主人；家人 403）：保留原项目 ID 与历史会话，改绑到目标桌面节点
  app.post(
    '/api/v1/code/projects/:id/claim',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const projectId = UuidSchema.parse((request.params as { id: string }).id);
      const body = CodeProjectClaimReqSchema.parse(request.body);
      const installId = body.installId.toLowerCase();
      const ownerId = request.authUser!.id;
      const [project] = await dbContext.query<ProjectRow & Record<string, unknown>>(
        `SELECT id, worker_node_id, name, abs_path, created_at
           FROM authorized_projects WHERE id = $1::uuid`,
        [projectId]
      );
      if (!project) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Authorized project ${projectId} not found`,
          userMessage: '未找到该授权项目目录',
        });
      }
      // 先核验目标设备归属当前主人、已激活且活连接在线，再判定项目是否可接管。
      const target = await resolveClaimTargetDevice(ownerId, installId);
      if (project.worker_node_id === target.nodeId) {
        // 已归这台电脑：在节点授权门内锁内复核目标授权后再补发目录授权，不改动任何数据行。
        await withCodeNodeAuthorization(dbContext, target.nodeId, async () => {
          await grantVerifiedClaimDirectory({
            ownerId,
            installId,
            nodeId: target.nodeId,
            absPath: project.abs_path,
          });
        });
        return createSuccess(await toClaimedProjectDto(project));
      }
      const claimed = await claimLegacyProjectForDevice({
        projectId,
        ownerId,
        installId,
        targetNodeId: target.nodeId,
      });
      return createSuccess(await toClaimedProjectDto(claimed.row));
    }
  );

  /** DELETE 响应丢失时，按项目 ID 查询全安装的授权和待确认状态。 */
  app.get('/api/v1/code/projects/:id/revocation', { preHandler: [guards.requireOwner] }, async (request) => {
    const id = UuidSchema.parse((request.params as { id: string }).id);
    const [status] = await dbContext.query<{ authorized: boolean; worker_cleanup_pending: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM authorized_projects WHERE id=$1::uuid) AS authorized,
        EXISTS(SELECT 1 FROM worker_nodes WHERE (agents_status->'${PROJECT_REVOCATIONS_KEY}') ? ($1::uuid)::text) AS worker_cleanup_pending`, [id]);
    return createSuccess({ deleted: !status.authorized, workerCleanupPending: status.worker_cleanup_pending });
  });

  // 3. 取消授权本地项目目录（仅主人）：先中止该项目全部在途会话与待审批，再同步收紧本机 PathGuard 白名单
  app.delete(
    '/api/v1/code/projects/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const [project] = await dbContext.query<{ worker_node_id: string }>(
        'SELECT worker_node_id FROM authorized_projects WHERE id=$1', [id]);
      const nodeId = project?.worker_node_id ?? await findProjectRevocationNode(dbContext, id);
      if (!nodeId) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND, message: `Authorized project ${id} not found`, userMessage: '未找到该授权项目目录' });
      const revoke = async (): Promise<CodeStopResult[]> => {
        if (!project) return [];
        const readSessions = () => dbContext.query<{ id: string }>('SELECT id FROM code_sessions WHERE project_id=$1 ORDER BY id', [id]);
        for (;;) {
          const ordered = new Set((await readSessions()).map(({ id: sessionId }) => sessionId));
          const result = await withCodeSessionDispatches(dbContext, [...ordered], async () => {
            // 与父会话派生共享锁序。先拿到整个项目的会话门，再写撤权与级联删除。
            if ((await readSessions()).some((session) => !ordered.has(session.id))) return null;
            return dbContext.withTransaction(async (tx) => {
              const stopped: CodeStopResult[] = [];
              const lockedSessions = await tx.query<{ id: string }>(
                'SELECT id FROM code_sessions WHERE project_id=$1 ORDER BY id FOR UPDATE', [id]);
              const removedSessionIds = lockedSessions.map(({ id: sessionId }) => sessionId);
              // 锁定项目行后再扫描；与既有会话锁顺序一致，停止证据先于项目级联删除持久化。
              const [lockedProject] = await tx.query<{ id: string }>(
                'SELECT id FROM authorized_projects WHERE id=$1 FOR UPDATE', [id]);
              if (!lockedProject) return null;
              const active = await tx.query<{ id: string; recovered: boolean }>(`SELECT s.id, s.recovery_status='recovered' AS recovered
                FROM code_sessions s WHERE s.project_id=$1 AND (
                s.status IN ('running','waiting_approval','waiting_question','waiting_subagent') OR s.recovery_status IN ('recovering','recovered') OR
                s.provider_meta->'${RECOVERY_DISPATCH_KEY}'->>'state'='call_pending' OR s.active_run_id IS NOT NULL OR
                s.active_dispatch_client_msg_id IS NOT NULL OR s.dispatch_stop_epoch > COALESCE(s.dispatch_stop_ack_epoch,0) OR
                EXISTS (SELECT 1 FROM code_messages m WHERE m.code_session_id=s.id AND ${unprovenExpiredDispatchSql('s', 'm')}) OR
                EXISTS (SELECT 1 FROM code_send_queue q WHERE q.code_session_id=s.id AND q.status='sending') OR
                EXISTS (SELECT 1 FROM code_approvals a WHERE a.code_session_id=s.id AND ${sourceActivitySql('s', 'a')}) OR
                EXISTS (SELECT 1 FROM code_questions q WHERE q.code_session_id=s.id AND ${sourceActivitySql('s', 'q')})) ORDER BY s.id`, [id]);
              for (const { id: sessionId, recovered } of active) {
                const stop = await writeCodeDispatchStop(tx, sessionId, true, recovered, true);
                if (stop) stopped.push(stop);
              }
              const stops = [...new Map(stopped
                .filter(({ needsAck }) => needsAck)
                .map(({ sessionId, epoch, runId, expiredInputs }) => {
                  const single = expiredInputs?.length === 1 ? expiredInputs[0]! : undefined;
                  return [sessionId, {
                    sessionId, stopEpoch: epoch, runId, needsAck: true,
                    ...(single ? { clientMsgId: single.clientMsgId, dispatchSeq: single.dispatchSeq } : {}),
                    ...(expiredInputs?.length ? { expiredInputs } : {}),
                  }] as const;
                })).values()];
              await persistProjectRevocation(tx, nodeId, { projectId: id, stops });
              const [deleted] = await tx.query('DELETE FROM authorized_projects WHERE id=$1 RETURNING id', [id]);
              if (!deleted) throw new Error('授权项目在撤权事务内已被删除');
              const attention = await invalidateAttentionVisibility(tx, { sessionIds: removedSessionIds });
              return { stopped, attention };
            });
          });
          if (result) {
            workerHub.publishCodeAttention(result.attention);
            return result.stopped;
          }
        }
      };
      const { stopped, confirmed } = await withCodeSessionDispatch(dbContext, `project:${id}`, () =>
        withCodeNodeAuthorization(dbContext, nodeId, async () => {
          const stopped = await revoke();
          const confirmed = await workerHub.reconcileProjectRevocation(nodeId, id).catch(() => false);
          return { stopped, confirmed };
        }));
      for (const stop of stopped) {
        await options.onSessionAborted?.(stop.sessionId, stop.abortedApprovalIds, stop.closedQuestionIds);
        options.onQueueCanceled?.(stop);
      }
      return createSuccess({ deletedId: id, ...(!confirmed ? { workerCleanupPending: true } : {}) });
    }
  );

  // 4. 列出 Code 会话（离线也可查阅历史，仅主人）
  app.get(
    '/api/v1/code/sessions',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as {
        projectId?: string;
        archived?: string;
        includeSubagents?: string;
      };
      const projectId = query.projectId
        ? UuidSchema.parse(query.projectId)
        : undefined;
      const archivedOnly = query.archived === '1' || query.archived === 'true';
      const includeSubagents =
        query.includeSubagents === '1' || query.includeSubagents === 'true';
      const archivedWhere = archivedOnly
        ? 's.archived_at IS NOT NULL'
        : 's.archived_at IS NULL';
      const parentWhere = includeSubagents
        ? ''
        : 'AND s.parent_session_id IS NULL';
      const orderBy = archivedOnly ? 's.archived_at DESC' : 's.updated_at DESC';
      const selectColumns = `s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                    s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                    s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                    s.runtime_kind, s.runtime_impl, s.provider_meta,
                    s.requested_permission_mode, s.effective_permission_mode, s.archived_at, s.stop_requested_at,
                    s.parent_session_id, s.root_session_id, s.relationship_to_parent, s.depth,
                    s.worktree_status, s.worktree_path, s.worktree_branch,
                    s.worktree_base_branch, s.worktree_error,
                    s.recovery_status, s.recovery_error, s.recovery_checked_at,
                    (SELECT COUNT(*) FROM code_subagent_runs r WHERE r.parent_session_id = s.id) AS subagent_count,
                    (SELECT COUNT(*) FROM code_subagent_runs r WHERE r.parent_session_id = s.id
                       AND r.status NOT IN ('done', 'failed', 'canceled', 'timeout', 'interrupted_offline')) AS awaiting_subagent_count,
                    s.created_at, s.updated_at`;

      const rows = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
        projectId
          ? `SELECT ${selectColumns}
             FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
             WHERE s.project_id = $1 AND ${archivedWhere} ${parentWhere}
             ORDER BY ${orderBy}`
          : `SELECT ${selectColumns}
             FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
             WHERE ${archivedWhere} ${parentWhere}
             ORDER BY ${orderBy}`,
        projectId ? [projectId] : []
      );
      return createSuccess({ items: rows.map(toSessionDto) });
    }
  );

  // B2-1：父会话的子任务列表与血缘（子会话不进主列表，但可直达）
  app.get(
    '/api/v1/code/sessions/:id/subagents',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const exists = await dbContext.query<{ id: string }>(
        `SELECT id FROM code_sessions WHERE id = $1`,
        [id]
      );
      if (!exists[0]) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      const items = options.subagentOrchestrator
        ? await options.subagentOrchestrator.listSubagents(id)
        : [];
      return createSuccess({ items });
    }
  );

  app.get(
    '/api/v1/code/sessions/:id/lineage',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const parentRows = await dbContext.query<
        SessionJoinedRow & Record<string, unknown>
      >(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name,
                COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path, s.agent_id, s.title,
                s.active_workflow_skill, s.workflow_mode, s.web_search_mode,
                s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options,
                s.agent_switched_at, s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode,
                s.archived_at, s.stop_requested_at, s.parent_session_id,
                s.root_session_id, s.relationship_to_parent, s.depth,
                s.created_at, s.updated_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1`,
        [id]
      );
      const parent = parentRows[0];
      if (!parent) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      const children = options.subagentOrchestrator
        ? await options.subagentOrchestrator.listSubagents(id)
        : [];
      const grandchildren: CodeSubagentRunDto[] = [];
      if (children.length > 0) {
        const childIds = children.map((child) => child.childSessionId);
        const rows = await dbContext.query<Record<string, unknown>>(
          `SELECT * FROM code_subagent_runs
            WHERE parent_session_id = ANY($1::uuid[])
            ORDER BY created_at ASC`,
          [childIds]
        );
        for (const row of rows) {
          grandchildren.push({
            id: String(row.id),
            parentSessionId: String(row.parent_session_id),
            childSessionId: String(row.child_session_id),
            parentRunId: (row.parent_run_id as string | null) ?? null,
            childRunId: (row.child_run_id as string | null) ?? null,
            title: String(row.title),
            prompt: String(row.prompt),
            status: row.status as CodeSubagentRunDto['status'],
            permissionMode:
              row.permission_mode as CodeSubagentRunDto['permissionMode'],
            writable: Boolean(row.writable),
            awaited: Boolean(row.awaited),
            role:
              row.role === 'reviewer'
                ? 'reviewer'
                : ('worker' as CodeSubagentRunDto['role']),
            verdict:
              row.verdict === 'go' || row.verdict === 'no_go'
                ? (row.verdict as CodeSubagentRunDto['verdict'])
                : null,
            reviewOfSessionId:
              (row.review_of_session_id as string | null) ?? null,
            resultSummary: (row.result_summary as string | null) ?? null,
            errorReason: (row.error_reason as string | null) ?? null,
            startedAt: row.started_at ? toIso(row.started_at as Date | string) : null,
            endedAt: row.ended_at ? toIso(row.ended_at as Date | string) : null,
            createdAt: toIso(row.created_at as Date | string),
            updatedAt: toIso(row.updated_at as Date | string),
          });
        }
      }
      return createSuccess({
        parent: toSessionDto(parent),
        children,
        grandchildren,
      });
    }
  );

  // B2-3：worktree 状态与安全清理
  const loadWorktreeSession = async (
    id: string,
    db: DbContext | DbTx = dbContext
  ) => {
    const rows = await db.query<{
      id: string;
      project_id: string;
      worker_node_id: string;
      project_abs_path: string;
      title: string;
      worktree_path: string | null;
      worktree_branch: string | null;
      worktree_base_ref: string | null;
      worktree_base_branch: string | null;
      worktree_base_path: string | null;
      worktree_keep: boolean;
      worktree_status: CodeWorktreeStatus;
      worktree_error: string | null;
      worktree_last_checked_at: Date | string | null;
    }>(
      `SELECT s.id, s.project_id, p.worker_node_id, p.abs_path AS project_abs_path,
              s.title, s.worktree_path, s.worktree_branch, s.worktree_base_ref,
              s.worktree_base_branch, s.worktree_base_path, s.worktree_keep,
              s.worktree_status, s.worktree_error,
              s.worktree_last_checked_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [id]
    );
    return rows[0] ?? null;
  };

  /** R2/S-B16：清理前统一检查自身/引用/审查会话/活动轮次/队列占用 */
  const worktreeOccupancyReasons = async (
    row: NonNullable<Awaited<ReturnType<typeof loadWorktreeSession>>>,
    db: DbContext | DbTx = dbContext
  ): Promise<string[]> => {
    const reasons: string[] = [];
    if (
      row.worktree_status === 'creating' ||
      row.worktree_status === 'removed'
    ) {
      reasons.push('隔离目录正在使用或已清理');
    }
    const referenced = await db.query<{ id: string }>(
      `SELECT id FROM code_sessions
        WHERE worktree_path = $1 AND id <> $2
          AND worktree_status NOT IN ('removed', 'failed')
        LIMIT 1`,
      [row.worktree_path, row.id]
    );
    if (referenced.length > 0) reasons.push('worktree 仍被其他会话引用');
    const active = await db.query<{ id: string }>(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM code_sessions WHERE id = $1
         UNION ALL
         SELECT s.id FROM code_sessions s
           JOIN descendants d ON s.parent_session_id = d.id
       )
       SELECT s.id FROM code_sessions s
        WHERE (
            s.id IN (SELECT id FROM descendants)
            OR EXISTS (
              SELECT 1 FROM code_subagent_runs r
               WHERE r.child_session_id = s.id
                 AND r.review_of_session_id IN (SELECT id FROM descendants)
            )
          )
          AND (
            s.status IN ('running', 'waiting_approval', 'waiting_subagent')
            OR s.active_run_id IS NOT NULL
            OR s.recovery_status IN ('pending', 'recovering')
          )
        LIMIT 1`,
      [row.id]
    );
    if (active.length > 0) reasons.push('仍有会话正在使用该隔离目录');
    const queued = await db.query<{ id: string }>(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM code_sessions WHERE id = $1
         UNION ALL
         SELECT s.id FROM code_sessions s
           JOIN descendants d ON s.parent_session_id = d.id
       )
       SELECT q.id FROM code_send_queue q
         JOIN code_sessions s ON s.id = q.code_session_id
        WHERE (
            s.id IN (SELECT id FROM descendants)
            OR EXISTS (
              SELECT 1 FROM code_subagent_runs r
               WHERE r.child_session_id = s.id
                 AND r.review_of_session_id IN (SELECT id FROM descendants)
            )
          )
          AND q.status IN ('queued', 'sending')
        LIMIT 1`,
      [row.id]
    );
    if (queued.length > 0) reasons.push('仍有排队或派发中的追问');
    const activeRuns = await db.query<{ id: string }>(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM code_sessions WHERE id = $1
         UNION ALL
         SELECT s.id FROM code_sessions s
           JOIN descendants d ON s.parent_session_id = d.id
       )
       SELECT id FROM code_subagent_runs
        WHERE (parent_session_id IN (SELECT id FROM descendants)
               OR child_session_id IN (SELECT id FROM descendants))
          AND status IN ('queued', 'running', 'waiting_approval', 'waiting_question')
        LIMIT 1`,
      [row.id]
    );
    if (activeRuns.length > 0) reasons.push('仍有未结束的子任务');
    return reasons;
  };

  /**
   * R8-ENG-6：隔离清理在安装授权门 G 内执行，并携带同一安装级授权版本，
   * 与全量授权快照（projects.sync_dirs / projects.revoke）共享串行门控；旧快照不得复装刚清理的隔离目录。
   */
  const removeWorktreeDirectory = async (nodeId: string, params: Record<string, unknown>) => {
    const connection = targetControlConnection(workerHub, nodeId);
    const version = workerHub.beginAuthorizationDirectoryChange?.(nodeId);
    const result = await callRouteRpc<{
      removed: boolean;
      kept?: boolean;
      reasons?: string[];
      authorizedDirs?: unknown;
    }>(
      nodeId,
      'worktree.remove',
      { ...params, ...(version !== undefined ? { authorizationVersion: version } : {}) },
      30_000,
      connection?.identity
    );
    workerHub.completeAuthorizationDirectoryChange?.(nodeId, connection, result?.authorizedDirs);
    return result;
  };

  const worktreeDto = async (
    row: NonNullable<Awaited<ReturnType<typeof loadWorktreeSession>>>,
    onlineStatus?: {
      status?: string;
      dirtyFiles?: string[];
      unpushedCommits?: number;
      merged?: boolean;
      error?: string;
    }
  ): Promise<CodeWorktreeStatusDto> => {
    const referenced = row.worktree_path
      ? await dbContext.query<{ id: string; title: string }>(
          `SELECT id, title FROM code_sessions
            WHERE worktree_path = $1 AND id <> $2
              AND worktree_status NOT IN ('removed', 'failed')
            LIMIT 20`,
          [row.worktree_path, row.id]
        )
      : [];
    const checkedAt = row.worktree_last_checked_at
      ? toIso(row.worktree_last_checked_at)
      : null;
    return {
      sessionId: row.id,
      status:
        (onlineStatus?.status as CodeWorktreeStatus | undefined) ??
        row.worktree_status ??
        'none',
      path: row.worktree_path,
      branch: row.worktree_branch,
      baseRef: row.worktree_base_ref,
      baseBranch: row.worktree_base_branch,
      basePath: row.worktree_base_path ?? row.project_abs_path,
      keep: Boolean(row.worktree_keep),
      dirtyFiles: onlineStatus?.dirtyFiles ?? [],
      unpushedCommits: onlineStatus?.unpushedCommits ?? 0,
      merged: onlineStatus?.merged ?? false,
      referencedBy: referenced.map((item) => item.id),
      conflictFiles: [],
      mergeCommit: null,
      error: onlineStatus?.error ?? row.worktree_error,
      checkedAt,
    };
  };

  app.get(
    '/api/v1/code/sessions/:id/worktree',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const row = await loadWorktreeSession(id);
      if (!row) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      assertActiveInstallOwns(row.worker_node_id, '会话');
      if (
        row.worktree_status === 'none' ||
        row.worktree_status === 'creating' ||
        row.worktree_status === 'removed' ||
        row.worktree_status === 'failed'
      ) {
        // 清理占用/已清理期间不再探测 Worker，避免迟到状态复活目录
        return createSuccess(await worktreeDto(row));
      }
      const worktreeConnection = targetControlConnection(workerHub, row.worker_node_id);
      const canQueryWorktree = Boolean(worktreeConnection) || isLegacyRouteHub(workerHub) ||
        (!hasPerNodeRouting(workerHub) && workerHub.isOnline() &&
          (workerHub.getActiveNodeId() === null || workerHub.getActiveNodeId() === row.worker_node_id));
      if (
        canQueryWorktree &&
        row.worktree_path &&
        row.worktree_branch &&
        row.worktree_base_ref &&
        row.worktree_base_branch
      ) {
        try {
          const status = await callRouteRpc<{
            status: string;
            dirtyFiles: string[];
            unpushedCommits: number;
            merged: boolean;
            error?: string;
          }>(
            row.worker_node_id,
            'worktree.status',
            {
              repoPath: row.worktree_base_path ?? row.project_abs_path,
              worktreePath: row.worktree_path,
              branch: row.worktree_branch,
              baseRef: row.worktree_base_ref,
              baseBranch: row.worktree_base_branch,
              sessionId: row.id,
            },
            20_000
          );
          const updated = await dbContext.query<{ id: string }>(
            `UPDATE code_sessions
                SET worktree_status = $2, worktree_error = $3,
                    worktree_last_checked_at = NOW(), updated_at = NOW()
              WHERE id = $1
                AND worktree_status NOT IN ('creating', 'removed', 'none')
              RETURNING id`,
            [id, status.status, status.error ?? null]
          );
          const latest = updated[0] ? row : await loadWorktreeSession(id);
          return createSuccess(
            await worktreeDto(latest ?? row, updated[0] ? status : undefined)
          );
        } catch (err) {
          const latest = await loadWorktreeSession(id);
          return createSuccess(
            await worktreeDto(latest ?? row, {
              error: err instanceof Error ? err.message : '读取 worktree 状态失败',
            })
          );
        }
      }
      return createSuccess(await worktreeDto(row));
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/worktree/merge',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = (request.body ?? {}) as { confirm?: boolean };
      if (body.confirm !== true) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'merge requires confirm=true',
          userMessage: '请二次确认后再合并回主分支',
        });
      }
      const row = await loadWorktreeSession(id);
      if (!row) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      // R6/S-B16：已清理/清理中/失败/不存在的隔离目录禁止再合并，防止复活旧路径。
      if (
        row.worktree_status === 'none' ||
        row.worktree_status === 'removed' ||
        row.worktree_status === 'creating' ||
        row.worktree_status === 'failed'
      ) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Worktree status ${row.worktree_status} cannot be merged`,
          userMessage: '该会话没有可合并的有效隔离目录（正在清理或已清理）',
        });
      }
      if (!row.worktree_path || !row.worktree_branch || !row.worktree_base_branch) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Session has no worktree branch',
          userMessage: '该会话没有可合并的隔离分支',
        });
      }
      assertActiveInstallOwns(row.worker_node_id, '会话');
      const mergeConnection = targetControlConnection(workerHub, row.worker_node_id);
      const mergeReachable = Boolean(mergeConnection) || isLegacyRouteHub(workerHub) ||
        (!hasPerNodeRouting(workerHub) && workerHub.isOnline() &&
          (workerHub.getActiveNodeId() === null || workerHub.getActiveNodeId() === row.worker_node_id));
      if (!mergeReachable) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Target worker is offline',
          userMessage: '目标电脑离线，请先开机连接',
        });
      }
      const basePath = row.worktree_base_path ?? row.project_abs_path;
      const oldWorktreePath = row.worktree_path;
      try {
        const result = await callRouteRpc<{
          ok: boolean;
          merged: boolean;
          conflict: boolean;
          conflictFiles: string[];
          mergeCommit?: string;
          error?: string;
        }>(
          row.worker_node_id,
          'worktree.merge',
          {
            repoPath: basePath,
            branch: row.worktree_branch,
            baseBranch: row.worktree_base_branch,
            sessionId: row.id,
            message: `NBot: merge ${row.title} (${row.worktree_branch})`,
          },
          60_000
        );
        if (!result.merged) {
          const status: CodeWorktreeStatus = result.conflict
            ? 'conflict'
            : 'ready';
          const updated = await dbContext.query<{ id: string }>(
            `UPDATE code_sessions
                SET worktree_status = $2, worktree_error = $3,
                    worktree_last_checked_at = NOW(), updated_at = NOW()
              WHERE id = $1
                AND worktree_status NOT IN ('removed', 'creating', 'none')
                AND worktree_path = $4
              RETURNING id`,
            [id, status, result.error ?? '合并失败', oldWorktreePath]
          );
          const latest = updated[0]
            ? {
                ...row,
                worktree_status: status,
                worktree_error: result.error ?? '合并失败',
              }
            : ((await loadWorktreeSession(id)) ?? row);
          return createSuccess({
            merged: false,
            conflict: result.conflict,
            conflictFiles: result.conflictFiles ?? [],
            error: result.error ?? '合并失败',
            worktree: await worktreeDto(latest, {
              status: latest.worktree_status,
              error: result.error ?? '合并失败',
            }),
          });
        }
        const mergedUpdate = await dbContext.query<{ id: string }>(
          `UPDATE code_sessions
              SET worktree_status = 'merged', worktree_error = NULL,
                  worktree_last_checked_at = NOW(), updated_at = NOW()
            WHERE id = $1
              AND worktree_status NOT IN ('removed', 'creating', 'none')
              AND worktree_path = $2
            RETURNING id`,
          [id, oldWorktreePath]
        );
        if (!mergedUpdate[0]) {
          const latest = (await loadWorktreeSession(id)) ?? row;
          return createSuccess({
            merged: true,
            conflict: false,
            conflictFiles: [],
            mergeCommit: result.mergeCommit ?? null,
            cleanup: {
              removed: latest.worktree_status === 'removed',
              kept: latest.worktree_status !== 'removed',
              reasons: ['隔离目录状态已变化，未写回合并结果'],
            },
            worktree: await worktreeDto(latest, {
              status: latest.worktree_status,
              merged: true,
              error: '隔离目录状态已变化，未写回合并结果',
            }),
          });
        }
        let cleanup: { removed: boolean; kept: boolean; reasons: string[] } = {
          removed: false,
          kept: true,
          reasons: ['未执行清理'],
        };
        // R7/S-B16：只有真正把状态原子置为 creating 的请求才拥有清理写回权。
        let ownsCleanupLock = false;
        // R2/S-M02：用户标记保留时跳过自动清理（removed 已在入口拒绝）
        if (row.worktree_keep) {
          cleanup = {
            removed: false,
            kept: true,
            reasons: ['已标记保留，跳过自动清理'],
          };
        } else {
          const lock = await dbContext.withTransaction(async (tx) => {
            await tx.query(
              `SELECT id FROM code_sessions WHERE id = $1 FOR UPDATE`,
              [id]
            );
            const fresh = (await loadWorktreeSession(id, tx)) ?? row;
            // R6/E-B02：合并等待期间目标节点连接已切换或离线时跳过自动清理，绝不改投其他电脑。
            if (nodeSwitchedAway(workerHub, fresh.worker_node_id)) {
              return {
                locked: false as const,
                reasons: ['当前在线安装已切换，跳过自动清理'],
              };
            }
            if (fresh.worktree_keep) {
              return {
                locked: false as const,
                reasons: ['已标记保留，跳过自动清理'],
              };
            }
            const occupancy = await worktreeOccupancyReasons(fresh, tx);
            if (occupancy.length > 0) {
              return { locked: false as const, reasons: occupancy };
            }
            const updated = await tx.query<{ id: string }>(
              `UPDATE code_sessions SET worktree_status = 'creating', updated_at = NOW()
                WHERE id = $1
                  AND worktree_status NOT IN ('creating', 'removed', 'none')
                RETURNING id`,
              [id]
            );
            return updated[0]
              ? { locked: true as const, reasons: [] }
              : { locked: false as const, reasons: ['隔离目录正在清理或已清理'] };
          });
          if (!lock.locked) {
            cleanup = {
              removed: false,
              kept: true,
              reasons: lock.reasons,
            };
          } else {
            ownsCleanupLock = true;
            // R8-ENG-6：删除 RPC 与最终状态写回在安装授权门 G 内串行完成，
            // 全量授权快照/撤权只能看到清理前或已标 removed 的权威目录。
            await withCodeNodeAuthorization(dbContext, row.worker_node_id, async () => {
              // R6/E-B02：发 RPC 前再复核一次目标节点连接归属，避免切换节点后误删目录。
              if (nodeSwitchedAway(workerHub, row.worker_node_id)) {
                cleanup = {
                  removed: false,
                  kept: true,
                  reasons: ['当前在线安装已切换，跳过自动清理'],
                };
              } else {
                try {
                  const removed = await removeWorktreeDirectory(row.worker_node_id, {
                    repoPath: basePath,
                    worktreePath: row.worktree_path,
                    branch: row.worktree_branch,
                    baseRef: row.worktree_base_ref,
                    baseBranch: row.worktree_base_branch,
                    sessionId: row.id,
                  });
                  cleanup = {
                    removed: removed.removed,
                    kept: removed.kept ?? !removed.removed,
                    reasons: removed.reasons ?? [],
                  };
                } catch (err) {
                  cleanup = {
                    removed: false,
                    kept: true,
                    reasons: [
                      err instanceof Error ? err.message : '合并后自动清理失败',
                    ],
                  };
                }
              }
              // R7/S-B16：只有取得清理权的请求才写回最终状态；
              // 并发请求未拿到 creating 时只读最新行，绝不覆盖持锁请求的中间/最终状态。
              const cleanupFinalStatus: CodeWorktreeStatus = cleanup.removed
                ? 'removed'
                : row.worktree_keep
                  ? 'merged'
                  : 'cleanup_failed';
              await dbContext.query(
                `UPDATE code_sessions
                    SET worktree_status = $2, worktree_error = $3,
                        worktree_last_checked_at = NOW(), updated_at = NOW()
                  WHERE id = $1
                    AND worktree_status = 'creating'
                    AND worktree_path = $4`,
                [
                  id,
                  cleanupFinalStatus,
                  cleanup.removed ? null : cleanup.reasons.join('；'),
                  oldWorktreePath,
                ]
              );
            });
          }
        }
        const finalStatus: CodeWorktreeStatus = cleanup.removed
          ? 'removed'
          : row.worktree_keep
            ? 'merged'
            : 'cleanup_failed';
        const latest =
          (await loadWorktreeSession(id)) ??
          (ownsCleanupLock
            ? { ...row, worktree_status: finalStatus }
            : row);
        return createSuccess({
          merged: true,
          conflict: false,
          conflictFiles: [],
          mergeCommit: result.mergeCommit ?? null,
          cleanup,
          worktree: await worktreeDto(latest, {
            status: latest.worktree_status,
            merged: true,
            error: cleanup.removed ? undefined : cleanup.reasons.join('；'),
          }),
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '合并回主分支失败';
        // R6/增量-S2：RPC 超时等异常不是“目录失效”，必须保留 ready 与原隔离目录，
        // 只记录错误原因；写回仍需防止复活已清理/清理中的会话。
        await dbContext.query(
          `UPDATE code_sessions
              SET worktree_status = 'ready', worktree_error = $2,
                  worktree_last_checked_at = NOW(), updated_at = NOW()
            WHERE id = $1
              AND worktree_status NOT IN ('removed', 'creating', 'none')
              AND worktree_path = $3`,
          [id, message.slice(0, 2000), oldWorktreePath]
        );
        throw new AppError({
          statusCode: 502,
          code: ErrorCode.INTERNAL_ERROR,
          message,
          userMessage: `合并失败：${message.slice(0, 200)}`,
        });
      }
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/worktree/cleanup',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      // R2/S-B16：手动清理必须二次确认，避免误删
      const body = (request.body ?? {}) as { confirmed?: boolean };
      if (body.confirmed !== true) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'cleanup requires confirmed=true',
          userMessage: '删除隔离目录前请二次确认',
        });
      }
      const row = await loadWorktreeSession(id);
      if (!row) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      if (!row.worktree_path || !row.worktree_branch) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Session has no worktree',
          userMessage: '该会话没有隔离 worktree',
        });
      }
      assertActiveInstallOwns(row.worker_node_id, '会话');
      const basePath = row.worktree_base_path ?? row.project_abs_path;
      // R5/S-B16：同一事务锁定目标会话并在锁内复核占用后占用 creating
      const lockResult = await dbContext.withTransaction(async (tx) => {
        await tx.query(`SELECT id FROM code_sessions WHERE id = $1 FOR UPDATE`, [
          id,
        ]);
        const fresh = (await loadWorktreeSession(id, tx)) ?? row;
        const occupancy = await worktreeOccupancyReasons(fresh, tx);
        if (occupancy.length > 0) {
          return { locked: false as const, reasons: occupancy };
        }
        const updated = await tx.query<{ id: string }>(
          `UPDATE code_sessions SET worktree_status = 'creating', updated_at = NOW()
            WHERE id = $1
              AND worktree_status NOT IN ('creating', 'removed', 'none')
            RETURNING id`,
          [id]
        );
        return updated[0]
          ? { locked: true as const, reasons: [] }
          : { locked: false as const, reasons: ['隔离目录正在清理或已清理'] };
      });
      if (!lockResult.locked) {
        const latest = (await loadWorktreeSession(id)) ?? row;
        return createSuccess({
          removed: false,
          kept: true,
          reasons: lockResult.reasons,
          worktree: await worktreeDto(latest, {
            status: latest.worktree_status,
            error: lockResult.reasons.join('；'),
          }),
        });
      }
      // R8-ENG-6：清理 RPC 与状态写回在安装授权门 G 内串行完成，避免并行快照/撤权用旧目录清单复装。
      return await withCodeNodeAuthorization(dbContext, row.worker_node_id, async () => {
        try {
          const result = await removeWorktreeDirectory(row.worker_node_id, {
            repoPath: basePath,
            worktreePath: row.worktree_path,
            branch: row.worktree_branch,
            baseRef: row.worktree_base_ref,
            baseBranch: row.worktree_base_branch,
            sessionId: row.id,
          });
          if (result.removed) {
            await dbContext.query(
              `UPDATE code_sessions
                  SET worktree_status = 'removed', worktree_error = NULL,
                      worktree_last_checked_at = NOW(), updated_at = NOW()
                WHERE id = $1`,
              [id]
            );
            return createSuccess({
              removed: true,
              kept: false,
              reasons: [],
              worktree: await worktreeDto({
                ...row,
                worktree_status: 'removed',
                worktree_error: null,
              }),
            });
          }
          const reasons = result.reasons ?? ['worktree 仍有风险，已保留'];
          await dbContext.query(
            `UPDATE code_sessions
                SET worktree_status = 'cleanup_failed', worktree_error = $2,
                    worktree_last_checked_at = NOW(), updated_at = NOW()
              WHERE id = $1`,
            [id, reasons.join('；').slice(0, 2000)]
          );
          return createSuccess({
            removed: false,
            kept: true,
            reasons,
            worktree: await worktreeDto(row, {
              status: 'cleanup_failed',
              error: reasons.join('；'),
            }),
          });
        } catch (err) {
          const message =
            err instanceof Error ? err.message : '删除 worktree 失败';
          await dbContext.query(
            `UPDATE code_sessions
                SET worktree_status = 'cleanup_failed', worktree_error = $2,
                    worktree_last_checked_at = NOW(), updated_at = NOW()
              WHERE id = $1`,
            [id, message.slice(0, 2000)]
          );
          return createSuccess({
            removed: false,
            kept: true,
            reasons: [message],
            worktree: await worktreeDto(row, {
              status: 'cleanup_failed',
              error: message,
            }),
          });
        }
      });
    }
  );

  // R2/S-M02：标记保留，合并成功后跳过自动清理
  app.post(
    '/api/v1/code/sessions/:id/worktree/keep',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = (request.body ?? {}) as { keep?: boolean };
      const keep = body.keep !== false;
      const row = await loadWorktreeSession(id);
      if (!row) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      await dbContext.query(
        `UPDATE code_sessions SET worktree_keep = $2, updated_at = NOW()
          WHERE id = $1`,
        [id, keep]
      );
      return createSuccess({
        keep,
        worktree: await worktreeDto({ ...row, worktree_keep: keep }),
      });
    }
  );

  // B2-4：原生会话恢复状态与用户确认
  const recoveryDeps = {
    db: dbContext,
    workerHub,
    clientHub: {
      sendCodeAttentionChanged: (...[ownerId, payload]: Parameters<ClientHub['sendCodeAttentionChanged']>) =>
        workerHub.publishCodeAttention({ ...payload, ownerId }),
      broadcastToRole: (
        _role: 'owner',
        type: string,
        payload: Record<string, unknown>
      ) => workerHub.broadcastToOwner(type, payload),
    },
    mcp: options.mcp,
    onRecovered: async (sessionId: string) => {
      await options.subagentOrchestrator?.onQueueChanged(sessionId);
      await options.dispatcher?.dispatchNext(sessionId);
    },
  };

  app.get(
    '/api/v1/code/sessions/:id/recovery',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const rows = await dbContext.query<{
        id: string;
        recovery_status: CodeRecoveryStatus;
        recovery_error: string | null;
        recovery_account_hash: string | null;
        recovery_checked_at: Date | string | null;
      }>(
        `SELECT id, recovery_status, recovery_error, recovery_account_hash,
                recovery_checked_at
           FROM code_sessions WHERE id = $1`,
        [id]
      );
      if (!rows[0]) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      return createSuccess(toRecoveryDto(rows[0]));
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/recovery/confirm',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(
        await recoverSession(recoveryDeps, id, { forceAccount: true })
      );
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/recovery/retry',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(await recoverSession(recoveryDeps, id));
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/recovery/abandon',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(await abandonRecovery(recoveryDeps, id));
    }
  );

  // 4.1 Code 会话软归档：只移出主列表，不停止运行、不删除历史
  app.post(
    '/api/v1/code/sessions/:id/archive',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const actor = request.authUser!.id;

      const attention = await withCodeSessionDispatch(dbContext, id, () => dbContext.withTransaction(async (tx) => {
        const session = await lockCodeDispatchSlot(tx, id);
        if (!session) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Code session ${id} not found`,
            userMessage: '未找到该 Code 会话',
          });
        }
        await reconcileStaleWaitingStateTx(tx, session);
        if (codeStopPending(session) || session.active_dispatch_seq !== null || session.active_run_id ||
            ['running', 'waiting_approval', 'waiting_question', 'waiting_subagent'].includes(session.status)) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Cannot archive active code session ${id}`,
            userMessage: '请先停止当前任务，再归档该会话',
          });
        }
        if (session.archived_at) return;
        await tx.query(
          `UPDATE code_sessions SET archived_at = NOW(), attention_archived_through_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [id]
        );
        await tx.query(
          `INSERT INTO code_permission_audit
             (worker_node_id, project_id, code_session_id, actor_user_id, event_type, metadata)
           VALUES ($1, $2, $3, $4, 'code_session.archive', $5::jsonb)`,
          [
            session.worker_node_id,
            session.project_id,
            session.id,
            actor,
            JSON.stringify({
              sessionId: session.id,
              title: session.title,
              agentId: session.agent_id,
              previousStatus: session.status,
              projectId: session.project_id,
            }),
          ]
        );
        return archiveAttention(tx, id);
      }));
      workerHub.publishCodeAttention(attention);

      const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode, s.archived_at, s.stop_requested_at,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const dto = toSessionDto(loaded[0]);
      workerHub.broadcastToOwner('code.session.archived', {
        sessionId: id,
        archivedAt: dto.archivedAt ?? null,
      });
      return createSuccess(dto);
    }
  );

  // 4.2 恢复归档会话
  app.post(
    '/api/v1/code/sessions/:id/unarchive',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const actor = request.authUser!.id;

      const attention = await withCodeSessionDispatch(dbContext, id, () => dbContext.withTransaction(async (tx) => {
        const rows = await tx.query<LifecycleSessionRow & {
          active_run_id: string | null; active_dispatch_seq: string | number | null;
        }>(
          `SELECT s.id, s.project_id, p.worker_node_id, s.title, s.agent_id,
                  s.status, s.archived_at, s.active_run_id, s.active_dispatch_seq
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1 FOR UPDATE OF s`,
          [id]
        );
        const session = rows[0];
        if (!session) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Code session ${id} not found`,
            userMessage: '未找到该 Code 会话',
          });
        }
        if (!session.archived_at) return;
        await tx.query(
          `UPDATE code_sessions SET archived_at = NULL, attention_archived_through_at = GREATEST(attention_archived_through_at, NOW()),
            updated_at = NOW() WHERE id = $1`,
          [id]
        );
        // 取消归档保留截止点；旧待决不复活，并清除仅由旧待决留下的等待状态。
        await reconcileStaleWaitingStateTx(tx, { ...session, archived_at: null });
        await tx.query(
          `INSERT INTO code_permission_audit
             (worker_node_id, project_id, code_session_id, actor_user_id, event_type, metadata)
           VALUES ($1, $2, $3, $4, 'code_session.unarchive', $5::jsonb)`,
          [
            session.worker_node_id,
            session.project_id,
            session.id,
            actor,
            JSON.stringify({
              sessionId: session.id,
              title: session.title,
              agentId: session.agent_id,
              previousStatus: session.status,
              projectId: session.project_id,
            }),
          ]
        );
        return invalidateAttentionVisibility(tx, { sessionIds: [id] });
      }));
      workerHub.publishCodeAttention(attention);

      const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode, s.archived_at, s.stop_requested_at,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const dto = toSessionDto(loaded[0]);
      workerHub.broadcastToOwner('code.session.unarchived', {
        sessionId: id,
        archivedAt: null,
      });
      return createSuccess(dto);
    }
  );

  // 4.3 永久删除：仅允许已归档；消息/事件/审批/提问由外键级联删除，审计保留
  app.delete(
    '/api/v1/code/sessions/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const actor = request.authUser!.id;

      for (;;) {
        const treeIds = await dbContext.query<{ id: string }>(
          `WITH RECURSIVE subtree AS (
             SELECT id, parent_session_id FROM code_sessions WHERE id = $1
             UNION ALL
             SELECT s.id, s.parent_session_id FROM code_sessions s
             JOIN subtree ON s.parent_session_id = subtree.id
           ) SELECT id FROM subtree ORDER BY id`, [id]
        );
        const committed = await withCodeSessionDispatches(dbContext, treeIds.map((row) => row.id), async () => {
          const currentIds = await dbContext.query<{ id: string }>(
            `WITH RECURSIVE subtree AS (
               SELECT id, parent_session_id FROM code_sessions WHERE id = $1
               UNION ALL
               SELECT s.id, s.parent_session_id FROM code_sessions s
               JOIN subtree ON s.parent_session_id = subtree.id
             ) SELECT id FROM subtree ORDER BY id`, [id]
          );
          if (treeIds.length !== currentIds.length || treeIds.some((row, index) => row.id !== currentIds[index]?.id)) return false;
          return dbContext.withTransaction(async (tx) => {
        const rows = await tx.query<LifecycleSessionRow>(
          `SELECT s.id, s.project_id, p.worker_node_id, s.title, s.agent_id,
                  s.status, s.archived_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           WHERE s.id = $1`,
          [id]
        );
        const session = rows[0];
        if (!session) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Code session ${id} not found`,
            userMessage: '未找到该 Code 会话',
          });
        }
        if (session.status === 'running' || session.status === 'waiting_approval' || session.status === 'waiting_subagent') {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Cannot delete active code session ${id}`,
            userMessage: '请先停止当前任务，再删除该会话',
          });
        }
        if (!session.archived_at) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Code session ${id} is not archived`,
            userMessage: '请先归档，再从「已归档」中永久删除',
          });
        }
        // R2/E-B07：锁定整棵子树并逐项校验，绝不因级联删除未归档/运行中的子会话
        const tree = await tx.query<{
          id: string;
          status: string;
          archived_at: Date | string | null;
          active_run_id: string | null;
          depth: number | string;
        }>(
          `WITH RECURSIVE subtree AS (
             SELECT id, status, archived_at, active_run_id, 0 AS depth
               FROM code_sessions WHERE id = $1
             UNION ALL
             SELECT s.id, s.status, s.archived_at, s.active_run_id, subtree.depth + 1
               FROM code_sessions s
               JOIN subtree ON s.parent_session_id = subtree.id
           )
           SELECT id, status, archived_at, active_run_id, depth
             FROM subtree
            ORDER BY depth DESC`,
          [id]
        );
        const treeIds = tree.map((row) => row.id);
        const lockedRows = await tx.query<{
          id: string;
          status: string;
          archived_at: Date | string | null;
          active_run_id: string | null;
          active_dispatch_seq: string | number | null;
          dispatch_stop_epoch: string | number | null;
          dispatch_stop_ack_epoch: string | number | null;
        }>(
          `SELECT id, status, archived_at, active_run_id, active_dispatch_seq,
                  dispatch_stop_epoch, dispatch_stop_ack_epoch
             FROM code_sessions WHERE id = ANY($1::uuid[])
             ORDER BY id FOR UPDATE`,
          [treeIds]
        );
        // R5/E-B07：加锁后必须用最新行重新裁决，绝不使用加锁前快照
        const unarchived = lockedRows.find(
          (row) => row.id !== id && !row.archived_at
        );
        if (unarchived) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Child session ${unarchived.id} is not archived`,
            userMessage: '该会话仍有未归档的子会话，请先归档或处理后再删除',
          });
        }
        const activeRow = lockedRows.find(
          (row) =>
            row.status === 'running' ||
            row.status === 'waiting_approval' ||
            row.status === 'waiting_question' ||
            row.status === 'waiting_subagent' ||
            Boolean(row.active_run_id) || row.active_dispatch_seq !== null ||
            String(row.dispatch_stop_epoch ?? 0) !== String(row.dispatch_stop_ack_epoch ?? 0)
        );
        if (activeRow) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Session ${activeRow.id} is still active`,
            userMessage: '该会话树中仍有运行中的任务，请先停止后再删除',
          });
        }
        const activeRuns = await tx.query<{ id: string }>(
          `SELECT id FROM code_subagent_runs
            WHERE (parent_session_id = ANY($1::uuid[]) OR child_session_id = ANY($1::uuid[]))
              AND status IN ('queued', 'running', 'waiting_approval', 'waiting_question')
            LIMIT 1`,
          [treeIds]
        );
        if (activeRuns[0]) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Subagent runs are still active',
            userMessage: '该会话树仍有未结束的子任务，请先停止后再删除',
          });
        }
        await tx.query(
          `INSERT INTO code_permission_audit
             (worker_node_id, project_id, code_session_id, actor_user_id, event_type, metadata)
           VALUES ($1, $2, $3, $4, 'code_session.delete', $5::jsonb)`,
          [
            session.worker_node_id,
            session.project_id,
            session.id,
            actor,
            JSON.stringify({
              sessionId: session.id,
              title: session.title,
              agentId: session.agent_id,
              previousStatus: session.status,
              projectId: session.project_id,
              archivedAt:
                session.archived_at instanceof Date
                  ? session.archived_at.toISOString()
                  : session.archived_at,
            }),
          ]
        );
        // 先删最深子会话，再删目标，避免 RESTRICT 阻断
        for (const row of tree) {
          await tx.query(`DELETE FROM code_sessions WHERE id = $1`, [row.id]);
        }
            return { attention: await invalidateAttentionVisibility(tx, { sessionIds: treeIds }) };
          });
        });
        if (committed) {
          workerHub.publishCodeAttention(committed.attention);
          break;
        }
      }

      workerHub.broadcastToOwner('code.session.deleted', { sessionId: id });
      return createSuccess({ deletedId: id });
    }
  );

  // 5. 创建 Code 会话（强校验目标电脑在线、项目在白名单、助手就绪，支持同目录多会话并行）
  app.post(
    '/api/v1/code/sessions',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = CodeSessionCreateReqSchema.parse(request.body);

      const projRows = await dbContext.query<ProjectRow & Record<string, unknown>>(
        `SELECT id, worker_node_id, name, abs_path, created_at
         FROM authorized_projects WHERE id = $1`,
        [body.projectId]
      );
      const proj = projRows[0];
      if (!proj) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Authorized project ${body.projectId} not found`,
          userMessage: '所选项目目录未在授权清单中',
        });
      }

      const activeNodeId = proj.worker_node_id;
      const deviceBinding = await readDeviceBindingByNode(dbContext, activeNodeId);
      if (deviceBinding) {
        const deviceConnection = captureRouteConnection(workerHub, activeNodeId);
        if (
          deviceBinding.phase !== 'active' || !deviceBinding.hasBoundAt ||
          deviceBinding.ownerId !== request.authUser!.id ||
          !isDesktopConnectionForBinding(deviceConnection, deviceBinding)
        ) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Target desktop worker is offline',
            userMessage: '这台电脑当前离线，请先在这台电脑上线',
          });
        }
      } else {
        if (!workerHub.isOnline()) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Cannot create code session while worker is offline',
            userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试',
          });
        }
        assertActiveInstallOwns(activeNodeId, '工作区');
      }
      const nodeRows = await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
        `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
         FROM worker_nodes WHERE id = $1`,
        [activeNodeId]
      );
      const agents = resolveNodeAgentsStatus(activeNodeId, nodeRows[0]?.agents_status);
      const targetAgent = agents[body.agentId];
      if (!targetAgent?.ready) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Agent ${body.agentId} is not ready on primary PC: ${targetAgent?.reason ?? 'unavailable'}`,
          userMessage: `所选外部代码助手（${targetAgent?.name ?? body.agentId}）在这台电脑上当前不可用`,
        });
      }

      const permissionMode: CodePermissionMode = body.permissionMode ?? 'full';
      const modelId = body.modelId?.trim() || null;
      const reasoningEffort = body.reasoningEffort?.trim() || null;
      const defaultRuntimeKind = defaultRuntimeKindForAgent(body.agentId);
      const runtimeKind: RuntimeKind = body.runtimeKind ?? defaultRuntimeKind;
      const allowedRuntimes: Record<CodeAgentId, RuntimeKind[]> = {
        codex: ['codex-app-server', 'acp'],
        opencode: ['opencode-server', 'acp'],
        cursor: ['cursor-sdk', 'acp'],
        dsh: ['acp', 'dsh-sdk'],
        claude: ['acp'],
        agy: ['acp'],
        workbuddy: ['acp'],
      };
      if (!allowedRuntimes[body.agentId].includes(runtimeKind)) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Runtime ${runtimeKind} is not supported by agent ${body.agentId}`,
          userMessage: '所选助手不支持该运行通道，请重新选择',
        });
      }
      const availableModels = targetAgent.models ?? [];
      if (
        modelId &&
        availableModels.length > 0 &&
        !availableModels.some((m) => m.id === modelId)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Model ${modelId} is not available for agent ${body.agentId}`,
          userMessage: '所选模型不在该助手当前可用模型列表中',
        });
      }
      const selectedModel = modelId
        ? availableModels.find((m) => m.id === modelId)
        : undefined;
      const requestedModelOptions = body.modelOptions ?? [];
      if (requestedModelOptions.length > 0 && !modelId) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'modelOptions requires modelId',
          userMessage: '请先选择模型，再设置思考强度、上下文或快速档',
        });
      }
      assertModelOptions(selectedModel, requestedModelOptions);
      const effectiveReasoningEffort =
        reasoningFromOptions(requestedModelOptions) ?? reasoningEffort;
      const modelDeclaresReasoning = selectedModel?.options?.some(
        (option) => option.role === 'reasoning' && (option.values?.length ?? 0) > 0
      );
      const availableEfforts = targetAgent.reasoningEfforts ?? [];
      if (
        !modelDeclaresReasoning &&
        effectiveReasoningEffort &&
        availableEfforts.length > 0 &&
        !availableEfforts.includes(effectiveReasoningEffort)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Reasoning effort ${effectiveReasoningEffort} is not supported by agent ${body.agentId}`,
          userMessage: '所选思考强度不被该助手支持',
        });
      }

      const title =
        body.title?.trim() || `${proj.name} · ${targetAgent.name}`;
      const insertSession = () => withCodeSessionDispatch(dbContext, `project:${proj.id}`, async () => {
        const [project] = await dbContext.query('SELECT id FROM authorized_projects WHERE id = $1', [proj.id]);
        if (!project) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
          message: 'Project authorization removed before session creation', userMessage: '所选项目目录未在授权清单中' });
        return dbContext.query<{ id: string }>(
          `INSERT INTO code_sessions
             (project_id, agent_id, title, active_workflow_skill, permission_mode, model_id, reasoning_effort,
              model_options, status, runtime_kind, requested_permission_mode, effective_permission_mode,
              workflow_mode, web_search_mode)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'idle', $9, $5, $5, $10, $11)
           RETURNING id`,
          [
            proj.id,
            body.agentId,
            title,
            body.workflowSkill,
            permissionMode,
            modelId,
            effectiveReasoningEffort,
            JSON.stringify(modelOptionsToRecord(requestedModelOptions)),
            runtimeKind,
            body.workflowMode ?? 'nbot',
            body.webSearchMode ?? 'inherit',
          ]
        );
      });
      const inserted = deviceBinding
        ? await withCodeNodeAuthorization(dbContext, activeNodeId, insertSession)
        : await insertSession();

      // B2-3：显式勾选隔离时创建 worktree；失败回退主目录，不阻塞会话创建
      if (body.worktree === true) {
        await createSessionWorktree({
          db: dbContext,
          workerHub,
          sessionId: inserted[0].id,
          repoPath: proj.abs_path,
        });
      }

      const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
          `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                  s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                  s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                  s.runtime_kind, s.runtime_impl, s.provider_meta,
                  s.requested_permission_mode, s.effective_permission_mode,
                  s.archived_at, s.parent_session_id, s.root_session_id,
                  s.relationship_to_parent, s.depth,
                  s.worktree_status, s.worktree_path, s.worktree_branch,
                  s.worktree_base_branch, s.worktree_error,
                  s.recovery_status, s.recovery_error, s.recovery_checked_at,
                  s.created_at, s.updated_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           WHERE s.id = $1`,
          [inserted[0].id]
      );
      return reply.status(201).send(createSuccess(toSessionDto(loaded[0])));
    }
  );

  // 5.1 M9：会话中途调整模型 / 思考强度 / 权限 / 工作流（只影响后续操作）
  app.patch(
    '/api/v1/code/sessions/:id/settings',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = CodeSessionSettingsReqSchema.parse(request.body);

      const sessionRows = await dbContext.query<
        SessionJoinedRow & { worker_node_id: string; settings_revision: string } & Record<string, unknown>
      >(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.xmin::text AS settings_revision,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode,
                s.archived_at, s.parent_session_id, s.root_session_id,
                s.relationship_to_parent, s.depth,
                s.worktree_status, s.worktree_path, s.worktree_branch,
                s.worktree_base_branch, s.worktree_error,
                s.recovery_status, s.recovery_error, s.recovery_checked_at,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const session = sessionRows[0];
      if (!session) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }

      const activeNodeId = session.worker_node_id;
      const settingsBinding = await readDeviceBindingByNode(dbContext, activeNodeId);
      const nodeRows = await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
        `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
         FROM worker_nodes WHERE id = $1`,
        [activeNodeId]
      );
      const agents = resolveNodeAgentsStatus(activeNodeId, nodeRows[0]?.agents_status);
      const targetAgent = agents[session.agent_id];

      const nextModel =
        body.modelId !== undefined
          ? body.modelId.trim() || null
          : session.model_id;
      const modelChanged =
        body.modelId !== undefined &&
        (body.modelId.trim() || null) !== session.model_id;
      const nextModelOptions =
        body.modelOptions !== undefined
          ? modelOptionsToRecord(body.modelOptions)
          : modelChanged
            ? {}
            : ((session.model_options as Record<string, unknown> | null) ??
              {});
      const nextSelections = recordToModelOptions(nextModelOptions);
      const nextEffort =
        reasoningFromOptions(nextSelections) ??
        (body.reasoningEffort !== undefined
          ? body.reasoningEffort.trim() || null
          : modelChanged
            ? null
            : session.reasoning_effort);
      const nextPermissionRaw = body.permissionMode ?? session.permission_mode;
      const permissionRank: Record<CodePermissionMode, number> = {
        readonly: 0,
        approval: 1,
        full: 2,
      };
      const nextWorkflow = body.workflowSkill ?? session.active_workflow_skill;
      const nextWorkflowMode = body.workflowMode ?? session.workflow_mode ?? 'nbot';
      const nextWebSearchMode =
        body.webSearchMode ?? session.web_search_mode ?? 'inherit';

      const availableModels = targetAgent?.models ?? [];
      if (
        nextModel &&
        availableModels.length > 0 &&
        !availableModels.some((m) => m.id === nextModel)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Model ${nextModel} is not available for agent ${session.agent_id}`,
          userMessage: '所选模型不在该助手当前可用模型列表中',
        });
      }
      const selectedModel = nextModel
        ? availableModels.find((m) => m.id === nextModel)
        : undefined;
      if (nextSelections.length > 0 && !nextModel) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'modelOptions requires modelId',
          userMessage: '请先选择模型，再设置思考强度、上下文或快速档',
        });
      }
      if (body.modelOptions !== undefined) {
        assertModelOptions(selectedModel, nextSelections);
      }
      const modelDeclaresReasoning = selectedModel?.options?.some(
        (option) => option.role === 'reasoning' && (option.values?.length ?? 0) > 0
      );
      const availableEfforts = targetAgent?.reasoningEfforts ?? [];
      if (
        !modelDeclaresReasoning &&
        nextEffort &&
        availableEfforts.length > 0 &&
        !availableEfforts.includes(nextEffort)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Reasoning effort ${nextEffort} is not supported by agent ${session.agent_id}`,
          userMessage: '所选思考强度不被该助手支持',
        });
      }

      return withCodeNodeAuthorization(dbContext, activeNodeId, () => withCodeSessionDispatch(dbContext, id, async () => {
        // S7：离线时允许修改偏好（落库即可）；仅当其他在线安装真实占用同一项目才拒绝。
        const connection = hasPerNodeRouting(workerHub)
          ? targetControlConnection(workerHub, activeNodeId)
          : workerHub.captureCodeControlConnection();
        const { permissionMode, permissionUpdates } = await dbContext.withTransaction(async (tx) => {
          if (settingsBinding) await lockTargetInstallBeforeSessionSlot(tx, id);
          const locked = await lockCodeDispatchSlot(tx, id);
          const [current] = await tx.query<{ revision: string; parent_session_id: string | null; role: string | null }>(
            `SELECT xmin::text AS revision, parent_session_id, (SELECT role FROM code_subagent_runs
              WHERE child_session_id=s.id ORDER BY created_at DESC LIMIT 1) AS role FROM code_sessions s WHERE id=$1`, [id]);
          if (!locked || current?.revision !== session.settings_revision) throw directDispatchBusy(id);
          await assertNoForeignProjectOccupancy(tx, workerHub, id);
          // 父子权限在同一安装入口中串行。目标行版本无法反映祖先已提交的降权。
          const enforcedCap = current.role === 'reviewer' ? 'readonly'
            : current.parent_session_id ? await resolveEffectivePermission(tx, current.parent_session_id) : 'full';
          if (body.permissionMode && permissionRank[body.permissionMode] > permissionRank[enforcedCap]) {
            throw new AppError({
              statusCode: 409,
              code: ErrorCode.VALIDATION_ERROR,
              message: `Permission ${body.permissionMode} exceeds effective cap ${enforcedCap}`,
              userMessage: current.role === 'reviewer' ? '审查子任务只能是只读权限，不能提升为可写' : '子任务权限不能超过父会话的有效权限',
            });
          }
          const nextPermission = permissionRank[nextPermissionRaw] <= permissionRank[enforcedCap] ? nextPermissionRaw : enforcedCap;
          const previousPermissions = body.permissionMode
            ? await resolveEffectivePermissions(tx, { subtreeId: id }) : null;
          await tx.query(
            `UPDATE code_sessions
             SET model_id = $2, reasoning_effort = $3, model_options = $4::jsonb,
                 permission_mode = $5, requested_permission_mode = $6,
                 effective_permission_mode = $5,
                 active_workflow_skill = $7,
                 workflow_mode = $8, web_search_mode = $9, updated_at = NOW()
             WHERE id = $1`,
            [
              id,
              nextModel,
              nextEffort,
              JSON.stringify(nextModelOptions),
              nextPermission,
              nextPermissionRaw,
              nextWorkflow,
              nextWorkflowMode,
              nextWebSearchMode,
            ]
          );

          if (
            body.permissionMode &&
            body.permissionMode !== session.permission_mode &&
            request.authUser?.id
          ) {
            await tx.query(
              `INSERT INTO code_permission_audit
                 (worker_node_id, project_id, code_session_id, actor_user_id, event_type, metadata)
               VALUES ($1, $2, $3, $4, 'permission_changed', $5::jsonb)`,
              [
                activeNodeId,
                session.project_id,
                session.id,
                request.authUser.id,
                JSON.stringify({
                  from: session.permission_mode,
                  to: body.permissionMode,
                }),
              ]
            );
          }
          if (!previousPermissions) return { permissionMode: nextPermission, permissionUpdates: [] };
          const permissions = await resolveEffectivePermissions(tx, { subtreeId: id });
          const permissionUpdates = [...permissions].filter(([sessionId, mode]) => sessionId !== id && previousPermissions.get(sessionId) !== mode);
          // 派发动态复核祖先，DTO 的有效权限列也随本次提交收紧。
          if (permissionUpdates.length) {
            await tx.query(`UPDATE code_sessions s SET effective_permission_mode=updated.mode
              FROM unnest($1::uuid[], $2::text[]) updated(id, mode) WHERE s.id=updated.id`,
            [permissionUpdates.map(([sessionId]) => sessionId), permissionUpdates.map(([, mode]) => mode)]);
          }
          return { permissionMode: permissions.get(id) ?? nextPermission, permissionUpdates };
        });

        const settingsPayload = {
          sessionId: id,
          projectId: session.project_id,
          modelId: nextModel,
          reasoningEffort: nextEffort,
          modelOptions: nextSelections,
          permissionMode,
          workflowSkill: nextWorkflow,
          workflowMode: nextWorkflowMode,
          webSearchMode: nextWebSearchMode,
        };
        if (hasPerNodeRouting(workerHub)) {
          if (sendNodeControlIfCurrent(workerHub, activeNodeId, connection, 'code.session_settings', settingsPayload)) {
            // 子任务继承权限上限，只通知实际受此设置影响的后代。
            for (const [sessionId, permissionMode] of permissionUpdates) {
              sendNodeControlIfCurrent(workerHub, activeNodeId, connection, 'code.session_settings', { sessionId, permissionMode });
            }
          }
        } else if (connection?.nodeId === activeNodeId && workerHub.captureCodeControlConnection()?.identity === connection.identity) {
          try {
            workerHub.sendToWorker('code.session_settings', settingsPayload);
            for (const [sessionId, permissionMode] of permissionUpdates) {
              workerHub.sendToWorker('code.session_settings', { sessionId, permissionMode });
            }
          } catch {
            // 离线瞬间忽略；Worker 重连后以会话记录为准
          }
        }

        const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
          `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                  s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                  s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                  s.runtime_kind, s.runtime_impl, s.provider_meta,
                  s.requested_permission_mode, s.effective_permission_mode,
                  s.archived_at, s.parent_session_id, s.root_session_id,
                  s.relationship_to_parent, s.depth,
                  s.worktree_status, s.worktree_path, s.worktree_branch,
                  s.worktree_base_branch, s.worktree_error,
                  s.recovery_status, s.recovery_error, s.recovery_checked_at,
                  s.created_at, s.updated_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           WHERE s.id = $1`,
          [id]
        );
        return createSuccess(toSessionDto(loaded[0]));
      }));
    }
  );

  // 5.2 M9：按工作区列出「总是允许」规则（默认只看未撤销；可含历史）
  app.get(
    '/api/v1/code/permission-rules',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as {
        projectId?: string;
        includeRevoked?: string;
      };
      const projectId = query.projectId
        ? UuidSchema.parse(query.projectId)
        : undefined;
      const includeRevoked = query.includeRevoked === 'true';
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (projectId) {
        params.push(projectId);
        conditions.push(`r.project_id = $${params.length}`);
      }
      if (!includeRevoked) {
        conditions.push('r.revoked_at IS NULL');
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = await dbContext.query<
        PermissionRuleJoinedRow & Record<string, unknown>
      >(
        `SELECT r.id, r.worker_node_id, r.project_id, p.name AS project_name,
                r.action_type, r.match_key, r.target_path, r.command_text,
                r.created_by, r.created_at, r.last_used_at, r.use_count, r.revoked_at
         FROM code_permission_rules r
         JOIN authorized_projects p ON p.id = r.project_id
         ${where}
         ORDER BY r.created_at DESC`,
        params
      );
      return createSuccess({ items: rows.map(toPermissionRuleDto) });
    }
  );

  // 5.3 M9：撤销「总是允许」规则（软删除 + 审计 + 实时同步 Worker）
  app.delete(
    '/api/v1/code/permission-rules/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const rows = await dbContext.query<
        PermissionRuleJoinedRow & Record<string, unknown>
      >(
        `SELECT r.id, r.worker_node_id, r.project_id, p.name AS project_name,
                r.action_type, r.match_key, r.target_path, r.command_text,
                r.created_by, r.created_at, r.last_used_at, r.use_count, r.revoked_at
         FROM code_permission_rules r
         JOIN authorized_projects p ON p.id = r.project_id
         WHERE r.id = $1`,
        [id]
      );
      const rule = rows[0];
      if (!rule) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Permission rule ${id} not found`,
          userMessage: '未找到该权限规则',
        });
      }
      if (rule.revoked_at) {
        return createSuccess({ revokedId: id });
      }

      const actorId = request.authUser?.id;
      await dbContext.query(
        `UPDATE code_permission_rules
         SET revoked_at = NOW(), revoked_by = $2
         WHERE id = $1 AND revoked_at IS NULL`,
        [id, actorId ?? null]
      );
      if (actorId) {
        await dbContext.query(
          `INSERT INTO code_permission_audit
             (worker_node_id, project_id, code_session_id, actor_user_id, event_type,
              action_type, target_path, command_text, rule_id, metadata)
           VALUES ($1, $2, NULL, $3, 'rule_revoked', $4, $5, $6, $7, $8::jsonb)`,
          [
            rule.worker_node_id,
            rule.project_id,
            actorId,
            rule.action_type,
            rule.target_path,
            rule.command_text,
            rule.id,
            JSON.stringify({ matchKey: rule.match_key }),
          ]
        );
      }

      if (hasPerNodeRouting(workerHub)) {
        const rulesConnection = targetControlConnection(workerHub, rule.worker_node_id);
        if (rulesConnection) {
          try {
            const active = await dbContext.query<{ match_key: string }>(
              `SELECT match_key FROM code_permission_rules
               WHERE project_id = $1 AND revoked_at IS NULL`,
              [rule.project_id]
            );
            workerHub.sendToNodeControlConnection(rulesConnection, 'code.rules.sync', {
              projectId: rule.project_id,
              rules: active.map((r) => r.match_key),
            });
          } catch {
            // Worker 离线时下次心跳/重连会全量同步
          }
        }
      } else if (workerHub.isOnline()) {
        try {
          const active = await dbContext.query<{ match_key: string }>(
            `SELECT match_key FROM code_permission_rules
             WHERE project_id = $1 AND revoked_at IS NULL`,
            [rule.project_id]
          );
          workerHub.sendToWorker('code.rules.sync', {
            projectId: rule.project_id,
            rules: active.map((r) => r.match_key),
          });
        } catch {
          // Worker 离线时下次心跳/重连会全量同步
        }
      }
      return createSuccess({ revokedId: id });
    }
  );

  // 5.3b O9：工作区 MCP 策略与检测到的服务清单（仅主人）
  app.get(
    '/api/v1/code/mcp/servers',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<{ mcp_servers: unknown }>(
        `SELECT mcp_servers FROM worker_nodes WHERE online = TRUE
         ORDER BY last_seen_at DESC LIMIT 1`
      );
      const raw = Array.isArray(rows[0]?.mcp_servers) ? rows[0].mcp_servers : [];
      const items = raw
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name.slice(0, 128) : '',
          toolCount:
            typeof item.toolCount === 'number' && item.toolCount >= 0
              ? item.toolCount
              : 0,
          enabled: item.enabled !== false,
        }))
        .filter((item) => item.name);
      return createSuccess({ items });
    }
  );

  app.get(
    '/api/v1/code/projects/:id/mcp-policy',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const project = await dbContext.query<{ id: string }>(
        `SELECT id FROM authorized_projects WHERE id = $1`,
        [id]
      );
      if (!project[0]) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Authorized project ${id} not found`,
          userMessage: '未找到该工作区',
        });
      }
      return createSuccess(await getMcpPolicy(dbContext, id));
    }
  );

  app.put(
    '/api/v1/code/projects/:id/mcp-policy',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = CodeMcpPolicyUpdateReqSchema.parse(request.body);
      const project = await dbContext.query<{ id: string }>(
        `SELECT id FROM authorized_projects WHERE id = $1`,
        [id]
      );
      if (!project[0]) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Authorized project ${id} not found`,
          userMessage: '未找到该工作区',
        });
      }

      const nodeRows = await dbContext.query<{ mcp_servers: unknown }>(
        `SELECT mcp_servers FROM worker_nodes WHERE online = TRUE
         ORDER BY last_seen_at DESC LIMIT 1`
      );
      const detected = new Set(
        (Array.isArray(nodeRows[0]?.mcp_servers) ? nodeRows[0].mcp_servers : [])
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => (typeof item.name === 'string' ? item.name : ''))
          .filter(Boolean)
      );
      const unknown = body.servers.filter((name) => !detected.has(name));
      if (unknown.length > 0) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Unknown MCP servers: ${unknown.join(', ')}`,
          userMessage: '所选 MCP 服务尚未在当前电脑探测到，请先刷新服务列表',
        });
      }

      await dbContext.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE authorized_projects SET mcp_policy_mode = $2 WHERE id = $1`,
          [id, body.mode]
        );
        await tx.query(
          `DELETE FROM code_mcp_server_policies WHERE project_id = $1`,
          [id]
        );
        for (const serverName of Array.from(new Set(body.servers))) {
          await tx.query(
            `INSERT INTO code_mcp_server_policies (project_id, server_name, mode)
             VALUES ($1, $2, 'allow')
             ON CONFLICT (project_id, server_name) DO NOTHING`,
            [id, serverName]
          );
        }
      });
      return createSuccess(await getMcpPolicy(dbContext, id));
    }
  );

  // 5.3c O9：MCP 审计（仅主人；脱敏预览，分页）
  app.get(
    '/api/v1/code/mcp/audit',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as {
        sessionId?: string;
        server?: string;
        status?: string;
        limit?: string;
        cursor?: string;
      };
      const limit = Math.min(
        200,
        Math.max(1, Number(query.limit ?? 50) || 50)
      );
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (query.sessionId) {
        UuidSchema.parse(query.sessionId);
        params.push(query.sessionId);
        conditions.push(`code_session_id = $${params.length}`);
      }
      if (query.server) {
        params.push(query.server.slice(0, 128));
        conditions.push(`server_name = $${params.length}`);
      }
      if (query.status) {
        if (!['completed', 'failed', 'cancelled'].includes(query.status)) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: `Invalid MCP audit status ${query.status}`,
            userMessage: '审计状态筛选无效',
          });
        }
        params.push(query.status);
        conditions.push(`status = $${params.length}`);
      }
      if (query.cursor) {
        const cursorDate = new Date(query.cursor);
        if (Number.isNaN(cursorDate.getTime())) {
          throw new AppError({
            statusCode: 400,
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Invalid audit cursor',
            userMessage: '审计分页参数无效',
          });
        }
        params.push(cursorDate);
        conditions.push(`created_at < $${params.length}`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit + 1);
      const rows = await dbContext.query<McpAuditRow>(
        `SELECT id, code_session_id, session_title, project_id, event_id,
                server_name, tool_name, risk, status, duration_ms,
                arguments_preview, result_preview, actor_user_id, created_at
         FROM code_mcp_audit
         ${where}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params
      );
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(toMcpAuditDto);
      return createSuccess({
        items,
        nextCursor: hasMore ? items[items.length - 1]?.createdAt ?? null : null,
      });
    }
  );

  // 5.4 M9 S4a：Agent 中途切换（保留会话，生成摘要交接；运行中/待审批时禁止）
  app.post(
    '/api/v1/code/sessions/:id/switch-agent',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = CodeSessionSwitchAgentReqSchema.parse(request.body);

      if (!hasPerNodeRouting(workerHub) && !workerHub.isOnline()) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Cannot switch agent while worker is offline',
          userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试',
        });
      }

      const sessionRows = await dbContext.query<
        SessionJoinedRow & { worker_node_id: string; settings_revision: string } & Record<string, unknown>
      >(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.xmin::text AS settings_revision,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode,
                s.archived_at, s.parent_session_id, s.root_session_id,
                s.relationship_to_parent, s.depth,
                s.worktree_status, s.worktree_path, s.worktree_branch,
                s.worktree_base_branch, s.worktree_error,
                s.recovery_status, s.recovery_error, s.recovery_checked_at,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const session = sessionRows[0];
      if (!session) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      if (session.status === 'running' || session.status === 'waiting_approval' || session.status === 'waiting_subagent') {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.SESSION_BUSY,
          message: `Cannot switch agent while session is ${session.status}`,
          userMessage:
            session.status === 'waiting_approval'
              ? '当前有等待处理的审批，请先处理后再切换 Agent'
              : session.status === 'waiting_subagent'
                ? '当前正在等待子任务完成，请先停止或等待完成后再切换 Agent'
                : '当前任务仍在执行，请等这一轮结束再切换 Agent',
        });
      }
      const pending = await dbContext.query<{ id: string }>(
        `SELECT a.id FROM code_approvals a
           JOIN code_sessions s ON s.id = a.code_session_id
         WHERE a.code_session_id = $1 AND ${sourceActivitySql('s', 'a')} LIMIT 1`,
        [id]
      );
      if (pending.length > 0) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.PENDING_APPROVAL,
          message: `Session ${id} still has pending approvals`,
          userMessage: '当前有等待处理的审批，请先处理后再切换 Agent',
        });
      }
      if (body.agentId === session.agent_id) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Target agent is already active',
          userMessage: '该会话已在使用此助手，可直接调整模型或思考强度',
        });
      }

      const activeNodeId = session.worker_node_id;
      const perNodeSwitch = hasPerNodeRouting(workerHub);
      if (perNodeSwitch) {
        // S7：只切原节点连接；原机离线报离线/另一台安装拒绝，绝不落到其他电脑。
        if (!targetControlConnection(workerHub, activeNodeId)) {
          const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
          if (active && active !== activeNodeId) throw foreignInstallError('会话');
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Cannot switch agent while worker is offline',
            userMessage: '目标电脑离线，请先开机连接',
          });
        }
      } else {
        assertActiveInstallOwns(activeNodeId, '会话');
      }
      const nodeRows = await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
        `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
         FROM worker_nodes WHERE id = $1`,
        [activeNodeId]
      );
      const agents = resolveNodeAgentsStatus(activeNodeId, nodeRows[0]?.agents_status);
      const targetAgent = agents[body.agentId];
      if (!targetAgent?.ready) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Agent ${body.agentId} is not ready`,
          userMessage: `所选外部代码助手（${targetAgent?.name ?? body.agentId}）在这台电脑上当前不可用`,
        });
      }
      const modelId = body.modelId?.trim() || null;
      const nextRuntimeKind = defaultRuntimeKindForAgent(body.agentId);
      const requestedModelOptions = body.modelOptions ?? [];
      const reasoningEffort =
        reasoningFromOptions(requestedModelOptions) ??
        (body.reasoningEffort?.trim() || null);
      const availableModels = targetAgent.models ?? [];
      if (
        modelId &&
        availableModels.length > 0 &&
        !availableModels.some((m) => m.id === modelId)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Model ${modelId} is not available for agent ${body.agentId}`,
          userMessage: '所选模型不在该助手当前可用模型列表中',
        });
      }
      const selectedModel = modelId
        ? availableModels.find((m) => m.id === modelId)
        : undefined;
      if (requestedModelOptions.length > 0 && !modelId) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'modelOptions requires modelId',
          userMessage: '请先选择模型，再设置思考强度、上下文或快速档',
        });
      }
      assertModelOptions(selectedModel, requestedModelOptions);
      const modelDeclaresReasoning = selectedModel?.options?.some(
        (option) => option.role === 'reasoning' && (option.values?.length ?? 0) > 0
      );
      const availableEfforts = targetAgent.reasoningEfforts ?? [];
      if (
        !modelDeclaresReasoning &&
        reasoningEffort &&
        availableEfforts.length > 0 &&
        !availableEfforts.includes(reasoningEffort)
      ) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Reasoning effort ${reasoningEffort} is not supported`,
          userMessage: '所选思考强度不被该助手支持',
        });
      }

      const summaryText = await buildHandoffSummary(session);
      const fromAgentName = agents[session.agent_id]?.name ?? session.agent_id;
      const actorId = request.authUser?.id;

      return withCodeSessionDispatch(dbContext, id, async () => {
        const connection: WorkerNodeConnection | CodeDispatchConnection | null = perNodeSwitch
          ? workerHub.captureCodeDispatchConnectionForNode(activeNodeId)
          : captureCodeDispatchConnection(workerHub);
        if (!connection || connection.nodeId !== activeNodeId) throw directDispatchBusy(id);
        const switched = await dbContext.withTransaction(async (tx) => {
          const locked = await lockCodeDispatchSlot(tx, id);
          const [current] = await tx.query<{ revision: string }>('SELECT xmin::text AS revision FROM code_sessions WHERE id = $1', [id]);
          if (!locked || current?.revision !== session.settings_revision || locked.archived_at || codeStopPending(locked) ||
              locked.active_run_id || locked.active_dispatch_seq !== null || locked.status === 'waiting_question' ||
              await hasPendingCodeTerminal(tx, id)) throw directDispatchBusy(id);
          const handoffRows = await tx.query<{ id: string }>(
            `INSERT INTO code_session_handoffs
               (code_session_id, from_agent_id, to_agent_id, summary_text)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [id, session.agent_id, body.agentId, summaryText]
          );
          const systemRows = await tx.query<
            CodeMessageRow & Record<string, unknown>
          >(
            `INSERT INTO code_messages
               (code_session_id, sender_type, workflow_skill, content, events_json)
             VALUES ($1, 'system', $2, $3, '[]'::jsonb)
             RETURNING id, code_session_id, sender_type, workflow_skill, content,
                       events_json, client_msg_id, created_at`,
            [
              id,
              session.active_workflow_skill,
              `已切换 Agent：${fromAgentName} → ${targetAgent.name}，会话摘要已交接`,
            ]
          );
          await tx.query(
            `UPDATE code_sessions
             SET agent_id = $2, model_id = $3, reasoning_effort = $4,
                 model_options = $5::jsonb,
                 runtime_kind = $6, runtime_impl = NULL,
                 external_session_ref = NULL, agent_switched_at = NOW(),
                 status = 'idle', updated_at = NOW()
             WHERE id = $1`,
            [
              id,
              body.agentId,
              modelId,
              reasoningEffort,
              JSON.stringify(modelOptionsToRecord(requestedModelOptions)),
              nextRuntimeKind,
            ]
          );
          if (actorId) {
            await tx.query(
              `INSERT INTO code_permission_audit
                 (worker_node_id, project_id, code_session_id, actor_user_id, event_type, metadata)
               VALUES ($1, $2, $3, $4, 'agent_switched', $5::jsonb)`,
              [
                activeNodeId,
                session.project_id,
                id,
                actorId,
                JSON.stringify({
                  from: session.agent_id,
                  to: body.agentId,
                  handoffId: handoffRows[0].id,
                }),
              ]
            );
          }
          return { handoffId: handoffRows[0].id, systemMessage: systemRows[0] };
        });

        const switchPayload = {
          sessionId: id,
          projectId: session.project_id,
          modelId,
          reasoningEffort,
          modelOptions: requestedModelOptions,
          permissionMode: session.permission_mode,
          workflowSkill: session.active_workflow_skill,
        };
        if (perNodeSwitch) {
          sendNodeControlIfCurrent(
            workerHub, activeNodeId, connection as WorkerNodeConnection, 'code.session_settings', switchPayload
          );
        } else if (captureCodeDispatchConnection(workerHub)?.identity === connection.identity) {
          try {
            workerHub.sendToWorker('code.session_settings', switchPayload);
          } catch {
            // 重连后以会话记录为准
          }
        }

        const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
          `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                  s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                  s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                  s.runtime_kind, s.runtime_impl, s.provider_meta,
                  s.requested_permission_mode, s.effective_permission_mode,
                  s.archived_at, s.parent_session_id, s.root_session_id,
                  s.relationship_to_parent, s.depth,
                  s.worktree_status, s.worktree_path, s.worktree_branch,
                  s.worktree_base_branch, s.worktree_error,
                  s.recovery_status, s.recovery_error, s.recovery_checked_at,
                  s.created_at, s.updated_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           WHERE s.id = $1`,
          [id]
        );
        return createSuccess({
          session: toSessionDto(loaded[0]),
          handoffId: switched.handoffId,
          systemMessage: toMessageDto(switched.systemMessage),
        });
      });
    }
  );

  // 6. 读取 Code 会话历史消息（目标电脑离线时依然完整可读）
  app.get(
    '/api/v1/code/sessions/:id/messages',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);

      const exists = await dbContext.query<{ id: string }>(
        `SELECT id FROM code_sessions WHERE id = $1`,
        [id]
      );
      if (exists.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }

      const rows = await dbContext.query<CodeMessageRow & Record<string, unknown>>(
        `SELECT id, code_session_id, sender_type, workflow_skill, workflow_mode, content, events_json, client_msg_id, created_at, context_delivery
         FROM code_messages
         WHERE code_session_id = $1
         ORDER BY created_at ASC`,
        [id]
      );
      return createSuccess({ items: rows.map(toMessageDto) });
    }
  );

  // 6.8 M1 S2：会话状态快照（重连/回前台对账第一跳）
  app.get(
    '/api/v1/code/sessions/:id/state',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);

      const rows = await dbContext.query<{
        id: string;
        status: string;
        active_run_id: string | null;
        archived_at: Date | string | null;
        worker_node_id: string;
        run_id: string | null;
        run_status: string | null;
        last_seq: string | number | null;
        current_tool: string | null;
        run_started_at: Date | string | null;
        run_ended_at: Date | string | null;
        last_event_seq: string | number | null;
        pending_approvals: string | number;
        pending_questions: string | number;
      }>(
        `SELECT s.id, s.status, s.active_run_id, s.archived_at,
                p.worker_node_id,
                r.run_id, r.status AS run_status, r.last_seq,
                r.current_tool, r.started_at AS run_started_at,
                r.ended_at AS run_ended_at,
                (SELECT COALESCE(MAX(seq), 0) FROM code_session_events e
                  WHERE e.code_session_id = s.id) AS last_event_seq,
                (SELECT COUNT(*) FROM code_approvals a
                  WHERE a.code_session_id = s.id AND ${sourceActivitySql('s', 'a')}) AS pending_approvals,
                (SELECT COUNT(*) FROM code_questions q
                  WHERE q.code_session_id = s.id AND ${sourceActivitySql('s', 'q')}) AS pending_questions
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           LEFT JOIN LATERAL (
             SELECT run_id, status, last_seq, current_tool, started_at, ended_at
               FROM code_turn_runs
              WHERE code_session_id = s.id
                AND run_id = s.active_run_id
              ORDER BY started_at DESC
              LIMIT 1
           ) r ON TRUE
          WHERE s.id = $1`,
        [id]
      );
      const row = rows[0];
      if (!row) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }

      return createSuccess({
        session: {
          id: row.id,
          status: row.status,
          activeRunId: row.active_run_id,
          archivedAt: row.archived_at,
          workerNodeId: row.worker_node_id,
        },
        activeRun: row.run_id
          ? {
              runId: row.run_id,
              status: row.run_status ?? 'running',
              lastSeq: Number(row.last_seq ?? 0),
              currentTool: row.current_tool,
              startedAt: row.run_started_at,
              endedAt: row.run_ended_at,
            }
          : null,
        lastEventSeq: Number(row.last_event_seq ?? 0),
        pendingApprovals: Number(row.pending_approvals ?? 0),
        pendingQuestions: Number(row.pending_questions ?? 0),
        worker: {
          // S7：按会话所属节点判断在线，绝不因另一台电脑在线显示为可派发。
          online: isTargetNodeOnline(workerHub, row.worker_node_id),
          state: isTargetNodeOnline(workerHub, row.worker_node_id)
            ? 'online'
            : (hasPerNodeRouting(workerHub) && workerHub.isOnline() ? 'offline' : workerHub.getConnectionState()),
          graceMs: workerHub.getGraceMs(),
          graceRemainingMs: isTargetNodeOnline(workerHub, row.worker_node_id) ? 0 : workerHub.getGraceRemainingMs(),
        },
      });
    }
  );

  // B3-8：页面读取持久快照，显式刷新才会调用同安装 Worker。
  const context = new CodeSessionContextService(dbContext, workerHub);
  app.get(
    '/api/v1/code/sessions/:id/context',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(await context.get(id.toLowerCase(), request.authUser!));
    }
  );
  app.post(
    '/api/v1/code/sessions/:id/context/scan',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(await context.scan(id.toLowerCase(), request.authUser!));
    }
  );
  app.put(
    '/api/v1/code/sessions/:id/context/exclusions',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      return createSuccess(await context.setExclusions(id.toLowerCase(), request.authUser!, request.body));
    }
  );
  app.get(
    '/api/v1/code/sessions/:id/context/deliveries/:clientMsgId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id, clientMsgId } = request.params as { id: string; clientMsgId: string };
      UuidSchema.parse(id);
      if (!clientMsgId || clientMsgId.length > 64 || clientMsgId.includes('\0')) {
        throw new AppError({ statusCode: 400, code: ErrorCode.VALIDATION_ERROR,
          message: 'Invalid clientMsgId', userMessage: '任务标识格式不正确' });
      }
      return createSuccess(await context.getDelivery(id.toLowerCase(), request.authUser!, clientMsgId));
    }
  );

  // 6.9 O10：运行中发送的 Hub 持久队列（刷新/换端不丢；幂等键与消息发送共用）
  app.get(
    '/api/v1/code/sessions/:id/send-queue',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const { clientMsgIds } = CodeSendQueueLookupQuerySchema.parse(request.query ?? {});
      // 活动列表和指定标识共用一次队列读取，保证同一响应内的状态一致。
      const rows = await dbContext.query<QueuedSendRow>(
        `SELECT id, code_session_id, client_msg_id, content, workflow_skill, attachments,
                status, position, error, worker_ack_at, run_id, attempts, last_attempt_at, last_error, created_at, context_delivery
         FROM code_send_queue
         WHERE code_session_id = $1 AND (status IN ('queued', 'sending') OR client_msg_id = ANY($2::varchar[]))
         ORDER BY position ASC, created_at ASC`,
        [id, clientMsgIds ?? []]
      );
      const items = rows.filter((row) => row.status === 'queued' || row.status === 'sending').map(toQueuedSendDto);
      if (!clientMsgIds) return createSuccess<CodeSendQueueListDto>({ items });
      const rowsByClientId = new Map(rows.map((row) => [row.client_msg_id, row]));
      const statuses = Object.fromEntries<CodeSendQueueLookupDto>(clientMsgIds.map((clientMsgId) => {
        const row = rowsByClientId.get(clientMsgId);
        if (!row) return [clientMsgId, { status: 'not_found' }];
        return [clientMsgId, row.status === 'canceled'
          ? { status: row.status, error: row.error ?? row.last_error ?? null }
          : { status: row.status }];
      }));
      return createSuccess<CodeSendQueueListDto>({ items, statuses });
    }
  );

  app.post(
    '/api/v1/code/sessions/:id/send-queue',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = parseCodeTaskInput(request.body);
      const [pre] = await dbContext.query<{ node_id: string }>(
        `SELECT p.worker_node_id::text AS node_id
           FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE s.id = $1::uuid`, [id]
      );
      if (!pre) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
        message: `Code session ${id} not found`, userMessage: '未找到该 Code 会话' });
      const submitter = requireSubmitter(request.authUser);
      const result = await withTargetSessionGates(dbContext, pre.node_id, id, () =>
        dbContext.withTransaction(async (tx) => {
          const target = await lockTargetInstallBeforeSessionSlot(tx, id);
          const session = await lockCodeDispatchSlot(tx, id);
          if (!session || session.archived_at) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
            message: `Code session ${id} not found`, userMessage: '未找到该 Code 会话' });
          const question = await findActivePendingQuestion(tx, id);
          if (question) throw new AppError({ statusCode: 409, code: ErrorCode.PENDING_QUESTION,
            message: `Session ${id} has pending question`, userMessage: `请先回答助手提问「${question.title ?? '待回答'}」后再排队` });
          const [existing] = await tx.query<QueuedSendRow>(
            'SELECT * FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2 FOR UPDATE', [id, body.clientMsgId]
          );
          if (existing) return { row: existing, created: false as const, syncGeneration: null };
          if (body.contextExclusion) await assertNoForeignProjectOccupancy(tx, workerHub, id);
          const input = await readCodeDispatchInput(tx, id, body.clientMsgId);
          if (input && (input.dispatch_transport_state !== 'unstarted' || input.dispatch_seq !== null || input.dispatch_close_reason)) {
            throw directDispatchBusy(id);
          }
          const connection = captureRouteConnection(workerHub, session.worker_node_id);
          const inputOwnership = readOwnershipFromInput(input);
          let ownership: DispatchOwnership;
          if (inputOwnership.kind === 'owned') {
            const check = await validateOwnedDispatchTx(tx, {
              sessionId: id, ownership: inputOwnership.ownership, binding: target.binding,
              connection, requireConnection: false,
            });
            if (!check.ok) {
              if (ownedInputHandoffState(input) === 'not_handed_off') {
                await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
              }
              return { ownershipCanceled: true as const };
            }
            ownership = inputOwnership.ownership;
          } else if (inputOwnership.kind === 'malformed' || (input && target.binding)) {
            if (input && ownedInputHandoffState(input) === 'not_handed_off') {
              await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
            }
            return { ownershipCanceled: true as const };
          } else {
            ownership = await captureNewInputOwnershipTx(tx, {
              sessionId: id, submitter, binding: target.binding, connection, requireOnlineConnection: false,
            });
            if (input) {
              // 遗留未归属直发预占转队列时补冻一次当前归属；既有归属绝不改写。
              await tx.query(
                `UPDATE code_messages SET origin_data_epoch = $3::uuid, origin_owner_id = $4::uuid,
                        origin_sid = $5::uuid, origin_permission_generation = $6::text,
                        target_project_id = $7::uuid, target_node_id = $8::uuid, target_channel = $9::text,
                        target_install_id = $10::uuid, target_revision = $11::integer,
                        target_desktop_sid = $12::uuid, target_login_generation = $13::bigint
                  WHERE code_session_id = $1::uuid AND client_msg_id = $2
                    AND origin_data_epoch IS NULL AND origin_owner_id IS NULL AND origin_sid IS NULL
                    AND origin_permission_generation IS NULL AND target_project_id IS NULL AND target_node_id IS NULL
                    AND target_channel IS NULL AND target_install_id IS NULL AND target_revision IS NULL
                    AND target_desktop_sid IS NULL AND target_login_generation IS NULL`,
                [id, body.clientMsgId, ...ownershipInsertValues(ownership)]
              );
            }
          }
          const skill = body.workflowSkill ?? 'auto';
          // 直发撤回预占后可转队列重试，原消息的快照（包括 NULL）仍是唯一依据。
          const frozen = input ? null : await freezeContextExclusions(tx, session, workerHub.getExpectedToken(), skill, body.contextExclusion);
          const snapshot = input ? input.context_exclusion_snapshot : frozen;
          let scopeChanged = false;
          let supported = true;
          const parsedSnapshot = snapshot == null ? null : ContextExclusionSnapshotSchema.safeParse(snapshot);
          if (parsedSnapshot?.success && contextExclusionIds(parsedSnapshot.data).length) {
            const current = await loadContextScope(tx, id, workerHub.getExpectedToken());
            scopeChanged = current.scopeKey !== parsedSnapshot.data.scopeKey;
            // 离线或旧 Worker 都没有可确认的送达能力，先稳定显示阻断；能力恢复后由派发器改回待发。
            supported = target.binding
              ? isDesktopConnectionForBinding(connection, target.binding) &&
                connection.contextProtocol === 1 && Boolean(connection.receiptStoreId)
              : workerHub.supportsContextProtocolForNode
                ? workerHub.supportsContextProtocolForNode(session.worker_node_id)
                : workerHub.isOnline() && workerHub.getActiveNodeId() === session.worker_node_id &&
                  workerHub.supportsContextProtocol();
          }
          const delivery = initialContextDelivery(body.clientMsgId, parsedSnapshot?.success ? parsedSnapshot.data : null,
            { supported, scopeChanged });
          const [row] = await tx.query<QueuedSendRow>(
            `INSERT INTO code_send_queue (code_session_id, client_msg_id, content, workflow_skill, attachments, position,
                      context_exclusion_snapshot, context_delivery,
                      origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id,
                      target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid,
                      target_login_generation)
             SELECT $1::uuid, $2::varchar,
                     COALESCE((SELECT content FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2), $3::text),
                     COALESCE((SELECT workflow_skill FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2), $4::varchar),
                     COALESCE((SELECT attachments FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2), $5::jsonb),
                     COALESCE((SELECT MAX(position) FROM code_send_queue WHERE code_session_id = $1), 0) + 1,
                     $6::jsonb, COALESCE((SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2), $7::jsonb),
                     $8::uuid, $9::uuid, $10::uuid, $11::text, $12::uuid, $13::uuid, $14::text,
                     $15::uuid, $16::integer, $17::uuid, $18::bigint
             RETURNING *`,
            [id, body.clientMsgId, body.content, skill, JSON.stringify(body.attachments ?? []),
              snapshot == null ? null : JSON.stringify(snapshot), delivery ? JSON.stringify(delivery) : null,
              ...ownershipInsertValues(ownership)]
          );
          const syncGeneration = target.binding && connection &&
            isDesktopConnectionForBinding(connection, target.binding) &&
            ownership.targetInstallId && ownership.targetLoginGeneration && connection.connectionId
            ? { installId: ownership.targetInstallId, connectionId: connection.connectionId,
                generation: ownership.targetLoginGeneration }
            : null;
          return { row, created: true as const, syncGeneration };
        }));
      if ('ownershipCanceled' in result) {
        throw dispatchOwnershipError('原提交身份或目标电脑登录已失效，旧请求已保留并停止派发，请刷新后使用新消息重新提交');
      }
      if (result.syncGeneration) {
        workerHub.syncDeviceLoginGeneration(
          result.syncGeneration.installId, result.syncGeneration.connectionId, result.syncGeneration.generation
        );
      }
      await options.dispatcher?.dispatchNext(id).catch(() => undefined);
      return reply.status(result.created ? 201 : 200).send(createSuccess(toQueuedSendDto(result.row)));
    }
  );

  app.delete(
    '/api/v1/code/sessions/:id/send-queue/:itemId',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id, itemId } = request.params as { id: string; itemId: string };
      UuidSchema.parse(id);
      UuidSchema.parse(itemId);
      const result = await withCodeSessionDispatch(dbContext, id, async () => {
        let stop: CodeStopResult | null = null;
        const response = await dbContext.withTransaction<CodeSendQueueDeleteDto>(async (tx) => {
        // 与派发领取、回执及租约对账共用会话行锁。
        const slot = await lockCodeDispatchSlot(tx, id);
        // 已闭锁且有“未交外部助手”证明的阻断项才可写取消墓碑；未知/无证明/已送达均拒绝。
        const [blockedCanceled] = await tx.query<{ id: string; client_msg_id: string }>(`UPDATE code_send_queue q SET status='canceled',
          error=COALESCE(q.error,'已取消'), updated_at=NOW(),
          context_delivery=CASE WHEN q.context_delivery IS NULL THEN NULL ELSE q.context_delivery ||
            '{"state":"cancelled","reason":null}'::jsonb END
          WHERE q.id=$1 AND q.code_session_id=$2 AND q.status='queued'
            AND q.context_delivery->>'state'='blocked'
            AND q.context_delivery->'notSubmittedToAssistant'->>'v'='1'
            AND q.context_delivery->'notSubmittedToAssistant'->>'notSubmittedToAssistant'='true'
            AND q.context_delivery->'notSubmittedToAssistant'->>'reason'=q.context_delivery->>'reason'
            AND EXISTS (SELECT 1 FROM code_messages m WHERE m.code_session_id=$2 AND m.client_msg_id=q.client_msg_id
              AND m.dispatch_close_reason='blocked'
              AND m.context_delivery->>'state'='blocked'
              AND m.context_delivery->'notSubmittedToAssistant'->>'v'=q.context_delivery->'notSubmittedToAssistant'->>'v'
              AND m.context_delivery->'notSubmittedToAssistant'->>'reason'=q.context_delivery->'notSubmittedToAssistant'->>'reason')
            AND NOT EXISTS (SELECT 1 FROM code_sessions s WHERE s.id=$2
              AND s.active_dispatch_client_msg_id=q.client_msg_id)
          RETURNING q.id, q.client_msg_id`, [itemId, id]);
        if (blockedCanceled) {
          await tx.query(`UPDATE code_messages SET context_delivery = context_delivery ||
              '{"state":"cancelled","reason":null}'::jsonb
            WHERE code_session_id=$1 AND client_msg_id=$2 AND context_delivery IS NOT NULL
              AND context_delivery->>'state' NOT IN ('delivered','cancelled')`, [id, blockedCanceled.client_msg_id]);
          return { deletedId: itemId, deleted: true, status: 'deleted' };
        }
        // 从未派发、无运输记录的非阻断排队项保留原取消语义；带证明阻断项由上一分支处理。
        const [contextCanceled] = await tx.query<{ id: string }>(`UPDATE code_send_queue SET status='canceled', updated_at=NOW(),
          context_delivery=CASE WHEN context_delivery IS NULL THEN NULL ELSE context_delivery ||
            '{"state":"cancelled","reason":null}'::jsonb END
          WHERE id=$1 AND code_session_id=$2 AND status='queued' AND context_exclusion_snapshot IS NOT NULL
            AND worker_ack_at IS NULL AND run_id IS NULL AND attempts=0
            AND NOT EXISTS (SELECT 1 FROM code_messages m WHERE m.code_session_id=$2
              AND m.client_msg_id=code_send_queue.client_msg_id
              AND (m.dispatch_seq IS NOT NULL OR m.dispatch_transport_state NOT IN ('unstarted','not_called')))
          RETURNING id`, [itemId, id]);
        if (contextCanceled) {
          // 队列墓碑和原消息回执保持一致，查询接口不显示互相矛盾的状态。
          await tx.query(`UPDATE code_messages SET context_delivery = context_delivery ||
              '{"state":"cancelled","reason":null}'::jsonb
            WHERE code_session_id=$1 AND client_msg_id=(
              SELECT client_msg_id FROM code_send_queue WHERE id=$2 AND code_session_id=$1
            ) AND context_delivery IS NOT NULL
              AND context_delivery->>'state' NOT IN ('delivered','cancelled')`, [id, itemId]);
          return { deletedId: itemId, deleted: true, status: 'deleted' };
        }
        const [deleted] = await tx.query<{ id: string; client_msg_id: string }>(
          `DELETE FROM code_send_queue
            WHERE id = $1 AND code_session_id = $2 AND status = 'queued' AND context_exclusion_snapshot IS NULL
            RETURNING id, client_msg_id`,
          [itemId, id]
        );
        if (deleted) {
          if (slot?.active_dispatch_client_msg_id === deleted.client_msg_id) {
            stop = await writeCodeDispatchStop(tx, id, true);
          } else {
            await tx.query(`UPDATE code_messages SET dispatch_close_reason = 'canceled', dispatch_reservation_id = NULL
              WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_close_reason IS NULL`, [id, deleted.client_msg_id]);
          }
          return { deletedId: itemId, deleted: true, status: 'deleted' };
        }
        const [current] = await tx.query<Pick<QueuedSendRow, 'status' | 'error' | 'last_error'>>(
          'SELECT status, error, last_error FROM code_send_queue WHERE id = $1 AND code_session_id = $2',
          [itemId, id]
        );
        return {
          deletedId: itemId,
          deleted: false,
          status: current?.status ?? 'not_found',
          error: current?.status === 'canceled' ? current.error ?? current.last_error ?? null : null,
        };
        });
        if (stop) workerHub.sendDispatchStop(stop);
        return { response, stop: stop as CodeStopResult | null };
      });
      if (result.stop) {
        await options.onSessionAborted?.(id, result.stop.abortedApprovalIds, result.stop.closedQuestionIds);
        options.onQueueCanceled?.(result.stop);
      }
      if (result.response.deleted) {
        // R2/S-B12：删除最后一条排队追问后重新判定子任务结算/父唤醒。
        await options.subagentOrchestrator?.onQueueChanged(id).catch(() => undefined);
      }
      return createSuccess(result.response);
    }
  );

  // 7. 向 Code 会话发送任务：离线硬拦截 409（绝不排队）、幂等防双击、允许中途切工作流、返回同目录并发计数
  app.post(
    '/api/v1/code/sessions/:id/messages',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = parseCodeTaskInput(request.body);

      const trimmed = body.content.trim();
      const attachments = body.attachments ?? [];
      if (trimmed.length === 0 && attachments.length === 0) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.EMPTY_CONTENT,
          message: 'Code message content cannot be blank',
          userMessage: '任务指令不能为空（可只发送附件）',
        });
      }

      const sessionRows = await dbContext.query<
        SessionJoinedRow & Record<string, unknown>
      >(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode, s.archived_at, s.stop_requested_at,
                s.recovery_status, s.worktree_status,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const archivedSession = sessionRows[0];
      if (archivedSession?.archived_at) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Code session ${id} is archived`,
          userMessage: '该会话已归档，请先在「已归档」中恢复后再发送',
        });
      }
      const session = sessionRows[0];
      if (!session) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      const effectiveSkill: WorkflowSkillId =
        body.workflowSkill ?? session.active_workflow_skill;

      const txResult = await withTargetSessionGates(dbContext, session.worker_node_id, id, () =>
        dbContext.withTransaction(async (tx) => {
        const target = await lockTargetInstallBeforeSessionSlot(tx, id);
        const locked = await lockCodeDispatchSlot(tx, id);
        if (!locked) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`, userMessage: '未找到该 Code 会话' });
        const [queued] = await tx.query<{ status: string; legacy_unbound: boolean; error: string | null; last_error: string | null }>(
          `SELECT status, legacy_unbound, error, last_error FROM code_send_queue
            WHERE code_session_id = $1 AND client_msg_id = $2 FOR UPDATE`, [id, body.clientMsgId]
        );
        if (queued) {
          if (queued.legacy_unbound) {
            // S13：0057 遗留输入已封口隔离；原键重提只查回原记录，绝不新建或重新派发。
            const [legacyRow] = await tx.query<CodeMessageRow & Record<string, unknown>>(
              'SELECT * FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2', [id, body.clientMsgId]
            );
            return { legacySealed: true as const, row: legacyRow ?? null, queueError: queued.error ?? queued.last_error ?? null };
          }
          return { queued: true as const, status: queued.status };
        }
        const existing = await readCodeDispatchInput(tx, id, body.clientMsgId);
        if (existing) {
          const [legacyFlag] = await tx.query<{ legacy_unbound: boolean }>(
            `SELECT legacy_unbound FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2`,
            [id, body.clientMsgId]
          );
          if (legacyFlag?.legacy_unbound) {
            // S13：遗留无归属直发预占：原键重提只查回原记录，零执行、零改写。
            const [legacyRow] = await tx.query<CodeMessageRow & Record<string, unknown>>(
              'SELECT * FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2', [id, body.clientMsgId]
            );
            return { legacySealed: true as const, row: legacyRow ?? null, queueError: null };
          }
        }
        if (existing?.dispatch_close_reason && (existing.dispatch_seq === null || existing.dispatch_transport_state === 'not_called')) {
          throw directDispatchBusy(id);
        }
        if (existing && (existing.dispatch_seq !== null || existing.dispatch_transport_state === null)) {
          const [row] = await tx.query<CodeMessageRow & Record<string, unknown>>(
            'SELECT * FROM code_messages WHERE code_session_id = $1 AND client_msg_id = $2', [id, body.clientMsgId]
          );
          return { deduplicated: true as const, row };
        }
        if (body.contextExclusion) await assertNoForeignProjectOccupancy(tx, workerHub, id);
        const binding = target.binding;
        const connection = captureRouteConnection(workerHub, locked.worker_node_id);
        let isRunReady: boolean;
        if (binding) {
          if (binding.nodeId !== locked.worker_node_id || binding.ownerId !== request.authUser?.id) {
            throw dispatchOwnershipError('目标电脑的配对状态已变化，请等待这台电脑重新确认上线');
          }
          if (!isDesktopConnectionForBinding(connection, binding)) {
            throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
              message: 'Target desktop worker is offline', userMessage: '这台电脑当前离线，请先在这台电脑上线' });
          }
          isRunReady = workerHub.isRunDispatchReadyForNode(locked.worker_node_id);
        } else {
          if (hasPerNodeRouting(workerHub)) {
            if (!targetControlConnection(workerHub, locked.worker_node_id)) {
              const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
              if (active && active !== locked.worker_node_id) {
                throw new AppError({
                  statusCode: 409,
                  code: ErrorCode.VALIDATION_ERROR,
                  message: `Active worker install does not own ${locked.worker_node_id}`,
                  userMessage: '该会话属于另一台安装，请在当前安装重新授权后再试',
                });
              }
              throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
                message: 'Primary development worker is offline', userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试' });
            }
            // 目标节点在线但登记/授权对账未完成时 run-ready=false，交由 checkDirectDispatch 报会话忙。
            isRunReady = workerHub.isRunDispatchReadyForNode(locked.worker_node_id);
          } else {
            if (workerHub.isOnline()) assertActiveInstallOwns(locked.worker_node_id, '会话');
            if (!workerHub.isOnline()) throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
              message: 'Primary development worker is offline', userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试' });
            isRunReady = options.isRunDispatchReady?.() ?? true;
          }
        }
        await checkDirectDispatch(tx, locked, isRunReady);
        const selectedSkill = body.workflowSkill ?? locked.active_workflow_skill as WorkflowSkillId;
        const snapshot = existing ? existing.context_exclusion_snapshot :
          await freezeContextExclusions(tx, locked, workerHub.getExpectedToken(), selectedSkill, body.contextExclusion);
        const parsedSnapshot = snapshot == null ? null : ContextExclusionSnapshotSchema.safeParse(snapshot);
        if (parsedSnapshot && !parsedSnapshot.success) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
        let initialDelivery: ContextDeliveryDto | null = null;
        let reservationSettingsKey: string | undefined;
        if (parsedSnapshot?.success && contextExclusionIds(parsedSnapshot.data).length) {
          const current = await loadContextScope(tx, id, workerHub.getExpectedToken());
          if (current.scopeKey !== parsedSnapshot.data.scopeKey) throw contextError('CONTEXT_SCOPE_CHANGED');
          if (!connection || connection.nodeId !== locked.worker_node_id || connection.contextProtocol !== 1 ||
              !connection.receiptStoreId) throw contextExclusionError('CONTEXT_EXCLUSION_UNSUPPORTED');
          reservationSettingsKey = current.settingsKey;
          initialDelivery = initialContextDelivery(body.clientMsgId, parsedSnapshot.data,
            { supported: true, scopeChanged: false });
        }
        const existingOwnership = readOwnershipFromInput(existing);
        let ownership: DispatchOwnership;
        if (existingOwnership.kind === 'owned') {
          const check = await validateOwnedDispatchTx(tx, {
            sessionId: id, ownership: existingOwnership.ownership, binding, connection,
            requireConnection: Boolean(binding),
          });
          if (!check.ok) {
            if (existing && ownedInputHandoffState(existing) === 'not_handed_off') {
              await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
            }
            return { ownershipCanceled: true as const };
          }
          ownership = existingOwnership.ownership;
        } else if (existingOwnership.kind === 'malformed' || (existing && binding)) {
          if (existing && ownedInputHandoffState(existing) === 'not_handed_off') {
            await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
          }
          return { ownershipCanceled: true as const };
        } else {
          const submitter = requireSubmitter(request.authUser);
          ownership = await captureNewInputOwnershipTx(tx, {
            sessionId: id, submitter, binding, connection, requireOnlineConnection: Boolean(binding),
          });
        }
        const [preparing] = await tx.query<{ id: string }>(
          `SELECT id FROM code_messages WHERE code_session_id = $1 AND dispatch_transport_state = 'reserved'
            AND dispatch_close_reason IS NULL LIMIT 1`, [id]
        );
        if (preparing) throw directDispatchBusy(id);
        const stopEpoch = codeStopEpoch(locked);
        const [row] = await tx.query<CodeMessageRow & Record<string, unknown> & { dispatch_reservation_id: string }>(
          `INSERT INTO code_messages (code_session_id, sender_type, workflow_skill, workflow_mode, content, attachments,
                    client_msg_id, dispatch_reservation_id, dispatch_stop_epoch, dispatch_transport_state, dispatch_changed_at,
                    context_exclusion_snapshot, context_delivery,
                    origin_data_epoch, origin_owner_id, origin_sid, origin_permission_generation, target_project_id,
                    target_node_id, target_channel, target_install_id, target_revision, target_desktop_sid,
                    target_login_generation)
           VALUES ($1, 'owner', $2, $3, $4, $5::jsonb, $6, gen_random_uuid(), $7, 'reserved', NOW(), $8::jsonb, $9::jsonb,
                   $10::uuid, $11::uuid, $12::uuid, $13::text, $14::uuid, $15::uuid, $16::text, $17::uuid, $18::integer, $19::uuid, $20::bigint)
           ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO UPDATE
              SET dispatch_reservation_id = EXCLUDED.dispatch_reservation_id, dispatch_stop_epoch = EXCLUDED.dispatch_stop_epoch,
                  dispatch_transport_state = 'reserved', dispatch_changed_at = NOW(),
                  context_delivery = COALESCE(code_messages.context_delivery, EXCLUDED.context_delivery),
                  origin_data_epoch = COALESCE(code_messages.origin_data_epoch, EXCLUDED.origin_data_epoch),
                  origin_owner_id = COALESCE(code_messages.origin_owner_id, EXCLUDED.origin_owner_id),
                  origin_sid = COALESCE(code_messages.origin_sid, EXCLUDED.origin_sid),
                  origin_permission_generation = COALESCE(code_messages.origin_permission_generation, EXCLUDED.origin_permission_generation),
                  target_project_id = COALESCE(code_messages.target_project_id, EXCLUDED.target_project_id),
                  target_node_id = COALESCE(code_messages.target_node_id, EXCLUDED.target_node_id),
                  target_channel = COALESCE(code_messages.target_channel, EXCLUDED.target_channel),
                  target_install_id = COALESCE(code_messages.target_install_id, EXCLUDED.target_install_id),
                  target_revision = COALESCE(code_messages.target_revision, EXCLUDED.target_revision),
                  target_desktop_sid = COALESCE(code_messages.target_desktop_sid, EXCLUDED.target_desktop_sid),
                  target_login_generation = COALESCE(code_messages.target_login_generation, EXCLUDED.target_login_generation)
            WHERE code_messages.dispatch_transport_state = 'unstarted' AND code_messages.dispatch_seq IS NULL
              AND code_messages.dispatch_close_reason IS NULL
           RETURNING *`,
          [id, selectedSkill, locked.workflow_mode ?? 'nbot', trimmed, JSON.stringify(attachments), body.clientMsgId, stopEpoch,
            snapshot == null ? null : JSON.stringify(snapshot),
            initialDelivery ? JSON.stringify(initialDelivery) : null, ...ownershipInsertValues(ownership)]
        );
        if (!row) throw directDispatchBusy(id);
        return { deduplicated: false as const, row, stopEpoch, reservationSettingsKey };
      }));

      if ('ownershipCanceled' in txResult) {
        throw dispatchOwnershipError('原提交身份或目标电脑登录已失效，旧请求已停止派发，请刷新后重新提交');
      }

      const countRunning = async () => {
        const [count] = await dbContext.query<{ cnt: string | number }>(
          `SELECT COUNT(*) AS cnt FROM code_sessions WHERE project_id = $1
             AND status IN ('running', 'waiting_approval', 'waiting_subagent') AND archived_at IS NULL`, [session.project_id]
        );
        return Number(count?.cnt ?? 1);
      };
      if ('legacySealed' in txResult) {
        // S13：原键重提只返回被封口的原记录，不新建输入、不重新派发。
        const concurrentWarningCount = await countRunning();
        if (txResult.row) {
          const legacyDelivery = readContextDelivery(txResult.row.context_delivery);
          return reply.status(200).send(createSuccess({
            message: toMessageDto(txResult.row),
            concurrentWarningCount,
            deduplicated: true,
            ...(legacyDelivery ? { contextDelivery: legacyDelivery } : {}),
          }));
        }
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.SESSION_BUSY,
          message: 'Legacy unbound input sealed',
          userMessage: txResult.queueError ?? '该旧消息已隔离，请核对后使用新消息重新提交',
        });
      }
      if ('queued' in txResult) {
        const concurrentWarningCount = await countRunning();
        const dispatchOutcome = txResult.status === 'queued'
          ? await options.dispatcher?.dispatchNext(id)
          : undefined;
        const [current] = await dbContext.query<CodeMessageRow & Record<string, unknown> & { queue_status: string; queue_delivery: unknown }>(
          `SELECT q.status AS queue_status, m.id, m.code_session_id, m.sender_type,
                  m.workflow_skill, m.workflow_mode, m.content, m.events_json,
                  m.attachments, m.client_msg_id, m.created_at, m.context_delivery, q.context_delivery AS queue_delivery
             FROM code_send_queue q
             LEFT JOIN code_messages m ON m.code_session_id = q.code_session_id
                                      AND m.client_msg_id = q.client_msg_id
            WHERE q.code_session_id = $1 AND q.client_msg_id = $2`,
          [id, body.clientMsgId]
        );
        if (current?.queue_status === 'queued' || current?.queue_status === 'sending') {
          const contextDelivery = readContextDelivery(current.queue_delivery);
          return reply.status(202).send(createSuccess<CodeSendMessageQueuedDto>({
            queued: true,
            clientMsgId: body.clientMsgId,
            queueStatus: current.queue_status,
            concurrentWarningCount,
            ...(current.id ? { message: toMessageDto(current) } : {}),
            ...(contextDelivery ? { contextDelivery } : {}),
          }));
        }
        if (current?.queue_status !== 'sent' || !current.id) {
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.SESSION_BUSY,
            message: `Session ${id} queue item is ${current?.queue_status ?? 'missing'} after dispatch ${dispatchOutcome ?? 'check'}`,
            userMessage: '该排队消息已取消或移除，请刷新队列后重试',
          });
        }
        return reply.status(200).send(createSuccess({
          message: toMessageDto(current),
          deduplicated: true,
          concurrentWarningCount,
        }));
      }

      if (txResult.deduplicated) {
        const dedupDelivery = readContextDelivery(txResult.row.context_delivery);
        return reply.status(200).send(createSuccess({
          message: toMessageDto(txResult.row), concurrentWarningCount: await countRunning(), deduplicated: true,
          ...(dedupDelivery ? { contextDelivery: dedupDelivery } : {}),
        }));
      }

      const { row, stopEpoch, reservationSettingsKey } = txResult;
      try {
        const prepared = await loadCodeTurnSession(dbContext, id);
        if (!prepared) throw directDispatchBusy(id);
        const handoffSummary = await loadHandoffSummary(dbContext, id);
        const workflowSkill = row.workflow_skill ?? effectiveSkill;
        const contextExclusion = ContextExclusionSnapshotSchema.safeParse(row.context_exclusion_snapshot);
        const payload = await buildCodeRunTurnPayload(dbContext, prepared, {
          content: row.content, workflowSkill, attachments: row.attachments ?? [], handoffSummary,
          clientMsgId: body.clientMsgId, mcpServers: buildCodeMcpServers(options.mcp, id, body.clientMsgId),
          contextExclusion: contextExclusion.success ? contextExclusion.data : null,
        });
        JSON.stringify(payload);
        await withTargetSessionGates(dbContext, session.worker_node_id, id, async () => {
          const connection = captureRouteConnection(workerHub, session.worker_node_id);
          if (!connection) throw directDispatchBusy(id);
          const published = await dbContext.withTransaction(async (tx) => {
            const target = await lockTargetInstallBeforeSessionSlot(tx, id);
            const locked = await lockCodeDispatchSlot(tx, id);
            if (!locked || codeStopEpoch(locked) !== stopEpoch || connection.nodeId !== locked.worker_node_id ||
                locked.worker_node_id !== session.worker_node_id) {
              throw directDispatchBusy(id);
            }
            let isRunReady = hasPerNodeRouting(workerHub)
              ? workerHub.isRunDispatchReadyForNode(locked.worker_node_id)
              : (options.isRunDispatchReady?.() ?? true);
            if (target.binding) {
              if (!isDesktopConnectionForBinding(connection, target.binding)) throw directDispatchBusy(id);
              isRunReady = workerHub.isRunDispatchReadyForNode(locked.worker_node_id);
            }
            await checkDirectDispatch(tx, locked, isRunReady);
            const input = await readCodeDispatchInput(tx, id, body.clientMsgId);
            if (input?.dispatch_reservation_id !== row.dispatch_reservation_id || input.dispatch_transport_state !== 'reserved') {
              throw directDispatchBusy(id);
            }
            if ((input.context_exclusion_snapshot == null) !== (row.context_exclusion_snapshot == null)) {
              throw directDispatchBusy(id);
            }
            const inputOwnership = readOwnershipFromInput(input);
            if (inputOwnership.kind === 'owned') {
              const check = await validateOwnedDispatchTx(tx, {
                sessionId: id, ownership: inputOwnership.ownership, binding: target.binding, connection,
                requireConnection: Boolean(target.binding),
              });
              if (!check.ok) {
                if (ownedInputHandoffState(input) === 'not_handed_off') {
                  await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
                }
                return { ownershipCanceled: true as const };
              }
            } else if (inputOwnership.kind === 'malformed') {
              throw directDispatchBusy(id);
            } else if (target.binding) {
              if (ownedInputHandoffState(input) === 'not_handed_off') {
                await cancelUnsentDirectInputTx(tx, { sessionId: id, clientMsgId: body.clientMsgId });
              }
              return { ownershipCanceled: true as const };
            }
            const current = await loadCodeTurnSession(tx, id);
            if (!current || !sameCodeTurnSettings(prepared, current) ||
                payload.cwd !== await resolveSessionWorkdir(tx, id) ||
                payload.permissionMode !== await resolveEffectivePermission(tx, id)) throw directDispatchBusy(id);
            // 最终发布事务内以权威输入与最新范围终检；失配时释放预占，绝不把排除任务发给旧连接或新目录。
            await assertFrozenContextDispatch(tx, locked, input.context_exclusion_snapshot, connection, {
              payload, secret: () => workerHub.getExpectedToken(), stopEpoch, settingsKey: reservationSettingsKey,
            });
            const seq = await publishCodeDispatch(tx, id, body.clientMsgId, stopEpoch, connection.receiptStoreId);
            await tx.query('UPDATE code_sessions SET active_workflow_skill = $2 WHERE id = $1', [id, workflowSkill]);
            return { seq, frame: codeRunFrame(payload, connection, seq, stopEpoch), replaced: locked };
          });
          if ('ownershipCanceled' in published) {
            throw dispatchOwnershipError('原提交身份或目标电脑登录已失效，旧请求已停止派发，请刷新后重新提交');
          }
          workerHub.clearCodeSessionBuffers(id);
          const sent = sendToCapturedWorker(workerHub, connection, { type: 'code.run_turn', payload: published.frame });
          if (!sent) {
            const attention = await dbContext.withTransaction(async (tx) => {
              await lockTargetInstallBeforeSessionSlot(tx, id);
              await lockCodeDispatchSlot(tx, id);
              return markCodeDispatchNotCalled(tx, id, body.clientMsgId, published.seq, stopEpoch, false, published.replaced);
            });
            workerHub.publishCodeAttention(attention);
            throw directDispatchBusy(id);
          }
          await recordCodeDispatchInvoked(dbContext, id, body.clientMsgId, published.seq, stopEpoch).catch((error: unknown) => {
            request.log.warn({ sessionId: id, err: error }, '直发已调用传输，等待回执确认');
          });
        });
      } catch (error) {
        // 提交结果未知时，只有仍持有原预占的输入可回退。
        await withTargetSessionGates(dbContext, session.worker_node_id, id, () =>
          dbContext.withTransaction(async (tx) => {
          await lockTargetInstallBeforeSessionSlot(tx, id);
          await lockCodeDispatchSlot(tx, id);
          await tx.query(
            `UPDATE code_messages SET dispatch_transport_state = 'unstarted', dispatch_reservation_id = NULL,
                    dispatch_changed_at = NOW()
              WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_reservation_id = $3
                AND dispatch_seq IS NULL AND dispatch_transport_state = 'reserved'`, [id, body.clientMsgId, row.dispatch_reservation_id]
          );
        })).catch((cleanupError: unknown) => request.log.warn({ sessionId: id, err: cleanupError }, '清理直发预占失败'));
        throw error;
      }

      const sentDelivery = readContextDelivery(row.context_delivery);
      return reply.status(201).send(createSuccess({
        message: toMessageDto(row), workflowSkill: row.workflow_skill ?? effectiveSkill,
        concurrentWarningCount: await countRunning(),
        ...(sentDelivery ? { contextDelivery: sentDelivery } : {}),
      }));
    }
  );

  // 8. 主动中止运行中的 Code 会话（仅主人）：同步中止该会话全部待处理审批与本地挂起 Promise
  app.post(
    '/api/v1/code/sessions/:id/abort',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = (request.body ?? {}) as { force?: boolean };
      const force = body.force === true;

      // S7：停止版本落库后只向停止结果所属原节点发送停止帧；目标离线则保留待确认由重连对账。
      const stopped = await withCodeSessionDispatch(dbContext, id, async () => {
        const stop = await dbContext.withTransaction((tx) => writeCodeStopWithCascade(tx, id, force));
        if (stop) workerHub.sendDispatchStop(stop);
        return stop;
      });
      if (!stopped) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      // 联动将全部待审批单置为 aborted 并广播给主人，彻底杜绝已中止任务仍被批准改盘
      await options.onSessionAborted?.(id, stopped.abortedApprovalIds, stopped.closedQuestionIds);
      options.onQueueCanceled?.(stopped);
      // B2-1：停父级联停子；停子会话时取消对应子任务
      await options.subagentOrchestrator?.finishStoppedRuns(stopped.canceledRunIds);

      const stopRequestedAt = stopped.stopRequestedAt;
      return createSuccess({
        aborted: true,
        stopping: !force && Boolean(stopped.workerNodeId) && isTargetNodeOnline(workerHub, stopped.workerNodeId),
        stopRequestedAt: stopRequestedAt ? toIso(stopRequestedAt) : null,
        sessionId: id,
      });
    }
  );

  // 8.5 S8：账号级模型偏好（隐藏/收藏/排序）读写；无记录返回 revision=0
  app.get(
    '/api/v1/code/model-preferences',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const ownerId = request.authUser!.id;
      const rows = await dbContext.query<ModelPreferenceRow>(
        `SELECT agent_id, hidden_models, favorite_models, model_order, revision, updated_at
         FROM code_model_preferences
         WHERE user_id = $1`,
        [ownerId]
      );
      const byAgent = new Map(rows.map((row) => [row.agent_id, row]));
      const items: CodeModelPreferencesListDto['items'] = CODE_AGENT_IDS.map(
        (agentId) => toModelPreferences(agentId, byAgent.get(agentId))
      );
      return createSuccess({ items });
    }
  );

  // 8.6 S8：保存单个助手偏好；expectedRevision 不一致返回 409
  app.put(
    '/api/v1/code/agents/:agentId/model-preferences',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { agentId } = request.params as { agentId: string };
      if (!CODE_AGENT_IDS.includes(agentId as CodeAgentId)) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Unknown code agent ${agentId}`,
          userMessage: '未知的外部代码助手标识',
        });
      }
      const body = CodeModelPreferencesUpdateReqSchema.parse(request.body);
      const ownerId = request.authUser!.id;
      const values = [
        ownerId,
        agentId,
        JSON.stringify(body.hiddenModels),
        JSON.stringify(body.favoriteModels),
        JSON.stringify(body.modelOrder),
      ];
      const returning =
        'RETURNING agent_id, hidden_models, favorite_models, model_order, revision, updated_at';

      // 首次创建与已有记录更新分别使用条件写入，保证并发请求不能同时通过同一版本检查。
      let updated: ModelPreferenceRow[];
      if (
        body.expectedRevision !== undefined &&
        body.expectedRevision >= Number.MAX_SAFE_INTEGER
      ) {
        // revision 已升 BIGINT（O7）；仍以 JS 安全整数为界，超过后按冲突处理，避免精度丢失。
        updated = [];
      } else if (body.expectedRevision === 0) {
        updated = await dbContext.query<ModelPreferenceRow>(
          `INSERT INTO code_model_preferences
             (user_id, agent_id, hidden_models, favorite_models, model_order, revision)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, 1)
           ON CONFLICT (user_id, agent_id) DO NOTHING
           ${returning}`,
          values
        );
      } else if (body.expectedRevision !== undefined) {
        updated = await dbContext.query<ModelPreferenceRow>(
          `UPDATE code_model_preferences
           SET hidden_models = $3::jsonb,
               favorite_models = $4::jsonb,
               model_order = $5::jsonb,
               revision = revision + 1,
               updated_at = NOW()
           WHERE user_id = $1 AND agent_id = $2 AND revision = $6
           ${returning}`,
          [...values, body.expectedRevision]
        );
      } else {
        // 兼容未携带版本号的旧客户端，继续按原行为保存。
        updated = await dbContext.query<ModelPreferenceRow>(
          `INSERT INTO code_model_preferences
             (user_id, agent_id, hidden_models, favorite_models, model_order, revision)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, 1)
           ON CONFLICT (user_id, agent_id) DO UPDATE SET
             hidden_models = EXCLUDED.hidden_models,
             favorite_models = EXCLUDED.favorite_models,
             model_order = EXCLUDED.model_order,
             revision = code_model_preferences.revision + 1,
             updated_at = NOW()
           WHERE code_model_preferences.revision < 9007199254740991
           ${returning}`,
          values
        );
      }
      if (updated.length === 0) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.CONFLICT,
          message: `Model preferences revision conflict: expected ${body.expectedRevision}`,
          userMessage: '另一台设备刚改过模型偏好，请刷新后重试',
        });
      }
      return createSuccess(
        toModelPreferences(agentId as CodeAgentId, updated[0])
      );
    }
  );

  // 8.7 S8：手动检查 Claude 清单更新（仅主人；失败保留内置快照）
  app.post(
    '/api/v1/code/agents/claude/manifest/refresh',
    { preHandler: [guards.requireOwner] },
    async () => {
      const result = await workerHub.refreshClaudeManifest();
      return createSuccess(result);
    }
  );

  // 9. S1：查询单个 Agent 的原生能力目录（读 Worker 缓存；refresh=true 时向在线 Worker 主动探测）
  app.get(
    '/api/v1/code/agents/:agentId/capabilities',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { agentId } = request.params as { agentId: string };
      if (!CODE_AGENT_IDS.includes(agentId as CodeAgentId)) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Unknown code agent ${agentId}`,
          userMessage: '未知的外部代码助手标识',
        });
      }
      const query = request.query as { refresh?: string; cwd?: string };
      const wantRefresh = query.refresh === 'true';
      const cwd =
        typeof query.cwd === 'string' && query.cwd.trim()
          ? query.cwd.trim().slice(0, 1024)
          : undefined;
      const preferences = await loadModelPreferences(
        dbContext,
        request.authUser!.id,
        agentId as CodeAgentId
      );
      const cached = workerHub.findCapabilities(agentId as CodeAgentId);
      let refreshFailed = false;
      // 没有缓存时也必须探测一次；有缓存时只有显式 refresh 才主动刷新
      const shouldProbe = workerHub.isOnline() && (wantRefresh || !cached);

      if (shouldProbe) {
        try {
          const fresh = await workerHub.probeCapabilities(
            agentId as CodeAgentId,
            cwd
          );
          // 只有真实模型列表才算成功；失败 DTO（models=[] / source=default）不得覆盖上次成功缓存
          if (fresh && fresh.agentId === agentId && fresh.models.length > 0) {
            const dto: CodeAgentCapabilitiesDto = {
              ...fresh,
              catalog: {
                source: fresh.catalog?.source ?? 'default',
                fetchedAt: fresh.catalog?.fetchedAt ?? fresh.fetchedAt,
                stale: false,
                ...(fresh.catalog?.note ? { note: fresh.catalog.note } : {}),
                ...(fresh.catalog?.manifestVersion
                  ? { manifestVersion: fresh.catalog.manifestVersion }
                  : {}),
              },
            };
            // 缓存成功探测结果，下一次建会话/切模型可直接按新目录校验
            workerHub.cacheCapabilities(agentId as CodeAgentId, dto);
            return createSuccess(applyModelPreferences(dto, preferences));
          }
          refreshFailed = true;
        } catch {
          refreshFailed = true;
        }
      }

      if (cached) {
        const fetchedAt = cached.catalog?.fetchedAt ?? cached.fetchedAt;
        const ageMs = Math.max(0, Date.now() - new Date(fetchedAt).getTime());
        const cachedDto: CodeAgentCapabilitiesDto = {
          ...cached,
          catalog: {
            source: cached.catalog?.source ?? 'default',
            fetchedAt,
            stale: refreshFailed || ageMs > 60_000,
            ...(cached.catalog?.note ? { note: cached.catalog.note } : {}),
            ...(cached.catalog?.manifestVersion
              ? { manifestVersion: cached.catalog.manifestVersion }
              : {}),
            ...(refreshFailed && !cached.catalog?.note
              ? { note: '刷新失败，显示上次成功目录' }
              : {}),
          },
        };
        return createSuccess(applyModelPreferences(cachedDto, preferences));
      }

      const nodeRows = await dbContext.query<WorkerNodeRow & Record<string, unknown>>(
        `SELECT id, node_key, hostname, platform, online, agents_status, last_seen_at
         FROM worker_nodes ORDER BY updated_at DESC LIMIT 1`
      );
      const agents = resolveAgentsStatus(nodeRows[0]?.agents_status);
      const status = agents[agentId as CodeAgentId];
      const reason = refreshFailed
        ? '刷新失败，且暂无上次成功目录；请检查助手登录或稍后重试'
        : workerHub.isOnline()
          ? '该助手暂未上报原生能力目录，当前显示默认或上次探测结果'
          : '目标电脑离线，显示上次已知或默认能力';
      const fetchedAt = new Date().toISOString();
      const dto: CodeAgentCapabilitiesDto = {
        agentId: agentId as CodeAgentId,
        runtimeKind: 'acp',
        implementation: 'legacy-acp',
        providerLabel: status.name,
        models: status.models ?? [],
        modes: [],
        efforts: status.reasoningEfforts ?? [],
        actions: [],
        supportsQuestions: false,
        supportsFork: false,
        supportsResume: false,
        reason,
        fetchedAt,
        source: 'default',
        catalog: {
          source: 'default',
          fetchedAt,
          stale: true,
          note: reason,
        },
      };
      return createSuccess(applyModelPreferences(dto, preferences));
    }
  );

  // 10. S1：按持久游标补拉会话事件（断线/刷新后不丢历史，同一 eventId 只出现一次）
  app.get(
    '/api/v1/code/sessions/:id/events',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const query = CodeEventsQuerySchema.parse(request.query ?? {});

      const sessionRows = await dbContext.query<{ id: string; worker_node_id: string }>(
        `SELECT s.id, p.worker_node_id FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id WHERE s.id = $1`,
        [id]
      );
      if (sessionRows.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }

      const toEventDto = (row: CodeSessionEventRow): CodeStreamEventDto => {
        const payload = row.payload ?? {};
        return {
          sessionId: id,
          seq: Number(row.seq),
          eventId: row.event_id,
          kind: row.kind as CodeStreamEventDto['kind'],
          content:
            typeof payload.content === 'string' ? payload.content : undefined,
          title:
            typeof payload.title === 'string' ? payload.title : undefined,
          targetPath:
            typeof payload.targetPath === 'string'
              ? payload.targetPath
              : undefined,
          diffText:
            typeof payload.diffText === 'string' ? payload.diffText : undefined,
          commandText:
            typeof payload.commandText === 'string'
              ? payload.commandText
              : undefined,
          payload,
          runId: row.run_id,
          providerItemId: row.provider_item_id,
          itemId:
            typeof payload.itemId === 'string' ? payload.itemId : null,
          itemType:
            typeof payload.itemType === 'string'
              ? (payload.itemType as CodeStreamEventDto['itemType'])
              : undefined,
          offset:
            typeof payload.offset === 'number' ? payload.offset : undefined,
          parentId: row.parent_id,
          timestamp: toIso(row.created_at),
        };
      };

      // 单事件按需读取：长输出不在消息摘要里重复传输，点开时再取
      if (query.eventId) {
        const single = await dbContext.query<CodeSessionEventRow>(
          `SELECT seq, event_id, kind, payload, run_id, provider_item_id, parent_id, created_at
           FROM code_session_events
           WHERE code_session_id = $1 AND event_id = $2
             AND (kind NOT IN ('done', 'error') OR payload->>'terminalApplied' IS DISTINCT FROM 'false')
           LIMIT 1`,
          [id, query.eventId]
        );
        if (single.length === 0) {
          throw new AppError({
            statusCode: 404,
            code: ErrorCode.NOT_FOUND,
            message: `Code event ${query.eventId} not found`,
            userMessage: '未找到该事件，可能已被清理',
          });
        }
        const item = toEventDto(single[0]);
        // M1 S22/S23：若该事件有完整 artifact，按 eventId 从 Worker 读取后替换预览；
        // 现有「展开完整输出」入口因此无需新增交互。
        const artifactRows = await dbContext.query<{
          relative_path: string;
          encoding: string;
          is_binary: boolean;
        }>(
          `SELECT relative_path, encoding, is_binary
             FROM code_event_artifacts
            WHERE code_session_id = $1 AND event_id = $2
            LIMIT 1`,
          [id, query.eventId]
        );
        const artifactNodeId = sessionRows[0]!.worker_node_id;
        const artifactReady = hasPerNodeRouting(workerHub)
          ? Boolean(targetControlConnection(workerHub, artifactNodeId))
          : workerHub.isOnline();
        if (artifactRows[0] && artifactReady) {
          const full = await callRouteRpc<{
            content: string;
            encoding: string;
            isBinary: boolean;
          }>(artifactNodeId, 'code.artifact.read', {
            sessionId: id,
            eventId: query.eventId,
          }).catch(() => null);
          if (full?.content) {
            if (item.kind === 'diff') {
              item.diffText = full.content;
            } else {
              item.content = full.content;
            }
            item.payload = {
              ...(item.payload ?? {}),
              artifact: true,
              truncated: false,
              contentKind: full.isBinary ? 'binary' : 'text',
            };
          }
        }
        return createSuccess({
          items: [item],
          lastSeq: item.seq,
          hasMore: false,
        } satisfies CodeStreamReplayDto);
      }

      const conditions = [
        'code_session_id = $1',
        'seq > $2',
        "(kind NOT IN ('done', 'error') OR payload->>'terminalApplied' IS DISTINCT FROM 'false')",
      ];
      const params: unknown[] = [id, query.afterSeq];
      if (query.kind) {
        params.push(query.kind);
        conditions.push(`kind = $${params.length}`);
      }
      if (query.runId) {
        params.push(query.runId);
        conditions.push(`run_id = $${params.length}`);
      }
      if (query.providerItemId) {
        params.push(query.providerItemId);
        conditions.push(`provider_item_id = $${params.length}`);
      }
      params.push(query.limit + 1);
      const rows = await dbContext.query<CodeSessionEventRow>(
        `SELECT seq, event_id, kind, payload, run_id, provider_item_id, parent_id, created_at
         FROM code_session_events
         WHERE ${conditions.join(' AND ')}
         ORDER BY seq ASC
         LIMIT $${params.length}`,
        params
      );
      const hasMore = rows.length > query.limit;
      const visible = hasMore ? rows.slice(0, query.limit) : rows;
      const items: CodeStreamEventDto[] = visible.map(toEventDto);
      const dto: CodeStreamReplayDto = {
        items,
        lastSeq: items.length > 0 ? items[items.length - 1].seq : query.afterSeq,
        hasMore,
      };
      return createSuccess(dto);
    }
  );

  // 9.1 S11：附件临时中转（Hub 不长期保存，转存到目标电脑 NBot 数据目录）
  app.post(
    '/api/v1/code/sessions/:id/attachments',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const sessionRows = await dbContext.query<{ id: string; worker_node_id: string }>(
        `SELECT s.id, p.worker_node_id FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id WHERE s.id = $1`,
        [id]
      );
      if (sessionRows.length === 0) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      const attachmentNodeId = sessionRows[0]!.worker_node_id;
      if (hasPerNodeRouting(workerHub)) {
        if (!targetControlConnection(workerHub, attachmentNodeId)) {
          const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
          if (active && active !== attachmentNodeId) throw foreignInstallError('会话');
          throw new AppError({
            statusCode: 409,
            code: ErrorCode.WORKER_OFFLINE,
            message: 'Cannot upload attachment while worker is offline',
            userMessage: '目标电脑离线，请先开机连接后再发送附件',
          });
        }
      } else if (!workerHub.isOnline()) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Cannot upload attachment while worker is offline',
          userMessage: '这台电脑当前离线，请先打开并登录 NBot 后再发送附件',
        });
      }

      const file = await request.file();
      if (!file) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Attachment file is required',
          userMessage: '请选择要发送的附件',
        });
      }
      const allowedMime = new Set([
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/gif',
        'text/plain',
        'text/markdown',
        'application/json',
        'application/pdf',
        'application/zip',
      ]);
      const mime = String(file.mimetype ?? '').toLowerCase();
      if (!allowedMime.has(mime)) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: `Unsupported attachment mime ${mime}`,
          userMessage: '该文件类型暂不支持，请上传图片、文本、JSON、PDF 或 ZIP',
        });
      }
      const buffer = await file.toBuffer();
      const maxSize = 10 * 1024 * 1024;
      if (buffer.length > maxSize) {
        throw new AppError({
          statusCode: 400,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Attachment exceeds 10MB limit',
          userMessage: '附件超过 10MB 上限，请压缩后再发送',
        });
      }

      const saved = await callRouteRpc<CodeAttachmentMetaDto>(
        attachmentNodeId,
        'code.attachments.save',
        {
          sessionId: id,
          name: String(file.filename ?? 'attachment').slice(0, 255),
          mime,
          size: buffer.length,
          dataBase64: buffer.toString('base64'),
        }
      );
      return reply.status(201).send(createSuccess(saved));
    }
  );

  // 9.2 S5：分叉原生会话（OpenCode）；父会话历史不受影响
  app.post(
    '/api/v1/code/sessions/:id/fork',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      if (!hasPerNodeRouting(workerHub) && !workerHub.isOnline()) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Cannot fork session while worker is offline',
          userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试',
        });
      }
      const rows = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
        `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                s.runtime_kind, s.runtime_impl, s.provider_meta,
                s.requested_permission_mode, s.effective_permission_mode,
                s.archived_at, s.parent_session_id, s.root_session_id,
                s.relationship_to_parent, s.depth,
                s.worktree_status, s.worktree_path, s.worktree_branch,
                s.worktree_base_branch, s.worktree_error,
                s.recovery_status, s.recovery_error, s.recovery_checked_at,
                s.created_at, s.updated_at
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE s.id = $1`,
        [id]
      );
      const session = rows[0];
      if (!session) {
        throw new AppError({
          statusCode: 404,
          code: ErrorCode.NOT_FOUND,
          message: `Code session ${id} not found`,
          userMessage: '未找到该 Code 会话',
        });
      }
      if (
        session.status === 'running' ||
        session.status === 'waiting_approval' ||
        session.status === 'waiting_subagent'
      ) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Cannot fork a running session',
          userMessage: '当前任务运行中，请等待完成或中止后再分叉',
        });
      }
      if (!session.external_session_ref) {
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Session has no native reference to fork',
          userMessage: '该会话尚未建立原生上下文，无法分叉',
        });
      }
      const forkNodeId = session.worker_node_id;
      if (hasPerNodeRouting(workerHub) && !targetControlConnection(workerHub, forkNodeId)) {
        const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
        if (active && active !== forkNodeId) throw foreignInstallError('会话');
        throw new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Cannot fork session while worker is offline',
          userMessage: '目标电脑离线，请先开机连接',
        });
      }
      const forkParams = {
        sessionId: session.id,
        agentId: session.agent_id,
        runtimeKind: session.runtime_kind,
        sessionRef: session.external_session_ref,
        cwd: session.project_abs_path,
        permissionMode: session.permission_mode,
        model: session.model_id,
        reasoningEffort: session.reasoning_effort,
        modelOptions: recordToModelOptions(session.model_options),
      };
      const forked = hasPerNodeRouting(workerHub)
        ? await workerHub.callWorkerRpcForNode<{ externalRef: string }>(forkNodeId, 'code.fork_session', forkParams)
        : await workerHub.callWorkerRpc<{ externalRef: string }>('code.fork_session', forkParams);
      if (!forked?.externalRef) {
        throw new AppError({
          statusCode: 502,
          code: ErrorCode.INTERNAL_ERROR,
          message: 'Worker returned no forked session reference',
          userMessage: '分叉失败：助手未返回新的原生会话标识',
        });
      }
      return withCodeSessionDispatch(dbContext, `project:${session.project_id}`, async () => {
        const [project] = await dbContext.query('SELECT id FROM authorized_projects WHERE id = $1', [session.project_id]);
        if (!project) throw new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
          message: 'Project authorization removed before session creation', userMessage: '所选项目目录未在授权清单中' });
        const inserted = await dbContext.query<{ id: string }>(
          `INSERT INTO code_sessions
             (project_id, agent_id, title, active_workflow_skill, permission_mode,
              model_id, reasoning_effort, model_options, status, runtime_kind, runtime_impl,
              external_session_ref, requested_permission_mode, effective_permission_mode)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'idle', $9, $10, $11, $5, $5)
           RETURNING id`,
          [
            session.project_id,
            session.agent_id,
            `${session.title} · 分叉`,
            session.active_workflow_skill,
            session.permission_mode,
            session.model_id,
            session.reasoning_effort,
            JSON.stringify(session.model_options ?? {}),
            session.runtime_kind,
            session.runtime_impl,
            forked.externalRef.slice(0, 128),
          ]
        );
        const loaded = await dbContext.query<SessionJoinedRow & Record<string, unknown>>(
          `SELECT s.id, s.project_id, p.worker_node_id, p.name AS project_name, COALESCE(NULLIF(s.worktree_path, ''), p.abs_path) AS project_abs_path,
                  s.agent_id, s.title, s.active_workflow_skill, s.workflow_mode, s.web_search_mode, s.capability_snapshot, s.status, s.external_session_ref,
                  s.permission_mode, s.model_id, s.reasoning_effort, s.model_options, s.agent_switched_at,
                  s.runtime_kind, s.runtime_impl, s.provider_meta,
                  s.requested_permission_mode, s.effective_permission_mode,
                  s.archived_at, s.parent_session_id, s.root_session_id,
                  s.relationship_to_parent, s.depth,
                  s.worktree_status, s.worktree_path, s.worktree_branch,
                  s.worktree_base_branch, s.worktree_error,
                  s.recovery_status, s.recovery_error, s.recovery_checked_at,
                  s.created_at, s.updated_at
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
           WHERE s.id = $1`,
          [inserted[0].id]
        );
        return reply.status(201).send(createSuccess(toSessionDto(loaded[0])));
      });
    }
  );

  // 10.0 全局待回答提问：供跨模式铃铛在刷新后仍能统计所有会话
  app.get(
    '/api/v1/code/questions',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const query = request.query as { status?: string };
      const status =
        query.status === 'answered' ||
        query.status === 'closed' ||
        query.status === 'pending'
          ? query.status
          : 'pending';
      const rows = await dbContext.query<CodeQuestionRow>(
        `SELECT q.id, q.code_session_id, q.req_id, q.title, q.questions_json,
                q.response_mode, q.status, q.answers_json, q.closed_reason,
                q.created_at, q.answered_at,
                ${sourceCardClassSql('s', 'q')} AS card_class,
                ${sourceInactiveReasonSql('s', 'q')} AS inactive_reason
         FROM code_questions q
         JOIN code_sessions s ON s.id = q.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE ${status === 'pending' ? sourceActivitySql('s', 'q') : `q.status = $1 AND s.archived_at IS NULL`}
         ORDER BY q.created_at ASC
         LIMIT 200`,
        status === 'pending' ? [] : [status]
      );
      return createSuccess({ items: rows.map(toQuestionDto) });
    }
  );

  // 10.1 S3：按会话列出提问（刷新页面后仍能看到未决提问；默认只看 pending）
  app.get(
    '/api/v1/code/sessions/:id/questions',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const query = request.query as { status?: string; sourceId?: string };
      const status =
        query.status === 'answered' ||
        query.status === 'closed' ||
        query.status === 'pending'
          ? query.status
          : null;
      const sourceId = query.sourceId !== undefined ? UuidSchema.parse(query.sourceId).toLowerCase() : undefined;
      const conditions = ['q.code_session_id = $1'];
      const params: unknown[] = [id];
      const activeCondition = sourceActivitySql('s', 'q');
      if (sourceId) {
        params.push(sourceId);
        conditions.push(`q.id = $${params.length}`);
        if (status === 'pending') {
          // 精确活动直达只匹配活动卡；旧 pending 不得作为可操作项返回。
          conditions.push(activeCondition);
        } else if (status) {
          params.push(status);
          conditions.push(`q.status = $${params.length}`);
        } else {
          conditions.push(`(q.status <> 'pending' OR ${activeCondition})`);
        }
      } else if (status === 'pending') {
        conditions.push(activeCondition);
      } else if (status) {
        params.push(status);
        conditions.push(`q.status = $${params.length}`);
      }
      const rows = await dbContext.query<CodeQuestionRow>(
        `SELECT q.id, q.code_session_id, q.req_id, q.title, q.questions_json,
                q.response_mode, q.status, q.answers_json, q.closed_reason,
                q.created_at, q.answered_at,
                ${sourceCardClassSql('s', 'q')} AS card_class,
                ${sourceInactiveReasonSql('s', 'q')} AS inactive_reason
         FROM code_questions q
         JOIN code_sessions s ON s.id = q.code_session_id
         JOIN authorized_projects p ON p.id = s.project_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY CASE WHEN ${activeCondition} THEN 0 WHEN q.status <> 'pending' THEN 1 ELSE 2 END,
                  q.created_at DESC
         LIMIT 50`,
        params
      );
      return createSuccess({ items: rows.map(toQuestionDto) });
    }
  );

  // 11. S3：回答原生结构化提问（保留原生 reqId；重复提交与断线失效显式返回）
  app.post(
    '/api/v1/code/questions/:id/answer',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      UuidSchema.parse(id);
      const body = CodeQuestionAnswerReqSchema.parse(request.body);

      const [target] = await dbContext.query<{ code_session_id: string }>(
        'SELECT code_session_id FROM code_questions WHERE id = $1', [id]
      );
      const missing = () => new AppError({ statusCode: 404, code: ErrorCode.NOT_FOUND,
        message: `Question ${id} not found`, userMessage: '未找到该提问' });
      if (!target) throw missing();
      const sessionId = target.code_session_id;
      const inQuestionSession = async <T>(work: (tx: DbTx, slot: CodeDispatchSlot) => Promise<T[]>, reason: 'source_resolved' | 'source_invalid') => {
        const { data, attention } = await withCodeSessionDispatch(dbContext, sessionId, () => dbContext.withTransaction(async (tx) => {
          // 先锁原节点设备绑定（若有）再锁会话行，保持安装→会话锁序。
          await lockTargetInstallBeforeSessionSlot(tx, sessionId);
          const slot = await lockCodeDispatchSlot(tx, sessionId);
          if (!slot) throw missing();
          const data = await work(tx, slot);
          let attention: Awaited<ReturnType<typeof settlePendingAttention>>;
          if (data.length) {
            // 仅回答成功或真实关闭确改行时，同事务先整理会话等待态再结清原单；传输中断/换连接保持待处理。
            await reconcileStaleWaitingStateTx(tx, slot);
            attention = await settlePendingAttention(tx, sessionId, { questionIds: [id] }, reason);
          }
          return { data, attention };
        }));
        workerHub.publishCodeAttention(attention);
        return data;
      };
      const started = await withCodeSessionDispatch(dbContext, sessionId, async () => {
        const question = await dbContext.withTransaction(async (tx) => {
          await lockTargetInstallBeforeSessionSlot(tx, sessionId);
          const slot = await lockCodeDispatchSlot(tx, sessionId);
          if (!slot) throw missing();
          // 会话锁内用统一活动谓词复核来源；旧 pending 不可回答、不可被关闭伪装成已处理。
          const [row] = await tx.query<CodeQuestionRow>(
            `SELECT q.*, (${sourceActivitySql('s', 'q')}) AS source_active,
                    ${sourceCardClassSql('s', 'q')} AS card_class,
                    ${sourceInactiveReasonSql('s', 'q')} AS inactive_reason
               FROM code_questions q
               JOIN code_sessions s ON s.id = q.code_session_id
              WHERE q.id = $1 AND q.code_session_id = $2
              FOR UPDATE OF q`, [id, sessionId]);
          if (!row) throw missing();
          if (row.status !== 'pending') throw new AppError({ statusCode: 409, code: ErrorCode.ALREADY_RESOLVED,
            message: `Question ${id} already ${row.status}`, userMessage: '该提问已处理或已关闭，请刷新页面' });
          if (!row.source_active) throw inactiveQuestionError();
          // 答复只能发给原问题所属原节点的当前登记连接；锁内复核归属，避免把旧问题发到接管在线连接的另一安装或新目标。
          const questionNodeId = slot.worker_node_id;
          const connection = hasPerNodeRouting(workerHub)
            ? targetControlConnection(workerHub, questionNodeId)
            : captureCodeDispatchConnection(workerHub);
          if (!connection) {
            if (hasPerNodeRouting(workerHub)) {
              const active = workerHub.isOnline() ? workerHub.getActiveNodeId() : null;
              if (active && active !== questionNodeId) {
                throw new AppError({ statusCode: 409, code: ErrorCode.VALIDATION_ERROR,
                  message: `Question ${id} belongs to another worker install`,
                  userMessage: '该提问属于另一台安装，请在原安装重连后处理；本次答复不会发送到当前安装' });
              }
            }
            throw new AppError({ statusCode: 409, code: ErrorCode.WORKER_OFFLINE,
              message: 'Worker offline when answering question', userMessage: '这台电脑当前离线，请先打开并登录 NBot 后重试' });
          }
          if (connection.nodeId !== questionNodeId) {
            throw new AppError({ statusCode: 409, code: ErrorCode.VALIDATION_ERROR,
              message: `Question ${id} belongs to another worker install`,
              userMessage: '该提问属于另一台安装，请在原安装重连后处理；本次答复不会发送到当前安装' });
          }
          return { row, nodeId: questionNodeId, connectionIdentity: connection.identity };
        });
        // Worker 可在答复确认后立即发送终态。标记在途答复，终态不能先于成功答复关闭同一条提问。
        const finish = workerHub.beginQuestionAnswer(sessionId, id);
        if (!finish) throw new AppError({ statusCode: 409, code: ErrorCode.CONFLICT,
          message: 'Question answer already in progress', userMessage: '正在提交该提问的回答，请刷新后再试' });
        // 发送时持有会话门并绑定锁内捕获的连接身份；等待回复时释放会话门，允许停止和入站帧继续处理。
        const reply = hasPerNodeRouting(workerHub)
          ? workerHub.callWorkerRpcForNode(
              question.nodeId, 'code.answer_question',
              { sessionId, reqId: question.row.req_id, answers: body.answers },
              undefined, question.connectionIdentity
            )
          : workerHub.callWorkerRpc('code.answer_question', {
              sessionId, reqId: question.row.req_id, answers: body.answers,
            }, undefined, question.connectionIdentity);
        return { reply, finish };
      });

      let updated: CodeQuestionRow | undefined;
      try {
        try {
          await started.reply;
        } catch (err) {
          await inQuestionSession((tx, slot) => {
            const rejected = err instanceof WorkerRpcRejection;
            if (!rejected && ['running', 'waiting_approval', 'waiting_question'].includes(slot.status)) return Promise.resolve([]);
            return tx.query(`UPDATE code_questions q SET status = 'closed', closed_reason = $2, answered_at = NOW()
              FROM code_sessions s
              WHERE q.id = $1 AND q.status = 'pending' AND s.id = q.code_session_id
                AND ${sourceActivitySql('s', 'q')}
              RETURNING q.id`,
            [id, rejected ? redactSensitiveText(err.message).slice(0, 1000) : '运行已结束，提问失效']);
          }, 'source_invalid');
          throw err;
        }
        [updated] = await inQuestionSession((tx) => tx.query<CodeQuestionRow>(
          `UPDATE code_questions q
           SET status = 'answered', answers_json = $2::jsonb, answered_at = NOW()
           FROM code_sessions s
           WHERE q.id = $1 AND q.status = 'pending' AND s.id = q.code_session_id
             AND ${sourceActivitySql('s', 'q')}
           RETURNING q.id, q.code_session_id, q.req_id, q.title, q.questions_json, q.response_mode,
                     q.status, q.answers_json, q.closed_reason, q.created_at, q.answered_at,
                     'history' AS card_class, NULL::text AS inactive_reason`,
          [id, JSON.stringify(body.answers)]
        ), 'source_resolved');
      } finally {
        started.finish();
      }
      if (!updated) throw new AppError({ statusCode: 409, code: ErrorCode.ALREADY_RESOLVED,
        message: `Question ${id} no longer pending`, userMessage: '该提问已处理或已关闭，请刷新页面' });
      const dto = toQuestionDto(updated);
      workerHub.broadcastToOwner(
        'code.question.answered',
        dto as unknown as Record<string, unknown>
      );
      return createSuccess(dto);
    }
  );
}
