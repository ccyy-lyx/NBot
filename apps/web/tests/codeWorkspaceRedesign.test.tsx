import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeSessionDto,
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
      },
      claude: {
        id: 'claude',
        name: 'Claude Code',
        ready: true,
        version: '2.0',
        transport: 'acp',
      },
      cursor: {
        id: 'cursor',
        name: 'Cursor',
        ready: false,
        reason: '未登录',
        transport: 'acp',
      },
      workbuddy: {
        id: 'workbuddy',
        name: 'WorkBuddy',
        ready: false,
        reason: '未安装',
        transport: 'acp',
      },
      agy: { id: 'agy', name: 'agy', ready: true, transport: 'acp' },
      dsh: { id: 'dsh', name: 'dsh', ready: true, transport: 'acp' },
      opencode: {
        id: 'opencode',
        name: 'OpenCode',
        ready: true,
        version: '2.4.5',
        transport: 'acp',
      },
    },
    projects: [demoProject, cleanProject],
    ...overrides,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderApp(initialPath: string) {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-codeworkspaceredesign-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <AppContent initialPath={initialPath} />
    </AuthProvider>
  );
}

describe('S5 Code 模式切换、工作区侧栏与新会话草稿页', () => {
  it('顶部下拉在聊天/编程之间切换，侧栏随模式换成工作区+会话', async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus({ projects: [] }));
        }
        if (url.includes('/api/v1/code/sessions')) return json({ items: [] });
        if (url.includes('/api/v1/code/approvals')) return json({ items: [] });
        if (url.includes('/api/v1/code/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        return json({ items: [] });
      });

    try {
      renderApp('/');

      expect(screen.getByText('聊天 Chat')).toBeInTheDocument();
      expect(
        screen.getByRole('tablist', { name: '会话分类' })
      ).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '切换工作模式' }));
      await user.click(
        screen.getByRole('menuitemradio', { name: /编程 Code/ })
      );

      const nav = await screen.findByRole('navigation', {
        name: 'Code 工作区与会话',
      });
      expect(within(nav).getByText('工作区')).toBeInTheDocument();
      expect(screen.getByText('今天想改哪个项目？')).toBeInTheDocument();
      expect(
        screen.queryByRole('tablist', { name: '会话分类' })
      ).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '切换工作模式' }));
      await user.click(
        screen.getByRole('menuitemradio', { name: /聊天 Chat/ })
      );
      expect(
        screen.getByRole('tablist', { name: '会话分类' })
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('工作区可折叠、行尾 + 进入指定工作区草稿，首条消息创建会话后锁定', async () => {
    const user = userEvent.setup();
    let sessions: CodeSessionDto[] = [demoSession];
    const captured = {
      createBody: null as Record<string, unknown> | null,
      sendBody: null as Record<string, unknown> | null,
    };
    const createdSession: CodeSessionDto = {
      ...demoSession,
      id: 'sess-created-1',
      title: '修复登录接口 500',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus());
        }
        if (
          url.includes('/api/v1/code/sessions') &&
          url.includes('/messages') &&
          method === 'POST'
        ) {
          captured.sendBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return json({
            message: {
              id: 'cmsg-created-1',
              codeSessionId: createdSession.id,
              senderType: 'owner',
              workflowSkill: captured.sendBody.workflowSkill ?? 'auto',
              content: String(captured.sendBody.content ?? ''),
              events: [],
              clientMsgId: String(captured.sendBody.clientMsgId ?? ''),
              createdAt: new Date().toISOString(),
            },
            concurrentWarningCount: 0,
          });
        }
        if (url.includes('/api/v1/code/sessions') && method === 'POST') {
          captured.createBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          sessions = [createdSession, ...sessions];
          return json(createdSession);
        }
        if (url.includes('/api/v1/code/sessions') && url.includes('/messages')) {
          return json({ items: [] });
        }
        if (url.includes('/api/v1/code/sessions')) {
          return json({ items: sessions });
        }
        if (url.includes('/api/v1/code/approvals')) return json({ items: [] });
        if (url.includes('/api/v1/code/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        return json({ items: [] });
      });

    try {
      renderApp('/code');
      const nav = await screen.findByRole('navigation', {
        name: 'Code 工作区与会话',
      });

      expect(within(nav).getByText(demoSession.title)).toBeInTheDocument();
      const collapse = within(nav).getByRole('button', {
        name: 'demo-repo 工作区，点击折叠',
      });
      await user.click(collapse);
      expect(collapse).toHaveAttribute('aria-expanded', 'false');
      expect(within(nav).queryByText(demoSession.title)).not.toBeInTheDocument();

      await user.click(
        within(nav).getByRole('button', { name: '在 demo-repo 新建会话' })
      );
      expect(screen.getByText('今天想改哪个项目？')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '选择工作区 demo-repo' })
      ).toHaveAttribute('aria-pressed', 'true');

      await user.type(
        screen.getByLabelText('新会话任务输入框'),
        '修复登录接口 500'
      );
      await user.click(
        screen.getByRole('button', { name: '发送第一条任务' })
      );

      await waitFor(() => {
        expect(captured.createBody).toMatchObject({
          projectId: demoProject.id,
          agentId: 'codex',
          permissionMode: 'full',
          workflowSkill: 'auto',
        });
        expect(captured.sendBody).toMatchObject({
          content: '修复登录接口 500',
        });
      });
      expect(
        await screen.findByRole('status', { name: '工作区已锁定' })
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('添加工作区弹窗提交绝对路径并刷新草稿工作区', async () => {
    const user = userEvent.setup();
    const createdProject: AuthorizedProjectDto = {
      id: 'proj-new',
      workerNodeId: 'node-1',
      name: 'new-repo',
      absPath: 'D:\\repos\\new-repo',
      activeSessionCount: 0,
      createdAt: new Date().toISOString(),
    };
    let projects: AuthorizedProjectDto[] = [];
    const captured = { body: null as Record<string, unknown> | null };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus({ projects }));
        }
        if (url.endsWith('/api/v1/code/projects') && method === 'POST') {
          captured.body = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          projects = [createdProject];
          return json(createdProject, 201);
        }
        if (url.includes('/api/v1/code/sessions')) return json({ items: [] });
        if (url.includes('/api/v1/code/approvals')) return json({ items: [] });
        if (url.includes('/api/v1/code/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        return json({ items: [] });
      });

    try {
      renderApp('/code');

      expect(
        await screen.findByRole('heading', { name: '还没有工作区' })
      ).toBeInTheDocument();
      expect(
        screen.getByText(/该安装尚未授权任何工作区/)
      ).toBeInTheDocument();
      const addButtons = screen.getAllByRole('button', {
        name: '添加第一个工作区',
      });
      await user.click(addButtons[0]);
      const dialog = screen.getByRole('dialog', { name: '添加工作区' });
      await user.type(
        within(dialog).getByLabelText('项目目录路径'),
        'D:\\repos\\new-repo'
      );
      await user.click(
        within(dialog).getByRole('button', { name: '添加工作区' })
      );

      expect(captured.body).toMatchObject({
        absPath: 'D:\\repos\\new-repo',
        name: 'new-repo',
      });
      expect(
        await screen.findByRole('button', { name: '选择工作区 new-repo' })
      ).toHaveAttribute('aria-pressed', 'true');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('电脑离线时草稿页明确禁用发送并提示原因', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/code/status')) {
          return json(
            makeStatus({
              online: false,
              nodeId: null,
              lastSeenAt: '2026-12-09T00:00:00.000Z',
              projects: [demoProject],
            })
          );
        }
        if (url.includes('/api/v1/code/sessions')) return json({ items: [] });
        if (url.includes('/api/v1/code/approvals')) return json({ items: [] });
        if (url.includes('/api/v1/code/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        return json({ items: [] });
      });

    try {
      renderApp('/code');

      expect(
        (await screen.findAllByText(/当前暂无在线电脑，请先在电脑端打开并登录 NBot/)).length
      ).toBeGreaterThan(0);
      expect(screen.getByLabelText('新会话任务输入框')).toBeDisabled();
      expect(
        screen.getByRole('button', { name: '发送第一条任务' })
      ).toBeDisabled();
      expect(
        screen.getByRole('button', { name: '电脑与 7 大外部助手状态' })
      ).toHaveTextContent('电脑离线');
    } finally {
      fetchMock.mockRestore();
    }
  });
});
