/**
 * 主力电脑反向长连网关（apps/server /ws/worker）
 * 职责：
 * 1) 使用固定时间对比校验 X-Worker-Token 认证，拒绝未授权接入；
 * 2) 维护单机在线状态、7 大外部助手快照与 45s 心跳超时检测；
 * 3) 断线或超时瞬间将全部 running/waiting_approval 会话与挂起审批标记为 interrupted_offline，
 *    并仅向 role==='owner' 推送 worker.status / code.stream / code.approval.* 事件（严禁向普通家人暴露）。
 */
import crypto from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import {
  CODE_AGENT_DISPLAY_NAMES,
  CODE_AGENT_IDS,
  ErrorCode,
  redactSensitiveText,
  type CodeAgentCapabilitiesDto,
  type CodeAgentActivityDto,
  type CodeAgentId,
  type CodeAgentStatusDto,
  type CodeMessageEventItem,
  type CodeStreamEventDto,
  type CodeStreamEventKind,
  type CodeToolMeta,
} from '@nbot/shared';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import { bindQueuedRun, isRetiredCodeRun, resetIdleAfterQueueDispatch, retireReplacedCodeRuns } from '../services/codeTurnContext.js';
import type { ClientHub } from './clientHub.js';

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_WORKER_GRACE_MS = 90_000;
const MIN_WORKER_GRACE_MS = 60_000;
const MAX_WORKER_GRACE_MS = 120_000;
const RPC_TIMEOUT_MS = 20_000;
const MAX_STREAM_BUFFER_BYTES = 512 * 1024;
const MAX_EVENT_TEXT_BYTES = 64 * 1024;
const MAX_EVENT_DIFF_BYTES = 256 * 1024;
const MAX_SUMMARY_DETAIL_BYTES = 8 * 1024;
const WORKFLOW_PREAMBLE_MARKER = '【NBot 内置编程工作流运行时指令';
const WORKFLOW_USER_TASK_MARKER = '【主人原始任务指令】';
const OFFLINE_INTERRUPT_NOTICE =
  '因开发电脑离线已中断，请检查本地改动后决定是否重试';

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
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
  onApprovalRequested?: (req: WorkerApprovalInbound) => Promise<void>;
  /** S10 注册：主力电脑离线时同步将 pending 审批置为 interrupted_offline */
  onWorkerOffline?: (nodeId: string | null) => Promise<void>;
  /** S3 注册：收到原生结构化提问时落库并广播提问卡 */
  onQuestionRequested?: (req: WorkerQuestionInbound) => Promise<void>;
  /** B2-5 注册：轮次终态落库并广播后，自动派发下一条排队消息 */
  onTurnTerminal?: (
    sessionId: string,
    kind: 'done' | 'error',
    clientMsgId?: string | null,
    terminalRunId?: string | null
  ) => Promise<void>;
  /** Worker 上线后先完成原生会话和编排对账。 */
  onWorkerOnline?: () => Promise<void>;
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
      reason: item?.reason ?? (item?.ready ? undefined : '主力电脑离线或未就绪'),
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

export class WorkerHub {
  private readonly dbContext: DbContext;
  private readonly clientHub: ClientHub;
  private readonly logger: FastifyBaseLogger;
  private readonly expectedToken: string;
  private readonly heartbeatTimeoutMs: number;
  public readonly hooks: WorkerHubHooks = {};

  private socket: WebSocket | null = null;
  private reconcilingSocket: WebSocket | null = null;
  private activeReconcileSocket: WebSocket | null = null;
  private nodeId: string | null = null;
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
      text: string;
      events: CodeMessageEventItem[];
      /** 上一条事件类型：text 不写入 events，但会打断 thought 合并 */
      lastKind?: CodeStreamEventKind;
    }
  >();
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
  }) {
    this.dbContext = options.dbContext;
    this.clientHub = options.clientHub;
    this.logger = options.logger;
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

  public isOnline(): boolean {
    return this.online && this.socket !== null && this.socket.readyState === 1;
  }

  /** 自动派发须等本次连接的恢复与编排对账完成。 */
  public isQueueDispatchReady(): boolean {
    return this.isOnline() && this.reconcilingSocket !== this.socket;
  }

  /** 定期对账可重试未完成的上线对账，RPC 正在执行时共享原请求。 */
  public retryWorkerReconcile(): void {
    const socket = this.socket;
    if (socket && this.isOnline() && this.reconcilingSocket === socket && this.activeReconcileSocket !== socket) {
      void this.reconcileWorkerConnection(socket);
    }
  }

  public getActiveNodeId(): string | null {
    return this.nodeId;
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
          void this.handleWorkerHello(socket, msg.payload).catch((err) => {
            if (this.activeReconcileSocket === socket) this.activeReconcileSocket = null;
            this.logger.warn(
              { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
              'Worker 上线登记失败'
            );
            socket.close(1011, 'Worker registration failed');
          });
          return;
        }

        if (!authed) {
          clearTimeout(authTimer);
          socket.close(4001, 'Worker unauthenticated');
          return;
        }

        if (msg.type === 'worker.heartbeat' && msg.payload) {
          void this.handleWorkerHeartbeat(socket, msg.payload);
          return;
        }

        if (msg.type === 'agent.activity' && msg.payload) {
          this.handleAgentActivity(msg.payload);
          return;
        }

        if (msg.type === 'code.stream' && msg.payload) {
          void this.handleCodeStream(msg.payload).catch((err) => {
            this.logger.warn(
              { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
              'Worker 流事件落库失败'
            );
          });
          return;
        }

        if (msg.type === 'code.approval.requested' && msg.payload) {
          void this.handleApprovalRequested(msg.payload);
          return;
        }

        if (msg.type === 'code.approval_ack' && msg.payload) {
          void this.handleApprovalAck(msg.payload);
          return;
        }

        if (msg.type === 'code.approval.withdrawn' && msg.payload) {
          void this.handleApprovalWithdrawn(msg.payload);
          return;
        }

        if (msg.type === 'code.queue_ack' && msg.payload) {
          void this.handleQueueAck(msg.payload).catch((err) => {
            this.logger.warn(
              { err: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
              'Worker 队列回执落库失败'
            );
          });
          return;
        }

        if (msg.type === 'code.question.requested' && msg.payload) {
          void this.handleQuestionRequested(msg.payload);
          return;
        }

        if (msg.type === 'code.session_ref' && msg.payload) {
          void this.handleSessionRef(msg.payload);
          return;
        }

        if (msg.type === 'code.session_account' && msg.payload) {
          void this.handleSessionAccount(msg.payload);
          return;
        }

        if (msg.type === 'rpc.response' && msg.reqId) {
          const pending = this.pendingRpcs.get(msg.reqId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(msg.reqId);
            if (msg.ok) {
              pending.resolve(msg.data);
            } else {
              pending.reject(new Error(msg.error || 'Worker RPC failed'));
            }
          }
        }
      });

      socket.once('close', () => {
        clearTimeout(authTimer);
        if (this.socket === socket || this.socket === null) {
          this.handleWorkerDisconnect('socket_closed');
        }
      });
    });
  }

  /** 向在线本地 Worker 发送单向控制命令 */
  public sendToWorker(type: string, payload: Record<string, unknown>): void {
    if (!this.isOnline() || !this.socket) {
      throw new AppError({
        statusCode: 409,
        code: ErrorCode.WORKER_OFFLINE,
        message: 'Primary development worker is offline',
        userMessage: '主力电脑离线，请先开机连接',
      });
    }
    this.socket.send(JSON.stringify({ type, payload }));
  }

  /** 向在线本地 Worker 发起带超时的 RPC 请求（工作流刷新/安全接入等） */
  public callWorkerRpc<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS
  ): Promise<T> {
    if (!this.isOnline() || !this.socket) {
      return Promise.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: 'Primary development worker is offline',
          userMessage: '主力电脑离线，请先开机连接',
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
            userMessage: '主力电脑响应超时，请确认开发电脑在线后重试',
          })
        );
      }, timeoutMs);

      this.pendingRpcs.set(reqId, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.socket!.send(JSON.stringify({ type: 'rpc.request', reqId, method, params }));
    });
  }

  /** 停机清理 */
  public close(): void {
    this.closed = true;
    this.clearReconnectTimer();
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
    this.online = false;
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    const interval = Math.min(Math.max(Math.floor(this.heartbeatTimeoutMs / 3), 200), 10_000);
    this.watchdogTimer = setInterval(() => {
      if (this.closed || !this.online) return;
      this.sweepStaleAgentActivities();
      if (Date.now() - this.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        this.logger.warn('主力电脑心跳超时，先进入重连宽限，宽限后再判定离线');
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
    payload: Record<string, unknown>
  ): Promise<void> {
    if (this.closed) return;
    // 若存在旧连接，先和平关闭避免双连接并存
    this.reconcilingSocket = socket;
    this.activeReconcileSocket = socket;
    if (this.socket && this.socket !== socket && this.socket.readyState === 1) {
      const prev = this.socket;
      this.socket = socket;
      prev.close(4009, 'Replaced by new worker connection');
    } else {
      this.socket = socket;
    }

    const nodeKey = String(payload.nodeKey ?? 'primary-pc').slice(0, 64);
    const installId =
      typeof payload.installId === 'string' && payload.installId.trim()
        ? payload.installId.trim().slice(0, 64)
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
               OR (node_key = $2 AND install_id IS NULL)
            ORDER BY (install_id IS NOT NULL) DESC, last_seen_at DESC NULLS LAST
            LIMIT 1`
        : `SELECT id, agents_status FROM worker_nodes
            WHERE node_key = $1
            ORDER BY (install_id IS NULL) DESC, last_seen_at DESC NULLS LAST
            LIMIT 1`,
      installId ? [installId, nodeKey] : [nodeKey]
    );
    const previousAgents =
      this.lastAgentsStatus ??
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

    this.nodeKey = nodeKey;
    this.online = true;
    this.connectionState = 'online';
    this.clearReconnectTimer();
    this.lastHeartbeatAt = Date.now();
    this.lastAgentsStatus = agents;

    // M1 S11：按 installId 识别安装；旧 Worker 无 installId 时兼容认领/复用同一 node_key 行。
    const nodeId = await this.dbContext.withTransaction(async (tx) => {
      let targetId: string | null = null;
      if (installId) {
        const byInstall = await tx.query<{ id: string }>(
          `SELECT id FROM worker_nodes WHERE install_id = $1 LIMIT 1`,
          [installId]
        );
        targetId = byInstall[0]?.id ?? null;
        if (!targetId) {
          const legacy = await tx.query<{ id: string }>(
            `SELECT id FROM worker_nodes
              WHERE node_key = $1 AND install_id IS NULL
              ORDER BY last_seen_at DESC NULLS LAST
              LIMIT 1`,
            [nodeKey]
          );
          targetId = legacy[0]?.id ?? null;
        }
      } else {
        const sameKey = await tx.query<{ id: string }>(
          `SELECT id FROM worker_nodes
            WHERE node_key = $1
            ORDER BY (install_id IS NULL) DESC, last_seen_at DESC NULLS LAST
            LIMIT 1`,
          [nodeKey]
        );
        targetId = sameKey[0]?.id ?? null;
      }

      if (targetId) {
        await tx.query(
          `UPDATE worker_nodes
              SET install_id = COALESCE(install_id, $2),
                  hostname = $3,
                  platform = $4,
                  online = TRUE,
                  agents_status = $5::jsonb,
                  last_seen_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [targetId, installId, hostname, platform, JSON.stringify(agents)]
        );
        return targetId;
      }

      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO worker_nodes
           (node_key, install_id, hostname, platform, online, agents_status, last_seen_at, updated_at)
         VALUES ($1, $2, $3, $4, TRUE, $5::jsonb, NOW(), NOW())
         RETURNING id`,
        [nodeKey, installId, hostname, platform, JSON.stringify(agents)]
      );
      return inserted[0].id;
    });
    this.agentActivities.clear();
    this.nodeId = nodeId;

    // 写库后复核 socket 仍为当前活跃连接，防止握手瞬间断连误报在线
    if (this.closed || this.socket !== socket || socket.readyState !== 1) {
      return;
    }

    // 同步云端已落库的离线授权目录至本机 PathGuard（与本机初始白名单取并集，避免离线新增目录派活被拒）
    const dbProjRows = await this.dbContext.query<{ abs_path: string }>(
      `SELECT abs_path FROM authorized_projects WHERE worker_node_id = $1
       UNION
       SELECT s.worktree_path AS abs_path
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE p.worker_node_id = $1
          AND s.worktree_path IS NOT NULL
          AND s.worktree_status NOT IN ('removed', 'failed')`,
      [this.nodeId]
    );
    if (dbProjRows.length > 0 && this.socket === socket && socket.readyState === 1) {
      const workerInitDirs = Array.isArray(payload.authorizedDirs)
        ? payload.authorizedDirs.filter((d): d is string => typeof d === 'string')
        : [];
      const mergedDirs = Array.from(
        new Set([...workerInitDirs, ...dbProjRows.map((r) => r.abs_path)])
      );
      void this.callWorkerRpc('projects.sync_dirs', {
        authorizedDirs: mergedDirs,
      }).catch(() => undefined);
    }

    // M1 S3：宽限已超时的会话在 Worker 重连后取消，避免“Hub 已标中断、Worker 还在跑”。
    if (this.nodeId && this.socket === socket && socket.readyState === 1) {
      const staleRows = await this.dbContext.query<{ id: string }>(
        `SELECT s.id
           FROM code_sessions s
           JOIN authorized_projects p ON p.id = s.project_id
          WHERE p.worker_node_id = $1
            AND s.status = 'interrupted_offline'
          ORDER BY s.updated_at DESC
          LIMIT 50`,
        [this.nodeId]
      );
      for (const row of staleRows) {
        try {
          this.sendToWorker('code.abort_session', { sessionId: row.id });
        } catch {
          // 刚重连瞬间再次掉线时忽略，下一次重连继续对账
        }
      }
    }

    // R1：Worker 报告旧进程停止失败的会话 → 阻断恢复，直到进程确认退出
    const blockedSessions = Array.isArray(payload.blockedSessions)
      ? payload.blockedSessions
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 50)
      : [];
    if (
      blockedSessions.length > 0 &&
      this.nodeId &&
      this.socket === socket &&
      socket.readyState === 1
    ) {
      await this.dbContext
        .query(
          `UPDATE code_sessions s
              SET recovery_status = 'recovery_blocked',
                  recovery_error = '上次遗留的外部助手进程尚未确认退出',
                  recovery_checked_at = NOW(), updated_at = NOW()
             FROM authorized_projects p
            WHERE p.id = s.project_id
              AND p.worker_node_id = $2
              AND s.id = ANY($1::uuid[])
              AND s.recovery_status <> 'reset_required'`,
          [blockedSessions, this.nodeId]
        )
        .catch(() => undefined);
    }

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
  }

  /** 恢复阶段保留 RPC 连通，只暂停自动队列派发。 */
  private async reconcileWorkerConnection(socket: WebSocket): Promise<void> {
    if (this.socket !== socket) return;
    this.reconcilingSocket = socket;
    this.activeReconcileSocket = socket;
    try {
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
         SET online = TRUE, agents_status = $1::jsonb, last_seen_at = NOW(), updated_at = NOW()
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
      void this.handleWorkerOffline(reason, { wasOnline });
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

  /** 断线瞬间拒绝所有未完成 RPC，避免调用方一直等到超时 */
  private rejectPendingRpcs(reason: string): void {
    for (const [reqId, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: `Worker disconnected (${reason})`,
          userMessage: '主力电脑连接中断，正在尝试重连',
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

    try {
      if (this.nodeId) {
        await this.dbContext.query(
          `UPDATE worker_nodes SET online = FALSE, updated_at = NOW() WHERE id = $1`,
          [this.nodeId]
        );
      }

      const interrupted = await this.dbContext.query<{ id: string }>(
        `UPDATE code_sessions s
            SET status = 'interrupted_offline',
                active_run_id = NULL,
                active_dispatch_seq = NULL,
                recovery_status = CASE
                  WHEN s.external_session_ref IS NOT NULL THEN 'pending'
                  ELSE s.recovery_status
                END,
                recovery_error = CASE
                  WHEN s.external_session_ref IS NOT NULL THEN NULL
                  ELSE s.recovery_error
                END,
                recovery_batch = CASE
                  WHEN s.external_session_ref IS NOT NULL THEN s.recovery_batch + 1
                  ELSE s.recovery_batch
                END,
                updated_at = NOW()
           FROM authorized_projects p
          WHERE p.id = s.project_id
            AND p.worker_node_id = $1
            AND s.archived_at IS NULL
            AND s.status IN ('running', 'waiting_approval', 'waiting_subagent')
          RETURNING s.id`,
        [this.nodeId]
      );

      if (interrupted.length > 0) {
        await this.dbContext
          .query(
            `UPDATE code_turn_runs
                SET status = 'interrupted', ended_at = NOW()
              WHERE code_session_id = ANY($1::uuid[])
                AND status IN ('running', 'waiting_approval', 'waiting_question')`,
            [interrupted.map((row) => row.id)]
          )
          .catch(() => undefined);
      }

      for (const row of interrupted) {
        this.sessionBuffers.delete(row.id);
        for (const key of this.hubStreamOffsets.keys()) {
          if (key.startsWith(`${row.id}:`)) this.hubStreamOffsets.delete(key);
        }
        await this.dbContext.query(
          `INSERT INTO code_messages (code_session_id, sender_type, content)
           VALUES ($1, 'system', $2)`,
          [row.id, OFFLINE_INTERRUPT_NOTICE]
        );
        this.clientHub.broadcastToRole('owner', 'code.stream', {
          sessionId: row.id,
          kind: 'error',
          status: 'interrupted_offline',
          content: OFFLINE_INTERRUPT_NOTICE,
        });
      }

      await this.hooks.onWorkerOffline?.(this.nodeId);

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
        '处理主力电脑离线兜底异常'
      );
    }
  }

  /** E-B06：事件确认回执；重复帧也只补发确认，不重复执行业务副作用 */
  private sendStreamAck(sessionId: string, eventId: string, seq: number): void {
    if (!this.socket || this.socket.readyState !== 1) return;
    try {
      this.socket.send(
        JSON.stringify({
          type: 'code.stream_ack',
          payload: { sessionId, eventId, seq },
        })
      );
    } catch {
      // ACK 失败由 Worker 重连后重发，同一 eventId 幂等
    }
  }

  private async handleCodeStream(payload: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const sessionId = String(payload.sessionId ?? '');
    if (!sessionId) return;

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
      : 'tool_call';
    const rawContent = String(payload.content ?? '');
    const eventId =
      typeof payload.eventId === 'string' && payload.eventId.trim()
        ? payload.eventId.trim().slice(0, 128)
        : `hub-${crypto.randomUUID()}`;
    const timestamp = new Date().toISOString();
    const isTerminal = kind === 'done' || kind === 'error';
    // E-B06：已入库事件只补发确认，绝不再走消息写入/状态推进/后续派发。
    // 在改内存缓冲前先查重，避免重放帧污染本轮正文。
    const duplicate = await this.dbContext.query<{ seq: string | number }>(
      `SELECT seq FROM code_session_events
        WHERE code_session_id = $1 AND event_id = $2`,
      [sessionId, eventId]
    );
    if (duplicate[0]) {
      this.sendStreamAck(sessionId, eventId, Number(duplicate[0].seq));
      return;
    }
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
    const runId =
      typeof payload.runId === 'string'
        ? payload.runId.slice(0, 128)
        : null;
    const clientMsgId = typeof payload.clientMsgId === 'string' ? payload.clientMsgId.slice(0, 64) : null;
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

    let buf = this.sessionBuffers.get(sessionId);
    if (!buf) {
      buf = { text: '', events: [] };
      this.sessionBuffers.set(sessionId, buf);
    }
    const previousKind = buf.lastKind;
    const capped = capStreamContent(redactSensitiveText(content), kind, toolKind);
    const contentKind = detectContentKind(capped.text);
    const previewText =
      contentKind === 'text'
        ? capped.text
        : '[二进制/UTF-16 输出，已按附件处理]';
    // Worker offset 基于原始 content；Hub 会脱敏/截断，必须在广播文本上重新累计。
    const hubStreamKey = `${sessionId}:${kind}:${itemId ?? 'default'}`;
    let effectiveOffset = offset;
    if (isTerminal) {
      for (const key of this.hubStreamOffsets.keys()) {
        if (key.startsWith(`${sessionId}:`)) this.hubStreamOffsets.delete(key);
      }
    } else if (kind === 'text' || kind === 'thought') {
      const current = this.hubStreamOffsets.get(hubStreamKey) ?? 0;
      effectiveOffset = current;
      this.hubStreamOffsets.set(hubStreamKey, current + capped.text.length);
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
      if (contentKind === 'text' && buf.text.length < MAX_STREAM_BUFFER_BYTES) {
        buf.text += capped.text.slice(
          0,
          MAX_STREAM_BUFFER_BYTES - buf.text.length
        );
      }
    }
    buf.lastKind = kind;

    const finalCapped = isTerminal
      ? capStreamContent(
          resolveFinalTurnText(kind, buf.text, capped.text),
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

    // 事务内锁定会话行后分配游标：同会话并发帧严格串行，eventId 幂等去重
    const persisted = await this.dbContext.withTransaction(async (tx) => {
      const locked = await tx.query<{
        id: string;
        status: string;
        stop_requested_at: Date | string | null;
        active_run_id: string | null;
      }>(
        `SELECT id, status, stop_requested_at, active_run_id
           FROM code_sessions WHERE id = $1 FOR UPDATE`,
        [sessionId]
      );
      if (locked.length === 0) return null;
      // 宽限超时后会话已标中断：丢弃迟到的非终态补发事件；用户主动中止时只保留终态说明。
      if (locked[0].status === 'interrupted_offline') return null;
      if (locked[0].status === 'aborted' && !isTerminal) return null;
      const activeRunId = locked[0].active_run_id ?? null;
      const runOwnsTurn = !runId || ((!activeRunId || runId === activeRunId) &&
        !(await isRetiredCodeRun(tx, sessionId, runId, clientMsgId)));
      const terminalApplied = isTerminal && runOwnsTurn;

      const existing = await tx.query<{ seq: string | number }>(
        `SELECT seq FROM code_session_events
         WHERE code_session_id = $1 AND event_id = $2`,
        [sessionId, eventId]
      );
      let seq: number;
      let inserted = false;
      if (existing[0]) {
        // 并发同帧兜底：已由另一请求插入，直接复用游标且不做任何副作用
        return { seq: Number(existing[0].seq), inserted: false, terminalApplied: false };
      } else {
        const maxRows = await tx.query<{ max_seq: string | number | null }>(
          `SELECT COALESCE(MAX(seq), 0) AS max_seq
           FROM code_session_events WHERE code_session_id = $1`,
          [sessionId]
        );
        seq = Number(maxRows[0]?.max_seq ?? 0) + 1;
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
        inserted = true;
      }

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

      // E-B06：终态副作用必须同时满足「事件首次应用」且「归属当前活动轮次」
      if (terminalApplied) {
        const nextStatus = locked[0].stop_requested_at
          ? 'aborted'
          : kind === 'done'
            ? 'idle'
            : 'failed';
        await tx.query(
          `UPDATE code_sessions
           SET status = $1::varchar,
               stop_requested_at = CASE WHEN $1::varchar = 'aborted' THEN NULL ELSE stop_requested_at END,
               external_session_ref = CASE
                 WHEN external_session_ref IS NULL OR external_session_ref = $2
                   THEN COALESCE($2, external_session_ref)
                 ELSE external_session_ref
               END,
               updated_at = NOW()
           WHERE id = $3 AND status NOT IN ('interrupted_offline')`,
          [nextStatus, extRef, sessionId]
        );
        if (finalText || bufferedEvents.length > 0) {
          await tx.query(
            `INSERT INTO code_messages (code_session_id, sender_type, content, events_json)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [
              sessionId,
              kind === 'done' ? 'agent' : 'system',
              finalText,
              JSON.stringify(bufferedEvents),
            ]
          );
        }
      }

      // M1 S2：每个带 runId 的持久事件都刷新运行快照，供重连/断线对账读取。
      const runIdForSnapshot =
        typeof payload.runId === 'string'
          ? payload.runId.slice(0, 128)
          : null;
      if (runIdForSnapshot) {
        const runStatus =
          kind === 'done' ? 'done' : kind === 'error' ? 'error' : 'running';
        const currentTool =
          kind === 'tool_call' && typeof safeToolMeta?.name === 'string'
            ? String(safeToolMeta.name).slice(0, 512)
            : null;
        await tx.query(
          `INSERT INTO code_turn_runs
             (code_session_id, worker_node_id, run_id, client_msg_id, status, last_seq, current_tool, started_at, ended_at, dispatch_seq)
           SELECT $1::uuid, p.worker_node_id, $2::varchar, $6::varchar, $3::varchar, $4::bigint, $5::text, clock_timestamp(),
                   CASE WHEN $3::varchar IN ('done', 'error') THEN NOW() ELSE NULL END, input.dispatch_seq
             FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
             LEFT JOIN code_messages input ON input.code_session_id = s.id AND input.client_msg_id = $6::varchar
            WHERE s.id = $1::uuid
           ON CONFLICT (code_session_id, run_id) DO UPDATE
              SET status = CASE
                    WHEN code_turn_runs.status IN ('done', 'error', 'superseded') THEN code_turn_runs.status
                    ELSE EXCLUDED.status
                  END,
                 client_msg_id = COALESCE(EXCLUDED.client_msg_id, code_turn_runs.client_msg_id),
                 dispatch_seq = COALESCE(code_turn_runs.dispatch_seq, EXCLUDED.dispatch_seq),
                 last_seq = GREATEST(code_turn_runs.last_seq, EXCLUDED.last_seq),
                 current_tool = COALESCE(EXCLUDED.current_tool, code_turn_runs.current_tool),
                  ended_at = COALESCE(code_turn_runs.ended_at, EXCLUDED.ended_at)`,
          [
            sessionId,
            runIdForSnapshot,
            runStatus,
            seq,
            currentTool,
            clientMsgId,
          ]
        );
        if (runOwnsTurn) {
          if (!activeRunId) await retireReplacedCodeRuns(tx, sessionId, runIdForSnapshot);
          await tx.query(
            `UPDATE code_sessions
                SET active_run_id = CASE
                      WHEN $2::varchar IN ('done', 'error') THEN NULL
                      ELSE $1::varchar
                    END,
                    active_dispatch_seq = CASE WHEN $2::varchar IN ('done', 'error') THEN NULL ELSE active_dispatch_seq END,
                    updated_at = NOW()
              WHERE id = $3::uuid`,
            [runIdForSnapshot, runStatus, sessionId]
          );
        }
      }
      // 终态与队列同事务提交，确保租约对账能看到送达证据。
      const queueItem = isTerminal && clientMsgId && runIdForSnapshot
        ? await this.markQueueItemSent(tx, sessionId, clientMsgId, runIdForSnapshot, null, true)
        : null;
      return { seq, inserted, terminalApplied, queueItem };
    });

    if (!persisted) return;
    if (!persisted.inserted) {
      // 并发同帧兜底：只补确认
      this.sendStreamAck(sessionId, eventId, persisted.seq);
      return;
    }
    if (persisted.terminalApplied) this.sessionBuffers.delete(sessionId);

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
    this.sendStreamAck(sessionId, eventId, persisted.seq);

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
    if (persisted.queueItem && clientMsgId) {
      this.broadcastQueueSent(sessionId, persisted.queueItem, clientMsgId, runId);
    }

    // B2-5：先广播终态，再自动推进队列；派发失败由服务自己记录，不影响流事件
    if (persisted.terminalApplied) {
      void this.hooks
        .onTurnTerminal?.(
          sessionId,
          kind === 'done' ? 'done' : 'error',
          clientMsgId,
          typeof payload.runId === 'string' ? payload.runId : null
        )
        .catch((err) => {
          this.logger.warn(
            {
              sessionId,
              err: err instanceof Error ? err.message : String(err),
            },
            '轮次终态后自动派发队列失败'
          );
        });
    }
  }

  private async handleApprovalRequested(
    payload: Record<string, unknown>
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
    if (!req.sessionId || !req.workerReqId) return;
    // M1 S12：只接受当前安装所属会话的审批，避免同名重装旧连接串入。
    const ownerRows = await this.dbContext.query<{ worker_node_id: string }>(
      `SELECT p.worker_node_id
         FROM code_sessions s
         JOIN authorized_projects p ON p.id = s.project_id
        WHERE s.id = $1`,
      [req.sessionId]
    );
    if (!ownerRows[0] || ownerRows[0].worker_node_id !== this.nodeId) {
      this.logger.warn(
        { sessionId: req.sessionId, workerNodeId: this.nodeId },
        '忽略非当前安装的会话审批请求'
      );
      return;
    }
    await this.hooks.onApprovalRequested?.(req);
  }

  /** M1 S14：Worker 确认收到派活，队列项 sending → sent */
  private async handleQueueAck(
    payload: Record<string, unknown>
  ): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const clientMsgId = String(payload.clientMsgId ?? '');
    const runId =
      typeof payload.runId === 'string' ? payload.runId.slice(0, 128) : null;
    const leaseToken =
      typeof payload.leaseToken === 'string' && payload.leaseToken.trim()
        ? payload.leaseToken.trim().slice(0, 64)
        : null;
    if (!sessionId || !clientMsgId) return;
    // R8：回执、快照和活动轮次一起提交，避免子任务追问从结算门禁中消失。
    const itemId = await this.dbContext.withTransaction(async (tx) => {
      // 和队首领取、流事件统一先锁会话，再锁队列和快照。
      await tx.query('SELECT id FROM code_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
      const itemId = await this.markQueueItemSent(tx, sessionId, clientMsgId, runId, leaseToken);
      if (!itemId || !runId) return itemId;
      // 迟到的回执保留已结束的运行快照。
      const [snapshot] = await tx.query<{ status: string }>(
          `INSERT INTO code_turn_runs
             (code_session_id, worker_node_id, run_id, client_msg_id, status, last_seq, started_at, dispatch_seq)
           SELECT $1::uuid, p.worker_node_id, $2::varchar, $3::varchar, 'running', 0, clock_timestamp(), input.dispatch_seq
             FROM code_sessions s
             JOIN authorized_projects p ON p.id = s.project_id
             LEFT JOIN code_messages input ON input.code_session_id = s.id AND input.client_msg_id = $3::varchar
            WHERE s.id = $1::uuid
           ON CONFLICT (code_session_id, run_id) DO UPDATE
             SET client_msg_id = COALESCE(EXCLUDED.client_msg_id, code_turn_runs.client_msg_id),
                 dispatch_seq = COALESCE(code_turn_runs.dispatch_seq, EXCLUDED.dispatch_seq),
                 status = CASE
                   WHEN code_turn_runs.status IN ('done', 'error', 'superseded') THEN code_turn_runs.status
                   ELSE EXCLUDED.status
                  END
           RETURNING status`,
          [sessionId, runId, clientMsgId]
      );
      const ownership = snapshot?.status === 'running'
        ? await bindQueuedRun(tx, sessionId, runId, clientMsgId)
        : 'retired';
      if (ownership === 'blocked') {
        throw new Error('Worker 队列回执无法绑定活动轮次，保留在途租约');
      }
      if (ownership === 'retired') {
        // 旧轮回执只确认送达，释放本次领取留下的临时运行态。
        await resetIdleAfterQueueDispatch(tx, sessionId, clientMsgId);
      }
      return itemId;
    });
    if (itemId) this.broadcastQueueSent(sessionId, itemId, clientMsgId, runId);
  }

  /** 会话加锁后按消息与租约确认送达，唤醒只更新本批记号。 */
  private async markQueueItemSent(
    tx: DbTx,
    sessionId: string,
    clientMsgId: string,
    runId: string | null,
    leaseToken: string | null,
    fromTerminal = false
  ): Promise<string | null> {
    const [item] = await tx.query<{ id: string }>(
      `UPDATE code_send_queue
          SET status = 'sent', worker_ack_at = NOW(), run_id = $3,
              lease_token = NULL, updated_at = NOW()
        WHERE code_session_id = $1 AND client_msg_id = $2
          AND (status = 'sending' OR ($5::boolean AND status = 'queued' AND attempts > 0))
          AND ($4::text IS NULL OR lease_token IS NOT DISTINCT FROM $4::text)
        RETURNING id`,
      [sessionId, clientMsgId, runId, leaseToken, fromTerminal]
    );
    if (!item) return null;
    // awaited 已在写汇总时按批次结清。
    if (clientMsgId.startsWith('subagent-wake:')) {
      await tx.query(
        `UPDATE code_sessions
            SET wake_delivered_at = COALESCE(wake_delivered_at, NOW()), updated_at = NOW()
          WHERE id = $1 AND wake_client_msg_id = $2 AND wake_delivered_at IS NULL`,
        [sessionId, clientMsgId]
      );
    }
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
    payload: Record<string, unknown>
  ): Promise<void> {
    const workerReqId = String(payload.workerReqId ?? '');
    if (!workerReqId) return;
    const receivedAt =
      typeof payload.receivedAt === 'string'
        ? payload.receivedAt
        : new Date().toISOString();
    const rows = await this.dbContext.query<{
      id: string;
      code_session_id: string;
    }>(
      `UPDATE code_approvals
          SET delivery_status = 'received', received_at = $2
        WHERE worker_req_id = $1 AND status <> 'pending'
        RETURNING id, code_session_id`,
      [workerReqId, receivedAt]
    );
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
    payload: Record<string, unknown>
  ): Promise<void> {
    const workerReqId = String(payload.workerReqId ?? '');
    if (!workerReqId) return;
    const reason =
      typeof payload.reason === 'string' && payload.reason.trim()
        ? payload.reason.trim().slice(0, 500)
        : '工具调用已撤回';
    const rows = await this.dbContext.query<{
      id: string;
      code_session_id: string;
    }>(
      `UPDATE code_approvals
          SET status = 'withdrawn', delivery_status = 'received',
              closed_reason = $2, received_at = NOW(), decided_at = NOW()
        WHERE worker_req_id = $1 AND status = 'pending'
        RETURNING id, code_session_id`,
      [workerReqId, reason]
    );
    for (const row of rows) {
      this.clientHub.broadcastToRole('owner', 'code.approval.resolved', {
        approvalId: row.id,
        codeSessionId: row.code_session_id,
        status: 'withdrawn',
        reason,
      });
    }
  }

  private async handleQuestionRequested(
    payload: Record<string, unknown>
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
    await this.hooks.onQuestionRequested?.({
      sessionId,
      reqId,
      title,
      questions,
      responseMode,
    });
  }

  /** S1：原生会话 ID 首次取得后尽早保存，Worker 重启时按此续接 */
  private async handleSessionRef(payload: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const sessionId = String(payload.sessionId ?? '');
    const externalSessionRef = String(payload.externalSessionRef ?? '').slice(
      0,
      128
    );
    if (!sessionId || !externalSessionRef) return;
    await this.dbContext.query(
      `UPDATE code_sessions
       SET external_session_ref = $2, updated_at = NOW()
       WHERE id = $1
         AND (external_session_ref IS NULL OR external_session_ref = $2)
         AND status NOT IN ('aborted', 'interrupted_offline')`,
      [sessionId, externalSessionRef]
    );
    this.clientHub.broadcastToRole('owner', 'code.session_ref', {
      sessionId,
      externalSessionRef,
    });
  }

  /** B2-4：记录会话所属 provider 账号指纹（哈希），供恢复时校验 */
  private async handleSessionAccount(
    payload: Record<string, unknown>
  ): Promise<void> {
    const sessionId = String(payload.sessionId ?? '');
    const accountHash = String(payload.accountHash ?? '').slice(0, 128);
    if (!sessionId || !accountHash) return;
    await this.dbContext.query(
      `UPDATE code_sessions
         SET recovery_account_hash = $2, updated_at = NOW()
       WHERE id = $1`,
      [sessionId, accountHash]
    );
  }
}
