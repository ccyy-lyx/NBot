/**
 * S25：同一登录自然到期后的有界续期（M2-ENG-13）。
 * 使用真实 NBotApiClient / NBotWsClient / AuthProvider / useCodeAttention 与受控 HTTP/WS 契约，
 * 覆盖计数、翻页、新版单条手动标读、忽略/撤销（带 dataEpoch）、WS 过期重连、合并续期一次、
 * 原意图补送一次、6 类双向竞态、409 不续期、未知结果不再生写意图与零自动访问请求。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ErrorCode, type CodeAttentionEventDto, type CodeAttentionGroupDto, type CodeAttentionListDto, type UserSummary } from '@nbot/shared';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { buildAttentionOwnershipKey, parseAttentionOwnershipKey, useCodeAttention } from '../src/hooks/useCodeAttention';
import {
  NBotApiClient,
  adoptPermissionGeneration,
  getApiBaseGeneration,
  getApiBaseUrl,
  setApiBaseUrl,
  type CredentialOwnership,
} from '../src/lib/api';
import {
  attentionGenerationKey,
  readAccessTokenContext,
  readAttentionContextMetadata,
  type AttentionContextMetadata,
} from '../src/lib/wsClient';

const SID_A = '11111111-1111-4111-8111-111111111111';
const EP_A = '22222222-2222-4222-8222-222222222222';
const SID_B = '33333333-3333-4333-8333-333333333333';
const EP_B = '44444444-4444-4444-8444-444444444444';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const occurredAt = '2026-12-20T00:00:00Z';

const owner: UserSummary = {
  id: 'owner-a', username: 'owner-a', displayName: '主人A', role: 'owner', status: 'active', avatarColor: 'slate',
};
const otherOwner: UserSummary = {
  id: 'owner-b', username: 'owner-b', displayName: '主人B', role: 'owner', status: 'active', avatarColor: 'blue',
};

/* ------------------------------ 假 IndexedDB（AuthProvider 持久会话） ------------------------------ */

const __idbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
let __idbRefreshTxFailure: 'abort_once' | 'abort_always' | 'hang_once' | null = null;
function resetFakeIdb() {
  for (const store of Object.values(__idbStores)) store.clear();
  __idbRefreshTxFailure = null;
}
function installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __idbStores },
    createObjectStore: (name: string) => {
      if (!(name in __idbStores)) __idbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const isRefreshCommitTx = mode === 'readwrite' && storeNames.length === 3 &&
        storeNames.includes('meta') && storeNames.includes('sessions') && storeNames.includes('tombstones');
      if (isRefreshCommitTx && __idbRefreshTxFailure === 'hang_once') {
        __idbRefreshTxFailure = null;
        // 模拟单次 IndexedDB 事务超时挂起：回调永不完成，由生产 runAuthTx 3s 超时中止并有界重试。
        const hung: Record<string, unknown> = {
          oncomplete: null, onabort: null, onerror: null,
          abort: () => undefined,
          objectStore: () => ({
            get: () => ({ result: undefined, error: null, onsuccess: null, onerror: null }),
            put: () => ({ result: undefined, error: null, onsuccess: null, onerror: null }),
            delete: () => ({ result: undefined, error: null, onsuccess: null, onerror: null }),
          }),
        };
        return hung;
      }
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__idbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __idbStores[name] = new Map(draft[name]!);
              }
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        } = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (error) {
            req.error = error;
            req.onerror?.();
            settled = true;
            tx.onabort?.();
            return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      const result = Object.assign(tx, {
        abort: () => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => {
            draft[name]?.delete(key);
            return undefined;
          }),
        }),
      });
      if (isRefreshCommitTx && (__idbRefreshTxFailure === 'abort_once' || __idbRefreshTxFailure === 'abort_always')) {
        if (__idbRefreshTxFailure === 'abort_once') __idbRefreshTxFailure = null;
        queueMicrotask(() => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        });
      }
      return result;
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  });
}

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

let tokenSeq = 0;
function makeToken(sid: string | null, ep: string | null, user: UserSummary, nonce = `n${++tokenSeq}`): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    sub: user.id, role: user.role, tv: 1,
    ...(sid ? { sid } : {}), ...(ep ? { ep } : {}),
    iat: 1, exp: 9_999_999_999, jti: nonce,
  }));
  return `${header}.${payload}.${base64Url(`sig-${nonce}`)}`;
}

function seedIdbSession(apiBase: string, session: {
  user: UserSummary; accessToken: string; refreshToken: string; sid: string; dataEpoch: string | null;
  loginInstanceId: string; credentialRevision?: number;
}, serviceGeneration = getApiBaseGeneration()) {
  const now = new Date().toISOString();
  const id = JSON.stringify([apiBase, session.loginInstanceId]);
  __idbStores.meta.set('selection', { key: 'selection', apiBase, serviceGeneration, updatedAt: now });
  __idbStores.meta.set(`current:${apiBase}`, {
    key: `current:${apiBase}`, apiBase, loginInstanceId: session.loginInstanceId, updatedAt: now,
  });
  __idbStores.sessions.set(id, {
    id, apiBase, loginInstanceId: session.loginInstanceId,
    credentialRevision: session.credentialRevision ?? 1,
    accessToken: session.accessToken, refreshToken: session.refreshToken, user: session.user,
    sid: session.sid, dataEpoch: session.dataEpoch, createdAt: now, updatedAt: now,
  });
}

/* ------------------------------ 受控真实 HTTP 契约 ------------------------------ */

type RecordedRequest = {
  method: string; path: string; search: string; authorization: string | null;
  attentionProtocol: string | null; body: Record<string, unknown> | null; at: number;
};
type RefreshMode = 'ok' | 'revoked' | 'new-epoch' | 'http-500';

function eventFor(id: string, overrides: Partial<CodeAttentionEventDto> = {}): CodeAttentionEventDto {
  return {
    id, sessionId: '99999999-9999-4999-8999-999999999999', kind: 'approval', title: `事项-${id}`,
    sourceId: `88888888-8888-4888-8888-${id.padStart(12, '0').slice(-12)}`,
    occurredAt, readAt: null, ignoredAt: null, ...overrides,
  };
}

class FakeBackend {
  public requests: RecordedRequest[] = [];
  public refreshBodies: Array<Record<string, unknown>> = [];
  public refreshCalls = 0;
  public validTokens = new Set<string>();
  public expiredTokens = new Set<string>();
  public lastIssuedToken: string | null = null;
  public sidUsers = new Map<string, UserSummary>([[SID_A, owner], [SID_B, owner]]);
  public usersById = new Map<string, UserSummary>([[owner.id, owner], [otherOwner.id, otherOwner]]);
  public pending: CodeAttentionEventDto[] = [
    eventFor('00000000-0000-4000-8000-000000000001'),
    eventFor('00000000-0000-4000-8000-000000000002'),
    eventFor('00000000-0000-4000-8000-000000000003'),
  ];
  public ignored: CodeAttentionEventDto[] = [];
  public revision = 10n;
  public quiet = false;
  public permissionGeneration: string | null = '1000001';
  public dataEpoch: string | null = EP_A;
  public recentGroups: CodeAttentionGroupDto[] = [];
  /** 分组详情翻页夹具：键为 `${groupId}:${cursor ?? ''}`；无 cursor 时回退 recentGroups 首屏。 */
  public groupPages = new Map<string, CodeAttentionGroupDto>();
  public refreshMode: RefreshMode = 'ok';
  public refreshGate: Promise<void> | null = null;
  public releaseRefreshGate: (() => void) | null = null;
  public visitsRequests = 0;
  public oldReadWrites = 0;
  public failedWriteReplay = false;
  public refreshNetworkFailure = false;
  public holdRefresh() {
    this.refreshGate = new Promise<void>((resolve) => { this.releaseRefreshGate = resolve; });
  }
  public releaseRefresh() {
    const release = this.releaseRefreshGate;
    this.releaseRefreshGate = null;
    this.refreshGate = null;
    release?.();
  }
  public addValidToken(token: string) {
    this.validTokens.add(token);
    this.lastIssuedToken = token;
  }
  public expireCurrent() {
    if (this.lastIssuedToken) this.expiredTokens.add(this.lastIssuedToken);
  }
  public isTokenValid(token: string | null): boolean {
    return Boolean(token && this.validTokens.has(token) && !this.expiredTokens.has(token));
  }
  public counts() {
    return {
      unreadCount: this.pending.filter((item) => !item.readAt && !item.ignoredAt).length
        + this.ignored.filter((item) => !item.readAt).length,
      pendingCount: this.pending.length,
      ignoredPendingCount: this.ignored.length,
    };
  }
  public list(
    sessionId: string | null, cursor: string | null, limit: number | null,
    view: 'pending' | 'recent' | 'ignored' = 'pending',
  ): CodeAttentionListDto {
    const sessionById = (item: { sessionId: string }) => !sessionId || item.sessionId === sessionId;
    const envelope = {
      revision: String(this.revision), quiet: this.quiet, counts: this.counts(),
      ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
      ...(this.dataEpoch ? { dataEpoch: this.dataEpoch } : {}),
    };
    if (view === 'recent') {
      return {
        ...envelope, pending: [], ignored: [], recent: this.recentGroups.filter(sessionById), nextCursor: null,
      } as CodeAttentionListDto;
    }
    if (view === 'ignored') {
      return {
        ...envelope, pending: [], ignored: this.ignored, recent: [], nextCursor: null,
      } as CodeAttentionListDto;
    }
    const visiblePending = this.pending.filter(sessionById);
    const pageSize = limit ?? 2;
    const start = cursor === 'page-2' ? pageSize : 0;
    const slice = visiblePending.slice(start, start + pageSize);
    const hasMore = start + pageSize < visiblePending.length;
    return {
      ...envelope, pending: slice, recent: [], ignored: [], nextCursor: hasMore ? 'page-2' : null,
    } as CodeAttentionListDto;
  }
  private json(data: unknown, status = 200) {
    return new Response(JSON.stringify(status === 200 ? { ok: true, data } : { ok: false, error: data }), {
      status, headers: { 'content-type': 'application/json' },
    });
  }
  private fail(code: string, status: number, message = code) {
    return new Response(JSON.stringify({ ok: false, error: { code, message, userMessage: '请求失败' } }), {
      status, headers: { 'content-type': 'application/json' },
    });
  }
  private checkPermissionGeneration(body: Record<string, unknown> | null): Response | null {
    if (!body || !('permissionGeneration' in body)) return null;
    const value = body.permissionGeneration;
    if (typeof value !== 'string' || !/^(0|[1-9]\d{0,24})$/.test(value)) {
      return this.fail(ErrorCode.VALIDATION_ERROR, 400, 'permissionGeneration malformed');
    }
    if (value !== this.permissionGeneration) {
      return this.fail('ATTENTION_PERMISSION_GENERATION_STALE', 409, 'permission generation stale');
    }
    return null;
  }
  public fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = String(input);
    const url = new URL(raw, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const authorization = headers.get('Authorization');
    const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    const entry: RecordedRequest = {
      method, path: url.pathname, search: url.search, authorization,
      attentionProtocol: headers.get('x-nbot-attention-protocol'), body, at: Date.now(),
    };
    if (init?.signal?.aborted) {
      throw new DOMException('The operation was aborted', 'AbortError');
    }
    this.requests.push(entry);

    if (url.pathname === '/api/v1/auth/refresh' && method === 'POST') {
      if (this.refreshNetworkFailure) {
        this.refreshNetworkFailure = false;
        throw new DOMException('Network failed', 'AbortError');
      }
      this.refreshCalls += 1;
      this.refreshBodies.push(body ?? {});
      if (this.refreshGate) await this.refreshGate;
      if (this.refreshMode === 'revoked') {
        return this.fail(ErrorCode.AUTH_REVOKED, 401, '登录会话已跨数据代，请重新登录');
      }
      if (this.refreshMode === 'http-500') {
        return this.fail(ErrorCode.INTERNAL_ERROR, 500, 'refresh failed');
      }
      const sid = typeof body?.sid === 'string' ? body.sid : SID_A;
      const ep = this.refreshMode === 'new-epoch'
        ? EP_B
        : typeof body?.dataEpoch === 'string' ? body.dataEpoch : EP_A;
      const user = this.sidUsers.get(sid) ?? owner;
      const nextToken = makeToken(sid, ep, user, `refresh-${this.refreshCalls}`);
      this.addValidToken(nextToken);
      return this.json({
        accessToken: nextToken, refreshToken: body?.refreshToken ?? 'refresh-token-123456',
        user, refreshProtocol: 1, sid, dataEpoch: ep, intentId: body?.intentId,
      });
    }

    if (url.pathname === '/api/v1/auth/status') return this.json({ hasOwner: true });
    if (!this.isTokenValid(token)) {
      return this.fail(ErrorCode.UNAUTHORIZED, 401, 'expired');
    }

    if (url.pathname === '/api/v1/auth/me') {
      let sub = owner.id;
      let claimSid = SID_A;
      let claimEp = EP_A;
      try {
        const segment = token!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(segment.padEnd(Math.ceil(segment.length / 4) * 4, '='))) as {
          sub?: string; sid?: string; ep?: string;
        };
        sub = payload.sub ?? owner.id;
        claimSid = payload.sid ?? SID_A;
        claimEp = payload.ep ?? EP_A;
      } catch { /* keep defaults */ }
      return this.json({
        user: this.usersById.get(sub) ?? owner, sid: claimSid, dataEpoch: claimEp,
        ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
      });
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      return this.json({
        revision: String(this.revision), quiet: this.quiet, counts: this.counts(),
        ...(this.dataEpoch ? { dataEpoch: this.dataEpoch } : {}),
        ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
      });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const cursor = url.searchParams.get('cursor');
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw ? Number(limitRaw) : null;
      const viewRaw = url.searchParams.get('view');
      const view = viewRaw === 'recent' || viewRaw === 'ignored' ? viewRaw : 'pending';
      return this.json(this.list(sessionId, cursor, limit, view));
    }
    const groupMatch = /^\/api\/v1\/code\/attention\/groups\/([^/]+)$/.exec(url.pathname);
    if (groupMatch && method === 'GET') {
      const groupId = decodeURIComponent(groupMatch[1]!);
      const cursor = url.searchParams.get('cursor');
      const revision = url.searchParams.get('revision');
      if (revision !== null && revision !== String(this.revision)) {
        return this.fail('ATTENTION_GROUP_REVISION_STALE', 409, 'group revision stale');
      }
      const page = cursor
        ? this.groupPages.get(`${groupId}:${cursor}`)
        : this.recentGroups.find((group) => group.id === groupId);
      if (!page) {
        return this.json({
          id: groupId, sessionId: '99999999-9999-4999-8999-999999999999', kind: 'failed',
          firstAt: occurredAt, lastAt: occurredAt, sourceCount: 0, unreadCount: 0, items: [], cursor: null,
        });
      }
      return this.json(page);
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      const action = body?.action;
      const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (action === 'read') {
        this.oldReadWrites += 1;
        return this.fail('ATTENTION_READ_CLIENT_UPGRADE', 422, 'legacy read');
      }
      if (action === 'ignore' || action === 'unignore') {
        const permissionError = this.checkPermissionGeneration(body);
        if (permissionError) return permissionError;
        if (typeof body?.dataEpoch === 'string' && body.dataEpoch !== this.dataEpoch) {
          return this.fail('ATTENTION_DATA_EPOCH_STALE', 409, 'data epoch stale');
        }
        for (const id of ids) {
          const relist = (items: CodeAttentionEventDto[], nextIgnoredAt: string | null) =>
            items.map((item) => (item.id === id ? { ...item, ignoredAt: nextIgnoredAt } : item));
          const index = this.pending.findIndex((item) => item.id === id);
          if (action === 'ignore' && index >= 0) {
            const [item] = this.pending.splice(index, 1);
            this.ignored.push({ ...item!, ignoredAt: occurredAt });
          } else if (action === 'unignore') {
            const ignoredIndex = this.ignored.findIndex((item) => item.id === id);
            if (ignoredIndex >= 0) {
              const [item] = this.ignored.splice(ignoredIndex, 1);
              this.pending.push({ ...item!, ignoredAt: null });
              this.pending.sort((left, right) => left.id.localeCompare(right.id));
            }
          }
          const nextIgnoredAt = action === 'ignore' ? occurredAt : null;
          this.ignored = relist(this.ignored, nextIgnoredAt);
          this.recentGroups = this.recentGroups.map((group) => ({
            ...group, items: relist(group.items, nextIgnoredAt),
          }));
          for (const [key, page] of this.groupPages) {
            this.groupPages.set(key, { ...page, items: relist(page.items, nextIgnoredAt) });
          }
        }
        this.revision += 1n;
        return this.json({
          revision: String(this.revision), changedIds: ids, counts: this.counts(),
          ...(this.dataEpoch ? { dataEpoch: this.dataEpoch } : {}),
          ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
        });
      }
      return this.fail(ErrorCode.VALIDATION_ERROR, 400);
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      if (body && 'dataEpoch' in body) return this.fail(ErrorCode.VALIDATION_ERROR, 400, 'read must not carry dataEpoch');
      const permissionError = this.checkPermissionGeneration(body);
      if (permissionError) return permissionError;
      const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      const markRead = (items: CodeAttentionEventDto[]) => items.map((item) =>
        (item.id === id && !item.readAt ? { ...item, readAt: occurredAt } : item));
      this.pending = markRead(this.pending);
      this.ignored = markRead(this.ignored);
      this.recentGroups = this.recentGroups.map((group) => ({ ...group, items: markRead(group.items) }));
      for (const [key, page] of this.groupPages) {
        this.groupPages.set(key, { ...page, items: markRead(page.items) });
      }
      this.revision += 1n;
      return this.json({
        revision: String(this.revision), changedIds: [id], counts: this.counts(),
        ...(this.dataEpoch ? { dataEpoch: this.dataEpoch } : {}),
        ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
      });
    }
    if (url.pathname === '/api/v1/code/attention/preferences' && method === 'PATCH') {
      this.quiet = Boolean(body?.quiet);
      this.revision += 1n;
      return this.json({
        revision: String(this.revision), quiet: this.quiet, counts: this.counts(),
        ...(this.dataEpoch ? { dataEpoch: this.dataEpoch } : {}),
        ...(this.permissionGeneration ? { permissionGeneration: this.permissionGeneration } : {}),
      });
    }
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      this.visitsRequests += 1;
      return this.fail('ATTENTION_VISIT_INVALID', 422, 'S25 不应发起访问写');
    }
    if (url.pathname === '/api/v1/auth/logout') return this.json({ loggedOut: true });
    return this.json({});
  };
}

/* ------------------------------ 直接 API 客户端夹具 ------------------------------ */

function createApiHarness(backend: FakeBackend, initial: {
  sid?: string; dataEpoch?: string; loginInstanceId?: string; user?: UserSummary; permissionGeneration?: string | null;
} = {}) {
  const user = initial.user ?? owner;
  const sid = initial.sid ?? SID_A;
  const dataEpoch = initial.dataEpoch ?? EP_A;
  const initialToken = makeToken(sid, dataEpoch, user, 'expired-initial');
  backend.expiredTokens.add(initialToken);
  let token: string | null = initialToken;
  let refreshToken: string | null = 'refresh-token-123456';
  const generation = 1;
  let ownership: CredentialOwnership | null = {
    apiBase: '', serviceGeneration: getApiBaseGeneration(), sessionGeneration: generation,
    token: initialToken, refreshToken, loginInstanceId: initial.loginInstanceId ?? 'login-api-1',
    userId: user.id, role: user.role, sid, dataEpoch, credentialRevision: 1,
  };
  let refreshInstalls = 0;
  let observedPermissionGeneration: string | null = initial.permissionGeneration ?? null;
  const revoked: string[] = [];
  const client = new NBotApiClient({
    getAccessToken: () => token,
    getRefreshToken: () => refreshToken,
    getSessionGeneration: () => generation,
    getCredentialOwnership: () => ownership,
    getPermissionGeneration: () => observedPermissionGeneration,
    onAttentionContextObserved: (data) => {
      if (data && typeof data === 'object' && typeof (data as { permissionGeneration?: unknown }).permissionGeneration === 'string') {
        observedPermissionGeneration = (data as { permissionGeneration: string }).permissionGeneration;
      }
    },
    onCredentialOwnershipInvalid: () => { token = null; ownership = null; },
    onTokensRefreshed: (envelope) => {
      if (!ownership || !envelope.origin || envelope.origin.loginInstanceId !== ownership.loginInstanceId) return 'stale';
      refreshInstalls += 1;
      token = envelope.auth.accessToken;
      refreshToken = envelope.auth.refreshToken;
      ownership = {
        ...ownership, token, refreshToken, credentialRevision: (ownership.credentialRevision ?? 1) + 1,
      };
      return 'installed';
    },
    onAuthRevoked: (reason) => { revoked.push(reason); },
  });
  return {
    client, backend, initialToken,
    get token() { return token; },
    get refreshInstalls() { return refreshInstalls; },
    revoked,
    expire() { backend.expireCurrent(); },
    setPermissionGeneration(value: string | null) { observedPermissionGeneration = value; },
    get permissionGeneration() { return observedPermissionGeneration; },
  };
}

function requestsFor(backend: FakeBackend, path: string, method = 'GET') {
  return backend.requests.filter((item) => item.path === path && item.method === method);
}

function expectProtocolRefresh(body: Record<string, unknown>, sid = SID_A, dataEpoch = EP_A) {
  expect(body.refreshProtocol).toBe(1);
  expect(body.sid).toBe(sid);
  expect(body.dataEpoch).toBe(dataEpoch);
  expect(typeof body.intentId).toBe('string');
  expect(UUID_RE.test(String(body.intentId))).toBe(true);
  expect(body.refreshToken).toBe('refresh-token-123456');
}

function expectNoAutoAttentionWrites(backend: FakeBackend) {
  expect(backend.visitsRequests).toBe(0);
  expect(backend.oldReadWrites).toBe(0);
}

beforeEach(() => {
  resetFakeIdb();
  installFakeIdb();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  installFakeIdb();
  vi.stubGlobal('BroadcastChannel', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

/* ============================== 1. 直接 API 客户端：各入口自然到期续期与补送 ============================== */

it('renews once on expired counts and replays the original request once with new protocol fields', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const result = await h.client.getCodeAttentionCounts(undefined, identity);
  expect(result.counts.pendingCount).toBe(3);
  expect(backend.refreshCalls).toBe(1);
  expect(backend.refreshBodies).toHaveLength(1);
  expectProtocolRefresh(backend.refreshBodies[0]!);
  const counts = requestsFor(backend, '/api/v1/code/attention/counts');
  expect(counts).toHaveLength(2);
  expect(counts[0]!.authorization).toBe(`Bearer ${h.initialToken}`);
  expect(counts[1]!.authorization).toBe(`Bearer ${h.token}`);
  expect(counts[1]!.authorization).not.toBe(counts[0]!.authorization);
  expect(h.refreshInstalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('renews once on expired pagination and preserves the original cursor query and replay once', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const first = await h.client.listCodeAttention({ view: 'pending', cursor: 'page-2' }, undefined, identity);
  expect(first.pending.length).toBeGreaterThan(0);
  expect(backend.refreshCalls).toBe(1);
  expectProtocolRefresh(backend.refreshBodies[0]!);
  const pages = backend.requests.filter((item) => item.path === '/api/v1/code/attention' && item.method === 'GET');
  expect(pages).toHaveLength(2);
  expect(pages[0]!.search).toBe('?view=pending&cursor=page-2');
  expect(pages[1]!.search).toBe('?view=pending&cursor=page-2');
  expect(pages[0]!.authorization).toBe(`Bearer ${h.initialToken}`);
  expect(pages[1]!.authorization).toBe(`Bearer ${h.token}`);
  expectNoAutoAttentionWrites(backend);
});

it('renews once on new single-item manual read endpoint and never uses legacy PATCH action=read', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  const result = await h.client.markCodeAttentionEventRead(id, undefined, identity);
  expect(result.changedIds).toEqual([id]);
  expect(backend.refreshCalls).toBe(1);
  expectProtocolRefresh(backend.refreshBodies[0]!);
  const reads = backend.requests.filter((item) => item.path === `/api/v1/code/attention/events/${id}/read`);
  expect(reads).toHaveLength(2);
  expect(reads.every((item) => item.method === 'PATCH')).toBe(true);
  expect(reads[0]!.authorization).toBe(`Bearer ${h.initialToken}`);
  expect(reads[1]!.authorization).toBe(`Bearer ${h.token}`);
  expect(backend.pending.find((item) => item.id === id)?.readAt).toBe(occurredAt);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expectNoAutoAttentionWrites(backend);
});

it('renews once on ignore and unignore with original dataEpoch preserved in replay body', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A);
  expect(backend.refreshCalls).toBe(1);
  expectProtocolRefresh(backend.refreshBodies[0]!);
  let writes = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(writes).toHaveLength(2);
  expect(writes[0]!.body).toEqual({ action: 'ignore', ids: [id], dataEpoch: EP_A });
  expect(writes[1]!.body).toEqual({ action: 'ignore', ids: [id], dataEpoch: EP_A });
  expect(writes[0]!.authorization).toBe(`Bearer ${h.initialToken}`);
  expect(writes[1]!.authorization).toBe(`Bearer ${h.token}`);
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);

  // 再次自然到期：撤销忽略同样只合并续期一次并携带原代补送一次。
  h.expire();
  const identity2 = h.client.captureRequestIdentity()!;
  await h.client.patchCodeAttentionEvents('unignore', [id], undefined, identity2, EP_A);
  expect(backend.refreshCalls).toBe(2);
  expectProtocolRefresh(backend.refreshBodies[1]!);
  writes = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(writes).toHaveLength(4);
  expect(writes[2]!.body).toEqual({ action: 'unignore', ids: [id], dataEpoch: EP_A });
  expect(writes[3]!.body).toEqual({ action: 'unignore', ids: [id], dataEpoch: EP_A });
  expect(backend.pending.find((item) => item.id === id)?.ignoredAt).toBeNull();
  expectNoAutoAttentionWrites(backend);
});

it('merges concurrent expired counts, pagination, manual read, ignore and unignore into one refresh and one replay each', async () => {
  const backend = new FakeBackend();
  backend.holdRefresh();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  const other = backend.pending[1]!.id;
  const pending = Promise.all([
    h.client.getCodeAttentionCounts(undefined, identity),
    h.client.listCodeAttention({ view: 'pending' }, undefined, identity),
    h.client.markCodeAttentionEventRead(other, undefined, identity),
    h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A),
    h.client.patchCodeAttentionEvents('unignore', [id], undefined, identity, EP_A),
  ]);
  await waitFor(() => expect(backend.refreshCalls).toBe(1));
  expect(backend.refreshBodies).toHaveLength(1);
  expectProtocolRefresh(backend.refreshBodies[0]!);
  backend.releaseRefresh();
  const [counts, list] = await pending;
  expect(counts.counts.pendingCount).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(list.pending)).toBe(true);
  expect(backend.refreshCalls).toBe(1);
  expect(h.refreshInstalls).toBe(1);
  expect(requestsFor(backend, '/api/v1/code/attention/counts')).toHaveLength(2);
  expect(requestsFor(backend, '/api/v1/code/attention', 'GET')).toHaveLength(2);
  expect(backend.requests.filter((item) => item.path === `/api/v1/code/attention/events/${other}/read`)).toHaveLength(2);
  const writes = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(writes).toHaveLength(4);
  expect(writes.filter((item) => item.body?.action === 'ignore')).toHaveLength(2);
  expect(writes.filter((item) => item.body?.action === 'unignore')).toHaveLength(2);
  expect(backend.pending.find((item) => item.id === other)?.readAt).toBe(occurredAt);
  expect(backend.pending.find((item) => item.id === id)?.ignoredAt).toBeNull();
  expectNoAutoAttentionWrites(backend);
});

it('never auto-refreshes or replays 409 ATTENTION_DATA_EPOCH_STALE', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const validToken = makeToken(SID_A, EP_A, owner, 'valid-no-expiry');
  backend.addValidToken(validToken);
  // 使用有效令牌 + 错代正文直接触发 409。
  const client = new NBotApiClient({
    getAccessToken: () => validToken,
    getRefreshToken: () => 'refresh-token-123456',
    getSessionGeneration: () => 1,
    getCredentialOwnership: () => ({
      apiBase: '', serviceGeneration: getApiBaseGeneration(), sessionGeneration: 1,
      token: validToken, refreshToken: 'refresh-token-123456', loginInstanceId: 'login-stale',
      userId: owner.id, role: owner.role, sid: SID_A, dataEpoch: EP_A, credentialRevision: 1,
    }),
    onTokensRefreshed: () => { throw new Error('must not refresh'); },
    onAuthRevoked: () => { throw new Error('must not revoke'); },
  });
  const identity = client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await expect(client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_B))
    .rejects.toMatchObject({ status: 409, code: 'ATTENTION_DATA_EPOCH_STALE' });
  await expect(client.patchCodeAttentionEvents('unignore', [id], undefined, identity, EP_B))
    .rejects.toMatchObject({ status: 409, code: 'ATTENTION_DATA_EPOCH_STALE' });
  expect(backend.refreshCalls).toBe(0);
  expect(backend.refreshBodies).toHaveLength(0);
  const writes = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(writes).toHaveLength(2);
  expect(backend.pending.find((item) => item.id === id)?.ignoredAt).toBeNull();
  expect(h.refreshInstalls).toBe(0);
  expectNoAutoAttentionWrites(backend);
});

it('adoptPermissionGeneration advances only to canonical strictly greater generations', () => {
  expect(adoptPermissionGeneration(null, '1000001')).toBe('1000001');
  expect(adoptPermissionGeneration('1000001', '1000002')).toBe('1000002');
  expect(adoptPermissionGeneration('1000002', '1000001')).toBe('1000002');
  expect(adoptPermissionGeneration('1000002', '1000002')).toBe('1000002');
  expect(adoptPermissionGeneration('1000002', '01000003')).toBe('1000002');
  expect(adoptPermissionGeneration('1000002', ' 1000003 ')).toBe('1000002');
  expect(adoptPermissionGeneration('1000002', 1000003)).toBe('1000002');
  expect(adoptPermissionGeneration(null, 'bad')).toBeNull();
  expect(adoptPermissionGeneration('99999999999999999999', '100000000000000000000'))
    .toBe('100000000000000000000');
});

it('keeps unknown write results conservative without a second write or new intent', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  // 第一次补送（带新令牌）结果未知：模拟响应读取失败/中止。
  const realFetch = backend.fetch;
  let writeCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const isWrite = url.pathname === '/api/v1/code/attention/events' && (init?.method ?? '').toUpperCase() === 'PATCH';
    if (isWrite) writeCalls += 1;
    const response = await realFetch(input, init);
    if (isWrite && writeCalls === 2) throw new DOMException('response lost', 'AbortError');
    return response;
  });
  await expect(h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A))
    .rejects.toMatchObject({ status: 0 });
  expect(backend.refreshCalls).toBe(1);
  expect(writeCalls).toBe(2);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(2);
  expect(backend.ignored).toHaveLength(1);
  expectNoAutoAttentionWrites(backend);
});

it('does not replay a write when refresh itself fails and never regenerates a new write intent', async () => {
  const backend = new FakeBackend();
  backend.refreshNetworkFailure = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await expect(h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A))
    .rejects.toMatchObject({ status: 401, code: ErrorCode.UNAUTHORIZED });
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(1);
  expect(requestsFor(backend, '/api/v1/auth/refresh', 'POST')).toHaveLength(1);
  expect(backend.ignored).toHaveLength(0);
  expect(h.revoked).toHaveLength(1);
  expectNoAutoAttentionWrites(backend);
});

it('treats real AUTH_REVOKED as non-renewable both on the original 401 and on refresh rejection', async () => {
  const backend = new FakeBackend();
  backend.refreshMode = 'revoked';
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await expect(h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A))
    .rejects.toMatchObject({ status: 401, code: ErrorCode.UNAUTHORIZED });
  expect(backend.refreshCalls).toBe(1);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(1);
  expect(h.revoked).toHaveLength(1);
  expect(backend.ignored).toHaveLength(0);

  // 原始 401 直接返回 AUTH_REVOKED：不触发续期、不重放。
  const backend2 = new FakeBackend();
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/v1/code/attention/counts') {
      backend2.requests.push({
        method: 'GET', path: url.pathname, search: url.search,
        authorization: new Headers(init?.headers).get('Authorization'), body: null, at: Date.now(),
        attentionProtocol: new Headers(init?.headers).get('x-nbot-attention-protocol'),
      });
      return new Response(JSON.stringify({ ok: false, error: {
        code: ErrorCode.AUTH_REVOKED, message: 'revoked', userMessage: '账号已被停用或移除，已下线',
      } }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    return backend2.fetch(input, init);
  });
  const h2 = createApiHarness(backend2);
  const identity2 = h2.client.captureRequestIdentity()!;
  await expect(h2.client.getCodeAttentionCounts(undefined, identity2))
    .rejects.toMatchObject({ status: 401, code: ErrorCode.AUTH_REVOKED });
  expect(backend2.refreshCalls).toBe(0);
  expect(h2.revoked).toHaveLength(1);
  expectNoAutoAttentionWrites(backend2);
});

/* ============================== 2. AuthProvider + useCodeAttention + WS ============================== */

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];
  authFrames: Array<Record<string, unknown>> = [];
  constructor(public readonly url: string, private readonly backend: FakeBackend, private readonly meta: {
    sid: string; ep: string | null; permissionGeneration: string | null;
  }) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }
  send(data: string): void {
    this.sent.push(data);
    let parsed: Record<string, unknown> | null = null;
    try { parsed = JSON.parse(data) as Record<string, unknown>; } catch { return; }
    if (parsed.type !== 'auth') return;
    this.authFrames.push(parsed);
    const token = typeof parsed.token === 'string' ? parsed.token : null;
    if (!this.backend.isTokenValid(token)) {
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.readyState = 3;
        this.onclose?.({ code: 4002, reason: 'UNAUTHORIZED' } as CloseEvent);
      });
      return;
    }
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      this.onmessage?.({
        data: JSON.stringify({
          type: 'ws.connected',
          timestamp: new Date().toISOString(),
          payload: {
            userId: owner.id, role: owner.role, sid: this.meta.sid,
            ...(this.meta.ep ? { dataEpoch: this.meta.ep } : {}),
            ...(this.meta.permissionGeneration ? { permissionGeneration: this.meta.permissionGeneration } : {}),
          },
        }),
      } as MessageEvent);
    });
  }
  close(): void { this.readyState = 3; }
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' } as CloseEvent);
  }
  serverFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

type Exposed = {
  auth: ReturnType<typeof useAuth>;
  attention: ReturnType<typeof useCodeAttention>;
  setOpen: (open: boolean) => void;
};
const noop = () => undefined;

function AttentionHarness({ onExpose }: { onExpose: (value: Exposed) => void }) {
  const auth = useAuth();
  const tokenCtx = readAccessTokenContext(auth.accessToken);
  const tokenKey = JSON.stringify([
    auth.apiBase, auth.user?.id ?? '', auth.authGeneration, tokenCtx.sid ?? '', tokenCtx.dataEpoch ?? '',
  ]);
  const [observed, setObserved] = useState<{ key: string; meta: AttentionContextMetadata }>({ key: tokenKey, meta: {} });
  const activeMeta = observed.key === tokenKey ? observed.meta : {};
  const sid = activeMeta.sid ?? tokenCtx.sid ?? undefined;
  const dataEpoch = activeMeta.dataEpoch ?? tokenCtx.dataEpoch ?? undefined;
  const permissionGeneration = activeMeta.permissionGeneration ?? undefined;
  const attentionContext = useMemo<AttentionContextMetadata>(
    () => ({ sid, dataEpoch, permissionGeneration }), [sid, dataEpoch, permissionGeneration]
  );
  const contextKey = attentionGenerationKey({
    apiBase: auth.apiBase, userId: auth.user?.id ?? null, authGeneration: auth.authGeneration,
    serviceGeneration: auth.serviceGeneration, sid: sid ?? null, dataEpoch: dataEpoch ?? null,
    permissionGeneration: permissionGeneration ?? null,
  });
  const ownershipKey = buildAttentionOwnershipKey({
    apiBase: auth.apiBase, serviceGeneration: auth.serviceGeneration, loginInstanceId: auth.loginInstanceId,
    authGeneration: auth.authGeneration, userId: auth.user?.id, role: auth.user?.role,
    sid, dataEpoch,
  });
  const onObserve = useCallback((meta: AttentionContextMetadata) => {
    setObserved((prev) => {
      const base = prev.key === tokenKey ? prev.meta : {};
      return { key: tokenKey, meta: { ...base, ...meta } };
    });
  }, [tokenKey]);
  useEffect(() => auth.subscribeWs((event) => {
    if (event.type !== 'ws.connected') return;
    const meta = readAttentionContextMetadata((event.payload ?? {}) as Record<string, unknown>);
    if (Object.keys(meta).length) onObserve(meta);
  }), [auth, onObserve]);
  const [open, setOpen] = useState(true);
  const attention = useCodeAttention({
    api: auth.api,
    ownerId: auth.user?.role === 'owner' ? auth.user.id : null,
    authGeneration: auth.authGeneration,
    open,
    contextKey,
    ownershipKey,
    attentionContext,
    onObserveAttentionContext: onObserve,
    subscribeWs: auth.subscribeWs,
    subscribeWsState: auth.subscribeWsState,
    onDenied: noop,
    onSessionUnavailable: noop,
  });
  useEffect(() => { onExpose({ auth, attention, setOpen }); }, [onExpose, auth, attention]);
  const renderRow = (item: CodeAttentionEventDto) => (
    <li key={item.id} data-testid={`row-${item.id}`}>
      <span>{item.title}|{item.readAt ? 'read' : 'unread'}|{item.ignoredAt ? 'ignored' : 'visible'}</span>
      <button type="button" onClick={() => void attention.update({ id: item.id, action: 'read' })}>read-{item.id}</button>
      <button type="button" onClick={() => void attention.update({ id: item.id, action: item.ignoredAt ? 'unignore' : 'ignore' })}>
        {item.ignoredAt ? 'unignore' : 'ignore'}-{item.id}
      </button>
    </li>
  );
  return (
    <div>
      <span data-testid="user">{auth.user?.id ?? 'none'}</span>
      <span data-testid="token">{auth.accessToken ?? ''}</span>
      <span data-testid="revoked">{auth.revokedReason ?? ''}</span>
      <span data-testid="counts">{attention.summary ? String(attention.summary.counts.pendingCount) : 'none'}</span>
      <span data-testid="permission-generation">{permissionGeneration ?? ''}</span>
      <span data-testid="loading">{attention.loading ? '1' : '0'}</span>
      <span data-testid="busy">{attention.busy ?? ''}</span>
      <span data-testid="error">{attention.error ?? ''}</span>
      <button type="button" onClick={() => void attention.refresh()}>refresh</button>
      <button type="button" onClick={() => void attention.loadPage('pending')}>load-page</button>
      <ul data-testid="pending-list">{attention.pages?.pending.pending.map(renderRow)}</ul>
      <ul data-testid="ignored-list">{attention.pages?.ignored.ignored.map(renderRow)}</ul>
      <ul data-testid="recent-list">
        {attention.pages?.recent.recent.map((group) => (
          <li key={group.id} data-testid={`group-${group.id}`}>{group.items.map(renderRow)}</li>
        ))}
      </ul>
    </div>
  );
}

async function settleHarness() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('0'));
  await waitFor(() => expect(screen.getByTestId('busy')).toHaveTextContent(''));
}

async function renderAuthHarness(backend: FakeBackend, initial: {
  sid?: string; dataEpoch?: string | null; wsEpoch?: string | null; loginInstanceId?: string;
  token?: string; valid?: boolean;
} = {}) {
  const sid = initial.sid ?? SID_A;
  const ep = initial.dataEpoch === undefined ? EP_A : initial.dataEpoch;
  const wsEpoch = initial.wsEpoch === undefined ? ep : initial.wsEpoch;
  const loginInstanceId = initial.loginInstanceId ?? 'login-harness-1';
  const initialToken = initial.token ?? makeToken(sid, ep, owner, 'harness-initial');
  if (initial.valid === false) backend.expiredTokens.add(initialToken);
  else backend.addValidToken(initialToken);
  seedIdbSession(getApiBaseUrl(), {
    user: owner, accessToken: initialToken, refreshToken: 'refresh-token-123456',
    sid, dataEpoch: ep, loginInstanceId, credentialRevision: 1,
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', class extends FakeWebSocket {
    constructor(url: string) {
      super(url, backend, { sid, ep: wsEpoch, permissionGeneration: backend.permissionGeneration });
    }
  });
  let exposed: Exposed | null = null;
  const view = render(
    <AuthProvider>
      <AttentionHarness onExpose={(value) => { exposed = value; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent(owner.id));
  await waitFor(() => expect(exposed).not.toBeNull());
  return {
    view,
    get exposed() { return exposed!; },
    initialToken,
  };
}

it('hook renews once for counts/pages, pagination, manual read, ignore and unignore with dataEpoch and WS 4002 reconnect', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  expect(FakeWebSocket.instances.at(-1)!.authFrames[0]).toMatchObject({ type: 'auth', attentionProtocol: 1 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  expect(backend.refreshCalls).toBe(0);

  // 计数与首屏：当前令牌自然到期后刷新，只合并续期一次并原样补送计数与列表请求一次。
  backend.expireCurrent();
  const sinceCounts = Date.now();
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(backend.refreshCalls).toBe(1));
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('0'));
  await settleHarness();
  expectProtocolRefresh(backend.refreshBodies[0]!);
  expect(backend.refreshBodies[0]!.refreshToken).toBe('refresh-token-123456');
  const countRequests = backend.requests.filter((item) => item.path === '/api/v1/code/attention/counts'
    && item.at >= sinceCounts);
  const oldToken = `Bearer ${h.initialToken}`;
  const newToken = `Bearer ${h.exposed.auth.accessToken}`;
  expect(countRequests.filter((item) => item.authorization === oldToken)).toHaveLength(1);
  expect(countRequests.filter((item) => item.authorization === newToken).length).toBeGreaterThanOrEqual(1);
  const listRequests = backend.requests.filter((item) => item.path === '/api/v1/code/attention'
    && item.method === 'GET' && item.at >= sinceCounts);
  expect(listRequests.filter((item) => item.authorization === oldToken)).toHaveLength(3);
  expect(listRequests.filter((item) => item.authorization === newToken).length).toBeGreaterThanOrEqual(3);
  expect(countRequests[0]!.authorization).not.toBe(countRequests.find((item) => item.authorization === newToken)!.authorization);

  // 分页：当前令牌自然到期后点击加载更多，只合并续期一次并补送原 cursor 请求一次。
  const firstId = backend.pending[0]!.id;
  const secondId = backend.pending[1]!.id;
  const thirdId = backend.pending[2]!.id;
  backend.expireCurrent();
  const refreshBeforePage = backend.refreshCalls;
  const socketBeforeRefresh = FakeWebSocket.instances.length;
  const sincePage = Date.now();
  fireEvent.click(screen.getByRole('button', { name: 'load-page' }));
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBeforePage + 1));
  await waitFor(() => expect(screen.getByTestId(`row-${thirdId}`)).toBeInTheDocument());
  const pageRequests = backend.requests.filter((item) => item.path === '/api/v1/code/attention'
    && item.method === 'GET' && item.search.includes('cursor=page-2') && item.at >= sincePage);
  expect(pageRequests).toHaveLength(2);
  expect(pageRequests[0]!.search).toBe(pageRequests[1]!.search);
  expect(backend.refreshBodies[refreshBeforePage]!.dataEpoch).toBe(EP_A);
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(socketBeforeRefresh));
  await settleHarness();

  // 新版单条手动标读：只走 /events/:id/read，遇 401 续期并补送一次。
  backend.expireCurrent();
  const refreshBeforeRead = backend.refreshCalls;
  fireEvent.click(screen.getByRole('button', { name: `read-${firstId}` }));
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBeforeRead + 1));
  await waitFor(() => expect(screen.getByTestId(`row-${firstId}`)).toHaveTextContent('read'));
  await settleHarness();
  expect(backend.requests.filter((item) => item.path === `/api/v1/code/attention/events/${firstId}/read`)).toHaveLength(2);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);

  // 忽略：携带已证 dataEpoch，遇 401 续期后原正文补送一次。
  backend.expireCurrent();
  const refreshBeforeIgnore = backend.refreshCalls;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${secondId}` }));
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBeforeIgnore + 1));
  await waitFor(() => expect(screen.getByTestId(`row-${secondId}`)).toHaveTextContent('ignored'));
  await settleHarness();
  const ignoreWrites = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(ignoreWrites).toHaveLength(2);
  expect(ignoreWrites[0]!.body).toEqual({ action: 'ignore', ids: [secondId], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(ignoreWrites[1]!.body).toEqual({ action: 'ignore', ids: [secondId], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(backend.ignored.find((item) => item.id === secondId)?.ignoredAt).toBe(occurredAt);

  // 撤销忽略：同样携带原 dataEpoch 并遇 401 续期补送一次。
  backend.expireCurrent();
  const refreshBeforeUnignore = backend.refreshCalls;
  fireEvent.click(screen.getByRole('button', { name: `unignore-${secondId}` }));
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBeforeUnignore + 1));
  await waitFor(() => expect(screen.getByTestId(`row-${secondId}`)).toHaveTextContent('visible'));
  await settleHarness();
  const unignoreWrites = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')
    .filter((item) => item.body?.action === 'unignore');
  expect(unignoreWrites).toHaveLength(2);
  expect(unignoreWrites[0]!.body).toEqual({ action: 'unignore', ids: [secondId], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(unignoreWrites[1]!.body).toEqual({ action: 'unignore', ids: [secondId], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(backend.pending.find((item) => item.id === secondId)?.ignoredAt).toBeNull();

  // WS 4002 过期：旧连接停止旧令牌重连，同登录合并续期后按新令牌重建并重新确认。
  backend.expireCurrent();
  const refreshBeforeWs = backend.refreshCalls;
  const socketCountBeforeWs = FakeWebSocket.instances.length;
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  act(() => { oldSocket.serverClose(4002); });
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBeforeWs + 1));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBe(socketCountBeforeWs + 1));
  const newSocket = FakeWebSocket.instances.at(-1)!;
  await waitFor(() => expect(newSocket.authFrames).toHaveLength(1));
  expect(newSocket.authFrames[0]).toMatchObject({ type: 'auth', attentionProtocol: 1 });
  expect(newSocket.authFrames[0]!.token).toBe(h.exposed.auth.accessToken);
  expect(newSocket.authFrames[0]!.token).not.toBe(oldSocket.authFrames[0]!.token);
  expect(oldSocket.sent).toHaveLength(1);
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/visits'
    || item.path.startsWith('/api/v1/code/attention/visits'))).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expectNoAutoAttentionWrites(backend);
});

it('merges a concurrent HTTP 401 refresh and a WS 4002 expiry into exactly one refresh', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  const baseRefresh = backend.refreshCalls;
  backend.expireCurrent();
  backend.holdRefresh();
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(backend.refreshCalls).toBe(baseRefresh + 1));
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  const socketsBefore = FakeWebSocket.instances.length;
  act(() => { oldSocket.serverClose(4002); });
  backend.releaseRefresh();
  await waitFor(() => expect(FakeWebSocket.instances.length).toBe(socketsBefore + 1));
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  expect(backend.refreshCalls).toBe(baseRefresh + 1);
  expect(FakeWebSocket.instances.at(-1)!.authFrames.at(-1)!.token).toBe(h.exposed.auth.accessToken);
  expectNoAutoAttentionWrites(backend);
});

/* ============================== 3. 6 类双向竞态 ============================== */

async function startHeldExpiredIgnore(backend: FakeBackend) {
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  backend.holdRefresh();
  const id = backend.pending[0]!.id;
  const baseRefresh = backend.refreshCalls;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(backend.refreshCalls).toBe(baseRefresh + 1));
  return { h, id, baseRefresh };
}

it('race 1: account switch during refresh leaves zero old write/replay and shows only the new account', async () => {
  const backend = new FakeBackend();
  backend.sidUsers.set(SID_B, otherOwner);
  const { h, id } = await startHeldExpiredIgnore(backend);
  const tokenB = makeToken(SID_B, EP_B, otherOwner, 'account-b');
  backend.addValidToken(tokenB);
  await act(async () => {
    const ok = await h.exposed.auth.setSession({
      kind: 'login',
      auth: { user: otherOwner, accessToken: tokenB, refreshToken: 'refresh-b-123456' },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent(otherOwner.id));
  backend.releaseRefresh();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expect(screen.getByTestId('user')).toHaveTextContent(otherOwner.id);
  expect(screen.getByTestId('token')).not.toHaveTextContent(h.initialToken);
  expectNoAutoAttentionWrites(backend);
});

it('race 2: same-account explicit re-login during refresh blocks old replay and old identity display', async () => {
  const backend = new FakeBackend();
  const { h, id } = await startHeldExpiredIgnore(backend);
  const tokenB = makeToken(SID_B, EP_B, owner, 'relogin-b');
  backend.addValidToken(tokenB);
  await act(async () => {
    const ok = await h.exposed.auth.setSession({
      kind: 'login',
      auth: { user: owner, accessToken: tokenB, refreshToken: 'refresh-relogin-123456' },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId('token')).toHaveTextContent(tokenB));
  const oldLogin = h.exposed.auth.loginInstanceId;
  expect(oldLogin).not.toBe('login-harness-1');
  backend.releaseRefresh();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expect(screen.getByTestId('token')).toHaveTextContent(tokenB);
  expectNoAutoAttentionWrites(backend);
});

it('race 3: logout during refresh leaves zero replay/write and no old identity', async () => {
  const backend = new FakeBackend();
  const { h, id } = await startHeldExpiredIgnore(backend);
  act(() => { h.exposed.auth.logout(); });
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
  backend.releaseRefresh();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expect(screen.getByTestId('user')).toHaveTextContent('none');
  expect(screen.getByTestId('token')).toHaveTextContent('');
  expectNoAutoAttentionWrites(backend);
});

it('race 4: restore epoch change rejects refresh and drops old write with zero modification', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  backend.refreshMode = 'new-epoch';
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(backend.refreshCalls).toBe(1));
  await waitFor(() => expect(screen.getByTestId('error')).not.toHaveTextContent(''));
  expect(h.exposed.auth.accessToken).toBe(h.initialToken);
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(0);
  expect(backend.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend);
  h.view.unmount();

  // 服务端恢复换代后刷新返回 AUTH_REVOKED：真实失权/换代立即下线，不重放原写。
  const backend2 = new FakeBackend();
  const h2 = await renderAuthHarness(backend2);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend2.expireCurrent();
  backend2.refreshMode = 'revoked';
  const id2 = backend2.pending[0]!.id;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id2}` }));
  await waitFor(() => expect(backend2.refreshCalls).toBe(1));
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
  expect(h2.exposed.auth.revokedReason).toBeTruthy();
  expect(backend2.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend2.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend2);
});

it('race 5: permissionGeneration change during refresh aborts the old request and prevents replay/write', async () => {
  const backend = new FakeBackend();
  const { h, id, baseRefresh } = await startHeldExpiredIgnore(backend);
  const oldToken = h.exposed.auth.accessToken;
  const writesBefore = backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH').length;
  expect(writesBefore).toBe(1);
  // 更高权限代到达：当前呈现上下文换代，旧范围请求控制器被中止；服务端当前代同步为 1000002。
  backend.permissionGeneration = '1000002';
  const socketsBeforeRelease = FakeWebSocket.instances.length;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '100', affectedIds: [], refetchAll: true, dataEpoch: EP_A, permissionGeneration: '1000002' },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  backend.releaseRefresh();
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(socketsBeforeRelease));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('0'));
  // 原写在途遇权限代推进：保守保留未确认阻挡，旧写不补送也不重写，须按新代显式核对后才可解除。
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite).toMatchObject({ id, action: 'ignore' });
  expect(backend.refreshCalls).toBeGreaterThanOrEqual(baseRefresh);
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expect(h.exposed.auth.accessToken).not.toBe(oldToken);
  expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002');
  expect(screen.getByTestId('counts')).toHaveTextContent('3');
  // 低权限代旧帧必须被丢弃，不进入新上下文、不触发布局写或续期。
  const refreshBeforeStale = backend.refreshCalls;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '101', affectedIds: [], refetchAll: true, dataEpoch: EP_A, permissionGeneration: '1000001' },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002');
  expect(backend.refreshCalls).toBe(refreshBeforeStale);
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expectNoAutoAttentionWrites(backend);
});

it('race 6: dataEpoch change frame during refresh drops old write and never displays old epoch data', async () => {
  const backend = new FakeBackend();
  const { h, id } = await startHeldExpiredIgnore(backend);
  const writesBefore = backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH').length;
  expect(writesBefore).toBe(1);
  // 握手重鉴权携带新数据代：当前上下文换代，旧范围请求控制器被中止。
  backend.dataEpoch = EP_B;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'ws.connected',
      timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: SID_A, dataEpoch: EP_B, permissionGeneration: '1002' },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  backend.releaseRefresh();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  await settleHarness();
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expect(h.exposed.auth.accessToken).not.toBe(h.initialToken);
  // 旧数据代帧到达新上下文必须被丢弃，不进入页面也不触发新请求。
  const requestsBeforeStale = backend.requests.length;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '101', affectedIds: [], refetchAll: true, dataEpoch: EP_A },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(backend.requests.length).toBe(requestsBeforeStale);
  expectNoAutoAttentionWrites(backend);
});

it('hook treats 409 ATTENTION_DATA_EPOCH_STALE as no token refresh and zero business modification', async () => {
  const backend = new FakeBackend();
  await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  const baseRefresh = backend.refreshCalls;
  const originalFetch = backend.fetch;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/v1/code/attention/events' && (init?.method ?? '').toUpperCase() === 'PATCH') {
      const auth = new Headers(init?.headers).get('Authorization');
      backend.requests.push({
        method: 'PATCH', path: url.pathname, search: url.search, authorization: auth,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>, at: Date.now(),
        attentionProtocol: new Headers(init?.headers).get('x-nbot-attention-protocol'),
      });
      return new Response(JSON.stringify({ ok: false, error: {
        code: 'ATTENTION_DATA_EPOCH_STALE', message: 'stale', userMessage: '登录状态已过期，请重新打开页面或重新登录',
      } }), { status: 409, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(input, init);
  });
  const id = backend.pending[0]!.id;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(backend.refreshCalls).toBe(baseRefresh);
  expect(backend.requests.filter((item) => item.path === '/api/v1/code/attention/events'
    && item.method === 'PATCH')).toHaveLength(1);
  expect(backend.pending.find((item) => item.id === id)?.ignoredAt).toBeNull();
  expectNoAutoAttentionWrites(backend);
});

it('hook keeps WS auth expiry bounded when refresh fails and never retries old token forever', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  backend.refreshMode = 'http-500';
  const socketsBefore = FakeWebSocket.instances.length;
  const refreshBefore = backend.refreshCalls;
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  act(() => { oldSocket.serverClose(4002); });
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBefore + 1));
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
  expect(FakeWebSocket.instances.length).toBe(socketsBefore);
  expect(h.exposed.auth.revokedReason).toBeTruthy();
  expect(oldSocket.sent).toHaveLength(1);
  expectNoAutoAttentionWrites(backend);
});

/* ============================== 4. S25 第 24 轮：权限代冻结 / 新版入口 / 未知回执 / 落盘失败 ============================== */

it('API client sends x-nbot-attention-protocol: 1 on initial and replayed list, counts and group GETs', async () => {
  const backend = new FakeBackend();
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend);
  const firstIdentity = h.client.captureRequestIdentity()!;
  backend.expireCurrent();
  await h.client.getCodeAttentionCounts(undefined, firstIdentity);
  backend.expireCurrent();
  const secondIdentity = h.client.captureRequestIdentity()!;
  await h.client.listCodeAttention({ view: 'pending' }, undefined, secondIdentity);
  backend.expireCurrent();
  const thirdIdentity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await h.client.getCodeAttentionGroup(id, { revision: '10' }, undefined, thirdIdentity);
  expect(backend.refreshCalls).toBe(3);
  const attentionGets = backend.requests.filter((item) => item.method === 'GET' &&
    (item.path === '/api/v1/code/attention/counts' || item.path === '/api/v1/code/attention' ||
      item.path.startsWith('/api/v1/code/attention/groups/')));
  expect(attentionGets).toHaveLength(6);
  expect(attentionGets.every((item) => item.attentionProtocol === '1')).toBe(true);
  const lists = attentionGets.filter((item) => item.path === '/api/v1/code/attention');
  expect(lists[0]!.search).toBe(lists[1]!.search);
  const groups = attentionGets.filter((item) => item.path.startsWith('/api/v1/code/attention/groups/'));
  expect(groups[0]!.search).toBe(groups[1]!.search);
  expectNoAutoAttentionWrites(backend);
});

it('API freezes permissionGeneration on replay and rejects locally when observed generation changed without swapping', async () => {
  const backend = new FakeBackend();
  backend.permissionGeneration = '1000001';
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend, { permissionGeneration: '1000001' });
  const identity = h.client.captureRequestIdentity()!;
  const id = backend.pending[0]!.id;
  await expect(h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A, '0100'))
    .rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });
  expect(backend.requests).toHaveLength(0);
  backend.holdRefresh();
  const write = h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A, '1000001');
  await waitFor(() => expect(backend.refreshCalls).toBe(1));
  h.setPermissionGeneration('1000002');
  backend.releaseRefresh();
  await expect(write).rejects.toMatchObject({ status: 409, code: 'ATTENTION_PERMISSION_GENERATION_STALE' });
  expect(backend.refreshCalls).toBe(1);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(1);
  expect(backend.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend);
});

it('API replays ignore and manual read with frozen permissionGeneration and read body without dataEpoch', async () => {
  const backend = new FakeBackend();
  backend.permissionGeneration = '1000001';
  vi.spyOn(globalThis, 'fetch').mockImplementation(backend.fetch);
  const h = createApiHarness(backend, { permissionGeneration: '1000001' });
  const id = backend.pending[0]!.id;
  const identity = h.client.captureRequestIdentity()!;
  await h.client.patchCodeAttentionEvents('ignore', [id], undefined, identity, EP_A, '1000001');
  expect(backend.refreshCalls).toBe(1);
  const writes = requestsFor(backend, '/api/v1/code/attention/events', 'PATCH');
  expect(writes).toHaveLength(2);
  expect(writes[0]!.body).toEqual({ action: 'ignore', ids: [id], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(writes[1]!.body).toEqual({ action: 'ignore', ids: [id], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  h.expire();
  const id2 = backend.pending[1]!.id;
  const identity2 = h.client.captureRequestIdentity()!;
  await h.client.markCodeAttentionEventRead(id2, undefined, identity2, '1000001');
  expect(backend.refreshCalls).toBe(2);
  const reads = backend.requests.filter((item) => item.path === `/api/v1/code/attention/events/${id2}/read`);
  expect(reads).toHaveLength(2);
  expect(reads[0]!.body).toEqual({ permissionGeneration: '1000001' });
  expect(reads[1]!.body).toEqual({ permissionGeneration: '1000001' });
  expect(reads.every((item) => !JSON.stringify(item.body).includes('dataEpoch'))).toBe(true);
  expect(backend.pending.find((item) => item.id === id2)?.readAt).toBe(occurredAt);
  expectNoAutoAttentionWrites(backend);
});

it('hook blocks new-protocol manual read and ignore when permissionGeneration is missing and never falls back to legacy endpoints', async () => {
  const backend = new FakeBackend();
  backend.permissionGeneration = null;
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const firstId = backend.pending[0]!.id;
  const secondId = backend.pending[1]!.id;
  const since = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: `read-${firstId}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('当前权限信息尚未就绪'));
  expect(backend.requests.slice(since).filter((item) => item.method === 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  await settleHarness();
  const sinceIgnore = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${secondId}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('当前权限信息尚未就绪'));
  expect(backend.requests.slice(sinceIgnore).filter((item) => item.method === 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expectNoAutoAttentionWrites(backend);
  await settleHarness();
  // 当前授权响应补齐权限代后可正常走新版单条入口。
  backend.permissionGeneration = '1000001';
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
  await settleHarness();
  fireEvent.click(screen.getByRole('button', { name: `read-${firstId}` }));
  await waitFor(() => expect(screen.getByTestId(`row-${firstId}`)).toHaveTextContent('read'));
  await settleHarness();
  const reads = backend.requests.filter((item) => item.path === `/api/v1/code/attention/events/${firstId}/read`);
  expect(reads).toHaveLength(1);
  expect(reads[0]!.method).toBe('PATCH');
  expect(reads[0]!.body).toEqual({ permissionGeneration: '1000001' });
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expect(h.exposed.auth.user?.id).toBe(owner.id);
  expectNoAutoAttentionWrites(backend);
});

it('hook treats 409 ATTENTION_PERMISSION_GENERATION_STALE as no refresh/replay, re-reads current generation, then succeeds same-gen', async () => {
  const backend = new FakeBackend();
  await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  const firstId = backend.pending[0]!.id;
  const refreshBefore = backend.refreshCalls;
  backend.permissionGeneration = '1000002';
  fireEvent.click(screen.getByRole('button', { name: `ignore-${firstId}` }));
  await waitFor(() => expect(backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events')).toHaveLength(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
  await settleHarness();
  expect(backend.refreshCalls).toBe(refreshBefore);
  const firstWrites = backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events');
  expect(firstWrites).toHaveLength(1);
  expect(firstWrites[0]!.body).toEqual({ action: 'ignore', ids: [firstId], dataEpoch: EP_A, permissionGeneration: '1000001' });
  expect(backend.ignored.find((item) => item.id === firstId)).toBeUndefined();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
  await settleHarness();
  fireEvent.click(screen.getByRole('button', { name: `ignore-${firstId}` }));
  await waitFor(() => expect(screen.getByTestId(`row-${firstId}`)).toHaveTextContent('ignored'));
  await settleHarness();
  const writes = backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events');
  expect(writes).toHaveLength(2);
  expect(writes[1]!.body).toEqual({ action: 'ignore', ids: [firstId], dataEpoch: EP_A, permissionGeneration: '1000002' });
  expect(backend.ignored.find((item) => item.id === firstId)?.ignoredAt).toBe(occurredAt);
  expectNoAutoAttentionWrites(backend);
});

it('new-protocol hook disables legacy automatic markSessionRead with zero PATCH or visit writes', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  let visit: ReturnType<typeof h.exposed.attention.beginVisit> = null;
  act(() => { visit = h.exposed.attention.beginVisit('99999999-9999-4999-8999-999999999999'); });
  expect(visit).not.toBeNull();
  await act(async () => { await h.exposed.attention.markSessionRead(visit!); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expect(backend.visitsRequests).toBe(0);
  expectNoAutoAttentionWrites(backend);
});

it('unknown write result after server commit confirms via read-only check, updates page and sends zero second write', async () => {
  const backend = new FakeBackend();
  await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  const since = backend.requests.length;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      await originalFetch(input, init);
      throw new TypeError('receipt lost after commit');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(patchCalls).toBe(1);
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  expect(backend.requests.slice(since).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention')).toBe(true);
  expect(screen.getByTestId('busy').textContent).toBe('');
  expectNoAutoAttentionWrites(backend);
});

it('unknown write result before server commit stays unconfirmed, keeps busy, zero auto rewrite, explicit refresh keeps blocked', async () => {
  const backend = new FakeBackend();
  await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(backend.ignored).toHaveLength(0);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
  expect(patchCalls).toBe(1);
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(backend.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
  expect(patchCalls).toBe(1);
  // 未生效：显式核对后仍保留未确认提示与原 busy 阻挡，绝不静默解除或自动再写。
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(backend.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend);
});

it('unknown write result stays unconfirmed when read-only verification fails and keeps busy', async () => {
  const backend = new FakeBackend();
  await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    if (method === 'GET' && url.pathname === '/api/v1/code/attention') {
      throw new TypeError('verification read also offline');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(patchCalls).toBe(1);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(patchCalls).toBe(1);
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(backend.ignored).toHaveLength(0);
  expectNoAutoAttentionWrites(backend);
});

it.each([
  {
    name: 'dataEpoch 缺失（sid 存在但令牌无 ep）',
    setup: (backend: FakeBackend) => { backend.dataEpoch = null; },
    render: { dataEpoch: null as string | null },
  },
  {
    name: 'permissionGeneration 缺失',
    setup: (backend: FakeBackend) => { backend.permissionGeneration = null; },
    render: {},
  },
  {
    name: 'dataEpoch 与 permissionGeneration 均缺失',
    setup: (backend: FakeBackend) => { backend.dataEpoch = null; backend.permissionGeneration = null; },
    render: { dataEpoch: null as string | null },
  },
  {
    name: 'permissionGeneration 非规范',
    setup: (backend: FakeBackend) => { backend.permissionGeneration = '01000001'; },
    render: {},
  },
])('new-protocol hook blocks manual read/ignore and auto read with zero write when $name', async (variant) => {
  const backend = new FakeBackend();
  variant.setup(backend);
  const h = await renderAuthHarness(backend, variant.render);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const sessionId = backend.pending[0]!.sessionId;
  const missing = '当前权限信息尚未就绪，请先刷新后再操作。';
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);

  const sinceRead = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: `read-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent(missing));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(screen.getByTestId('error')).toHaveTextContent(missing);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(requestsFor(backend, `/api/v1/code/attention/events/${id}/read`, 'PATCH')).toHaveLength(0);
  expect(backend.requests.slice(sinceRead).some((item) => item.method === 'GET' &&
    (item.path === '/api/v1/code/attention/counts' || item.path === '/api/v1/code/attention'))).toBe(true);

  const sinceIgnore = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(screen.getByTestId('error')).toHaveTextContent(missing);
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.requests.slice(sinceIgnore).some((item) => item.method === 'GET' &&
    (item.path === '/api/v1/code/attention/counts' || item.path === '/api/v1/code/attention'))).toBe(true);

  let visit: ReturnType<typeof h.exposed.attention.beginVisit> = null;
  act(() => { visit = h.exposed.attention.beginVisit(sessionId); });
  expect(visit).not.toBeNull();
  await act(async () => { await h.exposed.attention.markSessionRead(visit!); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(requestsFor(backend, '/api/v1/code/attention/events', 'PATCH')).toHaveLength(0);
  expect(backend.oldReadWrites).toBe(0);
  expect(backend.visitsRequests).toBe(0);
  expect(backend.ignored).toHaveLength(0);
  expect(backend.pending.find((item) => item.id === id)?.readAt).toBeNull();
});

it('unknown write stays blocked across visibility, WS reconnect and counts-only background refresh; explicit refresh never auto rewrites', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(h.exposed.attention.unknownWrite).toMatchObject({ id, action: 'ignore' });
  expect(patchCalls).toBe(1);

  const assertStillBlocked = () => {
    expect(patchCalls).toBe(1);
    expect(screen.getByTestId('busy').textContent).toBe(id);
    expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
    expect(h.exposed.attention.unknownWrite).toMatchObject({ id, action: 'ignore' });
    expect(backend.ignored).toHaveLength(0);
  };

  // 1. 窗口重新可见触发后台刷新。
  const afterVisibility = backend.requests.length;
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  expect(backend.requests.slice(afterVisibility).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention/counts')).toBe(true);
  assertStillBlocked();

  // 2. WS 握手重连触发后台刷新。
  const afterWs = backend.requests.length;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: SID_A, dataEpoch: EP_A, permissionGeneration: '1000001' },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  expect(backend.requests.slice(afterWs).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention/counts')).toBe(true);
  assertStillBlocked();

  // 3. 收件箱关闭后只取计数的后台刷新，同样不得解锁。
  const afterClose = backend.requests.length;
  act(() => { h.exposed.setOpen(false); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  const closedRequests = backend.requests.slice(afterClose);
  expect(closedRequests.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention/counts')).toBe(true);
  expect(closedRequests.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention')).toBe(false);
  assertStillBlocked();

  // 4. 用户显式刷新才做只读核对；原写未生效时保持未确认与阻挡，零自动重写。
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  const afterRefresh = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
  expect(backend.requests.slice(afterRefresh).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention')).toBe(true);
  expect(patchCalls).toBe(1);
  assertStillBlocked();
  expectNoAutoAttentionWrites(backend);
});

it('lost receipt for a recent manual read confirms by read-only scan including group detail cursor pages', async () => {
  const backend = new FakeBackend();
  const sessionId = '99999999-9999-4999-8999-999999999999';
  const groupId = '95555555-5555-4555-8555-955555555555';
  const targetId = '10000000-0000-4000-8000-000000000035';
  const sibling = eventFor('10000000-0000-4000-8000-000000000001', { sessionId, kind: 'failed' });
  const group: CodeAttentionGroupDto = {
    id: groupId, sessionId, kind: 'failed', firstAt: occurredAt, lastAt: occurredAt,
    sourceCount: 35, unreadCount: 1, items: [sibling], cursor: 'group-page-2',
  };
  backend.recentGroups = [group];
  backend.groupPages.set(`${groupId}:group-page-2`, {
    ...group, sourceCount: 35, unreadCount: 0, cursor: null,
    items: [eventFor(targetId, { sessionId, kind: 'failed', readAt: occurredAt })],
  });
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(screen.getByTestId(`group-${groupId}`)).toBeInTheDocument());
  await settleHarness();
  const originalFetch = backend.fetch;
  let readCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === `/api/v1/code/attention/events/${targetId}/read`) {
      readCalls += 1;
      await originalFetch(input, init);
      throw new TypeError('receipt lost after read commit');
    }
    return originalFetch(input, init);
  });
  await act(async () => { await h.exposed.attention.update({ id: targetId, action: 'read' }); });
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(readCalls).toBe(1);
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('busy').textContent).toBe('');
  const groupDetails = backend.requests.filter((item) => item.method === 'GET' &&
    item.path === `/api/v1/code/attention/groups/${groupId}`);
  expect(groupDetails).toHaveLength(1);
  expect(groupDetails[0]!.search).toContain('cursor=group-page-2');
  expect(groupDetails[0]!.search).toContain('revision=11');
  expect(backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === `/api/v1/code/attention/events/${targetId}/read`)).toHaveLength(1);
  expect(backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events')).toHaveLength(0);
  expect(h.exposed.attention.summary?.revision).toBe('11');
  expectNoAutoAttentionWrites(backend);
});

it('lost receipt for recent unignore stays unconfirmed after failed check and explicit refresh confirms from recent view with zero rewrite', async () => {
  const backend = new FakeBackend();
  const sessionId = '99999999-9999-4999-8999-999999999999';
  const groupId = '96666666-6666-4666-8666-966666666666';
  const recentId = '10000000-0000-4000-8000-000000000055';
  const group: CodeAttentionGroupDto = {
    id: groupId, sessionId, kind: 'aborted', firstAt: occurredAt, lastAt: occurredAt,
    sourceCount: 1, unreadCount: 1, cursor: null,
    items: [eventFor(recentId, { sessionId, kind: 'aborted', ignoredAt: occurredAt })],
  };
  backend.recentGroups = [group];
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(screen.getByTestId(`group-${groupId}`)).toBeInTheDocument());
  await settleHarness();
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  let failVerification = true;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      await originalFetch(input, init);
      throw new TypeError('receipt lost after unignore commit');
    }
    if (method === 'GET' && url.pathname === '/api/v1/code/attention' && failVerification) {
      throw new TypeError('verification offline');
    }
    return originalFetch(input, init);
  });
  await act(async () => { await h.exposed.attention.update({ id: recentId, action: 'unignore' }); });
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'), { timeout: 5000 });
  expect(patchCalls).toBe(1);
  expect(screen.getByTestId('busy').textContent).toBe(recentId);
  expect(h.exposed.attention.unknownWrite).toMatchObject({
    id: recentId, action: 'unignore', expectedState: { ignoredAt: false },
    dataEpoch: EP_A, permissionGeneration: '1000001',
  });
  expect(backend.recentGroups[0]!.items[0]!.ignoredAt).toBeNull();
  expect(backend.revision).toBe(11n);

  // 恢复只读核对后，用户显式刷新从 recent 视图（含原目标）确认生效，零二次写。
  failVerification = false;
  const beforeRefresh = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(patchCalls).toBe(1);
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('busy').textContent).toBe('');
  const verifyRequests = backend.requests.slice(beforeRefresh);
  expect(verifyRequests.some((item) => item.method === 'GET' && item.path === '/api/v1/code/attention' &&
    item.search.includes('view=recent'))).toBe(true);
  expect(verifyRequests.some((item) => item.method === 'PATCH')).toBe(false);
  expect(h.exposed.attention.summary?.revision).toBe('11');
  expect(screen.getByTestId(`row-${recentId}`)).toHaveTextContent('unread|visible');
  expectNoAutoAttentionWrites(backend);
});

it('HTTP 200 write response with truncated body is treated as unknown and confirmed via read-only check without retry', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      await originalFetch(input, init);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => { throw new TypeError('response body stream truncated'); },
      } as unknown as Response;
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(patchCalls).toBe(1);
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events')).toHaveLength(1);
  expect(backend.requests.some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention')).toBe(true);
  expectNoAutoAttentionWrites(backend);
});

it('M2-ENG-44 late old-generation HTTP response cannot regress permission water; current-gen write replays once after held refresh', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  // 实时帧确认当前权限代为 1000002，服务端当前代同步为 1000002。
  backend.permissionGeneration = '1000002';
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '10', affectedIds: [], refetchAll: false, dataEpoch: EP_A, permissionGeneration: '1000002' },
    });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 140)); });
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();

  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let releaseOldCounts: (() => void) | null = null;
  const oldCountsGate = new Promise<void>((resolve) => { releaseOldCounts = resolve; });
  let oldCountsHeld = false;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/code/attention/counts' && !oldCountsHeld) {
      oldCountsHeld = true;
      const saved = backend.permissionGeneration;
      backend.permissionGeneration = '1000001';
      const oldResponse = await originalFetch(input, init);
      backend.permissionGeneration = saved;
      await oldCountsGate;
      return oldResponse;
    }
    return originalFetch(input, init);
  });
  // 发起一次页面刷新并在途挂起旧代 1000001 的计数回包。
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(oldCountsHeld).toBe(true));

  // 当前代 1000002 的写遇令牌自然过期，续期被挂起。
  backend.holdRefresh();
  backend.expireCurrent();
  const refreshBefore = backend.refreshCalls;
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBefore + 1));
  const firstWrite = backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events');
  expect(firstWrite).toHaveLength(1);
  expect(firstWrite[0]!.body).toEqual({
    action: 'ignore', ids: [id], dataEpoch: EP_A, permissionGeneration: '1000002',
  });

  // 旧代 HTTP 响应迟到；水位不得回退。
  releaseOldCounts!();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  // 释放续期：冻结的当前代仍匹配，原写只补送一次并成功。
  backend.releaseRefresh();
  await waitFor(() => expect(screen.getByTestId(`row-${id}`)).toHaveTextContent('ignored'), { timeout: 5000 });
  await settleHarness();
  const writes = backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/events');
  expect(writes).toHaveLength(2);
  expect(writes[0]!.authorization).toBe(`Bearer ${h.initialToken}`);
  expect(writes[1]!.authorization).toBe(`Bearer ${h.exposed.auth.accessToken}`);
  expect(writes[1]!.body).toEqual({
    action: 'ignore', ids: [id], dataEpoch: EP_A, permissionGeneration: '1000002',
  });
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  expect(screen.getByTestId('busy').textContent).toBe('');
  expectNoAutoAttentionWrites(backend);
});

it('WS 4002 after HTTP refresh 200 with persistent IDB abort safely logs out with Chinese storage reason', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  __idbRefreshTxFailure = 'abort_always';
  const socketsBefore = FakeWebSocket.instances.length;
  const refreshBefore = backend.refreshCalls;
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  act(() => { oldSocket.serverClose(4002); });
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBefore + 1), { timeout: 5000 });
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'), { timeout: 5000 });
  expect(h.exposed.auth.revokedReason).toContain('本地会话存储失败');
  expect(h.exposed.auth.revokedReason).toContain('重新登录');
  expect(FakeWebSocket.instances.length).toBe(socketsBefore);
  expect(oldSocket.sent).toHaveLength(1);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(FakeWebSocket.instances.length).toBe(socketsBefore);
  expectNoAutoAttentionWrites(backend);
});

it('WS 4002 after HTTP refresh 200 recovers online after one aborted IDB commit via bounded retry', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  __idbRefreshTxFailure = 'abort_once';
  const socketsBefore = FakeWebSocket.instances.length;
  const refreshBefore = backend.refreshCalls;
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  act(() => { oldSocket.serverClose(4002); });
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBefore + 1));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBe(socketsBefore + 1), { timeout: 5000 });
  const newSocket = FakeWebSocket.instances.at(-1)!;
  await waitFor(() => expect(newSocket.authFrames).toHaveLength(1), { timeout: 5000 });
  expect(newSocket.authFrames[0]!.token).toBe(h.exposed.auth.accessToken);
  expect(newSocket.authFrames[0]!.token).not.toBe(oldSocket.authFrames[0]!.token);
  expect(newSocket.authFrames[0]).toMatchObject({ type: 'auth', attentionProtocol: 1 });
  expect(screen.getByTestId('user')).toHaveTextContent(owner.id);
  expect(h.exposed.auth.revokedReason).toBeNull();
  expect(backend.refreshCalls).toBe(refreshBefore + 1);
  expect(oldSocket.sent).toHaveLength(1);
  expectNoAutoAttentionWrites(backend);
});

it('WS 4002 after HTTP refresh 200 recovers online after one timed-out IDB commit via bounded retry', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 90)); });
  backend.expireCurrent();
  __idbRefreshTxFailure = 'hang_once';
  const socketsBefore = FakeWebSocket.instances.length;
  const refreshBefore = backend.refreshCalls;
  const oldSocket = FakeWebSocket.instances.at(-1)!;
  act(() => { oldSocket.serverClose(4002); });
  await waitFor(() => expect(backend.refreshCalls).toBe(refreshBefore + 1));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBe(socketsBefore + 1), { timeout: 8000 });
  const newSocket = FakeWebSocket.instances.at(-1)!;
  await waitFor(() => expect(newSocket.authFrames).toHaveLength(1), { timeout: 8000 });
  expect(newSocket.authFrames[0]!.token).toBe(h.exposed.auth.accessToken);
  expect(newSocket.authFrames[0]!.token).not.toBe(oldSocket.authFrames[0]!.token);
  expect(screen.getByTestId('user')).toHaveTextContent(owner.id);
  expect(h.exposed.auth.revokedReason).toBeNull();
  expect(backend.refreshCalls).toBe(refreshBefore + 1);
  expectNoAutoAttentionWrites(backend);
}, 15000);

/* ============================== 5. S25 第 26 轮：权限代迁移 / 单飞显式核对 / 异步回写保护 ============================== */

function advancePermissionGeneration(backend: FakeBackend, next: string) {
  backend.permissionGeneration = next;
  act(() => {
    FakeWebSocket.instances.at(-1)!.serverFrame({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: {
        revision: String(backend.revision), affectedIds: [], refetchAll: false,
        dataEpoch: EP_A, permissionGeneration: next,
      },
    });
  });
}

function markBackendIgnored(backend: FakeBackend, id: string) {
  const index = backend.pending.findIndex((item) => item.id === id);
  if (index >= 0) {
    const [item] = backend.pending.splice(index, 1);
    backend.ignored.push({ ...item!, ignoredAt: occurredAt });
    backend.revision += 1n;
  }
}

it('r26 red/green BIZ-36: unknownBeforeSend stays blocked after permissionGeneration advance and explicit new-gen check keeps it unconfirmed', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(screen.getByTestId('busy').textContent).toBe(id);

  advancePermissionGeneration(backend, '1000002');
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  const operationId = (h.exposed.attention.unknownWrite as unknown as { operationId?: string })?.operationId;
  expect(operationId).toBeTruthy();
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect((h.exposed.attention.unknownWrite as unknown as { operationId?: string })?.operationId).toBe(operationId);
  expect(patchCalls).toBe(1);
  expect(backend.ignored).toHaveLength(0);

  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 red/green BIZ-36: in-flight write stays blocked across permissionGeneration advance and explicit new-gen check confirms once', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      const response = await originalFetch(input, init);
      await writeGate;
      return response;
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(patchCalls).toBe(1));
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  expect(screen.getByTestId('busy').textContent).toBe(id);

  advancePermissionGeneration(backend, '1000002');
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite).toMatchObject({ id, action: 'ignore' });

  releaseWrite();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(patchCalls).toBe(1);

  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 red/green BIZ-36: auto verification pending across permissionGeneration advance stays blocked and old result cannot close new scope', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  let verificationReads = 0;
  let releaseVerification!: () => void;
  const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
  let verificationStarted!: () => void;
  const verificationStartedPromise = new Promise<void>((resolve) => { verificationStarted = resolve; });
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      await originalFetch(input, init);
      throw new TypeError('receipt lost after commit');
    }
    if (method === 'GET' && url.pathname === '/api/v1/code/attention') {
      verificationReads += 1;
      if (verificationReads === 1) {
        verificationStarted();
        const response = await originalFetch(input, init);
        await verificationGate;
        return response;
      }
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await verificationStartedPromise;
  expect(patchCalls).toBe(1);
  expect(backend.ignored.find((item) => item.id === id)?.ignoredAt).toBe(occurredAt);
  expect(screen.getByTestId('busy').textContent).toBe(id);

  advancePermissionGeneration(backend, '1000002');
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 130)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite).toMatchObject({ id, action: 'ignore' });

  releaseVerification();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(patchCalls).toBe(1);

  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 red/green ENG-43: overlapping explicit verification single-flights and late earlier result/refreshView cannot revive busy', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(patchCalls).toBe(1);
  // 模拟原写后来已生效：第二次显式核对会看到真实 ignored 状态。
  markBackendIgnored(backend, id);

  let verificationListCalls = 0;
  let countsCalls = 0;
  let releaseFirstRefreshView!: () => void;
  const firstRefreshViewGate = new Promise<void>((resolve) => { releaseFirstRefreshView = resolve; });
  const staleEmptyList = (_url: URL) => new Response(JSON.stringify({
    ok: true,
    data: {
      revision: String(backend.revision), quiet: false, counts: backend.counts(),
      pending: [], recent: [], ignored: [], nextCursor: null,
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/code/attention') {
      verificationListCalls += 1;
      // 第一轮核对取到旧视图（未含已提交事实），后面的第二轮核对读取真实权威数据。
      if (verificationListCalls <= 3) return staleEmptyList(url);
      return originalFetch(input, init);
    }
    if (method === 'GET' && url.pathname === '/api/v1/code/attention/counts') {
      countsCalls += 1;
      if (countsCalls === 1) await firstRefreshViewGate;
      return originalFetch(input, init);
    }
    return originalFetch(input, init);
  });

  // 第一轮显式核对：授权 GET 返回未确认，进入 refreshView 并被挂起。
  const firstRefresh = h.exposed.attention.refresh();
  await waitFor(() => expect(verificationListCalls).toBeGreaterThanOrEqual(3));
  await waitFor(() => expect(countsCalls).toBe(1));
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');

  // 第二轮显式核对在第一次 refreshView 尚未返回时确认生效并解除阻挡。
  const secondRefresh = h.exposed.attention.refresh();
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
  await secondRefresh;
  expect(h.exposed.attention.unknownWrite).toBeNull();

  // 释放迟到的第一次 refreshView：不得二次发布旧 retained 状态或复活 busy。
  releaseFirstRefreshView();
  await firstRefresh;
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步');
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 ownership key requires all eight stable fields and rejects malformed keys', () => {
  const complete = {
    apiBase: '', serviceGeneration: 0, loginInstanceId: 'login-1', authGeneration: 1,
    userId: owner.id, role: 'owner', sid: SID_A, dataEpoch: EP_A,
  };
  const key = buildAttentionOwnershipKey(complete);
  expect(key).toBeTruthy();
  expect(JSON.parse(key!)).toEqual(['', 0, 'login-1', 1, owner.id, 'owner', SID_A, EP_A]);
  expect(parseAttentionOwnershipKey(key)).toEqual(complete);
  expect(buildAttentionOwnershipKey({ ...complete, apiBase: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, serviceGeneration: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, loginInstanceId: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, authGeneration: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, userId: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, role: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, sid: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, dataEpoch: undefined })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, role: 'admin' })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, sid: '   ' })).toBeNull();
  expect(buildAttentionOwnershipKey({ ...complete, serviceGeneration: -1 })).toBeNull();
  expect(parseAttentionOwnershipKey('')).toBeNull();
  expect(parseAttentionOwnershipKey('not-json')).toBeNull();
  expect(parseAttentionOwnershipKey(JSON.stringify(['', 0, 'login-1', 1, owner.id, 'owner', SID_A]))).toBeNull();
  expect(parseAttentionOwnershipKey(JSON.stringify(['', 0, 'login-1', 1, owner.id, 'owner', SID_A, EP_A, '1000001']))).toBeNull();
});

it('r26 BIZ-36: explicit new-generation check keeps blocked when target is absent/archived (not effective evidence)', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  advancePermissionGeneration(backend, '1000002');
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  const opId = h.exposed.attention.unknownWrite?.operationId;
  expect(opId).toBeTruthy();
  // 目标因归档/不可见从列表缺席：缺席不是生效证据，必须继续阻挡并提示无法确认。
  backend.pending = backend.pending.filter((item) => item.id !== id);
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  const before = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(backend.requests.slice(before).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention')).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite?.operationId).toBe(opId);
  expect(h.exposed.attention.denied).toBe(false);
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 BIZ-36: overall 403 during explicit verification goes through handleFailure and clears unconfirmed state', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  advancePermissionGeneration(backend, '1000002');
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/code/attention') {
      return new Response(JSON.stringify({ ok: false, error: {
        code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权查看收件箱',
      } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(h.exposed.attention.denied).toBe(true));
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 BIZ-36: higher permissionGeneration in verification GET migrates first and discards old-generation result', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  const opId = h.exposed.attention.unknownWrite?.operationId;
  markBackendIgnored(backend, id);
  // 服务端权限代已推进但 WS 帧尚未到页：显式核对 GET 带回更高代，必须先迁移并丢弃该次旧代结果。
  backend.permissionGeneration = '1000002';
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
  expect(screen.getByTestId('busy').textContent).toBe(id);
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite?.operationId).toBe(opId);
  expect(patchCalls).toBe(1);

  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

it('r26 ENG-43: overlapping explicit verifications share one single-flight authoritative GET group', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  let patchCalls = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      patchCalls += 1;
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  markBackendIgnored(backend, id);

  let listCalls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/code/attention') {
      listCalls += 1;
      if (listCalls === 1) {
        const response = await originalFetch(input, init);
        await gate;
        return response;
      }
    }
    return originalFetch(input, init);
  });
  const firstRefresh = h.exposed.attention.refresh();
  await waitFor(() => expect(listCalls).toBe(1));
  const secondRefresh = h.exposed.attention.refresh();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  // 重叠调用共用同一 Promise：第一次权威 GET 仍被挂起时，不得再发第二组核对 GET。
  expect(listCalls).toBe(1);
  releaseFirst();
  await Promise.all([firstRefresh, secondRefresh]);
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(patchCalls).toBe(1);
  expectNoAutoAttentionWrites(backend);
});

async function createUnknownQuiet(backend: FakeBackend, h: Awaited<ReturnType<typeof renderAuthHarness>>) {
  const originalFetch = backend.fetch;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/preferences') {
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  await act(async () => { await h.exposed.attention.update({ quiet: true }); });
  await waitFor(() => expect(h.exposed.attention.unknownWrite).toMatchObject({
    id: 'quiet', action: 'quiet', expectedState: { quiet: true },
  }));
  expect(screen.getByTestId('busy').textContent).toBe('quiet');
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  return originalFetch;
}

it('r26 quiet: authoritative counts.quiet matching confirms and clears busy', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await createUnknownQuiet(backend, h);
  backend.quiet = true;
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expectNoAutoAttentionWrites(backend);
});

it('r26 quiet: authoritative counts.quiet mismatch keeps unconfirmed busy without rewrite', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await createUnknownQuiet(backend, h);
  const opId = h.exposed.attention.unknownWrite?.operationId;
  backend.quiet = false;
  const before = backend.requests.length;
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(backend.requests.slice(before).some((item) => item.method === 'GET' &&
    item.path === '/api/v1/code/attention/counts')).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
  expect(screen.getByTestId('busy').textContent).toBe('quiet');
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite?.operationId).toBe(opId);
  // 初次写已在发送前被拦截；恢复真实 fetch 后若发生自动重写会落入 backend.requests，因此应为 0。
  expect(backend.requests.filter((item) => item.method === 'PATCH' &&
    item.path === '/api/v1/code/attention/preferences')).toHaveLength(0);
  expect(backend.quiet).toBe(false);
  expectNoAutoAttentionWrites(backend);
});

it('r26 quiet: authoritative counts read failure keeps unconfirmed busy', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const originalFetch = await createUnknownQuiet(backend, h);
  const opId = h.exposed.attention.unknownWrite?.operationId;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? 'GET').toUpperCase() === 'GET' && url.pathname === '/api/v1/code/attention/counts') {
      throw new TypeError('counts offline');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(screen.getByTestId('busy').textContent).toBe('quiet');
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite?.operationId).toBe(opId);
  expectNoAutoAttentionWrites(backend);
});

it('r26 quiet: higher permissionGeneration in counts response migrates first and cannot confirm under old generation', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
  await settleHarness();
  const originalFetch = await createUnknownQuiet(backend, h);
  const opId = h.exposed.attention.unknownWrite?.operationId;
  backend.quiet = true;
  backend.permissionGeneration = '1000002';
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('permission-generation')).toHaveTextContent('1000002'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
  expect(screen.getByTestId('busy').textContent).toBe('quiet');
  expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对');
  expect(h.exposed.attention.unknownWrite?.operationId).toBe(opId);
  fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果已确认，页面已同步'), { timeout: 5000 });
  await settleHarness();
  expect(screen.getByTestId('busy').textContent).toBe('');
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expectNoAutoAttentionWrites(backend);
});

async function startUnknownIgnoreForOwnershipChange(backend: FakeBackend, _h: Awaited<ReturnType<typeof renderAuthHarness>>) {
  const id = backend.pending[0]!.id;
  const originalFetch = backend.fetch;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if ((init?.method ?? '').toUpperCase() === 'PATCH' && url.pathname === '/api/v1/code/attention/events') {
      throw new TypeError('network down before send');
    }
    return originalFetch(input, init);
  });
  fireEvent.click(screen.getByRole('button', { name: `ignore-${id}` }));
  await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('操作结果未确认，请先刷新核对'));
  expect(screen.getByTestId('busy').textContent).toBe(id);
  vi.mocked(globalThis.fetch).mockImplementation(originalFetch);
  return id;
}

it('r26 ownership: account switch clears unconfirmed state with zero old write or leak', async () => {
  const backend = new FakeBackend();
  backend.sidUsers.set(SID_B, otherOwner);
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  const id = await startUnknownIgnoreForOwnershipChange(backend, h);
  const tokenB = makeToken(SID_B, EP_B, otherOwner, 'r26-account-b');
  backend.addValidToken(tokenB);
  await act(async () => {
    const ok = await h.exposed.auth.setSession({
      kind: 'login', auth: { user: otherOwner, accessToken: tokenB, refreshToken: 'refresh-b-123456' },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent(otherOwner.id));
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  expect(backend.ignored.find((item) => item.id === id)).toBeUndefined();
  expectNoAutoAttentionWrites(backend);
});

it('r26 ownership: logout clears unconfirmed state immediately', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await startUnknownIgnoreForOwnershipChange(backend, h);
  act(() => { h.exposed.auth.logout(); });
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  expectNoAutoAttentionWrites(backend);
});

it('r26 ownership: same-account new login clears unconfirmed state and does not inherit old operation', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await startUnknownIgnoreForOwnershipChange(backend, h);
  const tokenB = makeToken(SID_B, EP_B, owner, 'r26-relogin-b');
  backend.addValidToken(tokenB);
  await act(async () => {
    const ok = await h.exposed.auth.setSession({
      kind: 'login', auth: { user: owner, accessToken: tokenB, refreshToken: 'refresh-relogin-123456' },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId('token')).toHaveTextContent(tokenB));
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  expectNoAutoAttentionWrites(backend);
});

it('r26 ownership: server switch clears unconfirmed state and old scope', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await startUnknownIgnoreForOwnershipChange(backend, h);
  try {
    act(() => { setApiBaseUrl('http://127.0.0.1:5999'); });
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
    expect(h.exposed.attention.unknownWrite).toBeNull();
    expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  } finally {
    h.view.unmount();
    setApiBaseUrl('');
  }
});

it('r26 ownership: role change clears unconfirmed state and never inherits', async () => {
  const backend = new FakeBackend();
  const h = await renderAuthHarness(backend);
  await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
  await settleHarness();
  await startUnknownIgnoreForOwnershipChange(backend, h);
  const familyOwner = { ...owner, role: 'family' as const };
  const tokenB = makeToken(SID_B, EP_A, familyOwner, 'r26-role-family');
  backend.addValidToken(tokenB);
  await act(async () => {
    const ok = await h.exposed.auth.setSession({
      kind: 'login', auth: { user: familyOwner, accessToken: tokenB, refreshToken: 'refresh-family-123456' },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(screen.getByTestId('token')).toHaveTextContent(tokenB));
  await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
  expect(h.exposed.attention.unknownWrite).toBeNull();
  expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
  expectNoAutoAttentionWrites(backend);
});

it('r26 ownership: sid and dataEpoch changes clear unconfirmed state without inheriting', async () => {
  for (const change of [
    { name: 'sid', payload: { userId: owner.id, role: owner.role, sid: SID_B, dataEpoch: EP_A, permissionGeneration: '1000001' } },
    { name: 'dataEpoch', payload: { userId: owner.id, role: owner.role, sid: SID_A, dataEpoch: EP_B, permissionGeneration: '1000001' } },
  ]) {
    const backend = new FakeBackend();
    const h = await renderAuthHarness(backend);
    await waitFor(() => expect(screen.getByTestId('counts')).toHaveTextContent('3'));
    await waitFor(() => expect(FakeWebSocket.instances.at(-1)!.authFrames).toHaveLength(1));
    await settleHarness();
    await startUnknownIgnoreForOwnershipChange(backend, h);
    if (change.name === 'dataEpoch') backend.dataEpoch = EP_B;
    act(() => {
      FakeWebSocket.instances.at(-1)!.serverFrame({
        type: 'ws.connected', timestamp: occurredAt, payload: change.payload,
      });
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 140)); });
    await waitFor(() => expect(screen.getByTestId('busy').textContent).toBe(''));
    expect(h.exposed.attention.unknownWrite).toBeNull();
    expect(screen.getByTestId('error').textContent).not.toContain('操作结果未确认');
    expectNoAutoAttentionWrites(backend);
    h.view.unmount();
  }
});
