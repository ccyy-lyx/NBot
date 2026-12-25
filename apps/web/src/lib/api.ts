/**
 * 前端统一 HTTP API 客户端（apps/web）
 * 职责：自动附带 Bearer 令牌、30s 请求超时保护、401 过期自动续期单次重试、401 AUTH_REVOKED 触发下线，以及 403 无权态通知。
 */
import {
  ErrorCode,
  type AttentionAction,
  type ApiErrorBody,
  type ApiResponse,
  type AuthResp,
  type AuthorizedProjectCreateReq,
  type AuthorizedProjectDto,
  type BackupConfigDto,
  type BackupConfigReq,
  type BackupRestoreReq,
  type BackupRunDto,
  type RestoreRequestStatusDto,
  type BotDto,
  type BotPatchReq,
  type BotUpsertReq,
  type ChatPdfDraftDto,
  type ChatPdfSendResult,
  type ChatModelPriceDto,
  type ChatConversationSummaryDto,
  type ChatMessagesResp,
  type ChatSearchHitDto,
  type ChatSkillPackDto,
  type ChatSkillPackUpsert,
  type ChatMcpServerDto,
  type ChatMcpServerPatch,
  type ChatMcpServerUpsert,
  type CodeApprovalDecision,
  type CodeApprovalDto,
  type CodeAttentionCountsDto,
  type CodeAttentionGroupDto,
  type CodeAttentionListDto,
  type ChatUsageListDto,
  type ChatUsageStatsDto,
  type CodeAgentCapabilitiesDto,
  type CodeAgentActivityDto,
  type CodeAttachmentMetaDto,
  type CodeMessageDto,
  type CodeSendMessageQueuedDto,
  type CodeMcpAuditDto,
  type CodeMcpPolicyDto,
  type CodeMcpPolicyUpdateReq,
  type CodeMcpServerDto,
  type CodeModelPreferencesDto,
  type CodeModelPreferencesListDto,
  type CodeModelPreferencesUpdateReq,
  type CodePermissionRuleDto,
  type CodeQuestionAnswerReq,
  type CodeQuestionDto,
  type CodeQueuedSendDto,
  type CodeSendQueueDeleteDto,
  type CodeSendQueueListDto,
  type CodeRecoveryDto,
  type CodeSendMessageReq,
  type CodeSessionCreateReq,
  type CodeSessionDto,
  type CodeSessionSettingsReq,
  type CodeSessionContext,
  type CodeSessionStateDto,
  type CodeSessionSwitchAgentReq,
  type CodeStreamReplayDto,
  type CodeSubagentLineageDto,
  type CodeSubagentRunDto,
  type CodeWorktreeStatusDto,
  type CodeWorkspaceStatusDto,
  type ConversationCreateReq,
  type ConversationDto,
  type ConversationOptionsResp,
  type ConversationPinReq,
  type ConversationPinResp,
  type ConversationPurgeReq,
  type ConversationPurgeResp,
  type ConversationRenameReq,
  type ContextDeliveryDto,
  type ContextExclusionUpdate,
  type ContextPrefs,
  type CreateInviteReq,
  type GroupCollabStateDto,
  type GroupModePatchReq,
  type InjectWorkflowResp,
  type InviteSummary,
  type JoinInviteReq,
  type LoginReq,
  type MemberProfileDto,
  type MemberProfilePatchReq,
  type MemoryCreateReq,
  type MemoryDto,
  type MemoryTier,
  type MemoryUpdateReq,
  type ModelRouteDto,
  type ModelRouteUpsertReq,
  type NotifyChannelDto,
  type NotifyChannelUpsertReq,
  type BotScheduleDto,
  type BotScheduleUpsert,
  type ScheduleTargetDto,
  type SearchGrokDiscoverReq,
  type SearchHit,
  type SearchSettingsDto,
  type SearchSettingsUpdate,
  type ProviderCreateReq,
  type ProviderDiscoverModelsReq,
  type ProviderDiscoverModelsResp,
  type ProviderProbeModelReq,
  type ProviderProbeModelResp,
  type ProviderProbeModelsReq,
  type ProviderProbeModelsResp,
  type ProviderSummary,
  type ProviderUpdateReq,
  type RemoveMemberReq,
  type SendMessageReq,
  type SetupOwnerReq,
  type UserSummary,
  type VoiceTranscribeResp,
  type WorkflowBundleDto,
  type WorkflowUpgradeReport,
  type WorkerDeviceListResp,
  type WorkerDeviceStatus,
  WorkerDeviceListRespSchema,
  WorkerDeviceStatusSchema,
} from '@nbot/shared';

export type CodeSendMessageResult =
  | {
      message: CodeMessageDto;
      workflowSkill?: string;
      concurrentWarningCount: number;
      deduplicated?: boolean;
      contextDelivery?: ContextDeliveryDto;
    }
  | CodeSendMessageQueuedDto;

export type CodeAttentionView = 'all' | 'pending' | 'recent' | 'ignored';
export type CodeAttentionSummary = Pick<CodeAttentionListDto, 'revision' | 'quiet' | 'counts'>;
type AttentionPageQuery = { limit?: number; cursor?: string };
const attentionPath = '/api/v1/code/attention';

function attentionQuery(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `?${params}` : '';
}

const DEFAULT_TIMEOUT_MS = 30000;
const ATTENTION_REFRESH_PROTOCOL = 1 as const;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** S11：设备标识/目标节点标识统一为去空白后的小写完整 UUID；非法值本地拒绝且不发请求。 */
function normalizeRequiredWorkerTargetUuid(value: unknown, userMessage: string): string {
  if (typeof value !== 'string') {
    throw new ApiClientError(400, {
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Worker target identifier must be a UUID string',
      userMessage,
    });
  }
  const normalized = value.trim().toLowerCase();
  if (!UUID_PATTERN.test(normalized)) {
    throw new ApiClientError(400, {
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Worker target identifier must be a UUID string',
      userMessage,
    });
  }
  return normalized;
}

function invalidWorkerDevicePayloadError(): ApiClientError {
  return new ApiClientError(502, {
    code: ErrorCode.INTERNAL_ERROR,
    message: 'Worker device payload failed schema validation',
    userMessage: '中枢返回的设备状态无法识别，请稍后重试',
  });
}

type AccessTokenRefreshClaims = { sid: string; dataEpoch: string };

/** 仅解析当前访问令牌的声明供新协议续期随请求提交，不校验签名，由服务端权威核验。 */
function decodeAccessTokenRefreshClaims(token: string | null | undefined): AccessTokenRefreshClaims | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as { sid?: unknown; ep?: unknown };
    if (typeof payload.sid !== 'string' || typeof payload.ep !== 'string') return null;
    if (!UUID_PATTERN.test(payload.sid) || !UUID_PATTERN.test(payload.ep)) return null;
    return { sid: payload.sid.toLowerCase(), dataEpoch: payload.ep.toLowerCase() };
  } catch {
    return null;
  }
}

function normalizeQueueClaim(value: string | number | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** 仅读取访问令牌中的 sid/dataEpoch 供队列来源比对，不校验签名，不限制 ep 为 UUID。 */
function readOptionalTokenContextClaims(
  token: string | null | undefined
): { sid: string | null; dataEpoch: string | null } {
  if (!token) return { sid: null, dataEpoch: null };
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return { sid: null, dataEpoch: null };
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as { sid?: unknown; ep?: unknown };
    return {
      sid: typeof payload.sid === 'string' ? normalizeQueueClaim(payload.sid) : null,
      dataEpoch:
        typeof payload.ep === 'string' || (typeof payload.ep === 'number' && Number.isFinite(payload.ep))
          ? normalizeQueueClaim(payload.ep)
          : null,
    };
  } catch {
    return { sid: null, dataEpoch: null };
  }
}

export function isValidQueueRequestIdentity(
  identity: QueueRequestIdentity | null | undefined
): identity is QueueRequestIdentity {
  if (!identity || typeof identity !== 'object') return false;
  if (typeof identity.apiBase !== 'string') return false;
  if (!Number.isInteger(identity.serviceGeneration) || identity.serviceGeneration < 0) return false;
  if (typeof identity.loginInstanceId !== 'string' || !identity.loginInstanceId.trim()) return false;
  if (typeof identity.userId !== 'string' || !identity.userId.trim()) return false;
  if (typeof identity.role !== 'string' || !identity.role.trim()) return false;
  if (identity.sid !== undefined && (typeof identity.sid !== 'string' || !identity.sid.trim())) return false;
  if (
    identity.dataEpoch !== undefined &&
    !(
      (typeof identity.dataEpoch === 'string' && Boolean(identity.dataEpoch.trim())) ||
      (typeof identity.dataEpoch === 'number' && Number.isFinite(identity.dataEpoch))
    )
  ) {
    return false;
  }
  return true;
}

export function getQueueRequestIdentityKey(identity: QueueRequestIdentity): string {
  return JSON.stringify([
    identity.apiBase,
    identity.serviceGeneration,
    identity.loginInstanceId.trim(),
    identity.userId.trim(),
    identity.role.trim(),
    normalizeQueueClaim(identity.sid) ?? '',
    normalizeQueueClaim(identity.dataEpoch) ?? '',
  ]);
}

export function freezeQueueRequestIdentity(identity: QueueRequestIdentity): QueueRequestIdentity {
  const sid = normalizeQueueClaim(identity.sid);
  const dataEpoch = normalizeQueueClaim(identity.dataEpoch);
  return Object.freeze({
    apiBase: identity.apiBase,
    serviceGeneration: identity.serviceGeneration,
    loginInstanceId: identity.loginInstanceId.trim(),
    userId: identity.userId.trim(),
    role: identity.role.trim(),
    ...(sid !== null ? { sid } : {}),
    ...(dataEpoch !== null ? { dataEpoch } : {}),
  });
}

function createRefreshIntentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pdfDraftPath(conversationId: string, draftId: string): string {
  return `/api/v1/conversations/${conversationId}/pdf-drafts/${draftId}`;
}

function codeContextPath(sessionId: string): string {
  return `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/context`;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly userMessage: string;
  /** 写请求响应头已到但正文未完整读回：结果可能已提交，必须按未知回执只读核对。 */
  public readonly outcomeUnknown: boolean;
  /**
   * 部分 409 响应会在顶层附带结构化字段（如 LEGACY_PROJECT_CLAIMABLE 的原项目 projectId）；
   * 缺失时为 null，调用方必须同时核对状态码与 error.code 后才可使用。
   */
  public readonly projectId: string | null;

  constructor(
    status: number,
    body: ApiErrorBody,
    options?: { outcomeUnknown?: boolean; projectId?: string | null }
  ) {
    super(body.message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = body.code;
    this.userMessage = body.userMessage;
    this.outcomeUnknown = options?.outcomeUnknown === true;
    this.projectId =
      typeof options?.projectId === 'string' && options.projectId.trim()
        ? options.projectId.trim()
        : null;
  }
}

/** 旧命令行遗留工作区可接管标记（POST /api/v1/code/projects 命中同路径离线旧 CLI 项目时返回 409）。 */
export const LEGACY_PROJECT_CLAIMABLE_CODE = 'LEGACY_PROJECT_CLAIMABLE';

/** V5-WIN-02 r11（M3-SPEC-09）：401 自动续期重放被目标/许可守卫阻断时的明确错误码。 */
export const AUTH_REPLAY_BLOCKED_CODE = 'AUTH_REPLAY_BLOCKED';

/** 识别「401 续期成功但重放前目标/许可已变化」的明确阻断错误，调用方据此不重发、保留输入。 */
export function isAuthReplayBlockedError(error: unknown): error is ApiClientError {
  return error instanceof ApiClientError && error.code === AUTH_REPLAY_BLOCKED_CODE;
}

/** V5-WIN-02 r11：受目标门禁约束的写请求可在 401 续期后重放前同步复核同一目标与最新许可。 */
export interface AuthReplayGuardOptions {
  beforeAuthReplay?: () => boolean;
}

/**
 * V5-WIN-02：识别「旧命令行遗留同路径工作区可由目标电脑接管」的 409。
 * 仅当状态码 409、error.code 精确匹配且顶层携带非空 projectId 时返回该 ID，其余情况一律 null。
 */
export function legacyClaimableProjectId(error: unknown): string | null {
  if (!(error instanceof ApiClientError)) return null;
  if (error.status !== 409 || error.code !== LEGACY_PROJECT_CLAIMABLE_CODE) return null;
  return error.projectId;
}

/** S18：发送/决议冲突只返回固定中文反馈，页面随后按服务端资格重取。 */
export function codeActivityConflictMessage(error: ApiClientError): string | null {
  if (error.status !== 409) return null;
  if (error.code === 'PENDING_QUESTION') return '请先回答当前助手提问，新的任务暂未发送。';
  if (error.code === 'SESSION_BUSY') return '当前会话仍在处理上一项任务，请稍后重试。';
  return error.userMessage || '当前活动状态已变化，请重新读取后重试。';
}

export interface ApiHooks {
  getAccessToken: () => string | null;
  getRefreshToken?: () => string | null;
  getSessionGeneration?: () => number;
  /** 会话凭据实际绑定的服务地址、登录代与凭据快照；与当前服务不一致时发送前 fail closed。 */
  getCredentialOwnership?: () => CredentialOwnership | null;
  /** 凭据归属未知或失配时通知认证上下文清除旧归属，避免旧令牌被继续使用。 */
  onCredentialOwnershipInvalid?: () => void;
  /** 显式写请求携带的权限代冻结值；仅用于客户端提示界面，权威核对在服务端事务内完成。 */
  getPermissionGeneration?: () => string | null | undefined;
  /**
   * S11：当前桌面主窗口已确认的本机安装号（完整 UUID）。
   * 仅用于给目录授权等本机请求附带目标安装号；Web/手机端恒为 null，不触发任何本机代理行为。
   */
  getLocalWorkerInstallId?: () => string | null;
  /** 响应成功携带权限代水位时同步给认证上下文；原请求服务归属与令牌 sid/dataEpoch 随回调供单调校验。 */
  onAttentionContextObserved?: (data: unknown, context: AttentionObservationContext) => void;
  onTokensRefreshed?: (envelope: AuthRefreshEnvelope) => RefreshInstallResult | Promise<RefreshInstallResult>;
  onAuthRevoked?: (reason: string) => void;
  onForbidden?: (userMessage: string) => void;
}

export interface AttentionObservationContext {
  apiBase: string;
  serviceGeneration: number;
  /** 原请求访问令牌解析出的登录 sid 与数据代；缺失时不得采纳权限代水位。 */
  sid: string | null;
  dataEpoch: string | null;
}

/** S22：收件箱页面响应连同响应头页面凭证一起返回，供点击时冻结已显示 K 的分块证明。 */
export interface AttentionPageResult<T> {
  data: T;
  pageProof: string | null;
  pageProofExpiresAt: string | null;
}

/** S22：访问能力响应（S20 /visits/capability）；manualRead/automaticRead 分别声明能力状态。 */
export interface AttentionVisitCapability {
  manualRead: boolean;
  automaticRead: boolean;
  dataEpoch: string;
  permissionGeneration: string;
  intake: string;
  intakeExpiresAt: string;
  watermark?: string;
  watermarkSignature?: string;
  watermarkSnapshotAt?: string;
  watermarkValidUntil?: string;
}

/** S22：访问登记与批次回执的响应形状（S20 服务端契约，字段只读）。 */
export interface AttentionVisitDto {
  visitId: string;
  dataEpoch: string;
  entryId: string;
  entrySeq: string;
  sessionId: string;
  lowerRevision: string;
  upperRevision: string;
  queueState: string;
  sealed: boolean;
  scanDone: boolean;
  sealedAt: string | null;
  closedAt: string | null;
  intakeExpiresAt: string;
  executionExpiresAt: string;
  candidateDigest: string;
  candidateCount: number;
  candidateChunkCount: number;
  receivedChunkCount: number;
  scannedCount: number;
  remainingUnconfirmed: string;
  budgetExhausted: boolean;
}

export interface AttentionVisitBatchAccept {
  visitId: string;
  batchNo: number;
  commitPermit: string;
  expiresAt: string;
  visitQueueState: string;
}

export interface AttentionVisitPerItemResult {
  sourceEventId: string;
  kind: string;
  sourceId: string | null;
  outcome: 'eligible' | 'outside' | 'ambiguous';
  changed: boolean;
}

export interface AttentionVisitReadResult {
  visitId: string;
  batchNo: number;
  revision: string;
  changedIds: string[];
  counts: CodeAttentionCountsDto;
  perItemResult: AttentionVisitPerItemResult[];
  dataEpoch: string;
}

export interface AttentionVisitStatus extends AttentionVisitDto {
  totalBatches: number;
  batches: Array<{
    batchNo: number; state: string; resultRevision: string | null;
    resultSummary?: AttentionVisitReadResult;
    permitExpiresAt: string | null;
  }>;
  queue: {
    channels: number; instanceId: string; leaseTtlMs: number; activeSlices: number;
    globalActiveLeases: number; globalActiveChannels: number[]; channel: number | null;
    queuedAt: string; waitMs: number; sinceProgressMs: number; progressSteps: number;
    progressDue: boolean; diagnosticDue: boolean; stalled: boolean;
    blockedReason: string | null; remainingNotice: string | null;
  };
}

/** S22：浏览器端 SHA-256 十六进制实现（同步、不依赖 Web Crypto 可用性），用于 K 分块与清单摘要。 */
export function sha256Hex(value: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const point = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 0x3f), 0x80 | ((point >> 6) & 0x3f), 0x80 | (point & 0x3f));
        index += 1;
        continue;
      }
      bytes.push(0xef, 0xbf, 0xbd);
    } else if (code >= 0xd800 && code <= 0xdfff) bytes.push(0xef, 0xbf, 0xbd);
    else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  const length = bytes.length;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(length / 0x20000000);
  const low = (length << 3) >>> 0;
  bytes.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  bytes.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array<number>(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = ((bytes[offset + i * 4]! << 24) | (bytes[offset + i * 4 + 1]! << 16) |
        (bytes[offset + i * 4 + 2]! << 8) | bytes[offset + i * 4 + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + k[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0]! + a) >>> 0; state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0; state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0; state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0; state[7] = (state[7]! + h) >>> 0;
  }
  return state.map((part) => part.toString(16).padStart(8, '0')).join('');
}

/** 权限代水位采纳入口：只接受规范十进制并严格单调向前推进，迟到旧代绝不回退已知水位。 */
export function adoptPermissionGeneration(
  current: string | null | undefined,
  next: unknown
): string | null {
  if (!isCanonicalPermissionGeneration(next)) return current ?? null;
  if (typeof current !== 'string' || !isCanonicalPermissionGeneration(current)) return next;
  try {
    return BigInt(next) > BigInt(current) ? next : current;
  } catch {
    return current;
  }
}

/** 权限代只用规范十进制字符串逐字符比较，禁止前导零与兼容空白。 */
export function isCanonicalPermissionGeneration(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,24})$/.test(value);
}

/** 当前登录的续期结果已成功签发但本地持久化重试后仍失败：必须明确下线，不能假在线永久离线。 */
export const REFRESH_STORAGE_FAILURE_REASON = '本地会话存储失败，无法保存登录续期，已安全退出，请重新登录';
const ATTENTION_PROTOCOL_HEADER = 'x-nbot-attention-protocol';
const ATTENTION_PROTOCOL_VALUE = '1';
const ATTENTION_PERMISSION_GENERATION_STALE = 'ATTENTION_PERMISSION_GENERATION_STALE';

const API_BASE_STORAGE_KEY = 'nbot.apiBaseUrl';
const SERVICE_CHANGED_CODE = 'SERVICE_CHANGED';

/** 服务地址切换事件：同页写入与同源跨标签 storage 事件都经此同步通知。 */
export interface ApiBaseChange {
  previous: string;
  next: string;
  generation: number;
}
type ApiBaseListener = (change: ApiBaseChange) => void;

let apiBaseGeneration = 0;
let trackedApiBase: string | null = null;
let apiBaseStorageBound = false;
const apiBaseListeners = new Set<ApiBaseListener>();

/** 访问凭据归属快照：服务地址、服务代、登录代与凭据必须同源，发送前据此核对当前归属。 */
export interface CredentialOwnership {
  apiBase: string;
  serviceGeneration: number;
  sessionGeneration: number;
  token: string;
  refreshToken: string | null;
  loginInstanceId?: string;
  userId?: string;
  role?: UserSummary['role'];
  sid?: string | null;
  dataEpoch?: string | null;
  credentialRevision?: number;
}

/** 私有队列读写的可证明来源身份；切服/失权/重登/换代后不可沿用旧值。 */
export interface QueueRequestIdentity {
  apiBase: string;
  serviceGeneration: number;
  loginInstanceId: string;
  userId: string;
  role: string;
  sid?: string;
  dataEpoch?: number | string;
}

/** 认证响应目标归属封套：实际确定请求目标时冻结，直达安装边界。 */
export interface AuthResponseOrigin {
  apiBase: string;
  serviceGeneration: number;
}

/** 续期响应来源封套：另携原登录实例、账号/角色、已知 sid/dataEpoch 与原凭据版本。 */
export interface AuthRefreshOrigin extends AuthResponseOrigin {
  loginInstanceId: string;
  userId: string;
  role: UserSummary['role'];
  sid: string | null;
  dataEpoch: string | null;
  credentialRevision: number;
  sessionGeneration: number;
}

export interface AuthResponseEnvelope {
  kind: 'setup' | 'login' | 'join';
  auth: AuthResp;
  origin: AuthResponseOrigin;
}

export interface AuthRefreshEnvelope {
  kind: 'refresh';
  auth: AuthResp;
  origin: AuthRefreshOrigin;
}

export type AnyAuthEnvelope = AuthResponseEnvelope | AuthRefreshEnvelope;

/** 供分册 B（M2-BIZ-32）零耦合对接的来源身份快照。 */
export interface AuthRequestIdentity {
  apiBase: string;
  serviceGeneration: number;
  loginInstanceId: string;
  userId: string;
  role: UserSummary['role'];
  sid: string | null;
  dataEpoch: string | null;
  credentialRevision: number;
}

export type RefreshInstallResult = 'installed' | 'reused' | 'stale' | 'revoked' | 'storage_failed' | boolean | void;

type SessionIdentity = { token: string; generation: number; apiBase: string; serviceGeneration: number };
export type RequestIdentity = SessionIdentity;
type RefreshOutcome =
  | { status: 'ok'; identity: SessionIdentity | null }
  | { status: 'revoked' | 'failed' | 'stale' | 'storage_failed' };

export function normalizeApiBase(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidUserRole(value: unknown): value is UserSummary['role'] {
  return value === 'owner' || value === 'family';
}

function readStoredApiBase(): string {
  try {
    return normalizeApiBase(window.localStorage.getItem(API_BASE_STORAGE_KEY) ?? '');
  } catch {
    return '';
  }
}

/** 读取云端 Hub 基地址（网页同源部署为空串，桌面/安卓端可配置远端地址） */
export function getApiBaseUrl(): string {
  return readStoredApiBase();
}

/** 当前服务归属代际；地址每变化一次递增，旧地址在途响应/刷新/重放按此失效。 */
export function getApiBaseGeneration(): number {
  return apiBaseGeneration;
}

/** 与 IndexedDB 事务已提交的 serviceGeneration 对齐，只允许单调向前推进。 */
export function syncApiBaseGeneration(persistedGeneration: number): number {
  if (Number.isInteger(persistedGeneration) && persistedGeneration > apiBaseGeneration) {
    apiBaseGeneration = persistedGeneration;
  }
  return apiBaseGeneration;
}

function notifyApiBaseChange(previous: string, next: string): void {
  if (previous === next) return;
  apiBaseGeneration += 1;
  const change: ApiBaseChange = { previous, next, generation: apiBaseGeneration };
  for (const listener of [...apiBaseListeners]) {
    try {
      listener(change);
    } catch {
      // 单个订阅方异常不能阻断其他归属失效处理
    }
  }
}

function handleApiBaseStorage(event: StorageEvent): void {
  if (event.key !== API_BASE_STORAGE_KEY && event.key !== null) return;
  const current = readStoredApiBase();
  const previous = trackedApiBase ?? current;
  if (previous === current) return;
  trackedApiBase = current;
  notifyApiBaseChange(previous, current);
}

/** 订阅服务地址切换（同页 setApiBaseUrl 同步触发；跨标签 storage 事件同步触发）。 */
export function subscribeApiBaseChange(listener: ApiBaseListener): () => void {
  if (trackedApiBase === null) trackedApiBase = readStoredApiBase();
  apiBaseListeners.add(listener);
  if (!apiBaseStorageBound && typeof window !== 'undefined') {
    window.addEventListener('storage', handleApiBaseStorage);
    apiBaseStorageBound = true;
  }
  return () => {
    apiBaseListeners.delete(listener);
    if (apiBaseListeners.size === 0 && apiBaseStorageBound && typeof window !== 'undefined') {
      window.removeEventListener('storage', handleApiBaseStorage);
      apiBaseStorageBound = false;
      // 无订阅者时清空跟踪值，下一次订阅重新从共享存储建立起点，避免旧测试或旧页面残留地址。
      trackedApiBase = null;
    }
  };
}

export function setApiBaseUrl(url: string): void {
  const previous = readStoredApiBase();
  try {
    const clean = normalizeApiBase(url);
    if (!clean) {
      window.localStorage.removeItem(API_BASE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(API_BASE_STORAGE_KEY, clean);
    }
  } catch {
    // 忽略受限存储环境
  }
  const next = readStoredApiBase();
  if (trackedApiBase === null) trackedApiBase = previous;
  if (previous !== next) {
    trackedApiBase = next;
    notifyApiBaseChange(previous, next);
  }
}

/** R8-BIZ-5：项目删除/撤权查询结果，与后端 GET /api/v1/code/projects/:id/revocation 契约一致。 */
export interface ProjectRevocationStatus {
  deleted: boolean;
  workerCleanupPending: boolean;
}

const PROJECT_REVOCATION_RECONCILE_TIMEOUT_MS = 5000;

function parseAuthorizedProjectDeleteResult(
  requestedId: string,
  data: unknown
): { deletedId: string; workerCleanupPending?: boolean } | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { deletedId?: unknown; workerCleanupPending?: unknown };
  if (typeof record.deletedId !== 'string') return null;
  const deletedId = record.deletedId.trim();
  if (!deletedId || deletedId.toLowerCase() !== requestedId.trim().toLowerCase()) return null;
  if (record.workerCleanupPending !== undefined && typeof record.workerCleanupPending !== 'boolean') return null;
  return record.workerCleanupPending === true
    ? { deletedId: requestedId, workerCleanupPending: true }
    : { deletedId: requestedId };
}

function parseProjectRevocationStatus(data: unknown): ProjectRevocationStatus | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { deleted?: unknown; workerCleanupPending?: unknown };
  if (typeof record.deleted !== 'boolean' || typeof record.workerCleanupPending !== 'boolean') return null;
  return { deleted: record.deleted, workerCleanupPending: record.workerCleanupPending };
}

/** 仅断网/超时(status 0)与网关 502/504 可能已在服务端提交；明确 4xx 及其他状态必须原样上抛。 */
function isPossiblyCommittedProjectDeleteError(error: unknown): error is ApiClientError {
  return error instanceof ApiClientError && (error.status === 0 || error.status === 502 || error.status === 504);
}

/**
 * R8-BIZ-5：项目删除首次对账未确认时的结构化错误。
 * `deleted` 为 false 表示服务端确认项目仍未删除；为 null 表示核对暂不可用、结果未知。
 */
export class ProjectDeleteUnconfirmedError extends ApiClientError {
  public readonly projectId: string;
  public readonly deleted: boolean | null;
  public readonly workerCleanupPending: boolean | null;

  constructor(
    projectId: string,
    deleted: boolean | null,
    workerCleanupPending: boolean | null,
    userMessage: string
  ) {
    super(0, {
      code: ErrorCode.INTERNAL_ERROR,
      message: deleted === false
        ? 'Project revocation confirmed no deletion'
        : 'Project revocation outcome is pending verification',
      userMessage,
    });
    this.name = 'ProjectDeleteUnconfirmedError';
    this.projectId = projectId;
    this.deleted = deleted;
    this.workerCleanupPending = workerCleanupPending;
  }
}

export class NBotApiClient {
  private readonly hooks: ApiHooks;
  private refreshingPromise: Promise<RefreshOutcome> | null = null;
  private refreshingOrigin: SessionIdentity | null | undefined;
  /** 当前服务归属下的在途请求控制器；地址切换时同步中止并作废旧归属。 */
  private readonly inflight = new Set<AbortController>();
  /** 仅记录本客户端刷新产生的后代身份，用来区分同登录续期与显式重新登录。 */
  private refreshLineage: Array<{ from: SessionIdentity | null; to: SessionIdentity | null }> = [];
  /** 同一原操作续期复用的稳定意图；换登录、退出、新代或令牌更新后重新生成。 */
  private refreshIntent: {
    token: string;
    generation: number;
    sid: string;
    dataEpoch: string;
    intentId: string;
  } | null = null;

  constructor(hooks: ApiHooks) {
    this.hooks = hooks;
  }

  /** 服务地址切换时同步中止旧地址在途请求并清空续期/重放血统，旧结果不得影响新身份。 */
  public resetForServiceChange(): void {
    for (const controller of this.inflight) {
      try {
        controller.abort();
      } catch {
        // 忽略已中止
      }
    }
    this.inflight.clear();
    this.refreshingPromise = null;
    this.refreshingOrigin = undefined;
    this.refreshLineage = [];
    this.refreshIntent = null;
  }

  private isServiceScopeCurrent(base: string, serviceGeneration: number): boolean {
    return getApiBaseUrl() === base && apiBaseGeneration === serviceGeneration;
  }

  private matchesQueueIdentityOwnership(
    expected: QueueRequestIdentity,
    ownership: CredentialOwnership | null,
    currentToken: string | null
  ): boolean {
    if (!isValidQueueRequestIdentity(expected) || !currentToken || !ownership) return false;
    if (ownership.token !== currentToken) return false;
    if (ownership.sessionGeneration !== (this.hooks.getSessionGeneration?.() ?? 0)) return false;
    if (ownership.apiBase !== expected.apiBase) return false;
    if (ownership.serviceGeneration !== expected.serviceGeneration) return false;
    if (!this.isServiceScopeCurrent(expected.apiBase, expected.serviceGeneration)) return false;
    if (typeof ownership.loginInstanceId !== 'string' || ownership.loginInstanceId.trim() !== expected.loginInstanceId.trim()) {
      return false;
    }
    if (typeof ownership.userId !== 'string' || ownership.userId.trim() !== expected.userId.trim()) return false;
    if (typeof ownership.role !== 'string' || ownership.role.trim() !== expected.role.trim()) return false;

    const tokenClaims = readOptionalTokenContextClaims(currentToken);
    const expectedSid = normalizeQueueClaim(expected.sid);
    const currentSid = normalizeQueueClaim(ownership.sid ?? tokenClaims.sid);
    // 已知 sid 必须一致；无 sid 仅允许在已证明同一 loginInstanceId 上沿 DR-04 引导绑定首个 sid。
    if (expectedSid !== null && currentSid !== expectedSid) return false;

    const expectedEpoch = normalizeQueueClaim(expected.dataEpoch);
    const currentEpoch = normalizeQueueClaim(ownership.dataEpoch ?? tokenClaims.dataEpoch);
    if (expectedEpoch !== null && currentEpoch !== expectedEpoch) return false;
    if (expectedEpoch === null && currentEpoch !== null) return false;
    return true;
  }

  /** 仅在会话目录/原卡被接受、用户操作发起或 WS 订阅建立时冻结当前已证队列身份。 */
  public captureQueueRequestIdentity(): QueueRequestIdentity | null {
    const token = this.hooks.getAccessToken();
    const ownership = this.hooks.getCredentialOwnership?.() ?? null;
    if (!token || !ownership) return null;
    if (
      ownership.token !== token ||
      ownership.sessionGeneration !== (this.hooks.getSessionGeneration?.() ?? 0) ||
      !this.isServiceScopeCurrent(ownership.apiBase, ownership.serviceGeneration)
    ) {
      return null;
    }
    if (
      typeof ownership.loginInstanceId !== 'string' || !ownership.loginInstanceId.trim() ||
      typeof ownership.userId !== 'string' || !ownership.userId.trim() ||
      typeof ownership.role !== 'string' || !ownership.role.trim()
    ) {
      return null;
    }
    const tokenClaims = readOptionalTokenContextClaims(token);
    const sid = normalizeQueueClaim(ownership.sid ?? tokenClaims.sid);
    const dataEpoch = normalizeQueueClaim(ownership.dataEpoch ?? tokenClaims.dataEpoch);
    return freezeQueueRequestIdentity({
      apiBase: ownership.apiBase,
      serviceGeneration: ownership.serviceGeneration,
      loginInstanceId: ownership.loginInstanceId.trim(),
      userId: ownership.userId.trim(),
      role: ownership.role.trim(),
      ...(sid !== null ? { sid } : {}),
      ...(dataEpoch !== null ? { dataEpoch } : {}),
    });
  }

  /** 校验既定队列来源是否仍归属当前服务、登录实例、账号、角色、sid 与数据代。 */
  public isQueueRequestIdentityCurrent(identity: QueueRequestIdentity | null | undefined): boolean {
    if (!isValidQueueRequestIdentity(identity)) return false;
    return this.matchesQueueIdentityOwnership(
      identity,
      this.hooks.getCredentialOwnership?.() ?? null,
      this.hooks.getAccessToken()
    );
  }

  private assertQueueRequestIdentityCurrent(
    identity: QueueRequestIdentity | null | undefined
  ): asserts identity is QueueRequestIdentity {
    if (!isValidQueueRequestIdentity(identity)) throw this.authChangedError();
    if (!this.isServiceScopeCurrent(identity.apiBase, identity.serviceGeneration)) {
      throw this.serviceChangedError();
    }
    if (
      !this.matchesQueueIdentityOwnership(
        identity,
        this.hooks.getCredentialOwnership?.() ?? null,
        this.hooks.getAccessToken()
      )
    ) {
      throw this.authChangedError();
    }
  }

  private serviceChangedError(): ApiClientError {
    return new ApiClientError(0, {
      code: SERVICE_CHANGED_CODE,
      message: 'Service address changed',
      userMessage: '服务地址已切换，请重新登录',
    });
  }

  private authChangedError(): ApiClientError {
    return new ApiClientError(401, {
      code: ErrorCode.UNAUTHORIZED,
      message: 'Credential ownership changed',
      userMessage: '登录状态已变化，请重新进入会话',
    });
  }

  /** 正常新协议续期从当前访问令牌声明读取同登录同代信息；旧令牌无声明时保留旧协议引导请求。 */
  private buildRefreshRequestBody(refreshToken: string, origin: SessionIdentity | null): Record<string, unknown> {
    const claims = decodeAccessTokenRefreshClaims(origin?.token);
    if (!origin || !claims) {
      this.refreshIntent = null;
      return { refreshToken };
    }
    if (
      !this.refreshIntent ||
      this.refreshIntent.token !== origin.token ||
      this.refreshIntent.generation !== origin.generation ||
      this.refreshIntent.sid !== claims.sid ||
      this.refreshIntent.dataEpoch !== claims.dataEpoch
    ) {
      this.refreshIntent = {
        token: origin.token,
        generation: origin.generation,
        sid: claims.sid,
        dataEpoch: claims.dataEpoch,
        intentId: createRefreshIntentId(),
      };
    }
    return {
      refreshToken,
      refreshProtocol: ATTENTION_REFRESH_PROTOCOL,
      sid: claims.sid,
      dataEpoch: claims.dataEpoch,
      intentId: this.refreshIntent.intentId,
    };
  }

  /** 从当前会话归属构建不可篡改的续期来源封套；缺失任一必备字段时 fail closed 返回 null。 */
  private buildRefreshOrigin(origin: SessionIdentity | null): AuthRefreshOrigin | null {
    if (!origin || !this.hooks.getCredentialOwnership) return null;
    const ownership = this.hooks.getCredentialOwnership();
    if (
      !ownership ||
      ownership.apiBase !== origin.apiBase ||
      ownership.serviceGeneration !== origin.serviceGeneration ||
      ownership.token !== origin.token ||
      ownership.sessionGeneration !== origin.generation ||
      !isNonEmptyString(ownership.loginInstanceId) ||
      !isNonEmptyString(ownership.userId) ||
      !isValidUserRole(ownership.role) ||
      typeof ownership.credentialRevision !== 'number' ||
      !Number.isInteger(ownership.credentialRevision) ||
      ownership.credentialRevision < 1
    ) {
      return null;
    }
    const claims = decodeAccessTokenRefreshClaims(origin.token);
    return {
      apiBase: ownership.apiBase,
      serviceGeneration: ownership.serviceGeneration,
      loginInstanceId: ownership.loginInstanceId,
      userId: ownership.userId,
      role: ownership.role,
      sid: ownership.sid !== undefined ? ownership.sid : (claims?.sid ?? null),
      dataEpoch: ownership.dataEpoch !== undefined ? ownership.dataEpoch : (claims?.dataEpoch ?? null),
      credentialRevision: ownership.credentialRevision,
      sessionGeneration: ownership.sessionGeneration,
    };
  }

  /** 冻结本次访问的服务地址、登录代际与凭据归属；令牌只在内存使用，不写入持久化或日志。 */
  public captureRequestIdentity(): SessionIdentity | null {
    const token = this.hooks.getAccessToken();
    if (!token) return null;
    if (this.hooks.getCredentialOwnership) {
      const ownership = this.hooks.getCredentialOwnership();
      const generation = this.hooks.getSessionGeneration?.() ?? 0;
      if (
        !ownership ||
        ownership.token !== token ||
        ownership.sessionGeneration !== generation ||
        !this.isServiceScopeCurrent(ownership.apiBase, ownership.serviceGeneration)
      ) {
        this.hooks.onCredentialOwnershipInvalid?.();
        return null;
      }
      return {
        token,
        generation: ownership.sessionGeneration,
        apiBase: ownership.apiBase,
        serviceGeneration: ownership.serviceGeneration,
      };
    }
    // 直接构造客户端的旧调用方没有归属钩子时，按调用瞬间的同源地址与令牌冻结身份。
    return {
      token,
      generation: this.hooks.getSessionGeneration?.() ?? 0,
      apiBase: getApiBaseUrl(),
      serviceGeneration: apiBaseGeneration,
    };
  }

  private matchesCurrentRequestIdentity(identity: SessionIdentity | null): boolean {
    if (!identity) return false;
    if (this.hooks.getAccessToken() !== identity.token) return false;
    if ((this.hooks.getSessionGeneration?.() ?? 0) !== identity.generation) return false;
    if (!this.isServiceScopeCurrent(identity.apiBase, identity.serviceGeneration)) return false;
    if (this.hooks.getCredentialOwnership) {
      const ownership = this.hooks.getCredentialOwnership();
      if (
        !ownership ||
        ownership.token !== identity.token ||
        ownership.sessionGeneration !== identity.generation ||
        ownership.apiBase !== identity.apiBase ||
        ownership.serviceGeneration !== identity.serviceGeneration
      ) {
        return false;
      }
    }
    return true;
  }

  /** 同一登录经本客户端有界续期得到的后代仍属于原请求归属；显式重登、换号、退出或切服不产生血缘边。 */
  private refreshedDescendantIdentity(identity: SessionIdentity | null): SessionIdentity | null {
    let candidate = identity;
    for (let depth = 0; depth < 8; depth += 1) {
      const edge = [...this.refreshLineage].reverse().find((item) => this.sameIdentity(item.from, candidate));
      if (!edge) return null;
      candidate = edge.to;
      if (candidate && this.matchesCurrentRequestIdentity(candidate)) return candidate;
    }
    return null;
  }

  public isRequestIdentityCurrent(identity: SessionIdentity | null): boolean {
    if (this.matchesCurrentRequestIdentity(identity)) return true;
    return this.refreshedDescendantIdentity(identity) !== null;
  }

  /** 发送时的登录会话是否仍是当前会话；续期来源核对只认严格同令牌同代，防止旧 401 再触发第二次续期。 */
  private isOriginSessionCurrent(identity: SessionIdentity | null, base?: string, serviceGeneration?: number): boolean {
    if (identity) return this.matchesCurrentRequestIdentity(identity);
    if (this.hooks.getAccessToken()) return false;
    return base === undefined || serviceGeneration === undefined ||
      this.isServiceScopeCurrent(base, serviceGeneration);
  }

  private sameIdentity(a: SessionIdentity | null, b: SessionIdentity | null): boolean {
    if (!a || !b) return a === b;
    return a.token === b.token && a.generation === b.generation && a.apiBase === b.apiBase &&
      a.serviceGeneration === b.serviceGeneration;
  }

  private rememberRefresh(from: SessionIdentity | null, to: SessionIdentity | null): void {
    this.refreshLineage.push({ from, to });
    if (this.refreshLineage.length > 8) this.refreshLineage.shift();
  }

  /** 当前会话若是原发送会话经本客户端刷新得到的后代，返回可用于重放的会话身份。 */
  private refreshedReplayIdentity(origin: SessionIdentity | null): { identity: SessionIdentity | null } | null {
    const identity = this.refreshedDescendantIdentity(origin);
    return identity ? { identity } : null;
  }

  /** 防止旧访问在自动续期或账号切换后借新账号重放；发送前仍要求严格同令牌同代，旧身份不得带旧授权头发新请求。 */
  private requestIdentityOptions(identity?: SessionIdentity) {
    if (!identity) return {};
    if (!this.matchesCurrentRequestIdentity(identity)) {
      throw new ApiClientError(401, {
        code: ErrorCode.UNAUTHORIZED,
        message: 'Session changed',
        userMessage: '登录状态已变化，请重新进入会话',
      });
    }
    // 不设置 skipRefresh：计数、分页、手动标读、忽略/撤销走同一登录一次合并续期与原意图补送通道。
    return { headers: { Authorization: `Bearer ${identity.token}` } };
  }

  /** 新版收件箱三路 GET 初发与续期补送都显式声明协议头；旧端标记下仍读当前权威视图。 */
  private attentionReadOptions(identity?: SessionIdentity): RequestInit {
    const base = this.requestIdentityOptions(identity);
    const baseHeaders = (base as { headers?: Record<string, string> }).headers ?? {};
    return { ...base, headers: { ...baseHeaders, [ATTENTION_PROTOCOL_HEADER]: ATTENTION_PROTOCOL_VALUE } };
  }

  /**
   * S22 访问链路身份门：点击冻结的登录身份必须仍是当前登录，或本客户端同登录有界续期得到的后代；
   * 续期后代沿用当前令牌发出（不携带旧令牌），其它换号/重登/切服/失权一律拒绝。
   */
  private visitIdentityOptions(identity?: SessionIdentity): RequestInit {
    if (!identity) return {};
    if (!this.isRequestIdentityCurrent(identity)) {
      throw new ApiClientError(401, {
        code: ErrorCode.UNAUTHORIZED,
        message: 'Session changed',
        userMessage: '登录状态已变化，请重新进入会话',
      });
    }
    return { headers: { [ATTENTION_PROTOCOL_HEADER]: ATTENTION_PROTOCOL_VALUE } };
  }

  /** 补送前核对原操作冻结的权限代是否仍是页面当前已证值；页面尚未观察到新代时交给服务端写门裁决。 */
  private permissionGenerationStillMatches(frozen: string): boolean {
    const read = this.hooks.getPermissionGeneration;
    if (typeof read !== 'function') return false;
    return read() === frozen;
  }

  private stalePermissionGenerationError(): ApiClientError {
    return new ApiClientError(409, {
      code: ATTENTION_PERMISSION_GENERATION_STALE,
      message: 'Attention permission generation is stale',
      userMessage: '当前权限已变化，请重新打开页面或重新登录',
    });
  }

  /** WS 鉴权自然过期（4002）时按当前会话身份触发一次合并续期，不携带业务请求。 */
  public async refreshAccessToken(): Promise<'ok' | 'revoked' | 'failed' | 'stale' | 'storage_failed'> {
    const origin = this.captureRequestIdentity();
    if (!origin) return 'stale';
    const outcome = await this.tryRefreshOnce(origin, origin.apiBase, origin.serviceGeneration);
    return outcome.status;
  }

  /** 内部统一请求实现：在实际确定请求目标时冻结 { apiBase, serviceGeneration } 并贯穿正文读取。 */
  private async requestWithOrigin<T>(
    path: string,
    init: RequestInit & {
      timeoutMs?: number;
      skipRefresh?: boolean;
      notifyForbidden?: boolean;
      expectedOwnership?: CredentialOwnership | null;
      expectedOrigin?: AuthResponseOrigin | null;
      expectedQueueIdentity?: QueueRequestIdentity | null;
      frozenPermissionGeneration?: string;
      beforeAuthReplay?: () => boolean;
    } = {}
  ): Promise<{ data: T; origin: AuthResponseOrigin; pageProof: string | null; pageProofExpiresAt: string | null }> {
    const {
      timeoutMs = DEFAULT_TIMEOUT_MS,
      skipRefresh = false,
      notifyForbidden = true,
      expectedOwnership = null,
      expectedOrigin = null,
      expectedQueueIdentity = null,
      frozenPermissionGeneration,
      beforeAuthReplay,
      ...fetchInit
    } = init;
    const headers = new Headers(fetchInit.headers);
    const explicitAuthorization = headers.get('Authorization');
    const tokenBefore = this.hooks.getAccessToken();
    let base: string;
    let serviceGeneration: number;
    let requestIdentity: SessionIdentity | null = null;

    if (expectedQueueIdentity) {
      // 私有队列请求禁止匿名回落：必须在发出前证明原来源仍为当前登录，并冻结 URL 目标。
      this.assertQueueRequestIdentityCurrent(expectedQueueIdentity);
      requestIdentity = this.captureRequestIdentity();
      if (
        !requestIdentity ||
        requestIdentity.apiBase !== expectedQueueIdentity.apiBase ||
        requestIdentity.serviceGeneration !== expectedQueueIdentity.serviceGeneration
      ) {
        throw this.authChangedError();
      }
      base = expectedQueueIdentity.apiBase;
      serviceGeneration = expectedQueueIdentity.serviceGeneration;
      if (explicitAuthorization) {
        if (explicitAuthorization !== `Bearer ${requestIdentity.token}`) {
          throw this.authChangedError();
        }
      } else {
        headers.set('Authorization', `Bearer ${requestIdentity.token}`);
      }
    } else if (expectedOwnership) {
      // 主动登出等已清理本地态的请求只允许发往原归属地址，服务已切换则直接拒绝。
      base = expectedOwnership.apiBase;
      serviceGeneration = expectedOwnership.serviceGeneration;
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
        throw this.serviceChangedError();
      }
      if (explicitAuthorization) {
        throw this.authChangedError();
      }
    } else if (tokenBefore) {
      requestIdentity = this.captureRequestIdentity();
      if (!requestIdentity) {
        throw this.authChangedError();
      }
      base = requestIdentity.apiBase;
      serviceGeneration = requestIdentity.serviceGeneration;
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
        throw this.serviceChangedError();
      }
      if (explicitAuthorization) {
        if (explicitAuthorization !== `Bearer ${requestIdentity.token}`) {
          throw this.authChangedError();
        }
      } else {
        headers.set('Authorization', `Bearer ${requestIdentity.token}`);
      }
    } else {
      if (explicitAuthorization) {
        // 无当前凭据归属时不得携带任何显式旧授权头发送。
        this.hooks.onCredentialOwnershipInvalid?.();
        throw this.authChangedError();
      }
      base = getApiBaseUrl();
      serviceGeneration = apiBaseGeneration;
    }
    if (expectedOrigin && (base !== expectedOrigin.apiBase || serviceGeneration !== expectedOrigin.serviceGeneration)) {
      throw this.serviceChangedError();
    }
    if (
      fetchInit.body &&
      !(fetchInit.body instanceof FormData) &&
      !headers.has('Content-Type')
    ) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    this.inflight.add(controller);
    const externalSignal = fetchInit.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const isWriteRequest = !['GET', 'HEAD'].includes(String(fetchInit.method ?? 'GET').toUpperCase());

    let res: Response | null = null;
    let payload: ApiResponse<T> | null = null;
    try {
      try {
        res = await fetch(`${base}${path}`, {
          ...fetchInit,
          headers,
          signal: controller.signal,
        });
      } catch (err) {
        if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
          throw this.serviceChangedError();
        }
        const aborted = controller.signal.aborted || (err as { name?: string })?.name === 'AbortError';
        throw new ApiClientError(0, {
          code: ErrorCode.INTERNAL_ERROR,
          message: aborted ? 'Request timed out or aborted' : String(err),
          userMessage: aborted
            ? '请求超时，请检查网络后重试'
            : '网络不太顺畅，请稍后再试',
        });
      }

      // 旧服务地址的响应（含 401/403/续期结果）在进入任何状态前按发出时归属丢弃。
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
        throw this.serviceChangedError();
      }

      // 响应体完整读完前，超时、外部中止与在途登记都保持有效，切服可立即取消慢正文读取。
      try {
        payload = (await res.json()) as ApiResponse<T>;
      } catch (err) {
        if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
          throw this.serviceChangedError();
        }
        const aborted = controller.signal.aborted || (err as { name?: string })?.name === 'AbortError';
        if (aborted) {
          throw new ApiClientError(0, {
            code: ErrorCode.INTERNAL_ERROR,
            message: 'Request timed out or aborted',
            userMessage: '请求超时，请检查网络后重试',
          });
        }
        // 写请求 HTTP 2xx 响应头已到但 JSON 正文断流/截断时，服务端可能已经提交，必须按结果未知处理。
        if (isWriteRequest && res.ok) {
          throw new ApiClientError(0, {
            code: ErrorCode.INTERNAL_ERROR,
            message: 'Response body interrupted before completion',
            userMessage: '网络不太顺畅，请稍后再试',
          }, { outcomeUnknown: true });
        }
        // 非 JSON 异常兜底为通俗中文提示
        payload = null;
      }
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
        throw this.serviceChangedError();
      }
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
      this.inflight.delete(controller);
    }

    if (!res) {
      throw new ApiClientError(0, {
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Response unavailable',
        userMessage: '网络不太顺畅，请稍后再试',
      });
    }

    if (!res.ok || !payload || !payload.ok) {
      const errBody: ApiErrorBody =
        payload && !payload.ok
          ? payload.error
          : {
              code: ErrorCode.INTERNAL_ERROR,
              message: `HTTP ${res.status}`,
              userMessage: '网络不太顺畅，请稍后再试',
            };
      // V5-WIN-02：409 LEGACY_PROJECT_CLAIMABLE 等响应可能在顶层附带结构化 projectId；
      // 只读取字符串形态并原样透出，畸形值忽略（绝不猜测或从 message 解析）。
      const rawTopLevelProjectId =
        payload && !payload.ok
          ? (payload as { projectId?: unknown }).projectId
          : undefined;
      const topLevelProjectId =
        typeof rawTopLevelProjectId === 'string' && rawTopLevelProjectId.trim()
          ? rawTopLevelProjectId.trim()
          : null;

      const replay = await this.refreshForRequest(res.status, errBody, skipRefresh, requestIdentity, base, serviceGeneration);
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
        throw this.serviceChangedError();
      }
      if (replay && this.isOriginSessionCurrent(replay.identity)) {
        // 续期补送前核对原冻结权限代；页面已观察到新代时立即拒绝，不偷偷替换为新代重发。
        if (frozenPermissionGeneration !== undefined &&
            !this.permissionGenerationStillMatches(frozenPermissionGeneration)) {
          throw this.stalePermissionGenerationError();
        }
        if (expectedQueueIdentity && !this.isQueueRequestIdentityCurrent(expectedQueueIdentity)) {
          throw this.isServiceScopeCurrent(base, serviceGeneration)
            ? this.authChangedError()
            : this.serviceChangedError();
        }
        // V5-WIN-02 r11（M3-SPEC-09）：401 续期成功也只允许重放一次；重放前按固定来源/目标 + 最新许可
        // 同步复核，目标切换、许可撤回或未知时阻断重放并抛出明确错误（首次 401 未生效，绝不补发旧请求）。
        if (beforeAuthReplay) {
          let replayAllowed = false;
          try {
            replayAllowed = beforeAuthReplay() === true;
          } catch {
            replayAllowed = false;
          }
          if (!replayAllowed) {
            throw new ApiClientError(409, {
              code: AUTH_REPLAY_BLOCKED_CODE,
              message: 'Auth replay blocked: target or permit changed',
              userMessage: '目标电脑或执行许可已变化，请求未重发',
            });
          }
        }
        const retryHeaders = new Headers(fetchInit.headers);
        retryHeaders.delete('Authorization');
        return this.requestWithOrigin<T>(path, { ...init, headers: retryHeaders, skipRefresh: true });
      }
      if (res.status === 403 && notifyForbidden &&
          this.isOriginSessionCurrent(requestIdentity, base, serviceGeneration)) {
        this.hooks.onForbidden?.(errBody.userMessage || '无访问权限');
      }

      throw new ApiClientError(
        res.status,
        errBody,
        topLevelProjectId ? { projectId: topLevelProjectId } : undefined
      );
    }

    if (expectedQueueIdentity) {
      this.assertQueueRequestIdentityCurrent(expectedQueueIdentity);
    }
    // 成功的收件箱/身份响应携带当前权限代水位，连同原请求服务归属与令牌 sid/dataEpoch 交给唯一采纳入口。
    const requestClaims = readOptionalTokenContextClaims(requestIdentity?.token ?? tokenBefore ?? null);
    this.hooks.onAttentionContextObserved?.(payload.data, {
      apiBase: base,
      serviceGeneration,
      sid: requestClaims.sid,
      dataEpoch: requestClaims.dataEpoch,
    });
    // S22：页面凭证只随响应头下发；与正文同源返回，供点击时冻结已显示 K 的分块证明。
    const rawProof = res.headers?.get?.('x-nbot-page-proof') ?? null;
    const rawProofExpires = res.headers?.get?.('x-nbot-page-proof-expires-at') ?? null;
    return {
      data: payload.data,
      origin: { apiBase: base, serviceGeneration },
      pageProof: rawProof && rawProof.trim() ? rawProof.trim() : null,
      pageProofExpiresAt: rawProofExpires && rawProofExpires.trim() ? rawProofExpires.trim() : null,
    };
  }

  /** 通用 JSON 请求方法（内置 30s 超时与 401 过期单次静默续期） */
  public async request<T>(
    path: string,
    init: RequestInit & {
      timeoutMs?: number;
      skipRefresh?: boolean;
      notifyForbidden?: boolean;
      expectedOwnership?: CredentialOwnership | null;
      expectedOrigin?: AuthResponseOrigin | null;
      expectedQueueIdentity?: QueueRequestIdentity | null;
      beforeAuthReplay?: () => boolean;
    } = {}
  ): Promise<T> {
    const { data } = await this.requestWithOrigin<T>(path, init);
    return data;
  }

  /** JSON 请求和 PDF 上传共用令牌续期，正常过期后各重放原请求一次。 */
  private async refreshForRequest(
    status: number,
    error: ApiErrorBody,
    skipRefresh: boolean,
    origin: SessionIdentity | null,
    base: string,
    serviceGeneration: number
  ): Promise<{ identity: SessionIdentity | null } | null> {
    if (status !== 401) return null;
    if (error.code === ErrorCode.AUTH_REVOKED) {
      if (this.isOriginSessionCurrent(origin, base, serviceGeneration)) {
        this.hooks.onAuthRevoked?.(error.userMessage || '账号已被停用或移除，已下线');
      }
      return null;
    }
    if (error.code !== ErrorCode.UNAUTHORIZED || skipRefresh || !this.hooks.getRefreshToken?.()) {
      return null;
    }
    if (!this.isOriginSessionCurrent(origin, base, serviceGeneration)) {
      // 旧 401 晚到：只有当前会话是同登录刚刷新出的后代才允许重放一次，显式重登/换号不借用。
      return this.refreshedReplayIdentity(origin);
    }
    const refreshStatus = await this.tryRefreshOnce(origin, base, serviceGeneration);
    if (refreshStatus.status === 'ok') return { identity: refreshStatus.identity };
    // 刷新接口自身的 401 AUTH_REVOKED 已由内层请求触发下线；本地落盘失败必须明确安全下线，普通续期失败沿用原提示。
    if ((refreshStatus.status === 'failed' || refreshStatus.status === 'storage_failed') &&
        this.isOriginSessionCurrent(origin, base, serviceGeneration)) {
      this.hooks.onAuthRevoked?.(refreshStatus.status === 'storage_failed'
        ? REFRESH_STORAGE_FAILURE_REASON
        : '登录状态已过期，请重新登录');
    }
    return null;
  }

  /** 合并并发请求的单次刷新令牌调用，区分成功 / 成员已吊销 / 普通失败 / 迟到的旧登录。 */
  private async tryRefreshOnce(
    origin: SessionIdentity | null,
    base: string,
    serviceGeneration: number
  ): Promise<RefreshOutcome> {
    for (;;) {
      if (!this.isOriginSessionCurrent(origin, base, serviceGeneration)) {
        return { status: 'stale' };
      }
      if (this.refreshingPromise) {
        if (this.refreshingOrigin !== undefined && this.sameIdentity(this.refreshingOrigin, origin)) {
          return this.refreshingPromise;
        }
        await this.refreshingPromise;
        continue;
      }
      const refreshToken = this.hooks.getRefreshToken?.();
      if (!refreshToken) {
        return { status: 'failed' };
      }
      const refreshOrigin = this.buildRefreshOrigin(origin);
      if (!refreshOrigin) {
        return { status: 'stale' };
      }
      this.refreshingOrigin = origin;
      let promise: Promise<RefreshOutcome> | null = null;
      promise = (async (): Promise<RefreshOutcome> => {
        try {
          const refreshed = await this.requestWithOrigin<AuthResp>('/api/v1/auth/refresh', {
            method: 'POST',
            body: JSON.stringify(this.buildRefreshRequestBody(refreshToken, origin)),
            skipRefresh: true,
            expectedOrigin: { apiBase: refreshOrigin.apiBase, serviceGeneration: refreshOrigin.serviceGeneration },
          });
          if (
            refreshed.origin.apiBase !== refreshOrigin.apiBase ||
            refreshed.origin.serviceGeneration !== refreshOrigin.serviceGeneration
          ) {
            return { status: 'stale' };
          }
          if (!this.isOriginSessionCurrent(origin, base, serviceGeneration)) {
            return { status: 'stale' };
          }
          const installResult = await this.hooks.onTokensRefreshed?.({
            kind: 'refresh',
            auth: refreshed.data,
            origin: refreshOrigin,
          });
          if (installResult === 'revoked') {
            return { status: 'revoked' };
          }
          if (installResult === 'storage_failed') {
            return { status: 'storage_failed' };
          }
          if (installResult === 'stale' || installResult === false) {
            return { status: 'stale' };
          }
          if (!this.isServiceScopeCurrent(refreshOrigin.apiBase, refreshOrigin.serviceGeneration)) {
            return { status: 'stale' };
          }
          const identity = this.captureRequestIdentity();
          const installedOwnership = this.hooks.getCredentialOwnership?.();
          if (
            !identity ||
            identity.apiBase !== refreshOrigin.apiBase ||
            identity.serviceGeneration !== refreshOrigin.serviceGeneration ||
            (installedOwnership && (
              installedOwnership.loginInstanceId !== refreshOrigin.loginInstanceId ||
              (refreshOrigin.sid !== null && installedOwnership.sid !== refreshOrigin.sid) ||
              (refreshOrigin.dataEpoch !== null && installedOwnership.dataEpoch !== refreshOrigin.dataEpoch)
            ))
          ) {
            return { status: 'stale' };
          }
          this.refreshIntent = null;
          this.rememberRefresh(origin, identity);
          return { status: 'ok', identity };
        } catch (err) {
          if (err instanceof ApiClientError && err.code === SERVICE_CHANGED_CODE) {
            return { status: 'stale' };
          }
          if (
            err instanceof ApiClientError &&
            err.code === ErrorCode.AUTH_REVOKED
          ) {
            return { status: 'revoked' };
          }
          return { status: 'failed' };
        } finally {
          // 旧服务续期收尾只释放自己仍持有的引用，不能清空新服务已安装的在途续期。
          if (promise !== null && this.refreshingPromise === promise) {
            this.refreshingPromise = null;
            this.refreshingOrigin = undefined;
          }
        }
      })();
      this.refreshingPromise = promise;
      return promise;
    }
  }

  // ---------- M1 认证与家庭成员接口 ----------

  public getAuthStatus(): Promise<{ hasOwner: boolean }> {
    return this.request('/api/v1/auth/status', { skipRefresh: true });
  }

  public async setupOwner(body: SetupOwnerReq): Promise<AuthResponseEnvelope> {
    const { data, origin } = await this.requestWithOrigin<AuthResp>('/api/v1/auth/setup-owner', {
      method: 'POST',
      body: JSON.stringify(body),
      skipRefresh: true,
    });
    return { kind: 'setup', auth: data, origin };
  }

  public async login(body: LoginReq): Promise<AuthResponseEnvelope> {
    const { data, origin } = await this.requestWithOrigin<AuthResp>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
      skipRefresh: true,
    });
    return { kind: 'login', auth: data, origin };
  }

  public async joinInvite(body: JoinInviteReq): Promise<AuthResponseEnvelope> {
    const { data, origin } = await this.requestWithOrigin<AuthResp>('/api/v1/auth/join-invite', {
      method: 'POST',
      body: JSON.stringify(body),
      skipRefresh: true,
    });
    return { kind: 'join', auth: data, origin };
  }

  public async refreshSession(refreshToken: string): Promise<AuthRefreshEnvelope> {
    const token = this.hooks.getAccessToken();
    const origin = this.captureRequestIdentity();
    if (token && !origin) {
      throw this.authChangedError();
    }
    const refreshOrigin = this.buildRefreshOrigin(origin);
    if (!refreshOrigin) {
      throw this.authChangedError();
    }
    const { data, origin: settledOrigin } = await this.requestWithOrigin<AuthResp>('/api/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify(this.buildRefreshRequestBody(refreshToken, origin)),
      skipRefresh: true,
      expectedOrigin: { apiBase: refreshOrigin.apiBase, serviceGeneration: refreshOrigin.serviceGeneration },
    });
    if (
      settledOrigin.apiBase !== refreshOrigin.apiBase ||
      settledOrigin.serviceGeneration !== refreshOrigin.serviceGeneration
    ) {
      throw this.serviceChangedError();
    }
    return { kind: 'refresh', auth: data, origin: refreshOrigin };
  }

  public logoutSession(
    refreshToken: string,
    expectedOwnership?: CredentialOwnership | null
  ): Promise<{ loggedOut: boolean }> {
    return this.request('/api/v1/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
      skipRefresh: true,
      ...(expectedOwnership ? { expectedOwnership } : {}),
    });
  }

  public getMe(): Promise<{ user: UserSummary }> {
    return this.request('/api/v1/auth/me');
  }

  public listInvites(
    includeHistory = false
  ): Promise<{ items: InviteSummary[]; hasHistory?: boolean }> {
    return this.request(
      `/api/v1/family/invites${includeHistory ? '?includeHistory=1' : ''}`
    );
  }

  public createInvite(
    body: Partial<CreateInviteReq> = {}
  ): Promise<InviteSummary> {
    return this.request('/api/v1/family/invites', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public revokeInvite(inviteId: string): Promise<InviteSummary> {
    return this.request(`/api/v1/family/invites/${inviteId}`, {
      method: 'DELETE',
    });
  }

  public listMembers(
    includeRemoved = false
  ): Promise<{ items: UserSummary[]; hasHistory?: boolean }> {
    return this.request(
      `/api/v1/family/members${includeRemoved ? '?includeRemoved=1' : ''}`
    );
  }

  public disableMember(
    userId: string
  ): Promise<{ userId: string; status: string }> {
    return this.request(`/api/v1/family/members/${userId}/disable`, {
      method: 'POST',
    });
  }

  public removeMember(
    userId: string,
    body: RemoveMemberReq
  ): Promise<{ userId: string; status: string; dataPolicy: string }> {
    return this.request(`/api/v1/family/members/${userId}`, {
      method: 'DELETE',
      body: JSON.stringify(body),
    });
  }

  // ---------- M2 模型源、助手、单聊流式与语音转字接口 ----------

  public getSearchSettings(): Promise<SearchSettingsDto> {
    return this.request('/api/v1/settings/search');
  }

  public updateSearchSettings(body: SearchSettingsUpdate): Promise<SearchSettingsDto> {
    return this.request('/api/v1/settings/search', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  public discoverSearchGrokModels(
    body: SearchGrokDiscoverReq
  ): Promise<{ models: string[] }> {
    return this.request('/api/v1/settings/search/grok-models', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public trySearch(query: string): Promise<{ items: SearchHit[] }> {
    return this.request('/api/v1/settings/search/try', {
      method: 'POST',
      body: JSON.stringify({ query }),
    });
  }

  public listProviders(): Promise<{ items: ProviderSummary[] }> {
    return this.request('/api/v1/settings/providers');
  }

  public createProvider(body: ProviderCreateReq): Promise<ProviderSummary> {
    return this.request('/api/v1/settings/providers', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public updateProvider(
    id: string,
    body: ProviderUpdateReq
  ): Promise<ProviderSummary> {
    return this.request(`/api/v1/settings/providers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /** 向上游拉取模型名（不落库）。编辑已保存服务商时可以不传 apiKey。 */
  public discoverProviderModels(
    body: ProviderDiscoverModelsReq
  ): Promise<ProviderDiscoverModelsResp> {
    return this.request('/api/v1/settings/providers/discover-models', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** 测试某个模型能不能看图或调用工具。已保存的服务商会把结果记下来。 */
  public probeProviderModel(
    body: ProviderProbeModelReq
  ): Promise<ProviderProbeModelResp> {
    return this.request('/api/v1/settings/providers/probe-model', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** 批量测试（串行）：一次最多 20 个模型 */
  public probeProviderModels(
    body: ProviderProbeModelsReq
  ): Promise<ProviderProbeModelsResp> {
    return this.request('/api/v1/settings/providers/probe-models', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public deleteProvider(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/settings/providers/${id}`, {
      method: 'DELETE',
    });
  }

  public listModelRoutes(): Promise<{ items: ModelRouteDto[] }> {
    return this.request('/api/v1/settings/routes');
  }

  public upsertModelRoute(body: ModelRouteUpsertReq): Promise<ModelRouteDto> {
    return this.request('/api/v1/settings/routes', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  public listBotSchedules(botId: string): Promise<{
    items: BotScheduleDto[];
    targets: ScheduleTargetDto[];
  }> {
    return this.request(`/api/v1/bots/${botId}/schedules`);
  }

  public createBotSchedule(
    botId: string,
    body: BotScheduleUpsert
  ): Promise<BotScheduleDto> {
    return this.request(`/api/v1/bots/${botId}/schedules`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public deleteBotSchedule(
    botId: string,
    scheduleId: string
  ): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/bots/${botId}/schedules/${scheduleId}`, {
      method: 'DELETE',
    });
  }

  public listBots(): Promise<{ items: BotDto[] }> {
    return this.request('/api/v1/bots');
  }

  public createBot(body: BotUpsertReq): Promise<BotDto> {
    return this.request('/api/v1/bots', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public updateBot(id: string, body: BotPatchReq): Promise<BotDto> {
    return this.request(`/api/v1/bots/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public deleteBot(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/bots/${id}`, {
      method: 'DELETE',
    });
  }

  public listConversations(): Promise<{ items: ConversationDto[] }> {
    return this.request('/api/v1/conversations');
  }

  public createConversation(
    body: ConversationCreateReq
  ): Promise<ConversationDto> {
    return this.request('/api/v1/conversations', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** 新建会话选择器：当前角色可用的助手与裸模型 */
  public getConversationOptions(): Promise<ConversationOptionsResp> {
    return this.request('/api/v1/conversation-options');
  }

  public renameConversation(
    conversationId: string,
    body: ConversationRenameReq
  ): Promise<ConversationDto> {
    return this.request(`/api/v1/conversations/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  /** 置顶 / 取消置顶（只影响当前登录用户自己的列表） */
  public pinConversation(
    conversationId: string,
    pinned: boolean
  ): Promise<ConversationPinResp> {
    const body: ConversationPinReq = { pinned };
    return this.request(`/api/v1/conversations/${conversationId}/pin`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public archiveConversation(
    conversationId: string
  ): Promise<{ archivedId: string }> {
    return this.request(`/api/v1/conversations/${conversationId}`, {
      method: 'DELETE',
    });
  }

  /** 恢复软归档会话（侧栏「已归档」抽屉） */
  public restoreConversation(
    conversationId: string
  ): Promise<ConversationDto> {
    return this.request(`/api/v1/conversations/${conversationId}/restore`, {
      method: 'POST',
    });
  }

  /** 当前用户可见的已归档会话；群聊仅主人可见 */
  public listArchivedConversations(): Promise<{ items: ConversationDto[] }> {
    return this.request('/api/v1/conversations/archived');
  }

  /** 永久删除会话（单聊本人 / 群聊主人）；服务端会再次校验并级联清理 */
  public purgeConversation(
    conversationId: string
  ): Promise<ConversationPurgeResp> {
    const body: ConversationPurgeReq = { confirm: true };
    return this.request(`/api/v1/conversations/${conversationId}/purge`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public listMessages(
    conversationId: string
  ): Promise<ChatMessagesResp> {
    return this.request(`/api/v1/conversations/${conversationId}/messages`);
  }

  public getConversationSummary(
    conversationId: string
  ): Promise<{ summary: ChatConversationSummaryDto | null }> {
    return this.request(`/api/v1/conversations/${conversationId}/summary`);
  }

  public searchChatMessages(
    query: string,
    conversationId?: string,
    limit = 20
  ): Promise<{ items: ChatSearchHitDto[] }> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (conversationId) params.set('conversationId', conversationId);
    return this.request(`/api/v1/chat/search?${params.toString()}`);
  }

  public listChatSkillPacks(): Promise<{ items: ChatSkillPackDto[] }> {
    return this.request('/api/v1/chat/skills');
  }

  public createChatSkillPack(
    body: ChatSkillPackUpsert
  ): Promise<ChatSkillPackDto> {
    return this.request('/api/v1/chat/skills', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public updateChatSkillPack(
    id: string,
    body: ChatSkillPackUpsert
  ): Promise<ChatSkillPackDto> {
    return this.request(`/api/v1/chat/skills/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public deleteChatSkillPack(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/chat/skills/${id}`, { method: 'DELETE' });
  }

  public listChatMcpServers(): Promise<{ items: ChatMcpServerDto[] }> {
    return this.request('/api/v1/chat/mcp/servers');
  }

  public createChatMcpServer(
    body: ChatMcpServerUpsert
  ): Promise<ChatMcpServerDto> {
    return this.request('/api/v1/chat/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public updateChatMcpServer(
    id: string,
    body: ChatMcpServerPatch
  ): Promise<ChatMcpServerDto> {
    return this.request(`/api/v1/chat/mcp/servers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public deleteChatMcpServer(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/chat/mcp/servers/${id}`, {
      method: 'DELETE',
    });
  }

  public probeChatMcpServer(id: string): Promise<ChatMcpServerDto> {
    return this.request(`/api/v1/chat/mcp/servers/${id}/probe`, {
      method: 'POST',
    });
  }

  public sendMessage(
    conversationId: string,
    body: SendMessageReq & { targetNodeId?: string; installId?: string }
  ): Promise<Omit<ChatPdfSendResult, 'streamId' | 'deduplicated'> & {
    deduplicated?: boolean;
    streamId?: number | string;
  }> {
    // S11/DR-03：显式聊天读取目标必须为完整 UUID；传了非法值就本地拒绝，绝不静默降级为无目标请求。
    const selector: { targetNodeId?: string; installId?: string } = {};
    if (body.targetNodeId !== undefined) {
      selector.targetNodeId = normalizeRequiredWorkerTargetUuid(
        body.targetNodeId,
        '目标电脑标识格式不正确'
      );
    }
    if (body.installId !== undefined) {
      selector.installId = normalizeRequiredWorkerTargetUuid(
        body.installId,
        '电脑安装标识格式不正确'
      );
    }
    const payload = Object.keys(selector).length > 0 ? { ...body, ...selector } : body;
    return this.request(`/api/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
      notifyForbidden: !body.pdfDraftId,
    });
  }

  /** 由浏览器报告实际上传字节，文件提交后仍等待 Hub 的读取结果。 */
  public async uploadChatPdfDraft(
    conversationId: string,
    draftId: string,
    file: File,
    options: { signal: AbortSignal; onProgress: (percent: number | null) => void; onUploaded: () => void }
  ): Promise<ChatPdfDraftDto> {
    const path = pdfDraftPath(conversationId, draftId);
    const { signal, onProgress, onUploaded } = options;
    const requireIdentity = (): SessionIdentity => {
      const identity = this.captureRequestIdentity();
      if (!identity || !this.isRequestIdentityCurrent(identity)) {
        throw this.authChangedError();
      }
      return identity;
    };
    const send = () => new Promise<{
      status: number;
      payload: ApiResponse<ChatPdfDraftDto> | null;
      identity: SessionIdentity;
    }>(
      (resolve, reject) => {
        let identity: SessionIdentity;
        try {
          signal.throwIfAborted();
          identity = requireIdentity();
        } catch (error) {
          reject(error);
          return;
        }
        const base = identity.apiBase;
        const serviceGeneration = identity.serviceGeneration;
        const xhr = new XMLHttpRequest();
        const abort = () => xhr.abort();
        const unsubscribeService = subscribeApiBaseChange(() => {
          try { xhr.abort(); } catch { /* 忽略 */ }
        });
        const cleanup = () => {
          signal.removeEventListener('abort', abort);
          unsubscribeService();
        };
        const networkError = () => {
          cleanup();
          if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
            reject(this.serviceChangedError());
            return;
          }
          if (!this.isRequestIdentityCurrent(identity)) {
            reject(this.authChangedError());
            return;
          }
          const message = 'PDF 上传或读取中断，请重新选择文件';
          reject(new ApiClientError(0, { code: 'PDF_INTERRUPTED', message, userMessage: message }));
        };
        // 先绑定上传事件，再打开请求，兼容桌面和移动端 WebView。
        xhr.upload.onprogress = (event) => onProgress(event.lengthComputable && event.total > 0
          ? Math.min(100, Math.floor(event.loaded * 100 / event.total))
          : null);
        xhr.upload.onload = onUploaded;
        xhr.onload = () => {
          cleanup();
          resolve({ status: xhr.status, payload: xhr.response as ApiResponse<ChatPdfDraftDto> | null, identity });
        };
        xhr.onerror = xhr.ontimeout = networkError;
        xhr.onabort = () => {
          cleanup();
          if (!this.isServiceScopeCurrent(base, serviceGeneration)) {
            reject(this.serviceChangedError());
            return;
          }
          if (!this.isRequestIdentityCurrent(identity)) {
            reject(this.authChangedError());
            return;
          }
          reject(signal.reason ?? new DOMException('Upload aborted', 'AbortError'));
        };
        xhr.open('POST', `${base}${path}`);
        xhr.responseType = 'json';
        xhr.timeout = DEFAULT_TIMEOUT_MS;
        xhr.setRequestHeader('Authorization', `Bearer ${identity.token}`);
        const form = new FormData();
        form.append('file', file);
        signal.addEventListener('abort', abort, { once: true });
        try {
          xhr.send(form);
        } catch (error) {
          cleanup();
          reject(error);
        }
      }
    );

    const complete = async (skipRefresh: boolean): Promise<ChatPdfDraftDto> => {
      const { status, payload, identity } = await send();
      signal.throwIfAborted();
      const base = identity.apiBase;
      const serviceGeneration = identity.serviceGeneration;
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) throw this.serviceChangedError();
      if (!this.isRequestIdentityCurrent(identity)) throw this.authChangedError();
      if (status >= 200 && status < 300 && payload?.ok) return payload.data;
      const error = payload && !payload.ok ? payload.error : {
        code: ErrorCode.INTERNAL_ERROR,
        message: 'PDF 上传失败，请重新选择文件',
        userMessage: 'PDF 上传失败，请重新选择文件',
      };
      const replay = await this.refreshForRequest(status, error, skipRefresh, identity, base, serviceGeneration);
      if (!this.isServiceScopeCurrent(base, serviceGeneration)) throw this.serviceChangedError();
      if (replay && this.isOriginSessionCurrent(replay.identity)) {
        onProgress(null);
        return complete(true);
      }
      throw new ApiClientError(status, error);
    };
    return complete(false);
  }

  public getChatPdfDraft(conversationId: string, draftId: string, signal: AbortSignal): Promise<ChatPdfDraftDto> {
    return this.request(pdfDraftPath(conversationId, draftId), { signal, timeoutMs: 5000, notifyForbidden: false });
  }

  public cancelChatPdfDraft(conversationId: string, draftId: string): Promise<{ cancelled: true }> {
    return this.request(pdfDraftPath(conversationId, draftId), { method: 'DELETE', notifyForbidden: false });
  }

  public stopConversation(
    conversationId: string
  ): Promise<{ stopped: boolean }> {
    return this.request(`/api/v1/conversations/${conversationId}/stop`, {
      method: 'POST',
    });
  }

  public updateConversationMode(
    conversationId: string,
    body: GroupModePatchReq
  ): Promise<ConversationDto> {
    return this.request(`/api/v1/conversations/${conversationId}/mode`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public getConversationCollab(
    conversationId: string
  ): Promise<{ active: GroupCollabStateDto | null }> {
    return this.request(`/api/v1/conversations/${conversationId}/collab`);
  }

  public transcribeVoice(
    audioBlob: Blob,
    durationMs: number
  ): Promise<VoiceTranscribeResp> {
    const form = new FormData();
    form.append('durationMs', String(Math.round(durationMs)));
    // 按实际录音 MIME 动态推导扩展名，兼容桌面浏览器与安卓/Safari 原生录音格式
    const mime = (audioBlob.type || '').toLowerCase();
    const ext = mime.includes('mp4') || mime.includes('m4a')
      ? 'm4a'
      : mime.includes('ogg')
        ? 'ogg'
        : mime.includes('wav')
          ? 'wav'
          : 'webm';
    form.append('audio', audioBlob, `voice.${ext}`);
    return this.request('/api/v1/voice/transcribe', {
      method: 'POST',
      body: form,
      timeoutMs: 20000,
    });
  }

  // ---------- M3 三层长期记忆与成员基础档案接口 ----------

  public listMemories(filter: {
    tier?: MemoryTier;
    ownerUserId?: string;
    botId?: string;
    q?: string;
  } = {}): Promise<{ items: MemoryDto[] }> {
    const params = new URLSearchParams();
    if (filter.tier) params.set('tier', filter.tier);
    if (filter.ownerUserId) params.set('ownerUserId', filter.ownerUserId);
    if (filter.botId) params.set('botId', filter.botId);
    if (filter.q) params.set('q', filter.q);
    const qs = params.toString();
    return this.request(`/api/v1/memories${qs ? `?${qs}` : ''}`);
  }

  public createMemory(body: MemoryCreateReq): Promise<MemoryDto> {
    return this.request('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  public updateMemory(id: string, body: MemoryUpdateReq): Promise<MemoryDto> {
    return this.request(`/api/v1/memories/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  public deleteMemory(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/memories/${id}`, {
      method: 'DELETE',
    });
  }

  public listProfiles(): Promise<{ items: MemberProfileDto[] }> {
    return this.request('/api/v1/profiles');
  }

  public updateProfile(
    userId: string,
    body: MemberProfilePatchReq
  ): Promise<MemberProfileDto> {
    return this.request(`/api/v1/profiles/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  // ---------- M5 Code 远程工作台、内置工作流、永久审批与备用提醒接口（仅主人） ----------

  /**
   * 查询 Code 工作台在线状态与授权目录。
   * 桌面端必须传入壳状态里的本机 installId（走 `?installId=` 专属查询），避免把其他电脑在线或历史心跳当成本机在线；
   * 不传参数时保持旧调用方路径与语义完全不变。
   */
  public getCodeStatus(installId?: string): Promise<CodeWorkspaceStatusDto> {
    if (installId === undefined) {
      return this.request('/api/v1/code/status');
    }
    const normalized = typeof installId === 'string' ? installId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(normalized)) {
      throw new ApiClientError(400, {
        code: ErrorCode.VALIDATION_ERROR,
        message: 'installId query must be a UUID string',
        userMessage: '设备标识格式不正确',
      });
    }
    return this.request(`/api/v1/code/status?installId=${encodeURIComponent(normalized)}`);
  }

  public getCodeAgentActivity(): Promise<{
    items: CodeAgentActivityDto[];
  }> {
    return this.request('/api/v1/code/agent-activity');
  }

  /**
   * S11：读取当前主人的全部已配对电脑（含等待确认与已停用记录）。
   * 仅主人可调用；响应不缓存且绝不包含凭证或摘要；畸形载荷拒绝为通俗提示，不进入界面状态。
   */
  public listWorkerDevices(): Promise<WorkerDeviceListResp> {
    return this.request<unknown>('/api/v1/code/worker-devices').then((raw) => {
      const parsed = WorkerDeviceListRespSchema.safeParse(raw);
      if (!parsed.success) throw invalidWorkerDevicePayloadError();
      return parsed.data;
    });
  }

  /**
   * S11：按完整 installId 定向停用一台已配对电脑。
   * 必须携带目标 expectedRevision（非负整数）；409 等冲突由调用方重读列表后再确认，绝不改号重试或改停他机。
   */
  public revokeWorkerDevice(
    installId: string,
    expectedRevision: number
  ): Promise<WorkerDeviceStatus> {
    const normalized = normalizeRequiredWorkerTargetUuid(
      installId,
      '设备标识格式不正确'
    );
    if (
      typeof expectedRevision !== 'number' ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      throw new ApiClientError(400, {
        code: ErrorCode.VALIDATION_ERROR,
        message: 'expectedRevision must be a non-negative integer',
        userMessage: '设备版本号格式不正确',
      });
    }
    return this.request<unknown>(
      `/api/v1/code/worker-devices/${encodeURIComponent(normalized)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({ expectedRevision }),
      }
    ).then((raw) => {
      const parsed = WorkerDeviceStatusSchema.safeParse(raw);
      if (!parsed.success) throw invalidWorkerDevicePayloadError();
      return parsed.data;
    });
  }

  /**
   * S11：授权本机目录入口。
   * 桌面主窗口自动附带已确认本机的完整 installId（调用方显式传入时优先），Web/手机端保持原请求不变。
   * V5-WIN-02：命中旧命令行遗留同路径工作区时返回 409 LEGACY_PROJECT_CLAIMABLE（顶层 projectId），
   * 由调用方经 legacyClaimableProjectId(error) 识别并提示确认后调用 claimCodeProject。
   */
  public createAuthorizedProject(
    body: AuthorizedProjectCreateReq & { installId?: string; claimLegacy?: boolean },
    replay?: AuthReplayGuardOptions
  ): Promise<AuthorizedProjectDto> {
    let installId: string | undefined;
    if (body.installId !== undefined) {
      installId = normalizeRequiredWorkerTargetUuid(
        body.installId,
        '电脑安装标识格式不正确'
      );
    } else {
      const localInstallId = this.hooks.getLocalWorkerInstallId?.();
      if (
        typeof localInstallId === 'string' &&
        UUID_PATTERN.test(localInstallId.trim())
      ) {
        installId = localInstallId.trim().toLowerCase();
      }
    }
    const payload = {
      name: body.name,
      absPath: body.absPath,
      ...(installId ? { installId } : {}),
      ...(body.claimLegacy === true ? { claimLegacy: true } : {}),
    };
    return this.request('/api/v1/code/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  /**
   * V5-WIN-02：显式接管旧命令行遗留工作区（POST /api/v1/code/projects/:id/claim { installId }）。
   * 成功后保留原项目 id 与全部历史会话，归属切换到目标电脑节点；幂等且并发由服务端事务串行。
   */
  public claimCodeProject(
    projectId: string,
    installId: string,
    replay?: AuthReplayGuardOptions
  ): Promise<AuthorizedProjectDto> {
    const normalizedProjectId = normalizeRequiredWorkerTargetUuid(
      projectId,
      '工作区标识格式不正确'
    );
    const normalizedInstallId = normalizeRequiredWorkerTargetUuid(
      installId,
      '电脑安装标识格式不正确'
    );
    return this.request(
      `/api/v1/code/projects/${encodeURIComponent(normalizedProjectId)}/claim`,
      {
        method: 'POST',
        body: JSON.stringify({ installId: normalizedInstallId }),
        beforeAuthReplay: replay?.beforeAuthReplay,
      }
    );
  }

  public async deleteAuthorizedProject(id: string): Promise<{ deletedId: string; workerCleanupPending?: boolean }> {
    const originIdentity = this.captureRequestIdentity();
    try {
      const raw = await this.request<unknown>(`/api/v1/code/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
      // 200 成功包必须携带与本项目一致的有效 deletedId，且清理标记（如有）为布尔；否则按可能已提交继续对账。
      const confirmed = parseAuthorizedProjectDeleteResult(id, raw);
      if (confirmed) return confirmed;
    } catch (error) {
      // 仅断网/超时(status 0)、网关 502/504 可能已提交；明确 4xx/其他 5xx 原样上抛，不伪装成功也不盲目对账。
      if (!isPossiblyCommittedProjectDeleteError(error)) throw error;
      // 切服时 requestWithOrigin 抛出的 SERVICE_CHANGED 直接上抛，绝不向新服务查询旧项目。
      if (error.code === SERVICE_CHANGED_CODE) throw error;
    }
    // 对账必须仍属于发起请求的账号/服务/登录；身份已切换时不得用新身份查询旧项目结果。
    if (!originIdentity || !this.isRequestIdentityCurrent(originIdentity)) {
      throw new ProjectDeleteUnconfirmedError(
        id, null, null, '登录状态或服务地址已变化，旧删除结果无法核对，请重新进入会话'
      );
    }
    let status: ProjectRevocationStatus;
    try {
      status = await this.getAuthorizedProjectRevocation(id);
    } catch (error) {
      // 明确的权限/校验失败（401/403/400/409 等）原样上抛；仅接口缺失或暂不可用记为结果未知。
      if (error instanceof ApiClientError && error.status >= 400 && error.status < 500 && error.status !== 404) {
        throw error;
      }
      throw new ProjectDeleteUnconfirmedError(id, null, null, '暂时无法确认删除结果，请稍后重新核对');
    }
    if (status.deleted) {
      return status.workerCleanupPending
        ? { deletedId: id, workerCleanupPending: true }
        : { deletedId: id };
    }
    throw new ProjectDeleteUnconfirmedError(
      id, false, status.workerCleanupPending, '项目仍在工作区列表中，尚未确认删除，可重新核对删除结果或重试删除'
    );
  }

  /** R8-BIZ-5：按项目 ID 查询删除/撤权结果；响应字段不是精确布尔值时按未确认处理。 */
  public async getAuthorizedProjectRevocation(id: string): Promise<ProjectRevocationStatus> {
    const raw = await this.request<unknown>(
      `/api/v1/code/projects/${encodeURIComponent(id)}/revocation`,
      { timeoutMs: PROJECT_REVOCATION_RECONCILE_TIMEOUT_MS }
    );
    const status = parseProjectRevocationStatus(raw);
    if (!status) {
      throw new ApiClientError(0, {
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Invalid project revocation status payload',
        userMessage: '暂时无法确认删除结果，请稍后重新核对',
      });
    }
    return status;
  }

  public listCodeSessions(
    projectId?: string,
    archived = false
  ): Promise<{ items: CodeSessionDto[] }> {
    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (archived) params.set('archived', '1');
    const qs = params.toString();
    return this.request(`/api/v1/code/sessions${qs ? `?${qs}` : ''}`);
  }

  /** B2-1：父会话的子任务列表 */
  public listCodeSubagents(
    sessionId: string
  ): Promise<{ items: CodeSubagentRunDto[] }> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/subagents`
    );
  }

  /** B2-1：父子血缘树 */
  public getCodeLineage(sessionId: string, identity?: RequestIdentity): Promise<CodeSubagentLineageDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/lineage`, this.requestIdentityOptions(identity)
    );
  }

  /** B2-6：按 id 读取会话；子会话不进入主列表时用于直达 */
  public getCodeSession(sessionId: string): Promise<CodeSessionDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}`
    );
  }

  /** B2-3：worktree 状态 */
  public getCodeWorktree(sessionId: string): Promise<CodeWorktreeStatusDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/worktree`
    );
  }

  /** B2-3：合并回基线分支（必须二次确认） */
  public mergeCodeWorktree(sessionId: string, replay?: AuthReplayGuardOptions): Promise<{
    merged: boolean;
    conflict: boolean;
    conflictFiles: string[];
    mergeCommit?: string | null;
    cleanup?: { removed: boolean; kept: boolean; reasons: string[] };
    error?: string;
    worktree?: CodeWorktreeStatusDto;
  }> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/worktree/merge`,
      {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
        beforeAuthReplay: replay?.beforeAuthReplay,
      }
    );
  }

  /** B2-3：标记或取消保留，控制合并成功后的自动清理 */
  public keepCodeWorktree(
    sessionId: string,
    keep: boolean,
    replay?: AuthReplayGuardOptions
  ): Promise<{ keep: boolean; worktree: CodeWorktreeStatusDto }> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/worktree/keep`,
      {
        method: 'POST',
        body: JSON.stringify({ keep }),
        beforeAuthReplay: replay?.beforeAuthReplay,
      }
    );
  }

  /** B2-3：仅在界面二次确认后调用，向后端传递确认标记 */
  public cleanupCodeWorktree(sessionId: string, replay?: AuthReplayGuardOptions): Promise<{
    removed: boolean;
    kept: boolean;
    reasons: string[];
    worktree?: CodeWorktreeStatusDto;
  }> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/worktree/cleanup`,
      {
        method: 'POST',
        body: JSON.stringify({ confirmed: true }),
        beforeAuthReplay: replay?.beforeAuthReplay,
      }
    );
  }

  /** B2-4：原生会话恢复状态 */
  public getCodeRecovery(sessionId: string): Promise<CodeRecoveryDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/recovery`
    );
  }

  /** B2-4：账号不一致时用户确认强制继续 */
  public confirmCodeRecovery(sessionId: string, replay?: AuthReplayGuardOptions): Promise<CodeRecoveryDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/recovery/confirm`,
      { method: 'POST', beforeAuthReplay: replay?.beforeAuthReplay }
    );
  }

  /** B2-4：重试恢复 */
  public retryCodeRecovery(sessionId: string, replay?: AuthReplayGuardOptions): Promise<CodeRecoveryDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/recovery/retry`,
      { method: 'POST', beforeAuthReplay: replay?.beforeAuthReplay }
    );
  }

  /** B2-4：放弃恢复并写摘要 */
  public abandonCodeRecovery(sessionId: string): Promise<CodeRecoveryDto> {
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/recovery/abandon`,
      { method: 'POST' }
    );
  }

  public archiveCodeSession(sessionId: string): Promise<CodeSessionDto> {    return this.request(`/api/v1/code/sessions/${sessionId}/archive`, {
      method: 'POST',
    });
  }

  public unarchiveCodeSession(sessionId: string): Promise<CodeSessionDto> {
    return this.request(`/api/v1/code/sessions/${sessionId}/unarchive`, {
      method: 'POST',
    });
  }

  public deleteCodeSession(sessionId: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/code/sessions/${sessionId}`, {
      method: 'DELETE',
    });
  }

  public createCodeSession(
    body: CodeSessionCreateReq,
    replay?: AuthReplayGuardOptions
  ): Promise<CodeSessionDto> {
    return this.request('/api/v1/code/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  public updateCodeSessionSettings(
    sessionId: string,
    body: CodeSessionSettingsReq,
    replay?: AuthReplayGuardOptions
  ): Promise<CodeSessionDto> {
    return this.request(`/api/v1/code/sessions/${sessionId}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(body),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  public switchCodeSessionAgent(
    sessionId: string,
    body: CodeSessionSwitchAgentReq,
    replay?: AuthReplayGuardOptions
  ): Promise<{
    session: CodeSessionDto;
    handoffId: string;
    systemMessage: CodeMessageDto;
  }> {
    return this.request(`/api/v1/code/sessions/${sessionId}/switch-agent`, {
      method: 'POST',
      body: JSON.stringify(body),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  public listCodePermissionRules(params?: {
    projectId?: string;
    includeRevoked?: boolean;
  }): Promise<{ items: CodePermissionRuleDto[] }> {
    const sp = new URLSearchParams();
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.includeRevoked) sp.set('includeRevoked', 'true');
    const qs = sp.toString();
    return this.request(
      `/api/v1/code/permission-rules${qs ? `?${qs}` : ''}`
    );
  }

  public revokeCodePermissionRule(
    ruleId: string
  ): Promise<{ revokedId: string }> {
    return this.request(`/api/v1/code/permission-rules/${ruleId}`, {
      method: 'DELETE',
    });
  }

  public listCodeMessages(
    sessionId: string
  ): Promise<{ items: CodeMessageDto[] }> {
    return this.request(`/api/v1/code/sessions/${sessionId}/messages`);
  }

  // 收件箱自己处理 403，避免通用通知遮住清理后的权限反馈。
  public listCodeAttention(
    query: AttentionPageQuery & { view?: CodeAttentionView; sessionId?: string } = {},
    signal?: AbortSignal,
    identity?: RequestIdentity,
  ): Promise<CodeAttentionListDto> {
    return this.request(`${attentionPath}${attentionQuery(query)}`, {
      signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
    });
  }

  /** S22：与列表正文同源返回页面凭证头，供点击冻结已显示 K 分块。 */
  public async listCodeAttentionPage(
    query: AttentionPageQuery & { view?: CodeAttentionView; sessionId?: string } = {},
    signal?: AbortSignal,
    identity?: RequestIdentity,
  ): Promise<AttentionPageResult<CodeAttentionListDto>> {
    const result = await this.requestWithOrigin<CodeAttentionListDto>(`${attentionPath}${attentionQuery(query)}`, {
      signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
    });
    return { data: result.data, pageProof: result.pageProof, pageProofExpiresAt: result.pageProofExpiresAt };
  }

  public getCodeAttentionCounts(signal?: AbortSignal, identity?: RequestIdentity): Promise<CodeAttentionSummary> {
    return this.request(`${attentionPath}/counts`, {
      signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
    });
  }

  public async getCodeAttentionCountsPage(
    signal?: AbortSignal, identity?: RequestIdentity,
  ): Promise<AttentionPageResult<CodeAttentionSummary>> {
    const result = await this.requestWithOrigin<CodeAttentionSummary>(`${attentionPath}/counts`, {
      signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
    });
    return { data: result.data, pageProof: result.pageProof, pageProofExpiresAt: result.pageProofExpiresAt };
  }

  public getCodeAttentionGroup(
    id: string, query: AttentionPageQuery & { revision: string }, signal?: AbortSignal,
    identity?: RequestIdentity,
  ): Promise<CodeAttentionGroupDto> {
    return this.request(`${attentionPath}/groups/${encodeURIComponent(id)}${attentionQuery(query)}`, {
      signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
    });
  }

  public async getCodeAttentionGroupPage(
    id: string, query: AttentionPageQuery & { revision: string }, signal?: AbortSignal,
    identity?: RequestIdentity,
  ): Promise<AttentionPageResult<CodeAttentionGroupDto>> {
    const result = await this.requestWithOrigin<CodeAttentionGroupDto>(
      `${attentionPath}/groups/${encodeURIComponent(id)}${attentionQuery(query)}`, {
        signal, notifyForbidden: false, ...this.attentionReadOptions(identity),
      },
    );
    return { data: result.data, pageProof: result.pageProof, pageProofExpiresAt: result.pageProofExpiresAt };
  }

  /** S20 能力发现：分别声明手动/自动能力，并签发首次接纳 intake 与一组新的签名水位（只供下一次点击）。 */
  public getAttentionVisitCapability(
    signal?: AbortSignal, identity?: RequestIdentity,
  ): Promise<AttentionVisitCapability> {
    return this.request(`${attentionPath}/visits/capability`, {
      signal, notifyForbidden: false, ...this.visitIdentityOptions(identity),
    });
  }

  /** S20 访问登记：只登记点击冻结的 L、K 清单与显式选中项并排队，不直接产生任何读态写入。 */
  public createAttentionVisit(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity, permissionGeneration?: string | null,
  ): Promise<AttentionVisitDto> {
    return this.request(`${attentionPath}/visits`, {
      method: 'POST', body: JSON.stringify(body), signal, notifyForbidden: false,
      ...this.visitIdentityOptions(identity),
      ...(permissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  /** S20 已显示 K 分块：逐块携带原页凭证、摘要、行数与最小身份，封存前幂等提交。 */
  public submitAttentionVisitKChunk(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity, permissionGeneration?: string | null,
  ): Promise<AttentionVisitDto> {
    return this.request(`${attentionPath}/visits/k-chunks`, {
      method: 'POST', body: JSON.stringify(body), signal, notifyForbidden: false,
      ...this.visitIdentityOptions(identity),
      ...(permissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  /** S20 批次接纳登记：只取得该批唯一提交许可，不修改任何来源读态。 */
  public acceptAttentionVisitBatch(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity, permissionGeneration?: string | null,
  ): Promise<AttentionVisitBatchAccept> {
    return this.request(`${attentionPath}/visits/batches/accept`, {
      method: 'POST', body: JSON.stringify(body), signal, notifyForbidden: false,
      ...this.visitIdentityOptions(identity),
      ...(permissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  /** S20 原批最终提交：仅在原页同一事件循环内收到接纳回执并同步复核页面后发出。 */
  public commitAttentionVisitRead(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity, permissionGeneration?: string | null,
  ): Promise<AttentionVisitReadResult> {
    return this.request(`${attentionPath}/visits/read`, {
      method: 'PATCH', body: JSON.stringify(body), signal, notifyForbidden: false,
      ...this.visitIdentityOptions(identity),
      ...(permissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  /** S20 原访问/原批只读查询：迟到回执、断线或不确定结果只查原结果，不补新页、不产生写。 */
  public getAttentionVisitStatus(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity,
  ): Promise<AttentionVisitStatus> {
    return this.request(`${attentionPath}/visits/status`, {
      method: 'POST', body: JSON.stringify(body), signal, notifyForbidden: false, ...this.visitIdentityOptions(identity),
    });
  }

  /** S20 离开时关闭原访问：取消未确认批次并回收临时资源，迟到接纳不得再转成读态。 */
  public closeAttentionVisit(
    body: Record<string, unknown>, signal?: AbortSignal, identity?: RequestIdentity,
  ): Promise<unknown> {
    return this.request(`${attentionPath}/visits/close`, {
      method: 'POST', body: JSON.stringify(body), signal, notifyForbidden: false, ...this.visitIdentityOptions(identity),
    });
  }

  public patchCodeAttentionEvents(
    action: AttentionAction, ids: string[], signal?: AbortSignal,
    identity?: RequestIdentity, dataEpoch?: string | null,
    permissionGeneration?: string | null,
  ): Promise<{ revision: string; changedIds: string[]; counts: CodeAttentionCountsDto }> {
    if (permissionGeneration !== undefined && permissionGeneration !== null &&
        !isCanonicalPermissionGeneration(permissionGeneration)) {
      return Promise.reject(new ApiClientError(400, {
        code: ErrorCode.VALIDATION_ERROR,
        message: 'permissionGeneration must be a canonical decimal string',
        userMessage: '当前权限信息格式不正确，请刷新后重试',
      }));
    }
    const hasPermissionGeneration = permissionGeneration !== undefined && permissionGeneration !== null;
    const body = {
      action, ids,
      ...(dataEpoch && dataEpoch.trim() ? { dataEpoch } : {}),
      ...(hasPermissionGeneration ? { permissionGeneration } : {}),
    };
    return this.request(`${attentionPath}/events`, {
      method: 'PATCH', body: JSON.stringify(body), signal, notifyForbidden: false,
      ...this.requestIdentityOptions(identity),
      ...(hasPermissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  /** 新版单条手动标读：只走 /events/:id/read，仅携可选权限代，不复用旧批量 read 入口也不传 dataEpoch。 */
  public markCodeAttentionEventRead(
    id: string, signal?: AbortSignal, identity?: RequestIdentity,
    permissionGeneration?: string | null,
  ): Promise<{ revision: string; changedIds: string[]; counts: CodeAttentionCountsDto }> {
    if (permissionGeneration !== undefined && permissionGeneration !== null &&
        !isCanonicalPermissionGeneration(permissionGeneration)) {
      return Promise.reject(new ApiClientError(400, {
        code: ErrorCode.VALIDATION_ERROR,
        message: 'permissionGeneration must be a canonical decimal string',
        userMessage: '当前权限信息格式不正确，请刷新后重试',
      }));
    }
    const hasPermissionGeneration = permissionGeneration !== undefined && permissionGeneration !== null;
    return this.request(`${attentionPath}/events/${encodeURIComponent(id)}/read`, {
      method: 'PATCH',
      ...(hasPermissionGeneration ? { body: JSON.stringify({ permissionGeneration }) } : {}),
      signal, notifyForbidden: false, ...this.requestIdentityOptions(identity),
      ...(hasPermissionGeneration ? { frozenPermissionGeneration: permissionGeneration } : {}),
    });
  }

  public patchCodeAttentionPreferences(quiet: boolean, signal?: AbortSignal,
    identity?: RequestIdentity): Promise<CodeAttentionSummary> {
    return this.request(`${attentionPath}/preferences`, {
      method: 'PATCH', body: JSON.stringify({ quiet }), signal, notifyForbidden: false, ...this.requestIdentityOptions(identity),
    });
  }

  /** M1 S18/S19：Chat Token 用量 */
  public getChatUsage(params?: {
    from?: string;
    to?: string;
    model?: string;
    purpose?: string;
    before?: string;
    limit?: number;
  }): Promise<ChatUsageListDto> {
    const sp = new URLSearchParams();
    if (params?.from) sp.set('from', params.from);
    if (params?.to) sp.set('to', params.to);
    if (params?.model) sp.set('model', params.model);
    if (params?.purpose) sp.set('purpose', params.purpose);
    if (params?.before) sp.set('before', params.before);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return this.request(`/api/v1/usage/chat${qs ? `?${qs}` : ''}`);
  }

  public getChatUsageSummary(params?: {
    from?: string;
    to?: string;
  }): Promise<ChatUsageStatsDto> {
    const sp = new URLSearchParams();
    if (params?.from) sp.set('from', params.from);
    if (params?.to) sp.set('to', params.to);
    const qs = sp.toString();
    return this.request(
      `/api/v1/usage/chat/summary${qs ? `?${qs}` : ''}`
    );
  }

  /** B1-2：模型参考单价（仅主人） */
  public listChatModelPrices(): Promise<{ items: ChatModelPriceDto[] }> {
    return this.request('/api/v1/usage/chat/prices');
  }

  public saveChatModelPrice(input: {
    model: string;
    currency: 'CNY' | 'USD';
    inputPerMillion: number;
    outputPerMillion: number;
    cachedInputPerMillion?: number | null;
    cacheWritePerMillion?: number | null;
    effectiveFrom?: string;
  }): Promise<ChatModelPriceDto> {
    return this.request('/api/v1/usage/chat/prices', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  public deleteChatModelPrice(
    id: string
  ): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/usage/chat/prices/${id}`, {
      method: 'DELETE',
    });
  }

  /** M1 S2/S4：会话状态快照，重连/回前台对账第一跳 */
  public getCodeSessionState(
    sessionId: string
  ): Promise<CodeSessionStateDto> {
    return this.request(`/api/v1/code/sessions/${sessionId}/state`);
  }

  /** 本次加载单独处理失权，清除当前范围的旧快照。 */
  public getCodeContext(sessionId: string, signal?: AbortSignal): Promise<CodeSessionContext> {
    return this.request(codeContextPath(sessionId), { signal, notifyForbidden: false });
  }

  public scanCodeContext(sessionId: string, signal?: AbortSignal): Promise<CodeSessionContext> {
    return this.request(`${codeContextPath(sessionId)}/scan`, { method: 'POST', signal, notifyForbidden: false });
  }

  public saveCodeContextExclusions(sessionId: string, body: ContextExclusionUpdate, signal?: AbortSignal): Promise<ContextPrefs> {
    return this.request(`${codeContextPath(sessionId)}/exclusions`, {
      method: 'PUT', body: JSON.stringify(body), signal, notifyForbidden: false,
    });
  }

  public getCodeContextDelivery(sessionId: string, clientMsgId: string, signal?: AbortSignal): Promise<ContextDeliveryDto> {
    return this.request(`${codeContextPath(sessionId)}/deliveries/${encodeURIComponent(clientMsgId)}`, { signal, notifyForbidden: false });
  }

  public sendCodeMessage(
    sessionId: string,
    body: CodeSendMessageReq,
    replay?: AuthReplayGuardOptions
  ): Promise<CodeSendMessageResult> {
    return this.request<CodeSendMessageResult>(`/api/v1/code/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  public abortCodeSession(
    sessionId: string,
    options?: { force?: boolean }
  ): Promise<{
    aborted: boolean;
    stopping?: boolean;
    stopRequestedAt?: string | null;
    sessionId: string;
  }> {
    return this.request(`/api/v1/code/sessions/${sessionId}/abort`, {
      method: 'POST',
      body: JSON.stringify({ force: options?.force === true }),
    });
  }

  public listCodeApprovals(params?: {
    status?: string;
    sessionId?: string;
    sourceId?: string;
  }): Promise<{ items: CodeApprovalDto[] }> {
    const sp = new URLSearchParams();
    if (params?.status) sp.set('status', params.status);
    if (params?.sessionId) sp.set('sessionId', params.sessionId);
    if (params?.sourceId) sp.set('sourceId', params.sourceId);
    const qs = sp.toString();
    return this.request(`/api/v1/code/approvals${qs ? `?${qs}` : ''}`);
  }

  public decideCodeApproval(
    approvalId: string,
    decision: CodeApprovalDecision,
    options?: { optionId?: string; feedback?: string; beforeAuthReplay?: () => boolean }
  ): Promise<{
    approvalId: string;
    status: string;
    decisionKind?: 'once' | 'always' | 'deny' | null;
    ruleId?: string | null;
    decidedAt: string;
  }> {
    const { beforeAuthReplay, ...bodyOptions } = options ?? {};
    return this.request(`/api/v1/code/approvals/${approvalId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, ...bodyOptions }),
      beforeAuthReplay,
    });
  }

  /** S1：读取 Agent 原生能力目录（refresh 时向在线 Worker 主动探测） */
  public getCodeAgentCapabilities(
    agentId: string,
    refresh = false,
    cwd?: string
  ): Promise<CodeAgentCapabilitiesDto> {
    const params = new URLSearchParams();
    if (refresh) params.set('refresh', 'true');
    if (cwd) params.set('cwd', cwd);
    const qs = params.toString();
    return this.request(
      `/api/v1/code/agents/${encodeURIComponent(agentId)}/capabilities${qs ? `?${qs}` : ''}`
    );
  }

  /** S8：读取当前账号的 7 助手模型偏好（无记录返回 revision=0） */
  public listCodeModelPreferences(): Promise<CodeModelPreferencesListDto> {
    return this.request('/api/v1/code/model-preferences');
  }

  /** S8：保存单个助手的隐藏/收藏/排序；expectedRevision 冲突返回 409 */
  public saveCodeModelPreferences(
    agentId: string,
    body: CodeModelPreferencesUpdateReq
  ): Promise<CodeModelPreferencesDto> {
    return this.request(
      `/api/v1/code/agents/${encodeURIComponent(agentId)}/model-preferences`,
      { method: 'PUT', body: JSON.stringify(body) }
    );
  }

  /** S8：手动检查 Claude 模型清单更新（MIT 快照） */
  public refreshClaudeManifest(): Promise<{
    version: number | string;
    updatedAt: string;
  }> {
    return this.request('/api/v1/code/agents/claude/manifest/refresh', {
      method: 'POST',
    });
  }

  /** O9：读取当前在线 Worker 探测到的 MCP 服务清单 */
  public listCodeMcpServers(): Promise<{ items: CodeMcpServerDto[] }> {
    return this.request('/api/v1/code/mcp/servers');
  }

  /** O9：读取工作区 MCP 策略 */
  public getCodeMcpPolicy(projectId: string): Promise<CodeMcpPolicyDto> {
    return this.request(
      `/api/v1/code/projects/${encodeURIComponent(projectId)}/mcp-policy`
    );
  }

  /** O9：保存工作区 MCP 策略；保存后对新会话生效 */
  public updateCodeMcpPolicy(
    projectId: string,
    body: CodeMcpPolicyUpdateReq
  ): Promise<CodeMcpPolicyDto> {
    return this.request(
      `/api/v1/code/projects/${encodeURIComponent(projectId)}/mcp-policy`,
      { method: 'PUT', body: JSON.stringify(body) }
    );
  }

  /** O9：按条件读取 MCP 审计（脱敏预览） */
  public listCodeMcpAudit(params?: {
    sessionId?: string;
    server?: string;
    status?: string;
    limit?: number;
    cursor?: string | null;
  }): Promise<{ items: CodeMcpAuditDto[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (params?.sessionId) query.set('sessionId', params.sessionId);
    if (params?.server) query.set('server', params.server);
    if (params?.status) query.set('status', params.status);
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.cursor) query.set('cursor', params.cursor);
    const suffix = query.toString() ? `?${query.toString()}` : '';
    return this.request(`/api/v1/code/mcp/audit${suffix}`);
  }

  /** O10：持久队列（刷新/换端不丢） */
  public async listCodeSendQueue(
    sessionId: string,
    clientMsgIds: readonly string[] | undefined,
    identity: QueueRequestIdentity
  ): Promise<CodeSendQueueListDto> {
    this.assertQueueRequestIdentityCurrent(identity);
    const frozenIdentity = freezeQueueRequestIdentity(identity);
    const path = `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/send-queue`;
    const ids = [...new Set(clientMsgIds ?? [])];
    if (ids.length === 0) {
      const result = await this.request<CodeSendQueueListDto>(path, {
        expectedQueueIdentity: frozenIdentity,
      });
      this.assertQueueRequestIdentityCurrent(frozenIdentity);
      return result;
    }

    let items: CodeQueuedSendDto[] = [];
    let statuses: CodeSendQueueListDto['statuses'];
    for (let start = 0; start < ids.length; start += 50) {
      this.assertQueueRequestIdentityCurrent(frozenIdentity);
      const query = new URLSearchParams();
      for (const id of ids.slice(start, start + 50)) query.append('clientMsgId', id);
      const result = await this.request<CodeSendQueueListDto>(`${path}?${query}`, {
        expectedQueueIdentity: frozenIdentity,
      });
      this.assertQueueRequestIdentityCurrent(frozenIdentity);
      items = result.items;
      if (result.statuses) statuses = { ...statuses, ...result.statuses };
    }
    this.assertQueueRequestIdentityCurrent(frozenIdentity);
    return statuses ? { items, statuses } : { items };
  }

  public enqueueCodeSendQueue(
    sessionId: string,
    body: CodeSendMessageReq,
    identity?: QueueRequestIdentity,
    replay?: AuthReplayGuardOptions
  ): Promise<CodeQueuedSendDto> {
    if (identity !== undefined) this.assertQueueRequestIdentityCurrent(identity);
    const frozenIdentity = identity ? freezeQueueRequestIdentity(identity) : null;
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/send-queue`,
      {
        method: 'POST',
        body: JSON.stringify(body),
        ...(frozenIdentity ? { expectedQueueIdentity: frozenIdentity } : {}),
        beforeAuthReplay: replay?.beforeAuthReplay,
      }
    );
  }

  public deleteCodeSendQueueItem(
    sessionId: string,
    itemId: string,
    identity?: QueueRequestIdentity
  ): Promise<CodeSendQueueDeleteDto> {
    if (identity !== undefined) this.assertQueueRequestIdentityCurrent(identity);
    const frozenIdentity = identity ? freezeQueueRequestIdentity(identity) : null;
    return this.request(
      `/api/v1/code/sessions/${encodeURIComponent(sessionId)}/send-queue/${encodeURIComponent(itemId)}`,
      {
        method: 'DELETE',
        ...(frozenIdentity ? { expectedQueueIdentity: frozenIdentity } : {}),
      }
    );
  }

  /** S1：按持久游标补拉会话事件（断线/刷新后不丢历史） */
  public listCodeSessionEvents(
    sessionId: string,
    afterSeq = 0,
    limit = 200,
    filters?: {
      kind?: string;
      runId?: string;
      providerItemId?: string;
    }
  ): Promise<CodeStreamReplayDto> {
    const qs = new URLSearchParams({
      afterSeq: String(afterSeq),
      limit: String(limit),
    });
    if (filters?.kind) qs.set('kind', filters.kind);
    if (filters?.runId) qs.set('runId', filters.runId);
    if (filters?.providerItemId) qs.set('providerItemId', filters.providerItemId);
    return this.request(
      `/api/v1/code/sessions/${sessionId}/events?${qs.toString()}`
    );
  }

  /** S3：按 eventId 读取单条事件（结果卡展开完整输出） */
  public getCodeSessionEvent(
    sessionId: string,
    eventId: string
  ): Promise<CodeStreamReplayDto> {
    const qs = new URLSearchParams({ eventId });
    return this.request(
      `/api/v1/code/sessions/${sessionId}/events?${qs.toString()}`
    );
  }

  /** S9：只读预览当前技能会注入的工作流内容 */
  public previewCodeInjection(body: {
    skill?: string;
    projectId?: string;
    userPrompt?: string;
  }): Promise<{
    finalPrompt: string;
    sources: string[];
    bundleVersion: string;
    detectedProjectRules: string[];
    truncated: boolean;
  }> {
    return this.request('/api/v1/code/workflow/injection-preview', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** S7：全局待回答提问（刷新后铃铛不漏算其他会话） */
  public listPendingCodeQuestions(): Promise<{ items: CodeQuestionDto[] }> {
    return this.request('/api/v1/code/questions?status=pending');
  }

  /** S3：回答原生结构化提问 */
  public answerCodeQuestion(
    questionId: string,
    body: CodeQuestionAnswerReq,
    replay?: AuthReplayGuardOptions
  ): Promise<CodeQuestionDto> {
    return this.request(`/api/v1/code/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify(body),
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  /** S5：分叉原生会话（OpenCode）；返回新会话 */
  public forkCodeSession(sessionId: string, replay?: AuthReplayGuardOptions): Promise<CodeSessionDto> {
    return this.request(`/api/v1/code/sessions/${sessionId}/fork`, {
      method: 'POST',
      beforeAuthReplay: replay?.beforeAuthReplay,
    });
  }

  /** S11：上传附件到目标电脑的 NBot 数据目录（Hub 仅中转，不长期保存） */
  public async uploadCodeAttachment(
    sessionId: string,
    file: File
  ): Promise<CodeAttachmentMetaDto> {
    const form = new FormData();
    form.append('file', file, file.name);
    return this.request(
      `/api/v1/code/sessions/${sessionId}/attachments`,
      { method: 'POST', body: form }
    );
  }

  /** S3：列出会话提问（默认只看未决） */
  public listCodeQuestions(
    sessionId: string,
    status?: 'pending' | 'answered' | 'closed',
    sourceId?: string,
  ): Promise<{ items: CodeQuestionDto[] }> {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (sourceId) params.set('sourceId', sourceId);
    const qs = params.size ? `?${params.toString()}` : '';
    return this.request(
      `/api/v1/code/sessions/${sessionId}/questions${qs}`
    );
  }

  public getCodeWorkflows(): Promise<WorkflowBundleDto> {
    return this.request('/api/v1/code/workflows');
  }

  /** 从固定 GitHub 仓库手动检查更新；失败时后端保留旧版本并返回人话原因 */
  public checkCodeWorkflowsGithub(): Promise<WorkflowBundleDto> {
    return this.request('/api/v1/code/workflows/check-github', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /** 回滚到随仓内置；Worker 会持久化，重启仍用内置 */
  public useBuiltinCodeWorkflows(): Promise<WorkflowBundleDto> {
    return this.request('/api/v1/code/workflows/use-builtin', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  public refreshCodeWorkflows(sourcePath?: string): Promise<WorkflowBundleDto> {
    return this.request('/api/v1/code/workflows/refresh', {
      method: 'POST',
      body: JSON.stringify(sourcePath ? { sourcePath } : {}),
    });
  }

  public injectProjectWorkflow(projectId: string): Promise<InjectWorkflowResp> {
    return this.request(`/api/v1/code/projects/${projectId}/inject-workflow`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true }),
    });
  }

  /** 只读生成工作流升级预览，不写项目、不写清单 */
  public previewCodeWorkflowUpgrade(
    projectId: string
  ): Promise<WorkflowUpgradeReport> {
    return this.request(
      `/api/v1/code/projects/${projectId}/workflow-upgrade/preview`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  }

  /** 确认执行工作流升级；expectedBundleVersion 必须来自预览结果 */
  public applyCodeWorkflowUpgrade(
    projectId: string,
    expectedBundleVersion: string
  ): Promise<WorkflowUpgradeReport> {
    return this.request(`/api/v1/code/projects/${projectId}/workflow-upgrade`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true, expectedBundleVersion }),
    });
  }

  public listNotifyChannels(): Promise<{ items: NotifyChannelDto[] }> {
    return this.request('/api/v1/settings/notifications');
  }

  public upsertNotifyChannel(
    body: NotifyChannelUpsertReq
  ): Promise<NotifyChannelDto> {
    return this.request('/api/v1/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  public deleteNotifyChannel(id: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/settings/notifications/${id}`, {
      method: 'DELETE',
    });
  }

  // ---------- M6 S12 异地加密备份与一键恢复接口（仅主人） ----------

  public getBackupConfig(): Promise<BackupConfigDto> {
    return this.request('/api/v1/settings/backup');
  }

  public saveBackupConfig(body: BackupConfigReq): Promise<BackupConfigDto> {
    return this.request('/api/v1/settings/backup', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  public listBackupRuns(): Promise<{
    items: BackupRunDto[];
    lastFailedRun: BackupRunDto | null;
    restoreRequestVersion?: 1;
  }> {
    return this.request('/api/v1/backups/runs');
  }

  public runBackupNow(): Promise<{ run: BackupRunDto }> {
    return this.request('/api/v1/backups/run', {
      method: 'POST',
      timeoutMs: 60000,
    });
  }

  public restoreBackup(body: BackupRestoreReq, accessToken?: string | null): Promise<{ requestId?: string; run: BackupRunDto }> {
    this.checkRestoreSession(accessToken);
    return this.request('/api/v1/backups/restore', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 60000,
      ...(accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {}),
      // 恢复写入不能由通用 401 续期逻辑自动重放。
      skipRefresh: true,
    });
  }

  /** 仅查询原请求身份，不创建或重发恢复。 */
  public getRestoreRequestStatus(requestId: string, accessToken?: string | null): Promise<{ request: RestoreRequestStatusDto }> {
    this.checkRestoreSession(accessToken);
    return this.request('/api/v1/backups/restore/status', {
      method: 'POST',
      body: JSON.stringify({ requestId }),
      ...(accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {}),
      skipRefresh: true,
      notifyForbidden: false,
    });
  }

  /** 换号或退出时不能用新会话代替旧请求的身份。 */
  private checkRestoreSession(accessToken: string | null | undefined): void {
    if (accessToken !== undefined && (!accessToken || this.hooks.getAccessToken() !== accessToken)) {
      throw new ApiClientError(401, {
        code: ErrorCode.UNAUTHORIZED,
        message: 'Session changed',
        userMessage: '登录状态已变化，请重新查看恢复结果',
      });
    }
  }
}
