/**
 * B2-4：Worker 原生进程所有权注册表。
 * 只记录本安装启动的原生助手子进程；启动时对账并安全停止遗留进程。
 *
 * R1 增强：
 * - 同一 NBotHome 下多个 Worker 实例通过文件锁互斥读改写，避免互相覆盖；
 * - 每条记录带持有者 Worker 进程标识；持有者仍存活时不误杀其子进程；
 * - 停止失败会保留记录并返回会话，供启动流程阻断该会话恢复。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeKind } from '@nbot/shared';

export interface ProcessEntry {
  pid: number | null;
  startedAt: string;
  installId: string;
  sessionId: string;
  runtimeKind: RuntimeKind;
  externalRef: string | null;
  cwd: string;
  accountFingerprint: string | null;
  updatedAt: string;
  /** R1：持有该会话的 Worker 进程；历史记录可能缺失 */
  ownerPid?: number | null;
  /** R1：持有者 Worker 进程启动标识，用于防止 PID 复用 */
  ownerStartedAt?: string | null;
}

interface ProcessRegistryFile {
  version: 1;
  entries: ProcessEntry[];
}

export interface ProcessRegistryOptions {
  nbotHome: string;
  installId: string;
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
  getStartTime?: (pid: number) => Promise<string | null>;
  stopTree?: (pid: number) => Promise<void>;
  /** R1：文件锁等待上限；默认 10 秒 */
  lockTimeoutMs?: number;
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function defaultGetStartTime(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'win32') {
      return await new Promise((resolve) => {
        execFile(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate`,
          ],
          { timeout: 3000, windowsHide: true },
          (error, stdout) => {
            if (error) return resolve(null);
            const text = stdout.toString().trim();
            resolve(text || null);
          }
        );
      });
    }
    const raw = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    const fields = raw.slice(close + 2).split(' ');
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

async function defaultStopTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile(
        'taskkill',
        ['/pid', String(pid), '/T', '/F'],
        { timeout: 10_000, windowsHide: true },
        (error) => (error ? reject(error) : resolve())
      );
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    process.kill(pid, 'SIGTERM');
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // 已退出
  }
}

export class ProcessRegistry {
  private readonly filePath: string;
  private readonly installId: string;
  private readonly now: () => Date;
  private readonly isAlive: (pid: number) => boolean;
  private readonly getStartTime: (pid: number) => Promise<string | null>;
  private readonly stopTree: (pid: number) => Promise<void>;
  private readonly lockTimeoutMs: number;
  private entries: ProcessEntry[] = [];
  /** 同实例内的保存串行化；跨实例由文件锁保证 */
  private saveChain: Promise<void> = Promise.resolve();
  /** 同实例内所有注册表操作串行队列：避免并发 load/register 互相争抢或误删锁 */
  private opChain: Promise<void> = Promise.resolve();
  /** 本进程启动标识只探测一次，避免每次登记都拉起 PowerShell */
  private ownerStartedAtCache: string | null = null;

  constructor(options: ProcessRegistryOptions) {
    this.filePath = path.join(options.nbotHome, 'processes.json');
    this.installId = options.installId;
    this.now = options.now ?? (() => new Date());
    this.isAlive = options.isAlive ?? defaultIsAlive;
    this.getStartTime = options.getStartTime ?? defaultGetStartTime;
    this.stopTree = options.stopTree ?? defaultStopTree;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
  }

  async load(): Promise<void> {
    await this.withFileLock(async () => {
      this.entries = await this.readEntries();
    });
  }

  async register(input: {
    sessionId: string;
    runtimeKind: RuntimeKind;
    externalRef: string | null;
    cwd: string;
    pid: number | null;
    accountFingerprint?: string | null;
  }): Promise<void> {
    await this.withFileLock(async () => {
      const current = await this.readEntries();
      const startedAt =
        input.pid !== null
          ? (await this.getStartTime(input.pid)) ?? this.now().toISOString()
          : this.now().toISOString();
      const ownerStartedAt = await this.getOwnerStartedAt();
      const entry: ProcessEntry = {
        pid: input.pid,
        startedAt,
        installId: this.installId,
        sessionId: input.sessionId,
        runtimeKind: input.runtimeKind,
        externalRef: input.externalRef,
        cwd: input.cwd,
        accountFingerprint: input.accountFingerprint ?? null,
        updatedAt: this.now().toISOString(),
        ownerPid: process.pid,
        ownerStartedAt,
      };
      const next = [
        ...current.filter((item) => item.sessionId !== input.sessionId),
        entry,
      ];
      await this.writeEntries(next);
      this.entries = next;
    });
  }

  async remove(sessionId: string): Promise<void> {
    await this.withFileLock(async () => {
      const current = await this.readEntries();
      const next = current.filter((item) => item.sessionId !== sessionId);
      if (next.length === current.length) {
        this.entries = current;
        return;
      }
      await this.writeEntries(next);
      this.entries = next;
    });
  }

  async clear(): Promise<void> {
    await this.withFileLock(async () => {
      await this.writeEntries([]);
      this.entries = [];
    });
  }

  async list(): Promise<ProcessEntry[]> {
    return [...this.entries];
  }

  async reconcile(): Promise<{
    stopped: string[];
    skipped: string[];
    failed: string[];
  }> {
    const result = await this.withFileLock(async () => {
      const current = await this.readEntries();
      const stopped: string[] = [];
      const skipped: string[] = [];
      const failed: string[] = [];
      const keep: ProcessEntry[] = [];
      for (const entry of current) {
        if (entry.installId !== this.installId) {
          skipped.push(entry.sessionId);
          keep.push(entry);
          continue;
        }
        // 同一安装下另一个仍存活的 Worker 正在使用该进程：绝不误判为孤儿
        if (await this.isOwnedByLivePeer(entry)) {
          skipped.push(entry.sessionId);
          keep.push(entry);
          continue;
        }
        if (entry.pid === null || !this.isAlive(entry.pid)) {
          skipped.push(entry.sessionId);
          continue;
        }
        const currentStart = await this.getStartTime(entry.pid);
        if (!currentStart || currentStart !== entry.startedAt) {
          // PID 已复用或无法确认真实身份，保守跳过并移除记录
          skipped.push(entry.sessionId);
          continue;
        }
        try {
          await this.stopTree(entry.pid);
          stopped.push(entry.sessionId);
        } catch {
          failed.push(entry.sessionId);
          keep.push(entry);
        }
      }
      await this.writeEntries(keep);
      this.entries = keep;
      return { stopped, skipped, failed };
    });
    return result;
  }

  /** 判断记录是否由另一个仍存活的 Worker 实例持有（PID + 启动标识双重校验） */
  private async isOwnedByLivePeer(entry: ProcessEntry): Promise<boolean> {    const ownerPid = entry.ownerPid ?? null;
    if (!ownerPid || ownerPid === process.pid) return false;
    if (!this.isAlive(ownerPid)) return false;
    if (!entry.ownerStartedAt) return true;
    const current = await this.getStartTime(ownerPid);
    // 无法读取启动标识时保守视为仍被持有，宁可不清理也不误杀其他实例
    return current === null || current === entry.ownerStartedAt;
  }

  /** 本 Worker 进程启动标识（缓存）；无法读取时退化为当前时间并缓存 */
  private async getOwnerStartedAt(): Promise<string> {
    if (!this.ownerStartedAtCache) {
      this.ownerStartedAtCache =
        (await this.getStartTime(process.pid)) ?? this.now().toISOString();
    }
    return this.ownerStartedAtCache;
  }

  private async readEntries(): Promise<ProcessEntry[]> {
    try {
      const raw = await fs.promises.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as ProcessRegistryFile;
      return Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch {
      await fs.promises
        .rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`)
        .catch(() => undefined);
      return [];
    }
  }

  private async writeEntries(entries: ProcessEntry[]): Promise<void> {
    const snapshot = entries.map((entry) => ({ ...entry }));
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    const payload: ProcessRegistryFile = { version: 1, entries: snapshot };
    const run = async (): Promise<void> => {
      await fs.promises.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
      await fs.promises.rename(tmp, this.filePath);
    };
    const next = this.saveChain.catch(() => undefined).then(run);
    this.saveChain = next.catch(() => undefined);
    await next;
  }

  /** 进程内互斥：同一实例的 load/register/remove/clear/reconcile 严格串行 */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.catch(() => undefined).then(fn);
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** 跨进程互斥：唯一锁文件 + 持有者存活/超时判定；进程内先经 opChain 串行 */
  private withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.runExclusive(() => this.withFileLockUnlocked(fn));
  }

  private async withFileLockUnlocked<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.filePath}.lock`;
    await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      const token = randomUUID();
      try {
        const handle = await fs.promises.open(lockPath, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, at: Date.now(), token }),
            'utf8'
          );
          return await fn();
        } finally {
          await handle.close().catch(() => undefined);
          await this.releaseLock(lockPath, token);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // 锁持有者已退出或锁过期时清理，继续重试
        const state = await this.readLockState(lockPath);
        if (state && this.isStaleLockState(state)) {
          // 删除前按 token 复核，避免两个进程同时清锁时误删他人刚重建的新锁
          await this.removeStaleLock(lockPath, state.token);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('进程注册表文件锁等待超时');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  /** 只释放自己持有的锁（token 匹配），避免误删后来者重建的锁 */
  private async releaseLock(lockPath: string, token: string): Promise<void> {
    const current = await this.readLockState(lockPath);
    if (current?.token !== token) return;
    await fs.promises.rm(lockPath, { force: true }).catch(() => undefined);
  }

  private async readLockState(lockPath: string): Promise<{
    pid: number;
    at: number;
    token: string;
  } | null> {
    try {
      const raw = await fs.promises.readFile(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as {
        pid?: number;
        at?: number;
        token?: string;
      };
      if (
        typeof parsed?.pid !== 'number' ||
        typeof parsed?.at !== 'number' ||
        typeof parsed?.token !== 'string'
      ) {
        return null;
      }
      return { pid: parsed.pid, at: parsed.at, token: parsed.token };
    } catch {
      // 锁文件正在写入或已损坏：短暂等待，超时由上层处理
      return null;
    }
  }

  private isStaleLockState(state: {
    pid: number;
    at: number;
  }): boolean {
    // 同进程持有的锁由 opChain 严格串行，绝不可判过期（测试里 isAlive 可能被 mock）
    if (state.pid === process.pid) return false;
    const age = Date.now() - state.at;
    if (age > 60_000) return true;
    return (
      Number.isInteger(state.pid) &&
      state.pid > 0 &&
      !this.isAlive(state.pid)
    );
  }

  /** 原子移走过期锁并复核 token；若移走的是别人新锁则尽量还原 */
  private async removeStaleLock(
    lockPath: string,
    expectedToken: string
  ): Promise<boolean> {
    const current = await this.readLockState(lockPath);
    if (!current || current.token !== expectedToken) return false;
    const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
    try {
      await fs.promises.rename(lockPath, stalePath);
    } catch {
      return false;
    }
    const moved = await this.readLockState(stalePath);
    if (moved?.token !== expectedToken) {
      // 竞态中移走了他人刚重建的新锁：立刻还原，绝不删除
      await fs.promises.rename(stalePath, lockPath).catch(() => undefined);
      return false;
    }
    await fs.promises.rm(stalePath, { force: true }).catch(() => undefined);
    return true;
  }
}
