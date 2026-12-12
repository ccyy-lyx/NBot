/**
 * B2-4：Worker 原生进程所有权注册表。
 * 只记录本安装启动的原生助手子进程；启动时对账并安全停止遗留进程。
 */
import { execFile } from 'node:child_process';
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
  private entries: ProcessEntry[] = [];
  /** 同一实例的并发保存串行化，避免 rename 竞态 */
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: ProcessRegistryOptions) {
    this.filePath = path.join(options.nbotHome, 'processes.json');
    this.installId = options.installId;
    this.now = options.now ?? (() => new Date());
    this.isAlive = options.isAlive ?? defaultIsAlive;
    this.getStartTime = options.getStartTime ?? defaultGetStartTime;
    this.stopTree = options.stopTree ?? defaultStopTree;
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as ProcessRegistryFile;
      this.entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch {
      this.entries = [];
      await fs.promises
        .rename(
          this.filePath,
          `${this.filePath}.corrupt-${Date.now()}`
        )
        .catch(() => undefined);
    }
  }

  async register(input: {
    sessionId: string;
    runtimeKind: RuntimeKind;
    externalRef: string | null;
    cwd: string;
    pid: number | null;
    accountFingerprint?: string | null;
  }): Promise<void> {
    const startedAt =
      input.pid !== null
        ? (await this.getStartTime(input.pid)) ?? this.now().toISOString()
        : this.now().toISOString();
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
    };
    this.entries = [
      ...this.entries.filter((item) => item.sessionId !== input.sessionId),
      entry,
    ];
    await this.save();
  }

  async remove(sessionId: string): Promise<void> {
    const next = this.entries.filter((item) => item.sessionId !== sessionId);
    if (next.length === this.entries.length) return;
    this.entries = next;
    await this.save();
  }

  async clear(): Promise<void> {
    this.entries = [];
    await this.save();
  }

  async list(): Promise<ProcessEntry[]> {
    return [...this.entries];
  }

  async reconcile(): Promise<{
    stopped: string[];
    skipped: string[];
    failed: string[];
  }> {
    const stopped: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    const keep: ProcessEntry[] = [];
    for (const entry of this.entries) {
      if (entry.installId !== this.installId) {
        skipped.push(entry.sessionId);
        continue;
      }
      if (entry.pid === null || !this.isAlive(entry.pid)) {
        skipped.push(entry.sessionId);
        continue;
      }
      const currentStart = await this.getStartTime(entry.pid);
      if (!currentStart || currentStart !== entry.startedAt) {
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
    this.entries = keep;
    await this.save();
    return { stopped, skipped, failed };
  }

  private save(): Promise<void> {
    const snapshot = this.entries.map((entry) => ({ ...entry }));
    const run = async (): Promise<void> => {
      const dir = path.dirname(this.filePath);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`;
      const payload: ProcessRegistryFile = { version: 1, entries: snapshot };
      await fs.promises.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
      await fs.promises.rename(tmp, this.filePath);
    };
    const next = this.saveChain.catch(() => undefined).then(run);
    this.saveChain = next.catch(() => undefined);
    return next;
  }
}
