/**
 * 三端实时同步 WebSocket 客户端（apps/web）
 * 职责：连接 /ws/client 后经首帧发送 { type: 'auth', token } 完成鉴权（绝不在 URL 查询串暴露明文令牌），
 * 定期发送心跳保活；一旦收到 session.revoked 或 4001 关闭码立即停止重连并触发清态下线。
 */
import type { WsEvent, WsRevokedPayload } from '@nbot/shared';
import { getApiBaseUrl } from './api';

const HEARTBEAT_INTERVAL_MS = 25000;

export type WsListener = (event: WsEvent) => void;

export interface WsClientOptions {
  token: string;
  onRevoked: (reason: string) => void;
  onEvent?: WsListener;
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

export class NBotWsClient {
  private socket: WebSocket | null = null;
  private readonly listeners = new Set<WsListener>();
  private readonly options: WsClientOptions;
  private disposed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private retryCount = 0;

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

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /** 启动连接 */
  public connect(): void {
    if (this.disposed) {
      return;
    }
    const Impl = this.options.WebSocketImpl ?? window.WebSocket;
    if (typeof Impl !== 'function') {
      return;
    }

    const ws = new Impl(buildWsUrl());
    this.socket = ws;

    ws.onopen = () => {
      this.retryCount = 0;
      // 建连后通过首帧消息发送认证令牌，防止 URL 写入反代与服务端访问日志
      ws.send(JSON.stringify({ type: 'auth', token: this.options.token }));

      this.clearHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.socket && this.socket.readyState === 1) {
          this.socket.send(JSON.stringify({ type: 'ping' }));
        }
      }, HEARTBEAT_INTERVAL_MS);
    };

    ws.onmessage = (msgEvent) => {
      try {
        const parsed = JSON.parse(String(msgEvent.data)) as WsEvent;
        this.dispatch(parsed);
      } catch {
        // 忽略非法帧
      }
    };

    ws.onclose = (closeEvent) => {
      this.socket = null;
      this.clearHeartbeat();
      if (this.disposed) {
        return;
      }
      // 4001 表示成员已被移除或令牌吊销，严禁自动重连
      if (closeEvent.code === 4001) {
        this.disposed = true;
        this.options.onRevoked('账号已被停用或移除，已下线');
        return;
      }
      const delayMs = Math.min(1000 * 2 ** this.retryCount, 15000);
      this.retryCount += 1;
      this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
    };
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
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
