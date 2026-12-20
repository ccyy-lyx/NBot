import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  CodeApprovalDto, CodeAttentionEventDto, CodeAttentionGroupDto, CodeAttentionListDto,
  CodeMessageDto, CodeQuestionDto, CodeRecoveryDto, CodeSessionContext, CodeSessionDto,
  CodeSessionStateDto, CodeWorkspaceStatusDto, UserSummary, WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth, type AuthResponseEnvelope } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';
import { rememberNotificationAttentionSnapshot } from '../src/lib/nativeBridge';

const __fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
function __resetFakeIdb() {
  for (const store of Object.values(__fakeIdbStores)) store.clear();
}
function __installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in __fakeIdbStores)) __fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __fakeIdbStores[name] = new Map(draft[name]!);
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
      return Object.assign(tx, {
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


const owner: UserSummary = {
  id: 'owner', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const member: UserSummary = { ...owner, id: 'family', username: 'family', role: 'family' };
const occurredAt = '2026-12-14T01:00:00Z';
const approval: CodeAttentionEventDto = {
  id: 'approval-event', sessionId: 'approval-session', kind: 'approval', title: '待审批', sourceId: 'approval-source',
  occurredAt, readAt: null, ignoredAt: null,
};
const question: CodeAttentionEventDto = {
  ...approval, id: 'question-event', sessionId: 'question-session', kind: 'question', title: '待回答', sourceId: 'question-source',
};

function auth(user = owner) {
  return { user, accessToken: `test-${user.id}`, refreshToken: `refresh-${user.id}`, expiresIn: 3600 };
}
function storedAuth(user = owner) {
  return {
    ...auth(user),
    apiBase: '',
    loginInstanceId: `login-${user.id}`,
    credentialRevision: 1,
    sid: null,
    dataEpoch: null,
  };
}
function authEnvelope(user = owner): AuthResponseEnvelope {
  return {
    kind: 'login',
    auth: auth(user),
    origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
  };
}

function addLegacyActiveCardClass(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(addLegacyActiveCardClass);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) next[key] = addLegacyActiveCardClass(item);
  if (next.cardClass === undefined && typeof next.codeSessionId === 'string' &&
      typeof next.status === 'string' && (typeof next.workerReqId === 'string' || typeof next.reqId === 'string')) {
    next.cardClass = 'active';
  }
  return next;
}

function json(data: unknown, status = 200, normalizeSourceCards = true) {
  const payload = normalizeSourceCards ? addLegacyActiveCardClass(data) : data;
  return new Response(JSON.stringify(status === 200 ? { ok: true, data: payload } : { ok: false, error: payload }), { status });
}

function error(code: string, status: number) {
  return json({ code, message: code, userMessage: '请求失败' }, status);
}

function empty(revision = '9007199254740992'): CodeAttentionListDto {
  return { revision, quiet: false, counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
    pending: [], recent: [], ignored: [], nextCursor: null };
}

function withPending(items: CodeAttentionEventDto[], revision?: string): CodeAttentionListDto {
  return { ...empty(revision), pending: items,
    counts: { unreadCount: items.filter((item) => !item.readAt).length, pendingCount: items.length, ignoredPendingCount: 0 } };
}

/** jsdom 没有真实 WebSocket；仅为需要已验证页面连接的冲突用例提供最小在线握手。 */
class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }

  send(_data: string): void {
    // 鉴权帧与心跳在本用例不产生额外响应。
  }
  close(): void { this.readyState = 3; }
}

interface SetupOptions {
  /** 仅在明确需要页面在线连接与在线发送的用例启用。 */
  autoWsOnline?: boolean;
}

function setup(initial = withPending([approval, question]), initialPath = '/chat', initialResponse?: (url: URL) => Response | Promise<Response> | undefined,
  initialSourceResponse?: (url: URL) => Response | Promise<Response> | undefined, strict = false,
  initialCodeResponse?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined,
  codeOnline = false, options: SetupOptions = {}) {
  const autoWsOnline = options.autoWsOnline === true;
  let snapshot = initial;
  let notify!: (event: WsEvent) => void;
  let switchUser!: (envelope: AuthResponseEnvelope) => Promise<boolean>;
  let getAttention: ((url: URL) => Response | Promise<Response> | undefined) | undefined = initialResponse;
  let getSource = initialSourceResponse;
  let getCode = initialCodeResponse;
  const writes: unknown[] = [];
  const requests: URL[] = [];
  const sourceRequests: URL[] = [];
  const codeRequests: URL[] = [];
  const messageRequests: URL[] = [];
  let getMessage: ((url: URL) => Response | Promise<Response> | undefined) | undefined;
  const sessions = [approval, question].map((item) => ({
    id: item.sessionId, title: `原会话 ${item.title}`, projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt,
    relationshipToParent: item.kind === 'question' ? 'subagent' : null,
  }));
  function Bridge() {
    const { emitWsEventForTest, setSession } = useAuth();
    useEffect(() => {
      notify = emitWsEventForTest;
      switchUser = setSession;
    }, [emitWsEventForTest, setSession]);
    return null;
  }
  if (autoWsOnline) vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (autoWsOnline && url.pathname === '/api/v1/auth/me') return json({ user: owner });
    if (url.pathname.startsWith('/api/v1/code/attention')) {
      requests.push(url);
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        const override = getAttention?.(url);
        if (override) return override;
        const revision = String(BigInt(snapshot.revision) + 1n);
        if (body.action === 'read') {
          const pending = snapshot.pending.map((item) => body.ids.includes(item.id) ? { ...item, readAt: occurredAt } : item);
          snapshot = { ...snapshot, pending, revision, counts: { ...snapshot.counts,
            unreadCount: snapshot.counts.unreadCount - body.ids.length } };
        } else if ('quiet' in body) {
          snapshot = { ...snapshot, quiet: body.quiet, revision };
          return json(snapshot);
        } else {
          const item = snapshot.recent.flatMap((group) => group.items).concat(snapshot.ignored).find(({ id }) => id === body.ids[0]);
          if (item) snapshot = {
            ...snapshot, revision,
            recent: snapshot.recent.map((group) => group.sessionId === item.sessionId ? { ...group,
              items: body.action === 'ignore' ? group.items.filter(({ id }) => id !== item.id) : [...group.items, { ...item, ignoredAt: null }],
              sourceCount: group.sourceCount + (body.action === 'ignore' ? -1 : 1), cursor: null,
            } : group).filter((group) => group.sourceCount > 0),
            ignored: body.action === 'ignore' ? [{ ...item, ignoredAt: occurredAt }] : [],
          };
        }
        return json({ revision: snapshot.revision, counts: snapshot.counts, changedIds: body.ids });
      }
      const override = getAttention?.(url);
      if (override) return override;
      const sessionId = url.searchParams.get('sessionId');
      const view = url.searchParams.get('view');
      return json({ ...snapshot, pending: snapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: snapshot.quiet ? [] : snapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        nextCursor: view === 'pending' ? snapshot.nextCursor : null });
    }
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions') || url.pathname.endsWith('/lineage')) {
      sourceRequests.push(url);
      const override = getSource?.(url);
      if (override) return override;
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/messages') && (init?.method ?? 'GET') !== 'POST') {
      messageRequests.push(url);
      const override = getMessage?.(url);
      if (override) return override;
      return json({ items: [] });
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/messages') && init?.method === 'POST') {
      codeRequests.push(url);
      const override = getCode?.(url, init);
      if (override) return override;
      return json({ message: null, concurrentWarningCount: 0 });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return json({ items: [sessions[0]] });
    }
    const session = sessions.find(({ id }) => url.pathname === `/api/v1/code/sessions/${id}/lineage`);
    if (session) return json({ parent: session, children: [], grandchildren: [] });
    if (url.pathname === '/api/v1/code/status') return json({ online: codeOnline, projects: [], agents: {} });
    if (url.pathname === '/api/v1/code/approvals') return json({ items: [{
      id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '原审批卡的命令', status: 'pending', createdAt: occurredAt,
    }] });
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) return json({ items: [{
      id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '原提问卡',
      questions: [], status: 'pending', createdAt: occurredAt,
    }] });
    return json({ items: [] });
  });
  const tree = <AuthProvider initialSession={storedAuth()} disableAutoWs={!autoWsOnline}><Bridge /><AppContent initialPath={initialPath} /></AuthProvider>;
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    writes, requests, sourceRequests, codeRequests, messageRequests,
    update(next: CodeAttentionListDto, notifyPeers = true) {
      snapshot = next;
      if (notifyPeers) act(() => notify({ type: 'code.attention.changed', timestamp: occurredAt,
        payload: { revision: next.revision, affectedIds: [], refetchAll: false } }));
    },
    useResponses(handler: typeof getAttention) { getAttention = handler; },
    useSourceResponses(handler: typeof getSource) { getSource = handler; },
    useCodeResponses(handler: typeof getCode) { getCode = handler; },
    useMessageResponses(handler: typeof getMessage) { getMessage = handler; },
    emit(event: WsEvent) { act(() => notify(event)); },
    async switchTo(next: UserSummary) {
      await act(async () => { await switchUser(authEnvelope(next)); });
    },
    async renewOwnerSession() {
      await act(async () => {
        await switchUser({
          kind: 'login',
          auth: { ...auth(), accessToken: 'test-owner-renewed' },
          origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
        });
      });
    },
    reconnect() { act(() => notify({ type: 'ws.connected', timestamp: occurredAt, payload: { userId: owner.id, role: owner.role } })); },
  };
}

beforeEach(() => {
  __resetFakeIdb();
  __installFakeIdb();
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

it('marks only the selected approval read without leaving the list or resolving it', async () => {
  const app = setup();
  const dialog = await openInbox();
  const approvalRow = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  fireEvent.click(within(approvalRow).getByRole('button', { name: '标为已读' }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  await within(approvalRow).findByText(/已读 · 仍待处理/);
  expect(within(approvalRow).queryByRole('button', { name: '标为已读' })).toBeNull();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
  const questionRow = within(dialog).getByRole('button', { name: /待回答/ }).closest('li')!;
  expect(within(questionRow).getByRole('button', { name: '标为已读' })).toBeInTheDocument();
});

it('refreshes a peer inbox after an attention change marks one approval read', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.update(withPending([{ ...approval, readAt: occurredAt }, question], '9007199254740993'));
  expect(await within(dialog).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  expect(within(dialog).getByText('2 条待处理')).toBeInTheDocument();
  expect(within(dialog).getByText('1 条未读')).toBeInTheDocument();
});

// M2-A：打开铃铛只读取。进入原会话标读，换端处理只移除对应事项。
it('keeps read pending events until the corresponding source is resolved', async () => {
  const app = setup();
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  expect(app.writes).toEqual([]);
  expect(within(dialog).queryByText(/原审批卡的命令/)).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: /待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
  const again = await openInbox();
  expect(await within(again).findByText(/已读 · 仍待处理/)).toBeInTheDocument();
  app.update(withPending([question], '9007199254740994'));
  await waitFor(() => expect(within(again).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(again).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: /待回答/ }));
  expect(await screen.findByRole('region', { name: '助手提问' })).toHaveTextContent('原提问卡');
  const finalInbox = await openInbox();
  app.update(empty('9007199254740996'));
  expect(await within(finalInbox).findByText('没有待处理事项')).toBeInTheDocument();
});

// M2-C：角色快照仍为主人但服务端拒绝时，清空已显示内容并关闭入口。
it('clears previous list data and bell counts on a direct-route 403', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  const dialog = await screen.findByRole('dialog', { name: '需要你' });
  await within(dialog).findByRole('button', { name: /待审批/ });
  app.useResponses(() => error('FORBIDDEN', 403));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('无权查看收件箱');
  expect(within(dialog).queryByText('1 条待处理')).toBeNull();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 旧请求晚到且版本相邻但超出安全整数时，已结清事项不能复活。
it('discards late responses older than a BigInt revision received on WebSocket', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  await within(dialog).findByRole('button', { name: /待审批/ });
  const release: Array<(response: Response) => void> = [];
  app.useResponses(() => new Promise<Response>((resolve) => release.push(resolve)));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(release).toHaveLength(4));
  app.useResponses(undefined);
  app.update(empty('9007199254740993'));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  await act(async () => { for (const resolve of release) resolve(json(initial)); });
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(within(dialog).getByText('0 条待处理')).toBeInTheDocument();
});

// 失效的分区游标自动回到当前首屏，暂时取数失败时可手动重试。
it('reloads the first page for a stale cursor and retries a failed list read', async () => {
  const app = setup({ ...withPending([approval]), nextCursor: 'old+page=' });
  const dialog = await openInbox();
  const more = await within(dialog).findByRole('button', { name: '加载更多待处理事项' });
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.searchParams.get('cursor') === 'old+page=' ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(more);
  expect(await within(dialog).findByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull();
  expect(app.requests.some((url) => url.searchParams.get('view') === 'pending' && url.searchParams.get('cursor') === 'old+page=')).toBe(true);
  app.useResponses(() => error('INTERNAL_ERROR', 500));
  fireEvent.click(within(dialog).getByRole('button', { name: '刷新' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  app.useResponses(undefined);
  app.update(empty('9007199254740994'), false);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// 初次加载失败时保留入口，实际重试后再显示空清单。
it('recovers from a failed first load without inventing zero counts', async () => {
  const app = setup(empty(), '/chat', () => error('INTERNAL_ERROR', 500));
  const dialog = await openInbox();
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  expect(within(dialog).queryByText('0 条待处理')).toBeNull();
  expect(within(dialog).queryByText('没有待处理事项')).toBeNull();
  app.useResponses(undefined);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  expect(await within(dialog).findByText('没有待处理事项')).toBeInTheDocument();
});

// 另一端先结清的事项会从快照移除，其余待办保持可处理。
it('refreshes the list when a concurrent decision already resolved the ignored item', async () => {
  const app = setup();
  const dialog = await openInbox();
  const item = (await within(dialog).findByRole('button', { name: /待审批/ })).closest('li')!;
  app.update(withPending([question], '9007199254740993'), false);
  app.useResponses((url) => url.pathname.endsWith('/events') ? error('ALREADY_RESOLVED', 409) : undefined);
  fireEvent.click(within(item).getByRole('button', { name: '忽略' }));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /待审批/ })).toBeNull());
  expect(within(dialog).getByRole('button', { name: /待回答/ })).toBeInTheDocument();
  expect(within(dialog).queryByRole('alert')).toBeNull();
});

// M2-B：服务端分组分页、手机前台重拉、撤销忽略和免打扰走真实前端入口。
it('pages grouped failures and syncs ignore, quiet mode, and reconnect', async () => {
  const failure = { ...approval, id: 'fail-first', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const nextFailure = { ...failure, id: 'fail-next', occurredAt: '2026-12-14T01:06:00Z' };
  const anotherFailure = { ...failure, id: 'fail-other', sessionId: question.sessionId };
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: failure.occurredAt, lastAt: nextFailure.occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'next/group' };
  const anotherGroup = { ...group, id: anotherFailure.id, sessionId: anotherFailure.sessionId,
    sourceCount: 1, unreadCount: 1, items: [anotherFailure], cursor: null };
  const initial = { ...withPending([approval]), recent: [group, anotherGroup] };
  const app = setup(initial);
  const dialog = await openInbox();
  const groupRequests: URL[] = [];
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    groupRequests.push(url);
    return json(url.searchParams.get('cursor') ? { ...group, items: [nextFailure], cursor: null } : group);
  });
  const expand = await within(dialog).findByRole('button', { name: /运行失败 · 2 条/ });
  fireEvent.click(expand);
  const more = await within(dialog).findByRole('button', { name: '加载更多组内动态' });
  await waitFor(() => expect(more).toBeEnabled());
  fireEvent.click(more);
  await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /^运行失败 原会话 待审批/ })).toHaveLength(2));
  expect(within(dialog).getByRole('button', { name: /^运行失败 Code 会话/ })).toBeInTheDocument();
  expect(groupRequests.map((url) => [url.searchParams.get('revision'), url.searchParams.get('cursor')]))
    .toEqual([[initial.revision, null], [initial.revision, 'next/group']]);

  const ignored = { ...nextFailure, ignoredAt: occurredAt };
  app.update({ ...initial, revision: '9007199254740993', ignored: [ignored], recent: [
    { ...group, sourceCount: 1, unreadCount: 1, cursor: null }, anotherGroup,
  ] }, false);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /运行失败 · 2 条/ })).toBeNull());
  visibility.mockRestore();
  fireEvent.click(within(dialog).getByRole('button', { name: '已忽略' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: '撤销忽略' }));
  expect(await within(dialog).findByText('没有已忽略事项')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'unignore', ids: [nextFailure.id] });
  fireEvent.click(within(dialog).getByRole('button', { name: '收件箱' }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: '免打扰' }));
  expect(await within(dialog).findByText('免打扰已开启，最近动态已收起')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: /待审批/ })).toBeInTheDocument();
  expect(within(dialog).getByText('1 条待处理')).toBeInTheDocument();
  app.update({ ...initial, revision: '9007199254740996', recent: [anotherGroup] }, false);
  app.reconnect();
  await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: '免打扰' })).not.toBeChecked());
  const remaining = within(dialog).getByRole('button', { name: /运行失败 Code 会话/ });
  expect(within(dialog).queryByRole('button', { name: /运行失败 原会话 待审批/ })).toBeNull();
  fireEvent.click(within(remaining.closest('li')!).getByRole('button', { name: '忽略' }));
  expect(await within(dialog).findByText('没有最近动态')).toBeInTheDocument();
  expect(app.writes).toContainEqual({ action: 'ignore', ids: [anotherFailure.id] });
});

// M2-C：同一视图从主人切到家人时立即清理，家人直开由角色门禁拒绝。
it('clears the old owner snapshot when a family member opens the direct path', async () => {
  const app = setup(withPending([approval]), '/code/attention');
  await screen.findByRole('button', { name: /待审批/ });
  const before = app.requests.length;
  await app.switchTo(member);
  await screen.findByText('无访问权限');
  expect(screen.queryByRole('button', { name: /打开「需要你」|待审批/ })).toBeNull();
  expect(screen.queryByRole('dialog', { name: '需要你' })).toBeNull();
  expect(app.requests).toHaveLength(before);
});

// 在途会话快照遇到新版本时，仍要标读该次访问已见的精确行，不包含后来新增的行。
it('marks the originally observed event after a newer attention revision arrives', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(button);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const newItem = { ...approval, id: 'new-approval-event', sourceId: 'new-approval-source' };
  app.update(withPending([approval, newItem], '9007199254740993'));
  app.useResponses(undefined);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
  expect(app.writes).not.toContainEqual(expect.objectContaining({ ids: expect.arrayContaining([newItem.id]) }));
});

// 新事项在访问开始后写入且首屏本身已是新版本时，不能扩大这次访问的候选范围。
it('does not mark a new event included in a newer delayed first page', async () => {
  const initial = withPending([approval]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const newItem = { ...approval, id: 'after-visit-event', sourceId: 'after-visit-source' };
  const newer = withPending([approval, newItem], '9007199254740993');
  app.update(newer);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// 同次访问在点击时已见到的同会话事项均保留，点击后才出现的事项不能混入。
it('keeps all rendered same-session rows when a newer first page arrives', async () => {
  const second = { ...approval, id: 'second-visible', sourceId: 'second-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'after-entry', sourceId: 'after-entry-source' };
  const newer = withPending([approval, second, later], '9007199254740993');
  app.update(newer);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  const ids = app.writes.flatMap((write) => (write as { ids: string[] }).ids);
  expect(new Set(ids)).toEqual(new Set([approval.id, second.id]));
  expect(ids).not.toContain(later.id);
});

// 晚到旧首屏仍可证明该版本全部旧行，即使实时水位已经先行提高。
it('collects all old-revision rows when the websocket arrives before the old page', async () => {
  const second = { ...approval, id: 'old-page-second', sourceId: 'old-page-source' };
  const initial = withPending([approval, second]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'old-page-later', sourceId: 'old-page-later-source' };
  app.update(withPending([approval, second, later], '9007199254740993'));
  app.useResponses(undefined);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// 原会话查询等待期间发生的新事项不能改变点击时冻结的访问范围。
it('freezes the visit before the lineage request finishes', async () => {
  let release!: (response: Response) => void;
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'during-lineage', sourceId: 'during-lineage-source' };
  app.update(withPending([approval, later], '9007199254740993'));
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? json(withPending([approval, later], '9007199254740993')) : undefined);
  const session = { id: approval.sessionId, title: '原会话', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt };
  await act(async () => release(json({ parent: session, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
});

// 冷启动默认会话必须先取得服务端版本，不能让工作台先于首个快照变为可交互。
it('prepares a server snapshot before the cold-start default session becomes interactive', async () => {
  let release!: (response: Response) => void;
  const initial = withPending([approval]);
  const app = setup(initial, '/code', (url) => url.pathname.endsWith('/counts')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
  expect(app.writes).toEqual([]);
  await act(async () => release(json(initial)));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toContainEqual({ action: 'read', ids: [approval.id] }));
});

// 获取初始快照真正失败时不猜测未见 ID，并在工作台给出可执行的恢复提示。
it('shows an incomplete visit in the workbench when no trustworthy snapshot is available', async () => {
  const app = setup(withPending([approval]), '/code', (url) => url.pathname.endsWith('/counts')
    ? error('INTERNAL_ERROR', 500) : undefined);
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  expect(await screen.findByText(/部分事项.*未.*确认|部分事项.*未能/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

// 旧组游标失效不是成功：已确定的行仍可标读，未覆盖范围需在工作台可见。
it('shows the incomplete result in the workbench when a group cursor becomes stale', async () => {
  const failure = { ...approval, id: 'visible-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'old-group' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname.endsWith(`/groups/${group.id}`)
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids: string[] }).ids.includes(approval.id))).toBe(true));
  expect((app.writes[0] as { ids: string[] }).ids).toContain(failure.id);
  expect(await screen.findByText(/部分事项.*未.*确认|部分事项.*未能/)).toBeInTheDocument();
});

// 冷启动直接进入没有选中行，仍须按真实版本 0 标读本会话全部默认可见待办。
it('marks all same-session unread rows on a cold direct entry at revision zero under StrictMode', async () => {
  const second = { ...approval, id: 'second-direct', sourceId: 'second-direct-source' };
  const ignored = { ...approval, id: 'ignored-direct', ignoredAt: occurredAt };
  const app = setup({ ...withPending([approval, second, question], '0'), ignored: [ignored] }, '/code', undefined, undefined, true);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id, second.id] }]);
});

// 安卓通知保存的是启动前由服务端取得的版本；冷启动后即使初次预取尚未返回也沿用该边界。
it('keeps the pre-click notification snapshot through a cold start', async () => {
  const listener: { current?: (event: { notification?: { extra?: Record<string, unknown> } }) => void } = {};
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { LocalNotifications: {
    requestPermissions: async () => ({ display: 'granted' }), schedule: async () => undefined,
    addListener: (_event, callback) => { listener.current = callback; return { remove: () => undefined }; },
  } } };
  const ref = rememberNotificationAttentionSnapshot({ revision: '0', ownerId: owner.id, sessionId: approval.sessionId, apiBase: '' });
  expect(ref).toBeTruthy();
  let release!: (response: Response) => void;
  const initial = withPending([approval], '0');
  const app = setup(initial, '/chat', (url) => url.pathname.endsWith('/counts')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  await waitFor(() => { expect(listener.current).toBeTypeOf('function'); expect(release).toBeTypeOf('function'); });
  act(() => listener.current?.({ notification: { extra: { sessionId: approval.sessionId, attentionSnapshotRef: ref } } }));
  expect(app.writes).toEqual([]);
  await act(async () => release(json(initial)));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
});

// 即使实时帧尚未抵达，点击后生成的新首屏也不能扩张冻结的访问范围。
it('does not include a newer first page when the websocket arrives late', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = { ...approval, id: 'late-ws-new', sourceId: 'late-ws-source' };
  const newer = withPending([approval, later], '9007199254740993');
  app.update(newer, false);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 待办首屏恰满 100 条时续页失效，已确认的首屏行保留并显式提示未覆盖范围。
it('keeps the first hundred rows and warns when the pending partition cursor expires', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `partition-${index}`, sourceId: `partition-source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && url.searchParams.get('view') === 'pending'
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: pending.map((item) => item.id) }]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 超过 100 条时必须先收集同版续页，再分两批写入，不包含其他会话或未来事项。
it('collects a same-revision continuation before writing batches of at most one hundred', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `batch-${index}`, sourceId: `batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  let continuationCalls = 0;
  app.useResponses((url) => {
    if (url.searchParams.get('sessionId') !== approval.sessionId) return undefined;
    const view = url.searchParams.get('view');
    if (!view) return json({ ...initial, pending: pending.slice(0, 100) });
    if (view === 'pending') {
      continuationCalls += 1;
      return url.searchParams.has('cursor') ? json({ ...initial, pending: pending.slice(100), nextCursor: null })
        : json({ ...initial, pending: pending.slice(0, 100), nextCursor: 'next-pending' });
    }
    return undefined;
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(2));
  const batches = app.writes as Array<{ action: string; ids: string[] }>;
  expect(continuationCalls).toBe(2);
  expect(batches.map((batch) => batch.ids.length)).toEqual([100, 1]);
  expect(new Set(batches.flatMap((batch) => batch.ids))).toEqual(new Set(pending.map((item) => item.id)));
});

// 批次返回的 changedIds 不完整时，未能从服务端证实为已读的行必须提示。
it('does not call a partial changedIds response a fully confirmed read', async () => {
  const second = { ...approval, id: 'partial-second', sourceId: 'partial-source' };
  const app = setup(withPending([approval, second]));
  const dialog = await openInbox();
  app.useResponses((url) => {
    if (!url.pathname.endsWith('/events')) return undefined;
    app.update(withPending([{ ...approval, readAt: occurredAt }, second], '9007199254740993'), false);
    return json({ revision: '9007199254740993', counts: { unreadCount: 1, pendingCount: 2, ignoredPendingCount: 0 },
      changedIds: [approval.id] });
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(1));
  expect((app.writes[0] as { ids: string[] }).ids).toEqual([approval.id, second.id]);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
});

// 第一批已经确认、第二批两次失败时不能重复前一批或悄悄发送后续批次。
it('keeps the confirmed first batch and warns after the second batch fails twice', async () => {
  const pending = [approval, ...Array.from({ length: 100 }, (_, index) => ({ ...approval,
    id: `failed-batch-${index}`, sourceId: `failed-batch-source-${index}` }))];
  const initial = withPending(pending);
  const app = setup(initial);
  const dialog = await openInbox();
  let eventAttempts = 0;
  app.useResponses((url) => {
    if (url.pathname.endsWith('/events')) {
      eventAttempts += 1;
      return eventAttempts > 1 ? error('INTERNAL_ERROR', 500) : undefined;
    }
    if (url.searchParams.get('sessionId') !== approval.sessionId) return undefined;
    const view = url.searchParams.get('view');
    if (!view) return json({ ...initial, pending: pending.slice(0, 100) });
    if (view === 'pending') return url.searchParams.has('cursor')
      ? json({ ...initial, pending: pending.slice(100), nextCursor: null })
      : json({ ...initial, pending: pending.slice(0, 100), nextCursor: 'next-pending' });
    return undefined;
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes).toHaveLength(3));
  const batches = app.writes as Array<{ ids: string[] }>;
  expect(batches.map((batch) => batch.ids.length)).toEqual([100, 1, 1]);
  expect(batches[1].ids).toEqual(batches[2].ids);
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
  app.useResponses(undefined);
  const refreshed = await openInbox();
  await waitFor(() => expect(within(refreshed).getAllByText(/已读 · 仍待处理/)).toHaveLength(100));
});

// 写入已落库但回执丢失时，重试原 ID 并通过服务端读态确认，不扩大候选集。
it('reconciles a lost receipt against the server with the same event ID', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let attempts = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith('/events')) return undefined;
    attempts += 1;
    if (attempts === 1) {
      app.update(withPending([{ ...approval, readAt: occurredAt }], '9007199254740993'), false);
      return error('INTERNAL_ERROR', 500);
    }
    return json({ revision: '9007199254740993', changedIds: [],
      counts: { unreadCount: 0, pendingCount: 1, ignoredPendingCount: 0 } });
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toHaveLength(2));
  expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }, { action: 'read', ids: [approval.id] }]);
  await waitFor(() => expect(app.requests.filter((url) => url.searchParams.get('sessionId') === approval.sessionId).length).toBeGreaterThanOrEqual(2));
  expect(screen.queryByText(/部分事项.*未能/)).toBeNull();
});

// 失权首查不能写旧候选，工作台也不能保留原审批卡。
it('clears source cards and writes nothing when session entry is forbidden', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? error('FORBIDDEN', 403) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/无权查看这些事项/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
});

// 组内续页 409 后，只重试此前收集到的行，不能把刷新期间新增事项一起标读。
it('keeps the observed event when a group cursor expires during session entry', async () => {
  const failure = { ...approval, id: 'older-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'old-group' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  const button = await within(dialog).findByRole('button', { name: /^待审批/ });
  app.useResponses((url) => url.pathname.endsWith(`/groups/${group.id}`)
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(button);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
});

// 服务端错误地重复组内游标时应停止翻页，仍可标读已观察到的行。
it('stops a repeated group cursor instead of retrying it indefinitely', async () => {
  const failure = { ...approval, id: 'cursor-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'repeated' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    calls += 1;
    return calls < 5 ? json(group) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(calls).toBe(1);
  const refreshed = await openInbox();
  expect(await within(refreshed).findByRole('alert')).toHaveTextContent('部分事项未能标为已读');
});

// 同一访问的待办分区续页重复游标时，不能重复请求或越过原访问边界。
it('stops a repeated pending-page cursor and marks only observed events', async () => {
  const pending = [approval, ...Array.from({ length: 99 }, (_, index) => ({ ...approval,
    id: `pending-${index}`, sourceId: `source-${index}` }))];
  const app = setup(withPending(pending));
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (url.searchParams.get('sessionId') !== approval.sessionId || url.searchParams.get('view') !== 'pending') return undefined;
    calls += 1;
    return calls < 5 ? json({ ...withPending(pending), nextCursor: 'repeated-page' }) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click((await within(dialog).findAllByRole('button', { name: /^待审批/ }))[0]);
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true));
  expect(calls).toBe(2);
});

// 即使错误游标每次都改变，单次访问也有分页总预算。
it('limits session pagination even when invalid cursors keep changing', async () => {
  const failure = { ...approval, id: 'budget-failure', kind: 'failed', sourceId: null, title: '运行失败' } as const;
  const group: CodeAttentionGroupDto = { id: failure.id, sessionId: failure.sessionId, kind: 'failed',
    firstAt: occurredAt, lastAt: occurredAt, sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'start' };
  const app = setup({ ...withPending([approval]), recent: [group] });
  const dialog = await openInbox();
  let calls = 0;
  app.useResponses((url) => {
    if (!url.pathname.endsWith(`/groups/${group.id}`)) return undefined;
    calls += 1;
    return calls <= 1000 ? json({ ...group, cursor: `next-${calls}` }) : error('ATTENTION_CURSOR_STALE', 409);
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes.some((write) =>
    (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(true), { timeout: 10_000 });
  expect(calls).toBe(1000);
});

// 默认明细页没有旧来源时，从铃铛直达仍须精确请求并展示原审批与提问卡。
it.each(['approval', 'question'] as const)('loads an old %s by its source ID outside the default page', async (kind) => {
  const target = kind === 'approval' ? approval : question;
  const source = kind === 'approval'
    ? { id: target.sourceId, codeSessionId: target.sessionId, workerReqId: 'test-worker',
      actionType: 'terminal_exec', commandText: '旧审批原卡', status: 'pending', createdAt: occurredAt }
    : { id: target.sourceId, codeSessionId: target.sessionId, reqId: 'test-request', title: '旧提问原卡',
      questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([target]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions')) {
      return json({ items: url.searchParams.get('sourceId') === target.sourceId ? [source] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: kind === 'approval' ? /待审批/ : /待回答/ }));
  expect(await screen.findByText(kind === 'approval' ? /旧审批原卡/ : /旧提问原卡/)).toBeInTheDocument();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === target.sourceId &&
    (kind === 'question' || url.searchParams.get('sessionId') === target.sessionId))).toBe(true);
});

// 实时结清在原事项旧列表返回之前发生时，迟到的 pending 不能恢复可操作审批。
it('does not revive an approval when a stale session response follows its resolved frame', async () => {
  const oldApproval = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '竞态审批原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (url.searchParams.get('sessionId') === approval.sessionId) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return json({ items: [oldApproval] });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /待审批/ }));
  await waitFor(() => {
    expect(releases.length).toBeGreaterThanOrEqual(2);
    expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
  });
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: approval.sourceId, codeSessionId: approval.sessionId, status: 'approved' } });
  await act(async () => { for (const release of releases) release(json({ items: [oldApproval] })); });
  await waitFor(() => expect(screen.queryByText('永久等待人工审批')).toBeNull());
});

// 切换会话时，旧访问的首屏回包不能为被离开的会话发出标读。
it('cancels the previous visit before a delayed session read returns', async () => {
  const app = setup();
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const nextDialog = await openInbox();
  fireEvent.click(await within(nextDialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  await act(async () => release(json(withPending([approval]))));
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
});

// 同账号令牌变化也会同步取消旧访问；旧首屏释放后不能借新令牌发写入。
it('does not continue an old visit after the same owner session changes', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  await app.renewOwnerSession();
  app.useResponses(undefined);
  await act(async () => release(json(withPending([approval]))));
  expect(app.writes).toEqual([]);
});

// 快速连续点击不同待办时，只有最后一次访问可跳转和标读。
it('keeps the newest visit when repeated inbox clicks return out of order', async () => {
  const releases = new Map<string, (response: Response) => void>();
  const app = setup(withPending([approval, question]), '/chat', undefined, (url) => {
    if (!url.pathname.endsWith('/lineage')) return undefined;
    return new Promise<Response>((resolve) => { releases.set(url.pathname, resolve); });
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: /^待回答/ }));
  const approvalPath = `/api/v1/code/sessions/${approval.sessionId}/lineage`;
  const questionPath = `/api/v1/code/sessions/${question.sessionId}/lineage`;
  await waitFor(() => expect(releases.size).toBe(2));
  const session = { id: question.sessionId, title: '最新访问', projectId: 'project', agentId: 'codex',
    status: 'idle', createdAt: occurredAt, updatedAt: occurredAt, relationshipToParent: 'subagent' };
  await act(async () => releases.get(questionPath)!(json({ parent: session, children: [], grandchildren: [] })));
  expect(await screen.findByText('原提问卡')).toBeInTheDocument();
  await act(async () => releases.get(approvalPath)!(json({ parent: { ...session, id: approval.sessionId }, children: [], grandchildren: [] })));
  await waitFor(() => expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(question.id))).toBe(true));
  expect(app.writes.some((write) => (write as { ids?: string[] }).ids?.includes(approval.id))).toBe(false);
  expect(screen.queryByText(/原审批卡的命令/)).toBeNull();
});

// 标读保存发生冲突时有限重试，第二次仍使用同一批事件 ID。
it('retries a conflicted read at most once with the same event IDs', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  let attempts = 0;
  app.useResponses((url) => url.pathname.endsWith('/events') && ++attempts === 1
    ? error('ATTENTION_CURSOR_STALE', 409) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.writes).toEqual([
    { action: 'read', ids: [approval.id] }, { action: 'read', ids: [approval.id] },
  ]));
});

// 原提问回答帧先到时，默认页和精确补查的旧 pending 都不能使表单重新出现。
it('does not revive a question after an answered frame overtakes both source reads', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '竞态提问原卡',
    questions: [], status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([question]), '/chat', undefined, (url) => {
    if (url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions`) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  await waitFor(() => expect(releases).toHaveLength(2));
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 精确结果为空或不属于目标会话时，不能拿默认页或错误会话的卡伪装成原事项。
it.each(['empty', 'wrong-session'] as const)('rejects an %s precise source result', async (result) => {
  const invalid = { id: approval.sourceId, codeSessionId: 'other-session', workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '不应展示的卡', status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals') {
      return json({ items: url.searchParams.get('sourceId') && result === 'wrong-session' ? [invalid] : [] });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText('原事项已处理或无法访问')).toBeInTheDocument();
  expect(screen.queryByText(/不应展示的卡/)).toBeNull();
  expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true);
});

// 切换账号后释放旧账号的原事项响应，家人页面和内存都不能重新显示原卡。
it('discards an old owner source response after switching to a family account', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '仅主人测试原卡', status: 'pending', createdAt: occurredAt };
  const releases: Array<(response: Response) => void> = [];
  const app = setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname === '/api/v1/code/approvals' && url.searchParams.has('sessionId')) {
      return new Promise<Response>((resolve) => { releases.push(resolve); });
    }
    return undefined;
  });
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  await waitFor(() => expect(app.sourceRequests.some((url) => url.searchParams.get('sourceId') === approval.sourceId)).toBe(true));
  await app.switchTo(member);
  await screen.findByText('无访问权限');
  await act(async () => { for (const release of releases) release(json({ items: [source] })); });
  expect(screen.queryByText(/仅主人测试原卡/)).toBeNull();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
});

// 重连先撤下旧待处理卡，再按原来源重查；服务端空结果不应恢复卡片。
it('rechecks the target after reconnect before showing it as pending again', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  const before = app.sourceRequests.length;
  app.useSourceResponses((url) => url.pathname === '/api/v1/code/approvals' ? json({ items: [] }) : undefined);
  app.reconnect();
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  await waitFor(() => expect(screen.queryByText(/原审批卡的命令/)).toBeNull());
  expect(screen.queryByText('永久等待人工审批')).toBeNull();
});

// 已结清提问的旧请求帧或落后查询不能重新打开回答表单。
it('keeps a question settled across an old request frame and a later stale fetch', async () => {
  const source = { id: question.sourceId, codeSessionId: question.sessionId, reqId: 'test-request', title: '旧提问帧',
    questions: [], status: 'pending', createdAt: occurredAt };
  const app = setup(withPending([question]), '/chat', undefined, (url) =>
    url.pathname === `/api/v1/code/sessions/${question.sessionId}/questions` ? json({ items: [source] }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待回答/ }));
  expect(await screen.findByText('旧提问帧')).toBeInTheDocument();
  app.emit({ type: 'code.question.answered', timestamp: occurredAt, payload: { ...source, status: 'answered' } });
  const before = app.sourceRequests.length;
  app.emit({ type: 'code.question.requested', timestamp: occurredAt, payload: source });
  await waitFor(() => expect(app.sourceRequests.length).toBeGreaterThan(before));
  expect(screen.queryByRole('region', { name: '助手提问' })).toBeNull();
});

// 从聊天切回同一工作台会话时，旧视图中的请求被丢弃后仍需发起当前视图的读取。
it('reloads source cards when navigating to the same session during an in-flight read', async () => {
  const source = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '切换后的审批卡', status: 'pending', createdAt: occurredAt };
  let release!: (response: Response) => void;
  let sessionReads = 0;
  setup(withPending([approval]), '/chat', undefined, (url) => {
    if (url.pathname !== '/api/v1/code/approvals') return undefined;
    if (!url.searchParams.has('sessionId')) return json({ items: [] });
    sessionReads += 1;
    if (sessionReads === 1) return new Promise<Response>((resolve) => { release = resolve; });
    return json({ items: [source] });
  });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  act(() => {
    window.history.pushState({}, '', '/code');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => release(json({ items: [source] })));
  expect(await screen.findByText(/切换后的审批卡/)).toBeInTheDocument();
  expect(sessionReads).toBeGreaterThanOrEqual(2);
});

const s18Ids = {
  owner: '10000000-0000-4000-8000-000000000001',
  project: '10000000-0000-4000-8000-000000000002',
  worker: '10000000-0000-4000-8000-000000000003',
  session: '10000000-0000-4000-8000-000000000004',
  run: '10000000-0000-4000-8000-000000000005',
  approval: '10000000-0000-4000-8000-000000000006',
  approvalWorkerReq: '10000000-0000-4000-8000-000000000007',
  approvalEvent: '10000000-0000-4000-8000-000000000008',
  question: '10000000-0000-4000-8000-000000000009',
  questionReq: '10000000-0000-4000-8000-00000000000a',
  questionEvent: '10000000-0000-4000-8000-00000000000b',
  initialMessage: '10000000-0000-4000-8000-00000000000c',
  archivedApproval: '10000000-0000-4000-8000-00000000000d',
  decidedApproval: '10000000-0000-4000-8000-00000000000e',
} as const;
const s18Owner: UserSummary = { ...owner, id: s18Ids.owner };
const s18ApprovalEvent: CodeAttentionEventDto = {
  id: s18Ids.approvalEvent, sessionId: s18Ids.session, kind: 'approval', title: '待审批',
  sourceId: s18Ids.approval, occurredAt, readAt: null, ignoredAt: null,
};
const s18QuestionEvent: CodeAttentionEventDto = {
  id: s18Ids.questionEvent, sessionId: s18Ids.session, kind: 'question', title: '待回答',
  sourceId: s18Ids.question, occurredAt, readAt: null, ignoredAt: null,
};

function makeS18Approval(overrides: Partial<CodeApprovalDto> = {}): CodeApprovalDto {
  return {
    id: s18Ids.approval,
    cardClass: 'active',
    codeSessionId: s18Ids.session,
    sessionTitle: 'S18 真实时序',
    projectName: 'S18 隔离项目',
    agentId: 'codex',
    workerReqId: s18Ids.approvalWorkerReq,
    actionType: 'terminal_exec',
    targetPath: 'src/s18-target.ts',
    diffText: '--- a/src/s18-target.ts\n+++ b/src/s18-target.ts\n+export const ready = true;\n',
    commandText: 'node scripts/s18-check.mjs',
    status: 'pending',
    decidedAt: null,
    scope: 'inside',
    permissionMode: 'approval',
    createdAt: occurredAt,
    ...overrides,
  };
}

function makeS18Question(overrides: Partial<CodeQuestionDto> = {}): CodeQuestionDto {
  return {
    id: s18Ids.question,
    cardClass: 'active',
    codeSessionId: s18Ids.session,
    reqId: s18Ids.questionReq,
    title: '当前活动提问 Q',
    questions: [{ id: 'confirm', title: '是否继续执行？', required: true, multiple: false, allowCustom: true,
      options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }] }],
    responseMode: 'blocking',
    status: 'pending',
    answers: null,
    closedReason: null,
    createdAt: occurredAt,
    ...overrides,
  };
}

function makeS18Session(): CodeSessionDto {
  return {
    id: s18Ids.session, projectId: s18Ids.project, projectName: 'S18 隔离项目',
    agentId: 'codex', title: 'S18 真实时序', activeWorkflowSkill: 'auto', status: 'running',
    externalSessionRef: null, permissionMode: 'approval', requestedPermissionMode: 'approval',
    effectivePermissionMode: 'approval', workflowMode: 'nbot', webSearchMode: 'inherit',
    recoveryStatus: 'none', createdAt: occurredAt, updatedAt: occurredAt,
  };
}

function makeS18State(): CodeSessionStateDto {
  return {
    session: { id: s18Ids.session, status: 'running', activeRunId: s18Ids.run, archivedAt: null, workerNodeId: s18Ids.worker },
    activeRun: { runId: s18Ids.run, status: 'running', lastSeq: 0, currentTool: null,
      startedAt: occurredAt, endedAt: null },
    lastEventSeq: 0,
    pendingApprovals: 1,
    pendingQuestions: 0,
    worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 },
  };
}

function makeS18Context(): CodeSessionContext {
  return {
    sessionId: s18Ids.session,
    scopeKey: 'a'.repeat(64),
    source: 'fresh',
    workerState: 'online',
    workdirKind: 'project',
    snapshot: { lastScannedAt: occurredAt, coverage: 'complete', files: [], checked: [], skipped: [], relations: [], addons: [] },
    addons: [],
    prefs: { revision: '1', sessionExcludedIds: [] },
    failure: null,
    latestDelivery: null,
  };
}

function makeS18Recovery(): CodeRecoveryDto {
  return { sessionId: s18Ids.session, status: 'none', error: null, accountHash: null, checkedAt: occurredAt };
}

interface S18SourceRequest {
  kind: 'approval' | 'question';
  scope: 'ordinary' | 'exact';
  sessionScoped: boolean;
  status: string | null;
  phase: 'before-conflict' | 'after-conflict';
  url: string;
}

interface S18WorkbenchOptions {
  approvals?: CodeApprovalDto[];
  questions?: CodeQuestionDto[];
  attention?: CodeAttentionListDto;
}

/** S18 页面进入所需的完整共享 DTO 与真实请求路径；不把缺分类响应自动补成 active。 */
function setupS18Workbench(options: S18WorkbenchOptions = {}) {
  const session = makeS18Session();
  let approvals = [...(options.approvals ?? [makeS18Approval()])];
  let questions = [...(options.questions ?? [])];
  // 会话计数只包含服务端分类为 active 的真实待办，历史 pending 不增加活动数。
  let sessionState: CodeSessionStateDto = {
    ...makeS18State(),
    pendingApprovals: approvals.filter((item) => item.status === 'pending' && item.cardClass === 'active').length,
    pendingQuestions: questions.filter((item) => item.status === 'pending' && item.cardClass === 'active').length,
  };
  let attentionSnapshot = options.attention ?? withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]);
  let conflictDelivered = false;
  let decisionRequests = 0;
  let decisionGate: Promise<void> | null = null;
  let approvalReadGate: Promise<void> | null = null;
  let rejectDirect: { code: string; message: string; userMessage: string } | null = null;
  let dispatchWs: ((event: WsEvent) => void) | null = null;
  const sourceRequests: S18SourceRequest[] = [];
  const messagesPosts: Array<{ phase: 'before-conflict' | 'after-conflict'; body: Record<string, unknown> }> = [];
  const sendQueueWrites: Array<{ method: string; phase: 'before-conflict' | 'after-conflict'; body: unknown }> = [];
  const attentionWrites: Array<{ phase: 'before-conflict' | 'after-conflict'; body: Record<string, unknown> }> = [];
  const fallbackRequests: string[] = [];
  let stateReads = 0;
  let contextReads = 0;
  let recoveryReads = 0;

  const ok = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: true, data }), {
    status, headers: { 'content-type': 'application/json' },
  });
  const fail = (body: { code: string; message: string; userMessage: string }, status: number) =>
    new Response(JSON.stringify({ ok: false, error: body }), {
      status, headers: { 'content-type': 'application/json' },
    });
  const phase = (): 'before-conflict' | 'after-conflict' => conflictDelivered ? 'after-conflict' : 'before-conflict';

  function Bridge() {
    const { emitWsEventForTest } = useAuth();
    useEffect(() => { dispatchWs = emitWsEventForTest; }, [emitWsEventForTest]);
    return null;
  }

  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const parseBody = () => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    if (url.pathname === '/api/v1/auth/me') return ok({ user: s18Owner });
    if (url.pathname === '/api/v1/code/attention/counts') {
      return ok({ revision: attentionSnapshot.revision, quiet: attentionSnapshot.quiet, counts: attentionSnapshot.counts });
    }
    if (url.pathname === '/api/v1/code/attention/events' && method === 'PATCH') {
      const body = parseBody();
      attentionWrites.push({ phase: phase(), body });
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : [];
      if (body.action === 'read') {
        const revision = String(BigInt(attentionSnapshot.revision) + 1n);
        const nextPending = attentionSnapshot.pending.map((item) => ids.includes(item.id) && !item.readAt
          ? { ...item, readAt: occurredAt } : item);
        attentionSnapshot = { ...attentionSnapshot, revision, pending: nextPending,
          counts: { ...attentionSnapshot.counts,
            unreadCount: attentionSnapshot.pending.filter((item) => !item.readAt && !ids.includes(item.id)).length +
              attentionSnapshot.recent.flatMap((group) => group.items).filter((item) => !item.readAt && !ids.includes(item.id)).length } };
      }
      return ok({ revision: attentionSnapshot.revision, changedIds: ids, counts: attentionSnapshot.counts });
    }
    if (/^\/api\/v1\/code\/attention\/events\/[^/]+\/read$/.test(url.pathname) && method === 'PATCH') {
      const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      const body = { action: 'read', ids: [id] };
      attentionWrites.push({ phase: phase(), body });
      const revision = String(BigInt(attentionSnapshot.revision) + 1n);
      attentionSnapshot = { ...attentionSnapshot, revision,
        pending: attentionSnapshot.pending.map((item) => item.id === id && !item.readAt ? { ...item, readAt: occurredAt } : item) };
      return ok({ revision, changedIds: [id], counts: attentionSnapshot.counts });
    }
    if (url.pathname === '/api/v1/code/attention' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      return ok({ ...attentionSnapshot,
        pending: attentionSnapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: attentionSnapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        ignored: attentionSnapshot.ignored.filter((item) => !sessionId || item.sessionId === sessionId) });
    }
    if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'approval', scope: sourceId ? 'exact' : 'ordinary',
        sessionScoped: Boolean(sessionId), status, phase: phase(), url: url.pathname + url.search });
      if (sessionId && approvalReadGate) await approvalReadGate;
      return ok({ items: approvals.filter((item) => (!sessionId || item.codeSessionId === sessionId) &&
        (!sourceId || item.id === sourceId) && (!status || item.status === status)) });
    }
    if (url.pathname.startsWith('/api/v1/code/approvals/') && url.pathname.endsWith('/decision') && method === 'POST') {
      decisionRequests += 1;
      if (decisionGate) await decisionGate;
      const approvalId = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
      return ok({ approvalId, status: 'approved', decidedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/questions` && method === 'GET') {
      const sourceId = url.searchParams.get('sourceId');
      const status = url.searchParams.get('status');
      sourceRequests.push({ kind: 'question', scope: sourceId ? 'exact' : 'ordinary', sessionScoped: true,
        status, phase: phase(), url: url.pathname + url.search });
      return ok({ items: questions.filter((item) => (!sourceId || item.id === sourceId) &&
        (!status || item.status === status)) });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/messages` && method === 'POST') {
      const body = parseBody();
      messagesPosts.push({ phase: phase(), body });
      if (rejectDirect) {
        const rejection = rejectDirect;
        rejectDirect = null;
        conflictDelivered = true;
        return fail(rejection, 409);
      }
      return ok({ message: null, concurrentWarningCount: 0 }, 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/send-queue`) {
      const body = method === 'GET' ? null : parseBody();
      if (method !== 'GET') sendQueueWrites.push({ method, phase: phase(), body });
      return ok({ items: [] }, method === 'GET' ? 200 : 201);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/state`) {
      stateReads += 1;
      return ok(sessionState);
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/context`) {
      contextReads += 1;
      return ok(makeS18Context());
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/recovery`) {
      recoveryReads += 1;
      return ok(makeS18Recovery());
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/events`) {
      return ok({ items: [], lastSeq: 0, hasMore: false });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/messages` && method === 'GET') {
      const initialMessage: CodeMessageDto = {
        id: s18Ids.initialMessage, codeSessionId: s18Ids.session, senderType: 'owner', workflowSkill: 'auto',
        workflowMode: 'nbot', content: '运行中的前置任务', events: [], attachments: [], clientMsgId: null, createdAt: occurredAt,
      };
      return ok({ items: [initialMessage] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/subagents`) return ok({ items: [] });
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/lineage`) {
      return ok({ parent: session, children: [], grandchildren: [] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}/worktree`) {
      return ok({ sessionId: s18Ids.session, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
        dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
        error: null, checkedAt: occurredAt });
    }
    if (url.pathname === `/api/v1/code/status`) {
      const agentIds = ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'] as const;
      const agents = Object.fromEntries(agentIds.map((id) => [id, { id, name: id, ready: id === 'codex',
        transport: id === 'codex' ? 'acp' : 'cli' }])) as CodeWorkspaceStatusDto['agents'];
      return ok({ online: true, nodeId: s18Ids.worker, nodeKey: 's18-worker', hostname: 's18-isolated', platform: 'win32',
        lastSeenAt: occurredAt, agents, pendingApprovalsCount: sessionState.pendingApprovals,
        projects: [{ id: s18Ids.project, workerNodeId: s18Ids.worker, name: 'S18 隔离项目', absPath: 'C:/s18-isolated/project',
          activeSessionCount: 1, createdAt: occurredAt }] });
    }
    if (url.pathname === '/api/v1/code/sessions') {
      return ok({ items: url.searchParams.get('archived') === '1' ? [] : [session] });
    }
    if (url.pathname === `/api/v1/code/sessions/${s18Ids.session}`) return ok(session);
    if (url.pathname === '/api/v1/code/workflows') {
      return ok({ sourcePath: 'builtin', sourceKind: 'builtin', bundleVersion: 's18-test', skills: [], refreshedAt: occurredAt });
    }
    if (url.pathname === '/api/v1/code/permission-rules') return ok({ items: [] });
    if (url.pathname === '/api/v1/code/agent-activity') return ok({ items: [] });
    if (url.pathname === '/api/v1/backups/runs') return ok({ items: [], lastFailedRun: null });
    fallbackRequests.push(url.pathname + url.search);
    return ok({ items: [] });
  });

  render(
    <AuthProvider initialSession={storedAuth(s18Owner)} disableAutoWs={false}>
      <Bridge /><AppContent initialPath="/chat" />
    </AuthProvider>,
  );

  return {
    sourceRequests,
    messagesPosts,
    sendQueueWrites,
    attentionWrites,
    fallbackRequests,
    get stateReads() { return stateReads; },
    get contextReads() { return contextReads; },
    get recoveryReads() { return recoveryReads; },
    get decisionRequests() { return decisionRequests; },
    holdNextDecision() {
      let release!: () => void;
      decisionGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { decisionGate = null; release(); };
    },
    holdNextApprovalRead() {
      let release!: () => void;
      approvalReadGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { approvalReadGate = null; release(); };
    },
    emit(event: WsEvent) { act(() => dispatchWs?.(event)); },
    server: {
      state: () => sessionState,
      setSources(nextApprovals: CodeApprovalDto[], nextQuestions: CodeQuestionDto[],
        nextState: CodeSessionStateDto = sessionState, nextAttention = attentionSnapshot) {
        approvals = [...nextApprovals];
        questions = [...nextQuestions];
        sessionState = nextState;
        attentionSnapshot = nextAttention;
      },
      transitionToQuestionOnly() {
        approvals = [makeS18Approval({ status: 'withdrawn', cardClass: 'history', decidedAt: occurredAt,
          closedReason: '原审批已撤回' })];
        questions = [makeS18Question()];
        sessionState = { ...sessionState, pendingApprovals: 0, pendingQuestions: 1,
          session: { ...sessionState.session, status: 'running', activeRunId: s18Ids.run } };
        attentionSnapshot = withPending([s18QuestionEvent]);
        rejectDirect = { code: 'PENDING_QUESTION', message: 'Pending question blocks direct send',
          userMessage: '请先回答当前助手提问。' };
      },
      resolveApproval(status: 'approved' | 'rejected' | 'withdrawn' = 'approved') {
        approvals = [makeS18Approval({ status, cardClass: 'history', decidedAt: occurredAt }) ];
        sessionState = { ...sessionState, pendingApprovals: 0 };
      },
    },
  };
}

async function enterS18Session() {
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
}

async function waitForS18SessionReady(app: ReturnType<typeof setupS18Workbench>) {
  await waitFor(() => expect(screen.queryByText('正在连接云端…')).toBeNull());
  expect(await screen.findByText('当前轮次运行中，发送时：')).toBeInTheDocument();
  await waitFor(() => expect(app.stateReads).toBeGreaterThan(0));
  await waitFor(() => expect(app.contextReads).toBeGreaterThan(0));
}

async function waitForS18SendReady(app: ReturnType<typeof setupS18Workbench>) {
  await waitForS18SessionReady(app);
  const loadButtons = screen.getAllByRole('button', { name: /本次加载/ });
  fireEvent.click(loadButtons[0]!);
  expect(await screen.findByText('上次扫描成功')).toBeInTheDocument();
  fireEvent.click(loadButtons[0]!);
}

// S18：真实 DTO 混合分类时只给 active 卡操作入口，历史 pending 保留真实状态且不自动标读。
it('renders active and history cards together without making archived pending actionable', async () => {
  const history = makeS18Approval({ id: s18Ids.archivedApproval, workerReqId: '10000000-0000-4000-8000-000000000020',
    status: 'pending', cardClass: 'history', inactiveReason: 'archived' });
  const active = makeS18Approval();
  const app = setupS18Workbench({ approvals: [history, active], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  const historyCard = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(historyCard).getByText('仍待审批（历史，只读）')).toBeInTheDocument();
  expect(within(historyCard).getByText('旧事项已归档')).toBeInTheDocument();
  expect(within(historyCard).queryByRole('button')).toBeNull();
  expect(await screen.findByRole('button', { name: '批准执行' }, { timeout: 5000 })).toBeInTheDocument();
  await waitFor(() => expect(app.attentionWrites).toEqual([]));
});

// S18：已决历史显示真实结果，旧通知直达也不会自动标读或产生操作入口。
it('keeps a decided history result read-only with its server status', async () => {
  const history = makeS18Approval({ id: s18Ids.decidedApproval, workerReqId: '10000000-0000-4000-8000-000000000021',
    status: 'approved', cardClass: 'history', decidedAt: occurredAt });
  const app = setupS18Workbench({ approvals: [history], questions: [], attention: withPending([s18ApprovalEvent]) });
  await enterS18Session();
  const card = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(card).getByText('已批准')).toBeInTheDocument();
  expect(within(card).getByText('历史事项仅供查看')).toBeInTheDocument();
  expect(within(card).queryByRole('button')).toBeNull();
  expect(screen.queryByText('永久等待人工审批')).toBeNull();
  expect(app.attentionWrites).toEqual([]);
});

// S18：服务端 DTO 缺少 cardClass 时先完整重取，仍缺失则报错并保持只读，不泄漏原卡内容。
it('rejects a source response without cardClass and retries the real read', async () => {
  const source = makeS18Approval();
  delete source.cardClass;
  source.commandText = '不应展示的缺分类原卡';
  const app = setupS18Workbench({ approvals: [source], questions: [], attention: withPending([s18ApprovalEvent]) });
  await enterS18Session();
  expect(await screen.findByText('原事项状态暂不可用')).toBeInTheDocument();
  const ordinaryReads = app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary');
  expect(ordinaryReads.length).toBeGreaterThanOrEqual(2);
  expect(screen.queryByText('不应展示的缺分类原卡')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  expect(app.attentionWrites).toEqual([]);
});

// S18：收到已决实时帧后，精确历史 A 必须继续显示服务端真实结果，不能被本地 settled 记忆隐藏。
it('keeps the exact decided approval visible as read-only history after approval.resolved', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await waitForS18SessionReady(app);
  expect(await screen.findByRole('button', { name: '批准执行' })).toBeInTheDocument();
  app.server.resolveApproval('approved');
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: s18Ids.approval, codeSessionId: s18Ids.session, status: 'approved' } });
  const card = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(card).getByText('已批准')).toBeInTheDocument();
  expect(within(card).queryByRole('button')).toBeNull();
  expect(screen.queryByText('原事项已处理或无法访问')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
});

// S18：真实实时帧先触发重取、HTTP 成功稍后到达时，也只能由更新后的权威读取恢复历史卡。
it('reloads authoritative history when a successful decision invalidates an in-flight refresh', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await screen.findByRole('button', { name: '批准执行' }, { timeout: 5000 });
  await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeEnabled(), { timeout: 5000 });
  const releaseApprovalRead = app.holdNextApprovalRead();
  const releaseDecision = app.holdNextDecision();
  const approvalReadsBefore = app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary').length;
  fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
  await waitFor(() => expect(app.decisionRequests).toBe(1));
  app.server.resolveApproval('approved');
  app.emit({ type: 'code.approval.resolved', timestamp: occurredAt,
    payload: { approvalId: s18Ids.approval, codeSessionId: s18Ids.session, status: 'approved' } });
  await waitFor(() => expect(app.sourceRequests.filter((item) => item.kind === 'approval' &&
    item.sessionScoped && item.scope === 'ordinary').length).toBeGreaterThan(approvalReadsBefore));
  releaseDecision();
  await act(async () => { await Promise.resolve(); });
  releaseApprovalRead();
  const history = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(history).getByText('已批准')).toBeInTheDocument();
  expect(within(history).queryByRole('button')).toBeNull();
});

// S18：页面仍保留旧审批 A 时服务端已切到提问 Q；真实直发 409 后只重取服务端资格并保留草稿。
it('refreshes source cards after a server PENDING_QUESTION conflict', async () => {
  const app = setupS18Workbench({ approvals: [makeS18Approval()], questions: [],
    attention: withPending([{ ...s18ApprovalEvent, readAt: occurredAt }]) });
  await enterS18Session();
  await waitForS18SendReady(app);
  expect(await screen.findByRole('button', { name: '批准执行' })).toBeInTheDocument();
  const sourceReadsBeforeChange = app.sourceRequests.length;
  app.server.transitionToQuestionOnly();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
  // 未发 WS 变化帧时继续保留旧页面，保证随后确实从旧活动 A 发起了一次页面点击。
  expect(app.sourceRequests).toHaveLength(sourceReadsBeforeChange);
  fireEvent.click(screen.getByRole('button', { name: '打断并发送' }));
  const input = screen.getByPlaceholderText(/直接输入开发任务/);
  fireEvent.change(input, { target: { value: '发送前已写好但尚未被页面看见提问' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(app.messagesPosts).toHaveLength(1));
  const afterConflict = app.sourceRequests.filter((item) => item.phase === 'after-conflict');
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'approval' && item.scope === 'ordinary' &&
    item.sessionScoped).length).toBeGreaterThan(0));
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'question' && item.scope === 'ordinary').length)
    .toBeGreaterThan(0));
  await waitFor(() => expect(afterConflict.filter((item) => item.kind === 'approval' && item.scope === 'exact').length)
    .toBeGreaterThan(0));
  expect(app.messagesPosts[0]?.phase).toBe('before-conflict');
  expect(app.messagesPosts[0]?.body.content).toBe('发送前已写好但尚未被页面看见提问');
  expect(app.messagesPosts).toHaveLength(1);
  expect(app.sendQueueWrites).toEqual([]);
  expect(await screen.findByText('任务暂未发送')).toBeInTheDocument();
  expect(screen.getByText('请先回答当前助手提问，新的任务暂未发送。')).toBeInTheDocument();
  expect(screen.getByText('请先回答当前助手提问。')).toBeInTheDocument();
  expect(input).toHaveValue('发送前已写好但尚未被页面看见提问');
  const historyCard = await screen.findByRole('article', { name: '历史审批（只读）' });
  expect(within(historyCard).getByText('已撤回')).toBeInTheDocument();
  expect(within(historyCard).queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', { name: '批准执行' })).toBeNull();
  const activeQuestion = screen.getByText('当前活动提问 Q').closest(`[data-code-question-id="${s18Ids.question}"]`);
  expect(activeQuestion).not.toBeNull();
  expect(app.server.state()).toMatchObject({ pendingApprovals: 0, pendingQuestions: 1,
    session: { status: 'running', activeRunId: s18Ids.run } });
});

// M2-BIZ-14：普通近期动态没有原卡和 sourceId，点击后按冻结访问确认读态，不再等待审批/提问原卡。
type OrdinaryAttentionKind = 'failed' | 'disconnected' | 'aborted' | 'root_completed';

function ordinaryAttentionEvent(
  kind: OrdinaryAttentionKind,
  overrides: Partial<CodeAttentionEventDto> = {},
): CodeAttentionEventDto {
  const titles: Record<OrdinaryAttentionKind, string> = {
    failed: '运行失败', disconnected: '连接中断', aborted: '已中止', root_completed: '任务完成',
  };
  return {
    id: `dynamic-${kind}`, sessionId: approval.sessionId, kind, title: titles[kind],
    sourceId: null, occurredAt, readAt: null, ignoredAt: null, ...overrides,
  };
}

function recentAttentionGroup(item: CodeAttentionEventDto): CodeAttentionGroupDto {
  return {
    id: item.id, sessionId: item.sessionId, kind: item.kind as CodeAttentionGroupDto['kind'],
    firstAt: item.occurredAt, lastAt: item.occurredAt, sourceCount: 1,
    unreadCount: item.readAt || item.ignoredAt ? 0 : 1, items: [item], cursor: null,
  };
}

function recentAttentionSnapshot(events: CodeAttentionEventDto[], revision = '9007199254740992'): CodeAttentionListDto {
  return {
    revision, quiet: false,
    counts: {
      unreadCount: events.filter((item) => !item.readAt && !item.ignoredAt).length,
      pendingCount: 0, ignoredPendingCount: 0,
    },
    pending: [], recent: events.map(recentAttentionGroup), ignored: [], nextCursor: null,
  };
}

/** 仅在测试替身内按真实契约保留 ignored_at，只让 read 增加 read_at 并推进版本。 */
function bindLocalAttentionResponses(app: ReturnType<typeof setup>, initial: CodeAttentionListDto) {
  let snapshot = initial;
  app.useResponses((url) => {
    if (url.pathname === '/api/v1/code/attention/events') {
      const body = app.writes[app.writes.length - 1] as { action: string; ids: string[] };
      const revision = String(BigInt(snapshot.revision) + 1n);
      const markRead = (item: CodeAttentionEventDto) => body.action === 'read' && body.ids.includes(item.id) && !item.readAt
        ? { ...item, readAt: occurredAt } : item;
      snapshot = {
        ...snapshot, revision,
        pending: snapshot.pending.map(markRead),
        recent: snapshot.recent.map((group) => ({ ...group, items: group.items.map(markRead) })),
        ignored: snapshot.ignored.map(markRead),
      };
      return json({ revision: snapshot.revision, counts: snapshot.counts, changedIds: body.ids });
    }
    if (url.pathname === '/api/v1/code/attention/counts') return json(snapshot);
    if (url.pathname === '/api/v1/code/attention') {
      const sessionId = url.searchParams.get('sessionId');
      return json({
        ...snapshot,
        pending: snapshot.pending.filter((item) => !sessionId || item.sessionId === sessionId),
        recent: snapshot.recent.filter((group) => !sessionId || group.sessionId === sessionId),
        ignored: snapshot.ignored.filter((item) => !sessionId || item.sessionId === sessionId),
      });
    }
    return undefined;
  });
  return { current: () => snapshot };
}

it.each(['failed', 'disconnected', 'aborted', 'root_completed'] as const)(
  'marks a recent %s dynamic read after its session opens without waiting for a source card',
  async (kind) => {
    const event = ordinaryAttentionEvent(kind, { id: `recent-${kind}`, title: `最近动态-${kind}` });
    const other = ordinaryAttentionEvent(kind, {
      id: `other-${kind}`, sessionId: question.sessionId, title: `其他会话-${kind}`,
    });
    const app = setup(recentAttentionSnapshot([event, other]));
    const dialog = await openInbox();
    const held: Array<(response: Response) => void> = [];
    app.useSourceResponses((url) => {
      if (url.pathname === '/api/v1/code/approvals') return new Promise<Response>((resolve) => { held.push(resolve); });
      if (url.pathname.endsWith('/questions')) return new Promise<Response>((resolve) => { held.push(resolve); });
      return undefined;
    });
    fireEvent.click(await within(dialog).findByRole('button', { name: new RegExp(`^最近动态-${kind}`) }));
    await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]));
    expect(held.length).toBeGreaterThan(0);
    await act(async () => { for (const release of held) release(json({ items: [] })); });
    expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]);
  },
);

it('keeps a recent dynamic visit frozen when newer same-session and other-session events arrive', async () => {
  const clicked = ordinaryAttentionEvent('failed', { id: 'frozen-clicked', title: '点击的失败动态' });
  const other = ordinaryAttentionEvent('failed', {
    id: 'frozen-other', sessionId: question.sessionId, title: '其他会话失败动态',
  });
  const initial = recentAttentionSnapshot([clicked, other]);
  const app = setup(initial);
  const dialog = await openInbox();
  let release!: (response: Response) => void;
  app.useResponses((url) => url.pathname === '/api/v1/code/attention' &&
    url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? new Promise<Response>((resolve) => { release = resolve; }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^点击的失败动态/ }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const later = ordinaryAttentionEvent('failed', { id: 'frozen-later', title: '点击后新失败' });
  const newer = recentAttentionSnapshot([clicked, later, other], '9007199254740993');
  app.update(newer, false);
  app.useResponses(undefined);
  await act(async () => release(json(newer)));
  await waitFor(() => expect(app.writes.length).toBeGreaterThan(0));
  expect(app.writes).toEqual([{ action: 'read', ids: [clicked.id] }]);
});

it('marks only the explicitly opened ignored dynamic read and keeps its ignored state', async () => {
  const ignored = ordinaryAttentionEvent('disconnected', {
    id: 'ignored-dynamic', title: '已忽略断线动态', ignoredAt: occurredAt,
  });
  const sibling = ordinaryAttentionEvent('failed', {
    id: 'ignored-sibling', title: '同会话另一已忽略', ignoredAt: occurredAt,
  });
  const initial: CodeAttentionListDto = {
    revision: '9007199254740992', quiet: false,
    counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
    pending: [], recent: [], ignored: [ignored, sibling], nextCursor: null,
  };
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click(within(dialog).getByRole('button', { name: '已忽略' }));
  const local = bindLocalAttentionResponses(app, initial);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^已忽略断线动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]));
  expect(local.current().ignored.find((item) => item.id === ignored.id)).toMatchObject({
    readAt: occurredAt, ignoredAt: occurredAt,
  });
  expect(local.current().ignored.find((item) => item.id === sibling.id)?.readAt).toBeNull();
  const again = await openInbox();
  fireEvent.click(within(again).getByRole('button', { name: '已忽略' }));
  const ignoredRow = (await within(again).findByRole('button', { name: /^已忽略断线动态/ })).closest('li')!;
  expect(within(ignoredRow).getByRole('button', { name: /^已忽略断线动态/ })).toHaveTextContent('已读');
  expect(within(ignoredRow).getByRole('button', { name: '撤销忽略' })).toBeInTheDocument();
  expect(within(ignoredRow).queryByRole('button', { name: '标为已读' })).toBeNull();
  const siblingRow = (await within(again).findByRole('button', { name: /^同会话另一已忽略/ })).closest('li')!;
  expect(within(siblingRow).getByRole('button', { name: /^同会话另一已忽略/ })).toHaveTextContent('未读');
  fireEvent.click(within(again).getByRole('button', { name: '收件箱' }));
  expect(within(again).getByText('没有待处理事项')).toBeInTheDocument();
  expect(within(again).getByText('没有最近动态')).toBeInTheDocument();
  expect(within(again).getByText('0 条待处理')).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]);
});

it('keeps an ignored pending approval as pending while confirming only that opened item', async () => {
  const ignored = { ...approval, id: 'ignored-approval-event', ignoredAt: occurredAt };
  const initial: CodeAttentionListDto = {
    revision: '9007199254740992', quiet: false,
    counts: { unreadCount: 0, pendingCount: 1, ignoredPendingCount: 1 },
    pending: [], recent: [], ignored: [ignored], nextCursor: null,
  };
  const app = setup(initial);
  const dialog = await openInbox();
  fireEvent.click(within(dialog).getByRole('button', { name: '已忽略' }));
  bindLocalAttentionResponses(app, initial);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]));
  const again = await openInbox();
  fireEvent.click(within(again).getByRole('button', { name: '已忽略' }));
  const row = (await within(again).findByRole('button', { name: /^待审批/ })).closest('li')!;
  expect(within(row).getByRole('button', { name: /^待审批/ })).toHaveTextContent('已读 · 仍待处理');
  expect(within(row).getByRole('button', { name: '撤销忽略' })).toBeInTheDocument();
  expect(within(again).getByText('0 条未读')).toBeInTheDocument();
  expect(within(again).getByText('1 条待处理（1 条已忽略）')).toBeInTheDocument();
  fireEvent.click(within(again).getByRole('button', { name: '收件箱' }));
  expect(within(again).getByText('没有待处理事项')).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [ignored.id] }]);
});

it('writes nothing when the target session for a recent dynamic cannot be opened', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'cannot-open', title: '打不开的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  app.useSourceResponses((url) => url.pathname.endsWith('/lineage')
    ? error('INTERNAL_ERROR', 500) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^打不开的失败动态/ }));
  expect(await screen.findByText('无法打开原会话')).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('writes nothing and warns when the target session list read fails for a recent dynamic', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'read-failed', title: '读取失败的动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention' &&
    url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? error('INTERNAL_ERROR', 500) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^读取失败的动态/ }));
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

it('writes nothing when reading the session list is forbidden for a recent dynamic', async () => {
  const event = ordinaryAttentionEvent('disconnected', { id: 'forbidden-dynamic', title: '无权读取的动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention' &&
    url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? error('FORBIDDEN', 403) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^无权读取的动态/ }));
  expect(await screen.findByText(/无权查看这些事项/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /打开「需要你」/ })).toBeNull();
  expect(app.writes).toEqual([]);
});

it('writes nothing when the target session becomes unavailable during a recent dynamic visit', async () => {
  const event = ordinaryAttentionEvent('root_completed', { id: 'gone-dynamic', title: '会话已撤权动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  app.useResponses((url) => url.pathname === '/api/v1/code/attention' &&
    url.searchParams.get('sessionId') === approval.sessionId && !url.searchParams.get('view')
    ? error('NOT_FOUND', 404) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^会话已撤权动态/ }));
  expect(await screen.findByText(/部分事项.*未能/)).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

it.each(['approval', 'question'] as const)(
  'still waits for the exact %s source classification before marking it read',
  async (kind) => {
    const target = kind === 'approval' ? approval : question;
    const held: Array<{ path: string; release: (response: Response) => void }> = [];
    const sourcePath = kind === 'approval' ? '/api/v1/code/approvals'
      : `/api/v1/code/sessions/${question.sessionId}/questions`;
    const app = setup(withPending([target]), '/chat', undefined, (url) => {
      if (url.pathname !== sourcePath) return undefined;
      return new Promise<Response>((resolve) => { held.push({ path: url.pathname, release: resolve }); });
    });
    const dialog = await openInbox();
    const beforeClick = held.length;
    fireEvent.click(await within(dialog).findByRole('button', {
      name: kind === 'approval' ? /^待审批/ : /^待回答/,
    }));
    await waitFor(() => expect(held.length).toBeGreaterThan(beforeClick));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    expect(app.writes).toEqual([]);
    const card = kind === 'approval'
      ? { id: target.sourceId, codeSessionId: target.sessionId, workerReqId: 'test-worker',
          actionType: 'terminal_exec', commandText: '原审批卡的命令', status: 'pending',
          createdAt: occurredAt, cardClass: 'active' }
      : { id: target.sourceId, codeSessionId: target.sessionId, reqId: 'test-request', title: '原提问卡',
          questions: [], status: 'pending', createdAt: occurredAt, cardClass: 'active' };
    await act(async () => {
      for (const item of held) item.release(json({ items: item.path === sourcePath ? [card] : [] }));
    });
    await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [target.id] }]));
  },
);

it('does not mark an unread history approval even after its read-only source card loads', async () => {
  const historyCard = { id: approval.sourceId, codeSessionId: approval.sessionId, workerReqId: 'test-worker',
    actionType: 'terminal_exec', commandText: '历史审批原卡', status: 'approved', decidedAt: occurredAt,
    createdAt: occurredAt, cardClass: 'history' };
  const app = setup(withPending([approval]));
  app.useSourceResponses((url) => url.pathname === '/api/v1/code/approvals'
    ? json({ items: [historyCard] }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByRole('article', { name: '历史审批（只读）' })).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

// M2-BIZ-15：目标会话消息历史未成功读取前不得标读；成功后才按冻结访问确认，且不收集点击后新增来源。
async function waitForInitialCodeMessages(app: ReturnType<typeof setup>) {
  await waitFor(() => expect(app.messageRequests.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
}

it('waits for target session messages before marking a frozen recent dynamic read', async () => {
  const clicked = ordinaryAttentionEvent('failed', { id: 'msg-pending-clicked', title: '等待消息的失败动态' });
  const other = ordinaryAttentionEvent('failed', { id: 'msg-pending-other', sessionId: question.sessionId, title: '其他会话失败动态' });
  const app = setup(recentAttentionSnapshot([clicked, other]));
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname.endsWith('/messages')
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  const dialog = await openInbox();
  fireEvent.click(await within(dialog).findByRole('button', { name: /^等待消息的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(app.writes).toEqual([]);
  const later = ordinaryAttentionEvent('failed', { id: 'msg-pending-later', title: '点击后新增失败' });
  app.update(recentAttentionSnapshot([clicked, later, other], '9007199254740993'), false);
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [clicked.id] }]));
});

it.each([500, 403, 404] as const)('writes nothing when target session messages return %s', async (status) => {
  const event = ordinaryAttentionEvent('failed', { id: `msg-fail-${status}`, title: `消息失败${status}动态` });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const code = status === 500 ? 'INTERNAL_ERROR' : status === 403 ? 'FORBIDDEN' : 'NOT_FOUND';
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? error(code, status) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: new RegExp(`^${event.title}`) }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.writes).toEqual([]);
  const expected = status === 403 ? /无访问权限/ : status === 404
    ? /目标会话不存在或已无法访问/ : /暂时无法读取目标会话消息/;
  expect(await screen.findByText(expected)).toBeInTheDocument();
  const again = await openInbox();
  const row = (await within(again).findByRole('button', { name: new RegExp(`^${event.title}`) })).closest('li')!;
  expect(within(row).getByText(/未读/)).toBeInTheDocument();
  expect(within(row).getByRole('button', { name: '标为已读' })).toBeInTheDocument();
  expect(app.writes).toEqual([]);
});

it('keeps the draft and unread reminder when target session messages fail', async () => {
  const first = ordinaryAttentionEvent('failed', { id: 'msg-draft-open', title: '先打开的失败动态' });
  const app = setup(recentAttentionSnapshot([first]), '/chat', undefined, undefined, false, undefined, true);
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^先打开的失败动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]));
  const input = await screen.findByPlaceholderText(/直接输入开发任务/);
  fireEvent.change(input, { target: { value: '未发送的草稿' } });
  const failed = ordinaryAttentionEvent('failed', { id: 'msg-fail-draft', title: '保留草稿的失败动态' });
  app.update(recentAttentionSnapshot([{ ...first, readAt: occurredAt }, failed], '9007199254740993'), false);
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? error('INTERNAL_ERROR', 500) : undefined);
  const inbox = await openInbox();
  fireEvent.click(await within(inbox).findByRole('button', { name: /^保留草稿的失败动态/ }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]);
  expect(await screen.findByText(/暂时无法读取目标会话消息/)).toBeInTheDocument();
  expect(screen.getByPlaceholderText(/直接输入开发任务/)).toHaveValue('未发送的草稿');
  const again = await openInbox();
  const row = (await within(again).findByRole('button', { name: /^保留草稿的失败动态/ })).closest('li')!;
  expect(within(row).getByText(/未读/)).toBeInTheDocument();
  expect(app.writes).toEqual([{ action: 'read', ids: [first.id] }]);
});

it('marks read when the target session message history succeeds with no messages', async () => {
  const event = ordinaryAttentionEvent('root_completed', { id: 'msg-empty-success', title: '空会话完成动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const beforeClick = app.messageRequests.length;
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? json({ items: [] }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^空会话完成动态/ }));
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [event.id] }]));
  expect(app.messageRequests.length).toBeGreaterThan(beforeClick);
  expect(screen.queryByText(/无法读取目标会话消息|暂时无法读取目标会话消息/)).toBeNull();
});

it('discards pending target messages when another session visit starts', async () => {
  const first = ordinaryAttentionEvent('failed', { id: 'msg-switch-first', title: '先打开的失败动态' });
  const second = ordinaryAttentionEvent('disconnected', { id: 'msg-switch-second', sessionId: question.sessionId, title: '切换后的断线动态' });
  const app = setup(recentAttentionSnapshot([first, second]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held = new Map<string, (response: Response) => void>();
  app.useMessageResponses((url) => {
    const sessionId = url.pathname.split('/')[5] ?? '';
    if (url.pathname.endsWith('/messages')) return new Promise<Response>((resolve) => { held.set(sessionId, resolve); });
    return undefined;
  });
  fireEvent.click(await within(dialog).findByRole('button', { name: /^先打开的失败动态/ }));
  await waitFor(() => expect(held.has(approval.sessionId)).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  const again = await openInbox();
  fireEvent.click(await within(again).findByRole('button', { name: /^切换后的断线动态/ }));
  await waitFor(() => expect(held.has(question.sessionId)).toBe(true));
  await act(async () => { held.get(approval.sessionId)?.(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await act(async () => { held.get(question.sessionId)?.(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [second.id] }]));
});

it('discards pending target messages after navigating away from code', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'msg-navigate-away', title: '离开导航的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^离开导航的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  await act(async () => {
    window.history.pushState({}, '', '/chat');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('discards pending target messages after the owner session is renewed', async () => {
  const event = ordinaryAttentionEvent('failed', { id: 'msg-renewed', title: '续期中的失败动态' });
  const app = setup(recentAttentionSnapshot([event]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^续期中的失败动态/ }));
  await waitFor(() => expect(held.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await app.renewOwnerSession();
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
});

it('still waits for the exact approval source and session messages before marking read', async () => {
  const app = setup(withPending([approval]));
  const dialog = await openInbox();
  await waitForInitialCodeMessages(app);
  const held: Array<(response: Response) => void> = [];
  app.useMessageResponses((url) => url.pathname === `/api/v1/code/sessions/${approval.sessionId}/messages`
    ? new Promise<Response>((resolve) => { held.push(resolve); }) : undefined);
  fireEvent.click(await within(dialog).findByRole('button', { name: /^待审批/ }));
  expect(await screen.findByText(/原审批卡的命令/)).toBeInTheDocument();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  expect(app.writes).toEqual([]);
  await act(async () => { for (const release of held) release(json({ items: [] })); });
  await waitFor(() => expect(app.writes).toEqual([{ action: 'read', ids: [approval.id] }]));
});
