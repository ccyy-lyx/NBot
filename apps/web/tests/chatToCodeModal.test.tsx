import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatToCodeModal } from '../src/components/ChatToCodeModal';

const project = {
  id: '11111111-1111-4111-8111-111111111111',
  workerNodeId: '22222222-2222-4222-8222-222222222222',
  name: 'NBot',
  absPath: 'D:/works/NBot',
  activeSessionCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('B4-4 Chat 转交 Code', () => {
  it('选择工作区并提交带来源的交接内容', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatToCodeModal
        online
        projects={[project]}
        sourceTitle="周末改造方案"
        initialContent="先改登录页，再补测试。"
        onClose={() => undefined}
        onSubmit={onSubmit}
      />
    );
    expect(screen.getByText('NBot')).toBeInTheDocument();
    fireEvent.click(screen.getByText('创建 Code 会话'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const arg = onSubmit.mock.calls[0]?.[0] as {
      projectId: string;
      content: string;
    };
    expect(arg.projectId).toBe(project.id);
    expect(arg.content).toContain('周末改造方案');
    expect(arg.content).toContain('先改登录页');
  });

  it('离线或没有工作区时禁用提交并给出原因', () => {
    const { rerender } = render(
      <ChatToCodeModal
        online={false}
        projects={[project]}
        sourceTitle="t"
        initialContent="c"
        onClose={() => undefined}
        onSubmit={async () => undefined}
      />
    );
    expect(screen.getByText(/当前暂无在线电脑，连接后才能创建 Code 会话/)).toBeInTheDocument();
    expect(screen.getByText('创建 Code 会话')).toBeDisabled();

    rerender(
      <ChatToCodeModal
        online
        projects={[]}
        sourceTitle="t"
        initialContent="c"
        onClose={() => undefined}
        onSubmit={async () => undefined}
      />
    );
    expect(screen.getByText(/还没有已授权的工作区/)).toBeInTheDocument();
    expect(screen.getByText('创建 Code 会话')).toBeDisabled();
  });
});
