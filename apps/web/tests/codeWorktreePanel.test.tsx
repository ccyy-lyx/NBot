import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeWorktreeStatusDto } from '@nbot/shared';
import { CodeWorktreePanel } from '../src/components/CodeWorktreePanel';

function status(
  overrides: Partial<CodeWorktreeStatusDto> = {}
): CodeWorktreeStatusDto {
  return {
    sessionId: 'session-1',
    status: 'ready',
    path: 'D:/nbot-home/worktrees/session-1',
    branch: 'nbot/abcdef12',
    baseRef: 'abc123',
    baseBranch: 'main',
    dirtyFiles: [],
    unpushedCommits: 0,
    merged: false,
    referencedBy: [],
    conflictFiles: [],
    mergeCommit: null,
    error: null,
    checkedAt: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('B2-3 CodeWorktreePanel', () => {
  it('展示路径/分支/状态，合并需二次确认', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onMerge = vi.fn();
    render(
      <CodeWorktreePanel
        worktree={status()}
        onMerge={onMerge}
        onCleanup={vi.fn()}
      />
    );
    expect(screen.getByText('隔离工作树')).toBeInTheDocument();
    expect(screen.getByText('就绪')).toBeInTheDocument();
    expect(screen.getByText('nbot/abcdef12')).toBeInTheDocument();
    fireEvent.click(screen.getByText('合并回主分支'));
    expect(window.confirm).toHaveBeenCalled();
    expect(onMerge).toHaveBeenCalledTimes(1);
  });

  it('冲突时禁用合并，显示冲突文件', () => {
    render(
      <CodeWorktreePanel
        worktree={status({
          status: 'conflict',
          conflictFiles: ['src/app.ts'],
        })}
        onMerge={vi.fn()}
      />
    );
    expect(screen.getByText('有冲突')).toBeInTheDocument();
    expect(screen.getByText(/src\/app\.ts/)).toBeInTheDocument();
    expect(screen.getByText('合并回主分支').closest('button')).toBeDisabled();
  });

  it('清理前二次确认，未提交时显示风险', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onCleanup = vi.fn();
    render(
      <CodeWorktreePanel
        worktree={status({ status: 'dirty', dirtyFiles: ['a.ts', 'b.ts'] })}
        onCleanup={onCleanup}
      />
    );
    expect(screen.getByText('有未提交')).toBeInTheDocument();
    fireEvent.click(screen.getByText('清理 worktree'));
    expect(onCleanup).toHaveBeenCalledTimes(1);
  });

  it('主目录运行不渲染面板', () => {
    const { container } = render(
      <CodeWorktreePanel worktree={status({ status: 'none' })} />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
