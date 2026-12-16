/**
 * 三端实时同步 WebSocket 枢纽（apps/server）
 * 职责：管理 WSS /ws/client 首帧/请求头鉴权、按用户与角色维护在线连接、心跳保活与僵尸连接清理、成员移除毫秒级踢断。
 */
import type { FastifyInstance } from 'fastify';
import {
  ErrorCode,
  type CodeAttentionChanged,
  type CodeContextChanged,
  type UserRole,
  type WsEvent,
  type WsRevokedPayload,
} from '@nbot/shared';
import type { WebSocket } from 'ws';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  authenticateToken,
  type AuthenticatedUser,
} from '../services/authService.js';

/** 建连后未完成首帧鉴权的最大等待时间（毫秒） */
const AUTH_HANDSHAKE_TIMEOUT_MS = 5000;
/** 无任何活动（含心跳 ping）自动清理僵尸连接的超时阈值（毫秒） */
const IDLE_SWEEP_INTERVAL_MS = 30000;
const CONNECTION_IDLE_TIMEOUT_MS = 65000;

interface TrackedSocket {
  socket: WebSocket;
  userId: string;
  role: UserRole;
  lastActivityAt: number;
}

export class ClientHub {
  private readonly connections = new Set<TrackedSocket>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance;

  constructor(maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance) {
    this.maintenance = maintenance;
    this.sweepTimer = setInterval(() => {
      this.sweepIdleConnections();
    }, IDLE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /** 恢复前关闭全部业务实时连接，旧令牌与新权限在新连接上重新鉴权。 */
  public pauseForMaintenance(): void {
    for (const entry of [...this.connections]) {
      this.connections.delete(entry);
      try {
        entry.socket.close(1012, 'MAINTENANCE');
      } catch {
        // 忽略已关闭连接
      }
    }
  }

  private canSend(): boolean {
    return !this.maintenance || this.maintenance.isAccepting();
  }

  /** 登记已通过鉴权的客户端连接 */
  public register(socket: WebSocket, user: AuthenticatedUser): TrackedSocket {
    const entry: TrackedSocket = {
      socket,
      userId: user.id,
      role: user.role,
      lastActivityAt: Date.now(),
    };
    this.connections.add(entry);

    const cleanup = () => {
      this.connections.delete(entry);
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
    return entry;
  }

  /** 向指定用户的全部在线端（网页/桌面/安卓）推送事件 */
  public sendToUser<T>(userId: string, type: string, payload: T): void {
    if (!this.canSend()) return;
    const frame = this.serializeEvent(type, payload);
    for (const entry of this.connections) {
      if (entry.userId === userId && entry.socket.readyState === 1) {
        entry.socket.send(frame);
      }
    }
  }

  /** 仅向此主人账号的在线连接发送收件箱变更。 */
  public sendCodeAttentionChanged(userId: string, payload: CodeAttentionChanged): void {
    this.sendToOwner(userId, 'code.attention.changed', payload);
  }

  /** 规则扫描与偏好只发布失效信号，客户端通过权限校验后重新取快照。 */
  public sendCodeContextChanged(userId: string, payload: CodeContextChanged): void {
    this.sendToOwner(userId, 'code.context.changed', payload);
  }

  private sendToOwner(userId: string, type: string, payload: unknown): void {
    if (!this.canSend()) return;
    const frame = this.serializeEvent(type, payload);
    for (const entry of this.connections) {
      if (entry.userId === userId && entry.role === 'owner' && entry.socket.readyState === 1) {
        entry.socket.send(frame);
      }
    }
  }

  /** 向一组用户推送事件（如成员同步） */
  public sendToUsers<T>(
    userIds: Iterable<string>,
    type: string,
    payload: T
  ): void {
    if (!this.canSend()) return;
    const idSet = new Set(userIds);
    const frame = this.serializeEvent(type, payload);
    for (const entry of this.connections) {
      if (idSet.has(entry.userId) && entry.socket.readyState === 1) {
        entry.socket.send(frame);
      }
    }
  }

  /** 按角色广播（如仅向 owner 推送 worker.status / code.* / backup.failed） */
  public broadcastToRole<T>(role: UserRole, type: string, payload: T): void {
    if (!this.canSend()) return;
    const frame = this.serializeEvent(type, payload);
    for (const entry of this.connections) {
      if (entry.role === role && entry.socket.readyState === 1) {
        entry.socket.send(frame);
      }
    }
  }

  /** 向全部已登录在线连接广播 */
  public broadcastAll<T>(type: string, payload: T): void {
    if (!this.canSend()) return;
    const frame = this.serializeEvent(type, payload);
    for (const entry of this.connections) {
      if (entry.socket.readyState === 1) {
        entry.socket.send(frame);
      }
    }
  }

  /**
   * 成员停用或移除时毫秒级踢断其全部在线设备：先推送 session.revoked，再关闭底层连接。
   */
  public revokeUserSockets(
    userId: string,
    reason = '账号已被停用或移除，已下线'
  ): number {
    const frame = this.serializeEvent<WsRevokedPayload>('session.revoked', {
      reason,
    });
    let closedCount = 0;
    for (const entry of [...this.connections]) {
      if (entry.userId !== userId) {
        continue;
      }
      closedCount += 1;
      this.connections.delete(entry);
      if (entry.socket.readyState === 1) {
        entry.socket.send(frame, () => {
          try {
            entry.socket.close(4001, 'AUTH_REVOKED');
          } catch {
            // 忽略已关闭连接
          }
        });
      } else {
        try {
          entry.socket.close(4001, 'AUTH_REVOKED');
        } catch {
          // 忽略已关闭连接
        }
      }
    }
    return closedCount;
  }

  /** 清理长时间无心跳响应的僵尸连接，防止内存泄漏 */
  private sweepIdleConnections(): void {
    const cutoff = Date.now() - CONNECTION_IDLE_TIMEOUT_MS;
    for (const entry of [...this.connections]) {
      if (entry.lastActivityAt < cutoff) {
        this.connections.delete(entry);
        try {
          entry.socket.close(1001, 'IDLE_TIMEOUT');
        } catch {
          // 忽略
        }
      }
    }
  }

  /** 获取当前活跃连接数（供测试与诊断） */
  public get connectionCount(): number {
    return this.connections.size;
  }

  /** 关闭全部连接并释放巡检定时器（服务停机清理） */
  public closeAll(): void {
    clearInterval(this.sweepTimer);
    for (const entry of [...this.connections]) {
      this.connections.delete(entry);
      try {
        entry.socket.close(1001, 'SERVER_SHUTDOWN');
      } catch {
        // 忽略已关闭连接异常
      }
    }
  }

  private serializeEvent<T>(type: string, payload: T): string {
    const event: WsEvent<T> = {
      type,
      payload,
      timestamp: new Date().toISOString(),
    };
    return JSON.stringify(event);
  }
}

/**
 * 注册 /ws/client 实时同步通道：
 * 优先支持浏览器安全的「首帧 auth 认证」（避免 URL 日志泄漏明文 JWT），同时兼容请求头 Authorization Bearer 与查询参数回退。
 */
export function registerClientWsRoute(
  app: FastifyInstance,
  dbContext: DbContext,
  clientHub: ClientHub,
  signingSecret: string,
  maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance
): void {
  app.get('/ws/client', { websocket: true }, (socket, req) => {
    if (maintenance && !maintenance.isAccepting()) {
      try {
        socket.close(1013, 'MAINTENANCE');
      } catch {
        // 忽略
      }
      return;
    }
    const acceptedGeneration = maintenance?.currentGeneration() ?? 0;
    const query = req.query as { token?: string } | undefined;
    const authHeader = req.headers.authorization;
    const headerOrQueryToken =
      (authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : '') ||
      query?.token ||
      '';

    let authenticatedEntry: TrackedSocket | null = null;
    let authTimer: ReturnType<typeof setTimeout> | null = null;

    const clearAuthTimer = () => {
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
    };

    const failAuthAndClose = (err: unknown) => {
      clearAuthTimer();
      // 仅真正的鉴权/吊销异常才发送 session.revoked 与 4001；内部暂态错误返回 1011 允许前端重连，不误踢登出
      if (err instanceof AppError && err.code === ErrorCode.AUTH_REVOKED) {
        const frame = JSON.stringify({
          type: 'session.revoked',
          payload: { reason: err.userMessage || '账号已被停用或移除，已下线' },
          timestamp: new Date().toISOString(),
        });
        if (socket.readyState === 1) {
          socket.send(frame, () => {
            try {
              socket.close(4001, err.code);
            } catch {
              // 忽略
            }
          });
        } else {
          try {
            socket.close(4001, err.code);
          } catch {
            // 忽略
          }
        }
        return;
      }

      // 令牌格式错误或自然过期返回独立关闭码 4002（不发 session.revoked，避免与前端刷新令牌竞态误踢）
      if (err instanceof AppError && err.code === ErrorCode.UNAUTHORIZED) {
        try {
          socket.close(4002, err.code);
        } catch {
          // 忽略
        }
        return;
      }

      app.log.error({ err }, 'WebSocket 鉴权期间发生暂态服务异常');
      try {
        socket.close(1011, 'INTERNAL_ERROR');
      } catch {
        // 忽略
      }
    };

    let authInFlight = false;

    const verifyAndActivate = (token: string) => {
      // 防重复发送首帧 auth 导致的异步重入重复注册
      if (authInFlight || authenticatedEntry) {
        return;
      }
      authInFlight = true;
      clearAuthTimer();
      authenticateToken(dbContext, token, signingSecret)
        .then((user) => {
          authInFlight = false;
          if (
            socket.readyState !== 1 ||
            (maintenance && !maintenance.isGenerationCurrent(acceptedGeneration))
          ) {
            try {
              socket.close(1013, 'MAINTENANCE');
            } catch {
              // 忽略
            }
            return;
          }
          authenticatedEntry = clientHub.register(socket, user);
          socket.send(
            JSON.stringify({
              type: 'ws.connected',
              payload: { userId: user.id, role: user.role },
              timestamp: new Date().toISOString(),
            })
          );
        })
        .catch((err) => {
          authInFlight = false;
          failAuthAndClose(err);
        });
    };

    socket.on('close', clearAuthTimer);

    socket.on('message', (raw) => {
      let msg: { type?: string; token?: string };
      try {
        msg = JSON.parse(String(raw)) as { type?: string; token?: string };
      } catch {
        return;
      }

      // 尚未鉴权时接收首帧 { type: 'auth', token }
      if (!authenticatedEntry) {
        if (msg.type === 'auth' && typeof msg.token === 'string' && msg.token) {
          verifyAndActivate(msg.token);
        } else {
          failAuthAndClose(
            new AppError({
              statusCode: 401,
              code: ErrorCode.UNAUTHORIZED,
              message: 'First WS frame must authenticate',
              userMessage: '缺少登录凭证，请重新登录',
            })
          );
        }
        return;
      }

      // 已鉴权连接刷新活跃时间戳并响应心跳；恢复代际切换后的旧连接直接丢弃消息
      if (maintenance && !maintenance.isGenerationCurrent(acceptedGeneration)) {
        try {
          socket.close(1013, 'MAINTENANCE');
        } catch {
          // 忽略
        }
        return;
      }
      authenticatedEntry.lastActivityAt = Date.now();
      if (msg.type === 'ping' && socket.readyState === 1) {
        const pingMsg = msg as {
          nonce?: unknown;
          payload?: { nonce?: unknown };
        };
        socket.send(
          JSON.stringify({
            type: 'pong',
            payload: {
              nonce:
                typeof pingMsg.nonce === 'string'
                  ? pingMsg.nonce
                  : typeof pingMsg.payload?.nonce === 'string'
                    ? pingMsg.payload.nonce
                    : undefined,
            },
            timestamp: new Date().toISOString(),
          })
        );
      }
    });

    if (headerOrQueryToken) {
      verifyAndActivate(headerOrQueryToken);
    } else {
      // 等待首帧 auth 消息，超时直接关闭
      authTimer = setTimeout(() => {
        if (!authenticatedEntry && socket.readyState === 1) {
          failAuthAndClose(
            new AppError({
              statusCode: 401,
              code: ErrorCode.UNAUTHORIZED,
              message: 'WS auth handshake timed out',
              userMessage: '登录认证超时，请重新连接',
            })
          );
        }
      }, AUTH_HANDSHAKE_TIMEOUT_MS);
    }
  });
}
