import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type {
  CodeApprovalDto,
  CodeQuestionDto,
  CodeSessionDto,
} from '@nbot/shared';
import { CodeAttentionInbox } from '../src/components/CodeAttentionInbox';

const approval = {
  id: 'a1',
  codeSessionId: 's1',
  sessionTitle: '改登录页',
  workerReqId: 'w1',
  actionType: 'file_write',
  targetPath: 'src/login.tsx',
  diffText: null,
  commandText: null,
  status: 'pending',
  decidedAt: null,
  createdAt: '2026-12-12T01:00:00.000Z',
} as unknown as CodeApprovalDto;

const question = {
  id: 'q1',
  codeSessionId: 's1',
  reqId: 'r1',
  title: '需要确认方向',
  questions: [
    {
      id: 'qq1',
      title: '选 A 还是 B',
      required: true,
      multiple: false,
      allowCustom: false,
      options: [],
    },
  ],
  responseMode: 'blocking',
  status: 'pending',
  createdAt: '2026-12-12T01:01:00.000Z',
} as unknown as CodeQuestionDto;

const session = {
  id: 's1',
  projectId: 'p1',
  projectName: 'NBot',
  title: '改登录页',
  agentId: 'codex',
  status: 'failed',
  updatedAt: '2026-12-12T01:02:00.000Z',
} as unknown as CodeSessionDto;

describe('B3-3 Code 事件收件箱', () => {
  it('聚合待审批与待回答，点击直达会话', () => {
    const onOpenSession = vi.fn();
    render(
      <CodeAttentionInbox
        open
        approvals={[approval]}
        questions={[question]}
        sessions={[session]}
        onClose={() => undefined}
        onOpenSession={onOpenSession}
      />
    );
    expect(screen.getByText(/需要你 · 2/)).toBeInTheDocument();
    expect(screen.getByText(/待审批：file_write/)).toBeInTheDocument();
    expect(screen.getByText(/待回答：需要确认方向/)).toBeInTheDocument();
    expect(screen.getByText(/最近中断/)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/待审批：file_write/));
    expect(onOpenSession).toHaveBeenCalledWith('s1');
  });

  it('空态与免打扰只隐藏最近失败', () => {
    const { rerender } = render(
      <CodeAttentionInbox
        open
        approvals={[]}
        questions={[]}
        sessions={[]}
        onClose={() => undefined}
        onOpenSession={() => undefined}
      />
    );
    expect(screen.getByText(/当前没有待审批或待回答/)).toBeInTheDocument();
    rerender(
      <CodeAttentionInbox
        open
        approvals={[approval]}
        questions={[]}
        sessions={[session]}
        onClose={() => undefined}
        onOpenSession={() => undefined}
      />
    );
    fireEvent.click(screen.getByLabelText(/免打扰/));
    expect(screen.queryByText(/最近中断/)).toBeNull();
    expect(screen.getByText(/待审批：file_write/)).toBeInTheDocument();
  });
});
