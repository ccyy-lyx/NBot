import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';

interface LockOptions {
  timeoutMs: number;
  timeoutMessage: string;
  isAlive(pid: number): boolean;
  getStartTime?(pid: number): Promise<string | null>;
}

const RECOVERY_AGE_MS = 60_000;
let currentProcessStartTime: Promise<string | null> | undefined;
let linuxBootId: Promise<string> | undefined;

async function processStartTime(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'win32') {
      return await new Promise((resolve) => execFile('powershell', ['-NoProfile', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { timeout: 3000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null)));
    }
    if (process.platform === 'linux') {
      linuxBootId ??= fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8');
      const [raw, bootId] = await Promise.all([fs.readFile(`/proc/${pid}/stat`, 'utf8'), linuxBootId]);
      const ticks = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
      return ticks ? `${bootId.trim()}:${ticks}` : null;
    }
    return await new Promise((resolve) => execFile('ps', ['-p', String(pid), '-o', 'lstart='],
      { timeout: 3000, env: { ...process.env, LC_ALL: 'C' } },
      (error, stdout) => resolve(error ? null : stdout.trim() || null)));
  } catch {
    return null;
  }
}

function lockStartTime(pid: number, options: LockOptions): Promise<string | null> {
  if (options.getStartTime) return options.getStartTime(pid);
  if (pid !== process.pid) return processStartTime(pid);
  return currentProcessStartTime ??= processStartTime(pid);
}

type LockOwner = { pid: number; at: number; token: string; startTime?: string };

async function readLock(lock: string): Promise<LockOwner | 'unknown' | null> {
  const handle = await fs.open(lock, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return null;
  try {
    let state: { pid?: number; at?: number; token?: string; startTime?: string };
    try {
      state = JSON.parse(await handle.readFile('utf8'));
    } catch {
      return 'unknown';
    }
    if (!state || !Number.isSafeInteger(state.pid) || !state.pid || state.pid < 1 ||
        !Number.isFinite(state.at) || typeof state.token !== 'string' || !state.token) return 'unknown';
    return { pid: state.pid!, at: state.at!, token: state.token, startTime: state.startTime };
  } finally {
    await handle.close();
  }
}

async function canReclaim(state: LockOwner, options: LockOptions): Promise<boolean> {
  if (state.pid !== process.pid && !options.isAlive(state.pid)) return true;
  if (state.startTime) {
    const actual = await lockStartTime(state.pid, options);
    return actual !== null && actual !== state.startTime;
  }
  // 旧格式可能仍由慢写者持有，只有可证实进程晚于锁创建才允许回收。
  if (Date.now() - state.at <= RECOVERY_AGE_MS || process.platform === 'linux') return false;
  const actual = await lockStartTime(state.pid, options);
  return actual !== null && Date.parse(actual) > state.at + 1000;
}

/** 竞争锁先完整写入，之后以同目录硬链接原子发布。回收者只在 SQLite 独占事务内复核和移走旧链接。 */
export async function withStateFileLock<T>(filePath: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const lock = `${filePath}.lock`;
  const token = randomUUID();
  const candidate = `${lock}.${process.pid}.${token}`;
  const startTime = await lockStartTime(process.pid, options);
  const owner = JSON.stringify({ pid: process.pid, at: Date.now(), token, ...(startTime ? { startTime } : {}) });
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(path.dirname(lock), 0o700);
  const deadline = Date.now() + options.timeoutMs;
  let acquired = false;
  try {
    await fs.writeFile(candidate, owner, { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') await fs.chmod(candidate, 0o600);
    for (;;) {
      try {
        await fs.link(candidate, lock);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const current = await readLock(lock);
      if (Date.now() >= deadline) {
        if (current === 'unknown') {
          throw new Error(`${options.timeoutMessage}。无法确认锁的持有者，请先按升级流程确认旧 Worker 已停机，再清理遗留锁文件 ${lock}`);
        }
        throw new Error(options.timeoutMessage);
      }
      // 旧 Worker 可能在独占打开后暂停，空文件或半写文件的年龄无法证明它已退出。
      if (current && current !== 'unknown' && await canReclaim(current, options) && await reclaimAbandonedLock(lock, options)) continue;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await fs.rm(candidate, { force: true });
    return await fn();
  } finally {
    try {
      if (acquired && await fs.readFile(lock, 'utf8').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error)) === owner) {
        await fs.rm(lock, { force: true });
      }
    } finally {
      await fs.rm(candidate, { force: true, maxRetries: 3 });
    }
  }
}

async function reclaimAbandonedLock(lock: string, options: LockOptions): Promise<boolean> {
  const { DatabaseSync } = await import('node:sqlite');
  const guardFile = `${lock}.recovery`;
  const guard = new DatabaseSync(guardFile);
  try {
    try {
      guard.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) return false;
      throw error;
    }
    const state = await readLock(lock);
    if (!state || state === 'unknown' || !await canReclaim(state, options)) return false;
    const stale = `${lock}.stale-${process.pid}-${randomUUID()}`;
    try {
      await fs.rename(lock, stale);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    const moved = await readLock(stale);
    if (!moved || moved === 'unknown' || moved.token !== state.token) {
      await fs.rename(stale, lock).catch(() => undefined);
      return false;
    }
    await fs.rm(stale, { force: true });
    return true;
  } finally {
    guard.close();
  }
}
