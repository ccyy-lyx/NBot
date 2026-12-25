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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeMessageDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { setApiBaseUrl } from '../src/lib/api';
import { LegacyProjectClaimDialog } from '../src/components/LegacyProjectClaimDialog';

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
function installFakeTauri(options: { projectDirectory?: string | null } = {}): FakeTauri {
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
    if (cmd === 'pick_project_directory') {
      return options.projectDirectory ?? null;
    }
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

/** V5-WIN-02 r10：捕获测试用 WS 事件发射器，用于触发 code.subagent.completed 背景刷新。 */
let emitWsForTest: ((event: Parameters<ReturnType<typeof useAuth>['emitWsEventForTest']>[0]) => void) | null = null;

function WsEventProbe() {
  const { emitWsEventForTest } = useAuth();
  useEffect(() => {
    emitWsForTest = emitWsEventForTest;
    return () => {
      emitWsForTest = null;
    };
  }, [emitWsEventForTest]);
  return null;
}

function cleanupAfterEach() {
  cleanup();
  emitWsForTest = null;
  vi.unstubAllGlobals();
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

/* ============================== V5-WIN-02 第 8 轮复审回修（第 1 轮） ============================== */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRemoteSession(overrides: Partial<CodeSessionDto> = {}): CodeSessionDto {
  return {
    id: 'sess-remote-1',
    projectId: PROJECT_A.id,
    projectName: PROJECT_A.name,
    projectAbsPath: PROJECT_A.absPath,
    agentId: 'codex',
    title: '远程会话',
    activeWorkflowSkill: 'auto',
    status: 'idle',
    externalSessionRef: null,
    permissionMode: 'full',
    createdAt: CONFIRMED_AT,
    updatedAt: CONFIRMED_AT,
    ...overrides,
  };
}

function remoteStatus(
  installId: string | null,
  extra: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  if (!installId) {
    return makeStatus({
      online: false,
      nodeId: 'legacy-node',
      nodeKey: 'legacy-cli',
      hostname: '旧命令行主机',
      projects: [LEGACY_CLI_PROJECT],
      ...extra,
    });
  }
  const isA = installId === INSTALL_LOCAL;
  return makeStatus({
    online: true,
    nodeId: isA ? NODE_LOCAL : NODE_B,
    nodeKey: `device-${installId.slice(0, 8)}`,
    hostname: isA ? '书房电脑' : '客厅电脑',
    lastSeenAt: CONFIRMED_AT,
    projects: isA ? [PROJECT_A] : [PROJECT_B],
    ...extra,
  });
}

function ClaimDialogHarness({
  onConfirm,
  onCancel,
  busy = false,
  closeOnConfirm = false,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  closeOnConfirm?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        打开接管确认
      </button>
      <LegacyProjectClaimDialog
        open={open}
        projectName="旧命令行仓库"
        absPath="D:/repos/legacy-repo"
        busy={busy}
        error={null}
        onConfirm={() => {
          onConfirm();
          if (closeOnConfirm) setOpen(false);
        }}
        onCancel={() => {
          onCancel();
          setOpen(false);
        }}
      />
    </div>
  );
}

describe('V5-WIN-02 第 8 轮复审回修：切机迟到响应、执行许可门禁与键盘焦点', () => {
  it('M3-SPEC-08/M3-ENG-09：切到 B 后释放 A 的迟到刷新，选定目标、工作区、添加目录与首条发送仍保持 B', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const projectPosts: Array<Record<string, unknown>> = [];
    const sessionPosts: Array<Record<string, unknown>> = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
      }),
    ];
    let deferNextAScoped = false;
    let aGate: Deferred<Response> | null = null;
    let createdProject: AuthorizedProjectDto | null = null;
    const sessions: CodeSessionDto[] = [];

    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        if (installId === INSTALL_LOCAL) {
          if (deferNextAScoped) {
            deferNextAScoped = false;
            aGate = createDeferred<Response>();
            return aGate.promise;
          }
          return jsonResponse(remoteStatus(INSTALL_LOCAL));
        }
        if (installId === INSTALL_B) {
          return jsonResponse(
            remoteStatus(INSTALL_B, {
              projects: createdProject ? [PROJECT_B, createdProject] : [PROJECT_B],
            })
          );
        }
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        projectPosts.push(body);
        createdProject = {
          id: 'proj-remote-b-created',
          workerNodeId: NODE_B,
          name: String(body.name ?? ''),
          absPath: String(body.absPath ?? ''),
          activeSessionCount: 0,
          createdAt: '2026-12-24T03:06:00.000Z',
        };
        return jsonResponse(createdProject);
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sessionPosts.push(body);
        const created = makeRemoteSession({
          id: 'sess-remote-b-new',
          projectId: String(body.projectId ?? ''),
          projectName: '客厅新仓库',
          projectAbsPath: 'D:/repos/remote-new',
          title: String(body.title ?? '远程会话'),
        });
        sessions.push(created);
        return jsonRaw({ ok: true, data: created }, 201);
      }
      if (url.pathname === '/api/v1/code/sessions') {
        return jsonResponse({ items: sessions });
      }
      if (/^\/api\/v1\/code\/sessions\/[^/]+\/messages$/.test(url.pathname) && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw(
          {
            ok: true,
            data: {
              message: {
                id: 'cmsg-remote-b-1',
                codeSessionId: 'sess-remote-b-new',
                senderType: 'owner',
                workflowSkill: body.workflowSkill ?? 'auto',
                workflowMode: 'nbot',
                content: String(body.content ?? ''),
                events: [],
                attachments: [],
                clientMsgId: String(body.clientMsgId ?? ''),
                createdAt: '2026-12-24T03:06:01.000Z',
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
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));

      // 先触发一次面向 A 的刷新并暂停其单设备状态响应。
      await user.click(trigger);
      await screen.findByRole('button', { name: '选择电脑 客厅电脑' });
      deferNextAScoped = true;
      await user.click(screen.getByRole('button', { name: '刷新已配对电脑' }));
      await waitFor(() => expect(aGate).not.toBeNull());

      // B 的刷新后发先至：界面与工作区切到 B。
      await user.click(screen.getByRole('button', { name: '选择电脑 客厅电脑' }));
      await waitFor(() => expect(screen.queryAllByText('客厅仓库').length).toBeGreaterThan(0));
      expect(screen.queryByText('书房仓库')).not.toBeInTheDocument();

      // 释放 A 的迟到响应：不得把目标、设备或工作区切回 A。
      await act(async () => {
        aGate!.resolve(jsonResponse(remoteStatus(INSTALL_LOCAL)));
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
      expect(aGate).not.toBeNull();
      expect(screen.queryAllByText('客厅仓库').length).toBeGreaterThan(0);
      expect(screen.queryByText('书房仓库')).not.toBeInTheDocument();
      const selectedB = screen.getByRole('button', { name: '选择电脑 客厅电脑' });
      expect(selectedB).toHaveAttribute('aria-pressed', 'true');

      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument()
      );

      // 添加目录必须继续携带 B 的 installId，而不是被迟到响应切回的 A。
      await user.click(screen.getAllByRole('button', { name: '添加工作区' })[0]);
      const addDialog = await screen.findByRole('dialog', { name: '添加工作区' });
      await user.type(within(addDialog).getByLabelText('项目目录路径'), 'D:/repos/remote-new');
      const nameField = within(addDialog).getByLabelText('工作区名称');
      await user.clear(nameField);
      await user.type(nameField, '客厅新仓库');
      await user.click(within(addDialog).getByRole('button', { name: '添加工作区' }));
      await waitFor(() => expect(projectPosts).toHaveLength(1));
      expect(projectPosts[0]).toMatchObject({
        name: '客厅新仓库',
        absPath: 'D:/repos/remote-new',
        installId: INSTALL_B,
      });

      // 首条发送落在刚为 B 创建的客厅工作区。
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());
      await user.type(screen.getByLabelText('新会话任务输入框'), '在客厅电脑上执行测试任务');
      await user.click(screen.getByRole('button', { name: '发送第一条任务' }));
      await waitFor(() => expect(sessionPosts).toHaveLength(1));
      expect(sessionPosts[0]).toMatchObject({ projectId: 'proj-remote-b-created' });
      await waitFor(() => expect(messagePosts).toHaveLength(1));
      expect(messagePosts[0]).toMatchObject({ content: '在客厅电脑上执行测试任务' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-SPEC-09：手动选中 online=true/canDispatch=false 保持禁发与等待提示，许可翻 true 后解锁', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const devices = [
      device({
        installId: INSTALL_LOCAL,
        workerNodeId: NODE_LOCAL,
        hostname: '书房电脑',
        online: true,
        canDispatch: false,
      }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
        online: true,
        canDispatch: true,
      }),
    ];

    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      return undefined;
    });

    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      // 自动选择优先可派发设备（B），而不是仅离线的在线 A。
      await waitFor(() => expect(screen.queryAllByText('客厅仓库').length).toBeGreaterThan(0));
      expect(screen.queryByText('书房仓库')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '新建会话' })).toBeEnabled();
      expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled();

      // 手动选中仅在线但尚未确认执行许可的书房电脑 A。
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      expect(within(panel).getByText('在线，正在确认执行许可')).toBeInTheDocument();
      expect(within(panel).getByRole('button', { name: '选择电脑 客厅电脑' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      await user.click(within(panel).getByRole('button', { name: '选择电脑 书房电脑' }));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      expect(screen.queryByText('客厅仓库')).not.toBeInTheDocument();

      // 在线显示保留，但新建/草稿提交/发消息全部禁用并给出大白话等待提示。
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument()
      );
      await waitFor(() =>
        expect(screen.getAllByText(/电脑已连接，正在确认执行许可，请稍候/).length).toBeGreaterThan(0)
      );
      expect(screen.getByRole('button', { name: '新建会话' })).toBeDisabled();
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      expect(screen.getByRole('button', { name: '发送第一条任务' })).toBeDisabled();
      for (const button of screen.getAllByRole('button', { name: '添加工作区' })) {
        expect(button).toBeDisabled();
      }
      expect(document.body.textContent ?? '').not.toContain('主力电脑');

      // 设备许可确认后刷新：立刻解锁，等待提示消失。
      devices[0]!.canDispatch = true;
      await user.click(trigger);
      await user.click(await screen.findByRole('button', { name: '刷新已配对电脑' }));
      await waitFor(() => expect(screen.getByRole('button', { name: '新建会话' })).toBeEnabled());
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());
      expect(screen.queryByText(/正在确认执行许可/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '发送第一条任务' })).toBeDisabled(); // 无输入时仍禁用
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-SPEC-09：无可派发设备时自动选择仍受门禁，历史会话只读可浏览但输入框与发送禁用', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const sessionA = makeRemoteSession({ id: 'sess-study-1', projectId: PROJECT_A.id });
    const devices = [
      device({
        installId: INSTALL_LOCAL,
        workerNodeId: NODE_LOCAL,
        hostname: '书房电脑',
        online: true,
        canDispatch: false,
      }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
        online: true,
        canDispatch: false,
      }),
    ];

    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices });
      }
      if (url.pathname === '/api/v1/code/sessions') {
        return jsonResponse({ items: [sessionA] });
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
      // 自动选择仍落到 preferred 的书房电脑，但草稿与发送被执行许可门禁拦住。
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_LOCAL}`
          )
        ).toBe(true)
      );
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      // 历史会话仍可浏览，输入框与发送按钮禁用并展示等待许可提示。
      expect((await screen.findAllByText('远程会话')).length).toBeGreaterThan(0);
      const composer = await screen.findByLabelText('消息输入框');
      expect(composer).toBeDisabled();
      expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
      await waitFor(() =>
        expect(screen.getAllByText(/电脑已连接，正在确认执行许可，请稍候/).length).toBeGreaterThan(0)
      );
      expect(screen.getByRole('button', { name: '新建会话' })).toBeDisabled();
      for (const button of screen.getAllByRole('button', { name: '添加工作区' })) {
        expect(button).toBeDisabled();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-SPEC-09：worker-devices 读取失败导致 canDispatch 未知时保留在线显示与历史浏览但只读禁发', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];

    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse(
          { error: { code: 'INTERNAL', message: 'device list unavailable' } },
          500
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
      // 仍保留在线显示与历史浏览。
      await waitFor(() => expect(trigger).toHaveTextContent('电脑在线'));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      await waitFor(() =>
        expect(screen.getAllByText(/电脑已连接，正在确认执行许可，请稍候/).length).toBeGreaterThan(0)
      );
      expect(screen.getByRole('button', { name: '新建会话' })).toBeDisabled();
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      expect(screen.getByRole('button', { name: '发送第一条任务' })).toBeDisabled();
      for (const button of screen.getAllByRole('button', { name: '添加工作区' })) {
        expect(button).toBeDisabled();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-ENG-10：纯键盘打开状态浮层焦点入内、Tab 切机，Escape/点击外部/操作后焦点复位触发按钮', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const devices = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
      }),
    ];

    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices });
      }
      return undefined;
    });

    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));

      trigger.focus();
      expect(trigger).toHaveFocus();
      await user.keyboard('{Enter}');
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));

      // Tab 顺畅走到「客厅电脑」的切换按钮并回车切机。
      const selectB = within(panel).getByRole('button', { name: '选择电脑 客厅电脑' });
      for (let step = 0; step < 20 && document.activeElement !== selectB; step += 1) {
        await user.tab();
      }
      expect(selectB).toHaveFocus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.queryAllByText('客厅仓库').length).toBeGreaterThan(0));
      // 切机后焦点仍留在浮层内，不逃逸到页面背景。
      expect(panel.contains(document.activeElement)).toBe(true);
      await waitFor(() => expect(selectB).toHaveAttribute('aria-pressed', 'true'));

      // Escape 关闭后焦点准确回到触发按钮。
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument()
      );
      expect(trigger).toHaveFocus();

      // 点击外部关闭同样恢复触发按钮焦点。
      await user.keyboard('{Enter}');
      await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      fireEvent.mouseDown(document.body);
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument()
      );
      expect(trigger).toHaveFocus();

      // 操作后（在浮层内创建会话）关闭也恢复触发按钮焦点。
      await user.keyboard('{Enter}');
      const reopenPanel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(
        within(reopenPanel).getByRole('button', { name: '在所选目录新建并行 Code 会话' })
      );
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument()
      );
      expect(trigger).toHaveFocus();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-ENG-10：接管确认模态框初始焦点入内、Tab/Shift+Tab 循环不出框、Escape 取消与确认后复位焦点', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = render(
      <ClaimDialogHarness onConfirm={onConfirm} onCancel={onCancel} closeOnConfirm />
    );
    const trigger = screen.getByRole('button', { name: '打开接管确认' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: '接管旧工作区' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    const buttons = within(dialog).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent?.trim())).toEqual([
      '关闭接管确认',
      '取消',
      '确认接管',
    ]);

    // 从弹窗容器开始 Tab：依次经过关闭、取消、确认，再回绕到关闭；Shift+Tab 反向回绕。
    await user.tab();
    expect(buttons[0]).toHaveFocus();
    await user.tab();
    expect(buttons[1]).toHaveFocus();
    await user.tab();
    expect(buttons[2]).toHaveFocus();
    await user.tab();
    expect(buttons[0]).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab({ shift: true });
    expect(buttons[2]).toHaveFocus();
    await user.tab({ shift: true });
    expect(buttons[1]).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape 取消：回调一次、关闭后焦点回到触发按钮。
    await user.keyboard('{Escape}');
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
    view.unmount();

    // 确认流程：键盘激活确认按钮后关闭并恢复焦点。
    onConfirm.mockClear();
    onCancel.mockClear();
    const confirmView = render(
      <ClaimDialogHarness onConfirm={onConfirm} onCancel={onCancel} closeOnConfirm />
    );
    const trigger2 = screen.getByRole('button', { name: '打开接管确认' });
    trigger2.focus();
    await user.keyboard('{Enter}');
    const dialog2 = await screen.findByRole('dialog', { name: '接管旧工作区' });
    await waitFor(() => expect(dialog2.contains(document.activeElement)).toBe(true));
    for (let step = 0; step < 6 && document.activeElement?.textContent?.trim() !== '确认接管'; step += 1) {
      await user.tab();
    }
    expect(document.activeElement?.textContent?.trim()).toBe('确认接管');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
    );
    expect(trigger2).toHaveFocus();
    expect(onCancel).not.toHaveBeenCalled();
    confirmView.unmount();
  });

  it('M3-ENG-10：接管确认 busy 时按钮禁用、Escape 不关闭且 Tab 仍留在弹窗内', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<ClaimDialogHarness onConfirm={onConfirm} onCancel={onCancel} busy />);
    const trigger = screen.getByRole('button', { name: '打开接管确认' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: '接管旧工作区' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
    await user.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '接管旧工作区' })).toBeInTheDocument();
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

/* ============================== V5-WIN-02 第 9 轮复审回修（第 2 轮） ============================== */

const CLAIMED_PROJECT: AuthorizedProjectDto = {
  id: LEGACY_PROJECT_ID,
  workerNodeId: NODE_LOCAL,
  name: '旧命令行仓库',
  absPath: 'D:/repos/legacy-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};

/** V5-WIN-02 r10：最小 WebSocket 替身，让 App 的 WS 连接态进入 online 以验证真实发送路径。 */
class TestFakeWebSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }

  send(_data: string): void {}
  close(): void {
    this.readyState = 3;
  }
}

function legacyClaimable409(): Response {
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

/** 打开添加工作区对话框并提交同路径目录，命中 409 后等待接管确认弹窗出现。 */
async function openLegacyClaimFromAddWorkspace(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getAllByRole('button', { name: '添加工作区' })[0]);
  const addDialog = await screen.findByRole('dialog', { name: '添加工作区' });
  await user.type(within(addDialog).getByLabelText('项目目录路径'), 'D:/repos/legacy-repo');
  const nameField = within(addDialog).getByLabelText('工作区名称');
  await user.clear(nameField);
  await user.type(nameField, '旧命令行仓库');
  await user.click(within(addDialog).getByRole('button', { name: '添加工作区' }));
  return screen.findByRole('dialog', { name: '接管旧工作区' });
}

/** 通过 code.subagent.completed 事件触发一次真实的后台工作区刷新（与 App 的子任务完成刷新同一入口）。 */
async function triggerBackgroundWorkspaceRefresh(statusCalls: () => number) {
  const before = statusCalls();
  await act(async () => {
    emitWsForTest?.({
      type: 'code.subagent.completed',
      timestamp: CONFIRMED_AT,
      payload: { parentSessionId: 'sess-refresh-trigger' },
    });
  });
  await waitFor(() => expect(statusCalls()).toBeGreaterThan(before));
}

describe('V5-WIN-02 第 9 轮复审回修：接管确认快照复核、历史会话归属许可与双弹层焦点', () => {
  it('M3-ENG-09/M3-SPEC-09：接管确认打开于 A 后刷新令 A 失去 canDispatch，确认同步失效且 0 次 /claim，恢复后可正常确认', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
    ];
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        return legacyClaimable409();
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      return undefined;
    });
    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('电脑在线'));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled()
      );

      // A 失去执行许可；后台刷新落地后旧确认同步失效：禁用确认并展示大白话原因，点击也 0 次 /claim。
      devices[0]!.canDispatch = false;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(
          within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')
        ).toBeInTheDocument()
      );
      const disabledConfirm = within(claimDialog).getByRole('button', { name: '确认接管' });
      expect(disabledConfirm).toBeDisabled();
      fireEvent.click(disabledConfirm);
      expect(claimPosts).toHaveLength(0);
      expect(screen.getByRole('dialog', { name: '接管旧工作区' })).toBeInTheDocument();

      // 目标恢复可派发后重新确认：放行且只发一次 /claim 到弹窗里的安装号。
      devices[0]!.canDispatch = true;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(
          within(claimDialog).queryByText('目标电脑状态已变化，请重新确认后再接管')
        ).not.toBeInTheDocument()
      );
      const enabledConfirm = within(claimDialog).getByRole('button', { name: '确认接管' });
      expect(enabledConfirm).toBeEnabled();
      await user.click(enabledConfirm);
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-ENG-09/M3-SPEC-09：接管确认打开于 A 后 worker-devices 读取失败（许可未知），确认同步失效且 0 次 /claim', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let devicesFail = false;
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
    ];
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        if (devicesFail) {
          return jsonResponse(
            { error: { code: 'INTERNAL_ERROR', message: 'device list unavailable' } },
            500
          );
        }
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        return legacyClaimable409();
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      return undefined;
    });
    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('电脑在线'));
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled()
      );

      // 设备列表读取失败导致 canDispatch 未知：旧确认同步失效，绝不凭旧的“已确认”记忆发出 /claim。
      devicesFail = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(
          within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')
        ).toBeInTheDocument()
      );
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-ENG-09：自动选机为 A 打开接管确认后后台刷新切到 B，点确认 0 次 /claim；恢复自动选回 A 后可正常确认', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
        canDispatch: true,
      }),
    ];
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        return legacyClaimable409();
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      return undefined;
    });
    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_LOCAL}`
          )
        ).toBe(true)
      );
      await waitFor(() => expect(screen.queryAllByText('书房仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled()
      );

      // A 失去许可，自动选机改选 B；旧确认框的目标仍是 A，必须立刻失效且 0 次 /claim。
      devices[0]!.canDispatch = false;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_B}`
          )
        ).toBe(true)
      );
      await waitFor(() =>
        expect(
          within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')
        ).toBeInTheDocument()
      );
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);

      // 恢复正例：A 重新可派发后自动选回 A，旧确认恢复有效并可成功确认一次。
      devices[0]!.canDispatch = true;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(
          within(claimDialog).queryByText('目标电脑状态已变化，请重新确认后再接管')
        ).not.toBeInTheDocument()
      );
      const enabledConfirm = within(claimDialog).getByRole('button', { name: '确认接管' });
      expect(enabledConfirm).toBeEnabled();
      await user.click(enabledConfirm);
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-SPEC-09：选中 B 时打开 A 的历史会话保留只读浏览，发送/重试同步禁用且 0 次发送；切回 A 且许可确认后解锁', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices: WorkerDeviceStatus[] = [
      device({
        installId: INSTALL_LOCAL,
        workerNodeId: NODE_LOCAL,
        hostname: '书房电脑',
        online: true,
        canDispatch: false,
      }),
      device({
        installId: INSTALL_B,
        workerNodeId: NODE_B,
        hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2,
        online: true,
        canDispatch: true,
      }),
    ];
    const sessionA = makeRemoteSession({
      id: 'sess-study-1',
      projectId: PROJECT_A.id,
      projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath,
      title: '书房历史会话',
      status: 'aborted',
    });
    const ownerMsg: CodeMessageDto = {
      id: 'msg-history-owner',
      codeSessionId: sessionA.id,
      senderType: 'owner',
      workflowSkill: 'auto',
      content: '书房电脑上的历史任务',
      events: [],
      clientMsgId: null,
      createdAt: CONFIRMED_AT,
    };
    const abortMsg: CodeMessageDto = {
      id: 'msg-history-abort',
      codeSessionId: sessionA.id,
      senderType: 'system',
      workflowSkill: null,
      content: '任务已被用户中止',
      events: [
        {
          kind: 'error',
          eventId: 'history-aborted-1',
          detail: '任务已被用户中止',
          timestamp: CONFIRMED_AT,
        },
      ],
      clientMsgId: null,
      createdAt: CONFIRMED_AT,
    };
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(
            remoteStatus(null, {
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            })
          );
        }
        if (installId === INSTALL_LOCAL) {
          return jsonResponse(remoteStatus(INSTALL_LOCAL, { projects: [PROJECT_A] }));
        }
        return jsonResponse(remoteStatus(INSTALL_B, { projects: [PROJECT_B] }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions') {
        return jsonResponse({ items: [sessionA] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [ownerMsg, abortMsg] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: {
            id: sessionA.id,
            status: sessionA.status,
            activeRunId: null,
            archivedAt: null,
            workerNodeId: NODE_LOCAL,
          },
          activeRun: null,
          lastEventSeq: 0,
          pendingApprovals: 0,
          pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw(
          {
            ok: true,
            data: {
              message: {
                id: 'cmsg-history-1',
                codeSessionId: sessionA.id,
                senderType: 'owner',
                workflowSkill: body.workflowSkill ?? 'auto',
                workflowMode: 'nbot',
                content: String(body.content ?? ''),
                events: [],
                attachments: [],
                clientMsgId: String(body.clientMsgId ?? ''),
                createdAt: CONFIRMED_AT,
              },
              concurrentWarningCount: 0,
            },
          },
          201
        );
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id,
          scopeKey: 'a'.repeat(64),
          source: 'none',
          workerState: 'online',
          workdirKind: 'project',
          snapshot: null,
          addons: [],
          prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null,
          latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({
          sessionId: sessionA.id,
          status: 'none',
          error: null,
          accountHash: null,
          checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id,
          status: 'none',
          path: null,
          branch: null,
          baseRef: null,
          baseBranch: null,
          dirtyFiles: [],
          unpushedCommits: 0,
          merged: false,
          referencedBy: [],
          conflictFiles: [],
          mergeCommit: null,
          error: null,
          checkedAt: null,
        });
      }
      return undefined;
    });
    try {
      vi.stubGlobal('WebSocket', TestFakeWebSocket);
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs={false}>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      // 自动选中可派发的 B；会话列表里 A 的历史会话仍保留打开。
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_B}`
          )
        ).toBe(true)
      );
      await waitFor(() =>
        expect(screen.getAllByText('书房电脑上的历史任务').length).toBeGreaterThan(0)
      );
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeDisabled());
      // 等 WS 连接态进入 online（真实发送入口要求连接在线）。
      await waitFor(() =>
        expect(
          screen.queryByText(/正在连接云端|正在同步会话|连接已断开，正在自动重连/)
        ).not.toBeInTheDocument()
      );
      expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
      const retry = screen.getByRole('button', { name: '重试本任务' });
      expect(retry).toBeDisabled();
      await waitFor(() =>
        expect(
          screen.getAllByText('该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送').length
        ).toBeGreaterThan(0)
      );
      // 禁用态下点击发送与重试均不得发出任何发送请求；历史消息仍可只读浏览。
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      fireEvent.click(retry);
      expect(messagePosts).toHaveLength(0);
      expect(screen.getAllByText('书房电脑上的历史任务').length).toBeGreaterThan(0);
      expect(document.body.textContent ?? '').not.toContain('主力电脑');

      // 切回 A：仍待许可时维持禁发与等待许可提示；A 许可转真并刷新后自动解锁正常发送。
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '选择电脑 书房电脑' }));
      await waitFor(() =>
        expect(
          calls.some(
            (call) =>
              call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_LOCAL}`
          )
        ).toBe(true)
      );
      await waitFor(() =>
        expect(screen.getAllByText(/电脑已连接，正在确认执行许可，请稍候/).length).toBeGreaterThan(0)
      );
      expect(screen.getByLabelText('消息输入框')).toBeDisabled();

      devices[0]!.canDispatch = true;
      await user.click(screen.getByRole('button', { name: '刷新已配对电脑' }));
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeEnabled());
      expect(screen.getByRole('button', { name: '重试本任务' })).toBeEnabled();
      expect(
        screen.queryByText('该会话所属电脑当前未就绪，请切回对应电脑并等待确认后再发送')
      ).not.toBeInTheDocument();
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })
        ).not.toBeInTheDocument()
      );
      await user.type(screen.getByLabelText('消息输入框'), '回到书房电脑继续任务');
      await user.click(screen.getByRole('button', { name: '发送消息' }));
      await waitFor(() => expect(messagePosts).toHaveLength(1));
      expect(messagePosts[0]).toMatchObject({ content: '回到书房电脑继续任务' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('M3-ENG-10：真实经状态浮层打开接管确认——模态内点击不失焦、busy Escape 不关且焦点留在模态内、完成/取消后焦点回到侧栏触发按钮', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    installFakeTauri({ projectDirectory: 'D:/repos/legacy-repo' });
    const claimDeferred = createDeferred<Response>();
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    baseMockFetch(calls, (url, init, method) => {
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
        return jsonResponse(makeStatus({ online: false }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({
          items: [
            device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' }),
          ],
        });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        return legacyClaimable409();
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return claimDeferred.promise;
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
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('本机在线'));
      await waitFor(() => expect(screen.queryAllByText('本机仓库').length).toBeGreaterThan(0));

      // 真实经由状态浮层「授权新目录」入口：命中 409 后把弹层控制权干净移交给接管确认模态框。
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '授权新目录' }));
      const dialog = await screen.findByRole('dialog', { name: '接管旧工作区' });
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })
        ).not.toBeInTheDocument()
      );
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: '确认接管' })).toBeEnabled()
      );

      // 模态框内点击：背景浮层已挂起/关闭，绝不触发外点关闭或把焦点抢回侧栏按钮。
      fireEvent.mouseDown(within(dialog).getByText('发现旧连接留下的同路径工作区'));
      fireEvent.click(within(dialog).getByText('发现旧连接留下的同路径工作区'));
      expect(dialog).toBeInTheDocument();
      expect(dialog.contains(document.activeElement)).toBe(true);

      // 确认在途 busy=true：点确认后按钮禁用，焦点仍在模态内。
      await user.click(within(dialog).getByRole('button', { name: '确认接管' }));
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: '正在接管…' })).toBeDisabled()
      );
      expect(dialog.contains(document.activeElement)).toBe(true);

      // busy 期间按 Escape：模态保持打开，焦点牢牢留在模态内，绝不跳回背景侧栏触发按钮。
      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: '接管旧工作区' })).toBeInTheDocument();
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(trigger);

      // 接管完成：模态关闭后焦点干净回到侧栏状态触发按钮。
      await act(async () => {
        claimDeferred.resolve(jsonResponse(CLAIMED_PROJECT));
      });
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
      );
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(claimPosts).toHaveLength(1);
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });

      // 取消路径：再次从浮层打开接管确认并取消，焦点同样回到侧栏状态触发按钮。
      await user.click(trigger);
      const panelAgain = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panelAgain).getByRole('button', { name: '授权新目录' }));
      const dialogAgain = await screen.findByRole('dialog', { name: '接管旧工作区' });
      await waitFor(() => expect(dialogAgain.contains(document.activeElement)).toBe(true));
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument()
      );
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(claimPosts).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
