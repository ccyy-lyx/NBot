import { useEffect } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type CodeMessageDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
  type WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { CodeRecoveryBanner } from '../src/components/CodeRecoveryBanner';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';

const envelopeOf = (auth: { user: UserSummary; accessToken: string; refreshToken: string }) => ({
  kind: 'login' as const,
  auth,
  origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
});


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
beforeEach(() => {
  __resetFakeIdb();
  __installFakeIdb();
});



const owner: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const session: CodeSessionDto = {
  id: 'recovery-session',
  projectId: 'project-one',
  projectName: '原工作区',
  projectAbsPath: 'D:/repos/one',
  agentId: 'codex',
  title: '断线前的任务',
  activeWorkflowSkill: 'auto',
  status: 'interrupted_offline',
  externalSessionRef: 'native-ref',
  recoveryStatus: 'pending',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const oldMessage: CodeMessageDto = {
  id: 'old-message',
  codeSessionId: session.id,
  senderType: 'agent',
  workflowSkill: null,
  content: '旧会话摘要：完成了登录页面的检查。',
  events: [],
  clientMsgId: null,
  createdAt: '2026-12-12T00:00:00.000Z',
};

const otherSession: CodeSessionDto = {
  ...session,
  id: 'other-session',
  title: '另一个会话',
  status: 'idle',
  externalSessionRef: null,
  recoveryStatus: 'none',
};

const otherProject = {
  id: 'project-two',
  workerNodeId: 'node-1',
  name: '其他工作区',
  absPath: 'D:/repos/two',
  activeSessionCount: 0,
  createdAt: '2026-12-12T00:00:00.000Z',
};

const workspaceStatus: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary',
  hostname: '开发电脑',
  platform: 'win32',
  lastSeenAt: '2026-12-12T00:00:00.000Z',
  pendingApprovalsCount: 0,
  agents: {
    codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
    claude: { id: 'claude', name: 'Claude', ready: true, transport: 'acp' },
    cursor: { id: 'cursor', name: 'Cursor', ready: true, transport: 'acp' },
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: true, transport: 'acp' },
    agy: { id: 'agy', name: 'agy', ready: true, transport: 'acp' },
    dsh: { id: 'dsh', name: 'dsh', ready: true, transport: 'acp' },
    opencode: { id: 'opencode', name: 'OpenCode', ready: true, transport: 'acp' },
  },
  projects: [
    {
      id: session.projectId,
      workerNodeId: 'node-1',
      name: session.projectName ?? '',
      absPath: session.projectAbsPath ?? '',
      activeSessionCount: 1,
      createdAt: '2026-12-12T00:00:00.000Z',
    },
  ],
};

function json(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let emitWs: ((event: WsEvent) => void) | null = null;
let switchAccount: ((envelope: ReturnType<typeof envelopeOf>) => Promise<boolean>) | null = null;

function WsBridge() {
  const { emitWsEventForTest, setSession, user } = useAuth();
  useEffect(() => {
    emitWs = emitWsEventForTest;
    switchAccount = setSession;
    return () => {
      emitWs = null;
      switchAccount = null;
    };
  }, [emitWsEventForTest, setSession]);
  return <span hidden data-testid="test-current-user">{user?.id}</span>;
}

function renderRecoveryApp(options: {
  handoffSummary?: string;
  fail?: boolean;
  abandonResponse?: Promise<Response>;
  abandonResponseFactory?: () => Promise<Response>;
  recoveryResponse?: Promise<Response>;
  recoveryResponseFactory?: () => Promise<Response>;
  retryResponse?: Promise<Response>;
  messagesFail?: boolean;
  messagesResponseFactory?: () => Promise<Response>;
  sessions?: CodeSessionDto[];
  status?: CodeWorkspaceStatusDto;
} = {}) {
  const requests: Array<{ url: string; method: string; authorization: string | null }> = [];
  let abandoned = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const authorization = new Headers(init?.headers).get('Authorization');
    requests.push({ url, method, authorization });
    if (url.endsWith('/recovery/retry') && options.retryResponse) {
      return options.retryResponse;
    }
    if (url.endsWith('/recovery/abandon')) {
      if (options.abandonResponseFactory) {
        const response = await options.abandonResponseFactory();
        if (response.ok) abandoned = true;
        return response;
      }
      if (options.abandonResponse) {
        const response = await options.abandonResponse;
        if (response.ok) abandoned = true;
        return response;
      }
      if (options.fail) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'failed', userMessage: '暂时无法放弃恢复' },
        }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      abandoned = true;
      return json({
        sessionId: session.id,
        status: 'reset_required',
        error: null,
        accountHash: null,
        checkedAt: null,
        ...(options.handoffSummary === undefined ? {} : { handoffSummary: options.handoffSummary }),
      });
    }
    if (url.endsWith('/recovery')) {
      if (options.recoveryResponseFactory && url.includes(session.id)) return options.recoveryResponseFactory();
      if (options.recoveryResponse && url.includes(session.id)) return options.recoveryResponse;
      return json({
        sessionId: url.includes(otherSession.id) ? otherSession.id : session.id,
        status: url.includes(otherSession.id) ? 'none' : abandoned ? 'reset_required' : 'pending',
        error: null, accountHash: null, checkedAt: null,
      });
    }
    if (url.includes('/api/v1/code/status')) return json(options.status ?? workspaceStatus);
    if (url.includes('/messages')) {
      if (options.messagesResponseFactory) return options.messagesResponseFactory();
      if (options.messagesFail) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'failed', userMessage: '无法读取聊天记录' },
        }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
      return json({ items: url.includes(otherSession.id) ? [] : [oldMessage] });
    }
    if (url.endsWith('/worktree')) return json({ sessionId: session.id, enabled: false });
    if (url.includes('/workflows')) {
      return json({ skills: BUILTIN_WORKFLOW_SKILLS, sourcePath: 'coding_flow', bundleVersion: 'test', refreshedAt: '2026-12-12T00:00:00.000Z' });
    }
    if (url.includes('/code/sessions') && !url.includes('/recovery')) {
      return url.endsWith('/code/sessions')
        ? json({ items: options.sessions ?? [session] })
        : json({ items: [] });
    }
    return json({ items: [] });
  });

  render(
    <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'test-token', refreshToken: 'test-refresh', user: owner, loginInstanceId: 'login-coderecoveryapp-1', credentialRevision: 1, sid: null, dataEpoch: null }}>
      <AppContent initialPath="/code" />
      <WsBridge />
    </AuthProvider>
  );

  return requests;
}

async function openPendingBanner() {
  expect(await screen.findByText(oldMessage.content)).toBeInTheDocument();
  return screen.findByRole('button', { name: '放弃并新建' });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('恢复放弃与新会话草稿联动', () => {
  it('取消确认后保留原会话，且不发起放弃请求', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const requests = renderRecoveryApp();
    await user.click(await openPendingBanner());
    expect(requests.filter(({ url }) => url.endsWith('/recovery/abandon'))).toHaveLength(0);
    expect(screen.getByText(oldMessage.content)).toBeInTheDocument();
    expect(screen.queryByLabelText('新会话任务输入框')).not.toBeInTheDocument();
  });

  it('放弃成功后打开原工作区草稿并带入返回摘要，不自动创建或发送', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const requests = renderRecoveryApp({ handoffSummary: '恢复接口返回的接力摘要' });
    await user.click(await openPendingBanner());
    expect(await screen.findByLabelText('新会话任务输入框')).toHaveValue('恢复接口返回的接力摘要');
    expect(screen.getByRole('button', { name: '选择工作区 原工作区' })).toHaveAttribute('aria-pressed', 'true');
    expect(requests.filter(({ url }) => url.endsWith('/recovery/abandon'))).toHaveLength(1);
    expect(requests.filter(({ url, method }) => method === 'POST' && (url.endsWith('/code/sessions') || url.endsWith('/messages')))).toHaveLength(0);
  });

  it('接口没有返回摘要时，草稿使用已加载的旧会话消息', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderRecoveryApp();
    await user.click(await openPendingBanner());
    expect(await screen.findByLabelText('新会话任务输入框')).toHaveValue(oldMessage.content);
  });

  it('放弃请求失败时保留原会话和原摘要', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const requests = renderRecoveryApp({ fail: true });
    await user.click(await openPendingBanner());
    await waitFor(() => expect(screen.getByText('暂时无法放弃恢复')).toBeInTheDocument());
    expect(screen.getByText(oldMessage.content)).toBeInTheDocument();
    expect(screen.queryByLabelText('新会话任务输入框')).not.toBeInTheDocument();
    expect(requests.filter(({ url }) => url.endsWith('/recovery/abandon'))).toHaveLength(1);
  });

  it('放弃请求未完成时切到其他会话，迟到的成功响应不应跳回草稿', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayed = deferredResponse();
    renderRecoveryApp({
      abandonResponse: delayed.promise,
      sessions: [session, otherSession],
    });
    await user.click(await openPendingBanner());
    const nav = await screen.findByRole('navigation', { name: 'Code 工作区与会话' });
    const other = within(nav).getByRole('button', { name: /另一个会话/ });
    await user.click(other);
    expect(other).toHaveAttribute('aria-current', 'page');

    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'reset_required',
      error: null,
      accountHash: null,
      checkedAt: null,
      handoffSummary: '旧会话接力摘要',
    })));
    expect(other).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByLabelText('新会话任务输入框')).not.toBeInTheDocument();
  });

  it('放弃请求未完成时用户开始其他工作区草稿，迟到响应不应更换工作区或覆盖输入', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayed = deferredResponse();
    renderRecoveryApp({
      abandonResponse: delayed.promise,
      status: { ...workspaceStatus, projects: [...workspaceStatus.projects, otherProject] },
    });
    await user.click(await openPendingBanner());
    const nav = await screen.findByRole('navigation', { name: 'Code 工作区与会话' });
    await user.click(within(nav).getByRole('button', { name: '在 其他工作区 新建会话' }));
    const input = await screen.findByLabelText('新会话任务输入框');
    await user.type(input, '用户正在编写的新任务');
    expect(screen.getByRole('button', { name: '选择工作区 其他工作区' })).toHaveAttribute('aria-pressed', 'true');

    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'reset_required',
      error: null,
      accountHash: null,
      checkedAt: null,
      handoffSummary: '旧会话接力摘要',
    })));
    expect(screen.getByLabelText('新会话任务输入框')).toHaveValue('用户正在编写的新任务');
    expect(screen.getByRole('button', { name: '选择工作区 其他工作区' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('请确认摘要后再发送')).not.toBeInTheDocument();
  });

  it('放弃已成功但没有摘要且旧消息读取失败时，保留会话并明确提示', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const requests = renderRecoveryApp({ messagesFail: true });
    await user.click(await screen.findByRole('button', { name: '放弃并新建' }));
    await waitFor(() => expect(requests.filter(({ url }) => url.includes('/messages')).length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByText(/读取旧会话摘要失败|无法读取.*摘要|无法.*摘要/)).toBeInTheDocument();
    expect(screen.queryByLabelText('新会话任务输入框')).not.toBeInTheDocument();
    expect(screen.queryByText('已打开新会话草稿')).not.toBeInTheDocument();
  });

  it('较早的恢复状态读取晚于 WebSocket 更新返回时，不覆盖已放弃状态', async () => {
    const delayed = deferredResponse();
    renderRecoveryApp({ recoveryResponse: delayed.promise });
    await screen.findByText(oldMessage.content);
    act(() => {
      emitWs?.({
        type: 'code.recovery.updated',
        timestamp: '2026-12-12T00:00:01.000Z',
        payload: { sessionId: session.id, status: 'reset_required', error: null, accountHash: null, checkedAt: '2026-12-12T00:00:01.000Z' },
      });
    });
    expect(await screen.findByText(/已放弃恢复/)).toBeInTheDocument();
    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'pending',
      error: null,
      accountHash: null,
      checkedAt: null,
    })));
    expect(screen.getByText(/已放弃恢复/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃并新建' })).not.toBeInTheDocument();
  });

  it('放弃操作成功后迟到的旧恢复读取，不应重新出现待恢复状态', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayed = deferredResponse();
    renderRecoveryApp({ recoveryResponse: delayed.promise, handoffSummary: '后端接力摘要' });
    await screen.findByText(oldMessage.content);
    act(() => {
      emitWs?.({
        type: 'code.recovery.updated',
        timestamp: '2026-12-12T00:00:01.000Z',
        payload: { sessionId: session.id, status: 'pending', error: null, accountHash: null, checkedAt: '2026-12-12T00:00:01.000Z' },
      });
    });
    await user.click(await screen.findByRole('button', { name: '放弃并新建' }));
    expect(await screen.findByLabelText('新会话任务输入框')).toHaveValue('后端接力摘要');
    const nav = screen.getByRole('navigation', { name: 'Code 工作区与会话' });
    await user.click(within(nav).getByRole('button', { name: /断线前的任务/ }));
    expect(await screen.findByText(/已放弃恢复/)).toBeInTheDocument();
    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'pending',
      error: null,
      accountHash: null,
      checkedAt: null,
    })));
    expect(screen.getByText(/已放弃恢复/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃并新建' })).not.toBeInTheDocument();
  });

  it('切到其他会话后放弃成功，返回原会话可主动新建并读取幂等接口的摘要', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayed = deferredResponse();
    let abandonCount = 0;
    const requests = renderRecoveryApp({
      sessions: [session, otherSession],
      abandonResponseFactory: () => {
        abandonCount += 1;
        if (abandonCount === 1) return delayed.promise;
        return Promise.resolve(json({
          sessionId: session.id,
          status: 'reset_required',
          error: null,
          accountHash: null,
          checkedAt: null,
          handoffSummary: '幂等接口返回的接力摘要',
        }));
      },
    });
    await user.click(await openPendingBanner());
    const nav = await screen.findByRole('navigation', { name: 'Code 工作区与会话' });
    await user.click(within(nav).getByRole('button', { name: /另一个会话/ }));
    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'reset_required',
      error: null,
      accountHash: null,
      checkedAt: null,
      handoffSummary: '第一次放弃时的摘要',
    })));
    await user.click(within(nav).getByRole('button', { name: /断线前的任务/ }));
    await user.click(await screen.findByRole('button', { name: '新建并带摘要' }));
    expect(await screen.findByLabelText('新会话任务输入框')).toHaveValue('幂等接口返回的接力摘要');
    expect(requests.filter(({ url }) => url.endsWith('/recovery/abandon'))).toHaveLength(2);
  });

  it('已放弃状态不自动消失，以保留新建并带摘要的入口', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(
      <CodeRecoveryBanner
        recovery={{ sessionId: session.id, status: 'reset_required', error: null, accountHash: null, checkedAt: null }}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText(/已放弃恢复/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(5000));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('放弃请求挂起期间切换到家人账号，旧响应不能携家人凭据读取主人会话或显示主人提示', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayed = deferredResponse();
    const requests = renderRecoveryApp({ abandonResponse: delayed.promise });
    await user.click(await openPendingBanner());
    await act(async () => {
      await switchAccount?.(envelopeOf({
        accessToken: 'family-token',
        refreshToken: 'family-refresh',
        user: { ...owner, id: 'family-user', username: 'family', displayName: '家人', role: 'family' },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('test-current-user')).toHaveTextContent('family-user'));

    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'reset_required',
      error: null,
      accountHash: null,
      checkedAt: null,
      handoffSummary: '主人原会话的接力摘要',
    })));
    expect(requests.filter(({ url, authorization }) =>
      url.includes(`/code/sessions/${session.id}/messages`) && authorization === 'Bearer family-token'
    )).toHaveLength(0);
    expect(screen.queryByText('已放弃恢复')).not.toBeInTheDocument();
    expect(screen.queryByText('主人原会话的接力摘要')).not.toBeInTheDocument();
  });

  it('重试恢复的旧 HTTP 响应晚于失败广播时，不应把失败态改回恢复中', async () => {
    const user = userEvent.setup();
    const delayed = deferredResponse();
    const requests = renderRecoveryApp({ retryResponse: delayed.promise });
    await user.click(await screen.findByRole('button', { name: '重试恢复' }));
    await waitFor(() => expect(requests.some(({ url }) => url.endsWith('/recovery/retry'))).toBe(true));
    act(() => {
      emitWs?.({
        type: 'code.recovery.updated',
        timestamp: '2026-12-12T00:00:02.000Z',
        payload: { sessionId: session.id, status: 'recovery_failed', error: '本次恢复失败', accountHash: null, checkedAt: '2026-12-12T00:00:02.000Z' },
      });
    });
    expect(await screen.findByText(/恢复失败：本次恢复失败/)).toBeInTheDocument();
    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'recovering',
      error: null,
      accountHash: null,
      checkedAt: '2026-12-12T00:00:01.000Z',
    })));
    expect(screen.getByText(/恢复失败：本次恢复失败/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试恢复' })).toBeEnabled();
    expect(screen.queryByText('正在恢复上次原生会话…')).not.toBeInTheDocument();
  });

  it('点击放弃后旧消息刚加载成功，接口缺摘要且后续消息读取失败时仍使用已加载摘要', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const delayedMessages = deferredResponse();
    const delayedAbandon = deferredResponse();
    let messagesCount = 0;
    renderRecoveryApp({
      abandonResponse: delayedAbandon.promise,
      messagesResponseFactory: () => {
        messagesCount += 1;
        if (messagesCount === 1) return delayedMessages.promise;
        return Promise.resolve(new Response(JSON.stringify({
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'failed', userMessage: '无法读取聊天记录' },
        }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
      },
    });
    await user.click(await screen.findByRole('button', { name: '放弃并新建' }));
    await act(async () => delayedMessages.resolve(json({ items: [oldMessage] })));
    expect(await screen.findByText(oldMessage.content)).toBeInTheDocument();

    await act(async () => delayedAbandon.resolve(json({
      sessionId: session.id,
      status: 'reset_required',
      error: null,
      accountHash: null,
      checkedAt: null,
    })));
    expect(await screen.findByLabelText('新会话任务输入框')).toHaveValue(oldMessage.content);
    expect(screen.queryByText(/读取旧会话摘要失败/)).not.toBeInTheDocument();
  });

  it('旧失败批次广播晚于新一轮恢复时，以当前状态接口为准保留恢复中', async () => {
    let backendStatus: 'pending' | 'recovering' = 'pending';
    const requests = renderRecoveryApp({
      recoveryResponseFactory: () => Promise.resolve(json({
        sessionId: session.id,
        status: backendStatus,
        error: null,
        accountHash: null,
        checkedAt: '2026-12-12T00:00:02.000Z',
      })),
    });
    expect(await screen.findByRole('button', { name: '重试恢复' })).toBeInTheDocument();
    const readsBefore = requests.filter(({ url }) => url.endsWith('/recovery')).length;
    // 另一端已认领新批次，旧失败通知随后才广播；事件时间不能作为批次顺序。
    backendStatus = 'recovering';
    act(() => emitWs?.({
      type: 'code.recovery.updated',
      timestamp: '2026-12-12T00:00:02.000Z',
      payload: { sessionId: session.id, status: 'recovering', error: null, accountHash: null, checkedAt: '2026-12-12T00:00:02.000Z' },
    }));
    expect(screen.getByText('正在恢复上次原生会话…')).toBeInTheDocument();
    act(() => emitWs?.({
      type: 'code.recovery.updated',
      timestamp: '2026-12-12T00:00:03.000Z',
      payload: { sessionId: session.id, status: 'recovery_failed', error: '旧批次失败', accountHash: null, checkedAt: '2026-12-12T00:00:03.000Z' },
    }));
    await waitFor(() => expect(screen.getByText('正在恢复上次原生会话…')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '重试恢复' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃并新建' })).not.toBeInTheDocument();
    expect(requests.filter(({ url }) => url.endsWith('/recovery')).length).toBeGreaterThan(readsBefore);
  });

  it('旧失败 HTTP 的时间戳晚于新恢复广播时，以当前状态接口为准', async () => {
    const user = userEvent.setup();
    const delayed = deferredResponse();
    let backendStatus: 'pending' | 'recovering' = 'pending';
    const requests = renderRecoveryApp({
      retryResponse: delayed.promise,
      recoveryResponseFactory: () => Promise.resolve(json({
        sessionId: session.id,
        status: backendStatus,
        error: null,
        accountHash: null,
        checkedAt: '2026-12-12T00:00:02.000Z',
      })),
    });
    await user.click(await screen.findByRole('button', { name: '重试恢复' }));
    const readsBefore = requests.filter(({ url }) => url.endsWith('/recovery')).length;
    backendStatus = 'recovering';
    act(() => emitWs?.({
      type: 'code.recovery.updated',
      timestamp: '2026-12-12T00:00:02.000Z',
      payload: { sessionId: session.id, status: 'recovering', error: null, accountHash: null, checkedAt: '2026-12-12T00:00:02.000Z' },
    }));
    expect(screen.getByText('正在恢复上次原生会话…')).toBeInTheDocument();
    // 旧批次在延迟写消息后构造 HTTP 响应，checkedAt 看似更晚。
    await act(async () => delayed.resolve(json({
      sessionId: session.id,
      status: 'recovery_failed',
      error: '旧批次失败',
      accountHash: null,
      checkedAt: '2026-12-12T00:00:03.000Z',
    })));
    await waitFor(() => expect(screen.getByText('正在恢复上次原生会话…')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '重试恢复' })).not.toBeInTheDocument();
    expect(screen.queryByText('恢复失败，请查看提示')).not.toBeInTheDocument();
    expect(requests.filter(({ url }) => url.endsWith('/recovery')).length).toBeGreaterThan(readsBefore);
  });
});
