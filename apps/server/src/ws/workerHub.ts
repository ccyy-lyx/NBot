/**
 * Worker 反向长连网关（apps/server /ws/worker）：承载旧命令行单槽与桌面设备多连接
 * 职责：
 * 1) 使用固定时间对比校验 X-Worker-Token 认证，拒绝未授权接入；
 * 2) 维护单机在线状态、7 大外部助手快照与 45s 心跳超时检测；
 * 3) 断线或超时瞬间将全部 running/waiting_approval 会话与挂起审批标记为 interrupted_offline，
 *    并仅向 role==='owner' 推送 worker.status / code.stream / code.approval.* 事件（严禁向普通家人暴露）。
 */
import crypto from 'node:crypto';
import {
  invalidatePendingAttentionSources, projectRootCompletion, publishAttentionChange,
  reconcileStaleWaitingStateTx, recordRunAttention, resolveRunAttention, settlePendingAttention, sourceActivitySql,
  withAttentionWriteBatch, type AttentionChange,
} from '../services/codeAttention.js';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  CHAT_READ_ERROR_CODES,
  ContextBlockedProofSchema,
  ContextDeliverySchema,
  ContextExclusionSnapshotSchema,
  ErrorCode,
  WorkflowItemIdSchema,
  isWorkerDeviceInstallUuid,
  normalizeWorkerDeviceInstallId,
  redactSensitiveText,
  sanitizeWorkerDeviceHostname,
  WORKER_DEVICE_ERROR_CODES,
  WORKER_DEVICE_TICKET_HEADER,
  WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL,
  WORKER_EXECUTION_PERMIT_TTL_MS,
  WORKER_EXECUTION_PERMIT_RENEW_MS,
  WORKER_PERMIT_FRAMES,
  WorkerPermitRequestSchema,
  WorkerPermitConfirmSchema,
  type ChatReadTarget,
  type CodeAgentCapabilitiesDto,
  type CodeAgentActivityDto,
  type CodeAgentId,
  type CodeAgentStatusDto,
  type ContextBlockedProof,
  type CodeContextChanged,
  type WorkerRegisterPayload,
  type CodeMessageEventItem,
  type CodeStreamEventDto,
  type CodeStreamEventKind,
  type CodeToolMeta,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  WorkerDeviceConnections,
  type WorkerDeviceLiveConnection,
  type WorkerDeviceSocket,
  type WorkerDeviceTicketRecord,
} from '../services/workerDeviceConnections.js';
import { computePermissionGeneration } from '../services/codeAttentionProtocol.js';
import {
  codeStopEpoch,
  closeActiveCodeDispatch,
  lockCodeDispatchSlot,
  readCodeDispatchInput,
  settleCodeStop,
  retryCodeDispatchStops,
  withCodeSessionDispatch,
  withCodeSessionDispatches,
  withCodeNodeAuthorization,
  type CodeDispatchConnection,
  type CodeDispatchFrame as CapturedWorkerFrame,
  type CodeDispatchSlot,
  type CodeStopResult,
} from '../services/codeDispatchState.js';
import { resolveEffectivePermissions } from '../services/codeTurnContext.js';
import {
  contextExclusionIds,
  readContextDelivery,
  recordContextInjectionEvidence,
  storedBlockedContextProof,
  unknownContextDelivery,
  type ContextInjectionEvidenceInput,
} from '../services/codeSessionContext.js';
import {
  advanceProjectRevocation, confirmRevokedSessionStop, findProjectRevocationNode, readProjectRevocationBatch,
  recordProjectRevocationProbe, PROJECT_REVOCATIONS_KEY, type CodeProjectRevocation,
} from '../services/codeProjectRevocations.js';
import { replayWorktreeCleanupIntents, WORKTREE_CLEANUPS_KEY } from '../services/codeWorktree.js';
import {
  lockDeviceBindingByNodeTx,
  lockDispatchSessionWithInstall,
  readDeviceBindingByNode,
  readOwnershipRow,
  recordLoginGenerationForHelloTx,
  validateOwnedDispatchTx,
  verifyDeviceExecutionPermitEligibility,
} from '../services/workerDeviceDispatch.js';
import type { ClientHub } from './clientHub.js';

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_WORKER_GRACE_MS = 90_000;
const MIN_WORKER_GRACE_MS = 60_000;
const MAX_WORKER_GRACE_MS = 120_000;
const RPC_TIMEOUT_MS = 20_000;
const PROJECT_CONTROL_TIMEOUT_MS = 2_000;
const PROJECT_REPLAY_TIMEOUT_MS = 1_000;
/** 单次授权对账最多轮转的撤权批数，避免单批超时/未全确认时紧循环。 */
const PROJECT_REVOCATION_MAX_ROUNDS = 2;
/** 未结清撤权停止的限速重放间隔：游标轮转覆盖全部目标，不阻塞其他项目派发。 */
const PROJECT_REVOCATION_RETRY_MS = 1_000;
/** e1032 成套升级：现行 Worker 必须声明 authorizationSync=3（分段准备与撤权授权协议）。 */
const REQUIRED_AUTHORIZATION_SYNC = 3;
const MAX_STREAM_BUFFER_BYTES = 512 * 1024;
const MAX_TURN_BUFFERS = 128;
const MAX_EVENT_TEXT_BYTES = 64 * 1024;
const MAX_EVENT_DIFF_BYTES = 256 * 1024;
const MAX_SUMMARY_DETAIL_BYTES = 8 * 1024;
const WORKFLOW_PREAMBLE_MARKER = '【NBot 内置编程工作流运行时指令';
const WORKFLOW_USER_TASK_MARKER = '【主人原始任务指令】';
const OFFLINE_INTERRUPT_NOTICE =
  '因开发电脑离线已中断，请检查本地改动后决定是否重试';
const FROZEN_DEVICE_QUESTION_CLOSED_REASON = '设备授权已失效，提问失效';
/** 冻结事务提交后需统一发布的订阅/卡片/会话快照；只在事务提交后发帧。 */
interface FrozenDeviceSessionSnapshot {
  sessionId: string;
  ownerId: string | null;
  approvalIds: string[];
  questionIds: string[];
}
interface FrozenDeviceSessionsResult {
  frozen: number;
  changes: AttentionChange[];
  sessions: FrozenDeviceSessionSnapshot[];
}
/**
 * S9：冻结匹配条件。提交者失权按 origin_sid 匹配；目标桌面失权按 target_desktop_sid + 原登录代匹配，
 * 两者互不代替，且只冻结对应身份的原任务，保留其他有效登录代。
 */
interface FreezeDeviceSessionsSelector {
  submitterSid?: string | null;
  targetDesktop?: { sid: string; loginGeneration: string } | null;
}
/** 设备连接在当前进程内的派发/登录上下文（仅登记后有效，不影响 CLI 单槽在线语义） */
interface DevicePermitPending {
  challengeId: string;
  sequence: number;
  issuedAtMs: number;
  deadlineMs: number;
  granted: boolean;
}

interface DevicePermitConfirmed {
  challengeId: string;
  sequence: number;
  confirmedAtMs: number;
  validUntilMs: number;
}

interface DevicePermitState {
  pending: DevicePermitPending | null;
  confirmed: DevicePermitConfirmed | null;
  /** 上次挑战发出时刻（单调毫秒） */
  lastChallengeAtMs: number;
  /** 下一次续期挑战的最早时刻；未确认时为空 */
  nextRenewAtMs: number | null;
  firstConfirmed: boolean;
  renewalScheduled: boolean;
  cleanupScheduled: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
}

function createDevicePermitState(): DevicePermitState {
  return {
    pending: null,
    confirmed: null,
    lastChallengeAtMs: 0,
    nextRenewAtMs: null,
    firstConfirmed: false,
    renewalScheduled: false,
    cleanupScheduled: false,
    timers: new Set(),
  };
}

interface DeviceSocketMeta {
  installId: string;
  nodeId: string;
  ownerId: string;
  sid: string;
  revision: number;
  connectionId: string;
  receiptStoreId: string | null;
  contextProtocol: 1 | null;
  loginGeneration: string;
  ready: boolean;
  /** S7：本连接代际的授权目录与代际号；撤权/增量授权/清理只认可同一连接代。 */
  authorizationGeneration: number;
  authorizedDirs: string[];
  /** S9：签发票时的数据代、权限代与执行许可状态 */
  dataEpoch: string;
  permissionGeneration: string;
  socket: WebSocket;
  permitCapable: boolean;
  reconciled: boolean;
  revoking: boolean;
  permitDead: boolean;
  permitSequence: number | null;
  permit: DevicePermitState;
}

/** S7：按节点解析出的完整连接上下文（CLI 或桌面设备），含授权代际与就绪标志。 */
export interface WorkerNodeConnection extends CodeDispatchConnection {
  readonly authorizationGeneration: number;
  readonly authorizedDirs: readonly string[];
  readonly ready: boolean;
}

/**
 * S8（DR-03）：普通聊天 `chat.read_file` 发帧时锁定的连接快照。
 * 回包与送入模型前都必须仍与当前活连接同一对象、同一连接代/登录代与授权代，否则内容不得进入模型。
 */
export interface ChatReadConnectionSnapshot {
  readonly identity: WebSocket;
  readonly nodeId: string;
  readonly channel: 'cli' | 'desktop';
  readonly installId: string | null;
  readonly connectionId: string | null;
  readonly loginGeneration: string | null;
  readonly revision: number | null;
  readonly ownerId: string | null;
  readonly authorizationGeneration: number;
  readonly authorizedDirs: readonly string[];
  readonly ready: boolean;
}

interface WorkerSocketContext {
  nodeId: string;
  receiptStoreId: string | null;
  contextProtocol: 1 | null;
  channel: 'cli' | 'desktop';
  installId: string | null;
  connectionId: string | null;
  ownerId: string | null;
  sid: string | null;
  revision: number | null;
  loginGeneration: string | null;
}

/** 仅设备派发通道需要处理的入站帧类型（心跳/心跳快照由设备独立路径处理） */
const DEVICE_DISPATCH_INBOUND_TYPES = new Set([
  'code.stream',
  'code.queue_ack',
  'code.context.delivery',
  'code.queue_receipt_result',
  'code.abort_ack',
  'code.approval.requested',
  'code.approval_ack',
  'code.approval.withdrawn',
  'code.question.requested',
  'code.session_ref',
  'code.session_account',
]);

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_HELLO_REPLAY_FRAMES = 1000;
const ACTIVE_CODE_STATUSES = new Set(['running', 'waiting_approval', 'waiting_question']);
const RECOVERY_BLOCKED_STATUSES = new Set(['pending', 'recovering', 'recovery_blocked', 'recovery_failed', 'reset_required']);

interface CodeDispatchFrame {
  clientMsgId: string | null;
  runId: string | null;
  dispatchSeq: string | null;
  leaseToken: string | null;
}

interface CodeDispatchQueue {
  id: string;
  status: string;
  run_id: string | null;
  lease_token: string | null;
  lease_mode: string | null;
  lease_transport_state: string | null;
}

interface CodeDispatchSnapshot {
  status: string;
  client_msg_id: string | null;
  dispatch_seq: string | number | null;
  terminal_seq: string | number | null;
}

interface PendingCodeTerminal {
  sessionId: string;
  runId: string;
  seq: string;
  kind: 'done' | 'error';
  clientMsgId: string | null;
}

function readDispatchVersion(value: unknown): string | null {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n ? value : null;
}

function readDispatchFrame(payload: Record<string, unknown>): CodeDispatchFrame | null {
  const { clientMsgId, runId, leaseToken } = payload;
  const dispatchSeq = readDispatchVersion(payload.dispatchSeq);
  if ((payload.dispatchSeq != null && !dispatchSeq) ||
      (clientMsgId != null && (typeof clientMsgId !== 'string' || clientMsgId.length > 64 || clientMsgId.includes('\0'))) ||
      (runId != null && (typeof runId !== 'string' || runId.length > 128 || runId.includes('\0'))) ||
      (leaseToken != null && (typeof leaseToken !== 'string' || leaseToken.length > 64 || leaseToken.includes('\0')))) return null;
  return { clientMsgId: clientMsgId as string || null, runId: runId as string || null,
    leaseToken: leaseToken as string || null, dispatchSeq };
}

function stopping(session: CodeDispatchSlot): boolean {
  return BigInt(session.dispatch_stop_epoch ?? 0) > BigInt(session.dispatch_stop_ack_epoch ?? 0);
}

/** 校验数据库里保存的阻断证明，旧记录缺证明一律不授予取消/闭锁语义。 */
function storedBlockedProof(raw: unknown) {
  return storedBlockedContextProof(raw);
}

/** 一次同步复制的在线安装占用快照；await 后必须核对仍是同一连接和授权代际。 */
export interface OccupancyConnection {
  readonly identity: object;
  readonly nodeId: string;
  readonly installId: string | null;
  readonly authorizedDirs: readonly string[];
  readonly authorizationGeneration: number;
  readonly ready: boolean;
}

/** 把 DTO 与内部“未交外部助手”证明一起写入 context_delivery JSONB；DTO 读取会自动裁剪内部键。 */
function persistedDeliveryJson(delivery: unknown, proof?: unknown): string {
  return JSON.stringify(proof ? { ...(delivery as object), notSubmittedToAssistant: proof } : delivery);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 规范化 Worker 回传/数据库读取的授权目录清单，保持与 CLI 旧逻辑一致的裁剪上限。 */
function normalizeAuthorizedDirs(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((dir): dir is string => typeof dir === 'string' && Boolean(dir.trim()))
    .slice(0, 1000);
}

/**
 * 防御层：运行时若把注入的工作流前言当作正文回传，从气泡与事件里移除。
 * 只移除 NBot 自己生成的固定标记段，不误删正常回答。
 */
export function stripInjectedPreamble(text: string): string {
  if (!text.includes(WORKFLOW_PREAMBLE_MARKER)) return text;
  const start = text.indexOf(WORKFLOW_PREAMBLE_MARKER);
  const endMarker = text.indexOf(WORKFLOW_USER_TASK_MARKER, start);
  const end =
    endMarker >= 0
      ? endMarker + WORKFLOW_USER_TASK_MARKER.length
      : text.length;
  return `${text.slice(0, start)}${text.slice(end)}`.trim();
}

/** 按事件类型截断内容；消息摘要只保留 8KB 预览，完整内容按 eventId 读取 */
export function capStreamContent(
  text: string,
  kind: CodeStreamEventKind,
  toolKind?: string
): { text: string; truncated: boolean; originalBytes?: number } {
  if (!text) return { text, truncated: false };
  const limit =
    kind === 'diff' || toolKind === 'file'
      ? MAX_EVENT_DIFF_BYTES
      : MAX_EVENT_TEXT_BYTES;
  // 按 UTF-8 字节判断，避免中文/emoji 超出标称 KB
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= limit) return { text, truncated: false };
  let cut = text;
  while (Buffer.byteLength(cut, 'utf8') > limit && cut.length > 0) {
    cut = cut.slice(0, Math.floor(cut.length * 0.9));
  }
  return {
    text: `${cut}\n…[已截断]`,
    truncated: true,
    originalBytes: bytes,
  };
}

/** 按 UTF-8 字节截断摘要；events_json 单项 ≤8KB 的硬约束 */
export function capSummaryDetail(value: string): {
  text: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(value, 'utf8') <= MAX_SUMMARY_DETAIL_BYTES) {
    return { text: value, truncated: false };
  }
  const buffer = Buffer.from(value, 'utf8');
  let end = MAX_SUMMARY_DETAIL_BYTES;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  const cut = buffer.subarray(0, end).toString('utf8');
  return { text: cut, truncated: true };
}

/** R3：单项摘要按整条对象 JSON.stringify 后的 UTF-8 字节 ≤ 8192 裁剪 */
function enforceSummaryItemBudget(
  item: CodeMessageEventItem
): CodeMessageEventItem {
  const bytes = (value: unknown): number =>
    Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes(item) <= MAX_SUMMARY_DETAIL_BYTES) return item;
  const candidate: Record<string, unknown> = { ...item, truncated: true };
  const trim = (value: string, limitBytes: number): string => {
    if (Buffer.byteLength(value, 'utf8') <= limitBytes) return value;
    const buffer = Buffer.from(value, 'utf8');
    let end = limitBytes;
    while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
    return buffer.subarray(0, end).toString('utf8');
  };
  for (const limit of [4096, 1024, 256, 0]) {
    for (const key of [
      'detail',
      'diffText',
      'commandText',
      'title',
      'resultPreview',
      'argumentsPreview',
    ]) {
      const value = candidate[key];
      if (typeof value === 'string') candidate[key] = trim(value, limit);
    }
    if (bytes(candidate) <= MAX_SUMMARY_DETAIL_BYTES) {
      return candidate as unknown as CodeMessageEventItem;
    }
  }
  delete candidate.tool;
  delete candidate.eventIds;
  if (bytes(candidate) <= MAX_SUMMARY_DETAIL_BYTES) {
    return candidate as unknown as CodeMessageEventItem;
  }
  return {
    kind: (candidate.kind as CodeMessageEventItem['kind']) ?? 'tool_call',
    eventId: String(candidate.eventId ?? 'summary'),
    status: 'completed',
    detail: '',
    truncated: true,
    timestamp: String(candidate.timestamp ?? new Date().toISOString()),
  };
}

/** 合并思考 delta 为一条消息摘要；按 UTF-8 字节上限截断，不把全文塞进 events_json */
export function mergeThoughtDetail(
  current: string,
  next: string
): { text: string; truncated: boolean } {
  const joined = current && next.startsWith(current) ? next : `${current}${next}`;
  return capSummaryDetail(joined);
}

/** 终态正文：优先本轮累计正文，done 的「本轮完成」只当状态不覆盖正文 */
export function resolveFinalTurnText(
  kind: CodeStreamEventKind,
  bufferText: string,
  eventContent: string
): string {
  if (kind !== 'done' && kind !== 'error') return eventContent;
  if (kind === 'error') {
    return stripInjectedPreamble(
      eventContent.trim() || bufferText.trim()
    ).trim();
  }
  const statusOnly = /^(本轮完成|任务已完成|回合完成|Turn 结束)$/.test(
    eventContent.trim()
  );
  const base =
    bufferText.trim() ||
    (statusOnly ? '' : eventContent.trim());
  return stripInjectedPreamble(base).trim();
}

/** 识别二进制 / UTF-16 输出；这类内容不在文本卡里直接渲染 */
export function detectContentKind(text: string): 'text' | 'binary' | 'utf16' {
  if (!text) return 'text';
  if (text.charCodeAt(0) === 0xfeff || text.startsWith('\uFFFE')) return 'utf16';
  if (text.includes('\u0000')) return 'binary';
  return 'text';
}

const SENSITIVE_KEY_PATTERN =
  /token|secret|password|authorization|credential|api[_-]?key|private[_-]?key/i;

/** R3：事件 payload 显式允许字段；未声明字段一律丢弃，敏感值仍统一脱敏 */
const EVENT_PAYLOAD_ALLOWED_KEYS = new Set([
  'tool',
  'kind',
  'name',
  'server',
  'status',
  'risk',
  'durationMs',
  'argumentsPreview',
  'resultPreview',
  'title',
  'content',
  'file',
  'additions',
  'deletions',
  'path',
  'targetPath',
  'code',
  'agentId',
  'clientMsgId',
  'position',
  'queueLength',
  'fallback',
  'runtimeKind',
  'reason',
  'reqId',
  'questions',
  'responseMode',
  'options',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'models',
  'skills',
  'mcpServers',
  'probedAt',
  'stale',
  'error',
  'message',
  'itemId',
  'providerItemId',
  'parentId',
  'offset',
  'contentKind',
  'truncated',
  'originalBytes',
  'externalSessionRef',
  'sessionId',
  'attachments',
  'mode',
  'servers',
  'value',
  'label',
  'id',
  'type',
  'text',
  'toolCount',
  'enabled',
  'readOnly',
  'inputSchema',
  'description',
  'provider',
  'version',
  'model',
  'supportsResume',
  'reasoningEfforts',
  'contextWindow',
  'maxTokens',
  'serviceTier',
  'command',
  'output',
  'diff',
  'filePath',
  'bytes',
  'sha256',
  'relativePath',
  'encoding',
  'isBinary',
  'byteSize',
  'artifact',
  'scope',
  'actionType',
  'permissionMode',
  'matchKey',
  'providerReqId',
  'mcpServer',
  'mcpTool',
]);

/** 对事件 payload 做显式字段白名单与脱敏；未声明字段绝不透出 */
function sanitizeEventPayload(value: unknown, depth = 0): unknown {
  if (depth > 3) return undefined;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => sanitizeEventPayload(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(
      0,
      50
    )) {
      if (!EVENT_PAYLOAD_ALLOWED_KEYS.has(key)) continue;
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      const next = sanitizeEventPayload(item, depth + 1);
      if (next !== undefined) result[key] = next;
    }
    return result;
  }
  return undefined;
}

interface PendingRpc {
  socket: WebSocket;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** S7：区分 CLI 单槽与设备连接；设备 RPC 只接受所属连接与同一授权代的回包。 */
  channel: 'cli' | 'desktop';
  nodeId: string | null;
  connectionId: string | null;
  authorizationGeneration: number | null;
  /** S8：普通聊天 chat.read_file 绑定发帧时的目标与连接快照；回包和送模型前都要复核。 */
  readSnapshot?: ChatReadConnectionSnapshot;
  readTarget?: ChatReadTarget;
}

export interface WorkerApprovalInbound {
  sessionId: string;
  workerReqId: string;
  actionType: 'file_write' | 'file_delete' | 'terminal_exec';
  targetPath?: string | null;
  diffText?: string | null;
  commandText?: string | null;
  /** M9：工作区内 / 工作区外；老 Worker 缺省按 inside */
  scope?: 'inside' | 'outside';
  permissionMode?: 'full' | 'approval' | 'readonly';
  matchKey?: string | null;
  /** S3：provider 原始请求 ID 与选项列表 */
  providerReqId?: string | null;
  options?: Array<{ kind: string; label: string; optionId: string }>;
  /** M1 S7：MCP 服务/工具来源 */
  mcpServer?: string | null;
  mcpTool?: string | null;
}

export interface WorkerHubHooks {
  /** S10 注册：收到 Worker 敏感操作审批申请时落库并异步触发备用通知 */
  onApprovalRequested?: (req: WorkerApprovalInbound) => Promise<void | (() => void | Promise<void>)>;
  /** 会话中断提交后，继续结算该安装的父子编排。 */
  onWorkerOffline?: (nodeId: string | null) => Promise<void>;
  /** S3 注册：收到原生结构化提问时落库并广播提问卡 */
  onQuestionRequested?: (req: WorkerQuestionInbound) => Promise<void | (() => void | Promise<void>)>;
  /** B2-5 注册：轮次终态落库并广播后，自动派发下一条排队消息 */
  onTurnTerminal?: (
    sessionId: string,
    kind: 'done' | 'error',
    clientMsgId?: string | null,
    terminalRunId?: string | null,
    terminalSeq?: string
  ) => Promise<void>;
  /** 终态编排持久化完成后才能推进同会话队首。 */
  onCodeTerminalProcessed?: (sessionId: string) => Promise<void>;
  /** 停止确认后恢复原生会话，并在恢复完成后推进队首。 */
  onCodeStopConfirmed?: (sessionId: string) => Promise<void>;
  onCodeDispatchInterrupted?: (sessionId: string) => Promise<void>;
  /** 有效阻断证明已原子终止自动子任务后，广播并推进父会话派发/唤醒。 */
  onContextBlockedSubagent?: (runId: string) => Promise<void>;
  /** Worker 上线后先完成原生会话和编排对账。 */
  onWorkerOnline?: () => Promise<void>;
  /** S7：单个设备节点登记就绪后对账该节点的恢复与待办。 */
  onWorkerNodeOnline?: (nodeId: string) => Promise<void>;
  /** 对账完成后再补派空闲会话的队首。 */
  onWorkerDispatchReady?: () => Promise<void>;
}

/** 原生结构化提问入站载荷 */
export interface WorkerQuestionInbound {
  sessionId: string;
  reqId: string;
  title: string;
  questions: Array<{
    id: string;
    title: string;
    message?: string;
    required: boolean;
    multiple: boolean;
    allowCustom: boolean;
    options: Array<{ id: string; label: string; description?: string }>;
  }>;
  responseMode?: 'blocking' | 'followup';
}

function safeTokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 心跳不带 capabilities 时保留上次探测结果，避免刚拿到的模型目录被下一次心跳覆盖 */
function mergeCachedCapabilities(
  incoming: Record<CodeAgentId, CodeAgentStatusDto>,
  previous: Record<CodeAgentId, CodeAgentStatusDto> | null
): Record<CodeAgentId, CodeAgentStatusDto> {
  if (!previous) return incoming;
  for (const id of CODE_AGENT_IDS) {
    const prev = previous[id];
    const next = incoming[id];
    if (!prev?.capabilities || next.capabilities) continue;
    next.capabilities = prev.capabilities;
    next.models = next.models ?? prev.models;
    next.reasoningEfforts = next.reasoningEfforts ?? prev.reasoningEfforts;
    next.modelListSource = next.modelListSource ?? prev.modelListSource;
    next.modelListNote = next.modelListNote ?? prev.modelListNote;
  }
  return incoming;
}

/** 解析 DB 中节点 agents_status（PGlite/PG 可能返回对象或 JSON 文本），损坏值按无缓存处理。 */
function parseStoredAgentsStatus(
  value: unknown
): Record<string, Partial<CodeAgentStatusDto>> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, Partial<CodeAgentStatusDto>>)
        : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, Partial<CodeAgentStatusDto>>)
    : null;
}

/** 构造默认 7 助手离线占位快照，保证前端始终完整展示 7 个外部助手条目 */
export function buildDefaultAgentsStatus(
  raw?: Record<string, Partial<CodeAgentStatusDto>>
): Record<CodeAgentId, CodeAgentStatusDto> {
  const result = {} as Record<CodeAgentId, CodeAgentStatusDto>;
  for (const id of CODE_AGENT_IDS) {
    const item = raw?.[id];
    result[id] = {
      id,
      name: item?.name ?? CODE_AGENT_DISPLAY_NAMES[id],
      ready: Boolean(item?.ready),
      version: item?.version,
      reason: item?.reason ?? (item?.ready ? undefined : '目标电脑离线或未就绪'),
      transport: item?.transport === 'cli' ? 'cli' : 'acp',
      models: item?.models,
      reasoningEfforts: item?.reasoningEfforts,
      modelListSource: item?.modelListSource,
      modelListNote: item?.modelListNote,
      capabilities: item?.capabilities,
    };
  }
  return result;
}

/** Worker 明确拒绝 RPC，与连接中断或传输超时区分。 */
export class WorkerRpcRejection extends Error {
  constructor(message: string, public readonly data?: unknown) {
    super(message);
  }
}

/** S8：聊天读取的连接代、登录代或授权代在回包/送模型前变化时的统一拒绝（只给通俗提示）。 */
function chatReadTargetChangedError(): AppError {
  return new AppError({
    statusCode: 409,
    code: CHAT_READ_ERROR_CODES.TARGET_CHANGED,
    message: 'Chat read target connection or authorization changed',
    userMessage: '目标电脑连接或目录授权已变化，本次读取已取消',
  });
}

/** CLI 或设备握手被拒绝：携带稳定错误码与通俗提示，绝不包含票、凭证或内部堆栈。 */
class WorkerDeviceHelloRejection extends Error {
  constructor(
    public readonly code: string,
    public readonly userMessage: string
  ) {
    super(userMessage);
  }
}

/** 从 HTTP 原始头识别桌面设备连接票专用请求头，并显式暴露重复头。 */
function readWorkerDeviceTicketHeader(request: {
  headers?: Record<string, unknown>;
  raw?: { rawHeaders?: string[] };
}): { present: boolean; duplicate: boolean; value: string | null } {
  const headerName = WORKER_DEVICE_TICKET_HEADER.toLowerCase();
  const rawHeaders = request.raw?.rawHeaders;
  if (Array.isArray(rawHeaders)) {
    let count = 0;
    let firstValue: string | null = null;
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      if (String(rawHeaders[i]).toLowerCase() === headerName) {
        count += 1;
        if (firstValue === null) firstValue = String(rawHeaders[i + 1] ?? '');
      }
    }
    if (count > 0) return { present: true, duplicate: count > 1, value: firstValue };
  }
  const headerValue = request.headers?.[headerName];
  if (headerValue === undefined) return { present: false, duplicate: false, value: null };
  if (Array.isArray(headerValue)) {
    return {
      present: true,
      duplicate: headerValue.length > 1,
      value: headerValue.length ? String(headerValue[0] ?? '') : '',
    };
  }
  const text = String(headerValue);
  return { present: true, duplicate: text.includes(','), value: text };
}

export class WorkerHub {
  private readonly answeringQuestions = new Map<string, Set<string>>();

  public beginQuestionAnswer(sessionId: string, id: string): (() => void) | undefined {
    const active = this.answeringQuestions.get(sessionId) ?? new Set<string>();
    if (active.has(id)) return;
    active.add(id);
    this.answeringQuestions.set(sessionId, active);
    return () => {
      active.delete(id);
      if (!active.size) this.answeringQuestions.delete(sessionId);
    };
  }

  public publishCodeAttention(change: Parameters<typeof publishAttentionChange>[1]): void {
    publishAttentionChange(this.clientHub, change);
  }

  public publishCodeContext(userId: string, change: CodeContextChanged): void {
    this.clientHub.sendCodeContextChanged(userId, change);
  }
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger: FastifyBaseLogger;
  private readonly expectedToken: string;
  private readonly heartbeatTimeoutMs: number;
  private readonly maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance;
  private readonly deviceConnections: WorkerDeviceConnections;
  private readonly activeWork = new Set<Promise<void>>();
  public readonly hooks: WorkerHubHooks = {};

  private socket: WebSocket | null = null;
  /** CLI 换线登记完成前暂挂：验证期间不替换旧连接，但旧连接不再视为可派发在线连接。 */
  private pendingReplacementSocket: WebSocket | null = null;
  private reconcilingSocket: WebSocket | null = null;
  private activeReconcileSocket: WebSocket | null = null;
  private nodeId: string | null = null;
  private workerInstallId: string | null = null;
  private receiptStoreId: string | null = null;
  /** 当前在线安装最近一次确认的授权工作区身份（规范目录清单）。 */
  private activeAuthorizedDirs: string[] = [];
  /** 授权/连接快照代际；每次目录同步、连接切换或授权待同步状态变化时递增。 */
  private authorizationGeneration = 0;
  private readonly registeringSockets = new WeakMap<WebSocket, Array<() => Promise<void>>>();
  private readonly authorizationSyncSockets = new WeakSet<WebSocket>();
  private readonly preciseAuthorizationSockets = new WeakSet<WebSocket>();
  private readonly authorizationPendingSockets = new WeakSet<WebSocket>();
  /** e1032：协议过旧被拒绝的 socket，关闭事件不得触发断线重连/离线状态机。 */
  private readonly rejectedSockets = new WeakSet<WebSocket>();
  private revocationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly contextInstalls = new WeakMap<WebSocket, string>();
  /** S6：按节点索引的已登记设备安装与连接上下文 */
  private readonly deviceInstallByNode = new Map<string, string>();
  private readonly deviceSocketMeta = new WeakMap<WebSocket, DeviceSocketMeta>();
  /** S13：活设备连接 socket 集合，维护/恢复时逐个关闭并清理连接上下文。 */
  private readonly liveDeviceSockets = new Set<WebSocket>();
  /** S9：每安装单调递增的执行许可序号（跨连接代不重置，旧序号回包不会命中新挑战） */
  private readonly devicePermitSequenceByInstall = new Map<string, number>();
  /** S7：设备节点尚未确认的目录增量授权，按节点保留待重连/周期补偿。 */
  private readonly pendingDeviceDirectoryGrants = new Map<string, Set<string>>();
  private readonly flushingDeviceDirectoryGrants = new Set<string>();
  private readonly completingTerminals = new Set<string>();
  private nodeKey = 'primary-pc';
  private online = false;
  /** online | reconnecting | offline；reconnecting 期间保留在途任务，等待 Worker 重连 */
  private connectionState: 'online' | 'reconnecting' | 'offline' = 'offline';
  private reconnectDeadlineAt: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly graceMs: number;
  private lastHeartbeatAt = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private rpcSeq = 0;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  /** B2-2：agy 等活动锁实时状态（agentId -> 活动会话） */
  private readonly agentActivities = new Map<string, CodeAgentActivityDto>();
  /** 同一 Agent 的模型目录探测单飞，避免并发刷新起多个临时会话 */
  private readonly capabilityProbes = new Map<
    string,
    Promise<CodeAgentCapabilitiesDto>
  >();
  /** 正在流式执行中的会话事件缓冲，在 done/error 时写入 code_messages */
  private readonly sessionBuffers = new Map<
    string,
    {
      /** null 表示正文已转为由已提交的本轮事件恢复，活动偏移和过程摘要仍在。 */
      text: string | null;
      firstSeq: string;
      events: CodeMessageEventItem[];
      /** 上一条事件类型：text 不写入 events，但会打断 thought 合并 */
      lastKind?: CodeStreamEventKind;
    }
  >();
  private readonly residentTurnBodies = new Set<string>();
  /** Hub 侧文本累计长度：Worker offset 基于原始 content，Hub 脱敏/截断后长度会变 */
  private readonly hubStreamOffsets = new Map<string, number>();
  /** S1：最近一次 Worker 上报的 7 助手能力快照（离线时仍可展示上次已知能力） */
  private lastAgentsStatus: Record<CodeAgentId, CodeAgentStatusDto> | null = null;
  private closed = false;

  constructor(options: {
    dbContext: DbContext;
    clientHub: ClientHub;
    logger: FastifyBaseLogger;
    workerToken?: string;
    heartbeatTimeoutMs?: number;
    /** 断线宽限毫秒；不传时读 NBOT_WORKER_GRACE_MS，缺省 90 秒，环境值夹在 60–120 秒 */
    graceMs?: number;
    maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance;
    /** 与设备配对路由共享的短票与连接管理器；未传时创建孤立实例（单测用） */
    deviceConnections?: WorkerDeviceConnections;
  }) {
    this.maintenance = options.maintenance;
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
    this.deviceConnections = options.deviceConnections ?? new WorkerDeviceConnections();
    this.expectedToken =
      options.workerToken?.trim() ||
      (options.dbContext.driver === 'pglite'
        ? crypto.randomBytes(24).toString('hex')
        : '');
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    if (typeof options.graceMs === 'number' && Number.isFinite(options.graceMs)) {
      this.graceMs = Math.max(10, Math.floor(options.graceMs));
    } else {
      const raw = Number(process.env.NBOT_WORKER_GRACE_MS);
      const parsed = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WORKER_GRACE_MS;
      this.graceMs = Math.min(MAX_WORKER_GRACE_MS, Math.max(MIN_WORKER_GRACE_MS, parsed));
    }
  }

  public getExpectedToken(): string {
    return this.expectedToken;
  }

  private trackWork(task: Promise<unknown>): void {
    const guard = task.then(() => undefined, () => undefined);
    this.activeWork.add(guard);
    void guard.finally(() => this.activeWork.delete(guard));
  }

  /**
   * 恢复前停止 Worker 实时入口并排空已接纳帧：销毁当前连接且不触发离线写库，
   * 丢弃恢复前代际的迟到帧与异步回调；恢复后由 Worker 重连并针对恢复后的库重新登记。
   */
  public async pauseForMaintenance(): Promise<void> {
    this.clearReconnectTimer();
    if (this.revocationRetryTimer) {
      clearTimeout(this.revocationRetryTimer);
      this.revocationRetryTimer = null;
    }
    this.reconnectDeadlineAt = null;
    const socket = this.socket;
    this.socket = null;
    this.reconcilingSocket = null;
    this.activeReconcileSocket = null;
    this.online = false;
    this.connectionState = 'offline';
    this.nodeId = null;
    this.workerInstallId = null;
    this.receiptStoreId = null;
    this.activeAuthorizedDirs = [];
    this.authorizationGeneration += 1;
    this.rejectPendingRpcs('restore_maintenance', 'all');
    this.agentActivities.clear();
    this.sessionBuffers.clear();
    this.hubStreamOffsets.clear();
    this.residentTurnBodies.clear();
    this.completingTerminals.clear();
    // S13：恢复前关闭全部设备连接并清理连接/许可/待补授权上下文，旧票与旧订阅不得跨代存活。
    for (const deviceSocket of [...this.liveDeviceSockets]) {
      const meta = this.deviceSocketMeta.get(deviceSocket);
      if (meta) this.clearDevicePermitTimers(meta);
      this.deviceSocketMeta.delete(deviceSocket);
      this.deviceConnections.removeSocket(deviceSocket as unknown as WorkerDeviceSocket);
      this.rejectPendingRpcsForSocket(deviceSocket, 'restore_maintenance');
      try {
        if (deviceSocket.readyState === 0 || deviceSocket.readyState === 1) {
          deviceSocket.close(1012, 'MAINTENANCE');
        }
      } catch {
        // 忽略关闭异常
      }
    }
    this.liveDeviceSockets.clear();
    this.deviceInstallByNode.clear();
    this.pendingDeviceDirectoryGrants.clear();
    this.flushingDeviceDirectoryGrants.clear();
    this.devicePermitSequenceByInstall.clear();
    if (socket && socket.readyState === 1) {
      try {
        socket.close(1012, 'MAINTENANCE');
      } catch {
        // 忽略
      }
    }
    for (;;) {
      const pending = [...this.activeWork];
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  public isOnline(): boolean {
    return (
      this.online &&
      this.socket !== null &&
      this.socket.readyState === 1 &&
      this.pendingReplacementSocket === null
    );
  }

  /** 宽限/离线异步兜底期间可能已有新连接握手完成，用独立检查避免旧闭包类型收窄误判。 */
  private hasOpenSocket(): boolean {
    return Boolean(this.socket && this.socket.readyState === 1);
  }

  /** 自动派发须等本次连接的恢复、授权同步与编排对账完成。 */
  public isQueueDispatchReady(): boolean {
    return this.isOnline() && this.reconcilingSocket !== this.socket && this.socket !== null &&
      !this.registeringSockets.has(this.socket) && !this.authorizationPendingSockets.has(this.socket);
  }

  /** 新运行帧须等待连接级恢复、授权同步、封口和子任务对账全部完成。 */
  public isRunDispatchReady(): boolean {
    return this.isQueueDispatchReady();
  }

  /** 同步复制当前在线安装的占用判断快照；不包含可变的目录引用。 */
  public captureOccupancyConnection(): OccupancyConnection | null {
    if (!this.isOnline() || !this.socket || !this.nodeId) return null;
    const socket = this.socket;
    const contextInstall = this.contextInstalls.get(socket) ?? null;
    const authorizedDirs = Object.freeze([...this.activeAuthorizedDirs]);
    return Object.freeze({
      identity: socket,
      nodeId: this.nodeId,
      installId: contextInstall ?? this.workerInstallId,
      authorizedDirs,
      authorizationGeneration: this.authorizationGeneration,
      ready: !this.registeringSockets.has(socket) && !this.authorizationPendingSockets.has(socket) &&
        this.reconcilingSocket !== socket,
    });
  }

  /** S7：同步复制全部在线连接（CLI 与已登记设备）的占用快照，供离线偏好/排队按真实占用判断。 */
  public captureOccupancyConnections(): OccupancyConnection[] {
    const snapshots: OccupancyConnection[] = [];
    const cli = this.captureOccupancyConnection();
    if (cli) snapshots.push(cli);
    for (const nodeId of new Set(this.deviceInstallByNode.keys())) {
      const connection = this.captureDeviceNodeConnection(nodeId);
      if (!connection) continue;
      snapshots.push(Object.freeze({
        identity: connection.identity,
        nodeId: connection.nodeId,
        installId: connection.installId ?? null,
        authorizedDirs: connection.authorizedDirs,
        authorizationGeneration: connection.authorizationGeneration,
        ready: connection.ready,
      }));
    }
    return snapshots;
  }

  /** 定期对账可重试未完成的上线对账，RPC 正在执行时共享原请求。 */
  public retryWorkerReconcile(): void {
    const socket = this.socket;
    if (socket && this.isOnline() && this.reconcilingSocket === socket && this.activeReconcileSocket !== socket) {
      void this.reconcileWorkerConnection(socket);
    }
  }

  public getActiveNodeId(): string | null {
    if (this.pendingReplacementSocket) return null;
    if (this.socket && !this.online) return null;
    return this.nodeId;
  }

  /** 按安装号读取当前内存中的设备活连接；历史 DB 心跳不参与在线判定。 */
  public getLiveDeviceConnection(installId: string): WorkerDeviceLiveConnection | null {
    return this.deviceConnections.getLiveConnection(installId);
  }

  /** 当前在线安装确认过的授权工作区身份；离线或换线后不沿用旧连接。 */
  public getActiveAuthorizedDirs(): string[] {
    if (!this.isOnline()) return [];
    return [...this.activeAuthorizedDirs];
  }

  /** 当前连接态：online / reconnecting / offline */
  public getConnectionState(): 'online' | 'reconnecting' | 'offline' {
    return this.connectionState;
  }

  /** 宽限期剩余毫秒；非重连态返回 0 */
  public getGraceRemainingMs(): number {
    if (this.connectionState !== 'reconnecting' || this.reconnectDeadlineAt === null) {
      return 0;
    }
    return Math.max(0, this.reconnectDeadlineAt - Date.now());
  }

  /** 当前宽限毫秒配置，供状态接口/测试读取 */
  public getGraceMs(): number {
    return this.graceMs;
  }

  /** S1：读取最近一次 Worker 上报的能力快照（离线时返回上次已知值） */
  public getLastAgentsStatus(): Record<CodeAgentId, CodeAgentStatusDto> | null {
    return this.lastAgentsStatus;
  }

  public findCapabilities(agentId: CodeAgentId): CodeAgentCapabilitiesDto | null {
    return this.lastAgentsStatus?.[agentId]?.capabilities ?? null;
  }

  /** 同一 Agent 的并发探测合并为一次，避免打开多个 app-server/临时 ACP 会话 */
  public probeCapabilities(
    agentId: CodeAgentId,
    cwd?: string
  ): Promise<CodeAgentCapabilitiesDto> {
    const key = `${agentId}:${cwd ?? ''}`;
    const existing = this.capabilityProbes.get(key);
    if (existing) return existing;
    const probe = this.callWorkerRpc<CodeAgentCapabilitiesDto>(
      'code.capabilities',
      {
        agentId,
        ...(cwd ? { cwd } : {}),
        refresh: true,
      },
      10_000
    ).finally(() => {
      this.capabilityProbes.delete(key);
    });
    this.capabilityProbes.set(key, probe);
    return probe;
  }

  /** 手动检查 Claude 清单更新：拉取 T3 MIT 清单并写 Worker 本地缓存 */
  public refreshClaudeManifest(): Promise<{
    version: number | string;
    updatedAt: string;
  }> {
    return this.callWorkerRpc<{ version: number | string; updatedAt: string }>(
      'code.claude_manifest_refresh',
      {},
      20_000
    );
  }

  /** 缓存一次成功探测的模型目录，供会话创建/切换校验立即使用 */
  public cacheCapabilities(
    agentId: CodeAgentId,
    capabilities: CodeAgentCapabilitiesDto
  ): void {
    const status = this.lastAgentsStatus ?? buildDefaultAgentsStatus();
    const current = status[agentId];
    status[agentId] = {
      ...current,
      capabilities,
      models:
        capabilities.models.length > 0
          ? capabilities.models
          : current?.models,
      reasoningEfforts:
        capabilities.efforts.length > 0
          ? capabilities.efforts
          : current?.reasoningEfforts,
      modelListSource: current?.modelListSource,
      modelListNote: capabilities.catalog?.note ?? capabilities.reason,
    };
    this.lastAgentsStatus = status;
  }

  /** 供 Code 路由在落库后向主人三端广播（仅 owner） */
  public broadcastToOwner(type: string, payload: Record<string, unknown>): void {
    this.clientHub.broadcastToRole('owner', type, payload);
  }

  /** 注册 /ws/worker 反向长连端点 */
  public registerRoute(app: FastifyInstance): void {
    this.startWatchdog();

    app.get('/ws/worker', { websocket: true }, (socket, request) => {
      if (this.maintenance && !this.maintenance.isAccepting()) {
        try {
          socket.close(1013, 'MAINTENANCE');
        } catch {
          // 忽略
        }
        return;
      }
      // 专用票头一旦出现即走设备连接路径；缺协议值、重复票、混用旧 token 或票错误均拒绝，绝不降级到 CLI 通道。
      const deviceTicketHeader = readWorkerDeviceTicketHeader(request);
      if (deviceTicketHeader.present) {
        this.registerDeviceSocket(socket, request, deviceTicketHeader);
        return;
      }
      const headerToken = String(request.headers['x-worker-token'] ?? '').trim();
      let authed =
        Boolean(this.expectedToken) &&
        Boolean(headerToken) &&
        safeTokenEquals(headerToken, this.expectedToken);

      if (headerToken && !authed) {
        socket.close(4001, 'Invalid worker token');
        return;
      }

      const authTimer = setTimeout(() => {
        if (!authed && socket.readyState === 1) {
          socket.close(4001, 'Worker auth timeout');
        }
      }, 5000);

      socket.on('message', (raw) => {
        const acceptedGeneration = this.maintenance?.currentGeneration() ?? 0;
        let msg: {
          type?: string;
          reqId?: string;
          ok?: boolean;
          data?: unknown;
          error?: string;
          payload?: Record<string, unknown>;
        };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }

        if (msg.type === 'worker.hello' && msg.payload) {
          if (this.maintenance && !this.maintenance.isAccepting()) {
            try {
              socket.close(1013, 'MAINTENANCE');
            } catch {
              // 忽略
            }
            return;
          }
          const bodyToken = String(msg.payload.token ?? '').trim();
          if (!authed) {
            authed =
              Boolean(this.expectedToken) &&
              Boolean(bodyToken) &&
              safeTokenEquals(bodyToken, this.expectedToken);
          }
          if (!authed) {
            clearTimeout(authTimer);
            socket.close(4001, 'Invalid worker token');
            return;
          }
          clearTimeout(authTimer);
          // e1032 成套升级：先拒绝旧协议，再登记/替换在线连接，旧连接不得覆盖当前连接或改动任何待办状态。
          if (msg.payload.authorizationSync !== REQUIRED_AUTHORIZATION_SYNC) {
            this.rejectOutdatedWorker(socket, msg.payload.authorizationSync);
            return;
          }
          // 连接票只能出现在桌面专用请求头；CLI 通道正文携带票按混用协议拒绝。
          if (Object.prototype.hasOwnProperty.call(msg.payload, 'ticket')) {
            this.rejectedSockets.add(socket);
            this.sendWorkerErrorAndClose(
              socket,
              WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_MIXED,
              '连接票只能放在桌面专用请求头中',
              4001
            );
            return;
          }
          if (this.registeringSockets.has(socket) || this.socket === socket) return;
          this.registeringSockets.set(socket, []);
          this.trackWork(this.handleWorkerHello(socket, msg.payload).catch((err) => {
            if (this.activeReconcileSocket === socket) this.activeReconcileSocket = null;
            if (this.reconcilingSocket === socket) this.reconcilingSocket = null;
            this.registeringSockets.delete(socket);
            if (err instanceof WorkerDeviceHelloRejection) {
              this.rejectedSockets.add(socket);
              this.sendWorkerErrorAndClose(socket, err.code, err.userMessage, 4001);
              return;
            }
            this.logger.warn(
              { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
              'Worker 上线登记失败'
            );
            socket.close(1011, 'Worker registration failed');
          }));
          return;
        }

        if (!authed) {
          clearTimeout(authTimer);
          socket.close(4001, 'Worker unauthenticated');
          return;
        }

        // 新连接在握手登记完成前可能先到重放帧：它仍是等待替换的候选连接，须进入登记缓冲，
        // 旧在线连接在候选校验通过前保持原状并继续处理自己的帧。
        const isRegisteringReplacement =
          this.pendingReplacementSocket === socket && this.registeringSockets.has(socket);
        if (this.socket !== socket && !isRegisteringReplacement) return;
        if (msg.type === 'rpc.response' && msg.reqId) {
          const pending = this.pendingRpcs.get(msg.reqId);
          if (pending?.socket === socket) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(msg.reqId);
            if (pending.readSnapshot && pending.readTarget) {
              // S8：CLI chat.read_file 回包必须仍绑定发帧时的节点、连接对象与授权代，变化则拒绝。
              if (
                !this.verifyChatReadSnapshot(pending.readSnapshot, pending.readTarget)
              ) {
                pending.reject(chatReadTargetChangedError());
              } else if (msg.ok) {
                pending.resolve(msg.data);
              } else {
                pending.reject(
                  new WorkerRpcRejection(msg.error || 'Worker RPC failed', msg.data)
                );
              }
            } else if (msg.ok) {
              pending.resolve(msg.data);
            } else {
              pending.reject(new WorkerRpcRejection(msg.error || 'Worker RPC failed', msg.data));
            }
          }
          return;
        }
        if (!msg.type || !msg.payload) return;
        const { type, payload } = msg;
        const apply = (): Promise<void> => {
          const task = (async () => {
            const stillCandidate =
              this.pendingReplacementSocket === socket && this.registeringSockets.has(socket);
            if (this.socket !== socket && !stillCandidate) return;
            if (this.maintenance && !this.maintenance.isGenerationCurrent(acceptedGeneration)) return;
            try {
              await this.handleWorkerPayload(socket, type, payload);
            } catch (err) {
              this.logger.warn({ type, err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
                'Worker 帧处理失败');
            }
          })();
          this.trackWork(task);
          return task;
        };
        const pending = this.registeringSockets.get(socket);
        if (pending) {
          if (pending.length >= MAX_HELLO_REPLAY_FRAMES) {
            socket.close(1013, 'Worker registration replay overflow');
          } else {
            pending.push(apply);
          }
        } else {
          void apply();
        }
      });

      socket.once('close', () => {
        clearTimeout(authTimer);
        this.registeringSockets.delete(socket);
        if (this.maintenance && !this.maintenance.isAccepting()) return;
        // 被拒绝的旧协议 socket 从未注册，也不得触发断线宽限/离线或影响当前连接。
        if (this.rejectedSockets.has(socket)) return;
        if (this.socket === socket || this.socket === null) {
          this.handleWorkerDisconnect('socket_closed');
        }
      });
    });
  }

  /** e1032：旧协议 Worker 返回清晰的成套升级错误并关闭该 socket，不注册、不覆盖当前在线连接。 */
  private rejectOutdatedWorker(socket: WebSocket, authorizationSync: unknown): void {
    this.rejectedSockets.add(socket);
    this.logger.warn(
      { authorizationSync: typeof authorizationSync === 'number' ? authorizationSync : null },
      '拒绝旧协议 Worker，请先成套升级 Worker'
    );
    try {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({
          type: 'worker.error',
          payload: {
            code: 'WORKER_UPGRADE_REQUIRED',
            message: '请先成套升级 Worker（当前要求 authorizationSync: 3）',
          },
        }));
      }
    } catch {
      // 忽略发送失败，仍须关闭该连接
    }
    try {
      socket.close(4003, '请先成套升级 Worker');
    } catch {
      // 忽略关闭失败
    }
  }

  /** 统一发送脱敏 worker.error 并关闭未通过校验的连接；不携带票、凭证或堆栈。 */
  private sendWorkerErrorAndClose(
    socket: WebSocket,
    code: string,
    message: string,
    closeCode: number
  ): void {
    try {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'worker.error', payload: { code, message } }));
      }
    } catch {
      // 忽略发送失败，仍须关闭连接
    }
    try {
      if (socket.readyState === 1 || socket.readyState === 0) {
        socket.close(closeCode, message.slice(0, 120));
      }
    } catch {
      // 忽略关闭失败
    }
  }

  /**
   * 设备连接路径（/ws/worker + 专用票头）：
   * 1) 票头只在握手时消费，先校验协议值（authorizationSync 精确 3），再预占票并做数据库事务复验；
   * 2) 验证通过前不注册、不替换任何连接、不广播/不推进派发状态；
   * 3) 成功绑定/复用节点后向本 socket 回 worker.registered，再登记活连接并关闭被替换旧 socket。
   */
  private registerDeviceSocket(
    socket: WebSocket,
    request: { headers: Record<string, unknown>; raw?: { rawHeaders?: string[] } },
    header: { present: boolean; duplicate: boolean; value: string | null }
  ): void {
    let phase: 'hello' | 'validating' | 'registered' | 'rejected' = 'hello';
    const cliHeaderToken = String(request.headers['x-worker-token'] ?? '').trim();

    const reject = (code: string, userMessage: string): void => {
      if (phase === 'rejected') return;
      phase = 'rejected';
      this.rejectedSockets.add(socket);
      this.sendWorkerErrorAndClose(socket, code, userMessage, 4001);
    };

    const authTimer = setTimeout(() => {
      if (phase === 'hello') {
        reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID, '设备连接握手超时');
      }
    }, 5000);

    if (header.duplicate) {
      reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_MIXED, '连接票请求头重复');
      return;
    }
    if (cliHeaderToken) {
      reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_MIXED, '桌面连接不得混用旧 Worker 令牌');
      return;
    }
    const ticketValue = header.value ?? '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticketValue)) {
      reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID, '连接票缺失或格式无效');
      return;
    }

    socket.on('message', (raw) => {
      if (phase === 'rejected') return;
      let msg: {
        type?: string;
        payload?: Record<string, unknown>;
        reqId?: string;
        ok?: boolean;
        data?: unknown;
        error?: string;
      };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (phase === 'hello') {
        if (msg.type !== 'worker.hello' || !msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) {
          clearTimeout(authTimer);
          reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID, '设备连接必须先完成握手');
          return;
        }
        clearTimeout(authTimer);
        if (this.maintenance && !this.maintenance.isAccepting()) {
          phase = 'rejected';
          try {
            socket.close(1013, 'MAINTENANCE');
          } catch {
            // 忽略
          }
          return;
        }
        const payload = msg.payload;
        // 协议版本先于任何票消费与登记判定。
        if (payload.authorizationSync !== REQUIRED_AUTHORIZATION_SYNC) {
          phase = 'rejected';
          this.rejectOutdatedWorker(socket, payload.authorizationSync);
          return;
        }
        // S9：执行许可协议能力声明（可选字段，缺省表示旧设备连接，保持既有派发兼容）。
        const declaredPermit = payload.executionPermit ?? payload.permitProtocol;
        if (declaredPermit !== undefined && declaredPermit !== WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL) {
          reject(
            WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_PERMIT_UNSUPPORTED,
            '桌面端执行许可协议版本不受支持，请升级后重连'
          );
          return;
        }
        const permitCapable = declaredPermit === WORKER_DEVICE_EXECUTION_PERMIT_PROTOCOL;
        if (typeof payload.token === 'string' && payload.token.trim()) {
          reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_MIXED, '桌面连接不得混用旧 Worker 令牌');
          return;
        }
        if (Object.prototype.hasOwnProperty.call(payload, 'ticket')) {
          reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_MIXED, '连接票只能放在桌面专用请求头中');
          return;
        }
        const normalizedInstallId = normalizeWorkerDeviceInstallId(payload.installId);
        if (!normalizedInstallId || !isWorkerDeviceInstallUuid(normalizedInstallId)) {
          reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID, '设备握手缺少有效的安装标识');
          return;
        }
        const reservation = this.deviceConnections.reserveTicket(ticketValue, normalizedInstallId);
        if (!reservation.ok) {
          const codeByReason: Record<typeof reservation.reason, string> = {
            ticket_invalid: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID,
            ticket_expired: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_EXPIRED,
            ticket_stale: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_STALE,
            ticket_install_mismatch: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID,
          };
          const messageByReason: Record<typeof reservation.reason, string> = {
            ticket_invalid: '连接票无效或已使用',
            ticket_expired: '连接票已过期，请重新取票',
            ticket_stale: '连接票已被更新的授权连接取代',
            ticket_install_mismatch: '连接票与安装标识不匹配',
          };
          reject(codeByReason[reservation.reason], messageByReason[reservation.reason]);
          return;
        }
        phase = 'validating';
        const ticketRecord = reservation.record;
        this.trackWork(
          (async () => {
            try {
              const nodeResult = await this.registerDeviceHello(payload, ticketRecord);
              if (this.closed || socket.readyState !== 1) {
                reservation.release();
                return;
              }
              const finalized = reservation.finalize();
              if (!finalized.ok) {
                const code =
                  finalized.reason === 'ticket_expired'
                    ? WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_EXPIRED
                    : finalized.reason === 'ticket_stale'
                      ? WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_STALE
                      : WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID;
                reject(code, '连接票已失效，请重新取票');
                return;
              }
              const registeredPayload = {
                installId: ticketRecord.installId,
                workerNodeId: nodeResult.nodeId,
                revision: ticketRecord.revision,
                connectionId: ticketRecord.connectionId,
              };
              const registration = this.deviceConnections.registerConnection({
                installId: ticketRecord.installId,
                nodeId: nodeResult.nodeId,
                ownerId: ticketRecord.ownerId,
                sid: ticketRecord.sid,
                revision: ticketRecord.revision,
                connectionId: ticketRecord.connectionId,
                sequence: ticketRecord.sequence,
                socket: socket as unknown as WorkerDeviceSocket,
              });
              if (!registration.ok) {
                reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_STALE, '连接已被更新的连接取代');
                return;
              }
              const deviceSocket = socket as unknown as WebSocket;
              const socketMeta: DeviceSocketMeta = {
                installId: ticketRecord.installId,
                nodeId: nodeResult.nodeId,
                ownerId: ticketRecord.ownerId,
                sid: ticketRecord.sid,
                revision: ticketRecord.revision,
                connectionId: ticketRecord.connectionId,
                receiptStoreId:
                  payload.dispatchProtocol === 1 && typeof payload.receiptStoreId === 'string' &&
                  UUID_PATTERN.test(payload.receiptStoreId)
                    ? payload.receiptStoreId.toLowerCase()
                    : null,
                contextProtocol: payload.contextProtocol === 1 ? 1 : null,
                loginGeneration: nodeResult.loginGeneration,
                ready: false,
                authorizationGeneration: 0,
                authorizedDirs: [...nodeResult.authorizedDirs],
                dataEpoch: ticketRecord.dataEpoch,
                permissionGeneration: ticketRecord.permissionGeneration,
                socket: deviceSocket,
                permitCapable,
                reconciled: !permitCapable,
                revoking: false,
                permitDead: false,
                permitSequence: null,
                permit: createDevicePermitState(),
              };
              this.deviceSocketMeta.set(deviceSocket, socketMeta);
              this.liveDeviceSockets.add(deviceSocket);
              try {
                socket.send(JSON.stringify({ type: 'worker.registered', payload: registeredPayload }));
              } catch {
                this.deviceSocketMeta.delete(deviceSocket);
                this.liveDeviceSockets.delete(deviceSocket);
                this.deviceConnections.removeSocket(socket as unknown as WorkerDeviceSocket);
                if (this.deviceInstallByNode.get(nodeResult.nodeId) === ticketRecord.installId &&
                    !registration.replaced) {
                  this.deviceInstallByNode.delete(nodeResult.nodeId);
                }
                if (registration.replaced) {
                  this.deviceConnections.restoreConnection(registration.replaced);
                }
                try {
                  socket.close(1011, 'Worker registration response failed');
                } catch {
                  // 忽略
                }
                phase = 'rejected';
                return;
              }
              socketMeta.ready = true;
              this.deviceInstallByNode.set(nodeResult.nodeId, ticketRecord.installId);
              if (
                registration.replaced &&
                registration.replaced.socket !== (socket as unknown as WorkerDeviceSocket) &&
                registration.replaced.socket.readyState === 1
              ) {
                // S7：被替换的旧连接未完成 RPC 一律作废，避免迟到回包写入新连接代际。
                this.rejectPendingRpcsForSocket(
                  registration.replaced.socket as unknown as WebSocket,
                  'device_connection_replaced'
                );
                try {
                  registration.replaced.socket.close(4009, 'Replaced by new device connection');
                } catch {
                  // 忽略
                }
              }
              phase = 'registered';
              if (socketMeta.permitCapable) {
                // S9：先完成撤权/停止/目录对账再发出首份执行许可挑战；派发与可执行 RPC 在确认前保持关闭。
                this.trackWork(this.reconcileAndStartDevicePermit(socketMeta));
              } else {
                // S9：旧版桌面端未声明执行许可协议，仅保留连接/查询兼容并提示升级；不触发恢复或队列补派。
                this.logger.warn(
                  { installId: ticketRecord.installId, nodeId: nodeResult.nodeId },
                  '旧版桌面端未声明执行许可协议，仅允许连接与查询，请升级桌面端后重新连接'
                );
                // 安全对账仍保留：待确认撤权与停止经白名单帧/只读 RPC 重放（无待办时零帧）。
                void this.retryProjectRevocations().catch((error: unknown) => {
                  this.logger.warn(
                    { nodeId: nodeResult.nodeId, err: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
                    '旧版设备连接登记后待办重放失败'
                  );
                });
                void this.retryNodeDispatchStops([nodeResult.nodeId]).catch((error: unknown) => {
                  this.logger.warn(
                    { nodeId: nodeResult.nodeId, err: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
                    '旧版设备连接登记后停止重放失败'
                  );
                });
              }
            } catch (error) {
              reservation.release();
              if (error instanceof WorkerDeviceHelloRejection) {
                this.logger.warn(
                  { installId: ticketRecord.installId, code: error.code },
                  '设备 Worker 连接校验未通过'
                );
                reject(error.code, error.userMessage);
                return;
              }
              this.logger.warn(
                {
                  installId: ticketRecord.installId,
                  err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
                },
                '设备 Worker 上线登记失败'
              );
              reject(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID, '设备连接登记失败，请重试');
            }
          })()
        );
        return;
      }
      // 已注册设备连接：心跳刷新自己的节点快照；S6 起业务入站帧按连接节点归属校验后进入统一处理。
      if (phase !== 'registered') return;
      const current = this.deviceConnections.getConnectionBySocket(
        socket as unknown as WorkerDeviceSocket
      );
      if (!current) return;
      // S9：执行许可协议帧（挑战回执请求/确认）不走业务节点门队列，由独立处理函数逐项复验连接代与许可状态。
      if (
        (msg.type === WORKER_PERMIT_FRAMES.request || msg.type === WORKER_PERMIT_FRAMES.confirm) &&
        msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
      ) {
        const permitMeta = this.deviceSocketMeta.get(socket as unknown as WebSocket);
        if (!permitMeta?.permitCapable || !permitMeta.ready) return;
        this.trackWork(
          msg.type === WORKER_PERMIT_FRAMES.request
            ? this.handleDevicePermitRequest(socket as unknown as WebSocket, permitMeta, current, msg.payload)
            : this.handleDevicePermitConfirm(socket as unknown as WebSocket, permitMeta, current, msg.payload)
        );
        return;
      }
      // S7：设备 RPC 回包只接受所属连接、同一连接代与同一授权代的待决请求；旧连接回包直接丢弃。
      if (msg.type === 'rpc.response' && typeof msg.reqId === 'string') {
        const meta = this.deviceSocketMeta.get(socket as unknown as WebSocket);
        const live = this.deviceConnections.getLiveConnection(current.installId);
        const pending = this.pendingRpcs.get(msg.reqId);
        if (
          pending?.readSnapshot &&
          pending.readTarget &&
          pending.socket === (socket as unknown as WebSocket)
        ) {
          // S8：chat.read_file 回包按发帧时快照复核目标、连接代、登录代与授权代；失效则明确拒绝。
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(msg.reqId);
          const sameConnection =
            Boolean(meta?.ready) &&
            live === current &&
            meta?.installId === current.installId &&
            meta?.nodeId === pending.nodeId &&
            meta?.connectionId === pending.connectionId;
          if (
            !sameConnection ||
            !this.verifyChatReadSnapshot(pending.readSnapshot, pending.readTarget)
          ) {
            pending.reject(chatReadTargetChangedError());
          } else if (msg.ok) {
            pending.resolve(msg.data);
          } else {
            pending.reject(
              new WorkerRpcRejection(msg.error || 'Worker RPC failed', msg.data)
            );
          }
          return;
        }
        if (meta?.ready && live === current && meta.installId === current.installId &&
            meta.connectionId === current.connectionId) {
          if (pending && pending.socket === (socket as unknown as WebSocket) && pending.channel === 'desktop' &&
              pending.nodeId === meta.nodeId && pending.connectionId === meta.connectionId &&
              (pending.authorizationGeneration == null ||
                pending.authorizationGeneration === meta.authorizationGeneration)) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(msg.reqId);
            if (msg.ok) {
              pending.resolve(msg.data);
            } else {
              pending.reject(
                new WorkerRpcRejection(msg.error || 'Worker RPC failed', msg.data)
              );
            }
          }
        }
        return;
      }
      if (!msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) return;
      const devicePayload = msg.payload;
      if (msg.type === 'worker.heartbeat') {
        const touched = this.deviceConnections.touchConnection(
          socket as unknown as WorkerDeviceSocket
        );
        if (!touched) return;
        const hbMeta = this.deviceSocketMeta.get(socket as unknown as WebSocket);
        if (hbMeta?.permitCapable) {
          this.evaluateDevicePermit(hbMeta);
          if (hbMeta.permitDead) return;
        }
        this.trackWork(this.handleDeviceWorkerHeartbeat(touched, devicePayload));
        return;
      }
      if (!msg.type || !DEVICE_DISPATCH_INBOUND_TYPES.has(msg.type)) return;
      const inboundType = msg.type;
      const meta = this.deviceSocketMeta.get(socket as unknown as WebSocket);
      if (!meta?.ready || meta.installId !== current.installId || meta.connectionId !== current.connectionId) return;
      if (meta.revoking || meta.permitDead) return;
      if (!meta.permitCapable) {
        // S9：旧版桌面端仅允许连接/查询，业务入站帧（流、收据、审批/提问等）一律忽略。
        this.logger.warn(
          { installId: meta.installId, type: inboundType },
          '旧版桌面端未声明执行许可协议，忽略业务入站帧'
        );
        return;
      }
      this.evaluateDevicePermit(meta);
      if (meta.permitDead || meta.revoking) return;
      if (!this.isPermitGateOpen(meta, current)) return;
      const live = this.deviceConnections.getLiveConnection(current.installId);
      if (!live || live !== current) return;
      this.trackWork(
        withCodeNodeAuthorization(this.dbContext, meta.nodeId, () =>
          this.handleWorkerPayload(socket as unknown as WebSocket, inboundType, devicePayload)
        ).catch((error: unknown) => {
          this.logger.warn(
            {
              type: msg.type,
              err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            },
            '设备 Worker 帧处理失败'
          );
        })
      );
    });

    socket.once('close', () => {
      clearTimeout(authTimer);
      if (phase === 'rejected') return;
      // 只有该 socket 仍是当前连接时才移除，迟到旧 close 不影响新连接或邻机。
      const closingMeta = this.deviceSocketMeta.get(socket as unknown as WebSocket);
      if (closingMeta) this.clearDevicePermitTimers(closingMeta);
      const removed = this.deviceConnections.removeSocket(socket as unknown as WorkerDeviceSocket);
      this.deviceSocketMeta.delete(socket as unknown as WebSocket);
      this.liveDeviceSockets.delete(socket as unknown as WebSocket);
      this.rejectPendingRpcsForSocket(socket as unknown as WebSocket, 'device_socket_closed');
      if (removed && this.deviceInstallByNode.get(removed.nodeId) === removed.installId) {
        // 仅当该节点仍指向被移除连接所属安装时才清理索引，避免迟到 close 清掉新连接。
        const live = this.deviceConnections.getLiveConnection(removed.installId);
        if (!live || live.connectionId !== removed.connectionId) {
          this.deviceInstallByNode.delete(removed.nodeId);
        }
      }
    });
  }

  /** 在当前事务内创建/绑定或复用设备节点，并在发布前复验票上下文、会话、权限代与绑定版本。 */
  private async registerDeviceHello(
    payload: Record<string, unknown>,
    ticket: WorkerDeviceTicketRecord
  ): Promise<{ nodeId: string; loginGeneration: string; authorizedDirs: string[] }> {
    // 重连/换登录与派发写出共用同一节点授权门 G；首次绑定尚无节点，无并发派发竞争。
    const [pre] = await this.dbContext.query<{ node_id: string | null }>(
      'SELECT node_id::text AS node_id FROM worker_device_bindings WHERE install_id = $1::uuid',
      [ticket.installId]
    );
    const run = () => this.registerDeviceHelloTx(payload, ticket);
    return pre?.node_id ? withCodeNodeAuthorization(this.dbContext, pre.node_id, run) : run();
  }

  private async registerDeviceHelloTx(
    payload: Record<string, unknown>,
    ticket: WorkerDeviceTicketRecord
  ): Promise<{ nodeId: string; loginGeneration: string; authorizedDirs: string[] }> {
    const installId = ticket.installId;
    const rawNodeKey = String(payload.nodeKey ?? 'primary-pc').slice(0, 64);
    const nodeKey = rawNodeKey.trim() ? rawNodeKey : 'primary-pc';
    const sanitizedHostname = sanitizeWorkerDeviceHostname(String(payload.hostname ?? 'dev-pc'))
      .slice(0, 128);
    const hostname = sanitizedHostname || 'dev-pc';
    const platform = String(payload.platform ?? 'unknown').slice(0, 32);
    const incomingAgents = buildDefaultAgentsStatus(
      payload.agents as Record<string, Partial<CodeAgentStatusDto>> | undefined
    );
    // S7：连接上下文携带该节点当前权威目录快照，避免重连后占用判断或撤权看到空目录。
    const readNodeAuthorizedDirs = async (query: Pick<DbTx, 'query'>, nodeId: string): Promise<string[]> => {
      const dirRows = await query.query<{ abs_path: string }>(
        `SELECT abs_path FROM authorized_projects WHERE worker_node_id = $1::uuid
         UNION
         SELECT s.worktree_path FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id
          WHERE p.worker_node_id=$1::uuid AND s.worktree_path IS NOT NULL AND s.worktree_status NOT IN ('removed', 'failed')`,
        [nodeId]
      );
      return normalizeAuthorizedDirs(dirRows.map(({ abs_path }) => abs_path)) ?? [];
    };

    return this.dbContext.withTransaction(async (tx) => {
      // 与 CLI 注册共用同一规范化 installId 事务锁，避免同一安装号下两种注册交错。
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [installId]);
      const [binding] = await tx.query<{
        install_id: string;
        owner_id: string;
        node_id: string | null;
        bound_at: Date | string | null;
        revision: number;
        phase: string;
        hash_hex: string | null;
      }>(
        `SELECT b.install_id::text AS install_id, b.owner_id::text AS owner_id,
                b.node_id::text AS node_id, b.bound_at, b.revision, b.phase,
                encode(b.credential_hash, 'hex') AS hash_hex
           FROM worker_device_bindings b
          WHERE b.install_id = $1::uuid
          FOR UPDATE`,
        [installId]
      );
      if (!binding || binding.owner_id !== ticket.ownerId) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID,
          '这台电脑的配对记录不存在，请重新配对'
        );
      }
      if (binding.phase === 'revoked' || (binding.bound_at !== null && binding.node_id === null)) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED,
          '这台电脑已停用或需要主人重新配对'
        );
      }
      if (binding.phase !== 'active' || !binding.hash_hex) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_TICKET_INVALID,
          '这台电脑尚未完成配对激活，请重新取票'
        );
      }
      if (binding.revision !== ticket.revision) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT,
          '设备版本已变化，请重新取票'
        );
      }

      // 发布前复验数据代、主人账号、桌面会话与权限代仍与票内上下文一致。
      const [epochRow] = await tx.query<{ data_epoch: string }>(
        `SELECT data_epoch::text AS data_epoch FROM backup_restore_data_epoch WHERE singleton`
      );
      const [actorRow] = await tx.query<{
        device_type: string;
        revoked_at: Date | string | null;
        session_epoch: string | null;
        status: string;
        role: string;
        token_version: number;
        permission_base: string;
      }>(
        `SELECT s.device_type, s.revoked_at, s.data_epoch::text AS session_epoch,
                u.status, u.role, u.token_version, ps.generation::text AS permission_base
           FROM user_sessions s
           JOIN users u ON u.id = s.user_id
           CROSS JOIN code_attention_permission_state ps
          WHERE s.id = $1::uuid AND s.user_id = $2::uuid AND ps.singleton = TRUE`,
        [ticket.sid, ticket.ownerId]
      );
      const currentPermission = actorRow
        ? computePermissionGeneration(actorRow.permission_base, Number(actorRow.token_version))
        : null;
      if (
        !epochRow ||
        epochRow.data_epoch !== ticket.dataEpoch ||
        !actorRow ||
        actorRow.device_type !== 'desktop' ||
        actorRow.revoked_at !== null ||
        actorRow.session_epoch !== ticket.dataEpoch ||
        actorRow.status !== 'active' ||
        actorRow.role !== 'owner' ||
        currentPermission !== ticket.permissionGeneration
      ) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID,
          '登录状态或权限已变化，请重新验证身份后取票'
        );
      }

      // S6：登录代与 hello/最终帧绑定；退休代或迟到旧登录不得重新登记。
      const loginGeneration = await recordLoginGenerationForHelloTx(tx, {
        binding: {
          installId: binding.install_id,
          ownerId: binding.owner_id,
          nodeId: binding.node_id,
          revision: Number(binding.revision),
          phase: binding.phase,
          hasBoundAt: binding.bound_at != null,
        },
        ownerId: ticket.ownerId,
        sid: ticket.sid,
        dataEpoch: ticket.dataEpoch,
        permissionGeneration: ticket.permissionGeneration,
      });
      if (!loginGeneration.ok) {
        const code =
          loginGeneration.reason === 'login_generation_retired' ||
          loginGeneration.reason === 'login_generation_mismatch'
            ? WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_LOGIN_GENERATION_RETIRED
            : loginGeneration.reason === 'login_generation_stale'
              ? WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_LOGIN_GENERATION_STALE
              : WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_SESSION_INVALID;
        const userMessage =
          loginGeneration.reason === 'login_generation_stale'
            ? '该登录会话晚于这台电脑的当前登录代，请重新登录后取票'
            : loginGeneration.reason === 'binding_changed'
              ? '设备绑定状态已变化，请重新取票'
              : '这台电脑的登录代已退休或登录状态已变化，请重新登录后取票';
        throw new WorkerDeviceHelloRejection(code, userMessage);
      }

      if (binding.node_id === null) {
        // 首次合规 hello：不得认领任何 CLI 已占同号节点或匿名历史节点，只能创建自己的绑定节点。
        const [occupied] = await tx.query<{ id: string }>(
          `SELECT id::text AS id FROM worker_nodes WHERE install_id = $1 LIMIT 1`,
          [installId]
        );
        if (occupied) {
          throw new WorkerDeviceHelloRejection(
            WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_NODE_CONFLICT,
            '该安装标识已被旧节点占用，无法认领；请使用新的安装号'
          );
        }
        const [anonymous] = await tx.query<{ id: string }>(
          `SELECT id::text AS id FROM worker_nodes WHERE install_id IS NULL AND node_key = $1 LIMIT 1`,
          [nodeKey]
        );
        if (anonymous) {
          throw new WorkerDeviceHelloRejection(
            WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_NODE_CONFLICT,
            '存在同名匿名历史节点，不能认领；请更换节点标识'
          );
        }
        const [inserted] = await tx.query<{ id: string }>(
          `INSERT INTO worker_nodes
             (node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
           VALUES ($1, $2, $3, $4, FALSE, $5::jsonb, NOW(), NOW())
           RETURNING id::text AS id`,
          [nodeKey, installId, hostname, platform, JSON.stringify(incomingAgents)]
        );
        const [bound] = await tx.query<{ node_id: string }>(
          `UPDATE worker_device_bindings b
              SET node_id = $2::uuid,
                  bound_at = clock_timestamp(),
                  hostname = $3
            WHERE b.install_id = $1::uuid
              AND b.node_id IS NULL
              AND b.bound_at IS NULL
              AND b.phase = 'active'
              AND b.revision = $4
            RETURNING b.node_id::text AS node_id`,
          [installId, inserted!.id, hostname, binding.revision]
        );
        if (!bound) {
          throw new WorkerDeviceHelloRejection(
            WORKER_DEVICE_ERROR_CODES.PAIRING_REVISION_CONFLICT,
            '设备绑定状态已变化，请重新取票'
          );
        }
        return {
          nodeId: inserted!.id,
          loginGeneration: loginGeneration.generation,
          authorizedDirs: await readNodeAuthorizedDirs(tx, inserted!.id),
        };
      }

      // 绑定后 node_id 固定：只允许该现存节点重连，且其 install_id 必须仍等于绑定 UUID 文本。
      const [node] = await tx.query<{
        id: string;
        install_id_text: string | null;
        agents_status: unknown;
      }>(
        `SELECT n.id::text AS id, n.install_id::text AS install_id_text, n.agents_status
           FROM worker_nodes n
          WHERE n.id = $1::uuid
          FOR UPDATE`,
        [binding.node_id]
      );
      if (!node || node.install_id_text !== binding.install_id) {
        throw new WorkerDeviceHelloRejection(
          WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED,
          '设备节点已脱节，请由主人明确重新配对'
        );
      }
      const previousAgentsRaw = parseStoredAgentsStatus(node.agents_status);
      const previousAgents = previousAgentsRaw ? buildDefaultAgentsStatus(previousAgentsRaw) : null;
      const agents = mergeCachedCapabilities(incomingAgents, previousAgents);
      await tx.query(
        `UPDATE worker_nodes
            SET hostname = $2,
                platform = $3,
                online = FALSE,
                agents_status = $4::jsonb || jsonb_build_object(
                  '${PROJECT_REVOCATIONS_KEY}', COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}','{}'::jsonb),
                  '${WORKTREE_CLEANUPS_KEY}', COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}','{}'::jsonb)),
                last_seen_at = NOW(),
                updated_at = NOW()
          WHERE id = $1::uuid`,
        [node.id, hostname, platform, JSON.stringify(agents)]
      );
      await tx.query(
        `UPDATE worker_device_bindings SET hostname = $2 WHERE install_id = $1::uuid`,
        [installId, hostname]
      );
      return {
        nodeId: node.id,
        loginGeneration: loginGeneration.generation,
        authorizedDirs: await readNodeAuthorizedDirs(tx, node.id),
      };
    });
  }

  /** 设备连接心跳刷新自己的节点最后见到时刻与助手快照；不改 DB online，不广播旧通道状态。 */
  private async handleDeviceWorkerHeartbeat(
    connection: WorkerDeviceLiveConnection,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (this.closed) return;
    const current = this.deviceConnections.getLiveConnection(connection.installId);
    if (!current || current.connectionId !== connection.connectionId) return;
    const incoming = buildDefaultAgentsStatus(
      payload.agents as Record<string, Partial<CodeAgentStatusDto>> | undefined
    );
    const [row] = await this.dbContext.query<{ agents_status: unknown }>(
      `SELECT agents_status FROM worker_nodes WHERE id = $1::uuid AND install_id = $2`,
      [connection.nodeId, connection.installId]
    );
    if (!row) return;
    const previousRaw = parseStoredAgentsStatus(row.agents_status);
    const agents = mergeCachedCapabilities(
      incoming,
      previousRaw ? buildDefaultAgentsStatus(previousRaw) : null
    );
    // 写前再核对当前连接对象，旧连接迟到的心跳不得覆盖新连接已上报的快照。
    const live = this.deviceConnections.getLiveConnection(connection.installId);
    if (!live || live.connectionId !== connection.connectionId) return;
    await this.dbContext.query(
      `UPDATE worker_nodes
          SET agents_status = $3::jsonb || jsonb_build_object(
                '${PROJECT_REVOCATIONS_KEY}', COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}','{}'::jsonb),
                '${WORKTREE_CLEANUPS_KEY}', COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}','{}'::jsonb)),
              last_seen_at = NOW(),
              updated_at = NOW()
        WHERE id = $1::uuid AND install_id = $2`,
      [connection.nodeId, connection.installId, JSON.stringify(agents)]
    );
  }

  private async handleWorkerPayload(socket: WebSocket, type: string, payload: Record<string, unknown>): Promise<void> {
    switch (type) {
      case 'worker.heartbeat': return this.handleWorkerHeartbeat(socket, payload);
      case 'agent.activity': this.handleAgentActivity(payload); return;
      case 'code.stream': return this.handleCodeStream(payload, socket);
      case 'code.queue_ack': return this.handleQueueAck(payload, socket);
      case 'code.context.delivery': return this.handleContextDelivery(payload, socket);
      case 'code.queue_receipt_result': return this.handleQueueReceiptResult(payload, socket);
      case 'code.abort_ack': return this.handleAbortAck(payload, socket);
      case 'code.approval.requested': return this.handleApprovalRequested(payload, socket);
      case 'code.approval_ack': return this.handleApprovalAck(payload, socket);
      case 'code.approval.withdrawn': return this.handleApprovalWithdrawn(payload, socket);
      case 'code.question.requested': return this.handleQuestionRequested(payload, socket);
      case 'code.session_ref': return this.handleSessionRef(payload, socket);
      case 'code.session_account': return this.handleSessionAccount(payload, socket);
    }
  }

  /** 比较 WebSocket 对象便可识别登记后换线，最后复验与发送之间没有异步等待。 */
  public captureCodeDispatchConnection(): WorkerNodeConnection | null {
    if (!this.isOnline() || !this.socket || !this.nodeId || this.registeringSockets.has(this.socket) ||
        this.authorizationPendingSockets.has(this.socket)) return null;
    const contextInstall = this.contextInstalls.get(this.socket) ?? null;
    return {
      identity: this.socket, nodeId: this.nodeId, receiptStoreId: this.receiptStoreId,
      installId: contextInstall ?? this.workerInstallId,
      contextProtocol: contextInstall ? 1 : null,
      channel: 'cli',
      authorizationGeneration: this.authorizationGeneration,
      authorizedDirs: Object.freeze([...this.activeAuthorizedDirs]),
      ready: this.isQueueDispatchReady(),
    };
  }

  /**
   * S9：冻结指定设备节点上仍活动的会话（调用方必须已持有该节点的授权门）。
   * 通过停止版本 + interrupted_offline + legacy_dispatch_fenced_at 封住旧会话与重派；
   * 保留原正文和键，待原安装通过 stop-evidence 补交匹配事实后按同键解门。
   */
  private async freezeDeviceNodeSessionsLocked(
    nodeId: string,
    reason: string,
    options?: FreezeDeviceSessionsSelector & {
      /** 调用方持有的已提交快照聚合；逐笔事务提交后立即写入，后续失败也不丢弃。 */
      committed?: FrozenDeviceSessionsResult;
    }
  ): Promise<FrozenDeviceSessionsResult> {
    const submitterSid = options?.submitterSid ?? null;
    const targetDesktop = options?.targetDesktop ?? null;
    const hasSelector = Boolean(submitterSid || targetDesktop);
    const result = options?.committed ?? { frozen: 0, changes: [], sessions: [] };
    const candidates = await this.dbContext.query<{ id: string }>(
      `SELECT DISTINCT s.id::text AS id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE p.worker_node_id = $1::uuid AND s.archived_at IS NULL
          AND (s.status IN ('running', 'waiting_approval', 'waiting_question', 'waiting_subagent')
               OR s.active_dispatch_seq IS NOT NULL
               OR s.active_run_id IS NOT NULL
               OR s.active_dispatch_client_msg_id IS NOT NULL)
        ORDER BY s.id::text`,
      [nodeId]
    );
    let firstError: unknown = null;
    for (const { id } of candidates) {
      try {
        const frozen = await withCodeSessionDispatch(this.dbContext, id, () =>
          this.dbContext.withTransaction(async (tx) => {
            const slot = await lockCodeDispatchSlot(tx, id);
            if (!slot || slot.worker_node_id !== nodeId || slot.archived_at) return null;
            await reconcileStaleWaitingStateTx(tx, slot);
            const stillActive =
              slot.status === 'running' ||
              slot.status === 'waiting_approval' ||
              slot.status === 'waiting_question' ||
              slot.status === 'waiting_subagent' ||
              slot.active_dispatch_seq !== null ||
              slot.active_run_id !== null ||
              slot.active_dispatch_client_msg_id !== null;
            if (!stillActive) return null;
            let activeInput: Awaited<ReturnType<typeof readCodeDispatchInput>> | undefined;
            if (slot.active_dispatch_client_msg_id) {
              activeInput = await readCodeDispatchInput(
                tx,
                id,
                slot.active_dispatch_client_msg_id
              );
            }
            if (hasSelector) {
              const submitterMatched = Boolean(
                submitterSid && activeInput && activeInput.origin_sid === submitterSid
              );
              const targetMatched = Boolean(
                targetDesktop &&
                  activeInput &&
                  activeInput.target_channel === 'desktop' &&
                  activeInput.target_desktop_sid === targetDesktop.sid &&
                  activeInput.target_login_generation === targetDesktop.loginGeneration
              );
              if (!submitterMatched && !targetMatched) return null;
            }
            const stopEpoch = stopping(slot)
              ? codeStopEpoch(slot)
              : String(BigInt(codeStopEpoch(slot)) + 1n);
            const stopRunId =
              slot.dispatch_stop_run_id ??
              slot.active_run_id ??
              activeInput?.dispatch_run_id ??
              null;
            if (slot.active_dispatch_client_msg_id && stopRunId) {
              await tx.query(
                `UPDATE code_messages
                    SET dispatch_run_id = COALESCE(dispatch_run_id, $3)
                  WHERE code_session_id = $1::uuid AND client_msg_id = $2`,
                [id, slot.active_dispatch_client_msg_id, stopRunId]
              );
            }
            await closeActiveCodeDispatch(tx, id, 'interrupted');
            await tx.query(
              `UPDATE code_sessions
                  SET status = 'interrupted_offline',
                      dispatch_stop_epoch = $2::bigint,
                      dispatch_stop_run_id = $3,
                      legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
                      recovery_status = CASE
                        WHEN external_session_ref IS NOT NULL AND recovery_status = 'none'
                          THEN 'pending' ELSE recovery_status END,
                      recovery_batch = recovery_batch + 1,
                      updated_at = NOW()
                WHERE id = $1::uuid`,
              [id, stopEpoch, stopRunId]
            );
            const approvals = await tx.query<{ id: string }>(
              `UPDATE code_approvals a
                  SET status = 'interrupted_offline', decided_at = NOW()
                 FROM code_sessions s
                WHERE a.code_session_id = $1::uuid AND s.id = a.code_session_id
                  AND a.status = 'pending'
                  AND (s.attention_archived_through_at IS NULL
                       OR a.created_at > s.attention_archived_through_at)
                RETURNING a.id`,
              [id]
            );
            const questions = await tx.query<{ id: string }>(
              `UPDATE code_questions q
                  SET status = 'closed', closed_reason = $2, answered_at = NOW()
                 FROM code_sessions s
                WHERE q.code_session_id = $1::uuid AND s.id = q.code_session_id
                  AND q.status = 'pending'
                  AND (s.attention_archived_through_at IS NULL
                       OR q.created_at > s.attention_archived_through_at)
                RETURNING q.id`,
              [id, FROZEN_DEVICE_QUESTION_CLOSED_REASON]
            );
            const batched = await withAttentionWriteBatch(tx, async () => {
              await settlePendingAttention(
                tx,
                id,
                {
                  approvalIds: approvals.map(({ id: approvalId }) => approvalId),
                  questionIds: questions.map(({ id: questionId }) => questionId),
                },
                'source_invalid'
              );
              await recordRunAttention(tx, id, 'disconnected', {
                dispatchSeq: slot.active_dispatch_seq,
                runId: slot.active_run_id,
              });
            });
            let ownerId = batched.change?.ownerId ?? null;
            if (!ownerId) {
              const [owner] = await tx.query<{ id: string }>(
                `SELECT id::text AS id FROM users
                  WHERE role = 'owner' AND status = 'active'
                  ORDER BY id LIMIT 1`
              );
              ownerId = owner?.id ?? null;
            }
            return {
              change: batched.change,
              session: {
                sessionId: id,
                ownerId,
                approvalIds: approvals.map(({ id: approvalId }) => approvalId),
                questionIds: questions.map(({ id: questionId }) => questionId),
              },
            };
          })
        );
        if (!frozen) continue;
        if (frozen.change) result.changes.push(frozen.change);
        result.sessions.push(frozen.session);
        result.frozen += 1;
      } catch (error) {
        if (firstError === null) firstError = error;
        this.logger.warn(
          {
            nodeId,
            sessionId: id,
            err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
          },
          '冻结设备会话事务失败，保留其余已提交快照'
        );
      }
    }
    void reason;
    if (firstError !== null) throw firstError;
    return result;
  }

  /**
   * S12：冻结事务提交后统一发布收件箱变更与冻结卡片/会话快照。
   * 只送达冻结来源事件所属主人账号的当前连接；已注销/已降级连接已由会话/用户撤销摘除。
   */
  private publishFrozenDeviceSessions(result: FrozenDeviceSessionsResult): void {
    for (const change of result.changes) this.publishCodeAttention(change);
    for (const session of result.sessions) {
      if (!session.ownerId) continue;
      const owner = [session.ownerId];
      for (const approvalId of session.approvalIds) {
        this.clientHub.sendToUsers(owner, 'code.approval.resolved', {
          approvalId,
          codeSessionId: session.sessionId,
          status: 'interrupted_offline',
        });
      }
      for (const questionId of session.questionIds) {
        this.clientHub.sendToUsers(owner, 'code.question.closed', {
          questionId,
          codeSessionId: session.sessionId,
          status: 'closed',
          closedReason: FROZEN_DEVICE_QUESTION_CLOSED_REASON,
        });
      }
      this.clientHub.sendToUsers(owner, 'code.session.status', {
        sessionId: session.sessionId,
        status: 'interrupted_offline',
      });
    }
  }

  /** S9：撤销事务提交前关闭该安装的派发/许可门，阻止同节点并发派发滑入。 */
  public beforeDeviceRevoke(installId: string): void {
    const live = this.deviceConnections.getLiveConnection(installId);
    if (!live) return;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (meta && meta.installId === installId) {
      meta.revoking = true;
      this.clearDevicePermitTimers(meta);
    }
  }

  /** S9：撤销事务失败回滚时恢复内存门控（若许可仍在有效期重新挂期限计时）。 */
  public abortDeviceRevoke(installId: string): void {
    const live = this.deviceConnections.getLiveConnection(installId);
    if (!live) return;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (!meta || meta.installId !== installId || meta.permitDead) return;
    meta.revoking = false;
    if (!meta.permitCapable) return;
    const now = this.deviceConnections.nowMs();
    if (meta.permit.confirmed) {
      const remaining = meta.permit.confirmed.validUntilMs - now;
      if (remaining > 0) {
        this.schedulePermitTimer(meta, remaining, () => {
          if (this.isDeviceMetaCurrent(meta)) this.evaluateDevicePermit(meta);
        });
      }
    }
    this.evaluateDevicePermit(meta);
  }

  /**
   * S9：撤销提交后在同一节点门下立即断开指定安装连接并冻结该节点活动会话；
   * 邻机与 CLI 连接不在目标集合，不受影响。调用方已持有节点授权门。
   */
  public async completeDeviceRevoke(input: {
    installId: string;
    nodeId: string | null;
    ownerId: string;
    reason: string;
  }): Promise<void> {
    if (this.closed) return;
    const live = this.deviceConnections.getLiveConnection(input.installId);
    if (live) {
      const socket = live.socket as unknown as WebSocket;
      const meta = this.deviceSocketMeta.get(socket);
      if (meta && meta.installId === input.installId) {
        meta.revoking = true;
        meta.ready = false;
        this.clearDevicePermitState(meta);
        this.deviceSocketMeta.delete(socket);
      }
      this.rejectPendingRpcsForSocket(socket, input.reason);
      this.deviceConnections.removeSocket(live.socket);
      if (this.deviceInstallByNode.get(live.nodeId) === input.installId) {
        this.deviceInstallByNode.delete(live.nodeId);
      }
      try {
        socket.close(4001, 'DEVICE_REVOKED');
      } catch {
        // 忽略
      }
    }
    const nodeId = input.nodeId ?? live?.nodeId ?? null;
    if (nodeId) {
      const accumulated: FrozenDeviceSessionsResult = { frozen: 0, changes: [], sessions: [] };
      try {
        await this.freezeDeviceNodeSessionsLocked(nodeId, input.reason, { committed: accumulated });
      } finally {
        // 即使后续会话事务失败，也发布此前已提交的冻结快照。
        this.publishFrozenDeviceSessions(accumulated);
      }
    }
  }

  /**
   * S9：角色降级/停用/移除（owner 级）或退出登录（sid 级）使设备授权失效。
   * 立即关闭匹配的活连接、清除许可状态并冻结对应节点上仍活动的旧会话；其他安装/节点/CLI 不受影响。
   */
  public async invalidateDeviceAuthorization(input: {
    ownerId: string;
    sid?: string | null;
    reason: string;
  }): Promise<{ closedConnections: number; interruptedSessions: number }> {
    if (this.closed) return { closedConnections: 0, interruptedSessions: 0 };
    const sid = input.sid ?? null;
    // 每个目标同时携带该安装与失效 sid 对应的登录代：目标桌面失权只匹配原 SID + 原登录代，保留其他有效代。
    const targets = new Map<
      string,
      { installId: string; nodeId: string | null; loginGeneration: string | null }
    >();
    try {
      const rows = await this.dbContext.query<{
        install_id: string;
        node_id: string | null;
        login_generation: string | null;
      }>(
        `SELECT b.install_id::text AS install_id, b.node_id::text AS node_id,
                (
                  SELECT g.generation::text
                    FROM worker_device_login_generations g
                   WHERE g.install_id = b.install_id AND g.sid = $2::uuid
                   LIMIT 1
                ) AS login_generation
           FROM worker_device_bindings b
          WHERE b.owner_id = $1::uuid
            AND ($2::uuid IS NULL OR EXISTS (
              SELECT 1 FROM worker_device_login_generations g
               WHERE g.install_id = b.install_id AND g.sid = $2::uuid
            ))`,
        [input.ownerId, sid]
      );
      for (const row of rows) {
        targets.set(row.install_id, {
          installId: row.install_id,
          nodeId: row.node_id,
          loginGeneration: row.login_generation,
        });
      }
    } catch (error) {
      this.logger.warn(
        { err: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
        '设备授权失效目标查询失败'
      );
    }
    for (const [nodeId, installId] of this.deviceInstallByNode) {
      const live = this.deviceConnections.getLiveConnection(installId);
      if (live && live.ownerId === input.ownerId && (!sid || live.sid === sid)) {
        const existing = targets.get(installId);
        const liveMeta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
        targets.set(installId, {
          installId,
          nodeId: live.nodeId ?? nodeId,
          loginGeneration: liveMeta?.loginGeneration ?? existing?.loginGeneration ?? null,
        });
      }
    }
    let closedConnections = 0;
    const frozenResult: FrozenDeviceSessionsResult = { frozen: 0, changes: [], sessions: [] };
    let firstError: unknown = null;
    try {
      for (const target of targets.values()) {
        if (!target.nodeId) continue;
        const nodeId = target.nodeId;
        try {
          await withCodeNodeAuthorization(this.dbContext, nodeId, async () => {
            const live = this.deviceConnections.getLiveConnection(target.installId);
            let targetDesktop: { sid: string; loginGeneration: string } | null =
              sid && target.loginGeneration
                ? { sid, loginGeneration: target.loginGeneration }
                : null;
            if (
              live &&
              live.nodeId === nodeId &&
              live.ownerId === input.ownerId &&
              (!sid || live.sid === sid)
            ) {
              const socket = live.socket as unknown as WebSocket;
              const meta = this.deviceSocketMeta.get(socket);
              if (sid && meta && meta.installId === target.installId && meta.loginGeneration) {
                targetDesktop = { sid, loginGeneration: meta.loginGeneration };
              }
              if (meta && meta.installId === target.installId) {
                meta.revoking = true;
                meta.ready = false;
                this.clearDevicePermitState(meta);
                this.deviceSocketMeta.delete(socket);
              }
              this.rejectPendingRpcsForSocket(socket, input.reason);
              this.deviceConnections.removeSocket(live.socket);
              if (this.deviceInstallByNode.get(nodeId) === target.installId) {
                this.deviceInstallByNode.delete(nodeId);
              }
              try {
                socket.close(4001, 'AUTH_REVOKED');
              } catch {
                // 忽略
              }
              closedConnections += 1;
            }
            await this.freezeDeviceNodeSessionsLocked(nodeId, input.reason, {
              submitterSid: sid,
              targetDesktop,
              committed: frozenResult,
            });
          });
        } catch (error) {
          if (firstError === null) firstError = error;
          this.logger.warn(
            {
              nodeId,
              installId: target.installId,
              err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
            },
            '设备授权失效冻结节点失败，保留其余节点已提交结果'
          );
        }
      }
    } finally {
      // 所有已提交的冻结快照在退出路径统一发布；部分节点/会话失败也不遗漏已提交的旧卡失效通知。
      this.publishFrozenDeviceSessions(frozenResult);
    }
    if (firstError !== null) throw firstError;
    return { closedConnections, interruptedSessions: frozenResult.frozen };
  }

  /** S9：设备连接当前是否仍登记为同一活连接。 */
  private isDeviceMetaCurrent(meta: DeviceSocketMeta): boolean {
    if (this.closed) return false;
    const live = this.deviceConnections.getLiveConnection(meta.installId);
    return Boolean(
      live &&
        live.nodeId === meta.nodeId &&
        live.connectionId === meta.connectionId &&
        (live.socket as unknown as WebSocket) === meta.socket &&
        this.deviceSocketMeta.get(meta.socket) === meta
    );
  }

  /** S9：安全停止与对账/目录同步帧不受执行许可门阻挡，其余可执行控制帧必须持有效许可。 */
  private controlFrameAllowedWithoutPermit(type: string): boolean {
    return [
      'code.abort_session',
      'projects.add_dir',
      'projects.revoke',
      'projects.sync_dirs',
      'code.rules.sync',
    ].includes(type);
  }

  /** S9：旧版桌面端仅保留安全停止/撤权与只读查询，禁止目录授予和任何派发/可执行帧。 */
  private legacyControlFrameAllowed(type: string): boolean {
    return [
      'code.abort_session',
      'projects.revoke',
      'projects.sync_dirs',
      'code.rules.sync',
    ].includes(type);
  }

  /** S9：需要执行许可的可执行 RPC 白名单外一律等待本代许可确认；控制/对账类 RPC 始终允许。 */
  private rpcMethodRequiresExecutionPermit(method: string): boolean {
    const controlMethods = new Set([
      'projects.add_dir',
      'projects.revoke',
      'projects.sync_dirs',
      'workflow.state',
      'code.capabilities',
      'code.claude_manifest_refresh',
      'worktree.status',
    ]);
    return !controlMethods.has(method);
  }

  /** S9：旧版桌面端只允许只读查询与撤权/停止类 RPC，目录授予与可执行 RPC 一律拒绝。 */
  private legacyRpcMethodAllowed(method: string): boolean {
    return [
      'projects.revoke',
      'projects.sync_dirs',
      'workflow.state',
      'code.capabilities',
      'code.claude_manifest_refresh',
      'worktree.status',
    ].includes(method);
  }

  private clearDevicePermitTimers(meta: DeviceSocketMeta): void {
    for (const timer of meta.permit.timers) clearTimeout(timer);
    meta.permit.timers.clear();
  }

  private clearDevicePermitState(meta: DeviceSocketMeta): void {
    this.clearDevicePermitTimers(meta);
    meta.permit.pending = null;
    meta.permit.confirmed = null;
    meta.permit.nextRenewAtMs = null;
  }

  private schedulePermitTimer(meta: DeviceSocketMeta, delayMs: number, fn: () => void): void {
    if (this.closed) return;
    const timer = setTimeout(() => {
      meta.permit.timers.delete(timer);
      fn();
    }, Math.max(0, delayMs));
    timer.unref?.();
    meta.permit.timers.add(timer);
  }

  /**
   * S9：同步评估当前执行许可期限（不比较墙上时间；等于截止即过期）。
   * 首份许可/续期未在期限内确认、或已确认许可到期未续期，立即废弃本代并清理连接、冻结该节点旧会话。
   */
  private evaluateDevicePermit(meta: DeviceSocketMeta): void {
    if (!meta.permitCapable || this.closed || meta.permitDead || meta.revoking) return;
    if (!this.isDeviceMetaCurrent(meta)) return;
    const now = this.deviceConnections.nowMs();
    const state = meta.permit;
    if (state.pending && now >= state.pending.deadlineMs) {
      state.pending = null;
      if (!state.confirmed || now >= state.confirmed.validUntilMs) {
        this.expireDevicePermit(meta, 'deadline');
        return;
      }
    }
    if (state.confirmed && now >= state.confirmed.validUntilMs) {
      this.expireDevicePermit(meta, 'deadline');
      return;
    }
    if (
      state.confirmed &&
      !state.pending &&
      state.nextRenewAtMs !== null &&
      now >= state.nextRenewAtMs &&
      !state.renewalScheduled
    ) {
      state.renewalScheduled = true;
      setImmediate(() => {
        state.renewalScheduled = false;
        if (this.isDeviceMetaCurrent(meta) && !meta.permitDead && !meta.revoking) {
          this.trackWork(this.beginDevicePermitChallenge(meta));
        }
      });
    }
  }

  private expireDevicePermit(meta: DeviceSocketMeta, reason: string): void {
    if (meta.permitDead) return;
    meta.permitDead = true;
    meta.ready = false;
    meta.permitSequence = null;
    this.clearDevicePermitState(meta);
    const socket = meta.socket;
    this.deviceSocketMeta.delete(socket);
    const live = this.deviceConnections.getLiveConnection(meta.installId);
    if (
      live &&
      live.connectionId === meta.connectionId &&
      (live.socket as unknown as WorkerDeviceSocket) === (socket as unknown as WorkerDeviceSocket)
    ) {
      this.rejectPendingRpcsForSocket(socket, `device_permit_${reason}`);
      this.deviceConnections.removeSocket(socket as unknown as WorkerDeviceSocket);
      if (this.deviceInstallByNode.get(meta.nodeId) === meta.installId) {
        this.deviceInstallByNode.delete(meta.nodeId);
      }
      try {
        socket.close(4001, 'DEVICE_PERMIT_EXPIRED');
      } catch {
        // 忽略
      }
    }
    if (!meta.permit.cleanupScheduled) {
      meta.permit.cleanupScheduled = true;
      const nodeId = meta.nodeId;
      // 使用原目标连接与登录身份匹配网页/手机提交给该桌面登录代的任务，保留其他有效代。
      const sid = meta.sid;
      const loginGeneration = meta.loginGeneration;
      setImmediate(() => {
        this.trackWork(this.freezeAfterPermitLoss(nodeId, sid, loginGeneration, reason));
      });
    }
  }

  private async freezeAfterPermitLoss(
    nodeId: string,
    sid: string,
    loginGeneration: string | null,
    reason: string
  ): Promise<void> {
    if (this.closed) return;
    const frozenResult: FrozenDeviceSessionsResult = { frozen: 0, changes: [], sessions: [] };
    try {
      await withCodeNodeAuthorization(this.dbContext, nodeId, () =>
        this.freezeDeviceNodeSessionsLocked(nodeId, `permit_${reason}`, {
          submitterSid: sid,
          targetDesktop: loginGeneration ? { sid, loginGeneration } : null,
          committed: frozenResult,
        })
      );
    } catch (error) {
      this.logger.warn(
        {
          nodeId,
          err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        },
        '执行许可失效后冻结设备会话失败'
      );
    } finally {
      // 即便后续会话事务失败，也在退出路径发布此前已提交的快照。
      this.publishFrozenDeviceSessions(frozenResult);
    }
  }

  /** S9：同步判断桌面连接是否持有本连接代已确认且未过期的执行许可；未声明协议的旧桌面连接永不放行。 */
  private isPermitGateOpen(meta: DeviceSocketMeta, live?: WorkerDeviceLiveConnection): boolean {
    if (!meta.permitCapable) return false;
    if (this.closed || !meta.ready || meta.revoking || meta.permitDead || !meta.reconciled) {
      return false;
    }
    const current = live ?? this.deviceConnections.getLiveConnection(meta.installId);
    if (
      !current ||
      current.connectionId !== meta.connectionId ||
      current.nodeId !== meta.nodeId
    ) {
      return false;
    }
    const confirmed = meta.permit.confirmed;
    if (!confirmed) return false;
    const now = this.deviceConnections.nowMs();
    if (now >= confirmed.validUntilMs) {
      this.expireDevicePermit(meta, 'deadline');
      return false;
    }
    return true;
  }

  /** S9：配对服务/状态查询使用的在线判定（online 只表示连接可通信，不等于可派发）。 */
  public isDeviceConnectionUsable(
    installId: string,
    live: WorkerDeviceLiveConnection
  ): boolean {
    if (this.closed) return false;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (
      !meta ||
      !meta.ready ||
      meta.installId !== installId ||
      meta.connectionId !== live.connectionId ||
      meta.nodeId !== live.nodeId ||
      meta.revoking ||
      meta.permitDead
    ) {
      return false;
    }
    if (meta.permitCapable) {
      this.evaluateDevicePermit(meta);
      if (meta.permitDead) return false;
    }
    return true;
  }

  /** S9：只有已确认有效许可、授权/目录/对账齐备的目标才可派发。 */
  public isDeviceCanDispatch(
    installId: string,
    live: WorkerDeviceLiveConnection
  ): boolean {
    if (!this.isDeviceConnectionUsable(installId, live)) return false;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (!meta) return false;
    if (meta.permitCapable) this.evaluateDevicePermit(meta);
    return this.isPermitGateOpen(meta, live);
  }

  /** S9：状态观察口返回当前许可序号（已确认优先，尚未确认时显示待确认挑战序号）。 */
  public devicePermitSequence(installId: string, connectionId: string): number | null {
    const live = this.deviceConnections.getLiveConnection(installId);
    if (!live || live.connectionId !== connectionId) return null;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (!meta || !meta.permitCapable) return null;
    this.evaluateDevicePermit(meta);
    if (meta.permitDead || meta.revoking) return null;
    return meta.permit.confirmed?.sequence ?? meta.permit.pending?.sequence ?? null;
  }

  /** S9：设备登记后先完成旧轮对账/目录同步，再发出首份执行许可挑战；未完成对账绝不签发。 */
  private async reconcileAndStartDevicePermit(meta: DeviceSocketMeta): Promise<void> {
    if (!this.isDeviceMetaCurrent(meta) || !meta.permitCapable || meta.permitDead || meta.revoking) {
      return;
    }
    try {
      await this.retryProjectRevocations();
      await this.retryNodeDispatchStops([meta.nodeId]);
      await this.flushDeviceProjectDirectoryGrants(meta.nodeId);
    } catch (error) {
      this.logger.warn(
        {
          nodeId: meta.nodeId,
          err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        },
        '执行许可前设备对账失败，将重试'
      );
    }
    if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
    let pendingRevocations: unknown[] = [];
    try {
      pendingRevocations = await readProjectRevocationBatch(this.dbContext, meta.nodeId);
    } catch {
      pendingRevocations = [null];
    }
    const pendingDirs = this.pendingDeviceDirectoryGrants.get(meta.nodeId)?.size ?? 0;
    if (pendingRevocations.length > 0 || pendingDirs > 0) {
      if (!meta.permit.pending && !meta.permit.confirmed) {
        this.schedulePermitTimer(meta, 1000, () => {
          if (this.isDeviceMetaCurrent(meta)) {
            this.trackWork(this.reconcileAndStartDevicePermit(meta));
          }
        });
      }
      return;
    }
    meta.reconciled = true;
    await this.beginDevicePermitChallenge(meta);
  }

  /** S9：在节点门下复核资格并发送本序号挑战；期限锚定此刻单调时钟，后续不延长。 */
  private async beginDevicePermitChallenge(meta: DeviceSocketMeta): Promise<void> {
    if (
      !this.isDeviceMetaCurrent(meta) ||
      !meta.permitCapable ||
      !meta.reconciled ||
      meta.permitDead ||
      meta.revoking
    ) {
      return;
    }
    if (meta.permit.pending) {
      this.evaluateDevicePermit(meta);
      if (meta.permit.pending || meta.permitDead) return;
    }
    await withCodeNodeAuthorization(this.dbContext, meta.nodeId, async () => {
      if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
      if ((this.pendingDeviceDirectoryGrants.get(meta.nodeId)?.size ?? 0) > 0) return;
      const eligibility = await verifyDeviceExecutionPermitEligibility(this.dbContext, {
        installId: meta.installId,
        ownerId: meta.ownerId,
        sid: meta.sid,
        dataEpoch: meta.dataEpoch,
        permissionGeneration: meta.permissionGeneration,
        revision: meta.revision,
        nodeId: meta.nodeId,
        loginGeneration: meta.loginGeneration,
      });
      if (!eligibility.ok) {
        this.expireDevicePermit(meta, `eligibility_${eligibility.reason}`);
        return;
      }
      const now = this.deviceConnections.nowMs();
      if (meta.permit.confirmed && now >= meta.permit.confirmed.validUntilMs) {
        this.expireDevicePermit(meta, 'deadline');
        return;
      }
      if (meta.permit.pending) return;
      const sequence = (this.devicePermitSequenceByInstall.get(meta.installId) ?? 0) + 1;
      this.devicePermitSequenceByInstall.set(meta.installId, sequence);
      const challengeId = crypto.randomUUID();
      const deadlineMs = now + WORKER_EXECUTION_PERMIT_TTL_MS;
      meta.permit.pending = {
        challengeId,
        sequence,
        issuedAtMs: now,
        deadlineMs,
        granted: false,
      };
      meta.permit.lastChallengeAtMs = now;
      try {
        meta.socket.send(
          JSON.stringify({
            type: WORKER_PERMIT_FRAMES.challenge,
            payload: {
              connectionId: meta.connectionId,
              sequence,
              challengeId,
              expiresInMs: WORKER_EXECUTION_PERMIT_TTL_MS,
            },
          })
        );
      } catch {
        this.expireDevicePermit(meta, 'send_failed');
        return;
      }
      this.schedulePermitTimer(meta, Math.max(0, deadlineMs - now), () => {
        if (this.isDeviceMetaCurrent(meta)) this.evaluateDevicePermit(meta);
      });
    });
  }

  /** S9：设备回传许可请求；仅当匹配当前连接代、挑战与序号且未到期时才在节点门下授予。 */
  private async handleDevicePermitRequest(
    socket: WebSocket,
    meta: DeviceSocketMeta,
    current: WorkerDeviceLiveConnection,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
    const parsed = WorkerPermitRequestSchema.safeParse(payload);
    if (!parsed.success) return;
    const request = parsed.data;
    if (request.connectionId !== meta.connectionId || request.connectionId !== current.connectionId) {
      return;
    }
    this.evaluateDevicePermit(meta);
    if (meta.permitDead || meta.revoking || meta.permitDead) return;
    const pending = meta.permit.pending;
    if (
      !pending ||
      pending.challengeId !== request.challengeId ||
      pending.sequence !== request.sequence
    ) {
      return;
    }
    await withCodeNodeAuthorization(this.dbContext, meta.nodeId, async () => {
      if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
      const live = this.deviceConnections.getLiveConnection(meta.installId);
      if (!live || live.connectionId !== meta.connectionId) return;
      const pendingNow = meta.permit.pending;
      if (
        !pendingNow ||
        pendingNow.challengeId !== request.challengeId ||
        pendingNow.sequence !== request.sequence
      ) {
        return;
      }
      if (this.deviceConnections.nowMs() >= pendingNow.deadlineMs) {
        this.evaluateDevicePermit(meta);
        return;
      }
      const eligibility = await verifyDeviceExecutionPermitEligibility(this.dbContext, {
        installId: meta.installId,
        ownerId: meta.ownerId,
        sid: meta.sid,
        dataEpoch: meta.dataEpoch,
        permissionGeneration: meta.permissionGeneration,
        revision: meta.revision,
        nodeId: meta.nodeId,
        loginGeneration: meta.loginGeneration,
      });
      if (!eligibility.ok) {
        this.expireDevicePermit(meta, `eligibility_${eligibility.reason}`);
        return;
      }
      if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
      const remaining = pendingNow.deadlineMs - this.deviceConnections.nowMs();
      if (remaining <= 0) {
        this.evaluateDevicePermit(meta);
        return;
      }
      pendingNow.granted = true;
      try {
        meta.socket.send(
          JSON.stringify({
            type: WORKER_PERMIT_FRAMES.granted,
            payload: {
              connectionId: meta.connectionId,
              sequence: request.sequence,
              challengeId: request.challengeId,
              expiresInMs: remaining,
            },
          })
        );
      } catch {
        this.expireDevicePermit(meta, 'send_failed');
      }
    });
  }

  /** S9：壳回确认后本代许可才生效；不延长挑战发出时锚定的 Hub 期限，到期/迟到确认一律拒绝。 */
  private async handleDevicePermitConfirm(
    socket: WebSocket,
    meta: DeviceSocketMeta,
    current: WorkerDeviceLiveConnection,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
    const parsed = WorkerPermitConfirmSchema.safeParse(payload);
    if (!parsed.success) return;
    const confirm = parsed.data;
    if (confirm.connectionId !== meta.connectionId || confirm.connectionId !== current.connectionId) {
      return;
    }
    this.evaluateDevicePermit(meta);
    if (meta.permitDead || meta.revoking) return;
    let firstConfirmed = false;
    await withCodeNodeAuthorization(this.dbContext, meta.nodeId, async () => {
      if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
      const now = this.deviceConnections.nowMs();
      const pendingNow = meta.permit.pending;
      if (
        !pendingNow ||
        !pendingNow.granted ||
        pendingNow.challengeId !== confirm.challengeId ||
        pendingNow.sequence !== confirm.sequence
      ) {
        return;
      }
      if (now >= pendingNow.deadlineMs) {
        this.evaluateDevicePermit(meta);
        return;
      }
      const eligibility = await verifyDeviceExecutionPermitEligibility(this.dbContext, {
        installId: meta.installId,
        ownerId: meta.ownerId,
        sid: meta.sid,
        dataEpoch: meta.dataEpoch,
        permissionGeneration: meta.permissionGeneration,
        revision: meta.revision,
        nodeId: meta.nodeId,
        loginGeneration: meta.loginGeneration,
      });
      if (!eligibility.ok) {
        this.expireDevicePermit(meta, `eligibility_${eligibility.reason}`);
        return;
      }
      if (!this.isDeviceMetaCurrent(meta) || meta.permitDead || meta.revoking) return;
      const confirmedNow = this.deviceConnections.nowMs();
      if (confirmedNow >= pendingNow.deadlineMs) {
        this.evaluateDevicePermit(meta);
        return;
      }
      const wasFirst = !meta.permit.firstConfirmed;
      meta.permit.confirmed = {
        challengeId: confirm.challengeId,
        sequence: confirm.sequence,
        confirmedAtMs: confirmedNow,
        validUntilMs: pendingNow.deadlineMs,
      };
      meta.permit.pending = null;
      meta.permit.firstConfirmed = true;
      meta.permit.nextRenewAtMs = confirmedNow + WORKER_EXECUTION_PERMIT_RENEW_MS;
      meta.permit.renewalScheduled = false;
      meta.permitSequence = confirm.sequence;
      firstConfirmed = wasFirst;
      this.schedulePermitTimer(meta, Math.max(0, pendingNow.deadlineMs - confirmedNow), () => {
        if (this.isDeviceMetaCurrent(meta)) this.evaluateDevicePermit(meta);
      });
      this.schedulePermitTimer(meta, WORKER_EXECUTION_PERMIT_RENEW_MS, () => {
        if (this.isDeviceMetaCurrent(meta)) this.evaluateDevicePermit(meta);
      });
    });
    if (firstConfirmed && this.isDeviceMetaCurrent(meta)) {
      // 首份许可确认后才做旧轮恢复对账并开放派发；在节点门外触发，避免重入同一串行门。
      this.trackWork(
        (async () => {
          try {
            await Promise.resolve(this.hooks.onWorkerNodeOnline?.(meta.nodeId));
          } catch (error) {
            this.logger.warn(
              {
                nodeId: meta.nodeId,
                err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
              },
              '设备 Worker 首次许可确认后恢复对账失败'
            );
          }
          try {
            await Promise.resolve(this.hooks.onWorkerDispatchReady?.());
          } catch (error) {
            this.logger.warn(
              {
                installId: meta.installId,
                err: redactSensitiveText(error instanceof Error ? error.message : String(error)),
              },
              '设备 Worker 首次许可确认后队列补派失败'
            );
          }
        })()
      );
    }
  }

  /**
   * S7/S9：解析单个设备节点的当前活连接与授权上下文；历史心跳、替换连接、撤销中或执行许可失效的连接一律返回 null。
   * options.requirePermit 为真时，声明支持执行许可的设备必须持有本代已确认且未过期的许可才返回。
   */
  private captureDeviceNodeConnection(
    nodeId: string,
    options?: { requirePermit?: boolean }
  ): WorkerNodeConnection | null {
    if (this.closed) return null;
    const installId = this.deviceInstallByNode.get(nodeId);
    if (!installId) return null;
    const live = this.deviceConnections.getLiveConnection(installId);
    if (!live || live.nodeId !== nodeId) return null;
    const socket = live.socket as unknown as WebSocket;
    const meta = this.deviceSocketMeta.get(socket);
    if (!meta || !meta.ready || meta.installId !== installId || meta.nodeId !== nodeId ||
        meta.connectionId !== live.connectionId || meta.revoking || meta.permitDead) return null;
    if (meta.permitCapable) {
      this.evaluateDevicePermit(meta);
      if (meta.permitDead || meta.revoking) return null;
    }
    if (options?.requirePermit && !this.isPermitGateOpen(meta, live)) return null;
    const current = this.deviceConnections.getLiveConnection(installId);
    if (!current || current.connectionId !== live.connectionId) return null;
    return {
      identity: socket,
      nodeId,
      receiptStoreId: meta.receiptStoreId,
      installId,
      contextProtocol: meta.contextProtocol,
      channel: 'desktop',
      connectionId: live.connectionId,
      ownerId: live.ownerId,
      sid: live.sid,
      revision: live.revision,
      loginGeneration: meta.loginGeneration,
      authorizationGeneration: meta.authorizationGeneration,
      authorizedDirs: Object.freeze([...meta.authorizedDirs]),
      ready: true,
    };
  }

  /**
   * S6/S7：按目标节点解析当前可派发连接（CLI 单槽或该节点的桌面设备活连接）。
   * 仅当设备连接已登记确认且仍为当前活连接时返回；不改变旧全局在线方法语义。
   */
  public captureCodeDispatchConnectionForNode(nodeId: string): WorkerNodeConnection | null {
    const cli = this.captureCodeDispatchConnection();
    if (cli && cli.nodeId === nodeId) return cli;
    return this.captureDeviceNodeConnection(nodeId, { requirePermit: true });
  }

  /** S7：按目标节点解析控制连接（允许 CLI 对账期间使用已登记连接；设备要求登记就绪）。 */
  public captureCodeControlConnectionForNode(nodeId: string): WorkerNodeConnection | null {
    const cli = this.captureCodeControlConnection();
    if (cli && cli.nodeId === nodeId) return cli;
    return this.captureDeviceNodeConnection(nodeId);
  }

  /** S7：当前在线（CLI 或设备登记就绪）的全部节点，用于恢复/撤销/停止等待办对账。 */
  public getOnlineNodeIds(): string[] {
    if (this.closed) return [];
    const ids = new Set<string>();
    if (this.nodeId && this.isOnline()) ids.add(this.nodeId);
    for (const nodeId of this.deviceInstallByNode.keys()) {
      if (this.captureDeviceNodeConnection(nodeId)) ids.add(nodeId);
    }
    return [...ids];
  }

  /** S6：当前可自动派发的节点（CLI 就绪节点 + 已登记就绪的桌面设备节点）。 */
  public getDispatchableNodeIds(): string[] {
    if (this.closed) return [];
    const ids = new Set<string>();
    if (this.nodeId && this.isQueueDispatchReady()) ids.add(this.nodeId);
    for (const nodeId of this.deviceInstallByNode.keys()) {
      if (this.captureDeviceNodeConnection(nodeId, { requirePermit: true })) ids.add(nodeId);
    }
    return [...ids];
  }

  /** 节点级运行派发就绪：CLI 仍要求完整对账/授权同步，设备要求已登记且执行许可已确认有效。 */
  public isRunDispatchReadyForNode(nodeId: string): boolean {
    const connection = this.captureCodeDispatchConnectionForNode(nodeId);
    if (!connection) return false;
    return connection.channel === 'desktop' ? connection.ready : this.isRunDispatchReady();
  }

  /** 开派核实后把持久登记的登录代同步到当前设备连接元数据（同连接才更新）。 */
  public syncDeviceLoginGeneration(installId: string, connectionId: string, generation: string): void {
    const live = this.deviceConnections.getLiveConnection(installId);
    if (!live || live.connectionId !== connectionId) return;
    const meta = this.deviceSocketMeta.get(live.socket as unknown as WebSocket);
    if (meta && meta.installId === installId && meta.connectionId === connectionId) {
      meta.loginGeneration = generation;
    }
  }

  public captureCodeControlConnection(): WorkerNodeConnection | null {
    // online 只在节点归属提交后打开，重放期间可以下发同安装控制帧。
    if (!this.isOnline() || !this.socket || !this.nodeId) return null;
    const contextInstall = this.contextInstalls.get(this.socket) ?? null;
    return {
      identity: this.socket, nodeId: this.nodeId, receiptStoreId: this.receiptStoreId,
      installId: contextInstall ?? this.workerInstallId,
      contextProtocol: contextInstall ? 1 : null,
      channel: 'cli',
      authorizationGeneration: this.authorizationGeneration,
      authorizedDirs: Object.freeze([...this.activeAuthorizedDirs]),
      ready: this.isQueueDispatchReady(),
    };
  }

  /** 解析任意当前有效 Worker socket 的连接上下文：CLI 单槽或当前设备活连接。 */
  private resolveSocketContext(socket: WebSocket | null | undefined): WorkerSocketContext | null {
    if (!socket) return null;
    if (socket === this.socket && this.nodeId) {
      const contextInstall = this.contextInstalls.get(socket) ?? null;
      return {
        nodeId: this.nodeId,
        receiptStoreId: this.receiptStoreId,
        contextProtocol: contextInstall ? 1 : null,
        channel: 'cli',
        installId: contextInstall ?? this.workerInstallId,
        connectionId: null,
        ownerId: null,
        sid: null,
        revision: null,
        loginGeneration: null,
      };
    }
    const live = this.deviceConnections.getConnectionBySocket(socket as unknown as WorkerDeviceSocket);
    if (!live) return null;
    const meta = this.deviceSocketMeta.get(socket);
    if (!meta || !meta.ready || meta.installId !== live.installId || meta.nodeId !== live.nodeId ||
        meta.connectionId !== live.connectionId) return null;
    const current = this.deviceConnections.getLiveConnection(live.installId);
    if (!current || current !== live) return null;
    return {
      nodeId: live.nodeId,
      receiptStoreId: meta.receiptStoreId,
      contextProtocol: meta.contextProtocol,
      channel: 'desktop',
      installId: live.installId,
      connectionId: live.connectionId,
      ownerId: live.ownerId,
      sid: live.sid,
      revision: live.revision,
      loginGeneration: meta.loginGeneration,
    };
  }

  /**
   * 复用捕获时的同一 socket 发送；先同步序列化帧，再同步核对同一连接快照。
   * 运行帧额外复核运行就绪（含登记重放与授权待同步）；控制帧/收据探针沿用控制连接语义。
   * 检查到 .send() 之间不得有 await，且 .send() 抛错不得被解释为未调用。
   */
  public sendToCapturedWorker(connection: CodeDispatchConnection, frame: CapturedWorkerFrame): boolean {
    const encoded = JSON.stringify({ type: frame.type, payload: frame.payload });
    const isRun = frame.type === 'code.run_turn';
    const socket = connection.identity as WebSocket;
    if (!socket || socket.readyState !== 1) return false;
    const ctx = this.resolveSocketContext(socket);
    if (!ctx) return false;
    if (ctx.channel === 'cli' && !this.isOnline()) return false;
    if (
      ctx.nodeId !== connection.nodeId ||
      (ctx.installId ?? null) !== (connection.installId ?? null) ||
      (ctx.receiptStoreId ?? null) !== (connection.receiptStoreId ?? null) ||
      (ctx.contextProtocol ?? null) !== (connection.contextProtocol ?? null) ||
      (connection.channel && ctx.channel !== connection.channel) ||
      (connection.connectionId && (ctx.connectionId ?? null) !== connection.connectionId) ||
      (connection.ownerId && (ctx.ownerId ?? null) !== connection.ownerId) ||
      (connection.sid && (ctx.sid ?? null) !== connection.sid) ||
      (connection.revision != null && ctx.revision !== connection.revision) ||
      (connection.loginGeneration &&
        (ctx.loginGeneration ?? null) !== connection.loginGeneration)
    ) {
      return false;
    }
    if (ctx.channel === 'desktop') {
      const meta = this.deviceSocketMeta.get(socket);
      if (!meta?.ready || meta.revoking || meta.permitDead) return false;
      const allowedWithoutPermit = meta.permitCapable
        ? this.controlFrameAllowedWithoutPermit(frame.type)
        : this.legacyControlFrameAllowed(frame.type);
      if (!allowedWithoutPermit && !this.isPermitGateOpen(meta)) {
        return false;
      }
    }
    if (isRun) {
      const ready = ctx.channel === 'cli'
        ? this.isRunDispatchReady()
        : this.isRunDispatchReadyForNode(ctx.nodeId);
      if (!ready) return false;
    }
    // .send() 抛错无法证明帧未进入传输，交由调用方保持 unknown。
    socket.send(encoded);
    return true;
  }

  /** 规则只读 RPC 同样等待本次安装的授权目录同步完成。 */
  public captureCodeContextConnection(): { identity: object; nodeId: string; installId: string | null } | null {
    const connection = this.captureCodeDispatchConnection();
    if (!connection || !this.socket) return null;
    return { identity: connection.identity, nodeId: connection.nodeId, installId: this.contextInstalls.get(this.socket) ?? null };
  }

  /** S7：按目标节点解析上下文连接（CLI 需已声明上下文协议；设备只认原节点活连接）。 */
  public captureCodeContextConnectionForNode(nodeId: string): { identity: object; nodeId: string; installId: string | null } | null {
    const connection = this.captureCodeDispatchConnectionForNode(nodeId);
    if (!connection) return null;
    if (connection.channel === 'desktop') {
      return { identity: connection.identity, nodeId, installId: connection.installId ?? null };
    }
    if (!this.socket || connection.identity !== this.socket) return null;
    return { identity: connection.identity, nodeId: connection.nodeId, installId: this.contextInstalls.get(this.socket) ?? null };
  }

  /** 当前在线连接是否声明支持排除送达协议；旧 Worker 无此能力标记。 */
  public supportsContextProtocol(): boolean {
    const connection = this.captureCodeDispatchConnection();
    return Boolean(connection && this.socket && this.contextInstalls.has(this.socket));
  }

  /** S7：按目标节点判断是否支持排除送达协议；只认原节点连接，绝不投影到他机。 */
  public supportsContextProtocolForNode(nodeId: string): boolean {
    const connection = this.captureCodeDispatchConnectionForNode(nodeId);
    if (!connection) return false;
    if (connection.channel === 'desktop') return connection.contextProtocol === 1;
    return Boolean(connection.channel === 'cli' && this.socket && this.contextInstalls.has(this.socket));
  }

  /** 向在线本地 Worker 发送单向控制命令 */
  public sendToWorker(type: string, payload: Record<string, unknown>): void {
    if (!this.isOnline() || !this.socket) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Primary development worker is offline',
        userMessage: '目标电脑当前离线，请先连接后再试',
      });
    }
    this.socket.send(JSON.stringify({ type, payload }));
  }

  /**
   * S7：向指定连接代发送控制帧；序列化后同步复核目标节点、连接身份与登录代仍在位，
   * 不落到其他节点或已被替换的连接。
   */
  public sendToNodeControlConnection(
    connection: WorkerNodeConnection,
    type: string,
    payload: Record<string, unknown>
  ): boolean {
    const encoded = JSON.stringify({ type, payload });
    const socket = connection.identity as WebSocket;
    if (!socket || socket.readyState !== 1) return false;
    const ctx = this.resolveSocketContext(socket);
    if (!ctx) return false;
    if (ctx.channel === 'cli' && !this.isOnline()) return false;
    if (
      ctx.nodeId !== connection.nodeId ||
      (ctx.installId ?? null) !== (connection.installId ?? null) ||
      (connection.connectionId && (ctx.connectionId ?? null) !== connection.connectionId) ||
      (connection.loginGeneration && (ctx.loginGeneration ?? null) !== connection.loginGeneration) ||
      (connection.channel && ctx.channel !== connection.channel)
    ) {
      return false;
    }
    if (connection.channel === 'desktop') {
      const meta = this.deviceSocketMeta.get(socket);
      if (
        !meta ||
        !meta.ready ||
        meta.revoking ||
        meta.permitDead ||
        meta.connectionId !== connection.connectionId
      ) {
        return false;
      }
      const allowedWithoutPermit = meta.permitCapable
        ? this.controlFrameAllowedWithoutPermit(type)
        : this.legacyControlFrameAllowed(type);
      if (!allowedWithoutPermit && !this.isPermitGateOpen(meta)) {
        return false;
      }
    }
    if (ctx.channel === 'cli') {
      // CLI 单槽保持旧 sendToWorker 调用面，兼容既有调用方观测与桩；节点与连接已验证为当前同一连接。
      this.sendToWorker(type, payload);
      return true;
    }
    socket.send(encoded);
    return true;
  }

  /** S7：向目标节点的当前控制连接发送单向控制帧。 */
  public sendToWorkerForNode(
    nodeId: string,
    type: string,
    payload: Record<string, unknown>
  ): boolean {
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    if (!connection) return false;
    try {
      return this.sendToNodeControlConnection(connection, type, payload);
    } catch {
      return false;
    }
  }

  /** 向在线本地 Worker 发起带超时的 RPC 请求（工作流刷新/安全接入等） */
  public callWorkerRpc<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
    expectedConnection?: object,
  ): Promise<T> {
    if (!this.isOnline() || !this.socket || (expectedConnection && expectedConnection !== this.socket)) {
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Primary development worker is offline',
          userMessage: '目标电脑当前离线，请先连接后再试',
        })
      );
    }
    const socket = this.socket;
    const reqId = `rpc-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(
          new AppError({
            statusCode: 504,
            code: ErrorCode.INTERNAL_ERROR,
            message: `Worker RPC ${method} timed out`,
            userMessage: '目标电脑响应超时，请确认电脑在线后重试',
          })
        );
      }, timeoutMs);

      this.pendingRpcs.set(reqId, {
        socket,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        channel: 'cli',
        nodeId: this.nodeId,
        connectionId: null,
        authorizationGeneration: null,
      });
      try {
        socket.send(JSON.stringify({ type: 'rpc.request', reqId, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        reject(error);
      }
    });
  }

  /** S7：设备连接 RPC；待决请求绑定 socket、连接代与授权代，旧连接/旧代回包不予唤醒。 */
  private issueDeviceRpc<T>(
    connection: WorkerNodeConnection,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<T> {
    const socket = connection.identity as WebSocket;
    const ctx = this.resolveSocketContext(socket);
    if (!ctx || ctx.channel !== 'desktop' || ctx.nodeId !== connection.nodeId ||
        (ctx.connectionId ?? null) !== (connection.connectionId ?? null) ||
        (connection.loginGeneration && (ctx.loginGeneration ?? null) !== connection.loginGeneration)) {
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Target desktop worker is offline',
          userMessage: '这台电脑当前离线，请先在这台电脑上线',
        })
      );
    }
    const reqId = `rpc-${++this.rpcSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(
          new AppError({
            statusCode: 504,
            code: ErrorCode.INTERNAL_ERROR,
            message: `Worker RPC ${method} timed out`,
            userMessage: '开发电脑响应超时，请确认目标电脑在线后重试',
          })
        );
      }, timeoutMs);
      this.pendingRpcs.set(reqId, {
        socket,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
        channel: 'desktop',
        nodeId: connection.nodeId,
        connectionId: connection.connectionId ?? null,
        authorizationGeneration: connection.authorizationGeneration,
      });
      try {
        socket.send(JSON.stringify({ type: 'rpc.request', reqId, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        reject(error);
      }
    });
  }

  /**
   * S7：按目标节点发起 RPC（CLI 或该节点的桌面设备活连接）。
   * CLI 分支保持旧调用的参数形状（未传超时/期望连接时仍为 2/3 参），兼容既有桩与测试断言。
   */
  public callWorkerRpcForNode<T = unknown>(
    nodeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    expectedIdentity?: object
  ): Promise<T> {
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    if (!connection || connection.nodeId !== nodeId ||
        (expectedIdentity && connection.identity !== expectedIdentity)) {
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: `Target worker ${nodeId} is offline`,
          userMessage: '目标电脑离线或连接已变化，请先在该电脑上线后重试',
        })
      );
    }
    if (connection.channel === 'cli') {
      if (expectedIdentity) {
        return this.callWorkerRpc<T>(method, params, timeoutMs, connection.identity);
      }
      return timeoutMs === undefined
        ? this.callWorkerRpc<T>(method, params)
        : this.callWorkerRpc<T>(method, params, timeoutMs);
    }
    const meta = this.deviceSocketMeta.get(connection.identity as WebSocket);
    const requiresPermit = meta?.permitCapable
      ? this.rpcMethodRequiresExecutionPermit(method)
      : !this.legacyRpcMethodAllowed(method);
    if (requiresPermit && (!meta || !this.isPermitGateOpen(meta))) {
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_PERMIT_REQUIRED,
          message: `Device execution permit is unavailable for RPC ${method}`,
          userMessage: '目标电脑尚未取得有效执行许可，请等待其上线确认后重试',
        })
      );
    }
    return this.issueDeviceRpc<T>(connection, method, params, timeoutMs ?? RPC_TIMEOUT_MS);
  }

  /** S8：CLI 单槽当前或最近登记的稳定节点；从未建立 CLI 连接或维护清空后返回 null。 */
  public getCliRegisteredNodeId(): string | null {
    if (this.closed || !this.nodeId) return null;
    // 换线握手校验期间旧连接已不再是可寻址目标。
    if (this.pendingReplacementSocket) return null;
    return this.nodeId;
  }

  /**
   * S8：捕获指定节点用于普通聊天 `chat.read_file` 的连接快照。
   * 桌面连接要求已登记就绪；CLI 连接要求在线且授权快照/对账就绪，未就绪一律视为不可用。
   */
  public captureChatReadConnection(nodeId: string): ChatReadConnectionSnapshot | null {
    if (this.closed) return null;
    const cli = this.captureCodeControlConnection();
    if (cli && cli.nodeId === nodeId) {
      if (!cli.ready) return null;
      return Object.freeze({
        identity: cli.identity as WebSocket,
        nodeId: cli.nodeId,
        channel: 'cli' as const,
        installId: cli.installId ?? null,
        connectionId: null,
        loginGeneration: null,
        revision: null,
        ownerId: null,
        authorizationGeneration: cli.authorizationGeneration,
        authorizedDirs: Object.freeze([...cli.authorizedDirs]),
        ready: true,
      });
    }
    const device = this.captureDeviceNodeConnection(nodeId, { requirePermit: true });
    if (!device || device.channel !== 'desktop' || !device.ready) return null;
    return Object.freeze({
      identity: device.identity as WebSocket,
      nodeId: device.nodeId,
      channel: 'desktop' as const,
      installId: device.installId ?? null,
      connectionId: device.connectionId ?? null,
      loginGeneration: device.loginGeneration ?? null,
      revision: device.revision ?? null,
      ownerId: device.ownerId ?? null,
      authorizationGeneration: device.authorizationGeneration,
      authorizedDirs: Object.freeze([...device.authorizedDirs]),
      ready: true,
    });
  }

  /** S8：连接快照是否仍对应已锁定的读取目标（桌面须同时匹配安装号，CLI 目标不得带安装号）。 */
  private matchesChatReadTarget(
    snapshot: ChatReadConnectionSnapshot,
    target: ChatReadTarget
  ): boolean {
    if (snapshot.nodeId !== target.nodeId || snapshot.channel !== target.channel) {
      return false;
    }
    if (target.channel === 'desktop') {
      return snapshot.installId !== null && snapshot.installId === target.installId;
    }
    return target.installId === null;
  }

  /**
   * S8：回包与送入模型前复核目标、连接对象、连接代（connectionId/loginGeneration）、
   * 授权代与目录快照均未变化且仍就绪；任一变化返回 false，内容不得进入模型。
   */
  public verifyChatReadSnapshot(
    snapshot: ChatReadConnectionSnapshot,
    target?: ChatReadTarget
  ): boolean {
    if (this.closed) return false;
    if (target && !this.matchesChatReadTarget(snapshot, target)) return false;
    const current = this.captureChatReadConnection(snapshot.nodeId);
    if (!current || !current.ready) return false;
    return (
      current.identity === snapshot.identity &&
      current.channel === snapshot.channel &&
      current.installId === snapshot.installId &&
      current.connectionId === snapshot.connectionId &&
      current.loginGeneration === snapshot.loginGeneration &&
      current.revision === snapshot.revision &&
      current.ownerId === snapshot.ownerId &&
      current.authorizationGeneration === snapshot.authorizationGeneration &&
      current.authorizedDirs.length === snapshot.authorizedDirs.length &&
      current.authorizedDirs.every(
        (dir, index) => dir === snapshot.authorizedDirs[index]
      )
    );
  }

  /**
   * S8（DR-03）：按已锁定的聊天读取目标发起 `chat.read_file`。
   * 发帧前捕获目标当前连接代快照；回包、授权代变化与送入模型前都按同一快照复核，
   * 任何变化都会立即拒绝并按通俗提示返回，绝不把内容交给模型或改投其他电脑。
   */
  public readChatFileForTarget<T = unknown>(
    target: ChatReadTarget,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS
  ): Promise<{
    data: T;
    snapshot: ChatReadConnectionSnapshot;
    verifyTarget: () => boolean;
  }> {
    const snapshot = this.captureChatReadConnection(target.nodeId);
    if (!snapshot || !this.matchesChatReadTarget(snapshot, target)) {
      const label = target.hostname ? `「${target.hostname}」` : '目标电脑';
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Target worker is offline or connection changed for chat read',
          userMessage: `${label}当前离线或连接已变化，请先在那台电脑上线后再读取本机文件`,
        })
      );
    }
    const reqId = `rpc-${++this.rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(
          new AppError({
            statusCode: 504,
            code: ErrorCode.INTERNAL_ERROR,
            message: `Worker RPC ${method} timed out`,
            userMessage: '目标电脑响应超时，请确认那台电脑在线后重试',
          })
        );
      }, timeoutMs);
      this.pendingRpcs.set(reqId, {
        socket: snapshot.identity,
        resolve: (data) =>
          resolve({
            data: data as T,
            snapshot,
            verifyTarget: () => this.verifyChatReadSnapshot(snapshot, target),
          }),
        reject,
        timer,
        channel: snapshot.channel,
        nodeId: snapshot.nodeId,
        connectionId: snapshot.connectionId,
        authorizationGeneration: snapshot.authorizationGeneration,
        readSnapshot: snapshot,
        readTarget: target,
      });
      try {
        snapshot.identity.send(
          JSON.stringify({ type: 'rpc.request', reqId, method, params })
        );
      } catch (error) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        reject(error);
      }
    });
  }

  /** S8：连接代、登录代或授权代变化后，立即拒绝已失效的聊天读取 RPC，迟到回包不再交回调用方。 */
  private rejectInvalidChatReadRpcs(): void {
    for (const [reqId, pending] of this.pendingRpcs) {
      if (!pending.readSnapshot || !pending.readTarget) continue;
      if (this.verifyChatReadSnapshot(pending.readSnapshot, pending.readTarget)) continue;
      clearTimeout(pending.timer);
      pending.reject(chatReadTargetChangedError());
      this.pendingRpcs.delete(reqId);
    }
  }

  /**
   * S7：向停止结果所属原节点发送停止帧并发布注意变更；连接不在位时返回 false（待办由重放补偿）。
   */
  public sendDispatchStop(
    result: Pick<CodeStopResult, 'sessionId' | 'epoch' | 'runId' | 'workerNodeId' | 'attention'>
  ): boolean {
    if (result.attention) this.publishCodeAttention(result.attention);
    const connection = this.captureCodeControlConnectionForNode(result.workerNodeId);
    if (!connection || connection.nodeId !== result.workerNodeId) return false;
    try {
      return this.sendToNodeControlConnection(connection, 'code.abort_session', {
        sessionId: result.sessionId,
        stopEpoch: result.epoch,
        ...(result.runId ? { runId: result.runId } : {}),
      });
    } catch {
      return false;
    }
  }

  /** S7：重放指定设备节点（缺省全部在线设备）待确认的停止版本；CLI 仍走既有 retryCodeDispatchStops。 */
  public async retryNodeDispatchStops(nodeIds?: string[]): Promise<void> {
    if (this.closed) return;
    const targets = nodeIds ?? [...this.deviceInstallByNode.keys()];
    for (const nodeId of targets) {
      const connection = this.captureDeviceNodeConnection(nodeId);
      if (!connection) continue;
      const pending = await this.dbContext.query<{ id: string }>(
        `SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE p.worker_node_id = $1 AND s.archived_at IS NULL AND (
            s.dispatch_stop_epoch > COALESCE(s.dispatch_stop_ack_epoch, 0) OR
            (s.status='interrupted_offline' AND s.recovery_status='none' AND s.external_session_ref IS NULL
              AND COALESCE(s.dispatch_stop_epoch,0)=0 AND COALESCE(s.dispatch_stop_ack_epoch,0)=0))
          ORDER BY s.updated_at, s.id LIMIT 50`,
        [nodeId]
      );
      for (const { id } of pending) {
        await withCodeNodeAuthorization(this.dbContext, nodeId, () =>
          withCodeSessionDispatch(this.dbContext, id, async () => {
            if (this.closed) return;
            const stopped = await this.dbContext.withTransaction(async (tx) => {
              const slot = await lockDispatchSessionWithInstall(tx, id);
              if (!slot || slot.archived_at || slot.worker_node_id !== nodeId) return null;
              let epoch = codeStopEpoch(slot);
              if (epoch === String(slot.dispatch_stop_ack_epoch ?? 0)) {
                if (epoch !== '0' || slot.status !== 'interrupted_offline' ||
                    slot.recovery_status !== 'none' || slot.external_session_ref) return null;
                await tx.query('UPDATE code_sessions SET dispatch_stop_epoch=1, updated_at=NOW() WHERE id=$1', [id]);
                epoch = '1';
              }
              return { sessionId: id, epoch, runId: slot.dispatch_stop_run_id, workerNodeId: nodeId };
            });
            if (stopped) this.sendDispatchStop(stopped);
          })
        );
      }
    }
  }

  /** 停机清理 */
  public close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    if (this.revocationRetryTimer) {
      clearTimeout(this.revocationRetryTimer);
      this.revocationRetryTimer = null;
    }
    this.reconnectDeadlineAt = null;
    this.connectionState = 'offline';
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const [, p] of this.pendingRpcs) {
      clearTimeout(p.timer);
      p.reject(new Error('Server shutting down'));
    }
    this.pendingRpcs.clear();
    if (this.socket && this.socket.readyState === 1) {
      this.socket.close(1000, 'hub shutdown');
    }
    this.socket = null;
    this.pendingReplacementSocket = null;
    this.online = false;
    this.deviceInstallByNode.clear();
    this.pendingDeviceDirectoryGrants.clear();
    this.deviceConnections.closeAll();
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    const interval = Math.min(Math.max(Math.floor(this.heartbeatTimeoutMs / 3), 200), 10_000);
    this.watchdogTimer = setInterval(() => {
      if (this.closed) return;
      // 独立设备连接按各自最后心跳超时关闭，只影响超时那条连接，不触碰 CLI 单槽状态。
      for (const stale of this.deviceConnections.pruneStaleConnections(this.heartbeatTimeoutMs)) {
        this.deviceSocketMeta.delete(stale.socket as unknown as WebSocket);
        this.rejectPendingRpcsForSocket(stale.socket as unknown as WebSocket, 'device_heartbeat_timeout');
        if (this.deviceInstallByNode.get(stale.nodeId) === stale.installId) {
          this.deviceInstallByNode.delete(stale.nodeId);
        }
        try {
          if (stale.socket.readyState === 1) stale.socket.close(4008, 'Heartbeat timeout');
        } catch {
          // 忽略关闭异常
        }
      }
      if (!this.online || this.pendingReplacementSocket) return;
      this.sweepStaleAgentActivities();
      if (Date.now() - this.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        this.logger.warn('目标电脑心跳超时，先进入重连宽限，宽限后再判定离线');
        const old = this.socket;
        this.handleWorkerDisconnect('heartbeat_timeout');
        if (old && old.readyState === 1) {
          old.close(4008, 'Heartbeat timeout');
        }
      }
    }, interval);
    this.watchdogTimer.unref();
  }

  private async handleWorkerHello(
    socket: WebSocket,
    payload: Record<string, unknown> & Partial<Record<keyof WorkerRegisterPayload, unknown>>
  ): Promise<void> {
    if (this.closed) return;
    // 握手阶段只收重放帧。先完成身份/保留号/数据库登记校验，再切换在线连接，验证失败不替换原连接。
    this.reconcilingSocket = socket;
    this.activeReconcileSocket = socket;
    this.pendingReplacementSocket = socket;
    let committed = false;
    try {
      const nodeKey = String(payload.nodeKey ?? 'primary-pc').slice(0, 64);
      const installId =
        typeof payload.installId === 'string' && payload.installId.trim()
          ? normalizeWorkerDeviceInstallId(payload.installId)
          : null;
      const hostname = String(payload.hostname ?? 'dev-pc').slice(0, 128);
      const platform = String(payload.platform ?? 'unknown').slice(0, 32);
      // Hub 重启或 Worker 重连时，用 DB 里上次已知的目录兜底，避免无 capabilities 的 hello 清空缓存
      const previousRows = await this.dbContext.query<{
        id: string;
        agents_status: Record<string, Partial<CodeAgentStatusDto>> | null;
      }>(
        installId
          ? `SELECT id, agents_status FROM worker_nodes
              WHERE install_id = $1
                 OR (node_key = $2 AND install_id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM worker_device_bindings b WHERE b.node_id = worker_nodes.id))
              ORDER BY (install_id IS NOT NULL) DESC, last_seen_at DESC NULLS LAST
              LIMIT 1`
          : `SELECT id, agents_status FROM worker_nodes
              WHERE node_key = $1
                AND install_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM worker_device_bindings b WHERE b.node_id = worker_nodes.id)
              ORDER BY last_seen_at DESC NULLS LAST
              LIMIT 1`,
        installId ? [installId, nodeKey] : [nodeKey]
      );
      if (this.closed || socket.readyState !== 1 || this.pendingReplacementSocket !== socket) return;
      const previousAgents =
        (previousRows[0]?.id === this.nodeId ? this.lastAgentsStatus : null) ??
        (previousRows[0]?.agents_status
          ? buildDefaultAgentsStatus(previousRows[0].agents_status)
          : null);
      const agents = mergeCachedCapabilities(
        buildDefaultAgentsStatus(
          payload.agents as
            | Record<string, Partial<CodeAgentStatusDto>>
            | undefined
        ),
        previousAgents
      );

      // M1 S11：按 installId 识别安装；旧 Worker 无 installId 时兼容认领/复用同一 node_key 行。
      // M1 S2：与设备注册共用同一规范化 installId 事务锁，并排除设备保留号与已绑定节点。
      const registered = await this.dbContext.withTransaction(async (tx) => {
        if (installId) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [installId]);
          const [reserved] = await tx.query<{ id: string }>(
            `SELECT b.install_id::text AS id
               FROM worker_device_bindings b
              WHERE b.install_id::text = $1
                 OR EXISTS (
                   SELECT 1
                     FROM worker_device_bindings b2
                     JOIN worker_nodes n2 ON n2.id = b2.node_id
                    WHERE n2.install_id = $1
                 )
              LIMIT 1`,
            [installId]
          );
          if (reserved) {
            throw new WorkerDeviceHelloRejection(
              WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_INSTALL_RESERVED,
              '该安装标识已保留给桌面设备连接，命令行 Worker 不能占用'
            );
          }
        }
        type Registration = { id: string; install_id: string | null };
        const agentStatus = JSON.stringify(agents);
        const [target] = await tx.query<Registration>(
          `SELECT id,install_id FROM worker_nodes
            WHERE install_id=$2
               OR (node_key=$1 AND install_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM worker_device_bindings b WHERE b.node_id = worker_nodes.id))
            ORDER BY (install_id IS NOT NULL) DESC, last_seen_at DESC NULLS LAST LIMIT 1`,
          [nodeKey, installId]
        );
        if (target) {
          const [claimed] = await tx.query<Registration>(
            `UPDATE worker_nodes SET install_id=$2,hostname=$3,platform=$4,online=TRUE,
                agents_status=$5::jsonb || jsonb_build_object(
                  '${PROJECT_REVOCATIONS_KEY}', COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}','{}'::jsonb),
                  '${WORKTREE_CLEANUPS_KEY}', COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}','{}'::jsonb)),
                last_seen_at=NOW(),updated_at=NOW()
              WHERE id=$1 AND (install_id=$2 OR install_id IS NULL) RETURNING id,install_id`,
            [target.id, installId, hostname, platform, agentStatus]
          );
          if (claimed) return claimed;
        }

        // 旧行被另一安装认领时，按认证安装键独立建立或重用自己的节点。
        const inserted = await tx.query<Registration>(
          `INSERT INTO worker_nodes
             (node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
           VALUES ($1, $2, $3, $4, TRUE, $5::jsonb, NOW(), NOW())
           ON CONFLICT (install_id) WHERE install_id IS NOT NULL DO UPDATE
             SET hostname=EXCLUDED.hostname, platform=EXCLUDED.platform, online=TRUE,
                 agents_status=EXCLUDED.agents_status || jsonb_build_object(
                   '${PROJECT_REVOCATIONS_KEY}', COALESCE(worker_nodes.agents_status->'${PROJECT_REVOCATIONS_KEY}','{}'::jsonb),
                   '${WORKTREE_CLEANUPS_KEY}', COALESCE(worker_nodes.agents_status->'${WORKTREE_CLEANUPS_KEY}','{}'::jsonb)),
                 last_seen_at=NOW(), updated_at=NOW()
           RETURNING id, install_id`,
          [nodeKey, installId, hostname, platform, agentStatus]
        );
        return inserted[0];
      });
      // 写库后复核 socket 仍为当前候选连接且未被更新握手取代，防止握手瞬间断连误报在线
      if (this.closed || socket.readyState !== 1 || this.pendingReplacementSocket !== socket) {
        return;
      }
      if (registered.install_id !== installId) throw new Error('Worker 安装登记归属已变更');

      // 校验与登记全部通过后才切换到新连接，并关闭旧的 CLI 连接。
      this.pendingReplacementSocket = null;
      committed = true;
      this.online = false;
      this.clearReconnectTimer();
      this.connectionState = 'offline';
      this.rejectPendingRpcs('worker_replaced');
      this.receiptStoreId = null;
      if (this.socket && this.socket !== socket && this.socket.readyState === 1) {
        const prev = this.socket;
        this.socket = socket;
        prev.close(4009, 'Replaced by new worker connection');
      } else {
        this.socket = socket;
      }

      const nodeId = registered.id;
      this.agentActivities.clear();
      this.nodeId = nodeId;
      this.workerInstallId = installId;
      // hello 中的授权目录代表该安装当前持有的工作区身份；随后 sync_dirs 响应会继续更新。
      this.activeAuthorizedDirs = Array.isArray(payload.authorizedDirs)
        ? payload.authorizedDirs.filter((dir): dir is string => typeof dir === 'string' && Boolean(dir.trim())).slice(0, 1000)
        : [];
      this.authorizationGeneration += 1;
      if (payload.contextProtocol === 1 && installId) this.contextInstalls.set(socket, installId);
      this.receiptStoreId = payload.dispatchProtocol === 1 && typeof payload.receiptStoreId === 'string' &&
        UUID_PATTERN.test(payload.receiptStoreId) ? payload.receiptStoreId.toLowerCase() : null;
      if (payload.authorizationSync === 1 || payload.authorizationSync === 2 || payload.authorizationSync === 3) this.authorizationSyncSockets.add(socket);
      if (payload.authorizationSync === 3) this.preciseAuthorizationSockets.add(socket);
      this.authorizationPendingSockets.add(socket);
      this.nodeKey = nodeKey;
      this.lastHeartbeatAt = Date.now();
      this.lastAgentsStatus = agents;
      this.connectionState = 'online';
      this.online = true;

      // hello 登记完成前的帧按到达顺序处理。后续恢复前先吸收原轮证据。
      const replay = this.registeringSockets.get(socket);
      if (replay) {
        // 持续释放已处理的条目，缓冲上限只计算尚未落账的帧。
        while (replay.length) await replay.shift()!();
        if (this.socket !== socket || socket.readyState !== 1) return;
      }
      await this.reconcileLegacyDispatches(socket, nodeId);

      // R1：Worker 报告旧进程停止失败的会话 → 阻断恢复，直到进程确认退出
      const blockedSessions = Array.isArray(payload.blockedSessions)
        ? payload.blockedSessions
            .filter((item): item is string => typeof item === 'string' && UUID_PATTERN.test(item))
            .slice(0, 50)
        : [];
      if (
        blockedSessions.length > 0 &&
        this.nodeId &&
        this.socket === socket &&
        socket.readyState === 1
      ) {
        for (const sessionId of new Set(blockedSessions)) {
          await withCodeSessionDispatch(this.dbContext, sessionId, () => this.dbContext.withTransaction(async (tx) => {
            const slot = await this.lockDispatchSession(tx, sessionId, socket);
            if (!slot || slot.recovery_status === 'reset_required') return;
            await tx.query(`UPDATE code_sessions
                SET recovery_status = 'recovery_blocked',
                    recovery_error = '上次遗留的外部助手进程尚未确认退出',
                    recovery_checked_at = NOW(), updated_at = NOW()
              WHERE id = $1`, [sessionId]);
          }));
        }
      }
      if (this.socket !== socket || socket.readyState !== 1) return;

      // 结束入站重放，授权检查仍阻挡派发。旧中止证据可在对账期间继续入库。
      if (replay) while (replay.length) await replay.shift()!();
      this.registeringSockets.delete(socket);
      if (this.socket !== socket || socket.readyState !== 1) return;

      // 仅向主人三端推送主机上线状态，绝不推送给普通家人
      this.clientHub.broadcastToRole('owner', 'worker.status', {
        online: true,
        state: 'online',
        graceRemainingMs: 0,
        nodeKey,
        hostname,
        platform,
        agents,
        lastSeenAt: new Date().toISOString(),
      });
      await this.reconcileWorkerConnection(socket);
    } finally {
      if (!committed) {
        if (this.pendingReplacementSocket === socket) this.pendingReplacementSocket = null;
        if (this.reconcilingSocket === socket) this.reconcilingSocket = null;
        if (this.activeReconcileSocket === socket) this.activeReconcileSocket = null;
      }
    }
  }

  /** 新协议将 Git 准备和目录授权分为两步。 */
  public supportsWorktreePreparation(identity: object): boolean {
    return this.preciseAuthorizationSockets.has(identity as WebSocket) ||
      this.resolveSocketContext(identity as WebSocket)?.channel === 'desktop';
  }

  /** 取仍与当前活连接一致的设备元数据；旧连接/被替换连接返回 null。 */
  private deviceMetaForConnection(connection: WorkerNodeConnection): DeviceSocketMeta | null {
    if (connection.channel !== 'desktop') return null;
    const socket = connection.identity as WebSocket;
    const meta = this.deviceSocketMeta.get(socket);
    if (!meta || !meta.ready || meta.installId !== connection.installId ||
        meta.nodeId !== connection.nodeId || meta.connectionId !== connection.connectionId) {
      return null;
    }
    const live = this.deviceConnections.getLiveConnection(meta.installId);
    if (!live || live.connectionId !== meta.connectionId || live.nodeId !== meta.nodeId) return null;
    return meta;
  }

  /** 同一连接代内更新设备授权目录并推进授权代；连接已换线时拒绝写入。 */
  private applyDeviceAuthorizedDirs(
    connection: WorkerNodeConnection,
    dirs: string[],
    bumpGeneration = true
  ): boolean {
    const meta = this.deviceMetaForConnection(connection);
    if (!meta) return false;
    meta.authorizedDirs = [...dirs];
    if (bumpGeneration) {
      meta.authorizationGeneration += 1;
      // 授权代推进即作废此前发帧的聊天读取：迟到的读取回包不得按旧目录授权送入模型。
      this.rejectInvalidChatReadRpcs();
    }
    return true;
  }

  /** 新增项目只授予目标目录，安装正在重连时也可使用已登记的控制连接。 */
  public async grantProjectDirectory(nodeId: string, absPath: string): Promise<void> {
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    if (!connection || connection.nodeId !== nodeId) return;
    if (connection.channel === 'desktop') {
      // S7：设备节点记录待补偿增量授权并异步下发，不阻塞目录登记响应；回包按同连接代更新。
      let pending = this.pendingDeviceDirectoryGrants.get(nodeId);
      if (!pending) {
        pending = new Set();
        this.pendingDeviceDirectoryGrants.set(nodeId, pending);
      }
      pending.add(absPath);
      void this.flushDeviceProjectDirectoryGrants(nodeId).catch((error: unknown) => {
        this.logger.warn(
          { nodeId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          '设备目录授权同步失败，等待补偿'
        );
      });
      return;
    }
    try {
      const added = await this.callWorkerRpc<{ authorizedDirs?: string[] }>('projects.add_dir', { absPath }, PROJECT_CONTROL_TIMEOUT_MS);
      if (Array.isArray(added?.authorizedDirs) && this.captureCodeControlConnection()?.identity === connection.identity) {
        this.activeAuthorizedDirs = added.authorizedDirs
          .filter((dir): dir is string => typeof dir === 'string' && Boolean(dir.trim())).slice(0, 1000);
        this.authorizationGeneration += 1;
        this.rejectInvalidChatReadRpcs();
      }
    } catch (error) {
      // 授权已落库，换线后让对应安装同步权威目录。
      this.logger.warn({ nodeId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) }, '工作区目录同步待补偿');
      if (this.captureCodeControlConnection()?.identity === connection.identity) {
        (connection.identity as WebSocket).close(1012, 'Worker project authorization will be retried');
      }
    }
  }

  /** 逐条下发设备节点待确认的增量目录授权；失败保留待办，由重连或周期补偿重试。 */
  private async flushDeviceProjectDirectoryGrants(nodeId: string): Promise<void> {
    if (this.closed || this.flushingDeviceDirectoryGrants.has(nodeId)) return;
    this.flushingDeviceDirectoryGrants.add(nodeId);
    try {
      for (;;) {
        const pending = this.pendingDeviceDirectoryGrants.get(nodeId);
        if (!pending || pending.size === 0) return;
        const connection = this.captureCodeControlConnectionForNode(nodeId);
        if (!connection || connection.channel !== 'desktop') return;
        const [absPath] = pending;
        try {
          const added = await this.callWorkerRpcForNode<{ authorizedDirs?: string[] }>(
            nodeId,
            'projects.add_dir',
            { absPath },
            PROJECT_CONTROL_TIMEOUT_MS,
            connection.identity
          );
          const current = this.captureCodeControlConnectionForNode(nodeId);
          if (!current || current.identity !== connection.identity) return;
          const dirs = normalizeAuthorizedDirs(added?.authorizedDirs) ??
            normalizeAuthorizedDirs([...current.authorizedDirs, absPath]) ?? [];
          if (!this.applyDeviceAuthorizedDirs(current, dirs)) return;
          this.pendingDeviceDirectoryGrants.get(nodeId)?.delete(absPath);
        } catch (error) {
          this.logger.warn(
            { nodeId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
            '设备增量目录授权未确认，保留待补偿'
          );
          return;
        }
      }
    } finally {
      this.flushingDeviceDirectoryGrants.delete(nodeId);
    }
  }

  /**
   * R8-ENG-6：隔离清理与全量授权快照（projects.sync_dirs / projects.revoke）共享安装级授权版本。
   * 仅在当前控制连接匹配时推进代际并返回新版本；旧版本快照/撤权回包不得再作为现行证明。
   */
  public beginAuthorizationDirectoryChange(nodeId: string): number | undefined {
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    if (!connection || connection.nodeId !== nodeId) return undefined;
    if (connection.channel === 'desktop') {
      const meta = this.deviceMetaForConnection(connection);
      if (!meta) return undefined;
      meta.authorizationGeneration += 1;
      this.rejectInvalidChatReadRpcs();
      return meta.authorizationGeneration;
    }
    this.authorizationGeneration += 1;
    this.rejectInvalidChatReadRpcs();
    return this.authorizationGeneration;
  }

  /** 清理 RPC 回包后按同一连接更新权威目录并推进代际；过期连接回包不得覆写。 */
  public completeAuthorizationDirectoryChange(
    nodeId: string,
    expected: { identity: object; installId?: string | null } | null,
    authorizedDirs?: unknown,
  ): void {
    const current = this.captureCodeControlConnectionForNode(nodeId);
    if (!expected || !current || current.nodeId !== nodeId || current.identity !== expected.identity ||
        (current.installId ?? null) !== (expected.installId ?? null)) return;
    if (current.channel === 'desktop') {
      const dirs = normalizeAuthorizedDirs(authorizedDirs) ?? [...current.authorizedDirs];
      this.applyDeviceAuthorizedDirs(current, dirs);
      return;
    }
    if (Array.isArray(authorizedDirs)) {
      this.activeAuthorizedDirs = authorizedDirs
        .filter((dir): dir is string => typeof dir === 'string' && Boolean(dir.trim())).slice(0, 1000);
    }
    this.authorizationGeneration += 1;
    this.rejectInvalidChatReadRpcs();
  }

  /** R8-ENG-4：重连或周期补偿时重放持久化的隔离目录清理意图。 */
  public async replayWorktreeCleanups(nodeId = this.nodeId): Promise<void> {
    if (!nodeId) return;
    await replayWorktreeCleanupIntents({ db: this.dbContext, workerHub: this, nodeId });
  }

  private sendRevokedSessionStops(socket: WebSocket, revocations: CodeProjectRevocation[]): void {
    for (const { stops } of revocations) {
      for (const stop of stops) {
        if (this.socket !== socket || !this.isOnline()) return;
        if (stop.needsAck) this.sendToWorker('code.abort_session', {
          sessionId: stop.sessionId, stopEpoch: stop.stopEpoch, ...(stop.runId ? { runId: stop.runId } : {}),
        });
      }
    }
  }

  /** 调用方持有安装授权入口。确认丢失时保留安装待办，由该安装上线补发。 */
  public async reconcileProjectRevocation(nodeId: string, projectId: string): Promise<boolean> {
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    const [revocation] = await readProjectRevocationBatch(this.dbContext, nodeId, projectId);
    if (!revocation) return true;
    if (!connection || connection.nodeId !== nodeId ||
        this.captureCodeControlConnectionForNode(nodeId)?.identity !== connection.identity) return false;
    const socket = connection.identity as WebSocket;
    const installId = connection.installId ?? null;
    if (!this.isPreciseAuthorizationConnection(connection)) {
      if (revocation.directoriesApplied) {
        await this.reconcileLegacyProjectRevocations(nodeId, socket, [revocation]);
        return !await findProjectRevocationNode(this.dbContext, projectId);
      }
      // 旧 Worker 只认识整份白名单，换线后在派发门内同步，并继续等准确的停止证据。
      this.sendRevokedSessionStops(socket, [revocation]);
      socket.close(1012, 'Worker project authorization changed');
      return false;
    }
    const directories = await this.codeAuthorizedDirectories(nodeId);
    if (!this.isCurrentAuthorizationSocket(socket, nodeId, installId)) return false;
    // 阶段一：只在当前 socket、同安装且授权代际匹配时接受目录收紧证明并落盘；绝不在收到证明前标真。
    const outcome = await this.applyProjectRevocation(nodeId, socket, revocation, directories);
    if (outcome.completed) return true;
    if (!outcome.directoriesApplied) {
      // 未取得目录收紧证明前不得开放派发；CLI 交给授权快照对账，设备保留待办限速重放同代撤权。
      if (connection.channel === 'desktop') {
        this.scheduleProjectRevocationReplay();
      } else if (this.captureCodeControlConnection()?.identity === socket) {
        this.scheduleAuthorizationReconcile(socket);
      }
      return false;
    }
    // 阶段二：目录已收紧，有限窗口内等未确认停止的精确 stopEpoch ACK；超时仍保留待办并限速重放，不挡其他项目。
    if (await this.waitForRevocationStops(nodeId, projectId, socket, PROJECT_CONTROL_TIMEOUT_MS)) return true;
    this.scheduleProjectRevocationReplay();
    return false;
  }

  private scheduleAuthorizationReconcile(socket: WebSocket): void {
    this.authorizationPendingSockets.add(socket);
    this.authorizationGeneration += 1;
    this.rejectInvalidChatReadRpcs();
    this.reconcilingSocket = socket;
    setImmediate(() => this.retryWorkerReconcile());
  }

  /** 未结清撤权停止的限速重放；不阻塞其他项目派发，也不删除任何未确认目标。 */
  private scheduleProjectRevocationReplay(): void {
    if (this.closed || this.revocationRetryTimer) return;
    this.revocationRetryTimer = setTimeout(() => {
      this.revocationRetryTimer = null;
      if (this.closed) return;
      void this.retryProjectRevocations().catch((error: unknown) => {
        this.logger.warn(
          { errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          '撤权停止限速重放失败'
        );
      });
    }, PROJECT_REVOCATION_RETRY_MS);
    this.revocationRetryTimer.unref?.();
  }

  /** 在线周期补偿持久化确认失败，仍按当前安装串行处理；S7 同时覆盖各已登记设备节点。 */
  public async retryProjectRevocations(): Promise<void> {
    const connections: WorkerNodeConnection[] = [];
    const seen = new Set<string>();
    for (const nodeId of this.getOnlineNodeIds()) {
      const connection = this.captureCodeControlConnectionForNode(nodeId);
      if (!connection || seen.has(nodeId)) continue;
      seen.add(nodeId);
      connections.push(connection);
    }
    if (!connections.length) return;
    for (const connection of connections) {
      const nodeId = connection.nodeId;
      // R8-ENG-4：周期补偿同时重放持久化的隔离目录清理意图；失败不影响撤权重放。
      await this.replayWorktreeCleanups(nodeId).catch((error: unknown) => {
        this.logger.warn(
          { errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
          '隔离目录清理意图重放失败'
        );
      });
      if (connection.channel === 'desktop') {
        await this.flushDeviceProjectDirectoryGrants(nodeId).catch((error: unknown) => {
          this.logger.warn(
            { nodeId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
            '设备目录授权补偿失败'
          );
        });
      }
      if (!(await readProjectRevocationBatch(this.dbContext, nodeId)).length) continue;
      await withCodeNodeAuthorization(this.dbContext, nodeId, async () => {
        if (this.captureCodeControlConnectionForNode(nodeId)?.identity !== connection.identity) return;
        const socket = connection.identity as WebSocket;
        const installId = connection.installId ?? null;
        const pending = await readProjectRevocationBatch(this.dbContext, nodeId);
        if (!pending.length || this.captureCodeControlConnectionForNode(nodeId)?.identity !== socket) return;
        // 旧协议兜底：目录未同步时需要完整授权对账；已同步则补发停止并落盘目录证明。
        if (!this.isPreciseAuthorizationConnection(connection)) {
          if (pending.some(({ directoriesApplied }) => !directoriesApplied)) this.scheduleAuthorizationReconcile(socket);
          else await this.reconcileLegacyProjectRevocations(nodeId, socket, pending);
          return;
        }
        const dirs = await this.codeAuthorizedDirectories(nodeId);
        if (!this.isCurrentAuthorizationSocket(socket, nodeId, installId)) return;
        await this.replayProjectRevocations(nodeId, socket, dirs, PROJECT_REPLAY_TIMEOUT_MS);
        if (!this.isCurrentAuthorizationSocket(socket, nodeId, installId)) return;
        const remaining = await readProjectRevocationBatch(this.dbContext, nodeId);
        if (!remaining.length) return;
        if (remaining.some(({ directoriesApplied }) => !directoriesApplied)) {
          // 仍未取得目录收紧证明：CLI 进入授权快照对账；设备保留待办继续限速重放同代撤权。
          if (connection.channel === 'desktop') this.scheduleProjectRevocationReplay();
          else this.scheduleAuthorizationReconcile(socket);
          return;
        }
        // 游标已推进：固定间隔轮转剩余待办，覆盖全部未确认停止。
        this.scheduleProjectRevocationReplay();
      });
    }
  }

  /** 协议精确（authorizationSync=3 CLI 或设备连接）授权连接。 */
  private isPreciseAuthorizationConnection(connection: WorkerNodeConnection): boolean {
    return connection.channel === 'desktop' || this.preciseAuthorizationSockets.has(connection.identity as WebSocket);
  }

  /** 当前连接仍是同一 socket，节点归属与安装身份一致。 */
  private isCurrentAuthorizationSocket(socket: WebSocket, nodeId: string, installId: string | null): boolean {
    if (this.closed) return false;
    const current = this.captureCodeControlConnectionForNode(nodeId);
    return Boolean(current && current.identity === socket && current.nodeId === nodeId &&
      (current.installId ?? null) === installId);
  }

  /** 授权证明还必须属于同一授权代际，避免并发授权变更前的旧快照被当作现行证明。 */
  private sameAuthorizationConnection(
    socket: WebSocket, nodeId: string, expected: { installId: string | null; generation: number },
  ): boolean {
    if (!this.isCurrentAuthorizationSocket(socket, nodeId, expected.installId)) return false;
    const current = this.captureCodeControlConnectionForNode(nodeId);
    return Boolean(current && current.authorizationGeneration === expected.generation);
  }

  /**
   * 撤权两阶段执行的一步：调用 Worker 收紧目录并收集已完成停止。
   * 仅在当前 socket、同安装且授权代际匹配时接受目录收紧证明；RPC 超时/未确认/无证明时推进探测游标，
   * 保留全部未确认停止目标，返回结果不抛错，由调用方决定是否继续对账。
   */
  private async applyProjectRevocation(
    nodeId: string, socket: WebSocket, revocation: CodeProjectRevocation, authorizedDirs: string[], timeout = PROJECT_CONTROL_TIMEOUT_MS,
  ): Promise<{ directoriesApplied: boolean; completed: boolean }> {
    const { projectId, stops } = revocation;
    const probeAfter = stops.at(-1)?.sessionId;
    const connection = this.captureCodeControlConnectionForNode(nodeId);
    if (!connection || connection.identity !== socket || connection.nodeId !== nodeId) {
      return { directoriesApplied: false, completed: false };
    }
    const expected = {
      installId: connection.installId ?? null,
      generation: connection.authorizationGeneration,
    };
    type RevocationResponse = { projectId?: string; authorizationApplied?: boolean; directoriesApplied?: boolean;
      stoppedSessionIds?: string[]; authorizedDirs?: string[]; stale?: boolean };
    let synced: RevocationResponse | undefined;
    try {
      synced = await this.callWorkerRpcForNode<RevocationResponse>(
        nodeId,
        'projects.revoke',
        { projectId, authorizedDirs, stops, authorizationVersion: expected.generation },
        timeout,
        socket
      );
    } catch (error) {
      this.logger.warn(
        { nodeId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
        '撤权目录收紧 RPC 失败，保留待办并推进探测游标'
      );
      // R8-ENG-5：超时也必须推进持久探测游标以覆盖后续目标；绝不删除或确认任何停止目标。
      if (this.isCurrentAuthorizationSocket(socket, nodeId, expected.installId) && probeAfter) {
        await recordProjectRevocationProbe(this.dbContext, nodeId, projectId, probeAfter);
      }
      return { directoriesApplied: false, completed: false };
    }
    // 旧连接/过期授权代际的迟到回包不得作为目录收紧证明或更新在线授权目录。
    if (!this.sameAuthorizationConnection(socket, nodeId, expected)) {
      if (this.isCurrentAuthorizationSocket(socket, nodeId, expected.installId) && probeAfter) {
        await recordProjectRevocationProbe(this.dbContext, nodeId, projectId, probeAfter);
      }
      return { directoriesApplied: false, completed: false };
    }
    const confirmed = synced?.stoppedSessionIds;
    // Worker 判定授权版本过期：旧目录清单不得作为目录收紧证明，保留待办等新代际对账。
    if (synced?.stale === true) {
      if (this.isCurrentAuthorizationSocket(socket, nodeId, expected.installId) && probeAfter) {
        await recordProjectRevocationProbe(this.dbContext, nodeId, projectId, probeAfter);
      }
      return { directoriesApplied: false, completed: false };
    }
    const proofValid = synced?.projectId === projectId && synced?.authorizationApplied === true &&
      Array.isArray(confirmed) && new Set(confirmed).size === confirmed.length &&
      confirmed.every((id) => stops.some(({ sessionId }) => sessionId === id));
    if (!proofValid) {
      // 未收到有效目录收紧证明：不把 directoriesApplied 标真，游标照常推进覆盖后续批次。
      if (probeAfter) await recordProjectRevocationProbe(this.dbContext, nodeId, projectId, probeAfter);
      return { directoriesApplied: false, completed: false };
    }
    if (Array.isArray(synced?.authorizedDirs)) {
      const dirs = normalizeAuthorizedDirs(synced.authorizedDirs) ?? [];
      if (connection.channel === 'desktop') {
        if (!this.applyDeviceAuthorizedDirs(connection, dirs)) {
          return { directoriesApplied: false, completed: false };
        }
      } else {
        this.activeAuthorizedDirs = dirs;
        this.authorizationGeneration += 1;
        this.rejectInvalidChatReadRpcs();
      }
    }
    await advanceProjectRevocation(this.dbContext, nodeId, projectId, confirmed.map((sessionId) => ({
      sessionId, stopEpoch: stops.find((stop) => stop.sessionId === sessionId)!.stopEpoch,
    })), true, probeAfter);
    return { directoriesApplied: true, completed: !await findProjectRevocationNode(this.dbContext, projectId) };
  }

  /**
   * R8-ENG-5：按持久游标逐批轮转待撤权项目（每批 ≤4 项目 × ≤16 停止目标）。
   * 单批超时/未全确认时游标已推进并限速下一轮，保证后续目标被覆盖；目录证明未齐时最多转两轮避免紧循环。
   */
  private async replayProjectRevocations(
    nodeId: string, socket: WebSocket, authorizedDirs: string[], timeout: number,
  ): Promise<void> {
    const current = () => {
      const connection = this.captureCodeControlConnectionForNode(nodeId);
      return Boolean(connection && connection.identity === socket && connection.nodeId === nodeId);
    };
    for (let round = 0; round < PROJECT_REVOCATION_MAX_ROUNDS; round += 1) {
      if (!current()) return;
      const batch = await readProjectRevocationBatch(this.dbContext, nodeId);
      if (!batch.length) return;
      for (const revocation of batch) {
        if (!current()) return;
        await this.applyProjectRevocation(nodeId, socket, revocation, authorizedDirs, timeout);
      }
      if (!current()) return;
      const remaining = await readProjectRevocationBatch(this.dbContext, nodeId);
      if (!remaining.length) return;
      // 只在仍有目录收紧证明缺失时继续本轮轮转；仅剩停止确认的交给限速重放重放下一批目标。
      if (!remaining.some(({ directoriesApplied }) => !directoriesApplied)) return;
    }
  }

  /** 快照同步成功即证明当前连接已按权威目录收紧：为尚未标真的撤权落盘证明，保留全部未确认停止。 */
  private async markRevocationDirectoriesApplied(
    nodeId: string, socket: WebSocket, installId: string | null, pending: CodeProjectRevocation[],
  ): Promise<boolean> {
    for (const revocation of pending) {
      if (revocation.directoriesApplied) continue;
      if (!this.isCurrentAuthorizationSocket(socket, nodeId, installId)) return false;
      await advanceProjectRevocation(this.dbContext, nodeId, revocation.projectId, [], true);
    }
    return this.isCurrentAuthorizationSocket(socket, nodeId, installId);
  }

  /** 目录收紧已证明后，在有限窗口内等待未确认停止的精确 ACK；连接变化立即停止等待。 */
  private async waitForRevocationStops(
    nodeId: string, projectId: string, socket: WebSocket, timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!await findProjectRevocationNode(this.dbContext, projectId)) return true;
      if (this.closed || this.captureCodeControlConnectionForNode(nodeId)?.identity !== socket || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private async reconcileLegacyProjectRevocations(nodeId: string, socket: WebSocket, pending: CodeProjectRevocation[]): Promise<void> {
    for (const revocation of pending) {
      if (this.captureCodeControlConnectionForNode(nodeId)?.identity !== socket) return;
      this.sendRevokedSessionStops(socket, [revocation]);
      await advanceProjectRevocation(this.dbContext, nodeId, revocation.projectId, [], true, revocation.stops.at(-1)?.sessionId);
    }
  }

  private async codeAuthorizedDirectories(nodeId: string): Promise<string[]> {
    const dirs = await this.dbContext.query<{ abs_path: string }>(
      `SELECT abs_path FROM authorized_projects WHERE worker_node_id = $1
       UNION
       SELECT s.worktree_path FROM code_sessions s JOIN authorized_projects p ON p.id=s.project_id
        WHERE p.worker_node_id=$1 AND s.worktree_path IS NOT NULL AND s.worktree_status NOT IN ('removed', 'failed')`, [nodeId]
    );
    return dirs.map(({ abs_path }) => abs_path);
  }

  /**
   * 重连时在安装授权入口内替换受 Hub 管理的目录和权限。在线变更走精确目标。
   * 返回 ok 才开放派发；retry 表示同一连接授权代际已变化需重取；stale 表示连接已过期；
   * 快照 RPC 抛错或校验失败直接抛出，由调用方按 R8-ENG-3 关闭当前 socket。
   */
  private async syncCodeAuthorization(nodeId: string, socket: WebSocket): Promise<'ok' | 'retry' | 'stale'> {
    const connection = this.captureCodeControlConnection();
    if (!connection || connection.identity !== socket || connection.nodeId !== nodeId) return 'stale';
    const installId = connection.installId ?? null;
    const current = () => this.isCurrentAuthorizationSocket(socket, nodeId, installId);
    if (!current()) return 'stale';
    await retryCodeDispatchStops(this.dbContext, this);
    const dirs = await this.codeAuthorizedDirectories(nodeId);
    const precise = this.preciseAuthorizationSockets.has(socket);
    if (precise) {
      // 阶段一：重放撤权目录收紧（Worker 收到后先确认目录收紧，再独立推进会话停止）。
      await this.replayProjectRevocations(nodeId, socket, dirs, PROJECT_REPLAY_TIMEOUT_MS);
      if (!current()) return 'stale';
    }
    const permissions = await resolveEffectivePermissions(this.dbContext, { nodeId });
    if (!current()) return 'stale';
    // 旧 Worker 按原有设置帧顺序收紧。现行 Worker 还确认整个权限快照。
    const modern = this.authorizationSyncSockets.has(socket);
    if (!modern) {
      for (const [sessionId, permissionMode] of permissions) {
        this.sendToWorker('code.session_settings', { sessionId, permissionMode });
      }
    }
    const snapshot = {
      authorizedDirs: dirs,
      sessionPermissions: Object.fromEntries(permissions),
      registrationComplete: true,
    };
    type AuthorizationResponse = { authorizedDirs?: string[]; authorizationApplied?: boolean; stale?: boolean };
    const pendingRevocations = await readProjectRevocationBatch(this.dbContext, nodeId);
    const expected = { installId, generation: this.authorizationGeneration };
    if (!this.sameAuthorizationConnection(socket, nodeId, expected)) return current() ? 'retry' : 'stale';
    // R8-ENG-6：全量快照携带安装级授权版本，Worker 拒绝低于已应用版本的迟到旧快照。
    const snapshotParams = { ...snapshot, authorizationVersion: expected.generation };
    const synced = pendingRevocations.length
      ? await this.callWorkerRpc<AuthorizationResponse>('projects.sync_dirs', snapshotParams, PROJECT_CONTROL_TIMEOUT_MS)
      : await this.callWorkerRpc<AuthorizationResponse>('projects.sync_dirs', snapshotParams);
    // R8-ENG-3：只把当前 socket、同安装、同授权代际的响应当作证明；旧连接/过期代际的迟到结果直接作废。
    if (!this.sameAuthorizationConnection(socket, nodeId, expected)) {
      return current() ? 'retry' : 'stale';
    }
    // Worker 判定旧版本快照已过期：按当前代际重取，不误判为同步失败关闭连接。
    if (synced?.stale === true) return current() ? 'retry' : 'stale';
    const snapshotValid = modern
      ? synced?.authorizationApplied === true && Array.isArray(synced?.authorizedDirs)
      : !precise || pendingRevocations.length === 0 || Array.isArray(synced?.authorizedDirs);
    if (!snapshotValid) {
      // 校验失败必须关闭当前 socket（调用方处理），确保 /read 等 RPC 不能继续使用旧目录名单。
      throw new Error(modern ? 'Worker 未确认权限同步' : '旧 Worker 未确认授权目录');
    }
    if (Array.isArray(synced?.authorizedDirs)) {
      this.activeAuthorizedDirs = synced.authorizedDirs
        .filter((dir): dir is string => typeof dir === 'string' && Boolean(dir.trim())).slice(0, 1000);
      this.authorizationGeneration += 1;
      this.rejectInvalidChatReadRpcs();
    }
    if (!precise) {
      await this.reconcileLegacyProjectRevocations(nodeId, socket, pendingRevocations);
      return current() ? 'ok' : 'stale';
    }
    if (pendingRevocations.length) {
      // 快照已在当前连接上证明目录收紧：为尚未标真的撤权落盘 directoriesApplied，未确认停止保持原样。
      const marked = await this.markRevocationDirectoriesApplied(nodeId, socket, installId, pendingRevocations);
      if (!marked) return current() ? 'retry' : 'stale';
    }
    const remaining = await readProjectRevocationBatch(this.dbContext, nodeId);
    if (remaining.some(({ directoriesApplied }) => !directoriesApplied)) {
      // 仍有撤权未获得本连接上的目录收紧证明：不得开放派发，立即按同一连接重试。
      return current() ? 'retry' : 'stale';
    }
    if (remaining.length) this.scheduleProjectRevocationReplay();
    return current() ? 'ok' : 'stale';
  }

  /** 升级后只承接可核对的历史活跃快照，无主会话以中断收口。 */
  private async reconcileLegacyDispatches(socket: WebSocket, nodeId: string): Promise<void> {
    const historical = await this.dbContext.query<{ id: string }>(
      `SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
        WHERE p.worker_node_id = $1 AND s.archived_at IS NULL AND s.active_dispatch_client_msg_id IS NULL
          AND s.status IN ('running', 'waiting_approval', 'waiting_question')`, [nodeId]
    );
    for (const { id } of historical) {
      const attention = await withCodeSessionDispatch(this.dbContext, id, () => this.dbContext.withTransaction(async (tx) => {
        const slot = await this.lockDispatchSession(tx, id, socket);
        if (!slot || slot.active_dispatch_client_msg_id) return;
        // 先按锁内真实来源/运行事实纠正仅由旧失效原单遗留的等待状态，再决定是否中断。
        await reconcileStaleWaitingStateTx(tx, slot);
        if (!ACTIVE_CODE_STATUSES.has(slot.status)) return;
        const run = slot.active_run_id ? await this.lockDispatchRun(tx, id, slot.active_run_id) : undefined;
        if (run && ACTIVE_CODE_STATUSES.has(run.status) && !stopping(slot) && !slot.legacy_dispatch_fenced_at &&
            !RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '') &&
            (slot.active_dispatch_seq == null ? run.dispatch_seq == null : String(slot.active_dispatch_seq) === String(run.dispatch_seq))) return;
        await closeActiveCodeDispatch(tx, id, 'interrupted');
        await tx.query(
          `UPDATE code_sessions SET status = 'interrupted_offline',
              legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
              dispatch_stop_epoch = CASE WHEN COALESCE(dispatch_stop_epoch, 0) = COALESCE(dispatch_stop_ack_epoch, 0)
                THEN COALESCE(dispatch_stop_epoch, 0) + 1 ELSE dispatch_stop_epoch END,
              dispatch_stop_run_id = COALESCE(dispatch_stop_run_id, $2),
              recovery_batch = recovery_batch + 1,
              recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
              updated_at = NOW() WHERE id = $1`, [id, slot.active_run_id]
        );
        await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, 'system', $2)`,
          [id, OFFLINE_INTERRUPT_NOTICE]);
        const batched = await withAttentionWriteBatch(tx, async () => {
          await invalidatePendingAttentionSources(tx, id, 'offline');
          await recordRunAttention(tx, id, 'disconnected', {
            dispatchSeq: slot.active_dispatch_seq, runId: slot.active_run_id,
          });
        });
        return batched.change;
      }));
      this.publishCodeAttention(attention);
    }
  }

  /** 恢复阶段保留 RPC 连通，只暂停自动队列派发。 */
  private async reconcileWorkerConnection(socket: WebSocket): Promise<void> {
    if (this.socket !== socket || socket.readyState !== 1) return;
    this.reconcilingSocket = socket;
    this.activeReconcileSocket = socket;
    try {
      if (this.authorizationPendingSockets.has(socket) && this.nodeId) {
        const nodeId = this.nodeId;
        let ready = false;
        try {
          ready = await withCodeNodeAuthorization(this.dbContext, nodeId, async () => {
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const synced = await this.syncCodeAuthorization(nodeId, socket);
              if (synced === 'retry') {
                // 同一连接上授权代际在快照期间变化：立即按新代际重取一次，仍失败则留给周期对账。
                if (this.socket !== socket || this.nodeId !== nodeId || !this.isOnline()) return false;
                continue;
              }
              if (synced !== 'ok') return false;
              // 仅当同步结果属于当前 socket/安装/授权代际时才开放派发。
              this.authorizationPendingSockets.delete(socket);
              this.authorizationGeneration += 1;
              this.rejectInvalidChatReadRpcs();
              return true;
            }
            return false;
          });
        } catch (err) {
          this.logger.warn(
            { errorDetail: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
            'Worker 授权快照同步失败，关闭当前连接'
          );
          // R8-ENG-3：快照同步抛错或校验失败时关闭失败对应的当前 socket；过期旧连接不得误关新连接。
          this.invalidateAuthorizationSocket(socket, 'Authorization snapshot sync failed');
          return;
        }
        if (!ready) return;
      }
      if (this.socket !== socket || !this.isOnline()) return;
      // R8-ENG-4：授权快照就绪后重放持久化的隔离目录清理意图，避免进程重启/撤权后遗留。
      if (this.nodeId) {
        await this.replayWorktreeCleanups(this.nodeId).catch((error: unknown) => {
          this.logger.warn(
            { errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
            '隔离目录清理意图重放失败'
          );
        });
      }
      if (this.socket !== socket || !this.isOnline()) return;
      await this.hooks.onWorkerOnline?.();
    } catch (err) {
      this.logger.warn(
        { errorDetail: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
        'Worker 上线对账失败'
      );
      return;
    } finally {
      if (this.activeReconcileSocket === socket) this.activeReconcileSocket = null;
    }
    if (this.socket !== socket) return;
    if (this.authorizationPendingSockets.has(socket)) {
      setImmediate(() => this.retryWorkerReconcile());
      return;
    }
    if (this.reconcilingSocket === socket) this.reconcilingSocket = null;
    if (this.socket === socket && this.isOnline()) {
      await this.hooks.onWorkerDispatchReady?.().catch((err) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Worker 上线补派队列失败'
        );
      });
    }
  }

  /**
   * R8-ENG-3：授权快照同步失败后让该连接立即离线并关闭，close 事件到达前单聊 /read 等 RPC 也不能再用旧目录名单；
   * 严格核对 socket 实例：只有仍为当前连接的失败 socket 才关闭，旧连接的迟到失败绝不误关新连接。
   */
  private invalidateAuthorizationSocket(socket: WebSocket, reason: string): void {
    if (this.closed || this.socket !== socket) return;
    this.handleWorkerDisconnect('authorization_sync_failed');
    if (socket.readyState === 0 || socket.readyState === 1) {
      try {
        socket.close(1011, reason);
      } catch {
        // 忽略关闭失败
      }
    }
  }

  private async handleWorkerHeartbeat(
    socket: WebSocket,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (this.closed || this.socket !== socket) return;
    this.lastHeartbeatAt = Date.now();
    this.connectionState = 'online';
    const agents = mergeCachedCapabilities(
      buildDefaultAgentsStatus(
        payload.agents as
          | Record<string, Partial<CodeAgentStatusDto>>
          | undefined
      ),
      this.lastAgentsStatus
    );
    this.lastAgentsStatus = agents;
    if (this.nodeId) {
      await this.dbContext.query(
        `UPDATE worker_nodes
         SET online = TRUE, agents_status = $1::jsonb || jsonb_build_object(
           '${PROJECT_REVOCATIONS_KEY}', COALESCE(agents_status->'${PROJECT_REVOCATIONS_KEY}','{}'::jsonb),
           '${WORKTREE_CLEANUPS_KEY}', COALESCE(agents_status->'${WORKTREE_CLEANUPS_KEY}','{}'::jsonb)),
           last_seen_at = NOW(), updated_at = NOW()
         WHERE id = $2`,
        [JSON.stringify(agents), this.nodeId]
      );
    }
    this.clientHub.broadcastToRole('owner', 'worker.status', {
      online: true,
      state: 'online',
      graceRemainingMs: 0,
      nodeKey: this.nodeKey,
      agents,
      lastSeenAt: new Date().toISOString(),
    });
  }

  /** B2-2：给设置页/Code 侧栏的初始快照；前端 WS 重连后拉取 */
  getAgentActivities(): CodeAgentActivityDto[] {
    return [...this.agentActivities.values()];
  }

  private handleAgentActivity(payload: Record<string, unknown>): void {
    if (this.closed || !this.online) return;
    const agentId = String(payload.agentId ?? '') as CodeAgentId;
    if (!CODE_AGENT_IDS.includes(agentId)) return;
    const rawState = String(payload.state ?? '');
    if (
      rawState !== 'running' &&
      rawState !== 'queued' &&
      rawState !== 'stale' &&
      rawState !== 'idle'
    ) {
      return;
    }
    const sessionId =
      typeof payload.sessionId === 'string' ? payload.sessionId : null;
    const now = new Date().toISOString();
    if (rawState === 'idle' || !sessionId) {
      this.agentActivities.delete(agentId);
      this.clientHub.broadcastToRole('owner', 'code.agent_activity', {
        agentId,
        sessionId,
        sessionTitle: null,
        state: 'idle',
        position: null,
        queueLength: 0,
        startedAt: null,
        lastHeartbeatAt: null,
        updatedAt: now,
      } satisfies CodeAgentActivityDto);
      return;
    }
    const activity: CodeAgentActivityDto = {
      agentId,
      sessionId,
      sessionTitle: null,
      state: rawState,
      position:
        typeof payload.position === 'number' ? payload.position : null,
      queueLength:
        typeof payload.queueLength === 'number' ? payload.queueLength : 0,
      startedAt:
        typeof payload.startedAt === 'string' ? payload.startedAt : null,
      lastHeartbeatAt:
        typeof payload.lastHeartbeatAt === 'string'
          ? payload.lastHeartbeatAt
          : now,
      updatedAt: now,
    };
    this.agentActivities.set(agentId, activity);
    this.clientHub.broadcastToRole('owner', 'code.agent_activity', activity);
    void this.fillAgentActivityTitle(activity);
  }

  /** 会话标题只用于主人侧展示；查询失败时保留 null，不阻塞活动事件 */
  private async fillAgentActivityTitle(
    activity: CodeAgentActivityDto
  ): Promise<void> {
    if (!activity.sessionId) return;
    try {
      const rows = await this.dbContext.query<{ title: string }>(
        `SELECT title FROM code_sessions WHERE id = $1`,
        [activity.sessionId]
      );
      const current = this.agentActivities.get(activity.agentId);
      if (!current || current.sessionId !== activity.sessionId) return;
      current.sessionTitle = rows[0]?.title ?? null;
      this.clientHub.broadcastToRole('owner', 'code.agent_activity', current);
    } catch {
      // 标题是可选展示信息，失败不影响锁状态
    }
  }

  /** 45 秒没有新的 agent.activity 时标记 stale；不自动杀任务，交给主人停止 */
  private sweepStaleAgentActivities(now = Date.now()): void {
    for (const activity of this.agentActivities.values()) {
      if (activity.state === 'stale') continue;
      const updated = new Date(activity.updatedAt).getTime();
      if (!Number.isFinite(updated)) continue;
      if (now - updated <= this.heartbeatTimeoutMs) continue;
      activity.state = 'stale';
      activity.updatedAt = new Date(now).toISOString();
      this.clientHub.broadcastToRole('owner', 'code.agent_activity', activity);
    }
  }

  /** 连接断开：先进入 reconnecting 宽限，保留在途任务；宽限到期才走 handleWorkerOffline */
  private handleWorkerDisconnect(reason: string): void {
    if (this.closed) return;
    if (this.connectionState === 'reconnecting') return;
    const wasOnline = this.online || this.connectionState === 'online';
    this.online = false;
    this.socket = null;
    this.activeAuthorizedDirs = [];
    this.authorizationGeneration += 1;
    this.connectionState = 'reconnecting';
    this.reconnectDeadlineAt = Date.now() + this.graceMs;
    this.rejectPendingRpcs(reason);
    this.clientHub.broadcastToRole('owner', 'worker.status', {
      online: false,
      state: 'reconnecting',
      nodeKey: this.nodeKey,
      graceRemainingMs: this.graceMs,
      reason,
      lastSeenAt: new Date().toISOString(),
    });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDeadlineAt = null;
      // 宽限计时器可能恰好晚于新安装/新连接握手到达，已有在线连接时不得再按离线兜底。
      if (this.maintenance && !this.maintenance.isAccepting()) return;
      if (!this.hasOpenSocket()) {
        const task = this.handleWorkerOffline(reason, { wasOnline });
        this.trackWork(task);
      }
    }, this.graceMs);
    this.reconnectTimer.unref?.();
  }

  /** 清理重连宽限定时器 */
  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** 断线瞬间拒绝未完成 RPC（CLI 断线只拒绝 CLI 待决；维护/停机使用 all），避免调用方一直等到超时 */
  private rejectPendingRpcs(reason: string, channel: 'cli' | 'all' = 'cli'): void {
    for (const [reqId, pending] of this.pendingRpcs) {
      if (channel === 'cli' && pending.channel === 'desktop') continue;
      clearTimeout(pending.timer);
      pending.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: `Worker disconnected (${reason})`,
          userMessage: pending.channel === 'desktop'
            ? '开发电脑连接中断，请稍后重试'
            : '目标电脑连接中断，正在尝试重连',
        })
      );
      this.pendingRpcs.delete(reqId);
    }
  }

  /** S7：只拒绝属于指定 socket 的待决 RPC（设备换线/断线/超时），不影响其他连线。 */
  private rejectPendingRpcsForSocket(socket: WebSocket, reason: string): void {
    for (const [reqId, pending] of this.pendingRpcs) {
      if (pending.socket !== socket) continue;
      clearTimeout(pending.timer);
      pending.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: `Worker disconnected (${reason})`,
          userMessage: pending.channel === 'desktop'
            ? '开发电脑连接中断，请稍后重试'
            : '目标电脑连接中断，正在尝试重连',
        })
      );
      this.pendingRpcs.delete(reqId);
    }
  }

  /** 宽限到期或停机兜底：标记离线、中断在途会话与挂起审批、仅推主人提醒 */
  private async handleWorkerOffline(
    reason: string,
    options?: { wasOnline?: boolean }
  ): Promise<void> {
    const wasOnline = options?.wasOnline ?? this.online;
    this.clearReconnectTimer();
    this.reconnectDeadlineAt = null;
    this.online = false;
    this.socket = null;
    this.activeAuthorizedDirs = [];
    this.authorizationGeneration += 1;
    this.connectionState = 'offline';
    this.rejectPendingRpcs(reason);
    for (const activity of this.agentActivities.values()) {
      this.clientHub.broadcastToRole('owner', 'code.agent_activity', {
        ...activity,
        state: 'idle',
        sessionId: null,
        sessionTitle: null,
        startedAt: null,
        lastHeartbeatAt: null,
        updatedAt: new Date().toISOString(),
      } satisfies CodeAgentActivityDto);
    }
    this.agentActivities.clear();

    if (this.closed) return;
    if (this.maintenance && !this.maintenance.isAccepting()) return;

    try {
      if (this.hasOpenSocket()) return;
      if (this.nodeId) {
        await this.dbContext.query(
          `UPDATE worker_nodes SET online = FALSE, updated_at = NOW() WHERE id = $1`,
          [this.nodeId]
        );
      }
      if (this.hasOpenSocket()) return;

      const offlineNodeId = this.nodeId;
      const interrupted = await this.dbContext.query<{ id: string }>(
        `SELECT s.id FROM code_sessions s JOIN authorized_projects p ON p.id = s.project_id
          WHERE p.worker_node_id = $1 AND s.archived_at IS NULL
            AND s.status IN ('running', 'waiting_approval', 'waiting_question', 'waiting_subagent')`, [offlineNodeId]
      );
      for (const row of interrupted) {
        const result = await withCodeSessionDispatch(this.dbContext, row.id, () => this.dbContext.withTransaction(async (tx) => {
          const slot = await lockCodeDispatchSlot(tx, row.id);
          if (this.socket || !slot || slot.worker_node_id !== offlineNodeId || slot.archived_at) return null;
          // 离线接管前先在锁内重验来源与运行事实；仅由旧失效原单支撑的等待不应被虚假中断或加停止版本。
          await reconcileStaleWaitingStateTx(tx, slot);
          if (!ACTIVE_CODE_STATUSES.has(slot.status) && slot.status !== 'waiting_subagent') return null;
          const stopEpoch = stopping(slot) ? codeStopEpoch(slot) : String(BigInt(codeStopEpoch(slot)) + 1n);
          const stopRunId = slot.dispatch_stop_run_id ?? slot.active_run_id;
          await closeActiveCodeDispatch(tx, row.id, 'interrupted');
          await tx.query(
            `UPDATE code_sessions SET status = 'interrupted_offline',
                dispatch_stop_epoch = $2, dispatch_stop_run_id = $3,
                legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
                recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
                recovery_error = CASE WHEN external_session_ref IS NOT NULL THEN NULL ELSE recovery_error END,
                recovery_batch = recovery_batch + 1, updated_at = NOW() WHERE id = $1`, [row.id, stopEpoch, stopRunId]
          );
          await tx.query(`INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, 'system', $2)`,
            [row.id, OFFLINE_INTERRUPT_NOTICE]);
          // 只关闭仍活动的待决原单；截止点前旧 pending 保持真实状态，不被离线通知伪装成已失效结果。
          const approvals = await tx.query<{ id: string }>(
            `UPDATE code_approvals a SET status = 'interrupted_offline', decided_at = NOW()
               FROM code_sessions s
              WHERE a.code_session_id = $1 AND s.id = a.code_session_id AND a.status = 'pending'
                AND (s.attention_archived_through_at IS NULL OR a.created_at > s.attention_archived_through_at)
              RETURNING a.id`, [row.id]
          );
          const questions = await tx.query<{ id: string }>(
            `UPDATE code_questions q SET status = 'closed', closed_reason = $2, answered_at = NOW()
               FROM code_sessions s
              WHERE q.code_session_id = $1 AND s.id = q.code_session_id AND q.status = 'pending'
                AND (s.attention_archived_through_at IS NULL OR q.created_at > s.attention_archived_through_at)
              RETURNING q.id`, [row.id, '目标电脑离线，提问失效']
          );
          const batched = await withAttentionWriteBatch(tx, async () => {
            await settlePendingAttention(tx, row.id,
              { approvalIds: approvals.map(({ id }) => id), questionIds: questions.map(({ id }) => id) }, 'source_invalid');
            await recordRunAttention(tx, row.id, 'disconnected', { dispatchSeq: slot.active_dispatch_seq, runId: slot.active_run_id });
          });
          return { approvals, questions, attention: batched.change };
        }));
        if (!result) continue;
        this.publishCodeAttention(result.attention);
        this.clearCodeSessionBuffers(row.id);
        for (const approval of result.approvals) this.clientHub.broadcastToRole('owner', 'code.approval.resolved', {
          approvalId: approval.id, codeSessionId: row.id, status: 'interrupted_offline',
        });
        for (const question of result.questions) this.clientHub.broadcastToRole('owner', 'code.question.closed', {
          questionId: question.id, codeSessionId: row.id, status: 'closed', closedReason: '目标电脑离线，提问失效',
        });
        this.clientHub.broadcastToRole('owner', 'code.stream', {
          sessionId: row.id,
          kind: 'error',
          status: 'interrupted_offline',
          content: OFFLINE_INTERRUPT_NOTICE,
        });
      }

      if (this.socket) return;
      await this.hooks.onWorkerOffline?.(offlineNodeId);
      if (wasOnline) {
        this.clientHub.broadcastToRole('owner', 'worker.status', {
          online: false,
          state: 'offline',
          graceRemainingMs: 0,
          nodeKey: this.nodeKey,
          reason,
          notice: OFFLINE_INTERRUPT_NOTICE,
          lastSeenAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      this.logger.error(
        { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
        '处理目标电脑离线兜底异常'
      );
    }
  }

  /** E-B06：事件确认回执；重复帧也只补发确认，不重复执行业务副作用 */
  private sendStreamAck(sessionId: string, eventId: string, seq: number, socket = this.socket): void {
    if (!socket || socket.readyState !== 1) return;
    if (socket !== this.socket && !this.resolveSocketContext(socket)) return;
    try {
      socket.send(
        JSON.stringify({
          type: 'code.stream_ack',
          payload: { sessionId, eventId, seq },
        })
      );
    } catch {
      // ACK 失败由 Worker 重连后重发，同一 eventId 幂等
    }
  }

  private async handleCodeStream(payload: Record<string, unknown>, socket = this.socket): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    if (this.closed || !UUID_PATTERN.test(sessionId)) return;
    const terminal = await withCodeSessionDispatch(this.dbContext, sessionId, () =>
      this.persistCodeStream(sessionId, payload, socket)
    );
    if (terminal) void this.processCodeTerminal(terminal);
  }

  private async lockDispatchSession(tx: DbTx, sessionId: string, socket: WebSocket | null): Promise<CodeDispatchSlot | undefined> {
    const ctx = this.resolveSocketContext(socket);
    if (!ctx || this.closed) return;
    // 桌面目标保持安装绑定行先于会话行锁；CLI 原通道保持既有仅会话行锁。
    if (ctx.channel === 'desktop') await lockDeviceBindingByNodeTx(tx, ctx.nodeId);
    const slot = await lockCodeDispatchSlot(tx, sessionId);
    return slot && slot.worker_node_id === ctx.nodeId && !slot.archived_at ? slot : undefined;
  }

  /**
   * S6：桌面连接的业务入站帧须对应本连接当前登录代/安装的原归属输入。
   * CLI 原通道不增查也保持既有资格；无归属或归属不一致的迟到成功一律不写状态。
   */
  private async desktopInputOwnedBySocketTx(
    tx: DbTx,
    ctx: WorkerSocketContext,
    sessionId: string,
    clientMsgId: string,
    input?: Awaited<ReturnType<typeof readCodeDispatchInput>>
  ): Promise<boolean> {
    if (ctx.channel !== 'desktop') return true;
    const current = input ?? await readCodeDispatchInput(tx, sessionId, clientMsgId);
    if (!current) return false;
    const state = readOwnershipRow(current as Record<string, unknown>);
    if (state.kind !== 'owned' || state.ownership.targetChannel !== 'desktop') return false;
    if (!ctx.ownerId || !ctx.installId || !ctx.sid || !ctx.revision || !ctx.loginGeneration) return false;
    const binding = await readDeviceBindingByNode(tx, ctx.nodeId);
    if (!binding) return false;
    const connection: CodeDispatchConnection = {
      identity: {},
      nodeId: ctx.nodeId,
      receiptStoreId: ctx.receiptStoreId,
      channel: 'desktop',
      installId: ctx.installId,
      contextProtocol: ctx.contextProtocol,
      connectionId: ctx.connectionId,
      ownerId: ctx.ownerId,
      sid: ctx.sid,
      revision: ctx.revision,
      loginGeneration: ctx.loginGeneration,
    };
    const checked = await validateOwnedDispatchTx(tx, {
      sessionId,
      ownership: state.ownership,
      binding,
      connection,
      requireConnection: true,
    });
    return checked.ok;
  }

  private matchesActiveFrame(
    slot: CodeDispatchSlot,
    frame: CodeDispatchFrame,
    isTerminal: boolean,
    receiptStore: string | null = this.receiptStoreId
  ): boolean {
    if (!frame.runId || slot.active_run_id !== frame.runId) return false;
    if (stopping(slot)) {
      if (!isTerminal || (slot.dispatch_stop_run_id && slot.dispatch_stop_run_id !== frame.runId)) return false;
    } else if (!ACTIVE_CODE_STATUSES.has(slot.status) || RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '')) {
      return false;
    }
    if (!slot.active_dispatch_client_msg_id) {
      // 已保存 runId 的历史身份走精确快照查找，不能让仅有会话指针的旧数据误承接。
      return false;
    }
    return (!frame.clientMsgId || frame.clientMsgId === slot.active_dispatch_client_msg_id) &&
      (frame.dispatchSeq ? frame.dispatchSeq === String(slot.active_dispatch_seq) && frame.clientMsgId === slot.active_dispatch_client_msg_id
        : !receiptStore);
  }

  private async lockDispatchQueue(tx: DbTx, sessionId: string, clientMsgId: string): Promise<CodeDispatchQueue | undefined> {
    const [queue] = await tx.query<CodeDispatchQueue & Record<string, unknown>>(
      `SELECT id, status, run_id, lease_token, lease_mode, lease_transport_state
         FROM code_send_queue WHERE code_session_id = $1 AND client_msg_id = $2 FOR UPDATE`,
      [sessionId, clientMsgId]
    );
    return queue;
  }

  private async lockDispatchRun(tx: DbTx, sessionId: string, runId: string): Promise<CodeDispatchSnapshot | undefined> {
    const [run] = await tx.query<CodeDispatchSnapshot & Record<string, unknown>>(
      `SELECT status, client_msg_id, dispatch_seq, terminal_seq
         FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2 FOR UPDATE`,
      [sessionId, runId]
    );
    return run;
  }

  private async authorizeFirstOrRetiredFrame(
    tx: DbTx, sessionId: string, slot: CodeDispatchSlot, frame: CodeDispatchFrame, isTerminal: boolean,
    receiptStore: string | null
  ): Promise<'active' | 'retired' | 'rejected'> {
    const { clientMsgId, runId, dispatchSeq } = frame;
    if (!runId) return 'rejected';
    const legacyStopTarget = isTerminal && stopping(slot) && slot.dispatch_stop_run_id === runId;
    if (!slot.active_dispatch_client_msg_id && slot.active_run_id === runId && !dispatchSeq &&
        (legacyStopTarget || (!slot.legacy_dispatch_fenced_at && !stopping(slot) && ACTIVE_CODE_STATUSES.has(slot.status) &&
          !RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '')))) {
      const historical = await this.lockDispatchRun(tx, sessionId, runId);
      if (historical && ACTIVE_CODE_STATUSES.has(historical.status) &&
          (!clientMsgId || !historical.client_msg_id || historical.client_msg_id === clientMsgId) &&
          (slot.active_dispatch_seq == null ? historical.dispatch_seq == null
            : String(historical.dispatch_seq) === String(slot.active_dispatch_seq))) return 'active';
    }
    if (!clientMsgId) return 'rejected';
    const queue = await this.lockDispatchQueue(tx, sessionId, clientMsgId);
    const input = await readCodeDispatchInput(tx, sessionId, clientMsgId);
    const snapshot = await this.lockDispatchRun(tx, sessionId, runId);
    if ((input?.dispatch_run_id && input.dispatch_run_id !== runId) ||
        (queue?.run_id && queue.run_id !== runId) ||
        (snapshot?.client_msg_id && snapshot.client_msg_id !== clientMsgId)) return 'rejected';

    if (input?.dispatch_transport_state && input.dispatch_seq != null) {
      const seq = String(input.dispatch_seq);
      const currentStore = receiptStore?.toLowerCase() ?? null;
      if ((input.dispatch_receipt_store_id && input.dispatch_receipt_store_id.toLowerCase() !== currentStore) ||
          (dispatchSeq ? dispatchSeq !== seq : Boolean(receiptStore)) ||
          (snapshot?.dispatch_seq != null && String(snapshot.dispatch_seq) !== seq) ||
          !['call_pending', 'invoked', 'acknowledged'].includes(input.dispatch_transport_state)) return 'rejected';
      const ownsSlot = slot.active_dispatch_client_msg_id === clientMsgId && String(slot.active_dispatch_seq) === seq &&
        !input.dispatch_close_reason;
      if (ownsSlot && slot.active_run_id && slot.active_run_id !== runId) return 'rejected';
      if (!ownsSlot || snapshot?.terminal_seq != null || (snapshot && !ACTIVE_CODE_STATUSES.has(snapshot.status))) return 'retired';
      if (stopping(slot)) {
        return isTerminal && (!slot.dispatch_stop_run_id || slot.dispatch_stop_run_id === runId) ? 'active' : 'rejected';
      }
      return ACTIVE_CODE_STATUSES.has(slot.status) && !RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '')
        ? 'active' : 'retired';
    }
    // 旧输入只用于核对原队列送达，不推断活动轮或世代。
    if (!dispatchSeq && queue && (input || snapshot?.client_msg_id === clientMsgId) &&
        (queue.lease_token || queue.run_id === runId || snapshot?.client_msg_id === clientMsgId)) return 'retired';
    return 'rejected';
  }

  /** 只补当前内存起始游标之前的同轮正文，后续增量已由提交后的缓冲覆盖。 */
  private async restoreTurnText(tx: DbTx, sessionId: string, runId: string, before: string): Promise<string> {
    let after = '0';
    let prefix = '';
    let bytes = 0;
    while (bytes < MAX_STREAM_BUFFER_BYTES) {
      const rows = await tx.query<{ seq: string; content: string }>(
        `SELECT e.seq::text, e.payload->>'content' AS content FROM code_session_events e
          WHERE e.code_session_id = $1 AND e.run_id = $2 AND e.seq > $3 AND e.seq < $4 AND e.kind = 'text'
            AND COALESCE(e.payload->>'contentKind', 'text') = 'text'
          ORDER BY e.seq LIMIT 128`,
        [sessionId, runId, after, before]
      );
      for (const row of rows) {
        const content = row.content ?? '';
        const remaining = MAX_STREAM_BUFFER_BYTES - bytes;
        let accepted = content;
        while (Buffer.byteLength(accepted, 'utf8') > remaining && accepted.length > 0) accepted = accepted.slice(0, Math.floor(accepted.length * 0.9));
        prefix += accepted;
        bytes += Buffer.byteLength(accepted, 'utf8');
        if (accepted.length < content.length || bytes >= MAX_STREAM_BUFFER_BYTES) {
          return `${prefix}\n…[同轮正文超过 512 KB，已保留连续前缀]`;
        }
      }
      if (rows.length < 128) break;
      after = rows[rows.length - 1].seq;
    }
    return prefix;
  }

  private async persistCodeStream(sessionId: string, payload: Record<string, unknown>, socket: WebSocket | null): Promise<PendingCodeTerminal | undefined> {
    const rawKind = String(payload.kind ?? 'text');
    const kind: CodeStreamEventKind = (
      [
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
      ] as const
    ).includes(rawKind as CodeStreamEventKind)
      ? (rawKind as CodeStreamEventKind)
      : rawKind === 'aborted' ? 'error' : 'tool_call';
    const rawContent = String(payload.content ?? '');
    const eventId =
      typeof payload.eventId === 'string' && payload.eventId.trim()
        ? payload.eventId.trim().slice(0, 128)
        : `hub-${crypto.randomUUID()}`;
    const timestamp = new Date().toISOString();
    const isTerminal = kind === 'done' || kind === 'error';
    const frame = readDispatchFrame(payload);
    if (!frame) return;
    const toolPayload = asObject(asObject(payload.payload)?.tool);
    const toolMeta =
      toolPayload && typeof toolPayload.kind === 'string'
        ? (toolPayload as unknown as CodeToolMeta)
        : undefined;
    const toolKind = toolMeta?.kind;
    // 注入前言只可能出现在 text；防御运行时把它当正文回传
    const content = kind === 'text' ? stripInjectedPreamble(rawContent) : rawContent;

    const storedDiffText =
      typeof payload.diffText === 'string'
        ? capStreamContent(redactSensitiveText(payload.diffText), 'diff').text
        : undefined;
    const storedCommandText =
      typeof payload.commandText === 'string'
        ? redactSensitiveText(payload.commandText).slice(0, 2048)
        : undefined;
    const providerItemId =
      typeof payload.providerItemId === 'string'
        ? payload.providerItemId.slice(0, 128)
        : undefined;
    const itemId =
      typeof payload.itemId === 'string'
        ? payload.itemId.slice(0, 128)
        : providerItemId;
    const { runId, clientMsgId } = frame;
    const itemType =
      kind === 'thought'
        ? ('reasoning' as const)
        : kind === 'text'
          ? ('text' as const)
          : kind === 'diff'
            ? ('diff' as const)
            : kind === 'error'
              ? ('error' as const)
              : ('tool' as const);
    const offset =
      typeof payload.offset === 'number' && Number.isFinite(payload.offset)
        ? Math.max(0, Math.floor(payload.offset))
        : undefined;
    const safeToolMeta = toolMeta
      ? (sanitizeEventPayload(toolMeta) as Record<string, unknown> | undefined)
      : undefined;

    const bufferKey = `${sessionId}:${runId ?? ''}`;
    const hubStreamKey = `${bufferKey}:${kind}:${itemId ?? 'default'}`;
    const priorBuffer = this.sessionBuffers.get(bufferKey);
    const transportContext = this.resolveSocketContext(socket);
    const transportReceipt = transportContext?.receiptStoreId ?? null;
    const legacyAbort = !transportReceipt && kind === 'error' && runId &&
      (rawKind === 'aborted' || asObject(payload.payload)?.code === 'ABORTED' || eventId === `aborted-${runId}`);
    const persisted = await this.dbContext.withTransaction(async (tx) => {
      const session = await this.lockDispatchSession(tx, sessionId, socket);
      if (!session) {
        const stopEpoch = payload.stopEpoch === undefined ? null : readDispatchVersion(payload.stopEpoch);
        if (legacyAbort && transportContext && transportContext.nodeId && (payload.stopEpoch === undefined || stopEpoch)) {
          // 旧终态无停止版本时可按精确输入身份确认，但仍不得用旧 stopEpoch 确认新版本；只认发帧连接所属节点。
          await confirmRevokedSessionStop(tx, transportContext.nodeId, sessionId, stopEpoch, runId, {
            clientMsgId: frame.clientMsgId, dispatchSeq: frame.dispatchSeq,
          });
        }
        return;
      }
      const stopEvidence = legacyAbort && stopping(session) &&
        (payload.stopEpoch === undefined || readDispatchVersion(payload.stopEpoch) === codeStopEpoch(session));
      if (transportContext?.channel === 'desktop') {
        const requiredClientMsgId = clientMsgId ?? session.active_dispatch_client_msg_id ?? null;
        if (!requiredClientMsgId ||
            !await this.desktopInputOwnedBySocketTx(tx, transportContext, sessionId, requiredClientMsgId)) return;
      }
      // 宽限期过后活动槽已经封口。旧协议只能为精确目标确认退出，不能再写正文或归属。
      if (stopEvidence && runId && session.dispatch_stop_run_id === runId && !session.active_run_id &&
          !session.active_dispatch_client_msg_id && session.active_dispatch_seq == null) {
        const run = await this.lockDispatchRun(tx, sessionId, runId);
        if ((!clientMsgId || run?.client_msg_id === clientMsgId) &&
            (!frame.dispatchSeq || String(run?.dispatch_seq) === frame.dispatchSeq)) {
          const queueItem = clientMsgId ? await this.markQueueItemSent(tx, sessionId, clientMsgId, runId) : null;
          const confirmed = await settleCodeStop(tx, sessionId, codeStopEpoch(session), runId);
          return { seq: 0, inserted: false as const, queueItem, confirmed };
        }
      }
      const access = this.matchesActiveFrame(session, frame, isTerminal, transportReceipt)
        ? 'active'
        : await this.authorizeFirstOrRetiredFrame(tx, sessionId, session, frame, isTerminal, transportReceipt);
      if (access !== 'active') {
        const queueItem = access === 'retired' && clientMsgId
          ? await this.markQueueItemSent(tx, sessionId, clientMsgId, runId)
          : null;
          return { seq: 0, inserted: false as const, queueItem };
      }
      const [duplicate] = await tx.query<{ seq: string | number }>(
        `SELECT seq FROM code_session_events WHERE code_session_id = $1 AND event_id = $2`,
        [sessionId, eventId]
      );
        if (duplicate) return { seq: Number(duplicate.seq), inserted: false as const, queueItem: null };

      const [tail] = await tx.query<{ seq: string }>(
        `SELECT e.seq::text FROM code_session_events e WHERE e.code_session_id = $1 ORDER BY e.seq DESC LIMIT 1`,
        [sessionId]
      );
      const seq = (BigInt(tail?.seq ?? '0') + 1n).toString();
      // 先计算局部副本，提交后才更新当前轮的正文和偏移。
      const buf = priorBuffer ? structuredClone(priorBuffer) : {
        firstSeq: seq, text: '', events: [] as CodeMessageEventItem[], lastKind: undefined,
      };
      if (isTerminal && runId) {
        const before = buf.text === null ? seq : buf.firstSeq;
        if (before !== '1') {
          const prefix = await this.restoreTurnText(tx, sessionId, runId, before);
          buf.text = prefix + (buf.text ?? '');
        }
      }
      const previousKind = buf.lastKind;
      const capped = capStreamContent(redactSensitiveText(content), kind, toolKind);
      const contentKind = detectContentKind(capped.text);
      const previewText =
        contentKind === 'text'
          ? capped.text
          : '[二进制/UTF-16 输出，已按附件处理]';
      // Worker offset 基于原始 content；Hub 会脱敏/截断，必须在广播文本上重新累计。
      let effectiveOffset = offset;
      if (!isTerminal && (kind === 'text' || kind === 'thought')) {
        const current = this.hubStreamOffsets.get(hubStreamKey) ?? 0;
        effectiveOffset = current;
      }
      if (
        kind === 'thought' ||
        kind === 'tool_call' ||
        kind === 'diff' ||
        kind === 'error'
      ) {
        // 思考 delta 在消息摘要里合并为一条 reasoning；原始 delta 仍逐条落在事件表。
        if (kind === 'thought') {
          const last = buf.events[buf.events.length - 1];
          const canMerge =
            previousKind === 'thought' &&
            last?.kind === 'thought' &&
            (last.providerItemId ?? null) === (providerItemId ?? null) &&
            (last.runId ?? null) === runId;
          if (canMerge) {
            const merged = mergeThoughtDetail(last.detail, previewText);
            last.detail = merged.text;
            last.truncated = Boolean(
              last.truncated || merged.truncated || capped.truncated
            );
            last.lastEventId = eventId;
            last.eventIds = [
              ...(last.eventIds ?? (last.eventId ? [last.eventId] : [])),
              eventId,
            ].slice(0, 20);
            last.eventCount = (last.eventCount ?? 1) + 1;
            last.offset = effectiveOffset;
            Object.assign(last, enforceSummaryItemBudget({ ...last }));
          } else if (buf.events.length < 200) {
            const thoughtDetail = capSummaryDetail(previewText);
            buf.events.push(
              enforceSummaryItemBudget({
                kind,
                eventId,
                providerItemId,
                runId,
                itemType,
                status: 'completed',
                offset: effectiveOffset,
                eventIds: [eventId],
                firstEventId: eventId,
                lastEventId: eventId,
                eventCount: 1,
                detail: thoughtDetail.text,
                truncated: thoughtDetail.truncated,
                contentKind,
                timestamp,
              })
            );
          }
        } else if (buf.events.length < 200) {
          const toolDetail = capSummaryDetail(previewText);
          const diffPreview = storedDiffText
            ? capSummaryDetail(storedDiffText)
            : null;
          buf.events.push(
            enforceSummaryItemBudget({
              kind,
              eventId,
              providerItemId,
              runId,
              itemType,
              status:
                (safeToolMeta?.status as CodeMessageEventItem['status']) ??
                'completed',
              offset: effectiveOffset,
              title:
                typeof payload.title === 'string'
                  ? capSummaryDetail(redactSensitiveText(payload.title)).text
                  : undefined,
              detail: toolDetail.text,
              commandText: storedCommandText,
              diffText: diffPreview?.text,
              truncated: Boolean(toolDetail.truncated || diffPreview?.truncated),
              targetPath:
                typeof payload.targetPath === 'string'
                  ? redactSensitiveText(payload.targetPath).slice(0, 2000)
                  : undefined,
              contentKind,
              tool: safeToolMeta as unknown as CodeToolMeta | undefined,
              timestamp,
            })
          );
        }
      } else if (kind === 'text') {
        if (buf.text !== null && contentKind === 'text' && buf.text.length < MAX_STREAM_BUFFER_BYTES) {
          buf.text += capped.text.slice(
            0,
            MAX_STREAM_BUFFER_BYTES - buf.text.length
          );
        }
      }
      buf.lastKind = kind;
      const finalCapped = isTerminal
        ? capStreamContent(
            resolveFinalTurnText(kind, buf.text ?? '', capped.text),
            'text'
          )
        : capped;
      const finalText = isTerminal
        ? finalCapped.text.trim()
        : finalCapped.text;
      const bufferedEvents = isTerminal ? buf.events : [];
      const extRef =
        typeof payload.externalSessionRef === 'string'
          ? payload.externalSessionRef
          : null;

      const terminalApplied = isTerminal;
      const appliedClientMsgId = session.active_dispatch_client_msg_id ?? clientMsgId;
      const appliedDispatchSeq = session.active_dispatch_seq ?? frame.dispatchSeq;
      const onStop = session.status === 'aborted';
      const runStatus = terminalApplied ? onStop ? 'aborted' : kind : 'running';
      const firstFrame = runId !== session.active_run_id;
      const queueItem = appliedClientMsgId && (isTerminal || firstFrame)
        ? await this.markQueueItemSent(tx, sessionId, appliedClientMsgId, runId)
        : null;
      if (appliedClientMsgId && (isTerminal || firstFrame)) {
        await tx.query(
          `UPDATE code_messages SET dispatch_run_id = COALESCE(dispatch_run_id, $3),
              dispatch_transport_state = 'acknowledged', dispatch_changed_at = NOW(),
              dispatch_close_reason = CASE WHEN $4::text IS NULL THEN dispatch_close_reason ELSE COALESCE(dispatch_close_reason, $4) END
            WHERE code_session_id = $1 AND client_msg_id = $2 AND dispatch_transport_state IS NOT NULL`,
          [sessionId, appliedClientMsgId, runId, isTerminal ? runStatus : null]
        );
      }
      let deliveryUnknown: { scopeKey: string } | null = null;
      if (isTerminal && appliedClientMsgId) {
        const [deliveryTarget] = await tx.query<{ context_delivery: unknown; context_exclusion_snapshot: unknown }>(
          `SELECT context_delivery, context_exclusion_snapshot FROM code_messages
            WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, appliedClientMsgId]
        );
        const targetSnapshot = ContextExclusionSnapshotSchema.safeParse(deliveryTarget?.context_exclusion_snapshot);
        if (targetSnapshot.success && contextExclusionIds(targetSnapshot.data).length) {
          const existingDelivery = readContextDelivery(deliveryTarget?.context_delivery);
          if (!existingDelivery || existingDelivery.state === 'pending') {
            const unknown = unknownContextDelivery(appliedClientMsgId, targetSnapshot.data, existingDelivery);
            if (unknown) {
              await tx.query(`UPDATE code_messages SET context_delivery=$3::jsonb
                WHERE code_session_id=$1 AND client_msg_id=$2`, [sessionId, appliedClientMsgId, JSON.stringify(unknown)]);
              await tx.query(`UPDATE code_send_queue SET context_delivery=$3::jsonb
                WHERE code_session_id=$1 AND client_msg_id=$2`, [sessionId, appliedClientMsgId, JSON.stringify(unknown)]);
              deliveryUnknown = { scopeKey: targetSnapshot.data.scopeKey };
            }
          }
        }
      }
      let terminalMessageId: string | null = null;
      if (isTerminal && (finalText || bufferedEvents.length > 0)) {
        const [message] = await tx.query<{ id: string }>(
          `INSERT INTO code_messages (code_session_id, sender_type, content, events_json)
           VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
          [sessionId, kind === 'done' ? 'agent' : 'system', finalText, JSON.stringify(bufferedEvents)]
        );
        terminalMessageId = message?.id ?? null;
      }
      let terminalSource = false;
      if (runId) {
        const currentTool = kind === 'tool_call' && typeof safeToolMeta?.name === 'string'
          ? safeToolMeta.name.slice(0, 512) : null;
        const [appliedRun] = await tx.query(
          `INSERT INTO code_turn_runs
            (code_session_id, worker_node_id, run_id, client_msg_id, status, last_seq, current_tool,
             ended_at, dispatch_seq, terminal_seq, terminal_message_id)
           VALUES ($1, $2, $3, $4, $5::text, $6::bigint, $7,
             CASE WHEN $8::boolean THEN NOW() ELSE NULL END, $9, CASE WHEN $8 THEN $6 ELSE NULL END, $10)
           ON CONFLICT (code_session_id, run_id) DO UPDATE SET
             status = CASE WHEN $8 THEN EXCLUDED.status ELSE code_turn_runs.status END,
             last_seq = GREATEST(code_turn_runs.last_seq, EXCLUDED.last_seq),
             current_tool = COALESCE(EXCLUDED.current_tool, code_turn_runs.current_tool),
             ended_at = COALESCE(code_turn_runs.ended_at, EXCLUDED.ended_at),
             terminal_seq = COALESCE(code_turn_runs.terminal_seq, EXCLUDED.terminal_seq),
             terminal_message_id = COALESCE(code_turn_runs.terminal_message_id, EXCLUDED.terminal_message_id)
           WHERE code_turn_runs.status IN ('running', 'waiting_approval', 'waiting_question') RETURNING id`,
          [sessionId, session.worker_node_id, runId, appliedClientMsgId, runStatus, seq,
            currentTool, isTerminal, appliedDispatchSeq, terminalMessageId]
        );
        terminalSource = isTerminal && Boolean(appliedRun);
      }
      let confirmed = false;
      if (isTerminal) {
        // 停止版本独立于终态结算，保留目标以等待物理停止确认。
        await tx.query(
          `UPDATE code_sessions SET status = $2, active_run_id = NULL, active_dispatch_seq = NULL,
              active_dispatch_client_msg_id = NULL,
              dispatch_stop_run_id = CASE WHEN $3::boolean THEN COALESCE(dispatch_stop_run_id, $4) ELSE dispatch_stop_run_id END,
              external_session_ref = COALESCE(external_session_ref, $5), updated_at = NOW()
            WHERE id = $1`,
          [sessionId, onStop ? 'aborted' : kind === 'done' ? 'idle' : 'failed', onStop, runId, extRef]
        );
        if (onStop && stopEvidence) {
          confirmed = await settleCodeStop(tx, sessionId, codeStopEpoch(session), runId);
        }
      } else if (firstFrame) {
        await tx.query('UPDATE code_sessions SET active_run_id = $2, updated_at = NOW() WHERE id = $1', [sessionId, runId]);
      }
      const eventPayload: Record<string, unknown> = {
        ...((sanitizeEventPayload(payload.payload) as
          | Record<string, unknown>
          | undefined) ?? {}),
        content: finalText,
        contentKind,
        ...(isTerminal ? { terminalApplied } : {}),
        ...(finalCapped.truncated
          ? {
              truncated: true,
              originalBytes: finalCapped.originalBytes,
            }
          : {}),
        title:
          typeof payload.title === 'string'
            ? capSummaryDetail(redactSensitiveText(payload.title)).text
            : undefined,
        targetPath:
          typeof payload.targetPath === 'string'
            ? redactSensitiveText(payload.targetPath).slice(0, 2000)
            : undefined,
        diffText: storedDiffText,
        commandText: storedCommandText,
        itemId,
        itemType,
        offset: effectiveOffset,
        externalSessionRef: extRef ?? undefined,
      };
      await tx.query(
        `INSERT INTO code_session_events
           (code_session_id, seq, event_id, kind, payload, run_id, provider_item_id, parent_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
         ON CONFLICT (code_session_id, event_id) DO NOTHING`,
        [
          sessionId,
          seq,
          eventId,
          kind,
          JSON.stringify(eventPayload),
          typeof payload.runId === 'string' ? payload.runId.slice(0, 128) : null,
          typeof payload.providerItemId === 'string'
            ? payload.providerItemId.slice(0, 128)
            : null,
          typeof payload.parentId === 'string'
            ? payload.parentId.slice(0, 128)
            : null,
        ]
      );
      // M1 S22：长输出完整内容只存引用；文件在 Worker 本地，Hub 不存大文本。
      const artifactMeta =
        payload.artifact && typeof payload.artifact === 'object'
          ? (payload.artifact as Record<string, unknown>)
          : null;
      if (
        artifactMeta &&
        typeof artifactMeta.relativePath === 'string' &&
        typeof artifactMeta.sha256 === 'string'
      ) {
        await tx.query(
          `INSERT INTO code_event_artifacts
             (code_session_id, event_id, worker_node_id, relative_path, byte_size,
              encoding, is_binary, sha256, expires_at)
           SELECT $1, $2, p.worker_node_id, $3, $4, $5, $6, $7,
                  NOW() + INTERVAL '30 days'
             FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
            WHERE s.id = $1
           ON CONFLICT (code_session_id, event_id) DO UPDATE
             SET relative_path = EXCLUDED.relative_path,
                 byte_size = EXCLUDED.byte_size,
                 encoding = EXCLUDED.encoding,
                 is_binary = EXCLUDED.is_binary,
                 sha256 = EXCLUDED.sha256,
                 expires_at = EXCLUDED.expires_at`,
          [
            sessionId,
            eventId,
            artifactMeta.relativePath.slice(0, 2000),
            Number(artifactMeta.byteSize ?? 0) || 0,
            typeof artifactMeta.encoding === 'string'
              ? artifactMeta.encoding.slice(0, 32)
              : 'utf-8',
            artifactMeta.isBinary === true,
            artifactMeta.sha256.slice(0, 64),
          ]
        );
      }

      let attention;
      if (terminalSource) {
        // 同一事务的待办关闭、旧异常结清与新异常来源先全部写入源表，再由批次统一推进账号版本并更新投影。
        const batched = await withAttentionWriteBatch(tx, async () => {
          await invalidatePendingAttentionSources(tx, sessionId, 'terminal', [...(this.answeringQuestions.get(sessionId) ?? [])]);
          if (runStatus === 'done') {
            await resolveRunAttention(tx, sessionId, appliedDispatchSeq, 'newer_success', runId);
          } else {
            // root_completed 不能在本轮结束即投影：等编排完成等待/汇总判定后由 processCodeTerminal 统一结清。
            await recordRunAttention(tx, sessionId,
              runStatus === 'aborted' ? 'aborted' : 'failed', { dispatchSeq: appliedDispatchSeq, runId });
          }
        });
        attention = batched.change;
      }

      return { seq: Number(seq), terminalSeq: seq, inserted: true as const, terminalApplied, queueItem,
        clientMsgId: appliedClientMsgId, buf, capped, finalCapped, finalText, contentKind, effectiveOffset,
        confirmed, attention, deliveryUnknown };
    });

    if (!persisted) return;
    const appliedClientMsgId = persisted.clientMsgId ?? clientMsgId;
    if (persisted.queueItem && appliedClientMsgId) this.broadcastQueueSent(sessionId, persisted.queueItem, appliedClientMsgId, runId);
    if (persisted.deliveryUnknown && appliedClientMsgId) {
      await this.publishContextDeliveryChanged(sessionId, persisted.deliveryUnknown.scopeKey, appliedClientMsgId);
    }
    if (!persisted.inserted) {
      if (persisted.confirmed) this.notifyStopConfirmed(sessionId);
      // 并发同帧兜底：只补确认
      this.sendStreamAck(sessionId, eventId, persisted.seq, socket);
      return;
    }
    this.publishCodeAttention(persisted.attention);
    const { capped, finalCapped, finalText, contentKind, effectiveOffset } = persisted;
    if (!priorBuffer) this.clearCodeSessionBuffers(sessionId);
    if (persisted.terminalApplied) this.clearTurnBuffer(bufferKey);
    else {
      // 活跃轮保留偏移和摘要。容量紧张时只回收旧轮正文，由终态按同轮游标恢复。
      // 其他会话可在 SQL 等待期间腾退本轮正文，已计算的副本不得把它重新带回内存。
      if (priorBuffer && !this.residentTurnBodies.has(bufferKey)) persisted.buf.text = null;
      if (!priorBuffer) {
        if (this.residentTurnBodies.size >= MAX_TURN_BUFFERS) {
          const oldest = this.residentTurnBodies.values().next().value;
          if (oldest !== undefined) {
            const evicted = this.sessionBuffers.get(oldest);
            if (evicted) evicted.text = null;
            this.residentTurnBodies.delete(oldest);
          }
        }
        this.residentTurnBodies.add(bufferKey);
      }
      this.sessionBuffers.set(bufferKey, persisted.buf);
      if (kind === 'text' || kind === 'thought') this.hubStreamOffsets.set(hubStreamKey, (effectiveOffset ?? 0) + capped.text.length);
    }

    // O9 / S8：worker 探测到的能力快照落库；失败只影响展示，不阻塞主事件。
    if (kind === 'capability_update' && payload.payload && typeof payload.payload === 'object') {
      const snapshot = sanitizeEventPayload(payload.payload) as Record<string, unknown>;
      const servers = Array.isArray(snapshot.mcpServers) ? snapshot.mcpServers : [];
      await this.dbContext
        .query(
          `UPDATE code_sessions SET capability_snapshot = $2::jsonb, updated_at = NOW()
           WHERE id = $1`,
          [sessionId, JSON.stringify(snapshot)]
        )
        .catch(() => undefined);
      await this.dbContext
        .query(
          `UPDATE worker_nodes SET mcp_servers = $1::jsonb, updated_at = NOW()
           WHERE id = (SELECT worker_node_id FROM authorized_projects p
                       JOIN code_sessions s ON s.project_id = p.id WHERE s.id = $2)`,
          [JSON.stringify(servers), sessionId]
        )
        .catch(() => undefined);
    }

    // O9 / S11：MCP 终态写一条脱敏审计；started 不写，eventId 幂等。
    if (kind === 'tool_call' && payload.payload && typeof payload.payload === 'object') {
      const tool = (payload.payload as Record<string, unknown>).tool;
      if (tool && typeof tool === 'object' && !Array.isArray(tool)) {
        const meta = tool as Record<string, unknown>;
        const status = meta.status;
        if (
          meta.kind === 'mcp' &&
          (status === 'completed' || status === 'failed' || status === 'cancelled')
        ) {
          const serverName =
            typeof meta.server === 'string' ? meta.server.slice(0, 128) : 'unknown';
          const toolName =
            typeof meta.name === 'string' ? meta.name.slice(0, 128) : 'unknown';
          const sessionRows = await this.dbContext.query<{
            title: string;
            project_id: string;
            actor_user_id: string | null;
          }>(
            `SELECT s.title, s.project_id,
                    NULL::uuid AS actor_user_id
             FROM code_sessions s WHERE s.id = $1`,
            [sessionId]
          );
          const session = sessionRows[0];
          const argumentsPreview = capSummaryDetail(
            redactSensitiveText(
              typeof meta.argumentsPreview === 'string' ? meta.argumentsPreview : ''
            )
          ).text.slice(0, 2000);
          const mcpResultPreview = capSummaryDetail(
            redactSensitiveText(
              typeof meta.resultPreview === 'string' ? meta.resultPreview : ''
            )
          ).text.slice(0, 4000);
          await this.dbContext
            .query(
              `INSERT INTO code_mcp_audit
                 (code_session_id, session_title, project_id, event_id, server_name, tool_name,
                  risk, status, duration_ms, arguments_preview, result_preview, actor_user_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
               ON CONFLICT (event_id) DO NOTHING`,
              [
                sessionId,
                session?.title ?? '已删除会话',
                session?.project_id ?? null,
                eventId,
                serverName,
                toolName,
                meta.risk === 'read' || meta.risk === 'write' ? meta.risk : 'unknown',
                status,
                typeof meta.durationMs === 'number' && meta.durationMs >= 0
                  ? Math.round(meta.durationMs)
                  : null,
                argumentsPreview,
                mcpResultPreview,
                session?.actor_user_id ?? null,
              ]
            )
            .catch(() => undefined);
        }
      }
    }

    // 原生通道回退显式落库，会话徽标与原因随刷新保留
    const eventPayloadObject =
      typeof payload.payload === 'object' && payload.payload
        ? (payload.payload as Record<string, unknown>)
        : null;
    if (kind === 'status' && eventPayloadObject?.fallback === true) {
      await this.dbContext
        .query(
          `UPDATE code_sessions
           SET runtime_impl = 'fallback-acp',
               provider_meta = provider_meta || $2::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            sessionId,
            JSON.stringify({
              runtimeReason:
                typeof eventPayloadObject.reason === 'string'
                  ? eventPayloadObject.reason
                  : '原生通道不可用',
            }),
          ]
        )
        .catch(() => undefined);
    }

    // 落库提交后再 ACK；Worker 收到确认才清理本地待发记录
    this.sendStreamAck(sessionId, eventId, persisted.seq, socket);

    const dto: CodeStreamEventDto = {
      sessionId,
      seq: persisted.seq,
      eventId,
      kind,
      content: finalText,
      title:
        typeof payload.title === 'string'
          ? redactSensitiveText(payload.title)
          : undefined,
      targetPath:
        typeof payload.targetPath === 'string'
          ? redactSensitiveText(payload.targetPath).slice(0, 2000)
          : undefined,
      diffText: storedDiffText,
      commandText: storedCommandText,
      payload: {
        ...((sanitizeEventPayload(payload.payload) as
          | Record<string, unknown>
          | undefined) ?? {}),
        contentKind,
        ...(finalCapped.truncated
          ? { truncated: true, originalBytes: finalCapped.originalBytes }
          : {}),
      },
      runId: typeof payload.runId === 'string' ? payload.runId : null,
      providerItemId:
        typeof payload.providerItemId === 'string'
          ? payload.providerItemId
          : null,
      itemId: itemId ?? null,
      itemType,
      offset: effectiveOffset,
      parentId:
        typeof payload.parentId === 'string' ? payload.parentId : null,
      timestamp,
    };
    this.clientHub.broadcastToRole('owner', 'code.stream', dto);
    if (persisted.confirmed) this.notifyStopConfirmed(sessionId);
    return persisted.terminalApplied && runId
      ? { sessionId, runId, seq: persisted.terminalSeq, kind: kind === 'done' ? 'done' : 'error', clientMsgId: appliedClientMsgId }
      : undefined;
  }

  /** 会话锁内提交接替或停止后，立即释放旧轮的正文与偏移。 */
  public clearCodeSessionBuffers(sessionId: string): void {
    for (const key of this.sessionBuffers.keys()) if (key.startsWith(`${sessionId}:`)) this.clearTurnBuffer(key);
  }

  private clearTurnBuffer(bufferKey: string): void {
    this.sessionBuffers.delete(bufferKey);
    this.residentTurnBodies.delete(bufferKey);
    for (const key of this.hubStreamOffsets.keys()) {
      if (key.startsWith(`${bufferKey}:`)) this.hubStreamOffsets.delete(key);
    }
  }

  private async processCodeTerminal(terminal: PendingCodeTerminal): Promise<void> {
    const { sessionId, runId, seq, kind, clientMsgId } = terminal;
    const key = `${sessionId}:${runId}`;
    if (this.completingTerminals.has(key)) return;
    this.completingTerminals.add(key);
    try {
      if (!this.hooks.onTurnTerminal) return;
      const [pending] = await this.dbContext.query<{ id: string }>(
        `SELECT id FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2
           AND terminal_seq = $3 AND terminal_processed_at IS NULL`, [sessionId, runId, seq]
      );
      if (!pending) return;
      await this.hooks.onTurnTerminal(sessionId, kind, clientMsgId, runId, seq);
      const projected: AttentionChange | undefined = await withCodeSessionDispatch(this.dbContext, sessionId,
        () => this.dbContext.withTransaction(async (tx) => {
          await lockCodeDispatchSlot(tx, sessionId);
          const [pendingRun] = await tx.query<{ id: string }>(
            `SELECT id FROM code_turn_runs WHERE code_session_id = $1 AND run_id = $2
               AND terminal_seq = $3 AND terminal_processed_at IS NULL FOR UPDATE`,
            [sessionId, runId, seq]
          );
          if (!pendingRun) return undefined;
          // 编排已提交等待/汇总/取消结果后，在会话锁内重新核验最终结清事实再投影唯一完成事件；
          // 完成标记与来源写入同批完成后再统一推进账号版本。
          const batched = await withAttentionWriteBatch(tx, async () => {
            if (kind === 'done') {
              await projectRootCompletion(tx, sessionId, { runId, clientMsgId, seq });
            }
            await tx.query(
              `UPDATE code_turn_runs SET terminal_processed_at = NOW() WHERE code_session_id = $1
                 AND run_id = $2 AND terminal_seq = $3 AND terminal_processed_at IS NULL`, [sessionId, runId, seq]
            );
          });
          return batched.change;
        }));
      publishAttentionChange(this.clientHub, projected);
      await this.hooks.onCodeTerminalProcessed?.(sessionId);
    } catch (error) {
      this.logger.warn({ sessionId, err: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
        '轮次终态编排待重试');
    } finally {
      this.completingTerminals.delete(key);
    }
  }

  /** 恢复中断的终态编排，使用精确持久游标读取该轮。 */
  public async replayPendingCodeTerminals(): Promise<void> {
    const rows = await this.dbContext.query<PendingCodeTerminal & Record<string, unknown>>(
      `SELECT r.code_session_id AS "sessionId", r.run_id AS "runId", r.terminal_seq::text AS seq,
              e.kind, r.client_msg_id AS "clientMsgId"
         FROM code_turn_runs r JOIN code_session_events e
           ON e.code_session_id = r.code_session_id AND e.seq = r.terminal_seq
        WHERE r.terminal_seq IS NOT NULL AND r.terminal_processed_at IS NULL
        ORDER BY r.code_session_id, r.terminal_seq LIMIT 50`
    );
    for (const terminal of rows) await this.processCodeTerminal(terminal);
  }

  private async handleApprovalRequested(
    payload: Record<string, unknown>, socket = this.socket
  ): Promise<void> {
    if (this.closed) return;
    const req: WorkerApprovalInbound = {
      sessionId: String(payload.sessionId ?? ''),
      workerReqId: String(payload.workerReqId ?? ''),
      actionType: payload.actionType as WorkerApprovalInbound['actionType'],
      targetPath:
        typeof payload.targetPath === 'string' ? payload.targetPath : null,
      diffText: typeof payload.diffText === 'string' ? payload.diffText : null,
      commandText:
        typeof payload.commandText === 'string' ? payload.commandText : null,
      scope: payload.scope === 'outside' ? 'outside' : 'inside',
      permissionMode:
        payload.permissionMode === 'full' ||
        payload.permissionMode === 'approval' ||
        payload.permissionMode === 'readonly'
          ? payload.permissionMode
          : undefined,
      matchKey:
        typeof payload.matchKey === 'string' ? payload.matchKey : null,
      providerReqId:
        typeof payload.providerReqId === 'string'
          ? payload.providerReqId.slice(0, 128)
          : null,
      options: Array.isArray(payload.options)
        ? (payload.options as WorkerApprovalInbound['options'])
        : undefined,
      mcpServer:
        typeof payload.mcpServer === 'string'
          ? payload.mcpServer.slice(0, 128)
          : null,
      mcpTool:
        typeof payload.mcpTool === 'string'
          ? payload.mcpTool.slice(0, 128)
          : null,
    };
    if (!req.workerReqId) return;
    const notify = await this.withCurrentCodeFrame(req.sessionId, payload, socket,
      () => this.hooks.onApprovalRequested?.(req));
    if (notify) await notify();
  }

  /** 审批、提问及轮次元数据只接受当前已绑定轮次，G 跨越权限复核和写入。 */
  private async withCurrentCodeFrame<T>(
    sessionId: string, payload: Record<string, unknown>, socket: WebSocket | null, write: () => T | Promise<T>
  ): Promise<T | undefined> {
    if (!UUID_PATTERN.test(sessionId)) return;
    const frame = readDispatchFrame(payload);
    if (!frame) return;
    const ctx = this.resolveSocketContext(socket);
    if (!ctx) return;
    const receiptStore = ctx.receiptStoreId;
    return withCodeSessionDispatch(this.dbContext, sessionId, async () => {
      const valid = await this.dbContext.withTransaction(async (tx) => {
        const slot = await this.lockDispatchSession(tx, sessionId, socket);
        if (!slot || !ACTIVE_CODE_STATUSES.has(slot.status) || stopping(slot) ||
            RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '')) return false;
        if (this.matchesActiveFrame(slot, frame, false, receiptStore)) return true;
        // 升级前的元数据帧没有标识，只允许更新已承接或已明确绑定的当前轮。
        return !receiptStore && !frame.runId && !frame.dispatchSeq && Boolean(slot.active_run_id);
      });
      if (valid && this.resolveSocketContext(socket)) return write();
    });
  }

  private async publishContextDeliveryChanged(sessionId: string, scopeKey: string, clientMsgId: string): Promise<void> {
    const owners = await this.dbContext.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' AND status = 'active'");
    for (const { id } of owners) {
      this.publishCodeContext(id, { sessionId, scopeKey, change: 'delivery', clientMsgId });
    }
  }

  /**
   * 记录 Worker 在适配器确认接收后上报的真实送达证据。
   * 只接受当前节点、当前连接、同一收据存储和同一派发代际的回执；已确认送达不可回退。
   */
  private async handleContextDelivery(payload: Record<string, unknown>, socket = this.socket): Promise<void> {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const clientMsgId = typeof payload.clientMsgId === 'string' ? payload.clientMsgId : '';
    const runId = typeof payload.runId === 'string' ? payload.runId : '';
    const dispatchSeq = readDispatchVersion(payload.dispatchSeq);
    const receiptStoreId = typeof payload.receiptStoreId === 'string' ? payload.receiptStoreId.toLowerCase() : '';
    const scopeKey = typeof payload.scopeKey === 'string' ? payload.scopeKey : '';
    const socketContext = this.resolveSocketContext(socket);
    if (payload.v !== 1 || !UUID_PATTERN.test(sessionId) || !UUID_PATTERN.test(receiptStoreId) ||
        !clientMsgId || clientMsgId.length > 64 || clientMsgId.includes('\0') ||
        !runId || runId.length > 128 || runId.includes('\0') || !dispatchSeq || dispatchSeq === '0' ||
        !/^[0-9a-f]{64}$/.test(scopeKey) || !socket || !socketContext ||
        socketContext.contextProtocol !== 1 || !socketContext.receiptStoreId ||
        receiptStoreId !== socketContext.receiptStoreId.toLowerCase()) return;
    const rawDelivery = payload.delivery;
    if (!rawDelivery || typeof rawDelivery !== 'object' || Array.isArray(rawDelivery)) return;
    if (Object.keys(rawDelivery as Record<string, unknown>).some((key) =>
      !['clientMsgId', 'state', 'effectiveExcludedIds', 'includedIds', 'deliveredAt', 'reason'].includes(key))) return;
    const parsedDelivery = ContextDeliverySchema.safeParse(rawDelivery);
    if (!parsedDelivery.success || parsedDelivery.data.clientMsgId !== clientMsgId) return;
    const delivery = parsedDelivery.data;
    if (!['delivered', 'blocked', 'unknown'].includes(delivery.state)) return;
    if (delivery.state === 'delivered') {
      if (delivery.reason !== null || delivery.deliveredAt === null) return;
    } else if (delivery.state === 'blocked') {
      if (delivery.reason === null || delivery.deliveredAt !== null || delivery.includedIds.length > 0) return;
    } else if (delivery.reason !== null || delivery.deliveredAt !== null || delivery.includedIds.length > 0) return;
    let proof: ContextBlockedProof | null = null;
    if (payload.notSubmittedToAssistant !== undefined) {
      const parsedProof = ContextBlockedProofSchema.safeParse(payload.notSubmittedToAssistant);
      if (!parsedProof.success || delivery.state !== 'blocked' || delivery.reason === null ||
          parsedProof.data.reason !== delivery.reason) return;
      proof = parsedProof.data;
    }
    if (!Array.isArray(payload.readEvidence) || payload.readEvidence.length > 16) return;
    const readEvidence: ContextInjectionEvidenceInput[] = [];
    const seenEvidence = new Set<string>();
    for (const raw of payload.readEvidence) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const entry = raw as Record<string, unknown>;
      if (Object.keys(entry).some((key) => !['itemId', 'at', 'purpose'].includes(key))) return;
      if (!WorkflowItemIdSchema.safeParse(entry.itemId).success || entry.purpose !== 'injection' ||
          typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at)) ||
          seenEvidence.has(String(entry.itemId))) return;
      seenEvidence.add(String(entry.itemId));
      readEvidence.push({ itemId: entry.itemId as ContextInjectionEvidenceInput['itemId'], at: entry.at, purpose: 'injection' });
    }
    if (delivery.state !== 'delivered' && readEvidence.length > 0) return;
    if (readEvidence.some((item) => item.itemId.startsWith('project.hint:') ||
        !delivery.includedIds.includes(item.itemId) || delivery.effectiveExcludedIds.includes(item.itemId))) return;
    // 父子会话锁按统一升序获取，避免在事务内反序锁父会话与派发/停止冲突。
    const lineage = await this.dbContext.query<{ id: string }>(
      `WITH RECURSIVE lineage AS (
         SELECT id, parent_session_id FROM code_sessions WHERE id = $1
         UNION SELECT s.id, s.parent_session_id FROM code_sessions s JOIN lineage l ON s.id = l.parent_session_id
       ) SELECT id FROM lineage ORDER BY id`, [sessionId]
    );
    const sessionIds = [...new Set([...lineage.map((row) => row.id), sessionId])].sort();
    const result = await withCodeSessionDispatches(this.dbContext, sessionIds, () => this.dbContext.withTransaction(async (tx) => {
      for (const id of sessionIds) {
        const locked = await lockCodeDispatchSlot(tx, id);
        if (!locked && id === sessionId) return null;
      }
      const slot = await this.lockDispatchSession(tx, sessionId, socket);
      if (!slot) return null;
      const queue = await this.lockDispatchQueue(tx, sessionId, clientMsgId);
      const input = await readCodeDispatchInput(tx, sessionId, clientMsgId);
      const blockedProof = proof && delivery.state === 'blocked' ? proof : null;
      if (!input || input.dispatch_seq == null || String(input.dispatch_seq) !== dispatchSeq ||
          input.dispatch_close_reason === 'canceled' || input.dispatch_close_reason === 'aborted') return null;
      // 普通 error 终态允许完整证明按同代际精确覆盖；其他终态（done/superseded/interrupted 等）不可覆盖。
      if (blockedProof && input.dispatch_close_reason !== null &&
          !['error', 'blocked'].includes(input.dispatch_close_reason)) return null;
      if (input.dispatch_run_id && input.dispatch_run_id !== runId) return null;
      if (queue?.run_id && queue.run_id !== runId) return null;
      if (input.dispatch_receipt_store_id && input.dispatch_receipt_store_id.toLowerCase() !== receiptStoreId) return null;
      if (blockedProof && (String(slot.dispatch_seq ?? '') !== dispatchSeq ||
          (input.dispatch_stop_epoch != null && codeStopEpoch(slot) !== String(input.dispatch_stop_epoch)))) return null;
      const run = await this.lockDispatchRun(tx, sessionId, runId);
      if (blockedProof) {
        // 阻断证明可能在 queue_ack 乱序前到达；已有运行记录时必须仍属于同代际。
        if (run && (run.client_msg_id !== clientMsgId ||
            (run.dispatch_seq != null && String(run.dispatch_seq) !== dispatchSeq))) return null;
      } else if (!run || run.client_msg_id !== clientMsgId ||
          (run.dispatch_seq != null && String(run.dispatch_seq) !== dispatchSeq)) return null;
      if (input.dispatch_close_reason === null &&
          (slot.active_dispatch_client_msg_id !== clientMsgId || String(slot.active_dispatch_seq) !== dispatchSeq)) return null;
      if (input.dispatch_close_reason === null && slot.active_run_id && slot.active_run_id !== runId) return null;
      let rawSnapshot = input.context_exclusion_snapshot;
      if (rawSnapshot == null) {
        const [queueSnapshot] = await tx.query<{ context_exclusion_snapshot: unknown }>(
          'SELECT context_exclusion_snapshot FROM code_send_queue WHERE code_session_id=$1 AND client_msg_id=$2',
          [sessionId, clientMsgId]
        );
        rawSnapshot = queueSnapshot?.context_exclusion_snapshot;
      }
      const snapshot = ContextExclusionSnapshotSchema.safeParse(rawSnapshot);
      if (!snapshot.success || snapshot.data.scopeKey !== scopeKey) return null;
      const expected = contextExclusionIds(snapshot.data);
      if (!expected.length) return null;
      const sorted = (values: string[]) => [...values].sort();
      if (delivery.effectiveExcludedIds.length !== expected.length ||
          sorted(delivery.effectiveExcludedIds).some((id, index) => id !== sorted(expected)[index])) return null;
      if (new Set(delivery.includedIds).size !== delivery.includedIds.length ||
          delivery.includedIds.some((id) => delivery.effectiveExcludedIds.includes(id))) return null;
      if (blockedProof && queue?.status === 'canceled') return null;
      const [messageRow] = await tx.query<{ context_delivery: unknown }>(
        'SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
        [sessionId, clientMsgId]
      );
      const [queueRow] = queue ? await tx.query<{ context_delivery: unknown }>(
        'SELECT context_delivery FROM code_send_queue WHERE id=$1', [queue.id]
      ) : [];
      const existingRaw = messageRow?.context_delivery ?? queueRow?.context_delivery;
      const existing = readContextDelivery(existingRaw);
      const existingProof = storedBlockedProof(existingRaw);
      let action: 'set' | 'keep' | 'reject' = 'set';
      if (existing?.state === 'delivered') {
        if (delivery.state === 'delivered') {
          const sameIds = (a: string[], b: string[]) => a.length === b.length &&
            [...a].sort().every((value, index) => value === [...b].sort()[index]);
          action = sameIds(existing.effectiveExcludedIds, delivery.effectiveExcludedIds) &&
            sameIds(existing.includedIds, delivery.includedIds) ? 'keep' : 'reject';
        } else action = 'keep';
      } else if (existing?.state === 'blocked') {
        if (existingProof) {
          const sameIds = (a: string[], b: string[]) => a.length === b.length &&
            [...a].sort().every((value, index) => value === [...b].sort()[index]);
          if (delivery.state === 'blocked' && proof && existingProof.reason === proof.reason &&
              sameIds(existing.effectiveExcludedIds, delivery.effectiveExcludedIds)) action = 'keep';
          else action = 'reject';
        } else {
          action = delivery.state === 'delivered' || (delivery.state === 'blocked' && proof) ? 'set' : 'keep';
        }
      } else if (existing?.state === 'unknown') {
        action = delivery.state === 'delivered' || delivery.state === 'blocked' ? 'set' : 'keep';
      } else if (existing?.state === 'pending') {
        action = 'set';
      } else if (existing?.state === 'cancelled') {
        action = 'keep';
      }
      if (action === 'reject') return null;
      if (action === 'keep') return { changed: false as const };

      // 自动子任务与普通队列/直发共用同一阻断证明：锁序已在事务前全序取齐。
      let blockedSubagent: {
        id: string; parentSessionId: string; childSessionId: string; title: string;
        mode: 'active' | 'correct-error';
      } | null = null;
      if (blockedProof) {
        const [subagent] = await tx.query<{
          id: string; parent_session_id: string; child_session_id: string; title: string;
          status: string; error_reason: string | null;
        }>(
          `SELECT id, parent_session_id, child_session_id, title, status, error_reason
             FROM code_subagent_runs
            WHERE child_session_id = $1 AND 'subagent-run:' || id = $2
            FOR UPDATE`, [sessionId, clientMsgId]
        );
        if (subagent) {
          if (['running', 'waiting_approval', 'waiting_question'].includes(subagent.status)) {
            blockedSubagent = { id: subagent.id, parentSessionId: subagent.parent_session_id,
              childSessionId: subagent.child_session_id, title: subagent.title, mode: 'active' };
          } else if (subagent.status === 'failed') {
            // 普通 error 已先结算为 failed：仅以精确运行来源核验确属同代际错误时才更正原因。
            const exactSource = input.dispatch_run_id === runId && run?.status === 'error' &&
              run.client_msg_id === clientMsgId && (run.dispatch_seq == null || String(run.dispatch_seq) === dispatchSeq);
            if (!exactSource) return null;
            blockedSubagent = { id: subagent.id, parentSessionId: subagent.parent_session_id,
              childSessionId: subagent.child_session_id, title: subagent.title, mode: 'correct-error' };
          } else {
            // 已属于其他终态或新运行，不能用迟到证明覆盖。
            return null;
          }
        }
      }

      const storedJson = persistedDeliveryJson(delivery, blockedProof ?? undefined);
      let queueRestored: { itemId: string; clientMsgId: string; runId: string } | null = null;
      let blockedRunId: string | null = null;
      let blockedRunParentId: string | null = null;
      if (blockedProof) {
        // 版本化“未交外部助手”证明：精确覆盖同代际 error/blocked/null，清活动槽与租约，保留队列项为 blocked 待取消/重提。
        const [messageUpdated] = await tx.query<{ id: string }>(
          `UPDATE code_messages SET context_delivery=$3::jsonb,
              dispatch_run_id=COALESCE(dispatch_run_id,$4),
              dispatch_transport_state=CASE WHEN dispatch_transport_state IS NULL THEN 'acknowledged'
                ELSE dispatch_transport_state END,
              dispatch_close_reason=CASE WHEN dispatch_close_reason IN ('error','blocked')
                  OR dispatch_close_reason IS NULL THEN 'blocked' ELSE dispatch_close_reason END,
              dispatch_changed_at=NOW()
            WHERE code_session_id=$1 AND client_msg_id=$2
              AND (dispatch_close_reason IS NULL OR dispatch_close_reason IN ('error','blocked'))
              AND (context_delivery IS NULL OR context_delivery->>'state' NOT IN ('delivered','cancelled'))
            RETURNING id`,
          [sessionId, clientMsgId, storedJson, runId]
        );
        if (!messageUpdated) return null;
        if (blockedSubagent) {
          if (blockedSubagent.mode === 'active') {
            const [changedRun] = await tx.query<{ id: string }>(
              `UPDATE code_subagent_runs SET status='failed', error_reason=$2,
                  ended_at=COALESCE(ended_at,NOW()), updated_at=NOW()
                WHERE id=$1 AND status IN ('running','waiting_approval','waiting_question') RETURNING id`,
              [blockedSubagent.id, blockedProof.reason]
            );
            if (!changedRun) return null;
          } else {
            const [corrected] = await tx.query<{ id: string }>(
              `UPDATE code_subagent_runs SET error_reason=$2,
                  ended_at=COALESCE(ended_at,NOW()), updated_at=NOW()
                WHERE id=$1 AND status='failed' RETURNING id`,
              [blockedSubagent.id, blockedProof.reason]
            );
            if (!corrected) return null;
          }
          await tx.query(
            `INSERT INTO code_messages (code_session_id, sender_type, content, client_msg_id)
             VALUES ($1, 'system', $2, $3)
             ON CONFLICT (code_session_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
            [blockedSubagent.parentSessionId,
              `子任务《${blockedSubagent.title}》执行前被阻断（${blockedProof.reason}）`,
              `subagent-blocked:${blockedSubagent.id}`]
          );
          blockedRunId = blockedSubagent.id;
          blockedRunParentId = blockedSubagent.parentSessionId;
        }
        const ownsSlot = slot.active_dispatch_client_msg_id === clientMsgId &&
          String(slot.active_dispatch_seq) === dispatchSeq;
        if (ownsSlot || (!slot.active_dispatch_client_msg_id && String(slot.dispatch_seq) === dispatchSeq)) {
          await tx.query(
            `UPDATE code_sessions SET active_dispatch_seq=NULL, active_dispatch_client_msg_id=NULL, active_run_id=NULL,
                status=CASE WHEN status IN ('running','waiting_approval','waiting_question','failed') THEN 'idle' ELSE status END,
                updated_at=NOW()
              WHERE id=$1 AND dispatch_seq::text=$3
                AND (active_dispatch_client_msg_id IS NULL OR (active_dispatch_client_msg_id=$2 AND active_dispatch_seq::text=$3))`,
            [sessionId, clientMsgId, dispatchSeq]
          );
        }
        if (run) await tx.query(
          `UPDATE code_turn_runs SET status='aborted', ended_at=COALESCE(ended_at,NOW())
            WHERE code_session_id=$1 AND run_id=$2 AND status IN ('running','waiting_approval','waiting_question')`,
          [sessionId, runId]
        );
        if (queue) {
          const [restored] = await tx.query<{ id: string }>(
            `UPDATE code_send_queue SET status='queued',
                lease_token=NULL, lease_mode=NULL, lease_transport_state=NULL,
                attempts=GREATEST(0, attempts - CASE WHEN attempts > 0 THEN 1 ELSE 0 END),
                run_id=NULL, worker_ack_at=COALESCE(worker_ack_at,NOW()),
                context_delivery=$2::jsonb, updated_at=NOW()
              WHERE id=$1 AND status IN ('queued','sending','sent') RETURNING id`,
            [queue.id, storedJson]
          );
          if (restored) queueRestored = { itemId: restored.id, clientMsgId, runId };
        }
      } else {
        await tx.query(
          `UPDATE code_messages SET context_delivery=$3::jsonb
            WHERE code_session_id=$1 AND client_msg_id=$2 AND context_delivery IS DISTINCT FROM $3::jsonb`,
          [sessionId, clientMsgId, JSON.stringify(delivery)]
        );
        if (queue) await tx.query(
          `UPDATE code_send_queue SET context_delivery=$2::jsonb WHERE id=$1 AND context_delivery IS DISTINCT FROM $2::jsonb`,
          [queue.id, JSON.stringify(delivery)]
        );
      }
      if (delivery.state === 'delivered' && readEvidence.length > 0) {
        await recordContextInjectionEvidence(tx, sessionId, scopeKey, readEvidence);
      }
      const owners = await tx.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' AND status = 'active'");
      return { changed: true as const, ownerIds: owners.map((row) => row.id), queueRestored, blockedRunId, blockedRunParentId };
    }));
    if (!result?.changed) return;
    for (const ownerId of result.ownerIds) {
      this.publishCodeContext(ownerId, { sessionId, scopeKey, change: 'delivery', clientMsgId });
    }
    if (result.queueRestored) {
      this.clientHub.broadcastToRole('owner', 'code.queue.updated', {
        sessionId, itemId: result.queueRestored.itemId, clientMsgId,
        status: 'queued', runId: result.queueRestored.runId, error: null,
      });
    }
    if (result.blockedRunId) {
      await this.hooks.onContextBlockedSubagent?.(result.blockedRunId).catch((error: unknown) => {
        this.logger.warn({ runId: result.blockedRunId, parentSessionId: result.blockedRunParentId,
          errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
        '自动子任务阻断终态后的父会话推进失败');
      });
    }
  }

  /** 收件身份与当前租约一致时才补记送达，旧轮无权移动当前槽位。 */
  private async handleQueueAck(payload: Record<string, unknown>, socket = this.socket): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const frame = readDispatchFrame(payload);
    const socketContext = this.resolveSocketContext(socket);
    if (!UUID_PATTERN.test(sessionId) || !frame?.runId || !frame.clientMsgId || !socketContext) return;
    const { clientMsgId, runId, leaseToken, dispatchSeq } = frame;
    const result = await withCodeSessionDispatch(this.dbContext, sessionId, () => this.dbContext.withTransaction(async (tx) => {
      const slot = await this.lockDispatchSession(tx, sessionId, socket);
      if (!slot) return;
      const queue = await this.lockDispatchQueue(tx, sessionId, clientMsgId);
      const input = await readCodeDispatchInput(tx, sessionId, clientMsgId);
      if (!await this.desktopInputOwnedBySocketTx(tx, socketContext, sessionId, clientMsgId, input)) return;
      if (!queue && leaseToken) return;
      let lateRequeuedAck = false;
      if (queue) {
        if (queue.status === 'sending') {
          if (queue.lease_token !== leaseToken) {
            // 收据查询租约下仍接受原代际迟到回执；已取消/封闭终态与新代际绝不复活。
            const sameGeneration = queue.lease_mode === 'receipt' && input?.dispatch_close_reason === null &&
              input?.dispatch_seq != null && String(input.dispatch_seq) === dispatchSeq &&
              Boolean(input.dispatch_receipt_store_id) &&
              ['call_pending', 'invoked', 'acknowledged'].includes(input.dispatch_transport_state ?? '');
            if (!sameGeneration) return;
          }
        } else if (queue.status === 'queued') {
          const sameGeneration = input?.dispatch_close_reason === null && input?.dispatch_seq != null &&
            String(input.dispatch_seq) === dispatchSeq && Boolean(input.dispatch_receipt_store_id) &&
            ['call_pending', 'invoked', 'acknowledged'].includes(input.dispatch_transport_state ?? '') &&
            (!queue.run_id || queue.run_id === runId) && leaseToken !== null;
          if (!sameGeneration) return;
          lateRequeuedAck = true;
        } else if (queue.status !== 'sent') return;
      }
      const [ackMessageDelivery] = await tx.query<{ context_delivery: unknown }>(
        'SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2',
        [sessionId, clientMsgId]
      );
      const [ackQueueDelivery] = queue ? await tx.query<{ context_delivery: unknown }>(
        'SELECT context_delivery FROM code_send_queue WHERE id=$1', [queue.id]
      ) : [];
      const ackDelivery = readContextDelivery(ackMessageDelivery?.context_delivery) ??
        readContextDelivery(ackQueueDelivery?.context_delivery);
      // 已取消或已用阻断证明关闭原派发后，迟到/乱序的运输收件回执不得重新标 sent。
      if (ackDelivery?.state === 'cancelled' || ackDelivery?.state === 'blocked') return;
      const run = await this.lockDispatchRun(tx, sessionId, runId);
      if ((input?.dispatch_run_id && input.dispatch_run_id !== runId) ||
          (queue?.run_id && queue.run_id !== runId) || (run?.client_msg_id && run.client_msg_id !== clientMsgId)) return;
      const modern = input?.dispatch_transport_state != null && input.dispatch_seq != null;
      let canBind = false;
      let pendingTarget = false;
      if (modern) {
        const seq = String(input.dispatch_seq);
        const currentStore = socketContext.receiptStoreId?.toLowerCase() ?? null;
        const frameStore = typeof payload.receiptStoreId === 'string' ? payload.receiptStoreId.toLowerCase() : null;
        const inputStore = input.dispatch_receipt_store_id?.toLowerCase() ?? null;
        if (!['call_pending', 'invoked', 'acknowledged'].includes(input.dispatch_transport_state!) ||
            (currentStore ? dispatchSeq !== seq || frameStore !== currentStore
              : dispatchSeq != null && dispatchSeq !== seq) ||
            (inputStore && (!currentStore || inputStore !== currentStore)) ||
            (run?.dispatch_seq != null && String(run.dispatch_seq) !== seq) ||
            (queue?.status === 'sending' && !['call_pending', 'invoked'].includes(queue.lease_transport_state ?? ''))) return;
        const ownsSlot = slot.active_dispatch_client_msg_id === clientMsgId && String(slot.active_dispatch_seq) === seq &&
          !input.dispatch_close_reason;
        if (ownsSlot && slot.active_run_id && slot.active_run_id !== runId) return;
        if (ownsSlot && !stopping(slot) && !ACTIVE_CODE_STATUSES.has(slot.status)) return;
        // 待停元组仅用于接收一次真实终态，不能恢复增量写入或启动资格。
        if (ownsSlot && stopping(slot)) {
          if (slot.dispatch_stop_run_id && slot.dispatch_stop_run_id !== runId) return;
          pendingTarget = !run || ACTIVE_CODE_STATUSES.has(run.status);
        }
        canBind = ownsSlot && !stopping(slot) && !RECOVERY_BLOCKED_STATUSES.has(slot.recovery_status ?? '') &&
          (!run || ACTIVE_CODE_STATUSES.has(run.status));
      } else {
        if (dispatchSeq || !queue || (!leaseToken && run?.client_msg_id !== clientMsgId &&
              !(await this.hasHistoricalTerminal(tx, sessionId, runId)))) return;
        canBind = !stopping(slot) && !slot.legacy_dispatch_fenced_at && slot.active_run_id === runId &&
          run?.client_msg_id === clientMsgId && ACTIVE_CODE_STATUSES.has(run.status) && ACTIVE_CODE_STATUSES.has(slot.status);
      }
      const interrupted = canBind && payload.interrupted === true;
      const itemId = queue?.status === 'sending' || lateRequeuedAck
        ? await this.markQueueItemSent(tx, sessionId, clientMsgId, runId)
        : null;
      if (modern) {
        await tx.query(
          `UPDATE code_messages SET dispatch_run_id = COALESCE(dispatch_run_id, $3), dispatch_transport_state = 'acknowledged',
              dispatch_changed_at = NOW(), dispatch_close_reason = CASE WHEN $4::boolean
                THEN COALESCE(dispatch_close_reason, 'interrupted') ELSE dispatch_close_reason END
            WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, clientMsgId, runId, interrupted]
        );
      }
      if (!run) {
        await tx.query(
          `INSERT INTO code_turn_runs (code_session_id, worker_node_id, run_id, client_msg_id, status, dispatch_seq, ended_at)
           VALUES ($1, $2, $3, $4, $5::text, $6,
             CASE WHEN $5::text = 'running' THEN NULL ELSE NOW() END)`,
          [sessionId, slot.worker_node_id, runId, clientMsgId, interrupted ? 'interrupted' : canBind || pendingTarget ? 'running' : 'superseded',
            modern ? input.dispatch_seq : null]
        );
      }
      if (interrupted) {
        await closeActiveCodeDispatch(tx, sessionId, 'interrupted');
        await tx.query(
          `UPDATE code_sessions SET status = 'interrupted_offline',
              legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
              recovery_batch = recovery_batch + 1,
              recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
              updated_at = NOW() WHERE id = $1`, [sessionId]
        );
        await tx.query('INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, \'system\', $2)',
          [sessionId, OFFLINE_INTERRUPT_NOTICE]);
      } else if (pendingTarget) {
        await tx.query('UPDATE code_sessions SET dispatch_stop_run_id = $2, active_run_id = $2, updated_at = NOW() WHERE id = $1', [sessionId, runId]);
      } else if (canBind && !slot.active_run_id) {
        await tx.query('UPDATE code_sessions SET active_run_id = $2, updated_at = NOW() WHERE id = $1', [sessionId, runId]);
      }
      const batched = await withAttentionWriteBatch(tx, async () => {
        if (interrupted) {
          await invalidatePendingAttentionSources(tx, sessionId, 'offline');
          await recordRunAttention(tx, sessionId, 'disconnected', {
            dispatchSeq: modern ? input.dispatch_seq : null, runId,
          });
        }
      });
      return { itemId, interrupted, retired: !canBind, attention: batched.change };
    }));
    this.publishCodeAttention(result?.attention);
    if (result?.itemId) this.broadcastQueueSent(sessionId, result.itemId, clientMsgId, runId);
    if (result?.interrupted) {
      this.clearTurnBuffer(`${sessionId}:${runId}`);
      this.clientHub.broadcastToRole('owner', 'code.session.status', { sessionId, status: 'interrupted_offline' });
    }
    if (result?.retired && result.itemId) await this.hooks.onCodeTerminalProcessed?.(sessionId);
  }

  private async hasHistoricalTerminal(tx: DbTx, sessionId: string, runId: string): Promise<boolean> {
    const [terminal] = await tx.query(
      `SELECT seq FROM code_session_events WHERE code_session_id = $1 AND run_id = $2 AND run_id IS NOT NULL
          AND kind IN ('done','error') AND payload->>'terminalApplied' = 'true' ORDER BY seq DESC LIMIT 1`,
      [sessionId, runId]
    );
    return Boolean(terminal);
  }

  private async handleQueueReceiptResult(payload: Record<string, unknown>, socket: WebSocket): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const frame = readDispatchFrame(payload);
    const socketContext = this.resolveSocketContext(socket);
    const receiptStore = socketContext?.receiptStoreId?.toLowerCase() ?? null;
    if (!UUID_PATTERN.test(sessionId) || !frame?.clientMsgId || payload.found !== false ||
        !socketContext || !receiptStore || String(payload.receiptStoreId ?? '').toLowerCase() !== receiptStore) return;
    const { clientMsgId, leaseToken, dispatchSeq } = frame;
    const reason = '目标电脑没有此任务的接收记录，执行结果未知';
    const result = await withCodeSessionDispatch(this.dbContext, sessionId, () => this.dbContext.withTransaction(async (tx) => {
      const slot = await this.lockDispatchSession(tx, sessionId, socket);
      if (!slot) return;
      const queue = await this.lockDispatchQueue(tx, sessionId, clientMsgId);
      if (queue && (queue.status !== 'sending' || queue.lease_mode !== 'receipt' || queue.lease_token !== leaseToken ||
          !['call_pending', 'invoked'].includes(queue.lease_transport_state ?? ''))) return;
      if (!queue && leaseToken) return;
      const input = await readCodeDispatchInput(tx, sessionId, clientMsgId);
      if (!await this.desktopInputOwnedBySocketTx(tx, socketContext, sessionId, clientMsgId, input)) return;
      if (input?.dispatch_seq != null && String(input.dispatch_seq) !== dispatchSeq) return;
      if (input?.dispatch_receipt_store_id &&
          input.dispatch_receipt_store_id.toLowerCase() !== receiptStore) return;
      if (!queue && (!input || !['call_pending', 'invoked'].includes(input.dispatch_transport_state ?? '') ||
          input.dispatch_receipt_store_id?.toLowerCase() !== receiptStore || input.dispatch_close_reason)) return;
      if (queue) await tx.query(
        `UPDATE code_send_queue SET status = 'canceled', error = $2, last_error = $2, lease_token = NULL,
            lease_mode = NULL, lease_transport_state = NULL, updated_at = NOW() WHERE id = $1`, [queue.id, reason]
      );
      let deliveryUnknown: { scopeKey: string } | null = null;
      {
        let rawSnapshot = input?.context_exclusion_snapshot;
        if (rawSnapshot == null && queue) {
          const [queueSnapshot] = await tx.query<{ context_exclusion_snapshot: unknown }>(
            'SELECT context_exclusion_snapshot FROM code_send_queue WHERE id=$1', [queue.id]
          );
          rawSnapshot = queueSnapshot?.context_exclusion_snapshot;
        }
        const snapshot = ContextExclusionSnapshotSchema.safeParse(rawSnapshot);
        if (snapshot.success && contextExclusionIds(snapshot.data).length) {
          const [messageRow] = input ? await tx.query<{ context_delivery: unknown }>(
            'SELECT context_delivery FROM code_messages WHERE code_session_id=$1 AND client_msg_id=$2', [sessionId, clientMsgId]
          ) : [];
          const [queueRow] = queue ? await tx.query<{ context_delivery: unknown }>(
            'SELECT context_delivery FROM code_send_queue WHERE id=$1', [queue.id]
          ) : [];
          const existing = readContextDelivery(messageRow?.context_delivery) ?? readContextDelivery(queueRow?.context_delivery);
          const unknown = unknownContextDelivery(clientMsgId, snapshot.data, existing);
          if (unknown && (!existing || existing.state === 'pending')) {
            await tx.query('UPDATE code_messages SET context_delivery=$3::jsonb WHERE code_session_id=$1 AND client_msg_id=$2',
              [sessionId, clientMsgId, JSON.stringify(unknown)]);
            await tx.query('UPDATE code_send_queue SET context_delivery=$3::jsonb WHERE code_session_id=$1 AND client_msg_id=$2',
              [sessionId, clientMsgId, JSON.stringify(unknown)]);
            deliveryUnknown = { scopeKey: snapshot.data.scopeKey };
          }
        }
      }
      const interrupted = slot.active_dispatch_client_msg_id === clientMsgId && !stopping(slot);
      if (interrupted) {
        await closeActiveCodeDispatch(tx, sessionId, 'interrupted');
        await tx.query(
          `UPDATE code_sessions SET status = 'interrupted_offline', legacy_dispatch_fenced_at = COALESCE(legacy_dispatch_fenced_at, NOW()),
             recovery_batch = recovery_batch + 1,
             recovery_status = CASE WHEN external_session_ref IS NOT NULL THEN 'pending' ELSE recovery_status END,
             updated_at = NOW() WHERE id = $1`, [sessionId]
        );
      } else if (input) {
        await tx.query(`UPDATE code_messages SET dispatch_close_reason = COALESCE(dispatch_close_reason, 'canceled'),
         dispatch_changed_at = NOW() WHERE code_session_id = $1 AND client_msg_id = $2`, [sessionId, clientMsgId]);
      }
      await tx.query('INSERT INTO code_messages (code_session_id, sender_type, content) VALUES ($1, \'system\', $2)',
        [sessionId, reason]);
      const batched = await withAttentionWriteBatch(tx, async () => {
        if (interrupted) {
          await invalidatePendingAttentionSources(tx, sessionId, 'offline');
          await recordRunAttention(tx, sessionId, 'disconnected', {
            dispatchSeq: slot.active_dispatch_seq, runId: slot.active_run_id,
          });
        }
      });
      return { queueId: queue?.id, interrupted, attention: batched.change, deliveryUnknown };
    }));
    this.publishCodeAttention(result?.attention);
    if (result?.deliveryUnknown) {
      await this.publishContextDeliveryChanged(sessionId, result.deliveryUnknown.scopeKey, clientMsgId);
    }
    if (result?.queueId) this.clientHub.broadcastToRole('owner', 'code.queue.updated', {
      sessionId, itemId: result.queueId, clientMsgId, status: 'canceled', error: reason,
    });
    if (result?.interrupted) this.clientHub.broadcastToRole('owner', 'code.session.status', {
      sessionId, status: 'interrupted_offline',
    });
    if (result?.interrupted) await this.hooks.onCodeDispatchInterrupted?.(sessionId);
    if (result) await this.hooks.onCodeTerminalProcessed?.(sessionId);
  }

  private async handleAbortAck(payload: Record<string, unknown>, socket: WebSocket): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const stopEpoch = readDispatchVersion(payload.stopEpoch);
    const frame = readDispatchFrame(payload);
    const socketContext = this.resolveSocketContext(socket);
    if (!UUID_PATTERN.test(sessionId) || !stopEpoch || !frame || !socketContext ||
        !socketContext.receiptStoreId || payload.receiptStoreId !== socketContext.receiptStoreId) return;
    await withCodeSessionDispatch(this.dbContext, sessionId, async () => {
      const settled = await this.dbContext.withTransaction(async (tx) => {
        const currentContext = this.resolveSocketContext(socket);
        if (!currentContext || payload.receiptStoreId !== currentContext.receiptStoreId) return false;
        const slot = await this.lockDispatchSession(tx, sessionId, socket);
        if (!slot) {
          await confirmRevokedSessionStop(tx, currentContext.nodeId, sessionId, stopEpoch, frame.runId);
          return false;
        }
        return settleCodeStop(tx, sessionId, stopEpoch, frame.runId);
      });
      if (settled) this.notifyStopConfirmed(sessionId);
    });
  }

  private notifyStopConfirmed(sessionId: string): void {
    this.clearCodeSessionBuffers(sessionId);
    const onConfirmed = this.hooks.onCodeStopConfirmed ?? this.hooks.onCodeTerminalProcessed;
    void onConfirmed?.(sessionId).catch((error: unknown) => {
      this.logger.warn({ sessionId, errorDetail: redactSensitiveText(error instanceof Error ? error.message : String(error)) },
        '停止确认后的会话对账失败');
    });
  }

  /** 调用方已在会话锁下校验原轮身份和租约。流证据也能结清已重新领取的同一轮。 */
  private async markQueueItemSent(tx: DbTx, sessionId: string, clientMsgId: string, runId: string | null): Promise<string | null> {
    const [item] = await tx.query<{ id: string }>(
      `UPDATE code_send_queue SET status = 'sent', worker_ack_at = NOW(), run_id = COALESCE(run_id, $3),
          lease_token = NULL, lease_mode = NULL, lease_transport_state = NULL, updated_at = NOW()
        WHERE code_session_id = $1 AND client_msg_id = $2 AND (status = 'sending' OR (status = 'queued' AND attempts > 0))
          AND (run_id IS NULL OR run_id = $3)
          AND NOT EXISTS (SELECT 1 FROM code_messages m WHERE m.code_session_id = $1 AND m.client_msg_id = $2
            AND (m.dispatch_close_reason IN ('canceled','aborted','blocked')
              OR m.context_delivery->>'state' IN ('blocked','cancelled')))
        RETURNING id`, [sessionId, clientMsgId, runId]
    );
    if (!item) return null;
    if (clientMsgId.startsWith('subagent-wake:')) await tx.query(
      `UPDATE code_sessions SET wake_delivered_at = COALESCE(wake_delivered_at, NOW()), updated_at = NOW()
         WHERE id = $1 AND wake_client_msg_id = $2 AND wake_delivered_at IS NULL`, [sessionId, clientMsgId]
    );
    return item.id;
  }

  private broadcastQueueSent(
    sessionId: string,
    itemId: string,
    clientMsgId: string,
    runId: string | null
  ): void {
    this.clientHub.broadcastToRole('owner', 'code.queue.updated', {
      sessionId,
      itemId,
      clientMsgId,
      status: 'sent',
      runId,
    });
  }

  /** M1 S7：Worker 确认收到审批决议，更新下发回执并广播 */
  private async handleApprovalAck(
    payload: Record<string, unknown>, socket = this.socket
  ): Promise<void> {
    const workerReqId = String(payload.workerReqId ?? '');
    if (!workerReqId) return;
    const receivedAt =
      typeof payload.receivedAt === 'string'
        ? payload.receivedAt
        : new Date().toISOString();
    const [approval] = await this.dbContext.query<{ code_session_id: string }>(
      'SELECT code_session_id FROM code_approvals WHERE worker_req_id = $1', [workerReqId]);
    if (!approval) return;
    const rows = await withCodeSessionDispatch(this.dbContext, approval.code_session_id, () => this.dbContext.withTransaction(async (tx) => {
      if (!(await this.lockDispatchSession(tx, approval.code_session_id, socket))) return [];
      return tx.query<{ id: string; code_session_id: string }>(
        `UPDATE code_approvals SET delivery_status = 'received', received_at = $3
           WHERE worker_req_id = $1 AND code_session_id = $2 AND status <> 'pending'
           RETURNING id, code_session_id`, [workerReqId, approval.code_session_id, receivedAt]);
    }));
    const row = rows[0];
    if (!row) return;
    this.clientHub.broadcastToRole('owner', 'code.approval.delivery', {
      approvalId: row.id,
      codeSessionId: row.code_session_id,
      deliveryStatus: 'received',
      receivedAt,
    });
  }

  /** M1 S6：Worker 报告工具调用撤回，关闭待决审批并广播 */
  private async handleApprovalWithdrawn(
    payload: Record<string, unknown>, socket = this.socket
  ): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const workerReqId = String(payload.workerReqId ?? '');
    if (!sessionId || !workerReqId) return;
    const reason =
      typeof payload.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim().slice(0, 500)
        : '工具调用已撤回';
    // 撤回与紧随其后的轮次终态按会话入队，避免查询审批时终态先关闭活动槽。
    const result = await this.withCurrentCodeFrame(sessionId, payload, socket, () => this.dbContext.withTransaction(async (tx) => {
      const slot = await lockCodeDispatchSlot(tx, sessionId);
      if (!slot || slot.archived_at) return { rows: [], attention: undefined };
      // 有效当轮身份也必须匹配统一原单资格；截止点前旧 pending 保持真实状态且不广播。
      const rows = await tx.query<{ id: string; code_session_id: string }>(`UPDATE code_approvals a
          SET status = 'withdrawn', delivery_status = 'received',
              closed_reason = $3, received_at = NOW(), decided_at = NOW()
        FROM code_sessions s
        JOIN authorized_projects p ON p.id = s.project_id
        WHERE a.worker_req_id = $1 AND a.code_session_id = $2 AND s.id = a.code_session_id
          AND ${sourceActivitySql('s', 'a')}
        RETURNING a.id, a.code_session_id`,
        [workerReqId, sessionId, reason]);
      // 重复撤回、旧键、迟到或未改行时零副作用；确行变更时先整理会话等待态，再结清收件箱原单。
      if (!rows.length) return { rows: [], attention: undefined };
      await reconcileStaleWaitingStateTx(tx, slot);
      const attention = await settlePendingAttention(tx, sessionId, { approvalIds: rows.map(({ id }) => id) }, 'source_invalid');
      return { rows, attention };
    }));
    this.publishCodeAttention(result?.attention);
    for (const row of result?.rows ?? []) {
      this.clientHub.broadcastToRole('owner', 'code.approval.resolved', {
        approvalId: row.id,
        codeSessionId: row.code_session_id,
        status: 'withdrawn',
        reason,
      });
    }
  }

  private async handleQuestionRequested(
    payload: Record<string, unknown>, socket = this.socket
  ): Promise<void> {
    if (this.closed) return;
    const sessionId = String(payload.sessionId ?? '');
    const reqId = String(payload.reqId ?? '');
    const title = String(payload.title ?? '').slice(0, 2000);
    if (!sessionId || !reqId || !title) return;
    const questions = Array.isArray(payload.questions)
      ? (payload.questions as WorkerQuestionInbound['questions'])
      : [];
    const responseMode =
      payload.responseMode === 'followup' ? 'followup' : 'blocking';
    const notify = await this.withCurrentCodeFrame(sessionId, payload, socket, () => this.hooks.onQuestionRequested?.({
      sessionId,
      reqId,
      title,
      questions,
      responseMode,
    }));
    if (notify) await notify();
  }

  /** S1：原生会话 ID 首次取得后尽早保存，Worker 重启时按此续接 */
  private async handleSessionRef(payload: Record<string, unknown>, socket = this.socket): Promise<void> {
    if (this.closed) return;
    const sessionId = String(payload.sessionId ?? '');
    const externalSessionRef = String(payload.externalSessionRef ?? '').slice(
      0,
      128
    );
    if (!sessionId || !externalSessionRef) return;
    const rows = await this.withCurrentCodeFrame(sessionId, payload, socket, () => this.dbContext.query<{ id: string }>(
      `UPDATE code_sessions
       SET external_session_ref = $2, updated_at = NOW()
       WHERE id = $1
         AND (external_session_ref IS NULL OR external_session_ref = $2)
         AND status NOT IN ('aborted', 'interrupted_offline') RETURNING id`,
      [sessionId, externalSessionRef]
    ));
    if (!rows?.length) return;
    this.clientHub.broadcastToRole('owner', 'code.session_ref', {
      sessionId,
      externalSessionRef,
    });
  }

  /** B2-4：记录会话所属 provider 账号指纹（哈希），供恢复时校验 */
  private async handleSessionAccount(
    payload: Record<string, unknown>, socket = this.socket
  ): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const accountHash = String(payload.accountHash ?? '').slice(0, 128);
    if (!sessionId || !accountHash) return;
    await this.withCurrentCodeFrame(sessionId, payload, socket, () => this.dbContext.query(
      `UPDATE code_sessions
         SET recovery_account_hash = $2, updated_at = NOW()
       WHERE id = $1`,
      [sessionId, accountHash]
    ));
  }
}
