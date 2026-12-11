/**
 * 最近 Code 会话记忆（M1 S26）。
 * 按设备 + Worker 安装节点保存；显式通知/链接仍由调用方优先处理。
 */
export const LAST_CODE_SESSION_STORAGE_KEY = 'nbot.code.last-session';

export interface LastCodeSessionRecord {
  sessionId: string;
  projectId?: string;
  workerNodeId?: string | null;
  updatedAt?: string;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readLastCodeSession(
  storage: StorageLike | null | undefined,
  currentNodeId: string | null
): LastCodeSessionRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_CODE_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastCodeSessionRecord>;
    if (!parsed || typeof parsed.sessionId !== 'string' || !parsed.sessionId) {
      storage.removeItem(LAST_CODE_SESSION_STORAGE_KEY);
      return null;
    }
    // 换机/重装后旧安装的最近会话不再自动打开，避免误开旧工作区
    if (
      parsed.workerNodeId &&
      currentNodeId &&
      parsed.workerNodeId !== currentNodeId
    ) {
      storage.removeItem(LAST_CODE_SESSION_STORAGE_KEY);
      return null;
    }
    return {
      sessionId: parsed.sessionId,
      projectId:
        typeof parsed.projectId === 'string' ? parsed.projectId : undefined,
      workerNodeId:
        typeof parsed.workerNodeId === 'string'
          ? parsed.workerNodeId
          : parsed.workerNodeId === null
            ? null
            : undefined,
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    try {
      storage.removeItem(LAST_CODE_SESSION_STORAGE_KEY);
    } catch {
      // 本地存储不可用
    }
    return null;
  }
}

export function writeLastCodeSession(
  storage: StorageLike | null | undefined,
  record: LastCodeSessionRecord
): void {
  if (!storage) return;
  try {
    storage.setItem(
      LAST_CODE_SESSION_STORAGE_KEY,
      JSON.stringify({
        ...record,
        updatedAt: new Date().toISOString(),
      })
    );
  } catch {
    // 本地存储不可用不影响会话
  }
}

export function clearLastCodeSession(
  storage: StorageLike | null | undefined
): void {
  if (!storage) return;
  try {
    storage.removeItem(LAST_CODE_SESSION_STORAGE_KEY);
  } catch {
    // 本地存储不可用
  }
}
