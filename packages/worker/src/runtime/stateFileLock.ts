import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

interface LockOptions {
  timeoutMs: number;
  timeoutMessage: string;
  isAlive(pid: number): boolean;
}

/** 先写完整的持有者信息，再通过同目录硬链接独占发布，保留旧 Worker 识别的锁格式。 */
export async function withStateFileLock<T>(filePath: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const lock = `${filePath}.lock`;
  const token = randomUUID();
  const candidate = `${lock}.${process.pid}.${token}`;
  const owner = JSON.stringify({ pid: process.pid, at: Date.now(), token });
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + options.timeoutMs;
  let acquired = false;
  try {
    await fs.writeFile(candidate, owner, { flag: 'wx', mode: 0o600 });
    for (;;) {
      try {
        await fs.link(candidate, lock);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (Date.now() >= deadline) throw new Error(options.timeoutMessage);
      if (await canReclaim(lock, options.isAlive)) await reclaimAbandonedLock(lock, options.isAlive);
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await fs.rm(candidate, { force: true });
    return await fn();
  } finally {
    try {
      if (acquired && await fs.readFile(lock, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }) === owner) await fs.rm(lock, { force: true });
    } finally {
      await fs.rm(candidate, { force: true, maxRetries: 3 });
    }
  }
}

/** 有效锁只按进程存活判定。旧版可能先创建空文件，给原写入者留足初始化时间。 */
async function canReclaim(lock: string, isAlive: LockOptions['isAlive']): Promise<boolean> {
  try {
    const handle = await fs.open(lock, 'r');
    try {
      const raw = await handle.readFile('utf8');
      let pid: unknown;
      try {
        pid = JSON.parse(raw)?.pid;
      } catch {
        // 旧版半写的 JSON 仍可能包含可识别的持有者。
        pid = Number(/^\s*\{\s*"pid"\s*:\s*(\d+)\s*,/.exec(raw)?.[1]);
      }
      if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
        return pid !== process.pid && !isAlive(pid);
      }
      return Date.now() - (await handle.stat()).mtimeMs > 5000;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** 只在回收时借用 Node 内置 SQLite 的系统文件锁。进程退出自动释放，空文件不存业务数据。
 * 复核与删除期间其他回收者不能移走新持有者刚发布的锁。 */
async function reclaimAbandonedLock(lock: string, isAlive: LockOptions['isAlive']): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  const guardFile = `${lock}.recovery`;
  const file = await fs.open(guardFile, 'a', 0o600);
  await file.close();
  const guard = new DatabaseSync(guardFile);
  try {
    try {
      guard.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return;
      }
      throw error;
    }
    if (await canReclaim(lock, isAlive)) await fs.rm(lock, { force: true });
  } finally {
    guard.close();
  }
}
