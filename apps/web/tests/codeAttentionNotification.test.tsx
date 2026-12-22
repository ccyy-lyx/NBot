import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserSummary, WsEvent } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl, setApiBaseUrl } from '../src/lib/api';
import {
  clearNotificationAttentionSnapshots,
  clearNotificationTargets,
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
  syncNotificationTargetIdentity,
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
  permissionGeneration: '1',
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

type AndroidNotificationDisplay = 'granted' | 'denied' | 'prompt';

function installAndroidNotification(
  display: AndroidNotificationDisplay | (() => Promise<{ display: AndroidNotificationDisplay }>)
) {
  const scheduled: Array<{ id: number; title: string; body: string; extra?: Record<string, unknown> }> = [];
  const listeners: Array<(event: { notification?: { extra?: Record<string, unknown> } }) => void> = [];
  // 允许传入函数以便屏障卡住指定一次权限探测（第 29 轮二次探测并发用例）。
  const resolveDisplay = async () => (typeof display === 'function' ? display() : { display });
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: {
      LocalNotifications: {
        checkPermissions: resolveDisplay,
        requestPermissions: resolveDisplay,
        schedule: async ({ notifications }) => { scheduled.push(...notifications); },
        addListener: (_event, callback) => { listeners.push(callback); return { remove: () => undefined }; },
      },
    },
  };
  return { scheduled, listeners };
}

interface TauriFake {
  invoke: ReturnType<typeof vi.fn>;
  notified: Array<Record<string, unknown>>;
  permissionState: string | (() => Promise<string>);
  pending: { kind: string; targetRef: string; [key: string]: unknown } | null;
  pendingReads: number;
  listeners: Array<{ event: string; eventId: number; handlerId: number }>;
  unlistened: Array<{ event: string; eventId: number }>;
  callbacks: Map<number, (payload: unknown) => void>;
  unregistered: number[];
  emit(event: string, payload?: unknown): void;
}

/** 复刻真实桌面壳命令集：notification_permission_state / notification_notify / notification_take_pending_action + 事件通道。 */
function installTauriShell(options: { permissionState?: string | (() => Promise<string>); pending?: { kind: string; targetRef: string; [key: string]: unknown } | null } = {}): TauriFake {
  let nextCallback = 0;
  let nextEventId = 0;
  const fake: TauriFake = {
    invoke: vi.fn(),
    notified: [],
    permissionState: options.permissionState ?? 'granted',
    pending: options.pending ?? null,
    pendingReads: 0,
    listeners: [],
    unlistened: [],
    callbacks: new Map(),
    unregistered: [],
    emit(event, payload) {
      for (const listener of [...fake.listeners]) {
        if (listener.event !== event) continue;
        const callback = fake.callbacks.get(listener.handlerId);
        callback?.(payload);
      }
    },
  };
  const invokeImpl = async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'notification_permission_state') {
      return typeof fake.permissionState === 'function' ? fake.permissionState() : fake.permissionState;
    }
    if (cmd === 'notification_notify') {
      fake.notified.push((args ?? {}) as Record<string, unknown>);
      return null;
    }
    if (cmd === 'notification_take_pending_action') {
      fake.pendingReads += 1;
      const payload = fake.pending;
      fake.pending = null;
      return payload;
    }
    if (cmd === 'plugin:event|listen') {
      const event = String(args?.event ?? '');
      const handler = Number(args?.handler ?? 0);
      const eventId = ++nextEventId;
      fake.listeners.push({ event, eventId, handlerId: handler });
      return eventId;
    }
    if (cmd === 'plugin:event|unlisten') {
      const event = String(args?.event ?? '');
      const eventId = Number(args?.eventId ?? 0);
      fake.unlistened.push({ event, eventId });
      return null;
    }
    throw new Error(`Command ${cmd} not found`);
  };
  fake.invoke.mockImplementation(invokeImpl);
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: fake.invoke,
    transformCallback: (callback: (payload: unknown) => void) => {
      const id = ++nextCallback;
      fake.callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id: number) => {
      fake.unregistered.push(id);
      fake.callbacks.delete(id);
    },
  };
  return fake;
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
  cleanup();
  delete (window as unknown as { Notification?: unknown }).Notification;
  delete window.Capacitor;
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as unknown as { __TAURI_NOTIFICATION__?: unknown }).__TAURI_NOTIFICATION__;
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  setApiBaseUrl('');
  vi.restoreAllMocks();
});

describe('S24 系统通知固定摘要、不透明引用与桌面壳窄桥', () => {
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
    const tauri = installTauriShell({ permissionState: 'granted' });
    await withSensitiveLegacyParams(async (targetRef) => {
      const shown = await showCodeAttentionNotification({ kind: 'question', targetRef });
      expect(shown).toBe(true);
    });
    expect(tauri.notified).toHaveLength(1);
    // 真实桌面壳只接收 kind/targetRef；固定标题正文与 extra 由 Rust 侧生成并校验。
    expect(tauri.notified[0]).toEqual({ kind: 'question', targetRef: expect.stringMatching(/^nt_/) });
    assertNoSensitive(tauri.notified[0], 'Tauri 载荷');
    expect(tauri.invoke).toHaveBeenCalledWith('notification_permission_state');
    expect(tauri.invoke).not.toHaveBeenCalledWith('plugin:notification|is_permission_granted');
    expect(tauri.invoke).not.toHaveBeenCalledWith('plugin:notification|notify', expect.anything());
  });

  it('拒绝未知种类与非不透明引用，通知禁用时 capability 为不可发送', async () => {
    installBrowserNotification('denied');
    const capability = await getNotificationCapability();
    expect(capability).toMatchObject({ channel: 'web', permission: 'denied', canNotify: false });
    expect(await showCodeAttentionNotification({ kind: 'failed' as never, targetRef: 'nt_abcdefghijklmnop' })).toBe(false);
    expect(await showCodeAttentionNotification({ kind: 'approval', targetRef: sensitiveSession })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('Tauri 真实权限探测：仅 granted 可发送，拒绝/禁用/未知一律不可用且零投递', async () => {
    for (const state of ['denied', 'unknown', 'disabled']) {
      const shell = installTauriShell({ permissionState: state });
      const capability = await getNotificationCapability();
      expect(capability.canNotify, `state=${state}`).toBe(false);
      expect(capability.permission === 'granted', `state=${state}`).toBe(false);
      const shown = await showCodeAttentionNotification({ kind: 'approval', targetRef: 'nt_abcdefghijklmnop' });
      expect(shown, `state=${state}`).toBe(false);
      expect(shell.notified, `state=${state}`).toHaveLength(0);
      delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    }
    const grantedShell = installTauriShell({ permissionState: 'granted' });
    expect(await getNotificationCapability()).toMatchObject({ channel: 'tauri', supported: true, permission: 'granted', canNotify: true });
    expect(grantedShell.notified).toHaveLength(0);
  });

  it('Tauri 点击回传仅消费 {kind,targetRef} 一次：暂存补取、事件驱动、丢弃额外字段，卸载与迟到注册解除订阅', async () => {
    const shell = installTauriShell({ permissionState: 'granted', pending: { kind: 'approval', targetRef: 'nt_abcdefghijklmnop', secret: 'SENS_TITLE_CMD_9f1' } });
    const clicks: Array<{ targetRef: string; kind: string | null }> = [];
    const off = registerNotificationClickHandler(() => undefined, undefined, (click) => clicks.push(click));
    // 回调早于监听：监听就绪后由壳暂存补取一次。
    await waitFor(() => expect(clicks).toHaveLength(1));
    expect(clicks[0]).toEqual({ targetRef: 'nt_abcdefghijklmnop', kind: 'approval' });
    expect(JSON.stringify(clicks)).not.toContain('SENS_TITLE_CMD_9f1');
    expect(shell.pendingReads).toBeGreaterThanOrEqual(1);
    // 再次事件但暂存为空：不重复消费、不伪造点击。
    shell.emit('nbot:notification-action', {});
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(clicks).toHaveLength(1);
    // 新点击：壳暂存 → 事件信号 → 原子取走一次。
    shell.pending = { kind: 'question', targetRef: 'nt_qrstuvwxyz012345' };
    shell.emit('nbot:notification-action', {});
    await waitFor(() => expect(clicks).toHaveLength(2));
    expect(clicks[1]).toEqual({ targetRef: 'nt_qrstuvwxyz012345', kind: 'question' });
    // 非法载荷（未知 kind / 非不透明引用）不得进入回调。
    shell.pending = { kind: 'failed', targetRef: 'nt_abcdefghijklmnop' };
    shell.emit('nbot:notification-action', {});
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(clicks).toHaveLength(2);
    off();
    expect(shell.unlistened.some((item) => item.event === 'nbot:notification-action')).toBe(true);
    expect(shell.unregistered.length).toBeGreaterThanOrEqual(1);

    // 迟到注册：事件监听结果在卸载后才返回，必须立即解除订阅且不补取投递。
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    let resolveListen: ((id: number) => void) | null = null;
    const lateClicks: unknown[] = [];
    const lateShell = installTauriShell({
      permissionState: 'granted',
      pending: { kind: 'approval', targetRef: 'nt_abcdefghijklmnop' },
    });
    const baseInvoke = lateShell.invoke.getMockImplementation();
    lateShell.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'plugin:event|listen') {
        return new Promise<number>((resolve) => { resolveListen = resolve; });
      }
      return baseInvoke?.(cmd, args);
    });
    const lateOff = registerNotificationClickHandler(() => undefined, undefined, (click) => lateClicks.push(click));
    lateOff();
    await act(async () => { resolveListen?.(9); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(lateShell.unlistened).toEqual([{ event: 'nbot:notification-action', eventId: 9 }]);
    expect(lateClicks).toHaveLength(0);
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

  it('跳转映射严格绑定服务、账号、登录、权限代与数据代；身份暂态只清退失配项并保留同登录映射', () => {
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
      { permissionGeneration: '2' },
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
    // 旧版快照清理不得误删 nt_ 映射（冷启同登录恢复由绑定生命周期核对保留）；显式清表才移除映射。
    clearNotificationAttentionSnapshots();
    expect(notificationTargetCount()).toBe(1);
    clearNotificationTargets();
    expect(notificationTargetCount()).toBe(0);

    // 权限代未确认暂态：仅清退已知身份/代际失配项，保留同一登录的映射。
    const sameLoginRef = rememberNotificationTarget({ kind: 'approval', sessionId: 's', itemId: 'i', revision: '3', binding })!;
    syncNotificationTargetIdentity({ ...binding, loginInstanceId: 'login-instance-2', permissionGeneration: '' });
    expect(notificationTargetCount()).toBe(0);
    const again = rememberNotificationTarget({ kind: 'approval', sessionId: 's', itemId: 'i', revision: '3', binding })!;
    syncNotificationTargetIdentity({ ...binding, permissionGeneration: '' });
    expect(notificationTargetCount()).toBe(1);
    expect(resolveNotificationTarget(again, binding).ok).toBe(true);
    expect(resolveNotificationTarget(sameLoginRef, binding)).toEqual({ ok: false, reason: 'missing' });
  });

  it('无 Web Crypto 安全随机源时安全失败：零映射、零发送且绝不退回 Math.random()', async () => {
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
    try {
      const randomSpy = vi.spyOn(Math, 'random');
      const ref = rememberNotificationTarget({
        kind: 'approval', sessionId: 'session-1', itemId: 'item-crypto', revision: '1', binding,
      });
      expect(ref).toBeNull();
      expect(notificationTargetCount()).toBe(0);
      expect(randomSpy).not.toHaveBeenCalled();
      installBrowserNotification('granted');
      expect(await showCodeAttentionNotification({ kind: 'approval', targetRef: 'nt_abcdefghijklmnop' })).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true, writable: true });
    }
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
// 组件级：权限前判断、8 条突发合并、冷启等待、精确原卡、失效落点与生命周期中止
// ---------------------------------------------------------------------------

const owner: UserSummary = {
  id: 'owner-1', username: 'owner', displayName: '主人', role: 'owner', status: 'active', avatarColor: 'slate',
};
const family: UserSummary = {
  id: 'family-1', username: 'family', displayName: '家人', role: 'family', status: 'active', avatarColor: 'slate',
};
const occurredAt = '2026-12-20T01:00:00Z';
const sessionId = 'session-1';

function fakeJwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sid: 'sid-1', ep: 'epoch-1', exp: 4102444800, ...claims })}.sig`;
}

function storedAuthFor(user: UserSummary, loginInstanceId = 'login-instance-1') {
  return {
    user,
    accessToken: fakeJwt({ sub: user.id }),
    refreshToken: `refresh-${user.id}`,
    expiresIn: 3600,
    apiBase: '',
    loginInstanceId,
    credentialRevision: 1,
    sid: 'sid-1',
    dataEpoch: 'epoch-1',
  };
}

const appBinding: NotificationTargetBinding = {
  apiBase: '', serviceGeneration: 0, userId: 'owner-1', role: 'owner',
  loginInstanceId: 'login-instance-1', sid: 'sid-1', dataEpoch: 'epoch-1', permissionGeneration: '1',
};

const fakeIdbStores: Record<string, Map<unknown, unknown>> = { meta: new Map(), sessions: new Map(), tombstones: new Map() };
let lastFakeDb: { onversionchange?: (() => void) | null } | null = null;
let idbOpenGated = false;
const idbOpenWaiters: Array<() => void> = [];
function releaseIdbOpen() {
  idbOpenGated = false;
  idbOpenWaiters.splice(0).forEach((fn) => fn());
}

function installFakeIdb() {
  // 上一个假 DB 触发版本变更通知，让 AuthContext 清掉模块级缓存的 DB 句柄，确保冷启用例真实走 open/加载。
  try { lastFakeDb?.onversionchange?.(); } catch { /* ignore */ }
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
  lastFakeDb = db as unknown as { onversionchange?: (() => void) | null };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      const deliver = () => { req.result = db; req.onsuccess?.(); };
      queueMicrotask(() => { if (idbOpenGated) idbOpenWaiters.push(deliver); else deliver(); });
      return req;
    },
  });
}

function seedPersistedOwner(loginInstanceId = 'login-instance-1') {
  const auth = storedAuthFor(owner, loginInstanceId);
  const key = JSON.stringify(['', loginInstanceId]);
  const iso = new Date().toISOString();
  fakeIdbStores.meta!.set('selection', { key: 'selection', apiBase: '', serviceGeneration: 0, updatedAt: iso });
  fakeIdbStores.meta!.set('current:', { key: 'current:', apiBase: '', loginInstanceId, updatedAt: iso });
  fakeIdbStores.sessions!.set(key, {
    id: key, apiBase: '', loginInstanceId, credentialRevision: 1,
    accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: owner,
    sid: 'sid-1', dataEpoch: 'epoch-1', createdAt: iso, updatedAt: iso,
  });
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(status === 200 ? { ok: true, data } : { ok: false, error: data }), { status });
}

function okCounts(revision = '7', permissionGeneration = '1') {
  return json({
    revision,
    quiet: false,
    counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
    sid: 'sid-1',
    dataEpoch: 'epoch-1',
    permissionGeneration,
  });
}

interface ApprovalRow {
  id: string;
  codeSessionId: string;
  status: string;
  cardClass: string;
  workerReqId: string;
  actionType: string;
  commandText: string;
  targetPath: string;
  projectName: string;
  createdAt: string;
  [key: string]: unknown;
}

interface QuestionRow {
  id: string;
  codeSessionId: string;
  status: string;
  cardClass: string;
  [key: string]: unknown;
}

interface CountsCall {
  index: number;
  signal: AbortSignal | null;
  abortEvents: string[];
  fromNotify: boolean;
}

interface HarnessOptions {
  user?: UserSummary;
  initialSession?: ReturnType<typeof storedAuthFor> | undefined;
  hydrateFromIdb?: boolean;
  permission?: NotificationPermission;
  countsResponse?: (ctx: { index: number; signal: AbortSignal | null; fromNotify: boolean }) => Promise<Response> | Response;
  onEmit?: (event: WsEvent) => void;
}

function renderNotificationApp(options: HarnessOptions = {}) {
  const user = options.user ?? owner;
  const requests: Array<{ method: string; path: string; search: string }> = [];
  const writes: string[] = [];
  const emitRef: { current?: (event: WsEvent) => void } = {};
  const authRef: { current: ReturnType<typeof useAuth> | null } = { current: null };
  let countsRequests = 0;
  const countsCalls: CountsCall[] = [];
  const approvals = new Map<string, ApprovalRow>();
  const questions = new Map<string, QuestionRow>();
  const session = {
    id: sessionId, title: '原会话', projectId: 'project-1', agentId: 'codex', status: 'idle',
    createdAt: occurredAt, updatedAt: occurredAt,
  };
  if (options.permission !== undefined) installBrowserNotification(options.permission);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    requests.push({ method, path: url.pathname, search: url.search });
    if (url.pathname === '/api/v1/auth/me') return json({ user });
    if (url.pathname === '/api/v1/code/attention/counts') {
      countsRequests += 1;
      const signal = (init?.signal as AbortSignal | null) ?? null;
      const stack = new Error().stack ?? '';
      const record: CountsCall = {
        index: countsRequests,
        signal,
        abortEvents: [],
        // 通知附加计数从 App.tsx 内调用；既有收件箱后台/定时刷新来自 useCodeAttention.ts。
        fromNotify: /(^|[\\/])src[\\/]App\.tsx/.test(stack),
      };
      signal?.addEventListener('abort', () => { record.abortEvents.push('abort'); }, { once: true });
      countsCalls.push(record);
      if (options.countsResponse) return options.countsResponse({ index: countsRequests, signal, fromNotify: record.fromNotify });
      return okCounts();
    }
    if (url.pathname.startsWith('/api/v1/code/attention')) {
      if (method === 'PATCH' || method === 'POST') writes.push(`${method} ${url.pathname}`);
      return json({
        revision: '7', quiet: false,
        counts: { unreadCount: 1, pendingCount: 1, ignoredPendingCount: 0 },
        pending: [], recent: [], ignored: [], nextCursor: null,
        sid: 'sid-1', dataEpoch: 'epoch-1', permissionGeneration: '1',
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
    if (url.pathname === '/api/v1/code/approvals') {
      if (method === 'POST') writes.push(`${method} ${url.pathname}`);
      const sid = url.searchParams.get('sessionId');
      const sourceId = url.searchParams.get('sourceId');
      const items = [...approvals.values()].filter((item) =>
        (!sid || item.codeSessionId === sid) && (!sourceId || item.id === sourceId));
      return json({ items });
    }
    if (url.pathname.includes('/api/v1/code/sessions/') && url.pathname.endsWith('/questions')) {
      if (method === 'POST') writes.push(`${method} ${url.pathname}`);
      const sourceId = url.searchParams.get('sourceId');
      const items = [...questions.values()].filter((item) => !sourceId || item.id === sourceId);
      return json({ items });
    }
    if (method === 'PATCH' || method === 'POST') writes.push(`${method} ${url.pathname}`);
    return json({ items: [] });
  });
  function Bridge() {
    const auth = useAuth();
    const { emitWsEventForTest } = auth;
    useEffect(() => {
      emitRef.current = emitWsEventForTest;
      authRef.current = auth;
    });
    return null;
  }
  const initialSession = options.hydrateFromIdb
    ? undefined
    : ('initialSession' in options ? options.initialSession : storedAuthFor(user, user.role === 'owner' ? 'login-instance-1' : 'login-instance-family'));
  const view = render(
    <AuthProvider initialSession={initialSession} disableAutoWs>
      <Bridge />
      <AppContent initialPath="/chat" />
    </AuthProvider>
  );
  const emit = (event: WsEvent, registerInStore = true) => {
    if (registerInStore) {
      if (event.type === 'code.approval.requested') {
        const approval = (event.payload as { approval?: ApprovalRow }).approval;
        if (approval?.id) approvals.set(approval.id, { ...approval, codeSessionId: approval.codeSessionId ?? sessionId, status: approval.status ?? 'pending', cardClass: approval.cardClass ?? 'active' });
      }
      if (event.type === 'code.question.requested') {
        const question = event.payload as unknown as QuestionRow;
        if (question?.id) questions.set(question.id, { ...question, codeSessionId: question.codeSessionId ?? sessionId, status: question.status ?? 'pending', cardClass: question.cardClass ?? 'active' });
      }
    }
    options.onEmit?.(event);
    act(() => emitRef.current?.(event));
  };
  return {
    view, requests, writes, emitRef, auth: authRef, emit, countsCalls, approvals, questions,
    get countsRequests() { return countsRequests; },
  };
}

function approvalPayload(index: number, override: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: `approval-item-${index}`,
    codeSessionId: sessionId,
    workerReqId: `worker-${index}`,
    actionType: 'terminal_exec',
    commandText: `SENS_TITLE_CMD_9f1-${index}`,
    targetPath: `C:/SENS_PATH_C3/${index}.ts`,
    projectName: `SENS_PROJECT_P4-${index}`,
    status: 'pending',
    cardClass: 'active',
    createdAt: occurredAt,
    ...override,
  };
}

function approvalEvent(index: number, override: Partial<ApprovalRow> = {}): WsEvent {
  return { type: 'code.approval.requested', timestamp: occurredAt, payload: { approval: approvalPayload(index, override) } };
}

function questionEvent(index: number, override: Partial<QuestionRow> = {}): WsEvent {
  return {
    type: 'code.question.requested',
    timestamp: occurredAt,
    payload: {
      id: `question-item-${index}`,
      codeSessionId: sessionId,
      reqId: `req-${index}`,
      title: `SENS_QUESTION_Q2-${index}`,
      status: 'pending',
      cardClass: 'active',
      responseMode: 'sync',
      questions: [],
      createdAt: occurredAt,
      ...override,
    },
  };
}

async function settle(ms = 120) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

async function waitReady(app: ReturnType<typeof renderNotificationApp>) {
  await waitFor(() => expect(app.emitRef.current).toBeTypeOf('function'));
  await settle(220);
  await waitFor(() => expect(app.countsRequests).toBeGreaterThanOrEqual(1));
}

beforeEach(() => {
  idbOpenGated = false;
  idbOpenWaiters.length = 0;
  installFakeIdb();
  FakeNotification.instances = [];
  FakeNotification.permission = 'granted';
});

describe('S24 权限前判断与合并取数', () => {
  it('通知禁用时 8 条突发事件产生 0 个附加计数请求且不展示任何通知', async () => {
    const app = renderNotificationApp({ permission: 'denied' });
    await waitReady(app);
    const baseline = app.countsRequests;
    await act(async () => {
      for (let index = 0; index < 8; index += 1) {
        app.emit(index % 2 === 0 ? approvalEvent(index) : questionEvent(index), false);
      }
      await Promise.resolve();
    });
    await settle(120);
    expect(app.countsRequests).toBe(baseline);
    expect(FakeNotification.instances).toHaveLength(0);
    expect(app.writes).toEqual([]);
  });

  it('通知启用时 8 条突发事件共享同一在途计数请求，新版本只供下一次点击且有效点击渲染精确原卡后才报成功', async () => {
    let release!: () => void;
    let hold = false;
    let revision = '7';
    const app = renderNotificationApp({
      permission: 'granted',
      countsResponse: () => {
        if (hold) {
          return new Promise<Response>((resolve) => { release = () => resolve(okCounts(revision)); });
        }
        return okCounts(revision, '1');
      },
    });
    await waitReady(app);
    await waitFor(() => expect(app.countsRequests).toBeGreaterThanOrEqual(2));
    await settle(80);
    const baseline = app.countsRequests;
    hold = true;
    await act(async () => {
      for (let index = 0; index < 8; index += 1) {
        app.emit(index % 2 === 0 ? approvalEvent(index) : questionEvent(index));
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

    // 有效点击：以当前身份核实 lineage + 精确来源 active 分类，进入 /code 后 DOM 真实渲染原卡才提示成功，零自动写。
    const first = FakeNotification.instances[0]!;
    await act(async () => { first.onclick?.(); });
    await waitFor(() => expect(window.location.pathname).toBe('/code'));
    await waitFor(() => expect(screen.getByText('已打开待处理事项')).toBeInTheDocument());
    expect(document.querySelector('[data-code-approval-id="approval-item-0"]')).not.toBeNull();
    expect(app.writes).toEqual([]);
    expect(app.requests.some((request) => request.path.endsWith('/lineage'))).toBe(true);
    expect(app.requests.some((request) => request.path === '/api/v1/code/approvals' && request.search.includes('sourceId=approval-item-0'))).toBe(true);
    expect(app.requests.some((request) => request.path === '/api/v1/code/approvals')).toBe(true);

    // 新版本到达后，下一次通知重新取稳定版本，旧映射冻结的版本不被覆盖。
    revision = '8';
    app.emit({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: '1' },
    });
    await waitFor(() => expect(app.countsRequests).toBeGreaterThanOrEqual(baseline + 2));
    await settle(80);
    const beforeNewVersionNotification = app.countsRequests;
    app.emit(questionEvent(99));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(9));
    expect(app.countsRequests).toBe(beforeNewVersionNotification + 1);
    const afterNewVersion = JSON.parse(window.localStorage.getItem('nbot.codeAttention.notificationTargets') ?? '[]') as Array<{ revision: string; ref: string }>;
    const firstRef = String(first.options.tag);
    expect(afterNewVersion.find((entry) => entry.ref === firstRef)?.revision).toBe('7');
    expect(afterNewVersion.some((entry) => entry.revision === '8')).toBe(true);
    expect(app.writes).toEqual([]);
  });

  it('lineage 可读但精确原卡为空或已归历史时安全退回 /code/attention 并提示通知已失效，零自动写', async () => {
    const app = renderNotificationApp({ permission: 'granted' });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(notificationTargetCount()).toBe(1);
    const target = FakeNotification.instances[0]!;

    // 同会话另有可见活动卡作对照；被点中的原审批仍按 pending 但已失活（精确查询为空）。
    app.approvals.set('approval-item-keep', approvalPayload(77, { createdAt: '2026-12-20T02:00:00Z' }));
    app.approvals.delete('approval-item-1');
    await act(async () => { target.onclick?.(); });
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    expect(screen.queryByText('已打开待处理事项')).toBeNull();
    expect(app.writes).toEqual([]);

    // 精确接口返回历史卡（cardClass=history）：同样按失效安全退回，绝不留在 /code。
    await act(async () => {
      app.view.unmount();
      window.localStorage.removeItem('nbot.codeAttention.notificationTargets');
      window.history.replaceState({}, '', '/chat');
    });
    const app2 = renderNotificationApp({ permission: 'granted' });
    await waitReady(app2);
    app2.emit(approvalEvent(2));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    const second = FakeNotification.instances[0]!;
    const history = app2.approvals.get('approval-item-2')!;
    app2.approvals.set('approval-item-2', { ...history, cardClass: 'history' });
    await act(async () => { second.onclick?.(); });
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    expect(window.location.pathname).not.toBe('/code');
    expect(app2.writes).toEqual([]);
  });

  it('家人登录消费旧通知只落在 / 并提示通知已失效：零 lineage/原卡/计数读取与零写', async () => {
    const app = renderNotificationApp({ user: family, permission: 'granted' });
    await waitFor(() => expect(app.emitRef.current).toBeTypeOf('function'));
    await settle(160);
    const ref = rememberNotificationTarget({
      kind: 'approval', sessionId, itemId: 'approval-item-1', revision: '7', binding: appBinding,
    })!;
    expect(notificationTargetCount()).toBe(1);
    const requestCountBefore = app.requests.length;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('nbot:notification-click', { detail: { targetRef: ref, kind: 'approval' } }));
    });
    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    expect(app.requests.slice(requestCountBefore).some((request) =>
      request.path.includes('lineage') || request.path.includes('approval') || request.path.includes('attention') || request.path.includes('questions'))).toBe(false);
    expect(app.writes).toEqual([]);
  });

  it('权限代变化立即清退旧映射，点击失效通知安全回到 /code/attention 且零自动写', async () => {
    const app = renderNotificationApp({ permission: 'granted' });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(notificationTargetCount()).toBe(1);
    const target = FakeNotification.instances[0]!;

    app.emit({
      type: 'code.attention.changed',
      timestamp: occurredAt,
      payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: '2' },
    });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));

    await act(async () => { target.onclick?.(); });
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(app.writes).toEqual([]);
  });

  it('通知计数单独收到当前身份 403 时立即走清退入口清表，不发新通知', async () => {
    let mode: 'normal' | 'deny-first-hang-rest' = 'normal';
    let deniedOnce = false;
    const hung: Array<() => void> = [];
    const app = renderNotificationApp({
      permission: 'granted',
      countsResponse: () => {
        if (mode === 'deny-first-hang-rest') {
          if (!deniedOnce) {
            deniedOnce = true;
            return json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403);
          }
          return new Promise<Response>((resolve) => {
            hung.push(() => resolve(json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403)));
          });
        }
        return okCounts();
      },
    });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(notificationTargetCount()).toBe(1);
    mode = 'deny-first-hang-rest';
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: '1' } });
    app.emit(approvalEvent(2));
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    await settle(120);
    expect(FakeNotification.instances).toHaveLength(1);
    // 清退后旧通知点击给出失效反馈，零写。
    await act(async () => { FakeNotification.instances[0]!.onclick?.(); });
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    expect(app.writes).toEqual([]);
    hung.splice(0).forEach((resolve) => resolve());
    await settle(30);
  });

  it('先显式 403 再释放迟到成功响应：失效→abort 顺序、零映射、零迟到通知', async () => {
    let gateRelease: (() => void) | null = null;
    let gateSignal: AbortSignal | null = null;
    let gated = false;
    let denyRefresh = false;
    const barrier: string[] = [];
    const app = renderNotificationApp({
      permission: 'granted',
      countsResponse: ({ signal, fromNotify }) => {
        if (denyRefresh && !fromNotify) {
          return json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403);
        }
        if (gated && fromNotify && !gateRelease) {
          gateSignal = signal;
          signal?.addEventListener('abort', () => {
            // abort 触发时必须已经完成同步失效与清表（映射为 0）。
            barrier.push(`abort:mapping=${notificationTargetCount()}`);
          }, { once: true });
          return new Promise<Response>((resolve) => {
            gateRelease = () => resolve(okCounts('9'));
          });
        }
        return okCounts();
      },
    });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    expect(notificationTargetCount()).toBe(1);
    gated = true;
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false } });
    app.emit(approvalEvent(2));
    await waitFor(() => expect(gateRelease).not.toBeNull());
    denyRefresh = true;
    // 常规刷新路径（非通知附加计数）收到当前身份 403 → 清退入口。
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '9', affectedIds: [], refetchAll: false } });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    barrier.push(`denied-observed:mapping=${notificationTargetCount()}`);
    await waitFor(() => expect(gateSignal?.aborted).toBe(true));
    await waitFor(() => expect(barrier.some((item) => item.startsWith('abort:'))).toBe(true));
    const noticesAfterDeny = FakeNotification.instances.length;
    barrier.push('release');
    await act(async () => {
      gateRelease?.();
      await new Promise((resolve) => setTimeout(resolve, 240));
    });
    barrier.push(`after:mapping=${notificationTargetCount()}`);
    // 屏障顺序：abort 触发时已同步失效并清表（mapping=0），随后观察清退结果、释放迟到成功响应、复查零副作用。
    expect(barrier).toEqual([
      'abort:mapping=0',
      'denied-observed:mapping=0',
      'release',
      'after:mapping=0',
    ]);
    expect(FakeNotification.instances.length).toBe(noticesAfterDeny);
    expect(app.writes).toEqual([]);
  });

  it('换代时旧通知请求 abort 且新请求不被旧 finally 清理；迟到旧响应零写零发', async () => {
    const gates: Array<{ signal: AbortSignal | null; release: () => void; revision: string }> = [];
    let hold = false;
    let currentGeneration = '1';
    const app = renderNotificationApp({
      permission: 'granted',
      countsResponse: ({ signal, fromNotify }) => {
        if (!hold || !fromNotify) return okCounts();
        return new Promise<Response>((resolve) => {
          const revision = `9${gates.length}`;
          const generation = currentGeneration;
          gates.push({ signal, release: () => resolve(okCounts(revision, generation)), revision });
        });
      },
    });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1));
    hold = true;
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false } });
    app.emit(approvalEvent(2));
    await waitFor(() => expect(gates).toHaveLength(1));
    // 换代：权限代推进 1 → 2，旧映射清退、旧请求中止。
    currentGeneration = '2';
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: '2' } });
    await waitFor(() => expect(gates[0]!.signal?.aborted).toBe(true));
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    const noticesAfterGeneration = FakeNotification.instances.length;
    // 释放旧代迟到成功响应：零缓存写入（下一次仍要新请求）、零映射、零迟到通知。
    await act(async () => { gates[0]!.release(); await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(FakeNotification.instances.length).toBe(noticesAfterGeneration);
    expect(notificationTargetCount()).toBe(0);
    // 新代触发新通知请求（仍挂起）；旧 finally 只按 Promise 实例清理，不得清掉新请求。
    app.emit(approvalEvent(3));
    await waitFor(() => expect(gates).toHaveLength(2));
    await act(async () => { gates[1]!.release(); await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(FakeNotification.instances.length).toBe(noticesAfterGeneration + 1);
    expect(notificationTargetCount()).toBe(1);
    const stored = JSON.parse(window.localStorage.getItem('nbot.codeAttention.notificationTargets') ?? '[]') as Array<{ revision: string; binding: { permissionGeneration: string } }>;
    expect(stored.every((entry) => entry.binding.permissionGeneration === '2')).toBe(true);
    expect(stored[0]!.revision).toBe('91');
  });

  it('切服与卸载统一中止在途通知请求，迟到响应零映射零通知', async () => {
    let hold = false;
    const gates: Array<{ signal: AbortSignal | null; release: () => void }> = [];
    const countsResponse = ({ signal, fromNotify }: { signal: AbortSignal | null; fromNotify: boolean }) => {
      if (!hold || !fromNotify) return okCounts();
      return new Promise<Response>((resolve) => {
        gates.push({ signal, release: () => resolve(okCounts('11')) });
      });
    };
    const app = renderNotificationApp({ permission: 'granted', countsResponse });
    await waitReady(app);
    hold = true;
    app.emit(approvalEvent(1));
    await waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { setApiBaseUrl('https://other.example.test'); });
    await waitFor(() => expect(gates[0]!.signal?.aborted).toBe(true));
    expect(notificationTargetCount()).toBe(0);
    await act(async () => { gates[0]!.release(); await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(FakeNotification.instances).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(app.writes).toEqual([]);

    // 卸载：在途通知请求被中止，迟到成功响应零映射零通知。
    await act(async () => {
      app.view.unmount();
      window.localStorage.clear();
      setApiBaseUrl('');
    });
    gates.length = 0;
    const app2 = renderNotificationApp({ permission: 'granted', countsResponse });
    await waitReady(app2);
    hold = true;
    app2.emit(approvalEvent(2));
    await waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { app2.view.unmount(); });
    expect(gates[0]!.signal?.aborted).toBe(true);
    await act(async () => { gates[0]!.release(); await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(FakeNotification.instances).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
  });

  it('权限等待期间发生撤权：释放权限后零通知附加计数、零映射、零通知', async () => {
    let holdPermission = false;
    let releasePermission: (() => void) | null = null;
    const shell = installTauriShell({
      permissionState: () => {
        if (!holdPermission) return Promise.resolve('granted');
        return new Promise<string>((resolve) => { releasePermission = () => resolve('granted'); });
      },
    });
    let deny = false;
    const app = renderNotificationApp({
      permission: undefined,
      countsResponse: ({ fromNotify }) => {
        if (deny && !fromNotify) return json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403);
        return okCounts();
      },
    });
    await waitReady(app);
    holdPermission = true;
    const countsBefore = app.countsRequests;
    app.emit(approvalEvent(1));
    await waitFor(() => expect(releasePermission).not.toBeNull());
    // 常规刷新收到 403 触发清退；此时通知任务仍卡在权限等待。
    deny = true;
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false } });
    await waitFor(() => expect(app.countsRequests).toBeGreaterThan(countsBefore));
    await settle(80);
    const countsAfterDeny = app.countsRequests;
    await act(async () => { releasePermission?.(); await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(app.countsRequests).toBe(countsAfterDeny);
    expect(app.countsCalls.filter((call) => call.fromNotify)).toHaveLength(0);
    expect(shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
  });

  it('无 Web Crypto 时通知流程安全失败：零映射、零发送', async () => {
    const app = renderNotificationApp({ permission: 'granted' });
    await waitReady(app);
    const original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'getRandomValues');
    Object.defineProperty(globalThis.crypto, 'getRandomValues', { value: undefined, configurable: true, writable: true });
    try {
      const randomSpy = vi.spyOn(Math, 'random');
      app.emit(approvalEvent(1));
      await settle(240);
      expect(notificationTargetCount()).toBe(0);
      expect(FakeNotification.instances).toHaveLength(0);
      expect(randomSpy).not.toHaveBeenCalled();
      expect(app.writes).toEqual([]);
    } finally {
      if (original) Object.defineProperty(globalThis.crypto, 'getRandomValues', original);
      else delete (globalThis.crypto as unknown as { getRandomValues?: unknown }).getRandomValues;
    }
  });

  it('冷启恢复中保留映射、冻结版本与待消费点击，权限代确认后只消费一次并打开精确原卡', async () => {
    // 服务代为本模块当前权威代际（前序切服用例会推进模块级代际），映射按同一服务代绑定。
    const coldBinding: NotificationTargetBinding = { ...appBinding, serviceGeneration: getApiBaseGeneration() };
    const ref = rememberNotificationTarget({
      kind: 'approval', sessionId, itemId: 'approval-item-1', revision: '7', binding: coldBinding,
    })!;
    expect(notificationTargetCount()).toBe(1);
    seedPersistedOwner();
    idbOpenGated = true;
    let holdFirstCounts = true;
    let releaseCounts: (() => void) | null = null;
    const app = renderNotificationApp({
      hydrateFromIdb: true,
      permission: undefined,
      countsResponse: () => {
        if (holdFirstCounts) {
          return new Promise<Response>((resolve) => {
            releaseCounts = () => resolve(okCounts('7', '1'));
          });
        }
        return okCounts('7', '1');
      },
    });
    app.approvals.set('approval-item-1', approvalPayload(1));
    // 真实桌面壳：点击回调早于页面监听 → 壳暂存一次等待前端取走。
    const shell = installTauriShell({
      permissionState: 'granted',
      pending: { kind: 'approval', targetRef: ref },
    });
    await settle(50);
    expect(app.countsRequests).toBe(0);
    expect(notificationTargetCount()).toBe(1); // 恢复中绝不清空同登录映射

    await act(async () => { releaseIdbOpen(); await new Promise((resolve) => setTimeout(resolve, 80)); });
    // 登录已恢复但权限代尚未确认：监听已注册并取走壳暂存点击，App 暂存等待权威绑定，仍不发请求、不导航。
    await waitFor(() => expect(shell.pendingReads).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(releaseCounts).not.toBeNull());
    expect(notificationTargetCount()).toBe(1);
    expect(window.location.pathname).not.toBe('/code');
    expect(app.requests.some((request) => request.path.endsWith('/lineage'))).toBe(false);

    (releaseCounts as unknown as (() => void) | null)?.();
    holdFirstCounts = false;
    await waitFor(() => expect(window.location.pathname).toBe('/code'));
    await waitFor(() => expect(screen.getByText('已打开待处理事项')).toBeInTheDocument());
    expect(document.querySelector('[data-code-approval-id="approval-item-1"]')).not.toBeNull();
    expect(notificationTargetCount()).toBe(1);
    expect(app.requests.filter((request) => request.path.endsWith('/lineage'))).toHaveLength(1);
    expect(shell.notified).toHaveLength(0);
    expect(app.writes).toEqual([]);
  });

  it('冷启后权威权限代与映射失配：清退旧映射，点击暂存失效通知安全回到 /code/attention', async () => {
    const ref = rememberNotificationTarget({
      kind: 'approval', sessionId, itemId: 'approval-item-1', revision: '7',
      binding: { ...appBinding, serviceGeneration: getApiBaseGeneration() },
    })!;
    seedPersistedOwner();
    const app = renderNotificationApp({
      hydrateFromIdb: true,
      permission: undefined,
      countsResponse: () => okCounts('7', '2'),
    });
    const shell = installTauriShell({ permissionState: 'granted', pending: { kind: 'approval', targetRef: ref } });
    await waitFor(() => expect(shell.pendingReads).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(app.countsRequests).toBeGreaterThanOrEqual(1));
    await settle(200);
    expect(notificationTargetCount()).toBe(0);
    await waitFor(() => expect(window.location.pathname).toBe('/code/attention'));
    expect(await screen.findByText('通知已失效')).toBeInTheDocument();
    expect(app.requests.some((request) => request.path.endsWith('/lineage'))).toBe(false);
    expect(app.writes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 第 29 轮（M2-BIZ-43 / M2-ENG-11 / M2-ENG-14）：发送函数内部第二次异步平台权限探测
// 返回后、真正调用平台发送前必须再同步复核当前任务与绑定；等待期间失效即零投递。
// ---------------------------------------------------------------------------

/** Tauri 第二次权限探测屏障：第 1 次探测立即 granted，第 2 次（共用发送出口内部）挂起等待释放。 */
function installSecondTauriProbeBarrier() {
  let probeCount = 0;
  let releaseSecond: (() => void) | null = null;
  const shell = installTauriShell({
    permissionState: () => {
      probeCount += 1;
      if (probeCount === 1) return Promise.resolve('granted');
      return new Promise<string>((resolve) => {
        releaseSecond = () => resolve('granted');
      });
    },
  });
  return {
    shell,
    probeCount: () => probeCount,
    armed: () => releaseSecond !== null,
    release: () => { releaseSecond?.(); },
  };
}

/** Android 共用出口第二次权限探测屏障：第 1 次 checkPermissions 立即 granted，第 2 次挂起等待释放。 */
function installSecondAndroidProbeBarrier() {
  let probeCount = 0;
  let releaseSecond: (() => void) | null = null;
  const android = installAndroidNotification(() => {
    probeCount += 1;
    if (probeCount === 1) return Promise.resolve({ display: 'granted' as const });
    return new Promise<{ display: AndroidNotificationDisplay }>((resolve) => {
      releaseSecond = () => resolve({ display: 'granted' });
    });
  });
  return {
    android,
    probeCount: () => probeCount,
    armed: () => releaseSecond !== null,
    release: () => { releaseSecond?.(); },
  };
}

/** 释放第二次权限探测并留足微任务/异步链时间，观察是否发生平台投递。 */
async function releaseSecondProbeAndSettle(release: () => void, ms = 240) {
  await act(async () => {
    release();
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** 在同一页面内真实换号到家人账号（走 AuthProvider.setSession，不直接注入状态）。 */
async function switchNotificationAppToFamily(app: ReturnType<typeof renderNotificationApp>) {
  await act(async () => {
    const auth = storedAuthFor(family, 'login-instance-family');
    const ok = await app.auth.current!.setSession({
      kind: 'login',
      auth: { user: family, accessToken: auth.accessToken, refreshToken: auth.refreshToken },
      origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
    });
    expect(ok).toBe(true);
  });
  await waitFor(() => expect(app.auth.current?.user?.role).toBe('family'));
}

describe('S24 第 29 轮：第二次权限探测窗口失效零投递（M2-BIZ-43 / M2-ENG-11 / M2-ENG-14）', () => {
  it('Tauri 换号到家人：第二次权限探测期间切换账号，释放 granted 后零投递、零映射、零写', async () => {
    const barrier = installSecondTauriProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    await switchNotificationAppToFamily(app);
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    const storedBeforeRelease = window.localStorage.getItem('nbot.codeAttention.notificationTargets');
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBe(storedBeforeRelease);
    expect(app.writes).toEqual([]);
  });

  it('Tauri 显式 403/撤权：第二次权限探测期间清退，释放 granted 后零投递且映射保持 0', async () => {
    const barrier = installSecondTauriProbeBarrier();
    let deny = false;
    const app = renderNotificationApp({
      permission: undefined,
      countsResponse: ({ fromNotify }) => {
        if (deny && !fromNotify) return json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403);
        return okCounts();
      },
    });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    deny = true;
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false } });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBeNull();
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBeNull();
    expect(app.writes).toEqual([]);
  });

  it('Tauri 权限代推进：第二次权限探测期间换代，释放 granted 后零投递并清退旧映射', async () => {
    const barrier = installSecondTauriProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false, permissionGeneration: '2' } });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    const storedBeforeRelease = window.localStorage.getItem('nbot.codeAttention.notificationTargets');
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBe(storedBeforeRelease);
    expect(app.writes).toEqual([]);
  });

  it('Tauri 切服：第二次权限探测期间切换服务，释放 granted 后零投递并清退旧映射', async () => {
    const barrier = installSecondTauriProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    await act(async () => { setApiBaseUrl('https://other.example.test'); });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    const storedBeforeRelease = window.localStorage.getItem('nbot.codeAttention.notificationTargets');
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBe(storedBeforeRelease);
    expect(app.writes).toEqual([]);
  });

  it('Tauri 卸载：第二次权限探测期间卸载，释放 granted 后零投递且不改写既有映射', async () => {
    const barrier = installSecondTauriProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    const storedBeforeUnmount = window.localStorage.getItem('nbot.codeAttention.notificationTargets');
    await act(async () => { app.view.unmount(); });
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBe(storedBeforeUnmount);
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.shell.notified).toHaveLength(0);
    expect(notificationTargetCount()).toBe(1);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBe(storedBeforeUnmount);
  });

  it('Tauri 同一有效主人身份：第二次权限探测正常释放 granted，投递 1 次且映射保持 1', async () => {
    const barrier = installSecondTauriProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    await releaseSecondProbeAndSettle(barrier.release);
    await waitFor(() => expect(barrier.shell.notified).toHaveLength(1));
    expect(barrier.shell.notified[0]).toEqual({
      kind: 'approval',
      targetRef: expect.stringMatching(/^nt_[A-Za-z0-9_-]{16}$/),
    });
    expect(notificationTargetCount()).toBe(1);
    expect(app.writes).toEqual([]);
  });

  it('Android 显式 403/撤权：第二次权限探测期间清退，释放 granted 后零投递、映射保持 0', async () => {
    const barrier = installSecondAndroidProbeBarrier();
    let deny = false;
    const app = renderNotificationApp({
      permission: undefined,
      countsResponse: ({ fromNotify }) => {
        if (deny && !fromNotify) return json({ code: 'FORBIDDEN', message: 'forbidden', userMessage: '无权限' }, 403);
        return okCounts();
      },
    });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    deny = true;
    app.emit({ type: 'code.attention.changed', timestamp: occurredAt, payload: { revision: '8', affectedIds: [], refetchAll: false } });
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.android.scheduled).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBeNull();
    expect(app.writes).toEqual([]);
  });

  it('Android 换号到家人：第二次权限探测期间切换账号，释放 granted 后零投递、零映射', async () => {
    const barrier = installSecondAndroidProbeBarrier();
    const app = renderNotificationApp({ permission: undefined });
    await waitReady(app);
    app.emit(approvalEvent(1));
    await waitFor(() => expect(barrier.armed()).toBe(true));
    expect(barrier.probeCount()).toBe(2);
    expect(notificationTargetCount()).toBe(1);
    await switchNotificationAppToFamily(app);
    await waitFor(() => expect(notificationTargetCount()).toBe(0));
    await releaseSecondProbeAndSettle(barrier.release);
    expect(barrier.android.scheduled).toHaveLength(0);
    expect(notificationTargetCount()).toBe(0);
    expect(window.localStorage.getItem('nbot.codeAttention.notificationTargets')).toBeNull();
    expect(app.writes).toEqual([]);
  });

  it('共用通知出口在最终权限探测后复核 shouldDeliver：Web、Android、Tauri 三出口转 false 均零投递', async () => {
    const targetRef = 'nt_abcdefghijklmnop';
    const makeShouldDeliver = () => {
      let calls = 0;
      return () => {
        calls += 1;
        return calls === 1;
      };
    };

    installBrowserNotification('granted');
    expect(await showCodeAttentionNotification({
      kind: 'approval', targetRef, shouldDeliver: makeShouldDeliver(),
    })).toBe(false);
    expect(FakeNotification.instances).toHaveLength(0);
    delete (window as unknown as { Notification?: unknown }).Notification;

    const android = installAndroidNotification('granted');
    expect(await showCodeAttentionNotification({
      kind: 'question', targetRef, shouldDeliver: makeShouldDeliver(),
    })).toBe(false);
    expect(android.scheduled).toHaveLength(0);
    delete window.Capacitor;

    const shell = installTauriShell({ permissionState: 'granted' });
    expect(await showCodeAttentionNotification({
      kind: 'approval', targetRef, shouldDeliver: makeShouldDeliver(),
    })).toBe(false);
    expect(shell.notified).toHaveLength(0);
  });
});
