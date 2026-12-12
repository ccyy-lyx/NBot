import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorizedProjectDto,
  CodeAgentActivityDto,
  CodeSessionDto,
} from '@nbot/shared';
import { CodeWorkspaceList } from '../src/components/CodeWorkspaceList';

const workspace: AuthorizedProjectDto = {
  id: 'proj-1',
  workerNodeId: 'node-1',
  name: 'demo-repo',
  absPath: 'D:/repos/demo-repo',
  activeSessionCount: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const session: CodeSessionDto = {
  id: 'sess-agy-1',
  projectId: 'proj-1',
  projectName: 'demo-repo',
  agentId: 'agy',
  title: 'agy 测试会话',
  activeWorkflowSkill: 'auto',
  status: 'running',
  externalSessionRef: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const activity: CodeAgentActivityDto = {
  agentId: 'agy',
  sessionId: session.id,
  sessionTitle: session.title,
  state: 'running',
  queueLength: 0,
  startedAt: '2026-01-01T00:00:00.000Z',
  lastHeartbeatAt: '2026-01-01T00:00:15.000Z',
  updatedAt: '2026-01-01T00:00:15.000Z',
};

function renderList(agentActivity: CodeAgentActivityDto | null) {
  return render(
    <CodeWorkspaceList
      workspaces={[workspace]}
      sessions={[session]}
      activeSessionId={session.id}
      agentActivity={agentActivity}
      onSelectSession={vi.fn()}
      onNewSession={vi.fn()}
      onAddWorkspace={vi.fn()}
      onInjectWorkflow={async () => undefined}
      onRemoveWorkspace={async () => undefined}
      workerOnline
    />
  );
}

describe('B2-2 Code 会话活动徽标', () => {
  it('正在运行的会话显示 agy 徽标，空闲后消失', () => {
    const { rerender } = renderList(activity);
    expect(screen.getByLabelText('agy 正在运行')).toBeInTheDocument();

    rerender(
      <CodeWorkspaceList
        workspaces={[workspace]}
        sessions={[session]}
        activeSessionId={session.id}
        agentActivity={null}
        onSelectSession={vi.fn()}
        onNewSession={vi.fn()}
        onAddWorkspace={vi.fn()}
        onInjectWorkflow={async () => undefined}
        onRemoveWorkspace={async () => undefined}
        workerOnline
      />
    );
    expect(screen.queryByLabelText('agy 正在运行')).not.toBeInTheDocument();
  });

  it('状态未知的会话显示红色徽标', () => {
    renderList({ ...activity, state: 'stale' });
    expect(screen.getByLabelText('agy 状态未知')).toBeInTheDocument();
  });

  it('排队中的会话显示排队位置', () => {
    render(
      <CodeWorkspaceList
        workspaces={[workspace]}
        sessions={[session]}
        activeSessionId={null}
        agentActivity={null}
        agentQueueBySession={{ [session.id]: { position: 2, queueLength: 3 } }}
        onSelectSession={vi.fn()}
        onNewSession={vi.fn()}
        onAddWorkspace={vi.fn()}
        onInjectWorkflow={async () => undefined}
        onRemoveWorkspace={async () => undefined}
        workerOnline
      />
    );
    const badge = screen.getByLabelText('agy 排队第 2 位');
    expect(badge).toBeInTheDocument();
    // 排队提示沿用深浅主题各自的警示色，避免深色模式出现浅色底。
    expect(badge.getAttribute('style')).toContain('var(--warn-bg)');
    expect(badge.getAttribute('style')).toContain('var(--warn-text)');
  });

  it('等待子任务的会话显示等待中徽标', () => {
    render(
      <CodeWorkspaceList
        workspaces={[workspace]}
        sessions={[{ ...session, status: 'waiting_subagent' }]}
        activeSessionId={null}
        agentActivity={null}
        onSelectSession={vi.fn()}
        onNewSession={vi.fn()}
        onAddWorkspace={vi.fn()}
        onInjectWorkflow={async () => undefined}
        onRemoveWorkspace={async () => undefined}
        workerOnline
      />
    );
    expect(screen.getByLabelText('等待子任务')).toBeInTheDocument();
  });
});
