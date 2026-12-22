import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type AuthorizedProjectDto,
  type CodeApprovalDto,
  type CodePermissionRuleDto,
  type CodeSessionDto,
  type CodeSessionStateDto,
  type CodeSessionContext,
  type CodeRecoveryDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider } from '../src/context/AuthContext';
import { LAST_CODE_SESSION_STORAGE_KEY } from '../src/lib/lastCodeSession';

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

class OnlineWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(public readonly url: string) {
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event('open')); });
  }
  send(data: string) {
    const frame = JSON.parse(data) as { type?: string; nonce?: string };
    if (frame.type === 'ping' && frame.nonce) {
      queueMicrotask(() => this.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'pong', nonce: frame.nonce }),
      })));
    }
  }
  close() { this.readyState = 3; }
}

const project: AuthorizedProjectDto = {
  id: 'proj-demo',
  workerNodeId: 'node-1',
  name: 'demo-repo',
  absPath: 'D:/repos/demo-repo',
  activeSessionCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
};

function makeSession(
  overrides: Partial<CodeSessionDto> = {}
): CodeSessionDto {
  return {
    id: 'sess-demo-1',
    projectId: project.id,
    projectName: project.name,
    projectAbsPath: project.absPath,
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
    ...overrides,
  };
}

const attentionCounts = {
  revision: '1',
  quiet: false,
  counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
};

function makeSessionState(session: CodeSessionDto): CodeSessionStateDto {
  return {
    session: { id: session.id, status: session.status, activeRunId: null, archivedAt: null, workerNodeId: 'node-1' },
    activeRun: null, lastEventSeq: 0, pendingApprovals: session.status === 'waiting_approval' ? 1 : 0,
    pendingQuestions: 0, worker: { online: true, state: 'online', graceMs: 60_000, graceRemainingMs: 60_000 },
  };
}

function makeSessionContext(session: CodeSessionDto): CodeSessionContext {
  return { sessionId: session.id, scopeKey: 'a'.repeat(64), source: 'none', workerState: 'online', workdirKind: 'project',
    snapshot: null, addons: [], prefs: { revision: '1', sessionExcludedIds: [] }, failure: null, latestDelivery: null };
}

function makeSessionRecovery(session: CodeSessionDto): CodeRecoveryDto {
  return { sessionId: session.id, status: 'none', error: null, accountHash: null, checkedAt: new Date().toISOString() };
}

function sessionReadResponse(url: string, session: CodeSessionDto, method = 'GET'): Response | null {
  const path = new URL(url, 'http://localhost').pathname;
  const prefix = `/api/v1/code/sessions/${session.id}`;
  if (path === '/api/v1/code/attention/counts') return json(attentionCounts);
  if (path === '/api/v1/code/attention' && method === 'GET') {
    return json({ ...attentionCounts, pending: [], recent: [], ignored: [], nextCursor: null });
  }
  if (path === `${prefix}/state`) return json(makeSessionState(session));
  if (path === `${prefix}/context`) return json(makeSessionContext(session));
  if (path === `${prefix}/recovery`) return json(makeSessionRecovery(session));
  if (path === `${prefix}/events`) return json({ items: [], lastSeq: 0, hasMore: false });
  if (path === `${prefix}/messages`) return json({ items: [] });
  if (path === `${prefix}/subagents`) return json({ items: [] });
  if (path === `${prefix}/lineage`) return json({ parent: session, children: [], grandchildren: [] });
  if (path === `${prefix}/worktree`) {
    return json({ sessionId: session.id, status: 'none', path: null, branch: null, baseRef: null, baseBranch: null,
      dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [], conflictFiles: [], mergeCommit: null,
      error: null, checkedAt: new Date().toISOString() });
  }
  if (path === `${prefix}/send-queue` || path === `${prefix}/questions` || path === '/api/v1/code/agent-activity') {
    return json({ items: [] });
  }
  if (path === '/api/v1/backups/runs') return json({ items: [], lastFailedRun: null });
  return null;
}

function makeStatus(options?: {
  noModels?: boolean;
  sessionStatus?: CodeSessionDto['status'];
}): CodeWorkspaceStatusDto {
  const noModels = Boolean(options?.noModels);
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
        models: noModels
          ? []
          : [
              {
                id: 'gpt-5.3-codex',
                name: 'GPT-5.3-Codex',
                tag: '推荐',
              },
            ],
        reasoningEfforts: noModels ? [] : ['Low', 'High'],
        modelListSource: noModels ? 'default' : 'acp',
        modelListNote: noModels ? '未探测到模型列表' : undefined,
      },
      claude: {
        id: 'claude',
        name: 'Claude Code',
        ready: true,
        version: '2.0',
        transport: 'acp',
        models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        reasoningEfforts: ['High'],
        modelListSource: 'acp',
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
    projects: [project],
  };
}

function makeRule(
  overrides: Partial<CodePermissionRuleDto> = {}
): CodePermissionRuleDto {
  return {
    id: 'rule-1',
    workerNodeId: 'node-1',
    projectId: project.id,
    projectName: project.name,
    actionType: 'file_write',
    matchKey: 'match-demo-1',
    targetPath: 'D:/shared/release-notes.md',
    commandText: null,
    createdBy: ownerUser.id,
    createdAt: '2026-12-09T00:00:00.000Z',
    lastUsedAt: null,
    useCount: 1,
    revokedAt: null,
    ...overrides,
  };
}

function makeOutsideApproval(
  overrides: Partial<CodeApprovalDto> = {}
): CodeApprovalDto {
  return {
    id: 'apv-outside-1',
    codeSessionId: 'sess-demo-1',
    cardClass: 'active',
    sessionTitle: 'demo-repo · 修复登录接口',
    projectName: project.name,
    agentId: 'codex',
    workerReqId: 'wreq-outside-1',
    actionType: 'file_write',
    targetPath: 'D:/shared/release-notes.md',
    diffText:
      '--- a/release-notes.md\n+++ b/release-notes.md\n@@ -1,1 +1,2 @@\n # Release\n+本次修复已通过测试',
    commandText: null,
    status: 'pending',
    scope: 'outside',
    permissionMode: 'full',
    decisionKind: null,
    ruleId: null,
    decidedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function apiError(status: number, code: string, userMessage: string): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: { code, message: userMessage, userMessage },
    }),
    { status, headers: { 'Content-Type': 'application/json' } }
  );
}

function renderApp(online = false) {
  return render(
    <AuthProvider
      disableAutoWs={!online}
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-codeagentsettings-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <AppContent initialPath="/code" />
    </AuthProvider>
  );
}

function rememberDemoSession(): void {
  window.localStorage.setItem(LAST_CODE_SESSION_STORAGE_KEY, JSON.stringify({
    sessionId: 'sess-demo-1', projectId: project.id, workerNodeId: 'node-1',
  }));
}

describe('S6 Agent/模型/权限弹层、规则管理与区外审批卡', () => {
  it('三档权限与模型/思考强度可保存，应用到会话后胶囊同步更新', async () => {
    const user = userEvent.setup();
    let session = makeSession();
    const captured = {
      patchBodies: [] as Array<Record<string, unknown>>,
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus());
        }
        if (url.includes('/settings') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          captured.patchBodies.push(body);
          // 模拟真实 PATCH：只更新请求里出现的字段，未出现的不清空
          if ('modelId' in body) {
            session = {
              ...session,
              modelId:
                body.modelId === '' ? null : (body.modelId as string),
            };
          }
          if ('reasoningEffort' in body) {
            session = {
              ...session,
              reasoningEffort:
                body.reasoningEffort === ''
                  ? null
                  : (body.reasoningEffort as string),
            };
          }
          if ('permissionMode' in body) {
            session = {
              ...session,
              permissionMode:
                body.permissionMode as CodeSessionDto['permissionMode'],
            };
          }
          session = { ...session, updatedAt: new Date().toISOString() };
          return json(session);
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [session] });
        return json({ items: [] });
      });

    try {
      renderApp();
      const trigger = await screen.findByRole('button', {
        name: '选择 Agent、模型、思考强度与权限',
      });
      await user.click(trigger);

      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      expect(within(dialog).getByText('完全访问')).toBeInTheDocument();
      expect(within(dialog).getByText('需审批')).toBeInTheDocument();
      expect(within(dialog).getByText('只读分析')).toBeInTheDocument();

      await user.click(
        within(dialog).getByRole('button', { name: 'GPT-5.3-Codex' })
      );
      await user.click(
        within(dialog).getByRole('button', { name: 'High' })
      );
      await waitFor(() => {
        expect(captured.patchBodies).toContainEqual(
          expect.objectContaining({
            modelId: 'gpt-5.3-codex',
            reasoningEffort: 'High',
          })
        );
      });
      await user.click(
        within(dialog).getByRole('button', { name: /^需审批/ })
      );
      await user.click(
        within(dialog).getByRole('button', { name: '应用设置' })
      );

      await waitFor(() => {
        expect(captured.patchBodies).toContainEqual(
          expect.objectContaining({ permissionMode: 'approval' })
        );
      });
      expect(trigger).toHaveTextContent('GPT-5.3-Codex');
      expect(trigger).toHaveTextContent('High');
      expect(
        screen.getByRole('button', { name: '权限模式与规则' })
      ).toHaveTextContent('需审批');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('会话内点「默认模型（由助手决定）」会 PATCH 空 modelId 清空服务端模型', async () => {
    const user = userEvent.setup();
    const patchBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/settings') && method === 'PATCH') {
          patchBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          );
          return json({ ...makeSession(), modelId: null, updatedAt: new Date().toISOString() });
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [makeSession()] });
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      await user.click(
        within(dialog).getByRole('button', {
          name: /默认模型（由助手决定）/,
        })
      );
      await waitFor(() => {
        expect(patchBodies).toContainEqual(
          expect.objectContaining({ modelId: '' })
        );
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('切换 Agent 未应用时点模型只提示先应用，不按旧 Agent 提交', async () => {
    const user = userEvent.setup();
    const patchBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/settings') && method === 'PATCH') {
          patchBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          );
          return json(makeSession());
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [makeSession()] });
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      await user.click(
        within(dialog).getByRole('button', { name: '选择 Claude Code' })
      );
      expect(
        within(dialog).getByText(
          '点下方「切换并应用」后生效；可以继续比较其他 Agent 的模型与档位。'
        )
      ).toBeInTheDocument();
      expect(patchBodies).toHaveLength(0);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('切换 Agent 后可先浏览并试选模型，点「切换并应用」才提交', async () => {
    const user = userEvent.setup();
    const switchBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/switch-agent') && method === 'POST') {
          switchBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          );
          const now = new Date().toISOString();
          return json({
            session: makeSession({
              agentId: 'claude',
              modelId: 'claude-opus-4-6',
              updatedAt: now,
            }),
            handoffId: 'handoff-1',
            systemMessage: {
              id: 'sys-switch-1',
              codeSessionId: 'sess-demo-1',
              senderType: 'system',
              workflowSkill: 'auto',
              content: '已切换 Agent：Codex → Claude Code，会话摘要已交接',
              events: [],
              clientMsgId: null,
              createdAt: now,
            },
          });
        }
        if (url.includes('/settings') && method === 'PATCH') {
          return json(makeSession());
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [makeSession()] });
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      await user.click(
        within(dialog).getByRole('button', { name: '选择 Claude Code' })
      );

      // 未应用 Agent 时模型仍可浏览/试选，只更新草稿，不发请求。
      const claudeModel = within(dialog).getByRole('button', {
        name: 'Claude Opus 4.6',
      });
      expect(claudeModel).toBeEnabled();
      await user.click(claudeModel);
      expect(switchBodies).toHaveLength(0);

      await user.click(
        within(dialog).getByRole('button', { name: '切换并应用' })
      );
      await waitFor(() => expect(switchBodies).toHaveLength(1));
      expect(switchBodies[0]).toMatchObject({
        agentId: 'claude',
        modelId: 'claude-opus-4-6',
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('390px 会话内模型选择器走「先模型后档位」两步，完成关闭内层弹层', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 390,
    });
    const patchBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/settings') && method === 'PATCH') {
          patchBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          );
          return json(makeSession());
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) {
          return json({ items: [makeSession()] });
        }
        return json({ items: [] });
      });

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
      await user.click(
        within(agentSheet).getByRole('button', { name: '选择模型与档位' })
      );
      const inner = screen.getByRole('dialog', { name: '模型与档位' });
      expect(inner).toHaveAttribute('aria-modal', 'true');
      expect(within(inner).getByText('1/2 选择模型')).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(
        screen.queryByRole('dialog', { name: '模型与档位' })
      ).not.toBeInTheDocument();
      expect(agentSheet).toBeInTheDocument();
      await user.click(
        within(agentSheet).getByRole('button', { name: '选择模型与档位' })
      );
      const reopened = screen.getByRole('dialog', { name: '模型与档位' });
      await user.click(
        within(reopened).getByRole('button', { name: 'GPT-5.3-Codex' })
      );
      expect(within(reopened).getByText('2/2 选择档位')).toBeInTheDocument();
      await user.click(within(reopened).getByRole('button', { name: 'High' }));
      await waitFor(() => {
        expect(patchBodies).toContainEqual(
          expect.objectContaining({
            modelId: 'gpt-5.3-codex',
            reasoningEffort: 'High',
          })
        );
      });
      await user.click(within(reopened).getByRole('button', { name: '完成' }));
      expect(
        screen.queryByRole('dialog', { name: '模型与档位' })
      ).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: originalWidth,
      });
    }
  });

  it('历史默认模型会话只改权限，不自动固化模型与档位', async () => {
    const user = userEvent.setup();
    let session = makeSession();
    const captured = { patchBody: null as Record<string, unknown> | null };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/settings') && method === 'PATCH') {
          captured.patchBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          session = {
            ...session,
            permissionMode: captured.patchBody
              .permissionMode as CodeSessionDto['permissionMode'],
            updatedAt: new Date().toISOString(),
          };
          return json(session);
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [session] });
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      await user.click(within(dialog).getByRole('button', { name: /^需审批/ }));
      await user.click(
        within(dialog).getByRole('button', { name: '应用设置' })
      );
      await waitFor(() => expect(captured.patchBody).not.toBeNull());
      expect(captured.patchBody?.modelId).toBeUndefined();
      expect(captured.patchBody?.modelOptions).toBeUndefined();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('Agent 未上报模型时明确显示默认模型与原因，不伪造模型列表', async () => {
    const user = userEvent.setup();
    const session = makeSession();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus({ noModels: true }));
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [session] });
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      expect(
        within(dialog).getByText(/未探测到模型列表.*将使用默认模型/)
      ).toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: /gpt-5/i })
      ).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('区外审批卡展示三按钮，本次同意只提交 allow_once', async () => {
    const user = userEvent.setup();
    const decisions: string[] = [];
    let approval = makeOutsideApproval();

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/me') {
          return json({ user: ownerUser });
        }
        const sessionResponse = sessionReadResponse(url, makeSession(), method);
        if (sessionResponse && !url.includes('/api/v1/code/approvals') &&
            !(url.includes('/send-queue') && method === 'GET')) return sessionResponse;
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus());
        }
        if (url.includes('/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            decision: string;
          };
          decisions.push(body.decision);
          const status =
            body.decision === 'deny' ? 'rejected' : 'approved';
          const decisionKind =
            body.decision === 'allow_once'
              ? 'once'
              : body.decision === 'always_allow'
                ? 'always'
                : 'deny';
          approval = {
            ...approval,
            status,
            decisionKind,
            ruleId: body.decision === 'always_allow' ? 'rule-new' : null,
            decidedAt: new Date().toISOString(),
          };
          return json({
            approvalId: approval.id,
            status,
            decisionKind,
            ruleId: approval.ruleId,
            decidedAt: approval.decidedAt,
          });
        }
        if (url.includes('/approvals')) {
          return json({ items: [approval] });
        }
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (new URL(url, 'http://localhost').pathname === '/api/v1/code/sessions' && method === 'GET') {
          return json({ items: [makeSession()] });
        }
        return json({ items: [] });
      });

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', OnlineWebSocket);
      render(
        <AuthProvider initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user: ownerUser, loginInstanceId: 'login-codeagentsettings-2', credentialRevision: 1, sid: null, dataEpoch: null }}>
          <AppContent initialPath="/code" />
        </AuthProvider>
      );
      expect(await screen.findByText('工作区外操作')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '本次同意' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '总是允许' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '不允许' })
      ).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '本次同意' }));
      await waitFor(() => expect(decisions).toEqual(['allow_once']));
      expect(await screen.findByText('仅本次同意')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: '总是允许' })
      ).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      fetchMock.mockRestore();
    }
  });

  it('总是允许后提示规则已保存并刷新规则摘要', async () => {
    const user = userEvent.setup();
    const decisions: string[] = [];
    let rulesCalls = 0;
    let approval = makeOutsideApproval();

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/me') return json({ user: ownerUser });
        const sessionResponse = sessionReadResponse(url, makeSession(), method);
        if (sessionResponse && !url.includes('/api/v1/code/approvals') &&
            !(url.includes('/send-queue') && method === 'GET')) return sessionResponse;
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            decision: string;
          };
          decisions.push(body.decision);
          approval = {
            ...approval,
            status: 'approved',
            decisionKind: 'always',
            ruleId: 'rule-new',
            decidedAt: new Date().toISOString(),
          };
          return json({
            approvalId: approval.id,
            status: 'approved',
            decisionKind: 'always',
            ruleId: 'rule-new',
            decidedAt: approval.decidedAt,
          });
        }
        if (url.includes('/permission-rules')) {
          rulesCalls += 1;
          return json({ items: [makeRule({ id: 'rule-new' })] });
        }
        if (url.includes('/approvals')) return json({ items: [approval] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (new URL(url, 'http://localhost').pathname === '/api/v1/code/sessions' && method === 'GET') {
          return json({ items: [makeSession()] });
        }
        return json({ items: [] });
      });

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', OnlineWebSocket);
      renderApp(true);
      await user.click(
        await screen.findByRole('button', { name: '总是允许' })
      );
      await waitFor(() => expect(decisions).toEqual(['always_allow']));
      expect(
        await screen.findByText('已保存为「总是允许」规则')
      ).toBeInTheDocument();
      expect(
        await screen.findByText('已添加总是允许规则')
      ).toBeInTheDocument();
      await waitFor(() => expect(rulesCalls).toBeGreaterThan(1));
    } finally {
      vi.unstubAllGlobals();
      fetchMock.mockRestore();
    }
  });

  it('不允许只拒绝本次操作并提示本地零改动', async () => {
    const user = userEvent.setup();
    const decisions: string[] = [];
    let approval = makeOutsideApproval();

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/me') return json({ user: ownerUser });
        const sessionResponse = sessionReadResponse(url, makeSession(), method);
        if (sessionResponse && !url.includes('/api/v1/code/approvals') &&
            !(url.includes('/send-queue') && method === 'GET')) return sessionResponse;
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            decision: string;
          };
          decisions.push(body.decision);
          approval = {
            ...approval,
            status: 'rejected',
            decisionKind: 'deny',
            decidedAt: new Date().toISOString(),
          };
          return json({
            approvalId: approval.id,
            status: 'rejected',
            decisionKind: 'deny',
            ruleId: null,
            decidedAt: approval.decidedAt,
          });
        }
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [approval] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (new URL(url, 'http://localhost').pathname === '/api/v1/code/sessions' && method === 'GET') {
          return json({ items: [makeSession()] });
        }
        return json({ items: [] });
      });

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', OnlineWebSocket);
      renderApp(true);
      await user.click(
        await screen.findByRole('button', { name: '不允许' })
      );
      await waitFor(() => expect(decisions).toEqual(['deny']));
      expect(
        await screen.findByText('本次操作已拒绝，本地零改动')
      ).toBeInTheDocument();
      expect(
        await screen.findByText('已拒绝本次操作')
      ).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      fetchMock.mockRestore();
    }
  });

  it('规则弹窗按当前/全部工作区筛选，撤销需二次确认并刷新列表', async () => {
    const user = userEvent.setup();
    const revoked: string[] = [];
    const currentRule = makeRule({
      id: 'rule-current',
      targetPath: 'README.md',
      commandText: null,
    });
    const otherRule = makeRule({
      id: 'rule-other',
      projectId: 'proj-other',
      projectName: 'other-repo',
      actionType: 'terminal_exec',
      targetPath: null,
      commandText: 'npm test',
      matchKey: 'match-other',
    });
    let rules = [currentRule, otherRule];

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/v1/auth/me') return json({ user: ownerUser });
        const sessionResponse = sessionReadResponse(url, makeSession(), method);
        if (sessionResponse && !url.includes('/api/v1/code/approvals')) return sessionResponse;
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/permission-rules/') && method === 'DELETE') {
          const ruleId = url.split('/permission-rules/')[1] ?? '';
          revoked.push(ruleId);
          rules = rules.filter((rule) => rule.id !== ruleId);
          return json({ revokedId: ruleId });
        }
        if (url.includes('/permission-rules')) return json({ items: rules });
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) {
          return json({ items: [makeSession()] });
        }
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      await user.click(
        screen.getByRole('button', { name: '管理 / 撤销规则' })
      );

      const dialog = await screen.findByRole('dialog', {
        name: '权限规则',
      });
      expect(within(dialog).getByText('README.md')).toBeInTheDocument();
      expect(within(dialog).queryByText('npm test')).not.toBeInTheDocument();

      await user.click(
        within(dialog).getByRole('button', { name: /全部工作区/ })
      );
      expect(within(dialog).getByText('npm test')).toBeInTheDocument();

      await user.click(
        within(dialog).getByRole('button', { name: /当前工作区/ })
      );
      await user.click(
        within(dialog).getByRole('button', { name: '撤销' })
      );
      await user.click(
        within(dialog).getByRole('button', { name: '确认撤销' })
      );

      await waitFor(() => expect(revoked).toEqual(['rule-current']));
      await waitFor(() => {
        expect(within(dialog).queryByText('README.md')).not.toBeInTheDocument();
      });
      expect(
        await screen.findByText('已撤销权限规则')
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('Agent 切换成功写系统消息；失败保留原 Agent；待审批时禁止切换', async () => {
    const user = userEvent.setup();
    let session = makeSession();
    const captured = { switchBody: null as Record<string, unknown> | null };
    let switchFailure = false;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) return json(makeStatus());
        if (url.includes('/switch-agent') && method === 'POST') {
          captured.switchBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          if (switchFailure) {
            return apiError(
              422,
              'AGENT_SWITCH_FAILED',
              '新 Agent 启动失败，已保留原 Agent'
            );
          }
          const now = new Date().toISOString();
          session = {
            ...session,
            agentId: 'claude',
            modelId: null,
            reasoningEffort: null,
            externalSessionRef: null,
            agentSwitchedAt: now,
            status: 'idle',
            updatedAt: now,
          };
          return json({
            session,
            handoffId: 'handoff-1',
            systemMessage: {
              id: 'sys-switch-1',
              codeSessionId: session.id,
              senderType: 'system',
              workflowSkill: 'auto',
              content: '已切换 Agent：Codex → Claude Code，会话摘要已交接',
              events: [],
              clientMsgId: null,
              createdAt: now,
            },
          });
        }
        if (url.includes('/settings') && method === 'PATCH') {
          return json(session);
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) return json({ items: [session] });
        return json({ items: [] });
      });

    try {
      renderApp();
      const trigger = await screen.findByRole('button', {
        name: '选择 Agent、模型、思考强度与权限',
      });
      await user.click(trigger);
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      await user.click(
        within(dialog).getByRole('button', { name: '选择 Claude Code' })
      );
      await user.click(
        within(dialog).getByRole('button', { name: '切换并应用' })
      );

      await waitFor(() =>
        expect(captured.switchBody).toMatchObject({ agentId: 'claude' })
      );
      expect(
        await screen.findByText(
          '已切换 Agent：Codex → Claude Code，会话摘要已交接'
        )
      ).toBeInTheDocument();
      expect(trigger).toHaveTextContent('Claude Code');

      // 失败场景：同一 UI 再次打开，切换目标 claude 已被拒绝
      switchFailure = true;
      await user.click(trigger);
      const failureDialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      // 当前已是 Claude，切回 Codex 制造失败
      await user.click(
        within(failureDialog).getByRole('button', { name: '选择 Codex' })
      );
      await user.click(
        within(failureDialog).getByRole('button', { name: '切换并应用' })
      );
      expect(
        await screen.findByText('新 Agent 启动失败，已保留原 Agent')
      ).toBeInTheDocument();
      expect(trigger).toHaveTextContent('Claude Code');
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('待审批时 Agent 切换被暂锁并提示先处理审批', async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/code/status')) {
          return json(makeStatus({ sessionStatus: 'waiting_approval' }));
        }
        if (url.includes('/messages')) return json({ items: [] });
        if (url.includes('/permission-rules')) return json({ items: [] });
        if (url.includes('/approvals')) return json({ items: [] });
        if (url.includes('/workflows')) {
          return json({
            sourcePath: 'coding_flow',
            bundleVersion: 'cf-test',
            skills: BUILTIN_WORKFLOW_SKILLS,
            refreshedAt: new Date().toISOString(),
          });
        }
        if (url.includes('/code/sessions')) {
          return json({
            items: [makeSession({ status: 'waiting_approval' })],
          });
        }
        return json({ items: [] });
      });

    try {
      renderApp();
      await user.click(
        await screen.findByRole('button', {
          name: '选择 Agent、模型、思考强度与权限',
        })
      );
      const dialog = screen.getByRole('dialog', {
        name: 'Agent、模型与权限设置',
      });
      expect(
        within(dialog).getByText(
          '任务执行中 / 待审批，切换 Agent 已暂锁'
        )
      ).toBeInTheDocument();
      expect(
        within(dialog).getByRole('button', { name: '选择 Claude Code' })
      ).toBeDisabled();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
