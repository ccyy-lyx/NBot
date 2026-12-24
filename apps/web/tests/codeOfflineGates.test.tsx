import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorizedProjectDto,
  CodeWorkspaceStatusDto,
  UserSummary,
} from '@nbot/shared';
import { Sidebar } from '../src/components/Sidebar';
import { CodeWorkspaceList } from '../src/components/CodeWorkspaceList';
import { CodeDraftSession } from '../src/components/CodeDraftSession';

/**
 * S2：电脑离线时，新建会话 / 添加工作区入口必须置灰并给出原因；
 * 历史会话浏览不受影响，恢复在线后自动可点。
 */
const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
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
  activeSessionCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
};

function makeStatus(
  overrides: Partial<CodeWorkspaceStatusDto> = {}
): CodeWorkspaceStatusDto {
  return {
    online: false,
    nodeId: 'node-1',
    nodeKey: 'primary-pc',
    hostname: 'OWNER-WORKSTATION',
    platform: 'win32',
    lastSeenAt: new Date().toISOString(),
    pendingApprovalsCount: 0,
    agents: {} as CodeWorkspaceStatusDto['agents'],
    projects: [demoProject],
    ...overrides,
  };
}

function renderSidebar(workerOnline: boolean) {
  return render(
    <Sidebar
      user={ownerUser}
      theme="light"
      activeNav="code"
      activeItemId={null}
      items={[]}
      onToggleTheme={() => {}}
      onSelectNav={() => {}}
      onSelectItem={() => {}}
      onNewCodeSession={() => {}}
      onLogout={() => {}}
      workerOnline={workerOnline}
    />
  );
}

describe('S2 电脑离线门禁', () => {
  it('侧栏「新建会话」离线置灰并提示原因，在线恢复可点', () => {
    const { rerender } = renderSidebar(false);
    const offlineButton = screen.getByRole('button', { name: '新建会话' });
    expect(offlineButton).toBeDisabled();
    expect(
      screen.getByText('当前暂无在线电脑，请先在电脑端打开并登录 NBot')
    ).toBeInTheDocument();

    rerender(
      <Sidebar
        user={ownerUser}
        theme="light"
        activeNav="code"
        activeItemId={null}
        items={[]}
        onToggleTheme={() => {}}
        onSelectNav={() => {}}
        onSelectItem={() => {}}
        onNewCodeSession={() => {}}
        onLogout={() => {}}
        workerOnline
      />
    );
    expect(screen.getByRole('button', { name: '新建会话' })).toBeEnabled();
  });

  it('工作区列表离线时禁用行尾新建、空态新建与添加工作区', () => {
    const { rerender } = render(
      <CodeWorkspaceList
        workspaces={[demoProject]}
        sessions={[]}
        activeSessionId={null}
        onSelectSession={() => {}}
        onNewSession={() => {}}
        onAddWorkspace={() => {}}
        onInjectWorkflow={async () => {}}
        onRemoveWorkspace={async () => {}}
        workerOnline={false}
      />
    );

    expect(
      screen.getByRole('button', { name: '在 demo-repo 新建会话' })
    ).toBeDisabled();
    expect(
      screen.getAllByRole('button', { name: '添加工作区' })
    ).not.toHaveLength(0);
    for (const button of screen.getAllByRole('button', {
      name: '添加工作区',
    })) {
      expect(button).toBeDisabled();
    }
    expect(
      screen.getByText('当前暂无在线电脑，请先在电脑端打开并登录 NBot')
    ).toBeInTheDocument();

    rerender(
      <CodeWorkspaceList
        workspaces={[demoProject]}
        sessions={[]}
        activeSessionId={null}
        onSelectSession={() => {}}
        onNewSession={() => {}}
        onAddWorkspace={() => {}}
        onInjectWorkflow={async () => {}}
        onRemoveWorkspace={async () => {}}
        workerOnline
      />
    );
    expect(
      screen.getByRole('button', { name: '在 demo-repo 新建会话' })
    ).toBeEnabled();
  });

  it('新会话草稿页离线时禁用添加工作区（有工作区与无工作区两种空态）', () => {
    const { rerender } = render(
      <CodeDraftSession
        status={makeStatus()}
        onAddWorkspace={() => {}}
        onCreateAndSend={async () => {}}
      />
    );

    expect(screen.getByRole('button', { name: '添加工作区' })).toBeDisabled();
    expect(
      screen.getByText(/当前暂无在线电脑.*添加工作区/)
    ).toBeInTheDocument();

    rerender(
      <CodeDraftSession
        status={makeStatus({ projects: [] })}
        onAddWorkspace={() => {}}
        onCreateAndSend={async () => {}}
      />
    );
    expect(
      screen.getByRole('button', { name: '添加第一个工作区' })
    ).toBeDisabled();
  });

  it('在线时草稿页添加入口保持可点', () => {
    render(
      <CodeDraftSession
        status={makeStatus({ online: true })}
        onAddWorkspace={vi.fn()}
        onCreateAndSend={async () => {}}
      />
    );
    expect(screen.getByRole('button', { name: '添加工作区' })).toBeEnabled();
  });
});
