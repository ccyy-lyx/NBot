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
  type CodeAgentId,
  type CodeAgentStatusDto,
  type CodeMessageEventItem,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { ClientHub } from './clientHub.js';

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const RPC_TIMEOUT_MS = 20_000;
const MAX_STREAM_BUFFER_BYTES = 512 * 1024;
const OFFLINE_INTERRUPT_NOTICE =
  '因开发电脑离线已中断，请检查本地改动后决定是否重试';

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
}

export interface WorkerHubHooks {
  /** S10 注册：收到 Worker 敏感操作审批申请时落库并异步触发备用通知 */
  onApprovalRequested?: (req: WorkerApprovalInbound) => Promise<void>;
  /** S10 注册：主力电脑离线时同步将 pending 审批置为 interrupted_offline */
  onWorkerOffline?: (nodeId: string | null) => Promise<void>;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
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
  private nodeId: string | null = null;
  private nodeKey = 'primary-pc';
  private online = false;
  private lastHeartbeatAt = 0;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private rpcSeq = 0;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  /** 正在流式执行中的会话事件缓冲，在 done/error 时写入 code_messages */
  private readonly sessionBuffers = new Map<
    string,
    { text: string; events: CodeMessageEventItem[] }
  >();
  private closed = false;

  constructor(options: {
    dbContext: DbContext;
    clientHub: ClientHub;
    logger: FastifyBaseLogger;
    workerToken?: string;
    heartbeatTimeoutMs?: number;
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
  }

  public getExpectedToken(): string {
    return this.expectedToken;
  }

  public isOnline(): boolean {
    return this.online && this.socket !== null && this.socket.readyState === 1;
  }

  public getActiveNodeId(): string | null {
    return this.nodeId;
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
          void this.handleWorkerHello(socket, msg.payload);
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

        if (msg.type === 'code.stream' && msg.payload) {
          void this.handleCodeStream(msg.payload);
          return;
        }

        if (msg.type === 'code.approval.requested' && msg.payload) {
          void this.handleApprovalRequested(msg.payload);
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
        if (this.socket === socket) {
          void this.handleWorkerOffline('socket_closed');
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
    params: Record<string, unknown>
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
      }, RPC_TIMEOUT_MS);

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
      if (Date.now() - this.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        this.logger.warn('主力电脑心跳超时，判定离线并中断在途 Code 任务');
        const old = this.socket;
        void this.handleWorkerOffline('heartbeat_timeout');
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
    if (this.socket && this.socket !== socket && this.socket.readyState === 1) {
      const prev = this.socket;
      this.socket = socket;
      prev.close(4009, 'Replaced by new worker connection');
    } else {
      this.socket = socket;
    }

    const nodeKey = String(payload.nodeKey ?? 'primary-pc').slice(0, 64);
    const hostname = String(payload.hostname ?? 'dev-pc').slice(0, 128);
    const platform = String(payload.platform ?? 'unknown').slice(0, 32);
    const agents = buildDefaultAgentsStatus(
      payload.agents as Record<string, Partial<CodeAgentStatusDto>> | undefined
    );

    this.nodeKey = nodeKey;
    this.online = true;
    this.lastHeartbeatAt = Date.now();

    const rows = await this.dbContext.query<{ id: string }>(
      `INSERT INTO worker_nodes (node_key, hostname, platform, online, agents_status, last_seen_at, updated_at)
       VALUES ($1, $2, $3, TRUE, $4::jsonb, NOW(), NOW())
       ON CONFLICT (node_key) DO UPDATE
         SET hostname = EXCLUDED.hostname,
             platform = EXCLUDED.platform,
             online = TRUE,
             agents_status = EXCLUDED.agents_status,
             last_seen_at = NOW(),
             updated_at = NOW()
       RETURNING id`,
      [nodeKey, hostname, platform, JSON.stringify(agents)]
    );
    this.nodeId = rows[0].id;

    // 写库后复核 socket 仍为当前活跃连接，防止握手瞬间断连误报在线
    if (this.closed || this.socket !== socket || socket.readyState !== 1) {
      return;
    }

    // 同步云端已落库的离线授权目录至本机 PathGuard（与本机初始白名单取并集，避免离线新增目录派活被拒）
    const dbProjRows = await this.dbContext.query<{ abs_path: string }>(
      `SELECT abs_path FROM authorized_projects`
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

    // 仅向主人三端推送主机上线状态，绝不推送给普通家人
    this.clientHub.broadcastToRole('owner', 'worker.status', {
      online: true,
      nodeKey,
      hostname,
      platform,
      agents,
      lastSeenAt: new Date().toISOString(),
    });
  }

  private async handleWorkerHeartbeat(
    socket: WebSocket,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (this.closed || this.socket !== socket) return;
    this.lastHeartbeatAt = Date.now();
    const agents = buildDefaultAgentsStatus(
      payload.agents as Record<string, Partial<CodeAgentStatusDto>> | undefined
    );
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
      nodeKey: this.nodeKey,
      agents,
      lastSeenAt: new Date().toISOString(),
    });
  }

  /** 断线或心跳超时兜底：标记离线、中断在途会话与挂起审批、仅推主人提醒 */
  private async handleWorkerOffline(reason: string): Promise<void> {
    const wasOnline = this.online;
    this.online = false;
    this.socket = null;

    for (const [reqId, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(
        new AppError({
          statusCode: 409,
          code: ErrorCode.WORKER_OFFLINE,
          message: `Worker disconnected (${reason})`,
          userMessage: '主力电脑离线，请先开机连接',
        })
      );
      this.pendingRpcs.delete(reqId);
    }

    if (this.closed) return;

    try {
      if (this.nodeId) {
        await this.dbContext.query(
          `UPDATE worker_nodes SET online = FALSE, updated_at = NOW() WHERE id = $1`,
          [this.nodeId]
        );
      }

      const interrupted = await this.dbContext.query<{ id: string }>(
        `UPDATE code_sessions
         SET status = 'interrupted_offline', updated_at = NOW()
         WHERE status IN ('running', 'waiting_approval')
         RETURNING id`
      );

      for (const row of interrupted) {
        this.sessionBuffers.delete(row.id);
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

  private async handleCodeStream(payload: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const sessionId = String(payload.sessionId ?? '');
    const kind = String(payload.kind ?? 'text');
    const content = String(payload.content ?? '');
    if (!sessionId) return;

    let buf = this.sessionBuffers.get(sessionId);
    if (!buf) {
      buf = { text: '', events: [] };
      this.sessionBuffers.set(sessionId, buf);
    }

    const now = new Date().toISOString();
    if (kind === 'thought' || kind === 'tool_call' || kind === 'diff') {
      if (buf.events.length < 200) {
        buf.events.push({
          kind,
          detail: content.slice(0, 4000),
          targetPath:
            typeof payload.targetPath === 'string'
              ? payload.targetPath
              : undefined,
          timestamp: now,
        });
      }
    } else if (kind === 'text') {
      if (buf.text.length < MAX_STREAM_BUFFER_BYTES) {
        buf.text += content.slice(0, MAX_STREAM_BUFFER_BYTES - buf.text.length);
      }
    }

    if (kind === 'done' || kind === 'error') {
      const finalText = (content || buf.text).trim();
      const events = buf.events;
      this.sessionBuffers.delete(sessionId);

      const nextStatus = kind === 'done' ? 'idle' : 'failed';
      const extRef =
        typeof payload.externalSessionRef === 'string'
          ? payload.externalSessionRef
          : null;

      // 先在事务内原子落库会话状态与最终消息，确认提交后再广播结束事件，彻底消除前端读到旧快照的竞态
      await this.dbContext.withTransaction(async (tx) => {
        await tx.query(
          `UPDATE code_sessions
           SET status = $1,
               external_session_ref = COALESCE($2, external_session_ref),
               updated_at = NOW()
           WHERE id = $3 AND status NOT IN ('aborted', 'interrupted_offline')`,
          [nextStatus, extRef, sessionId]
        );

        if (finalText || events.length > 0) {
          await tx.query(
            `INSERT INTO code_messages (code_session_id, sender_type, content, events_json)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [
              sessionId,
              kind === 'done' ? 'agent' : 'system',
              finalText || '任务已完成',
              JSON.stringify(events),
            ]
          );
        }
      });

      this.clientHub.broadcastToRole('owner', 'code.stream', {
        sessionId,
        kind,
        content: finalText,
        targetPath: payload.targetPath,
        diffText: payload.diffText,
      });
      return;
    }

    // 增量流式事件实时仅转发给主人三端
    this.clientHub.broadcastToRole('owner', 'code.stream', {
      sessionId,
      kind,
      content,
      targetPath: payload.targetPath,
      diffText: payload.diffText,
    });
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
    };
    if (!req.sessionId || !req.workerReqId) return;
    await this.hooks.onApprovalRequested?.(req);
  }
}
