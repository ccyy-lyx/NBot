/**
 * 三端实时同步 WebSocket 客户端（apps/web）
 * 职责：连接 /ws/client 后经首帧发送 { type: 'auth', token } 完成鉴权（绝不在 URL 查询串暴露明文令牌），
 * 定期发送带 nonce 的心跳并检测 pong；回前台/切网时立即探活；断线自动退避重连。
 */
import { ContextScopeKeySchema, type CodeAttentionChanged, type CodeContextChanged, type WsEvent, type WsRevokedPayload } from '@nbot/shared';
import { getApiBaseUrl } from './api';

const HEARTBEAT_INTERVAL_MS = 25000;
const PROBE_TIMEOUT_MS = 3000;

export type WsListener = (event: WsEvent) => void;
export type WsConnectionState = 'connecting' | 'online' | 'syncing' | 'offline';
export type WsStateListener = (state: WsConnectionState) => void;

/** 收件箱协议上下文元数据：绑定当前服务地址、账号、登录、权限代与数据代。 */
export interface AttentionContextMetadata {
  sid?: string | null;
  dataEpoch?: string | null;
  permissionGeneration?: string | null;
}

/** 原事项终态缓存与请求快照共同使用的换代标识。 */
export interface AttentionGenerationContext extends AttentionContextMetadata {
  apiBase: string;
  userId: string | null;
  authGeneration: number;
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
    context.sid ?? '',
    context.permissionGeneration ?? '',
    context.dataEpoch ?? '',
  ]);
}

/** 收件箱实时帧只携带失效范围，清单和计数由 HTTP 重新核验；协议元数据用于拒绝错代旧帧。 */
export function readCodeAttentionChange(event: WsEvent): (CodeAttentionChanged & Partial<AttentionContextMetadata>) | null {
  if (event.type !== 'code.attention.changed' || !event.payload || typeof event.payload !== 'object') return null;
  const { revision, affectedIds, refetchAll, dataEpoch, permissionGeneration } = event.payload as Partial<CodeAttentionChanged> & {
    dataEpoch?: unknown; permissionGeneration?: unknown;
  };
  if (typeof revision !== 'string' || !/^\d{1,19}$/.test(revision) || typeof refetchAll !== 'boolean' ||
      !Array.isArray(affectedIds) || !affectedIds.every((id) => typeof id === 'string')) return null;
  if (dataEpoch !== undefined && !attentionContextValue(dataEpoch)) return null;
  if (permissionGeneration !== undefined && !attentionContextValue(permissionGeneration)) return null;
  return {
    revision, affectedIds, refetchAll,
    ...(typeof dataEpoch === 'string' ? { dataEpoch } : {}),
    ...(typeof permissionGeneration === 'string' ? { permissionGeneration } : {}),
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
  /** 可选注入自定义 WebSocket 构造器（供单元测试模拟） */
  WebSocketImpl?: typeof WebSocket;
}

function buildWsUrl(): string {
  const apiBase = getApiBaseUrl();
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
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeNonce: string | null = null;
  private lastPongAt = 0;
  private retryCount = 0;
  private globalListenersBound = false;

  constructor(options: WsClientOptions) {
    this.options = options;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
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
    if (this.socket && this.socket.readyState === 1) {
      this.socket.send(JSON.stringify({ type: 'ping', nonce }));
    }
    return nonce;
  }

  /** 回前台/切网/连接恢复时先探活；3 秒无 pong 强制重连 */
  private probe(): void {
    if (this.disposed) return;
    if (!this.socket || this.socket.readyState !== 1) {
      this.reconnectNow();
      return;
    }
    const nonce = this.sendPing();
    this.probeNonce = nonce;
    this.clearProbeTimer();
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.probeNonce === nonce) {
        this.probeNonce = null;
        this.forceReconnect('probe_timeout');
      }
    }, PROBE_TIMEOUT_MS);
  }

  private forceReconnect(reason: string): void {
    const socket = this.socket;
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
      try {
        socket.close(4000, reason);
      } catch {
        // 忽略关闭异常
      }
    }
    this.socket = null;
    this.setState('offline');
    this.scheduleReconnect();
  }

  private reconnectNow(): void {
    this.clearReconnectTimer();
    this.retryCount = 0;
    this.connect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    const delayMs = Math.min(1000 * 2 ** this.retryCount, 15000);
    this.retryCount += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  /** 启动连接 */
  public connect(): void {
    if (this.disposed) {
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
    const ws = new Impl(buildWsUrl());
    this.socket = ws;

    ws.onopen = () => {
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
        if (this.socket && this.socket.readyState === 1) {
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
      try {
        const parsed = JSON.parse(String(msgEvent.data)) as WsEvent & {
          payload?: { nonce?: unknown };
        };
        if ((parsed as { type?: string }).type === 'pong') {
          this.handlePong(parsed.payload?.nonce);
          return;
        }
        this.dispatch(parsed);
      } catch {
        // 忽略非法帧
      }
    };

    ws.onclose = (closeEvent) => {
      this.socket = null;
      this.clearHeartbeat();
      this.clearProbeTimer();
      this.setState('offline');
      if (this.disposed) {
        return;
      }
      // 4001 表示成员已被移除或令牌吊销，严禁自动重连
      if (closeEvent.code === 4001) {
        this.disposed = true;
        this.options.onRevoked('账号已被停用或移除，已下线');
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
    if (event.type === 'session.revoked') {
      const payload = event.payload as WsRevokedPayload | undefined;
      this.dispose();
      this.options.onRevoked(
        payload?.reason || '账号已被停用或移除，已下线'
      );
      return;
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** 主动关闭连接并取消重连与心跳定时器 */
  public dispose(): void {
    this.disposed = true;
    this.clearHeartbeat();
    this.clearProbeTimer();
    this.clearReconnectTimer();
    this.unbindGlobalListeners();
    this.setState('offline');
    if (this.socket) {
      try {
        this.socket.close(1000, 'CLIENT_DISPOSE');
      } catch {
        // 忽略已关闭状态
      }
      this.socket = null;
    }
  }
}
