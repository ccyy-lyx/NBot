/**
 * 三端实时同步 WebSocket 枢纽（apps/server）
 * 职责：管理 WSS /ws/client 首帧/请求头鉴权、按用户与角色维护在线连接、心跳保活与僵尸连接清理、成员移除毫秒级踢断。
 */
import type { FastifyInstance } from 'fastify';
import {
  ErrorCode,
  ATTENTION_WATERMARK_TTL_SECONDS,
  type CodeAttentionChanged,
  type CodeContextChanged,
  type UserRole,
  type WsEvent,
  type WsRevokedPayload,
} from '@nbot/shared';
import type { WebSocket } from 'ws';
import type { DbContext, DbTx } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import {
  authenticateToken,
  type AuthenticatedUser,
} from '../services/authService.js';
import {
  computePermissionGeneration,
  issueAttentionWatermarkForActor,
  loadAttentionDeliveryGate,
  registerProtocolSigningSecret,
  signAttentionWatermark,
  signConnectionWatermark,
  type AttentionDeliveryGate,
} from '../services/codeAttentionProtocol.js';
import {
  ATTENTION_CLIENT_PROTOCOL,
  isCurrentAttentionProtocol,
  type CodeAttentionCompatibilityService,
  type LegacyCheckpointMeta,
} from '../services/codeAttentionCompatibility.js';
// 注：心跳水位统一由 ClientHub.heartbeatWatermark 完成当前权威复核。

/** 建连后未完成首帧鉴权的最大等待时间（毫秒） */
const AUTH_HANDSHAKE_TIMEOUT_MS = 5000;
/** 无任何活动（含心跳 ping）自动清理僵尸连接的超时阈值（毫秒） */
const IDLE_SWEEP_INTERVAL_MS = 30000;
const CONNECTION_IDLE_TIMEOUT_MS = 65000;
/** M2-ENG-15：实时收件箱权限门查询的最大尝试次数（含首次），避免无限重试或静默丢失。 */
const ATTENTION_DELIVERY_MAX_ATTEMPTS = 3;
/** 权限门临时失败后的有界退避（毫秒）；总等待 <=75ms，不阻塞其他业务主流程。 */
const ATTENTION_DELIVERY_RETRY_DELAYS_MS = [25, 50];
/** 收件箱投递补偿关闭码：1011 可重连，与 4001 永久吊销区分，客户端重连后按权威接口重取。 */
const ATTENTION_DELIVERY_FAILED_CLOSE_CODE = 1011;
const ATTENTION_DELIVERY_FAILED_CLOSE_REASON = 'ATTENTION_DELIVERY_FAILED';
/** 最终发送授权事务等待撤权/吊销写锁的上界；超时按既有有界重试与断连补偿处理，不无限占队列。 */
const ATTENTION_DELIVERY_LOCK_TIMEOUT_MS = 500;
/** 检查点迁移能力探测单次上界（毫秒）：服务端 statement_timeout 取消 + 客户端 query_timeout 兜底。 */
const ATTENTION_CAPABILITY_PROBE_TIMEOUT_MS = 500;
/** 迁移能力探测 SQL：只读 to_regclass，不修改任何业务状态。 */
const LEGACY_CHECKPOINT_PROBE_SQL = `SELECT to_regclass('public.code_attention_legacy_checkpoints')::text AS present`;

/** PG 独立连接的有界探测最小接口（同一应用连接池借出，失败即销毁不归还）。 */
interface BoundedProbeClient {
  query<T = Record<string, unknown>>(
    config: string | { text: string; values?: unknown[]; query_timeout?: number }
  ): Promise<{ rows: T[] }>;
  release(err?: Error): void;
}

/** 实时投递脱敏日志最小接口（与 Fastify 日志兼容）；只允许写固定安全字段。 */
export interface AttentionDeliveryLogger {
  warn(fields: Record<string, unknown>, msg: string): void;
  error(fields: Record<string, unknown>, msg: string): void;
}

/**
 * 实时日志固定安全错误类别：日志只允许输出这些代码内字面量（不读取错误对象 name/code 自由文本），
 * 未知错误统一记为 Error / UNKNOWN，避免底层依赖把身份信息或秘密塞进这些字段后落日志。
 */
type SafeRealtimeErrorName =
  | 'Error'
  | 'TypeError'
  | 'RangeError'
  | 'SyntaxError'
  | 'ReferenceError'
  | 'EvalError'
  | 'URIError'
  | 'AggregateError'
  | 'AbortError'
  | 'TimeoutError'
  | 'AppError';

type SafeRealtimeErrorCode =
  | 'UNKNOWN'
  | 'APP_ERROR'
  | 'DB_DISCONNECTED'
  | 'DB_ERROR'
  | 'NETWORK_RESET'
  | 'NETWORK_TIMEOUT'
  | 'NETWORK_REFUSED'
  | 'SOCKET_ERROR';

/** 仅按固定枚举映射错误名；自定义 name 等未知类别统一归为 Error，绝不回显原值。 */
function safeRealtimeErrorName(err: unknown): SafeRealtimeErrorName {
  if (err instanceof AppError) return 'AppError';
  if (err instanceof TypeError) return 'TypeError';
  if (err instanceof RangeError) return 'RangeError';
  if (err instanceof SyntaxError) return 'SyntaxError';
  if (err instanceof ReferenceError) return 'ReferenceError';
  if (err instanceof EvalError) return 'EvalError';
  if (err instanceof URIError) return 'URIError';
  if (err instanceof AggregateError) return 'AggregateError';
  if (err instanceof Error) {
    // 仅与固定常量比较后返回常量本身，不使用 err.name 原文。
    if (err.name === 'AbortError') return 'AbortError';
    if (err.name === 'TimeoutError') return 'TimeoutError';
  }
  return 'Error';
}

/** 仅将已知错误码映射为固定类别；SQLSTATE/网络码只用于内部分类，原值不写入日志。 */
function safeRealtimeErrorCode(err: unknown): SafeRealtimeErrorCode {
  if (err instanceof AppError) return 'APP_ERROR';
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') {
      switch (code) {
        case 'ECONNRESET':
        case 'EPIPE':
          return 'NETWORK_RESET';
        case 'ETIMEDOUT':
          return 'NETWORK_TIMEOUT';
        case 'ECONNREFUSED':
          return 'NETWORK_REFUSED';
        case 'ECONNABORTED':
          return 'SOCKET_ERROR';
        case '08000':
        case '08001':
        case '08003':
        case '08006':
        case '57P01':
        case '57P03':
          return 'DB_DISCONNECTED';
      }
      // PostgreSQL SQLSTATE 为固定 5 位大写字母数字，只归类为 DB_ERROR，不输出原码。
      if (/^[0-9A-Z]{5}$/.test(code)) return 'DB_ERROR';
    }
  }
  return 'UNKNOWN';
}

/** 有界退避等待；定时器 unref，避免停机后为残留重试拖住进程退出。 */
function waitAttentionDeliveryRetry(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface TrackedSocket {
  socket: WebSocket;
  userId: string;
  role: UserRole;
  lastActivityAt: number;
  /** S19：入连接时绑定的登录/权限/数据代上下文；帧入 socket 前与当前权威值复核。 */
  sid: string | null;
  tokenVersion: number;
  dataEpoch: string | null;
  tokenDataEpoch: string | null;
  permissionGeneration: string | null;
  /** S21 当前协议能力：WS 鉴权帧/请求头显式声明；未声明按旧端检查点投递。 */
  attentionProtocol: boolean;
}

export class ClientHub {
  private readonly connections = new Set<TrackedSocket>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly maintenance?: import('../services/backupRestoreMaintenance.js').BackupRestoreMaintenance;
  private protocolDb?: DbContext;
  private protocolSecret?: string;
  private deliveryLogger?: AttentionDeliveryLogger;
  private compatibility?: CodeAttentionCompatibilityService;
  private attentionDeliveryChain: Promise<void> = Promise.resolve();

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

  /** 绑定兼容检查点服务，供旧端帧合并与检查点发布使用。 */
  public attachCompatibility(compat: CodeAttentionCompatibilityService): void {
    this.compatibility = compat;
  }

  /** 投递门是否开放（维护期间关闭）；兼容层不得把内部待发当成已送达。 */
  public isDeliveryOpen(): boolean {
    return this.canSend();
  }

  /** 绑定当前数据库、签名密钥与脱敏日志，供 S19 水位签发、实时帧权限复核与失败记录。 */
  public attachProtocol(db: DbContext, signingSecret: string, logger?: AttentionDeliveryLogger): void {
    this.protocolDb = db;
    this.protocolSecret = signingSecret;
    if (logger) this.deliveryLogger = logger;
    registerProtocolSigningSecret(db, signingSecret);
  }

  /** 记录实时投递失败：只输出固定字段与安全错误分类，绝不记录令牌/载荷/原始错误正文。 */
  private logAttentionDeliveryFailure(
    stage: 'gate_query' | 'socket_send' | 'unexpected',
    attempt: number,
    maxAttempts: number,
    exhausted: boolean,
    err: unknown,
    extra: Record<string, unknown> = {}
  ): void {
    const logger = this.deliveryLogger;
    if (!logger) return;
    const fields: Record<string, unknown> = {
      event: 'code_attention_delivery_failed',
      stage,
      attempt,
      maxAttempts,
      exhausted,
      errorName: safeRealtimeErrorName(err),
      errorCode: safeRealtimeErrorCode(err),
      ...extra,
    };
    try {
      if (exhausted) {
        logger.error(fields, '收件箱实时投递失败，已执行有界重试/连接补偿');
      } else {
        logger.warn(fields, '收件箱实时投递临时失败，将进行有界重试');
      }
    } catch {
      // 日志输出失败不得打断实时投递主流程
    }
  }

  /** 权限门持续失败时的补偿：关闭该主人当前连接，客户端重连后按权威接口重取最新状态。 */
  private closeOwnerConnectionsForAttentionFailure(userId: string): number {
    let closed = 0;
    for (const entry of [...this.connections]) {
      if (entry.userId !== userId || entry.role !== 'owner') continue;
      closed += 1;
      this.connections.delete(entry);
      try {
        entry.socket.close(ATTENTION_DELIVERY_FAILED_CLOSE_CODE, ATTENTION_DELIVERY_FAILED_CLOSE_REASON);
      } catch {
        // 忽略已关闭连接
      }
    }
    return closed;
  }

  /** 向单个连接投递收件箱失效帧；发送同步抛错或回调报错时脱敏记录并关闭连接触发重连重取。 */
  private sendAttentionChangeFrame(entry: TrackedSocket, frame: string): void {
    let failed = false;
    const fail = (err: unknown) => {
      if (failed) return;
      failed = true;
      this.connections.delete(entry);
      try {
        entry.socket.close(ATTENTION_DELIVERY_FAILED_CLOSE_CODE, ATTENTION_DELIVERY_FAILED_CLOSE_REASON);
      } catch {
        // 忽略已关闭连接
      }
      this.logAttentionDeliveryFailure('socket_send', 1, 1, true, err, { compensated: true });
    };
    try {
      entry.socket.send(frame, (err?: Error) => {
        if (err) fail(err);
      });
    } catch (err) {
      fail(err);
    }
  }

  /** 登记已通过鉴权的客户端连接 */
  public register(socket: WebSocket, user: AuthenticatedUser, attentionProtocol = false): TrackedSocket {
    const entry: TrackedSocket = {
      socket,
      userId: user.id,
      role: user.role,
      lastActivityAt: Date.now(),
      sid: user.sid,
      tokenVersion: user.tokenVersion,
      dataEpoch: user.dataEpoch,
      tokenDataEpoch: user.tokenDataEpoch,
      permissionGeneration: user.permissionGeneration,
      attentionProtocol,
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

  /** 心跳出口：为该连接按当前权威上下文签发绑定其 sid 的水位；失权/旧代/失败返回 null。 */
  public async heartbeatWatermark(entry: TrackedSocket): Promise<{
    watermark: string; watermarkSignature: string; watermarkSnapshotAt: string; watermarkValidUntil: string;
  } | null> {
    if (!this.protocolDb || !this.protocolSecret || !this.canSend()) return null;
    if (entry.role !== 'owner' || !entry.sid) return null;
    const gate = await loadAttentionDeliveryGate(this.protocolDb, entry.userId, this.protocolSecret);
    if (!gate || !this.canSend()) return null;
    if (
      entry.tokenVersion !== gate.ownerTokenVersion ||
      entry.tokenDataEpoch !== gate.dataEpoch ||
      !gate.activeSessionIds.has(entry.sid)
    ) return null;
    // 水位按当前权限代重新签发；已撤销的登录/账号不再收到该连接的水位。
    return signConnectionWatermark(this.protocolSecret, gate, entry.userId, entry.sid);
  }

  /**
   * 仅向此主人账号且当前代/权限仍有效的在线连接发送收件箱变更。
   * 内部 outbox 的变更先进入顺序队列；真正入 socket 前重新读取当前权威数据代、权限代、
   * 账号状态与登录 sid，并为每个连接按其 sid 单独签发同版水位。
   */
  public sendCodeAttentionChanged(
    userId: string,
    payload: CodeAttentionChanged & { dataEpoch?: string } & LegacyCheckpointMeta,
    meta: LegacyCheckpointMeta = {}
  ): void {
    this.attentionDeliveryChain = this.attentionDeliveryChain
      .then(() => this.deliverAttentionChanged(userId, payload, meta))
      .catch((err) => {
        this.logAttentionDeliveryFailure('unexpected', 1, 1, true, err);
      });
  }

  /** 旧端检查点帧：真正进入发送队列时再次核对当前维护/权限/登录/数据代，只投递给未声明当前协议的旧连接。 */
  public sendLegacyAttentionCheckpoint(
    userId: string,
    payload: {
      revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch: string;
      permissionGeneration?: string;
    }
  ): void {
    this.attentionDeliveryChain = this.attentionDeliveryChain
      .then(() => this.deliverLegacyAttentionCheckpoint(userId, payload))
      .catch((err) => {
        this.logAttentionDeliveryFailure('unexpected', 1, 1, true, err);
      });
  }

  /**
   * 在同一 READ COMMITTED 事务内取得与撤权/吊销写冲突的行锁：数据代 → 权限代 →
   * 目标登录行（按 sid 排序，与恢复删除顺序一致，避免死锁）→ 主人用户行。
   * 锁齐后由调用方在同一事务内重新读取权威 gate、同步完成 socket.send/兼容入队，
   * 事务提交或回滚后才释放锁；期间任何撤权、SID 吊销、账号/令牌版本或数据代写入都必须等待。
   */
  private async lockAttentionDeliveryAuthorizationRows(
    tx: DbTx,
    userId: string,
    sids: string[]
  ): Promise<void> {
    await tx.query(`SET LOCAL lock_timeout = '${ATTENTION_DELIVERY_LOCK_TIMEOUT_MS}ms'`);
    const epochRows = await tx.query<{ singleton: boolean }>(
      'SELECT singleton FROM backup_restore_data_epoch WHERE singleton FOR SHARE'
    );
    if (!epochRows.length) throw new Error('Attention delivery data epoch row is missing');
    const permissionRows = await tx.query<{ singleton: boolean }>(
      'SELECT singleton FROM code_attention_permission_state WHERE singleton FOR SHARE'
    );
    if (!permissionRows.length) throw new Error('Attention delivery permission state row is missing');
    const sortedSids = [...new Set(sids.filter(Boolean))].sort();
    for (const sid of sortedSids) {
      await tx.query(
        `SELECT id FROM user_sessions WHERE id = $1::uuid AND user_id = $2::uuid FOR SHARE`,
        [sid, userId]
      );
    }
    const userRows = await tx.query<{ id: string }>(
      `SELECT id FROM users
        WHERE id = $1 AND role = 'owner' AND status = 'active'
        FOR SHARE`,
      [userId]
    );
    if (!userRows.length) throw new Error('Attention delivery owner account is missing or inactive');
  }

  /**
   * 事务内最终复核：单条 SQL 读取当前权威 gate 与旧端兼容模式（同一语句快照），
   * 配合已持有的 FOR SHARE 行锁，确定“撤权先提交则此处可见、交接先完成则撤权阻塞至提交”的顺序。
   */
  private async readDeliveryGateTx(
    tx: DbTx,
    userId: string,
    secret: string,
    legacyTablePresent: boolean
  ): Promise<{ gate: AttentionDeliveryGate | null; legacyOwner: boolean }> {
    const legacyExpr = legacyTablePresent
      ? `EXISTS (SELECT 1 FROM code_attention_legacy_checkpoints c
                   JOIN backup_restore_data_epoch b ON b.singleton
                  WHERE c.owner_user_id = u.id AND c.data_epoch = b.data_epoch AND c.legacy_mode = TRUE)`
      : 'FALSE';
    const [row] = await tx.query<{
      role: string;
      status: string;
      token_version: number;
      revision: string;
      data_epoch: string | null;
      permission_generation: string | null;
      snapshot_at: string;
      valid_until: string;
      active_session_ids: string[] | null;
      legacy_mode: boolean;
    }>(
      `WITH t AS (SELECT clock_timestamp() AS ts)
       SELECT u.role, u.status, u.token_version,
         COALESCE((SELECT revision::text FROM code_attention_owner_state WHERE owner_user_id = u.id), '0') AS revision,
         (SELECT data_epoch::text FROM backup_restore_data_epoch WHERE singleton) AS data_epoch,
         (SELECT generation::text FROM code_attention_permission_state WHERE singleton) AS permission_generation,
         to_char((SELECT ts FROM t) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS snapshot_at,
         to_char(((SELECT ts FROM t) + INTERVAL '${ATTENTION_WATERMARK_TTL_SECONDS} seconds') AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_until,
         COALESCE((SELECT array_agg(s.id::text ORDER BY s.id) FROM user_sessions s
                    WHERE s.user_id = u.id AND s.revoked_at IS NULL), ARRAY[]::text[]) AS active_session_ids,
         ${legacyExpr} AS legacy_mode
       FROM users u WHERE u.id = $1 AND u.role = 'owner' AND u.status = 'active'`,
      [userId]
    );
    if (!row?.data_epoch || !row.permission_generation) return { gate: null, legacyOwner: false };
    const activeSessionIds = new Set(row.active_session_ids ?? []);
    const permissionGeneration = computePermissionGeneration(row.permission_generation, row.token_version);
    const watermarkSignature = signAttentionWatermark(secret, {
      subjectId: userId,
      sid: [...activeSessionIds][0] ?? '',
      permissionGeneration,
      dataEpoch: row.data_epoch,
      watermark: row.revision,
      snapshotAt: row.snapshot_at,
      validUntil: row.valid_until,
    });
    return {
      gate: {
        dataEpoch: row.data_epoch,
        permissionGeneration,
        ownerTokenVersion: row.token_version,
        watermark: row.revision,
        watermarkSignature,
        watermarkSnapshotAt: row.snapshot_at,
        watermarkValidUntil: row.valid_until,
        activeSessionIds,
      },
      legacyOwner: Boolean(row.legacy_mode),
    };
  }

  /**
   * 读取检查点派生表迁移能力：成功且明确返回 null 才表示表不存在；查询异常/空结果/格式错误一律抛出按未知处理。
   * PG 走同一连接池的独立连接，服务端 statement_timeout 取消超时语句并以客户端 query_timeout 兜底，
   * 任何失败/超时都销毁该连接而不把仍在执行的语句归还连接池；PGlite 为进程内单连接引擎，直接走 DbContext.query。
   */
  private async readLegacyCheckpointCapability(
    db: DbContext
  ): Promise<{ present: string | null } | undefined> {
    if (db.driver === 'postgres') {
      const pool = (db.db as unknown as {
        $client?: { connect?: () => Promise<BoundedProbeClient> };
      }).$client;
      if (!pool || typeof pool.connect !== 'function') {
        throw new Error('bounded checkpoint capability probe is unavailable');
      }
      const client = await pool.connect();
      let destroyConnection = false;
      try {
        await client.query({
          text: `SET statement_timeout = '${ATTENTION_CAPABILITY_PROBE_TIMEOUT_MS}ms'`,
          query_timeout: ATTENTION_CAPABILITY_PROBE_TIMEOUT_MS,
        });
        const result = await client.query<{ present: string | null }>({
          text: LEGACY_CHECKPOINT_PROBE_SQL,
          query_timeout: ATTENTION_CAPABILITY_PROBE_TIMEOUT_MS,
        });
        await client.query({
          text: 'RESET statement_timeout',
          query_timeout: ATTENTION_CAPABILITY_PROBE_TIMEOUT_MS,
        });
        return result.rows[0];
      } catch (err) {
        // 超时/取消/断连后连接可能仍处于异常事务或超时设置残留，销毁而非放回连接池。
        destroyConnection = true;
        throw err;
      } finally {
        client.release(destroyConnection ? new Error('checkpoint capability probe failed') : undefined);
      }
    }
    const rows = await db.query<{ present: string | null }>(LEGACY_CHECKPOINT_PROBE_SQL);
    return rows[0];
  }

  /** 检查点派生表是否已迁移：只有成功查询且明确无表（present 为 null）才算未迁移；异常/空结果/格式错误 fail closed。 */
  private async hasLegacyCheckpointTable(db: DbContext): Promise<boolean> {
    const row = await this.readLegacyCheckpointCapability(db);
    if (!row || (row.present !== null && typeof row.present !== 'string')) {
      throw new Error('invalid checkpoint capability probe result');
    }
    return row.present !== null;
  }

  private async deliverAttentionChanged(
    userId: string,
    payload: CodeAttentionChanged & { dataEpoch?: string } & LegacyCheckpointMeta,
    meta: LegacyCheckpointMeta = {}
  ): Promise<void> {
    if (!this.protocolDb || !this.protocolSecret || !this.canSend()) return;
    const db = this.protocolDb;
    const secret = this.protocolSecret;
    // 每次尝试重新探测迁移能力（放在交付事务外）：只有成功且明确无表才算未迁移；
    // 探测异常/空结果/格式错误进入下方 catch 的既有 3 次有界重试、退避与 1011 补偿。
    let loaded = false;
    for (let attempt = 1; attempt <= ATTENTION_DELIVERY_MAX_ATTEMPTS; attempt += 1) {
      if (!this.canSend()) return;
      let handedOff = false;
      try {
        const legacyTablePresent = await this.hasLegacyCheckpointTable(db);
        if (!this.canSend()) return;
        await db.withTransaction(async (tx) => {
          // 仅向事务开始前已登记且携带 sid/数据代的主人连接交接；新连接在锁外由重连重取权威状态。
          const targets = [...this.connections].filter((entry) =>
            entry.userId === userId && entry.role === 'owner' && entry.socket.readyState === 1
            && Boolean(entry.sid) && Boolean(entry.tokenDataEpoch));
          await this.lockAttentionDeliveryAuthorizationRows(
            tx, userId, targets.map((entry) => entry.sid!).filter(Boolean)
          );
          const { gate, legacyOwner } = await this.readDeliveryGateTx(tx, userId, secret, legacyTablePresent);
          if (!gate) return;
          // === 锁内最终复核之后的同步交接区：禁止在此后插入任何 await；事务结束才释放行锁 ===
          handedOff = true;
          if (!this.canSend()) return;
          const payloadEpoch = payload.dataEpoch;
          const rawRevision = String(payload.revision);
          if (!/^\d{1,19}$/.test(rawRevision) || typeof payload.refetchAll !== 'boolean' ||
              !Array.isArray(payload.affectedIds) || !payload.affectedIds.every((id) => typeof id === 'string')) return;
          // 形成该信号的权限代/数据代由真实事件路径携带；缺证据或与当前权威 gate 不一致时废弃旧 ID，
          // 只发送空 affectedIds 全量失效帧，绝不把旧事项标识重新标成当前代继续外发。
          const formationPermission = meta.permissionGeneration
            ?? (typeof payload.permissionGeneration === 'string' ? payload.permissionGeneration : '');
          const formationEpoch = payloadEpoch ?? '';
          const epochMismatch = Boolean(payloadEpoch) && payloadEpoch !== gate.dataEpoch;
          const missingBoundary = !formationPermission || !formationEpoch;
          const permissionMismatch = Boolean(formationPermission) && formationPermission !== gate.permissionGeneration;
          const stalePermission = epochMismatch || missingBoundary || permissionMismatch;
          // 数据代已切换时使用当前权威版本与当前代发失效，避免旧代版本号回灌当前连接。
          const revision = epochMismatch ? String(gate.watermark) : rawRevision;
          const affectedIds = stalePermission ? [] : [...payload.affectedIds];
          const refetchAll = stalePermission ? true : payload.refetchAll;
          // 已登记旧端的主人：当前协议连接立即收帧，旧端连接由固定检查点节拍合并发布；旧帧不得直接透传内部信号。
          for (const entry of targets) {
            if (!this.connections.has(entry)) continue;
            if (entry.userId !== userId || entry.role !== 'owner' || entry.socket.readyState !== 1) continue;
            // 当前权威复核：已撤销/停用/提升令牌版本/旧数据代/无 sid 的连接零相关帧（含空数组版本帧）。
            // 项目/会话权限代变化时仍向当前有效主人连接送出失效帧，但该帧水位按最新权限代重新签发。
            if (!entry.sid || !entry.tokenDataEpoch) continue;
            if (entry.tokenVersion !== gate.ownerTokenVersion ||
                entry.tokenDataEpoch !== gate.dataEpoch ||
                !gate.activeSessionIds.has(entry.sid)) continue;
            if (legacyOwner && !entry.attentionProtocol) continue;
            const watermark = signConnectionWatermark(secret, gate, userId, entry.sid);
            const framePayload = {
              revision,
              affectedIds: [...affectedIds],
              refetchAll,
              dataEpoch: gate.dataEpoch,
              ...watermark,
            };
            this.sendAttentionChangeFrame(entry, this.serializeEvent('code.attention.changed', framePayload));
          }
          if (legacyOwner) {
            // 即使当前没有旧端连接也登记待发布检查点，旧端重连后按节拍取得稳定版本与旧帧。
            this.compatibility?.queueLegacyChange(
              userId,
              {
                revision,
                affectedIds: [...affectedIds],
                refetchAll,
                // 携带形成时数据代/权限代；当前代失效帧仍保留旧形成代，让兼容发布按权限变化只发空 ID。
                dataEpoch: epochMismatch ? gate.dataEpoch : formationEpoch,
                permissionGeneration: formationPermission,
              },
              {
                ...(meta.committedAt ? { committedAt: meta.committedAt } : {}),
                ...(meta.observedSourceVersion ? { observedSourceVersion: meta.observedSourceVersion } : {}),
              }
            );
          }
        });
        loaded = true;
        break;
      } catch (err) {
        // 已交接给本地 socket 的帧不能撤回也不能重发；按既有补偿关闭主人连接触发重连重取。
        if (handedOff) {
          const compensatedConnections = this.closeOwnerConnectionsForAttentionFailure(userId);
          this.logAttentionDeliveryFailure('unexpected', 1, 1, true, err, { compensatedConnections });
          return;
        }
        const exhausted = attempt === ATTENTION_DELIVERY_MAX_ATTEMPTS;
        if (exhausted) {
          const compensatedConnections = this.closeOwnerConnectionsForAttentionFailure(userId);
          this.logAttentionDeliveryFailure(
            'gate_query', attempt, ATTENTION_DELIVERY_MAX_ATTEMPTS, true, err, { compensatedConnections }
          );
          return;
        }
        this.logAttentionDeliveryFailure('gate_query', attempt, ATTENTION_DELIVERY_MAX_ATTEMPTS, false, err);
        await waitAttentionDeliveryRetry(ATTENTION_DELIVERY_RETRY_DELAYS_MS[attempt - 1] ?? 50);
      }
    }
    if (!loaded) return;
  }

  private async deliverLegacyAttentionCheckpoint(
    userId: string,
    payload: {
      revision: string; affectedIds: string[]; refetchAll: boolean; dataEpoch: string;
      permissionGeneration?: string;
    }
  ): Promise<void> {
    if (!this.protocolDb || !this.protocolSecret || !this.canSend()) return;
    const db = this.protocolDb;
    const secret = this.protocolSecret;
    const revision = String(payload.revision);
    if (!/^\d{1,19}$/.test(revision) || typeof payload.refetchAll !== 'boolean' ||
        !Array.isArray(payload.affectedIds) || !payload.affectedIds.every((id) => typeof id === 'string')) return;
    const initialTargets = [...this.connections].filter((entry) =>
      entry.userId === userId && entry.role === 'owner' && entry.socket.readyState === 1
      && !entry.attentionProtocol && Boolean(entry.sid) && Boolean(entry.tokenDataEpoch));
    if (!initialTargets.length) return;
    for (let attempt = 1; attempt <= ATTENTION_DELIVERY_MAX_ATTEMPTS; attempt += 1) {
      if (!this.canSend()) return;
      let handedOff = false;
      try {
        // 与普通出口相同：每次尝试在交付事务外重新探测迁移能力，失败进入既有重试与 1011 补偿。
        const legacyTablePresent = await this.hasLegacyCheckpointTable(db);
        if (!this.canSend()) return;
        await db.withTransaction(async (tx) => {
          // 与 deliverAttentionChanged 相同锁序：epoch → permission → 目标会话（排序）→ 用户行。
          await this.lockAttentionDeliveryAuthorizationRows(
            tx, userId, initialTargets.map((entry) => entry.sid!).filter(Boolean)
          );
          const { gate, legacyOwner } = await this.readDeliveryGateTx(tx, userId, secret, legacyTablePresent);
          if (!gate || !legacyOwner) return;
          // === 锁内最终复核之后的同步交接区：禁止在此后插入任何 await；事务结束才释放行锁 ===
          handedOff = true;
          if (!this.canSend()) return;
          if (payload.dataEpoch !== gate.dataEpoch) return;
          // 形成检查点/待发帧时的权限代必须与当前实际交接一致；缺失或变化后旧 ID 一律不外发，只发送空 ID 全量失效帧。
          const permissionChanged = !payload.permissionGeneration ||
            payload.permissionGeneration !== gate.permissionGeneration;
          const affectedIds = permissionChanged ? [] : payload.affectedIds;
          const refetchAll = permissionChanged ? true : payload.refetchAll;
          for (const entry of initialTargets) {
            if (!this.connections.has(entry)) continue;
            if (entry.userId !== userId || entry.role !== 'owner' || entry.socket.readyState !== 1) continue;
            if (entry.attentionProtocol) continue;
            if (!entry.sid || !entry.tokenDataEpoch) continue;
            if (entry.tokenVersion !== gate.ownerTokenVersion ||
                entry.tokenDataEpoch !== gate.dataEpoch ||
                !gate.activeSessionIds.has(entry.sid)) continue;
            // 旧帧水位绑定检查点版本号，但上下文时点/权限代按本次真正发送时重查的当前权威值重新签发。
            const watermark = signConnectionWatermark(
              secret, { ...gate, watermark: revision }, userId, entry.sid
            );
            const framePayload = {
              revision,
              affectedIds: [...affectedIds],
              refetchAll,
              dataEpoch: gate.dataEpoch,
              ...watermark,
            };
            this.sendAttentionChangeFrame(entry, this.serializeEvent('code.attention.changed', framePayload));
          }
        });
        break;
      } catch (err) {
        if (handedOff) {
          const compensatedConnections = this.closeOwnerConnectionsForAttentionFailure(userId);
          this.logAttentionDeliveryFailure('unexpected', 1, 1, true, err, { compensatedConnections });
          return;
        }
        const exhausted = attempt === ATTENTION_DELIVERY_MAX_ATTEMPTS;
        if (exhausted) {
          const compensatedConnections = this.closeOwnerConnectionsForAttentionFailure(userId);
          this.logAttentionDeliveryFailure(
            'gate_query', attempt, ATTENTION_DELIVERY_MAX_ATTEMPTS, true, err, { compensatedConnections }
          );
          return;
        }
        this.logAttentionDeliveryFailure('gate_query', attempt, ATTENTION_DELIVERY_MAX_ATTEMPTS, false, err);
        await waitAttentionDeliveryRetry(ATTENTION_DELIVERY_RETRY_DELAYS_MS[attempt - 1] ?? 50);
      }
    }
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

  /**
   * S9：单个登录会话（sid）退出/吊销时只断开绑定该 sid 的实时连接；
   * 其他设备/浏览器会话不受影响，先推送 session.revoked 再以 4001 关闭。
   */
  public revokeSessionSockets(
    sid: string,
    reason = '登录会话已失效，请重新登录'
  ): number {
    const frame = this.serializeEvent<WsRevokedPayload>('session.revoked', {
      reason,
    });
    let closedCount = 0;
    for (const entry of [...this.connections]) {
      if (!entry.sid || entry.sid !== sid) continue;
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
  clientHub.attachProtocol(dbContext, signingSecret, app.log);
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
    const headerProtocol = isCurrentAttentionProtocol(req.headers as Record<string, unknown>);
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

      // 鉴权暂态异常同样只输出固定安全类别，避免原始错误正文/栈或自定义 name/code 泄露。
      app.log.error(
        {
          event: 'ws_client_auth_transient_error',
          errorName: safeRealtimeErrorName(err),
          errorCode: safeRealtimeErrorCode(err),
        },
        'WebSocket 鉴权期间发生暂态服务异常'
      );
      try {
        socket.close(1011, 'INTERNAL_ERROR');
      } catch {
        // 忽略
      }
    };

    let authInFlight = false;

    const verifyAndActivate = (token: string, attentionProtocol = false) => {
      // 防重复发送首帧 auth 导致的异步重入重复注册
      if (authInFlight || authenticatedEntry) {
        return;
      }
      authInFlight = true;
      clearAuthTimer();
      authenticateToken(dbContext, token, signingSecret)
        .then(async (user) => {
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
          const connectedPayload: Record<string, unknown> = { userId: user.id, role: user.role };
          if (user.sid) connectedPayload.sid = user.sid;
          // 鉴权握手出口：当前主人新登录携完整签名水位；旧令牌/家人不暴露主人水位。
          if (user.role === 'owner' && user.sid && user.tokenDataEpoch) {
            const watermark = await issueAttentionWatermarkForActor(dbContext, {
              subjectId: user.id,
              sid: user.sid,
              role: user.role,
              tokenVersion: user.tokenVersion,
            });
            connectedPayload.dataEpoch = watermark.dataEpoch;
            connectedPayload.permissionGeneration = watermark.permissionGeneration;
            connectedPayload.watermark = watermark.watermark;
            connectedPayload.watermarkSignature = watermark.watermarkSignature;
            connectedPayload.watermarkSnapshotAt = watermark.watermarkSnapshotAt;
            connectedPayload.watermarkValidUntil = watermark.watermarkValidUntil;
          }
          authenticatedEntry = clientHub.register(socket, user, attentionProtocol || headerProtocol);
          if (socket.readyState !== 1) return;
          socket.send(
            JSON.stringify({
              type: 'ws.connected',
              payload: connectedPayload,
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
      let msg: { type?: string; token?: string; attentionProtocol?: unknown };
      try {
        msg = JSON.parse(String(raw)) as { type?: string; token?: string; attentionProtocol?: unknown };
      } catch {
        return;
      }

      // 尚未鉴权时接收首帧 { type: 'auth', token, attentionProtocol? }
      if (!authenticatedEntry) {
        if (msg.type === 'auth' && typeof msg.token === 'string' && msg.token) {
          verifyAndActivate(msg.token, msg.attentionProtocol === ATTENTION_CLIENT_PROTOCOL);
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
      const entry = authenticatedEntry;
      entry.lastActivityAt = Date.now();
      if (msg.type === 'ping' && socket.readyState === 1) {
        const pingMsg = msg as {
          nonce?: unknown;
          payload?: { nonce?: unknown };
        };
        const nonce =
          typeof pingMsg.nonce === 'string'
            ? pingMsg.nonce
            : typeof pingMsg.payload?.nonce === 'string'
              ? pingMsg.payload.nonce
              : undefined;
        // 心跳出口：当前主人连接随 pong 下发同上下文签名水位；校验失败/旧连接不含水位。
        void (async () => {
          const payload: Record<string, unknown> = { nonce };
          try {
            const watermark = await clientHub.heartbeatWatermark(entry);
            if (watermark) Object.assign(payload, watermark);
          } catch {
            // 心跳水位签发失败不伪造签名，仅回基础 pong。
          }
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({
              type: 'pong',
              payload,
              timestamp: new Date().toISOString(),
            }));
          }
        })();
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
