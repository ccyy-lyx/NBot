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
  type CodeApprovalDto,
  type CodeMessageDto,
  type CodeQuestionDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { setApiBaseUrl } from '../src/lib/api';
import { resolveRemoteCodeStatus } from '../src/lib/codeStatusSource';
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
function installFakeTauri(options: {
  projectDirectory?: string | null;
  pickProjectDirectory?: () => Promise<string | null> | string | null;
} = {}): FakeTauri {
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
      if (options.pickProjectDirectory) return options.pickProjectDirectory();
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
    const handled = await handler(url, init, method);
    if (handled) return handled;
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

/* ============================== V5-WIN-02 r11 第 3 轮攻坚：R1/R2/R3/Q2/Q3 回归 ============================== */

describe('V5-WIN-02 r11 状态解析许可即时撤销（R2/R3 引擎）', () => {
  it('R2 设备列表同步抛错/先失败/格式异常即时撤销且不误放行；真实空列表 + 旧 CLI 在线才可写', async () => {
    const summaryGate = createDeferred<CodeWorkspaceStatusDto>();
    let permitLost = 0;
    const api = {
      getCodeStatus: vi.fn().mockReturnValueOnce(summaryGate.promise),
      listWorkerDevices: vi.fn(() => { throw new Error('sync list failure'); }),
    };
    const pending = resolveRemoteCodeStatus({
      api: api as never,
      manualInstallId: null,
      describeDevicesError: () => '设备列表读取失败',
      onPermitUnavailable: () => { permitLost += 1; },
    });
    await waitFor(() => expect(permitLost).toBeGreaterThan(0));
    summaryGate.resolve(makeStatus({
      online: true,
      projects: [LEGACY_CLI_PROJECT],
      onlineDeviceInstallIds: [INSTALL_LOCAL],
      preferredInstallId: INSTALL_LOCAL,
    }));
    const failed = await pending;
    expect(failed.devices).toBeNull();
    expect(failed.dispatchReady).toBe(false);
    expect(failed.devicesError).toBe('设备列表读取失败');

    // 设备列表返回格式未知（非数组）：按读取失败处理，不能当作空列表放行旧 CLI。
    let malformedLost = 0;
    const malformed = await resolveRemoteCodeStatus({
      api: {
        getCodeStatus: vi.fn().mockResolvedValue(makeStatus({ online: true, projects: [LEGACY_CLI_PROJECT] })),
        listWorkerDevices: vi.fn().mockResolvedValue({ items: 'not-an-array' } as never),
      },
      manualInstallId: null,
      describeDevicesError: () => '设备列表格式异常',
      onPermitUnavailable: () => { malformedLost += 1; },
    });
    expect(malformed.devices).toBeNull();
    expect(malformed.dispatchReady).toBe(false);
    expect(malformedLost).toBeGreaterThan(0);

    // 真实空数组 [] 是成功的“没有已配对电脑”；旧 CLI 在线时兼容可写，且不触发许可撤销。
    let emptyLost = 0;
    const empty = await resolveRemoteCodeStatus({
      api: {
        getCodeStatus: vi.fn().mockResolvedValue(makeStatus({ online: true, projects: [LEGACY_CLI_PROJECT] })),
        listWorkerDevices: vi.fn().mockResolvedValue({ items: [] }),
      },
      manualInstallId: null,
      describeDevicesError: () => '不应出现',
      onPermitUnavailable: () => { emptyLost += 1; },
    });
    expect(empty.source).toBe('global');
    expect(empty.devices).toEqual([]);
    expect(empty.dispatchReady).toBe(true);
    expect(emptyLost).toBe(0);
  });

  it('R3 旧目标 A 失许可/自动改选 B 先撤销 A 许可，只认完整 B 定向状态；B 失败不放行', async () => {
    const bScopedGate = createDeferred<CodeWorkspaceStatusDto>();
    let permitLost = 0;
    const summary = makeStatus({
      online: true,
      onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
      preferredInstallId: INSTALL_LOCAL,
    });
    const devices = [
      device({ installId: INSTALL_LOCAL, canDispatch: false }),
      device({
        installId: INSTALL_B, workerNodeId: NODE_B, hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2, canDispatch: true,
      }),
    ];
    const api = {
      getCodeStatus: vi.fn((installId?: string) =>
        installId ? bScopedGate.promise : Promise.resolve(summary)),
      listWorkerDevices: vi.fn().mockResolvedValue({ items: devices }),
    };
    const pending = resolveRemoteCodeStatus({
      api: api as never,
      manualInstallId: null,
      describeDevicesError: () => '设备失败',
      previousTargetInstallId: INSTALL_LOCAL,
      onPermitUnavailable: () => { permitLost += 1; },
    });
    await waitFor(() => expect(api.getCodeStatus).toHaveBeenCalledWith(INSTALL_B));
    // 设备列表一到齐就撤销 A 的旧许可；B 定向状态仍挂起时绝不放行。
    expect(permitLost).toBeGreaterThan(0);
    bScopedGate.resolve(remoteStatus(INSTALL_B));
    const committed = await pending;
    expect(committed.source).toBe('desktop');
    expect(committed.targetInstallId).toBe(INSTALL_B);
    expect(committed.selectedInstallId).toBe(INSTALL_B);
    expect(committed.dispatchReady).toBe(true);

    // B 定向状态返回不可在线：最终许可仍为 false 且再次通知撤销。
    let bLost = 0;
    const degraded = await resolveRemoteCodeStatus({
      api: {
        getCodeStatus: vi.fn((installId?: string) =>
          Promise.resolve(installId ? remoteStatus(INSTALL_B, { online: false }) : summary)),
        listWorkerDevices: vi.fn().mockResolvedValue({ items: devices }),
      } as never,
      manualInstallId: INSTALL_B,
      describeDevicesError: () => '设备失败',
      previousTargetInstallId: INSTALL_B,
      onPermitUnavailable: () => { bLost += 1; },
    });
    expect(degraded.targetInstallId).toBe(INSTALL_B);
    expect(degraded.dispatchReady).toBe(false);
    expect(bLost).toBeGreaterThan(0);
  });
});

describe('V5-WIN-02 r11 第 3 轮：R1/R2/R3 App 级回归', () => {
  it('R1 接管确认打开于 A：切 B 且会话/审批/工作流旁路失败时旧确认立即失效、0 /claim；B 完整状态后仍禁用，取消后 B 可建发且 A 历史保留', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    const sessionPosts: Array<Record<string, unknown>> = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
      device({
        installId: INSTALL_B, workerNodeId: NODE_B, hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2, canDispatch: true,
      }),
    ];
    const sessionA = makeRemoteSession({
      id: 'sess-study-1', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: '书房历史会话', status: 'aborted',
    });
    const ownerMsg: CodeMessageDto = {
      id: 'msg-history-owner', codeSessionId: sessionA.id, senderType: 'owner',
      workflowSkill: 'auto', content: '书房电脑上的历史任务', events: [],
      clientMsgId: null, createdAt: CONFIRMED_AT,
    };
    let holdSides = false;
    let holdBStatus = false;
    let bStatusDeferred: Deferred<Response> | null = null;
    const heldSides: Array<{ path: string; deferred: Deferred<Response> }> = [];

    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(remoteStatus(null, {
            onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
            preferredInstallId: INSTALL_LOCAL,
          }));
        }
        if (installId === INSTALL_B && holdBStatus) {
          bStatusDeferred = createDeferred<Response>();
          return bStatusDeferred.promise;
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (
        holdSides &&
        method === 'GET' &&
        (url.pathname === '/api/v1/code/sessions' ||
          url.pathname === '/api/v1/code/approvals' ||
          url.pathname === '/api/v1/code/workflows')
      ) {
        const deferred = createDeferred<Response>();
        heldSides.push({ path: url.pathname, deferred });
        return deferred.promise;
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        return legacyClaimable409();
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: [sessionA] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [ownerMsg] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: sessionA.status, activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [],
          prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sessionPosts.push(body);
        return jsonRaw({
          ok: true,
          data: {
            id: 'sess-b-new', projectId: String(body.projectId ?? PROJECT_B.id),
            projectName: '客厅仓库', projectAbsPath: PROJECT_B.absPath,
            agentId: String(body.agentId ?? 'codex'), title: String(body.title ?? 'B 新会话'),
            activeWorkflowSkill: 'auto', status: 'idle', externalSessionRef: null,
            permissionMode: 'full', createdAt: CONFIRMED_AT, updatedAt: CONFIRMED_AT,
          },
        }, 201);
      }
      if (url.pathname === '/api/v1/code/sessions/sess-b-new/messages' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw({
          ok: true,
          data: {
            message: {
              id: 'cmsg-b-new', codeSessionId: 'sess-b-new', senderType: 'owner',
              workflowSkill: body.workflowSkill ?? 'auto', workflowMode: 'nbot',
              content: String(body.content ?? ''), events: [],
              attachments: [], clientMsgId: String(body.clientMsgId ?? ''), createdAt: CONFIRMED_AT,
            },
            concurrentWarningCount: 0,
          },
        }, 201);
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
        expect(calls.some((call) =>
          call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_LOCAL}`)).toBe(true)
      );
      await waitFor(() => expect(screen.getAllByText('书房电脑上的历史任务').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      // A 失许可且自动改选 B；本轮 B 定向状态与会话/审批/工作流旁路列表均挂起。
      devices[0]!.canDispatch = false;
      holdSides = true;
      holdBStatus = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() => expect(bStatusDeferred).not.toBeNull());
      await waitFor(() => expect(heldSides.map((item) => item.path).sort()).toEqual([
        '/api/v1/code/approvals', '/api/v1/code/sessions', '/api/v1/code/workflows',
      ]));
      // 即便 B 的定向状态尚未返回，设备列表已证明 A 不再可派发：旧确认立刻失效，点击 0 次 /claim。
      await waitFor(() =>
        expect(within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')).toBeInTheDocument());
      const blockedConfirm = within(claimDialog).getByRole('button', { name: '确认接管' });
      expect(blockedConfirm).toBeDisabled();
      fireEvent.click(blockedConfirm);
      expect(claimPosts).toHaveLength(0);

      // 旁路会话/审批/工作流全部失败：仍然 0 次 /claim，旧确认不关闭。
      await act(async () => {
        for (const side of heldSides) side.deferred.reject(new Error(`${side.path} failed`));
      });
      await act(async () => { await Promise.resolve(); });
      expect(claimPosts).toHaveLength(0);
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      expect(screen.getByRole('dialog', { name: '接管旧工作区' })).toBeInTheDocument();

      // B 完整定向状态成功：B 工作区成为当前目标，但旧确认针对 A 仍禁用。
      await act(async () => {
        bStatusDeferred!.resolve(jsonResponse(remoteStatus(INSTALL_B)));
      });
      await waitFor(() => expect(screen.queryByText('客厅仓库')).not.toBeNull());
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
      // 旁路列表失败保留旧会话与当前历史，不把 A 历史清空。
      await waitFor(() => expect(screen.getAllByText('书房电脑上的历史任务').length).toBeGreaterThan(0));
      // 取消可用，取消后关闭旧确认。
      await user.click(within(claimDialog).getByRole('button', { name: '取消' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument());

      // 取消后 B 目标可正常新建并发送首条任务。
      await user.click(screen.getAllByRole('button', { name: '新建会话' })[0]!);
      const draftInput = await screen.findByLabelText('新会话任务输入框');
      await waitFor(() => expect(draftInput).toBeEnabled());
      await user.type(draftInput, '在 B 上执行新任务');
      await user.click(screen.getByRole('button', { name: '发送第一条任务' }));
      await waitFor(() => expect(sessionPosts).toHaveLength(1));
      expect(sessionPosts[0]).toMatchObject({ projectId: PROJECT_B.id });
      await waitFor(() => expect(messagePosts).toHaveLength(1));
      expect(messagePosts[0]).toMatchObject({ content: '在 B 上执行新任务' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R1 同目标 A 状态成功但旁路会话/审批/工作流失败：不误关接管确认，仍可确认一次 /claim', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let holdSides = false;
    let heldSidesStarted = false;
    const heldSides: Array<{ path: string; deferred: Deferred<Response> }> = [];
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' })];
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        return jsonResponse(installId ? remoteStatus(installId) : remoteStatus(null, {
          onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
        }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (holdSides && method === 'GET' &&
          (url.pathname === '/api/v1/code/sessions' ||
            url.pathname === '/api/v1/code/approvals' ||
            url.pathname === '/api/v1/code/workflows')) {
        heldSidesStarted = true;
        const deferred = createDeferred<Response>();
        heldSides.push({ path: url.pathname, deferred });
        return deferred.promise;
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') return legacyClaimable409();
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
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      holdSides = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() => expect(heldSidesStarted).toBe(true));
      await waitFor(() => expect(heldSides).toHaveLength(3));
      // 状态分支已成功确认同一目标 A；旁路失败不得撤销 A 许可或关闭旧确认。
      await act(async () => {
        for (const side of heldSides) side.deferred.reject(new Error(`${side.path} failed`));
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(screen.getByRole('dialog', { name: '接管旧工作区' })).toBeInTheDocument();
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled();
      expect(within(claimDialog).queryByText('目标电脑状态已变化，请重新确认后再接管')).toBeNull();
      await user.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R2 设备列表先失败（汇总仍挂起）立即撤销旧确认；汇总 online=true 但设备失败仍禁写，真实空列表 [] + 旧 CLI 在线才可写且历史/取消保留', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' })];
    const sessionA = makeRemoteSession({
      id: 'sess-r2-a', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: 'R2 历史会话', status: 'aborted',
    });
    const ownerMsg: CodeMessageDto = {
      id: 'msg-r2-owner', codeSessionId: sessionA.id, senderType: 'owner', workflowSkill: 'auto',
      content: 'R2 历史内容仍可读', events: [], clientMsgId: null, createdAt: CONFIRMED_AT,
    };
    let holdSummary = false;
    let failDevices = false;
    let summaryDeferred: Deferred<Response> | null = null;
    const summaryStatus = makeStatus({ online: true, projects: [PROJECT_A] });
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          if (holdSummary) {
            summaryDeferred = createDeferred<Response>();
            return summaryDeferred.promise;
          }
          return jsonResponse(summaryStatus);
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        if (failDevices) return Promise.reject(new Error('worker-devices down'));
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') return legacyClaimable409();
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') return jsonResponse({ items: [sessionA] });
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [ownerMsg] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: sessionA.status, activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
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
      await waitFor(() => expect(screen.getAllByText('R2 历史内容仍可读').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      // 本轮：设备列表先拒绝（汇总仍挂起）。即使旧确认看似有效也必须立即撤销，0 /claim。
      holdSummary = true;
      failDevices = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() => expect(summaryDeferred).not.toBeNull());
      await waitFor(() =>
        expect(within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')).toBeInTheDocument());
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);

      // 汇总释放：online=true 但设备列表失败（devices=null）仍禁写，旧确认保持禁用。
      holdSummary = false;
      await act(async () => { summaryDeferred!.resolve(jsonResponse(summaryStatus)); });
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled());
      // 保留旧展示与历史，不白屏；取消可用。
      expect(screen.getAllByText('R2 历史内容仍可读').length).toBeGreaterThan(0);
      expect(within(claimDialog).getByRole('button', { name: '取消' })).toBeEnabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
      await user.click(within(claimDialog).getByRole('button', { name: '取消' }));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument());
      // 设备未知时发送/输入仍应禁用。
      expect(screen.getByLabelText('消息输入框')).toBeDisabled();

      // 恢复：真实空列表 [] + 汇总 online=true（旧 CLI 可写）才解除禁写。
      failDevices = false;
      devices.length = 0;
      await triggerBackgroundWorkspaceRefresh(() =>
        calls.filter((call) => call.path === '/api/v1/code/status').length);
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeEnabled());
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R2 远程 summary 失败与 scoped GET 失败均撤销许可、保留展示且 0 /claim；恢复后新一次刷新可确认一次 /claim', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let summaryFail = false;
    let scopedFail = false;
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑' })];
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          if (summaryFail) {
            return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'summary down' } }, 500);
          }
          return jsonResponse(remoteStatus(null, {
            onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
          }));
        }
        if (scopedFail) {
          return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'scoped down' } }, 500);
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') return legacyClaimable409();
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
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      // 远程汇总接口失败：撤销许可，旧确认禁用，显示与取消保留。
      summaryFail = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')).toBeInTheDocument());
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
      expect(screen.getAllByText('书房仓库').length).toBeGreaterThan(0);
      expect(within(claimDialog).getByRole('button', { name: '取消' })).toBeEnabled();

      // 恢复汇总但 scoped GET 失败：同样撤销许可、0 /claim。
      summaryFail = false;
      scopedFail = true;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
      expect(screen.getAllByText('书房仓库').length).toBeGreaterThan(0);

      // 恢复 scoped 成功：新一次刷新重新确认 A，旧确认恢复可用并执行一次 /claim。
      scopedFail = false;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());
      await user.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R2 桌面本地模式 scoped GET 失败同步降级禁写并保留展示；恢复成功后旧确认可执行一次 /claim', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let localStatusFail = false;
    const fake = installFakeTauri();
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (installId === INSTALL_LOCAL) {
          if (localStatusFail) {
            return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'local status down' } }, 500);
          }
          return jsonResponse(makeStatus({
            online: true, nodeId: NODE_LOCAL, nodeKey: `device-${INSTALL_LOCAL.slice(0, 8)}`,
            hostname: '书房电脑', lastSeenAt: CONFIRMED_AT, projects: [LOCAL_PROJECT],
          }));
        }
        return jsonResponse(makeStatus({ online: false, projects: [LEGACY_CLI_PROJECT] }));
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') return legacyClaimable409();
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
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
      await waitFor(() => expect(trigger).toHaveTextContent('本机在线'), { timeout: 3000 });
      await waitFor(() => expect(screen.getAllByText('本机仓库').length).toBeGreaterThan(0));
      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      localStatusFail = true;
      await act(async () => {
        fake.emit('nbot:worker-status', {
          generation: 2, state: 'online', installId: INSTALL_LOCAL,
          connectionId: CONN_LOCAL_2, lastConfirmedAt: CONFIRMED_AT,
        });
      });
      await waitFor(() =>
        expect(within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')).toBeInTheDocument());
      expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
      fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      expect(claimPosts).toHaveLength(0);
      expect(screen.getAllByText('本机仓库').length).toBeGreaterThan(0);
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      expect(within(claimDialog).getByRole('button', { name: '取消' })).toBeEnabled();

      localStatusFail = false;
      await act(async () => {
        fake.emit('nbot:worker-status', {
          generation: 3, state: 'online', installId: INSTALL_LOCAL,
          connectionId: CONN_LOCAL, lastConfirmedAt: CONFIRMED_AT,
        });
      });
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());
      await user.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R3 旧 A 迟到成功/失败不会覆盖挂起或已提交的新 B（requestSeq/selectionEpoch）；旧 A 成功后新 B 仍可写', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const devices = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
      device({
        installId: INSTALL_B, workerNodeId: NODE_B, hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2, canDispatch: true,
      }),
    ];
    let holdA = false;
    let holdB = false;
    const aDeferreds: Array<Deferred<Response>> = [];
    let bDeferred: Deferred<Response> | null = null;
    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(remoteStatus(null, {
            onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B], preferredInstallId: INSTALL_LOCAL,
          }));
        }
        if (installId === INSTALL_LOCAL && holdA) {
          const d = createDeferred<Response>();
          aDeferreds.push(d);
          return d.promise;
        }
        if (installId === INSTALL_B && holdB) {
          bDeferred = createDeferred<Response>();
          return bDeferred.promise;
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
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('2 台电脑在线'));
      await waitFor(() => expect(screen.getAllByText('书房仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      // 两次旧 A 刷新均挂起：一次将迟到失败，一次将迟到成功。
      holdA = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() => expect(aDeferreds).toHaveLength(1));
      await triggerBackgroundWorkspaceRefresh(statusCalls);
      await waitFor(() => expect(aDeferreds).toHaveLength(2));

      // 切到 B：B 定向状态挂起期间，新目标尚未确认，写入保持禁用。
      holdB = true;
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '选择电脑 客厅电脑' }));
      await waitFor(() => expect(bDeferred).not.toBeNull());
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();

      // B 仍挂起时，旧 A 刷新失败与旧 A 刷新成功都不得写入状态或放行。
      await act(async () => { aDeferreds[0]!.reject(new Error('old A rejected late')); });
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();

      // B 完整状态先提交成功。
      await act(async () => { bDeferred!.resolve(jsonResponse(remoteStatus(INSTALL_B))); });
      await waitFor(() => expect(screen.getAllByText('客厅仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());

      // 旧 A 刷新随后迟到成功：不得覆盖已提交的 B，也不得改变 B 写入许可。
      await act(async () => { aDeferreds[1]!.resolve(jsonResponse(remoteStatus(INSTALL_LOCAL))); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(screen.getAllByText('客厅仓库').length).toBeGreaterThan(0);
      expect(screen.queryByText('书房仓库')).toBeNull();
      expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('R3 旧 CLI worker.status online 帧不直接恢复未知许可，只触发受守卫刷新；离线帧立即撤销', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    let failDevices = false;
    let holdSummary = false;
    let summaryDeferred: Deferred<Response> | null = null;
    const summary = remoteStatus(null, { online: true });
    baseMockFetch(calls, (url) => {
      if (url.pathname === '/api/v1/code/status') {
        if (holdSummary) {
          summaryDeferred = createDeferred<Response>();
          return summaryDeferred.promise;
        }
        return jsonResponse(summary);
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        if (failDevices) return Promise.reject(new Error('worker-devices unknown'));
        return jsonResponse({ items: [] });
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
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());
      await waitFor(() => expect(emitWsForTest).not.toBeNull());

      // 设备列表失败导致许可未知：即便 summary.online=true 也禁写。
      failDevices = true;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-r3-trigger' },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled());

      // 旧 CLI online 帧：挂起权威刷新期间许可仍未知/禁写，绝不因帧直接放行。
      holdSummary = true;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      const beforeOnline = statusCalls();
      await act(async () => {
        emitWsForTest?.({
          type: 'worker.status', timestamp: CONFIRMED_AT,
          payload: { online: true, agents: {}, lastSeenAt: CONFIRMED_AT },
        });
      });
      await waitFor(() => expect(statusCalls()).toBeGreaterThan(beforeOnline));
      await waitFor(() => expect(summaryDeferred).not.toBeNull());
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      // 释放汇总但设备仍失败：仍禁写。
      holdSummary = false;
      await act(async () => { summaryDeferred!.resolve(jsonResponse(summary)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();

      // 设备恢复为真实空列表后，online 帧触发的受守卫刷新才可重新确认许可。
      failDevices = false;
      await act(async () => {
        emitWsForTest?.({
          type: 'worker.status', timestamp: CONFIRMED_AT,
          payload: { online: true, agents: {}, lastSeenAt: CONFIRMED_AT },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeEnabled());

      // 离线帧立即撤销当前许可，保留展示但禁写。
      await act(async () => {
        emitWsForTest?.({
          type: 'worker.status', timestamp: CONFIRMED_AT,
          payload: { online: false, agents: {}, lastSeenAt: CONFIRMED_AT },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled());
      // 保留原展示（不清空工作区/不白屏），仅写入许可被撤销。
      expect(screen.getAllByText('旧命令行仓库').length).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('V5-WIN-02 r11 第 3 轮：Q2 自动排空跨 await 守卫与旁路失败恢复', () => {
  it.each(['done', 'error'] as const)('Q2 WS %s 触发的自动续发在对账等待中失去 A 许可：零 POST 保留队首；状态恢复但 sessions 仍失败时自动排空重新评估并只发送一次', async (terminalKind) => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    vi.stubGlobal('WebSocket', TestFakeWebSocket);
    const calls: RecordedCall[] = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    let sessionStatus: 'running' | 'idle' = 'running';
    let failSessions = false;
    let sessionFailResponses = 0;
    let holdQueueRead = false;
    let queueDeferred: Deferred<Response> | null = null;
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true })];
    const sessionA = makeRemoteSession({
      id: 'sess-q2', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: '排队会话', status: 'running',
    });
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        return jsonResponse(installId ? remoteStatus(installId) : remoteStatus(null, {
          onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
        }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        if (failSessions) {
          sessionFailResponses += 1;
          return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'sessions down' } }, 500);
        }
        return jsonResponse({ items: [{ ...sessionA, status: sessionStatus }] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/send-queue`) {
        if (method === 'POST') {
          return jsonResponse({ error: { code: 'QUEUE_REJECTED', message: 'queue unavailable', userMessage: '排队暂不可用' } }, 409);
        }
        if (holdQueueRead) {
          const d = createDeferred<Response>();
          queueDeferred = d;
          return d.promise;
        }
        // 首次挂载对账失败：不写入 syncedEpoch，迫使 WS 结束后的自动续发在发送前重新对账。
        return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'queue read unavailable' } }, 500);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages`) {
        if (method === 'GET') return jsonResponse({ items: [] });
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw({
          ok: true,
          data: {
            message: {
              id: 'cmsg-q2-1', codeSessionId: sessionA.id, senderType: 'owner',
              workflowSkill: body.workflowSkill ?? 'auto', workflowMode: 'nbot',
              content: String(body.content ?? ''), events: [], attachments: [],
              clientMsgId: String(body.clientMsgId ?? ''), createdAt: CONFIRMED_AT,
            },
            concurrentWarningCount: 0,
          },
        }, 201);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: sessionStatus, activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        // 本用例聚焦队列：上下文读取失败不携带 contextExclusion，本地队首保持 queued 供自动续发/手动重试。
        return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'context unavailable' } }, 500);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
      }
      return undefined;
    });
    try {
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs={false}>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('电脑在线'));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const input = await screen.findByLabelText('消息输入框');
      await waitFor(() => expect(input).toBeEnabled());

      // 运行中发送默认本地排队（Hub 入队 409 拒绝，不丢本地项）。
      await user.type(input, '排队的后续任务');
      await user.click(screen.getByRole('button', { name: '发送消息' }));
      expect(await screen.findByLabelText('排队中的任务')).toBeInTheDocument();
      const queuedText = screen.getByLabelText('排队中的任务');
      expect(queuedText).toHaveTextContent('排队的后续任务');

      // 会话转 idle；WS 结束触发自动续发，send-queue 对账保持挂起。
      sessionStatus = 'idle';
      holdQueueRead = true;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.stream', timestamp: CONFIRMED_AT,
          payload: {
            sessionId: sessionA.id, runId: 'run-q2', eventId: `evt-q2-${terminalKind}`,
            seq: 1, kind: terminalKind, content: '', payload: {},
          },
        });
      });
      await waitFor(() => expect(queueDeferred).not.toBeNull(), { timeout: 3000 });
      // 自动续发已进入对账等待后失去 A 许可：新一次刷新落地立即撤销许可并禁写。
      devices[0]!.canDispatch = false;
      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q2-revoke' },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeDisabled());
      // 释放对账后队首仍不得 POST。
      await act(async () => { queueDeferred!.resolve(jsonResponse({ items: [] })); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
      expect(messagePosts).toHaveLength(0);
      expect(screen.getByLabelText('排队中的任务')).toHaveTextContent('排队的后续任务');

      // 恢复 A 许可，但旁路 sessions 仍失败：状态分支提交后自动排空 effect 重新评估并发送一次。
      devices[0]!.canDispatch = true;
      holdQueueRead = false;
      failSessions = true;
      const beforeRecover = statusCalls();
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q2-trigger' },
        });
      });
      await waitFor(() => expect(statusCalls()).toBeGreaterThan(beforeRecover));
      await waitFor(() => expect(messagePosts).toHaveLength(1), { timeout: 4000 });
      expect(messagePosts[0]).toMatchObject({ content: '排队的后续任务' });
      expect(sessionFailResponses).toBeGreaterThan(0);
      expect(screen.getByLabelText('消息输入框')).toBeEnabled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('V5-WIN-02 r11 第 3 轮：Q3 邻近 await 写路径收口', () => {
  it('Q3 refreshDelivery：回执等待中失权零重发；同目标回执失败保留提示不落入发送；恢复后同目标重试只发送一次', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true })];
    const sessionA = makeRemoteSession({
      id: 'sess-q3-retry', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: '重试会话', status: 'aborted',
    });
    const scopeKey = 'a'.repeat(64);
    const ownerMsg: CodeMessageDto = {
      id: 'msg-q3-owner', codeSessionId: sessionA.id, senderType: 'owner', workflowSkill: 'auto',
      content: '需要重试的任务', events: [], clientMsgId: 'client-retry-1',
      contextDelivery: {
        clientMsgId: 'client-retry-1', state: 'pending', effectiveExcludedIds: [],
        includedIds: [], deliveredAt: null, reason: null,
      },
      createdAt: CONFIRMED_AT,
    };
    const deliveredReceipt = {
      clientMsgId: 'client-retry-1', state: 'delivered' as const, effectiveExcludedIds: [],
      includedIds: [], deliveredAt: CONFIRMED_AT, reason: null,
    };
    const abortMsg: CodeMessageDto = {
      id: 'msg-q3-abort', codeSessionId: sessionA.id, senderType: 'system', workflowSkill: null,
      content: '任务已被用户中止', events: [{
        kind: 'error', eventId: 'q3-abort-1', detail: '任务已被用户中止', timestamp: CONFIRMED_AT,
      }], clientMsgId: null, createdAt: CONFIRMED_AT,
    };
    let deliveryMode: 'hold' | 'error' | 'delivered' = 'hold';
    let deliveryDeferred: Deferred<Response> | null = null;
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        return jsonResponse(installId ? remoteStatus(installId) : remoteStatus(null, {
          onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
        }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: [sessionA] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages`) {
        if (method === 'GET') return jsonResponse({ items: [ownerMsg, abortMsg] });
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw({
          ok: true,
          data: {
            message: {
              id: 'cmsg-q3-retry-new', codeSessionId: sessionA.id, senderType: 'owner',
              workflowSkill: body.workflowSkill ?? 'auto', workflowMode: 'nbot',
              content: String(body.content ?? ''), events: [], attachments: [],
              clientMsgId: String(body.clientMsgId ?? ''), createdAt: CONFIRMED_AT,
            },
            concurrentWarningCount: 0,
          },
        }, 201);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: sessionA.status, activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey, source: 'none', workerState: 'online', workdirKind: 'project',
          snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context/deliveries/client-retry-1`) {
        if (deliveryMode === 'hold') {
          deliveryDeferred = createDeferred<Response>();
          return deliveryDeferred.promise;
        }
        if (deliveryMode === 'error') {
          return jsonResponse({ error: { code: 'INTERNAL_ERROR', message: 'delivery read failed' } }, 500);
        }
        return jsonResponse(deliveredReceipt);
      }
      return undefined;
    });
    try {
      vi.stubGlobal('WebSocket', TestFakeWebSocket);
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs={false}>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: '电脑与 7 大外部助手状态' });
      await waitFor(() => expect(trigger).toHaveTextContent('电脑在线'));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const retryButton = await screen.findByRole('button', { name: '重试本任务' });
      await waitFor(() => expect(retryButton).toBeEnabled());

      // 第一阶段：回执读取挂起期间失去 A 许可；释放 delivered 回执后仍不得发送。
      await user.click(retryButton);
      await waitFor(() => expect(deliveryDeferred).not.toBeNull());
      devices[0]!.canDispatch = false;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q3-revoke' },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeDisabled());
      await act(async () => { deliveryDeferred!.resolve(jsonResponse(deliveredReceipt)); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(messagePosts).toHaveLength(0);

      // 恢复 A 许可；第二阶段同目标回执读取失败：保留提示且不得落入发送。
      devices[0]!.canDispatch = true;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q3-recover' },
        });
      });
      await waitFor(() => expect(screen.getByRole('button', { name: '重试本任务' })).toBeEnabled());
      deliveryMode = 'error';
      deliveryDeferred = null;
      await user.click(screen.getByRole('button', { name: '重试本任务' }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
      expect(messagePosts).toHaveLength(0);
      expect(screen.getByText('送达记录暂未同步，请稍后重试；本次未重复发送。')).toBeInTheDocument();

      // 第三阶段：同目标回执成功 delivered，重试只发送一次原始内容。
      deliveryMode = 'delivered';
      await user.click(screen.getByRole('button', { name: '重试本任务' }));
      await waitFor(() => expect(messagePosts).toHaveLength(1));
      expect(messagePosts[0]).toMatchObject({ content: '需要重试的任务' });
      expect(calls.filter((call) => call.method === 'GET' && call.path.includes('/context/deliveries/')).length)
        .toBeGreaterThanOrEqual(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('Q3 createCodeSession：建会话等待中失去 A 许可，释放后零首条发送、登记会话并保留正文作草稿；恢复许可后同目标可继续发送一次', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const sessionPosts: Array<Record<string, unknown>> = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true })];
    let createGate: Deferred<Response> | null = null;
    let createdSession: CodeSessionDto | null = null;
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        return jsonResponse(installId ? remoteStatus(installId) : remoteStatus(null, {
          onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
        }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: createdSession ? [createdSession] : [] });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sessionPosts.push(body);
        createdSession = makeRemoteSession({
          id: 'sess-q3-created', projectId: String(body.projectId ?? PROJECT_A.id),
          projectName: PROJECT_A.name, projectAbsPath: PROJECT_A.absPath,
          title: String(body.title ?? 'Q3 草稿会话'), status: 'idle',
        });
        createGate = createDeferred<Response>();
        return createGate.promise;
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/messages') {
        if (method === 'GET') return jsonResponse({ items: [] });
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        return jsonRaw({
          ok: true,
          data: {
            message: {
              id: 'cmsg-q3-created-1', codeSessionId: 'sess-q3-created', senderType: 'owner',
              workflowSkill: body.workflowSkill ?? 'auto', workflowMode: 'nbot',
              content: String(body.content ?? ''), events: [], attachments: [],
              clientMsgId: String(body.clientMsgId ?? ''), createdAt: CONFIRMED_AT,
            },
            concurrentWarningCount: 0,
          },
        }, 201);
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/state') {
        return jsonResponse({
          session: { id: 'sess-q3-created', status: 'idle', activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/context') {
        return jsonResponse({
          sessionId: 'sess-q3-created', scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/recovery') {
        return jsonResponse({ sessionId: 'sess-q3-created', status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/worktree') {
        return jsonResponse({
          sessionId: 'sess-q3-created', status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === '/api/v1/code/sessions/sess-q3-created/events') {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
      }
      return undefined;
    });
    try {
      vi.stubGlobal('WebSocket', TestFakeWebSocket);
      render(
        <AuthProvider initialSession={ownerSession({ sid: null, dataEpoch: null })} disableAutoWs={false}>
          <AppContent initialPath="/code" />
          <WsEventProbe />
        </AuthProvider>
      );
      const user = userEvent.setup();
      const draftInput = await screen.findByLabelText('新会话任务输入框');
      await waitFor(() => expect(draftInput).toBeEnabled());
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const content = '在 A 上创建并继续的任务';
      await user.type(draftInput, content);
      await user.click(screen.getByRole('button', { name: '发送第一条任务' }));
      await waitFor(() => expect(createGate).not.toBeNull());
      expect(sessionPosts).toHaveLength(1);
      expect(sessionPosts[0]).toMatchObject({ projectId: PROJECT_A.id });
      expect(sessionPosts[0]).not.toHaveProperty('content');

      // 建会话请求在途时失去 A 许可；释放创建响应后不得发送首条消息，会话登记且正文保存为该会话草稿。
      devices[0]!.canDispatch = false;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q3-revoke' },
        });
      });
      await waitFor(() =>
        expect(screen.getAllByText(/正在确认执行许可|暂不可写|电脑已连接/).length).toBeGreaterThan(0));
      await act(async () => {
        createGate!.resolve(jsonRaw({ ok: true, data: createdSession }, 201));
      });
      await waitFor(() =>
        expect(screen.getAllByText(/会话已建立，首条消息未发送/).length).toBeGreaterThan(0));
      expect(messagePosts).toHaveLength(0);
      const createdInput = await screen.findByLabelText('消息输入框');
      expect(createdInput).toBeDisabled();
      expect(createdInput).toHaveValue(content);

      // 许可恢复且仍为同一目标：草稿仍在，继续发送只产生一次首条消息。
      devices[0]!.canDispatch = true;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q3-recover' },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeEnabled());
      await waitFor(() =>
        expect(screen.queryByText(/正在连接云端|正在同步会话|连接已断开/)).not.toBeInTheDocument());
      expect(screen.getByLabelText('消息输入框')).toHaveValue(content);
      await user.click(screen.getByRole('button', { name: '发送消息' }));
      await waitFor(() => expect(messagePosts).toHaveLength(1));
      expect(messagePosts[0]).toMatchObject({ content });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('Q3 switchCodeSessionAgent：切换等待中失去 A 许可，释放后不 PATCH 权限并明确提示「助手已切换，权限模式未保存」', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const switchPosts: Array<Record<string, unknown>> = [];
    const patchPosts: Array<Record<string, unknown>> = [];
    const devices = [device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true })];
    const sessionA = makeRemoteSession({
      id: 'sess-q3-settings', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: 'Q3 设置会话', status: 'idle', permissionMode: 'full',
    });
    const richAgents = {
      ...agentsReady(),
      codex: { ...agentsReady().codex, models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3-Codex' }], reasoningEfforts: ['Low', 'High'] },
      claude: { ...agentsReady().claude, models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }], reasoningEfforts: ['High'] },
    } as unknown as CodeWorkspaceStatusDto['agents'];
    const scopedStatus = remoteStatus(INSTALL_LOCAL, { agents: richAgents });
    let switchGate: Deferred<Response> | null = null;
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (installId) return jsonResponse(scopedStatus);
        return jsonResponse(remoteStatus(null, {
          onlineDeviceInstallIds: [INSTALL_LOCAL], preferredInstallId: INSTALL_LOCAL,
        }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: [sessionA] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/switch-agent` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        switchPosts.push(body);
        switchGate = createDeferred<Response>();
        return switchGate.promise;
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/settings` && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPosts.push(body);
        return jsonResponse({ ...sessionA, permissionMode: body.permissionMode ?? sessionA.permissionMode });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: 'idle', activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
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
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const settingsTrigger = await screen.findByRole('button', { name: '选择 Agent、模型、思考强度与权限' });
      await waitFor(() => expect(settingsTrigger).toBeEnabled());
      await user.click(settingsTrigger);
      const dialog = await screen.findByRole('dialog', { name: 'Agent、模型与权限设置' });
      await user.click(within(dialog).getByRole('button', { name: '选择 Claude Code' }));
      await user.click(within(dialog).getByRole('button', { name: /^需审批/ }));
      await user.click(within(dialog).getByRole('button', { name: '切换并应用' }));
      await waitFor(() => expect(switchGate).not.toBeNull());
      expect(switchPosts).toHaveLength(1);

      // 切换请求在途时失去 A 许可，再释放第一阶段切换成功响应。
      devices[0]!.canDispatch = false;
      await act(async () => {
        emitWsForTest?.({
          type: 'code.subagent.completed', timestamp: CONFIRMED_AT,
          payload: { parentSessionId: 'sess-q3-settings-revoke' },
        });
      });
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeDisabled());
      const switched: CodeSessionDto = { ...sessionA, agentId: 'claude' };
      await act(async () => {
        switchGate!.resolve(jsonResponse({
          session: switched,
          handoffId: 'handoff-q3',
          systemMessage: {
            id: 'sys-q3-switch', codeSessionId: sessionA.id, senderType: 'system',
            workflowSkill: 'auto', content: '已切换 Agent：Codex → Claude Code', events: [],
            clientMsgId: null, createdAt: CONFIRMED_AT,
          },
        }));
      });
      await waitFor(() =>
        expect(screen.getByText(/助手已切换，权限模式未保存/)).toBeInTheDocument());
      // 第一阶段切换已应用，但第二阶段权限 PATCH 绝不发出。
      expect(patchPosts).toHaveLength(0);
      expect(switchPosts).toHaveLength(1);
      expect(settingsTrigger).toHaveTextContent('Claude Code');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('Q3 目录选择器：打开期间失去本机许可，释放选择结果后零目录 POST、不开旧 409 接管框；恢复同目标后授权一次并携带本机 installId', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const projectPosts: Array<Record<string, unknown>> = [];
    const claimPosts: unknown[] = [];
    const projects: AuthorizedProjectDto[] = [LOCAL_PROJECT];
    let pickerMode: 'hold' | 'immediate' = 'hold';
    let pickerGate: Deferred<string | null> | null = null;
    const fake = installFakeTauri({
      pickProjectDirectory: () => {
        if (pickerMode === 'hold') {
          pickerGate = createDeferred<string | null>();
          return pickerGate.promise;
        }
        return 'D:/repos/q3-new-local';
      },
    });
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (installId === INSTALL_LOCAL) {
          return jsonResponse(makeStatus({
            online: true, nodeId: NODE_LOCAL, nodeKey: `device-${INSTALL_LOCAL.slice(0, 8)}`,
            hostname: '书房电脑', lastSeenAt: CONFIRMED_AT, projects: projects.map((item) => ({ ...item })),
          }));
        }
        return jsonResponse(makeStatus({ online: false, projects: [LEGACY_CLI_PROJECT] }));
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        projectPosts.push(body);
        const created: AuthorizedProjectDto = {
          id: 'proj-q3-new', workerNodeId: NODE_LOCAL,
          name: String(body.name ?? 'q3-new-local'), absPath: String(body.absPath ?? 'D:/repos/q3-new-local'),
          activeSessionCount: 0, createdAt: CONFIRMED_AT,
        };
        projects.push(created);
        return jsonResponse(created);
      }
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname });
        return jsonResponse(CLAIMED_PROJECT);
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
      await waitFor(() => expect(trigger).toHaveTextContent('本机在线'), { timeout: 3000 });
      await waitFor(() => expect(screen.getAllByText('本机仓库').length).toBeGreaterThan(0));
      await user.click(trigger);
      let panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '授权新目录' }));
      await waitFor(() => expect(pickerGate).not.toBeNull());

      // 选择器打开期间本机被停用/失去许可；释放选择结果后不得 POST 目录，也不得弹旧接管确认。
      await act(async () => {
        fake.emit('nbot:worker-status', {
          generation: 2, state: 'revoked', installId: INSTALL_LOCAL,
          connectionId: CONN_LOCAL_2, lastConfirmedAt: CONFIRMED_AT,
        });
      });
      await waitFor(() => expect(trigger).not.toHaveTextContent('本机在线'));
      await act(async () => { pickerGate!.resolve('D:/repos/q3-new-local'); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
      expect(projectPosts).toHaveLength(0);
      expect(claimPosts).toHaveLength(0);
      expect(screen.queryByRole('dialog', { name: '接管旧工作区' })).not.toBeInTheDocument();
      expect(screen.getAllByText(/本机待确认|本机离线|本机已停用|执行许可/).length).toBeGreaterThan(0);

      // 恢复本机在线与许可，同目标再次授权：选择器返回后只 POST 一次并携带完整本机 installId。
      pickerMode = 'immediate';
      await act(async () => {
        fake.emit('nbot:worker-status', {
          generation: 3, state: 'online', installId: INSTALL_LOCAL,
          connectionId: CONN_LOCAL, lastConfirmedAt: CONFIRMED_AT,
        });
      });
      await waitFor(() => expect(trigger).toHaveTextContent('本机在线'), { timeout: 3000 });
      if (!screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })) {
        await user.click(trigger);
        panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      }
      await user.click(within(panel).getByRole('button', { name: /授权新目录|选择并授权本地项目目录/ }));
      await waitFor(() => expect(projectPosts).toHaveLength(1));
      expect(projectPosts[0]).toMatchObject({
        name: 'q3-new-local',
        absPath: 'D:/repos/q3-new-local',
        installId: INSTALL_LOCAL,
      });
      expect(claimPosts).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('Q3 审批/提问归属门禁：切到 B 后保留卡片展示但零决定/零回答；切回 A 且许可确认后可各提交一次', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const decisions: Array<Record<string, unknown>> = [];
    const answers: Array<Record<string, unknown>> = [];
    const devices = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
      device({
        installId: INSTALL_B, workerNodeId: NODE_B, hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2, canDispatch: true,
      }),
    ];
    const sessionA = makeRemoteSession({
      id: 'sess-q3-attn', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: 'Q3 审批会话', status: 'running', permissionMode: 'approval',
    });
    let approval: CodeApprovalDto = {
      id: 'apv-q3', cardClass: 'active', codeSessionId: sessionA.id, sessionTitle: sessionA.title,
      projectName: PROJECT_A.name, agentId: 'codex', workerReqId: 'wreq-q3',
      actionType: 'terminal_exec', targetPath: 'src/q3.ts',
      diffText: '--- a/src/q3.ts\n+++ b/src/q3.ts\n+export const q3 = true;\n',
      commandText: 'node scripts/q3.mjs', status: 'pending', decidedAt: null, scope: 'inside',
      permissionMode: 'approval', createdAt: CONFIRMED_AT,
    };
    let question: CodeQuestionDto = {
      id: 'q-q3', cardClass: 'active', codeSessionId: sessionA.id, reqId: 'req-q3',
      title: 'Q3 确认提问', questions: [{
        id: 'confirm', title: '是否继续 Q3 任务？', required: true, multiple: false, allowCustom: false,
        options: [{ id: 'yes', label: '继续' }, { id: 'no', label: '停止' }],
      }], responseMode: 'blocking', status: 'pending', createdAt: CONFIRMED_AT,
      closedReason: null, answers: null,
    };
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          return jsonResponse(remoteStatus(null, {
            onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B], preferredInstallId: INSTALL_LOCAL,
          }));
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: [sessionA] });
      }
      if (url.pathname === '/api/v1/code/approvals' && method === 'GET') {
        return jsonResponse({ items: [approval] });
      }
      if (url.pathname === '/api/v1/code/approvals/apv-q3/decision' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        decisions.push(body);
        approval = { ...approval, status: 'approved', decisionKind: 'once', decidedAt: CONFIRMED_AT };
        return jsonResponse({
          approvalId: approval.id, status: 'approved', decisionKind: 'once', ruleId: null, decidedAt: CONFIRMED_AT,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/questions` && method === 'GET') {
        return jsonResponse({ items: [question] });
      }
      if (url.pathname === '/api/v1/code/questions/q-q3/answer' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        answers.push(body);
        question = { ...question, status: 'answered', cardClass: 'history', closedReason: 'answered' };
        return jsonResponse(question);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: 'running', activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: approval.status === 'pending' ? 1 : 0,
          pendingQuestions: question.status === 'pending' ? 1 : 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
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
      const approveButton = await screen.findByRole('button', { name: '批准执行' });
      await waitFor(() => expect(approveButton).toBeEnabled());
      const questionCard = await screen.findByRole('region', { name: '助手提问' });

      // 切到 B：A 的卡片保留只读展示，审批与提问提交均禁用且零写入。
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '选择电脑 客厅电脑' }));
      await waitFor(() =>
        expect(calls.some((call) =>
          call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_B}`)).toBe(true));
      await waitFor(() => expect(screen.getAllByText('客厅仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByRole('button', { name: '批准执行' })).toBeDisabled());
      fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
      expect(within(questionCard).getByRole('button', { name: '提交回答' })).toBeDisabled();
      fireEvent.click(within(questionCard).getByLabelText(/继续/));
      fireEvent.click(within(questionCard).getByRole('button', { name: '提交回答' }));
      expect(decisions).toHaveLength(0);
      expect(answers).toHaveLength(0);

      // 切回 A 并确认许可：审批与提问可正常各提交一次。
      await user.click(within(panel).getByRole('button', { name: '选择电脑 书房电脑' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '批准执行' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: '批准执行' }));
      await waitFor(() => expect(decisions).toHaveLength(1));
      expect(decisions[0]).toMatchObject({ decision: 'approve' });

      const questionCardAgain = await screen.findByRole('region', { name: '助手提问' });
      await user.click(within(questionCardAgain).getByLabelText(/继续/));
      await user.click(within(questionCardAgain).getByRole('button', { name: '提交回答' }));
      await waitFor(() => expect(answers).toHaveLength(1));
      expect(answers[0]).toMatchObject({ answers: expect.any(Array) });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

/* ============================== V5-WIN-02 r12（e1190 特批极窄收口） ============================== */

describe('V5-WIN-02 r12（e1190 特批极窄收口）：M3-SPEC-10 迟到已接受回执与 M3-ENG-09 设备先到失权', () => {
  /**
   * M3-SPEC-10：首条消息 POST 在途时切到电脑 B，随后成功/queued 回执迟到。
   * 修复后回执按原 clientMsgId 合并为已提交事实，A 会话草稿必须保持为空，切回 A 不能用新键重提。
   */
  async function runLateFirstMessageReceiptCase(mode: 'success' | 'queued') {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const sessionPosts: Array<Record<string, unknown>> = [];
    const messagePosts: Array<Record<string, unknown>> = [];
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', canDispatch: true }),
      device({
        installId: INSTALL_B, workerNodeId: NODE_B, hostname: '客厅电脑',
        connectionId: CONN_LOCAL_2, canDispatch: true,
      }),
    ];
    const content = mode === 'success'
      ? 'R12 切机后迟到的成功首条任务\n正文第二行仅用于核对已提交事实'
      : 'R12 切机后迟到的排队首条任务\n正文第二行仅用于核对已提交事实';
    const contentMarker = /正文第二行仅用于核对已提交事实/;
    const sessionId = 'sess-r12-first';
    let createdSession: CodeSessionDto | null = null;
    let acceptedMessage: CodeMessageDto | null = null;
    let sendGate: Deferred<Response> | null = null;
    let queuedItem: Record<string, unknown> | null = null;

    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        return jsonResponse(installId
          ? remoteStatus(installId)
          : remoteStatus(null, {
              online: true,
              onlineDeviceInstallIds: [INSTALL_LOCAL, INSTALL_B],
              preferredInstallId: INSTALL_LOCAL,
            }));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') {
        return jsonResponse({ items: createdSession ? [createdSession] : [] });
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        sessionPosts.push(body);
        createdSession = makeRemoteSession({
          id: sessionId,
          projectId: String(body.projectId ?? PROJECT_A.id),
          projectName: PROJECT_A.name,
          projectAbsPath: PROJECT_A.absPath,
          title: String(body.title ?? 'R12 首条任务'),
          status: 'idle',
        });
        return jsonRaw({ ok: true, data: createdSession }, 201);
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/messages`) {
        if (method === 'GET') {
          return jsonResponse({ items: acceptedMessage ? [acceptedMessage] : [] });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        messagePosts.push(body);
        sendGate = createDeferred<Response>();
        return sendGate.promise;
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/send-queue` && method === 'GET') {
        return jsonResponse({
          items: queuedItem ? [queuedItem] : [],
          ...(queuedItem ? { statuses: { [String(queuedItem.clientMsgId)]: { status: 'queued' } } } : {}),
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/state`) {
        return jsonResponse({
          session: { id: sessionId, status: 'idle', activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/context`) {
        return jsonResponse({
          sessionId, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [],
          prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/recovery`) {
        return jsonResponse({ sessionId, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/worktree`) {
        return jsonResponse({
          sessionId, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionId}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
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
      await waitFor(() => expect(screen.getAllByText('书房仓库').length).toBeGreaterThan(0));
      const draftInput = await screen.findByLabelText('新会话任务输入框');
      await waitFor(() => expect(draftInput).toBeEnabled());
      await user.type(draftInput, content);
      await user.click(screen.getByRole('button', { name: '发送第一条任务' }));
      await waitFor(() => expect(sendGate).not.toBeNull());
      expect(sessionPosts).toHaveLength(1);
      expect(sessionPosts[0]).toMatchObject({ projectId: PROJECT_A.id });
      expect(messagePosts).toHaveLength(1);
      const firstClientMsgId = String(messagePosts[0]!.clientMsgId ?? '');
      expect(firstClientMsgId).not.toBe('');
      // 已进入新会话页面，首条消息 POST 仍在途。
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeInTheDocument());

      // 首条消息 POST 在途时切到电脑 B。
      await user.click(trigger);
      const panel = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      await user.click(within(panel).getByRole('button', { name: '选择电脑 客厅电脑' }));
      await waitFor(() =>
        expect(calls.some((call) =>
          call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_B}`)).toBe(true));
      await waitFor(() => expect(screen.getAllByText('客厅仓库').length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByLabelText('消息输入框')).toBeDisabled());
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument());

      const localStatusCalls = () =>
        calls.filter((call) =>
          call.path === '/api/v1/code/status' && call.search === `?installId=${INSTALL_LOCAL}`).length;
      const localStatusBeforeRelease = localStatusCalls();
      const msg: CodeMessageDto = {
        id: mode === 'success' ? 'cmsg-r12-success' : 'cmsg-r12-queued',
        codeSessionId: sessionId,
        senderType: 'owner',
        workflowSkill: 'auto',
        workflowMode: 'nbot',
        content,
        events: [],
        attachments: [],
        clientMsgId: firstClientMsgId,
        createdAt: CONFIRMED_AT,
      };
      acceptedMessage = msg;
      if (mode === 'queued') {
        queuedItem = {
          id: 'queue-r12-1',
          sessionId,
          clientMsgId: firstClientMsgId,
          content,
          workflowSkill: 'auto',
          attachments: [],
          status: 'queued',
          position: 1,
          createdAt: CONFIRMED_AT,
        };
      }
      await act(async () => {
        sendGate!.resolve(mode === 'queued'
          ? jsonRaw({
              ok: true,
              data: {
                queued: true,
                clientMsgId: firstClientMsgId,
                queueStatus: 'queued',
                concurrentWarningCount: 0,
                message: msg,
              },
            }, 202)
          : jsonRaw({
              ok: true,
              data: { message: msg, concurrentWarningCount: 0 },
            }, 201));
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      // 迟到回执仍按原 clientMsgId 合并为已提交事实，且不抢切用户当前已选的电脑 B。
      expect(messagePosts).toHaveLength(1);
      expect(localStatusCalls()).toBe(localStatusBeforeRelease);
      await user.click(trigger);
      const panelAfter = await screen.findByRole('dialog', { name: '电脑与 7 大外部助手状态详情' });
      expect(within(panelAfter).getByRole('button', { name: '选择电脑 客厅电脑' }))
        .toHaveAttribute('aria-pressed', 'true');
      expect(within(panelAfter).getByRole('button', { name: '选择电脑 书房电脑' }))
        .toHaveAttribute('aria-pressed', 'false');

      // 切回电脑 A：该会话草稿必须为空，不能用新 clientMsgId 重新提交同一首条工作。
      await user.click(within(panelAfter).getByRole('button', { name: '选择电脑 书房电脑' }));
      await waitFor(() => expect(localStatusCalls()).toBeGreaterThan(localStatusBeforeRelease));
      await waitFor(() => expect(screen.getAllByText('书房仓库').length).toBeGreaterThan(0));
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: '电脑与 7 大外部助手状态详情' })).not.toBeInTheDocument());
      const composer = await screen.findByLabelText('消息输入框');
      await waitFor(() => expect(composer).toBeEnabled());
      expect(composer).toHaveValue('');
      expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      expect(messagePosts).toHaveLength(1);
      expect(String(messagePosts[0]!.clientMsgId)).toBe(firstClientMsgId);
      await waitFor(() => expect(screen.getAllByText(contentMarker).length).toBeGreaterThan(0));
    } finally {
      vi.restoreAllMocks();
    }
  }

  it('M3-SPEC-10：首条消息成功回执在切到 B 后迟到，A 草稿保持为空且不能用新 clientMsgId 重提', async () => {
    await runLateFirstMessageReceiptCase('success');
  });

  it('M3-SPEC-10：首条消息 queued 回执在切到 B 后迟到，A 草稿保持为空且不能用新 clientMsgId 重提', async () => {
    await runLateFirstMessageReceiptCase('queued');
  });

  it('M3-ENG-09 引擎：设备列表先于汇总返回且旧目标 A 失权/缺失/离线/非 active/格式异常时，无需等待 summary 立即撤销许可；A 仍可派发时不误撤', async () => {
    const lostVariants: Array<{ label: string; items: WorkerDeviceStatus[] }> = [
      { label: 'canDispatch=false', items: [device({ installId: INSTALL_LOCAL, online: true, canDispatch: false })] },
      { label: '离线', items: [device({ installId: INSTALL_LOCAL, online: false, canDispatch: true })] },
      { label: '缺失', items: [] },
      { label: '非 active', items: [device({ installId: INSTALL_LOCAL, phase: 'pending' })] },
    ];
    for (const variant of lostVariants) {
      const summaryGate = createDeferred<CodeWorkspaceStatusDto>();
      let permitLost = 0;
      const pending = resolveRemoteCodeStatus({
        api: {
          getCodeStatus: vi.fn((installId?: string) =>
            installId ? Promise.resolve(remoteStatus(installId, { online: false })) : summaryGate.promise),
          listWorkerDevices: vi.fn().mockResolvedValue({ items: variant.items }),
        } as never,
        manualInstallId: null,
        describeDevicesError: () => `设备列表读取失败（${variant.label}）`,
        previousTargetInstallId: INSTALL_LOCAL,
        onPermitUnavailable: () => { permitLost += 1; },
      });
      // 汇总仍挂起：设备列表一到齐且证明旧目标 A 失权时，必须立刻撤销旧许可。
      await waitFor(() => expect(permitLost).toBeGreaterThan(0));
      summaryGate.resolve(makeStatus({ online: false, projects: [] }));
      const result = await pending;
      expect(result.dispatchReady).toBe(false);
    }

    // 设备列表格式无效同样在设备列表返回时立即撤销，无需等待汇总。
    const malformedGate = createDeferred<CodeWorkspaceStatusDto>();
    let malformedLost = 0;
    const malformedPending = resolveRemoteCodeStatus({
      api: {
        getCodeStatus: vi.fn((installId?: string) =>
          installId ? Promise.resolve(remoteStatus(installId, { online: false })) : malformedGate.promise),
        listWorkerDevices: vi.fn().mockResolvedValue({ items: 'not-an-array' } as never),
      } as never,
      manualInstallId: null,
      describeDevicesError: () => '设备列表格式异常',
      previousTargetInstallId: INSTALL_LOCAL,
      onPermitUnavailable: () => { malformedLost += 1; },
    });
    await waitFor(() => expect(malformedLost).toBeGreaterThan(0));
    malformedGate.resolve(makeStatus({ online: false, projects: [] }));
    expect((await malformedPending).dispatchReady).toBe(false);

    // 正对照：设备列表先返回且旧目标 A 仍可派发时不误撤；汇总到齐后完整确认可写。
    const readyGate = createDeferred<CodeWorkspaceStatusDto>();
    let readyLost = 0;
    const readyPending = resolveRemoteCodeStatus({
      api: {
        getCodeStatus: vi.fn((installId?: string) =>
          installId ? Promise.resolve(remoteStatus(installId)) : readyGate.promise),
        listWorkerDevices: vi.fn().mockResolvedValue({
          items: [device({ installId: INSTALL_LOCAL, online: true, canDispatch: true })],
        }),
      } as never,
      manualInstallId: null,
      describeDevicesError: () => '不应出现',
      previousTargetInstallId: INSTALL_LOCAL,
      onPermitUnavailable: () => { readyLost += 1; },
    });
    await act(async () => { await Promise.resolve(); });
    expect(readyLost).toBe(0);
    readyGate.resolve(makeStatus({
      online: true,
      projects: [PROJECT_A],
      onlineDeviceInstallIds: [INSTALL_LOCAL],
      preferredInstallId: INSTALL_LOCAL,
    }));
    const readyResult = await readyPending;
    expect(readyResult.dispatchReady).toBe(true);
    expect(readyLost).toBe(0);
  });

  it('M3-ENG-09 App：设备列表先于汇总返回并证明 A 失权（canDispatch=false/离线/缺失）时旧确认立即禁用、0 /claim，A 历史可读；恢复后完整刷新可确认一次', async () => {
    setApiBaseUrl(BASE_A);
    window.history.replaceState({}, '', '/code');
    const calls: RecordedCall[] = [];
    const claimPosts: Array<{ path: string; body: unknown }> = [];
    let holdSummary = false;
    let summaryDeferred: Deferred<Response> | null = null;
    const devices: WorkerDeviceStatus[] = [
      device({ installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', online: true, canDispatch: true }),
    ];
    const sessionA = makeRemoteSession({
      id: 'sess-r12-claim', projectId: PROJECT_A.id, projectName: PROJECT_A.name,
      projectAbsPath: PROJECT_A.absPath, title: 'R12 接管历史', status: 'aborted',
    });
    const ownerMsg: CodeMessageDto = {
      id: 'msg-r12-owner', codeSessionId: sessionA.id, senderType: 'owner', workflowSkill: 'auto',
      content: 'R12 历史内容仍可读', events: [], clientMsgId: null, createdAt: CONFIRMED_AT,
    };
    baseMockFetch(calls, (url, init, method) => {
      if (url.pathname === '/api/v1/code/status') {
        const installId = url.searchParams.get('installId');
        if (!installId) {
          if (holdSummary) {
            summaryDeferred = createDeferred<Response>();
            return summaryDeferred.promise;
          }
          return jsonResponse(remoteStatus(null, {
            online: true,
            onlineDeviceInstallIds: [INSTALL_LOCAL],
            preferredInstallId: INSTALL_LOCAL,
          }));
        }
        return jsonResponse(remoteStatus(installId));
      }
      if (url.pathname === '/api/v1/code/worker-devices') {
        return jsonResponse({ items: devices.map((item) => ({ ...item })) });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') return legacyClaimable409();
      if (url.pathname.endsWith('/claim') && method === 'POST') {
        claimPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse(CLAIMED_PROJECT);
      }
      if (url.pathname === '/api/v1/code/sessions' && method === 'GET') return jsonResponse({ items: [sessionA] });
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/messages` && method === 'GET') {
        return jsonResponse({ items: [ownerMsg] });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/state`) {
        return jsonResponse({
          session: { id: sessionA.id, status: sessionA.status, activeRunId: null, archivedAt: null, workerNodeId: NODE_LOCAL },
          activeRun: null, lastEventSeq: 0, pendingApprovals: 0, pendingQuestions: 0,
          worker: { online: true, state: 'online', graceMs: 60000, graceRemainingMs: 60000 },
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/context`) {
        return jsonResponse({
          sessionId: sessionA.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online',
          workdirKind: 'project', snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] },
          failure: null, latestDelivery: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/recovery`) {
        return jsonResponse({ sessionId: sessionA.id, status: 'none', error: null, accountHash: null, checkedAt: null });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/worktree`) {
        return jsonResponse({
          sessionId: sessionA.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [],
          mergeCommit: null, error: null, checkedAt: null,
        });
      }
      if (url.pathname === `/api/v1/code/sessions/${sessionA.id}/events`) {
        return jsonResponse({ items: [], lastSeq: 0, hasMore: false });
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
      await waitFor(() => expect(screen.getAllByText('R12 历史内容仍可读').length).toBeGreaterThan(0));
      await waitFor(() => expect(emitWsForTest).not.toBeNull());
      const claimDialog = await openLegacyClaimFromAddWorkspace(user);
      await waitFor(() =>
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());

      const statusCalls = () => calls.filter((call) => call.path === '/api/v1/code/status').length;
      const assertImmediateRevokeWhileSummaryPending = async () => {
        holdSummary = true;
        summaryDeferred = null;
        await triggerBackgroundWorkspaceRefresh(statusCalls);
        await waitFor(() => expect(summaryDeferred).not.toBeNull());
        // 设备列表已先行返回并证明旧目标 A 失权：汇总仍挂起时旧确认就立即失效，0 次 /claim。
        await waitFor(() =>
          expect(within(claimDialog).getByText('目标电脑状态已变化，请重新确认后再接管')).toBeInTheDocument());
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
        fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
        expect(claimPosts).toHaveLength(0);
        expect(screen.getAllByText('R12 历史内容仍可读').length).toBeGreaterThan(0);
        expect(within(claimDialog).getByRole('button', { name: '取消' })).toBeEnabled();
        // 释放汇总后完整状态返回，旧确认仍不可提交。
        await act(async () => {
          summaryDeferred!.resolve(jsonResponse(remoteStatus(null, {
            online: true,
            onlineDeviceInstallIds: [INSTALL_LOCAL],
            preferredInstallId: INSTALL_LOCAL,
          })));
        });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
        expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeDisabled();
        fireEvent.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
        expect(claimPosts).toHaveLength(0);
        holdSummary = false;
      };
      const restoreAndWaitEnabled = async () => {
        holdSummary = false;
        await triggerBackgroundWorkspaceRefresh(statusCalls);
        await waitFor(() =>
          expect(within(claimDialog).getByRole('button', { name: '确认接管' })).toBeEnabled());
      };

      // 变体 1：A 在线但 canDispatch=false。
      devices[0]!.online = true;
      devices[0]!.canDispatch = false;
      await assertImmediateRevokeWhileSummaryPending();
      devices[0]!.canDispatch = true;
      await restoreAndWaitEnabled();

      // 变体 2：A 离线。
      devices[0]!.online = false;
      devices[0]!.canDispatch = true;
      await assertImmediateRevokeWhileSummaryPending();
      devices[0]!.online = true;
      await restoreAndWaitEnabled();

      // 变体 3：设备列表缺失 A（真实空数组）。
      devices.length = 0;
      await assertImmediateRevokeWhileSummaryPending();
      devices.push(device({
        installId: INSTALL_LOCAL, workerNodeId: NODE_LOCAL, hostname: '书房电脑', online: true, canDispatch: true,
      }));
      await restoreAndWaitEnabled();

      await user.click(within(claimDialog).getByRole('button', { name: '确认接管' }));
      await waitFor(() => expect(claimPosts).toHaveLength(1));
      expect(claimPosts[0]).toEqual({
        path: `/api/v1/code/projects/${LEGACY_PROJECT_ID}/claim`,
        body: { installId: INSTALL_LOCAL },
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
