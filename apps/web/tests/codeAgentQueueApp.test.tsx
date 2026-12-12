import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeSessionDto, CodeSubagentRunDto, CodeWorkspaceStatusDto, UserSummary } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const owner: UserSummary = {
  id: 'owner-1',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};
const now = '2026-01-01T00:00:00.000Z';
const workspace = {
  id: 'project-1',
  workerNodeId: 'node-1',
  name: '示例工作区',
  absPath: 'D:/repos/example',
  activeSessionCount: 2,
  createdAt: now,
};
const agents = Object.fromEntries(
  ['codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'].map((id) => [
    id,
    { id, name: id, ready: true, version: '1', transport: 'acp' },
  ])
) as CodeWorkspaceStatusDto['agents'];
const status: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary-pc',
  hostname: 'WORKSTATION',
  platform: 'win32',
  lastSeenAt: now,
  pendingApprovalsCount: 0,
  agents,
  projects: [workspace],
};

function makeSession(id: string, title: string): CodeSessionDto {
  return {
    id,
    projectId: workspace.id,
    projectName: workspace.name,
    projectAbsPath: workspace.absPath,
    agentId: 'agy',
    title,
    activeWorkflowSkill: 'auto',
    status: 'running',
    externalSessionRef: null,
    createdAt: now,
    updatedAt: now,
  };
}

type TestWsEvent = Parameters<ReturnType<typeof useAuth>['emitWsEventForTest']>[0];
let emitWs: ((event: TestWsEvent) => void) | undefined;
let serverSessions: CodeSessionDto[];
let sequence: number;
let pauseSend: boolean;
let pendingSendBody: Record<string, unknown> | undefined;
let finishSend: ((response: Response) => void) | undefined;
let includeChild: boolean;

const childSession: CodeSessionDto = {
  ...makeSession('session-child', 'agy 子任务会话'),
  parentSessionId: 'session-a',
  relationshipToParent: 'subagent',
};
const childRun: CodeSubagentRunDto = {
  id: 'child-run-1', parentSessionId: 'session-a', childSessionId: childSession.id,
  parentRunId: null, childRunId: null, title: '子任务检查', prompt: '检查',
  status: 'running', permissionMode: 'readonly', writable: false, awaited: true,
  role: 'worker', verdict: null, reviewOfSessionId: null, createdAt: now, updatedAt: now,
};

class FakeWebSocket {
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
  close(): void { this.readyState = 3; }
}

function WsBridge() {
  emitWs = useAuth().emitWsEventForTest;
  return null;
}

function stream(
  sessionId: string,
  runId: string,
  kind: 'status' | 'error',
  code: string,
  extra: Record<string, unknown> = {}
) {
  sequence += 1;
  act(() => {
    emitWs?.({
      type: 'code.stream',
      timestamp: now,
      payload: {
        sessionId,
        runId,
        eventId: `event-${sequence}`,
        seq: sequence,
        kind,
        content:
          code === 'AGENT_QUEUE_FULL'
            ? '前面还有 5 个 agy 任务在等待，本次未执行，请稍后重试。'
            : code === 'AGENT_QUEUE_EXPIRED'
              ? '等待超时，已取消，请重新发送。'
              : '排队中',
        payload: { code, agentId: 'agy', clientMsgId: `message-${runId}`, ...extra },
      },
    });
  });
}

async function mountWorkspace(online = false) {
  render(
    <AuthProvider
      disableAutoWs={!online}
      initialSession={{ accessToken: 'test-token', refreshToken: 'test-refresh', user: owner }}
    >
      <WsBridge />
      <AppContent initialPath="/code" />
    </AuthProvider>
  );
  await screen.findAllByText('示例工作区');
  await screen.findAllByText('agy 会话甲');
  await screen.findAllByText('agy 会话乙');
}

describe('agy 队列事件与 App 联动', () => {
  beforeEach(() => {
    localStorage.clear();
    sequence = 0;
    emitWs = undefined;
    pauseSend = false;
    includeChild = false;
    pendingSendBody = undefined;
    finishSend = undefined;
    serverSessions = [makeSession('session-a', 'agy 会话甲'), makeSession('session-b', 'agy 会话乙')];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      let data: unknown = { items: [] };
      if (url.includes('/api/v1/auth/me')) {
        data = { user: owner };
      } else if (pauseSend && url.endsWith('/messages') && init?.method === 'POST') {
        pendingSendBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Promise<Response>((resolve) => { finishSend = resolve; });
      } else if (url.includes('/api/v1/code/status')) {
        data = status;
      } else if (url.includes('/api/v1/code/sessions/') && url.endsWith('/state')) {
        const session = serverSessions.find((item) => url.includes(item.id));
        data = { session };
      } else if (url.endsWith('/sessions/session-a/subagents') && includeChild) {
        data = { items: [childRun] };
      } else if (url.endsWith('/sessions/session-child')) {
        data = childSession;
      } else if (/\/api\/v1\/code\/sessions(?:\?|$)/.test(url)) {
        data = { items: serverSessions };
      }
      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('分别更新两个会话的位置，队首开始后刷新剩余队列', async () => {
    await mountWorkspace();
    const sessionA = screen.getByTitle('agy 会话甲 · agy');
    const sessionB = screen.getByTitle('agy 会话乙 · agy');
    stream('session-a', 'run-a', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 2 });
    stream('session-b', 'run-b', 'status', 'AGENT_QUEUED', { position: 2, queueLength: 2 });
    expect(within(sessionA).getByLabelText('agy 排队第 1 位')).toBeInTheDocument();
    expect(within(sessionB).getByLabelText('agy 排队第 2 位')).toBeInTheDocument();

    stream('session-a', 'run-a', 'status', 'AGENT_STARTED');
    stream('session-b', 'run-b', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    expect(within(sessionA).queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
    expect(within(sessionB).getByLabelText('agy 排队第 1 位')).toBeInTheDocument();
    expect(within(sessionB).queryByLabelText('agy 排队第 2 位')).not.toBeInTheDocument();
  });

  it.each([
    ['AGENT_QUEUE_FULL', /队列已满|队列.*满|前面还有.*任务/],
    ['AGENT_QUEUE_EXPIRED', /等待超时|等待.*过期/],
  ])('%s 终态清理排队与运行态，并显示中文原因', async (code, reason) => {
    await mountWorkspace();
    expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
    if (code === 'AGENT_QUEUE_EXPIRED') {
      stream('session-a', 'run-a', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
      expect(screen.getByLabelText('agy 排队第 1 位')).toBeInTheDocument();
    }
    // Hub 已先把终态写入会话，再向前端广播事件。
    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'idle' } : item
    );
    stream('session-a', 'run-a', 'error', code);
    await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
    expect(screen.queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('agy 队列已满')).not.toBeInTheDocument();
    expect(await screen.findByText(reason)).toBeInTheDocument();
  });

  it('旧轮次过期终态不会清除新轮次的排队位置', async () => {
    await mountWorkspace();
    stream('session-a', 'run-new', 'status', 'AGENT_QUEUED', { position: 2, queueLength: 2 });
    expect(screen.getByLabelText('agy 排队第 2 位')).toBeInTheDocument();
    stream('session-a', 'run-old', 'error', 'AGENT_QUEUE_EXPIRED');
    expect(screen.getByLabelText('agy 排队第 2 位')).toBeInTheDocument();
    expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
    expect(screen.queryByText(/等待超时，已取消/)).not.toBeInTheDocument();
  });

  it('新轮次已开始时，迟到的旧轮次过期终态不会终止新轮次', async () => {
    await mountWorkspace();
    stream('session-a', 'run-new', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    stream('session-a', 'run-new', 'status', 'AGENT_STARTED');
    expect(screen.queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
    expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();

    stream('session-a', 'run-old', 'error', 'AGENT_QUEUE_EXPIRED');
    expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
    expect(screen.queryByText(/等待超时，已取消/)).not.toBeInTheDocument();
  });

  it('任务已开始后，迟到的同一轮次排队状态不能重新出现徽标', async () => {
    await mountWorkspace();
    stream('session-a', 'run-a', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    stream('session-a', 'run-a', 'status', 'AGENT_STARTED');
    expect(screen.queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
    stream('session-a', 'run-a', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    expect(screen.queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
  });

  it.each(['done', 'error'] as const)(
    '新轮次输出时，旧轮次迟到的普通 %s 终态不清空正文',
    async (kind) => {
      await mountWorkspace();
      stream('session-a', 'run-old', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
      stream('session-a', 'run-old', 'status', 'AGENT_STARTED');
      stream('session-a', 'run-new', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
      stream('session-a', 'run-new', 'status', 'AGENT_STARTED');
      act(() => emitWs?.({ type: 'code.stream', timestamp: now, payload: {
        sessionId: 'session-a', runId: 'run-new', eventId: 'new-text',
        seq: ++sequence, kind: 'text', itemId: 'item-new', offset: 0,
        content: '新轮次输出仍在生成', payload: {},
      } }));
      expect(screen.getByText('新轮次输出仍在生成')).toBeInTheDocument();
      act(() => emitWs?.({ type: 'code.stream', timestamp: now, payload: {
        sessionId: 'session-a', runId: 'run-old', eventId: `late-${kind}`,
        seq: ++sequence, kind, content: '', payload: {},
      } }));
      expect(screen.getByText('新轮次输出仍在生成')).toBeInTheDocument();
      expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
    }
  );

  it('旧版事件没有 runId 时仍能收口当前排队与运行态', async () => {
    await mountWorkspace();
    stream('session-a', 'run-a', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    expect(screen.getByLabelText('agy 排队第 1 位')).toBeInTheDocument();
    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'failed' } : item
    );
    act(() => emitWs?.({ type: 'code.stream', timestamp: now, payload: {
      sessionId: 'session-a', eventId: 'legacy-queue-full', seq: ++sequence,
      kind: 'error', content: '队列已满', payload: { code: 'AGENT_QUEUE_FULL' },
    } }));
    expect(screen.queryByLabelText('agy 排队第 1 位')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
    expect(screen.getByText(/agy 队列已满/)).toBeInTheDocument();
  });

  it.each(['AGENT_QUEUE_FULL', 'AGENT_QUEUE_EXPIRED'])(
    '子会话收到 %s 终态后留在子会话并结束运行态',
    async (code) => {
      includeChild = true;
      await mountWorkspace();
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: '子任务检查' }));
      expect(await screen.findByText('agy 子任务会话')).toBeInTheDocument();
      expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
      if (code === 'AGENT_QUEUE_EXPIRED') {
        stream(childSession.id, 'child-run', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
      }
      stream(childSession.id, 'child-run', 'error', code);
      await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
      expect(screen.getAllByText('agy 子任务会话').length).toBeGreaterThan(0);
      expect(screen.getByText(code === 'AGENT_QUEUE_FULL' ? /agy 队列已满/ : /等待超时/)).toBeInTheDocument();
    }
  );

  it('队满终态先于发送回执时，迟到的回执不能复活运行态', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    pauseSend = true;
    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'idle' } : item
    );
    await mountWorkspace(true);
    const user = userEvent.setup();
    await waitFor(() => expect(screen.queryByText(/连接正在恢复/)).not.toBeInTheDocument());
    await user.type(screen.getByLabelText('消息输入框'), '提交这次任务');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(pendingSendBody?.clientMsgId).toBeTruthy());
    const clientMsgId = String(pendingSendBody?.clientMsgId);

    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'failed' } : item
    );
    stream('session-a', 'run-fast', 'error', 'AGENT_QUEUE_FULL', { clientMsgId });
    expect(await screen.findByText(/agy 队列已满/)).toBeInTheDocument();
    expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument();

    await act(async () => finishSend?.(new Response(JSON.stringify({
      ok: true,
      data: {
        message: {
          id: 'message-fast', codeSessionId: 'session-a', senderType: 'owner',
          workflowSkill: 'auto', content: '提交这次任务', events: [],
          clientMsgId, createdAt: now,
        },
        concurrentWarningCount: 1,
      },
    }), { status: 201, headers: { 'Content-Type': 'application/json' } })));
    expect(await screen.findByText('提交这次任务')).toBeInTheDocument();
    expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument();
    expect(screen.getByText(/agy 队列已满/)).toBeInTheDocument();
  });

  it('已开始的旧轮次被新任务替换时，新任务的队满终态仍可收口', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    pauseSend = true;
    await mountWorkspace(true);
    stream('session-a', 'run-previous', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    stream('session-a', 'run-previous', 'status', 'AGENT_STARTED');
    const user = userEvent.setup();
    await waitFor(() => expect(screen.queryByText(/连接正在恢复/)).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '打断并发送' }));
    await user.type(screen.getByLabelText('消息输入框'), '替换旧任务');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(pendingSendBody?.clientMsgId).toBeTruthy());
    const clientMsgId = String(pendingSendBody?.clientMsgId);
    // 旧轮次的排队刷新迟到时，不能抢回新消息的归属。
    stream('session-a', 'run-previous', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'failed' } : item
    );
    stream('session-a', 'run-replacement', 'error', 'AGENT_QUEUE_FULL', { clientMsgId });
    expect(await screen.findByText(/agy 队列已满/)).toBeInTheDocument();
    expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument();
  });

  it.each(['done', 'error'] as const)(
    '普通 %s 终态先于 HTTP 回执时以服务端快照收口',
    async (kind) => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      pauseSend = true;
      serverSessions = serverSessions.map((item) =>
        item.id === 'session-a' ? { ...item, status: 'idle' } : item
      );
      await mountWorkspace(true);
      const user = userEvent.setup();
      await waitFor(() => expect(screen.queryByText(/连接正在恢复/)).not.toBeInTheDocument());
      await user.type(screen.getByLabelText('消息输入框'), '快速结束的任务');
      await user.click(screen.getByRole('button', { name: '发送消息' }));
      await waitFor(() => expect(pendingSendBody?.clientMsgId).toBeTruthy());
      const clientMsgId = String(pendingSendBody?.clientMsgId);
      act(() => emitWs?.({
        type: 'code.session.status', timestamp: now,
        payload: { sessionId: 'session-a', status: 'running' },
      }));
      expect(screen.getByLabelText('运行中发送方式')).toBeInTheDocument();
      serverSessions = serverSessions.map((item) =>
        item.id === 'session-a' ? { ...item, status: kind === 'done' ? 'idle' : 'failed' } : item
      );
      // 一般终态的已验收 DTO 没有消息 ID，仅提供轮次 ID。
      act(() => emitWs?.({
        type: 'code.stream', timestamp: now, payload: {
          sessionId: 'session-a', runId: 'run-fast', eventId: `generic-${kind}`,
          seq: ++sequence, kind, content: '', payload: {},
        },
      }));
      await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
      await act(async () => finishSend?.(new Response(JSON.stringify({
        ok: true,
        data: {
          message: {
            id: `message-${kind}`, codeSessionId: 'session-a', senderType: 'owner',
            workflowSkill: 'auto', content: '快速结束的任务', events: [], clientMsgId, createdAt: now,
          },
          concurrentWarningCount: 1,
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } })));
      expect(await screen.findByText('快速结束的任务')).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
    }
  );

  it('上一轮结束后自动派发本地队列，回执以新轮次状态刷新会话', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    pauseSend = true;
    await mountWorkspace(true);
    stream('session-a', 'run-old', 'status', 'AGENT_QUEUED', { position: 1, queueLength: 1 });
    stream('session-a', 'run-old', 'status', 'AGENT_STARTED');
    const user = userEvent.setup();
    await waitFor(() => expect(screen.queryByText(/连接正在恢复/)).not.toBeInTheDocument());
    await user.type(screen.getByLabelText('消息输入框'), '排队的后续任务');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(await screen.findByLabelText('排队中的任务')).toBeInTheDocument();

    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'idle' } : item
    );
    act(() => emitWs?.({ type: 'code.stream', timestamp: now, payload: {
      sessionId: 'session-a', runId: 'run-old', eventId: 'old-done',
      seq: ++sequence, kind: 'done', content: '', payload: {},
    } }));
    await waitFor(() => expect(pendingSendBody?.clientMsgId).toBeTruthy());
    await waitFor(() => expect(screen.queryByLabelText('运行中发送方式')).not.toBeInTheDocument());
    const clientMsgId = String(pendingSendBody?.clientMsgId);
    serverSessions = serverSessions.map((item) =>
      item.id === 'session-a' ? { ...item, status: 'running' } : item
    );
    await act(async () => finishSend?.(new Response(JSON.stringify({ ok: true, data: {
      message: {
        id: 'queued-message', codeSessionId: 'session-a', senderType: 'owner',
        workflowSkill: 'auto', content: '排队的后续任务', events: [], clientMsgId, createdAt: now,
      },
      concurrentWarningCount: 1,
    } }), { status: 201, headers: { 'Content-Type': 'application/json' } })));
    expect(await screen.findByLabelText('运行中发送方式')).toBeInTheDocument();
  });
});
