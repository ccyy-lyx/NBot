/**
 * V5-WIN-02 前端第 1 轮定向测试（apps/web）
 * 覆盖：
 * 1. 桌面本地模式：本机在线只认 `?installId=<本机>` 与壳/中枢核验，不读取旧全局 CLI `online`；
 *    左下角显示「本机在线」、顶部/草稿页无重复状态胶囊、新建会话/添加工作区/输入框可用、无「主力电脑」文案；
 *    壳连接更新（localOnline / hubStatus 变化）时自动刷新工作区与会话，无需手刷。
 * 2. 浏览器/手机远程模式（无本机壳、无旧 CLI）：按 active && online && canDispatch 自动选中已配对电脑，
 *    以 `?installId=<选定设备>` 拉取工作区与助手，支持在状态浮层切换电脑，并解锁新建会话与发消息。
 * 3. 添加目录返回 409 LEGACY_PROJECT_CLAIMABLE（顶层 projectId）时弹出确认；
 *    确认后调用 POST /api/v1/code/projects/:id/claim（body { installId }）并刷新；取消不调用 /claim。
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { setApiBaseUrl } from '../src/lib/api';

const BASE_A = 'https://hub-a.example.test';
const SID_A = '11111111-1111-4111-8111-111111111111';
const EP_A = '22222222-2222-4222-8222-222222222222';
const USER_A = '55555555-5555-4555-8555-555555555555';
const OWNER: UserSummary = {
  id: USER_A,
  username: 'owner-fixture',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};
const LOGIN_A = 'login-fixture-a';
const INSTALL_LOCAL = 'aaaaaaaa-aaaa-4aaa-8aaa-11111111aaaa';
const NODE_LOCAL = 'aaaa1111-1111-4111-8111-111111111111';
const CONN_LOCAL = 'bbbbbbbb-bbbb-4bbb-8bbb-11111111bbbb';
const CONN_LOCAL_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-22222222bbbb';
const INSTALL_B = 'cccccccc-cccc-4ccc-8ccc-22222222cccc';
const NODE_B = 'bbbb2222-2222-4222-8222-222222222222';
const LEGACY_PROJECT_ID = 'dddddddd-dddd-4ddd-8ddd-33333333dddd';
const CONFIRMED_AT = '2026-12-24T03:04:05.000Z';

const LOCAL_PROJECT: AuthorizedProjectDto = {
  id: 'proj-local',
  workerNodeId: NODE_LOCAL,
  name: '本机仓库',
  absPath: 'D:/repos/local-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const LEGACY_CLI_PROJECT: AuthorizedProjectDto = {
  id: 'proj-legacy-cli',
  workerNodeId: 'legacy-node',
  name: '旧命令行仓库',
  absPath: 'D:/repos/legacy-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const PROJECT_A: AuthorizedProjectDto = {
  id: 'proj-a',
  workerNodeId: NODE_LOCAL,
  name: '书房仓库',
  absPath: 'D:/repos/study-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const PROJECT_B: AuthorizedProjectDto = {
  id: 'proj-b',
  workerNodeId: NODE_B,
  name: '客厅仓库',
  absPath: 'D:/repos/living-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};

function agentsReady() {
  return {
    codex: { id: 'codex', name: 'Codex', ready: true, version: '1.0', transport: 'acp' },
    claude: { id: 'claude', name: 'Claude Code', ready: true, version: '2.0', transport: 'acp' },
    cursor: { id: 'cursor', name: 'Cursor', ready: true, version: '1.0', transport: 'acp' },
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: false, reason: '未安装', transport: 'acp' },
    agy: { id: 'agy', name: 'agy', ready: true, version: '1.0', transport: 'acp' },
    dsh: { id: 'dsh', name: 'dsh', ready: true, version: '1.0', transport: 'acp' },
    opencode: { id: 'opencode', name: 'OpenCode', ready: true, version: '2.4.5', transport: 'acp' },
  } as unknown as CodeWorkspaceStatusDto['agents'];
}

function makeStatus(
  overrides: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  return {
    online: false,
    nodeId: null,
    nodeKey: 'primary-pc',
    hostname: '未连接电脑',
    platform: 'win32',
    lastSeenAt: null,
    pendingApprovalsCount: 0,
    agents: agentsReady(),
    projects: [],
    ...overrides,
  };
}

function device(
  overrides: Partial<WorkerDeviceStatus> & { installId: string }
): WorkerDeviceStatus {
  return {
    workerNodeId: NODE_LOCAL,
    hostname: '书房电脑',
    phase: 'active',
    revision: 1,
    online: true,
    connectionId: CONN_LOCAL,
    lastSeenAt: CONFIRMED_AT,
    canDispatch: true,
    permitSequence: 1,
    ...overrides,
  };
}

function encodeTokenSegment(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeAccessToken(sid: string | null, ep: string | null): string {
  return `${encodeTokenSegment({ alg: 'HS256', typ: 'JWT' })}.${encodeTokenSegment({
    sub: USER_A,
    role: 'owner',
    sid,
    ep,
  })}.fixture-signature`;
}

function ownerSession(options: { sid?: string | null; dataEpoch?: string | null } = {}) {
  const sid = options.sid === undefined ? SID_A : options.sid;
  const dataEpoch = options.dataEpoch === undefined ? EP_A : options.dataEpoch;
  return {
    apiBase: BASE_A,
    accessToken: makeAccessToken(sid, dataEpoch),
    refreshToken: 'fixture-refresh-token',
    user: OWNER,
    loginInstanceId: LOGIN_A,
    credentialRevision: 1,
    sid,
    dataEpoch,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status >= 400 ? { ok: false, ...(data as object) } : { ok: true, data }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

function jsonRaw(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeTauri {
  emit(event: string, payload: unknown): void;
}

/** 最小 Tauri 2 壳桥：sync_worker_session 回在线信封，并支持状态事件订阅与推送。 */
function installFakeTauri(): FakeTauri {
  const callbacks = new Map<number, (payload: unknown) => void>();
  const listeners: Array<{ event: string; eventId: number; handlerId: number }> = [];
  let nextCallback = 1;
  let nextEventId = 1;
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'plugin:event|listen') {
      listeners.push({
        event: String(args?.event ?? ''),
        eventId: nextEventId,
        handlerId: Number(args?.handler ?? 0),
      });
      return nextEventId++;
    }
    if (cmd === 'plugin:event|unlisten') return null;
    if (cmd === 'sync_worker_session') {
      return {
        generation: 1,
        state: 'online',
        installId: INSTALL_LOCAL,
        connectionId: CONN_LOCAL,
        lastConfirmedAt: CONFIRMED_AT,
        bridgeHandle: 'bridge-v5-win02',
        bridgeSequence: 1,
      };
    }
    if (cmd === 'get_worker_runtime_status') {
      return {
        generation: 1,
        state: 'online',
        installId: INSTALL_LOCAL,
        connectionId: CONN_LOCAL,
        lastConfirmedAt: CONFIRMED_AT,
        bridgeHandle: 'bridge-v5-win02',
        bridgeSequence: 2,
      };
    }
    if (cmd === 'invalidate_worker_session') {
      return {
        generation: 2,
        state: 'needs_owner',
        bridgeHandle: '',
        bridgeSequence: 0,
      };
    }
    throw new Error(`unexpected command ${cmd}`);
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
    emit: (event, payload) => {
      for (const listener of [...listeners]) {
        if (listener.event !== event) continue;
        callbacks.get(listener.handlerId)?.({ event, id: listener.eventId, payload });
      }
    },
  };
}


function BootstrapProbe() {
  const auth = useAuth();
  const startedRef = useRef(false);
  useEffect(() => {
    if (!auth.accessToken || startedRef.current) return;
    startedRef.current = true;
    void auth.api.getMe().catch(() => undefined);
  }, [auth.accessToken, auth.api]);
  return null;
}

interface RecordedCall {
  method: string;
  path: string;
  search: string;
  body: unknown;
}

function baseMockFetch(
  calls: RecordedCall[],
  handler: (url: URL, init: RequestInit | undefined, method: string) => Response | Promise<Response> | undefined
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = String(init?.method ?? 'GET').toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, path: url.pathname, search: url.search, body });
    if (url.pathname === '/api/v1/auth/me') {
      return jsonResponse({
        user: OWNER,
        sid: SID_A,
        dataEpoch: EP_A,
        permissionGeneration: '1001',
      });
    }
    if (url.pathname === '/api/v1/code/approvals') return jsonResponse({ items: [] });
    if (url.pathname === '/api/v1/code/workflows') {
      return jsonResponse({
        sourcePath: 'coding_flow',
        bundleVersion: 'cf-test',
        skills: BUILTIN_WORKFLOW_SKILLS,
        refreshedAt: new Date().toISOString(),
      });
    }
    if (url.pathname === '/api/v1/code/attention/counts') {
      return jsonResponse({
        revision: '1',
        quiet: false,
        counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
      });
    }
    const handled = await handler(url, init, method);
    if (handled) return handled;
    return jsonResponse({ items: [] });
  });
}

afterEach(() => {
  cleanupAfterEach();
});

function cleanupAfterEach() {
  cleanup();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  setApiBaseUrl('');
  vi.restoreAllMocks();
}

describe('V5-WIN-02 前端：在线状态与工作区数据源', () => {
  it('桌面本地模式：本机在线只认 ?installId=；旧全局 online=false 时不显示离线、不解锁失败、无重复胶囊与旧文案', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const fake = installFakeTauri();
    const calls: RecordedCall[] = [];
    await baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (installId === INSTALL_LOCAL) {
          return jsonResponse(
            makeStatus({
              online: true,
              nodeId: NODE_LOCAL,
              nodeKey: `device-${INSTALL_LOCAL.slice(0, 8)}`,
              hostname: '书房电脑',
              lastSeenAt: CONFIRMED_AT,
              projects: [LOCAL_PROJECT],
            })
          );
        }
        // 旧全局状态：旧 CLI 离线，桌面设备在线也绝不把 online 置真
        return jsonResponse(
          makeStatus({
            online: false,
            nodeId: 'legacy-node',
            nodeKey: 'legacy-cli',
            hostname: '旧命令行主机',
            projects: [LEGACY_CLI_PROJECT],
            onlineDeviceInstallIds: [INSTALL_LOCAL],
            preferredInstallId: INSTALL_LOCAL,
          })
        );
      }
      return undefined;
    });

    try {
      render(
        <AuthProvider initialSession={ownerSession()} disableAutoWs>
          <BootstrapProbe />
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('本机在线'));

      const statusCalls = calls.filter((call) => call.path === '/api/v1/code/status');
      expect(statusCalls.some((call) => call.search === `?installId=${INSTALL_LOCAL}`)).toBe(true);
      // 桌面本地模式不得读取无 installId 的旧全局在线状态
      expect(statusCalls.every((call) => call.search === `?installId=${INSTALL_LOCAL}`)).toBe(true);

      // 侧栏左下角唯一「本机在线」；顶部工具栏/草稿页无重复状态胶囊
      expect(screen.getAllByText('本机在线')).toHaveLength(1);
      expect(within(trigger).getByText('本机在线')).toBeInTheDocument();
      const main = screen.getByRole('main');
      expect(within(main).queryByText(/本机在线|本机离线/)).toBeNull();
      expect(within(main).queryByRole('status', { name: /电脑状态|主机状态/ })).toBeNull();

      // 使用的是本机 installId 对应的项目，而不是旧 CLI 项目
      expect((await screen.findAllByText('本机仓库')).length).toBeGreaterThan(0);
      expect(screen.queryByText('旧命令行仓库')).not.toBeInTheDocument();

      // 新建会话、添加工作区、输入框全部解锁
      expect(screen.getByRole('button', { name: '新建会话' })).toBeEnabled();
      const addButtons = screen.getAllByRole('button', { name: '添加工作区' });
      expect(addButtons.length).toBeGreaterThan(0);
      for (const button of addButtons) expect(button).toBeEnabled();
      expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled();

      // 全页无「主力电脑」旧文案
      expect(document.body.textContent ?? '').not.toContain('主力电脑');

      // 壳连接更新（新 generation/connectionId）时自动刷新工作区与会话
      const sessionsBefore = calls.filter(
        (call) => call.method === 'GET' && call.path === '/api/v1/code/sessions'
      ).length;
      fake.emit('nbot:worker-status', {
        generation: 2,
        state: 'online',
        installId: INSTALL_LOCAL,
        connectionId: CONN_LOCAL_2,
        lastConfirmedAt: CONFIRMED_AT,
      });
      await waitFor(() =>
        expect(
          calls.filter(
            (call) => call.method === 'GET' && call.path === '/api/v1/code/sessions'
          ).length
        ).toBeGreaterThan(sessionsBefore)
      );
      expect(trigger).toHaveTextContent('本机在线');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('远程模式（无本机壳、无旧 CLI）：自动选 active && online && canDispatch 电脑、切换后拉取对应工作区并解锁新建与发消息', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    let activeDeviceId = INSTALL_LOCAL;
    const sessionPosts: Array<Record<string, unknown>> = [];
    const devices = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
      }),
    ];
    const sessions: CodeSessionDto[] = [];

    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            makeStatus({
              online: false,
              nodeId: 'legacy-node',
              nodeKey: 'legacy-cli',
              hostname: '旧命令行主机',
              projects: [LEGACY_CLI_PROJECT],
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        if (installId === INSTALL_LOCAL) activeDeviceId = INSTALL_LOCAL;
        if (installId === INSTALL_B) activeDeviceId = INSTALL_B;
        return jsonResponse(
          makeStatus({
            online: true,
            nodeId: installId === INSTALL_LOCAL ? NODE_LOCAL : NODE_B,
            nodeKey: `device-${installId.slice(0, 8)}`,
            hostname: installId === INSTALL_LOCAL ? '书房电脑' : '客厅电脑',
            lastSeenAt: CONFIRMED_AT,
            projects: installId === INSTALL_LOCAL ? [PROJECT_A] : [PROJECT_B],
          })
        );
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'POST') {
        const body = (JSON.parse(String(init?.body ?? '{}')) ?? {}) as Record<string, unknown>;
        sessionPosts.push(body);
        const created: CodeSessionDto = {
          id: 'sess-remote-new',
          projectId: String(body.projectId ?? ''),
          projectName: activeDeviceId === INSTALL_B ? '客厅仓库' : '书房仓库',
          projectAbsPath: activeDeviceId === INSTALL_B ? PROJECT_B.absPath : PROJECT_A.absPath,
          agentId: 'codex',
          title: '远程新建会话',
          activeWorkflowSkill: 'auto',
          status: 'idle',
          externalSessionRef: null,
          permissionMode: 'full',
          createdAt: '2026-12-24T03:05:00.000Z',
          updatedAt: '2026-12-24T03:05:00.000Z',
        };
        sessions.push(created);
        return jsonRaw({ ok: true, data: created }, 201);
      }
      if (url.pathname === '/api/v1/code/sessions') {
        return jsonResponse({ items: sessions });
      }
      if (/^\/api\/v1\/code\/sessions\/[^/]+\/messages$/.test(url.pathname) && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonRaw(
          {
            ok: true,
            data: {
              message: {
                id: 'cmsg-remote-1',
                codeSessionId: 'sess-remote-new',
                senderType: 'owner',
                workflowSkill: body.workflowSkill ?? 'auto',
                workflowMode: 'nbot',
                content: String(body.content ?? ''),
                events: [],
                attachments: [],
                clientMsgId: String(body.clientMsgId ?? ''),
                createdAt: '2026-12-24T03:05:01.000Z',
              },
              concurrentWarningCount: 0,
            },
          },
          201
        );
      }
      return undefined;
    });

    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));

      // 自动选中 preferredInstallId=书房电脑，并以其 installId 拉取工作区
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' &&
              call.search === `?installId=${INSTALL_LOCAL}`
          )
        ).toBe(true)
      );
      expect((await screen.findAllByText('书房仓库')).length).toBeGreaterThan(0);
      expect(screen.queryByText('客厅仓库')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '新建会话' })).toBeEnabled();
      expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled();
      expect(document.body.textContent ?? '').not.toContain('主力电脑');

      // 在状态浮层切换到客厅电脑：改以 ?installId=客厅 拉取对应工作区
      const user = userEvent.setup();
      await user.click(trigger);
      const selectB = await screen.findByRole('button', { name: '选择电脑 客厅电脑' });
      await user.click(selectB);
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_B}`
          )
        ).toBe(true)
      );
      await waitFor(() =>
        expect(screen.queryAllByText('客厅仓库').length).toBeGreaterThan(0)
      );
      expect(screen.queryByText('书房仓库')).not.toBeInTheDocument();

      // 关闭浮层后在新会话草稿页发消息：会话创建应落在切换后的客厅电脑工作区
      await user.keyboard('{Escape}');
      await user.type(screen.getByLabelText('新会话任务输入框'), '在客厅电脑上执行测试任务');
      await user.click(screen.getByRole('button', { name: '发送第一条任务' }));
      await waitFor(() => expect(sessionPosts).toHaveLength(1));
      expect(sessionPosts[0]).toMatchObject({
        projectId: PROJECT_B.id,
        agentId: 'codex',
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('添加目录返回 409 LEGACY_PROJECT_CLAIMABLE：弹出确认，取消不调用 /claim', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const projectPosts: Array<Record<string, unknown>> = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];

    await baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            makeStatus({
              online: false,
              onlineDeviceInstallIds: [INSTALL_LOCAL],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(
          makeStatus({
            online: true,
            nodeId: NODE_LOCAL,
            hostname: '书房电脑',
            projects: [PROJECT_A],
          })
        );
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({
          items: [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' })],
        });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        projectPosts.push(body);
        return jsonRaw(
          {
            ok: false,
            error: {
              code: 'LEGACY_PROJECT_CLAIMABLE',
              message: 'Legacy CLI project directory can be claimed by this desktop device',
              userMessage: '发现旧命令行留下的同路径工作区，可由这台电脑接管；原有会话记录会保留',
            },
            projectId: LEGACY_PROJECT_ID,
          },
          409
        );
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse({
          id: LEGACY_PROJECT_ID,
          workerNodeId: NODE_LOCAL,
          name: '旧命令行仓库',
          absPath: 'D:/repos/legacy-repo',
          activeSessionCount: 0,
          createdAt: '2026-12-01T00:00:00.000Z',
        });
      }
      return undefined;
    });

    try {
      const user = userEvent.setup();
      const view = render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() =>
        expect(calls.some((call) => call.path === '/api/v1/code/worker-devices')).toBe(true)
      );

      const openAdd = async () => {
        const addTrigger = screen.getAllByRole('button', { name: '添加工作区' })[0];
        await user.click(addTrigger);
        const dialog = await screen.findByRole('dialog', { name: '添加工作区' });
        await user.type(within(dialog).getByLabelText('项目目录路径'), 'D:/repos/legacy-repo');
        const nameField = within(dialog).getByLabelText('工作区名称');
        await user.clear(nameField);
        await user.type(nameField, '旧命令行仓库');
        await user.click(within(dialog).getByRole('button', { name: '添加工作区' }));
        return dialog;
      };

      await openAdd();
      const claimDialog = await screen.findByRole('dialog', { name: '接管旧工作区' });
      expect(
        within(claimDialog).getByText(
          '发现旧连接留下的同路径工作区，是否由当前电脑接管继续使用？原有历史记录会保留。'
        )
      ).toBeInTheDocument();
      expect(within(claimDialog).getByText(/原有历史记录会保留/)).toBeInTheDocument();
      expect(projectPosts).toHaveLength(1);
      expect(projectPosts[0]).toMatchObject({
        name: '旧命令行仓库',
        absPath: 'D:/repos/legacy-repo',
        installId: INSTALL_LOCAL,
      });

      // 取消：不调用 /claim，不做任何改动
      await user.click(within(claimDialog).getByRole('button', { name: '取消' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
      );
      expect(claimPosts).toHaveLength(0);
      expect(projectPosts).toHaveLength(1);
      view.unmount();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('添加目录返回 409 LEGACY_PROJECT_CLAIMABLE：确认后调用 /claim 并刷新工作区与会话', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const projectPosts: Array<Record<string, unknown>> = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let claimed = false;

    await baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            makeStatus({
              online: false,
              onlineDeviceInstallIds: [INSTALL_LOCAL],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(
          makeStatus({
            online: true,
            nodeId: NODE_LOCAL,
            hostname: '书房电脑',
            projects: claimed
              ? [
                  PROJECT_A,
                  {
                    id: LEGACY_PROJECT_ID,
                    workerNodeId: NODE_LOCAL,
                    name: '旧命令行仓库',
                    absPath: 'D:/repos/legacy-repo',
                    activeSessionCount: 0,
                    createdAt: '2026-12-01T00:00:00.000Z',
                  },
                ]
              : [PROJECT_A],
          })
        );
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({
          items: [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' })],
        });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        projectPosts.push(body);
        return jsonRaw(
          {
            ok: false,
            error: {
              code: 'LEGACY_PROJECT_CLAIMABLE',
              message: 'Legacy CLI project directory can be claimed by this desktop device',
              userMessage: '发现旧命令行留下的同路径工作区，可由这台电脑接管；原有会话记录会保留',
            },
            projectId: LEGACY_PROJECT_ID,
          },
          409
        );
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        claimed = true;
        return jsonResponse({
          id: LEGACY_PROJECT_ID,
          workerNodeId: NODE_LOCAL,
          name: '旧命令行仓库',
          absPath: 'D:/repos/legacy-repo',
          activeSessionCount: 0,
          createdAt: '2026-12-01T00:00:00.000Z',
        });
      }
      return undefined;
    });

    try {
      const user = userEvent.setup();
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() =>
        expect(calls.some((call) => call.path === '/api/v1/code/worker-devices')).toBe(true)
      );
      const sessionsBefore = calls.filter(
        (call) => call.path === '/api/v1/code/sessions' && call.method === 'GET'
      ).length;

      await user.click(screen.getAllByRole('button', { name: '添加工作区' })[0]);
      const dialog = await screen.findByRole('dialog', { name: '添加工作区' });
      await user.type(within(dialog).getByLabelText('项目目录路径'), 'D:/repos/legacy-repo');
      const nameField = within(dialog).getByLabelText('工作区名称');
        await user.clear(nameField);
        await user.type(nameField, '旧命令行仓库');
      await user.click(within(dialog).getByRole('button', { name: '添加工作区' }));

      const claimDialog = await screen.findByRole('dialog', { name: '接管旧工作区' });
      await user.click(within(claimDialog).getByRole('button', { name: '确认接管' }));

      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
      expect(projectPosts).toHaveLength(1);
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
      );
      // 接管成功后刷新工作区与会话列表
      await waitFor(() => expect(claimed).toBe(true));
      await waitFor(() =>
        expect((screen.queryAllByText('旧命令行仓库').length ?? 0)).toBeGreaterThan(0)
      );
      expect(
        calls.filter(
          (call) => call.path === '/api/v1/code/sessions' && call.method === 'GET'
        ).length
      ).toBeGreaterThan(sessionsBefore);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
