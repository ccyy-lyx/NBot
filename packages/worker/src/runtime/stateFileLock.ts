import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 独占本地状态文件，进程退出后按持有者和令牌回收旧锁。 */
export async function withStateFileLock<T>(
  filePath: string,
  options: { timeoutMs: number; timeoutMessage: string; isAlive: (pid: number) => boolean },
  fn: () => Promise<T>
): Promise<T> {
  const lockPath = `${filePath}.lock`;
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const token = randomUUID();
    let handle;
    try {
      handle = await fs.promises.open(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // 锁持有者已退出或锁过期时清理，继续重试
      const state = await readLockState(lockPath);
      if (state && isStaleLockState(state, options.isAlive)) {
        // 删除前按 token 复核，避免两个进程同时清锁时误删他人刚重建的新锁
        await removeStaleLock(lockPath, state.token);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(options.timeoutMessage);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now(), token }), 'utf8');
      return await fn();
    } finally {
      await handle.close().catch(() => undefined);
      await releaseLock(lockPath, token);
    }
  }
}

/** 只释放自己持有的锁（token 匹配），避免误删后来者重建的锁 */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  const current = await readLockState(lockPath);
  if (current?.token !== token) return;
  await fs.promises.rm(lockPath, { force: true }).catch(() => undefined);
}

async function readLockState(lockPath: string): Promise<{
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

function isStaleLockState(state: {
  pid: number;
  at: number;
}, isAlive: (pid: number) => boolean): boolean {
  // 同进程持有的锁由 opChain 严格串行，绝不可判过期（测试里 isAlive 可能被 mock）
  if (state.pid === process.pid) return false;
  const age = Date.now() - state.at;
  if (age > 60_000) return true;
  return (
    Number.isInteger(state.pid) &&
    state.pid > 0 &&
    !isAlive(state.pid)
  );
}

/** 原子移走过期锁并复核 token；若移走的是别人新锁则尽量还原 */
async function removeStaleLock(
  lockPath: string,
  expectedToken: string
): Promise<boolean> {
  const current = await readLockState(lockPath);
  if (!current || current.token !== expectedToken) return false;
  const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    await fs.promises.rename(lockPath, stalePath);
  } catch {
    return false;
  }
  const moved = await readLockState(stalePath);
  if (moved?.token !== expectedToken) {
    // 竞态中移走了他人刚重建的新锁：立刻还原，绝不删除
    await fs.promises.rename(stalePath, lockPath).catch(() => undefined);
    return false;
  }
  await fs.promises.rm(stalePath, { force: true }).catch(() => undefined);
  return true;
}
