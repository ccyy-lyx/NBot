import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AuthorizedProjectDto, CodeSessionDto } from '@nbot/shared';
import { CodeSessionMenu } from '../src/components/CodeSessionMenu';
import { CodeArchivedSheet } from '../src/components/CodeArchivedSheet';
import { DeleteCodeSessionDialog } from '../src/components/DeleteCodeSessionDialog';
import { CodeWorkspaceList } from '../src/components/CodeWorkspaceList';

const now = '2026-12-10T10:00:00.000Z';

const session: CodeSessionDto = {
  id: 'sess-archive-1',
  projectId: 'proj-1',
  projectName: 'demo-repo',
  projectAbsPath: 'D:/demo-repo',
  agentId: 'codex',
  title: '归档测试会话',
  activeWorkflowSkill: 'auto',
  status: 'idle',
  externalSessionRef: null,
  permissionMode: 'full',
  createdAt: now,
  updatedAt: now,
  archivedAt: now,
};

const project: AuthorizedProjectDto = {
  id: 'proj-1',
  workerNodeId: 'node-1',
  name: 'demo-repo',
  absPath: 'D:/demo-repo',
  activeSessionCount: 0,
  createdAt: now,
};

describe('S6 Code 会话菜单、归档抽屉与删除确认', () => {
  it('会话菜单提供归档、复制 ID 与删除', async () => {
    const user = userEvent.setup();
    const onArchive = vi.fn();
    const onCopy = vi.fn();
    const onDelete = vi.fn();
    render(
      <CodeSessionMenu
        session={session}
        onArchive={onArchive}
        onCopy={onCopy}
        onDelete={onDelete}
      />
    );
    await user.click(screen.getByRole('menuitem', { name: /恢复会话/ }));
    await user.click(screen.getByRole('menuitem', { name: /复制会话 ID/ }));
    await user.click(screen.getByRole('menuitem', { name: /永久删除/ }));
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('运行中会话禁用归档与删除，并提示先停止', () => {
    render(
      <CodeSessionMenu
        session={{ ...session, archivedAt: null, status: 'running' }}
        onArchive={vi.fn()}
        onCopy={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(
      (screen.getByRole('menuitem', { name: /归档会话/ }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(
      (screen.getByRole('menuitem', { name: /永久删除/ }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });

  it('未归档会话的永久删除保持禁用，引导先归档', () => {
    render(
      <CodeSessionMenu
        session={{ ...session, archivedAt: null, status: 'idle' }}
        onArchive={vi.fn()}
        onCopy={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(
      (screen.getByRole('menuitem', { name: /永久删除/ }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(screen.getByText(/永久删除/)).toBeTruthy();
  });

  it('已归档抽屉可恢复或永久删除，空态有说明', async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    const onPurge = vi.fn();
    const { rerender } = render(
      <CodeArchivedSheet
        open
        items={[session]}
        onClose={vi.fn()}
        onRestore={onRestore}
        onPurge={onPurge}
      />
    );
    await user.click(screen.getByRole('button', { name: /恢复/ }));
    await user.click(screen.getByRole('button', { name: /永久删除/ }));
    expect(onRestore).toHaveBeenCalledWith(session);
    expect(onPurge).toHaveBeenCalledWith(session);

    rerender(
      <CodeArchivedSheet
        open
        items={[]}
        onClose={vi.fn()}
        onRestore={onRestore}
        onPurge={onPurge}
      />
    );
    expect(screen.getByText(/还没有归档会话/)).toBeTruthy();
  });

  it('侧栏会话行「⋯」可打开归档菜单', async () => {
    const user = userEvent.setup();
    const onArchiveSession = vi.fn();
    render(
      <CodeWorkspaceList
        workspaces={[project]}
        sessions={[{ ...session, archivedAt: null, status: 'idle' }]}
        activeSessionId={null}
        onSelectSession={vi.fn()}
        onNewSession={vi.fn()}
        onAddWorkspace={vi.fn()}
        onInjectWorkflow={vi.fn()}
        onRemoveWorkspace={vi.fn()}
        onArchiveSession={onArchiveSession}
        onDeleteSession={vi.fn()}
        onCopySessionId={vi.fn()}
        archivedCount={1}
        onOpenArchived={vi.fn()}
      />
    );
    await user.click(screen.getByLabelText(/会话操作/));
    await user.click(screen.getByRole('menuitem', { name: /归档会话/ }));
    expect(onArchiveSession).toHaveBeenCalledWith(session.id);
  });

  it('删除弹窗写明影响并需要二次确认', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <DeleteCodeSessionDialog
        open
        sessionTitle="归档测试会话"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />
    );
    expect(screen.getByText(/删除后不可恢复/)).toBeTruthy();
    expect(screen.getByText(/助手本机原生历史不受影响/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /永久删除/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
