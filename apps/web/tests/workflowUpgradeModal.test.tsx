/**
 * S3 工作流升级弹窗：
 * - 打开先只读预览，分类与数量正确，无更新时确认禁用；
 * - 无清单提示只复制新增；
 * - 确认后展示结果与部分失败；
 * - 预览后版本冲突展示 409 状态并可重新预览；
 * - 工作区菜单可打开升级入口。
 */
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AuthorizedProjectDto,
  CodeSessionDto,
  WorkflowUpgradeReport,
} from '@nbot/shared';
import { ApiClientError } from '../src/lib/api';
import { CodeWorkspaceList } from '../src/components/CodeWorkspaceList';
import { WorkflowUpgradeModal } from '../src/components/WorkflowUpgradeModal';

function makeReport(
  overrides: Partial<WorkflowUpgradeReport> = {}
): WorkflowUpgradeReport {
  return {
    bundleVersion: 'cf-new-version',
    hasManifest: true,
    files: [
      { path: 'AGENTS.md', category: 'update' },
      { path: '.agents/skills/wf-new/SKILL.md', category: 'add' },
      { path: '.agents/skills/wf-plan/SKILL.md', category: 'latest' },
      {
        path: '.agents/skills/wf-user/SKILL.md',
        category: 'modified',
        reason: '文件已被用户修改，保留不动',
      },
      {
        path: '.agents/skills/wf-old/SKILL.md',
        category: 'removed',
        reason: '上游已移除该文件，保留不动',
      },
    ],
    counts: {
      add: 1,
      update: 1,
      latest: 1,
      modified: 1,
      unmanaged: 0,
      removed: 1,
      failed: 0,
    },
    manifest: {},
    ...overrides,
  };
}

function renderModal(
  overrides: Partial<ComponentProps<typeof WorkflowUpgradeModal>> = {}
) {
  const props = {
    open: true,
    projectId: 'proj-demo',
    projectName: 'demo-repo',
    projectPath: 'D:/repos/demo-repo',
    onClose: vi.fn(),
    onPreview: vi.fn().mockResolvedValue(makeReport()),
    onApply: vi.fn().mockResolvedValue(makeReport()),
    ...overrides,
  };
  return { ...render(<WorkflowUpgradeModal {...props} />), props };
}

describe('S3 工作流升级弹窗', () => {
  it('预览展示分类与数量，确认后按预览版本执行并展示结果', async () => {
    const user = userEvent.setup();
    const applied = makeReport({
      counts: {
        add: 1,
        update: 1,
        latest: 1,
        modified: 1,
        unmanaged: 0,
        removed: 1,
        failed: 0,
      },
    });
    const { props } = renderModal({ onApply: vi.fn().mockResolvedValue(applied) });

    expect(await screen.findByText('将更新（1）')).toBeInTheDocument();
    expect(screen.getByText('将新增（1）')).toBeInTheDocument();
    expect(screen.getByText('跳过：用户已修改（1）')).toBeInTheDocument();
    expect(screen.getByText('上游已移除（保留不动）（1）')).toBeInTheDocument();
    expect(screen.getByText('新增 1')).toBeInTheDocument();
    expect(screen.getByText('更新 1')).toBeInTheDocument();
    expect(props.onPreview).toHaveBeenCalledWith('proj-demo');

    await user.click(
      screen.getByRole('button', { name: '确认升级（写入 2 个文件）' })
    );
    expect(props.onApply).toHaveBeenCalledWith('proj-demo', 'cf-new-version');
    expect(await screen.findByText('工作流升级完成')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument();
  });

  it('无更新时确认禁用，并展示已是新版与跳过原因', async () => {
    const report = makeReport({
      files: [
        { path: '.agents/skills/wf-plan/SKILL.md', category: 'latest' },
        {
          path: 'AGENTS.md',
          category: 'modified',
          reason: '用户改过，保留不动',
        },
      ],
      counts: {
        add: 0,
        update: 0,
        latest: 1,
        modified: 1,
        unmanaged: 0,
        removed: 0,
        failed: 0,
      },
    });
    renderModal({
      onPreview: vi.fn().mockResolvedValue(report),
    });

    expect(await screen.findByText('已是新版（1）')).toBeInTheDocument();
    const confirm = screen.getByRole('button', {
      name: '没有可写入的文件',
    });
    expect(confirm).toBeDisabled();
  });

  it('无清单时提示不接管已有文件，只允许复制新增', async () => {
    const report = makeReport({
      hasManifest: false,
      files: [
        { path: 'AGENTS.md', category: 'unmanaged' },
        { path: '.agents/skills/wf-new/SKILL.md', category: 'add' },
      ],
      counts: {
        add: 1,
        update: 0,
        latest: 0,
        modified: 0,
        unmanaged: 1,
        removed: 0,
        failed: 0,
      },
    });
    renderModal({
      onPreview: vi.fn().mockResolvedValue(report),
    });

    expect(
      await screen.findByText(/该项目没有上次接入清单/)
    ).toBeInTheDocument();
    expect(screen.getByText('跳过：无清单（1）')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '确认升级（写入 1 个文件）' })
    ).toBeEnabled();
  });

  it('预览后版本冲突展示 409 状态，可重新预览', async () => {
    const user = userEvent.setup();
    const onPreview = vi
      .fn()
      .mockResolvedValueOnce(makeReport())
      .mockResolvedValueOnce(makeReport({ bundleVersion: 'cf-second-preview' }));
    const onApply = vi.fn().mockRejectedValue(
      new ApiClientError(409, {
        code: 'VALIDATION_ERROR',
        message: 'Workflow bundle changed before apply',
        userMessage: '工作流已更新，请重新预览',
      })
    );
    renderModal({ onPreview, onApply });

    await user.click(
      await screen.findByRole('button', {
        name: '确认升级（写入 2 个文件）',
      })
    );
    expect(await screen.findByText('预览已过期')).toBeInTheDocument();
    expect(screen.getByText(/本次没有写入任何文件/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '重新预览' }));
    await waitFor(() => expect(onPreview).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole('button', { name: '确认升级（写入 2 个文件）' })
    ).toBeInTheDocument();
  });

  it('部分失败如实展示，不把失败文件算成成功', async () => {
    const user = userEvent.setup();
    const result = makeReport({
      files: [
        { path: 'AGENTS.md', category: 'update' },
        {
          path: '.agents/skills/wf-new/SKILL.md',
          category: 'failed',
          reason: '文件写入失败，请检查目录权限或文件是否被占用',
        },
      ],
      counts: {
        add: 0,
        update: 1,
        latest: 0,
        modified: 0,
        unmanaged: 0,
        removed: 0,
        failed: 1,
      },
    });
    renderModal({ onApply: vi.fn().mockResolvedValue(result) });

    await user.click(
      await screen.findByRole('button', {
        name: '确认升级（写入 2 个文件）',
      })
    );
    expect(
      await screen.findByText(/升级完成：新增 0、更新 1、失败 1/)
    ).toBeInTheDocument();
    expect(screen.getByText('写入失败（1）')).toBeInTheDocument();
    expect(
      screen.getByText('文件写入失败，请检查目录权限或文件是否被占用')
    ).toBeInTheDocument();
  });
});

describe('S3 工作区菜单升级入口', () => {
  const project: AuthorizedProjectDto = {
    id: 'proj-demo',
    workerNodeId: 'node-1',
    name: 'demo-repo',
    absPath: 'D:/repos/demo-repo',
    activeSessionCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
  const sessions: CodeSessionDto[] = [];

  it('点「升级已接入工作流」把项目 ID 交给弹窗', async () => {
    const user = userEvent.setup();
    const onUpgradeWorkflow = vi.fn();
    render(
      <CodeWorkspaceList
        workspaces={[project]}
        sessions={sessions}
        activeSessionId={null}
        onSelectSession={() => {}}
        onNewSession={() => {}}
        onAddWorkspace={() => {}}
        onInjectWorkflow={async () => {}}
        onUpgradeWorkflow={onUpgradeWorkflow}
        onRemoveWorkspace={async () => {}}
      />
    );

    await user.click(
      screen.getByRole('button', { name: 'demo-repo 工作区菜单' })
    );
    await user.click(
      screen.getByRole('menuitem', { name: '升级已接入工作流' })
    );
    expect(onUpgradeWorkflow).toHaveBeenCalledWith('proj-demo');
  });

  it('主力电脑离线时升级入口禁用', async () => {
    const user = userEvent.setup();
    render(
      <CodeWorkspaceList
        workspaces={[project]}
        sessions={sessions}
        activeSessionId={null}
        onSelectSession={() => {}}
        onNewSession={() => {}}
        onAddWorkspace={() => {}}
        onInjectWorkflow={async () => {}}
        onUpgradeWorkflow={vi.fn()}
        onRemoveWorkspace={async () => {}}
        workerOnline={false}
      />
    );

    await user.click(
      screen.getByRole('button', { name: 'demo-repo 工作区菜单' })
    );
    expect(
      screen.getByRole('menuitem', { name: '升级已接入工作流' })
    ).toBeDisabled();
  });
});
