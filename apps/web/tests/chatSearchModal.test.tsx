import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatSearchModal } from '../src/components/ChatSearchModal';
import type { NBotApiClient } from '../src/lib/api';

const hit = {
  messageId: '11111111-1111-4111-8111-111111111111',
  conversationId: '22222222-2222-4222-8222-222222222222',
  conversationTitle: '周末计划',
  senderType: 'user' as const,
  senderName: '小明',
  content: '周六上午十点在小花园集合',
  snippet: '…周六上午十点在小花园集合…',
  createdAt: '2026-01-01T10:00:00.000Z',
};

describe('B1-1 Chat 历史检索弹层', () => {
  it('输入中文后展示结果，点击回调消息与关闭', async () => {
    const searchChatMessages = vi.fn().mockResolvedValue({ items: [hit] });
    const onClose = vi.fn();
    const onSelect = vi.fn();
    render(
      <ChatSearchModal
        api={{ searchChatMessages } as unknown as NBotApiClient}
        conversationId="22222222-2222-4222-8222-222222222222"
        onClose={onClose}
        onSelect={onSelect}
      />
    );

    fireEvent.change(screen.getByPlaceholderText(/搜索聊天记录/), {
      target: { value: '小花园' },
    });
    expect(await screen.findByText(/周六上午十点在小花园集合/)).toBeInTheDocument();
    expect(searchChatMessages).toHaveBeenCalledWith(
      '小花园',
      '22222222-2222-4222-8222-222222222222'
    );

    fireEvent.click(screen.getByText(/周六上午十点在小花园集合/));
    expect(onSelect).toHaveBeenCalledWith(hit);
  });

  it('空结果与失败都有明确提示', async () => {
    const searchChatMessages = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockRejectedValueOnce(new Error('network'));
    render(
      <ChatSearchModal
        api={{ searchChatMessages } as unknown as NBotApiClient}
        onClose={() => undefined}
        onSelect={() => undefined}
      />
    );
    const input = screen.getByPlaceholderText(/搜索聊天记录/);
    fireEvent.change(input, { target: { value: '不存在' } });
    expect(await screen.findByText('没有找到匹配的聊天记录')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: '失败' } });
    await waitFor(() =>
      expect(screen.getByText('搜索失败，请稍后重试')).toBeInTheDocument()
    );
  });
});
