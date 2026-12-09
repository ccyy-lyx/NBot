import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  CodeSessionDto,
  CodeWorkspaceStatusDto,
} from '@nbot/shared';
import { CodeThread } from '../src/components/CodeThread';
import type { NBotApiClient } from '../src/lib/api';

/**
 * S3：运行中发送必须三选一，默认排队（不中止当前轮次）；
 * 选「打断并发送」才走原有发送；排队列表可逐条删除。
 */
const session: CodeSessionDto = {
  id: 'sess-running-1',
  projectId: 'proj-demo',
  projectName: 'demo-repo',
  projectAbsPath: 'D:/repos/demo-repo',
  agentId: 'codex',
  title: 'demo-repo · 正在改登录',
  activeWorkflowSkill: 'auto',
  status: 'running',
  externalSessionRef: null,
  permissionMode: 'full',
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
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

const api = { uploadCodeAttachment: vi.fn() } as unknown as NBotApiClient;

function renderThread(overrides: Record<string, unknown> = {}) {
  const props = {
    api,
    status,
    sessions: [session],
    activeSession: session,
    messages: [],
    approvals: [],
    selectedWorkflowSkill: 'auto' as const,
    draft: '把登录跳转也一起修了',
    concurrentCount: 1,
    onSelectSession: vi.fn(),
    onCreateSession: vi.fn(),
    onWorkflowSkillChange: vi.fn(),
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    onAbort: vi.fn(),
    onDecideApproval: vi.fn(),
    onUpdateSettings: vi.fn(),
    onRevokeRule: vi.fn(),
    onInjectWorkflow: vi.fn(),
    ...overrides,
  };
  return render(<CodeThread {...props} />);
}

describe('S3 运行中发送三选一', () => {
  it('默认为排队：发送只入队，不调用 onSend 中止当前轮次', async () => {
    const onQueueSend = vi.fn();
    const onSend = vi.fn();
    renderThread({ onQueueSend, onSend });

    expect(
      screen.getByRole('button', { name: '排队发送（默认）' })
    ).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(onQueueSend).toHaveBeenCalledTimes(1);
    expect(onQueueSend.mock.calls[0][0]).toBe('把登录跳转也一起修了');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('显式选择「打断并发送」后才走原有发送（会停止当前轮次）', async () => {
    const onQueueSend = vi.fn();
    const onSend = vi.fn();
    renderThread({ onQueueSend, onSend });

    await userEvent.click(
      screen.getByRole('button', { name: '打断并发送' })
    );
    expect(
      screen.getByRole('button', { name: '打断并发送' })
    ).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onQueueSend).not.toHaveBeenCalled();
  });

  it('排队列表展示条数与失败态，并支持逐条删除', async () => {
    const onRemoveQueued = vi.fn();
    renderThread({
      onQueueSend: vi.fn(),
      onRemoveQueued,
      queuedSends: [
        {
          id: 'q1',
          sessionId: session.id,
          content: '第一条排队任务',
          clientMsgId: 'c1',
          workflowSkill: 'auto',
          createdAt: '2026-12-09T10:00:00.000Z',
          status: 'queued',
        },
        {
          id: 'q2',
          sessionId: session.id,
          content: '第二条排队任务',
          clientMsgId: 'c2',
          workflowSkill: 'auto',
          createdAt: '2026-12-09T10:01:00.000Z',
          status: 'failed',
          error: '主力电脑离线',
        },
      ],
    });

    expect(screen.getByText(/排队 2 条/)).toBeInTheDocument();
    expect(screen.getByText(/主力电脑离线/)).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', { name: '删除排队任务 第一条排队任务' })
    );
    expect(onRemoveQueued).toHaveBeenCalledWith('q1');
  });

  it('停止当前轮次调用 onAbort，不清空排队列表', async () => {
    const onAbort = vi.fn().mockResolvedValue(undefined);
    renderThread({
      onQueueSend: vi.fn(),
      onAbort,
      queuedSends: [
        {
          id: 'q1',
          sessionId: session.id,
          content: '第一条排队任务',
          clientMsgId: 'c1',
          workflowSkill: 'auto',
          createdAt: '2026-12-09T10:00:00.000Z',
          status: 'queued',
        },
      ],
    });

    await userEvent.click(
      screen.getByRole('button', { name: '停止当前轮次' })
    );
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/排队 1 条/)).toBeInTheDocument();
  });
});
