/**
 * S23：恢复换代后同 UUID 原卡仍可打开处理（M2-BIZ-12/M2-ENG-12 第 1 次）。
 * 使用真实 AppContent/AuthProvider 与受控 HTTP/WS 契约，验证换代清理、原卡可开、旧帧拒绝与零自动写。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ErrorCode, type CodeApprovalDto, type CodeAttentionEventDto, type CodeAttentionListDto, type CodeMessageDto,
  type CodeQuestionDto, type CodeRecoveryDto, type CodeSessionContext, type CodeSessionDto, type CodeSessionStateDto,
  type CodeWorkspaceStatusDto, type UserSummary, type WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth, type AuthResponseEnvelope } from '../src/context/AuthContext';
import {
  getApiBaseGeneration,
  getApiBaseUrl,
  NBotApiClient,
  setApiBaseUrl,
  type CredentialOwnership,
} from '../src/lib/api';

type FakeIdbMode = 'ok' | 'open_error' | 'blocked' | 'tx_abort' | 'tx_hang';
interface FakeIdbTx {
  storeNames: string[];
  mode: IDBTransactionMode;
  draft: Record<string, Map<unknown, unknown>>;
  aborted: boolean;
  committed: boolean;
  oncomplete: (() => void) | null;
  onabort: (() => void) | null;
  onerror: (() => void) | null;
  abort: () => void;
  objectStore: (name: string) => {
    get: (key: unknown) => Record<string, unknown>;
    put: (value: Record<string, unknown>) => Record<string, unknown>;
    delete: (key: unknown) => Record<string, unknown>;
  };
}
const __idb = {
  stores: { meta: new Map<unknown, unknown>(), sessions: new Map<unknown, unknown>(), tombstones: new Map<unknown, unknown>() } as Record<string, Map<unknown, unknown>>,
  mode: 'ok' as FakeIdbMode,
  beforeCommitHook: null as null | ((storeNames: string[], mode: IDBTransactionMode, tx: FakeIdbTx) => void | Promise<void>),
  txStartGate: null as null | ((info: { storeNames: string[]; mode: IDBTransactionMode; index: number }) => Promise<void> | null),
  txCount: 0,
  commitCount: 0,
  abortCount: 0,
  closeCount: 0,
  openCount: 0,
  pendingBlocked: null as null | (() => void),
  reset() {
    for (const store of Object.values(this.stores)) store.clear();
    this.mode = 'ok';
    this.beforeCommitHook = null;
    this.txStartGate = null;
    this.txCount = 0;
    this.commitCount = 0;
    this.abortCount = 0;
    this.closeCount = 0;
    this.openCount = 0;
    this.pendingBlocked = null;
  },
  install() {
    const fake = {
      open: () => {
        this.openCount += 1;
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
          onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
        } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
        const db = this.createDb();
        if (this.mode === 'open_error') {
          queueMicrotask(() => { req.error = new Error('open failed'); req.onerror?.(); });
          return req;
        }
        if (this.mode === 'blocked') {
          queueMicrotask(() => { req.onblocked?.(); });
          this.pendingBlocked = () => { req.result = db; req.onsuccess?.(); };
          return req;
        }
        queueMicrotask(() => { req.result = db; req.onsuccess?.(); });
        return req;
      },
    };
    vi.stubGlobal('indexedDB', fake);
  },
  createDb() {
    const self = __idb;
    return {
      objectStoreNames: { contains: (name: string) => name in self.stores },
      createObjectStore: (name: string) => {
        if (!(name in self.stores)) self.stores[name] = new Map();
        return {};
      },
      close: () => { self.closeCount += 1; },
      onversionchange: null as null | (() => void),
      transaction: (storeNames: string[], mode: IDBTransactionMode) => {
        const txIndex = ++self.txCount;
        const startGate = self.txStartGate ? self.txStartGate({ storeNames, mode, index: txIndex }) : null;
        const snapshotDraft = () => {
          const next: Record<string, Map<unknown, unknown>> = {};
          for (const name of storeNames) next[name] = new Map(self.stores[name] ?? []);
          return next;
        };
        let draft: Record<string, Map<unknown, unknown>> = startGate ? {} : snapshotDraft();
        const started = startGate
          ? startGate.then(() => {
              if (!settled) {
                draft = snapshotDraft();
                tx.draft = draft;
              }
            })
          : null;
        const schedule = (fn: () => void) => {
          if (started) void started.then(() => queueMicrotask(fn));
          else queueMicrotask(fn);
        };
        let pending = 0;
        let settled = false;
        const tx: FakeIdbTx = {
          storeNames, mode, draft, aborted: false, committed: false,
          oncomplete: null, onabort: null, onerror: null,
          abort: () => {
            if (settled) return;
            settled = true;
            tx.aborted = true;
            self.abortCount += 1;
            queueMicrotask(() => tx.onabort?.());
          },
          objectStore: (name: string) => ({
            get: (key: unknown) => self.makeReq(() => draft[name]?.get(key), () => { pending -= 1; maybeDone(); }, schedule),
            put: (value: Record<string, unknown>) => self.makeReq(() => {
              const key = 'key' in value ? value.key : value.id;
              draft[name]!.set(key, value);
              return key;
            }, () => { pending -= 1; maybeDone(); }, schedule),
            delete: (key: unknown) => self.makeReq(() => {
              draft[name]?.delete(key);
              return undefined;
            }, () => { pending -= 1; maybeDone(); }, schedule),
          }),
        };
        const maybeDone = () => {
          if (pending > 0 || settled) return;
          queueMicrotask(() => {
            if (pending > 0 || settled) return;
            void (async () => {
              try {
                if (self.mode === 'tx_abort') {
                  tx.abort();
                  return;
                }
                if (self.beforeCommitHook) await self.beforeCommitHook(storeNames, mode, tx);
                if (settled || tx.aborted) return;
                settled = true;
                if (mode === 'readwrite') {
                  for (const name of storeNames) self.stores[name] = new Map(draft[name]!);
                  self.commitCount += 1;
                }
                tx.committed = true;
                tx.oncomplete?.();
              } catch {
                if (!settled) {
                  settled = true;
                  tx.onerror?.();
                  tx.onabort?.();
                }
              }
            })();
          });
        };
        // override makeReq wrapper to track pending correctly
        const originalStore = tx.objectStore;
        tx.objectStore = (name: string) => {
          const store = originalStore(name);
          const wrap = <T extends (...args: never[]) => Record<string, unknown>>(fn: T) => (...args: Parameters<T>) => {
            pending += 1;
            const req = fn(...args);
            if (self.mode === 'tx_hang') {
              return req;
            }
            return req;
          };
          return { get: wrap(store.get), put: wrap(store.put), delete: wrap(store.delete) };
        };
        if (self.mode === 'tx_hang') {
          // ensure pending never reaches zero
          pending = 1;
        }
        return tx;
      },
    };
  },
  makeReq(run: () => unknown, after?: () => void, schedule: (fn: () => void) => void = queueMicrotask) {
    const req: { result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
      result: undefined, error: null, onsuccess: null, onerror: null,
    };
    schedule(() => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (error) {
        req.error = error;
        req.onerror?.();
      }
      after?.();
    });
    return req;
  },
};


const owner: UserSummary = {
  id: '10000000-0000-4000-8000-000000000001',
  username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const otherOwner: UserSummary = { ...owner, id: '10000000-0000-4000-8000-000000000002', username: 'other' };
const occurredAt = '2026-12-19T01:00:00Z';
const ids = {
  project: '10000000-0000-4000-8000-000000000010',
  worker: '10000000-0000-4000-8000-000000000011',
  session: '10000000-0000-4000-8000-000000000012',
  approval: '10000000-0000-4000-8000-000000000013',
  approvalEvent: '10000000-0000-4000-8000-000000000014',
  question: '10000000-0000-4000-8000-000000000015',
  questionEvent: '10000000-0000-4000-8000-000000000016',
  run: '10000000-0000-4000-8000-000000000017',
  initialMessage: '10000000-0000-4000-8000-000000000018',
} as const;

const approvalEvent: CodeAttentionEventDto = {
  id: ids.approvalEvent, sessionId: ids.session, kind: 'approval', title: '恢复审批',
  sourceId: ids.approval, occurredAt, readAt: null, ignoredAt: null,
};
const questionEvent: CodeAttentionEventDto = {
  id: ids.questionEvent, sessionId: ids.session, kind: 'question', title: '恢复提问',
  sourceId: ids.question, occurredAt, readAt: null, ignoredAt: null,
};

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** 构造带 sid/ep 声明的本地令牌；服务端权威校验由真实浏览器联测承担。 */
function accessTokenFor(sid: string, dataEpoch: string, user = owner): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ sub: user.id, role: user.role, tv: 1, sid, ep: dataEpoch }));
  return `${header}.${payload}.signature`;
}

function sessionFor(sid: string, dataEpoch: string, user = owner, apiBase = '') {
  return {
    user,
    accessToken: accessTokenFor(sid, dataEpoch, user),
    refreshToken: `refresh-${sid}-${user.id}`,
    apiBase,
    loginInstanceId: `login-${sid}-${user.id}`,
    credentialRevision: 1,
    sid,
    dataEpoch,
  };
}

function seedIdbSession(
  apiBase: string,
  auth: { user: UserSummary; accessToken: string; refreshToken: string },
  sid: string,
  dataEpoch: string,
  serviceGeneration = 0,
  loginInstanceId = `login-${randomId()}`,
) {
  const now = new Date().toISOString();
  const id = JSON.stringify([apiBase, loginInstanceId]);
  const record = {
    id, apiBase, loginInstanceId, credentialRevision: 1,
    accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: auth.user,
    sid, dataEpoch, createdAt: now, updatedAt: now,
  };
  __idb.stores.meta.set('selection', { key: 'selection', apiBase, serviceGeneration, updatedAt: now });
  __idb.stores.meta.set(`current:${apiBase}`, {
    key: `current:${apiBase}`, apiBase, loginInstanceId, updatedAt: now,
  });
  __idb.stores.sessions.set(id, record);
  return record;
}

function readIdbSession(apiBase: string) {
  const selection = __idb.stores.meta.get('selection') as { apiBase: string; serviceGeneration: number } | undefined;
  const pointer = __idb.stores.meta.get(`current:${apiBase}`) as { loginInstanceId: string } | undefined;
  if (!selection || !pointer) return { selection, pointer, session: null, tombstone: null };
  const id = JSON.stringify([apiBase, pointer.loginInstanceId]);
  return {
    selection,
    pointer,
    session: (__idb.stores.sessions.get(id) as Record<string, unknown> | undefined) ?? null,
    tombstone: (__idb.stores.tombstones.get(id) as Record<string, unknown> | undefined) ?? null,
  };
}

function rejectedMarkerKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key && key.startsWith('nbot.auth.rejected.')) keys.push(key);
  }
  return keys;
}

let __randomSeq = 0;
function randomId() {
  __randomSeq += 1;
  return `id-${__randomSeq}`;
}

function makeSession(): CodeSessionDto {
  return {
    id: ids.session, projectId: ids.project, projectName: 'S23 隔离项目', agentId: 'codex', title: 'S23 恢复原卡会话',
    activeWorkflowSkill: 'auto', status: 'running', externalSessionRef: null, permissionMode: 'approval',
    requestedPermissionMode: 'approval', effectivePermissionMode: 'approval', workflowMode: 'nbot',
    webSearchMode: 'inherit', recoveryStatus: 'none', createdAt: occurredAt, updatedAt: occurredAt,
  };
}

function makeApproval(overrides: Partial<CodeApprovalDto> = {}): CodeApprovalDto {
  return {
    id: ids.approval, cardClass: 'active', codeSessionId: ids.session, sessionTitle: 'S23 恢复原卡会话',
    projectName: 'S23 隔离项目', agentId: 'codex', workerReqId: '10000000-0000-4000-8000-000000000021',
    actionType: 'terminal_exec', targetPath: 'src/s23-target.ts',
    diffText: '--- a/src/s23-target.ts\n+++ b/src/s23-target.ts\n+export const restored = true;\n',
    commandText: 'node scripts/s23-restored.mjs', status: 'pending', decidedAt: null, scope: 'inside',
    permissionMode: 'approval', createdAt: occurredAt, ...overrides,
  };
}

function makeQuestion(overrides: Partial<CodeQuestionDto> = {}): CodeQuestionDto {
  return {
    id: ids.question, cardClass: 'active', codeSessionId: ids.session,
    reqId: '10000000-0000-4000-8000-000000000022', title: '恢复后的提问原卡',
    questions: [{ id: 'confirm', title: '是否继续执行恢复后的任务？', required: true, multiple: false, allowCustom: true,
      options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }] }],
    responseMode: 'blocking', status: 'pending', createdAt: occurredAt,
    closedReason: null, answers: null, ...overrides,
  };
}

function makeState(approval: CodeApprovalDto, question: CodeQuestionDto): CodeSessionStateDto {
  return {
    session: { id: ids.session, status: 'running', activeRunId: ids.run, archivedAt: null, workerNodeId: ids.worker },
    activeRun: { runId: ids.run, status: 'running', lastSeq: 0, currentTool: null, startedAt: occurredAt, endedAt: null },
    lastEventSeq: 0,
    pendingApprovals: approval.status === 'pending' && approval.cardClass === 'active' ? 1 : 0,
    pendingQuestions: question.status === 'pending' && question.cardClass === 'active' ? 1 : 0,
    worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 },
  };
}

function makeContext(): CodeSessionContext {
  return {
    sessionId: ids.session, scopeKey: 'b'.repeat(64), source: 'fresh', workerState: 'online', workdirKind: 'project',
    snapshot: { lastScannedAt: occurredAt, coverage: 'complete', files: [], checked: [], skipped: [], relations: [], addons: [] },
    addons: [], prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null,
  };
}

function makeRecovery(): CodeRecoveryDto {
  return { sessionId: ids.session, status: 'none', error: null, accountHash: null, checkedAt: occurredAt };
}

interface RequestLog {
  method: string;
  rawUrl: string;
  pathname: string;
  search: string;
  authorization: string | null;
}

function createHarness(initial: { sid?: string; dataEpoch?: string; permissionGeneration?: string; meFailures?: number } = {}) {
  let sid = initial.sid ?? 'sid-epoch-1';
  let dataEpoch = initial.dataEpoch ?? 'epoch-1';
  let permissionGeneration = initial.permissionGeneration ?? '1000001';
  const meFailures = initial.meFailures ?? 0;
  let meCalls = 0;
  let approval = makeApproval();
  let question = makeQuestion();
  let revision = 10n;
  let pendingEvents: CodeAttentionEventDto[] = [approvalEvent, questionEvent];
  let decisionRequests = 0;
  let answerRequests = 0;
  const attentionWrites: Array<{ path: string; body: Record<string, unknown> }> = [];
  let visitsRequests = 0;
  let batchRequests = 0;
  let dispatchWs: ((event: WsEvent) => void) | null = null;
  let applySession: ((envelope: AuthResponseEnvelope) => Promise<boolean>) | null = null;
  let signOut: (() => void) | null = null;
  let apiRef: ReturnType<typeof useAuth>['api'] | null = null;
  let tokenRef: string | null = null;
  const requests: RequestLog[] = [];
  const sourceRequests: Array<{ kind: 'approval' | 'question'; scope: 'ordinary' | 'exact'; url: string }> = [];
  const restoreRequests: Array<{ status: number; code: string | null; rawUrl: string }> = [];
  let holdApprovalRead: Promise<Response> | null = null;
  let holdApprovalReadRaw: Promise<Response> | null = null;
  let approvalReadCalls = 0;
  let stalePendingOverride = false;
  let activeUserId: string | null = owner.id;

  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const counts = () => ({
    unreadCount: pendingEvents.filter((item) => !item.readAt).length,
    pendingCount: pendingEvents.length,
    ignoredPendingCount: 0,
  });
  const listDto = (sessionId: string | null): CodeAttentionListDto => ({
    revision: String(revision), quiet: false, counts: activeUserId === owner.id ? counts() : {
      unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0,
    },
    pending: activeUserId === owner.id
      ? pendingEvents.filter((item) => !sessionId || item.sessionId === sessionId)
      : [],
    recent: [], ignored: [], nextCursor: null,
  });
  const touchRevision = () => {
    revision += 1n;
    return String(revision);
  };
  const settleApproval = () => {
    approval = makeApproval({ status: 'approved', cardClass: 'history', decidedAt: occurredAt });
    pendingEvents = pendingEvents.filter((item) => item.id !== approvalEvent.id);
    touchRevision();
  };
  const settleQuestion = () => {
    question = makeQuestion({ status: 'answered', cardClass: 'history' });
    pendingEvents = pendingEvents.filter((item) => item.id !== questionEvent.id);
    touchRevision();
  };

  function Bridge() {
    const { emitWsEventForTest, setSession, logout, api, accessToken } = useAuth();
    useEffect(() => {
      dispatchWs = emitWsEventForTest;
      applySession = setSession;
      signOut = logout;
      apiRef = api;
      tokenRef = accessToken;
    }, [emitWsEventForTest, setSession, logout, api, accessToken]);
    return null;
  }

  class FakeWebSocket {
    static readonly OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    sent: string[] = [];
    send(data: string): void { this.sent.push(data); }
    close(): void { this.readyState = 3; }
    constructor(public readonly url: string) {
      FakeWebSocket.instances.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, rawUrl, pathname: url.pathname, search: url.search,
      authorization: new Headers(init?.headers).get('Authorization') });
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (url.pathname === '/api/v1/auth/status') return ok({ hasOwner: true });
    if (url.pathname === '/api/v1/auth/me') {
      meCalls += 1;
      if (meCalls <= meFailures) {
        return fail({ code: ErrorCode.INTERNAL_ERROR, message: 'temporary unavailable', userMessage: '服务暂时不可用' }, 503);
      }
      const meUser = activeUserId === otherOwner.id ? otherOwner : owner;
      return ok({ user: meUser, sid, dataEpoch, permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: String(revision), quiet: false, counts: activeUserId === owner.id ? counts() : {
        unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0,
      }, dataEpoch, permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...listDto(sessionId), dataEpoch, permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      const body = parseBody();
      attentionWrites.push({ path: url.pathname, body });
      const eventIds = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        pendingEvents = pendingEvents.map((item) => eventIds.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
      }
      const nextRevision = touchRevision();
      return ok({ revision: nextRevision, changedIds: eventIds, counts: counts(), dataEpoch, permissionGeneration });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      const body = { action: 'read', ids: [decodeURIComponent(url.pathname.split('/').at(-2) ?? '')] };
      attentionWrites.push({ path: url.pathname, body });
      const nextRevision = touchRevision();
      return ok({ revision: nextRevision, changedIds: body.ids, counts: counts(), dataEpoch, permissionGeneration });
    }
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      if (url.pathname.endsWith('/visits/read') || url.pathname.endsWith('/batches/accept') || url.pathname.endsWith('/k-chunks')) {
        batchRequests += 1;
      } else {
        visitsRequests += 1;
      }
      return fail({ code: 'ATTENTION_VISIT_INVALID', message: 'S23 不应发起访问写', userMessage: 'S23 不应发起访问写' }, 422);
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'approval', scope: sourceId ? 'exact' : 'ordinary', url: url.pathname + url.search });
      if (activeUserId !== owner.id) return ok({ items: [] });
      if (holdApprovalRead && sessionId && !sourceId) {
        approvalReadCalls += 1;
        const held = holdApprovalRead;
        holdApprovalRead = null;
        return held;
      }
      if (holdApprovalReadRaw && sessionId && !sourceId) {
        approvalReadCalls += 1;
        const held = holdApprovalReadRaw;
        holdApprovalReadRaw = null;
        return held;
      }
      if (stalePendingOverride && sessionId) {
        return ok({ items: [makeApproval()] });
      }
      return ok({ items: approval.codeSessionId === (sessionId ?? approval.codeSessionId) &&
        (!sourceId || approval.id === sourceId) && (!status || approval.status === status) ? [approval] : [] });
    }
    if (url.pathname === `/api/v1/code/approvals/${ids.approval}/decision` && method === 'POST') {
      decisionRequests += 1;
      parseBody();
      if (approval.status === 'pending') settleApproval();
      return ok({ approvalId: ids.approval, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'question', scope: sourceId ? 'exact' : 'ordinary', url: url.pathname + url.search });
      if (activeUserId !== owner.id) return ok({ items: [] });
      if (stalePendingOverride) return ok({ items: [makeQuestion()] });
      return ok({ items: (!sourceId || question.id === sourceId) && (!status || question.status === status) ? [question] : [] });
    }
    if (url.pathname === `/api/v1/code/questions/${ids.question}/answer` && method === 'POST') {
      answerRequests += 1;
      parseBody();
      if (question.status === 'pending') settleQuestion();
      return ok(question);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/state`) return ok(makeState(approval, question));
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/context`) return ok(makeContext());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/recovery`) return ok(makeRecovery());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/events`) return ok({ items: [], lastSeq: 0, hasMore: false });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'GET') {
      const message: CodeMessageDto = {
        id: ids.initialMessage, codeSessionId: ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: 'S23 前置消息', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
      };
      return ok({ items: [message] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'POST') {
      return ok({ message: null, concurrentWarningCount: 0 }, 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/subagents`) return ok({ items: [] });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/lineage`) {
      return ok({ parent: makeSession(), children: [], grandchildren: [] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/worktree`) {
      return ok({ sessionId: ids.session, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
        dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
        error: null, checkedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/status') {
      const agentIds = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'] as const;
      const agents = Object.fromEntries(agentIds.map((id) => [id, { id, name: id, ready: id === 'codex',
        transport: id === 'codex' ? 'acp' : 'cli' }])) as CodeWorkspaceStatusDto['agents'];
      return ok({ online: true, nodeId: ids.worker, nodeKey: 's23-worker', hostname: 's23-isolated', platform: 'win32',
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: approval.status === 'pending' ? 1 : 0,
        projects: [{ id: ids.project, workerNodeId: ids.worker, name: 'S23 隔离项目', absPath: 'C:/s23-isolated/project',
          activeSessionCount: 1, createdAt: occurredAt }] });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return ok({ items: url.searchParams.get('archived') === '1' ? [] : [makeSession()] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}`) return ok(makeSession());
    if (url.pathname === '/api/v1/code/workflows') {
      return ok({ sourcePath: 'builtin', sourceKind: 'builtin', bundleVersion: 's23-test', skills: [], refreshedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/permission-rules') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/agent-activity') return ok({ items: [] });
    if (url.pathname === '/api/v1/backups/runs') return ok({ items: [], lastFailedRun: null });
    if (url.pathname === '/api/v1/backups/restore' && method === 'POST') {
      restoreRequests.push({ status: 422, code: ErrorCode.VALIDATION_ERROR, rawUrl });
      return fail({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Backup SHA-256 integrity mismatch before decryption',
        userMessage: '备份文件 SHA-256 校验不通过（可能已损坏或被篡改），已拒绝恢复且未改动本地数据',
      }, 422);
    }
    if (url.pathname === '/api/v1/conversations') return ok({ items: [] });
    if (url.pathname === '/api/v1/conversations/options') return ok({ models: [] });
    if (url.pathname === '/api/v1/conversations/archived') return ok({ items: [] });
    if (url.pathname === '/api/v1/bots') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/attention/groups') return ok({ items: [] });
    return ok({ items: [] });
  });

  render(
    <AuthProvider initialSession={sessionFor(sid, dataEpoch)} disableAutoWs={false}>
      <Bridge /><AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  return {
    requests,
    sourceRequests,
    get attentionWrites() { return attentionWrites; },
    get visitsRequests() { return visitsRequests; },
    get batchRequests() { return batchRequests; },
    get decisionRequests() { return decisionRequests; },
    get answerRequests() { return answerRequests; },
    get approvalReadCalls() { return approvalReadCalls; },
    get restoreRequests() { return restoreRequests; },
    get context() { return { sid, dataEpoch, permissionGeneration }; },
    get meCalls() { return meCalls; },
    currentToken() { return tokenRef; },
    emit(event: WsEvent) { act(() => dispatchWs?.(event)); },
    socketOnMessage(index = 0) { return FakeWebSocket.instances[index]?.onmessage ?? null; },
    socketSent(index = 0) { return FakeWebSocket.instances[index]?.sent ?? []; },
    async restoreBackup() {
      try {
        await apiRef!.restoreBackup({ objectKey: 's23-tampered-backup', confirmed: true }, tokenRef);
        return { status: 200, code: null as string | null };
      } catch (error) {
        const apiError = error as { status?: number; code?: string };
        return { status: apiError.status ?? 0, code: apiError.code ?? null };
      }
    },
    oldSocketOnMessage(index = 0) {
      return FakeWebSocket.instances[index]?.onmessage ?? null;
    },
    socketCount() { return FakeWebSocket.instances.length; },
    reconnect(overrides: { sid?: string; dataEpoch?: string; permissionGeneration?: string } = {}) {
      const meta = { sid, dataEpoch, permissionGeneration, ...overrides };
      act(() => dispatchWs?.({ type: 'ws.connected', timestamp: occurredAt,
        payload: { userId: owner.id, role: owner.role, ...meta } }));
    },
    async reLogin(next: { sid: string; dataEpoch: string; permissionGeneration: string; user?: UserSummary }) {
      sid = next.sid;
      dataEpoch = next.dataEpoch;
      permissionGeneration = next.permissionGeneration;
      activeUserId = (next.user ?? owner).id;
      const auth = sessionFor(next.sid, next.dataEpoch, next.user ?? owner, getApiBaseUrl());
      await act(async () => {
        await applySession?.({
          kind: 'login',
          auth,
          origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
        });
      });
    },
    logout() {
      activeUserId = null;
      act(() => signOut?.());
    },
    setContext(next: { sid?: string; dataEpoch?: string; permissionGeneration?: string }) {
      if (next.sid !== undefined) sid = next.sid;
      if (next.dataEpoch !== undefined) dataEpoch = next.dataEpoch;
      if (next.permissionGeneration !== undefined) permissionGeneration = next.permissionGeneration;
    },
    restorePending() {
      approval = makeApproval();
      question = makeQuestion();
      pendingEvents = [approvalEvent, questionEvent];
      touchRevision();
    },
    settleApproval() { settleApproval(); },
    settleQuestion() { settleQuestion(); },
    setStalePendingOverride(value: boolean) { stalePendingOverride = value; },
    holdNextOrdinaryApprovalRead() {
      let release!: (response: Response) => void;
      holdApprovalRead = new Promise<Response>((resolve) => { release = resolve; });
      return (value: unknown) => release(ok(value));
    },
    holdNextOrdinaryApprovalReadRaw() {
      let release!: (response: Response) => void;
      holdApprovalReadRaw = new Promise<Response>((resolve) => { release = resolve; });
      return (response: Response) => release(response);
    },
    forbidden403(message = '无访问权限') {
      return fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: message }, 403);
    },
    unauthorized401() {
      return fail({ code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期' }, 401);
    },
    rawOk: ok,
  };
}

beforeEach(() => {
  __idb.reset();
  __idb.install();
});
afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  delete window.Capacitor;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openInbox() {
  fireEvent.click(await screen.findByRole('button', { name: /打开「需要你」/ }));
  return screen.findByRole('dialog', { name: '需要你' });
}

async function waitForWorkbenchReady() {
  expect(await screen.findByText('当前轮次运行中，发送时：')).toBeInTheDocument();
}

async function openPendingFromInbox(label: RegExp) {
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: label }));
}

async function settleApprovalThroughUi() {
  await openPendingFromInbox(/^恢复审批/);
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
}

async function settleQuestionThroughUi() {
  await openPendingFromInbox(/^恢复提问/);
  await waitForWorkbenchReady();
  const card = await screen.findByRole('region', { name: '助手提问' });
  fireEvent.click(within(card).getByLabelText(/继续/));
  fireEvent.click(within(card).getByRole('button', { name: '提交回答' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull());
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toHaveTextContent('已回答');
}

async function answerPendingQuestionThroughUi() {
  await waitForWorkbenchReady();
  const card = await screen.findByRole('region', { name: '助手提问' });
  fireEvent.click(within(card).getByLabelText(/继续/));
  fireEvent.click(within(card).getByRole('button', { name: '提交回答' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull());
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toHaveTextContent('已回答');
}

// S23：恢复成功与开始切换后回滚都换新代，旧代已结清的同 UUID 审批和提问恢复为待办后可开可处理。
it('clears old settled memory on restore generation change and opens restored same-UUID approval and question', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);

  // 只读历史原卡可打开，期间不得发起旧 PATCH /events、自动访问或批次写。
  const writesAfterSettle = app.attentionWrites.length;
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(app.attentionWrites).toHaveLength(writesAfterSettle);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);

  // 恢复成功：同 UUID 回到待办，服务端换代并重新登录（页面不重载）。
  app.restorePending();
  const writesBeforeReconnect = app.attentionWrites.length;
  await app.reLogin({ sid: 'sid-epoch-2', dataEpoch: 'epoch-2', permissionGeneration: '1000001' });
  app.reconnect({ sid: 'sid-epoch-2', dataEpoch: 'epoch-2', permissionGeneration: '1000001' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  expect(screen.getByText(/node scripts\/s23-restored\.mjs/)).toBeInTheDocument();
  // 恢复重连期间没有旧 PATCH /events、自动访问或批次写。
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(app.attentionWrites).toHaveLength(writesBeforeReconnect);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  // 普通入口已重新读取恢复后的活动审批（不带 sourceId）。
  expect(app.sourceRequests.some((item) => item.kind === 'approval' && item.scope === 'ordinary' &&
    item.url.includes('sessionId='))).toBe(true);

  // 处理恢复后的审批。
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(2);

  // 精确原卡入口打开恢复后的提问并真实回答。
  await openPendingFromInbox(/^恢复提问/);
  await waitFor(() => expect(app.sourceRequests.some((item) => item.kind === 'question' && item.scope === 'exact' &&
    item.url.includes(`sourceId=${ids.question}`))).toBe(true));
  await answerPendingQuestionThroughUi();
  expect(app.answerRequests).toBe(2);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);

  // 开始切换后回滚：数据代再次推进并换新登录，已结清的同 UUID 再次恢复为待办时不得被旧代记忆过滤。
  app.restorePending();
  await app.reLogin({ sid: 'sid-epoch-3', dataEpoch: 'epoch-3', permissionGeneration: '1000001' });
  app.reconnect({ sid: 'sid-epoch-3', dataEpoch: 'epoch-3', permissionGeneration: '1000001' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(3);
  await openPendingFromInbox(/^恢复提问/);
  await answerPendingQuestionThroughUi();
  expect(app.answerRequests).toBe(3);
});

// S23：预检失败未换代时不误清旧代终态记忆，普通同代重连旧帧仍不能复活已结清事项。
it('keeps settled memory on same-generation reconnect and rejects stale or wrong-epoch frames', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);

  // 普通同代重连（相同 sid/dataEpoch/permissionGeneration）不得清结清记忆。
  app.reconnect();
  app.setStalePendingOverride(true);
  const before = app.sourceRequests.length;
  app.emit({ type: 'code.approval.requested', timestamp: occurredAt, payload: { approval: makeApproval() } });
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: makeQuestion() });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
  expect(screen.queryByText('恢复后的提问原卡')).toBeNull();

  // 错代 revision/dataEpoch 帧直接丢弃，不触发刷新也不抬高水位。
  app.setStalePendingOverride(false);
  const attentionReadsBefore = app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length;
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '999999999999999999', affectedIds: [], refetchAll: true, dataEpoch: 'epoch-old' } });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length).toBe(attentionReadsBefore);

  // 同代迟到旧帧只能触发权威重取，仍被当前结清结果过滤。
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: String(1000), affectedIds: [], refetchAll: true, dataEpoch: 'epoch-1' } });
  await waitFor(() => expect(app.requests.filter((item) => item.pathname.startsWith('/api/v1/code/attention')).length)
    .toBeGreaterThan(attentionReadsBefore));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// S23：恢复预检在推进数据代前拒绝（422）时不误清旧代终态记忆，同代旧帧不能复活已结清事项。
it('keeps settled memory after product restore preflight rejection and rejects old frames in the observation window', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();
  const before = { ...app.context };
  const writesBefore = app.attentionWrites.length;
  const result = await app.restoreBackup();
  expect(result).toEqual({ status: 422, code: ErrorCode.VALIDATION_ERROR });
  expect(app.restoreRequests).toHaveLength(1);
  expect(app.restoreRequests[0]!.rawUrl).toBe('/api/v1/backups/restore');
  expect(app.context).toEqual(before);

  app.reconnect();
  const readsBefore = app.sourceRequests.length;
  app.emit({ type: 'code.approval.requested', timestamp: occurredAt, payload: { approval: makeApproval() } });
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: makeQuestion() });
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: ids.approval, codeSessionId: ids.session, status: 'approved' } });
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: makeQuestion({ status: 'answered', cardClass: 'history' }) });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(readsBefore));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  expect(await screen.findByRole('region', { name: '历史提问（只读）' })).toBeInTheDocument();
  expect(app.attentionWrites).toHaveLength(writesBefore);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  expect(app.decisionRequests).toBe(1);
  expect(app.answerRequests).toBe(1);
});

// S23：原卡读取挂起期间换到无权身份，旧响应以真实 403 拒绝、旧连接迟到帧均不得进入新身份页面。
it('drops held old-identity original-card response and realtime frames after switching to unauthorized identity', async () => {
  const app = createHarness();
  app.reconnect();
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^恢复审批/ }));
  await waitForWorkbenchReady();
  const oldSocket = app.oldSocketOnMessage(0);
  expect(oldSocket).toBeTypeOf('function');
  const releaseRaw = app.holdNextOrdinaryApprovalReadRaw();
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '77', affectedIds: [], refetchAll: false, dataEpoch: 'epoch-1' } });
  await waitFor(() => expect(app.approvalReadCalls).toBeGreaterThan(0));

  app.logout();
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  await app.reLogin({ sid: 'sid-unauth', dataEpoch: 'epoch-unauth', permissionGeneration: '1000001', user: otherOwner });
  app.reconnect({ sid: 'sid-unauth', dataEpoch: 'epoch-unauth', permissionGeneration: '1000001' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });

  await act(async () => { releaseRaw(app.forbidden403('无访问权限')); });
  await act(async () => {
    oldSocket?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: '无权迟到审批' }) } }) } as MessageEvent);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
  expect(screen.queryByText('无权迟到审批')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
  expect(app.attentionWrites).toHaveLength(0);
  expect(app.visitsRequests).toBe(0);
  expect(app.batchRequests).toBe(0);
  expect(app.decisionRequests).toBe(0);
  expect(app.answerRequests).toBe(0);
});

interface DualRequestLog {
  service: 'A' | 'B' | 'unreachable';
  method: string;
  rawUrl: string;
  pathname: string;
  authorization: string | null;
}

interface DualServiceState {
  label: 'A' | 'B';
  base: string;
  user: UserSummary;
  sid: string;
  dataEpoch: string;
  permissionGeneration: string;
  token: string;
  approval: CodeApprovalDto;
  question: CodeQuestionDto;
  pendingEvents: CodeAttentionEventDto[];
  revision: bigint;
  requests: DualRequestLog[];
  decisionRequests: number;
  answerRequests: number;
  attentionWrites: number;
  visitsRequests: number;
  batchRequests: number;
  loginCalls: number;
  holds: Map<string, { promise: Promise<Response>; resolve: (response: Response) => void }>;
}

function createDualServiceHarness() {
  const baseA = 'http://svc-a.s23.test';
  const baseB = 'http://svc-b.s23.test';
  const unreachableBase = 'http://127.0.0.1:1';
  const tokenA = accessTokenFor('sid-svc-a', 'epoch-svc-a', owner);
  const tokenB = accessTokenFor('sid-svc-b', 'epoch-svc-b', owner);
  const makeService = (
    label: 'A' | 'B', base: string, sid: string, dataEpoch: string, permissionGeneration: string, token: string,
    approvalTitle: string, approvalCommand: string, questionTitle: string,
  ): DualServiceState => ({
    label, base, user: owner, sid, dataEpoch, permissionGeneration, token,
    approval: makeApproval({ id: ids.approval, commandText: approvalCommand, targetPath: `src/${label}-target.ts` }),
    question: makeQuestion({ id: ids.question, title: questionTitle }),
    pendingEvents: [
      { ...approvalEvent, title: approvalTitle },
      { ...questionEvent, title: questionTitle },
    ],
    revision: 20n,
    requests: [], decisionRequests: 0, answerRequests: 0, attentionWrites: 0, visitsRequests: 0, batchRequests: 0,
    loginCalls: 0, holds: new Map(),
  });
  const serviceA = makeService('A', baseA, 'sid-svc-a', 'epoch-svc-a', '2000001', tokenA,
    'A服务旧审批', 'A服务旧审批命令', 'A服务旧提问');
  const serviceB = makeService('B', baseB, 'sid-svc-b', 'epoch-svc-b', '2000002', tokenB,
    'B服务新审批', 'B服务新审批命令', 'B服务新提问');
  const unreachableRequests: DualRequestLog[] = [];
  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const counts = (service: DualServiceState) => ({
    unreadCount: service.pendingEvents.filter((item) => !item.readAt).length,
    pendingCount: service.pendingEvents.length,
    ignoredPendingCount: 0,
  });
  const listDto = (service: DualServiceState, sessionId: string | null): CodeAttentionListDto => ({
    revision: String(service.revision), quiet: false, counts: counts(service),
    pending: service.pendingEvents.filter((item) => !sessionId || item.sessionId === sessionId),
    recent: [], ignored: [], nextCursor: null,
  });
  const touch = (service: DualServiceState) => {
    service.revision += 1n;
    return String(service.revision);
  };
  const settleApproval = (service: DualServiceState) => {
    service.approval = { ...service.approval, status: 'approved', cardClass: 'history', decidedAt: occurredAt };
    service.pendingEvents = service.pendingEvents.filter((item) => item.id !== approvalEvent.id);
    touch(service);
  };
  const settleQuestion = (service: DualServiceState) => {
    service.question = { ...service.question, status: 'answered', cardClass: 'history' };
    service.pendingEvents = service.pendingEvents.filter((item) => item.id !== questionEvent.id);
    touch(service);
  };

  class DualSocket {
    static instances: DualSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    sent: string[] = [];
    authFrame: Record<string, unknown> | null = null;
    closedWith: number | null = null;
    constructor(public readonly url: string) {
      DualSocket.instances.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
    send(data: string): void {
      this.sent.push(data);
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (parsed.type === 'auth') this.authFrame = parsed;
      } catch { /* ignore */ }
    }
    close(code = 1000): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = code;
      const handler = this.onclose;
      this.onclose = null;
      handler?.({ code, reason: '' } as CloseEvent);
    }
    serverSend(frame: unknown): void {
      this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
    }
  }

  vi.stubGlobal('WebSocket', DualSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('Authorization');
    if (rawUrl.startsWith(unreachableBase)) {
      unreachableRequests.push({ service: 'unreachable', method, rawUrl, pathname: url.pathname, authorization });
      throw new TypeError('Failed to fetch');
    }
    const service = rawUrl.startsWith(baseA) ? serviceA : rawUrl.startsWith(baseB) ? serviceB : null;
    if (!service) throw new TypeError(`Unexpected service URL: ${rawUrl}`);
    service.requests.push({ service: service.label, method, rawUrl, pathname: url.pathname, authorization });
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const holdKey = `${method} ${url.pathname}`;
    if (service.holds.has(holdKey)) {
      const hold = service.holds.get(holdKey)!;
      service.holds.delete(holdKey);
      return hold.promise;
    }
    if (url.pathname === '/api/v1/auth/status') return ok({ hasOwner: true });
    if (url.pathname === '/api/v1/auth/logout' && method === 'POST') return ok({ loggedOut: true });
    if (url.pathname === '/api/v1/auth/login' && method === 'POST') {
      service.loginCalls += 1;
      return ok(sessionFor(service.sid, service.dataEpoch, service.user));
    }
    if (url.pathname === '/api/v1/auth/me') {
      if (authorization !== `Bearer ${service.token}`) {
        return fail({ code: ErrorCode.UNAUTHORIZED, message: 'unauthorized', userMessage: '登录状态已失效' }, 401);
      }
      return ok({ user: service.user, sid: service.sid, dataEpoch: service.dataEpoch,
        permissionGeneration: service.permissionGeneration });
    }
    if (authorization !== `Bearer ${service.token}`) {
      return fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: '无访问权限' }, 403);
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: String(service.revision), quiet: false, counts: counts(service),
        dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...listDto(service, sessionId), dataEpoch: service.dataEpoch,
        permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      service.attentionWrites += 1;
      const body = parseBody();
      const eventIds = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        service.pendingEvents = service.pendingEvents.map((item) => eventIds.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
      }
      return ok({ revision: touch(service), changedIds: eventIds, counts: counts(service),
        dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      service.attentionWrites += 1;
      return ok({ revision: touch(service), changedIds: [decodeURIComponent(url.pathname.split('/').at(-2) ?? '')],
        counts: counts(service), dataEpoch: service.dataEpoch, permissionGeneration: service.permissionGeneration });
    }
    if (url.pathname.startsWith('/api/v1/code/attention/visits')) {
      if (url.pathname.endsWith('/visits/read') || url.pathname.endsWith('/batches/accept') || url.pathname.endsWith('/k-chunks')) {
        service.batchRequests += 1;
      } else {
        service.visitsRequests += 1;
      }
      return fail({ code: 'ATTENTION_VISIT_INVALID', message: 'S23 不应发起访问写', userMessage: 'S23 不应发起访问写' }, 422);
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      return ok({ items: service.approval.codeSessionId === (sessionId ?? service.approval.codeSessionId) &&
        (!sourceId || service.approval.id === sourceId) && (!status || service.approval.status === status)
        ? [service.approval] : [] });
    }
    if (url.pathname === `/api/v1/code/approvals/${ids.approval}/decision` && method === 'POST') {
      service.decisionRequests += 1;
      parseBody();
      if (service.approval.status === 'pending') settleApproval(service);
      return ok({ approvalId: ids.approval, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      return ok({ items: (!sourceId || service.question.id === sourceId) &&
        (!status || service.question.status === status) ? [service.question] : [] });
    }
    if (url.pathname === `/api/v1/code/questions/${ids.question}/answer` && method === 'POST') {
      service.answerRequests += 1;
      parseBody();
      if (service.question.status === 'pending') settleQuestion(service);
      return ok(service.question);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/state`) {
      return ok(makeState(service.approval, service.question));
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/context`) return ok(makeContext());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/recovery`) return ok(makeRecovery());
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/events`) return ok({ items: [], lastSeq: 0, hasMore: false });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'GET') {
      const message: CodeMessageDto = {
        id: ids.initialMessage, codeSessionId: ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: 'S23 双服务消息', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
      };
      return ok({ items: [message] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/messages` && method === 'POST') {
      return ok({ message: null, concurrentWarningCount: 0 }, 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/subagents`) return ok({ items: [] });
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/lineage`) {
      return ok({ parent: makeSession(), children: [], grandchildren: [] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}/worktree`) {
      return ok({ sessionId: ids.session, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
        dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
        error: null, checkedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/status') {
      const agentIds = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'] as const;
      const agents = Object.fromEntries(agentIds.map((id) => [id, { id, name: id, ready: id === 'codex',
        transport: id === 'codex' ? 'acp' : 'cli' }])) as CodeWorkspaceStatusDto['agents'];
      return ok({ online: true, nodeId: ids.worker, nodeKey: 's23-worker', hostname: 's23-isolated', platform: 'win32',
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: service.approval.status === 'pending' ? 1 : 0,
        projects: [{ id: ids.project, workerNodeId: ids.worker, name: 'S23 隔离项目', absPath: 'C:/s23-isolated/project',
          activeSessionCount: 1, createdAt: occurredAt }] });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return ok({ items: url.searchParams.get('archived') === '1' ? [] : [makeSession()] });
    }
    if (url.pathname === `/api/v1/code/sessions/${ids.session}`) return ok(makeSession());
    if (url.pathname === '/api/v1/code/workflows') {
      return ok({ sourcePath: 'builtin', sourceKind: 'builtin', bundleVersion: 's23-test', skills: [], refreshedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/permission-rules') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/agent-activity') return ok({ items: [] });
    if (url.pathname === '/api/v1/backups/runs') return ok({ items: [], lastFailedRun: null });
    if (url.pathname === '/api/v1/conversations') return ok({ items: [] });
    if (url.pathname === '/api/v1/conversations/options') return ok({ models: [] });
    if (url.pathname === '/api/v1/conversations/archived') return ok({ items: [] });
    if (url.pathname === '/api/v1/bots') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/attention/groups') return ok({ items: [] });
    return ok({ items: [] });
  });

  const session = sessionFor('sid-svc-a', 'epoch-svc-a', owner, baseA);
  setApiBaseUrl(baseA);
  let apiRef: ReturnType<typeof useAuth>['api'] | null = null;
  let signOut: (() => void) | null = null;
  let tokenRef: string | null = null;
  function Bridge() {
    const auth = useAuth();
    useEffect(() => {
      apiRef = auth.api;
      signOut = auth.logout;
      tokenRef = auth.accessToken;
    }, [auth.api, auth.logout, auth.accessToken]);
    return null;
  }
  const rendered = render(
    <AuthProvider initialSession={session} disableAutoWs={false}>
      <Bridge />
      <AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  const waitSocket = (serviceBase: string) => waitFor(() => {
    const socket = DualSocket.instances.find((item) => item.url === `${serviceBase.replace(/^http/, 'ws')}/ws/client`);
    expect(socket).toBeTruthy();
    expect(socket!.authFrame).toBeTruthy();
    return socket!;
  });
  const holdNext = (service: DualServiceState, method: string, pathname: string) => {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>((res) => { resolve = res; });
    service.holds.set(`${method} ${pathname}`, { promise, resolve });
    return (response: Response) => resolve(response);
  };
  return {
    serviceA, serviceB, unreachableBase, unreachableRequests, DualSocket,
    tokenA, tokenB,
    waitSocket,
    holdNext,
    unmount: () => rendered.unmount(),
    get api() { return apiRef!; },
    logout() { act(() => signOut?.()); },
    currentToken() { return tokenRef; },
    forbidden403: (message = '无访问权限') =>
      fail({ code: ErrorCode.FORBIDDEN, message: 'owner only', userMessage: message }, 403),
    unauthorized401: () =>
      fail({ code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期' }, 401),
    ok,
    fail,
    requests: () => [...serviceA.requests, ...serviceB.requests],
  };
}

// S23：双服务真实隔离——旧服务仍在线而新服务未确认、目标不可达、新服务确认后；旧帧/旧回执/旧凭据不跨服务回流。
it('isolates old service connections, late frames, HTTP receipts and credentials across storage and same-page switches', async () => {
  const app = createDualServiceHarness();
  const { serviceA, serviceB } = app;

  // 1) 服务 A 在线：确认握手、打开收件箱并真实结清 A 审批（留下同 UUID 旧结清记忆）。
  const socketA = await app.waitSocket(serviceA.base);
  expect(socketA.authFrame).toEqual({ type: 'auth', token: app.tokenA, attentionProtocol: 1 });
  act(() => {
    socketA.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: serviceA.sid, dataEpoch: serviceA.dataEpoch,
        permissionGeneration: serviceA.permissionGeneration } });
  });
  await openInbox();
  await openPendingFromInbox(/^A服务旧审批/);
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(serviceA.decisionRequests).toBe(1);
  expect(serviceA.approval.status).toBe('approved');
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  const oldSocketHandler = socketA.onmessage;
  expect(oldSocketHandler).toBeTypeOf('function');

  // 在切换前挂起旧服务的 HTTP 回执（旧计数 401 与旧原卡 200），并准备旧服务迟到帧。
  const releaseOldCounts = app.holdNext(serviceA, 'GET', '/api/v1/code/attention/counts');
  const releaseOldApprovals = app.holdNext(serviceA, 'GET', '/api/v1/code/approvals');
  const beforeSwitchARequests = serviceA.requests.length;
  act(() => {
    socketA.serverSend({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '88', affectedIds: [], refetchAll: true, dataEpoch: serviceA.dataEpoch } });
  });
  await waitFor(() => {
    expect(serviceA.requests.some((item) => item.pathname === '/api/v1/code/attention/counts' &&
      item.rawUrl.includes('/code/attention/counts'))).toBe(true);
    expect(serviceA.requests.length).toBeGreaterThanOrEqual(beforeSwitchARequests + 2);
  });

  // 2) 跨标签 storage 事件切到服务 B（旧服务 A 仍在线、新服务 B 尚未确认）：同步停旧连接并清旧会话。
  window.localStorage.setItem('nbot.apiBaseUrl', serviceB.base);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
  expect(screen.queryByText('A服务旧提问')).toBeNull();
  expect(socketA.closedWith).toBe(1000);
  expect(socketA.readyState).toBe(3);
  const aRequestsAfterSwitch = serviceA.requests.length;
  // 旧服务迟到原卡/结清/失效帧（含缺代际字段）与旧 socket 回调到达，均不得回流。
  act(() => {
    socketA.serverSend({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A迟到审批', targetPath: 'src/A-late.ts' }) } });
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A迟到审批', targetPath: 'src/A-late.ts' }) } }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.question.requested', timestamp: occurredAt,
      payload: makeQuestion({ title: 'A迟到提问' }) }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.resolved', timestamp: occurredAt,
      payload: { approvalId: ids.approval, codeSessionId: ids.session, status: 'approved' } }) } as MessageEvent);
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '999999', affectedIds: [], refetchAll: true } }) } as MessageEvent);
  });
  await waitFor(() => expect(serviceB.requests.some((item) => item.pathname === '/api/v1/auth/status')).toBe(true));
  expect(serviceB.requests.every((item) => item.authorization === null)).toBe(true);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();
  // 旧服务 HTTP 回执（401 与旧 200 原卡）到达时不得触发续期/登出/旧内容回流。
  await act(async () => { releaseOldCounts(app.unauthorized401()); });
  await act(async () => { releaseOldApprovals(app.ok({ items: [makeApproval({ commandText: 'A旧回执审批' })] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(screen.queryByText('A迟到审批')).toBeNull();
  expect(screen.queryByText('A迟到提问')).toBeNull();
  expect(screen.queryByText('A旧回执审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
  expect(serviceA.requests.length).toBe(aRequestsAfterSwitch);
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();

  // 3) 同页通过登录页地址表单切到不可达目标：旧归属失效、登录失败且旧凭据不随新地址发送。
  const urlInput = screen.getByLabelText('云端中枢地址');
  fireEvent.change(urlInput, { target: { value: app.unreachableBase } });
  fireEvent.click(screen.getByRole('button', { name: '应用地址' }));
  await waitFor(() => expect(app.unreachableRequests.some((item) => item.pathname === '/api/v1/auth/status')).toBe(true));
  expect(app.unreachableRequests.every((item) => item.authorization === null)).toBe(true);
  fireEvent.change(screen.getByPlaceholderText('例如：owner'), { target: { value: 'owner' } });
  fireEvent.change(screen.getByPlaceholderText('输入密码'), { target: { value: 'S23-Pass-123' } });
  fireEvent.click(screen.getByRole('button', { name: '登录 NBot' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('网络不太顺畅，请稍后再试');
  expect(app.unreachableRequests.some((item) => item.pathname === '/api/v1/auth/login' &&
    item.authorization === null)).toBe(true);
  expect(screen.queryByText('A迟到审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();

  // 4) 跨标签切回可达的新服务 B 并用 B 自己的凭据登录；确认前拒收业务帧，确认后合法待办与事件正常呈现。
  window.localStorage.setItem('nbot.apiBaseUrl', serviceB.base);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  await waitFor(() => expect((screen.getByLabelText('云端中枢地址') as HTMLInputElement).value).toBe(serviceB.base));
  fireEvent.click(screen.getByRole('button', { name: '登录 NBot' }));
  await waitFor(() => expect(serviceB.loginCalls).toBe(1));
  const socketB = await app.waitSocket(serviceB.base);
  expect(socketB.authFrame).toEqual({ type: 'auth', token: app.tokenB, attentionProtocol: 1 });
  expect(serviceB.requests.some((item) => item.pathname === '/api/v1/auth/me' &&
    item.authorization === `Bearer ${app.tokenB}`)).toBe(true);
  expect(serviceB.requests.some((item) => item.authorization === `Bearer ${app.tokenA}`)).toBe(false);
  const loginAndConfirmRequests = serviceB.requests.length;
  // 新服务尚未以 ws.connected 确认会话前，业务帧（含缺代际原卡帧）不得进入页面。
  act(() => {
    socketB.serverSend({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'B未确认审批', targetPath: 'src/B-unconfirmed.ts' }) } });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(screen.queryByText('B未确认审批')).toBeNull();
  expect(serviceB.decisionRequests).toBe(0);
  // 新服务以自己的 ws.connected 确认当前会话。
  act(() => {
    socketB.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: serviceB.sid, dataEpoch: serviceB.dataEpoch,
        permissionGeneration: serviceB.permissionGeneration } });
  });
  const dialogB = await openInbox();
  expect(await within(dialogB).findByRole('button', { name: /B服务新审批/ })).toBeInTheDocument();
  expect(within(dialogB).getByRole('button', { name: /B服务新提问/ })).toBeInTheDocument();
  expect(within(dialogB).queryByText(/A服务/)).toBeNull();
  expect(within(dialogB).getByText('2 条待处理')).toBeInTheDocument();
  // 旧服务 B 确认前的迟到帧不再显示；旧服务 A 的旧结清记忆未过滤同 UUID 的 B 待办。
  expect(screen.queryByText('B未确认审批')).toBeNull();

  // 新服务确认后的合法实时事件正常呈现。
  const newEvent: CodeAttentionEventDto = {
    id: '10000000-0000-4000-8000-000000000099', sessionId: ids.session, kind: 'approval',
    title: 'B服务新到审批', sourceId: ids.approval, occurredAt, readAt: null, ignoredAt: null,
  };
  serviceB.pendingEvents = [...serviceB.pendingEvents, newEvent];
  serviceB.revision += 1n;
  act(() => {
    socketB.serverSend({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: String(serviceB.revision), affectedIds: [], refetchAll: true,
        dataEpoch: serviceB.dataEpoch, permissionGeneration: serviceB.permissionGeneration } });
  });
  expect(await within(dialogB).findByRole('button', { name: /B服务新到审批/ })).toBeInTheDocument();

  // 5) 新代写只落到合法当前归属 B；旧 A 保持原状，零访问/批次写。
  fireEvent.click(within(dialogB).getByRole('button', { name: /B服务新审批/ }));
  await waitForWorkbenchReady();
  fireEvent.click(await screen.findByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(serviceB.decisionRequests).toBe(1);
  expect(serviceA.decisionRequests).toBe(1);
  expect(serviceB.approval.status).toBe('approved');
  await openPendingFromInbox(/^B服务新提问/);
  await answerPendingQuestionThroughUi();
  expect(serviceB.answerRequests).toBe(1);
  expect(serviceA.answerRequests).toBe(0);
  const decisionRequest = serviceB.requests.find((item) => item.pathname.endsWith('/decision') && item.method === 'POST');
  expect(decisionRequest?.rawUrl.startsWith(serviceB.base)).toBe(true);
  expect(decisionRequest?.authorization).toBe(`Bearer ${app.tokenB}`);
  expect(serviceA.requests.length).toBe(aRequestsAfterSwitch);
  expect(serviceA.requests.every((item) => item.authorization !== `Bearer ${app.tokenB}`)).toBe(true);
  expect(serviceB.requests.every((item) => item.authorization !== `Bearer ${app.tokenA}`)).toBe(true);
  expect(serviceA.visitsRequests).toBe(0);
  expect(serviceA.batchRequests).toBe(0);
  expect(serviceB.visitsRequests).toBe(0);
  expect(serviceB.batchRequests).toBe(0);
  expect(serviceB.requests.length).toBeGreaterThan(loginAndConfirmRequests);
  // 新服务确认后旧服务迟到帧仍不得回流。
  act(() => {
    oldSocketHandler?.({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: makeApproval({ commandText: 'A确认后迟到审批' }) } }) } as MessageEvent);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText('A确认后迟到审批')).toBeNull();
  expect(screen.queryByText('A服务旧审批命令')).toBeNull();
});

// S23：权限代、数据代、服务地址变化以及旧代在途响应都不能进入新代缓存。
it('rotates on permissionGeneration, dataEpoch and service address changes and drops old responses', async () => {
  const app = createHarness();
  app.reconnect();
  await openInbox();
  await settleApprovalThroughUi();
  await settleQuestionThroughUi();

  // 权限代变化：换新代清结清记忆，恢复的同 UUID 待办可再次打开。
  app.restorePending();
  app.setContext({ permissionGeneration: '1000002' });
  app.reconnect({ permissionGeneration: '1000002' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(2);

  // 数据代变化：收件箱 HTTP 响应携带新数据代时同样换代并清旧结清记忆。
  app.restorePending();
  app.setContext({ dataEpoch: 'epoch-2' });
  const dialog = await openInbox();
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '批准执行' })).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(app.decisionRequests).toBe(3);

  // 旧代在途响应晚到不得覆盖新代页面。
  app.restorePending();
  const releaseOld = app.holdNextOrdinaryApprovalRead();
  app.emit({ type: 'code.attention.changed', timestamp: occurredAt,
    payload: { revision: '50', affectedIds: [], refetchAll: false, dataEpoch: 'epoch-2' } });
  await waitFor(() => expect(app.approvalReadCalls).toBeGreaterThan(0));
  await app.reLogin({ sid: 'sid-epoch-4', dataEpoch: 'epoch-4', permissionGeneration: '1000003' });
  app.reconnect({ sid: 'sid-epoch-4', dataEpoch: 'epoch-4', permissionGeneration: '1000003' });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument());
  await act(async () => {
    releaseOld({ items: [makeApproval({ status: 'approved', cardClass: 'history', commandText: '旧代迟到审批' })] });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.getByRole('button', { name: '批准执行' })).toBeInTheDocument();
  expect(screen.queryByText('旧代迟到审批')).toBeNull();

  // 服务地址变化：同步停用旧会话/连接并清缓存，旧服务凭据不得发往新地址；新服务需以自身凭据确认会话。
  app.restorePending();
  const oldToken = app.currentToken();
  window.localStorage.setItem('nbot.apiBaseUrl', 'https://s23-restore.example');
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  await waitFor(() => expect(app.requests.some((item) => item.rawUrl.startsWith('https://s23-restore.example/'))).toBe(true));
  const newBaseRequests = app.requests.filter((item) => item.rawUrl.startsWith('https://s23-restore.example/'));
  expect(newBaseRequests.every((item) => item.authorization === null)).toBe(true);
  expect(newBaseRequests.some((item) => item.authorization === `Bearer ${oldToken}`)).toBe(false);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();

  // 换号后旧主人原卡与结清记忆不进入新账号页面。
  app.logout();
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  await app.reLogin({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001', user: otherOwner });
  app.reconnect({ sid: 'sid-other', dataEpoch: 'epoch-other', permissionGeneration: '1000001' });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(screen.queryByText(/node scripts\/s23-restored\.mjs/)).toBeNull();
});

// S23 第 19 轮（M2-BIZ-30）：新登录 getMe 暂态失败期间握手可用但业务帧不进入页面，恢复确认后正常收帧。
it('keeps business frames gated when getMe transiently fails and receives after confirmation', async () => {
  const app = createHarness({ meFailures: 1 });
  await waitFor(() => expect(app.socketOnMessage(0)).toBeTypeOf('function'));
  expect(app.meCalls).toBe(1);
  expect(app.socketSent(0).some((line) => (JSON.parse(line) as { type?: string }).type === 'auth')).toBe(true);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^恢复审批/ }));
  await waitForWorkbenchReady();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  const onMessage = app.socketOnMessage(0)!;
  const sourceBefore = app.sourceRequests.length;
  act(() => {
    onMessage({ data: JSON.stringify({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: 'sid-epoch-1', dataEpoch: 'epoch-1', permissionGeneration: '1000001' } }) } as MessageEvent);
    onMessage({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: { id: ids.approval, codeSessionId: ids.session } } }) } as MessageEvent);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(app.sourceRequests.length).toBe(sourceBefore);

  // getMe 按既有退避重试成功，此前暂存的 ws.connected 放行；随后业务帧正常进入页面。
  await waitFor(() => expect(app.meCalls).toBeGreaterThanOrEqual(2), { timeout: 2500 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  const afterConfirm = app.sourceRequests.length;
  act(() => {
    onMessage({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: { id: ids.approval, codeSessionId: ids.session } } }) } as MessageEvent);
  });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(afterConfirm));

  // 已确认同服务普通重连不需要再次 getMe，业务帧仍正常接收。
  const meAfterConfirm = app.meCalls;
  const reconnectBaseline = app.sourceRequests.length;
  act(() => {
    onMessage({ data: JSON.stringify({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: 'sid-epoch-1', dataEpoch: 'epoch-1', permissionGeneration: '1000001' } }) } as MessageEvent);
    onMessage({ data: JSON.stringify({ type: 'code.approval.requested', timestamp: occurredAt,
      payload: { approval: { id: ids.approval, codeSessionId: ids.session } } }) } as MessageEvent);
  });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(reconnectBaseline));
  expect(app.meCalls).toBe(meAfterConfirm);
});

// S23 第 20 轮（M2-ENG-34）：B 登录先落盘、旧标签随后处理切服通知时不得删掉 B 的有效持久登录。
it('preserves a newer service login when an old tab processes a delayed service-change notification', async () => {
  const app = createDualServiceHarness();
  const socketA = await app.waitSocket(app.serviceA.base);
  await waitFor(() => expect(app.serviceA.requests.some((item) => item.pathname === '/api/v1/auth/me')).toBe(true));
  const sessionB = sessionFor(app.serviceB.sid, app.serviceB.dataEpoch, owner, app.serviceB.base);
  const seededB = seedIdbSession(
    app.serviceB.base, sessionB, app.serviceB.sid, app.serviceB.dataEpoch, 0, 'login-svc-b-1',
  );
  window.localStorage.setItem('nbot.apiBaseUrl', app.serviceB.base);
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'nbot.apiBaseUrl' })); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(socketA.closedWith).toBe(1000);
  const afterSwitch = readIdbSession(app.serviceB.base);
  expect(afterSwitch.selection?.apiBase).toBe(app.serviceB.base);
  expect(afterSwitch.pointer?.loginInstanceId).toBe(seededB.loginInstanceId);
  expect(afterSwitch.session?.accessToken).toBe(sessionB.accessToken);
  expect(afterSwitch.tombstone).toBeNull();
  expect(app.serviceB.requests.every((item) => item.authorization !== `Bearer ${app.tokenA}`)).toBe(true);

  // 模拟刷新/新开标签：IndexedDB 中的 B 登录仍然有效。
  app.unmount();
  function PersistedSessionProbe() {
    const { user, accessToken, logout } = useAuth();
    return (
      <div>
        <span data-testid="persisted-session">{user ? `${user.id}:${accessToken}` : 'none'}</span>
        <button type="button" onClick={() => logout()}>退出登录</button>
      </div>
    );
  }
  render(<AuthProvider disableAutoWs><PersistedSessionProbe /></AuthProvider>);
  expect(await screen.findByTestId('persisted-session')).toHaveTextContent(`${owner.id}:${sessionB.accessToken}`);
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await waitFor(() => {
    const afterLogout = readIdbSession(app.serviceB.base);
    expect(afterLogout.session).toBeNull();
    expect(__idb.stores.tombstones.get(JSON.stringify([app.serviceB.base, seededB.loginInstanceId]))).toBeTruthy();
  });
  expect(screen.getByTestId('persisted-session')).toHaveTextContent('none');
});

// S23 第 19 轮（M2-BIZ-27/M2-ENG-31）：跨标签地址已落盘但 storage 通知未处理时，收件箱定时刷新必须 fail closed。
it('fails closed for inbox timer refresh when another tab changed the address before storage notification', async () => {
  const app = createDualServiceHarness();
  const socketA = await app.waitSocket(app.serviceA.base);
  await waitFor(() => expect(app.serviceA.requests.some((item) => item.pathname === '/api/v1/auth/me')).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  act(() => {
    socketA.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: app.serviceA.sid, dataEpoch: app.serviceA.dataEpoch,
        permissionGeneration: app.serviceA.permissionGeneration } });
  });
  await openInbox();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  const aBefore = app.serviceA.requests.length;
  const bBefore = app.serviceB.requests.length;
  act(() => {
    socketA.serverSend({ type: 'code.attention.changed', timestamp: occurredAt,
      payload: { revision: '777', affectedIds: [], refetchAll: true, dataEpoch: app.serviceA.dataEpoch } });
  });
  // 另一标签已写入新地址，本标签尚未收到 storage 通知；定时刷新到期时必须拒绝携带旧凭据。
  window.localStorage.setItem('nbot.apiBaseUrl', app.serviceB.base);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(app.serviceA.requests.length).toBe(aBefore);
  const bAfter = app.serviceB.requests.slice(bBefore);
  expect(bAfter.every((item) => item.authorization === null)).toBe(true);
  expect(app.serviceB.requests.every((item) => item.authorization !== `Bearer ${app.tokenA}`)).toBe(true);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();
});

// S23 第 19 轮（M2-BIZ-27/M2-ENG-31）：用户在延迟通知窗口主动刷新收件箱时同样拒绝把旧凭据发往新地址。
it('fails closed when user refreshes inbox after another tab changed the address before storage notification', async () => {
  const app = createDualServiceHarness();
  const socketA = await app.waitSocket(app.serviceA.base);
  await waitFor(() => expect(app.serviceA.requests.some((item) => item.pathname === '/api/v1/auth/me')).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  act(() => {
    socketA.serverSend({ type: 'ws.connected', timestamp: occurredAt,
      payload: { userId: owner.id, role: owner.role, sid: app.serviceA.sid, dataEpoch: app.serviceA.dataEpoch,
        permissionGeneration: app.serviceA.permissionGeneration } });
  });
  const dialog = await openInbox();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  const aBefore = app.serviceA.requests.length;
  const bBefore = app.serviceB.requests.length;
  window.localStorage.setItem('nbot.apiBaseUrl', app.serviceB.base);
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
  expect(app.serviceA.requests.length).toBe(aBefore);
  const bAfter = app.serviceB.requests.slice(bBefore);
  expect(bAfter.every((item) => item.authorization === null)).toBe(true);
  expect(app.serviceB.requests.every((item) => item.authorization !== `Bearer ${app.tokenA}`)).toBe(true);
  expect(window.localStorage.getItem('nbot.auth.session')).toBeNull();
});

// S23 第 19 轮（M2-BIZ-27/M2-ENG-31）：通用请求、显式授权头、PDF 上传与主动登出在凭据归属失配时拒绝发送。
it('fails closed for generic requests, explicit headers, PDF upload and logout when credential ownership mismatches', async () => {
  const baseA = 'http://svc-a.s23.test';
  const baseB = 'http://svc-b.s23.test';
  const fetchCalls: Array<{ url: string; method: string; auth: string | null; body: string | null }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    fetchCalls.push({
      url: String(input),
      method: (init?.method ?? 'GET').toUpperCase(),
      auth: new Headers(init?.headers).get('Authorization'),
      body: init?.body ? String(init.body) : null,
    });
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const makeState = (base: string) => {
    const ownership: CredentialOwnership = {
      apiBase: base, serviceGeneration: getApiBaseGeneration(), sessionGeneration: 1,
      token: 'token-a', refreshToken: 'refresh-a',
    };
    const state = {
      token: 'token-a' as string | null,
      refresh: 'refresh-a' as string | null,
      generation: 1,
      ownership: ownership as CredentialOwnership | null,
    };
    let invalidations = 0;
    const client = new NBotApiClient({
      getAccessToken: () => state.token,
      getRefreshToken: () => state.refresh,
      getSessionGeneration: () => state.generation,
      getCredentialOwnership: () => state.ownership,
      onCredentialOwnershipInvalid: () => {
        invalidations += 1;
        state.ownership = null;
        state.token = null;
        state.refresh = null;
      },
      onTokensRefreshed: () => undefined,
      onAuthRevoked: () => undefined,
      onForbidden: () => undefined,
    });
    return { client, state, get invalidations() { return invalidations; } };
  };

  // 同服务请求正常发送；地址已落盘但通知未处理时，通用请求不向新地址发送旧 Bearer 并清除旧归属。
  setApiBaseUrl(baseA);
  const first = makeState(baseA);
  await expect(first.client.request('/api/v1/ping')).resolves.toEqual({});
  expect(fetchCalls.at(-1)?.url).toBe(`${baseA}/api/v1/ping`);
  expect(fetchCalls.at(-1)?.auth).toBe('Bearer token-a');
  const beforeMismatch = fetchCalls.length;
  window.localStorage.setItem('nbot.apiBaseUrl', baseB);
  await expect(first.client.request('/api/v1/ping')).rejects.toMatchObject({ status: 401 });
  expect(first.invalidations).toBe(1);
  expect(fetchCalls.length).toBe(beforeMismatch);
  expect(fetchCalls.every((item) => !item.url.startsWith(baseB))).toBe(true);

  // 显式授权头必须与当前凭据归属一致；旧令牌显式头被拒绝，同归属头正常发送。
  setApiBaseUrl(baseA);
  const second = makeState(baseA);
  const beforeExplicit = fetchCalls.length;
  await expect(second.client.request('/api/v1/backups/restore', {
    method: 'POST', body: '{}', skipRefresh: true, headers: { Authorization: 'Bearer old-token' },
  })).rejects.toMatchObject({ status: 401 });
  expect(fetchCalls.length).toBe(beforeExplicit);
  await expect(second.client.request('/api/v1/backups/restore', {
    method: 'POST', body: '{}', skipRefresh: true, headers: { Authorization: 'Bearer token-a' },
  })).resolves.toEqual({});
  expect(fetchCalls.at(-1)?.url).toBe(`${baseA}/api/v1/backups/restore`);
  expect(fetchCalls.at(-1)?.auth).toBe('Bearer token-a');

  // PDF 共享上传：地址失配时在构造 XHR 前拒绝；同服务上传仍携带当前凭据发往原地址。
  class FakeXhr {
    static instances: FakeXhr[] = [];
    upload: { onprogress: ((event: ProgressEvent) => void) | null; onload: (() => void) | null } = {
      onprogress: null, onload: null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    responseType = '';
    timeout = 0;
    status = 0;
    response: unknown = null;
    method = '';
    url = '';
    headers: Record<string, string> = {};
    sent = false;
    constructor() { FakeXhr.instances.push(this); }
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    abort() { this.onabort?.(); }
    send() {
      this.sent = true;
      queueMicrotask(() => {
        this.status = 200;
        this.response = { ok: true, data: {} };
        this.onload?.();
      });
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXhr as unknown as typeof XMLHttpRequest);
  setApiBaseUrl(baseA);
  const pdfMismatch = makeState(baseA);
  window.localStorage.setItem('nbot.apiBaseUrl', baseB);
  const xhrBefore = FakeXhr.instances.length;
  await expect(pdfMismatch.client.uploadChatPdfDraft('conv-1', 'draft-1', new File(['pdf'], 'a.pdf'), {
    signal: new AbortController().signal, onProgress: () => undefined, onUploaded: () => undefined,
  })).rejects.toMatchObject({ status: 401 });
  expect(FakeXhr.instances.length).toBe(xhrBefore);
  expect(pdfMismatch.invalidations).toBe(1);
  setApiBaseUrl(baseA);
  const pdfPositive = makeState(baseA);
  await expect(pdfPositive.client.uploadChatPdfDraft('conv-1', 'draft-1', new File(['pdf'], 'a.pdf'), {
    signal: new AbortController().signal, onProgress: () => undefined, onUploaded: () => undefined,
  })).resolves.toEqual({});
  const uploaded = FakeXhr.instances.at(-1)!;
  expect(uploaded.url).toBe(`${baseA}/api/v1/conversations/conv-1/pdf-drafts/draft-1`);
  expect(uploaded.headers.Authorization).toBe('Bearer token-a');
  expect(uploaded.sent).toBe(true);

  // 主动登出只允许发往原归属地址；地址失配时拒绝发送，同服务退出仍正常。
  setApiBaseUrl(baseA);
  const logoutMismatch = makeState(baseA);
  window.localStorage.setItem('nbot.apiBaseUrl', baseB);
  const beforeLogout = fetchCalls.length;
  await expect(logoutMismatch.client.logoutSession('refresh-a', logoutMismatch.state.ownership!))
    .rejects.toMatchObject({ status: 0, code: 'SERVICE_CHANGED' });
  expect(fetchCalls.length).toBe(beforeLogout);
  setApiBaseUrl(baseA);
  const logoutPositive = makeState(baseA);
  await expect(logoutPositive.client.logoutSession('refresh-a', logoutPositive.state.ownership!)).resolves.toEqual({});
  const logoutCall = fetchCalls.at(-1)!;
  expect(logoutCall.url).toBe(`${baseA}/api/v1/auth/logout`);
  expect(logoutCall.body).toContain('refresh-a');
});

// S23 第 19 轮（M2-BIZ-27）：AuthProvider 主动登出与迟到的跨标签地址切换竞争时不把旧刷新凭据发往新地址。
it('does not send old refresh token to a new address when logout races a delayed storage notification', async () => {
  const app = createHarness();
  await waitFor(() => expect(app.meCalls).toBeGreaterThan(0));
  const before = app.requests.length;
  window.localStorage.setItem('nbot.apiBaseUrl', 'https://svc-b.s23.test');
  app.logout();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  const after = app.requests.slice(before);
  expect(after.some((item) => item.pathname === '/api/v1/auth/logout')).toBe(false);
  expect(after.filter((item) => item.rawUrl.startsWith('https://svc-b.s23.test'))
    .every((item) => item.authorization === null)).toBe(true);
  expect(await screen.findByRole('button', { name: /登录 NBot/ })).toBeInTheDocument();
});

// S23 第 19 轮（M2-ENG-35）：超时、外部中止与切服取消必须覆盖响应体完整读完。
it('keeps timeout, external abort and in-flight registration active until response body completes', async () => {
  const baseA = 'http://svc-a.s23.test';
  const baseB = 'http://svc-b.s23.test';
  setApiBaseUrl(baseA);
  const signals: AbortSignal[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const signal = init?.signal as AbortSignal;
    signals.push(signal);
    return {
      ok: true,
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    } as unknown as Response;
  });
  const makeClient = () => {
    const ownership: CredentialOwnership = {
      apiBase: baseA, serviceGeneration: getApiBaseGeneration(), sessionGeneration: 1,
      token: 'token-a', refreshToken: 'refresh-a',
    };
    const state = { token: 'token-a' as string | null, ownership: ownership as CredentialOwnership | null };
    return new NBotApiClient({
      getAccessToken: () => state.token,
      getRefreshToken: () => 'refresh-a',
      getSessionGeneration: () => 1,
      getCredentialOwnership: () => state.ownership,
      onCredentialOwnershipInvalid: () => { state.token = null; state.ownership = null; },
      onTokensRefreshed: () => undefined,
    });
  };

  const timeoutClient = makeClient();
  await expect(timeoutClient.request('/api/v1/auth/me', { timeoutMs: 25 }))
    .rejects.toMatchObject({ status: 0 });
  expect(signals[0]?.aborted).toBe(true);

  const abortClient = makeClient();
  const controller = new AbortController();
  const pendingAbort = abortClient.request('/api/v1/auth/me', { signal: controller.signal, timeoutMs: 5000 });
  await waitFor(() => expect(signals.length).toBe(2));
  controller.abort();
  await expect(pendingAbort).rejects.toMatchObject({ status: 0 });
  expect(signals[1]?.aborted).toBe(true);

  const switchClient = makeClient();
  const pendingSwitch = switchClient.request('/api/v1/auth/me', { timeoutMs: 5000 });
  await waitFor(() => expect(signals.length).toBe(3));
  setApiBaseUrl(baseB);
  switchClient.resetForServiceChange();
  await expect(pendingSwitch).rejects.toMatchObject({ status: 0, code: 'SERVICE_CHANGED' });
  expect(signals[2]?.aborted).toBe(true);
});

// S23 第 19 轮（M2-BIZ-31/M2-ENG-35）：旧服务慢正文续期收尾不得清空新服务在途续期，B 后续 401 仍合并为一次刷新。
it('keeps new-service refresh merged when old-service refresh body finishes late', async () => {
  const baseA = 'http://svc-a.s23.test';
  const baseB = 'http://svc-b.s23.test';
  setApiBaseUrl(baseA);
  const serviceGenA = getApiBaseGeneration();
  const state: {
    token: string | null;
    refresh: string | null;
    generation: number;
    ownership: CredentialOwnership | null;
  } = {
    token: 'token-a',
    refresh: 'refresh-a',
    generation: 1,
    ownership: {
      apiBase: baseA, serviceGeneration: serviceGenA, sessionGeneration: 1,
      token: 'token-a', refreshToken: 'refresh-a', loginInstanceId: 'login-a',
      userId: owner.id, role: owner.role, sid: null, dataEpoch: null, credentialRevision: 1,
    },
  };
  let aRefreshSignal: AbortSignal | undefined;
  let aRefreshResolve!: (value: unknown) => void;
  let bRefreshSignal: AbortSignal | undefined;
  let bRefreshResolve!: (value: unknown) => void;
  const refreshCalls: Array<{ base: string; auth: string | null; body: Record<string, unknown> }> = [];
  const calls: Array<{ base: string; path: string; auth: string | null }> = [];
  const okJson = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const unauthorized = () => new Response(JSON.stringify({
    ok: false, error: { code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期' },
  }), { status: 401, headers: { 'content-type': 'application/json' } });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const raw = String(input);
    const base = raw.startsWith(baseA) ? baseA : raw.startsWith(baseB) ? baseB : 'unknown';
    const url = new URL(raw);
    const auth = new Headers(init?.headers).get('Authorization');
    calls.push({ base, path: url.pathname, auth });
    if (url.pathname === '/api/v1/auth/refresh') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      refreshCalls.push({ base, auth, body });
      return {
        ok: true,
        status: 200,
        json: () => new Promise((resolve) => {
          if (base === baseA) {
            aRefreshSignal = init?.signal as AbortSignal | undefined;
            aRefreshResolve = resolve;
          } else {
            bRefreshSignal = init?.signal as AbortSignal | undefined;
            bRefreshResolve = resolve;
          }
        }),
      } as unknown as Response;
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      const expected = base === baseA ? 'Bearer test-token-a2' : 'Bearer test-token-b2';
      if (auth === expected) {
        return okJson({ revision: '1', quiet: false, counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 } });
      }
      return unauthorized();
    }
    return okJson({});
  });
  const client = new NBotApiClient({
    getAccessToken: () => state.token,
    getRefreshToken: () => state.refresh,
    getSessionGeneration: () => state.generation,
    getCredentialOwnership: () => state.ownership,
    onCredentialOwnershipInvalid: () => { state.token = null; state.ownership = null; },
    onTokensRefreshed: (envelope) => {
      const next = envelope.auth;
      state.token = next.accessToken;
      state.refresh = next.refreshToken;
      state.generation += 1;
      if (state.ownership) {
        state.ownership = {
          ...state.ownership,
          token: next.accessToken,
          refreshToken: next.refreshToken,
          sessionGeneration: state.generation,
        };
      }
    },
  });

  const requestA = client.request('/api/v1/code/attention/counts');
  await waitFor(() => expect(refreshCalls.length).toBe(1));
  expect(refreshCalls[0]?.base).toBe(baseA);

  setApiBaseUrl(baseB);
  const serviceGenB = getApiBaseGeneration();
  state.token = 'token-b';
  state.refresh = 'refresh-b';
  state.generation = 2;
  state.ownership = {
    apiBase: baseB, serviceGeneration: serviceGenB, sessionGeneration: 2,
    token: 'token-b', refreshToken: 'refresh-b', loginInstanceId: 'login-b',
    userId: owner.id, role: owner.role, sid: null, dataEpoch: null, credentialRevision: 1,
  };
  client.resetForServiceChange();
  expect(aRefreshSignal?.aborted).toBe(true);

  const requestB1 = client.request('/api/v1/code/attention/counts');
  await waitFor(() => expect(refreshCalls.filter((item) => item.base === baseB).length).toBe(1));
  // A 的旧续期在 B 已安装首个在途续期之后才结束。
  aRefreshResolve({ ok: true, data: { accessToken: 'test-token-a2', refreshToken: 'refresh-a2', user: owner } });
  await expect(requestA).rejects.toMatchObject({ status: 0, code: 'SERVICE_CHANGED' });
  expect(state.token).toBe('token-b');

  const requestB2 = client.request('/api/v1/code/attention/counts');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(refreshCalls.filter((item) => item.base === baseB).length).toBe(1);

  bRefreshResolve({ ok: true, data: { accessToken: 'test-token-b2', refreshToken: 'refresh-b2', user: owner } });
  const [resultB1, resultB2] = await Promise.all([requestB1, requestB2]);
  expect(resultB1).toMatchObject({ revision: '1' });
  expect(resultB2).toMatchObject({ revision: '1' });
  expect(state.token).toBe('test-token-b2');
  expect(state.ownership?.token).toBe('test-token-b2');
  expect(bRefreshSignal?.aborted).toBe(false);
  expect(calls.some((item) => item.base === baseB && item.path === '/api/v1/code/attention/counts' &&
    item.auth === 'Bearer test-token-b2')).toBe(true);
  expect(calls.some((item) => item.base === baseB && item.auth === 'Bearer token-a')).toBe(false);
});


function SessionProbe({
  onAuth,
}: {
  onAuth?: (auth: ReturnType<typeof useAuth>) => void;
}) {
  const auth = useAuth();
  useEffect(() => { onAuth?.(auth); }, [auth, onAuth]);
  return (
    <div>
      <span data-testid="probe-user">{auth.user?.id ?? 'none'}</span>
      <span data-testid="probe-login">{auth.loginInstanceId ?? ''}</span>
      <span data-testid="probe-token">{auth.accessToken ?? ''}</span>
      <span data-testid="probe-revision">{auth.credentialRevision}</span>
      <span data-testid="probe-hydrating">{String(auth.authHydrating)}</span>
      <span data-testid="probe-error">{auth.authStorageError ?? ''}</span>
      <span data-testid="probe-ws">{auth.wsConnectionState}</span>
      <button type="button" onClick={() => auth.logout()}>退出登录</button>
    </div>
  );
}

// S23 第 20 轮：缺显式 apiBase、缺令牌、无效账号/角色与旧共享键（无 apiBase 或同址）均 fail closed 回登录。
it('fails closed for legacy shared keys and malformed initial sessions without credential binding', async () => {
  const invalidSessions = [
    { accessToken: 'token', refreshToken: 'refresh', user: owner },
    { accessToken: '', refreshToken: 'refresh', user: owner, apiBase: '' },
    { accessToken: 'token', refreshToken: '', user: owner, apiBase: '' },
    { accessToken: 'token', refreshToken: 'refresh', user: { ...owner, id: '' }, apiBase: '' },
    { accessToken: 'token', refreshToken: 'refresh', user: owner, apiBase: 'https://other-svc.s23.test' },
  ];
  for (const candidate of invalidSessions) {
    const rendered = render(
      <AuthProvider disableAutoWs initialSession={candidate as never}>
        <SessionProbe />
      </AuthProvider>,
    );
    expect(await screen.findByTestId('probe-user')).toHaveTextContent('none');
    expect(screen.getByTestId('probe-login')).toHaveTextContent('');
    expect(screen.getByTestId('probe-token')).toHaveTextContent('');
    rendered.unmount();
  }

  window.localStorage.setItem('nbot.apiBaseUrl', '');
  const legacyWithoutBase = JSON.stringify({
    user: owner, accessToken: 'legacy-token', refreshToken: 'legacy-refresh',
  });
  window.localStorage.setItem('nbot.auth.session', legacyWithoutBase);
  const first = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(window.localStorage.getItem('nbot.auth.session')).toBe(legacyWithoutBase);
  first.unmount();

  const legacySameAddress = JSON.stringify({
    user: owner, accessToken: 'legacy-token', refreshToken: 'legacy-refresh', apiBase: '',
  });
  window.localStorage.setItem('nbot.auth.session', legacySameAddress);
  const second = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(window.localStorage.getItem('nbot.auth.session')).toBe(legacySameAddress);
  second.unmount();

  window.localStorage.setItem('nbot.auth.session', '{broken-json');
  const third = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  third.unmount();
});

// S23 第 20 轮：IndexedDB 打开失败、阻塞超时、事务中止/超时与不可用均有界结束并保守关闭持久登录。
it('bounds IndexedDB open failures, blocked wait, transaction abort and transaction timeout', async () => {
  const renderFresh = async (mode: FakeIdbMode | 'unavailable') => {
    vi.resetModules();
    __idb.reset();
    if (mode === 'unavailable') {
      vi.stubGlobal('indexedDB', undefined);
    } else {
      __idb.mode = mode;
      __idb.install();
    }
    const fresh = await import('../src/context/AuthContext');
    const Provider = fresh.AuthProvider;
    function FreshProbe() {
      const auth = fresh.useAuth();
      return (
        <div>
          <span data-testid="fresh-user">{auth.user?.id ?? 'none'}</span>
          <span data-testid="fresh-hydrating">{String(auth.authHydrating)}</span>
          <span data-testid="fresh-error">{auth.authStorageError ?? ''}</span>
        </div>
      );
    }
    return render(<Provider disableAutoWs><FreshProbe /></Provider>);
  };

  const openFailed = await renderFresh('open_error');
  await waitFor(() => expect(screen.getByTestId('fresh-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('fresh-error')).toHaveTextContent('持久会话存储打开失败');
  expect(screen.getByTestId('fresh-user')).toHaveTextContent('none');
  openFailed.unmount();

  const aborted = await renderFresh('tx_abort');
  await waitFor(() => expect(screen.getByTestId('fresh-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('fresh-error').textContent).toMatch(/持久会话事务/);
  expect(screen.getByTestId('fresh-user')).toHaveTextContent('none');
  aborted.unmount();

  const blocked = await renderFresh('blocked');
  await waitFor(() => expect(screen.getByTestId('fresh-hydrating')).toHaveTextContent('false'), { timeout: 4500 });
  expect(screen.getByTestId('fresh-error')).toHaveTextContent('持久会话存储打开超时或被其他标签页占用');
  expect(screen.getByTestId('fresh-user')).toHaveTextContent('none');
  const closesBefore = __idb.closeCount;
  __idb.pendingBlocked?.();
  await waitFor(() => expect(__idb.closeCount).toBeGreaterThan(closesBefore));
  blocked.unmount();

  const abortsBefore = __idb.abortCount;
  const hung = await renderFresh('tx_hang');
  await waitFor(() => expect(screen.getByTestId('fresh-hydrating')).toHaveTextContent('false'), { timeout: 4500 });
  expect(screen.getByTestId('fresh-error')).toHaveTextContent('持久会话事务超时');
  expect(screen.getByTestId('fresh-user')).toHaveTextContent('none');
  expect(__idb.abortCount).toBeGreaterThan(abortsBefore);
  hung.unmount();

  const unavailable = await renderFresh('unavailable');
  await waitFor(() => expect(screen.getByTestId('fresh-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('fresh-user')).toHaveTextContent('none');
  expect(screen.getByTestId('fresh-error')).toHaveTextContent('当前环境不支持持久会话存储');
  unavailable.unmount();
});

// S23 第 20 轮：同址旧实例清理不删另一标签先提交的新实例；新实例独立恢复与退出。
it('keeps a newer same-address login when the old instance cleans up and restores the new instance', async () => {
  const oldSession = sessionFor('sid-same-addr-old', 'epoch-same-addr', owner, '');
  seedIdbSession('', oldSession, 'sid-same-addr-old', 'epoch-same-addr', 0, 'login-old-1');
  const first = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-login')).toHaveTextContent('login-old-1'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent(owner.id);

  const newSession = sessionFor('sid-same-addr-new', 'epoch-same-addr', owner, '');
  seedIdbSession('', newSession, 'sid-same-addr-new', 'epoch-same-addr', 0, 'login-new-2');
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await waitFor(() => {
    expect(__idb.stores.tombstones.get(JSON.stringify(['', 'login-old-1']))).toBeTruthy();
  });
  const preserved = readIdbSession('');
  expect(preserved.pointer?.loginInstanceId).toBe('login-new-2');
  expect(preserved.session?.accessToken).toBe(newSession.accessToken);
  expect(preserved.tombstone).toBeNull();
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  first.unmount();

  const second = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-login')).toHaveTextContent('login-new-2'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent(owner.id);
  expect(screen.getByTestId('probe-token')).toHaveTextContent(newSession.accessToken);
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await waitFor(() => {
    expect(__idb.stores.tombstones.get(JSON.stringify(['', 'login-new-2']))).toBeTruthy();
  });
  expect(readIdbSession('').session).toBeNull();
  second.unmount();
});

// S23 第 20 轮：旧续期遇到已提交墓碑返回 revoked，不复活、不写回旧实例。
it('returns revoked for an in-flight refresh that meets a tombstone committed by another tab', async () => {
  const session = sessionFor('sid-tombstone', 'epoch-tombstone', owner, '');
  const seeded = seedIdbSession('', session, 'sid-tombstone', 'epoch-tombstone', 0, 'login-tombstone-1');
  let authRef: ReturnType<typeof useAuth> | null = null;
  const refreshResponses: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.pathname === '/api/v1/auth/me') {
      if (auth === `Bearer ${session.accessToken}`) {
        return new Response(JSON.stringify({ ok: false, error: {
          code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期',
        } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, data: { user: owner } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/v1/auth/refresh') {
      refreshResponses.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ ok: true, data: {
        accessToken: accessTokenFor('sid-tombstone', 'epoch-tombstone', owner),
        refreshToken: 'refresh-new-tombstone', user: owner,
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-login')).toHaveTextContent(seeded.loginInstanceId));
  __idb.stores.tombstones.set(JSON.stringify(['', seeded.loginInstanceId]), {
    id: JSON.stringify(['', seeded.loginInstanceId]), apiBase: '', loginInstanceId: seeded.loginInstanceId,
    revokedAt: new Date().toISOString(), reason: 'another-tab-logout',
  });
  __idb.stores.sessions.delete(JSON.stringify(['', seeded.loginInstanceId]));
  await expect(authRef!.api.getMe()).rejects.toMatchObject({ status: 401 });
  expect(refreshResponses).toHaveLength(1);
  await waitFor(() => expect(screen.getByTestId('probe-user')).toHaveTextContent('none'));
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(__idb.stores.tombstones.get(JSON.stringify(['', seeded.loginInstanceId]))).toBeTruthy();
  expect(__idb.stores.sessions.get(JSON.stringify(['', seeded.loginInstanceId]))).toBeUndefined();
  rendered.unmount();
});

// S23 第 22 轮（M2-BIZ-27 第 5 轮）：撤回失败留下的临时拒绝标记同样拦截续期与初态会话，绝不安装内存态、不发会话广播。
it('returns revoked for a refresh and rejects initial session when a rejected install marker exists', async () => {
  const session = sessionFor('sid-marker-refresh', 'epoch-marker-refresh', owner, '');
  const seeded = seedIdbSession('', session, 'sid-marker-refresh', 'epoch-marker-refresh', 0, 'login-marker-refresh-1');
  const markerKey = `nbot.auth.rejected.${seeded.loginInstanceId}`;
  const initialMarkerKey = `nbot.auth.rejected.${session.loginInstanceId}`;
  window.localStorage.setItem(initialMarkerKey, '1');
  const initialRejected = render(
    <AuthProvider disableAutoWs initialSession={session as never}>
      <SessionProbe />
    </AuthProvider>,
  );
  expect(await screen.findByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  initialRejected.unmount();
  window.localStorage.removeItem(initialMarkerKey);

  const signals: Array<{ type?: string }> = [];
  class SignalChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(public readonly name: string) { /* noop */ }
    postMessage(message: { type?: string }): void { signals.push(message); }
    close(): void { /* noop */ }
  }
  vi.stubGlobal('BroadcastChannel', SignalChannel);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const refreshResponses: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.pathname === '/api/v1/auth/me') {
      if (auth === `Bearer ${session.accessToken}`) {
        return new Response(JSON.stringify({ ok: false, error: {
          code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期',
        } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, data: { user: owner } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/v1/auth/refresh') {
      refreshResponses.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ ok: true, data: {
        accessToken: accessTokenFor('sid-marker-refresh', 'epoch-marker-refresh', owner),
        refreshToken: 'refresh-new-marker-refresh', user: owner,
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  window.localStorage.removeItem(markerKey);
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-login')).toHaveTextContent(seeded.loginInstanceId));
  window.localStorage.setItem(markerKey, '1');
  await expect(authRef!.api.getMe()).rejects.toMatchObject({ status: 401 });
  expect(refreshResponses).toHaveLength(1);
  await waitFor(() => expect(screen.getByTestId('probe-user')).toHaveTextContent('none'));
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(signals.some((item) => item.type === 'session')).toBe(false);
  expect(window.localStorage.getItem(markerKey)).toBe('1');
  expect(readIdbSession('').session?.credentialRevision).toBe(1);
  rendered.unmount();
});

// S23 第 20 轮：同一登录并发续期若另一标签先推进版本，迟到方核验复用已提交后代而不写回旧令牌。
it('reuses the committed descendant when a concurrent refresh advances credentialRevision first', async () => {
  vi.stubGlobal('BroadcastChannel', undefined);
  const session1 = sessionFor('sid-reuse', 'epoch-reuse', owner, '');
  const seeded = seedIdbSession('', session1, 'sid-reuse', 'epoch-reuse', getApiBaseGeneration(), 'login-reuse-1');
  const tokenBase = accessTokenFor('sid-reuse', 'epoch-reuse', owner);
  const token2 = tokenBase.replace(/\.signature$/, '.sig2');
  const token3 = tokenBase.replace(/\.signature$/, '.sig3');
  let refreshCalls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.pathname === '/api/v1/auth/me') {
      if (auth === `Bearer ${session1.accessToken}`) {
        return new Response(JSON.stringify({ ok: false, error: {
          code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '已过期',
        } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, data: { user: owner } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/v1/auth/refresh') {
      refreshCalls += 1;
      return new Response(JSON.stringify({ ok: true, data: {
        accessToken: refreshCalls === 1 ? token2 : token3,
        refreshToken: `refresh-reuse-${refreshCalls}`,
        user: owner,
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  let auth1: ReturnType<typeof useAuth> | null = null;
  let auth2: ReturnType<typeof useAuth> | null = null;
  const first = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { auth1 = auth; }} />
    </AuthProvider>,
  );
  const second = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { auth2 = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => {
    expect(auth1?.loginInstanceId).toBe(seeded.loginInstanceId);
    expect(auth2?.loginInstanceId).toBe(seeded.loginInstanceId);
  });
  expect((auth2 as ReturnType<typeof useAuth> | null)?.accessToken).toBe(session1.accessToken);

  await act(async () => { await auth1!.api.getMe(); });
  await waitFor(() => expect(auth1?.accessToken).toBe(token2));
  expect(readIdbSession('').session?.credentialRevision).toBe(2);

  await act(async () => { await auth2!.api.getMe(); });
  await waitFor(() => expect(auth2?.accessToken).toBe(token2));
  expect(refreshCalls).toBe(2);
  const finalSession = readIdbSession('').session;
  expect(finalSession?.credentialRevision).toBe(2);
  expect(finalSession?.accessToken).toBe(token2);
  first.unmount();
  second.unmount();
});

// S23 第 20 轮：认证响应封套交接期间另一服务已写入选择时，旧封套安装返回 false 且不覆盖 B。
it('rejects a stale auth envelope when another service selection committed before installation', async () => {
  const sessionB = sessionFor('sid-envelope-b', 'epoch-envelope-b', owner, 'http://svc-b.s23.test');
  const seededB = seedIdbSession(
    'http://svc-b.s23.test', sessionB, 'sid-envelope-b', 'epoch-envelope-b', 1, 'login-envelope-b',
  );
  window.localStorage.setItem('nbot.apiBaseUrl', 'http://svc-a.s23.test');
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const sessionA = sessionFor('sid-envelope-a', 'epoch-envelope-a', owner, 'http://svc-a.s23.test');
  const installed = await authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: 'http://svc-a.s23.test', serviceGeneration: getApiBaseGeneration() },
  });
  expect(installed).toBe(false);
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  const preserved = readIdbSession('http://svc-b.s23.test');
  expect(preserved.pointer?.loginInstanceId).toBe(seededB.loginInstanceId);
  expect(preserved.session?.accessToken).toBe(sessionB.accessToken);
  expect(__idb.stores.sessions.get(JSON.stringify(['http://svc-a.s23.test', 'anything']))).toBeUndefined();
  expect(__idb.stores.sessions.size).toBe(1);
  rendered.unmount();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

// S23 第 21 轮（特批定向收口）：初态会话缺绑定字段、非法版本/数据代或令牌损坏时必须 fail closed，零请求零 WS。
it('fails closed for incomplete initial session bindings and damaged tokens with zero requests and zero sockets', async () => {
  const base = sessionFor('sid-neg-init', 'epoch-neg-init', owner, '');
  const missingLogin = { ...base } as Record<string, unknown>;
  delete missingLogin.loginInstanceId;
  const missingRevision = { ...base } as Record<string, unknown>;
  delete missingRevision.credentialRevision;
  const missingSid = { ...base } as Record<string, unknown>;
  delete missingSid.sid;
  const missingEpoch = { ...base } as Record<string, unknown>;
  delete missingEpoch.dataEpoch;
  const invalidSessions: unknown[] = [
    missingLogin,
    { ...base, loginInstanceId: '' },
    missingRevision,
    { ...base, credentialRevision: 0 },
    { ...base, credentialRevision: -1 },
    { ...base, credentialRevision: 1.5 },
    missingSid,
    { ...base, sid: '' },
    missingEpoch,
    { ...base, dataEpoch: '' },
    { ...base, accessToken: `${base.accessToken} ` },
    { ...base, accessToken: 'bad\u0000token' },
    { ...base, accessToken: 'bad token' },
    { ...base, accessToken: 'a.b' },
    { ...base, accessToken: 'a.b.c.d' },
    { ...base, accessToken: 'eyJhbGciOiJIUzI1NiJ9.bm90LWpzb24.sig' },
    { ...base, accessToken: 'W10.e30.sig' },
    { ...base, accessToken: '' },
    { ...base, refreshToken: 'refresh token' },
    { ...base, refreshToken: 'a.b' },
    { ...base, refreshToken: 'eyJhbGciOiJIUzI1NiJ9.bm90LWpzb24.sig' },
    { ...base, refreshToken: '' },
  ];
  let socketCount = 0;
  class TrackingSocket {
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(public readonly url: string) { socketCount += 1; }
    send(): void { /* noop */ }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', TrackingSocket);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    JSON.stringify({ ok: true, data: {} }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  for (const candidate of invalidSessions) {
    const rendered = render(
      <AuthProvider initialSession={candidate as never}>
        <SessionProbe />
      </AuthProvider>,
    );
    expect(await screen.findByTestId('probe-hydrating')).toHaveTextContent('false');
    expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
    expect(screen.getByTestId('probe-login')).toHaveTextContent('');
    expect(screen.getByTestId('probe-token')).toHaveTextContent('');
    expect(screen.getByTestId('probe-error')).toHaveTextContent('');
    rendered.unmount();
  }
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(socketCount).toBe(0);
});

// S23 第 21 轮：字段完整合法的同址初态会话正常安装，并经 getMe 确认后建立 WS 鉴权握手。
it('accepts a complete same-origin initial session with explicit bindings and confirms via getMe and WS', async () => {
  const valid = sessionFor('sid-pos-init', 'epoch-pos-init', owner, '');
  const requests: Array<{ path: string; authorization: string | null }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const authorization = new Headers(init?.headers).get('Authorization');
    requests.push({ path: url.pathname, authorization });
    if (url.pathname === '/api/v1/auth/me') {
      return new Response(JSON.stringify({ ok: true, data: {
        user: owner, sid: 'sid-pos-init', dataEpoch: 'epoch-pos-init', permissionGeneration: '1',
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  class PosSocket {
    static instances: PosSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    sent: string[] = [];
    authFrame: Record<string, unknown> | null = null;
    constructor(public readonly url: string) {
      PosSocket.instances.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
    send(data: string): void {
      this.sent.push(data);
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (parsed.type === 'auth') this.authFrame = parsed;
      } catch { /* ignore */ }
    }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', PosSocket);
  render(
    <AuthProvider initialSession={valid as never}>
      <SessionProbe />
    </AuthProvider>,
  );
  expect(await screen.findByTestId('probe-user')).toHaveTextContent(owner.id);
  expect(screen.getByTestId('probe-login')).toHaveTextContent(valid.loginInstanceId!);
  expect(screen.getByTestId('probe-token')).toHaveTextContent(valid.accessToken);
  expect(screen.getByTestId('probe-error')).toHaveTextContent('');
  await waitFor(() => expect(requests.some((item) =>
    item.path === '/api/v1/auth/me' && item.authorization === `Bearer ${valid.accessToken}`)).toBe(true));
  await waitFor(() => expect(PosSocket.instances.length).toBe(1));
  await waitFor(() => expect(PosSocket.instances[0]!.authFrame).toEqual({
    type: 'auth', token: valid.accessToken, attentionProtocol: 1,
  }));
  expect(screen.getByTestId('probe-ws')).toHaveTextContent('online');
});

// S23 第 22 轮（M2-BIZ-27 第 5 轮）：切服已同步改写本地地址但选择事务尚未提交时，安装事务内同步复核零写入退出，切回 A 重载不恢复。
it('rejects an old-service install with zero writes when local switch published B before transaction commit', async () => {
  const baseA = 'http://svc-tx-sync-recheck-a.s23.test';
  const baseB = 'http://svc-tx-sync-recheck-b.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installGate = deferred();
  const switchGate = deferred();
  let installGated = false;
  let switchGated = false;
  __idb.txStartGate = ({ storeNames, mode }) => {
    const names = [...storeNames];
    if (
      mode === 'readwrite' &&
      names.includes('meta') &&
      names.includes('sessions') &&
      !names.includes('tombstones') &&
      !installGated
    ) {
      installGated = true;
      return installGate.promise;
    }
    if (mode === 'readwrite' && names.length === 1 && names[0] === 'meta' && !switchGated) {
      switchGated = true;
      return switchGate.promise;
    }
    return null;
  };
  const sessionA = sessionFor('sid-tx-sync-recheck', 'epoch-tx-sync-recheck', owner, baseA);
  const installPromise = authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  });
  await waitFor(() => expect(installGated).toBe(true));
  const switchPromise = authRef!.switchServiceBase(baseB);
  expect(getApiBaseUrl()).toBe(baseB);
  await waitFor(() => expect(switchGated).toBe(true));
  // 切服事务仍被阻塞、IndexedDB 选择尚未改写，但本地地址已同步为 B；安装事务内同步复核必须零写入退出。
  installGate.resolve();
  expect(await installPromise).toBe(false);
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-error')).toHaveTextContent('');
  expect(__idb.stores.meta.get('selection')).toBeUndefined();
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.size).toBe(0);
  expect(__idb.stores.tombstones.size).toBe(0);
  expect(rejectedMarkerKeys()).toEqual([]);
  switchGate.resolve();
  const committed = await switchPromise;
  expect(committed?.apiBase).toBe(baseB);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  const back = await authRef!.switchServiceBase(baseA);
  expect(back?.apiBase).toBe(baseA);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseA);
  rendered.unmount();

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    JSON.stringify({ ok: true, data: {} }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  let socketCount = 0;
  class NoSocket {
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(public readonly url: string) { socketCount += 1; }
    send(): void { /* noop */ }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', NoSocket);
  setApiBaseUrl(baseA);
  const restored = render(<AuthProvider><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(socketCount).toBe(0);
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.size).toBe(0);
  restored.unmount();
});

// S23 第 21 轮（M2-BIZ-27）：切服先赢时旧服务登录安装事务读到新选择后零写入返回 false，切回旧服务重载不恢复。
it('rejects an old-service install with zero writes when service switch committed first', async () => {
  const baseA = 'http://svc-switch-first-a.s23.test';
  const baseB = 'http://svc-switch-first-b.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installGate = deferred();
  let installGated = false;
  __idb.txStartGate = ({ storeNames, mode }) => {
    const names = [...storeNames];
    if (
      !installGated &&
      mode === 'readwrite' &&
      names.includes('meta') &&
      names.includes('sessions') &&
      !names.includes('tombstones')
    ) {
      installGated = true;
      return installGate.promise;
    }
    return null;
  };
  const sessionA = sessionFor('sid-switch-first', 'epoch-switch-first', owner, baseA);
  const installPromise = authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  });
  await waitFor(() => expect(installGated).toBe(true));
  const committed = await authRef!.switchServiceBase(baseB);
  expect(committed?.apiBase).toBe(baseB);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  installGate.resolve();
  expect(await installPromise).toBe(false);
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  expect(__idb.stores.sessions.size).toBe(0);
  expect(__idb.stores.tombstones.size).toBe(0);
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  const back = await authRef!.switchServiceBase(baseA);
  expect(back?.apiBase).toBe(baseA);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseA);
  rendered.unmount();

  setApiBaseUrl(baseA);
  const restored = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.size).toBe(0);
  restored.unmount();
});

// S23 第 21 轮（M2-BIZ-27）：安装先提交但本地已同步切到 B 时，必须墓碑回滚刚写入的会话与指针并返回 false，切回 A 重载不复活。
it('revokes a committed install when local switch published B before post-check and never restores it after switching back', async () => {
  const baseA = 'http://svc-install-wins-a.s23.test';
  const baseB = 'http://svc-install-wins-b.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  const signals: Array<{ type?: string; loginInstanceId?: string }> = [];
  class SignalChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(public readonly name: string) { /* noop */ }
    postMessage(message: { type?: string; loginInstanceId?: string }): void { signals.push(message); }
    close(): void { /* noop */ }
  }
  vi.stubGlobal('BroadcastChannel', SignalChannel);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installCommitGate = deferred();
  const installReady = deferred();
  let installGated = false;
  __idb.beforeCommitHook = async (storeNames, mode) => {
    const names = [...storeNames];
    if (
      mode === 'readwrite' &&
      names.includes('meta') &&
      names.includes('sessions') &&
      !names.includes('tombstones') &&
      !installGated
    ) {
      installGated = true;
      installReady.resolve();
      await installCommitGate.promise;
      // 在事务请求全部完成、提交回调触发前发布 B 地址，模拟切服恰好卡在 selReq.onsuccess 与 tx.oncomplete 之间。
      window.localStorage.setItem('nbot.apiBaseUrl', baseB);
    }
  };
  const sessionA = sessionFor('sid-install-wins', 'epoch-install-wins', owner, baseA);
  const installPromise = authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  });
  await installReady.promise;
  installCommitGate.resolve();
  expect(await installPromise).toBe(false);
  expect(getApiBaseUrl()).toBe(baseB);
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-error')).toHaveTextContent('');
  const tombstones = [...__idb.stores.tombstones.values()] as Array<{
    apiBase: string; loginInstanceId: string; reason: string;
  }>;
  expect(tombstones).toHaveLength(1);
  expect(tombstones[0]).toMatchObject({ apiBase: baseA, reason: 'install_rejected_service_changed' });
  expect(tombstones[0]!.loginInstanceId.length).toBeGreaterThan(0);
  expect(__idb.stores.sessions.has(JSON.stringify([baseA, tombstones[0]!.loginInstanceId]))).toBe(false);
  expect(__idb.stores.sessions.size).toBe(0);
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(signals.some((item) => item.type === 'session')).toBe(false);
  expect(window.localStorage.getItem('nbot.auth.signal')).toBeNull();
  expect(window.localStorage.getItem(`nbot.auth.rejected.${tombstones[0]!.loginInstanceId}`)).toBeNull();
  expect(rejectedMarkerKeys()).toEqual([]);
  const committed = await authRef!.switchServiceBase(baseB);
  expect(committed?.apiBase).toBe(baseB);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  const back = await authRef!.switchServiceBase(baseA);
  expect(back?.apiBase).toBe(baseA);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseA);
  rendered.unmount();

  setApiBaseUrl(baseA);
  const restored = render(<AuthProvider disableAutoWs><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.has(JSON.stringify([baseA, tombstones[0]!.loginInstanceId]))).toBe(false);
  expect(__idb.stores.tombstones.has(JSON.stringify([baseA, tombstones[0]!.loginInstanceId]))).toBe(true);
  restored.unmount();
});

// S23 第 22 轮（M2-BIZ-27 第 5 轮）：撤回墓碑事务中止失败后保留临时拒绝标记；恢复存储并切回 A 完整重挂载仍为登录页，冷启惰性写永久墓碑并清标记。
it('keeps rejected install blocked after rollback failure and lazily cleans up on cold start after switching back', async () => {
  const baseA = 'http://svc-rollback-fail-a.s23.test';
  const baseB = 'http://svc-rollback-fail-b.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  const signals: Array<{ type?: string }> = [];
  class SignalChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(public readonly name: string) { /* noop */ }
    postMessage(message: { type?: string }): void { signals.push(message); }
    close(): void { /* noop */ }
  }
  vi.stubGlobal('BroadcastChannel', SignalChannel);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installReady = deferred();
  const installCommitGate = deferred();
  let installGated = false;
  __idb.beforeCommitHook = async (storeNames, mode) => {
    const names = [...storeNames];
    if (mode === 'readwrite' && names.includes('tombstones')) {
      throw new Error('injected tombstone failure');
    }
    if (
      mode === 'readwrite' &&
      names.includes('meta') &&
      names.includes('sessions') &&
      !names.includes('tombstones') &&
      !installGated
    ) {
      installGated = true;
      installReady.resolve();
      await installCommitGate.promise;
      window.localStorage.setItem('nbot.apiBaseUrl', baseB);
    }
  };
  const sessionA = sessionFor('sid-rollback-fail', 'epoch-rollback-fail', owner, baseA);
  const installPromise = authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  });
  await installReady.promise;
  installCommitGate.resolve();
  expect(await installPromise).toBe(false);
  await waitFor(() => expect(screen.getByTestId('probe-error').textContent).toMatch(/持久会话事务/));
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-ws')).toHaveTextContent('offline');
  expect(signals.some((item) => item.type === 'session')).toBe(false);

  const failedRecord = [...__idb.stores.sessions.values()].find(
    (item) => (item as { apiBase?: string }).apiBase === baseA,
  ) as { loginInstanceId: string } | undefined;
  expect(failedRecord).toBeTruthy();
  const failedLoginId = failedRecord!.loginInstanceId;
  const failedKey = JSON.stringify([baseA, failedLoginId]);
  const markerKey = `nbot.auth.rejected.${failedLoginId}`;
  const markerAfterFailure = window.localStorage.getItem(markerKey);
  expect(markerAfterFailure).toBe('1');
  expect((__idb.stores.meta.get(`current:${baseA}`) as { loginInstanceId?: string } | undefined)?.loginInstanceId)
    .toBe(failedLoginId);
  expect(__idb.stores.tombstones.has(failedKey)).toBe(false);

  // 故障恢复后切回 A 并完整重挂载：不得恢复失败登录，冷启命中临时标记后惰性写永久墓碑并清理标记。
  __idb.beforeCommitHook = null;
  const committedB = await authRef!.switchServiceBase(baseB);
  expect(committedB?.apiBase).toBe(baseB);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  const back = await authRef!.switchServiceBase(baseA);
  expect(back?.apiBase).toBe(baseA);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseA);
  rendered.unmount();

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    JSON.stringify({ ok: true, data: { user: owner, sid: 'sid-rollback-fail', dataEpoch: 'epoch-rollback-fail', permissionGeneration: '1' } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  let socketCount = 0;
  class NoSocket {
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(public readonly url: string) { socketCount += 1; }
    send(): void { /* noop */ }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', NoSocket);
  setApiBaseUrl(baseA);
  const restored = render(<AuthProvider><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  await waitFor(() => expect(__idb.stores.tombstones.has(failedKey)).toBe(true), { timeout: 1000 })
    .catch(() => undefined);
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-ws')).toHaveTextContent('offline');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(socketCount).toBe(0);
  expect(markerAfterFailure).toBe('1');
  expect(window.localStorage.getItem(markerKey)).toBeNull();
  expect(rejectedMarkerKeys()).toEqual([]);
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.has(failedKey)).toBe(false);
  expect(__idb.stores.tombstones.get(failedKey)).toMatchObject({
    apiBase: baseA,
    loginInstanceId: failedLoginId,
    reason: 'install_rejected_service_changed',
  });
  restored.unmount();
});

// S23 第 22 轮（M2-BIZ-27 第 5 轮）：撤回事务 3 秒超时与中止同效，保留临时拒绝标记，切回 A 重载不恢复并在冷启惰性收口。
it('keeps rejected install blocked after rollback timeout and lazily cleans up on cold start after switching back', async () => {
  const baseA = 'http://svc-rollback-timeout-a.s23.test';
  const baseB = 'http://svc-rollback-timeout-b.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  const signals: Array<{ type?: string }> = [];
  class SignalChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(public readonly name: string) { /* noop */ }
    postMessage(message: { type?: string }): void { signals.push(message); }
    close(): void { /* noop */ }
  }
  vi.stubGlobal('BroadcastChannel', SignalChannel);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const rendered = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installReady = deferred();
  const installCommitGate = deferred();
  const hangGate = deferred();
  let installGated = false;
  let revokeHung = false;
  __idb.beforeCommitHook = async (storeNames, mode) => {
    const names = [...storeNames];
    if (
      mode === 'readwrite' &&
      names.includes('meta') &&
      names.includes('sessions') &&
      !names.includes('tombstones') &&
      !installGated
    ) {
      installGated = true;
      installReady.resolve();
      await installCommitGate.promise;
      window.localStorage.setItem('nbot.apiBaseUrl', baseB);
    }
  };
  __idb.txStartGate = ({ storeNames, mode }) => {
    const names = [...storeNames];
    if (mode === 'readwrite' && names.includes('tombstones') && !revokeHung) {
      revokeHung = true;
      return hangGate.promise;
    }
    return null;
  };
  const sessionA = sessionFor('sid-rollback-timeout', 'epoch-rollback-timeout', owner, baseA);
  const installPromise = authRef!.setSession({
    kind: 'login',
    auth: sessionA,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  });
  await installReady.promise;
  installCommitGate.resolve();
  expect(await installPromise).toBe(false);
  await waitFor(() => expect(screen.getByTestId('probe-error').textContent).toMatch(/持久会话事务超时/), { timeout: 4500 });
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-ws')).toHaveTextContent('offline');
  expect(signals.some((item) => item.type === 'session')).toBe(false);

  const failedRecord = [...__idb.stores.sessions.values()].find(
    (item) => (item as { apiBase?: string }).apiBase === baseA,
  ) as { loginInstanceId: string } | undefined;
  expect(failedRecord).toBeTruthy();
  const failedLoginId = failedRecord!.loginInstanceId;
  const failedKey = JSON.stringify([baseA, failedLoginId]);
  const markerKey = `nbot.auth.rejected.${failedLoginId}`;
  const markerAfterFailure = window.localStorage.getItem(markerKey);
  expect(markerAfterFailure).toBe('1');
  expect(__idb.stores.tombstones.has(failedKey)).toBe(false);

  __idb.beforeCommitHook = null;
  const committedB = await authRef!.switchServiceBase(baseB);
  expect(committedB?.apiBase).toBe(baseB);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseB);
  const back = await authRef!.switchServiceBase(baseA);
  expect(back?.apiBase).toBe(baseA);
  expect((__idb.stores.meta.get('selection') as { apiBase: string }).apiBase).toBe(baseA);
  rendered.unmount();

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    JSON.stringify({ ok: true, data: { user: owner, sid: 'sid-rollback-timeout', dataEpoch: 'epoch-rollback-timeout', permissionGeneration: '1' } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  let socketCount = 0;
  class NoSocket {
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    constructor(public readonly url: string) { socketCount += 1; }
    send(): void { /* noop */ }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', NoSocket);
  setApiBaseUrl(baseA);
  const restored = render(<AuthProvider><SessionProbe /></AuthProvider>);
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  await waitFor(() => expect(__idb.stores.tombstones.has(failedKey)).toBe(true), { timeout: 1000 })
    .catch(() => undefined);
  expect(screen.getByTestId('probe-login')).toHaveTextContent('');
  expect(screen.getByTestId('probe-user')).toHaveTextContent('none');
  expect(screen.getByTestId('probe-token')).toHaveTextContent('');
  expect(screen.getByTestId('probe-ws')).toHaveTextContent('offline');
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(socketCount).toBe(0);
  expect(markerAfterFailure).toBe('1');
  expect(window.localStorage.getItem(markerKey)).toBeNull();
  expect(rejectedMarkerKeys()).toEqual([]);
  expect(__idb.stores.meta.get(`current:${baseA}`)).toBeUndefined();
  expect(__idb.stores.sessions.has(failedKey)).toBe(false);
  expect(__idb.stores.tombstones.get(failedKey)).toMatchObject({
    apiBase: baseA,
    loginInstanceId: failedLoginId,
    reason: 'install_rejected_service_changed',
  });
  restored.unmount();
});

// S23 第 21 轮：同服务正常登录返回 true、冷启重载恢复、WS 确认与正常续期推进凭据版本不受影响。
it('installs a same-service login, restores after reload, confirms WS and renews normally', async () => {
  const baseA = 'http://svc-positive-a.s23.test';
  window.localStorage.setItem('nbot.apiBaseUrl', baseA);
  const initial = sessionFor('sid-positive-login', 'epoch-positive-login', owner, baseA);
  const renewedToken = `${accessTokenFor('sid-positive-login', 'epoch-positive-login', owner).split('.').slice(0, 2).join('.')}.cmVuZXdlZA`;
  const signals: Array<{ type?: string; loginInstanceId?: string }> = [];
  class SignalChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(public readonly name: string) { /* noop */ }
    postMessage(message: { type?: string; loginInstanceId?: string }): void { signals.push(message); }
    close(): void { /* noop */ }
  }
  vi.stubGlobal('BroadcastChannel', SignalChannel);
  let authRef: ReturnType<typeof useAuth> | null = null;
  const first = render(
    <AuthProvider disableAutoWs>
      <SessionProbe onAuth={(auth) => { authRef = auth; }} />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  const installed = await act(async () => authRef!.setSession({
    kind: 'login',
    auth: initial,
    origin: { apiBase: baseA, serviceGeneration: getApiBaseGeneration() },
  }));
  expect(installed).toBe(true);
  await waitFor(() => expect(screen.getByTestId('probe-user')).toHaveTextContent(owner.id));
  expect(screen.getByTestId('probe-token')).toHaveTextContent(initial.accessToken);
  expect(screen.getByTestId('probe-revision')).toHaveTextContent('1');
  const installedId = screen.getByTestId('probe-login').textContent!;
  expect(installedId.length).toBeGreaterThan(0);
  expect((__idb.stores.meta.get(`current:${baseA}`) as { loginInstanceId: string }).loginInstanceId).toBe(installedId);
  expect(signals.some((item) => item.type === 'session' && item.loginInstanceId === installedId)).toBe(true);
  first.unmount();

  const requests: Array<{ method: string; path: string; authorization: string | null }> = [];
  let refreshCalls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init?.headers).get('Authorization');
    requests.push({ method, path: url.pathname, authorization });
    if (url.pathname === '/api/v1/auth/me') {
      if (authorization === `Bearer ${initial.accessToken}`) {
        return new Response(JSON.stringify({ ok: false, error: {
          code: ErrorCode.UNAUTHORIZED, message: 'expired', userMessage: '登录状态已过期',
        } }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, data: {
        user: owner, sid: 'sid-positive-login', dataEpoch: 'epoch-positive-login', permissionGeneration: '1',
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname === '/api/v1/auth/refresh' && method === 'POST') {
      refreshCalls += 1;
      return new Response(JSON.stringify({ ok: true, data: {
        accessToken: renewedToken, refreshToken: 'refresh-positive-renewed', user: owner,
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  class RenewSocket {
    static instances: RenewSocket[] = [];
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    sent: string[] = [];
    authFrame: Record<string, unknown> | null = null;
    constructor(public readonly url: string) {
      RenewSocket.instances.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      });
    }
    send(data: string): void {
      this.sent.push(data);
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if (parsed.type === 'auth') this.authFrame = parsed;
      } catch { /* ignore */ }
    }
    close(): void { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', RenewSocket);
  const restored = render(
    <AuthProvider>
      <SessionProbe />
    </AuthProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('probe-hydrating')).toHaveTextContent('false'));
  await waitFor(() => expect(screen.getByTestId('probe-login')).toHaveTextContent(installedId));
  await waitFor(() => expect(screen.getByTestId('probe-token')).toHaveTextContent(renewedToken));
  expect(screen.getByTestId('probe-revision')).toHaveTextContent('2');
  expect(screen.getByTestId('probe-error')).toHaveTextContent('');
  expect(refreshCalls).toBe(1);
  expect(requests.some((item) => item.path === '/api/v1/auth/refresh' && item.method === 'POST')).toBe(true);
  expect(requests.some((item) => item.path === '/api/v1/auth/me' &&
    item.authorization === `Bearer ${renewedToken}`)).toBe(true);
  const stored = readIdbSession(baseA);
  expect(stored.pointer?.loginInstanceId).toBe(installedId);
  expect(stored.session?.credentialRevision).toBe(2);
  expect(stored.session?.accessToken).toBe(renewedToken);
  expect(stored.tombstone).toBeNull();
  await waitFor(() => expect(RenewSocket.instances.length).toBeGreaterThanOrEqual(1));
  await waitFor(() => expect(RenewSocket.instances.at(-1)?.authFrame).toEqual({
    type: 'auth', token: renewedToken, attentionProtocol: 1,
  }));
  await waitFor(() => expect(screen.getByTestId('probe-ws')).toHaveTextContent('online'));
  restored.unmount();
});
