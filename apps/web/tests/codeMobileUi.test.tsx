import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeApprovalDto,
  type CodeSessionDto,
  type CodeSessionStateDto,
  type CodeSessionContext,
  type CodeRecoveryDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider } from '../src/context/AuthContext';

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const demoProject: AuthorizedProjectDto = {
  id: 'proj-demo',
  workerNodeId: 'node-1',
  name: 'demo-repo',
  absPath: 'D:/repos/demo-repo',
  activeSessionCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
};

const cleanProject: AuthorizedProjectDto = {
  id: 'proj-clean',
  workerNodeId: 'node-1',
  name: 'clean-repo',
  absPath: 'D:/repos/clean-repo',
  activeSessionCount: 0,
  createdAt: '2026-12-02T00:00:00.000Z',
};

const demoSession: CodeSessionDto = {
  id: 'sess-demo-1',
  projectId: demoProject.id,
  projectName: demoProject.name,
  projectAbsPath: demoProject.absPath,
  agentId: 'codex',
  title: 'demo-repo · 修复登录接口',
  activeWorkflowSkill: 'auto',
  status: 'idle',
  externalSessionRef: null,
  permissionMode: 'full',
  modelId: null,
  reasoningEffort: null,
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
};

function makeStatus(
  overrides: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  return {
    online: true,
    nodeId: 'node-1',
    nodeKey: 'primary-pc',
    hostname: 'OWNER-WORKSTATION',
    platform: 'win32',
    lastSeenAt: new Date().toISOString(),
    pendingApprovalsCount: 0,
    agents: {
      codex: {
        id: 'codex',
        name: 'Codex',
        ready: true,
        version: '1.0',
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      claude: {
        id: 'claude',
        name: 'Claude Code',
        ready: true,
        version: '2.0',
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      cursor: {
        id: 'cursor',
        name: 'Cursor',
        ready: false,
        reason: '未登录',
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      workbuddy: {
        id: 'workbuddy',
        name: 'WorkBuddy',
        ready: false,
        reason: '未安装',
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      agy: {
        id: 'agy',
        name: 'agy',
        ready: true,
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      dsh: {
        id: 'dsh',
        name: 'dsh',
        ready: true,
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
      opencode: {
        id: 'opencode',
        name: 'OpenCode',
        ready: true,
        version: '2.4.5',
        transport: 'acp',
        models: [],
        reasoningEfforts: [],
      },
    },
    projects: [demoProject, cleanProject],
    ...overrides,
  };
}

function makeApproval(
  overrides: Partial<CodeApprovalDto> = {}
): CodeApprovalDto {
  return {
    id: 'apv-1',
    codeSessionId: demoSession.id,
    cardClass: 'active',
    sessionTitle: demoSession.title,
    projectName: demoProject.name,
    agentId: 'codex',
    workerReqId: 'wreq-1',
    actionType: 'file_write',
    targetPath: 'src/auth/session.ts',
    diffText:
      '--- a/src/auth/session.ts\n+++ b/src/auth/session.ts\n@@ -1,1 +1,2 @@\n token = null\n+token = refresh()',
    commandText: null,
    status: 'pending',
    scope: 'inside',
    permissionMode: 'approval',
    decisionKind: null,
    ruleId: null,
    decidedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const attentionCounts = { revision: '1', quiet: false,
  counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 } };

function sessionState(session: CodeSessionDto): CodeSessionStateDto {
  return { session: { id: session.id, status: session.status, activeRunId: null, archivedAt: null, workerNodeId: 'node-1' },
    activeRun: null, lastEventSeq: 0, pendingApprovals: session.status === 'waiting_approval' ? 1 : 0, pendingQuestions: 0,
    worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 } };
}

function sessionContext(session: CodeSessionDto): CodeSessionContext {
  return { sessionId: session.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online', workdirKind: 'project',
    snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null };
}

function sessionRecovery(session: CodeSessionDto): CodeRecoveryDto {
  return { sessionId: session.id, status: 'none', error: null, accountHash: null, checkedAt: new Date().toISOString() };
}

class OnlineWebSocket {
  static readonly OPEN = 1; readyState = 0;
  onopen: ((event: Event) => void) | null = null; onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null; onerror: ((event: Event) => void) | null = null;
  constructor(public readonly url: string) { queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event('open')); }); }
  send(data: string) { const frame = JSON.parse(data) as { type?: string; nonce?: string };
    if (frame.type === 'ping' && frame.nonce) queueMicrotask(() => this.onmessage?.(new MessageEvent('message', {
      data: JSON.stringify({ type: 'pong', nonce: frame.nonce }),
    }))); }
  close() { this.readyState = 3; }
}
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setViewport(width: number): void {
  // 组件在 render 时读取 innerWidth；测试只需在挂载前设置，避免 afterEach 触发无 act 包裹的状态更新
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

function installFetch(options: {
  status?: CodeWorkspaceStatusDto;
  sessions?: CodeSessionDto[];
  approvals?: CodeApprovalDto[];
}) {
  const status = options.status ?? makeStatus();
  const sessions = options.sessions ?? [demoSession];
  const approvals = options.approvals ?? [];
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const path = new URL(url, 'http://localhost').pathname;
    if (path === '/api/v1/auth/me') return json({ user: ownerUser });
    if (path === '/api/v1/code/attention/counts') return json(attentionCounts);
    if (path === '/api/v1/code/attention' && method === 'GET') {
      return json({ ...attentionCounts, pending: [], recent: [], ignored: [], nextCursor: null });
    }
    const sessionId = new URL(url, 'http://localhost').searchParams.get('sessionId');
    const session = sessions.find((item) => item.id === sessionId) ?? sessions[0];
    if (session) {
      if (path === `/api/v1/code/sessions/${session.id}/state`) return json(sessionState(session));
      if (path === `/api/v1/code/sessions/${session.id}/context`) return json(sessionContext(session));
      if (path === `/api/v1/code/sessions/${session.id}/recovery`) return json(sessionRecovery(session));
      if (path === `/api/v1/code/sessions/${session.id}/events`) return json({ items: [], lastSeq: 0, hasMore: false });
      if (path === `/api/v1/code/sessions/${session.id}/subagents`) return json({ items: [] });
      if (path === `/api/v1/code/sessions/${session.id}/lineage`) return json({ parent: session, children: [], grandchildren: [] });
      if (path === `/api/v1/code/sessions/${session.id}/worktree`) {
        return json({ sessionId: session.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
          dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
          error: null, checkedAt: new Date().toISOString() });
      }
      if (path === `/api/v1/code/sessions/${session.id}/send-queue` || path === `/api/v1/code/sessions/${session.id}/questions`) {
        return json({ items: [] });
      }
    }
    if (path === '/api/v1/code/agent-activity') return json({ items: [] });
    if (path === '/api/v1/backups/runs') return json({ items: [], lastFailedRun: null });
    if (path === '/api/v1/code/permission-rules') return json({ items: [] });
    if (url.includes('/api/v1/code/status')) return json(status);
    if (url.includes('/messages')) return json({ items: [] });
    if (url.includes('/permission-rules')) return json({ items: [] });
    if (url.includes('/approvals')) return json({ items: approvals });
    if (url.includes('/workflows')) {
      return json({
        sourcePath: 'coding_flow',
        bundleVersion: 'cf-test',
        skills: BUILTIN_WORKFLOW_SKILLS,
        refreshedAt: new Date().toISOString(),
      });
    }
    if (url.includes('/code/sessions')) return json({ items: sessions });
    return json({ items: [] });
  });
}

function renderApp() {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-codemobileui-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <AppContent initialPath="/code" />
    </AuthProvider>
  );
}

afterEach(() => {
  setViewport(1024);
});

describe('S7 Code 手机端抽屉、底部弹层、全宽审批与两行输入条', () => {
  it('390px 用汉堡打开侧栏抽屉，选会话后自动收起，顶部显示面包屑与锁定状态', async () => {
    const user = userEvent.setup();
    setViewport(390);
    const fetchMock = installFetch({});

    try {
      renderApp();
      expect(
        await screen.findByRole('button', { name: '打开 Code 导航' })
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: '新建会话' })
      ).not.toBeInTheDocument();

      await user.click(
        screen.getByRole('button', { name: '打开 Code 导航' })
      );
      const drawer = await screen.findByRole('dialog', {
        name: 'Code 导航',
      });
      await user.click(
        within(drawer).getByRole('button', {
          name: new RegExp(demoSession.title),
        })
      );
      expect(
        screen.queryByRole('dialog', { name: 'Code 导航' })
      ).not.toBeInTheDocument();
      expect(screen.getAllByText(demoSession.title).length).toBeGreaterThan(0);
      expect(
        screen.getByRole('img', { name: '工作区已锁定' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('status', { name: '手机端电脑状态' })
      ).toHaveTextContent('在线');

      await user.click(
        screen.getByRole('button', { name: '打开 Code 导航' })
      );
      await user.click(
        await screen.findByRole('button', { name: '关闭 Code 导航' })
      );
      expect(
        screen.queryByRole('dialog', { name: 'Code 导航' })
      ).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('模型与工作流选择在 390px 使用底部弹层，选项与桌面共用同一份数据', async () => {
    const user = userEvent.setup();
    setViewport(390);
    const fetchMock = installFetch({});

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const agentSheet = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      expect(agentSheet).toHaveAttribute('data-testid', 'mobile-sheet');
      expect(
        within(agentSheet).getAllByText('Codex').length
      ).toBeGreaterThan(0);
      await user.click(
        within(agentSheet).getByRole('button', { name: '关闭 Agent 设置' })
      );
      expect(
        screen.queryByRole('dialog', { name: 'Agent、模型与权限设置' })
      ).not.toBeInTheDocument();

      await user.click(
        screen.getByRole('button', { name: '选择内置工作流技能' })
      );
      const workflowSheet = await screen.findByRole('dialog', {
        name: '内置工作流技能（10 项）',
      });
      expect(within(workflowSheet).getAllByRole('option')).toHaveLength(10);
      await user.click(
        within(workflowSheet).getByRole('option', { name: /wf-review/ })
      );
      expect(
        screen.queryByRole('dialog', { name: '内置工作流技能（10 项）' })
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '选择内置工作流技能' })
      ).toHaveTextContent(/wf-review/);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('草稿页工作区选择在 390px 使用底部弹层，选择后胶囊同步', async () => {
    const user = userEvent.setup();
    setViewport(390);
    const fetchMock = installFetch({ sessions: [] });

    try {
      renderApp();
      expect(
        await screen.findByText('今天想改哪个项目？')
      ).toBeInTheDocument();
      await user.click(
        screen.getByRole('button', { name: '选择工作区' })
      );
      const sheet = await screen.findByRole('dialog', {
        name: '选择工作区',
      });
      expect(
        within(sheet).getByRole('button', { name: /clean-repo/ })
      ).toBeInTheDocument();
      await user.click(
        within(sheet).getByRole('button', { name: /clean-repo/ })
      );
      expect(
        screen.queryByRole('dialog', { name: '选择工作区' })
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '选择工作区' })
      ).toHaveTextContent('clean-repo');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('工作区内/外审批卡在手机端全宽展示，三按钮与旧审批按钮均可操作', async () => {
    setViewport(390);
    const fetchMock = installFetch({
      approvals: [
        makeApproval({
          id: 'apv-outside',
          scope: 'outside',
          targetPath: 'D:/shared/release-notes.md',
        }),
        makeApproval({ id: 'apv-inside' }),
      ],
    });

    try {
      vi.stubGlobal('WebSocket', OnlineWebSocket);
      render(
        <AuthProvider initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user: ownerUser, loginInstanceId: 'login-codemobileui-2', credentialRevision: 1, sid: null, dataEpoch: null }}>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      expect(await screen.findByText('工作区外操作')).toBeInTheDocument();
      const articles = screen.getAllByRole('article');
      expect(articles).toHaveLength(2);
      for (const article of articles) {
        expect(article).toHaveClass('w-full');
      }
      expect(
        screen.getByRole('button', { name: '本次同意' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '总是允许' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '不允许' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '批准写入' })
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('手机端输入条可换行成两段：首行输入、次行工作区/工作流与权限/模型/发送', async () => {
    setViewport(390);
    const fetchMock = installFetch({});

    try {
      renderApp();
      const shell = await screen.findByTestId('composer-shell');
      expect(shell).toHaveClass('flex-col');
      expect(screen.getByLabelText('消息输入框')).toHaveClass('w-full');
      expect(screen.getByLabelText('当前工作区')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '选择内置工作流技能' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '权限模式与规则' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '发送消息' })
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('电脑离线时手机端顶部显示离线，输入与发送禁用', async () => {
    setViewport(390);
    const fetchMock = installFetch({
      status: makeStatus({
        online: false,
        nodeId: null,
        lastSeenAt: '2026-12-09T00:00:00.000Z',
        projects: [demoProject],
      }),
      sessions: [],
    });

    try {
      renderApp();
      expect(
        await screen.findByText(/当前暂无在线电脑，请先在电脑端打开并登录 NBot/)
      ).toBeInTheDocument();
      expect(
        screen.getByRole('status', { name: '手机端电脑状态' })
      ).toHaveTextContent('离线');
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      expect(
        screen.getByRole('button', { name: '发送第一条任务' })
      ).toBeDisabled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('桌面宽度仍显示固定侧栏，不出现汉堡按钮和手机抽屉', async () => {
    setViewport(1200);
    const fetchMock = installFetch({});

    try {
      renderApp();
      expect(
        await screen.findByRole('button', { name: '新建会话' })
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: '打开 Code 导航' })
      ).not.toBeInTheDocument();
      expect(screen.queryByTestId('mobile-code-drawer')).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
