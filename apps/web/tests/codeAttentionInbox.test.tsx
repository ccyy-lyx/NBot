import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { CodeAttentionEventDto, CodeAttentionListDto, CodeAttentionGroupDto } from '@nbot/shared';
import { CodeAttentionInbox, type CodeAttentionInboxProps } from '../src/components/CodeAttentionInbox';

const occurredAt = '2026-12-14T09:00:00Z';
const approval: CodeAttentionEventDto = {
  id: 'approval', sessionId: 'session-a', kind: 'approval', title: '待审批', sourceId: 'source-a',
  occurredAt, readAt: occurredAt, ignoredAt: null,
};
const failure: CodeAttentionEventDto = {
  ...approval, id: 'failed', kind: 'failed', title: '运行失败', sourceId: null, readAt: null,
};
const group: CodeAttentionGroupDto = {
  id: failure.id, sessionId: failure.sessionId, kind: 'failed', firstAt: occurredAt, lastAt: occurredAt,
  sourceCount: 2, unreadCount: 2, items: [failure], cursor: 'opaque-group-cursor',
};
const empty: CodeAttentionListDto = {
  revision: '15', quiet: false, counts: { unreadCount: 0, pendingCount: 0, ignoredPendingCount: 0 },
  pending: [], recent: [], ignored: [], nextCursor: null,
};

function inbox(overrides: Partial<CodeAttentionInboxProps['state']> = {}) {
  const props: CodeAttentionInboxProps = {
    state: {
      summary: empty, pages: { pending: empty, recent: empty, ignored: empty },
      groups: {}, loading: false, busy: null, error: null, denied: false,
      refresh: vi.fn(), loadPage: vi.fn(), loadGroup: vi.fn(), update: vi.fn(), ...overrides,
    },
    sessions: [], onClose: vi.fn(), onOpenSession: vi.fn(),
  };
  return { ...render(<CodeAttentionInbox {...props} />), props };
}

// M2-A：已读待审批仍出现在待处理区，进入原会话时交付完整定位信息。
it('keeps the read approval actionable from its original session', () => {
  const { props } = inbox({ pages: { pending: { ...empty, pending: [approval] }, recent: empty, ignored: empty } });
  const dialog = screen.getByRole('dialog', { name: '需要你' });
  expect(within(dialog).getByText(/已读 · 仍待处理/)).toBeInTheDocument();
  expect(props.onOpenSession).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: /待审批/ }));
  expect(props.onOpenSession).toHaveBeenCalledWith(approval);
  expect(within(dialog).queryByRole('button', { name: '批准' })).toBeNull();
  expect(within(dialog).queryByRole('button', { name: '标为已读' })).toBeNull();
});

it('offers a single read action for each visible unread pending and expanded activity', () => {
  const unreadApproval = { ...approval, readAt: null };
  const { props } = inbox({ pages: { pending: { ...empty, pending: [unreadApproval] },
    recent: { ...empty, recent: [group] }, ignored: empty } });
  const pending = screen.getByRole('button', { name: /待审批/ }).closest('li')!;
  fireEvent.click(within(pending).getByRole('button', { name: '标为已读' }));
  expect(props.state.update).toHaveBeenCalledWith({ id: approval.id, action: 'read' });
  fireEvent.click(screen.getByRole('button', { name: /运行失败 · 2 条/ }));
  const activity = screen.getByRole('button', { name: /^运行失败 Code 会话/ }).closest('li')!;
  fireEvent.click(within(activity).getByRole('button', { name: '标为已读' }));
  expect(props.state.update).toHaveBeenCalledWith({ id: failure.id, action: 'read' });
  expect(props.onOpenSession).not.toHaveBeenCalled();
});

// M2-B：折叠数为来源数，展开可分页，忽略与撤销只针对一条来源。
it('expands a group, pages its sources, and exposes exact ignore actions', () => {
  const ignored = { ...approval, ignoredAt: occurredAt };
  const { props } = inbox({ pages: { pending: empty, recent: { ...empty, recent: [group] }, ignored: { ...empty, ignored: [ignored] } } });
  const expand = screen.getByRole('button', { name: /运行失败 · 2 条/ });
  expect(expand).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(expand);
  expect(expand).toHaveAttribute('aria-expanded', 'true');
  expect(props.state.loadGroup).toHaveBeenCalledWith(group.id, false);
  fireEvent.click(screen.getByRole('button', { name: '加载更多组内动态' }));
  expect(props.state.loadGroup).toHaveBeenCalledWith(group.id, true);
  fireEvent.click(screen.getByRole('button', { name: '忽略' }));
  expect(props.state.update).toHaveBeenCalledWith({ id: failure.id, action: 'ignore' });
  fireEvent.click(screen.getByRole('button', { name: '已忽略' }));
  fireEvent.click(screen.getByRole('button', { name: '撤销忽略' }));
  expect(props.state.update).toHaveBeenCalledWith({ id: approval.id, action: 'unignore' });
});

// M2-B：免打扰收起动态，待处理和已忽略待处理总数保留。
it('keeps pending items and both pending counts during quiet mode', () => {
  const { props } = inbox({ summary: { ...empty, quiet: true,
    counts: { unreadCount: 0, pendingCount: 2, ignoredPendingCount: 1 } },
  pages: { pending: { ...empty, pending: [approval] }, recent: { ...empty, recent: [group] }, ignored: empty } });
  expect(screen.getByText('2 条待处理（1 条已忽略）')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /待审批/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /运行失败/ })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: '免打扰' }));
  expect(props.state.update).toHaveBeenCalledWith({ quiet: false });
});

// 空态与读取失败提供各自反馈，重试可恢复到空清单。
it('offers a retry and renders the empty sections after a successful fetch', () => {
  const { props, rerender } = inbox({ summary: null, pages: null, error: '暂时无法读取收件箱，请重试。' });
  expect(screen.getByRole('alert')).toHaveTextContent('暂时无法读取收件箱');
  expect(screen.queryByText('没有待处理事项')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(props.state.refresh).toHaveBeenCalledOnce();
  rerender(<CodeAttentionInbox {...props} state={{ ...props.state, summary: empty,
    pages: { pending: empty, recent: empty, ignored: empty }, error: null }} />);
  expect(screen.getByText('没有待处理事项')).toBeInTheDocument();
  expect(screen.getByText('没有最近动态')).toBeInTheDocument();
});

// S22：能力与访问同步的明确中文状态在收件箱内可见（自动暂停 / 旧 Hub 升级 / 部分未确认）。
it('shows capability and visit sync notices for paused, old hub and partial states', () => {
  const { props, rerender } = inbox({ capability: { state: 'paused', manualRead: true, automaticRead: false,
    message: '自动标读暂时暂停，可在收件箱手动标读' } });
  expect(screen.getByRole('status')).toHaveTextContent('自动标读暂时暂停，可在收件箱手动标读');
  rerender(<CodeAttentionInbox {...props} state={{ ...props.state,
    capability: { state: 'old-hub', manualRead: false, automaticRead: false,
      message: '请更新 NBot，或打开同一服务地址的新版网页标读' },
    visitSync: { visitId: 1, sessionId: 'session-a', state: 'partial',
      message: '部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。' } }} />);
  expect(screen.getAllByRole('status').map((node) => node.textContent)).toEqual([
    '请更新 NBot，或打开同一服务地址的新版网页标读',
    '部分事项未能标为已读或确认状态，请打开收件箱查看，或重新进入会话重试。',
  ]);
});

// S22：断网与无权各有独立反馈，绝不画成需要升级。
it('never presents network or denied capability states as upgrade guidance', () => {
  const { props, rerender } = inbox({ capability: { state: 'network-error', manualRead: false, automaticRead: false,
    message: '网络不太顺畅，请稍后再试' } });
  expect(screen.getByRole('status')).toHaveTextContent('网络不太顺畅，请稍后再试');
  expect(screen.queryByText(/请更新 NBot/)).toBeNull();
  rerender(<CodeAttentionInbox {...props} state={{ ...props.state, denied: true,
    capability: { state: 'denied', manualRead: false, automaticRead: false, message: null } }} />);
  expect(screen.getByRole('alert')).toHaveTextContent('无权查看收件箱');
  expect(screen.queryByText(/请更新 NBot/)).toBeNull();
});
