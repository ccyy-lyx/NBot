import { useEffect } from 'react';
import {
  act,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BotDto,
  ConversationDto,
  UserSummary,
  WsEvent,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const owner: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const bot: BotDto = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  name: '家庭生活助理',
  roleDesc: '日常起居',
  avatarColor: 'teal',
  systemPrompt: '你是家庭助理。',
  visibility: 'family_shared',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const conversation: ConversationDto = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  kind: 'dm',
  title: '新会话',
  createdBy: owner.id,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [
    {
      memberType: 'user',
      id: owner.id,
      name: owner.displayName,
      avatarColor: 'slate',
      role: 'owner',
    },
    {
      memberType: 'bot',
      id: bot.id,
      name: bot.name,
      avatarColor: bot.avatarColor,
      visibility: 'family_shared',
    },
  ],
  titleSource: 'auto',
  pinnedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const pinnedConversation: ConversationDto = {
  ...conversation,
  pinnedAt: '2026-12-08T10:00:00.000Z',
};

interface FetchMockOptions {
  failPin?: boolean;
  archivedItems?: ConversationDto[];
}

let archivedItems: ConversationDto[] = [];
let emitWs: ((event: WsEvent) => void) | null = null;

function WsBridge() {
  const { emitWsEventForTest } = useAuth();
  useEffect(() => {
    emitWs = emitWsEventForTest;
    return () => {
      emitWs = null;
    };
  }, [emitWsEventForTest]);
  return null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: status < 400, data, error: undefined }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fail(status: number, userMessage: string): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: userMessage,
        userMessage,
      },
    }),
    { status, headers: { 'Content-Type': 'application/json' } }
  );
}

function installFetchMock(
  activeConversation: ConversationDto,
  options: FetchMockOptions = {}
) {
  archivedItems = options.archivedItems ?? [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();

    if (url.includes('/api/v1/conversations/archived')) {
      return json({ items: archivedItems });
    }
    if (url.includes('/api/v1/conversations') && url.includes('/messages')) {
      return json({ items: [] });
    }
    if (url.includes('/api/v1/conversations') && url.includes('/pin')) {
      if (options.failPin) return fail(500, '置顶暂时失败');
      return json({
        conversationId: activeConversation.id,
        pinnedAt: '2026-12-08T11:00:00.000Z',
      });
    }
    if (
      url.includes(`/api/v1/conversations/${activeConversation.id}/restore`)
    ) {
      return json({
        ...activeConversation,
        archivedAt: null,
        // 模拟恢复接口未查询置顶，前端应使用归档项的置顶状态兜底
        pinnedAt: undefined,
      });
    }
    if (url.includes(`/api/v1/conversations/${activeConversation.id}/purge`)) {
      return json({ deletedId: activeConversation.id });
    }
    if (
      url.includes(`/api/v1/conversations/${activeConversation.id}`) &&
      method === 'DELETE'
    ) {
      return json({ archivedId: activeConversation.id });
    }
    if (url.includes('/api/v1/conversation-options')) {
      return json({ bots: [bot], models: [] });
    }
    if (url.includes('/api/v1/conversations')) {
      return json({ items: [activeConversation] });
    }
    if (url.includes('/api/v1/bots')) {
      return json({ items: [bot] });
    }
    return json({});
  });

  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function renderApp(initialPath = '/') {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'refresh-token',
        user: owner,
        loginInstanceId: 'login-conversationmenuapp-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <AppContent initialPath={initialPath} />
      <WsBridge />
    </AuthProvider>
  );
}

describe('M8 App 级会话状态机', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.pushState({}, '', '/');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.history.pushState({}, '', '/');
  });

  it('置顶失败时回滚本地列表并提示', async () => {
    installFetchMock(conversation, { failPin: true });
    const user = userEvent.setup();
    renderApp();

    const more = await screen.findByRole('button', {
      name: '新会话 更多操作',
    });
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: /置顶/ }));

    expect(await screen.findByText('置顶失败')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByLabelText('已置顶')).not.toBeInTheDocument();
    });
  });

  it('归档后 5 秒内撤销，恢复置顶且不重复出现', async () => {
    installFetchMock(pinnedConversation);
    const user = userEvent.setup();
    renderApp();

    const more = await screen.findByRole('button', {
      name: '新会话 更多操作',
    });
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: /归档/ }));

    expect(await screen.findByText('已归档「新会话」')).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: '新会话 更多操作' })
      ).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '撤销' }));

    expect(await screen.findByText('已恢复「新会话」')).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getAllByRole('button', { name: '新会话 更多操作' })
      ).toHaveLength(1);
    });
    expect(screen.getByLabelText('已置顶')).toBeInTheDocument();
  });

  it('永久删除当前打开的会话后回到首页空态', async () => {
    installFetchMock(conversation);
    const user = userEvent.setup();
    window.history.pushState({}, '', `/chat/${conversation.id}`);
    renderApp(`/chat/${conversation.id}`);

    const more = await screen.findByRole('button', {
      name: '新会话 更多操作',
    });
    await user.click(more);
    await user.click(screen.getByRole('menuitem', { name: /删除/ }));

    const checkbox = await screen.findByRole('checkbox');
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: '永久删除' }));

    expect(await screen.findByText('已永久删除「新会话」')).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.pathname).toBe('/');
    });
    expect(screen.getByText(/欢迎来到 NBot/)).toBeInTheDocument();
  });

  it('WS 置顶/归档/删除事件同步主列表与已归档计数', async () => {
    installFetchMock(conversation);
    renderApp();
    await screen.findByRole('button', { name: '新会话 更多操作' });

    act(() => {
      emitWs?.({
        type: 'conversation.pin_changed',
        payload: {
          conversationId: conversation.id,
          pinnedAt: '2026-12-08T11:00:00.000Z',
        },
        timestamp: new Date().toISOString(),
      });
    });
    expect(await screen.findByLabelText('已置顶')).toBeInTheDocument();

    archivedItems = [
      { ...conversation, archivedAt: '2026-12-08T12:00:00.000Z' },
    ];
    act(() => {
      emitWs?.({
        type: 'conversation.archived',
        payload: { conversationId: conversation.id },
        timestamp: new Date().toISOString(),
      });
    });
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: '新会话 更多操作' })
      ).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /已归档/ })
      ).toHaveTextContent('1');
    });

    act(() => {
      emitWs?.({
        type: 'conversation.deleted',
        payload: { conversationId: conversation.id },
        timestamp: new Date().toISOString(),
      });
    });
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /已归档/ })
      ).not.toHaveTextContent('1');
    });
  });
});
