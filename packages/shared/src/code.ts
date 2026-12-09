/**
 * M5 Code 远程工作台、7 大外部代码助手、内置工作流与分级审批共享契约（packages/shared）
 * 职责：统一云端 Hub、本地 Worker 与三端前端的 Code 接口、WS 协议及审批状态类型（全部仅主人可见）。
 */
import { z } from 'zod';
import { UuidSchema } from './common.js';
import {
  WorkflowSkillIdSchema,
  type WorkflowSkillId,
  type WorkflowSkillMeta,
} from './codingFlowCatalog.js';

/** 首版完整接入的 7 大外部代码助手枚举 */
export const CODE_AGENT_IDS = [
  'codex',
  'claude',
  'cursor',
  'workbuddy',
  'agy',
  'dsh',
  'opencode',
] as const;

export const CodeAgentIdSchema = z.enum(CODE_AGENT_IDS);
export type CodeAgentId = z.infer<typeof CodeAgentIdSchema>;

export const CODE_AGENT_DISPLAY_NAMES: Record<CodeAgentId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  cursor: 'Cursor',
  workbuddy: 'WorkBuddy',
  agy: 'agy',
  dsh: 'dsh',
  opencode: 'OpenCode',
};

/** 单个外部代码助手可选的模型 */
export interface CodeAgentModelDto {
  id: string;
  name: string;
  tag?: string;
}

/** 单个外部代码助手在本机的探测状态 */
export interface CodeAgentStatusDto {
  id: CodeAgentId;
  name: string;
  ready: boolean;
  version?: string;
  reason?: string;
  transport: 'acp' | 'cli';
  /** S4 模型能力探测：该助手本机可用模型（取不到时可为空） */
  models?: CodeAgentModelDto[];
  /** S4 模型能力探测：该助手支持的思考强度子集 */
  reasoningEfforts?: string[];
  modelListSource?: 'acp' | 'cli' | 'default';
  modelListNote?: string;
}

/** 已授权本地项目目录展示结构 */
export interface AuthorizedProjectDto {
  id: string;
  workerNodeId: string;
  name: string;
  absPath: string;
  activeSessionCount: number;
  createdAt: string;
}

/** 主力开发电脑在线状态与 7 助手快照 */
export interface CodeWorkspaceStatusDto {
  online: boolean;
  nodeId: string | null;
  nodeKey: string;
  hostname: string;
  platform: string;
  lastSeenAt: string | null;
  agents: Record<CodeAgentId, CodeAgentStatusDto>;
  projects: AuthorizedProjectDto[];
  pendingApprovalsCount: number;
}

/** Code 会话运行状态 */
export const CodeSessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_approval',
  'interrupted_offline',
  'aborted',
  'failed',
]);
export type CodeSessionStatus = z.infer<typeof CodeSessionStatusSchema>;

/** 会话权限模式：完全访问（工作区内免审批）/ 需审批 / 只读分析 */
export const CodePermissionModeSchema = z.enum(['full', 'approval', 'readonly']);
export type CodePermissionMode = z.infer<typeof CodePermissionModeSchema>;

/** 审批作用域：工作区内 / 工作区外 */
export const CodeApprovalScopeSchema = z.enum(['inside', 'outside']);
export type CodeApprovalScope = z.infer<typeof CodeApprovalScopeSchema>;

/** 敏感操作类型 */
export const CodeApprovalActionTypeSchema = z.enum([
  'file_write',
  'file_delete',
  'terminal_exec',
]);
export type CodeApprovalActionType = z.infer<typeof CodeApprovalActionTypeSchema>;

/** 敏感操作审批状态（永久保持 pending 直至人工操作或电脑断线，绝无超时自动批准） */
export const CodeApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'aborted',
  'interrupted_offline',
]);
export type CodeApprovalStatus = z.infer<typeof CodeApprovalStatusSchema>;

export const ApprovalDecisionSchema = z.enum(['approve', 'reject', 'abort']);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

/** 工作区外审批决议：本次同意 / 总是允许（按工作区精确记住）/ 不允许 */
export const OutsideApprovalDecisionSchema = z.enum([
  'allow_once',
  'always_allow',
  'deny',
]);
export type OutsideApprovalDecision = z.infer<
  typeof OutsideApprovalDecisionSchema
>;

/** 审批接口统一决议：工作区内使用 approve/reject/abort，工作区外使用 allow_once/always_allow/deny */
export const CodeApprovalDecisionSchema = z.union([
  ApprovalDecisionSchema,
  OutsideApprovalDecisionSchema,
]);
export type CodeApprovalDecision = z.infer<typeof CodeApprovalDecisionSchema>;

/**
 * 「总是允许」规则的精确匹配键（Hub 与 Worker 共用）。
 * 只对 actionType + 标准化目标路径/完整命令做稳定摘要，不做前缀/通配符匹配。
 */
export function buildApprovalMatchKey(
  actionType: CodeApprovalActionType,
  targetPath: string | null,
  commandText: string | null
): string {
  const raw = [actionType, targetPath ?? '', commandText ?? ''].join('\0');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

/** 注册授权本地项目目录入参 */
export const AuthorizedProjectCreateReqSchema = z.object({
  name: z.string().trim().min(1, '请填写项目名称').max(80),
  absPath: z.string().trim().min(1, '请提供有效的本地目录绝对路径').max(1024),
});
export type AuthorizedProjectCreateReq = z.infer<
  typeof AuthorizedProjectCreateReqSchema
>;

/** 创建 Code 会话入参 */
export const CodeSessionCreateReqSchema = z.object({
  projectId: UuidSchema,
  agentId: CodeAgentIdSchema,
  title: z.string().trim().min(1, '请填写会话名称').max(120).optional(),
  workflowSkill: WorkflowSkillIdSchema.default('auto'),
  /** M9：新建会话默认完全访问；模型/思考强度为空时使用该 Agent 默认值 */
  permissionMode: CodePermissionModeSchema.optional(),
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(16).optional(),
});
export type CodeSessionCreateReq = z.infer<typeof CodeSessionCreateReqSchema>;

/** M9：会话中途调整模型 / 思考强度 / 权限 / 工作流 */
export const CodeSessionSettingsReqSchema = z.object({
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(16).optional(),
  permissionMode: CodePermissionModeSchema.optional(),
  workflowSkill: WorkflowSkillIdSchema.optional(),
});
export type CodeSessionSettingsReq = z.infer<
  typeof CodeSessionSettingsReqSchema
>;

/** M9：Agent 中途切换（保留 NBot 会话，由服务端生成交接摘要） */
export const CodeSessionSwitchAgentReqSchema = z.object({
  agentId: CodeAgentIdSchema,
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(16).optional(),
});
export type CodeSessionSwitchAgentReq = z.infer<
  typeof CodeSessionSwitchAgentReqSchema
>;

/** M9：审批接口统一决议入参（服务端按审批 scope 校验允许值） */
export const CodeApprovalDecisionReqSchema = z.object({
  decision: CodeApprovalDecisionSchema,
});
export type CodeApprovalDecisionReq = z.infer<
  typeof CodeApprovalDecisionReqSchema
>;

/** Code 会话发送任务入参 */
export const CodeSendMessageReqSchema = z.object({
  content: z.string(),
  workflowSkill: WorkflowSkillIdSchema.optional(),
  clientMsgId: z.string().trim().min(1, '缺少幂等消息标识').max(64),
});
export type CodeSendMessageReq = z.infer<typeof CodeSendMessageReqSchema>;

/** 审批决议入参 */
export const ApprovalDecisionReqSchema = z.object({
  decision: ApprovalDecisionSchema,
});
export type ApprovalDecisionReq = z.infer<typeof ApprovalDecisionReqSchema>;

/** 手动刷新内置 coding_flow 入参 */
export const WorkflowRefreshReqSchema = z.object({
  sourcePath: z.string().trim().min(1).max(1024).optional(),
});
export type WorkflowRefreshReq = z.infer<typeof WorkflowRefreshReqSchema>;

/** 按需将工作流接入目标项目入参（必须显式 confirmed: true） */
export const InjectWorkflowReqSchema = z.object({
  confirmed: z.literal(true, {
    errorMap: () => ({ message: '必须经弹窗二次确认后才能将工作流写入目标项目' }),
  }),
});
export type InjectWorkflowReq = z.infer<typeof InjectWorkflowReqSchema>;

/** 备用外部提醒通道配置入参 */
export const NotifyChannelTypeSchema = z.enum([
  'ntfy',
  'feishu_webhook',
  'wecom_webhook',
  'generic_webhook',
]);
export type NotifyChannelType = z.infer<typeof NotifyChannelTypeSchema>;

export const NotifyChannelUpsertReqSchema = z.object({
  id: UuidSchema.optional(),
  channelType: NotifyChannelTypeSchema,
  name: z.string().trim().min(1, '请填写提醒通道名称').max(64),
  endpoint: z
    .string()
    .trim()
    .url('请填写合法的 HTTP/HTTPS 推送地址')
    .refine(
      (u) => /^https?:\/\//i.test(u),
      '备用提醒推送地址仅支持 HTTP 或 HTTPS 协议'
    )
    .optional(),
  secret: z.string().trim().max(256).optional(),
  enabled: z.boolean().default(true),
});
export type NotifyChannelUpsertReq = z.infer<typeof NotifyChannelUpsertReqSchema>;

/** 备用外部提醒通道脱敏展示结构（绝不回显明文 Webhook 与密钥） */
export interface NotifyChannelDto {
  id: string;
  channelType: NotifyChannelType;
  name: string;
  endpointMask: string;
  hasSecret: boolean;
  enabled: boolean;
  lastError: string | null;
  updatedAt: string;
}

/** Code 会话展示结构 */
export interface CodeSessionDto {
  id: string;
  projectId: string;
  projectName?: string;
  projectAbsPath?: string;
  agentId: CodeAgentId;
  title: string;
  activeWorkflowSkill: WorkflowSkillId;
  status: CodeSessionStatus;
  externalSessionRef: string | null;
  pendingApprovalCount?: number;
  /** M9：默认完全访问；历史会话迁移为 approval */
  permissionMode?: CodePermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
  agentSwitchedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Code 对话消息事件项 */
export interface CodeMessageEventItem {
  kind: 'thought' | 'text' | 'tool_call' | 'diff' | 'approval' | 'error';
  title?: string;
  detail: string;
  targetPath?: string;
  timestamp: string;
}

/** Code 消息展示结构 */
export interface CodeMessageDto {
  id: string;
  codeSessionId: string;
  senderType: 'owner' | 'agent' | 'system';
  workflowSkill: WorkflowSkillId | null;
  content: string;
  events: CodeMessageEventItem[];
  clientMsgId: string | null;
  createdAt: string;
}

/** Code 敏感操作审批单展示结构 */
export interface CodeApprovalDto {
  id: string;
  codeSessionId: string;
  sessionTitle?: string;
  projectName?: string;
  agentId?: CodeAgentId;
  workerReqId: string;
  actionType: CodeApprovalActionType;
  targetPath: string | null;
  diffText: string | null;
  commandText: string | null;
  status: CodeApprovalStatus;
  decidedAt: string | null;
  /** M9：工作区内 / 工作区外 */
  scope?: CodeApprovalScope;
  permissionMode?: CodePermissionMode;
  /** 工作区外决议：once / always / deny */
  decisionKind?: 'once' | 'always' | 'deny' | null;
  ruleId?: string | null;
  createdAt: string;
}

/** M9：按工作区隔离的「总是允许」规则 */
export interface CodePermissionRuleDto {
  id: string;
  workerNodeId: string;
  projectId: string;
  projectName?: string;
  actionType: CodeApprovalActionType;
  matchKey: string;
  targetPath: string | null;
  commandText: string | null;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
  revokedAt: string | null;
}

/** M9：审批 / 规则 / Agent 切换审计 */
export interface CodePermissionAuditDto {
  id: string;
  workerNodeId: string;
  projectId: string;
  codeSessionId: string | null;
  actorUserId: string;
  eventType:
    | 'approval_created'
    | 'approved_once'
    | 'always_allowed'
    | 'denied'
    | 'rule_revoked'
    | 'agent_switched'
    | 'permission_changed';
  actionType: CodeApprovalActionType | null;
  targetPath: string | null;
  commandText: string | null;
  ruleId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

/** M9：Agent 切换交接摘要 */
export interface CodeAgentHandoffDto {
  id: string;
  codeSessionId: string;
  fromAgentId: CodeAgentId;
  toAgentId: CodeAgentId;
  summaryText: string;
  createdAt: string;
}

/** 内置工作流快照展示结构 */
export interface WorkflowBundleDto {
  sourcePath: string;
  bundleVersion: string;
  skills: WorkflowSkillMeta[];
  refreshedAt: string;
}

/** 安全接入目标项目回执 */
export interface InjectWorkflowResp {
  copiedFiles: string[];
  skippedExistingFiles: string[];
}
