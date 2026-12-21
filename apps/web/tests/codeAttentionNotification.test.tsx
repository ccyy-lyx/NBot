import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserSummary, WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import {
  clearNotificationAttentionSnapshots,
  fixedNotificationSummary,
  getNotificationCapability,
  MAX_NOTIFICATION_TARGETS,
  notificationBindingKey,
  notificationTargetCount,
  registerNotificationClickHandler,
  rememberNotificationTarget,
  resolveNotificationTarget,
  showApprovalNotification,
  showCodeAttentionNotification,
  syncNotificationTargetBinding,
  type NotificationTargetBinding,
} from '../src/lib/nativeBridge';

const binding: NotificationTargetBinding = {
  apiBase: 'https://nbot.example.test',
  serviceGeneration: 2,
  loginInstanceId: 'login-instance-1',
  userId: 'owner-1',
  role: 'owner',
  sid: 'sid-1',
  dataEpoch: 'epoch-1',
  permissionGeneration: 'pg-1',
};

const markers = [
  'SENS_TITLE_CMD_9f1',
  'SENS_QUESTION_Q2',
  'SENS_PATH_C3',
  'SENS_PROJECT_P4',
  'SENS_TOKEN_T5',
];
const sensitiveSession = 'sess-secret-7a';
const sensitiveItem = 'item-secret-8b';

function assertNoSensitive(value: unknown, label: string) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const marker of markers) expect(text, `${label} 泄露 ${marker}`).not.toContain(marker);
  expect(text, `${label} 泄露会话 ID`).not.toContain(sensitiveSession);
  expect(text, `${label} 泄露原事项 ID`).not.toContain(sensitiveItem);
  expect(text, `${label} 泄露令牌`).not.toContain('Bearer');
}

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static instances: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(public readonly title: string, public readonly options: NotificationOptions = {}) {
    FakeNotification.instances.push(this);
  }
}

function installBrowserNotification(permission: NotificationPermission) {
  FakeNotification.permission = permission;
  FakeNotification.instances = [];
  Object.defineProperty(window, 'Notification', {
    value: FakeNotification,
    configurable: true,
    writable: true,
  });
}

function installAndroidNotification(display: 'granted' | 'denied' | 'prompt') {
  const scheduled: Array<{ id: number; title: string; body: string; extra?: Record<string, unknown> }> = [];
  const listeners: Array<(event: { notification?: { extra?: Record<string, unknown> } }) => void> = [];
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: {
      LocalNotifications: {
        checkPermissions: async () => ({ display }),
        requestPermissions: async () => ({ display }),
        schedule: async ({ notifications }) => { scheduled.push(...notifications); },
        addListener: (_event, callback) => { listeners.push(callback); return { remove: () => undefined }; },
      },
    },
  };
  return { scheduled, listeners };
}

function installTauriNotification(granted = true) {
  const notified: Array<Record<string, unknown>> = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'plugin:notification|is_permission_granted') return granted;
    if (cmd === 'plugin:notification|notify') {
      notified.push((args ?? {}) as Record<string, unknown>);
      return null;
    }
    if (cmd === 'plugin:notification|request_permission') return granted ? 'granted' : 'denied';
    return null;
  });
  (window as unknown as { __TAURI_INTERNALS__?: { invoke: typeof invoke } }).__TAURI_INTERNALS__ = { invoke };
  return { notified, invoke };
}

async function withSensitiveLegacyParams(run: (targetRef: string) => Promise<unknown>) {
  const ref = rememberNotificationTarget({
    kind: 'question',
    sessionId: sensitiveSession,
    itemId: sensitiveItem,
    revision: '42',
    binding,
  });
  expect(ref).toMatch(/^nt_[A-Za-z0-9_-]{16}$/);
  expect(ref).not.toContain(sensitiveSession);
  expect(ref).not.toContain(sensitiveItem);
  const result = await run(ref!);
  return { ref: ref!, result };
}

afterEach(() => {
  delete (window as unknown as { Notification?: unknown }).Notification;
  delete window.Capacitor;
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('S24 系统通知固定摘要与不透明引用', () => {
  it('浏览器、Capacitor/Android 与 Tauri 三个出口均输出固定摘要且不泄露虚构敏感标记', async () => {
    installBrowserNotification('granted');
    const { ref } = await withSensitiveLegacyParams(async (targetRef) => {
      const shown = await showApprovalNotification({
        kind: 'question',
        targetRef,
        approvalId: sensitiveItem,
        sessionId: sensitiveSession,
        title: `NBot · ${markers[0]} ${markers[3]}`,
        body: `${markers[2]} ${markers[1]} ${markers[4]}`,
      });
      expect(shown).toBe(true);
    });
    expect(FakeNotification.instances).toHaveLength(1);
    const browser = FakeNotification.instances[0]!;
    expect(browser.title).toBe(fixedNotificationSummary('question').title);
    expect(browser.options.body).toBe(fixedNotificationSummary('question').body);
    expect(browser.options.tag).toBe(ref);
    expect(browser.options.data).toEqual({ kind: 'question', targetRef: ref });
    assertNoSensitive(browser.title, '浏览器标题');
    assertNoSensitive(browser.options, '浏览器选项');
    expect(browser.title).not.toContain(sensitiveSession);

    delete (window as unknown as { Notification?: unknown }).Notification;
    const android = installAndroidNotification('granted');
    await withSensitiveLegacyParams(async (targetRef) => {
      const shown = await showCodeAttentionNotification({ kind: 'approval', targetRef });
      expect(shown).toBe(true);
    });
    expect(android.scheduled).toHaveLength(1);
    expect(android.scheduled[0]!.title).toBe(fixedNotificationSummary('approval').title);
    expect(android.scheduled[0]!.body).toBe(fixedNotificationSummary('approval').body);
    expect(android.scheduled[0]!.extra).toEqual({ route: '/code', kind: 'approval', targetRef: expect.stringMatching(/^nt_/) });
    assertNoSensitive(android.scheduled[0]!.title, 'Android 标题');
    assertNoSensitive(android.scheduled[0]!.body, 'Android 正文');
    assertNoSensitive(android.scheduled[0]!.extra, 'Android 扩展字段');

    delete window.Capacitor;
    const tauri = installTauriNotification(true);
    await withSensitiveLegacyParams(async (targetRef) => {
      const shown = await showCodeAttentionNotification({ kind: 'question', targetRef });
      expect(shown).toBe(true);
    });
    expect(tauri.notified).toHaveLength(1);
    const options = (tauri.notified[0] as { options?: Record<string, unknown> }).options ?? {};
    expect(options.title).toBe(fixedNotificationSummary('question').title);
    expect(options.body).toBe(fixedNotificationSummary('question').body);
    expect(options.extra).toEqual({ kind: 'question', targetRef: expect.stringMatching(/^nt_/) });
    assertNoSensitive(options.title, 'Tauri 标题');
    assertNoSensitive(options.body, 'Tauri 正文');
    assertNoSensitive(options.extra, 'Tauri 扩展字段');
    expect(tauri.invoke).toHaveBeenCalledWith('plugin:notification|is_permission_granted');
  });

  it('拒绝未知种类与非不透明引用，通知禁用时 capability 为不可发送', async () => {
    installBrowserNotification('denied');
    const capability = await getNotificationCapability();
    expect(capability).toMatchObject({ channel: 'web', permission: 'denied', canNotify: false });
    expect(await showCodeAttentionNotification({ kind: 'failed' as never, targetRef: 'nt_abcdefghijklmnop' })).toBe(false);
    expect(await showCodeAttentionNotification({ kind: 'approval', targetRef: sensitiveSession })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('通知映射最多保留 1,000 条，超限淘汰最旧项且引用保持不透明短值', () => {
    const refs: string[] = [];
    for (let index = 0; index < MAX_NOTIFICATION_TARGETS + 1; index += 1) {
      const ref = rememberNotificationTarget({
        kind: index % 2 === 0 ? 'approval' : 'question',
        sessionId: `session-${index}`,
        itemId: `item-${index}`,
        revision: String(index),
        binding,
      });
      expect(ref).toBeTruthy();
      refs.push(ref!);
    }
    expect(notificationTargetCount()).toBe(MAX_NOTIFICATION_TARGETS);
    expect(new Set(refs).size).toBe(refs.length);
    for (const ref of refs.slice(0, 5)) {
      expect(ref).toMatch(/^nt_[A-Za-z0-9_-]{16}$/);
      expect(ref).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/i);
    }
    expect(resolveNotificationTarget(refs[0]!, binding)).toEqual({ ok: false, reason: 'missing' });
    const newest = resolveNotificationTarget(refs[refs.length - 1]!, binding);
    expect(newest.ok).toBe(true);
    if (newest.ok) {
      expect(newest.target.sessionId).toBe(`session-${MAX_NOTIFICATION_TARGETS}`);
      expect(newest.target.revision).toBe(String(MAX_NOTIFICATION_TARGETS));
    }
  });

  it('跳转映射严格绑定服务、账号、登录、权限代与数据代，变化即失效或清退', () => {
    const ref = rememberNotificationTarget({
      kind: 'approval',
      sessionId: 'session-bind',
      itemId: 'item-bind',
      revision: '7',
      binding,
    })!;
    expect(resolveNotificationTarget(ref, binding).ok).toBe(true);
    expect(resolveNotificationTarget('nt_missingref0000', binding)).toEqual({ ok: false, reason: 'missing' });
    expect(resolveNotificationTarget('not-opaque', binding)).toEqual({ ok: false, reason: 'invalid' });
    expect(resolveNotificationTarget(ref, null)).toEqual({ ok: false, reason: 'invalid' });

    const mutations: Array<Partial<NotificationTargetBinding>> = [
      { apiBase: 'https://other.example.test' },
      { serviceGeneration: 3 },
      { userId: 'owner-2' },
      { role: 'family' },
      { loginInstanceId: 'login-instance-2' },
      { sid: 'sid-2' },
      { dataEpoch: 'epoch-2' },
      { permissionGeneration: 'pg-2' },
    ];
    for (const mutation of mutations) {
      const changed = { ...binding, ...mutation };
      expect(notificationBindingKey(changed)).not.toBe(notificationBindingKey(binding));
      const secondRef = rememberNotificationTarget({
        kind: 'approval', sessionId: 'session-bind', itemId: 'item-bind', revision: '7', binding,
      })!;
      expect(resolveNotificationTarget(secondRef, changed)).toEqual({ ok: false, reason: 'stale' });
      expect(resolveNotificationTarget(secondRef, binding)).toEqual({ ok: false, reason: 'missing' });
    }

    const keptRef = rememberNotificationTarget({
      kind: 'question', sessionId: 'session-keep', itemId: 'item-keep', revision: null, binding,
    })!;
    syncNotificationTargetBinding({ ...binding, dataEpoch: 'epoch-9' });
    expect(resolveNotificationTarget(keptRef, binding)).toEqual({ ok: false, reason: 'missing' });
    expect(notificationTargetCount()).toBe(0);

    rememberNotificationTarget({ kind: 'question', sessionId: 's', itemId: 'i', revision: '1', binding });
    clearNotificationAttentionSnapshots();
    expect(notificationTargetCount()).toBe(0);
  });

  it('通知点击只把不透明引用交给订阅者，旧 sessionId 载荷不触发新引用回调', () => {
    const clicks: Array<{ targetRef: string; kind: string | null }> = [];
    const off = registerNotificationClickHandler(() => undefined, undefined, (click) => clicks.push(click));
    const ref = rememberNotificationTarget({ kind: 'approval', sessionId: sensitiveSession, itemId: sensitiveItem, revision: '5', binding })!;
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef: ref, kind: 'approval' } }));
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { sessionId: sensitiveSession } }));
    expect(clicks).toEqual([{ targetRef: ref, kind: 'approval' }]);
    off();
    window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef: ref, kind: 'approval' } }));
    expect(clicks).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 组件级：权限前判断、8 条突发合并、换代清退与有效/失效点击
// ---------------------------------------------------------------------------

const owner: UserSummary = {
  id: 'owner-1', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const occurredAt = '2026-12-20T01:00:00Z';

function fakeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sid: 'sid-1', ep: 'epoch-1', exp: 4102444800, ...claims })}.sig`;
}

const storedAuth = {
  user: owner,
  accessToken: fakeJwt({}),
  refreshToken: 'refresh-owner',
  expiresIn: 3600,
  apiBase: '',
  loginInstanceId: 'login-instance-1',
  credentialRevision: 1,
  sid: 'sid-1',
  dataEpoch: 'epoch-1',
};

const fakeIdbStores: Record<string, Map<unknown, unknown>> = { meta: new Map(), sessions: new Map(), tombstones: new Map() };
function installFakeIdb() {
  for (const store of Object.values(fakeIdbStores)) store.clear();
  const db = {
    objectStoreNames: { contains: (name: string) => name in fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in fakeIdbStores)) fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: { oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null } = {
        oncomplete: null, onabort: null, onerror: null,
      };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') for (const name of storeNames) fakeIdbStores[name] = new Map(draft[name]!);
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: { result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
          result: undefined, error: null, onsuccess: null, onerror: null,
        };
        pending += 1;
        queueMicrotask(() => {
          try { req.result = run(); req.onsuccess?.(); } catch (error) {
            req.error = error; req.onerror?.(); settled = true; tx.onabort?.(); return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      return Object.assign(tx, {
        abort: () => { if (!settled) { settled = true; tx.onabort?.(); } },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => { draft[name]?.delete(key); return undefined; }),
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
      queueMicrotask(() => { req.result = db; req.onsuccess?.(); });
      return req;
    },
  });
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(status === 200 ? { ok: true, data } : { ok: false, error: data }), { status });
}

interface HarnessOptions {
  countsGate?: () => Promise<void> | undefined;
  countsRevision?: () => string;
}

function renderNotificationApp(options: HarnessOptions = {}) {
  const requests: Array<{ method: string; path: string; search: string }> = [];
  const writes: string[] = [];
  const emitRef: { current?: (event: WsEvent) => void } = {};
  let countsRequests = 0;
  const session = {
    id: 'session-1', title: '原会话', projectId: 'project-1', agentId: 'codex', status: 'idle',
    createdAt: occurredAt, updatedAt: occurredAt,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, search: url.search });
    if (url.pathname === '/api/v1/auth/me') return json({ user: owner });
    if (url.pathname === '/api/v1/code/attention/counts') {
      countsRequests += 1;
      const gate = options.countsGate?.();
      if (gate) await gate;
      return json({
        revision: options.countsRevision?.() ?? '7',
        quiet: false,
        counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
      });
    }
    if (url.pathname.startsWith('/api/v1/code/attention')) {
      if (method === 'PATCH' || method === 'POST') writes.push(`${method} ${url.pathname}`);
      return json({
        revision: '7', quiet: false,
        counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
        pending: [], recent: [], ignored: [], nextCursor: null,
      });
    }
    if (url.pathname.includes('/visits')) {
      writes.push(`${method} ${url.pathname}`);
      return json({});
    }
    if (url.pathname === '/api/v1/code/sessions') return json({ items: [session] });
    if (url.pathname === '/api/v1/code/status') return json({ online: false, projects: [], agents: {} });
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/lineage')) {
      const sid = decodeURIComponent(url.pathname.split('/')[5] ?? session.id);
      return json({ parent: { ...session, id: sid }, children: [], grandchildren: [] });
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/messages')) {
      if (method === 'POST') writes.push(`${method} ${url.pathname}`);
      return json({ items: [] });
    }
    if (url.pathname === '/api/v1/code/approvals' || url.pathname.endsWith('/questions')) {
      if (method === 'POST') writes.push(`${method} ${url.pathname}`);
      return json({ items: [] });
    }
    if (method === 'PATCH' || method === 'POST') writes.push(`${method} ${url.pathname}`);
    return json({ items: [] });
  });
  function Bridge() {
    const { emitWsEventForTest } = useAuth();
    useEffect(() => { emitRef.current = emitWsEventForTest; }, [emitWsEventForTest]);
    return null;
  }
  render(
    <AuthProvider initialSession={storedAuth} disableAutoWs>
      <Bridge />
      <AppContent initialPath="/chat" />
    </AuthProvider>
  );
  return {
    requests, writes, emitRef,
    get countsRequests() { return countsRequests; },
    emit(event: WsEvent) { act(() => emitRef.current?.(event)); },
  };
}

function questionEvent(index: number): WsEvent {
  return {
    type: 'code.question.requested',
    timestamp: occurredAt,
    payload: {
      id: `question-item-${index}`,
      codeSessionId: `session-${index}`,
      reqId: `req-${index}`,
      title: `SENS_QUESTION_Q2-${index}`,
      status: 'pending',
      cardClass: 'active',
      responseMode: 'sync',
      questions: [],
      createdAt: occurredAt,
    },
  };
}

function approvalEvent(index: number): WsEvent {
  return {
    type: 'code.approval.requested',
    timestamp: occurredAt,
    payload: {
      approval: {
        id: `approval-item-${index}`,
        codeSessionId: `session-${index}`,
        workerReqId: `worker-${index}`,
        actionType: 'terminal_exec',
        commandText: `SENS_TITLE_CMD_9f1-${index}`,
        targetPath: `C:/SENS_PATH_C3/${index}.ts`,
        projectName: `SENS_PROJECT_P4-${index}`,
        status: 'pending',
        cardClass: 'active',
        createdAt: occurredAt,
      },
    },
  };
}

beforeEach(() => {
  installFakeIdb();
});

describe('S24 权限前判断与合并取数', () => {
  it('通知禁用时 8 条突发事件产生 0 个附加计数请求且不展示任何通知', async () => {
    installBrowserNotification('denied');
    const app = renderNotificationApp();
    await waitFor(() => expect(app.emitRef.current).toBeTypeOf('function'));
    await waitFor(() => expect(app.countsRequests).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const baseline = app.countsRequests;
    await act(async () => {
      for (let index = 0; index < 8; index += 1) {
        app.emitRef.current?.(index % 2 === 0 ? approvalEvent(index) : questionEvent(index));
      }
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(app.countsRequests).toBe(baseline);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(app.writes).toEqual([]);
  });

  it('通知启用时 8 条突发事件共享同一在途计数请求，新版本只供下一次点击且点击零自动写', async () => {
    installBrowserNotification('granted');
    let release!: () => void;
    let hold = false;
    let revision = '7';
    const app = renderNotificationApp({
      countsGate: () => (hold ? new Promise<void>((resolve) => { release = resolve; }) : undefined),
      countsRevision: () => revision,
    });
    await waitFor(() => expect(app.emitRef.current).toBeTypeOf('function'));
    await waitFor(() => expect(app.countsRequests).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const baseline = app.countsRequests;
    hold = true;
    await act(async () => {
      for (let index = 0; index < 8; index += 1) {
        app.emitRef.current?.(index % 2 === 0 ? approvalEvent(index) : questionEvent(index));
      }
      await Promise.resolve();
    });
    await waitFor(() => expect(app.countsRequests).toBe(baseline + 1));
    expect(FakeNotification.instances).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    hold = false;
    await act(async () => { release(); });
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(8));
    expect(app.countsRequests).toBe(baseline + 1);
    expect(notificationTargetCount()).toBe(8);
    expect(app.writes).toEqual([]);
    for (const instance of FakeNotification.instances) {
      expect(['有新的审批等待处理', '有新的提问等待回答']).toContain(instance.title);
      assertNoSensitive(instance.title, '组件通知标题');
      assertNoSensitive(instance.options, '组件通知选项');
      expect(String(instance.options.tag)).toMatch(/^nt_[A-Za-z0-9_-]{16}$/);
      expect(String(instance.options.tag)).not.toContain('session-');
      expect(String(instance.options.tag)).not.toContain('item-');
    }
    const frozenTargets = JSON.parse(window.localStorage.getItem('nbot.codeAttention.notificationTargets') ?? '[]') as Array<{ revision: string }>;
    expect(frozenTargets.every((entry) => entry.revision === '7')).toBe(true);

    // 有效点击：进入 S18 原卡分类页并留下待处理导航，零自动写（无旧 PATCH read、无 visits、无批次写）。
    const first = FakeNotification.instances[0]!;
    await act(async () => { first.onclick?.(); });
    await waitFor(() => expect(window.location.pathname).toBe('/code'));
    expect(app.writes).toEqual([]);
    expect(app.requests.some((request) => request.path.endsWith('/lineage'))).toBe(true);
    expect(app.requests.some((request) => request.path === '/api/v1/code/approvals')).toBe(true);

    // 新版本到达后，下一次通知重新取稳定版本，旧映射冻结的版本不被覆盖。
    revision = '8';
    app.emit({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '8', affectedIds: [], refetchAll: false },
    });
    await waitFor(() => expect(app.countsRequests).toBeGreaterThanOrEqual(baseline + 2));
    const beforeNewVersionNotification = app.countsRequests;
    await act(async () => { app.emitRef.current?.(questionEvent(99)); });
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(9));
    expect(app.countsRequests).toBe(beforeNewVersionNotification + 1);
    const afterNewVersion = JSON.parse(window.localStorage.getItem('nbot.codeAttention.notificationTargets') ?? '[]') as Array<{ revision: string; ref: string }>;
    const firstRef = String(first.options.tag);
    expect(afterNewVersion.find((entry) => entry.ref === firstRef)?.revision).toBe('7');
    expect(afterNewVersion.some((entry) => entry.revision === '8')).toBe(true);
    expect(app.writes).toEqual([]);
  });

  it('权限代或数据代变化立即清退旧映射，点击失效通知安全回到有权界面且零自动写', async () => {
    installBrowserNotification('granted');
    const app = renderNotificationApp();
    await waitFor(() => expect(app.emitRef.current).toBeTypeOf('function'));
    await waitFor(() => expect(app.countsRequests).toBeGreaterThan(0));
    await act(async () => { app.emitRef.current?.(approvalEvent(1)); });
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(notificationTargetCount()).toBe(1);
    const target = FakeNotification.instances[0]!;

    app.emit({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: 'pg-2' },
    });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));

    await act(async () => { target.onclick?.(); });
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(app.writes).toEqual([]);
  });
});
