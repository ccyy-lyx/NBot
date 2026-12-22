/**
 * 三端实时同步 WebSocket 客户端（apps/web）
 * 职责：连接 /ws/client 后经首帧发送 { type: 'auth', token } 完成鉴权（绝不在 URL 查询串暴露明文令牌），
 * 定期发送带 nonce 的心跳并检测 pong；回前台/切网时立即探活；断线自动退避重连。
 */
import { ContextScopeKeySchema, type CodeAttentionChanged, type CodeContextChanged, type WsEvent, type WsRevokedPayload } from '@nbot/shared';
import { getApiBaseUrl } from './api';

const HEARTBEAT_INTERVAL_MS = 25000;
const PROBE_TIMEOUT_MS = 3000;
/** 4002 触发续期后若实例仍存活且没有新连接接管，有界升级为明确下线，避免假在线永久离线。 */
const AUTH_RENEWAL_RECOVERY_TIMEOUT_MS = 12000;

export type WsListener = (event: WsEvent) => void;
export type WsConnectionState = 'connecting' | 'online' | 'syncing' | 'offline';
export type WsStateListener = (state: WsConnectionState) => void;

/** 收件箱协议上下文元数据：绑定当前服务地址、账号、登录、权限代与数据代。 */
export interface AttentionContextMetadata {
  sid?: string | null;
  dataEpoch?: string | null;
  permissionGeneration?: string | null;
}

/** S22：服务端随 HTTP 响应、WS 握手/变更帧/心跳成对签发的点击前水位证据。 */
export interface AttentionWatermarkEvidence {
  watermark: string;
  watermarkSignature: string;
  watermarkSnapshotAt: string;
  watermarkValidUntil: string;
}

/** S22：读取点击前水位所需的当前登录完整绑定字段。 */
export interface AttentionWatermarkQuery {
  apiBase: string;
  serviceGeneration: number;
  loginInstanceId: string;
  userId: string;
  role: string;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
}

/** 原事项终态缓存与请求快照共同使用的换代标识。 */
export interface AttentionGenerationContext extends AttentionContextMetadata {
  apiBase: string;
  userId: string | null;
  authGeneration: number;
  serviceGeneration?: number;
}

const attentionContextValue = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;

/** 读取访问令牌中的登录与数据代声明；仅用于本地缓存换代键，服务端仍做权威验签。 */
export function readAccessTokenContext(token: string | null | undefined): { sid: string | null; dataEpoch: string | null } {
  if (!token) return { sid: null, dataEpoch: null };
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return { sid: null, dataEpoch: null };
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as { sid?: unknown; ep?: unknown };
    return { sid: attentionContextValue(payload.sid), dataEpoch: attentionContextValue(payload.ep) };
  } catch {
    return { sid: null, dataEpoch: null };
  }
}

/** S22：只接受四字段完整且形态合法的签名水位；缺任一项或形态异常返回 null，绝不半用。 */
export function readAttentionWatermark(value: unknown): AttentionWatermarkEvidence | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const { watermark, watermarkSignature, watermarkSnapshotAt, watermarkValidUntil } = record;
  if (typeof watermark !== 'string' || !/^(0|[1-9]\d{0,18})$/.test(watermark)) return null;
  if (typeof watermarkSignature !== 'string' || watermarkSignature.length < 16 || watermarkSignature.length > 4096) return null;
  if (typeof watermarkSnapshotAt !== 'string' || watermarkSnapshotAt.length < 20 || watermarkSnapshotAt.length > 64) return null;
  if (typeof watermarkValidUntil !== 'string' || watermarkValidUntil.length < 20 || watermarkValidUntil.length > 64) return null;
  return { watermark, watermarkSignature, watermarkSnapshotAt, watermarkValidUntil };
}

/** S22：解析签名水位的有效期上限；缺字段或形态异常返回 null，绝不半用。 */
export function readAttentionWatermarkDeadline(value: AttentionWatermarkEvidence): number | null {
  const validUntil = Date.parse(value.watermarkValidUntil);
  const snapshotAt = Date.parse(value.watermarkSnapshotAt);
  if (!Number.isFinite(validUntil) || !Number.isFinite(snapshotAt) || snapshotAt > validUntil) return null;
  return validUntil;
}

/** S22：读取点击水位时过滤已过期/失效证据；留安全余量供调用方提前淘汰。 */
export function isAttentionWatermarkFresh(
  value: AttentionWatermarkEvidence,
  nowMs = Date.now(),
  safetyMarginMs = 0,
): boolean {
  const deadline = readAttentionWatermarkDeadline(value);
  return deadline !== null && deadline - safetyMarginMs > nowMs;
}

/**
 * S22：同绑定水位证据排序——更高水位胜出；同水位按更晚的签发时间/有效期替换旧签名。
 * 返回值 > 0 表示 next 更新，应替换已有证据。
 */
export function compareAttentionWatermarkEvidence(
  next: AttentionWatermarkEvidence,
  existing: AttentionWatermarkEvidence,
): number {
  try {
    const nextWatermark = BigInt(next.watermark);
    const existingWatermark = BigInt(existing.watermark);
    if (nextWatermark !== existingWatermark) return nextWatermark > existingWatermark ? 1 : -1;
  } catch {
    // 水位不是十进制时退到时间比较，由服务端验签最终裁决。
  }
  const nextSnapshot = Date.parse(next.watermarkSnapshotAt);
  const existingSnapshot = Date.parse(existing.watermarkSnapshotAt);
  if (Number.isFinite(nextSnapshot) && Number.isFinite(existingSnapshot) && nextSnapshot !== existingSnapshot) {
    return nextSnapshot > existingSnapshot ? 1 : -1;
  }
  const nextValidUntil = Date.parse(next.watermarkValidUntil);
  const existingValidUntil = Date.parse(existing.watermarkValidUntil);
  if (Number.isFinite(nextValidUntil) && Number.isFinite(existingValidUntil) && nextValidUntil !== existingValidUntil) {
    return nextValidUntil > existingValidUntil ? 1 : -1;
  }
  return 0;
}

/** S22：读取 WS 握手、收件箱变更或心跳帧随帧送达的水位与上下文；其它帧或缺字段返回 null。 */
export function readAttentionWatermarkFrame(event: WsEvent): {
  watermark: AttentionWatermarkEvidence; meta: AttentionContextMetadata; permissionGeneration: string | null;
} | null {
  if (event.type !== 'ws.connected' && event.type !== 'code.attention.changed' && event.type !== 'pong') return null;
  const watermark = readAttentionWatermark(event.payload);
  if (!watermark) return null;
  const meta = readAttentionContextMetadata(event.payload);
  // 帧自身的权限代必须保留给采纳入口：显式较低权限代不能回退取客户端当前权限代。
  return { watermark, meta, permissionGeneration: meta.permissionGeneration ?? null };
}

/** 从鉴权握手、收件箱响应或实时帧中提取可选协议上下文；缺失字段不参与比较。 */
export function readAttentionContextMetadata(value: unknown): AttentionContextMetadata {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  const meta: AttentionContextMetadata = {};
  const sid = attentionContextValue(record.sid);
  const dataEpoch = attentionContextValue(record.dataEpoch);
  const permissionGeneration = attentionContextValue(record.permissionGeneration);
  if (sid) meta.sid = sid;
  if (dataEpoch) meta.dataEpoch = dataEpoch;
  if (permissionGeneration) meta.permissionGeneration = permissionGeneration;
  return meta;
}

/** 缓存换代键：任一服务地址、账号、登录代、权限代或数据代变化都必须产生新键。 */
export function attentionGenerationKey(context: AttentionGenerationContext): string {
  return JSON.stringify([
    context.apiBase,
    context.userId ?? '',
    context.authGeneration,
    context.serviceGeneration ?? 0,
    context.sid ?? '',
    context.permissionGeneration ?? '',
    context.dataEpoch ?? '',
  ]);
}

/** 收件箱实时帧只携带失效范围，清单和计数由 HTTP 重新核验；协议元数据与签名水位用于拒绝错代旧帧并保存点击前证据。 */
export function readCodeAttentionChange(event: WsEvent): (CodeAttentionChanged & Partial<AttentionContextMetadata> & Partial<AttentionWatermarkEvidence>) | null {
  if (event.type !== 'code.attention.changed' || !event.payload || typeof event.payload !== 'object') return null;
  const { revision, affectedIds, refetchAll, dataEpoch, permissionGeneration } = event.payload as Partial<CodeAttentionChanged> & {
    dataEpoch?: unknown; permissionGeneration?: unknown;
  };
  if (typeof revision !== 'string' || !/^\d{1,19}$/.test(revision) || typeof refetchAll !== 'boolean' ||
      !Array.isArray(affectedIds) || !affectedIds.every((id) => typeof id === 'string')) return null;
  if (dataEpoch !== undefined && !attentionContextValue(dataEpoch)) return null;
  if (permissionGeneration !== undefined && !attentionContextValue(permissionGeneration)) return null;
  const watermark = readAttentionWatermark(event.payload);
  return {
    revision, affectedIds, refetchAll,
    ...(typeof dataEpoch === 'string' ? { dataEpoch } : {}),
    ...(typeof permissionGeneration === 'string' ? { permissionGeneration } : {}),
    ...(watermark ?? {}),
  };
}

/** 规则变更帧只通知失效范围，扫描记录与送达证据仍从 HTTP 读取。 */
export function readCodeContextChange(event: WsEvent): CodeContextChanged | null {
  if (event.type !== 'code.context.changed' || !event.payload || typeof event.payload !== 'object') return null;
  const { sessionId, scopeKey, change, clientMsgId } = event.payload as Partial<CodeContextChanged>;
  if (typeof sessionId !== 'string' || typeof scopeKey !== 'string' || !ContextScopeKeySchema.safeParse(scopeKey).success ||
      (change !== 'scanned' && change !== 'prefs' && change !== 'delivery') ||
      (clientMsgId !== undefined && (typeof clientMsgId !== 'string' || clientMsgId.length === 0 || clientMsgId.length > 64))) return null;
  return { sessionId, scopeKey, change, clientMsgId };
}

export interface WsClientOptions {
  token: string;
  onRevoked: (reason: string) => void;
  onEvent?: WsListener;
  onStateChange?: WsStateListener;
  /** 发出时绑定的服务地址；地址切换后旧连接/回调/心跳/重连均失效。 */
  apiBase?: string;
  /** 连接实例归属校验：服务地址、登录身份、凭据归属与当前客户端实例任一变化即返回 false。 */
  isCurrent?: () => boolean;
  /** 业务帧接收门：新服务/新登录需 HTTP getMe 成功确认后返回 true；未提供时保持旧行为。 */
  isIdentityConfirmed?: () => boolean;
  /** 可选注入自定义 WebSocket 构造器（供单元测试模拟） */
  WebSocketImpl?: typeof WebSocket;
  /** 访问令牌自然过期（服务端 4002）时触发同登录有界续期；未提供时停发不再用旧令牌重连。 */
  onAuthExpired?: () => void | Promise<void>;
}

function buildWsUrl(apiBase = getApiBaseUrl()): string {
  if (apiBase) {
    const wsBase = apiBase.replace(/^http/i, 'ws');
    return `${wsBase}/ws/client`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/client`;
}

function makeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class NBotWsClient {
  private socket: WebSocket | null = null;
  private readonly listeners = new Set<WsListener>();
  private readonly stateListeners = new Set<WsStateListener>();
  private readonly options: WsClientOptions;
  private disposed = false;
  private state: WsConnectionState = 'offline';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private authRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeNonce: string | null = null;
  private lastPongAt = 0;
  private retryCount = 0;
  private globalListenersBound = false;
  private readonly apiBase: string;
  /** 仅当前连接完成服务端鉴权确认（ws.connected）且 HTTP 身份确认成功后才接收业务事件。 */
  private confirmed = false;
  private connectedEvent: WsEvent | null = null;
  private connectedDelivered = false;
  /** 4002 过期后旧实例不得再以旧令牌探活或自动重连，等待认证上下文续期后重建新实例。 */
  private authExpired = false;

  constructor(options: WsClientOptions) {
    this.options = options;
    this.apiBase = options.apiBase ?? getApiBaseUrl();
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  /** 连接实例是否仍属于当前服务地址与登录身份；旧连接的回调/定时器/入站均据此停用。 */
  private isActive(): boolean {
    return !this.disposed && (this.options.isCurrent ? this.options.isCurrent() : true);
  }

  private identityConfirmed(): boolean {
    return this.options.isIdentityConfirmed ? this.options.isIdentityConfirmed() : true;
  }

  /** HTTP 身份确认成功后放行此前暂存的 ws.connected 确认帧，业务帧仍需同时满足两项确认。 */
  public notifyIdentityConfirmed(): void {
    if (!this.isActive() || !this.confirmed || this.connectedDelivered || !this.connectedEvent) return;
    if (!this.identityConfirmed()) return;
    this.connectedDelivered = true;
    this.dispatch(this.connectedEvent);
  }

  public subscribe(listener: WsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeState(listener: WsStateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public getState(): WsConnectionState {
    return this.state;
  }

  /** 客户端对账期间置为 syncing；结束后回到 online（不影响 offline/connecting） */
  public setSyncing(syncing: boolean): void {
    if (!this.isActive()) return;
    if (syncing && this.state === 'online') {
      this.setState('syncing');
    } else if (!syncing && this.state === 'syncing') {
      this.setState('online');
    }
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearProbeTimer(): void {
    if (this.probeTimer !== null) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAuthRecoveryTimer(): void {
    if (this.authRecoveryTimer !== null) {
      clearTimeout(this.authRecoveryTimer);
      this.authRecoveryTimer = null;
    }
  }

  private failAuthRenewal(reason: string): void {
    if (!this.isActive() || this.disposed) return;
    this.dispose();
    this.options.onRevoked(reason);
  }

  private bindGlobalListeners(): void {
    if (this.globalListenersBound || typeof window === 'undefined') return;
    this.globalListenersBound = true;
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('online', this.handleOnline);
    window.addEventListener('focus', this.handleFocus);
  }

  private unbindGlobalListeners(): void {
    if (!this.globalListenersBound || typeof window === 'undefined') return;
    this.globalListenersBound = false;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('focus', this.handleFocus);
  }

  private handleVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') this.probe();
  };

  private handleOnline = (): void => {
    this.probe();
  };

  private handleFocus = (): void => {
    this.probe();
  };

  private sendPing(): string {
    const nonce = makeNonce();
    if (this.isActive() && this.socket && this.socket.readyState === 1) {
      this.socket.send(JSON.stringify({ type: 'ping', nonce }));
    }
    return nonce;
  }

  /** 回前台/切网/连接恢复时先探活；3 秒无 pong 强制重连 */
  private probe(): void {
    if (!this.isActive() || this.authExpired) return;
    if (!this.socket || this.socket.readyState !== 1) {
      this.reconnectNow();
      return;
    }
    const nonce = this.sendPing();
    this.probeNonce = nonce;
    this.clearProbeTimer();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.probeNonce === nonce && this.isActive()) {
        this.probeNonce = null;
        this.forceReconnect('probe_timeout');
      }
    }, PROBE_TIMEOUT_MS);
  }

  private forceReconnect(reason: string): void {
    if (!this.isActive()) return;
    const socket = this.socket;
    this.socket = null;
    this.confirmed = false;
    this.connectedEvent = null;
    this.connectedDelivered = false;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      if (socket.readyState === 0 || socket.readyState === 1) {
        try {
          socket.close(4000, reason);
        } catch {
          // 忽略关闭异常
        }
      }
    }
    this.setState('offline');
    this.scheduleReconnect();
  }

  private reconnectNow(): void {
    if (!this.isActive() || this.authExpired) return;
    this.clearReconnectTimer();
    this.retryCount = 0;
    this.connect();
  }

  private scheduleReconnect(): void {
    if (!this.isActive() || this.authExpired || this.reconnectTimer !== null) return;
    const delayMs = Math.min(1000 * 2 ** this.retryCount, 15000);
    this.retryCount += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isActive()) this.connect();
    }, delayMs);
  }

  /** 启动连接 */
  public connect(): void {
    if (!this.isActive() || this.authExpired) {
      return;
    }
    if (
      this.socket &&
      (this.socket.readyState === 0 || this.socket.readyState === 1)
    ) {
      return;
    }
    const Impl = this.options.WebSocketImpl ?? window.WebSocket;
    if (typeof Impl !== 'function') {
      return;
    }

    this.bindGlobalListeners();
    this.setState('connecting');
    const ws = new Impl(buildWsUrl(this.apiBase));
    this.socket = ws;
    this.confirmed = false;
    this.connectedEvent = null;
    this.connectedDelivered = false;

    ws.onopen = () => {
      if (this.socket !== ws || !this.isActive()) {
        try { ws.close(1000, 'CLIENT_STALE'); } catch { /* 忽略 */ }
        return;
      }
      this.retryCount = 0;
      this.lastPongAt = Date.now();
      // 建连后通过首帧消息发送认证令牌，防止 URL 写入反代与服务端访问日志；
      // 新版带 sid/数据代的令牌明示收件箱协议能力，避免被旧端检查点节拍降级。
      const tokenContext = readAccessTokenContext(this.options.token);
      ws.send(JSON.stringify({
        type: 'auth',
        token: this.options.token,
        ...(tokenContext.sid && tokenContext.dataEpoch ? { attentionProtocol: 1 } : {}),
      }));
      this.setState('online');

      this.clearHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.socket !== ws || !this.isActive()) {
          this.clearHeartbeat();
          return;
        }
        if (this.socket.readyState === 1) {
          if (
            this.lastPongAt > 0 &&
            Date.now() - this.lastPongAt > HEARTBEAT_INTERVAL_MS * 2
          ) {
            this.forceReconnect('pong_timeout');
            return;
          }
          this.sendPing();
        }
      }, HEARTBEAT_INTERVAL_MS);
    };

    ws.onmessage = (msgEvent) => {
      if (this.socket !== ws || !this.isActive()) return;
      try {
        const parsed = JSON.parse(String(msgEvent.data)) as WsEvent & {
          payload?: { nonce?: unknown };
        };
        const frameType = (parsed as { type?: string }).type;
        if (frameType === 'pong') {
          this.handlePong(parsed.payload?.nonce);
          return;
        }
        // 新服务必须先以 ws.connected 确认连接，且 HTTP 身份确认属于当前服务与登录后才接收业务帧。
        if (frameType === 'ws.connected') {
          this.confirmed = true;
          this.connectedEvent = parsed;
          this.connectedDelivered = false;
          this.notifyIdentityConfirmed();
          return;
        }
        if (!this.confirmed || !this.identityConfirmed()) {
          return;
        }
        this.dispatch(parsed);
      } catch {
        // 忽略非法帧
      }
    };

    ws.onclose = (closeEvent) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.confirmed = false;
      this.connectedEvent = null;
      this.connectedDelivered = false;
      this.clearHeartbeat();
      this.clearProbeTimer();
      this.setState('offline');
      if (!this.isActive()) {
        return;
      }
      // 4001 表示成员已被移除或令牌吊销，严禁自动重连
      if (closeEvent.code === 4001) {
        this.dispose();
        this.options.onRevoked('账号已被停用或移除，已下线');
        return;
      }
      // 4002 表示访问令牌自然过期：旧连接未证实当前身份，停止旧令牌重连并触发同登录有界续期。
      if (closeEvent.code === 4002) {
        this.authExpired = true;
        this.clearReconnectTimer();
        this.clearHeartbeat();
        this.clearProbeTimer();
        this.clearAuthRecoveryTimer();
        this.setState('offline');
        // 有界恢复：续期/落盘若长期没有新连接接管，明确下线回登录，不把页面留在看似已登录但 WS 永久离线状态。
        this.authRecoveryTimer = setTimeout(() => {
          this.authRecoveryTimer = null;
          if (this.isActive() && this.authExpired && !this.socket) {
            this.failAuthRenewal('登录续期未完成，请重新登录');
          }
        }, AUTH_RENEWAL_RECOVERY_TIMEOUT_MS);
        try {
          const pending = this.options.onAuthExpired?.();
          if (pending && typeof (pending as Promise<void>).then === 'function') {
            void (pending as Promise<void>).catch(() => {
              this.failAuthRenewal('登录续期处理失败，请重新登录');
            });
          }
        } catch {
          this.failAuthRenewal('登录续期处理失败，请重新登录');
        }
        return;
      }
      this.scheduleReconnect();
    };
  }

  private handlePong(nonce: unknown): void {
    this.lastPongAt = Date.now();
    if (
      this.probeNonce !== null &&
      (typeof nonce !== 'string' || nonce === this.probeNonce)
    ) {
      // 旧服务端可能不回 nonce；只要收到 pong 就视为探活成功
      this.probeNonce = null;
      this.clearProbeTimer();
    }
  }

  /** 允许测试或外部桥接直接派发事件 */
  public dispatch(event: WsEvent): void {
    if (!this.isActive()) return;
    if (event.type === 'session.revoked') {
      const payload = event.payload as WsRevokedPayload | undefined;
      this.dispose();
      this.options.onRevoked(
        payload?.reason || '账号已被停用或移除，已下线'
      );
      return;
    }
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  /** 主动关闭连接并取消重连、心跳与旧回调；旧实例之后不再派发任何事件。 */
  public dispose(): void {
    this.disposed = true;
    this.confirmed = false;
    this.connectedEvent = null;
    this.connectedDelivered = false;
    this.clearHeartbeat();
    this.clearProbeTimer();
    this.clearReconnectTimer();
    this.clearAuthRecoveryTimer();
    this.unbindGlobalListeners();
    this.setState('offline');
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      try {
        socket.close(1000, 'CLIENT_DISPOSE');
      } catch {
        // 忽略已关闭状态
      }
    }
    this.listeners.clear();
    this.stateListeners.clear();
  }
}
