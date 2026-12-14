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

async function readLock(lock: string): Promise<{ pid: number; at: number; token: string; startTime?: string } | null> {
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
      return null;
    }
    if (!Number.isSafeInteger(state.pid) || !state.pid || !Number.isFinite(state.at) || typeof state.token !== 'string') return null;
    return { pid: state.pid!, at: state.at!, token: state.token, startTime: state.startTime };
  } finally {
    await handle.close();
  }
}

async function canReclaim(lock: string, options: LockOptions): Promise<boolean> {
  const state = await readLock(lock);
  if (!state) {
    const handle = await fs.open(lock, 'r').catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (!handle) return false;
    try {
      const stats = await handle.stat();
      return Date.now() - stats.mtimeMs > RECOVERY_AGE_MS;
    } finally {
      await handle.close();
    }
  }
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
      if (Date.now() >= deadline) throw new Error(options.timeoutMessage);
      if (await canReclaim(lock, options) && await reclaimAbandonedLock(lock, options)) continue;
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
    if (!await canReclaim(lock, options)) return false;
    const state = await readLock(lock);
    const emptyLockIsOld = !state && await fs.stat(lock).then((stat) => Date.now() - stat.mtimeMs > RECOVERY_AGE_MS).catch(() => false);
    if (!state && !emptyLockIsOld) return false;
    const suffix = state?.token ?? `${Date.now()}-${randomUUID()}`;
    const stale = `${lock}.stale-${process.pid}-${suffix}`;
    try {
      await fs.rename(lock, stale);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    const moved = await readLock(stale);
    if (state ? moved?.token !== state.token : Boolean(moved) ||
      !await fs.stat(stale).then((stat) => Date.now() - stat.mtimeMs > RECOVERY_AGE_MS).catch(() => false)) {
      await fs.rename(stale, lock).catch(() => undefined);
      return false;
    }
    await fs.rm(stale, { force: true });
    return true;
  } finally {
    guard.close();
  }
}
