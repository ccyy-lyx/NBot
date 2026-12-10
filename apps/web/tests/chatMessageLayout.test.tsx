import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessageDto, ConversationDto } from '@nbot/shared';
import { ChatThread } from '../src/components/ChatThread';
import { ChatMessageRow } from '../src/components/message/ChatMessageRow';
import type { NBotApiClient } from '../src/lib/api';

const conversation: ConversationDto = {
  id: 'conv-1',
  kind: 'group',
  title: '家庭群 · 周末预算',
  createdBy: 'u1',
  groupMode: 'C',
  coordinatorBotId: null,
  maxRounds: 6,
  members: [
    {
      memberType: 'user',
      id: 'u1',
      name: '主人',
      avatarColor: 'slate',
      role: 'owner',
    },
    {
      memberType: 'bot',
      id: 'b1',
      name: '家庭生活助理',
      avatarColor: 'teal',
      visibility: 'family_shared',
    },
    {
      memberType: 'bot',
      id: 'b2',
      name: '预算顾问',
      avatarColor: 'green',
      visibility: 'family_shared',
    },
  ],
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
};

const userMessage: ChatMessageDto = {
  id: 'm-user',
  conversationId: conversation.id,
  senderType: 'user',
  senderUserId: 'u1',
  senderBotId: null,
  senderName: '主人',
  content: '比较一下周末露营和民宿的预算。',
  mentions: [],
  clientMsgId: null,
  meta: {},
  createdAt: '2026-12-10T00:00:00.000Z',
};

const botMessage: ChatMessageDto = {
  id: 'm-bot-1',
  conversationId: conversation.id,
  senderType: 'bot',
  senderUserId: null,
  senderBotId: 'b1',
  senderName: '家庭生活助理',
  content: '按两人两天一夜估算：\n\n| 项目 | 露营 | 民宿 |\n| --- | --- | --- |\n| 合计 | ¥680 | ¥1,120 |',
  mentions: [],
  clientMsgId: null,
  meta: {},
  createdAt: '2026-12-10T00:00:01.000Z',
};

const botMessage2: ChatMessageDto = {
  ...botMessage,
  id: 'm-bot-2',
  senderBotId: 'b2',
  senderName: '预算顾问',
  content: '补充一个公式：`总预算 = 交通 + 住宿 + 餐饮 + 活动 + 10% 机动`',
};

const api = { uploadCodeAttachment: vi.fn() } as unknown as NBotApiClient;

function renderThread(messages: ChatMessageDto[], overrides: Record<string, unknown> = {}) {
  return render(
    <ChatThread
      api={api}
      userRole="owner"
      conversation={conversation}
      messages={messages}
      draft=""
      onDraftChange={vi.fn()}
      onSend={vi.fn()}
      onStop={vi.fn()}
      {...overrides}
    />
  );
}

describe('M5 Chat 助手全宽与群聊身份', () => {
  it('助手全宽 Markdown，头像和名字保留；用户仍是气泡', () => {
    const { container } = renderThread([userMessage, botMessage, botMessage2]);
    const assistants = container.querySelectorAll('.chat-assistant-row');
    expect(assistants).toHaveLength(2);
    assistants.forEach((assistant) => {
      expect(assistant.className).toContain('w-full');
      expect(assistant.querySelector('.rounded-3xl')).toBeNull();
      expect(assistant.querySelector('.message-markdown')).toBeTruthy();
      expect(assistant.querySelector('.message-meta')).toBeTruthy();
    });
    expect(screen.getAllByText('家庭生活助理').length).toBeGreaterThan(0);
    expect(screen.getAllByText('预算顾问').length).toBeGreaterThan(0);
    expect(container.querySelector('.rounded-3xl.rounded-br-md')?.textContent).toContain(
      '比较一下周末露营'
    );
    expect(container.querySelector('.message-table-wrap table')).toBeTruthy();
  });

  it('流式回复使用全宽 Markdown，并保留停止生成', () => {
    const { container } = renderThread([], {
      isStreaming: true,
      streamingText: '### 正在算预算\n\n- 露营约 ¥680',
      streamingBotName: '家庭生活助理',
    });
    const assistant = container.querySelector('.chat-assistant-row');
    expect(assistant).toBeTruthy();
    expect(assistant?.querySelector('.rounded-3xl')).toBeNull();
    expect(assistant?.querySelector('.message-markdown')).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止生成' })).toBeTruthy();
  });

  it('ChatMessageRow 单独渲染全宽、头像、名字与复制入口', () => {
    render(
      <ChatMessageRow
        senderName="家庭生活助理"
        avatarColor="teal"
        content={'**结论**：露营更省。'}
        createdAt={'2026-12-10T00:00:01.000Z'}
      />
    );
    expect(screen.getByText('家庭生活助理')).toBeTruthy();
    expect(screen.getByText('结论')).toBeTruthy();
    expect(screen.getByRole('button', { name: /复制/ })).toBeTruthy();
  });
});
