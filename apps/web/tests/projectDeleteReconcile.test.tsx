/**
 * R8-BIZ-5 前端回归：项目删除结果对账、未确认续查入口与跨账号/切服隔离。
 * 覆盖断网/502/504/不完整 200 的 GET 对账、明确 4xx 不伪装成功、三态区分（未删除 / 待 Worker 清理 / 已完全确认）
 * 以及切账号、切服后旧删除与旧对账迟到响应零写入、旧续查入口清除。
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import * as apiModule from '../src/lib/api';
import type { ApiHooks } from '../src/lib/api';

const { ApiClientError, getApiBaseGeneration, getApiBaseUrl, NBotApiClient, setApiBaseUrl } = apiModule;
/** 基线尚不存在该错误类，按运行期读取以便先红后绿在同一测试文件上真实复现行为差异。 */
const ProjectDeleteUnconfirmedError = (apiModule as unknown as {
  ProjectDeleteUnconfirmedError?: new (...args: never[]) => Error;
}).ProjectDeleteUnconfirmedError;

const ownerA: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner_a', displayName: '主人甲', role: 'owner', status: 'active', avatarColor: 'slate',
};
const ownerB: UserSummary = {
  id: '33333333-3333-3333-3333-333333333333',
  username: 'owner_b', displayName: '主人乙', role: 'owner', status: 'active', avatarColor: 'blue',
};
const project: AuthorizedProjectDto = {
  id: 'project-reconcile-1', workerNodeId: 'node-1', name: '核对项目',
  absPath: 'D:/repos/reconcile', activeSessionCount: 1, createdAt: '2026-12-01T00:00:00.000Z',
};
const projectB: AuthorizedProjectDto = {
  id: 'project-reconcile-b', workerNodeId: 'node-1', name: '新账号项目',
  absPath: 'D:/repos/reconcile-b', activeSessionCount: 0, createdAt: '2026-12-02T00:00:00.000Z',
};
const session: CodeSessionDto = {
  id: 'session-1', projectId: project.id, projectName: project.name,
  projectAbsPath: project.absPath, agentId: 'codex', title: '核对会话',
  activeWorkflowSkill: 'auto', status: 'idle', externalSessionRef: null,
  permissionMode: 'full', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const status: CodeWorkspaceStatusDto = {
  online: true, nodeId: 'node-1', nodeKey: 'primary-pc', hostname: 'HOST',
  platform: 'win32', lastSeenAt: null, pendingApprovalsCount: 0,
  agents: {
    codex: { id: 'codex', name: 'Codex', ready: true, transport: 'acp' },
    claude: { id: 'claude', name: 'Claude', ready: true, transport: 'acp' },
    cursor: { id: 'cursor', name: 'Cursor', ready: true, transport: 'acp' },
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: true, transport: 'acp' },
    agy: { id: 'agy', name: 'agy', ready: true, transport: 'acp' },
    dsh: { id: 'dsh', name: 'dsh', ready: true, transport: 'acp' },
    opencode: { id: 'opencode', name: 'OpenCode', ready: true, transport: 'acp' },
  },
  projects: [project],
};

function json(data: unknown, statusCode = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: statusCode,
    headers: { 'content-type': 'application/json' },
  });
}

function apiError(statusCode: number, body: { code: string; message: string; userMessage: string }): Response {
  return new Response(JSON.stringify({ ok: false, error: body }), {
    status: statusCode,
    headers: { 'content-type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/* ---------------- 最小 IndexedDB 替身：仅用于真实登录/退出/切服流程 ---------------- */

const fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};

function resetFakeIdb() {
  for (const store of Object.values(fakeIdbStores)) store.clear();
}

function installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in fakeIdbStores)) fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) fakeIdbStores[name] = new Map(draft[name]!);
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

/* ---------------- ApiClient 级测试支撑 ---------------- */

function makeApiClient() {
  const state = { token: 'api-token-a', loginInstanceId: 'login-api-a', userId: ownerA.id };
  const hooks: ApiHooks = {
    getAccessToken: () => state.token,
    getRefreshToken: () => null,
    getSessionGeneration: () => 1,
    getCredentialOwnership: () => ({
      apiBase: getApiBaseUrl(),
      serviceGeneration: getApiBaseGeneration(),
      sessionGeneration: 1,
      token: state.token,
      refreshToken: null,
      loginInstanceId: state.loginInstanceId,
      userId: state.userId,
      role: 'owner',
      sid: null,
      dataEpoch: null,
      credentialRevision: 1,
    }),
  };
  return { client: new NBotApiClient(hooks), state };
}

/* ---------------- App 级测试支撑 ---------------- */

type DeleteHandler = (attempt: number, token: string | null) => Response | Promise<Response> | undefined;
type RevocationHandler = (attempt: number, token: string | null) => Response | Promise<Response> | undefined;

function isUnconfirmedError(error: unknown): boolean {
  return ProjectDeleteUnconfirmedError !== undefined && error instanceof ProjectDeleteUnconfirmedError;
}

function expectUnconfirmedError(error: unknown, expected: Record<string, unknown>) {
  expect(isUnconfirmedError(error)).toBe(true);
  expect(error).toMatchObject({ status: 0, ...expected });
}

function installServer(options: {
  projectsByToken?: Record<string, AuthorizedProjectDto[]>;
  sessionsByToken?: Record<string, CodeSessionDto[]>;
} = {}) {
  let deleted = false;
  let deleteHandler: DeleteHandler | undefined;
  let revocationHandler: RevocationHandler | undefined;
  let deleteCalls = 0;
  let revocationCalls = 0;
  const calls: Array<{ url: string; method: string; token: string | null }> = [];
  const stateByToken = new Map<string, { projects: AuthorizedProjectDto[]; sessions: CodeSessionDto[] }>();
  for (const [token, projects] of Object.entries(options.projectsByToken ?? {})) {
    stateByToken.set(token, { projects, sessions: options.sessionsByToken?.[token] ?? [] });
  }
  const tokenOf = (init?: RequestInit) => {
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    const raw = headers.get('authorization') ?? '';
    return /^Bearer\s+/i.test(raw) ? raw.replace(/^Bearer\s+/i, '') : null;
  };
  const projectsFor = (token: string | null) =>
    stateByToken.get(token ?? '')?.projects ?? (deleted ? [] : [project]);
  const sessionsFor = (token: string | null) =>
    stateByToken.get(token ?? '')?.sessions ?? (deleted ? [] : [session]);
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const token = tokenOf(init);
    calls.push({ url, method, token });
    if (url.endsWith(`/projects/${project.id}`) && method === 'DELETE') {
      deleteCalls += 1;
      const custom = deleteHandler?.(deleteCalls, token);
      if (custom !== undefined) return await custom;
      deleted = true;
      return json({ deletedId: project.id });
    }
    if (url.endsWith(`/projects/${project.id}/revocation`) && method === 'GET') {
      revocationCalls += 1;
      const custom = revocationHandler?.(revocationCalls, token);
      if (custom !== undefined) return await custom;
      return json({ deleted, workerCleanupPending: deleted });
    }
    if (url.endsWith('/code/status')) return json({ ...status, projects: projectsFor(token) });
    if (url.includes('/code/workflows')) {
      return json({ sourcePath: 'coding_flow', bundleVersion: 'test', skills: BUILTIN_WORKFLOW_SKILLS, refreshedAt: null });
    }
    if (url.includes('/code/sessions') && !url.includes('/session-1/')) {
      return json({ items: sessionsFor(token) });
    }
    if (url.endsWith('/recovery')) return json({ sessionId: session.id, status: 'none' });
    return json({ items: [] });
  });
  return {
    fetchMock,
    calls,
    get deleteCalls() { return deleteCalls; },
    get revocationCalls() { return revocationCalls; },
    onDelete(handler: DeleteHandler) { deleteHandler = handler; },
    onRevocation(handler: RevocationHandler) { revocationHandler = handler; },
    markDeleted() { deleted = true; },
    revocationRequests() {
      return calls.filter((call) => call.url.includes(`/projects/${project.id}/revocation`));
    },
  };
}

function AuthProbe({ onAuth }: { onAuth: (value: ReturnType<typeof useAuth>) => void }) {
  const auth = useAuth();
  onAuth(auth);
  return null;
}

let loginSeq = 0;

function renderApp(options: { user?: UserSummary; token?: string; loginInstanceId?: string; withProbe?: boolean } = {}) {
  let auth: ReturnType<typeof useAuth> | null = null;
  const user = options.user ?? ownerA;
  const view = render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: options.token ?? 'token-a',
        refreshToken: 'refresh-a',
        user,
        loginInstanceId: options.loginInstanceId ?? `login-reconcile-${++loginSeq}`,
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <AppContent initialPath="/code" />
      {options.withProbe && <AuthProbe onAuth={(value) => { auth = value; }} />}
    </AuthProvider>
  );
  return { view, getAuth: () => auth };
}

function makeAccessToken(user: UserSummary, sid: string, dataEpoch: string): string {
  const encode = (value: object) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({ sub: user.id, role: user.role, tv: 1, sid, ep: dataEpoch });
  return `${header}.${payload}.signature`;
}

async function removeWorkspaceFromMenu(
  user: ReturnType<typeof userEvent.setup>,
  menuName = '核对项目 工作区菜单'
) {
  await user.click(await screen.findByRole('button', { name: menuName }));
  await user.click(screen.getByText('取消授权工作区'));
}

function deleteBanner(): HTMLElement | null {
  return screen.queryByRole('region', { name: '工作区删除核对' });
}

beforeAll(() => {
  installFakeIdb();
});

beforeEach(() => {
  resetFakeIdb();
  window.localStorage.clear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetFakeIdb();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/* ================================ ApiClient 层 ================================ */

describe('R8-BIZ-5 项目删除对账（ApiClient）', () => {
  it('502 且服务端实际已删：走 GET 对账后确认为已删除', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'DELETE') return new Response('<html>bad gateway</html>', { status: 502 });
      if (url.endsWith('/api/v1/code/projects/project-x/revocation')) {
        return json({ deleted: true, workerCleanupPending: false });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const { client } = makeApiClient();
    await expect(client.deleteAuthorizedProject('project-x')).resolves.toEqual({ deletedId: 'project-x' });
    expect(calls).toEqual([
      'DELETE /api/v1/code/projects/project-x',
      'GET /api/v1/code/projects/project-x/revocation',
    ]);
  });

  it('504 后对账返回已删除但 Worker 清理待确认：保留 workerCleanupPending', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'DELETE') return new Response('gateway timeout', { status: 504 });
      return json({ deleted: true, workerCleanupPending: true });
    });
    const { client } = makeApiClient();
    await expect(client.deleteAuthorizedProject('project-x')).resolves.toEqual({
      deletedId: 'project-x', workerCleanupPending: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe('GET /api/v1/code/projects/project-x/revocation');
  });

  it.each([
    ['缺少 deletedId', {}],
    ['空 deletedId', { deletedId: '   ' }],
    ['deletedId 不匹配', { deletedId: 'other-project' }],
    ['workerCleanupPending 非布尔', { deletedId: 'project-x', workerCleanupPending: 'true' }],
  ])('200 成功包%s：走 GET 对账后才确认成功', async (_label, payload) => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'DELETE') return json(payload);
      return json({ deleted: true, workerCleanupPending: false });
    });
    const { client } = makeApiClient();
    await expect(client.deleteAuthorizedProject('project-x')).resolves.toEqual({ deletedId: 'project-x' });
    expect(calls).toEqual([
      'DELETE /api/v1/code/projects/project-x',
      'GET /api/v1/code/projects/project-x/revocation',
    ]);
  });

  it('200 成功包缺少 deletedId 且对账为未删除：抛出明确的未删除错误', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      calls += 1;
      if ((init?.method ?? 'GET') === 'DELETE') return json({});
      return json({ deleted: false, workerCleanupPending: false });
    });
    const { client } = makeApiClient();
    const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
    expectUnconfirmedError(error, {
      projectId: 'project-x', deleted: false, workerCleanupPending: false,
      userMessage: '项目仍在工作区列表中，尚未确认删除，可重新核对删除结果或重试删除',
    });
    expect(calls).toBe(2);
  });

  it.each([400, 401, 403, 404, 409, 500])('明确失败 %s：原样上抛且绝不发起 GET 对账', async (statusCode) => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return apiError(statusCode, { code: 'EXPLICIT_ERROR', message: 'rejected', userMessage: '明确拒绝' });
    });
    const { client } = makeApiClient();
    const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(isUnconfirmedError(error)).toBe(false);
    expect(error).toMatchObject({ status: statusCode, userMessage: '明确拒绝' });
    expect(calls).toEqual(['DELETE /api/v1/code/projects/project-x']);
  });

  it('断网 status 0 且对账未删除：返回明确未删除状态并保留清理标记', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      calls += 1;
      if ((init?.method ?? 'GET') === 'DELETE') throw new TypeError('Failed to fetch');
      return json({ deleted: false, workerCleanupPending: true });
    });
    const { client } = makeApiClient();
    const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
    expectUnconfirmedError(error, { deleted: false, workerCleanupPending: true });
    expect(calls).toBe(2);
  });

  it('可能已提交但 GET 对账失败或响应畸形：记为结果未知而非伪装成功', async () => {
    for (const getResponse of [
      () => apiError(500, { code: 'INTERNAL_ERROR', message: 'boom', userMessage: '服务暂时不可用' }),
      () => json({ deleted: 'yes', workerCleanupPending: false }),
      () => json({ deleted: true }),
    ]) {
      const calls: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${String(input)}`);
        if (method === 'DELETE') return new Response('bad gateway', { status: 502 });
        return getResponse();
      });
      const { client } = makeApiClient();
      const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
      expectUnconfirmedError(error, { deleted: null, workerCleanupPending: null });
      expect(calls).toHaveLength(2);
      vi.restoreAllMocks();
    }
  });

  it('对账 GET 返回 401/403 时原样上抛权限错误，不降级为未确认', async () => {
    for (const statusCode of [401, 403]) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        if ((init?.method ?? 'GET') === 'DELETE') return new Response('bad gateway', { status: 502 });
        return apiError(statusCode, { code: 'FORBIDDEN', message: 'denied', userMessage: '没有权限查看结果' });
      });
      const { client } = makeApiClient();
      const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiClientError);
      expect(isUnconfirmedError(error)).toBe(false);
      expect(error).toMatchObject({ status: statusCode, userMessage: '没有权限查看结果' });
      vi.restoreAllMocks();
    }
  });

  it('删除期间切账号：绝不以新账号身份发起 GET 对账', async () => {
    const ctx = makeApiClient();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      // 同服务切换账号（新令牌/新登录/新账号），原删除结果归属旧账号。
      ctx.state.token = 'api-token-b';
      ctx.state.loginInstanceId = 'login-api-b';
      ctx.state.userId = ownerB.id;
      return new Response('bad gateway', { status: 502 });
    });
    const error = await ctx.client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
    expectUnconfirmedError(error, { deleted: null, workerCleanupPending: null });
    expect(calls).toBe(1);
  });

  it('删除期间切服：抛出 SERVICE_CHANGED，不向新服务查询旧项目', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, _init) => {
      calls.push(String(input));
      setApiBaseUrl('http://svc-b.r8.test');
      return new Response('bad gateway', { status: 502 });
    });
    const { client } = makeApiClient();
    const error = await client.deleteAuthorizedProject('project-x').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 0, code: 'SERVICE_CHANGED' });
    expect(calls).toEqual(['/api/v1/code/projects/project-x']);
  });
});

/* ================================ App 层 ================================ */

describe('R8-BIZ-5 项目删除界面与续查', () => {
  it('200 成功包缺少 deletedId 时经 GET 对账确认为已删除并移除工作区', async () => {
    const backend = installServer();
    backend.onDelete(() => json({}));
    backend.onRevocation(() => {
      backend.markDeleted();
      return json({ deleted: true, workerCleanupPending: false });
    });
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('已取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());
    expect(backend.deleteCalls).toBe(1);
    expect(backend.revocationCalls).toBe(1);
    expect(deleteBanner()).toBeNull();
  });

  it('502 且服务端实际已删：经 GET 对账恢复成功并移除工作区', async () => {
    const backend = installServer();
    backend.onDelete(() => new Response('<html>bad gateway</html>', { status: 502 }));
    backend.onRevocation(() => {
      backend.markDeleted();
      return json({ deleted: true, workerCleanupPending: false });
    });
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('已取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());
    expect(backend.revocationCalls).toBe(1);
    expect(deleteBanner()).toBeNull();
  });

  it('504 后对账确认已删除但清理待确认：展示待清理续查入口，再核对完全确认后清除', async () => {
    const backend = installServer();
    backend.onDelete(() => new Response('gateway timeout', { status: 504 }));
    backend.onRevocation((attempt) => {
      backend.markDeleted();
      return attempt === 1
        ? json({ deleted: true, workerCleanupPending: true })
        : json({ deleted: true, workerCleanupPending: false });
    });
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('已撤销授权，等待主力电脑确认停止和清理')).toBeInTheDocument();
    const banner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(banner).getByText(/已撤销授权工作区「核对项目」/)).toBeInTheDocument();
    expect(within(banner).queryByRole('button', { name: '重新删除' })).toBeNull();
    await user.click(within(banner).getByRole('button', { name: '重新核对删除结果' }));
    expect(await screen.findByText('已确认取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(deleteBanner()).toBeNull());
    expect(backend.deleteCalls).toBe(1);
    expect(backend.revocationCalls).toBe(2);
  });

  it('首次 GET 对账失败：保留未确认续查入口，点击重新核对依次经过待清理与完全确认', async () => {
    const backend = installServer();
    backend.onDelete(() => new Response('bad gateway', { status: 502 }));
    backend.onRevocation((attempt) => {
      if (attempt === 1) return apiError(500, { code: 'INTERNAL_ERROR', message: 'boom', userMessage: '服务暂时不可用' });
      backend.markDeleted();
      return attempt === 2
        ? json({ deleted: true, workerCleanupPending: true })
        : json({ deleted: true, workerCleanupPending: false });
    });
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('等待确认撤权结果')).toBeInTheDocument();
    expect(screen.queryByText('取消授权失败')).toBeNull();
    const firstBanner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(firstBanner).getByText(/暂时无法确认工作区「核对项目」是否已删除/)).toBeInTheDocument();
    expect(within(firstBanner).getByText(/暂时无法确认删除结果，请稍后重新核对/)).toBeInTheDocument();
    expect(within(firstBanner).getByRole('button', { name: '重新核对删除结果' })).toBeInTheDocument();

    await user.click(within(firstBanner).getByRole('button', { name: '重新核对删除结果' }));
    expect(await screen.findByText('已确认取消授权，仍在等待主力电脑确认停止和清理')).toBeInTheDocument();
    const secondBanner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(secondBanner).getByText(/已撤销授权工作区「核对项目」/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());

    await user.click(within(secondBanner).getByRole('button', { name: '重新核对删除结果' }));
    expect(await screen.findByText('已确认取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(deleteBanner()).toBeNull());
    expect(backend.revocationCalls).toBe(3);
  });

  it('首次对账未删除：项目留在列表并保留重新删除，重删后区分 workerCleanupPending', async () => {
    const backend = installServer();
    backend.onDelete((attempt) => {
      if (attempt === 1) return new Response('bad gateway', { status: 502 });
      backend.markDeleted();
      return json({ deletedId: project.id, workerCleanupPending: true });
    });
    backend.onRevocation((attempt) => {
      if (attempt === 1) return json({ deleted: false, workerCleanupPending: false });
      backend.markDeleted();
      return json({ deleted: true, workerCleanupPending: false });
    });
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('等待确认撤权结果')).toBeInTheDocument();
    expect(screen.queryByText('取消授权失败')).toBeNull();
    const banner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(banner).getByText(/工作区「核对项目」尚未删除，项目仍在工作区列表中/)).toBeInTheDocument();
    expect(within(banner).getByRole('button', { name: '重新核对删除结果' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '核对项目 工作区菜单' })).toBeInTheDocument();

    await user.click(within(banner).getByRole('button', { name: '重新删除' }));
    expect(await screen.findByText('已撤销授权，等待主力电脑确认停止和清理')).toBeInTheDocument();
    const pendingBanner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(pendingBanner).getByText(/已撤销授权工作区「核对项目」/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());

    await user.click(within(pendingBanner).getByRole('button', { name: '重新核对删除结果' }));
    expect(await screen.findByText('已确认取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(deleteBanner()).toBeNull());
    expect(backend.deleteCalls).toBe(2);
    expect(backend.revocationCalls).toBe(2);
  });

  it('直接返回 200 workerCleanupPending=true：区分待清理状态并提供续查', async () => {
    const backend = installServer();
    backend.onDelete(() => {
      backend.markDeleted();
      return json({ deletedId: project.id, workerCleanupPending: true });
    });
    backend.onRevocation(() => json({ deleted: true, workerCleanupPending: false }));
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('已撤销授权，等待主力电脑确认停止和清理')).toBeInTheDocument();
    const banner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    expect(within(banner).getByText(/已撤销授权工作区「核对项目」/)).toBeInTheDocument();
    await user.click(within(banner).getByRole('button', { name: '重新核对删除结果' }));
    expect(await screen.findByText('已确认取消授权工作区')).toBeInTheDocument();
    await waitFor(() => expect(deleteBanner()).toBeNull());
    expect(backend.deleteCalls).toBe(1);
    expect(backend.revocationCalls).toBe(1);
  });

  it('403 明确权限错误：直接提示取消授权失败，不伪装成功也不发起对账', async () => {
    const backend = installServer();
    backend.onDelete(() => apiError(403, { code: 'FORBIDDEN', message: 'owner only', userMessage: '没有权限取消该工作区' }));
    const user = userEvent.setup();
    renderApp();
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('取消授权失败')).toBeInTheDocument();
    expect(screen.getByText('没有权限取消该工作区')).toBeInTheDocument();
    expect(screen.queryByText('已取消授权工作区')).toBeNull();
    expect(screen.queryByText('等待确认撤权结果')).toBeNull();
    expect(deleteBanner()).toBeNull();
    expect(backend.deleteCalls).toBe(1);
    expect(backend.revocationCalls).toBe(0);
    expect(screen.getByRole('button', { name: '核对项目 工作区菜单' })).toBeInTheDocument();
  });

  it('切账号后旧删除迟到响应零写入、旧续查入口清除，不影响新账号工作区', async () => {
    const tokenB = makeAccessToken(ownerB, 'sid-account-b', 'epoch-account-b');
    const backend = installServer({
      projectsByToken: { 'token-a': [project], [tokenB]: [projectB] },
      sessionsByToken: { 'token-a': [session], [tokenB]: [] },
    });
    const heldDelete = deferred<Response>();
    backend.onDelete((attempt) => (attempt === 1 ? heldDelete.promise : undefined));
    const user = userEvent.setup();
    const app = renderApp({ token: 'token-a', loginInstanceId: 'login-switch-account-a', withProbe: true });
    await removeWorkspaceFromMenu(user);
    await waitFor(() => expect(backend.deleteCalls).toBe(1));

    // 退出甲并登录乙；旧删除请求仍悬挂。
    act(() => { app.getAuth()!.logout(); });
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    await act(async () => {
      const ok = await app.getAuth()!.setSession({
        kind: 'login',
        auth: { user: ownerB, accessToken: tokenB, refreshToken: 'refresh-b' },
        origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
      });
      expect(ok).toBe(true);
    });
    expect(await screen.findByRole('button', { name: '新账号项目 工作区菜单' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull();

    // 释放旧账号删除响应：不得发起对账、不得写入新账号状态。
    await act(async () => {
      heldDelete.resolve(new Response('bad gateway', { status: 502 }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(backend.revocationCalls).toBe(0);
    expect(deleteBanner()).toBeNull();
    expect(screen.queryByText('等待确认撤权结果')).toBeNull();
    expect(screen.queryByText('取消授权失败')).toBeNull();
    expect(screen.queryByText('已取消授权工作区')).toBeNull();
    expect(screen.getByRole('button', { name: '新账号项目 工作区菜单' })).toBeInTheDocument();
  });

  it('切服后旧续查响应零写入、旧续查入口随身份切换清除', async () => {
    const backend = installServer();
    backend.onDelete(() => new Response('bad gateway', { status: 502 }));
    const heldRecheck = deferred<Response>();
    backend.onRevocation((attempt) => {
      if (attempt === 1) {
        backend.markDeleted();
        return json({ deleted: true, workerCleanupPending: true });
      }
      return heldRecheck.promise;
    });
    const user = userEvent.setup();
    const app = renderApp({ loginInstanceId: 'login-switch-service-a', withProbe: true });
    await removeWorkspaceFromMenu(user);
    expect(await screen.findByText('已撤销授权，等待主力电脑确认停止和清理')).toBeInTheDocument();
    const banner = await waitFor(() => {
      const region = deleteBanner();
      expect(region).not.toBeNull();
      return region!;
    });
    await user.click(within(banner).getByRole('button', { name: '重新核对删除结果' }));
    await waitFor(() => expect(backend.revocationCalls).toBe(2));

    await act(async () => {
      const switched = await app.getAuth()!.switchServiceBase('http://svc-b.r8.test');
      expect(switched?.apiBase).toBe('http://svc-b.r8.test');
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: '核对项目 工作区菜单' })).toBeNull());
    await waitFor(() => expect(deleteBanner()).toBeNull());

    await act(async () => {
      heldRecheck.resolve(json({ deleted: true, workerCleanupPending: false }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(deleteBanner()).toBeNull();
    expect(screen.queryByText('已确认取消授权工作区')).toBeNull();
    expect(backend.calls.filter((call) => call.url.includes('/revocation'))).toHaveLength(2);
    expect(backend.calls.filter((call) => call.url.startsWith('http://svc-b.r8.test')).filter(
      (call) => call.url.includes('/projects/')
    )).toHaveLength(0);
  });
});
