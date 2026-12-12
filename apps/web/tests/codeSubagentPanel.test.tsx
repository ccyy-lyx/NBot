import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CodeSubagentRunDto } from '@nbot/shared';
import { CodeSubagentPanel } from '../src/components/CodeSubagentPanel';

function run(
  overrides: Partial<CodeSubagentRunDto> = {}
): CodeSubagentRunDto {
  return {
    id: 'run-1',
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    parentRunId: null,
    childRunId: null,
    title: '分析差异',
    prompt: '分析这三个文件的差异',
    status: 'running',
    permissionMode: 'readonly',
    writable: false,
    awaited: true,
    role: 'worker',
    verdict: null,
    reviewOfSessionId: null,
    resultSummary: null,
    errorReason: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('B2-1 CodeSubagentPanel', () => {
  it('展示等待中子任务、状态、只读标记与停止/进入入口', () => {
    const onStop = vi.fn();
    const onOpen = vi.fn();
    render(
      <CodeSubagentPanel
        runs={[run()]}
        waiting
        onStop={onStop}
        onOpen={onOpen}
      />
    );
    expect(screen.getByText('等待子任务 1 个')).toBeInTheDocument();
    expect(screen.getByText('运行中')).toBeInTheDocument();
    expect(screen.getByText(/只读/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('停止'));
    expect(onStop).toHaveBeenCalledWith('child-1');
    fireEvent.click(screen.getByText('分析差异'));
    expect(onOpen).toHaveBeenCalledWith('child-1');
    fireEvent.click(screen.getByText('追问'));
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('完成/失败子任务展示结果或错误，不显示停止', () => {
    render(
      <CodeSubagentPanel
        runs={[
          run({
            id: 'run-done',
            title: '已完成任务',
            status: 'done',
            resultSummary: '结果是 42',
            endedAt: '2026-01-01T00:01:00.000Z',
          }),
          run({
            id: 'run-failed',
            title: '失败任务',
            status: 'failed',
            errorReason: '模型超时',
          }),
        ]}
      />
    );
    expect(screen.getByText('完成')).toBeInTheDocument();
    expect(screen.getByText('结果是 42')).toBeInTheDocument();
    expect(screen.getByText('失败')).toBeInTheDocument();
    expect(screen.getByText('模型超时')).toBeInTheDocument();
    expect(screen.queryByText('停止')).not.toBeInTheDocument();
  });

  it('没有子任务时不渲染', () => {
    const { container } = render(<CodeSubagentPanel runs={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
