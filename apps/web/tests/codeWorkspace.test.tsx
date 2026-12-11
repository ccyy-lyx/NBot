import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_SKILLS,
  type CodeApprovalDto,
  type CodeMessageDto,
  type CodeSessionDto,
  type CodeWorkspaceStatusDto,
  type UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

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

const pendingApproval: CodeApprovalDto = {
  id: 'apv-1',
  codeSessionId: demoSession1.id,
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
        if (url.includes('/api/v1/code/status')) {
          return new Response(JSON.stringify({ ok: true, data: sampleStatus }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/code/sessions/') && url.endsWith('/state')) {
          return new Response(
            JSON.stringify({ ok: true, data: { session: demoSession1 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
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
                  content: String(captured.sendBody.content ?? ''),
                  events: [],
                  clientMsgId: String(captured.sendBody.clientMsgId ?? ''),
                  createdAt: new Date().toISOString(),
                },
                concurrentWarningCount: 3,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/sessions') && url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [historyMsg] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/sessions')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [demoSession1] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { decision: string };
          captured.decision = body.decision;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                approvalId: pendingApproval.id,
                status: body.decision === 'approve' ? 'approved' : 'rejected',
                decidedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [pendingApproval] } }),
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
      vi.stubGlobal('WebSocket', FakeWebSocket);
      render(
        <AuthProvider
          initialSession={{
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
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

      // 2. 展开主力电脑状态浮层，核对全部 7 大外部代码助手及不可用原因展示齐备
      await user.click(
        screen.getByRole('button', { name: '主力电脑与 7 大外部助手状态' })
      );
      for (const agentName of ['Codex', 'Claude Code', 'Cursor', 'WorkBuddy', 'agy', 'dsh']) {
        expect(screen.getAllByText(agentName).length).toBeGreaterThan(0);
      }
      expect(screen.getByText('不可用')).toBeInTheDocument();
      expect(screen.getByText('未安装')).toBeInTheDocument();
      // 关浮层
      await user.click(
        screen.getByRole('button', { name: '主力电脑与 7 大外部助手状态' })
      );

      // 3. 展开内置工作流下拉列表：包含全部 10 项及其通俗简短描述，中途切 wf-review 发送
      await user.click(screen.getByRole('button', { name: '选择内置工作流技能' }));
      const options = screen.getAllByRole('option');
      expect(options).toHaveLength(10);
      expect(
        screen.getByText(/严格只读检查业务契约与工程安全底线/)
      ).toBeInTheDocument();
      await user.click(screen.getByRole('option', { name: /wf-review/ }));

      // S3：等待审批属于运行中，默认排队；这里显式选择打断以验证工作流随发送落库
      await user.click(
        screen.getByRole('button', { name: '打断并发送' })
      );

      const composer = screen.getByLabelText('消息输入框');
      await user.type(composer, '审查刚才的改动');
      // S3：等待审批/运行中默认排队，显式选择「打断并发送」才立即发送
      await user.click(screen.getByRole('button', { name: '打断并发送' }));
      await user.click(screen.getByRole('button', { name: '发送消息' }));

      const reviewSend = captured.sendBodies.find(
        (body) => body.content === '审查刚才的改动'
      );
      expect(reviewSend?.workflowSkill).toBe('wf-review');
      expect(await screen.findByText(/工作流：wf-review/)).toBeInTheDocument();

      // 4. 点击「批准写入」调用审批决议接口并更新卡片状态为「已批准落盘」
      await user.click(screen.getByRole('button', { name: '批准写入' }));
      expect(captured.decision).toBe('approve');
      expect(await screen.findByText('已批准落盘')).toBeInTheDocument();

      // 5. 推送主力电脑离线事件：发送与语音按钮立刻禁用，离线提示清晰，历史消息依然完整可读
      act(() => {
        emitWorkerOffline?.();
      });
      expect(
        await screen.findByText(/主力电脑离线，请先开机连接/)
      ).toBeInTheDocument();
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
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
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

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/code/status')) {
          return new Response(JSON.stringify({ ok: true, data: sampleStatus }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/code/sessions') && url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [historyMsg] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/sessions')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [demoSession1] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals/') && url.endsWith('/decision')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { decision: string };
          captured.decision = body.decision;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                approvalId: pendingApproval.id,
                status: 'rejected',
                decidedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/code/approvals')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [pendingApproval] } }),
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
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
          }}
        >
          <AppContent initialPath="/code" />
        </AuthProvider>
      );

      // 1. 点击「拒绝」按钮验证审批状态变更
      await user.click(await screen.findByRole('button', { name: '拒绝' }));
      expect(captured.decision).toBe('reject');
      expect(await screen.findByText('已拒绝（本地零改动）')).toBeInTheDocument();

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
