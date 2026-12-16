/** 设备待查凭证按服务端、账号及随机请求身份分别保存，不使用令牌或列表推断归属。 */
import { getApiBaseUrl } from './api';

export interface PendingRestoreRequest {
  requestId: string;
  objectKey: string;
}

const PREFIX = 'nbot.backupRestore.v1.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 同源 Web 与配置远端的桌面/安卓端都使用实际 API 基地址区分服务端。 */
export function restoreRequestScope(userId: string): string {
  const base = new URL(getApiBaseUrl() || '/', window.location.href);
  base.search = '';
  base.hash = '';
  return `${encodeURIComponent(base.href.replace(/\/+$/, ''))}.${encodeURIComponent(userId)}.`;
}

function storagePrefix(scope: string): string {
  return PREFIX + scope;
}

function readEntry(key: string): PendingRestoreRequest {
  const raw = window.localStorage.getItem(key);
  if (!raw) throw new Error('missing pending restore');
  const value = JSON.parse(raw) as Partial<PendingRestoreRequest>;
  if (typeof value.requestId !== 'string' || !UUID.test(value.requestId) ||
      typeof value.objectKey !== 'string' || !value.objectKey ||
      !key.endsWith(`.${value.requestId}`)) {
    throw new Error('invalid pending restore');
  }
  return { requestId: value.requestId, objectKey: value.objectKey };
}

/** 存储不可读或损坏时抛错并阻止新提交，不能把它当作没有待查记录。 */
export function listPendingRestoreRequests(scope: string): PendingRestoreRequest[] {
  const storage = window.localStorage;
  const prefix = storagePrefix(scope);
  const entries: PendingRestoreRequest[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) entries.push(readEntry(key));
  }
  return entries;
}

export function savePendingRestoreRequest(scope: string, objectKey: string): PendingRestoreRequest {
  if (listPendingRestoreRequests(scope).length) throw new Error('pending restore exists');
  // 不以时间或 Math.random 代替安全随机源。
  const requestId = window.crypto.randomUUID();
  if (!UUID.test(requestId)) throw new Error('invalid random UUID');
  const pending = { requestId, objectKey };
  const key = storagePrefix(scope) + requestId;
  if (window.localStorage.getItem(key) !== null) throw new Error('duplicate restore identity');
  window.localStorage.setItem(key, JSON.stringify(pending));
  const saved = readEntry(key);
  if (saved.requestId !== requestId || saved.objectKey !== objectKey) throw new Error('restore storage failed');
  return pending;
}

/** 精确核对后只删除匹配的请求，不能删除新请求或其他账号的记录。 */
export function removePendingRestoreRequest(scope: string, pending: PendingRestoreRequest): void {
  const key = storagePrefix(scope) + pending.requestId;
  const existing = readEntry(key);
  if (existing.requestId !== pending.requestId || existing.objectKey !== pending.objectKey) {
    throw new Error('restore identity changed');
  }
  window.localStorage.removeItem(key);
  if (window.localStorage.getItem(key) !== null) throw new Error('restore storage removal failed');
}
