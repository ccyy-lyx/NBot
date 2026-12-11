import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeMessageDto,
  CodeSessionDto,
  CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { CodeThread } from '../src/components/CodeThread';
import type { NBotApiClient } from '../src/lib/api';

const session: CodeSessionDto = {
  id: 'sess-layout-1',
  projectId: 'proj-demo',
  projectName: 'demo-repo',
  projectAbsPath: 'D:/repos/demo-repo',
  agentId: 'codex',
  title: 'demo-repo · 修复登录',
  activeWorkflowSkill: 'auto',
  status: 'idle',
  externalSessionRef: null,
  permissionMode: 'full',
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
};

const status: CodeWorkspaceStatusDto = {
  online: true,
  nodeId: 'node-1',
  nodeKey: 'primary-pc',
  hostname: 'OWNER-WORKSTATION',
  platform: 'win32',
  lastSeenAt: new Date().toISOString(),
  pendingApprovalsCount: 0,
  agents: {} as CodeWorkspaceStatusDto['agents'],
  projects: [
    {
      id: 'proj-demo',
      workerNodeId: 'node-1',
      name: 'demo-repo',
      absPath: 'D:/repos/demo-repo',
      activeSessionCount: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ],
};

const ownerMessage: CodeMessageDto = {
  id: 'msg-owner-1',
  codeSessionId: session.id,
  senderType: 'owner',
  workflowSkill: 'auto',
  content: '检查项目结构，修复两个测试失败。',
  events: [],
  clientMsgId: null,
  createdAt: '2026-12-10T00:00:00.000Z',
};

const agentMessage: CodeMessageDto = {
  id: 'msg-agent-1',
  codeSessionId: session.id,
  senderType: 'agent',
  workflowSkill: null,
  content: '### 改动说明\n\n- 修复 refresh token\n- 补充测试',
  events: [
    {
      kind: 'thought',
      eventId: 'thought-1',
      detail: '先复现两个失败用例。',
      eventCount: 12,
      eventIds: ['thought-1'],
      timestamp: '2026-12-10T00:00:01.000Z',
    },
    {
      kind: 'tool_call',
      eventId: 'cmd-1',
      providerItemId: 'cmd-1',
      title: 'npm test',
      detail: '26/26 通过',
      commandText: 'npm test',
      tool: { kind: 'command', name: 'npm test', status: 'completed' },
      timestamp: '2026-12-10T00:00:02.000Z',
    },
  ],
  clientMsgId: null,
  createdAt: '2026-12-10T00:00:05.000Z',
};

const api = { uploadCodeAttachment: vi.fn() } as unknown as NBotApiClient;

const abortMessage: CodeMessageDto = {
  id: 'msg-system-abort',
  codeSessionId: session.id,
  senderType: 'system',
  workflowSkill: null,
  content: '任务已被用户中止',
  events: [
    {
      kind: 'error',
      eventId: 'aborted-1',
      detail: '任务已被用户中止',
      timestamp: '2026-12-10T00:00:06.000Z',
    },
  ],
  clientMsgId: null,
  createdAt: '2026-12-10T00:00:06.000Z',
};

function renderThread(overrides: Record<string, unknown> = {}) {
  return render(
    <CodeThread
      api={api}
      status={status}
      sessions={[session]}
      activeSession={session}
      messages={[ownerMessage, agentMessage]}
      approvals={[]}
      selectedWorkflowSkill="auto"
      draft=""
      concurrentCount={1}
      onSelectSession={vi.fn()}
      onCreateSession={vi.fn()}
      onWorkflowSkillChange={vi.fn()}
      onDraftChange={vi.fn()}
      onSend={vi.fn()}
      onAbort={vi.fn()}
      onDecideApproval={vi.fn()}
      onUpdateSettings={vi.fn()}
      onRevokeRule={vi.fn()}
      onInjectWorkflow={vi.fn()}
      {...overrides}
    />
  );
}

describe('M4 Code 全宽布局与过程顺序', () => {
  it('助手消息全宽、无气泡、无可见作者名，工作日志在正文前', () => {
    const { container } = renderThread();
    const assistant = screen.getByTestId('code-assistant-message');
    expect(assistant.className).toContain('w-full');
    expect(assistant.className).not.toContain('rounded-3xl');

    const content = container.querySelector('.code-assistant-content');
    expect(content).toBeTruthy();
    expect(content?.className).not.toContain('rounded-3xl');

    const worklog = container.querySelector('.code-worklog');
    const thinking = container.querySelector('.code-thinking');
    expect(worklog).toBeTruthy();
    expect(thinking).toBeTruthy();
    expect(
      worklog!.compareDocumentPosition(content!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      thinking!.compareDocumentPosition(content!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    expect(container.querySelector('.message-meta')).toBeTruthy();
    expect(screen.getByRole('button', { name: /复制/ })).toBeTruthy();
  });

  it('用户消息仍是右侧气泡', () => {
    const { container } = renderThread();
    const bubble = container.querySelector('.rounded-3xl.rounded-br-md');
    expect(bubble).toBeTruthy();
    expect(bubble?.textContent).toContain('检查项目结构');
  });

  it('正文开始流式后隐藏思考预览', () => {
    const { container } = renderThread({
      messages: [ownerMessage],
      streamingText: '### 正在输出\n\n第一段',
      streamingThought: '先复现两个失败用例。',
      activeSession: { ...session, status: 'running' },
    });
    expect(container.querySelector('.code-thinking')).toBeNull();
    expect(container.querySelector('.message-markdown')).toBeTruthy();
  });

  it('system 错误轮也能看到 Cursor 回退入口', () => {
    const systemMessage = {
      ...agentMessage,
      id: 'msg-system-error',
      senderType: 'system' as const,
      content: '当前 Cursor 通道未返回助手正文',
      events: [
        {
          kind: 'error' as const,
          eventId: 'err-1',
          detail: 'CURSOR_NO_ASSISTANT_TEXT：当前 Cursor 通道未返回助手正文',
          timestamp: '2026-12-10T00:00:06.000Z',
        },
      ],
    };
    renderThread({
      messages: [systemMessage],
      onFallbackCursorAgent: vi.fn(),
    });
    expect(
      screen.getByRole('button', { name: /改用 cursor-agent 新建会话/ })
    ).toBeTruthy();
    expect(document.querySelector('.code-worklog')).toBeTruthy();
  });

  it('用户中止后可从上一条系统消息直接重试任务', async () => {
    const user = userEvent.setup();
    const onRetryLast = vi.fn();
    renderThread({
      activeSession: { ...session, status: 'aborted' },
      messages: [ownerMessage, abortMessage],
      onRetryLast,
    });
    await user.click(screen.getByRole('button', { name: '重试本任务' }));
    expect(onRetryLast).toHaveBeenCalledTimes(1);
  });

  it('运行中不显示重试按钮', () => {
    renderThread({
      activeSession: { ...session, status: 'running' },
      messages: [ownerMessage, abortMessage],
      onRetryLast: vi.fn(),
    });
    expect(
      screen.queryByRole('button', { name: '重试本任务' })
    ).not.toBeInTheDocument();
  });
});
