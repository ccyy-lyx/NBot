import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ContextBlockedProofSchema,
  ContextDeliverySchema,
  WorkflowItemIdSchema,
  type ContextBlockedProof,
  type ContextDeliveryDto,
  type WorkflowItemId,
} from '@nbot/shared';
import { withStateFileLock } from './stateFileLock.js';

const MAX_RECEIPTS = 500;
const MAX_VERSION = 9223372036854775807n;

export function readDispatchVersion(value: unknown): string | null {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) &&
    BigInt(value) <= MAX_VERSION ? value : null;
}

export interface StoredInjectionReadEvidence {
  itemId: WorkflowItemId;
  at: string;
  purpose: 'injection';
}

/** 仅保存 ID、枚举、时间与过滤后的片段证明；消息正文或拼装后的 prompt 绝不进入账本。 */
export interface StoredContextDelivery {
  scopeKey: string;
  delivery: ContextDeliveryDto;
  readEvidence: StoredInjectionReadEvidence[];
  /** 仅执行前阻断且尚未接触外部助手时保存；旧收据缺省表示无证明，按未知处理。 */
  notSubmittedToAssistant?: ContextBlockedProof;
}

export interface DispatchReceipt {
  sessionId: string;
  clientMsgId: string;
  dispatchSeq: string;
  stopEpoch: string;
  runId: string;
  /** M2/S10：开始执行证明；必须在真正交给外部助手/启动进程之前持久落盘，缺省表示尚未开始。 */
  startedAt?: string;
  contextDelivery?: StoredContextDelivery;
}

interface SessionWatermark {
  sessionId: string;
  dispatchSeq: string;
  stopEpoch: string;
  stopAckEpoch: string;
  stopRunId?: string;
  cleanupBlocked?: { pid: number | null; registered: boolean };
}

interface StoreFile {
  version: 1;
  installId: string;
  id: string;
  sessions: SessionWatermark[];
  receipts: DispatchReceipt[];
  /** M2/S10：等待原安装补交停工证据的会话（命中会话不得用普通 abort_ack 代替，也不受收据淘汰）。 */
  pendingStopEvidence?: string[];
}

function validWatermark(entry: SessionWatermark): boolean {
  return typeof entry?.sessionId === 'string' && readDispatchVersion(entry.dispatchSeq) !== null &&
    readDispatchVersion(entry.stopEpoch) !== null && readDispatchVersion(entry.stopAckEpoch) !== null &&
    BigInt(entry.stopAckEpoch) <= BigInt(entry.stopEpoch) &&
    (entry.stopRunId === undefined || typeof entry.stopRunId === 'string') &&
    (entry.cleanupBlocked === undefined || (entry.cleanupBlocked !== null &&
      (entry.cleanupBlocked.pid === null || (Number.isInteger(entry.cleanupBlocked.pid) && entry.cleanupBlocked.pid > 0)) &&
      typeof entry.cleanupBlocked.registered === 'boolean'));
}

function validStoredContextDelivery(value: unknown): value is StoredContextDelivery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.scopeKey !== 'string' || !/^[0-9a-f]{64}$/.test(record.scopeKey)) return false;
  const delivery = ContextDeliverySchema.safeParse(record.delivery);
  if (!delivery.success) return false;
  if (!['pending', 'blocked', 'delivered', 'unknown'].includes(delivery.data.state)) return false;
  if (record.notSubmittedToAssistant !== undefined) {
    const proof = ContextBlockedProofSchema.safeParse(record.notSubmittedToAssistant);
    if (!proof.success || delivery.data.state !== 'blocked' ||
        proof.data.reason !== delivery.data.reason) return false;
  }
  if (!Array.isArray(record.readEvidence) || record.readEvidence.length > 16) return false;
  const seen = new Set<string>();
  for (const item of record.readEvidence) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !['itemId', 'at', 'purpose'].includes(key))) return false;
    if (!WorkflowItemIdSchema.safeParse(entry.itemId).success || entry.purpose !== 'injection' ||
        typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at)) || seen.has(String(entry.itemId))) return false;
    seen.add(String(entry.itemId));
  }
  return true;
}

function validReceipt(entry: DispatchReceipt): boolean {
  return typeof entry?.sessionId === 'string' && typeof entry.clientMsgId === 'string' &&
    typeof entry.runId === 'string' && readDispatchVersion(entry.dispatchSeq) !== null &&
    readDispatchVersion(entry.stopEpoch) !== null &&
    (entry.startedAt === undefined ||
      (typeof entry.startedAt === 'string' && Number.isFinite(Date.parse(entry.startedAt)))) &&
    (entry.contextDelivery === undefined || validStoredContextDelivery(entry.contextDelivery));
}

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

/** 已确认送达不可回退为 unknown；同代际重复收据保持幂等。 */
function mergeStoredContextDelivery(
  existing: StoredContextDelivery | undefined,
  incoming: StoredContextDelivery
): StoredContextDelivery | 'unchanged' | 'invalid' {
  if (!existing) return incoming;
  const old = existing.delivery;
  const next = incoming.delivery;
  if (old.state === 'delivered') {
    if (next.state === 'delivered' &&
        sameIdSet(old.effectiveExcludedIds, next.effectiveExcludedIds) &&
        sameIdSet(old.includedIds, next.includedIds)) return 'unchanged';
    if (next.state !== 'delivered') return 'unchanged';
    return 'invalid';
  }
  if (old.state === 'blocked') {
    // 已有“未交外部助手”证明的阻断不可再被同代际的迟到送达覆盖；无证明旧收据保持兼容。
    if (existing.notSubmittedToAssistant) return 'unchanged';
    if (next.state === 'delivered') return incoming;
    if (next.state === 'blocked' && incoming.notSubmittedToAssistant) return incoming;
    return 'unchanged';
  }
  if (old.state === 'unknown' || old.state === 'pending') {
    if (next.state === 'delivered' || next.state === 'blocked') return incoming;
    return 'unchanged';
  }
  return incoming;
}

/** 只保存派发身份和停止水位。接收事实和账本 ID 由同一次原子替换写入。 */
export class DispatchReceiptStore {
  private readonly file: string;
  private state: StoreFile | undefined;

  constructor(nbotHome: string, private readonly installId: string) {
    this.file = path.join(nbotHome, 'dispatch-receipts.json');
  }

  get id(): string | undefined { return this.state?.id; }

  async load(): Promise<void> {
    const dir = path.dirname(this.file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // Windows 的访问控制由用户目录 ACL 继承，chmod 不能证明其仅当前账号可读。
    if (process.platform !== 'win32') await fs.chmod(dir, 0o700);
    await this.withLock(async () => {
      const state = await this.read();
      if (state) {
        if (process.platform !== 'win32') await fs.chmod(this.file, 0o600);
        this.state = state;
        return;
      }
      await this.write({ version: 1, installId: this.installId, id: randomUUID(), sessions: [], receipts: [] });
    });
  }

  /** M2/S10：读回待补证会话集合（由 Worker 从运行目录清单装载后写入）。 */
  getPendingStopEvidence(): string[] {
    return [...(this.state?.pendingStopEvidence ?? [])];
  }

  /** M2/S10：标记待补证会话；命中会话拒绝新派发、拒绝普通 abort_ack 且收据不被条数上限淘汰。 */
  async markStopEvidencePending(sessionIds: string[], receiptStoreId: string): Promise<boolean> {
    return this.withCurrent(async (state) => {
      if (state.id !== receiptStoreId) return false;
      const current = new Set(state.pendingStopEvidence ?? []);
      const before = current.size;
      for (const sessionId of sessionIds) {
        if (typeof sessionId === 'string' && /^[a-f\d-]{36}$/i.test(sessionId)) current.add(sessionId.toLowerCase());
      }
      if (current.size === before) return true;
      state.pendingStopEvidence = [...current].sort();
      await this.write(state);
      return true;
    });
  }

  /**
   * M2/S10：补证获中枢确认后推进本地账本并解除会话阻塞。
   * 只做已确认版本的推进（stopAckEpoch 追平），绝不在提交前伪造确认。
   */
  async confirmStopEvidence(sessionId: string, epoch: string, receiptStoreId: string): Promise<boolean> {
    const version = readDispatchVersion(epoch);
    if (!version || version === '0') return false;
    return this.withCurrent(async (state) => {
      if (state.id !== receiptStoreId) return false;
      const session = this.getOrCreateSession(state, sessionId);
      const nextEpoch = BigInt(version) > BigInt(session.stopEpoch) ? version : session.stopEpoch;
      const nextAck = BigInt(version) > BigInt(session.stopAckEpoch) ? version : session.stopAckEpoch;
      const changed =
        session.stopEpoch !== nextEpoch ||
        session.stopAckEpoch !== nextAck ||
        session.stopRunId !== undefined ||
        state.pendingStopEvidence?.includes(sessionId) === true;
      session.stopEpoch = nextEpoch;
      session.stopAckEpoch = nextAck;
      if (BigInt(nextAck) >= BigInt(nextEpoch)) delete session.stopRunId;
      if (state.pendingStopEvidence) {
        state.pendingStopEvidence = state.pendingStopEvidence.filter((id) => id !== sessionId);
      }
      if (changed) await this.write(state);
      return true;
    });
  }

  getStop(sessionId: string): { stopEpoch: string; stopAckEpoch: string; stopRunId?: string } {
    const session = this.state?.sessions.find((item) => item.sessionId === sessionId);
    return { stopEpoch: session?.stopEpoch ?? '0', stopAckEpoch: session?.stopAckEpoch ?? '0',
      ...(session?.stopRunId ? { stopRunId: session.stopRunId } : {}) };
  }

  getBlockedCleanups(): Array<{ sessionId: string; pid: number | null; registered: boolean }> {
    return this.state?.sessions.flatMap((session) => session.cleanupBlocked
      ? [{ sessionId: session.sessionId, ...session.cleanupBlocked }] : []) ?? [];
  }

  async blockCleanup(sessionId: string, pid: number | null, registered: boolean): Promise<void> {
    await this.withCurrent(async (state) => {
      const session = this.getOrCreateSession(state, sessionId);
      session.cleanupBlocked = { pid, registered };
      await this.write(state);
    });
  }

  async confirmCleanup(sessionId: string): Promise<void> {
    await this.withCurrent(async (state) => {
      const session = this.getOrCreateSession(state, sessionId);
      if (!session.cleanupBlocked) return;
      delete session.cleanupBlocked;
      await this.write(state);
    });
  }

  /** 同键回执永久使用已记录的身份。过期或同世代冲突的帧不再启动。 */
  async accept(
    receipt: DispatchReceipt,
    receiptStoreId: string
  ): Promise<{ receipt: DispatchReceipt; first: boolean } | null> {
    return this.withCurrent(async (state) => {
      if (state.id !== receiptStoreId) return null;
      const previous = state.receipts.find((entry) => entry.sessionId === receipt.sessionId && entry.clientMsgId === receipt.clientMsgId);
      if (previous) return { receipt: previous, first: false };
      // M2/S10：待补证会话的停止门未解除前拒绝任何新派发（不接单、不写收据、不启动）。
      if (state.pendingStopEvidence?.includes(receipt.sessionId)) return null;
      const session = this.getOrCreateSession(state, receipt.sessionId);
      if (BigInt(receipt.dispatchSeq) <= BigInt(session.dispatchSeq) ||
          BigInt(receipt.stopEpoch) < BigInt(session.stopEpoch) || session.stopEpoch !== session.stopAckEpoch) return null;
      session.dispatchSeq = receipt.dispatchSeq;
      // 更高的已确认 Hub 停止版本也作用于本端后续启动。
      if (session.stopEpoch !== receipt.stopEpoch) delete session.stopRunId;
      session.stopEpoch = receipt.stopEpoch;
      session.stopAckEpoch = receipt.stopEpoch;
      state.receipts.push(receipt);
      // 条数淘汰绝不丢弃待补证会话的收据（它们仍被停工账本引用）。
      while (state.receipts.length > MAX_RECEIPTS) {
        const pinned = new Set(state.pendingStopEvidence ?? []);
        const index = state.receipts.findIndex((entry) => !pinned.has(entry.sessionId));
        if (index < 0) break;
        state.receipts.splice(index, 1);
      }
      await this.write(state);
      return { receipt, first: true };
    });
  }

  /**
   * M2/S10：执行前持久记录开始执行证明；必须在接触外部助手/启动子进程之前成功落盘。
   * 返回 false 表示同键收据不存在或账本号不匹配，调用方必须放弃执行。
   */
  async markStarted(
    sessionId: string,
    clientMsgId: string,
    dispatchSeq: string,
    receiptStoreId: string
  ): Promise<boolean> {
    return this.withCurrent(async (state) => {
      if (state.id !== receiptStoreId) return false;
      const receipt = state.receipts.find((entry) =>
        entry.sessionId === sessionId && entry.clientMsgId === clientMsgId);
      if (!receipt || receipt.dispatchSeq !== dispatchSeq) return false;
      if (receipt.startedAt !== undefined) return true;
      receipt.startedAt = new Date().toISOString();
      await this.write(state);
      return true;
    });
  }

  /** M2/S10：按会话与输入键读取收据（供停止/补证诊断核对开始执行证明）。 */
  async getReceipt(sessionId: string, clientMsgId: string): Promise<DispatchReceipt | undefined> {
    return this.withCurrent(async (state) => {
      const receipt = state.receipts.find((entry) =>
        entry.sessionId === sessionId && entry.clientMsgId === clientMsgId);
      return receipt ? { ...receipt } : undefined;
    });
  }

  async probe(sessionId: string, clientMsgId: string, dispatchSeq: string | null): Promise<DispatchReceipt | undefined> {
    return this.withCurrent(async (state) => state.receipts.find((entry) =>
      entry.sessionId === sessionId && entry.clientMsgId === clientMsgId &&
      (dispatchSeq === null || entry.dispatchSeq === dispatchSeq)));
  }

  /** 适配器确认接收后才记录送达证据；只与同一派发代际的接收收据绑定。 */
  async recordContextDelivery(input: {
    sessionId: string;
    clientMsgId: string;
    dispatchSeq: string;
    receiptStoreId: string;
    stored: StoredContextDelivery;
  }): Promise<{ receipt: DispatchReceipt; changed: boolean } | null> {
    if (!validStoredContextDelivery(input.stored)) return null;
    return this.withCurrent(async (state) => {
      if (state.id !== input.receiptStoreId) return null;
      const receipt = state.receipts.find((entry) =>
        entry.sessionId === input.sessionId && entry.clientMsgId === input.clientMsgId);
      if (!receipt || receipt.dispatchSeq !== input.dispatchSeq) return null;
      const merged = mergeStoredContextDelivery(receipt.contextDelivery, input.stored);
      if (merged === 'invalid') return null;
      if (merged === 'unchanged') return { receipt: { ...receipt }, changed: false };
      receipt.contextDelivery = merged;
      await this.write(state);
      return { receipt: { ...receipt }, changed: true };
    });
  }

  /** 重连/补证时取回本地收据上的送达证据，消息正文不在其中。 */
  async listContextDeliveries(): Promise<Array<{ receipt: DispatchReceipt; contextDelivery: StoredContextDelivery }>> {
    return this.withCurrent(async (state) => state.receipts.flatMap((entry) =>
      entry.contextDelivery ? [{ receipt: { ...entry }, contextDelivery: entry.contextDelivery }] : []));
  }

  /** 只在会话串行入口采纳 Hub 已经确认的停止版本，保留本机仍待确认的事实。 */
  async adoptConfirmedStop(sessionId: string, epoch: string, receiptStoreId: string, isIdle: () => boolean): Promise<void> {
    await this.withCurrent(async (state) => {
      if (state.id !== receiptStoreId || !isIdle()) return;
      const session = this.getOrCreateSession(state, sessionId);
      if (session.cleanupBlocked || session.stopEpoch !== session.stopAckEpoch || BigInt(epoch) <= BigInt(session.stopEpoch)) return;
      session.stopEpoch = epoch;
      session.stopAckEpoch = epoch;
      delete session.stopRunId;
      await this.write(state);
    });
  }

  async beginStop(sessionId: string, epoch: string, runId?: string): Promise<{
    status: 'pending' | 'confirmed' | 'stale'; runId?: string;
  }> {
    const [result] = await this.beginStops([{ sessionId, epoch, runId }]);
    return result;
  }

  /** 撤权批次共享一次账本写入，旧版本或已确认的目标保持原判定。 */
  async beginStops(stops: Array<{ sessionId: string; epoch: string; runId?: string }>): Promise<Array<{
    status: 'pending' | 'confirmed' | 'stale'; runId?: string;
  }>> {
    if (!stops.length) return [];
    return this.withCurrent(async (state) => {
      let changed = false;
      const results = stops.map(({ sessionId, epoch, runId }) => {
        const session = this.getOrCreateSession(state, sessionId);
        if (BigInt(epoch) < BigInt(session.stopEpoch)) return { status: 'stale' as const };
        if (epoch !== session.stopEpoch) {
          session.stopEpoch = epoch;
          session.stopRunId = runId ?? state.receipts.findLast((receipt) => receipt.sessionId === sessionId)?.runId;
          changed = true;
        } else if (runId && !session.stopRunId) {
          session.stopRunId = runId;
          changed = true;
        }
        return { status: epoch === session.stopAckEpoch ? 'confirmed' as const : 'pending' as const, runId: session.stopRunId };
      });
      if (changed) await this.write(state);
      return results;
    });
  }

  /** 只确认本批已经清理完成的目标。 */
  async confirmStops(stops: Array<{ sessionId: string; epoch: string }>): Promise<string[]> {
    if (!stops.length) return [];
    return this.withCurrent(async (state) => {
      const confirmed: string[] = [];
      let changed = false;
      for (const { sessionId, epoch } of stops) {
        const session = this.getOrCreateSession(state, sessionId);
        if (session.stopEpoch !== epoch || session.cleanupBlocked) continue;
        confirmed.push(sessionId);
        if (session.stopAckEpoch !== epoch) {
          session.stopAckEpoch = epoch;
          changed = true;
        }
      }
      if (changed) await this.write(state);
      return confirmed;
    });
  }

  async confirmStop(sessionId: string, epoch: string): Promise<boolean> {
    return (await this.confirmStops([{ sessionId, epoch }])).length === 1;
  }

  private getOrCreateSession(state: StoreFile, sessionId: string): SessionWatermark {
    const session = state.sessions.find((entry) => entry.sessionId === sessionId);
    if (session) return session;
    const next = { sessionId, dispatchSeq: '0', stopEpoch: '0', stopAckEpoch: '0' };
    state.sessions.push(next);
    return next;
  }

  private withCurrent<T>(fn: (state: StoreFile) => Promise<T>): Promise<T> {
    return this.withLock(async () => {
      const state = await this.read();
      if (!state || state.id !== this.id) throw new Error('派发接收账本已变化，请重新启动 Worker');
      this.state = state;
      return fn(structuredClone(state));
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withStateFileLock(this.file, {
      timeoutMs: 10_000,
      timeoutMessage: '派发接收账本文件锁等待超时',
      isAlive(pid) {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      },
    }, fn);
  }

  private async read(): Promise<StoreFile | undefined> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    let state: StoreFile | undefined;
    try {
      state = JSON.parse(raw) as StoreFile;
    } catch {
      return undefined;
    }
    if (state?.version === 1 && state.installId === this.installId && typeof state.id === 'string' &&
        /^[a-f\d-]{36}$/i.test(state.id) && Array.isArray(state.sessions) && state.sessions.every(validWatermark) &&
        Array.isArray(state.receipts) && state.receipts.every(validReceipt) &&
        (state.pendingStopEvidence === undefined ||
          (Array.isArray(state.pendingStopEvidence) &&
            state.pendingStopEvidence.every((id) => typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id))))) {
      if (state.pendingStopEvidence) state.pendingStopEvidence = [...new Set(state.pendingStopEvidence)].sort();
      return state;
    }
    return undefined;
  }

  private async write(state: StoreFile): Promise<void> {
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(state), { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
      // Windows readers and scanners can briefly hold the destination during replacement.
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(tmp, this.file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || attempt === 5 ||
              (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
      }
      // POSIX 还需刷新父目录，才能把原子替换后的目录项交给文件系统持久化。
      if (process.platform !== 'win32') {
        const directory = await fs.open(path.dirname(this.file), 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      this.state = state;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}
