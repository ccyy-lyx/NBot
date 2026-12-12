import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeWorktreeStatusDto } from '@nbot/shared';
import { CodeWorktreePanel } from '../src/components/CodeWorktreePanel';
import { NBotApiClient } from '../src/lib/api';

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
    expect(screen.getByText(/src\/app\.ts/)).toHaveClass('break-all');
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

  it('可以标记或取消保留，保留状态不妨碍用户继续合并', () => {
    const onKeep = vi.fn();
    const onMerge = vi.fn();
    const { rerender } = render(
      <CodeWorktreePanel worktree={status()} onKeep={onKeep} onMerge={onMerge} />
    );
    fireEvent.click(screen.getByRole('button', { name: '保留' }));
    expect(onKeep).toHaveBeenCalledWith(true);

    rerender(
      <CodeWorktreePanel
        worktree={status({ keep: true })}
        onKeep={onKeep}
        onMerge={onMerge}
      />
    );
    expect(screen.getByText('已保留（合并后不自动清理）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '合并回主分支' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '取消保留' }));
    expect(onKeep).toHaveBeenLastCalledWith(false);
  });

  it('请求进行时禁用保留、合并与清理，避免操作交叉', () => {
    render(
      <CodeWorktreePanel
        worktree={status({ keep: true })}
        busy
        onKeep={vi.fn()}
        onMerge={vi.fn()}
        onCleanup={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: '取消保留' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '合并回主分支' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '清理 worktree' })).toBeDisabled();
  });

  it('保留目录的手动清理说明影响，取消确认时不调用清理', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onCleanup = vi.fn();
    render(
      <CodeWorktreePanel worktree={status({ keep: true })} onCleanup={onCleanup} />
    );
    fireEvent.click(screen.getByRole('button', { name: '清理 worktree' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('已标记保留'));
    expect(onCleanup).not.toHaveBeenCalled();
  });
});

describe('B2-3 worktree HTTP 契约', () => {
  it('保留和取消保留使用明确请求体，清理提交确认标记', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    );
    const api = new NBotApiClient({ getAccessToken: () => null });

    await api.keepCodeWorktree('session/1', true);
    await api.keepCodeWorktree('session/1', false);
    await api.cleanupCodeWorktree('session/1');

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ['/api/v1/code/sessions/session%2F1/worktree/keep', 'POST', '{"keep":true}'],
      ['/api/v1/code/sessions/session%2F1/worktree/keep', 'POST', '{"keep":false}'],
      ['/api/v1/code/sessions/session%2F1/worktree/cleanup', 'POST', '{"confirmed":true}'],
    ]);
  });
});
