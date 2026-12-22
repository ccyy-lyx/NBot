/**
 * 桌面端内置 Worker 设备连接管理器（apps/server）
 * 职责：仅在当前 Hub 进程内存保存一次性连接票的 SHA-256 摘要、按安装递增的授权连接序列以及活连接上下文；
 * 明文票不落库、不写日志，连接在线只由当前活 socket 成立，历史 DB 心跳不参与判定。
 * 协作：WorkerHub 负责握手/心跳/关闭并调用本管理器；workerDevicePairing 取票成功后登记短票；
 * routes/code 与设备状态接口只读取活连接快照。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** 连接票有效期 60 秒（与共享契约 WORKER_DEVICE_TICKET_TTL_SECONDS 一致） */
export const WORKER_DEVICE_TICKET_TTL_MS = 60_000;
/** 票随机字节数：32 字节 base64url 为 43 个字符 */
const WORKER_DEVICE_TICKET_BYTES = 32;
const WORKER_DEVICE_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** 单进程内存票表上限，防止异常重试堆积；仅淘汰已过期或最早登记的记录 */
const MAX_TICKET_RECORDS = 10_000;

/** 设备 socket 只需的最小能力，便于测试注入与避免与 ws 类型强耦合 */
export interface WorkerDeviceSocket {
  readonly readyState: number;
  close(code?: number, reason?: string): void;
}

/** 取票成功后在内存登记的票记录（不含明文票，仅摘要与绑定上下文） */
export interface WorkerDeviceTicketRecord {
  ticketDigest: string;
  ownerId: string;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
  installId: string;
  revision: number;
  connectionId: string;
  nodeId: string | null;
  /** 同一安装按取票顺序单调递增的授权连接序列；旧序列不得驱逐新连接 */
  sequence: number;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface WorkerDeviceTicketIssueInput {
  ownerId: string;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
  installId: string;
  revision: number;
  connectionId?: string;
  nodeId?: string | null;
}

export interface IssuedWorkerDeviceTicket {
  ticket: string;
  expiresAt: string;
  connectionId: string;
  sequence: number;
}

export type WorkerDeviceTicketReserveFailure =
  | 'ticket_invalid'
  | 'ticket_expired'
  | 'ticket_stale'
  | 'ticket_install_mismatch';

export type WorkerDeviceTicketFinalizeResult =
  | { ok: true }
  | { ok: false; reason: WorkerDeviceTicketReserveFailure };

export interface WorkerDeviceTicketReservation {
  readonly record: WorkerDeviceTicketRecord;
  /** 校验失败或连接中断时释放占用，票在有效期内仍可被正确握手使用 */
  release(): void;
  /** 全部校验成功且即将发布连接时原子消费；同票并发只有一次成功 */
  finalize(): WorkerDeviceTicketFinalizeResult;
}

export type WorkerDeviceTicketReservationResult =
  | ({ ok: true } & WorkerDeviceTicketReservation)
  | { ok: false; reason: WorkerDeviceTicketReserveFailure };

/** 一条活设备连接上下文；新增设备连接不占用旧单槽 Hub 状态 */
export interface WorkerDeviceLiveConnection {
  readonly installId: string;
  readonly nodeId: string;
  readonly ownerId: string;
  readonly sid: string;
  readonly revision: number;
  readonly connectionId: string;
  readonly sequence: number;
  readonly socket: WorkerDeviceSocket;
  /** 本连接最近一次握手或心跳的单调时刻（由本管理器时钟计算） */
  lastSeenAtMs: number;
}

export interface WorkerDeviceRegisterConnectionInput {
  installId: string;
  nodeId: string;
  ownerId: string;
  sid: string;
  revision: number;
  connectionId: string;
  sequence: number;
  socket: WorkerDeviceSocket;
}

interface MutableTicketRecord extends WorkerDeviceTicketRecord {
  reserved: boolean;
}

function digestTicket(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex');
}

function isOpenSocket(socket: WorkerDeviceSocket | null | undefined): boolean {
  return Boolean(socket && socket.readyState === 1);
}

/**
 * 设备连接内存管理器。
 * 只允许 WorkerHub / pairing 在单个 Node 事件循环内同步读写，保证同票并发消费与序列判定无竞态。
 */
export class WorkerDeviceConnections {
  private readonly now: () => number;
  private readonly tickets = new Map<string, MutableTicketRecord>();
  private readonly latestSequenceByInstall = new Map<string, number>();
  private readonly connections = new Map<string, WorkerDeviceLiveConnection>();
  private readonly connectionBySocket = new WeakMap<object, WorkerDeviceLiveConnection>();
  private closed = false;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** 当前管理器使用的单调毫秒时钟（供心跳超时等判定保持同一时间依据） */
  public nowMs(): number {
    return this.now();
  }

  /**
   * 登记一张新的设备连接票：明文只返回给调用方一次，内存仅保存摘要。
   * 同一安装每取一次票序列递增；新序列立即令旧序列失效（旧票迟到不能驱逐新连接）。
   */
  public issueTicket(input: WorkerDeviceTicketIssueInput): IssuedWorkerDeviceTicket {
    if (this.closed) throw new Error('worker device connections closed');
    const now = this.now();
    this.pruneExpiredTickets(now);
    // 票表超限时先淘汰最早登记且未占用的记录，避免异常重试无限增长。
    while (this.tickets.size >= MAX_TICKET_RECORDS) {
      let evicted = false;
      for (const [digest, record] of this.tickets) {
        if (record.reserved) continue;
        this.tickets.delete(digest);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
    const ticket = randomBytes(WORKER_DEVICE_TICKET_BYTES).toString('base64url');
    const digest = digestTicket(ticket);
    const connectionId = input.connectionId ?? randomUUID();
    const sequence = (this.latestSequenceByInstall.get(input.installId) ?? 0) + 1;
    this.latestSequenceByInstall.set(input.installId, sequence);
    const expiresAtMs = now + WORKER_DEVICE_TICKET_TTL_MS;
    const record: MutableTicketRecord = {
      ticketDigest: digest,
      ownerId: input.ownerId,
      sid: input.sid,
      dataEpoch: input.dataEpoch,
      permissionGeneration: input.permissionGeneration,
      installId: input.installId,
      revision: input.revision,
      connectionId,
      nodeId: input.nodeId ?? null,
      sequence,
      issuedAtMs: now,
      expiresAtMs,
      reserved: false,
    };
    this.tickets.set(digest, record);
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
      connectionId,
      sequence,
    };
  }

  /**
   * 为设备 hello 预留一张票（不消费）：只校验格式、存在、未过期、安装号一致与最新授权序列。
   * 校验失败不改变票状态；成功后在 DB 校验通过时调用 finalize 原子消费，失败调用 release 归还。
   */
  public reserveTicket(
    rawTicket: unknown,
    normalizedInstallId: string
  ): WorkerDeviceTicketReservationResult {
    if (this.closed || typeof rawTicket !== 'string' || !WORKER_DEVICE_TICKET_PATTERN.test(rawTicket)) {
      return { ok: false, reason: 'ticket_invalid' };
    }
    const digest = digestTicket(rawTicket);
    const record = this.tickets.get(digest);
    if (!record) return { ok: false, reason: 'ticket_invalid' };
    const now = this.now();
    if (record.expiresAtMs <= now) {
      if (!record.reserved && this.tickets.get(digest) === record) this.tickets.delete(digest);
      return { ok: false, reason: 'ticket_expired' };
    }
    if (record.reserved) return { ok: false, reason: 'ticket_invalid' };
    if (record.installId !== normalizedInstallId) {
      return { ok: false, reason: 'ticket_install_mismatch' };
    }
    if (record.sequence < (this.latestSequenceByInstall.get(record.installId) ?? 0)) {
      this.tickets.delete(digest);
      return { ok: false, reason: 'ticket_stale' };
    }
    record.reserved = true;
    const lease: WorkerDeviceTicketReservation = {
      record,
      release: () => {
        if (record.reserved && this.tickets.get(digest) === record) record.reserved = false;
      },
      finalize: () => {
        if (this.closed || this.tickets.get(digest) !== record || !record.reserved) {
          return { ok: false, reason: 'ticket_invalid' };
        }
        const currentNow = this.now();
        if (record.expiresAtMs <= currentNow) {
          this.tickets.delete(digest);
          record.reserved = false;
          return { ok: false, reason: 'ticket_expired' };
        }
        // DB 校验期间若该安装又签发了更新的票，当前旧票按迟到处理且不得发布连接。
        if (record.sequence < (this.latestSequenceByInstall.get(record.installId) ?? 0)) {
          this.tickets.delete(digest);
          record.reserved = false;
          return { ok: false, reason: 'ticket_stale' };
        }
        this.tickets.delete(digest);
        record.reserved = false;
        return { ok: true };
      },
    };
    return { ok: true, ...lease };
  }

  /**
   * 登记一条新的设备连接上下文；同安装已有旧连接时由调用方在成功响应后关闭旧 socket。
   * 序列必须不早于当前连接，防止任何迟到握手覆盖新连接。
   */
  public registerConnection(input: WorkerDeviceRegisterConnectionInput):
    | { ok: true; connection: WorkerDeviceLiveConnection; replaced: WorkerDeviceLiveConnection | null }
    | { ok: false; reason: 'ticket_stale' } {
    if (this.closed) return { ok: false, reason: 'ticket_stale' };
    const existing = this.connections.get(input.installId) ?? null;
    if (existing && existing.socket !== input.socket && existing.sequence >= input.sequence) {
      return { ok: false, reason: 'ticket_stale' };
    }
    const connection: WorkerDeviceLiveConnection = {
      installId: input.installId,
      nodeId: input.nodeId,
      ownerId: input.ownerId,
      sid: input.sid,
      revision: input.revision,
      connectionId: input.connectionId,
      sequence: input.sequence,
      socket: input.socket,
      lastSeenAtMs: this.now(),
    };
    this.connections.set(input.installId, connection);
    this.connectionBySocket.set(input.socket as unknown as object, connection);
    return { ok: true, connection, replaced: existing };
  }

  /** 新连接注册确认发送失败时恢复被替换前的旧连接（仅当旧 socket 仍打开且未被其他连接占用） */
  public restoreConnection(previous: WorkerDeviceLiveConnection): boolean {
    if (this.closed || !isOpenSocket(previous.socket)) return false;
    const current = this.connections.get(previous.installId) ?? null;
    if (current && current !== previous) return false;
    this.connections.set(previous.installId, previous);
    this.connectionBySocket.set(previous.socket as unknown as object, previous);
    return true;
  }

  /** 当前活连接（socket 已打开且未被新连接替换）；无连接或已失效返回 null */
  public getLiveConnection(installId: string): WorkerDeviceLiveConnection | null {
    if (this.closed) return null;
    const connection = this.connections.get(installId);
    if (!connection || !isOpenSocket(connection.socket)) return null;
    return connection;
  }

  /** 由入站 socket 反查当前连接；旧连接/已替换 socket 一律返回 null */
  public getConnectionBySocket(socket: WorkerDeviceSocket): WorkerDeviceLiveConnection | null {
    if (this.closed) return null;
    const connection = this.connectionBySocket.get(socket as unknown as object);
    if (!connection || !isOpenSocket(connection.socket)) return null;
    const current = this.connections.get(connection.installId);
    return current === connection && connection.socket === socket ? connection : null;
  }

  /** 当前连接的心跳刷新；只更新当前连接自己的最近见到时刻 */
  public touchConnection(socket: WorkerDeviceSocket): WorkerDeviceLiveConnection | null {
    const connection = this.getConnectionBySocket(socket);
    if (!connection) return null;
    connection.lastSeenAtMs = this.now();
    return connection;
  }

  /** 仅移除该 socket 自己对应的当前连接；迟到旧 close 不影响已替换的新连接或其他安装 */
  public removeSocket(socket: WorkerDeviceSocket): WorkerDeviceLiveConnection | null {
    const connection = this.connectionBySocket.get(socket as unknown as object);
    if (!connection) return null;
    const current = this.connections.get(connection.installId);
    if (current !== connection || connection.socket !== socket) return null;
    this.connections.delete(connection.installId);
    this.connectionBySocket.delete(socket as unknown as object);
    return connection;
  }

  /** 心跳超时清理：返回已从在线映射移除的连接，由调用方关闭对应 socket */
  public pruneStaleConnections(timeoutMs: number): WorkerDeviceLiveConnection[] {
    if (this.closed) return [];
    const now = this.now();
    const stale: WorkerDeviceLiveConnection[] = [];
    for (const [installId, connection] of this.connections) {
      if (now - connection.lastSeenAtMs <= timeoutMs) continue;
      this.connections.delete(installId);
      this.connectionBySocket.delete(connection.socket as unknown as object);
      stale.push(connection);
    }
    return stale;
  }

  /** 服务停机：丢弃全部未消费票与在线连接，并关闭仍打开的设备 socket */
  public closeAll(): void {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.connections.values()];
    this.connections.clear();
    this.tickets.clear();
    this.latestSequenceByInstall.clear();
    for (const connection of active) {
      try {
        if (isOpenSocket(connection.socket)) connection.socket.close(1001, 'hub shutdown');
      } catch {
        // 忽略关闭异常
      }
    }
  }

  private pruneExpiredTickets(now: number): void {
    for (const [digest, record] of this.tickets) {
      if (!record.reserved && record.expiresAtMs <= now) this.tickets.delete(digest);
    }
  }
}
