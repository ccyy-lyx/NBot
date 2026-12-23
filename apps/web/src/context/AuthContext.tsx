/**
 * 全局认证态、WS 同步与角色路由守卫上下文（apps/web）
 * 职责：持久化登录会话、冷启动核验会话有效性、管理 /ws/client 生命周期、响应 401/session.revoked 瞬间清态，以及接通 403 无权态跳转。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { AuthResp, UserSummary, WsEvent } from '@nbot/shared';
import {
  adoptPermissionGeneration,
  getApiBaseGeneration,
  getApiBaseUrl,
  isCanonicalPermissionGeneration,
  NBotApiClient,
  normalizeApiBase,
  REFRESH_STORAGE_FAILURE_REASON,
  setApiBaseUrl,
  subscribeApiBaseChange,
  syncApiBaseGeneration,
  type AttentionObservationContext,
  type AuthRefreshEnvelope,
  type AuthRefreshOrigin,
  type AuthRequestIdentity,
  type AuthResponseEnvelope,
  type CredentialOwnership,
  type RefreshInstallResult,
} from '../lib/api';
import { clearNotificationAttentionSnapshots } from '../lib/nativeBridge';
import { useDesktopWorker, type DesktopWorkerView } from '../hooks/useDesktopWorker';
import {
  NBotWsClient,
  compareAttentionWatermarkEvidence,
  isAttentionWatermarkFresh,
  readAccessTokenContext,
  readAttentionContextMetadata,
  readAttentionWatermark,
  readAttentionWatermarkFrame,
  type AttentionWatermarkEvidence,
  type AttentionWatermarkQuery,
  type WsConnectionState,
  type WsListener,
  type WsStateListener,
} from '../lib/wsClient';

/** 仅主人可访问的受限路径前缀（家人直访必拦截至无访问权限页） */
export const OWNER_ONLY_PATHS = ['/code', '/settings/system'] as const;

export type { AuthRequestIdentity, AuthRefreshEnvelope, AuthResponseEnvelope };

const AUTH_DB_NAME = 'nbot.auth.store';
const AUTH_DB_VERSION = 1;
const META_STORE = 'meta';
const SESSIONS_STORE = 'sessions';
const TOMBSTONES_STORE = 'tombstones';
const SELECTION_KEY = 'selection';
const IDB_TIMEOUT_MS = 3000;
const AUTH_SYNC_CHANNEL = 'nbot.auth.sync';
/** 仅存放无敏感信息的跨标签变更提示（绝不写入令牌、账号或会话详情）。 */
const AUTH_SYNC_SIGNAL_KEY = 'nbot.auth.signal';

export interface StoredSession {
  accessToken: string;
  refreshToken: string;
  user: UserSummary;
  /** 显式服务地址（空串 "" 表示同源合法目标）；缺失一律 fail closed 回登录。 */
  apiBase: string;
  loginInstanceId?: string;
  credentialRevision?: number;
  sid?: string | null;
  dataEpoch?: string | null;
}

/** 通过严格校验后的内存会话：来源、登录实例、凭据版本与数据代声明均已显式确认，不再做默认补值。 */
interface NormalizedStoredSession extends StoredSession {
  loginInstanceId: string;
  credentialRevision: number;
  sid: string | null;
  dataEpoch: string | null;
}

interface ServiceSelectionRecord {
  key: typeof SELECTION_KEY;
  apiBase: string;
  serviceGeneration: number;
  updatedAt: string;
}

interface CurrentInstanceRecord {
  key: string;
  apiBase: string;
  loginInstanceId: string;
  updatedAt: string;
}

interface PersistedSessionRecord {
  id: string;
  apiBase: string;
  loginInstanceId: string;
  credentialRevision: number;
  accessToken: string;
  refreshToken: string;
  user: UserSummary;
  sid: string | null;
  dataEpoch: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TombstoneRecord {
  id: string;
  apiBase: string;
  loginInstanceId: string;
  revokedAt: string;
  reason: string;
}

type AuthSyncMessage =
  | { type: 'service'; apiBase: string; serviceGeneration: number; nonce: string; at: number }
  | { type: 'session'; apiBase: string; serviceGeneration: number; loginInstanceId: string; credentialRevision: number; nonce: string; at: number }
  | { type: 'revoked'; apiBase: string; loginInstanceId: string; nonce: string; at: number };
type AuthSyncPayload = AuthSyncMessage extends infer M
  ? M extends { nonce: string; at: number }
    ? Omit<M, 'nonce' | 'at'>
    : never
  : never;

class AuthStorageError extends Error {
  public readonly reason: 'unavailable' | 'blocked' | 'timeout' | 'aborted' | 'open_failed' | 'tx_failed';
  constructor(reason: AuthStorageError['reason'], message: string) {
    super(message);
    this.name = 'AuthStorageError';
    this.reason = reason;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 令牌中禁止出现任意空白或 ASCII 控制字符（C0/DEL/C1），防止损坏或注入令牌进入持久层。 */
function hasForbiddenTokenChar(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function decodeBase64UrlJsonObject(segment: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return false;
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const text = typeof TextDecoder !== 'undefined' ? new TextDecoder().decode(bytes) : binary;
    const parsed: unknown = JSON.parse(text);
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** 令牌必须非空、无空白/控制字符；含 "." 时须为三段非空 base64url 且头部与载荷为 JSON 对象。 */
function hasValidTokenFormat(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  if (hasForbiddenTokenChar(value)) return false;
  if (!value.includes('.')) return true;
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0 || !/^[A-Za-z0-9_-]+$/.test(part))) {
    return false;
  }
  return decodeBase64UrlJsonObject(parts[0]!) && decodeBase64UrlJsonObject(parts[1]!);
}

function isValidUserSummary(user: unknown): user is UserSummary {
  if (!user || typeof user !== 'object') return false;
  const candidate = user as Partial<UserSummary>;
  return isNonEmptyString(candidate.id) && (candidate.role === 'owner' || candidate.role === 'family');
}

function isValidOrigin(origin: unknown): origin is { apiBase: string; serviceGeneration: number } {
  if (!origin || typeof origin !== 'object') return false;
  const rec = origin as { apiBase?: unknown; serviceGeneration?: unknown };
  return (
    typeof rec.apiBase === 'string' &&
    rec.apiBase === normalizeApiBase(rec.apiBase) &&
    typeof rec.serviceGeneration === 'number' &&
    Number.isInteger(rec.serviceGeneration) &&
    rec.serviceGeneration >= 0
  );
}

function isValidAuthPayload(auth: unknown): auth is AuthResp {
  if (!auth || typeof auth !== 'object') return false;
  const rec = auth as Partial<AuthResp>;
  return hasValidTokenFormat(rec.accessToken) && hasValidTokenFormat(rec.refreshToken) && isValidUserSummary(rec.user);
}

function encodeInstanceKey(apiBase: string, loginInstanceId: string): string {
  return JSON.stringify([apiBase, loginInstanceId]);
}

function currentPointerKey(apiBase: string): string {
  return `current:${apiBase}`;
}

/** 撤回失败后的临时拒绝标记前缀：仅以纯 loginInstanceId 为键后缀并写入固定值 "1"，绝不存放凭据、账号或地址。 */
const REJECTED_INSTALL_MARKER_PREFIX = 'nbot.auth.rejected.';
const REJECTED_INSTALL_REASON = '登录安装已被拒绝，请重新登录';

function rejectedInstallMarkerKey(loginInstanceId: string): string {
  return `${REJECTED_INSTALL_MARKER_PREFIX}${loginInstanceId}`;
}

function hasRejectedInstallMarker(loginInstanceId: string): boolean {
  if (!isNonEmptyString(loginInstanceId)) return false;
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(rejectedInstallMarkerKey(loginInstanceId)) === '1';
  } catch {
    return false;
  }
}

function clearRejectedInstallMarker(loginInstanceId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(rejectedInstallMarkerKey(loginInstanceId));
  } catch {
    // 忽略受限环境
  }
}

function createLoginInstanceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;
let cachedDbRef: IDBDatabase | null = null;

function clearDbCache(): void {
  cachedDbPromise = null;
  cachedDbRef = null;
}

function openAuthDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined' || indexedDB === null) {
    return Promise.reject(new AuthStorageError('unavailable', '当前环境不支持持久会话存储，已安全关闭持久登录'));
  }
  if (cachedDbPromise) return cachedDbPromise;
  const openPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearDbCache();
      reject(new AuthStorageError('blocked', '持久会话存储打开超时或被其他标签页占用，已安全关闭持久登录'));
    }, IDB_TIMEOUT_MS);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(AUTH_DB_NAME, AUTH_DB_VERSION);
    } catch {
      clearTimeout(timer);
      settled = true;
      clearDbCache();
      reject(new AuthStorageError('open_failed', '无法打开持久会话存储，请检查浏览器存储权限'));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
        db.createObjectStore(SESSIONS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(TOMBSTONES_STORE)) {
        db.createObjectStore(TOMBSTONES_STORE, { keyPath: 'id' });
      }
    };
    req.onblocked = () => {
      // 保持等待直至超时或解除阻塞，超时分支保证有界退出。
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearDbCache();
      reject(new AuthStorageError('open_failed', '持久会话存储打开失败，已安全关闭持久登录'));
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        try { db.close(); } catch { /* 忽略 */ }
        return;
      }
      settled = true;
      clearTimeout(timer);
      cachedDbRef = db;
      db.onversionchange = () => {
        try { db.close(); } catch { /* 忽略 */ }
        if (cachedDbRef === db) clearDbCache();
      };
      resolve(db);
    };
  });
  cachedDbPromise = openPromise;
  return openPromise;
}

/** 纯回调方式编排 IndexedDB 事务，严禁在事务内 await 非 IDB Promise；3s 超时强制 abort。 */
async function runAuthTx<T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  execute: (
    tx: IDBTransaction,
    done: (value: T) => void,
    fail: (error: unknown) => void
  ) => void
): Promise<T> {
  const db = await openAuthDb();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let hasResult = false;
    let resultValue!: T;
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeNames, mode);
    } catch {
      clearDbCache();
      reject(new AuthStorageError('tx_failed', '无法开启持久会话事务，已安全关闭持久登录'));
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { tx.abort(); } catch { /* 忽略 */ }
      reject(new AuthStorageError('timeout', '持久会话事务超时，已安全中止操作'));
    }, IDB_TIMEOUT_MS);
    const finishReject = (err: AuthStorageError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const done = (value: T) => {
      hasResult = true;
      resultValue = value;
    };
    const fail = (error: unknown) => {
      const err = error instanceof AuthStorageError
        ? error
        : new AuthStorageError('tx_failed', '持久会话事务失败，已安全中止操作');
      try { tx.abort(); } catch { /* 忽略 */ }
      finishReject(err);
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hasResult) {
        resolve(resultValue);
      } else {
        reject(new AuthStorageError('tx_failed', '持久会话事务未返回结果'));
      }
    };
    tx.onabort = () => {
      finishReject(new AuthStorageError('aborted', '持久会话事务已中止'));
    };
    tx.onerror = () => {
      finishReject(new AuthStorageError('tx_failed', '持久会话事务执行失败'));
    };
    try {
      execute(tx, done, fail);
    } catch (error) {
      fail(error);
    }
  });
}

function isValidPersistedSession(
  rec: unknown,
  expectedBase: string,
  expectedInstanceId: string
): rec is PersistedSessionRecord {
  if (!rec || typeof rec !== 'object') return false;
  const s = rec as Partial<PersistedSessionRecord>;
  return (
    typeof s.apiBase === 'string' &&
    s.apiBase === expectedBase &&
    isNonEmptyString(s.loginInstanceId) &&
    s.loginInstanceId === expectedInstanceId &&
    typeof s.credentialRevision === 'number' &&
    Number.isInteger(s.credentialRevision) &&
    s.credentialRevision >= 1 &&
    hasValidTokenFormat(s.accessToken) &&
    hasValidTokenFormat(s.refreshToken) &&
    isValidUserSummary(s.user) &&
    (s.sid === null || isNonEmptyString(s.sid)) &&
    (s.dataEpoch === null || isNonEmptyString(s.dataEpoch))
  );
}

async function txSwitchServiceBase(
  nextBase: string,
  minGeneration = 0
): Promise<{ apiBase: string; serviceGeneration: number }> {
  const normalized = normalizeApiBase(nextBase);
  const now = new Date().toISOString();
  return runAuthTx([META_STORE], 'readwrite', (tx, done, fail) => {
    const meta = tx.objectStore(META_STORE);
    const selReq = meta.get(SELECTION_KEY);
    selReq.onerror = () => fail(selReq.error);
    selReq.onsuccess = () => {
      const prev = selReq.result as ServiceSelectionRecord | undefined;
      // 同一逻辑切服被多标签重复触发时幂等复用已提交代际，避免后提交事务把已同步标签的代际顶旧。
      if (prev && prev.apiBase === normalized && prev.serviceGeneration >= minGeneration) {
        done({ apiBase: prev.apiBase, serviceGeneration: prev.serviceGeneration });
        return;
      }
      const nextGen = Math.max((prev?.serviceGeneration ?? 0) + 1, minGeneration);
      const nextSel: ServiceSelectionRecord = {
        key: SELECTION_KEY,
        apiBase: normalized,
        serviceGeneration: nextGen,
        updatedAt: now,
      };
      const putReq = meta.put(nextSel);
      putReq.onerror = () => fail(putReq.error);
      putReq.onsuccess = () => done({ apiBase: nextSel.apiBase, serviceGeneration: nextSel.serviceGeneration });
    };
  });
}

type InstallSessionTxResult =
  | { status: 'installed'; session: PersistedSessionRecord; selection: ServiceSelectionRecord }
  | { status: 'stale' };

async function txInstallSession(
  envelope: AuthResponseEnvelope,
  isOriginStillCurrent: () => boolean
): Promise<InstallSessionTxResult> {
  const { origin, auth } = envelope;
  const now = new Date().toISOString();
  const loginInstanceId = createLoginInstanceId();
  const tokenCtx = readAccessTokenContext(auth.accessToken);
  const record: PersistedSessionRecord = {
    id: encodeInstanceKey(origin.apiBase, loginInstanceId),
    apiBase: origin.apiBase,
    loginInstanceId,
    credentialRevision: 1,
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    user: auth.user,
    sid: tokenCtx.sid,
    dataEpoch: tokenCtx.dataEpoch,
    createdAt: now,
    updatedAt: now,
  };
  return runAuthTx([META_STORE, SESSIONS_STORE], 'readwrite', (tx, done, fail) => {
    const meta = tx.objectStore(META_STORE);
    const sessions = tx.objectStore(SESSIONS_STORE);
    const selReq = meta.get(SELECTION_KEY);
    selReq.onerror = () => fail(selReq.error);
    selReq.onsuccess = () => {
      // 事务内同步复核：切服可能已在选择读取前同步改写本地地址，过期安装必须零写入 sessions 与当前指针。
      if (!isOriginStillCurrent()) {
        done({ status: 'stale' });
        return;
      }
      let selection = selReq.result as ServiceSelectionRecord | undefined;
      if (!selection) {
        selection = {
          key: SELECTION_KEY,
          apiBase: origin.apiBase,
          serviceGeneration: origin.serviceGeneration,
          updatedAt: now,
        };
        const initReq = meta.put(selection);
        initReq.onerror = () => fail(initReq.error);
      } else if (
        selection.apiBase !== origin.apiBase ||
        selection.serviceGeneration !== origin.serviceGeneration
      ) {
        done({ status: 'stale' });
        return;
      }
      const finalSelection = selection;
      const putSession = sessions.put(record);
      putSession.onerror = () => fail(putSession.error);
      const pointer: CurrentInstanceRecord = {
        key: currentPointerKey(origin.apiBase),
        apiBase: origin.apiBase,
        loginInstanceId,
        updatedAt: now,
      };
      const putPointer = meta.put(pointer);
      putPointer.onerror = () => fail(putPointer.error);
      putPointer.onsuccess = () => done({ status: 'installed', session: record, selection: finalSelection });
    };
  });
}

type CommitRefreshTxResult =
  | { status: 'committed'; session: PersistedSessionRecord }
  | { status: 'reused'; session: PersistedSessionRecord }
  | { status: 'revoked'; reason: string }
  | { status: 'stale' };

async function txCommitRefresh(expected: AuthRefreshOrigin, nextAuth: AuthResp): Promise<CommitRefreshTxResult> {
  if (hasRejectedInstallMarker(expected.loginInstanceId)) {
    return { status: 'revoked', reason: REJECTED_INSTALL_REASON };
  }
  const now = new Date().toISOString();
  const nextClaims = readAccessTokenContext(nextAuth.accessToken);
  if (expected.userId !== nextAuth.user.id || expected.role !== nextAuth.user.role) {
    return { status: 'stale' };
  }
  if (expected.sid !== null && nextClaims.sid !== expected.sid) {
    return { status: 'stale' };
  }
  if (expected.dataEpoch !== null && nextClaims.dataEpoch !== expected.dataEpoch) {
    return { status: 'stale' };
  }
  const id = encodeInstanceKey(expected.apiBase, expected.loginInstanceId);
  const pointerKey = currentPointerKey(expected.apiBase);
  return runAuthTx([META_STORE, SESSIONS_STORE, TOMBSTONES_STORE], 'readwrite', (tx, done, fail) => {
    const meta = tx.objectStore(META_STORE);
    const sessions = tx.objectStore(SESSIONS_STORE);
    const tombstones = tx.objectStore(TOMBSTONES_STORE);
    const selReq = meta.get(SELECTION_KEY);
    const ptrReq = meta.get(pointerKey);
    const tombReq = tombstones.get(id);
    const sesReq = sessions.get(id);
    let remaining = 4;
    const onRead = () => {
      remaining -= 1;
      if (remaining > 0) return;
      const selection = selReq.result as ServiceSelectionRecord | undefined;
      const pointer = ptrReq.result as CurrentInstanceRecord | undefined;
      const tombstone = tombReq.result as TombstoneRecord | undefined;
      const existing = sesReq.result as PersistedSessionRecord | undefined;
      if (hasRejectedInstallMarker(expected.loginInstanceId)) {
        done({ status: 'revoked', reason: REJECTED_INSTALL_REASON });
        return;
      }
      if (tombstone) {
        done({ status: 'revoked', reason: tombstone.reason });
        return;
      }
      if (!selection || selection.apiBase !== expected.apiBase || selection.serviceGeneration !== expected.serviceGeneration) {
        done({ status: 'stale' });
        return;
      }
      if (!pointer || pointer.loginInstanceId !== expected.loginInstanceId) {
        done({ status: 'stale' });
        return;
      }
      if (!isValidPersistedSession(existing, expected.apiBase, expected.loginInstanceId)) {
        done({ status: 'stale' });
        return;
      }
      if (
        existing.user.id !== expected.userId ||
        existing.user.role !== expected.role ||
        (expected.sid !== null && existing.sid !== expected.sid) ||
        (expected.dataEpoch !== null && existing.dataEpoch !== expected.dataEpoch)
      ) {
        done({ status: 'stale' });
        return;
      }
      if (existing.credentialRevision === expected.credentialRevision) {
        const updated: PersistedSessionRecord = {
          ...existing,
          credentialRevision: existing.credentialRevision + 1,
          accessToken: nextAuth.accessToken,
          refreshToken: nextAuth.refreshToken,
          user: nextAuth.user,
          sid: existing.sid ?? nextClaims.sid,
          dataEpoch: existing.dataEpoch ?? nextClaims.dataEpoch,
          updatedAt: now,
        };
        const putReq = sessions.put(updated);
        putReq.onerror = () => fail(putReq.error);
        putReq.onsuccess = () => done({ status: 'committed', session: updated });
        return;
      }
      if (existing.credentialRevision > expected.credentialRevision) {
        done({ status: 'reused', session: existing });
        return;
      }
      done({ status: 'stale' });
    };
    selReq.onerror = () => fail(selReq.error);
    ptrReq.onerror = () => fail(ptrReq.error);
    tombReq.onerror = () => fail(tombReq.error);
    sesReq.onerror = () => fail(sesReq.error);
    selReq.onsuccess = onRead;
    ptrReq.onsuccess = onRead;
    tombReq.onsuccess = onRead;
    sesReq.onsuccess = onRead;
  });
}

async function txRevokeSession(apiBase: string, loginInstanceId: string, reason: string): Promise<void> {
  const normalized = normalizeApiBase(apiBase);
  const id = encodeInstanceKey(normalized, loginInstanceId);
  const pointerKey = currentPointerKey(normalized);
  const now = new Date().toISOString();
  await runAuthTx([META_STORE, SESSIONS_STORE, TOMBSTONES_STORE], 'readwrite', (tx, done, fail) => {
    const meta = tx.objectStore(META_STORE);
    const sessions = tx.objectStore(SESSIONS_STORE);
    const tombstones = tx.objectStore(TOMBSTONES_STORE);
    const tombReq = tombstones.get(id);
    const ptrReq = meta.get(pointerKey);
    let remaining = 2;
    const onRead = () => {
      remaining -= 1;
      if (remaining > 0) return;
      if (!tombReq.result) {
        const putTomb = tombstones.put({
          id,
          apiBase: normalized,
          loginInstanceId,
          revokedAt: now,
          reason: reason || 'revoked',
        } satisfies TombstoneRecord);
        putTomb.onerror = () => fail(putTomb.error);
      }
      const delSession = sessions.delete(id);
      delSession.onerror = () => fail(delSession.error);
      const pointer = ptrReq.result as CurrentInstanceRecord | undefined;
      if (pointer && pointer.loginInstanceId === loginInstanceId) {
        const delPtr = meta.delete(pointerKey);
        delPtr.onerror = () => fail(delPtr.error);
        delPtr.onsuccess = () => done(undefined);
      } else {
        delSession.onsuccess = () => done(undefined);
      }
    };
    tombReq.onerror = () => fail(tombReq.error);
    ptrReq.onerror = () => fail(ptrReq.error);
    tombReq.onsuccess = onRead;
    ptrReq.onsuccess = onRead;
  });
}

type LoadSelectedTxResult =
  | { status: 'ok'; selection: ServiceSelectionRecord; session: PersistedSessionRecord }
  | {
      status: 'empty' | 'mismatch' | 'revoked' | 'invalid';
      selection: ServiceSelectionRecord | null;
      rejectedInstall?: { apiBase: string; loginInstanceId: string };
    };

async function txLoadSelectedSession(expectedBase: string): Promise<LoadSelectedTxResult> {
  const normalized = normalizeApiBase(expectedBase);
  const pointerKey = currentPointerKey(normalized);
  return runAuthTx([META_STORE, SESSIONS_STORE, TOMBSTONES_STORE], 'readonly', (tx, done, fail) => {
    const meta = tx.objectStore(META_STORE);
    const sessions = tx.objectStore(SESSIONS_STORE);
    const tombstones = tx.objectStore(TOMBSTONES_STORE);
    const selReq = meta.get(SELECTION_KEY);
    const ptrReq = meta.get(pointerKey);
    let remaining = 2;
    const onRead = () => {
      remaining -= 1;
      if (remaining > 0) return;
      const selection = selReq.result as ServiceSelectionRecord | undefined;
      if (!selection) {
        done({ status: 'empty', selection: null });
        return;
      }
      if (selection.apiBase !== normalized) {
        done({ status: 'mismatch', selection });
        return;
      }
      const pointer = ptrReq.result as CurrentInstanceRecord | undefined;
      if (!pointer || !isNonEmptyString(pointer.loginInstanceId)) {
        done({ status: 'empty', selection });
        return;
      }
      const id = encodeInstanceKey(normalized, pointer.loginInstanceId);
      const tombReq = tombstones.get(id);
      const sesReq = sessions.get(id);
      let innerRemaining = 2;
      const onInner = () => {
        innerRemaining -= 1;
        if (innerRemaining > 0) return;
        if (hasRejectedInstallMarker(pointer.loginInstanceId)) {
          done({
            status: 'revoked',
            selection,
            rejectedInstall: { apiBase: normalized, loginInstanceId: pointer.loginInstanceId },
          });
          return;
        }
        if (tombReq.result) {
          done({ status: 'revoked', selection });
          return;
        }
        if (!isValidPersistedSession(sesReq.result, normalized, pointer.loginInstanceId)) {
          done({ status: 'invalid', selection });
          return;
        }
        done({ status: 'ok', selection, session: sesReq.result });
      };
      tombReq.onerror = () => fail(tombReq.error);
      sesReq.onerror = () => fail(sesReq.error);
      tombReq.onsuccess = onInner;
      sesReq.onsuccess = onInner;
    };
    selReq.onerror = () => fail(selReq.error);
    ptrReq.onerror = () => fail(ptrReq.error);
    selReq.onsuccess = onRead;
    ptrReq.onsuccess = onRead;
  });
}

function publishAuthSyncSignal(message: AuthSyncPayload): void {
  const full: AuthSyncMessage = {
    ...message,
    nonce: createLoginInstanceId(),
    at: Date.now(),
  } as AuthSyncMessage;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      ch.postMessage(full);
      ch.close();
    }
  } catch {
    // 忽略受限环境
  }
  try {
    window.localStorage.setItem(AUTH_SYNC_SIGNAL_KEY, JSON.stringify({ type: full.type, nonce: full.nonce, at: full.at }));
  } catch {
    // 忽略受限环境
  }
}

/** 校验当前角色是否禁止访问指定路径 */
export function isPathForbiddenForUser(
  pathname: string,
  user: UserSummary | null
): boolean {
  if (!user || user.role === 'owner') {
    return false;
  }
  const normalized = pathname.toLowerCase();
  return OWNER_ONLY_PATHS.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

/** 仅接受显式完整绑定字段的初态会话：缺登录实例/凭据版本/sid/dataEpoch 或令牌损坏一律拒绝，绝不补值或从令牌推断。 */
function normalizeInitialSession(session: StoredSession | null | undefined): NormalizedStoredSession | null {
  if (!session) return null;
  if (typeof session.apiBase !== 'string') return null;
  const normalizedBase = normalizeApiBase(session.apiBase);
  if (normalizedBase !== getApiBaseUrl()) return null;
  if (!hasValidTokenFormat(session.accessToken) || !hasValidTokenFormat(session.refreshToken)) return null;
  if (!isValidUserSummary(session.user)) return null;
  const loginInstanceId = session.loginInstanceId;
  if (!isNonEmptyString(loginInstanceId)) return null;
  if (hasRejectedInstallMarker(loginInstanceId)) return null;
  const credentialRevision = session.credentialRevision;
  if (
    typeof credentialRevision !== 'number' ||
    !Number.isInteger(credentialRevision) ||
    credentialRevision < 1
  ) {
    return null;
  }
  const sid = session.sid;
  if (sid !== null && !isNonEmptyString(sid)) return null;
  const dataEpoch = session.dataEpoch;
  if (dataEpoch !== null && !isNonEmptyString(dataEpoch)) return null;
  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    user: session.user,
    apiBase: normalizedBase,
    loginInstanceId,
    credentialRevision,
    sid,
    dataEpoch,
  };
}

export interface AuthContextValue {
  user: UserSummary | null;
  accessToken: string | null;
  authGeneration: number;
  /** 当前服务地址与切换代际；连接、请求与缓存归属均据此约束。 */
  apiBase: string;
  serviceGeneration: number;
  loginInstanceId: string | null;
  credentialRevision: number;
  authStorageError: string | null;
  authHydrating: boolean;
  revokedReason: string | null;
  forbiddenNotice: string | null;
  api: NBotApiClient;
  /**
   * 桌面端内置本机 Worker 的脱敏状态视图与窄操作（仅 Tauri 主窗口启用；Web/手机端为无副作用空视图）。
   * 本机设备凭证、连接票与窗口桥接令牌永不进入 AuthContext 或该视图。
   */
  desktopWorker: DesktopWorkerView;
  setSession: (envelope: AuthResponseEnvelope) => Promise<boolean>;
  switchServiceBase: (nextBase: string) => Promise<{ apiBase: string; serviceGeneration: number } | null>;
  getCurrentRequestIdentity: () => AuthRequestIdentity | null;
  isRequestIdentityCurrent: (id: AuthRequestIdentity | null | undefined, options?: { allowRevisionAdvance?: boolean }) => boolean;
  logout: (reason?: string | null) => void;
  clearRevokedReason: () => void;
  clearForbiddenNotice: () => void;
  subscribeWs: (listener: WsListener) => () => void;
  /** WS 连接状态：connecting / online / syncing / offline */
  wsConnectionState: WsConnectionState;
  subscribeWsState: (listener: WsStateListener) => () => void;
  /** 对账期间置为 syncing，结束后恢复 online */
  setWsSyncing: (syncing: boolean) => void;
  /** 仅供测试注入实时事件，验证 session.revoked 等响应 */
  emitWsEventForTest: (event: WsEvent) => void;
  /** S22：按当前登录完整绑定读取点击前最近一次收到的签名水位证据；缺证或换代失配返回 null。 */
  readClickWatermark: (query: AttentionWatermarkQuery) => AttentionWatermarkEvidence | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  children: ReactNode;
  initialSession?: StoredSession | null;
  disableAutoWs?: boolean;
}

export function AuthProvider({
  children,
  initialSession,
  disableAutoWs = false,
}: AuthProviderProps) {
  const [session, setSessionState] = useState<NormalizedStoredSession | null>(() =>
    initialSession !== undefined ? normalizeInitialSession(initialSession) : null
  );
  const [authHydrating, setAuthHydrating] = useState<boolean>(() => initialSession === undefined);
  const [authStorageError, setAuthStorageError] = useState<string | null>(null);
  const [revokedReason, setRevokedReason] = useState<string | null>(null);
  const [forbiddenNotice, setForbiddenNotice] = useState<string | null>(null);
  const [serviceGeneration, setServiceGeneration] = useState<number>(() => getApiBaseGeneration());
  const serviceGenerationRef = useRef(serviceGeneration);
  serviceGenerationRef.current = serviceGeneration;
  const apiBaseRef = useRef(getApiBaseUrl());
  const mutationSeqRef = useRef(0);
  const switchSeqRef = useRef(0);
  const pendingLocalSwitchRef = useRef<{ base: string; seq: number } | null>(null);

  const tokenRef = useRef<string | null>(session?.accessToken ?? null);
  const refreshRef = useRef<string | null>(session?.refreshToken ?? null);
  // 在 React 下一次渲染前同步失效旧访问，避免同令牌重新登录复用旧代际。
  const sessionGenerationRef = useRef(0);
  const sessionSubjectRef = useRef(session?.user ? { id: session.user.id, role: session.user.role } : null);
  const sessionIdentityRef = useRef<{
    base: string;
    loginInstanceId: string;
    credentialRevision: number;
    userId: string;
    role: UserSummary['role'];
    sid: string | null;
    dataEpoch: string | null;
  } | null>(
    session?.user && session.loginInstanceId
      ? {
          base: session.apiBase,
          loginInstanceId: session.loginInstanceId,
          credentialRevision: session.credentialRevision,
          userId: session.user.id,
          role: session.user.role,
          sid: session.sid,
          dataEpoch: session.dataEpoch,
        }
      : null
  );
  // 凭据归属快照与当前令牌同生共灭；请求、续期、登出、上传与 WS 发送前都据此核对当前服务。
  const credentialOwnershipRef = useRef<CredentialOwnership | null>(
    session?.accessToken && session.loginInstanceId
      ? {
          apiBase: session.apiBase,
          serviceGeneration: getApiBaseGeneration(),
          sessionGeneration: 0,
          token: session.accessToken,
          refreshToken: session.refreshToken,
          loginInstanceId: session.loginInstanceId,
          userId: session.user.id,
          role: session.user.role,
          sid: session.sid,
          dataEpoch: session.dataEpoch,
          credentialRevision: session.credentialRevision,
        }
      : null
  );
  // 已确认身份（HTTP getMe 成功）绑定到具体服务、登录代与 sid；新服务或新登录必须重新确认。
  const identityConfirmedKeyRef = useRef<string | null>(null);
  // 当前页面已观察到的权限代水位（/auth/me、收件箱响应或已核验 WS 上下文）；只随当前登录存在，显式重登/切服/下线即清空。
  const attentionPermissionGenerationRef = useRef<string | null>(null);
  // S11：当前主人桌面窗口已确认本机的安装号，仅用于目录授权等本机请求的目标字段；绝不落盘或跨身份沿用。
  const localWorkerInstallIdRef = useRef<string | null>(null);
  // S22：点击前签名水位证据唯一保存点；绑定服务/登录实例/账号/角色/sid/数据代/权限代全字段，只保留同绑定最高水位。
  const attentionWatermarkRef = useRef<{ bindingKey: string; evidence: AttentionWatermarkEvidence } | null>(null);
  // 桌面本机代理同步需要感知权限代变化；与权威 ref 同步写入，仅在值真正前进时触发渲染。
  const [attentionPermissionGeneration, setAttentionPermissionGeneration] = useState<string | null>(null);
  /** 权限代水位唯一采纳入口：先核对当前登录、服务归属、sid/dataEpoch，再只允许单调向前推进。 */
  const adoptAttentionPermissionGeneration = useCallback((
    value: unknown,
    origin: {
      apiBase?: string;
      serviceGeneration?: number;
      sid?: string | null;
      dataEpoch?: string | null;
      requireSid?: boolean;
      responseSid?: unknown;
      responseDataEpoch?: unknown;
    }
  ): boolean => {
    if (!isCanonicalPermissionGeneration(value)) return false;
    const identity = sessionIdentityRef.current;
    const ownership = credentialOwnershipRef.current;
    if (!identity || !ownership || !isNonEmptyString(identity.sid) || !isNonEmptyString(identity.dataEpoch)) {
      return false;
    }
    if (getApiBaseUrl() !== ownership.apiBase || getApiBaseGeneration() !== ownership.serviceGeneration) return false;
    if (origin.apiBase !== undefined && origin.apiBase !== ownership.apiBase) return false;
    if (origin.serviceGeneration !== undefined && origin.serviceGeneration !== ownership.serviceGeneration) return false;
    if (origin.requireSid && origin.sid !== identity.sid) return false;
    if (origin.sid !== undefined && origin.sid !== identity.sid) return false;
    if (origin.dataEpoch !== identity.dataEpoch) return false;
    if (origin.responseSid !== undefined && origin.responseSid !== null && origin.responseSid !== identity.sid) {
      return false;
    }
    if (origin.responseDataEpoch !== undefined && origin.responseDataEpoch !== identity.dataEpoch) return false;
    const current = attentionPermissionGenerationRef.current;
    const next = adoptPermissionGeneration(current, value);
    if (next === current) return false;
    attentionPermissionGenerationRef.current = next;
    setAttentionPermissionGeneration(next);
    return true;
  }, []);
  /**
   * S22：登记 HTTP 响应或 WS 帧携带的签名水位。
   * 先按响应/帧自身的身份与原 permissionGeneration 判定证据是否可留（显式较低权限代一律拒绝，绝不回退取当前代），
   * 再在同一绑定内按更高水位或同水位更晚签发/有效期替换旧证据；过期证据不占据缓存。
   */
  const rememberAttentionWatermark = useCallback((
    value: unknown,
    origin: {
      apiBase?: string; serviceGeneration?: number; sid?: string | null; dataEpoch?: string | null;
      responseSid?: unknown; responseDataEpoch?: unknown; permissionGeneration?: unknown;
    } = {},
  ): boolean => {
    const evidence = readAttentionWatermark(value);
    if (!evidence || !isAttentionWatermarkFresh(evidence)) return false;
    const identity = sessionIdentityRef.current;
    const ownership = credentialOwnershipRef.current;
    if (!identity || !ownership || !isNonEmptyString(identity.sid) || !isNonEmptyString(identity.dataEpoch)) return false;
    if (getApiBaseUrl() !== ownership.apiBase || getApiBaseGeneration() !== ownership.serviceGeneration) return false;
    if (origin.apiBase !== undefined && origin.apiBase !== ownership.apiBase) return false;
    if (origin.serviceGeneration !== undefined && origin.serviceGeneration !== ownership.serviceGeneration) return false;
    if (origin.sid !== undefined && origin.sid !== null && origin.sid !== identity.sid) return false;
    if (origin.dataEpoch !== undefined && origin.dataEpoch !== null && origin.dataEpoch !== identity.dataEpoch) return false;
    // 响应/帧自身声明的 sid/dataEpoch 必须与当前登录一致，防止跨登录或跨数据代证据污染缓存。
    if (origin.responseSid !== undefined && origin.responseSid !== null && origin.responseSid !== identity.sid) return false;
    if (origin.responseDataEpoch !== undefined && origin.responseDataEpoch !== null &&
        origin.responseDataEpoch !== identity.dataEpoch) return false;
    const record = value as { permissionGeneration?: unknown };
    const rawPg = origin.permissionGeneration !== undefined ? origin.permissionGeneration : record.permissionGeneration;
    const currentPg = attentionPermissionGenerationRef.current;
    let pg: string;
    if (rawPg !== undefined && rawPg !== null) {
      if (!isCanonicalPermissionGeneration(rawPg)) return false;
      // 显式声明的权限代低于当前已证水位（或无法单调前进）时拒绝整条证据，绝不回退绑定到 currentPg。
      if (currentPg !== null && adoptPermissionGeneration(currentPg, rawPg) !== rawPg) return false;
      pg = rawPg;
    } else {
      if (!currentPg) return false;
      pg = currentPg;
    }
    const bindingKey = JSON.stringify([
      ownership.apiBase, ownership.serviceGeneration, ownership.loginInstanceId,
      identity.userId, identity.role, identity.sid, identity.dataEpoch, pg,
    ]);
    const existing = attentionWatermarkRef.current;
    if (existing && existing.bindingKey === bindingKey) {
      // 同绑定：更高水位替换；同水位按更晚的 watermarkSnapshotAt/watermarkValidUntil 刷新签名。
      if (compareAttentionWatermarkEvidence(evidence, existing.evidence) <= 0) return true;
    }
    attentionWatermarkRef.current = { bindingKey, evidence };
    return true;
  }, []);
  const readClickWatermark = useCallback((query: AttentionWatermarkQuery): AttentionWatermarkEvidence | null => {
    const current = attentionWatermarkRef.current;
    if (!current) return null;
    // 读取时过滤已过期/失效证据：过期签名不得进入本次点击冻结。
    if (!isAttentionWatermarkFresh(current.evidence)) return null;
    const key = JSON.stringify([
      query.apiBase, query.serviceGeneration, query.loginInstanceId, query.userId, query.role,
      query.sid, query.dataEpoch, query.permissionGeneration,
    ]);
    return current.bindingKey === key ? current.evidence : null;
  }, []);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const wsRef = useRef<NBotWsClient | null>(null);
  const listenersRef = useRef<Set<WsListener>>(new Set());
  const stateListenersRef = useRef<Set<WsStateListener>>(new Set());
  const [wsConnectionState, setWsConnectionState] =
    useState<WsConnectionState>('offline');
  const wsConnectionStateRef = useRef<WsConnectionState>('offline');
  wsConnectionStateRef.current = wsConnectionState;
  // 首次 getMe 完成（成功或暂态失败）后再建立 WS；失败时允许握手但业务帧仍由身份确认门拦截。
  const [sessionReadyForWs, setSessionReadyForWs] = useState<boolean>(
    () => disableAutoWs || !session?.accessToken
  );

  const currentIdentityKey = useCallback((): string | null => {
    const identity = sessionIdentityRef.current;
    if (!identity) return null;
    return JSON.stringify([
      identity.base,
      serviceGenerationRef.current,
      identity.loginInstanceId,
      identity.userId,
      identity.role,
      identity.sid ?? '',
      identity.dataEpoch ?? '',
    ]);
  }, []);

  const getCurrentRequestIdentity = useCallback((): AuthRequestIdentity | null => {
    const ownership = credentialOwnershipRef.current;
    const identity = sessionIdentityRef.current;
    if (!ownership || !identity || !isNonEmptyString(ownership.loginInstanceId)) return null;
    if (getApiBaseUrl() !== ownership.apiBase || getApiBaseGeneration() !== ownership.serviceGeneration) return null;
    return {
      apiBase: ownership.apiBase,
      serviceGeneration: ownership.serviceGeneration,
      loginInstanceId: ownership.loginInstanceId,
      userId: identity.userId,
      role: identity.role,
      sid: identity.sid,
      dataEpoch: identity.dataEpoch,
      credentialRevision: identity.credentialRevision,
    };
  }, []);

  const isRequestIdentityCurrent = useCallback(
    (id: AuthRequestIdentity | null | undefined, options?: { allowRevisionAdvance?: boolean }): boolean => {
      if (!id) return false;
      const ownership = credentialOwnershipRef.current;
      const identity = sessionIdentityRef.current;
      if (!ownership || !identity || !isNonEmptyString(ownership.loginInstanceId)) return false;
      if (getApiBaseUrl() !== id.apiBase || getApiBaseGeneration() !== id.serviceGeneration) return false;
      if (
        ownership.apiBase !== id.apiBase ||
        ownership.serviceGeneration !== id.serviceGeneration ||
        ownership.loginInstanceId !== id.loginInstanceId ||
        identity.userId !== id.userId ||
        identity.role !== id.role
      ) {
        return false;
      }
      if (id.sid !== null && identity.sid !== id.sid) return false;
      if (id.dataEpoch !== null && identity.dataEpoch !== id.dataEpoch) return false;
      if (options?.allowRevisionAdvance) {
        return identity.credentialRevision >= id.credentialRevision;
      }
      return identity.credentialRevision === id.credentialRevision;
    },
    []
  );

  const clearLocalSession = useCallback(
    (
      reason: string | null = null,
      options?: { revokePersisted?: boolean; expectedOwnership?: CredentialOwnership | null }
    ) => {
      mutationSeqRef.current += 1;
      const ownership = options?.expectedOwnership ?? credentialOwnershipRef.current;
      // 同步清空令牌引用，避免未决请求在下一帧渲染前继续读到旧令牌
      sessionGenerationRef.current += 1;
      sessionSubjectRef.current = null;
      sessionIdentityRef.current = null;
      credentialOwnershipRef.current = null;
      identityConfirmedKeyRef.current = null;
      attentionPermissionGenerationRef.current = null;
      localWorkerInstallIdRef.current = null;
      setAttentionPermissionGeneration(null);
      attentionWatermarkRef.current = null;
      clearNotificationAttentionSnapshots();
      tokenRef.current = null;
      refreshRef.current = null;
      wsRef.current?.dispose();
      wsRef.current = null;
      setSessionState(null);
      setSessionReadyForWs(false);
      setForbiddenNotice(null);
      setRevokedReason(reason);
      setSessionEpoch((value) => value + 1);
      if (options?.revokePersisted !== false && ownership && isNonEmptyString(ownership.loginInstanceId)) {
        const targetBase = ownership.apiBase;
        const targetInstance = ownership.loginInstanceId;
        void txRevokeSession(targetBase, targetInstance, reason || 'revoked')
          .then(() => {
            publishAuthSyncSignal({ type: 'revoked', apiBase: targetBase, loginInstanceId: targetInstance });
          })
          .catch((err) => {
            setAuthStorageError(err instanceof Error ? err.message : '持久会话撤权写入失败');
          });
      }
    },
    []
  );

  const installInMemorySession = useCallback((
    record: PersistedSessionRecord,
    committedServiceGeneration: number,
    isRefreshContinuation: boolean
  ) => {
    const next: NormalizedStoredSession = {
      accessToken: record.accessToken,
      refreshToken: record.refreshToken,
      user: record.user,
      apiBase: record.apiBase,
      loginInstanceId: record.loginInstanceId,
      credentialRevision: record.credentialRevision,
      sid: record.sid,
      dataEpoch: record.dataEpoch,
    };
    // 同一登录续期保持本地登录代不变；显式重登、换号、退出或切服仍递增以失效旧请求。
    if (!isRefreshContinuation) {
      sessionGenerationRef.current += 1;
      localWorkerInstallIdRef.current = null;
    }
    const nextGeneration = sessionGenerationRef.current;
    if (!isRefreshContinuation) {
      attentionPermissionGenerationRef.current = null;
      setAttentionPermissionGeneration(null);
      attentionWatermarkRef.current = null;
      clearNotificationAttentionSnapshots();
      // 新服务/新登录：立即停用旧连接与旧会话回调，待目标服务以自身凭据确认会话后再建连收事件。
      wsRef.current?.dispose();
      wsRef.current = null;
      identityConfirmedKeyRef.current = null;
    } else {
      const nextKey = JSON.stringify([
        record.apiBase,
        committedServiceGeneration,
        record.loginInstanceId,
        record.user.id,
        record.user.role,
        record.sid ?? '',
        record.dataEpoch ?? '',
      ]);
      if (identityConfirmedKeyRef.current !== nextKey) identityConfirmedKeyRef.current = null;
    }
    sessionSubjectRef.current = { id: record.user.id, role: record.user.role };
    sessionIdentityRef.current = {
      base: record.apiBase,
      loginInstanceId: record.loginInstanceId,
      credentialRevision: record.credentialRevision,
      userId: record.user.id,
      role: record.user.role,
      sid: record.sid,
      dataEpoch: record.dataEpoch,
    };
    credentialOwnershipRef.current = {
      apiBase: record.apiBase,
      serviceGeneration: committedServiceGeneration,
      sessionGeneration: nextGeneration,
      token: record.accessToken,
      refreshToken: record.refreshToken,
      loginInstanceId: record.loginInstanceId,
      userId: record.user.id,
      role: record.user.role,
      sid: record.sid,
      dataEpoch: record.dataEpoch,
      credentialRevision: record.credentialRevision,
    };
    tokenRef.current = next.accessToken;
    refreshRef.current = next.refreshToken;
    apiBaseRef.current = record.apiBase;
    serviceGenerationRef.current = committedServiceGeneration;
    setServiceGeneration(committedServiceGeneration);
    setSessionState(next);
    setSessionReadyForWs(isRefreshContinuation ? true : disableAutoWs);
    setRevokedReason(null);
    setForbiddenNotice(null);
    setSessionEpoch((value) => value + 1);
  }, [disableAutoWs]);

  /** 唯一显式登录/初始化/加入安装边界：先核对封套目标与当前目标，再在单一 IndexedDB 事务内落盘并分配新 loginInstanceId。 */
  const setSession = useCallback(async (envelope: AuthResponseEnvelope): Promise<boolean> => {
    if (!envelope || !isValidOrigin(envelope.origin) || !isValidAuthPayload(envelope.auth)) {
      return false;
    }
    const { apiBase: targetBase, serviceGeneration: targetGen } = envelope.origin;
    if (getApiBaseUrl() !== targetBase || getApiBaseGeneration() !== targetGen) {
      return false;
    }
    const installSeq = ++mutationSeqRef.current;
    const isOriginStillCurrent = () =>
      installSeq === mutationSeqRef.current &&
      getApiBaseUrl() === targetBase &&
      getApiBaseGeneration() === targetGen;
    let result: InstallSessionTxResult;
    try {
      result = await txInstallSession(envelope, isOriginStillCurrent);
      setAuthStorageError(null);
    } catch (err) {
      setAuthStorageError(err instanceof Error ? err.message : '持久会话存储不可用，已安全关闭持久登录');
      return false;
    }
    if (result.status !== 'installed') {
      return false;
    }
    if (!isOriginStillCurrent()) {
      const rejectedId = result.session.loginInstanceId;
      // 先同步落单键临时拒绝标记，保证撤回事务失败/超时后仍能跨重载拦截已拒绝的登录。
      try {
        if (typeof localStorage === 'undefined') {
          throw new Error('当前环境不支持本地拒绝标记');
        }
        localStorage.setItem(rejectedInstallMarkerKey(rejectedId), '1');
      } catch {
        setAuthStorageError('持久会话回滚标记写入失败，已安全关闭持久登录');
      }
      try {
        await txRevokeSession(
          result.session.apiBase,
          rejectedId,
          'install_rejected_service_changed'
        );
        clearRejectedInstallMarker(rejectedId);
      } catch (err) {
        setAuthStorageError(err instanceof Error ? err.message : '持久会话回滚失败，已安全关闭持久登录');
        return false;
      }
      return false;
    }
    installInMemorySession(result.session, result.selection.serviceGeneration, false);
    publishAuthSyncSignal({
      type: 'session',
      apiBase: result.session.apiBase,
      serviceGeneration: result.selection.serviceGeneration,
      loginInstanceId: result.session.loginInstanceId,
      credentialRevision: result.session.credentialRevision,
    });
    return true;
  }, [installInMemorySession]);

  /** 唯一续期安装边界：核对冻结来源封套并在单一事务内检查墓碑、当前实例与 credentialRevision。 */
  const handleTokensRefreshed = useCallback(async (envelope: AuthRefreshEnvelope): Promise<RefreshInstallResult> => {
    if (!envelope || envelope.kind !== 'refresh' || !isValidOrigin(envelope.origin) || !isValidAuthPayload(envelope.auth)) {
      return 'stale';
    }
    const expected: AuthRefreshOrigin = envelope.origin;
    if (getApiBaseUrl() !== expected.apiBase || getApiBaseGeneration() !== expected.serviceGeneration) {
      return 'stale';
    }
    if (hasRejectedInstallMarker(expected.loginInstanceId)) {
      if (sessionIdentityRef.current?.loginInstanceId === expected.loginInstanceId) {
        clearLocalSession(REJECTED_INSTALL_REASON, { revokePersisted: false });
      }
      return 'revoked';
    }
    const current = sessionIdentityRef.current;
    if (
      !current ||
      current.base !== expected.apiBase ||
      current.loginInstanceId !== expected.loginInstanceId ||
      current.userId !== expected.userId ||
      current.role !== expected.role ||
      (expected.sid !== null && current.sid !== expected.sid) ||
      (expected.dataEpoch !== null && current.dataEpoch !== expected.dataEpoch)
    ) {
      return 'stale';
    }
    const expectedCurrentLogin = () =>
      getApiBaseUrl() === expected.apiBase &&
      getApiBaseGeneration() === expected.serviceGeneration &&
      sessionIdentityRef.current?.loginInstanceId === expected.loginInstanceId &&
      sessionIdentityRef.current?.userId === expected.userId &&
      sessionIdentityRef.current?.role === expected.role &&
      (expected.sid === null || sessionIdentityRef.current?.sid === expected.sid) &&
      (expected.dataEpoch === null || sessionIdentityRef.current?.dataEpoch === expected.dataEpoch);
    let txResult: CommitRefreshTxResult;
    try {
      // 当前有效登录的本地续期落盘失败/超时做一次有界重试；来源已切换仍按 stale 丢弃，绝不回写新登录。
      let lastError: unknown = null;
      let committed: CommitRefreshTxResult | null = null;
      for (let attempt = 0; attempt < 2 && committed === null; attempt += 1) {
        if (!expectedCurrentLogin()) return 'stale';
        try {
          committed = await txCommitRefresh(expected, envelope.auth);
        } catch (err) {
          lastError = err;
          if (!expectedCurrentLogin()) return 'stale';
          if (attempt === 0) await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
      }
      if (committed === null) throw lastError ?? new Error('refresh storage commit failed');
      txResult = committed;
      setAuthStorageError(null);
    } catch (err) {
      if (!expectedCurrentLogin()) return 'stale';
      setAuthStorageError(err instanceof Error ? err.message : '持久会话续期事务失败');
      return 'storage_failed';
    }
    if (txResult.status === 'revoked') {
      if (sessionIdentityRef.current?.loginInstanceId === expected.loginInstanceId) {
        clearLocalSession(txResult.reason || '账号已被停用或移除，已下线', { revokePersisted: false });
      }
      return 'revoked';
    }
    if (txResult.status === 'stale') {
      return 'stale';
    }
    if (
      getApiBaseUrl() !== expected.apiBase ||
      getApiBaseGeneration() !== expected.serviceGeneration ||
      sessionIdentityRef.current?.loginInstanceId !== expected.loginInstanceId
    ) {
      return 'stale';
    }
    if (hasRejectedInstallMarker(expected.loginInstanceId)) {
      if (sessionIdentityRef.current?.loginInstanceId === expected.loginInstanceId) {
        clearLocalSession(REJECTED_INSTALL_REASON, { revokePersisted: false });
      }
      return 'revoked';
    }
    installInMemorySession(txResult.session, expected.serviceGeneration, true);
    if (txResult.status === 'committed') {
      publishAuthSyncSignal({
        type: 'session',
        apiBase: txResult.session.apiBase,
        serviceGeneration: expected.serviceGeneration,
        loginInstanceId: txResult.session.loginInstanceId,
        credentialRevision: txResult.session.credentialRevision,
      });
      return 'installed';
    }
    return 'reused';
  }, [clearLocalSession, installInMemorySession]);

  const switchServiceBase = useCallback(async (nextBase: string): Promise<{ apiBase: string; serviceGeneration: number } | null> => {
    const normalized = normalizeApiBase(nextBase);
    const switchSeq = ++switchSeqRef.current;
    // 本页主动切服由下方单次事务提交；登记本地切服标记，避免订阅监听重复开启第二个切服事务。
    pendingLocalSwitchRef.current = { base: normalized, seq: switchSeq };
    setApiBaseUrl(normalized);
    const localGen = getApiBaseGeneration();
    try {
      const committed = await txSwitchServiceBase(normalized, localGen);
      setAuthStorageError(null);
      if (switchSeq === switchSeqRef.current && getApiBaseUrl() === normalized) {
        const syncedGen = syncApiBaseGeneration(committed.serviceGeneration);
        serviceGenerationRef.current = syncedGen;
        apiBaseRef.current = normalized;
        setServiceGeneration(syncedGen);
        publishAuthSyncSignal({
          type: 'service',
          apiBase: normalized,
          serviceGeneration: syncedGen,
        });
        return { apiBase: normalized, serviceGeneration: syncedGen };
      }
      return committed;
    } catch (err) {
      setAuthStorageError(err instanceof Error ? err.message : '持久会话存储切换服务失败');
      return null;
    } finally {
      if (pendingLocalSwitchRef.current?.seq === switchSeq) {
        pendingLocalSwitchRef.current = null;
      }
    }
  }, []);

  const clearRevokedReason = useCallback(() => {
    setRevokedReason(null);
  }, []);

  const clearForbiddenNotice = useCallback(() => {
    setForbiddenNotice(null);
  }, []);

  const handleRevoked = useCallback(
    (reason: string) => {
      clearLocalSession(reason || '账号已被停用或移除，已下线');
    },
    [clearLocalSession]
  );

  const handleForbidden = useCallback((userMessage: string) => {
    setForbiddenNotice(userMessage || '无访问权限');
  }, []);

  const api = useMemo(
    () =>
      new NBotApiClient({
        getAccessToken: () => tokenRef.current,
        getRefreshToken: () => refreshRef.current,
        getSessionGeneration: () => sessionGenerationRef.current,
        getCredentialOwnership: () => credentialOwnershipRef.current,
        getLocalWorkerInstallId: () => localWorkerInstallIdRef.current,
        getPermissionGeneration: () => attentionPermissionGenerationRef.current,
        onAttentionContextObserved: (data: unknown, context: AttentionObservationContext) => {
          if (!data || typeof data !== 'object') return;
          const record = data as { permissionGeneration?: unknown; sid?: unknown; dataEpoch?: unknown };
          adoptAttentionPermissionGeneration(record.permissionGeneration, {
            apiBase: context.apiBase,
            serviceGeneration: context.serviceGeneration,
            sid: context.sid,
            dataEpoch: context.dataEpoch,
            requireSid: true,
            responseSid: record.sid,
            responseDataEpoch: record.dataEpoch,
          });
          rememberAttentionWatermark(data, {
            apiBase: context.apiBase,
            serviceGeneration: context.serviceGeneration,
            sid: context.sid,
            dataEpoch: context.dataEpoch,
            responseSid: record.sid,
            responseDataEpoch: record.dataEpoch,
            permissionGeneration: record.permissionGeneration,
          });
        },
        onCredentialOwnershipInvalid: () => clearLocalSession(null, { revokePersisted: false }),
        onTokensRefreshed: handleTokensRefreshed,
        onAuthRevoked: handleRevoked,
        onForbidden: handleForbidden,
      }),
    [handleTokensRefreshed, handleRevoked, handleForbidden, clearLocalSession, adoptAttentionPermissionGeneration,
      rememberAttentionWatermark]
  );

  const logout = useCallback(
    (reason: string | null = null) => {
      const ownership = credentialOwnershipRef.current;
      const currentRefresh = refreshRef.current;
      clearLocalSession(reason, { revokePersisted: true, expectedOwnership: ownership });
      if (currentRefresh && ownership && !reason) {
        // 主动退出只允许把旧刷新凭据发往其绑定的原服务；若地址已切换则由 request fail closed。
        void api.logoutSession(currentRefresh, ownership).catch(() => undefined);
      }
    },
    [clearLocalSession, api]
  );

  // 桌面壳内置本机代理：仅在 Tauri 主窗口生效（Web/手机端 Hook 内部即刻 no-op，零壳调用）。
  // 只接收当前登录快照与脱敏视图；壳返回的设备凭证、连接票与窗口桥接令牌永不进入 AuthContext。
  const desktopWorker = useDesktopWorker({
    authHydrating,
    accessToken: session?.accessToken ?? null,
    apiBase: apiBaseRef.current,
    serviceGeneration,
    userId: session?.user.id ?? null,
    role: session?.user.role ?? null,
    sid: session?.sid ?? null,
    dataEpoch: session?.dataEpoch ?? null,
    permissionGeneration: attentionPermissionGeneration,
    loginInstanceId: session?.loginInstanceId ?? null,
    credentialRevision: session?.credentialRevision ?? 0,
    authGeneration: sessionGenerationRef.current,
    api,
  });

  // S11：只把当前主人窗口已核验在线的本机安装号交给 API 客户端附带目录授权目标；旧身份/退出/等待确认/家人立即清空。
  // S14：数据恢复换代或待重配时旧安装号不得沿用，旧凭证与旧项目授权不能转给新安装。
  localWorkerInstallIdRef.current =
    desktopWorker.supported &&
    desktopWorker.localOnline &&
    desktopWorker.status?.state === 'online' &&
    session?.user.role === 'owner' &&
    !authHydrating &&
    Boolean(session?.dataEpoch)
      ? desktopWorker.status?.installId ?? null
      : null;

  // 冷启动从 IndexedDB 单一 readonly 事务装载当前服务选中会话；完全忽略旧共享键 nbot.auth.session。
  useEffect(() => {
    if (initialSession !== undefined) {
      setAuthHydrating(false);
      return;
    }
    let active = true;
    const startBase = getApiBaseUrl();
    const startSeq = mutationSeqRef.current;
    const startSwitchSeq = switchSeqRef.current;
    txLoadSelectedSession(startBase)
      .then((res) => {
        if (!active || startSeq !== mutationSeqRef.current || startSwitchSeq !== switchSeqRef.current) return;
        if (getApiBaseUrl() !== startBase) return;
        setAuthStorageError(null);
        if (res.selection && res.selection.apiBase === startBase) {
          const syncedGen = syncApiBaseGeneration(res.selection.serviceGeneration);
          serviceGenerationRef.current = syncedGen;
          setServiceGeneration(syncedGen);
        }
        if (res.status === 'ok') {
          installInMemorySession(res.session, getApiBaseGeneration(), false);
        } else if (res.status === 'revoked' && res.rejectedInstall) {
          // 冷启命中临时拒绝标记：始终保持 revoked 语义，后台补写永久墓碑并清理残留记录/指针后才移除临时标记。
          const rejected = res.rejectedInstall;
          void txRevokeSession(rejected.apiBase, rejected.loginInstanceId, 'install_rejected_service_changed')
            .then(() => {
              clearRejectedInstallMarker(rejected.loginInstanceId);
            })
            .catch(() => undefined);
        }
      })
      .catch((err) => {
        if (!active) return;
        setAuthStorageError(err instanceof Error ? err.message : '持久会话存储不可用，已安全关闭持久登录');
      })
      .finally(() => {
        if (active) setAuthHydrating(false);
      });
    return () => {
      active = false;
    };
  }, [initialSession, installInMemorySession]);

  // 同页与同源跨标签切服：同步停用旧 WS/回调/心跳/重连与旧归属请求，清空旧会话凭据与缓存。
  useEffect(() => {
    const unsubscribe = subscribeApiBaseChange((change) => {
      if (change.next === apiBaseRef.current) return;
      apiBaseRef.current = change.next;
      serviceGenerationRef.current = change.generation;
      mutationSeqRef.current += 1;
      wsRef.current?.dispose();
      wsRef.current = null;
      api.resetForServiceChange();
      sessionGenerationRef.current += 1;
      sessionSubjectRef.current = null;
      sessionIdentityRef.current = null;
      credentialOwnershipRef.current = null;
      identityConfirmedKeyRef.current = null;
      attentionPermissionGenerationRef.current = null;
      localWorkerInstallIdRef.current = null;
      setAttentionPermissionGeneration(null);
      attentionWatermarkRef.current = null;
      clearNotificationAttentionSnapshots();
      tokenRef.current = null;
      refreshRef.current = null;
      setSessionState(null);
      setSessionReadyForWs(false);
      setForbiddenNotice(null);
      setRevokedReason(null);
      setServiceGeneration(change.generation);
      setSessionEpoch((value) => value + 1);
      if (pendingLocalSwitchRef.current?.base === change.next) return;
      pendingLocalSwitchRef.current = null;
      const switchSeq = ++switchSeqRef.current;
      void txSwitchServiceBase(change.next, change.generation)
        .then((committed) => {
          if (switchSeq !== switchSeqRef.current || getApiBaseUrl() !== change.next) return;
          const syncedGen = syncApiBaseGeneration(committed.serviceGeneration);
          serviceGenerationRef.current = syncedGen;
          setServiceGeneration(syncedGen);
          setAuthStorageError(null);
        })
        .catch((err) => {
          if (switchSeq !== switchSeqRef.current) return;
          setAuthStorageError(err instanceof Error ? err.message : '持久会话存储切换服务失败');
        });
    });
    return unsubscribe;
  }, [api]);

  // 跨标签无凭据通知：BroadcastChannel 优先，localStorage 仅传变更提示戳，收到后重读 IndexedDB 事务。
  useEffect(() => {
    const recheck = () => {
      const base = getApiBaseUrl();
      const current = sessionIdentityRef.current;
      if (!current) return;
      void txLoadSelectedSession(base)
        .then((res) => {
          if (getApiBaseUrl() !== base) return;
          if (res.status === 'revoked') {
            if (sessionIdentityRef.current?.loginInstanceId === current.loginInstanceId) {
              clearLocalSession('登录状态已在其他标签页退出或撤销', { revokePersisted: false });
            }
            return;
          }
          if (res.status === 'mismatch') {
            clearLocalSession(null, { revokePersisted: false });
            return;
          }
          if (
            res.status === 'ok' &&
            res.session.loginInstanceId === current.loginInstanceId &&
            res.session.credentialRevision > (sessionIdentityRef.current?.credentialRevision ?? 0)
          ) {
            const syncedGen = syncApiBaseGeneration(res.selection.serviceGeneration);
            installInMemorySession(res.session, syncedGen, true);
          }
        })
        .catch(() => undefined);
    };
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
        channel.onmessage = () => recheck();
      }
    } catch {
      channel = null;
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTH_SYNC_SIGNAL_KEY) recheck();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      channel?.close();
      window.removeEventListener('storage', onStorage);
    };
  }, [clearLocalSession, installInMemorySession]);

  // 冷启动/新登录校验本地缓存会话完成后再打开业务帧接收门；getMe 暂态失败按退避重试确认。
  useEffect(() => {
    if (disableAutoWs || !session?.accessToken) {
      return;
    }
    const base = getApiBaseUrl();
    const serviceGenerationAtStart = getApiBaseGeneration();
    const generation = sessionGenerationRef.current;
    const identity = sessionIdentityRef.current;
    if (!identity || identity.base !== base) return;
    const confirmKey = JSON.stringify([
      base,
      serviceGenerationAtStart,
      identity.loginInstanceId,
      identity.userId,
      identity.role,
      identity.sid ?? '',
      identity.dataEpoch ?? '',
    ]);
    if (identityConfirmedKeyRef.current === confirmKey) {
      setSessionReadyForWs(true);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryCount = 0;
    const stillCurrent = () =>
      active &&
      generation === sessionGenerationRef.current &&
      getApiBaseUrl() === base &&
      getApiBaseGeneration() === serviceGenerationAtStart &&
      tokenRef.current === session.accessToken;
    const confirm = () => {
      if (!stillCurrent()) return;
      api
        .getMe()
        .then((res) => {
          if (!stillCurrent()) return;
          if (sessionSubjectRef.current && (sessionSubjectRef.current.id !== res.user.id || sessionSubjectRef.current.role !== res.user.role)) {
            sessionGenerationRef.current += 1;
            if (credentialOwnershipRef.current) {
              credentialOwnershipRef.current = {
                ...credentialOwnershipRef.current,
                sessionGeneration: sessionGenerationRef.current,
              };
            }
            clearNotificationAttentionSnapshots();
            const current = sessionIdentityRef.current;
            if (current) {
              sessionIdentityRef.current = { ...current, userId: res.user.id, role: res.user.role };
            }
          }
          sessionSubjectRef.current = { id: res.user.id, role: res.user.role };
          setSessionState((prev) =>
            prev && prev.apiBase === base ? { ...prev, user: res.user } : prev
          );
          const key = currentIdentityKey();
          if (key) {
            identityConfirmedKeyRef.current = key;
            setSessionReadyForWs(true);
            wsRef.current?.notifyIdentityConfirmed();
          }
        })
        .catch(() => {
          if (!stillCurrent() || !tokenRef.current) return;
          // getMe 暂态失败允许 WS 握手可用，但业务帧接收门保持关闭；沿用重连指数退避重试身份确认。
          setSessionReadyForWs(true);
          const delay = Math.min(1000 * 2 ** retryCount, 15000);
          retryCount += 1;
          timer = setTimeout(confirm, delay);
        });
    };
    confirm();
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, session?.accessToken, sessionEpoch, disableAutoWs, currentIdentityKey]);

  useEffect(() => {
    if (!session?.accessToken) {
      wsRef.current?.dispose();
      wsRef.current = null;
      return;
    }

    const clientToken = session.accessToken;
    const clientBase = getApiBaseUrl();
    const clientServiceGeneration = getApiBaseGeneration();
    const clientSessionGeneration = sessionGenerationRef.current;
    let clientDisposed = false;
    const clientRef: { current: NBotWsClient | null } = { current: null };
    const isCurrentClient = () => {
      const ownership = credentialOwnershipRef.current;
      return (
        !clientDisposed &&
        clientRef.current !== null &&
        wsRef.current === clientRef.current &&
        getApiBaseUrl() === clientBase &&
        getApiBaseGeneration() === clientServiceGeneration &&
        tokenRef.current === clientToken &&
        sessionGenerationRef.current === clientSessionGeneration &&
        ownership !== null &&
        ownership.token === clientToken &&
        ownership.apiBase === clientBase &&
        ownership.serviceGeneration === clientServiceGeneration &&
        ownership.sessionGeneration === clientSessionGeneration
      );
    };
    const client = new NBotWsClient({
      token: session.accessToken,
      apiBase: clientBase,
      isCurrent: isCurrentClient,
      isIdentityConfirmed: () => {
        const key = currentIdentityKey();
        return Boolean(key && identityConfirmedKeyRef.current === key);
      },
      onRevoked: (reason) => {
        if (isCurrentClient()) handleRevoked(reason);
      },
      onAuthExpired: () => {
        if (!isCurrentClient()) return;
        return api.refreshAccessToken().then((status) => {
          if (!isCurrentClient()) return;
          if (status === 'ok') return;
          // 仅“来源已切换”的真 stale 交给新身份/已有流程处理；当前登录本地落盘失败必须明确下线，绝不假在线永久离线。
          if (status === 'storage_failed') {
            handleRevoked(REFRESH_STORAGE_FAILURE_REASON);
            return;
          }
          if (status === 'revoked' || status === 'failed') {
            handleRevoked('登录状态已过期，请重新登录');
          }
        }).catch(() => {
          if (isCurrentClient()) handleRevoked('登录状态已过期，请重新登录');
        });
      },
      onEvent: (event) => {
        if (!isCurrentClient()) return;
        if (event.type === 'ws.connected' || event.type === 'code.attention.changed') {
          const meta = readAttentionContextMetadata(event.payload);
          adoptAttentionPermissionGeneration(meta.permissionGeneration, {
            sid: meta.sid,
            dataEpoch: meta.dataEpoch,
            requireSid: event.type === 'ws.connected',
            responseSid: meta.sid,
            responseDataEpoch: meta.dataEpoch,
          });
        }
        // S22：握手、收件箱变更帧与心跳 pong 随帧送达的签名水位按当前登录完整绑定保存，仅供下一次点击。
        const watermarkFrame = readAttentionWatermarkFrame(event);
        if (watermarkFrame) {
          rememberAttentionWatermark(watermarkFrame.watermark, {
            sid: watermarkFrame.meta.sid ?? undefined,
            dataEpoch: watermarkFrame.meta.dataEpoch ?? undefined,
            responseSid: watermarkFrame.meta.sid,
            responseDataEpoch: watermarkFrame.meta.dataEpoch,
            permissionGeneration: watermarkFrame.permissionGeneration ?? undefined,
          });
        }
        for (const fn of listenersRef.current) {
          fn(event);
        }
      },
      onStateChange: (state) => {
        if (wsRef.current !== clientRef.current && state !== 'offline') return;
        setWsConnectionState(state);
        for (const fn of stateListenersRef.current) {
          fn(state);
        }
      },
    });
    clientRef.current = client;
    wsRef.current = client;
    if (!disableAutoWs && sessionReadyForWs) {
      client.connect();
    }

    return () => {
      clientDisposed = true;
      client.dispose();
      if (wsRef.current === client) {
        wsRef.current = null;
      }
    };
  }, [session?.accessToken, sessionEpoch, handleRevoked, disableAutoWs, sessionReadyForWs, currentIdentityKey, api,
    adoptAttentionPermissionGeneration, rememberAttentionWatermark]);

  const subscribeWs = useCallback((listener: WsListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const subscribeWsState = useCallback((listener: WsStateListener) => {
    stateListenersRef.current.add(listener);
    listener(wsConnectionStateRef.current);
    return () => {
      stateListenersRef.current.delete(listener);
    };
  }, []);

  const setWsSyncing = useCallback((syncing: boolean) => {
    wsRef.current?.setSyncing(syncing);
  }, []);

  const emitWsEventForTest = useCallback(
    (event: WsEvent) => {
      if (wsRef.current) {
        wsRef.current.dispatch(event);
      } else if (event.type === 'session.revoked') {
        const reason =
          (event.payload as { reason?: string } | undefined)?.reason ??
          '账号已被停用或移除，已下线';
        handleRevoked(reason);
      } else if (tokenRef.current) {
        for (const fn of listenersRef.current) {
          fn(event);
        }
      }
    },
    [handleRevoked]
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user: session?.user ?? null,
      accessToken: session?.accessToken ?? null,
      authGeneration: sessionGenerationRef.current,
      apiBase: apiBaseRef.current,
      serviceGeneration,
      loginInstanceId: session?.loginInstanceId ?? null,
      credentialRevision: session?.credentialRevision ?? 0,
      authStorageError,
      authHydrating,
      revokedReason,
      forbiddenNotice,
      api,
      desktopWorker,
      setSession,
      switchServiceBase,
      getCurrentRequestIdentity,
      isRequestIdentityCurrent,
      logout,
      clearRevokedReason,
      clearForbiddenNotice,
      subscribeWs,
      wsConnectionState,
      subscribeWsState,
      setWsSyncing,
      emitWsEventForTest,
      readClickWatermark,
    }),
    [
      session,
      serviceGeneration,
      authStorageError,
      authHydrating,
      revokedReason,
      forbiddenNotice,
      api,
      desktopWorker,
      setSession,
      switchServiceBase,
      getCurrentRequestIdentity,
      isRequestIdentityCurrent,
      logout,
      clearRevokedReason,
      clearForbiddenNotice,
      subscribeWs,
      wsConnectionState,
      subscribeWsState,
      setWsSyncing,
      emitWsEventForTest,
      readClickWatermark,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth 必须在 AuthProvider 内部使用');
  }
  return ctx;
}

/** 可选读取认证上下文：仅用于可脱离 AuthProvider 渲染的入口/旧单测，不在 Provider 内时返回 null。 */
export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
