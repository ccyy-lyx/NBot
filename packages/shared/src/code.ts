/**
 * M5 Code 远程工作台、7 大外部代码助手、内置工作流与分级审批共享契约（packages/shared）
 * 职责：统一云端 Hub、本地 Worker 与三端前端的 Code 接口、WS 协议及审批状态类型（全部仅主人可见）。
 */
import { z } from 'zod';
import { ContextExclusionReqSchema, type ContextDeliveryDto } from './codeContext.js';
import { UuidSchema } from './common.js';

export type AttentionKind = 'approval' | 'question' | 'failed' | 'disconnected' | 'aborted' | 'root_completed';

export interface CodeAttentionEventDto {
  id: string;
  sessionId: string;
  kind: AttentionKind;
  title: string;
  sourceId: string | null;
  occurredAt: string;
  readAt: string | null;
  ignoredAt: string | null;
}

export interface CodeAttentionGroupDto {
  id: string;
  sessionId: string;
  kind: Exclude<AttentionKind, 'approval' | 'question'>;
  firstAt: string;
  lastAt: string;
  sourceCount: number;
  unreadCount: number;
  items: CodeAttentionEventDto[];
  cursor: string | null;
}

export interface CodeAttentionCountsDto {
  unreadCount: number;
  pendingCount: number;
  ignoredPendingCount: number;
}

export interface CodeAttentionListDto {
  revision: string;
  quiet: boolean;
  counts: CodeAttentionCountsDto;
  pending: CodeAttentionEventDto[];
  recent: CodeAttentionGroupDto[];
  ignored: CodeAttentionEventDto[];
  nextCursor: string | null;
}

export type AttentionAction = 'read' | 'ignore' | 'unignore';

export interface CodeAttentionChanged {
  revision: string;
  affectedIds: string[];
  refetchAll: boolean;
}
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
  /** 该模型真实声明的档位；没有声明时为空数组（不伪造默认档） */
  options?: CodeModelOptionDescriptorDto[];
  /** 以下字段由 Hub 按当前账号偏好注入，Worker/全局缓存不写入 */
  hidden?: boolean;
  favorite?: boolean;
  order?: number;
}

/** 模型档位类型：下拉选择或布尔开关 */
export type CodeModelOptionKind = 'select' | 'boolean';

/** 模型档位角色：UI 与运行时按角色识别，不依赖 provider 的具体 id */
export type CodeModelOptionRole =
  | 'reasoning'
  | 'context'
  | 'speed'
  | 'variant'
  | 'other';

/** 单个可选档位值 */
export interface CodeModelOptionValueDto {
  value: string;
  label: string;
  description?: string;
}

/** 某个模型自带的档位描述符（例如 Reasoning / Context / Fast） */
export interface CodeModelOptionDescriptorDto {
  /** 归一化 id：reasoningEffort / contextWindow / speed / variant / raw:<providerId> */
  id: string;
  label: string;
  kind: CodeModelOptionKind;
  role: CodeModelOptionRole;
  /** select 必填；至少一项 */
  values?: CodeModelOptionValueDto[];
  /** 当前值；缺省表示由助手决定 */
  currentValue?: string | boolean | null;
  /** 助手返回的默认值；优先于 UI 自行猜测 */
  defaultValue?: string | boolean | null;
  /** provider：真实返回；manifest：内置清单；default：兜底默认 */
  source: 'provider' | 'manifest' | 'default';
  /** 原始 provider id/说明，便于排查与真机核对 */
  note?: string;
}

/** 会话中已显式选择的模型档位 */
export interface CodeModelOptionSelection {
  id: string;
  value: string | boolean;
}

/** 模型目录来源与新鲜度（Hub 返回时按本次探测结果重算 stale） */
export interface CodeAgentCatalogMetaDto {
  source:
    | 'codex-model-list'
    | 'cursor-sdk'
    | 'cursor-cli'
    | 'acp-session'
    | 'opencode-server'
    | 'opencode-cli'
    | 'claude-manifest'
    | 'default';
  fetchedAt: string;
  stale: boolean;
  note?: string;
  /** Claude 清单版本；其他来源为空 */
  manifestVersion?: string;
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
  /** S1：原生能力目录缓存（模型/模式/动作/提问与续接支持） */
  capabilities?: CodeAgentCapabilitiesDto;
}

/** B2-2：agy 等单活动轮次 Agent 的实时活动状态 */
export type CodeAgentActivityState = 'running' | 'queued' | 'idle' | 'stale';

export interface CodeAgentActivityDto {
  agentId: CodeAgentId;
  sessionId: string | null;
  sessionTitle?: string | null;
  state: CodeAgentActivityState;
  position?: number | null;
  queueLength?: number;
  startedAt?: string | null;
  lastHeartbeatAt?: string | null;
  updatedAt: string;
}

/** B2-2 S3：某个 Code 会话的 agy 排队态（Worker 内存队列） */
export interface CodeAgentQueueStateDto {
  position: number | null;
  queueLength: number;
  /** true 表示队列已满，当前发送被拒绝 */
  full?: boolean;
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

/** Code 工作台在线状态与 7 助手快照 */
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
  /**
   * 仅无 installId 的汇总查询返回：当前主人名下已配对且活连接在线的活跃桌面设备安装号，
   * 按节点 ID 升序稳定排列；旧全局 online 仍只表示命令行通道，不代表这些设备。
   */
  onlineDeviceInstallIds?: string[];
  /**
   * 仅无 installId 的汇总查询返回：onlineDeviceInstallIds 的首个，供浏览器/手机端直接作为
   * GET /api/v1/code/status?installId= 的确定性选择；没有在线桌面设备时为 null。
   */
  preferredInstallId?: string | null;
}

/** Code 会话运行状态 */
export const CodeSessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_approval',
  'waiting_subagent',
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
  'withdrawn',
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
  /** 命中同路径的离线旧命令行工作区时，需显式传 true 才执行接管；默认 false 仅返回可接管标记 */
  claimLegacy: z.boolean().optional(),
});
export type AuthorizedProjectCreateReq = z.infer<
  typeof AuthorizedProjectCreateReqSchema
>;

/** 接管旧命令行遗留工作区入参：目标桌面设备安装号（仅主人可调用） */
export const CodeProjectClaimReqSchema = z.object({
  installId: z.string().uuid('无效的设备标识'),
});
export type CodeProjectClaimReq = z.infer<typeof CodeProjectClaimReqSchema>;

/** 模型级档位选择（建会话/改设置共用；值类型由运行时会按目录再校验） */
export const CodeModelOptionSelectionSchema = z.object({
  id: z.string().trim().min(1, '档位标识不能为空').max(64),
  value: z.union([z.string().max(128), z.boolean()]),
});
export type CodeModelOptionSelectionInput = z.infer<
  typeof CodeModelOptionSelectionSchema
>;

/** 模型偏好引用：去重后最多 500 项、每项 128 字符（孤儿 ID 保留，仅展示时过滤） */
const CodeModelRefListSchema = z
  .array(z.string().trim().min(1).max(128))
  .max(500)
  .transform((values) => Array.from(new Set(values)));

/** 当前账号在单个助手上的模型偏好（按账号跨端同步） */
export interface CodeModelPreferencesDto {
  agentId: CodeAgentId;
  hiddenModels: string[];
  favoriteModels: string[];
  modelOrder: string[];
  revision: number;
  updatedAt: string;
}

export interface CodeModelPreferencesListDto {
  items: CodeModelPreferencesDto[];
}

/** 更新模型偏好：expectedRevision 用于乐观锁，冲突返回 409 + 最新值 */
export const CodeModelPreferencesUpdateReqSchema = z.object({
  hiddenModels: CodeModelRefListSchema,
  favoriteModels: CodeModelRefListSchema,
  modelOrder: CodeModelRefListSchema,
  expectedRevision: z.number().int().min(0).optional(),
});
export type CodeModelPreferencesUpdateReq = z.infer<
  typeof CodeModelPreferencesUpdateReqSchema
>;

/** O9 / S4：Code 会话工作流模式；nbot 注入内置规范，native/off 不注入 */
export const CodeWorkflowModeSchema = z.enum(['nbot', 'native', 'off']);
export type CodeWorkflowMode = z.infer<typeof CodeWorkflowModeSchema>;

/** Worker 注册能力随当前连接登记，旧版本可省略。 */
export interface WorkerRegisterPayload {
  token?: string;
  nodeKey?: string;
  installId?: string;
  hostname?: string;
  platform?: string;
  contextProtocol?: 1;
  dispatchProtocol?: 1;
  authorizationSync?: 1 | 2 | 3;
  receiptStoreId?: string;
  agents?: Record<string, Partial<CodeAgentStatusDto>>;
  authorizedDirs?: string[];
  blockedSessions?: string[];
}

/** O9 / S6：Code 会话联网搜索三态；inherit 跟随助手，on/off 显式覆盖 */
export const CodeWebSearchModeSchema = z.enum(['inherit', 'on', 'off']);
export type CodeWebSearchMode = z.infer<typeof CodeWebSearchModeSchema>;

/** O9 / S10：工作区 MCP 策略 */
export const CodeMcpPolicyModeSchema = z.enum(['all', 'allowlist']);
export type CodeMcpPolicyMode = z.infer<typeof CodeMcpPolicyModeSchema>;

/** 创建一个 Code 会话入参 */
export const CodeSessionCreateReqSchema = z.object({
  projectId: UuidSchema,
  agentId: CodeAgentIdSchema,
  title: z.string().trim().min(1, '请填写会话名称').max(120).optional(),
  workflowSkill: WorkflowSkillIdSchema.default('auto'),
  /** M9：新建会话默认完全访问；模型/思考强度为空时使用该 Agent 默认值 */
  permissionMode: CodePermissionModeSchema.optional(),
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(128).optional(),
  /** 模型级档位：Reasoning / Context / Fast 等 */
  modelOptions: z.array(CodeModelOptionSelectionSchema).max(16).optional(),
  /** S3：新会话可选原生运行时；缺省按 Agent 通道选路 */
  runtimeKind: z
    .enum([
      'acp',
      'codex-app-server',
      'opencode-server',
      'cursor-sdk',
      'dsh-sdk',
    ])
    .optional(),
  /** O9：工作流三模式，缺省 nbot */
  workflowMode: CodeWorkflowModeSchema.optional(),
  /** O9：联网搜索三态，缺省 inherit */
  webSearchMode: CodeWebSearchModeSchema.optional(),
  /** B2-3：新会话是否创建隔离 worktree；缺省主目录 */
  worktree: z.boolean().optional(),
});
export type CodeSessionCreateReq = z.infer<typeof CodeSessionCreateReqSchema>;

/** M9：会话中途调整模型 / 思考强度 / 权限 / 工作流 */
export const CodeSessionSettingsReqSchema = z.object({
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(128).optional(),
  /** 模型级档位：Reasoning / Context / Fast 等 */
  modelOptions: z.array(CodeModelOptionSelectionSchema).max(16).optional(),
  permissionMode: CodePermissionModeSchema.optional(),
  workflowSkill: WorkflowSkillIdSchema.optional(),
  /** O9：工作流三模式 / 联网三态，切换后下一条消息生效 */
  workflowMode: CodeWorkflowModeSchema.optional(),
  webSearchMode: CodeWebSearchModeSchema.optional(),
});
export type CodeSessionSettingsReq = z.infer<
  typeof CodeSessionSettingsReqSchema
>;

/** M9：Agent 中途切换（保留 NBot 会话，由服务端生成交接摘要） */
export const CodeSessionSwitchAgentReqSchema = z.object({
  agentId: CodeAgentIdSchema,
  modelId: z.string().trim().max(128).optional(),
  reasoningEffort: z.string().trim().max(128).optional(),
  /** 模型级档位：切换 Agent 时一并带上新助手的档位 */
  modelOptions: z.array(CodeModelOptionSelectionSchema).max(16).optional(),
});
export type CodeSessionSwitchAgentReq = z.infer<
  typeof CodeSessionSwitchAgentReqSchema
>;

/** M9：审批接口统一决议入参（服务端按审批 scope 校验允许值） */
export const CodeApprovalDecisionReqSchema = z.object({
  decision: CodeApprovalDecisionSchema,
  /** S3：provider 原始选项 ID（不伪造；缺省按 decision 映射） */
  optionId: z.string().trim().max(128).optional(),
  /** S3：拒绝并反馈原因 */
  feedback: z.string().trim().max(2000).optional(),
});
export type CodeApprovalDecisionReq = z.infer<
  typeof CodeApprovalDecisionReqSchema
>;

const CodeClientMsgIdSchema = z.string().trim().min(1, '缺少幂等消息标识').max(64);

/** Code 会话发送任务入参 */
export const CodeSendMessageReqSchema = z.object({
  content: z.string(),
  workflowSkill: WorkflowSkillIdSchema.optional(),
  clientMsgId: CodeClientMsgIdSchema,
  contextExclusion: ContextExclusionReqSchema.optional(),
  /** S11：已上传到本机 NBot 数据目录的附件元数据（不存大文件内容） */
  attachments: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(128),
        name: z.string().trim().min(1).max(255),
        mime: z.string().trim().min(1).max(128),
        size: z.number().int().min(0).max(50 * 1024 * 1024),
        localPath: z.string().max(2048).optional(),
        remoteRef: z.string().max(2048).optional(),
      })
    )
    .max(10)
    .optional(),
});
export type CodeSendMessageReq = z.infer<typeof CodeSendMessageReqSchema>;

const RepeatedQueryValueSchema = z.union([z.string(), z.array(z.string())])
  .transform((value) => [value].flat());

/** GET /send-queue：clientMsgId 逐值匹配，clientMsgIds 保留旧版逗号分隔。 */
export const CodeSendQueueLookupQuerySchema = z.object({
  clientMsgIds: RepeatedQueryValueSchema.optional(),
  clientMsgId: RepeatedQueryValueSchema.optional(),
}).transform(({ clientMsgIds, clientMsgId }) => ({
  clientMsgIds: clientMsgIds || clientMsgId
    ? [...(clientMsgIds ?? []).flatMap((value) => value.split(',')), ...(clientMsgId ?? [])]
    : undefined,
})).pipe(z.object({
  clientMsgIds: z.array(CodeClientMsgIdSchema.refine((id) => !id.includes('\0'), '消息标识不能包含空字符'))
    .transform((ids) => [...new Set(ids)])
    .pipe(z.array(z.string()).min(1).max(50, '最多查询 50 个不同的消息标识'))
    .optional(),
}));

/** S11：附件元数据（Hub 只临时中转，不长期保存文件内容） */
export interface CodeAttachmentMetaDto {
  id: string;
  name: string;
  mime: string;
  size: number;
  localPath?: string;
  remoteRef?: string;
}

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

/** O9：能力透视里的技能条目 */
export interface CodeCapabilitySkillDto {
  name: string;
  source?: string;
}

/** O9：能力透视里的 MCP 服务条目（不包含参数/凭据） */
export interface CodeMcpServerDto {
  name: string;
  toolCount: number;
  enabled: boolean;
}

/** O9：最近一次能力探测快照；失败时 reason 有值、列表为空，不伪造 0 */
export interface CodeCapabilitySnapshotDto {
  workflowMode?: CodeWorkflowMode;
  webSearchMode?: CodeWebSearchMode;
  skills: CodeCapabilitySkillDto[];
  mcpServers: CodeMcpServerDto[];
  webSearchSupported?: boolean | null;
  reason?: string | null;
  probedAt?: string | null;
}

/** B3-8：仓库规则文件清单（只读扫描，不上传内容） */
export interface CodeContextFileDto {
  path: string;
  relativePath: string;
  size: number;
  mtime: string;
}

export interface CodeContextScanDto {
  cwd: string;
  files: CodeContextFileDto[];
  scannedAt: string;
}

/** O9 / S10：工作区 MCP 策略 */
export interface CodeMcpPolicyDto {
  mode: CodeMcpPolicyMode;
  /** allowlist 模式下允许的服务名；all 模式忽略 */
  servers: string[];
}

export const CodeMcpPolicyUpdateReqSchema = z.object({
  mode: CodeMcpPolicyModeSchema,
  servers: z.array(z.string().trim().min(1).max(128)).max(100),
});
export type CodeMcpPolicyUpdateReq = z.infer<typeof CodeMcpPolicyUpdateReqSchema>;

/** O9 / S11：MCP 审计行（脱敏预览） */
export interface CodeMcpAuditDto {
  id: string;
  codeSessionId: string | null;
  sessionTitle: string;
  projectId: string | null;
  eventId: string;
  serverName: string;
  toolName: string;
  risk: 'read' | 'write' | 'unknown';
  status: 'completed' | 'failed' | 'cancelled';
  durationMs: number | null;
  argumentsPreview: string;
  resultPreview: string;
  actorUserId: string | null;
  createdAt: string;
}

/** O10：Code 运行中发送的持久队列项 */
export interface CodeQueuedSendDto {
  id: string;
  sessionId: string;
  clientMsgId: string;
  content: string;
  workflowSkill: WorkflowSkillId;
  attachments: CodeAttachmentMetaDto[];
  status: 'queued' | 'sending' | 'sent' | 'canceled';
  position: number;
  error?: string | null;
  /** M1 S14：Worker 接收回执 */
  workerAckAt?: string | null;
  runId?: string | null;
  attempts?: number;
  lastAttemptAt?: string | null;
  lastError?: string | null;
  contextDelivery?: ContextDeliveryDto;
  createdAt: string;
}

/** 按消息标识查询的持久队列状态。取消时附上记录的原因。 */
export interface CodeSendQueueLookupDto {
  status: CodeQueuedSendDto['status'] | 'not_found';
  error?: string | null;
}

export interface CodeSendQueueListDto {
  items: CodeQueuedSendDto[];
  /** 仅在请求包含 clientMsgIds 时返回。 */
  statuses?: Record<string, CodeSendQueueLookupDto>;
}

/** 保留 deletedId 供旧客户端使用，deleted 表示本次是否实际删除。 */
export type CodeSendQueueDeleteDto = { deletedId: string } & (
  | { deleted: true; status: 'deleted' }
  | { deleted: false; status: CodeSendQueueLookupDto['status']; error: string | null }
);

/** M1 S2：运行轮次快照（断线续跑/重连对账） */
export interface CodeTurnRunSnapshotDto {
  runId: string;
  status:
    | 'running'
    | 'waiting_approval'
    | 'waiting_question'
    | 'done'
    | 'error'
    | 'interrupted';
  lastSeq: number;
  currentTool: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

/** M1 S2：会话状态快照，客户端重连/回前台对账的第一跳 */
export interface CodeSessionStateDto {
  session: {
    id: string;
    status: CodeSessionStatus;
    activeRunId: string | null;
    archivedAt: string | null;
    workerNodeId: string;
  };
  activeRun: CodeTurnRunSnapshotDto | null;
  lastEventSeq: number;
  pendingApprovals: number;
  pendingQuestions: number;
  worker: {
    online: boolean;
    state: 'online' | 'reconnecting' | 'offline';
    graceMs: number;
    graceRemainingMs: number;
  };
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
  /** S1：用户所选权限（与 permissionMode 兼容保留） */
  requestedPermissionMode?: CodePermissionMode;
  /** S1：目标通道实际可兑现的权限；无法兑现时为空并附原因 */
  effectivePermissionMode?: CodePermissionMode | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
  /** 模型级档位选择；缺省 = 由助手默认值决定 */
  modelOptions?: CodeModelOptionSelection[];
  /** S1：真实运行时通道与实现标识 */
  runtimeKind?: RuntimeKind;
  runtimeImpl?: string | null;
  runtimeLabel?: string;
  runtimeBadge?: CodeRuntimeBadgeKind;
  runtimeReason?: string | null;
  /** 脱敏后的 provider 元数据（严禁含 token/凭据） */
  providerMeta?: Record<string, unknown>;
  agentSwitchedAt?: string | null;
  /** 软归档时间；null = 未归档 */
  archivedAt?: string | null;
  /** M1 S15：用户请求停止时间；15 秒内显示“正在停止” */
  stopRequestedAt?: string | null;
  /** O9：工作流三模式；历史会话缺省 nbot */
  workflowMode?: CodeWorkflowMode;
  /** O9：联网搜索三态；历史会话缺省 inherit */
  webSearchMode?: CodeWebSearchMode;
  /** O9：最近一次能力探测快照（技能 / MCP / 失败原因） */
  capabilitySnapshot?: CodeCapabilitySnapshotDto | null;
  /** B2-1：父子会话与血缘；根会话为空 */
  parentSessionId?: string | null;
  rootSessionId?: string | null;
  relationshipToParent?: 'subagent' | 'fork' | null;
  depth?: number;
  /** B2-1：父会话的子任务统计（仅父会话返回） */
  subagentCount?: number;
  awaitingSubagentCount?: number;
  /** B2-3：worktree 摘要 */
  worktreeStatus?: CodeWorktreeStatus;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeBaseBranch?: string | null;
  worktreeError?: string | null;
  /** B2-4：恢复状态 */
  recoveryStatus?: CodeRecoveryStatus;
  recoveryError?: string | null;
  recoveryCheckedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** B2-3：worktree 状态 */
export type CodeWorktreeStatus =
  | 'none'
  | 'creating'
  | 'ready'
  | 'dirty'
  | 'unpushed'
  | 'merged'
  | 'conflict'
  | 'cleanup_failed'
  | 'removed'
  | 'failed';

export interface CodeWorktreeStatusDto {
  sessionId: string;
  status: CodeWorktreeStatus;
  path: string | null;
  branch: string | null;
  baseRef: string | null;
  baseBranch: string | null;
  /** R2：实际基线工作目录（隔离父会话时为父 worktree 路径） */
  basePath?: string | null;
  /** R2：用户已标记保留，合并后不自动清理 */
  keep?: boolean;
  dirtyFiles: string[];
  unpushedCommits: number;
  merged: boolean;
  referencedBy: string[];
  conflictFiles: string[];
  mergeCommit: string | null;
  error: string | null;
  checkedAt: string | null;
}

/** B2-4：原生会话恢复状态 */
export type CodeRecoveryStatus =
  | 'none'
  /** R1：断线中断后待恢复门禁；用户确认/重试或放弃前禁止再次派发 */
  | 'pending'
  | 'recovering'
  | 'recovered'
  | 'recovery_blocked'
  | 'recovery_failed'
  | 'reset_required';

export interface CodeRecoveryDto {
  sessionId: string;
  status: CodeRecoveryStatus;
  error: string | null;
  accountHash: string | null;
  checkedAt: string | null;
  /** R4：放弃恢复时返回最近摘要，供“放弃并新建”直接带入上下文 */
  handoffSummary?: string | null;
}

/** B2-1：子任务运行状态 */
export const CodeSubagentStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'waiting_question',
  'done',
  'failed',
  'canceled',
  'timeout',
  'interrupted_offline',
]);
export type CodeSubagentStatus = z.infer<typeof CodeSubagentStatusSchema>;

/** B2-6：子任务角色与 reviewer 结论 */
export const CodeSubagentRoleSchema = z.enum(['worker', 'reviewer']);
export type CodeSubagentRole = z.infer<typeof CodeSubagentRoleSchema>;
export const CodeSubagentVerdictSchema = z.enum(['go', 'no_go']);
export type CodeSubagentVerdict = z.infer<typeof CodeSubagentVerdictSchema>;

/** B2-1：子任务卡片/血缘 DTO */
export interface CodeSubagentRunDto {
  id: string;
  parentSessionId: string;
  childSessionId: string;
  parentRunId: string | null;
  childRunId: string | null;
  title: string;
  prompt: string;
  status: CodeSubagentStatus;
  permissionMode: CodePermissionMode;
  writable: boolean;
  awaited: boolean;
  /** B2-6：worker 或 reviewer；旧数据按 worker */
  role: CodeSubagentRole;
  verdict: CodeSubagentVerdict | null;
  reviewOfSessionId: string | null;
  /** R2：可写子任务隔离失败已回退父目录 */
  worktreeFallback?: boolean;
  resultSummary?: string | null;
  errorReason?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** B2-1：血缘树（父 → 子 → 孙） */
export interface CodeSubagentLineageDto {
  parent: CodeSessionDto;
  children: CodeSubagentRunDto[];
  grandchildren: CodeSubagentRunDto[];
}

/** 工具调用元数据（工具时间线与结果卡共用；脱敏后写入事件 payload） */
export interface CodeToolMeta {
  kind: 'command' | 'file' | 'mcp' | 'search' | 'subagent' | 'other';
  /** MCP 服务名；非 MCP 为空 */
  server?: string;
  /** MCP 工具名 / 命令首行 / 搜索词 */
  name?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  /** 非负；缺失不伪造 0 */
  durationMs?: number;
  risk?: 'read' | 'write' | 'unknown';
  /** 脱敏后参数预览，≤2KB */
  argumentsPreview?: string;
  /** 脱敏后结果预览，≤4KB */
  resultPreview?: string;
  /** 任一预览被截断 */
  truncated?: boolean;
}

/** Code 对话消息事件项 */
export interface CodeMessageEventItem {
  kind: 'thought' | 'text' | 'tool_call' | 'diff' | 'approval' | 'error';
  /** 指向 code_session_events.event_id；用于按需加载完整内容 */
  eventId?: string;
  /** provider 原始条目 ID；同一工具的 started/completed 用它合并 */
  providerItemId?: string;
  /** 事件所属轮次；旧消息可能缺失 */
  runId?: string | null;
  /** 归一后的条目类型；旧消息按 kind + tool 推断 */
  itemType?: 'reasoning' | 'text' | 'tool' | 'diff' | 'error';
  /** 工具/思考状态；缺失按 completed，不伪造耗时 */
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  /** 是否仍在流式；仅实时事件使用 */
  streaming?: boolean;
  /** 文本已累计长度（UTF-16）；用于流式 offset 校验 */
  offset?: number;
  /** 合并后的原始事件 ID（最多 20 条） */
  eventIds?: string[];
  /** 合并组第一条原始事件 ID */
  firstEventId?: string;
  /** 合并组最后一条原始事件 ID */
  lastEventId?: string;
  /** 合并前的 delta 条数；用于「×N」 */
  eventCount?: number;
  /** 摘要是否被截断 */
  truncated?: boolean;
  title?: string;
  detail: string;
  commandText?: string;
  diffText?: string;
  targetPath?: string;
  /** 内容形态：普通文本 / 二进制 / UTF-16；后两者前端按附件处理 */
  contentKind?: 'text' | 'binary' | 'utf16';
  /** 工具元数据；旧消息可能缺失，展示层按旧事件降级 */
  tool?: CodeToolMeta;
  timestamp: string;
}

/** Code 消息展示结构 */
export interface CodeMessageDto {
  id: string;
  codeSessionId: string;
  senderType: 'owner' | 'agent' | 'system';
  workflowSkill: WorkflowSkillId | null;
  /** O9：发送时的工作流模式；历史消息为空 */
  workflowMode?: CodeWorkflowMode | null;
  content: string;
  events: CodeMessageEventItem[];
  /** S11：附件元数据（不存大文件内容） */
  attachments?: CodeAttachmentMetaDto[];
  clientMsgId: string | null;
  contextDelivery?: ContextDeliveryDto;
  createdAt: string;
}

/** POST /messages 返回 202 时，输入仍在 Hub 队列等待送达确认。 */
export interface CodeSendMessageQueuedDto {
  queued: true;
  clientMsgId: string;
  queueStatus: 'queued' | 'sending';
  concurrentWarningCount: number;
  message?: CodeMessageDto;
  contextDelivery?: ContextDeliveryDto;
}

/** S17：原事项获权读取分类；只有 active 可展示动作或参与发送门禁。 */
export type CodeSourceCardClass = 'active' | 'history';
/** S17：历史原事项的失效原因；不冒充批准、拒绝、回答或关闭。 */
export type CodeSourceInactiveReason = 'archived' | 'superseded' | 'unavailable';

/** Code 敏感操作审批单展示结构 */
export interface CodeApprovalDto {
  id: string;
  /** S17：服务端新响应必带（active 可操作 / history 只读）；可选仅为兼容既有前端测试夹具，S18 消费 */
  cardClass?: CodeSourceCardClass;
  /** S17：历史失效原因（可选）；旧 pending 不得伪装已决 */
  inactiveReason?: CodeSourceInactiveReason;
  codeSessionId: string;
  sessionTitle?: string;
  projectName?: string;
  agentId?: CodeAgentId;
  workerReqId: string;
  /** S3：provider 原始请求 ID（与 workerReqId 区分） */
  providerReqId?: string | null;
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
  /** S3：provider 原生选项（kind/label/optionId），不裁剪 */
  options?: CodeApprovalOptionDto[];
  /** S3：本次决议采用的 provider 原始 optionId */
  providerOptionId?: string | null;
  /** S3：拒绝并反馈的原因 */
  feedback?: string | null;
  /** M1 S7：审批决议下发回执；pending 表示尚未下发 */
  deliveryStatus?: 'pending' | 'submitted' | 'received' | 'stale';
  /** M1 S7：Worker 确认收到决议时间 */
  receivedAt?: string | null;
  /** M1 S7：审批关闭原因（撤回/中断等） */
  closedReason?: string | null;
  /** M1 S7：MCP 服务与工具（仅 MCP 审批存在） */
  mcpServer?: string | null;
  mcpTool?: string | null;
  createdAt: string;
}

/** S3：审批卡原生选项 */
export interface CodeApprovalOptionDto {
  kind: string;
  label: string;
  optionId: string;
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
    | 'permission_changed'
    | 'code_session.archive'
    | 'code_session.unarchive'
    | 'code_session.delete';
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

/** 工作流来源：GitHub 刚拉取 / 本机缓存 / 随仓内置 / 本地源目录 */
export type WorkflowSourceKind = 'github' | 'cache' | 'builtin' | 'local';

/** 内置工作流快照展示结构 */
export interface WorkflowBundleDto {
  sourcePath: string;
  /** 来源类型；旧服务端缺省按 builtin 处理 */
  sourceKind?: WorkflowSourceKind;
  bundleVersion: string;
  /** `main@<7 位提交短号>`；非 GitHub 来源为 null */
  upstreamRef?: string | null;
  /** 上次检查/切换时间 ISO；从未检查为 null */
  lastCheckedAt?: string | null;
  /** 最近一次失败的人话原因；成功为 null */
  lastError?: string | null;
  skills: WorkflowSkillMeta[];
  refreshedAt: string;
}

/** 安全接入目标项目回执 */
export interface InjectWorkflowResp {
  copiedFiles: string[];
  skippedExistingFiles: string[];
  /** 本次成功复制文件的 SHA-256 清单（旧 Worker 不返回，旧客户端可忽略） */
  manifest?: Record<string, string>;
  /** 本次写入对应的 bundle 版本（旧 Worker 不返回） */
  bundleVersion?: string;
}

/** 已接入项目的工作流升级分类 */
export type WorkflowUpgradeCategory =
  | 'add'
  | 'update'
  | 'latest'
  | 'modified'
  | 'unmanaged'
  | 'removed'
  | 'failed';

/** 单个受管文件的升级结论 */
export interface WorkflowUpgradeFileReport {
  path: string;
  category: WorkflowUpgradeCategory;
  reason?: string;
}

/** 升级预览/执行报告 */
export interface WorkflowUpgradeReport {
  bundleVersion: string;
  hasManifest: boolean;
  files: WorkflowUpgradeFileReport[];
  counts: Record<WorkflowUpgradeCategory, number>;
  /** 预览为预计清单，执行为成功写入后的新清单 */
  manifest: Record<string, string>;
}

/** 执行升级入参：必须确认，并携带预览时的 bundle 版本 */
export const WorkflowUpgradeApplyReqSchema = z.object({
  confirmed: z.literal(true, {
    errorMap: () => ({ message: '必须经预览确认后才能执行工作流升级' }),
  }),
  expectedBundleVersion: z.string().trim().min(1).max(64),
});
export type WorkflowUpgradeApplyReq = z.infer<
  typeof WorkflowUpgradeApplyReqSchema
>;

/* ==========================================================================
 * 原生运行时与持久事件契约（S1）
 * 说明：以下类型被 Worker、Hub、Web 共用，严禁引入 provider 私有类型。
 * ========================================================================== */

/** 原生运行时类别；历史会话缺省按 acp 保持既有行为 */
export const CODE_RUNTIME_KINDS = [
  'acp',
  'codex-app-server',
  'opencode-server',
  'cursor-sdk',
  'dsh-sdk',
] as const;
export type RuntimeKind = (typeof CODE_RUNTIME_KINDS)[number];

export const CODE_RUNTIME_LABELS: Record<RuntimeKind, string> = {
  acp: 'ACP',
  'codex-app-server': 'Codex app-server',
  'opencode-server': 'OpenCode server',
  'cursor-sdk': 'Cursor SDK',
  'dsh-sdk': 'DeepSeek SDK',
};

/** 运行时徽标语义：原生 / 官方 ACP / 只读 CLI / 回退 */
export const CODE_RUNTIME_BADGES = ['native', 'acp', 'cli', 'fallback'] as const;
export type CodeRuntimeBadgeKind = (typeof CODE_RUNTIME_BADGES)[number];

/** 会话/能力接口返回的实际运行通道 */
export interface CodeRuntimeInfoDto {
  runtimeKind: RuntimeKind;
  /** 实现标识（例如 codex-app-server / opencode-server / claude-agent-acp） */
  implementation: string;
  label: string;
  badge: CodeRuntimeBadgeKind;
  /** 回退或不可用原因；正常原生通道为 null */
  reason?: string | null;
}

/** 类型化原生动作描述（按通道、版本、宿主、权限声明支持状态） */
export interface CodeAgentActionDto {
  id: string;
  label: string;
  kind: 'command' | 'skill' | 'fork' | 'config' | 'question' | 'other';
  /** 支持 / 待验证 / 不可用；不可用时必须给出原因 */
  support: 'supported' | 'unverified' | 'unavailable';
  reason?: string;
  /** 可选的入参 JSON Schema，供前端渲染 */
  inputSchema?: Record<string, unknown>;
}

/** 单个 Agent 的原生能力目录（读 Worker 缓存，不创建会话） */
export interface CodeAgentCapabilitiesDto {
  agentId: CodeAgentId;
  runtimeKind: RuntimeKind;
  implementation: string;
  providerLabel: string;
  models: CodeAgentModelDto[];
  modes: string[];
  efforts: string[];
  actions: CodeAgentActionDto[];
  supportsQuestions: boolean;
  supportsFork: boolean;
  supportsResume: boolean;
  /** 空列表、离线、未登录或版本不支持时的原因 */
  reason?: string;
  fetchedAt: string;
  /** worker：来自真实 Worker 探测；default：占位默认 */
  source: 'worker' | 'default';
  /** 模型目录来源与新鲜度；旧 Worker 不返回时为空 */
  catalog?: CodeAgentCatalogMetaDto;
  /** 当前账号在该助手上的模型偏好快照；旧服务端可能不返回，前端按需回退读取 */
  modelPreferences?: CodeModelPreferencesDto;
}

/** 持久化会话事件类型：旧 5 类保留，新增 6 类 */
export const CODE_STREAM_EVENT_KINDS = [
  'text',
  'thought',
  'tool_call',
  'diff',
  'done',
  'error',
  'plan',
  'usage',
  'question',
  'subagent',
  'approval_request',
  'capability_update',
  'status',
] as const;
export type CodeStreamEventKind = (typeof CODE_STREAM_EVENT_KINDS)[number];

/** 单条会话事件（Hub 落库时分配 seq；Worker 提供稳定 eventId 供重发去重） */
export interface CodeStreamEventDto {
  sessionId: string;
  seq: number;
  eventId: string;
  kind: CodeStreamEventKind;
  content?: string;
  title?: string;
  targetPath?: string;
  diffText?: string;
  commandText?: string;
  /** 类型化事件载荷（plan/usage/question/subagent 等） */
  payload?: Record<string, unknown>;
  runId?: string | null;
  providerItemId?: string | null;
  /** provider 条目 ID；与 providerItemId 同值时为新版事件 */
  itemId?: string | null;
  /** 归一后的条目类型 */
  itemType?: 'reasoning' | 'text' | 'tool' | 'diff' | 'error';
  /** 文本已累计长度（UTF-16）；旧事件缺省 */
  offset?: number;
  parentId?: string | null;
  timestamp: string;
}

/** 历史补拉结果 */
export interface CodeStreamReplayDto {
  items: CodeStreamEventDto[];
  lastSeq: number;
  hasMore: boolean;
}

/** 结构化提问选项 */
export interface CodeQuestionOptionDto {
  id: string;
  label: string;
  description?: string;
}

/** 结构化问题项（保留原生 question ID / option ID / 自定义答复） */
export interface CodeQuestionItemDto {
  id: string;
  title: string;
  message?: string;
  required: boolean;
  multiple: boolean;
  allowCustom: boolean;
  options: CodeQuestionOptionDto[];
}

/** 原生提问卡（阻塞式请求或原轮次结束后的后续消息） */
export interface CodeQuestionDto {
  id: string;
  /** S17：服务端新响应必带（active 可回答 / history 只读）；可选仅为兼容既有前端测试夹具，S18 消费 */
  cardClass?: CodeSourceCardClass;
  /** S17：历史失效原因（可选）；旧 pending 不得伪装已回答或已关闭 */
  inactiveReason?: CodeSourceInactiveReason;
  codeSessionId: string;
  reqId: string;
  title: string;
  questions: CodeQuestionItemDto[];
  responseMode: 'blocking' | 'followup';
  status: 'pending' | 'answered' | 'closed';
  answers?: Array<{
    questionId: string;
    optionIds?: string[];
    text?: string;
  }> | null;
  closedReason?: string | null;
  createdAt: string;
  answeredAt?: string | null;
}

/** 回答问题入参：按题目 ID 保留原生选项 ID 与自定义答复 */
export const CodeQuestionAnswerReqSchema = z.object({
  answers: z
    .array(
      z.object({
        questionId: z.string().trim().min(1).max(128),
        optionIds: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
        text: z.string().max(4000).optional(),
      })
    )
    .min(1, '至少回答一个问题')
    .max(32),
});
export type CodeQuestionAnswerReq = z.infer<
  typeof CodeQuestionAnswerReqSchema
>;

/** 补拉查询参数 */
export const CodeEventsQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  /** 指定事件 ID 时只返回该条（用于按需加载完整输出） */
  eventId: z.string().trim().max(128).optional(),
  /** 按事件类型过滤；仅允许已知 kind，避免任意值 */
  kind: z.enum(CODE_STREAM_EVENT_KINDS).optional(),
  /** 按轮次过滤；旧事件可能为空 */
  runId: z.string().trim().max(128).optional(),
  /** 按 provider 条目过滤；旧事件可能为空 */
  providerItemId: z.string().trim().max(128).optional(),
});
export type CodeEventsQuery = z.infer<typeof CodeEventsQuerySchema>;

/** 注入只读预览请求 */
export const CodeInjectionPreviewReqSchema = z.object({
  skill: WorkflowSkillIdSchema.optional(),
  workflowMode: CodeWorkflowModeSchema.optional(),
  projectId: z.string().uuid().optional(),
  userPrompt: z.string().max(2000).optional(),
});
export type CodeInjectionPreviewReq = z.infer<
  typeof CodeInjectionPreviewReqSchema
>;

/** Worker 上报单条流事件时的载荷（Hub 负责分配 seq 与落库） */
export interface CodeStreamIngestPayload {
  sessionId: string;
  eventId?: string;
  kind: string;
  content?: string;
  title?: string;
  targetPath?: string;
  diffText?: string;
  commandText?: string;
  payload?: Record<string, unknown>;
  runId?: string | null;
  providerItemId?: string | null;
  parentId?: string | null;
  /** 旧协议结束帧附带的外部会话 ID */
  externalSessionRef?: string | null;
  /** 本帧完成后是否已可清理 Worker 待发记录（Hub 落库后 ACK） */
  requiresAck?: boolean;
}

/** Hub 对 Worker 的持久化确认 */
export interface CodeStreamAckPayload {
  sessionId: string;
  eventId: string;
  seq: number;
}

/** Worker 执行一轮的原生载荷（Hub -> Worker） */
export interface CodeRunTurnPayload {
  sessionId: string;
  projectId: string;
  agentId: CodeAgentId;
  cwd: string;
  prompt: string;
  workflowSkill: WorkflowSkillId;
  permissionMode: CodePermissionMode;
  runtimeKind?: RuntimeKind;
  sessionRef?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  attachments?: Array<{
    id: string;
    name: string;
    mime: string;
    size: number;
    localPath?: string;
    remoteRef?: string;
  }>;
  handoffSummary?: string;
}

/** 审批卡按原生选项渲染与决议时使用的映射 */
export function mapApprovalDecisionToOptionKind(
  decision: CodeApprovalDecision
): string {
  switch (decision) {
    case 'approve':
    case 'allow_once':
      return 'allow_once';
    case 'always_allow':
      return 'allow_always';
    case 'reject':
    case 'deny':
      return 'reject_once';
    case 'abort':
      return 'abort';
  }
}
