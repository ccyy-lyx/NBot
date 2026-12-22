/**
 * M2/M4 模型源、助手、单聊/群聊与语音转文字共享契约（packages/shared）
 * 职责：统一前后端的模型源脱敏结构、助手可见性、单聊/群聊消息与流式事件协议。
 */
import { z } from 'zod';
import {
  AvatarColorSchema,
  BotAvatarIdSchema,
  UuidSchema,
} from './common.js';
import {
  ChatImageAttachmentSchema,
  ModelCapsSchema,
  type ModelCapability,
  type ModelCaps,
} from './modelCapability.js';

/** 模型服务商类型枚举 */
export const ProviderKindSchema = z.enum([
  'openai_compat',
  'siliconflow_asr',
  'anthropic_compat',
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

/** 分层模型路由用途枚举 */
export const ModelPurposeSchema = z.enum([
  'chat_default',
  'memory_extract',
  'asr_voice',
]);
export type ModelPurpose = z.infer<typeof ModelPurposeSchema>;

/** 助手可见性枚举：仅主人可见 vs 对家人开放 */
export const BotVisibilitySchema = z.enum(['owner_only', 'family_shared']);
export type BotVisibility = z.infer<typeof BotVisibilitySchema>;

/** 群聊协作模式：A 纯点名 / B 主控接力 / C 圆桌讨论 */
export const GroupModeSchema = z.enum(['A', 'B', 'C']);
export type GroupMode = z.infer<typeof GroupModeSchema>;

/** 模型服务商新建入参 */
export const ProviderCreateReqSchema = z.object({
  name: z.string().trim().min(1, '请填写服务商名称').max(64, '名称最多 64 字'),
  kind: ProviderKindSchema,
  baseUrl: z
    .string()
    .trim()
    .url('请输入合法的 HTTP/HTTPS 接口地址')
    .refine(
      (u) => u.startsWith('http://') || u.startsWith('https://'),
      '接口地址必须以 http:// 或 https:// 开头'
    ),
  apiKey: z.string().trim().min(1, '请填写 API Key').max(512),
  models: z.array(z.string().trim().min(1).max(128)).default([]),
  modelCaps: ModelCapsSchema.optional(),
  /** 家人可用的裸模型名单；默认全关 */
  familyModels: z.array(z.string().trim().min(1).max(128)).default([]),
  enabled: z.boolean().default(true),
});
export type ProviderCreateReq = z.infer<typeof ProviderCreateReqSchema>;

/** 模型服务商编辑入参（apiKey 留空表示保持数据库内原密文不变） */
export const ProviderUpdateReqSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  kind: ProviderKindSchema.optional(),
  baseUrl: z
    .string()
    .trim()
    .url('请输入合法的 HTTP/HTTPS 接口地址')
    .refine(
      (u) => u.startsWith('http://') || u.startsWith('https://'),
      '接口地址必须以 http:// 或 https:// 开头'
    )
    .optional(),
  apiKey: z.string().trim().max(512).optional(),
  models: z.array(z.string().trim().min(1).max(128)).optional(),
  modelCaps: ModelCapsSchema.optional(),
  /** 传入时整份覆盖家人可用名单；不传保持原值 */
  familyModels: z.array(z.string().trim().min(1).max(128)).optional(),
  enabled: z.boolean().optional(),
});
export type ProviderUpdateReq = z.infer<typeof ProviderUpdateReqSchema>;

/**
 * 拉取上游模型名（不落库）。
 * apiKey 留空时必须带已保存服务商的 providerId，由服务端解密库内密钥再请求。
 */
export const ProviderDiscoverModelsReqSchema = z
  .object({
    kind: ProviderKindSchema,
    baseUrl: z
      .string()
      .trim()
      .url('请输入合法的 HTTP/HTTPS 接口地址')
      .refine(
        (u) => u.startsWith('http://') || u.startsWith('https://'),
        '接口地址必须以 http:// 或 https:// 开头'
      ),
    apiKey: z.string().trim().max(512).optional(),
    providerId: UuidSchema.optional(),
  })
  .refine(
    (body) =>
      Boolean(body.apiKey && body.apiKey.length > 0) || Boolean(body.providerId),
    { message: '请先填写 API Key，或编辑已保存的服务商后再获取' }
  );
export type ProviderDiscoverModelsReq = z.infer<
  typeof ProviderDiscoverModelsReqSchema
>;

/** 上游 /v1/models 附带的模型元数据；读不到就留空，不按模型名猜 */
export interface ProviderModelMetadata {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  supportedParameters?: string[];
  metadataSource: 'upstream' | 'unknown';
}

/** 上游模型名拉取结果（尚未写入服务商配置） */
export interface ProviderDiscoverModelsResp {
  models: string[];
  truncated: boolean;
  metadata?: Record<string, ProviderModelMetadata>;
  /** 编辑已保存服务商时，本次同步合并后的能力表 */
  modelCaps?: ModelCaps;
  persisted?: boolean;
}

export const ModelProbeKindSchema = z.enum([
  'vision',
  'multimodal',
  'tool',
  'all',
]);
export type ModelProbeKind = z.infer<typeof ModelProbeKindSchema>;

/** 点某个模型名，测试它能不能看图。gpt-image 不会真的发测试图，只标成生图模型。 */
export const ProviderProbeModelReqSchema = ProviderDiscoverModelsReqSchema.and(
  z.object({
    model: z.string().trim().min(1, '请填写模型名').max(128),
    /** M1 B3：默认识图；tool/all 用于工具调用测试 */
    probe: ModelProbeKindSchema.optional(),
  })
);
export type ProviderProbeModelReq = z.infer<typeof ProviderProbeModelReqSchema>;

/** 单项能力测试结果（供设置页展示耗时、证据与失败原因） */
export interface ModelProbeResultDto {
  probe: 'vision' | 'tool';
  status: 'yes' | 'no' | 'error';
  latencyMs: number;
  evidence?: string;
  errorCode?: string;
  userMessage?: string;
}

export interface ProviderProbeModelResp {
  model: string;
  capability: ModelCapability;
  persisted: boolean;
  results: ModelProbeResultDto[];
}

/** 批量测试：按 modelIds 顺序串行，单次最多 20 个模型 */
export const ProviderProbeModelsReqSchema = z.object({
  providerId: UuidSchema,
  modelIds: z
    .array(z.string().trim().min(1, '模型名不能为空').max(128))
    .min(1, '至少选择一个模型')
    .max(20, '一次最多测试 20 个模型'),
  probe: ModelProbeKindSchema.optional(),
});
export type ProviderProbeModelsReq = z.infer<typeof ProviderProbeModelsReqSchema>;

export interface ProviderProbeModelsResp {
  items: ProviderProbeModelResp[];
  total: number;
  failed: number;
}

/** 手动填写上下文/最大输出（M1 B2）；留空按未知处理 */
export const ProviderModelCapNoteReqSchema = z.object({
  model: z.string().trim().min(1).max(128),
  contextWindow: z.number().int().min(1).max(100_000_000).optional(),
  maxOutputTokens: z.number().int().min(1).max(100_000_000).optional(),
});
export type ProviderModelCapNoteReq = z.infer<
  typeof ProviderModelCapNoteReqSchema
>;

/** 分层模型路由保存入参 */
export const ModelRouteUpsertReqSchema = z.object({
  purpose: ModelPurposeSchema,
  providerId: UuidSchema,
  modelName: z.string().trim().min(1, '请填写模型名').max(128),
  extraParams: z.record(z.unknown()).default({}),
});
export type ModelRouteUpsertReq = z.infer<typeof ModelRouteUpsertReqSchema>;

/** 助手新建/编辑入参 */
export const BotUpsertReqSchema = z.object({
  name: z.string().trim().min(1, '请填写助手名称').max(64, '助手名称最多 64 字'),
  roleDesc: z.string().trim().max(160).default(''),
  avatarColor: AvatarColorSchema.default('teal'),
  /** 内置机器人头像编号；不传或 null 时前端按助手名稳定挑选一款 */
  avatarId: BotAvatarIdSchema.nullable().optional(),
  systemPrompt: z.string().trim().min(1, '请填写助手人设指令').max(8000),
  visibility: BotVisibilitySchema,
  providerId: UuidSchema.nullable().optional(),
  modelName: z.string().trim().max(128).nullable().optional(),
  capabilities: z.record(z.unknown()).default({}),
});
export type BotUpsertReq = z.infer<typeof BotUpsertReqSchema>;

export const BotPatchReqSchema = BotUpsertReqSchema.partial();
export type BotPatchReq = z.infer<typeof BotPatchReqSchema>;

/** 创建单聊或群聊入参：单聊可选 1 个助手，或 1 组服务商 + 模型（裸模型） */
export const ConversationCreateReqSchema = z
  .object({
    kind: z.enum(['dm', 'group']),
    title: z.string().trim().min(1, '请填写会话名称').max(80).optional(),
    memberUserIds: z.array(UuidSchema).default([]),
    botIds: z.array(UuidSchema).default([]),
    /** 裸模型会话绑定的服务商；与 modelName 必须成对出现 */
    providerId: UuidSchema.optional(),
    modelName: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((body, ctx) => {
    const hasBot = body.botIds.length > 0;
    const hasBare = Boolean(body.providerId && body.modelName);
    if (body.kind === 'dm') {
      if (body.botIds.length > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '单聊仅支持选择 1 位助手',
          path: ['botIds'],
        });
      }
      if (hasBot === hasBare) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '单聊必须二选一：1 位助手，或 1 个裸模型',
          path: ['botIds'],
        });
      }
      if (body.providerId && !body.modelName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '选择裸模型时必须同时指定模型名',
          path: ['modelName'],
        });
      }
      if (body.modelName && !body.providerId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '选择裸模型时必须同时指定模型服务商',
          path: ['providerId'],
        });
      }
    } else {
      if (body.botIds.length < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '群聊至少选择 1 个 AI 助手',
          path: ['botIds'],
        });
      }
      if (body.providerId || body.modelName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '裸模型不能加入群聊',
          path: ['providerId'],
        });
      }
    }
  });
export type ConversationCreateReq = z.infer<typeof ConversationCreateReqSchema>;

/** 会话重命名入参（成功后锁定标题，不再被自动标题覆盖） */
export const ConversationRenameReqSchema = z.object({
  title: z.string().trim().min(1, '会话名称不能为空').max(80, '会话名称最多 80 字'),
});
export type ConversationRenameReq = z.infer<typeof ConversationRenameReqSchema>;

/** 会话置顶入参：置顶是每个用户自己的列表偏好，不影响其他家庭成员 */
export const ConversationPinReqSchema = z.object({
  pinned: z.boolean(),
});
export type ConversationPinReq = z.infer<typeof ConversationPinReqSchema>;

/** 会话置顶响应（pinned 为 false 时 pinnedAt 为 null） */
export interface ConversationPinResp {
  conversationId: string;
  pinnedAt: string | null;
}

/** 永久删除会话入参：必须显式确认，服务端仍会二次校验权限 */
export const ConversationPurgeReqSchema = z.object({
  confirm: z.literal(true),
});
export type ConversationPurgeReq = z.infer<typeof ConversationPurgeReqSchema>;

export interface ConversationPurgeResp {
  deletedId: string;
}

/** 发送聊天消息入参（空内容由业务层返回 400 EMPTY_CONTENT） */
export const SendMessageReqSchema = z.object({
  content: z.string(),
  clientMsgId: z.string().trim().min(1, '缺少幂等消息标识').max(64),
  mentionBotIds: z.array(UuidSchema).default([]),
  triggerCollab: z.boolean().default(false),
  images: z.array(ChatImageAttachmentSchema).max(3, '一次最多发送 3 张图片').optional(),
  pdfDraftId: UuidSchema.optional(),
});
export type SendMessageReq = z.infer<typeof SendMessageReqSchema>;

/** 模型服务商脱敏展示结构（绝不含 apiKey 明文与密文） */
export interface ProviderSummary {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKeyMask: string;
  models: string[];
  modelCaps: ModelCaps;
  /** 对家人开放的裸模型名单 */
  familyModels: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 分层模型路由展示结构 */
export interface ModelRouteDto {
  purpose: ModelPurpose;
  providerId: string;
  modelName: string;
  extraParams: Record<string, unknown>;
  updatedAt: string;
}

/** 助手展示结构 */
export interface BotDto {
  id: string;
  name: string;
  roleDesc: string;
  avatarColor: z.infer<typeof AvatarColorSchema>;
  /** 内置机器人头像编号；历史助手可能为空 */
  avatarId?: z.infer<typeof BotAvatarIdSchema> | null;
  systemPrompt: string;
  visibility: BotVisibility;
  providerId: string | null;
  modelName: string | null;
  capabilities: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** 会话成员摘要 */
export interface ConversationMemberSummary {
  memberType: 'user' | 'bot';
  id: string;
  name: string;
  avatarColor: string;
  /** 助手内置头像编号；用户成员为空 */
  avatarId?: z.infer<typeof BotAvatarIdSchema> | null;
  role?: 'owner' | 'family';
  visibility?: BotVisibility;
}

/** 会话展示结构 */
export interface ConversationDto {
  id: string;
  kind: 'dm' | 'group';
  title: string;
  createdBy: string;
  groupMode: GroupMode;
  coordinatorBotId: string | null;
  maxRounds: number;
  members: ConversationMemberSummary[];
  /** 裸模型会话绑定的服务商；助手会话为 null */
  providerId?: string | null;
  /** 裸模型会话绑定的模型名；助手会话为 null */
  modelName?: string | null;
  /** 标题来源：auto 可被自动标题覆盖，manual 手动改名后锁定 */
  titleSource?: 'auto' | 'manual';
  /** 当前用户自己的置顶时间；未查询置顶的接口会省略该字段 */
  pinnedAt?: string | null;
  /** 软归档时间；主列表为 null，已归档列表有值 */
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 新建会话选择器里的裸模型选项 */
export interface BareModelOption {
  providerId: string;
  providerName: string;
  modelName: string;
  /** 识图能力；untested / no 时前端禁用发图，服务端仍会二次拦截 */
  vision: 'yes' | 'no' | 'untested';
  imageGen: boolean;
}

/** 新建会话选择器数据：助手按当前角色过滤，裸模型按家人白名单过滤 */
export interface ConversationOptionsResp {
  bots: BotDto[];
  models: BareModelOption[];
}

/** 本地 PDF 的上传与只读提取状态，仅向草稿归属账号返回。 */
export type PdfReadStatus = 'uploading' | 'reading' | 'readable' | 'no_text' | 'unread';
export type PdfFailure = 'PDF_TOO_LARGE' | 'PDF_TOO_MANY_PAGES' | 'PDF_ENCRYPTED'
  | 'PDF_INVALID' | 'PDF_TIMEOUT' | 'PDF_INTERRUPTED' | 'PDF_BUSY';

export interface ChatPdfDraftDto {
  draftId: string;
  displayName: string;
  sizeBytes: number;
  pageCount: number | null;
  status: PdfReadStatus;
  truncated: boolean;
  expiresAt: string;
  failure: PdfFailure | null;
}

/** 已发送的消息卡片，只展示经过服务端投影的附件属性。 */
export interface ChatPdfCardDto {
  kind: 'pdf';
  source: 'local_upload';
  displayName: string;
  sizeBytes: number;
  pageCount: number;
  status: 'readable';
  truncated: boolean;
}

export const PDF_ONLY_PLACEHOLDER = '发送了一份 PDF';

export interface ChatPdfSendResult {
  userMessage: ChatMessageDto;
  deduplicated?: true;
  streamId?: string;
  collabRunId?: string;
}

/** 聊天消息展示结构 */
export interface ChatMessageDto {
  id: string;
  conversationId: string;
  senderType: 'user' | 'bot' | 'system';
  senderUserId: string | null;
  senderBotId: string | null;
  senderName?: string;
  content: string;
  mentions: string[];
  clientMsgId: string | null;
  meta: Record<string, unknown> & { pdf?: ChatPdfCardDto };
  createdAt: string;
}

/** 免费语音转文字响应结构（仅返回文字供确认，服务端绝不直接发消息） */
/** Chat 长对话压缩摘要（B1-1）；原始消息仍保留 */
export interface ChatConversationSummaryDto {
  conversationId: string;
  summary: string;
  coveredUntilMessageId: string | null;
  coveredUntilCreatedAt: string;
  coveredMessageCount: number;
  model: string | null;
  updatedAt: string;
}

/** Chat 历史检索命中项（B1-1） */
export interface ChatSearchHitDto {
  messageId: string;
  conversationId: string;
  conversationTitle: string;
  senderType: 'user' | 'bot' | 'system';
  senderName: string;
  content: string;
  snippet: string;
  createdAt: string;
}

/** 会话消息响应：摘要用于提示早期消息已压缩 */
export interface ChatMessagesResp {
  items: ChatMessageDto[];
  summary: ChatConversationSummaryDto | null;
}

/** B1-4：Chat 技能包（可审阅文本包） */
export interface ChatSkillPackDto {
  id: string;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  ownerOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

export const ChatSkillPackUpsertSchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(80),
  description: z.string().trim().max(240).default(''),
  content: z.string().trim().min(1, '请填写内容').max(20000),
  enabled: z.boolean().default(true),
  ownerOnly: z.boolean().default(true),
});
export type ChatSkillPackUpsert = z.infer<typeof ChatSkillPackUpsertSchema>;

/** B1-4：MCP 工具目录项（Streamable HTTP） */
export interface ChatMcpToolDto {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP annotations.readOnlyHint === true 时为 true；未声明按非只读处理 */
  readOnly: boolean;
}

export interface ChatMcpProbeResp {
  url: string;
  tools: ChatMcpToolDto[];
}

/** B1-4：Chat MCP 服务器配置（令牌只回显掩码） */
export interface ChatMcpServerDto {
  id: string;
  name: string;
  url: string;
  tokenMask: string | null;
  enabled: boolean;
  ownerOnly: boolean;
  allowedTools: string[];
  allowPrivateNetwork: boolean;
  tools: ChatMcpToolDto[];
  lastProbeAt: string | null;
  lastProbeStatus: 'never' | 'ok' | 'error';
  lastProbeError: string | null;
  createdAt: string;
  updatedAt: string;
}

const ChatMcpToolNameSchema = z.string().trim().min(1).max(200);

export const ChatMcpServerUpsertSchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(80),
  url: z.string().trim().url('请填写有效的 http(s) 地址').max(2048),
  token: z.string().trim().max(4096).optional(),
  clearToken: z.boolean().optional(),
  enabled: z.boolean().default(true),
  ownerOnly: z.boolean().default(true),
  allowedTools: z.array(ChatMcpToolNameSchema).max(100).default([]),
  allowPrivateNetwork: z.boolean().default(false),
});
export type ChatMcpServerUpsert = z.infer<typeof ChatMcpServerUpsertSchema>;

/** PATCH 不允许默认值覆盖未提交字段 */
export const ChatMcpServerPatchSchema = z.object({
  name: z.string().trim().min(1, '请填写名称').max(80).optional(),
  url: z.string().trim().url('请填写有效的 http(s) 地址').max(2048).optional(),
  token: z.string().trim().max(4096).optional(),
  clearToken: z.boolean().optional(),
  enabled: z.boolean().optional(),
  ownerOnly: z.boolean().optional(),
  allowedTools: z.array(ChatMcpToolNameSchema).max(100).optional(),
  allowPrivateNetwork: z.boolean().optional(),
});
export type ChatMcpServerPatch = z.infer<typeof ChatMcpServerPatchSchema>;

/** B1-4：Chat 工具调用状态（WS 事件与消息 meta 共用） */
export type ChatToolCallStatus =
  | 'running'
  | 'ok'
  | 'error'
  | 'timeout'
  | 'denied'
  | 'cancelled';

/** B1-4：Chat 工具调用摘要（刷新后由 meta.toolCalls 还原） */
export interface ChatToolCallInfo {
  callId: string;
  serverName: string;
  toolName: string;
  status: ChatToolCallStatus;
  durationMs?: number;
  resultPreview?: string;
  errorCode?: string;
  startedAt?: string;
}

export interface VoiceTranscribeResp {
  text: string;
}

/** 群聊沉默跳过标记：服务端拦截丢弃，绝不落库或推送到聊天画面 */
export const SILENT_SKIP_MARKER = '[[SILENT_SKIP]]';

/** 模式 B/C 默认最大连续协作轮数（主人可在 2~15 范围按群调整） */
export const DEFAULT_GROUP_MAX_ROUNDS: Record<GroupMode, number> = {
  A: 5,
  B: 5,
  C: 6,
};

/** 切换群聊协作模式与上限入参 */
export const GroupModePatchReqSchema = z.object({
  groupMode: GroupModeSchema,
  coordinatorBotId: UuidSchema.nullable().optional(),
  maxRounds: z
    .number()
    .int('最大轮数必须为整数')
    .min(2, '最大协作轮数不得低于 2 轮')
    .max(15, '最大协作轮数不得超过 15 轮')
    .optional(),
});
export type GroupModePatchReq = z.infer<typeof GroupModePatchReqSchema>;

/** 群聊协作运行态枚举 */
export const GroupCollabStatusSchema = z.enum([
  'running',
  'completed',
  'stopped',
  'max_rounds_reached',
  'failed',
]);
export type GroupCollabStatus = z.infer<typeof GroupCollabStatusSchema>;

/** 群聊协作实时进度载荷（WS: group.collab.state & REST 查询共用） */
export interface GroupCollabStateDto {
  conversationId: string;
  runId: string;
  mode: 'B' | 'C';
  status: GroupCollabStatus;
  currentRound: number;
  maxRounds: number;
  activeBotId: string | null;
  activeBotName: string | null;
}
