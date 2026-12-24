import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type CodeApprovalDto,
  type CodeMessageDto,
  type CodeSessionDto,
  type CodeSessionStateDto,
  type CodeSessionContext,
  type CodeRecoveryDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { LAST_CODE_SESSION_STORAGE_KEY } from '../src/lib/lastCodeSession';

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const partnerUser: UserSummary = {
  id: '22222222-2222-2222-2222-222222222222',
  username: 'partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const sampleStatus: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary-pc',
  hostname: 'OWNER-WORKSTATION',
  platform: 'win32',
  lastSeenAt: new Date().toISOString(),
  pendingApprovalsCount: 1,
  agents: {
    codex: { id: 'codex', name: 'Codex', ready: true, version: '1.0', transport: 'acp' },
    claude: { id: 'claude', name: 'Claude Code', ready: true, version: '2.0', transport: 'acp' },
    cursor: { id: 'cursor', name: 'Cursor', ready: true, version: '1.0', transport: 'acp' },
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', ready: false, reason: '未安装', transport: 'acp' },
    agy: { id: 'agy', name: 'agy', ready: true, version: '1.0', transport: 'acp' },
    dsh: { id: 'dsh', name: 'dsh', ready: true, version: '1.0', transport: 'acp' },
    opencode: { id: 'opencode', name: 'OpenCode', ready: true, version: '2.4.5', transport: 'acp' },
  },
  projects: [
    {
      id: 'proj-demo',
    workerNodeId: 'node-1',
      name: 'demo-repo',
      absPath: 'D:/repos/demo-repo',
      activeSessionCount: 3,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'proj-clean',
      workerNodeId: 'node-1',
      name: 'clean-repo',
      absPath: 'D:/repos/clean-repo',
      activeSessionCount: 0,
      createdAt: new Date().toISOString(),
    },
  ],
};


const demoSession1: CodeSessionDto = {
  id: 'sess-demo-1',
  projectId: 'proj-demo',
  projectName: 'demo-repo',
  projectAbsPath: 'D:/repos/demo-repo',
  agentId: 'codex',
  title: 'demo-repo · Codex 修改',
  activeWorkflowSkill: 'auto',
  status: 'waiting_approval',
  externalSessionRef: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function rememberDemoSession(): void {
  window.localStorage.setItem(LAST_CODE_SESSION_STORAGE_KEY, JSON.stringify({
    sessionId: demoSession1.id, projectId: demoSession1.projectId, workerNodeId: 'node-1',
  }));
}

const pendingApproval: CodeApprovalDto = {
  id: 'apv-1',
  codeSessionId: demoSession1.id,
  cardClass: 'active',
  sessionTitle: demoSession1.title,
  projectName: 'demo-repo',
  agentId: 'codex',
  workerReqId: 'wreq-1',
  actionType: 'file_write',
  targetPath: 'README.md',
  diffText: '--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,2 @@\n # Demo\n+NBot 验收测试通过',
  commandText: null,
  status: 'pending',
  decidedAt: null,
  createdAt: new Date().toISOString(),
};

const historyMsg: CodeMessageDto = {
  id: 'cmsg-0',
  codeSessionId: demoSession1.id,
  senderType: 'agent',
  workflowSkill: null,
  content: '历史改动摘要：已分析 README.md 结构。',
  events: [],
  clientMsgId: null,
  createdAt: new Date().toISOString(),
};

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

function sessionResponse(url: string, session: CodeSessionDto): Response | null {
  const path = new URL(url, 'http://localhost').pathname;
  const prefix = `/api/v1/code/sessions/${session.id}`;
  if (path === '/api/v1/code/attention/counts') return new Response(JSON.stringify({ ok: true, data: attentionCounts }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === '/api/v1/code/attention') return new Response(JSON.stringify({ ok: true, data: { ...attentionCounts,
    pending: [], recent: [], ignored: [], nextCursor: null } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/state`) return new Response(JSON.stringify({ ok: true, data: sessionState(session) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/context`) return new Response(JSON.stringify({ ok: true, data: sessionContext(session) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/recovery`) return new Response(JSON.stringify({ ok: true, data: sessionRecovery(session) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/events`) return new Response(JSON.stringify({ ok: true, data: { items: [], lastSeq: 0, hasMore: false } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/messages`) return new Response(JSON.stringify({ ok: true, data: { items: [{
    ...historyMsg, attachments: [],
  }] } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/subagents`) return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/lineage`) return new Response(JSON.stringify({ ok: true, data: { parent: session, children: [], grandchildren: [] } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/worktree`) return new Response(JSON.stringify({ ok: true, data: { sessionId: session.id, status: 'none',
    path: null, branch: null, baseRef: null, baseBranch: null, dirtyFiles: [], unpushedCommits: 0, merged: false, referencedBy: [],
    conflictFiles: [], mergeCommit: null, error: null, checkedAt: new Date().toISOString() } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === `${prefix}/send-queue` || path === `${prefix}/questions` || path === '/api/v1/code/agent-activity' ||
      path === '/api/v1/code/permission-rules') return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (path === '/api/v1/backups/runs') return new Response(JSON.stringify({ ok: true, data: { items: [], lastFailedRun: null } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
  return null;
}

/** jsdom 没有真实 WS；用最小假连接让 M1 的「同步期禁发」进入 online 态 */
class FakeWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    });
  }

  send(_data: string): void {
    // 鉴权帧与心跳在本用例不产生额外响应
  }

  close(): void {
    this.readyState = 3;
  }
}

describe('S11 Code 远程工作台：7 助手浮层、10 项带描述工作流下拉、审批卡片与离线禁用验证', () => {
  // 场景：完整闭环黄金成功样例 2、4 与失败样例 Code 界面部分
  it('展示同目录并发提示、展开 10 项带描述工作流下拉并切 wf-review 发送、审批批准更新状态、主机离线禁用发送但历史可读', async () => {
    const user = userEvent.setup();
    let approval = pendingApproval;
    const captured = {
      sendBody: null as Record<string, unknown> | null,
      sendBodies: [] as Array<Record<string, unknown>>,
      decision: null as string | null,
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/auth/me')) {
          return new Response(JSON.stringify({ ok: true, data: { user: ownerUser } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const readyResponse = sessionResponse(url, demoSession1);
        if (readyResponse && !url.includes('/api/v1/code/approvals') &&
            !(url.includes('/messages') && method === 'POST') &&
            !(url.includes('/send-queue') && method === 'GET')) return readyResponse;
        if (url.endsWith('/send-queue')) {
          return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/v1/code/sessions') && url.includes('/messages') && method !== 'POST') {
          return new Response(JSON.stringify({ ok: true, data: { items: [historyMsg] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/v1/code/status')) {
          const status = captured.decision ? sampleStatus : sampleStatus;
          return new Response(JSON.stringify({ ok: true, data: status }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/code/sessions') && url.includes('/messages') && method === 'POST') {
          captured.sendBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          captured.sendBodies.push(captured.sendBody);
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                message: {
                  id: 'cmsg-new-1',
                  codeSessionId: demoSession1.id,
                  senderType: 'owner',
                  workflowSkill: captured.sendBody.workflowSkill ?? 'auto',
                  workflowMode: 'nbot',
                  content: String(captured.sendBody.content ?? ''),
                  events: [],
                  attachments: [],
                  clientMsgId: String(captured.sendBody.clientMsgId ?? ''),
                  createdAt: new Date().toISOString(),
                },
                concurrentWarningCount: 3,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === '/api/v1/code/sessions') {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [demoSession1] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/send-queue')) {
          return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/v1/code/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { decision: string };
          captured.decision = body.decision;
          approval = { ...approval, status: body.decision === 'approve' ? 'approved' : 'rejected',
            cardClass: 'history', decisionKind: body.decision === 'approve' ? 'once' : 'deny',
            decidedAt: new Date().toISOString() };
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                approvalId: approval.id,
                status: body.decision === 'approve' ? 'approved' : 'rejected',
                decisionKind: body.decision === 'approve' ? 'once' : 'deny',
                decidedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [approval] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/workflows')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                sourcePath: '../AICodingWorkFlow/coding_flow',
                bundleVersion: 'cf-test123',
                skills: BUILTIN_WORKFLOW_SKILLS,
                refreshedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    let emitWorkerOffline: (() => void) | null = null;
    function Bridge() {
      const { emitWsEventForTest } = useAuth();
      emitWorkerOffline = () =>
        emitWsEventForTest({
          type: 'worker.status',
          timestamp: new Date().toISOString(),
          payload: { online: false, nodeKey: 'primary-pc' },
        });
      return null;
    }

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', FakeWebSocket);
      render(
        <AuthProvider
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-codeworkspace-1',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <Bridge />
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      // 1. 同目录 >=2 活跃会话并发覆盖提示条可见 + 逐行 Diff 审批卡片（含会话标题）可见
      expect(
        await screen.findByText(/当前目录已有 3 个活跃会话/)
      ).toBeInTheDocument();
      expect(screen.getByText(/\+NBot 验收测试通过/)).toBeInTheDocument();
      expect(screen.getByText('永久等待人工审批')).toBeInTheDocument();
      expect(screen.getAllByText(demoSession1.title).length).toBeGreaterThan(0);

      // 2. 展开电脑状态浮层，核对全部 7 大外部代码助手及不可用原因展示齐备
      await user.click(
        screen.getByRole('button', { name: '电脑与 7 大外部助手状态' })
      );
      for (const agentName of ['Codex', 'Claude Code', 'Cursor', 'WorkBuddy', 'agy', 'dsh']) {
        expect(screen.getAllByText(agentName).length).toBeGreaterThan(0);
      }
      expect(screen.getByText('不可用')).toBeInTheDocument();
      expect(screen.getByText('未安装')).toBeInTheDocument();
      // 关浮层
      await user.click(
        screen.getByRole('button', { name: '电脑与 7 大外部助手状态' })
      );

      // 3. 展开内置工作流下拉列表：包含全部 10 项及其通俗简短描述，中途切 wf-review 发送
      await user.click(within(screen.getByRole('main')).getByRole('button', { name: '选择内置工作流技能' }));
      const options = within(screen.getByRole('main')).getAllByRole('option');
      expect(options).toHaveLength(10);
      expect(
        within(screen.getByRole('main')).getByText(/严格只读检查业务契约与工程安全底线/)
      ).toBeInTheDocument();
      await user.click(within(screen.getByRole('main')).getByRole('option', { name: /wf-review/ }));

      // S3：等待审批属于运行中，默认排队；这里显式选择打断以验证工作流随发送落库
      await user.click(
        within(screen.getByRole('main')).getByRole('button', { name: '打断并发送' })
      );

      const composer = screen.getByLabelText('消息输入框');
      await user.type(composer, '审查刚才的改动');
      // S3：等待审批/运行中默认排队，显式选择「打断并发送」才立即发送
      await user.click(within(screen.getByRole('main')).getByRole('button', { name: '打断并发送' }));
      await user.click(within(screen.getByRole('main')).getByRole('button', { name: '发送消息' }));

      const reviewSend = captured.sendBodies.find(
        (body) => body.content === '审查刚才的改动'
      );
      expect(reviewSend?.workflowSkill).toBe('wf-review');
      expect(await screen.findByText(/工作流：wf-review/)).toBeInTheDocument();

      // 4. 点击「批准写入」调用审批决议接口并刷新为只读历史卡（服务端分类 history）
      const workbench = screen.getByRole('main');
      await user.click(within(workbench).getByRole('button', { name: '批准写入' }));
      expect(captured.decision).toBe('approve');
      const approvedHistory = await within(workbench).findByRole('article', { name: '历史审批（只读）' });
      expect(within(approvedHistory).getByText('已批准')).toBeInTheDocument();
      expect(within(approvedHistory).queryByRole('button')).toBeNull();

      // 5. 推送电脑离线事件：发送与语音按钮立刻禁用，离线提示清晰，历史消息依然完整可读
      act(() => {
        emitWorkerOffline?.();
      });
      expect(
        (await screen.findAllByText(/当前暂无在线电脑，请先在电脑端打开并登录 NBot/)).length
      ).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
      expect(
        screen.getByText('历史改动摘要：已分析 README.md 结构。')
      ).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // 场景：伴侣（普通家人）视角严禁发起 /api/v1/code/* 请求，且直访 /code 被拦截至无访问权限页
  it('普通家人端绝不挂载 Code 工作台也不发起 /code 接口请求，直访 /code 显示无访问权限', async () => {
    const codeRequests: string[] = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/code')) {
          codeRequests.push(url);
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', FakeWebSocket);
      render(
        <AuthProvider
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-codeworkspace-2',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      expect(await screen.findByText('无访问权限')).toBeInTheDocument();
      expect(screen.queryByText('Code 远程工作台')).not.toBeInTheDocument();
      expect(codeRequests).toHaveLength(0);
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：拒绝审批按钮交互 + 二次确认安全接入弹窗（InjectWorkflowModal）闭环验证
  it('支持点击「拒绝」更新卡片为已拒绝并支持二次确认安全接入工作流至目标项目', async () => {
    const user = userEvent.setup();
    const captured = {
      decision: null as string | null,
      injectBody: null as Record<string, unknown> | null,
    };
    let approval = pendingApproval;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/auth/me')) {
          return new Response(JSON.stringify({ ok: true, data: { user: ownerUser } }), {
            status: 200, headers: { 'Content-Type': 'application/json' },
          });
        }
        const readyResponse = sessionResponse(url, demoSession1);
        if (readyResponse && !url.includes('/api/v1/code/approvals') &&
            !(url.includes('/messages') && method === 'POST') &&
            !(url.includes('/send-queue') && method === 'GET')) return readyResponse;
        if (url.endsWith('/send-queue')) {
          return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/v1/code/status')) {
          return new Response(JSON.stringify({ ok: true, data: sampleStatus }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === '/api/v1/code/sessions') {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [demoSession1] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/send-queue')) {
          return new Response(JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/api/v1/code/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { decision: string };
          captured.decision = body.decision;
          const decidedAt = new Date().toISOString();
          approval = { ...approval, status: 'rejected', cardClass: 'history', decisionKind: 'deny',
            decidedAt };
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                approvalId: approval.id,
                status: 'rejected',
                decisionKind: 'deny',
                decidedAt,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [approval] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/inject-workflow') && method === 'POST') {
          captured.injectBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                projectId: 'proj-demo',
                copiedFiles: ['.agents/rules/通用工程与表达底线.md'],
                skippedExistingFiles: ['AGENTS.md'],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/workflows')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                sourcePath: '../AICodingWorkFlow/coding_flow',
                bundleVersion: 'cf-test123',
                skills: BUILTIN_WORKFLOW_SKILLS,
                refreshedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      rememberDemoSession();
      vi.stubGlobal('WebSocket', FakeWebSocket);
      render(
        <AuthProvider
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-codeworkspace-3',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      // 1. 点击「拒绝」按钮验证审批状态变更并刷新为只读历史卡
      const workbench = screen.getByRole('main');
      await user.click(await within(workbench).findByRole('button', { name: '拒绝' }));
      expect(captured.decision).toBe('reject');
      const rejectedHistory = await within(workbench).findByRole('article', { name: '历史审批（只读）' });
      expect(within(rejectedHistory).getByText('已拒绝')).toBeInTheDocument();
      expect(within(rejectedHistory).queryByRole('button')).toBeNull();

      // 2. 打开「接入工作流到项目」二次确认弹窗并确认提交
      await user.click(
        screen.getByRole('button', { name: /接入工作流到项目/ })
      );
      expect(
        await screen.findByText(/自动跳过绝不覆盖/)
      ).toBeInTheDocument();
      await user.click(
        screen.getByRole('button', { name: '确认接入（不覆盖已有文件）' })
      );
      expect(captured.injectBody).toEqual({ confirmed: true });
      expect(await screen.findByText(/已安全接入/)).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
