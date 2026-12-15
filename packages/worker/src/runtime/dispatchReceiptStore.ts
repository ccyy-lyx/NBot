import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withStateFileLock } from './stateFileLock.js';

const MAX_RECEIPTS = 500;
const MAX_VERSION = 9223372036854775807n;

export function readDispatchVersion(value: unknown): string | null {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) &&
    BigInt(value) <= MAX_VERSION ? value : null;
}

export interface DispatchReceipt {
  sessionId: string;
  clientMsgId: string;
  dispatchSeq: string;
  stopEpoch: string;
  runId: string;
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

function validReceipt(entry: DispatchReceipt): boolean {
  return typeof entry?.sessionId === 'string' && typeof entry.clientMsgId === 'string' &&
    typeof entry.runId === 'string' && readDispatchVersion(entry.dispatchSeq) !== null &&
    readDispatchVersion(entry.stopEpoch) !== null;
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
      const session = this.getOrCreateSession(state, receipt.sessionId);
      if (BigInt(receipt.dispatchSeq) <= BigInt(session.dispatchSeq) ||
          BigInt(receipt.stopEpoch) < BigInt(session.stopEpoch) || session.stopEpoch !== session.stopAckEpoch) return null;
      session.dispatchSeq = receipt.dispatchSeq;
      // 更高的已确认 Hub 停止版本也作用于本端后续启动。
      if (session.stopEpoch !== receipt.stopEpoch) delete session.stopRunId;
      session.stopEpoch = receipt.stopEpoch;
      session.stopAckEpoch = receipt.stopEpoch;
      state.receipts.push(receipt);
      if (state.receipts.length > MAX_RECEIPTS) state.receipts.shift();
      await this.write(state);
      return { receipt, first: true };
    });
  }

  async probe(sessionId: string, clientMsgId: string, dispatchSeq: string | null): Promise<DispatchReceipt | undefined> {
    return this.withCurrent(async (state) => state.receipts.find((entry) =>
      entry.sessionId === sessionId && entry.clientMsgId === clientMsgId &&
      (dispatchSeq === null || entry.dispatchSeq === dispatchSeq)));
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
        Array.isArray(state.receipts) && state.receipts.every(validReceipt)) return state;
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
