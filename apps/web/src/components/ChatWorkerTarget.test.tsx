/**
 * S11：主人选目标、定向停用和明确重配的前端定向验证（apps/web）
 * 覆盖：
 * 1. 设备缩写默认末四位、同名/同尾冲突自动展开；全部请求携带完整 installId 与非负整数 expectedRevision；
 * 2. 普通聊天选定 A 发送携带 A（targetNodeId + installId）、切换 B、取消、目标失效/离线 409 只提示且保留目标；
 * 3. 旧身份同帧清场，迟到旧响应不得写入新身份；家人无控制入口；纯 Web/手机零本机代理副作用；
 * 4. 实际 App 目录授权入口、desktopBridge 原生选择、AuthContext API 自动附带已确认本机安装号；
 * 5. 明确重配等待与普通重试不重提旧输入由 WorkerStatusPopover.test.tsx 定向覆盖。
 */
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  CHAT_READ_ERROR_CODES,
  ErrorCode,
  WORKER_DEVICE_ERROR_CODES,
  type ChatMessageDto,
  type CodeWorkspaceStatusDto,
  type ConversationDto,
  type UserSummary,
  type WorkerDeviceStatus,
} from '@nbot/shared';
import { AppContent } from '../App';
import { AuthProvider, useAuth, type AuthContextValue } from '../context/AuthContext';
import {
  abbreviateWorkerInstallId,
  buildWorkerInstallIdLabels,
  describeChatTargetSendError,
  describeWorkerDeviceListError,
  isLocalFileReadCommand,
  useChatWorkerTarget,
  type UseChatWorkerTargetInput,
} from '../hooks/useChatWorkerTarget';
import {
  ApiClientError,
  NBotApiClient,
  setApiBaseUrl,
} from '../lib/api';
import {
  pickAndAuthorizeProject,
  resolveLocalDirectoryTarget,
} from '../lib/desktopBridge';
import { WORKER_STATUS_EVENT } from '../lib/desktopWorker';

const BASE_A = 'https://hub-a.example.test';
const DATE = '2026-12-22T03:04:05.000Z';
const SID_A = '11111111-1111-4111-8111-111111111111';
const EP_A = '22222222-2222-4222-8222-222222222222';
const NODE_A = 'aaaa1111-1111-4111-8111-111111111111';
const NODE_B = 'bbbb2222-2222-4222-8222-222222222222';
const CLI_NODE = 'cccc3333-3333-4333-8333-333333333333';
const INSTALL_A = 'aaaaaaaa-aaaa-4aaa-8aaa-11111111ab12';
const INSTALL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-22222222ab12';
const CONN_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CONN_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CHAT_ID = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const OTHER_CHAT_ID = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const BOT_ID = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';

const OWNER_USER: UserSummary = {
  id: '33333333-3333-4333-8333-333333333333',
  username: 'owner-fixture',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const FAMILY_USER: UserSummary = {
  id: '44444444-4444-4444-8444-444444444444',
  username: 'family-fixture',
  displayName: '家人',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const DM: ConversationDto = {
  id: CHAT_ID,
  kind: 'dm',
  title: '工作助手',
  createdBy: OWNER_USER.id,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [
    {
      memberType: 'user',
      id: OWNER_USER.id,
      name: OWNER_USER.displayName,
      role: OWNER_USER.role,
      avatarColor: OWNER_USER.avatarColor,
    },
    {
      memberType: 'bot',
      id: BOT_ID,
      name: '工作助手',
      avatarColor: 'teal',
      visibility: 'family_shared',
    },
  ],
  createdAt: DATE,
  updatedAt: DATE,
};

const AGENTS = {
  codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
  claude: { id: 'claude', name: 'Claude Code', ready: true, transport: 'acp' },
  cursor: { id: 'cursor', name: 'Cursor', ready: false, reason: '未安装', transport: 'acp' },
  workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: false, reason: '未安装', transport: 'acp' },
  agy: { id: 'agy', name: 'agy', ready: true, transport: 'acp' },
  dsh: { id: 'dsh', name: 'dsh', ready: true, transport: 'acp' },
  opencode: { id: 'opencode', name: 'OpenCode', ready: true, transport: 'acp' },
} as CodeWorkspaceStatusDto['agents'];

function makeStatus(
  overrides: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  return {
    online: true,
    nodeId: null,
    nodeKey: 'primary-pc',
    hostname: 'OWNER-PC',
    platform: 'win32',
    lastSeenAt: DATE,
    pendingApprovalsCount: 0,
    agents: AGENTS,
    projects: [],
    ...overrides,
  };
}

function desktopDevice(
  installId: string,
  nodeId: string,
  hostname: string,
  overrides: Partial<WorkerDeviceStatus> = {}
): WorkerDeviceStatus {
  return {
    installId,
    workerNodeId: nodeId,
    hostname,
    phase: 'active',
    revision: 1,
    online: true,
    connectionId: CONN_A,
    lastSeenAt: DATE,
    canDispatch: true,
    permitSequence: 1,
    ...overrides,
  };
}

function deviceA(overrides: Partial<WorkerDeviceStatus> = {}) {
  return desktopDevice(INSTALL_A, NODE_A, '家庭电脑', overrides);
}

function deviceB(overrides: Partial<WorkerDeviceStatus> = {}) {
  return desktopDevice(INSTALL_B, NODE_B, '家庭电脑', {
    connectionId: CONN_B,
    ...overrides,
  });
}

function jsonEnvelope(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(status >= 400 ? { ok: false, error: data } : { ok: true, data }),
    { status, headers: { 'Content-Type': 'application/json' } }
  );
}

function jsonError(
  status: number,
  error: { code: string; message: string; userMessage: string }
): Response {
  return jsonEnvelope(error, status);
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

function encodeTokenSegment(value: unknown): string {
  return btoa(JSON.stringify(value))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function makeAccessToken(
  sid: string | null,
  ep: string | null,
  user: UserSummary
): string {
  return `${encodeTokenSegment({ alg: 'HS256', typ: 'JWT' })}.${encodeTokenSegment({
    sub: user.id,
    role: user.role,
    sid,
    ep,
  })}.fixture-signature`;
}

function webSession(user: UserSummary) {
  return {
    apiBase: '',
    accessToken: `fixture-${user.role}-access-token`,
    refreshToken: 'fixture-refresh-token',
    user,
    loginInstanceId: `login-${user.role}-s11-web`,
    credentialRevision: 1,
    sid: null,
    dataEpoch: null,
  };
}

function desktopSession(user: UserSummary = OWNER_USER) {
  return {
    apiBase: BASE_A,
    accessToken: makeAccessToken(SID_A, EP_A, user),
    refreshToken: 'fixture-refresh-token',
    user,
    loginInstanceId: 'login-owner-s11-desktop',
    credentialRevision: 1,
    sid: SID_A,
    dataEpoch: EP_A,
  };
}

let messageSeq = 0;

function chatUserMessage(content: string, clientMsgId: string): ChatMessageDto {
  messageSeq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(messageSeq).padStart(12, '0')}`,
    conversationId: CHAT_ID,
    senderType: 'user',
    senderUserId: OWNER_USER.id,
    senderBotId: null,
    senderName: OWNER_USER.displayName,
    content,
    mentions: [],
    clientMsgId,
    meta: {},
    createdAt: DATE,
  };
}

interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  search: string;
  body: unknown;
  authorization: string | null;
}

type OutgoingSendBody = Record<string, unknown>;

function installHubFetch(options: {
  workerDevices?: () => WorkerDeviceStatus[];
  send?: (
    body: OutgoingSendBody
  ) => Response | undefined | Promise<Response | undefined>;
  projectPost?: (
    body: Record<string, unknown>
  ) => Response | Promise<Response>;
  status?: () => CodeWorkspaceStatusDto;
} = {}) {
  const calls: RecordedRequest[] = [];
  let seq = 0;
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
        url: url.toString(),
        path: url.pathname,
        search: url.search,
        body,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      if (url.pathname === '/api/v1/auth/me') {
        return jsonEnvelope({
          user: OWNER_USER,
          sid: SID_A,
          dataEpoch: EP_A,
          permissionGeneration: '1001',
        });
      }
      if (url.pathname === '/api/v1/auth/logout') {
        return jsonEnvelope({ loggedOut: true });
      }
      if (url.pathname === '/api/v1/conversations') {
        return jsonEnvelope({ items: [DM] });
      }
      if (url.pathname === `/api/v1/conversations/${CHAT_ID}/messages`) {
        if (method === 'POST') {
          const payload = (body ?? {}) as OutgoingSendBody;
          if (options.send) {
            const custom = await options.send(payload);
            if (custom) return custom;
          }
          const content = String(payload.content ?? '');
          const clientMsgId = String(payload.clientMsgId ?? '');
          return jsonEnvelope(
            { userMessage: chatUserMessage(content, clientMsgId) },
            201
          );
        }
        return jsonEnvelope({ items: [] });
      }
      if (url.pathname === '/api/v1/code/status') {
        return jsonEnvelope(options.status ? options.status() : makeStatus());
      }
      if (url.pathname === '/api/v1/code/worker-devices' && method === 'GET') {
        return jsonEnvelope({
          items: options.workerDevices ? options.workerDevices() : [],
        });
      }
      if (url.pathname === '/api/v1/code/projects' && method === 'POST') {
        if (options.projectPost) return options.projectPost(body as Record<string, unknown>);
        const payload = (body ?? {}) as Record<string, unknown>;
        seq += 1;
        return jsonEnvelope(
          {
            id: `proj-s11-${seq}`,
            workerNodeId: NODE_A,
            name: String(payload.name ?? ''),
            absPath: String(payload.absPath ?? ''),
            activeSessionCount: 0,
            createdAt: DATE,
          },
          201
        );
      }
      if (url.pathname === '/api/v1/code/workflows') {
        return jsonEnvelope({
          sourcePath: 'coding_flow',
          bundleVersion: 'cf-test',
          skills: BUILTIN_WORKFLOW_SKILLS,
          refreshedAt: DATE,
        });
      }
      return jsonEnvelope({ items: [] });
    });
  return { fetchSpy, calls };
}

type CmdHandler = (
  args: Record<string, unknown> | undefined
) => unknown | Promise<unknown>;

interface FakeTauri {
  calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }>;
  callsFor(cmd: string): Array<{ cmd: string; args: Record<string, unknown> | undefined }>;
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
      const index = listeners.findIndex(
        (item) => item.event === event && item.eventId === eventId
      );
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
    emit: (event, payload) => {
      for (const listener of [...listeners]) {
        if (listener.event !== event) continue;
        callbacks.get(listener.handlerId)?.({
          event,
          id: listener.eventId,
          payload,
        });
      }
    },
  };
}

function sessionEnvelope(
  status: {
    generation: number;
    state: string;
    installId?: string;
    connectionId?: string;
    reasonCode?: string;
    lastConfirmedAt?: string;
  },
  bridge: { handle: string; sequence: number }
) {
  return {
    generation: status.generation,
    state: status.state,
    ...(status.installId !== undefined ? { installId: status.installId } : {}),
    ...(status.connectionId !== undefined
      ? { connectionId: status.connectionId }
      : {}),
    ...(status.reasonCode !== undefined ? { reasonCode: status.reasonCode } : {}),
    ...(status.lastConfirmedAt !== undefined
      ? { lastConfirmedAt: status.lastConfirmedAt }
      : {}),
    bridgeHandle: bridge.handle,
    bridgeSequence: bridge.sequence,
  };
}

let latestAuth: AuthContextValue | null = null;

function AuthProbe({ callGetMe = true }: { callGetMe?: boolean }) {
  const auth = useAuth();
  latestAuth = auth;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!callGetMe || startedRef.current || !auth.accessToken) return;
    startedRef.current = true;
    void auth.api.getMe().catch(() => undefined);
  }, [callGetMe, auth.accessToken, auth.api]);
  return (
    <div
      data-testid="desktop-probe"
      data-online={String(auth.desktopWorker.localOnline)}
      data-supported={String(auth.desktopWorker.supported)}
      data-install-id={auth.desktopWorker.status?.installId ?? ''}
    />
  );
}

afterEach(() => {
  cleanup();
  latestAuth = null;
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  window.history.replaceState({}, '', '/');
  window.localStorage.clear();
  setApiBaseUrl('');
  vi.restoreAllMocks();
});

/* ============================== 1. 缩写、错误映射与命令识别 ============================== */

describe('S11 设备编号缩写与聊天目标协议口径', () => {
  it('编号默认缩为末四位；两台设备尾部冲突时整组自动展开至互不相同', () => {
    const single = buildWorkerInstallIdLabels([INSTALL_A]);
    expect(single.get(INSTALL_A)).toMatchObject({
      shortId: 'AB12',
      length: 4,
      label: '末 4 位 AB12',
      phrase: '安装编号末四位 AB12',
    });
    const collided = buildWorkerInstallIdLabels([INSTALL_A, INSTALL_B]);
    expect(collided.get(INSTALL_A)).toMatchObject({
      shortId: '1AB12',
      length: 5,
      label: '末 5 位 1AB12',
      phrase: '安装编号末 5 位 1AB12',
    });
    expect(collided.get(INSTALL_B)).toMatchObject({
      shortId: '2AB12',
      length: 5,
      label: '末 5 位 2AB12',
      phrase: '安装编号末 5 位 2AB12',
    });
    expect(abbreviateWorkerInstallId(INSTALL_A, 6).phrase).toBe(
      '安装编号末 6 位 11AB12'
    );
  });

  it('目标错误码映射为通俗中文；未知/无关错误不接管原提示', () => {
    const error = (code: string, userMessage = '', status = 409) =>
      new ApiClientError(status, { code, message: 'internal detail', userMessage });
    expect(
      describeChatTargetSendError(error(CHAT_READ_ERROR_CODES.TARGET_REQUIRED))
    ).toBe('检测到多台已登记的电脑，请先选择要从哪台电脑读取本机文件。');
    expect(
      describeChatTargetSendError(
        error(CHAT_READ_ERROR_CODES.TARGET_NOT_CONFIGURED)
      )
    ).toBe('还没有配置可读取本机文件的电脑，请先让一台电脑上线并授权目录。');
    expect(
      describeChatTargetSendError(error(CHAT_READ_ERROR_CODES.TARGET_INVALID))
    ).toBe(
      '所选电脑已失效或不属于当前可访问的电脑，请重新选择电脑后再读取本机文件。'
    );
    expect(
      describeChatTargetSendError(error(CHAT_READ_ERROR_CODES.TARGET_OFFLINE))
    ).toBe(
      '所选电脑当前离线，请先在那台电脑上线后再读取本机文件；不会改用其他电脑。'
    );
    expect(
      describeChatTargetSendError(error(CHAT_READ_ERROR_CODES.TARGET_CHANGED))
    ).toBe('目标电脑的连接或目录授权已变化，本次读取已取消；请核对后重新发送。');
    expect(
      describeChatTargetSendError(
        error(WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED)
      )
    ).toBe('所选电脑的配对已停用，请重新配对后再读取本机文件；不会改用其他电脑。');
    expect(
      describeChatTargetSendError(error(ErrorCode.NOT_FOUND, '', 404))
    ).toBe('所选电脑的配对记录不存在，请重新选择电脑后再读取本机文件。');
    expect(
      describeChatTargetSendError(
        error(CHAT_READ_ERROR_CODES.TARGET_OFFLINE, '所选的「家庭电脑」当前离线')
      )
    ).toBe('所选的「家庭电脑」当前离线');
    expect(
      describeChatTargetSendError(error(ErrorCode.INTERNAL_ERROR, '内部错误', 500))
    ).toBeNull();
    expect(describeChatTargetSendError(new Error('network'))).toBeNull();

    const listError401 = new ApiClientError(401, {
      code: ErrorCode.UNAUTHORIZED,
      message: 'unauthorized',
      userMessage: '',
    });
    expect(describeWorkerDeviceListError(listError401)).toBe(
      '登录状态已变化，请重新登录主人账号后再查看已配对电脑'
    );
    const listError403 = new ApiClientError(403, {
      code: ErrorCode.FORBIDDEN,
      message: 'forbidden',
      userMessage: '',
    });
    expect(describeWorkerDeviceListError(listError403)).toBe(
      '需要主人登录后才能查看已配对电脑'
    );
    expect(describeWorkerDeviceListError(new Error('boom'))).toBe(
      '暂时无法读取已配对电脑列表，请稍后重试'
    );
  });

  it('仅普通聊天的 /read 或 /读取 命令解析目标；PDF 草稿不按本机读文件处理', () => {
    expect(isLocalFileReadCommand('/read D:/work/notes.txt')).toBe(true);
    expect(isLocalFileReadCommand('  /读取 /home/owner/a.txt  ')).toBe(true);
    expect(isLocalFileReadCommand('请 /read D:/work/notes.txt')).toBe(false);
    expect(isLocalFileReadCommand('/read')).toBe(false);
    expect(isLocalFileReadCommand('/read D:/work/notes.txt', 'draft-pdf-1')).toBe(
      false
    );
  });
});

/* ============================== 2. 聊天目标 Hook ============================== */

describe('S11 聊天目标选择 Hook：选择、切换、取消、失效与身份隔离', () => {
  it('选定 A 后发送目标贯穿当前会话；切 B 更新、取消清除，多会话互不串扰', async () => {
    const listWorkerDevices = vi.fn<() => Promise<{ items: WorkerDeviceStatus[] }>>(
      async () => ({ items: [deviceA(), deviceB()] })
    );
    const api = { listWorkerDevices } as unknown as UseChatWorkerTargetInput['api'];
    const { result, rerender } = renderHook(
      (props: UseChatWorkerTargetInput) => useChatWorkerTarget(props),
      {
        initialProps: {
          identityKey: 'owner-identity-a',
          role: 'owner',
          conversationId: CHAT_ID,
          api,
          localInstallId: INSTALL_B,
          fallbackNode: null,
        },
      }
    );
    // 懒加载：不打开选择器或遇到失效错误前不请求设备列表。
    expect(listWorkerDevices).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.options).toHaveLength(2);
    const [optionA, optionB] = result.current.options;
    expect(optionA).toMatchObject({
      kind: 'desktop',
      nodeId: NODE_A,
      installId: INSTALL_A,
      hostname: '家庭电脑',
      shortId: '1AB12',
      shortLabel: '末 5 位 1AB12',
      isLocal: false,
      online: true,
    });
    expect(optionB).toMatchObject({
      kind: 'desktop',
      nodeId: NODE_B,
      installId: INSTALL_B,
      shortId: '2AB12',
      shortLabel: '末 5 位 2AB12',
      isLocal: true,
      online: true,
    });

    act(() => {
      result.current.selectTarget(optionA!);
    });
    expect(result.current.selected).toMatchObject({
      nodeId: NODE_A,
      installId: INSTALL_A,
      hostname: '家庭电脑',
    });
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });
    expect(result.current.getSendTarget(OTHER_CHAT_ID)).toEqual({});

    // 切换会话互不影响：在另一会话选 B，原会话仍是 A。
    rerender({
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: OTHER_CHAT_ID,
      api,
      localInstallId: INSTALL_B,
      fallbackNode: null,
    });
    expect(result.current.selected).toBeNull();
    expect(result.current.getSendTarget(OTHER_CHAT_ID)).toEqual({});
    act(() => {
      result.current.selectTarget(result.current.options[1]!);
    });
    expect(result.current.getSendTarget(OTHER_CHAT_ID)).toEqual({
      targetNodeId: NODE_B,
      installId: INSTALL_B,
    });
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });

    // 回到原会话切换为 B；随后取消指定，不再携带任何目标字段。
    rerender({
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: CHAT_ID,
      api,
      localInstallId: INSTALL_B,
      fallbackNode: null,
    });
    expect(result.current.selected?.nodeId).toBe(NODE_A);
    act(() => {
      result.current.selectTarget(result.current.options[1]!);
    });
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: NODE_B,
      installId: INSTALL_B,
    });
    act(() => {
      result.current.clearSelection();
    });
    expect(result.current.selected).toBeNull();
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({});
  });

  it('选定后设备离线/撤销/待确认/待许可/移出列表只给对应状态；显式目标始终保留不回退', async () => {
    let devices: WorkerDeviceStatus[] = [deviceA(), deviceB()];
    const listWorkerDevices = vi.fn(async () => ({ items: devices }));
    const api = {
      listWorkerDevices,
    } as unknown as UseChatWorkerTargetInput['api'];
    const { result } = renderHook(() => useChatWorkerTarget({
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: CHAT_ID,
      api,
      localInstallId: INSTALL_B,
      fallbackNode: null,
    }));
    await act(async () => {
      await result.current.refreshDevices();
    });
    act(() => {
      result.current.selectTarget(result.current.options[0]!);
    });
    expect(result.current.selectedState).toBe('ready');

    const transitions: Array<[WorkerDeviceStatus[], string]> = [
      [
        [deviceA({ online: false, connectionId: null, canDispatch: false }), deviceB()],
        'offline',
      ],
      [
        [
          deviceA({
            phase: 'revoked',
            online: false,
            connectionId: null,
            canDispatch: false,
            permitSequence: null,
          }),
          deviceB(),
        ],
        'revoked',
      ],
      [
        [
          deviceA({ phase: 'pending', online: false, connectionId: null }),
          deviceB(),
        ],
        'pending',
      ],
      [
        [deviceA({ online: true, canDispatch: false }), deviceB()],
        'not_ready',
      ],
      [[deviceB()], 'missing'],
      [[deviceA(), deviceB()], 'ready'],
    ];
    for (const [nextDevices, expectedState] of transitions) {
      devices = nextDevices;
      await act(async () => {
        await result.current.refreshDevices();
      });
      expect(result.current.selectedState).toBe(expectedState);
      expect(result.current.selected).toMatchObject({
        nodeId: NODE_A,
        installId: INSTALL_A,
      });
      // 即使 A 已离线/撤销/不在列表，也不得静默改选仍在线可用的 B。
      expect(result.current.getSendTarget(CHAT_ID)).toEqual({
        targetNodeId: NODE_A,
        installId: INSTALL_A,
      });
    }
  });

  it('无桌面设备匹配时默认节点才作为命令行候选；CLI 只携带 targetNodeId', async () => {
    const listWorkerDevices = vi.fn(async () => ({ items: [deviceA()] }));
    const api = {
      listWorkerDevices,
    } as unknown as UseChatWorkerTargetInput['api'];
    const baseInput: UseChatWorkerTargetInput = {
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: CHAT_ID,
      api,
      localInstallId: null,
      fallbackNode: { nodeId: NODE_A, hostname: '同名主机', online: true },
    };
    const { result, rerender } = renderHook(
      (props: UseChatWorkerTargetInput) => useChatWorkerTarget(props),
      { initialProps: baseInput }
    );
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.options.map((option) => option.kind)).toEqual(['desktop']);

    rerender({
      ...baseInput,
      fallbackNode: { nodeId: CLI_NODE, hostname: '命令行主机', online: true },
    });
    expect(result.current.options).toHaveLength(2);
    const cli = result.current.options.find((option) => option.kind === 'cli')!;
    expect(cli).toMatchObject({
      nodeId: CLI_NODE,
      installId: null,
      hostname: '命令行主机',
      shortId: '命令行',
      shortLabel: '命令行',
      isLocal: false,
      online: true,
    });
    act(() => {
      result.current.selectTarget(cli);
    });
    expect(result.current.selected?.kind).toBe('cli');
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: CLI_NODE,
    });
    expect(result.current.selectedState).toBe('ready');

    rerender({
      ...baseInput,
      fallbackNode: { nodeId: CLI_NODE, hostname: '命令行主机', online: false },
    });
    expect(result.current.selectedState).toBe('offline');
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: CLI_NODE,
    });
  });

  it('发送遇目标离线/撤销只提示中文并刷新列表，不清除或改选目标；成功后清除提示', async () => {
    const listWorkerDevices = vi.fn(async () => ({
      items: [deviceA(), deviceB()],
    }));
    const api = {
      listWorkerDevices,
    } as unknown as UseChatWorkerTargetInput['api'];
    const { result } = renderHook(() => useChatWorkerTarget({
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: CHAT_ID,
      api,
      localInstallId: INSTALL_B,
      fallbackNode: null,
    }));
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(listWorkerDevices).toHaveBeenCalledTimes(1);
    act(() => {
      result.current.selectTarget(result.current.options[0]!);
    });

    const offline = new ApiClientError(409, {
      code: CHAT_READ_ERROR_CODES.TARGET_OFFLINE,
      message: 'target offline',
      userMessage: '所选的「家庭电脑」当前离线，请先在那台电脑上线后再读取',
    });
    act(() => {
      result.current.handleSendError(CHAT_ID, offline);
    });
    expect(result.current.notice).toBe(
      '所选的「家庭电脑」当前离线，请先在那台电脑上线后再读取'
    );
    expect(result.current.selected).toMatchObject({
      nodeId: NODE_A,
      installId: INSTALL_A,
    });
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });
    await waitFor(() => expect(listWorkerDevices).toHaveBeenCalledTimes(2));

    const revoked = new ApiClientError(409, {
      code: WORKER_DEVICE_ERROR_CODES.WORKER_DEVICE_REVOKED,
      message: 'revoked',
      userMessage: '',
    });
    act(() => {
      result.current.handleSendError(CHAT_ID, revoked);
    });
    expect(result.current.notice).toBe(
      '所选电脑的配对已停用，请重新配对后再读取本机文件；不会改用其他电脑。'
    );
    expect(result.current.selected?.installId).toBe(INSTALL_A);
    await waitFor(() => expect(listWorkerDevices).toHaveBeenCalledTimes(3));

    const before = result.current.notice;
    const unrelated = new ApiClientError(500, {
      code: ErrorCode.INTERNAL_ERROR,
      message: 'boom',
      userMessage: '服务器开小差了',
    });
    act(() => {
      result.current.handleSendError(CHAT_ID, unrelated);
    });
    expect(result.current.notice).toBe(before);
    expect(listWorkerDevices).toHaveBeenCalledTimes(3);

    act(() => {
      result.current.handleSendSuccess(CHAT_ID);
    });
    expect(result.current.notice).toBeNull();
    expect(result.current.selected?.installId).toBe(INSTALL_A);
  });

  it('旧身份切换同帧清场：旧选项、选择和目标立即消失，迟到旧响应不写入新身份', async () => {
    const pendingOld = deferred<{ items: WorkerDeviceStatus[] }>();
    const listWorkerDevices = vi
      .fn<() => Promise<{ items: WorkerDeviceStatus[] }>>()
      .mockResolvedValueOnce({ items: [deviceA()] })
      .mockImplementationOnce(() => pendingOld.promise)
      .mockResolvedValueOnce({ items: [deviceB()] });
    const api = {
      listWorkerDevices,
    } as unknown as UseChatWorkerTargetInput['api'];
    const propsA: UseChatWorkerTargetInput = {
      identityKey: 'owner-identity-a',
      role: 'owner',
      conversationId: CHAT_ID,
      api,
      localInstallId: null,
      fallbackNode: null,
    };
    const { result, rerender } = renderHook(
      (props: UseChatWorkerTargetInput) => useChatWorkerTarget(props),
      { initialProps: propsA }
    );
    await act(async () => {
      await result.current.refreshDevices();
    });
    act(() => {
      result.current.selectTarget(result.current.options[0]!);
    });
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });

    // 旧身份发起刷新后立刻切到新身份（新身份响应尚未返回）。
    let pendingRefresh!: Promise<void>;
    act(() => {
      pendingRefresh = result.current.refreshDevices();
    });
    rerender({ ...propsA, identityKey: 'owner-identity-b' });

    // 同帧清场：新身份未确认前不展示任何旧身份记录/选择。
    expect(result.current.options).toEqual([]);
    expect(result.current.selected).toBeNull();
    expect(result.current.loaded).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({});

    // 旧身份迟到响应一律丢弃，不得写回新身份列表。
    await act(async () => {
      pendingOld.resolve({ items: [deviceA()] });
      await pendingRefresh;
    });
    expect(result.current.options).toEqual([]);
    expect(result.current.loaded).toBe(false);
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({});

    // 新身份自己的响应到达后只展示新身份设备，旧选择与旧目标不串入。
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.options.map((option) => option.installId)).toEqual([
      INSTALL_B,
    ]);
    expect(result.current.selected).toBeNull();
    expect(result.current.getSendTarget(CHAT_ID)).toEqual({});
  });

  it('家人/未登录身份即使有人为传入的主键也不请求设备列表，且没有可发送目标', async () => {
    const listWorkerDevices = vi.fn(async () => ({ items: [deviceA()] }));
    const api = {
      listWorkerDevices,
    } as unknown as UseChatWorkerTargetInput['api'];
    const family = renderHook(() =>
      useChatWorkerTarget({
        identityKey: 'owner-identity-a',
        role: 'family',
        conversationId: CHAT_ID,
        api,
        localInstallId: null,
        fallbackNode: null,
      })
    );
    await act(async () => {
      await family.result.current.refreshDevices();
    });
    expect(family.result.current.options).toEqual([]);
    expect(family.result.current.selectedState).toBe('none');
    expect(family.result.current.getSendTarget(CHAT_ID)).toEqual({});
    expect(listWorkerDevices).not.toHaveBeenCalled();
    family.unmount();

    const empty = renderHook(() =>
      useChatWorkerTarget({
        identityKey: null,
        role: 'owner',
        conversationId: CHAT_ID,
        api,
        localInstallId: null,
        fallbackNode: null,
      })
    );
    await act(async () => {
      await empty.result.current.refreshDevices();
    });
    expect(empty.result.current.options).toEqual([]);
    expect(empty.result.current.getSendTarget(CHAT_ID)).toEqual({});
    expect(listWorkerDevices).not.toHaveBeenCalled();
  });
});

/* ============================== 3. App 实际聊天发送 ============================== */

describe('S11 App 普通聊天目标选择、发送、切换、取消与失效提示', () => {
  it('选定 A → 发送携带完整 A；切换 B → 携带 B；取消 → 不带目标字段；离线 409 保留目标只中文提示', async () => {
    setApiBaseUrl('');
    const user = userEvent.setup();
    let devices: WorkerDeviceStatus[] = [deviceA(), deviceB()];
    let offlineNext = false;
    const hub = installHubFetch({
      workerDevices: () => devices,
      send: () => {
        if (offlineNext) {
          return jsonError(409, {
            code: CHAT_READ_ERROR_CODES.TARGET_OFFLINE,
            message: 'selected target offline',
            userMessage:
              '所选的「家庭电脑」当前离线，请先在那台电脑上线后再读取；不会改用其他电脑。',
          });
        }
        return undefined;
      },
    });
    render(
      <AuthProvider initialSession={webSession(OWNER_USER)} disableAutoWs>
        <AppContent initialPath={`/chat/${CHAT_ID}`} />
      </AuthProvider>
    );

    const composer = () => screen.getByRole('textbox', { name: '消息输入框' });
    const sendButton = () => screen.getByRole('button', { name: '发送消息' });
    const trigger = () =>
      screen.getByRole('button', { name: '选择读取本机文件的电脑' });
    const messagePosts = () =>
      hub.calls.filter(
        (call) =>
          call.method === 'POST' &&
          call.path === `/api/v1/conversations/${CHAT_ID}/messages`
      );
    const deviceFetches = () =>
      hub.calls.filter(
        (call) =>
          call.method === 'GET' && call.path === '/api/v1/code/worker-devices'
      );

    await screen.findByRole('button', { name: '选择读取本机文件的电脑' });
    // 未打开选择器前不发设备列表请求，更不能有任何本机代理/专属状态查询。
    expect(deviceFetches).toHaveLength(0);
    expect(
      hub.calls.some(
        (call) =>
          call.path === '/api/v1/code/status' && call.search.includes('installId=')
      )
    ).toBe(false);
    expect(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    ).toBeUndefined();

    // 打开选择器：A/B 同名且末四位冲突，展开为末 5 位可区分。
    await user.click(trigger());
    const firstList = await screen.findByRole('listbox', {
      name: '选择读取本机文件的电脑',
    });
    const optionA = await within(firstList).findByRole('option', {
      name: /末 5 位 1AB12/,
    });
    expect(optionA).toHaveTextContent('家庭电脑');
    expect(optionA).toHaveAttribute(
      'title',
      `家庭电脑 · 完整安装编号 ${INSTALL_A}`
    );
    await user.click(optionA);
    await waitFor(() =>
      expect(trigger()).toHaveTextContent('家庭电脑 · 末 5 位 1AB12')
    );
    expect(trigger()).toHaveAttribute(
      'title',
      `家庭电脑 · 完整安装编号 ${INSTALL_A}`
    );

    // 选 A 发送：请求携带完整 targetNodeId + installId。
    await user.type(composer(), '/read D:/work/A.txt');
    await user.click(sendButton());
    await waitFor(() => expect(messagePosts()).toHaveLength(1));
    expect(messagePosts()[0]!.body).toMatchObject({
      content: '/read D:/work/A.txt',
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });

    // 切换 B 再发：请求改为 B 的完整节点号与安装号，不再携带 A。
    await user.click(trigger());
    const secondList = await screen.findByRole('listbox', {
      name: '选择读取本机文件的电脑',
    });
    const optionB = await within(secondList).findByRole('option', {
      name: /末 5 位 2AB12/,
    });
    await user.click(optionB);
    await waitFor(() =>
      expect(trigger()).toHaveTextContent('家庭电脑 · 末 5 位 2AB12')
    );
    const composerAfterFirst = composer();
    if ((composerAfterFirst as HTMLTextAreaElement).value) {
      await user.clear(composerAfterFirst);
    }
    await user.type(composer(), '/read D:/work/B.txt');
    await user.click(sendButton());
    await waitFor(() => expect(messagePosts()).toHaveLength(2));
    expect(messagePosts()[1]!.body).toMatchObject({
      content: '/read D:/work/B.txt',
      targetNodeId: NODE_B,
      installId: INSTALL_B,
    });
    expect(messagePosts()[1]!.body).not.toMatchObject({
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });

    // 取消指定后发送：不再携带目标字段（由服务端沿用确认绑定或唯一电脑）。
    await user.click(
      screen.getByRole('button', { name: '取消指定读取电脑' })
    );
    await waitFor(() => expect(trigger()).toHaveTextContent('未指定（自动）'));
    if ((composer() as HTMLTextAreaElement).value) {
      await user.clear(composer());
    }
    await user.type(composer(), '/read D:/work/C.txt');
    await user.click(sendButton());
    await waitFor(() => expect(messagePosts()).toHaveLength(3));
    const uncancelledBody = messagePosts()[2]!.body as Record<string, unknown>;
    expect(uncancelledBody).toMatchObject({ content: '/read D:/work/C.txt' });
    expect('targetNodeId' in uncancelledBody).toBe(false);
    expect('installId' in uncancelledBody).toBe(false);

    // 重新显式选 A，随后 A 离线：仍保留 A，发送 409 只给中文提示，不静默改用 B。
    await user.click(trigger());
    const thirdList = await screen.findByRole('listbox', {
      name: '选择读取本机文件的电脑',
    });
    await user.click(
      await within(thirdList).findByRole('option', { name: /末 5 位 1AB12/ })
    );
    await waitFor(() =>
      expect(trigger()).toHaveTextContent('家庭电脑 · 末 5 位 1AB12')
    );
    devices = [
      deviceA({ online: false, connectionId: null, canDispatch: false }),
      deviceB(),
    ];
    await user.click(trigger());
    const fourthList = await screen.findByRole('listbox', {
      name: '选择读取本机文件的电脑',
    });
    await within(fourthList).findByRole('option', { name: /末 5 位 1AB12/ });
    await screen.findByText(/所选电脑当前离线/);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(
        screen.queryByRole('listbox', { name: '选择读取本机文件的电脑' })
      ).not.toBeInTheDocument()
    );
    expect(trigger()).toHaveTextContent('家庭电脑 · 末 5 位 1AB12');
    const fetchesBeforeFailure = deviceFetches().length;

    offlineNext = true;
    if ((composer() as HTMLTextAreaElement).value) {
      await user.clear(composer());
    }
    await user.type(composer(), '/read D:/work/blocked.txt');
    await user.click(sendButton());
    await waitFor(() => expect(messagePosts()).toHaveLength(4));
    expect(messagePosts()[3]!.body).toMatchObject({
      content: '/read D:/work/blocked.txt',
      targetNodeId: NODE_A,
      installId: INSTALL_A,
    });
    expect(messagePosts()[3]!.body).not.toMatchObject({ installId: INSTALL_B });
    const prompts = await screen.findAllByText(
      /所选的「家庭电脑」当前离线，请先在那台电脑上线后再读取；不会改用其他电脑。/
    );
    expect(prompts.length).toBeGreaterThan(0);
    // 失效后只重读设备列表并保留显式目标，不自动重提/改选 B。
    await waitFor(() =>
      expect(deviceFetches().length).toBeGreaterThan(fetchesBeforeFailure)
    );
    expect(messagePosts()).toHaveLength(4);
    expect(trigger()).toHaveTextContent('家庭电脑 · 末 5 位 1AB12');

    // 全程纯 Web：零 Tauri 调用、零本机专属状态查询、零停用请求。
    expect(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    ).toBeUndefined();
    expect(
      hub.calls.some(
        (call) =>
          call.path === '/api/v1/code/status' && call.search.includes('installId=')
      )
    ).toBe(false);
    expect(
      hub.calls.some((call) => call.path.endsWith('/revoke'))
    ).toBe(false);
  });

  it('家人聊天不渲染目标选择器且不请求设备列表', async () => {
    setApiBaseUrl('');
    const hub = installHubFetch();
    render(
      <AuthProvider initialSession={webSession(FAMILY_USER)} disableAutoWs>
        <AppContent initialPath={`/chat/${CHAT_ID}`} />
      </AuthProvider>
    );
    await screen.findByRole('textbox', { name: '消息输入框' });
    expect(
      screen.queryByRole('button', { name: '选择读取本机文件的电脑' })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('chat-worker-target-picker')
    ).not.toBeInTheDocument();
    expect(
      hub.calls.some((call) => call.path.includes('/worker-devices'))
    ).toBe(false);
  });
});

/* ============================== 4. 目录授权入口与 desktopBridge ============================== */

describe('S11 目录授权入口、desktopBridge 与 AuthContext 完整本机目标', () => {
  it('desktopBridge.pickAndAuthorizeProject 携带完整目标 installId；桌面无目标中止，取消不发请求', async () => {
    let picked: string | null = 'D:\\work\\desktop-demo';
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'pick_project_directory') return picked;
      return null;
    });
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke,
    };
    const createAuthorizedProject = vi.fn(async (req: Record<string, unknown>) => ({
      id: 'proj-s11',
      workerNodeId: NODE_A,
      name: String(req.name ?? ''),
      absPath: String(req.absPath ?? ''),
      activeSessionCount: 0,
      createdAt: DATE,
    }));
    const api = { createAuthorizedProject } as unknown as NBotApiClient;

    await pickAndAuthorizeProject(api, { installId: ` ${INSTALL_A.toUpperCase()} ` });
    expect(createAuthorizedProject).toHaveBeenLastCalledWith({
      name: 'desktop-demo',
      absPath: 'D:\\work\\desktop-demo',
      installId: INSTALL_A,
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    // 桌面本机入口缺目标时必须在打开选择器前中止，绝不退回无选择器请求。
    await expect(pickAndAuthorizeProject(api)).rejects.toThrow(/本机待确认/);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(createAuthorizedProject).toHaveBeenCalledTimes(1);

    picked = null;
    await expect(
      pickAndAuthorizeProject(api, { installId: INSTALL_A })
    ).resolves.toBeNull();
    expect(createAuthorizedProject).toHaveBeenCalledTimes(1);
  });

  it('desktopBridge 本机目标判定与提交瞬间复核：未确认零选择器零请求，选择期间变未确认中止提交', async () => {
    expect(resolveLocalDirectoryTarget(null, false)).toEqual({ kind: 'remote' });
    expect(resolveLocalDirectoryTarget(null, true)).toMatchObject({ kind: 'blocked' });
    const pendingTarget = resolveLocalDirectoryTarget(
      {
        supported: true,
        localOnline: false,
        windowStale: false,
        status: {
          generation: 1,
          state: 'pairing',
          installId: INSTALL_A,
          reasonCode: 'pairing_pending',
        },
      },
      true
    );
    expect(pendingTarget.kind).toBe('blocked');
    if (pendingTarget.kind === 'blocked') {
      expect(pendingTarget.message).toMatch(/本机待确认/);
    }
    expect(
      resolveLocalDirectoryTarget(
        {
          supported: true,
          localOnline: true,
          windowStale: false,
          status: {
            generation: 1,
            state: 'online',
            installId: INSTALL_A.toUpperCase(),
            connectionId: CONN_A,
          },
        },
        true
      )
    ).toEqual({ kind: 'ready', installId: INSTALL_A });

    let picker = deferred<string | null>();
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'pick_project_directory') return picker.promise;
      return null;
    });
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke,
    };
    const createAuthorizedProject = vi.fn(async (req: Record<string, unknown>) => ({
      id: 'proj-s11-resolve',
      workerNodeId: NODE_A,
      name: String(req.name ?? ''),
      absPath: String(req.absPath ?? ''),
      activeSessionCount: 0,
      createdAt: DATE,
    }));
    const api = { createAuthorizedProject } as unknown as NBotApiClient;

    // 1) 初始即未确认：打开选择器前即中止，零选择器调用、零项目请求。
    await expect(
      pickAndAuthorizeProject(api, {
        verifyLocalTarget: () => ({
          kind: 'blocked',
          message: '本机待确认：配对尚未完成',
        }),
      })
    ).rejects.toThrow('本机待确认：配对尚未完成');
    expect(invoke).not.toHaveBeenCalled();
    expect(createAuthorizedProject).not.toHaveBeenCalled();

    // 2) 选择器返回后本机变为未确认：提交前再次复核，中止且零项目请求。
    let phase: 'ready' | 'blocked' = 'ready';
    const pending = pickAndAuthorizeProject(api, {
      installId: INSTALL_A,
      verifyLocalTarget: () =>
        phase === 'ready'
          ? { kind: 'ready', installId: INSTALL_A }
          : { kind: 'blocked', message: '本机离线：选择目录期间连接断开' },
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('pick_project_directory')
    );
    phase = 'blocked';
    picker.resolve('D:\\work\\changed-during-pick');
    await expect(pending).rejects.toThrow('本机离线：选择目录期间连接断开');
    expect(createAuthorizedProject).not.toHaveBeenCalled();

    // 3) 正对照：复核始终确认时采用提交瞬间当前本机完整 installId。
    picker = deferred<string | null>();
    phase = 'ready';
    const ready = pickAndAuthorizeProject(api, {
      installId: INSTALL_B,
      verifyLocalTarget: () => ({ kind: 'ready', installId: INSTALL_A }),
    });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    picker.resolve('D:\\work\\ready-current');
    await ready;
    expect(createAuthorizedProject).toHaveBeenCalledWith({
      name: 'ready-current',
      absPath: 'D:\\work\\ready-current',
      installId: INSTALL_A,
    });
  });

  it('桌面主窗口 App 添加工作区实际入口把已确认本机完整 installId 提交到目录授权请求', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    let seq = 0;
    const fake = installFakeTauri({
      sync_worker_session: () => {
        seq += 1;
        return sessionEnvelope(
          {
            generation: 1,
            state: 'online',
            installId: INSTALL_A,
            connectionId: CONN_A,
            lastConfirmedAt: DATE,
          },
          { handle: 'bridge-s11', sequence: seq }
        );
      },
      invalidate_worker_session: () =>
        sessionEnvelope(
          { generation: 99, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        ),
    });
    const hub = installHubFetch({
      status: () => makeStatus({ projects: [] }),
    });
    render(
      <AuthProvider initialSession={desktopSession()} disableAutoWs>
        <AuthProbe />
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const probe = await screen.findByTestId('desktop-probe');
    await waitFor(() => expect(probe).toHaveAttribute('data-online', 'true'));
    expect(probe).toHaveAttribute('data-install-id', INSTALL_A);
    expect(
      hub.calls.some(
        (call) =>
          call.path === '/api/v1/code/status' &&
          call.search.includes(`installId=${INSTALL_A}`)
      )
    ).toBe(true);
    expect(fake.callsFor('sync_worker_session')).toHaveLength(1);

    const addButtons = await screen.findAllByRole('button', {
      name: '添加第一个工作区',
    });
    await user.click(addButtons[0]!);
    const dialog = await screen.findByRole('dialog', { name: '添加工作区' });
    await user.type(
      within(dialog).getByLabelText('项目目录路径'),
      'D:\\work\\s11-local-repo'
    );
    await user.click(
      within(dialog).getByRole('button', { name: '添加工作区' })
    );
    await waitFor(() =>
      expect(
        hub.calls.filter(
          (call) =>
            call.method === 'POST' && call.path === '/api/v1/code/projects'
        )
      ).toHaveLength(1)
    );
    const projectPost = hub.calls.find(
      (call) =>
        call.method === 'POST' && call.path === '/api/v1/code/projects'
    )!;
    expect(projectPost.body).toEqual({
      name: 's11-local-repo',
      absPath: 'D:\\work\\s11-local-repo',
      installId: INSTALL_A,
    });
  });

  it.each([
    ['pairing', 'pairing_pending'],
    ['revoked', 'credential_revoked'],
    ['offline', 'connection_lost'],
  ] as const)(
    '桌面主窗口本机未确认（%s）且 CLI B 在线时：添加目录零项目请求、零目录授权并提示本机待确认/离线',
    async (state, reasonCode) => {
      setApiBaseUrl(BASE_A);
      const user = userEvent.setup();
      let seq = 0;
      const fake = installFakeTauri({
        sync_worker_session: () => {
          seq += 1;
          return sessionEnvelope(
            { generation: 1, state, installId: INSTALL_A, reasonCode },
            { handle: 'bridge-unconfirmed', sequence: seq }
          );
        },
        invalidate_worker_session: () =>
          sessionEnvelope(
            { generation: 99, state: 'needs_owner', reasonCode: 'login_required' },
            { handle: '', sequence: 0 }
          ),
      });
      const hub = installHubFetch({
        // 唯一在线候选是独立 CLI B；全局 /code/status 显示在线不能代表本机已确认。
        status: () =>
          makeStatus({
            online: true,
            nodeId: CLI_NODE,
            hostname: 'CLI-B',
            projects: [],
          }),
      });
      render(
        <AuthProvider initialSession={desktopSession()} disableAutoWs>
          <AuthProbe />
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      const probe = await screen.findByTestId('desktop-probe');
      await waitFor(() => expect(probe).toHaveAttribute('data-install-id', INSTALL_A));
      expect(probe).toHaveAttribute('data-online', 'false');
      const addButtons = await screen.findAllByRole('button', {
        name: '添加第一个工作区',
      });
      for (const button of addButtons) {
        if (!(button as HTMLButtonElement).disabled) {
          await user.click(button);
          break;
        }
      }
      // 旧实现会打开对话框；若打开则尝试提交，仍不得产生任何新项目请求。
      const dialog = screen.queryByRole('dialog', { name: '添加工作区' });
      if (dialog) {
        await user.type(
          within(dialog).getByLabelText('项目目录路径'),
          'D:\\work\\should-not-register'
        );
        const submit = within(dialog).getByRole('button', { name: '添加工作区' });
        if (!(submit as HTMLButtonElement).disabled) {
          await user.click(submit);
        }
      }
      await waitFor(() =>
        expect(
          screen.queryByRole('dialog', { name: '添加工作区' })
        ).not.toBeInTheDocument()
      );
      expect(
        screen.getAllByText(/本机待确认|本机离线/).length
      ).toBeGreaterThan(0);
      expect(
        hub.calls.filter(
          (call) =>
            call.method === 'POST' && call.path === '/api/v1/code/projects'
        )
      ).toHaveLength(0);
      expect(fake.callsFor('pick_project_directory')).toHaveLength(0);
    }
  );

  it('桌面对话框打开后本机变为未确认：提交瞬间再次核验，禁用提交并零请求', async () => {
    setApiBaseUrl(BASE_A);
    const user = userEvent.setup();
    let seq = 0;
    const fake = installFakeTauri({
      sync_worker_session: () => {
        seq += 1;
        return sessionEnvelope(
          {
            generation: 1,
            state: 'online',
            installId: INSTALL_A,
            connectionId: CONN_A,
            lastConfirmedAt: DATE,
          },
          { handle: 'bridge-switch', sequence: seq }
        );
      },
      invalidate_worker_session: () =>
        sessionEnvelope(
          { generation: 99, state: 'needs_owner', reasonCode: 'login_required' },
          { handle: '', sequence: 0 }
        ),
    });
    const hub = installHubFetch({
      status: () => makeStatus({ projects: [] }),
    });
    render(
      <AuthProvider initialSession={desktopSession()} disableAutoWs>
        <AuthProbe />
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const probe = await screen.findByTestId('desktop-probe');
    await waitFor(() => expect(probe).toHaveAttribute('data-online', 'true'));
    const addButtons = await screen.findAllByRole('button', {
      name: '添加第一个工作区',
    });
    await user.click(addButtons[0]!);
    const dialog = await screen.findByRole('dialog', { name: '添加工作区' });
    await user.type(
      within(dialog).getByLabelText('项目目录路径'),
      'D:\\work\\switch-before-submit'
    );
    act(() => {
      fake.emit(WORKER_STATUS_EVENT, {
        generation: 2,
        state: 'revoked',
        installId: INSTALL_A,
        reasonCode: 'credential_revoked',
      });
    });
    await waitFor(() =>
      expect(within(dialog).getByText(/本机待确认|本机离线/)).toBeInTheDocument()
    );
    const submit = within(dialog).getByRole('button', { name: '添加工作区' });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(
      hub.calls.filter(
        (call) => call.method === 'POST' && call.path === '/api/v1/code/projects'
      )
    ).toHaveLength(0);
    expect(fake.callsFor('pick_project_directory')).toHaveLength(0);
  });

  it('纯 Web 主窗口目录授权保持无 installId 的兼容请求，且零本机代理调用', async () => {
    setApiBaseUrl('');
    const user = userEvent.setup();
    const hub = installHubFetch({
      status: () => makeStatus({ online: true, hostname: '远端桌面', projects: [] }),
    });
    render(
      <AuthProvider initialSession={webSession(OWNER_USER)} disableAutoWs>
        <AuthProbe callGetMe={false} />
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const probe = await screen.findByTestId('desktop-probe');
    expect(probe).toHaveAttribute('data-supported', 'false');
    const addButtons = await screen.findAllByRole('button', {
      name: '添加第一个工作区',
    });
    await user.click(addButtons[0]!);
    const dialog = await screen.findByRole('dialog', { name: '添加工作区' });
    expect(
      within(dialog).queryByRole('button', { name: /浏览/ })
    ).not.toBeInTheDocument();
    await user.type(
      within(dialog).getByLabelText('项目目录路径'),
      'D:\\work\\web-compat'
    );
    await user.click(within(dialog).getByRole('button', { name: '添加工作区' }));
    await waitFor(() =>
      expect(
        hub.calls.filter(
          (call) =>
            call.method === 'POST' && call.path === '/api/v1/code/projects'
        )
      ).toHaveLength(1)
    );
    const projectPost = hub.calls.find(
      (call) => call.method === 'POST' && call.path === '/api/v1/code/projects'
    )!;
    expect(projectPost.body).toEqual({
      name: 'web-compat',
      absPath: 'D:\\work\\web-compat',
    });
  });

  it('AuthContext API 自动为本机目录授权附带已确认 installId；退出后清空且显式目标优先', async () => {
    setApiBaseUrl(BASE_A);
    let seq = 0;
    const fake = installFakeTauri({
      sync_worker_session: () => {
        seq += 1;
        return sessionEnvelope(
          {
            generation: 1,
            state: 'online',
            installId: INSTALL_A,
            connectionId: CONN_A,
            lastConfirmedAt: DATE,
          },
          { handle: 'bridge-s11', sequence: seq }
        );
      },
      invalidate_worker_session: () =>
        sessionEnvelope(
          { generation: 99, state: 'needs_owner', reasonCode: 'session_ended' },
          { handle: '', sequence: 0 }
        ),
    });
    const hub = installHubFetch({
      status: () => makeStatus({ projects: [] }),
      projectPost: (body) =>
        jsonEnvelope(
          {
            id: 'proj-auth',
            workerNodeId: NODE_A,
            name: String(body.name ?? ''),
            absPath: String(body.absPath ?? ''),
            activeSessionCount: 0,
            createdAt: DATE,
          },
          201
        ),
    });
    render(
      <AuthProvider initialSession={desktopSession()} disableAutoWs>
        <AuthProbe />
      </AuthProvider>
    );
    const probe = await screen.findByTestId('desktop-probe');
    await waitFor(() => expect(probe).toHaveAttribute('data-online', 'true'));
    expect(latestAuth?.api).toBeTruthy();
    const projectPosts = () =>
      hub.calls.filter(
        (call) =>
          call.method === 'POST' && call.path === '/api/v1/code/projects'
      );

    // 调用方不传 installId（CodeThread 旧零参入口）：自动附带当前已确认本机完整安装号。
    await act(async () => {
      await latestAuth!.api.createAuthorizedProject({
        name: 'zero-arg-proj',
        absPath: 'D:\\work\\zero-arg-proj',
      });
    });
    expect(projectPosts()).toHaveLength(1);
    expect(projectPosts()[0]!.body).toEqual({
      name: 'zero-arg-proj',
      absPath: 'D:\\work\\zero-arg-proj',
      installId: INSTALL_A,
    });

    // 显式目标优先于当前本机（用于其他入口明确指定目标）。
    await act(async () => {
      await latestAuth!.api.createAuthorizedProject({
        name: 'explicit-proj',
        absPath: 'D:\\work\\explicit-proj',
        installId: INSTALL_B,
      });
    });
    expect(projectPosts()[1]!.body).toEqual({
      name: 'explicit-proj',
      absPath: 'D:\\work\\explicit-proj',
      installId: INSTALL_B,
    });

    // 退出登录：立即失效壳会话，后续目录授权不得再附带旧身份的本机安装号。
    await act(async () => {
      latestAuth!.logout();
    });
    await waitFor(() =>
      expect(fake.callsFor('invalidate_worker_session').length).toBeGreaterThan(0)
    );
    await act(async () => {
      await latestAuth!.api.createAuthorizedProject({
        name: 'after-logout',
        absPath: 'D:\\work\\after-logout',
      });
    });
    expect(projectPosts()).toHaveLength(3);
    expect(projectPosts()[2]!.body).toEqual({
      name: 'after-logout',
      absPath: 'D:\\work\\after-logout',
    });
  });

  it('纯 Web 目录授权不携带 installId 且零本机代理调用；手机壳即使注入 Tauri 也安全 no-op', async () => {
    setApiBaseUrl('');
    const webHub = installHubFetch({
      projectPost: () =>
        jsonEnvelope(
          {
            id: 'proj-web',
            workerNodeId: NODE_A,
            name: 'web-proj',
            absPath: 'D:\\work\\web-proj',
            activeSessionCount: 0,
            createdAt: DATE,
          },
          201
        ),
    });
    render(
      <AuthProvider initialSession={webSession(OWNER_USER)} disableAutoWs>
        <AuthProbe callGetMe={false} />
      </AuthProvider>
    );
    expect(
      await screen.findByTestId('desktop-probe')
    ).toHaveAttribute('data-supported', 'false');
    expect(
      (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    ).toBeUndefined();
    await act(async () => {
      await latestAuth!.api.createAuthorizedProject({
        name: 'web-proj',
        absPath: 'D:\\work\\web-proj',
      });
    });
    const webPost = webHub.calls.find(
      (call) =>
        call.method === 'POST' && call.path === '/api/v1/code/projects'
    )!;
    expect(webPost.body).toEqual({
      name: 'web-proj',
      absPath: 'D:\\work\\web-proj',
    });
    expect(
      webHub.calls.some(
        (call) =>
          call.path === '/api/v1/code/status' && call.search.includes('installId=')
      )
    ).toBe(false);

    // 手机 Capacitor 原生壳：即使页面被注入 Tauri 内部对象也不得调用任何本机代理命令。
    cleanup();
    latestAuth = null;
    setApiBaseUrl(BASE_A);
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
    };
    const androidCalls: string[] = [];
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke: vi.fn(async (cmd: string) => {
        androidCalls.push(cmd);
        return null;
      }),
    };
    const mobileHub = installHubFetch({
      projectPost: () =>
        jsonEnvelope(
          {
            id: 'proj-mobile',
            workerNodeId: NODE_A,
            name: 'mobile-proj',
            absPath: 'D:\\work\\mobile-proj',
            activeSessionCount: 0,
            createdAt: DATE,
          },
          201
        ),
    });
    render(
      <AuthProvider
        initialSession={{ ...webSession(OWNER_USER), apiBase: BASE_A }}
        disableAutoWs
      >
        <AuthProbe callGetMe={false} />
      </AuthProvider>
    );
    expect(
      await screen.findByTestId('desktop-probe')
    ).toHaveAttribute('data-supported', 'false');
    await act(async () => {
      await latestAuth!.api.createAuthorizedProject({
        name: 'mobile-proj',
        absPath: 'D:\\work\\mobile-proj',
      });
    });
    expect(androidCalls).toEqual([]);
    const mobilePost = mobileHub.calls.find(
      (call) =>
        call.method === 'POST' && call.path === '/api/v1/code/projects'
    )!;
    expect(mobilePost.body).toEqual({
      name: 'mobile-proj',
      absPath: 'D:\\work\\mobile-proj',
    });
    expect(
      mobileHub.calls.some(
        (call) =>
          call.path === '/api/v1/code/status' && call.search.includes('installId=')
      )
    ).toBe(false);
  });
});

/* ============================== 5. API 完整标识与版本校验 ============================== */

describe('S11 API 请求完整性校验：完整 UUID 与非负整数版本', () => {
  it('非法目标/安装号/版本在本地拒绝且不发请求；合法停用走完整路径与 expectedRevision 0', async () => {
    setApiBaseUrl('');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const api = new NBotApiClient({ getAccessToken: () => 'fixture-token' });
    const rejectWith = async (fn: () => unknown, match: object) => {
      await expect((async () => fn())()).rejects.toMatchObject(match);
    };

    await rejectWith(
      () =>
        api.sendMessage(CHAT_ID, {
          content: '/read D:/a.txt',
          clientMsgId: 'client-1',
          mentionBotIds: [],
          triggerCollab: false,
          targetNodeId: 'not-a-uuid',
          installId: INSTALL_A,
        }),
      { status: 400, userMessage: '目标电脑标识格式不正确' }
    );
    await rejectWith(
      () =>
        api.sendMessage(CHAT_ID, {
          content: '/read D:/a.txt',
          clientMsgId: 'client-2',
          mentionBotIds: [],
          triggerCollab: false,
          targetNodeId: NODE_A,
          installId: 'ab12',
        }),
      { status: 400, userMessage: '电脑安装标识格式不正确' }
    );
    await rejectWith(
      () => api.revokeWorkerDevice('ab12', 1),
      { status: 400, userMessage: '设备标识格式不正确' }
    );
    await rejectWith(
      () => api.revokeWorkerDevice(INSTALL_A, -1),
      { status: 400, userMessage: '设备版本号格式不正确' }
    );
    await rejectWith(
      () => api.revokeWorkerDevice(INSTALL_A, 1.5),
      { status: 400, userMessage: '设备版本号格式不正确' }
    );
    await rejectWith(
      () =>
        api.createAuthorizedProject({
          name: 'bad-target',
          absPath: 'D:\\work\\bad-target',
          installId: 'bad',
        }),
      { status: 400, userMessage: '电脑安装标识格式不正确' }
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const revoked = deviceA({
      phase: 'revoked',
      revision: 1,
      online: false,
      connectionId: null,
      canDispatch: false,
      permitSequence: null,
    });
    fetchSpy.mockImplementationOnce(async (input, init) => {
      expect(String(input)).toContain(
        `/api/v1/code/worker-devices/${INSTALL_A}/revoke`
      );
      expect((init?.method ?? 'GET').toUpperCase()).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ expectedRevision: 0 });
      return jsonEnvelope(revoked);
    });
    const result = await api.revokeWorkerDevice(` ${INSTALL_A.toUpperCase()} `, 0);
    expect(result).toMatchObject({
      installId: INSTALL_A,
      phase: 'revoked',
      revision: 1,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
