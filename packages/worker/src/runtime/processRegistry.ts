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
import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeKind } from '@nbot/shared';
import { withStateFileLock } from './stateFileLock.js';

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
  /** M2/S10：把实际进程关联到派发原键与本次 Job（与停工账本同键，供停止与补证核对）。 */
  runId?: string | null;
  clientMsgId?: string | null;
  dispatchSeq?: string | null;
  receiptStoreId?: string | null;
  stopEpoch?: string | null;
}

interface ProcessRegistryFile {
  version: 1;
  entries: ProcessEntry[];
}

/** M2/S10：进程与派发原键的关联（全部为非秘密标识）。 */
export interface ProcessExecutionLink {
  runId: string;
  clientMsgId: string;
  dispatchSeq: string;
  receiptStoreId: string;
  stopEpoch: string;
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
    /** M2/S10：本次执行所属派发原键；缺省保持旧调用方兼容 */
    execution?: ProcessExecutionLink | null;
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
        ...(input.execution
          ? {
              runId: input.execution.runId,
              clientMsgId: input.execution.clientMsgId,
              dispatchSeq: input.execution.dispatchSeq,
              receiptStoreId: input.execution.receiptStoreId,
              stopEpoch: input.execution.stopEpoch,
            }
          : {}),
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

  /** M2/S10：按本次 Job 的运行标识查询已登记的真实进程（缺证返回空数组）。 */
  async listByRun(runId: string): Promise<ProcessEntry[]> {
    return this.entries.filter((entry) => entry.runId === runId).map((entry) => ({ ...entry }));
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

  private withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.runExclusive(() => withStateFileLock(this.filePath, {
      timeoutMs: this.lockTimeoutMs,
      timeoutMessage: '进程注册表文件锁等待超时',
      isAlive: this.isAlive,
    }, fn));
  }
}
