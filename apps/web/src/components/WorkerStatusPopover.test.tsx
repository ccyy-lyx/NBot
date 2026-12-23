/**
 * S4：桌面端浮层认出这台电脑 + 代际隔离定向测试（apps/web）
 * 覆盖：
 * 1. Tauri 桌面壳窄命令/事件解析与 generation 校验；纯 Web / 手机端零调用 no-op；
 * 2. 同 sid 自然续期只更新令牌不重置在线；换号/退出/切服/权限代/数据代变化立即失效旧代；
 * 3. 过代事件、旧 401、旧在线探测、他机在线状态均不得把本机显示为在线；
 * 4. 原入口展示当前中枢、本机识别、仅匹配时显示「本机在线」、通俗原因/确认时间；
 *    家人无主人详情与控制按钮；needs_repair / revoked 显式确认重配后先等待中枢确认再上线。
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeWorkspaceStatusDto, UserSummary, WorkerDeviceStatus } from '@nbot/shared';
import { AuthProvider, useAuth, type AuthContextValue } from '../context/AuthContext';
import { useDesktopWorker, type DesktopWorkerAuthInput, type DesktopWorkerView } from '../hooks/useDesktopWorker';
import {
  ApiClientError,
  getApiBaseGeneration,
  NBotApiClient,
  setApiBaseUrl,
} from '../lib/api';
import {
  isDesktopWorkerSupported,
  parseWorkerSessionEnvelope,
  parseWorkerShellStatus,
  parseWorkerStatusEvent,
  syncWorkerSession,
  WORKER_STATUS_EVENT,
  type WorkerShellState,
  type WorkerShellStatus,
} from '../lib/desktopWorker';
import { WorkerStatusPopover } from './WorkerStatusPopover';

const BASE_A = 'https://hub-a.example.test';
const BASE_B = 'https://hub-b.example.test';
const SID_A = '11111111-1111-4111-8111-111111111111';
const EP_A = '22222222-2222-4222-8222-222222222222';
const EP_B = '44444444-4444-4444-8444-444444444444';
const SID_B = '33333333-3333-4333-8333-333333333333';
const USER_A = '55555555-5555-4555-8555-555555555555';
const INSTALL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const INSTALL_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONN_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONN_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CONN_C = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const LOGIN_A = 'login-fixture-a';
const LOGIN_B = 'login-fixture-b';
const CONFIRMED_AT = '2026-12-22T03:04:05.000Z';

const OWNER: UserSummary = {
  id: USER_A,
  username: 'owner-fixture',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};
const FAMILY: UserSummary = {
  id: '66666666-6666-4666-8666-666666666666',
  username: 'family-fixture',
  displayName: '家人',
  role: 'family',
  status: 'active',
  avatarColor: 'blue',
};

type CmdHandler = (args: Record<string, unknown> | undefined) => unknown | Promise<unknown>;

interface FakeTauri {
  calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }>;
  callsFor(cmd: string): Array<{ cmd: string; args: Record<string, unknown> | undefined }>;
  listenerCount(event: string): number;
  emit(event: string, payload: unknown): void;
}

function installFakeTauri(handlers: Record<string, CmdHandler> = {}): FakeTauri {
  const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
  const callbacks = new Map<number, (payload: unknown) => void>();
  const listeners: Array<{ event: string; eventId: number; handlerId: number }> = [];
  let nextCallback = 1;
  let nextEventId = 1;
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === 'plugin:event|listen') {
      const event = String(args?.event ?? '');
      const handlerId = Number(args?.handler ?? 0);
      const eventId = nextEventId++;
      listeners.push({ event, eventId, handlerId });
      return eventId;
    }
    if (cmd === 'plugin:event|unlisten') {
      const event = String(args?.event ?? '');
      const eventId = Number(args?.eventId ?? 0);
      const index = listeners.findIndex((item) => item.event === event && item.eventId === eventId);
      if (index >= 0) listeners.splice(index, 1);
      return null;
    }
    const handler = handlers[cmd];
    if (!handler) throw new Error(`Command ${cmd} not found`);
    return handler(args);
  });
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: (callback: (payload: unknown) => void) => {
      const id = nextCallback++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id: number) => {
      callbacks.delete(id);
    },
  };
  return {
    calls,
    callsFor: (cmd) => calls.filter((call) => call.cmd === cmd),
    listenerCount: (event) => listeners.filter((item) => item.event === event).length,
    emit: (event, payload) => {
      for (const listener of [...listeners]) {
        if (listener.event !== event) continue;
        callbacks.get(listener.handlerId)?.({ event, id: listener.eventId, payload });
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function wireEnvelope(
  status: Partial<WorkerShellStatus> & { state: WorkerShellState },
  bridge: { handle: string; sequence: number }
): Record<string, unknown> {
  return {
    generation: status.generation ?? 0,
    state: status.state,
    ...(status.installId !== undefined ? { installId: status.installId } : {}),
    ...(status.connectionId !== undefined ? { connectionId: status.connectionId } : {}),
    ...(status.reasonCode !== undefined ? { reasonCode: status.reasonCode } : {}),
    ...(status.lastConfirmedAt !== undefined ? { lastConfirmedAt: status.lastConfirmedAt } : {}),
    bridgeHandle: bridge.handle,
    bridgeSequence: bridge.sequence,
  };
}

function workspaceStatus(
  overrides: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  return {
    online: true,
    nodeId: 'node-local',
    nodeKey: 'home-pc',
    hostname: '书房电脑',
    platform: 'win32',
    lastSeenAt: CONFIRMED_AT,
    agents: {
      codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
    } as CodeWorkspaceStatusDto['agents'],
    projects: [],
    pendingApprovalsCount: 0,
    ...overrides,
  };
}

function apiStub(getCodeStatus = vi.fn(async () => workspaceStatus())) {
  return {
    getCodeStatus,
  } as unknown as DesktopWorkerAuthInput['api'];
}

function makeHookInput(
  overrides: Partial<DesktopWorkerAuthInput> = {}
): DesktopWorkerAuthInput {
  return {
    authHydrating: false,
    accessToken: 'fixture-access-token-a',
    apiBase: BASE_A,
    serviceGeneration: 0,
    userId: USER_A,
    role: 'owner',
    sid: SID_A,
    dataEpoch: EP_A,
    permissionGeneration: '1001',
    loginInstanceId: LOGIN_A,
    credentialRevision: 1,
    authGeneration: 1,
    api: apiStub(),
    ...overrides,
  };
}

function HookHarness({
  input,
  capture,
}: {
  input: DesktopWorkerAuthInput;
  capture: (view: DesktopWorkerView) => void;
}) {
  const view = useDesktopWorker(input);
  capture(view);
  return (
    <div
      data-testid="hook-view"
      data-state={view.status?.state ?? 'none'}
      data-online={String(view.localOnline)}
      data-hub={view.hubCheck}
    />
  );
}

function encodeTokenSegment(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeAccessToken(sid: string | null, ep: string | null, user: UserSummary): string {
  return `${encodeTokenSegment({ alg: 'HS256', typ: 'JWT' })}.${encodeTokenSegment({
    sub: user.id,
    role: user.role,
    sid,
    ep,
  })}.fixture-signature`;
}

function storedSession(user: UserSummary, overrides: Record<string, unknown> = {}) {
  const sid = user.role === 'owner' ? SID_A : null;
  const dataEpoch = user.role === 'owner' ? EP_A : null;
  return {
    accessToken: makeAccessToken(sid, dataEpoch, user),
    refreshToken: 'fixture-refresh-token',
    user,
    apiBase: BASE_A,
    loginInstanceId: user.role === 'owner' ? LOGIN_A : 'login-family-fixture',
    credentialRevision: 1,
    sid,
    dataEpoch,
    ...overrides,
  };
}

let authRef: AuthContextValue | null = null;

function BootstrapProbe({ autoGetMe = true }: { autoGetMe?: boolean }) {
  const auth = useAuth();
  authRef = auth;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!autoGetMe || startedRef.current || !auth.accessToken) return;
    startedRef.current = true;
    void auth.api.getMe().catch(() => undefined);
  }, [autoGetMe, auth.accessToken, auth.api]);
  return null;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status >= 400 ? { ok: false, error: data } : { ok: true, data }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

function installHttpFetcher(options: {
  mePermissionGeneration?: string;
  hub?: (
    url: URL
  ) =>
    | CodeWorkspaceStatusDto
    | Promise<CodeWorkspaceStatusDto>
    | Response
    | Promise<Response>;
  workerDevices?: (
    url: URL,
    init?: RequestInit
  ) => Response | unknown | Promise<Response | unknown>;
} = {}) {
  const requests: Array<{ path: string; search: string; authorization: string | null }> = [];
  const hubCalls: string[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    requests.push({
      path: url.pathname,
      search: url.search,
      authorization: new Headers(init?.headers).get('Authorization'),
    });
    if (url.pathname === '/api/v1/auth/me') {
      return jsonResponse({
        user: OWNER,
        sid: SID_A,
        dataEpoch: EP_A,
        permissionGeneration: options.mePermissionGeneration ?? '1001',
      });
    }
    if (url.pathname === '/api/v1/code/status') {
      const installId = url.searchParams.get('installId');
      hubCalls.push(installId ?? '');
      if (options.hub) {
        const result = await options.hub(url);
        if (result instanceof Response) return result;
        return jsonResponse(result);
      }
      return jsonResponse(workspaceStatus({ online: true }));
    }
    if (url.pathname === '/api/v1/code/worker-devices') {
      const result = options.workerDevices
        ? await options.workerDevices(url, init)
        : { items: [] };
      if (result instanceof Response) return result;
      return jsonResponse(result);
    }
    if (url.pathname === '/api/v1/auth/logout') return jsonResponse({ loggedOut: true });
    return jsonResponse({});
  });
  return { fetchSpy, requests, hubCalls };
}

function renderOwnerPopover(options: {
  propStatus?: CodeWorkspaceStatusDto | null;
  autoGetMe?: boolean;
  sessionOverrides?: Record<string, unknown>;
  onCreateSession?: (params: {
    projectId: string;
    agentId: string;
    title?: string;
  }) => Promise<void>;
  onAuthorizeLocalDir?: (target?: { installId?: string }) => Promise<void>;
} = {}) {
  const session = storedSession(OWNER, options.sessionOverrides);
  const props = {
    status: options.propStatus ?? null,
    onCreateSession: options.onCreateSession ?? (async () => undefined),
    onAuthorizeLocalDir: options.onAuthorizeLocalDir ?? (async () => undefined),
  };
  const view = render(
    <AuthProvider initialSession={session} disableAutoWs>
      <BootstrapProbe autoGetMe={options.autoGetMe !== false} />
      <WorkerStatusPopover {...props} />
    </AuthProvider>
  );
  return { view, session, props };
}

async function openPopover() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '主力电脑与 7 大外部助手状态' }));
}

afterEach(() => {
  cleanup();
  authRef = null;
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  setApiBaseUrl('');
  vi.restoreAllMocks();
});

/* ============================== 1. 窄桥接、环境探测与 API 状态查询 ============================== */

describe('S4 桌面壳窄桥接与状态查询契约', () => {
  // 场景：纯 Web / 手机（Capacitor）与未注入桌面壳时不得触发任何壳调用
  it('纯 Web 与手机端零调用：环境探测、命令封装与事件订阅均安全 no-op', async () => {
    expect(isDesktopWorkerSupported()).toBe(false);
    const listener = vi.fn();
    const off = (await import('../lib/desktopWorker')).subscribeWorkerStatus(listener);
    off();
    const result = await syncWorkerSession({
      base: BASE_A,
      accessToken: 'fixture-token',
      userId: USER_A,
      sid: SID_A,
      role: 'owner',
      dataEpoch: EP_A,
      permissionGeneration: '1001',
      loginInstanceId: LOGIN_A,
      serviceGeneration: 0,
    });
    expect(result).toEqual({ ok: false, code: 'unsupported', message: '' });

    const invoke = vi.fn();
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke };
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    } as unknown as Window['Capacitor'];
    expect(isDesktopWorkerSupported()).toBe(false);
    const mobileResult = await syncWorkerSession({
      base: BASE_A,
      accessToken: 'fixture-token',
      userId: USER_A,
      sid: SID_A,
      role: 'owner',
      dataEpoch: EP_A,
      permissionGeneration: '1001',
      loginInstanceId: LOGIN_A,
      serviceGeneration: 0,
    });
    expect(mobileResult).toEqual({ ok: false, code: 'unsupported', message: '' });
    expect(invoke).not.toHaveBeenCalled();

    // Hook 在纯 Web / 手机端同样立即空转：不查询状态、不读取本机代理
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    const getCodeStatus = vi.fn(async () => workspaceStatus());
    let view: DesktopWorkerView | null = null;
    render(
      <HookHarness
        input={makeHookInput({ api: apiStub(getCodeStatus) })}
        capture={(value) => {
          view = value;
        }}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect((view as DesktopWorkerView | null)?.supported).toBe(false);
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(getCodeStatus).not.toHaveBeenCalled();
  });

  // 场景：壳返回或事件畸形（generation 非整数/负数、未知状态、缺桥接令牌）一律拒绝
  it('严格解析状态信封与事件：校验 generation 非负整数、状态枚举与桥接令牌', () => {
    expect(parseWorkerShellStatus({ generation: 1, state: 'online' })).toEqual({
      generation: 1,
      state: 'online',
    });
    expect(parseWorkerShellStatus({ generation: -1, state: 'online' })).toBeNull();
    expect(parseWorkerShellStatus({ generation: 1.5, state: 'online' })).toBeNull();
    expect(parseWorkerShellStatus({ generation: '2', state: 'online' })).toBeNull();
    expect(parseWorkerShellStatus({ generation: 2, state: 'ready' })).toBeNull();
    expect(parseWorkerShellStatus({ generation: 2, state: 'online', installId: 42 })).toBeNull();
    expect(parseWorkerShellStatus({ generation: 2, state: 'online', reasonCode: '' })).toBeNull();

    expect(
      parseWorkerSessionEnvelope({
        generation: 2,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
        bridgeHandle: 'bridge-a',
        bridgeSequence: 2,
      })
    ).toEqual({
      status: {
        generation: 2,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
      },
      bridge: { handle: 'bridge-a', sequence: 2 },
    });
    expect(
      parseWorkerSessionEnvelope({ generation: 2, state: 'online', bridgeSequence: 2 })
    ).toBeNull();
    expect(
      parseWorkerSessionEnvelope({ generation: 2, state: 'online', bridgeHandle: 'h' })
    ).toBeNull();
    expect(
      parseWorkerStatusEvent({
        event: WORKER_STATUS_EVENT,
        id: 1,
        payload: { generation: 4, state: 'offline', reasonCode: 'connection_lost' },
      })
    ).toEqual({ generation: 4, state: 'offline', reasonCode: 'connection_lost' });
    expect(parseWorkerStatusEvent({ generation: 4, state: 'offline' })).toEqual({
      generation: 4,
      state: 'offline',
    });
    expect(parseWorkerStatusEvent({ payload: { generation: -3, state: 'online' } })).toBeNull();
  });

  // 场景：api.ts 旧调用路径保持不变；桌面传入 installId 时走专属查询；非法 installId 直接拒绝不落到全局查询
  it('getCodeStatus：无参数旧路径不变，传入 installId 走专属查询，非法标识拒绝且不发请求', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonResponse(workspaceStatus({ online: false })));
    const client = new NBotApiClient({ getAccessToken: () => 'fixture-access-token' });
    await client.getCodeStatus();
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('/api/v1/code/status');

    await client.getCodeStatus(` ${INSTALL_A.toUpperCase()} `);
    expect(String(fetchSpy.mock.calls[1]![0])).toBe(
      `/api/v1/code/status?installId=${INSTALL_A}`
    );

    expect(() => client.getCodeStatus('not-a-uuid')).toThrow(ApiClientError);
    try {
      client.getCodeStatus('not-a-uuid');
      expect.unreachable('非法 installId 必须拒绝');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiClientError);
      expect((error as ApiClientError).userMessage).toBe('设备标识格式不正确');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // 场景：桌面壳存在时窄命令按 Rust camelCase 参数封装并返回解析结果
  it('Tauri 桌面环境：sync 快照字段与后续命令桥接令牌按壳契约传递', async () => {
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-1', sequence: 2 }
        ),
    });
    expect(isDesktopWorkerSupported()).toBe(true);
    const first = await syncWorkerSession({
      base: BASE_A,
      accessToken: 'fixture-access-token',
      userId: USER_A,
      sid: SID_A,
      role: 'owner',
      dataEpoch: EP_A,
      permissionGeneration: '1001',
      loginInstanceId: LOGIN_A,
      serviceGeneration: 0,
    });
    expect(first.ok).toBe(true);
    expect(fake.callsFor('sync_worker_session')[0]!.args).toMatchObject({
      snapshot: {
        base: BASE_A,
        accessToken: 'fixture-access-token',
        userId: USER_A,
        sid: SID_A,
        role: 'owner',
        dataEpoch: EP_A,
        permissionGeneration: '1001',
        loginInstanceId: LOGIN_A,
        serviceGeneration: 0,
      },
    });
    expect(
      (fake.callsFor('sync_worker_session')[0]!.args as { snapshot: Record<string, unknown> })
        .snapshot
    ).not.toHaveProperty('bridgeHandle');

    const second = await syncWorkerSession(
      {
        base: BASE_A,
        accessToken: 'fixture-access-token-2',
        userId: USER_A,
        sid: SID_A,
        role: 'owner',
        dataEpoch: EP_A,
        permissionGeneration: '1001',
        loginInstanceId: LOGIN_A,
        serviceGeneration: 0,
      },
      { handle: 'bridge-1', sequence: 2 }
    );
    expect(second.ok).toBe(true);
    expect(fake.callsFor('sync_worker_session')[1]!.args).toMatchObject({
      snapshot: { bridgeHandle: 'bridge-1', bridgeSequence: 2 },
    });
  });
});

/* ============================== 2. Hook 同步、续期与代际隔离 ============================== */

describe('S4 useDesktopWorker 续期与代际隔离', () => {
  // 场景：壳 online 只代表可通信，必须再以同一 installId 查询中枢 online 才显示本机在线
  it('本机在线需壳状态 online（installId+connectionId）且适配 installId 的中枢查询确认 online', async () => {
    const hub = deferred<CodeWorkspaceStatusDto>();
    const getCodeStatus = vi.fn(() => hub.promise);
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 3,
            state: 'online',
            installId: INSTALL_A,
            connectionId: CONN_A,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-a', sequence: 2 }
        ),
    });
    let view: DesktopWorkerView | null = null;
    render(<HookHarness input={makeHookInput({ api: apiStub(getCodeStatus) })} capture={(v) => { view = v; }} />);

    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_A));
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');
    expect(fake.listenerCount(WORKER_STATUS_EVENT)).toBe(1);

    await act(async () => {
      hub.resolve(workspaceStatus({ online: true, hostname: '书房电脑' }));
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('verified');
    expect((view as DesktopWorkerView | null)?.hubStatus?.hostname).toBe('书房电脑');
  });

  // 场景：他机/全局在线而当前中枢尚未确认这安装时，壳 online 也不得显示本机在线
  it('他机在线不代表本机在线：installId 专属查询未确认时保持非在线', async () => {
    const getCodeStatus = vi.fn(async () => workspaceStatus({ online: false, hostname: '客厅电脑' }));
    installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 }
        ),
    });
    let view: DesktopWorkerView | null = null;
    render(<HookHarness input={makeHookInput({ api: apiStub(getCodeStatus) })} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_A));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.hubCheck).toBe('mismatch'));
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(getCodeStatus).not.toHaveBeenCalledWith(undefined);
  });

  // 场景：壳状态 online 但缺 installId / connectionId 时不得回退全局查询，也不得显示在线
  it('壳 online 缺 installId/connectionId：不发起全局状态查询且不显示在线', async () => {
    const getCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope({ generation: 3, state: 'online' }, { handle: 'bridge-a', sequence: 2 }),
    });
    let view: DesktopWorkerView | null = null;
    render(
      <HookHarness
        input={makeHookInput({ api: apiStub(getCodeStatus) })}
        capture={(value) => {
          view = value;
        }}
      />
    );
    await waitFor(() => expect((view as DesktopWorkerView | null)?.hubCheck).toBe('mismatch'));
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(getCodeStatus).not.toHaveBeenCalled();
  });

  // 场景：旧窗口令牌被壳拒绝后立即清状态并熔断，后续自动续期或重新登录都不得再握手抢回窗口
  it('旧窗口 stale_window：清空状态并禁止再自动同步覆盖新窗口；重启被拒同样清在线', async () => {
    let syncCalls = 0;
    const staleGetCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    const fake = installFakeTauri({
      sync_worker_session: () => {
        syncCalls += 1;
        throw new Error('窗口会话已失效，请刷新页面后重试');
      },
    });
    let view: DesktopWorkerView | null = null;
    const firstInput = makeHookInput({ api: apiStub(staleGetCodeStatus) });
    const { rerender } = render(
      <HookHarness input={firstInput} capture={(value) => { view = value; }} />
    );
    await waitFor(() => expect(syncCalls).toBe(1));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.windowStale).toBe(true));
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.actionError).toBe(
      '当前窗口会话已失效，请刷新页面后重试'
    );
    expect((view as DesktopWorkerView | null)?.canRestart).toBe(false);

    // 同身份续期与换新身份均不得再发起 sync_worker_session 抢回窗口
    rerender(
      <HookHarness
        input={{ ...firstInput, accessToken: 'renewed-token-after-stale', credentialRevision: 2 }}
        capture={(value) => { view = value; }}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(syncCalls).toBe(1);
    rerender(
      <HookHarness
        input={{
          ...firstInput,
          accessToken: 'new-login-token-after-stale',
          sid: SID_B,
          loginInstanceId: LOGIN_B,
        }}
        capture={(value) => { view = value; }}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(syncCalls).toBe(1);
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.windowStale).toBe(true);
    expect((view as DesktopWorkerView | null)?.actionError).toBe(
      '当前窗口会话已失效，请刷新页面后重试'
    );

    // 重启被壳判定旧窗口失效：旧在线状态立即清空，后续过代/同代事件不再生效
    cleanup();
    vi.restoreAllMocks();
    const restartFake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 9, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-z', sequence: 2 }
        ),
      restart_worker_runtime: () => {
        throw new Error('窗口会话已失效，请刷新页面后重试');
      },
    });
    const onlineGetCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    let secondView: DesktopWorkerView | null = null;
    render(
      <HookHarness
        input={makeHookInput({ api: apiStub(onlineGetCodeStatus) })}
        capture={(value) => {
          secondView = value;
        }}
      />
    );
    await waitFor(() => expect((secondView as DesktopWorkerView | null)?.localOnline).toBe(true));
    act(() => {
      (secondView as DesktopWorkerView | null)?.restart();
    });
    await waitFor(() => expect((secondView as DesktopWorkerView | null)?.windowStale).toBe(true));
    expect((secondView as DesktopWorkerView | null)?.status).toBeNull();
    expect((secondView as DesktopWorkerView | null)?.localOnline).toBe(false);
    await act(async () => {
      restartFake.emit(WORKER_STATUS_EVENT, {
        generation: 9,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
      });
    });
    expect((secondView as DesktopWorkerView | null)?.status).toBeNull();
    expect((secondView as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(fake.callsFor('sync_worker_session').length).toBe(1);
  });

  // 场景：同主体同 sid 自然续期（新 access token / credentialRevision）只续期更新令牌，不失效、不重启、不重查在线
  it('同 sid 自然续期不断连：携带原桥接令牌续期同步，不调用 invalidate 且保持本机在线', async () => {
    let syncCalls = 0;
    const getCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    const fake = installFakeTauri({
      sync_worker_session: () => {
        syncCalls += 1;
        return wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 + (syncCalls - 1) }
        );
      },
      invalidate_worker_session: () => {
        throw new Error('同 sid 续期不应触发失效');
      },
    });
    let view: DesktopWorkerView | null = null;
    const firstInput = makeHookInput({
      accessToken: 'fixture-access-token-a1',
      credentialRevision: 1,
      authGeneration: 1,
      api: apiStub(getCodeStatus),
    });
    const { rerender } = render(
      <HookHarness input={firstInput} capture={(v) => { view = v; }} />
    );
    await waitFor(() => expect(syncCalls).toBe(1));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    expect(getCodeStatus).toHaveBeenCalledTimes(1);

    const renewedInput = {
      ...firstInput,
      accessToken: 'fixture-access-token-a2',
      credentialRevision: 2,
      authGeneration: 2,
    };
    rerender(<HookHarness input={renewedInput} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(syncCalls).toBe(2));
    expect(fake.callsFor('invalidate_worker_session')).toHaveLength(0);
    const renewedSnapshot = (
      fake.callsFor('sync_worker_session')[1]!.args as {
        snapshot: Record<string, unknown>;
      }
    ).snapshot;
    expect(renewedSnapshot.accessToken).toBe('fixture-access-token-a2');
    expect(renewedSnapshot.bridgeHandle).toBe('bridge-a');
    expect(renewedSnapshot.bridgeSequence).toBe(2);
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(true);
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('verified');
    expect(getCodeStatus).toHaveBeenCalledTimes(1);
  });

  // 场景：同 sid 续期前发出的旧在途状态查询迟到 401，不得覆盖续期后新窗口的核验结果
  it('同 sid 续期期间的旧 401 被丢弃，续期后按新令牌重新核验在线', async () => {
    const firstProbe = deferred<CodeWorkspaceStatusDto>();
    const secondProbe = deferred<CodeWorkspaceStatusDto>();
    const getCodeStatus = vi
      .fn()
      .mockReturnValueOnce(firstProbe.promise)
      .mockReturnValueOnce(secondProbe.promise);
    let syncCalls = 0;
    const fake = installFakeTauri({
      sync_worker_session: () => {
        syncCalls += 1;
        return wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 + (syncCalls - 1) }
        );
      },
    });
    let view: DesktopWorkerView | null = null;
    const firstInput = makeHookInput({
      accessToken: 'fixture-token-old',
      api: apiStub(getCodeStatus),
    });
    const { rerender } = render(
      <HookHarness input={firstInput} capture={(value) => { view = value; }} />
    );
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledTimes(1));
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');

    rerender(
      <HookHarness
        input={{ ...firstInput, accessToken: 'fixture-token-renewed', credentialRevision: 2 }}
        capture={(value) => { view = value; }}
      />
    );
    await waitFor(() => expect(syncCalls).toBe(2));
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledTimes(2));
    expect(fake.callsFor('invalidate_worker_session')).toHaveLength(0);

    await act(async () => {
      firstProbe.reject(
        new ApiClientError(401, {
          code: 'UNAUTHORIZED',
          message: 'old token expired',
          userMessage: '登录状态已过期',
        })
      );
    });
    expect((view as DesktopWorkerView | null)?.hubError).toBeNull();
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');

    await act(async () => {
      secondProbe.resolve(workspaceStatus({ online: true }));
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    expect((view as DesktopWorkerView | null)?.hubError).toBeNull();
  });

  // 场景：换号/切换安装后旧代立即失效并清空；迟到旧事件、旧 401 与他机旧探测结果不得覆盖新窗口
  it('换号立即 invalidate 并清旧状态；旧代事件、旧 401 与迟到探测结果被丢弃', async () => {
    const hubA = deferred<CodeWorkspaceStatusDto>();
    const hubB = deferred<CodeWorkspaceStatusDto>();
    const getCodeStatus = vi.fn((installId: string) =>
      installId === INSTALL_A ? hubA.promise : hubB.promise
    );
    const invalidate = deferred<unknown>();
    const syncB = deferred<unknown>();
    let syncCalls = 0;
    const fake = installFakeTauri({
      sync_worker_session: (args) => {
        syncCalls += 1;
        const snapshot = (args as { snapshot: Record<string, unknown> }).snapshot;
        if (snapshot.sid === SID_A) {
          return wireEnvelope(
            { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
            { handle: 'bridge-a', sequence: 2 }
          );
        }
        return syncB.promise;
      },
      invalidate_worker_session: () => invalidate.promise,
    });
    let view: DesktopWorkerView | null = null;
    const inputA = makeHookInput({ api: apiStub(getCodeStatus) });
    const { rerender } = render(
      <HookHarness input={inputA} capture={(v) => { view = v; }} />
    );
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_A));
    await waitFor(() => expect(fake.listenerCount(WORKER_STATUS_EVENT)).toBe(1));

    const inputB = makeHookInput({
      accessToken: 'fixture-access-token-b',
      apiBase: BASE_B,
      serviceGeneration: 1,
      sid: SID_B,
      loginInstanceId: LOGIN_B,
      api: apiStub(getCodeStatus),
    });
    rerender(<HookHarness input={inputB} capture={(v) => { view = v; }} />);
    // 身份切换当帧即清空旧主人状态，不允许旧快照继续展示
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    await waitFor(() => expect(fake.callsFor('invalidate_worker_session')).toHaveLength(1));
    expect(fake.callsFor('invalidate_worker_session')[0]!.args).toMatchObject({
      bridge: { handle: 'bridge-a', sequence: 2 },
      reason: 'identity_changed',
    });
    expect(syncCalls).toBe(1);

    await act(async () => {
      invalidate.resolve(
        wireEnvelope(
          { generation: 4, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        )
      );
    });
    await waitFor(() => expect(syncCalls).toBe(2));
    const snapshotB = (
      fake.callsFor('sync_worker_session')[1]!.args as {
        snapshot: Record<string, unknown>;
      }
    ).snapshot;
    expect(snapshotB.sid).toBe(SID_B);
    expect(snapshotB.base).toBe(BASE_B);
    expect(snapshotB.bridgeHandle).toBeUndefined();

    await act(async () => {
      syncB.resolve(
        wireEnvelope(
          { generation: 5, state: 'online', installId: INSTALL_B, connectionId: CONN_B },
          { handle: 'bridge-b', sequence: 1 }
        )
      );
    });
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_B));
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');

    // 旧身份迟到的 401 与旧代状态事件都不能覆盖新窗口的在途/已验证状态
    await act(async () => {
      hubA.reject(
        new ApiClientError(401, {
          code: 'UNAUTHORIZED',
          message: 'expired',
          userMessage: '登录状态已过期',
        })
      );
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 4,
        state: 'offline',
        reasonCode: 'connection_lost',
      });
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 3,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
      });
    });
    expect((view as DesktopWorkerView | null)?.hubError).toBeNull();
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');
    expect((view as DesktopWorkerView | null)?.status?.installId).toBe(INSTALL_B);

    await act(async () => {
      hubB.resolve(workspaceStatus({ online: true }));
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 4,
        state: 'offline',
        reasonCode: 'connection_lost',
      });
    });
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(true);
  });

  // 场景：权限代、数据代或切服变化立即失效旧代，并以新快照重新核验同步
  it('权限代、数据代与切服变化立即 invalidate 旧代并按新快照重同步', async () => {
    const events: string[] = [];
    let generation = 10;
    const getCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    installFakeTauri({
      sync_worker_session: (args) => {
        const snapshot = (args as { snapshot: Record<string, unknown> }).snapshot;
        events.push(`sync:${snapshot.permissionGeneration}:${snapshot.dataEpoch}:${snapshot.base}`);
        return wireEnvelope(
          { generation, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 + events.length }
        );
      },
      invalidate_worker_session: (args) => {
        events.push(`invalidate:${String((args as { reason?: unknown } | undefined)?.reason ?? '')}`);
        generation += 1;
        return wireEnvelope(
          { generation, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        );
      },
    });
    let view: DesktopWorkerView | null = null;
    const baseInput = makeHookInput({ api: apiStub(getCodeStatus) });
    const { rerender } = render(
      <HookHarness input={baseInput} capture={(v) => { view = v; }} />
    );
    await waitFor(() => expect(events.filter((e) => e.startsWith('sync:'))).toHaveLength(1));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));

    const permissionInput = { ...baseInput, permissionGeneration: '1002' };
    rerender(<HookHarness input={permissionInput} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(events.filter((e) => e.startsWith('sync:'))).toHaveLength(2));
    expect(events).toContain('invalidate:identity_changed');
    expect(events.filter((e) => e.startsWith('sync:')).at(-1)).toBe(
      `sync:1002:${EP_A}:${BASE_A}`
    );
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));

    const epochInput = { ...permissionInput, dataEpoch: EP_B };
    rerender(<HookHarness input={epochInput} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(events.filter((e) => e.startsWith('sync:'))).toHaveLength(3));
    expect(events.filter((e) => e.startsWith('sync:')).at(-1)).toBe(
      `sync:1002:${EP_B}:${BASE_A}`
    );

    const baseInputAfterSwitch = { ...epochInput, apiBase: BASE_B, serviceGeneration: 1 };
    rerender(<HookHarness input={baseInputAfterSwitch} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(events.filter((e) => e.startsWith('sync:'))).toHaveLength(4));
    expect(events.filter((e) => e.startsWith('sync:')).at(-1)).toBe(
      `sync:1002:${EP_B}:${BASE_B}`
    );
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    expect(events.filter((e) => e.startsWith('invalidate:'))).toHaveLength(3);
  });

  // 场景：退出登录与降级家人立即失效旧代；家人/未登录不再同步也不暴露旧主人信息
  it('退出登录与降级家人立即 invalidate；无登录与家人不发起同步且清空旧状态', async () => {
    const getCodeStatus = vi.fn(async () => workspaceStatus({ online: true }));
    let shellGeneration = 20;
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: shellGeneration, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 }
        ),
      invalidate_worker_session: (args) => {
        shellGeneration += 1;
        return wireEnvelope(
          {
            generation: shellGeneration,
            state: 'needs_owner',
            reasonCode:
              (args as { reason?: string } | undefined)?.reason === 'role_not_owner'
                ? 'owner_required'
                : 'login_required',
          },
          { handle: '', sequence: 0 }
        );
      },
    });
    let view: DesktopWorkerView | null = null;
    const ownerInput = makeHookInput({ api: apiStub(getCodeStatus) });
    const { rerender } = render(
      <HookHarness input={ownerInput} capture={(v) => { view = v; }} />
    );
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));

    const loggedOut = makeHookInput({
      accessToken: null,
      userId: null,
      role: null,
      sid: null,
      dataEpoch: null,
      loginInstanceId: null,
      permissionGeneration: null,
      api: apiStub(getCodeStatus),
    });
    rerender(<HookHarness input={loggedOut} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(fake.callsFor('invalidate_worker_session')).toHaveLength(1));
    expect(fake.callsFor('invalidate_worker_session')[0]!.args).toMatchObject({
      bridge: { handle: 'bridge-a', sequence: 2 },
      reason: 'session_ended',
    });
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(fake.callsFor('sync_worker_session')).toHaveLength(1);

    // 重新登录主人后降级为家人：立即失效且不再发起新同步
    rerender(<HookHarness input={ownerInput} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(2));
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    const familyInput = { ...ownerInput, role: 'family' as const };
    rerender(<HookHarness input={familyInput} capture={(v) => { view = v; }} />);
    await waitFor(() => expect(fake.callsFor('invalidate_worker_session')).toHaveLength(2));
    expect(fake.callsFor('invalidate_worker_session')[1]!.args).toMatchObject({
      reason: 'role_not_owner',
    });
    expect((view as DesktopWorkerView | null)?.status).toBeNull();
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(fake.callsFor('sync_worker_session')).toHaveLength(2);
  });

  // 场景：全新家人/未登录浏览器样本零壳命令；过代事件、同代断线后的旧在线与迟到探测都不能复活在线
  it('家人初始零命令；过代/旧在线事件与迟到探测被丢弃，断线后不得由旧结果恢复在线', async () => {
    const familyFake = installFakeTauri({});
    let familyView: DesktopWorkerView | null = null;
    const { unmount } = render(
      <HookHarness
        input={makeHookInput({ role: 'family', api: apiStub() })}
        capture={(v) => { familyView = v; }}
      />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect((familyView as DesktopWorkerView | null)?.supported).toBe(true);
    expect((familyView as DesktopWorkerView | null)?.status).toBeNull();
    expect(familyFake.calls).toHaveLength(0);
    unmount();

    const probeB = deferred<CodeWorkspaceStatusDto>();
    const probeC = deferred<CodeWorkspaceStatusDto>();
    const getCodeStatus = vi
      .fn()
      .mockResolvedValueOnce(workspaceStatus({ online: true }))
      .mockReturnValueOnce(probeB.promise)
      .mockReturnValueOnce(probeC.promise);
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 5, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 }
        ),
    });
    let view: DesktopWorkerView | null = null;
    render(
      <HookHarness
        input={makeHookInput({ api: apiStub(getCodeStatus) })}
        capture={(v) => { view = v; }}
      />
    );
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));

    // 过代事件（generation 4 < 5）无论 offline 还是 online 都不得改变当前状态
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 4,
        state: 'offline',
        reasonCode: 'connection_lost',
      });
    });
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(true);

    // 同代断线立即清在线；随后过代 online 不能复活
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 5,
        state: 'offline',
        reasonCode: 'connection_lost',
        installId: INSTALL_A,
      });
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(false));
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('offline');
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 4,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
      });
    });
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('offline');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);

    // 新连接 B 的在途探测期间切换为连接 C：旧探测（即便返回 online）不得把 C 标成在线
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 6,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_B,
      });
    });
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_A));
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 6,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_C,
      });
    });
    await waitFor(() => expect(getCodeStatus.mock.calls.length).toBe(3));
    await act(async () => {
      probeB.resolve(workspaceStatus({ online: true }));
    });
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    await act(async () => {
      probeC.resolve(workspaceStatus({ online: true }));
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));

    // 畸形事件（非整数 generation）直接忽略
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: '7',
        state: 'offline',
      } as unknown as WorkerShellStatus);
    });
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(true);
  });

  // 场景：needs_repair 需主人显式确认重配 → 等待中枢确认 → 中枢确认并专属查询匹配后才上线
  it('needs_repair 显式确认重配：先进入等待确认态，收到中枢确认且状态查询匹配才转为在线', async () => {
    const confirmCall = deferred<unknown>();
    const hub = deferred<CodeWorkspaceStatusDto>();
    const confirmArgs: Array<Record<string, unknown> | undefined> = [];
    const getCodeStatus = vi.fn(() => hub.promise);
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 7,
            state: 'needs_repair',
            reasonCode: 'credential_lost',
            installId: INSTALL_A,
          },
          { handle: 'bridge-r', sequence: 5 }
        ),
      confirm_worker_pairing: (args) => {
        confirmArgs.push(args);
        return confirmCall.promise;
      },
    });
    let view: DesktopWorkerView | null = null;
    render(
      <HookHarness
        input={makeHookInput({ api: apiStub(getCodeStatus) })}
        capture={(v) => { view = v; }}
      />
    );
    await waitFor(() => expect((view as DesktopWorkerView | null)?.status?.state).toBe('needs_repair'));
    expect((view as DesktopWorkerView | null)?.canConfirmPairing).toBe(true);
    expect((view as DesktopWorkerView | null)?.canRestart).toBe(false);
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(getCodeStatus).not.toHaveBeenCalled();

    act(() => {
      (view as DesktopWorkerView | null)?.confirmPairing();
    });
    expect((view as DesktopWorkerView | null)?.busyAction).toBe('confirm');
    expect((view as DesktopWorkerView | null)?.canConfirmPairing).toBe(false);
    await waitFor(() => expect(confirmArgs).toHaveLength(1));
    expect(confirmArgs[0]).toEqual({ bridge: { handle: 'bridge-r', sequence: 5 } });

    await act(async () => {
      confirmCall.resolve(
        wireEnvelope(
          {
            generation: 7,
            state: 'pairing',
            reasonCode: 'pairing_pending',
            installId: INSTALL_A,
          },
          { handle: 'bridge-r', sequence: 6 }
        )
      );
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.status?.state).toBe('pairing'));
    expect((view as DesktopWorkerView | null)?.busyAction).toBeNull();
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect(getCodeStatus).not.toHaveBeenCalled();

    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 7,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
        lastConfirmedAt: CONFIRMED_AT,
      });
    });
    await waitFor(() => expect(getCodeStatus).toHaveBeenCalledWith(INSTALL_A));
    expect((view as DesktopWorkerView | null)?.localOnline).toBe(false);
    expect((view as DesktopWorkerView | null)?.hubCheck).toBe('pending');
    await act(async () => {
      hub.resolve(workspaceStatus({ online: true }));
    });
    await waitFor(() => expect((view as DesktopWorkerView | null)?.localOnline).toBe(true));
    expect((view as DesktopWorkerView | null)?.status?.state).toBe('online');
    expect((view as DesktopWorkerView | null)?.status?.lastConfirmedAt).toBe(CONFIRMED_AT);
  });
});

/* ============================== 3. 原入口浮层（真实 AuthProvider 集成） ============================== */

describe('S4 WorkerStatusPopover 原入口展示与操作', () => {
  // 场景：主人登录后浮层展示当前中枢、本机识别、确认时间；仅在中枢专属查询也确认后显示「本机在线」
  it('原入口展示当前中枢、本机识别与确认时间；中枢未确认前不显示本机在线，他机记录不得冒充', async () => {
    expect(getApiBaseGeneration()).toBeGreaterThanOrEqual(0);
    setApiBaseUrl(BASE_A);
    const hub = deferred<CodeWorkspaceStatusDto>();
    installHttpFetcher({ hub: () => hub.promise });
    const fake = installFakeTauri({
      sync_worker_session: (args) => {
        const snapshot = (args as { snapshot: Record<string, unknown> }).snapshot;
        // 真实登录快照只带当前会话与 access token，绝不带本机设备凭证
        expect(snapshot).toMatchObject({
          base: BASE_A,
          userId: USER_A,
          sid: SID_A,
          role: 'owner',
          dataEpoch: EP_A,
          permissionGeneration: '1001',
          loginInstanceId: LOGIN_A,
          serviceGeneration: getApiBaseGeneration(),
        });
        expect(typeof snapshot.accessToken).toBe('string');
        expect(snapshot).not.toHaveProperty('credential');
        expect(snapshot).not.toHaveProperty('ticket');
        return wireEnvelope(
          {
            generation: 3,
            state: 'online',
            installId: INSTALL_A,
            connectionId: CONN_A,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-a', sequence: 2 }
        );
      },
    });
    const otherMachineStatus = workspaceStatus({
      online: true,
      hostname: '客厅电脑',
      nodeId: 'node-other',
    });
    renderOwnerPopover({ propStatus: otherMachineStatus });
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();

    expect(screen.getByText(/当前中枢：https:\/\/hub-a\.example\.test/)).toBeInTheDocument();
    expect(screen.getByText(/已识别 · 安装编号末四位 AAAA/)).toBeInTheDocument();
    expect(screen.getByText(/上次中枢确认：/)).toBeInTheDocument();
    // 中枢专属查询未返回前，即便壳 online 且父级传了另一台在线记录，也不能显示本机在线
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(screen.getAllByText(/正在核验本机连接/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/客厅电脑/)).not.toBeInTheDocument();
    expect(screen.getByText(/正在向当前中枢核验这台电脑的在线连接/)).toBeInTheDocument();

    await act(async () => {
      hub.resolve(workspaceStatus({ online: true, hostname: '书房电脑' }));
    });
    await waitFor(() =>
      expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0)
    );
    expect(screen.getByText(/本机 · 书房电脑 · AAAA/)).toBeInTheDocument();
    expect(screen.getByText(/当前中枢已确认这台电脑在线/)).toBeInTheDocument();
    expect(screen.queryByText('客厅电脑')).not.toBeInTheDocument();
  });

  // 场景：中枢返回未在线时壳即使 online 也不得显示本机在线，并保留明确重新检查入口
  it('壳 online 但中枢专属查询返回未在线：不显示本机在线，提供重新检查入口', async () => {
    setApiBaseUrl(BASE_A);
    installHttpFetcher({ hub: () => jsonResponse(workspaceStatus({ online: false })) });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 }
        ),
      get_worker_runtime_status: () =>
        wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 3 }
        ),
    });
    renderOwnerPopover({ propStatus: workspaceStatus({ online: true, hostname: '客厅电脑' }) });
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() => expect(screen.getAllByText('等待中枢确认').length).toBeGreaterThan(0));
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    const recheck = screen.getByRole('button', { name: '重新检查本机连接' });
    expect(recheck).toBeInTheDocument();
    await userEvent.setup().click(recheck);
    await waitFor(() =>
      expect(fake.callsFor('get_worker_runtime_status')).toHaveLength(1)
    );
    expect(fake.callsFor('get_worker_runtime_status')[0]!.args).toEqual({
      bridge: { handle: 'bridge-a', sequence: 2 },
    });
    await waitFor(() =>
      expect(screen.getAllByText('等待中枢确认').length).toBeGreaterThan(0)
    );
    expect(screen.queryByRole('button', { name: /在所选目录新建并行 Code 会话/ })).not.toBeInTheDocument();
  });

  // 场景：家人账号查看浮层无主人详情、无重启/配对/目录控制，且不发起任何桌面壳调用
  it('家人账号无主人详情与任何控制按钮，且零壳命令、零状态查询', async () => {
    setApiBaseUrl(BASE_A);
    const { fetchSpy } = installHttpFetcher();
    const fake = installFakeTauri({});
    const session = storedSession(FAMILY);
    render(
      <AuthProvider initialSession={session} disableAutoWs>
        <WorkerStatusPopover
          status={workspaceStatus({ online: true, hostname: '书房电脑' })}
          onCreateSession={async () => undefined}
          onAuthorizeLocalDir={async () => undefined}
        />
      </AuthProvider>
    );
    await openPopover();
    expect(screen.getAllByText('需主人登录').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/当前使用家人账号，本机代理不会启动，也不显示主人设备详情/)).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(screen.queryByText(/书房电脑/)).not.toBeInTheDocument();
    expect(screen.queryByText(/已识别/)).not.toBeInTheDocument();
    expect(screen.queryByText(/上次中枢确认/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重启本机代理/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /确认重新配对本机/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /选择并授权本地项目目录/ })).not.toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(fake.calls).toHaveLength(0);
    expect(
      (fetchSpy.mock.calls as unknown[][]).some((call) =>
        String(call[0]).includes('/api/v1/code/status')
      )
    ).toBe(false);
  });

  // 场景：revoked 状态下必须显式确认重配，先进入等待中枢确认态，中枢确认且专属查询匹配后才上线
  it('revoked 显式确认重配：等待中枢确认期间不显示在线，确认并匹配后才显示本机在线', async () => {
    setApiBaseUrl(BASE_A);
    const hub = deferred<CodeWorkspaceStatusDto>();
    const { hubCalls } = installHttpFetcher({ hub: () => hub.promise });
    const confirm = deferred<unknown>();
    const confirmArgs: Array<Record<string, unknown> | undefined> = [];
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 7,
            state: 'revoked',
            reasonCode: 'credential_revoked',
            installId: INSTALL_A,
          },
          { handle: 'bridge-r', sequence: 5 }
        ),
      confirm_worker_pairing: (args) => {
        confirmArgs.push(args);
        return confirm.promise;
      },
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() => expect(screen.getAllByText('已停用').length).toBeGreaterThan(0));
    expect(screen.getByText(/普通重启不能恢复/)).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    const user = userEvent.setup();
    const confirmButton = screen.getByRole('button', { name: '确认重新配对本机' });
    await user.click(confirmButton);
    await waitFor(() => expect(confirmArgs).toHaveLength(1));
    expect(confirmArgs[0]).toEqual({ bridge: { handle: 'bridge-r', sequence: 5 } });
    expect(screen.getByText('正在提交重新配对申请，等待中枢确认…')).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();

    await act(async () => {
      confirm.resolve(
        wireEnvelope(
          {
            generation: 7,
            state: 'pairing',
            reasonCode: 'pairing_pending',
            installId: INSTALL_A,
          },
          { handle: 'bridge-r', sequence: 6 }
        )
      );
    });
    await waitFor(() =>
      expect(
        screen.getByText(/配对申请已提交，等待中枢确认；确认前这台电脑不能接单/)
      ).toBeInTheDocument()
    );
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(hubCalls).toHaveLength(0);

    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 7,
        state: 'online',
        installId: INSTALL_A,
        connectionId: CONN_A,
        lastConfirmedAt: CONFIRMED_AT,
      });
    });
    await waitFor(() => expect(hubCalls).toEqual([INSTALL_A]));
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(screen.getAllByText(/正在核验本机连接/).length).toBeGreaterThan(0);
    await act(async () => {
      hub.resolve(workspaceStatus({ online: true, hostname: '书房电脑' }));
    });
    await waitFor(() =>
      expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0)
    );
    expect(screen.getByText(/本机 · 书房电脑 · AAAA/)).toBeInTheDocument();
  });

  // 场景：S14 首次未决 404/离线 → 首次配对待确认；不显示在线，确认按钮语义为取消原申请
  it('S14 首次配对待确认：提示沿原申请继续核对且不新开设备，按钮为确认取消原申请并重新配对', async () => {
    setApiBaseUrl(BASE_A);
    installHttpFetcher();
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 9,
            state: 'needs_repair',
            reasonCode: 'first_pairing_pending_confirm',
            installId: INSTALL_A,
          },
          { handle: 'bridge-first', sequence: 2 }
        ),
      confirm_worker_pairing: () =>
        wireEnvelope(
          { generation: 10, state: 'pairing', reasonCode: 'pairing_pending', installId: INSTALL_A },
          { handle: 'bridge-first', sequence: 3 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() => expect(screen.getAllByText('首次配对待确认').length).toBeGreaterThan(0));
    expect(screen.getByText(/系统会沿原申请继续核对，不会新开设备或新密钥/)).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '确认取消原申请并重新配对' }));
    await waitFor(() => expect(fake.callsFor('confirm_worker_pairing')).toHaveLength(1));
    expect(fake.callsFor('confirm_worker_pairing')[0]!.args).toEqual({
      bridge: { handle: 'bridge-first', sequence: 2 },
    });
  });

  // 场景：S14 数据恢复换代删行 → 需主人明确重配；说明旧凭证/旧项目授权不转给新安装
  it('S14 恢复删行出口：提示旧凭证与旧项目授权不转给新安装，保留明确确认重配按钮', async () => {
    setApiBaseUrl(BASE_A);
    const hub = deferred<CodeWorkspaceStatusDto>();
    installHttpFetcher({ hub: () => hub.promise });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 11,
            state: 'needs_repair',
            reasonCode: 'data_epoch_changed',
            installId: INSTALL_A,
          },
          { handle: 'bridge-epoch', sequence: 2 }
        ),
      confirm_worker_pairing: () =>
        wireEnvelope(
          { generation: 12, state: 'pairing', reasonCode: 'pairing_pending', installId: INSTALL_B },
          { handle: 'bridge-epoch', sequence: 3 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() => expect(screen.getAllByText('需主人重新配对').length).toBeGreaterThan(0));
    expect(screen.getByText(/当前中枢数据已恢复或更换数据代，原配对记录已失效/)).toBeInTheDocument();
    expect(screen.getByText(/旧凭证与旧项目授权不会转给新安装/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认重新配对本机' })).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
  });

  // 场景：S14 他人/无权 404 → 保留本机绑定且不误触发重配（不提供确认重配按钮）
  it('S14 他人或无权 404 出口：保留原绑定提示且不提供重配按钮', async () => {
    setApiBaseUrl(BASE_A);
    installHttpFetcher();
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 13,
            state: 'needs_repair',
            reasonCode: 'device_not_found',
            installId: INSTALL_A,
          },
          { handle: 'bridge-foreign', sequence: 2 }
        ),
      confirm_worker_pairing: () =>
        wireEnvelope(
          { generation: 14, state: 'pairing', reasonCode: 'pairing_pending', installId: INSTALL_A },
          { handle: 'bridge-foreign', sequence: 3 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() => expect(screen.getAllByText('未确认本机记录').length).toBeGreaterThan(0));
    expect(screen.getByText(/本机会保留原绑定，不会自动重配或新开设备/)).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /确认.*重新配对/ })).not.toBeInTheDocument();
    expect(fake.callsFor('confirm_worker_pairing')).toHaveLength(0);
  });

  // 场景：真实 AuthContext 退出登录后立即失效本机代理并收起主人详情与控制
  it('AuthContext 退出登录：立即调用 invalidate_worker_session 并清空浮层主人信息', async () => {
    setApiBaseUrl(BASE_A);
    installHttpFetcher({ hub: () => jsonResponse(workspaceStatus({ online: true })) });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          { generation: 3, state: 'online', installId: INSTALL_A, connectionId: CONN_A },
          { handle: 'bridge-a', sequence: 2 }
        ),
      invalidate_worker_session: () =>
        wireEnvelope(
          { generation: 4, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();
    await waitFor(() =>
      expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0)
    );
    await act(async () => {
      authRef?.logout();
    });
    await waitFor(() => expect(fake.callsFor('invalidate_worker_session')).toHaveLength(1));
    expect(fake.callsFor('invalidate_worker_session')[0]!.args).toMatchObject({
      bridge: { handle: 'bridge-a', sequence: 2 },
      reason: 'session_ended',
    });
    await waitFor(() => expect(screen.getAllByText('需主人登录').length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(screen.queryByText(/已识别/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重启本机代理/ })).not.toBeInTheDocument();
  });

  // 场景：真实认证样本在纯 Web 与手机端均保持既有远端入口，不查询本机状态、不接入桌面本机代理
  it('纯 Web 与手机端真实认证样本：零本机代理调用、零本机状态查询，沿用既有远端展示', async () => {
    setApiBaseUrl(BASE_A);
    const { fetchSpy } = installHttpFetcher();
    renderOwnerPopover({ propStatus: workspaceStatus({ online: true, hostname: '主力开发机' }) });
    await waitFor(() =>
      expect(
        fetchSpy.mock.calls.some((call) => String(call[0]).includes('/api/v1/auth/me'))
      ).toBe(true)
    );
    await openPopover();
    expect(screen.getByText('主力开发机')).toBeInTheDocument();
    expect(screen.getByText('在线')).toBeInTheDocument();
    expect(screen.queryByText(/当前中枢：/)).not.toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(
      fetchSpy.mock.calls.some((call) => String(call[0]).includes('/api/v1/code/status'))
    ).toBe(false);
    cleanup();

    setApiBaseUrl(BASE_A);
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    } as unknown as Window['Capacitor'];
    const androidFetch = installHttpFetcher();
    renderOwnerPopover({ propStatus: workspaceStatus({ online: true, hostname: '主力开发机' }) });
    await waitFor(() =>
      expect(
        androidFetch.fetchSpy.mock.calls.some((call) =>
          String(call[0]).includes('/api/v1/auth/me')
        )
      ).toBe(true)
    );
    await openPopover();
    expect(screen.getByText('主力开发机')).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(
      androidFetch.fetchSpy.mock.calls.some((call) =>
        String(call[0]).includes('/api/v1/code/status')
      )
    ).toBe(false);
  });
});

/* ============================== S11：设备列表、定向停用与明确重配等待 ============================== */

const S11_INSTALL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-11111111ab12';
const S11_INSTALL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-22222222ab12';
const S11_NODE_A = 'aaaa1111-1111-4111-8111-111111111111';
const S11_NODE_B = 'bbbb2222-2222-4222-8222-222222222222';

interface S11FetchCall {
  method: string;
  path: string;
  search: string;
  body: unknown;
  authorization: string | null;
}

function s11Device(
  overrides: Partial<WorkerDeviceStatus> & { installId: string }
): WorkerDeviceStatus {
  return {
    workerNodeId: S11_NODE_B,
    hostname: '家庭电脑',
    phase: 'active',
    revision: 1,
    online: true,
    connectionId: CONN_B,
    lastSeenAt: CONFIRMED_AT,
    canDispatch: true,
    permitSequence: 1,
    ...overrides,
  };
}

function installS11Fetch(options: {
  devices: () => WorkerDeviceStatus[] | Promise<WorkerDeviceStatus[]>;
  revoke?: (
    installId: string,
    expectedRevision: number,
    callIndex: number
  ) =>
    | Response
    | WorkerDeviceStatus
    | Promise<Response | WorkerDeviceStatus>;
  hubOnline?: () => boolean;
}) {
  const calls: S11FetchCall[] = [];
  let revokeCount = 0;
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      let body: unknown = null;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      calls.push({
        method,
        path: url.pathname,
        search: url.search,
        body,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      if (url.pathname === '/api/v1/auth/me') {
        return jsonResponse({
          user: OWNER,
          sid: SID_A,
          dataEpoch: EP_A,
          permissionGeneration: '1001',
        });
      }
      if (
        url.pathname === '/api/v1/code/worker-devices' &&
        method === 'GET'
      ) {
        const items = await options.devices();
        return jsonResponse({ items });
      }
      const revokeMatch = url.pathname.match(
        /^\/api\/v1\/code\/worker-devices\/([^/]+)\/revoke$/
      );
      if (revokeMatch && method === 'POST') {
        revokeCount += 1;
        const installId = decodeURIComponent(revokeMatch[1]!);
        const expectedRevision = Number(
          (body as { expectedRevision?: unknown } | null)?.expectedRevision
        );
        if (options.revoke) {
          const result = await options.revoke(installId, expectedRevision, revokeCount);
          if (result instanceof Response) return result;
          return jsonResponse(result);
        }
        return jsonResponse(
          s11Device({
            installId,
            phase: 'revoked',
            revision: expectedRevision + 1,
            online: false,
            connectionId: null,
            canDispatch: false,
            permitSequence: null,
          })
        );
      }
      if (url.pathname === '/api/v1/code/status') {
        return jsonResponse(
          workspaceStatus({
            online: options.hubOnline ? options.hubOnline() : true,
            hostname: '本机测试电脑',
            projects: [],
          })
        );
      }
      if (url.pathname === '/api/v1/auth/logout') {
        return jsonResponse({ loggedOut: true });
      }
      return jsonResponse({});
    });
  return { fetchSpy, calls, getRevokeCount: () => revokeCount };
}

describe('S11 主人设备列表、定向停用与明确重配等待', () => {
  it('同名且缩写冲突自动展开；从客厅定向停用书房携带完整 installId 与 expectedRevision，不影响在线客厅', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    let deviceA = s11Device({
      installId: S11_INSTALL_A,
      workerNodeId: S11_NODE_A,
      hostname: '家庭电脑',
      revision: 3,
      online: true,
      connectionId: CONN_A,
    });
    const deviceB = s11Device({
      installId: S11_INSTALL_B,
      workerNodeId: S11_NODE_B,
      hostname: '家庭电脑',
      revision: 1,
      online: true,
      connectionId: CONN_B,
    });
    const fetchState = installS11Fetch({
      devices: () => [deviceA, deviceB],
      revoke: (installId, expectedRevision) => {
        // 请求路径必须是完整安装号；旧缩写或他机号不可命中目标。
        expect(installId).toBe(S11_INSTALL_A);
        deviceA = s11Device({
          ...deviceA,
          phase: 'revoked',
          revision: expectedRevision + 1,
          online: false,
          connectionId: null,
          canDispatch: false,
          permitSequence: null,
        });
        return deviceA;
      },
    });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 11,
            state: 'online',
            installId: S11_INSTALL_B,
            connectionId: CONN_B,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-s11', sequence: 2 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() => expect(fake.callsFor('sync_worker_session')).toHaveLength(1));
    await openPopover();

    const list = await screen.findByRole('list', { name: '已配对电脑列表' });
    await waitFor(() =>
      expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    );
    // 两台电脑同名且安装编号尾部冲突（末四位同为 AB12），自动展开到末 5 位后互不相同。
    expect(
      within(list).getByText(/安装编号末 5 位 1AB12 · 修订 3/)
    ).toBeInTheDocument();
    expect(
      within(list).getByText(/安装编号末 5 位 2AB12 · 修订 1/)
    ).toBeInTheDocument();
    expect(screen.getByText(/已识别 · 安装编号末 5 位 2AB12/)).toBeInTheDocument();
    expect(within(list).getByText('本机 · 家庭电脑')).toBeInTheDocument();

    const stopAButton = within(list).getByRole('button', {
      name: new RegExp(S11_INSTALL_A, 'i'),
    });
    expect(stopAButton).toHaveAccessibleName(/停用 家庭电脑/);
    expect(fetchState.getRevokeCount()).toBe(0);

    // 第一次停用：先出现二次确认，取消发零请求。
    await user.click(stopAButton);
    const confirmDialog = screen.getByRole('alertdialog', {
      name: '确认停用这台电脑',
    });
    expect(confirmDialog).toHaveTextContent('确认停用「家庭电脑」');
    expect(confirmDialog).toHaveTextContent(`完整安装编号：${S11_INSTALL_A}`);
    expect(confirmDialog).toHaveTextContent('当前修订：3');
    await user.click(within(confirmDialog).getByRole('button', { name: '取消' }));
    expect(
      screen.queryByRole('alertdialog', { name: '确认停用这台电脑' })
    ).not.toBeInTheDocument();
    expect(fetchState.getRevokeCount()).toBe(0);

    // 再次确认停用：只停书房（A），请求携带完整 installId 与 revision 3。
    await user.click(
      within(list).getByRole('button', { name: new RegExp(S11_INSTALL_A, 'i') })
    );
    const confirmAgain = screen.getByRole('alertdialog', {
      name: '确认停用这台电脑',
    });
    await user.click(
      within(confirmAgain).getByRole('button', { name: '确认停用' })
    );
    await waitFor(() => expect(fetchState.getRevokeCount()).toBe(1));
    const revokeCalls = fetchState.calls.filter(
      (call) => call.method === 'POST' && call.path.endsWith('/revoke')
    );
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0]!.path).toBe(
      `/api/v1/code/worker-devices/${S11_INSTALL_A}/revoke`
    );
    expect(revokeCalls[0]!.body).toEqual({ expectedRevision: 3 });
    expect(revokeCalls[0]!.authorization).toMatch(/^Bearer /);

    await waitFor(() =>
      expect(
        screen.getByText(
          /已停用「家庭电脑」；这台电脑的旧凭证已失效，其他电脑仍可继续接单/
        )
      ).toBeInTheDocument()
    );
    const rowsAfter = within(list).getAllByRole('listitem');
    const rowA = rowsAfter.find((row) => row.textContent?.includes('1AB12'))!;
    const rowB = rowsAfter.find((row) => row.textContent?.includes('2AB12'))!;
    expect(within(rowA).getByText('已停用')).toBeInTheDocument();
    expect(within(rowA).queryByRole('button')).not.toBeInTheDocument();
    expect(within(rowB).getByText('在线')).toBeInTheDocument();
    expect(
      fetchState.calls.filter(
        (call) => call.method === 'POST' && call.path.endsWith('/revoke')
      )
    ).toHaveLength(1);
    // 客厅（本机 B）仍在线，未被连带停用。
    expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0);
  });

  it('停用遇 409 修订冲突：重读设备列表并按最新版本再次确认，不沿用旧 revision', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    let deviceA = s11Device({
      installId: S11_INSTALL_A,
      workerNodeId: S11_NODE_A,
      hostname: '书房电脑',
      revision: 3,
      online: true,
      connectionId: CONN_A,
    });
    const deviceB = s11Device({
      installId: S11_INSTALL_B,
      workerNodeId: S11_NODE_B,
      hostname: '客厅电脑',
      revision: 1,
      online: true,
      connectionId: CONN_B,
    });
    let listCalls = 0;
    const fetchState = installS11Fetch({
      devices: () => {
        listCalls += 1;
        return [deviceA, deviceB];
      },
      revoke: (installId, expectedRevision, callIndex) => {
        expect(installId).toBe(S11_INSTALL_A);
        if (callIndex === 1) {
          // 模拟另一处已重新配对导致版本前进；旧 revision 被 409 拒绝。
          deviceA = { ...deviceA, revision: 4 };
          return jsonResponse(
            {
              code: 'PAIRING_REVISION_CONFLICT',
              message: 'Binding revision mismatch',
              userMessage: '设备状态已变化，请刷新当前版本后重试',
            },
            409
          );
        }
        return s11Device({
          ...deviceA,
          phase: 'revoked',
          revision: expectedRevision + 1,
          online: false,
          connectionId: null,
          canDispatch: false,
          permitSequence: null,
        });
      },
    });
    installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 4,
            state: 'online',
            installId: S11_INSTALL_B,
            connectionId: CONN_B,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-r', sequence: 2 }
        ),
    });
    renderOwnerPopover();
    await openPopover();
    const findStopA = () =>
      screen.findByRole('button', { name: new RegExp(S11_INSTALL_A, 'i') });

    await user.click(await findStopA());
    await user.click(
      within(screen.getByRole('alertdialog', { name: '确认停用这台电脑' })).getByRole(
        'button',
        { name: '确认停用' }
      )
    );
    await waitFor(() => expect(fetchState.getRevokeCount()).toBe(1));
    await waitFor(() =>
      expect(
        screen.getByText(/已重新读取已配对电脑列表，请核对后再操作/)
      ).toBeInTheDocument()
    );
    // 409 后已重读列表，显示新版本 4；必须重新确认才会再次提交。
    await waitFor(() =>
      expect(screen.getByText(/安装编号末 5 位 1AB12 · 修订 4/)).toBeInTheDocument()
    );
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(fetchState.getRevokeCount()).toBe(1);

    await user.click(await findStopA());
    const secondConfirm = screen.getByRole('alertdialog', {
      name: '确认停用这台电脑',
    });
    expect(secondConfirm).toHaveTextContent('当前修订：4');
    await user.click(
      within(secondConfirm).getByRole('button', { name: '确认停用' })
    );
    await waitFor(() => expect(fetchState.getRevokeCount()).toBe(2));
    const revokeCalls = fetchState.calls.filter(
      (call) => call.method === 'POST' && call.path.endsWith('/revoke')
    );
    expect(revokeCalls.map((call) => call.path)).toEqual([
      `/api/v1/code/worker-devices/${S11_INSTALL_A}/revoke`,
      `/api/v1/code/worker-devices/${S11_INSTALL_A}/revoke`,
    ]);
    expect(revokeCalls.map((call) => call.body)).toEqual([
      { expectedRevision: 3 },
      { expectedRevision: 4 },
    ]);
    await waitFor(() => expect(screen.getAllByText('已停用').length).toBeGreaterThan(0));
  });

  it('确认重配后先进入可观察的等待中枢确认态且不可执行任务；普通重试仅恢复连接，不重提旧输入', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    const confirmCall = deferred<unknown>();
    let confirmArgs: Record<string, unknown> | undefined;
    const hubOnline = true;
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 7,
            state: 'revoked',
            reasonCode: 'credential_revoked',
            installId: S11_INSTALL_A,
          },
          { handle: 'bridge-w', sequence: 5 }
        ),
      confirm_worker_pairing: (args) => {
        confirmArgs = args;
        return confirmCall.promise;
      },
      restart_worker_runtime: () =>
        wireEnvelope(
          {
            generation: 8,
            state: 'connecting',
            installId: S11_INSTALL_A,
          },
          { handle: 'bridge-w', sequence: 7 }
        ),
    });
    const fetchState = installS11Fetch({
      devices: () => [
        s11Device({
          installId: S11_INSTALL_A,
          workerNodeId: S11_NODE_A,
          hostname: '书房电脑',
          revision: 2,
          phase: 'revoked',
          online: false,
          connectionId: null,
          canDispatch: false,
          permitSequence: null,
        }),
      ],
      hubOnline: () => hubOnline,
    });
    const createSessionSpy = vi.fn(async () => undefined);
    renderOwnerPopover({ onCreateSession: createSessionSpy });
    await waitFor(() =>
      expect(fake.callsFor('sync_worker_session')).toHaveLength(1)
    );
    await openPopover();
    await waitFor(() =>
      expect(screen.getAllByText('已停用').length).toBeGreaterThan(0)
    );
    expect(screen.getByText(/普通重启不能恢复/)).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: '确认重新配对本机' })
    );
    await waitFor(() =>
      expect(fake.callsFor('confirm_worker_pairing')).toHaveLength(1)
    );
    expect(confirmArgs).toEqual({
      bridge: { handle: 'bridge-w', sequence: 5 },
    });
    expect(
      screen.getByText('正在提交重新配对申请，等待中枢确认…')
    ).toBeInTheDocument();
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();

    await act(async () => {
      confirmCall.resolve(
        wireEnvelope(
          {
            generation: 7,
            state: 'pairing',
            reasonCode: 'pairing_pending',
            installId: S11_INSTALL_A,
          },
          { handle: 'bridge-w', sequence: 6 }
        )
      );
    });
    await waitFor(() =>
      expect(
        screen.getByText(
          /配对申请已提交，等待中枢确认；确认前这台电脑不能接单/
        )
      ).toBeInTheDocument()
    );
    expect(screen.getAllByText(/等待中枢确认/).length).toBeGreaterThan(0);
    expect(screen.queryByText('本机在线')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /在所选目录新建并行 Code 会话/ })
    ).not.toBeInTheDocument();
    // 等待确认阶段不查中枢、不创建任务、不发送任何消息。
    expect(
      fetchState.calls.some((call) => call.path === '/api/v1/code/status')
    ).toBe(false);
    expect(createSessionSpy).not.toHaveBeenCalled();

    // 仅当本安装本连接收到中枢确认并专属查询匹配后才上线。
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 7,
        state: 'online',
        installId: S11_INSTALL_A,
        connectionId: CONN_A,
        lastConfirmedAt: CONFIRMED_AT,
      });
    });
    await waitFor(() =>
      expect(
        fetchState.calls.some(
          (call) =>
            call.path === '/api/v1/code/status' &&
            call.search.includes('installId=' + S11_INSTALL_A)
        )
      ).toBe(true)
    );
    await waitFor(() =>
      expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0)
    );

    // 普通重试（断线后「重试本机连接」）只调壳恢复连接，绝不自动重提旧输入或创建任务。
    await act(async () => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 7,
        state: 'offline',
        reasonCode: 'connection_lost',
      });
    });
    await waitFor(() =>
      expect(screen.queryByText('本机在线')).not.toBeInTheDocument()
    );
    await user.click(screen.getByRole('button', { name: '重试本机连接' }));
    await waitFor(() =>
      expect(fake.callsFor('restart_worker_runtime')).toHaveLength(1)
    );
    expect(fake.callsFor('restart_worker_runtime')[0]!.args).toEqual({
      bridge: { handle: 'bridge-w', sequence: 6 },
    });
    await waitFor(() =>
      expect(screen.getAllByText('正在连接中枢…').length).toBeGreaterThan(0)
    );
    expect(createSessionSpy).not.toHaveBeenCalled();
    expect(
      fetchState.calls.filter(
        (call) =>
          call.method === 'POST' &&
          (call.path.endsWith('/messages') ||
            call.path.includes('/api/v1/code/sessions') ||
            call.path.endsWith('/revoke'))
      )
    ).toHaveLength(0);
    expect(hubOnline).toBe(true);
  });

  it('家人无设备控制入口且零设备请求；直接调用停用被服务端拒绝', async () => {
    setApiBaseUrl(BASE_A);
    const fetchState = installS11Fetch({
      devices: () => [
        s11Device({
          installId: S11_INSTALL_A,
          workerNodeId: S11_NODE_A,
          hostname: '书房电脑',
          revision: 3,
        }),
      ],
    });
    const fake = installFakeTauri({});
    const session = storedSession(FAMILY);
    render(
      <AuthProvider initialSession={session} disableAutoWs>
        <WorkerStatusPopover
          status={workspaceStatus({ online: true, hostname: '书房电脑' })}
          onCreateSession={async () => undefined}
          onAuthorizeLocalDir={async () => undefined}
        />
      </AuthProvider>
    );
    await openPopover();
    expect(screen.getAllByText('需主人登录').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('已配对电脑')).not.toBeInTheDocument();
    expect(screen.queryByText('书房电脑')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /停用|确认重新配对|授权.*目录/ })
    ).not.toBeInTheDocument();
    expect(
      fetchState.calls.some(
        (call) =>
          call.path.includes('/worker-devices') ||
          call.path.includes('/code/status')
      )
    ).toBe(false);
    expect(fake.calls).toHaveLength(0);

    // 家人直接调用停用：服务端 requireOwner 拒绝 403，前端只显示通俗提示、不重试。
    const directCalls: S11FetchCall[] = [];
    fetchState.fetchSpy.mockImplementationOnce(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const body =
        typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      directCalls.push({
        method: (init?.method ?? 'GET').toUpperCase(),
        path: url.pathname,
        search: url.search,
        body,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return jsonResponse(
        {
          code: 'FORBIDDEN',
          message: 'Owner role required',
          userMessage: '需要主人登录后才能管理已配对电脑',
        },
        403
      );
    });
    const familyApi = new NBotApiClient({
      getAccessToken: () => 'family-direct-token',
    });
    await expect(
      familyApi.revokeWorkerDevice(S11_INSTALL_A, 3)
    ).rejects.toMatchObject({ status: 403, userMessage: '需要主人登录后才能管理已配对电脑' });
    expect(directCalls).toHaveLength(1);
    expect(directCalls[0]!.method).toBe('POST');
    expect(directCalls[0]!.path).toBe(
      `/api/v1/code/worker-devices/${S11_INSTALL_A}/revoke`
    );
    expect(directCalls[0]!.body).toEqual({ expectedRevision: 3 });
  });

  it('退出登录立即清场：设备列表与停用确认面板不残留，旧身份信息不再展示', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    installS11Fetch({
      devices: () => [
        s11Device({
          installId: S11_INSTALL_A,
          workerNodeId: S11_NODE_A,
          hostname: '书房电脑',
          revision: 3,
          online: true,
          connectionId: CONN_A,
        }),
        s11Device({
          installId: S11_INSTALL_B,
          workerNodeId: S11_NODE_B,
          hostname: '客厅电脑',
          revision: 1,
          online: true,
          connectionId: CONN_B,
        }),
      ],
    });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 3,
            state: 'online',
            installId: S11_INSTALL_B,
            connectionId: CONN_B,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-a', sequence: 2 }
        ),
      invalidate_worker_session: () =>
        wireEnvelope(
          { generation: 4, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        ),
    });
    renderOwnerPopover();
    await waitFor(() =>
      expect(fake.callsFor('sync_worker_session')).toHaveLength(1)
    );
    await openPopover();
    await screen.findByRole('list', { name: '已配对电脑列表' });
    await user.click(
      screen.getByRole('button', { name: new RegExp(S11_INSTALL_A, 'i') })
    );
    expect(
      screen.getByRole('alertdialog', { name: '确认停用这台电脑' })
    ).toBeInTheDocument();

    await act(async () => {
      authRef?.logout();
    });
    await waitFor(() =>
      expect(fake.callsFor('invalidate_worker_session')).toHaveLength(1)
    );
    expect(fake.callsFor('invalidate_worker_session')[0]!.args).toMatchObject({
      bridge: { handle: 'bridge-a', sequence: 2 },
      reason: 'session_ended',
    });
    await waitFor(() =>
      expect(screen.getAllByText('需主人登录').length).toBeGreaterThanOrEqual(2)
    );
    expect(screen.queryByText('已配对电脑')).not.toBeInTheDocument();
    expect(screen.queryByText('书房电脑')).not.toBeInTheDocument();
    expect(screen.queryByText('客厅电脑')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('alertdialog', { name: '确认停用这台电脑' })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /停用/ })).not.toBeInTheDocument();
  });

  it('桌面浮层目录授权入口把当前本机完整 installId 传给桥接回调', async () => {
    setApiBaseUrl(BASE_A);
    installS11Fetch({
      devices: () => [
        s11Device({
          installId: S11_INSTALL_B,
          workerNodeId: S11_NODE_B,
          hostname: '客厅电脑',
          revision: 1,
        }),
      ],
    });
    const fake = installFakeTauri({
      sync_worker_session: () =>
        wireEnvelope(
          {
            generation: 2,
            state: 'online',
            installId: S11_INSTALL_B,
            connectionId: CONN_B,
            lastConfirmedAt: CONFIRMED_AT,
          },
          { handle: 'bridge-a', sequence: 1 }
        ),
    });
    const onAuthorizeLocalDir = vi.fn(async () => undefined);
    renderOwnerPopover({ onAuthorizeLocalDir });
    await waitFor(() =>
      expect(fake.callsFor('sync_worker_session')).toHaveLength(1)
    );
    await openPopover();
    await waitFor(() =>
      expect(screen.getAllByText('本机在线').length).toBeGreaterThan(0)
    );
    const authorizeButton = await screen.findByRole('button', {
      name: /选择并授权本地项目目录|授权新目录/,
    });
    await userEvent.setup().click(authorizeButton);
    expect(onAuthorizeLocalDir).toHaveBeenCalledWith({
      installId: S11_INSTALL_B,
    });
  });

  it.each([
    ['pairing', 'pairing_pending'],
    ['revoked', 'credential_revoked'],
    ['offline', 'connection_lost'],
  ] as const)(
    '桌面浮层本机未确认（%s）且 CLI B 在线时：无授权入口、零目录请求并提示本机待确认/离线',
    async (state, reasonCode) => {
      setApiBaseUrl(BASE_A);
      const fake = installFakeTauri({
        sync_worker_session: () =>
          wireEnvelope(
            {
              generation: 2,
              state,
              installId: S11_INSTALL_B,
              reasonCode,
            },
            { handle: 'bridge-unconfirmed', sequence: 1 }
          ),
      });
      const fetcher = installHttpFetcher({
        workerDevices: () => ({
          items: [
            s11Device({
              installId: S11_INSTALL_A,
              workerNodeId: S11_NODE_A,
              hostname: 'CLI-B 对照',
              revision: 1,
            }),
          ],
        }),
        hub: () => workspaceStatus({ online: true, hostname: 'CLI-B', projects: [] }),
      });
      const onAuthorizeLocalDir = vi.fn(async () => undefined);
      renderOwnerPopover({ onAuthorizeLocalDir });
      await waitFor(() =>
        expect(fake.callsFor('sync_worker_session')).toHaveLength(1)
      );
      await openPopover();
      await waitFor(() =>
        expect(
          screen.getAllByText(/本机待确认|本机离线/).length
        ).toBeGreaterThan(0)
      );
      expect(
        screen.queryByRole('button', { name: /选择并授权本地项目目录|授权新目录/ })
      ).not.toBeInTheDocument();
      expect(onAuthorizeLocalDir).not.toHaveBeenCalled();
      expect(
        fetcher.requests.filter((request) => request.path === '/api/v1/code/projects')
      ).toHaveLength(0);
      expect(fake.callsFor('pick_project_directory')).toHaveLength(0);
    }
  );

  it('桌面浮层在无法确定本机身份时禁止授权本地目录并提示本机待确认/离线', async () => {
    setApiBaseUrl(BASE_A);
    const fake = installFakeTauri({});
    const onAuthorizeLocalDir = vi.fn(async () => undefined);
    render(
      <WorkerStatusPopover
        status={workspaceStatus({ online: true, projects: [] })}
        onCreateSession={async () => undefined}
        onAuthorizeLocalDir={onAuthorizeLocalDir}
      />
    );
    await openPopover();
    await waitFor(() =>
      expect(
        screen.getAllByText(/本机待确认|本机离线/).length
      ).toBeGreaterThan(0)
    );
    const authorizeButton = screen.queryByRole('button', {
      name: /选择并授权本地项目目录|授权新目录/,
    });
    if (authorizeButton) {
      await userEvent.setup().click(authorizeButton);
    }
    expect(onAuthorizeLocalDir).not.toHaveBeenCalled();
    expect(fake.callsFor('pick_project_directory')).toHaveLength(0);
  });
});
