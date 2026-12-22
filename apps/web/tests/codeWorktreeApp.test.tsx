import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeSessionDto,
  type CodeWorktreeStatusDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider } from '../src/context/AuthContext';

const owner: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner', displayName: '主人', role: 'owner', status: 'active',
  avatarColor: 'slate',
};
const project: AuthorizedProjectDto = {
  id: 'project-1', workerNodeId: 'node-1', name: '测试项目',
  absPath: 'D:/repos/demo', activeSessionCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const session: CodeSessionDto = {
  id: 'session-1', projectId: project.id, projectName: project.name,
  projectAbsPath: project.absPath, agentId: 'codex', title: '隔离会话',
  activeWorkflowSkill: 'auto', status: 'idle', externalSessionRef: null,
  permissionMode: 'full', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const worktree: CodeWorktreeStatusDto = {
  sessionId: session.id, status: 'ready', path: 'D:/nbot/worktrees/session-1',
  branch: 'nbot/session-1', baseRef: 'abc', baseBranch: 'main', keep: false,
  dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [],
  conflictFiles: [], mergeCommit: null, error: null, checkedAt: null,
};

function json(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
}

function installServer(options: { failKeep?: boolean; initialKeep?: boolean; revokeAfterTimeout?: boolean } = {}) {
  let current = { ...worktree, keep: options.initialKeep ?? false };
  let resolveKeep: (() => void) | undefined;
  let holdNextRead = false;
  let resolveRead: (() => void) | undefined;
  let revoked = false;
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
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith(`/projects/${project.id}`) && method === 'DELETE' && options.revokeAfterTimeout !== undefined) {
      revoked = options.revokeAfterTimeout;
      throw new DOMException('response lost', 'AbortError');
    }
    if (url.endsWith(`/projects/${project.id}/revocation`)) return json({ deleted: revoked, workerCleanupPending: revoked });
    if (url.endsWith('/worktree/keep') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { keep: boolean };
      if (options.failKeep) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: 'request failed', userMessage: '无法保留，请稍后重试' },
        }), { status: 500 });
      }
      if (body.keep) {
        // 保留请求悬起时检查合并和清理无法越过持久化。
        return new Promise<Response>((resolve) => {
          resolveKeep = () => {
            current = { ...current, keep: true };
            resolve(json({ keep: true, worktree: current }));
          };
        });
      }
      current = { ...current, keep: false };
      return json({ keep: false, worktree: current });
    }
    if (url.endsWith('/worktree/cleanup') && method === 'POST') {
      return json({ removed: true, kept: false, reasons: [], worktree: { ...current, status: 'removed' } });
    }
    if (url.endsWith('/worktree')) {
      if (holdNextRead) {
        holdNextRead = false;
        const snapshot = { ...current };
        return new Promise<Response>((resolve) => {
          resolveRead = () => resolve(json(snapshot));
        });
      }
      return json(current);
    }
    if (url.endsWith('/code/status')) return json({ ...status, projects: revoked ? [] : status.projects });
    if (url.includes('/code/workflows')) {
      return json({ sourcePath: 'coding_flow', bundleVersion: 'test', skills: BUILTIN_WORKFLOW_SKILLS, refreshedAt: null });
    }
    if (url.includes('/code/sessions') && !url.includes('/session-1/')) return json({ items: revoked ? [] : [session] });
    if (url.endsWith('/recovery')) return json({ sessionId: session.id, status: 'none' });
    return json({ items: [] });
  });
  return {
    fetchMock,
    finishKeep: () => resolveKeep?.(),
    holdNextRead: () => { holdNextRead = true; },
    finishRead: () => resolveRead?.(),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('隔离目录与真实 App 接线', () => {
  it.each([true, false])('撤权响应超时后按 Hub 查询结果更新页面（已删除=%s）', async (deleted) => {
    const user = userEvent.setup();
    const server = installServer({ revokeAfterTimeout: deleted });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(
      <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'test-token', refreshToken: 'r', user: owner, loginInstanceId: 'login-codeworktreeapp-1', credentialRevision: 1, sid: null, dataEpoch: null }}>
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    await user.click(await screen.findByRole('button', { name: '测试项目 工作区菜单' }));
    await user.click(screen.getByText('取消授权工作区'));
    expect(await screen.findByText(deleted ? '已撤销授权，等待主力电脑确认停止和清理' : '等待确认撤权结果')).toBeInTheDocument();
    expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith(`/projects/${project.id}/revocation`))).toHaveLength(1);
    expect(screen.queryByText('取消授权失败')).toBeNull();
    if (deleted) expect(screen.queryByText('隔离会话')).toBeNull();
  });

  it('保留落库前禁止合并与清理，取消保留后清理必须经过确认', async () => {
    const user = userEvent.setup();
    const server = installServer();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(
      <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'test-token', refreshToken: 'r', user: owner, loginInstanceId: 'login-codeworktreeapp-2', credentialRevision: 1, sid: null, dataEpoch: null }}>
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const panel = await screen.findByRole('region', { name: '隔离工作树' });
    await user.click(within(panel).getByRole('button', { name: '保留' }));
    await waitFor(() => expect(server.fetchMock.mock.calls.some(([url]) => String(url).endsWith('/worktree/keep'))).toBe(true));
    expect(within(panel).getByRole('button', { name: '合并回主分支' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: '清理 worktree' })).toBeDisabled();
    expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/worktree/keep'))[0]?.[1]?.body).toBe('{"keep":true}');

    await act(async () => server.finishKeep());
    expect(await within(panel).findByText('已保留（合并后不自动清理）')).toBeInTheDocument();
    await waitFor(() => expect(within(panel).getByRole('button', { name: '刷新' })).toBeEnabled());
    const previousReads = server.fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/worktree') && !init?.method
    ).length;
    await user.click(within(panel).getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(server.fetchMock.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/worktree') && !init?.method
    ).length).toBeGreaterThan(previousReads));
    expect(within(panel).getByText('已保留（合并后不自动清理）')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '取消保留' }));
    await waitFor(() => expect(within(panel).getByRole('button', { name: '保留' })).toBeEnabled());
    expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/worktree/keep'))[1]?.[1]?.body).toBe('{"keep":false}');

    await user.click(within(panel).getByRole('button', { name: '清理 worktree' }));
    expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/worktree/cleanup'))).toHaveLength(0);
    confirm.mockReturnValue(true);
    await user.click(within(panel).getByRole('button', { name: '清理 worktree' }));
    await waitFor(() => expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/worktree/cleanup'))).toHaveLength(1));
    expect(server.fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/worktree/cleanup'))[0]?.[1]?.body).toBe('{"confirmed":true}');
  });

  it('保留请求失败时提示原因并保留原状态，可再次操作', async () => {
    const user = userEvent.setup();
    installServer({ failKeep: true });
    render(
      <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'test-token', refreshToken: 'r', user: owner, loginInstanceId: 'login-codeworktreeapp-3', credentialRevision: 1, sid: null, dataEpoch: null }}>
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const panel = await screen.findByRole('region', { name: '隔离工作树' });
    await user.click(within(panel).getByRole('button', { name: '保留' }));
    expect(await screen.findByText('无法保留，请稍后重试')).toBeInTheDocument();
    expect(within(panel).queryByText('已保留（合并后不自动清理）')).not.toBeInTheDocument();
    await waitFor(() => expect(within(panel).getByRole('button', { name: '保留' })).toBeEnabled());
  });

  it('旧刷新结果晚于取消保留到达时，不应覆盖已更新的保留状态', async () => {
    const user = userEvent.setup();
    const server = installServer({ initialKeep: true });
    render(
      <AuthProvider disableAutoWs initialSession={{ apiBase: '', accessToken: 'test-token', refreshToken: 'r', user: owner, loginInstanceId: 'login-codeworktreeapp-4', credentialRevision: 1, sid: null, dataEpoch: null }}>
        <AppContent initialPath="/code" />
      </AuthProvider>
    );
    const panel = await screen.findByRole('region', { name: '隔离工作树' });
    expect(within(panel).getByText('已保留（合并后不自动清理）')).toBeInTheDocument();
    server.holdNextRead();
    await user.click(within(panel).getByRole('button', { name: '刷新' }));
    await user.click(within(panel).getByRole('button', { name: '取消保留' }));
    await waitFor(() => expect(within(panel).getByRole('button', { name: '保留' })).toBeEnabled());
    await act(async () => server.finishRead());
    expect(within(panel).getByRole('button', { name: '保留' })).toBeEnabled();
    expect(within(panel).queryByText('已保留（合并后不自动清理）')).not.toBeInTheDocument();
  });
});
