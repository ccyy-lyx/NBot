import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BareModelOption,
  BotDto,
  ConversationDto,
  UserSummary,
} from '@nbot/shared';
import { ErrorCode } from '@nbot/shared';
import { AppContent } from '../src/App';
import { AuthProvider } from '../src/context/AuthContext';
import { ChatThread } from '../src/components/ChatThread';
import { NewConversationModal } from '../src/components/NewConversationModal';
import { Sidebar, type SidebarItem } from '../src/components/Sidebar';
import { ApiClientError, NBotApiClient } from '../src/lib/api';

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

const model: BareModelOption = {
  providerId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  providerName: '测试服务商',
  modelName: 'chat-main',
  vision: 'untested',
  imageGen: false,
};

const dmConversation: ConversationDto = {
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
      name: '主人',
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
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const bareConversation: ConversationDto = {
  ...dmConversation,
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  title: '新会话',
  providerId: model.providerId,
  modelName: model.modelName,
  members: [
    {
      memberType: 'user',
      id: owner.id,
      name: '主人',
      avatarColor: 'slate',
      role: 'owner',
    },
  ],
};

const groupConversation: ConversationDto = {
  ...dmConversation,
  id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  kind: 'group',
  title: '家庭群',
  members: [
    {
      memberType: 'user',
      id: owner.id,
      name: '主人',
      avatarColor: 'slate',
      role: 'owner',
    },
    {
      memberType: 'user',
      id: '22222222-2222-4222-8222-222222222222',
      name: '伴侣',
      avatarColor: 'purple',
      role: 'family',
    },
    {
      memberType: 'bot',
      id: bot.id,
      name: bot.name,
      avatarColor: bot.avatarColor,
      visibility: 'family_shared',
    },
  ],
};

const api = new NBotApiClient({ getAccessToken: () => 'owner-token' });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('M7 多会话与裸模型界面', () => {
  it('侧栏顶部有「新会话」入口，单聊行副标题显示模型名或助手名', async () => {
    const user = userEvent.setup();
    const items: SidebarItem[] = [
      {
        id: dmConversation.id,
        title: '新会话',
        subtitle: bot.name,
        kind: 'dm',
        group: 'chat',
      },
      {
        id: bareConversation.id,
        title: '新会话',
        subtitle: model.modelName,
        kind: 'dm',
        group: 'chat',
      },
    ];
    const onNewConversation = vi.fn();
    render(
      <Sidebar
        user={owner}
        theme="light"
        activeNav="chat"
        activeItemId={null}
        items={items}
        availableBots={[bot]}
        onToggleTheme={vi.fn()}
        onSelectNav={vi.fn()}
        onSelectItem={vi.fn()}
        onSelectBot={vi.fn()}
        onNewConversation={onNewConversation}
        onNewGroup={vi.fn()}
        onLogout={vi.fn()}
      />
    );

    expect(screen.getAllByText('家庭生活助理').length).toBeGreaterThan(0);
    expect(screen.getAllByText('chat-main').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: '新建会话' }));
    expect(onNewConversation).toHaveBeenCalledTimes(1);
  });

  it('新建会话选择器分助手与模型两组，搜索和点选都能触发创建', async () => {
    const user = userEvent.setup();
    const onPickBot = vi.fn();
    const onPickModel = vi.fn();
    render(
      <NewConversationModal
        open
        bots={[bot]}
        models={[model]}
        onClose={vi.fn()}
        onPickBot={onPickBot}
        onPickModel={onPickModel}
      />
    );

    const dialog = screen.getByRole('dialog', { name: '新建会话' });
    expect(within(dialog).getByText('助手 · 带人设')).toBeInTheDocument();
    expect(within(dialog).getByText('模型 · 无人设')).toBeInTheDocument();

    await user.type(screen.getByLabelText('搜索助手或模型'), 'chat-main');
    expect(within(dialog).queryByText('家庭生活助理')).not.toBeInTheDocument();
    await user.click(within(dialog).getByText('chat-main').closest('button')!);
    expect(onPickModel).toHaveBeenCalledWith(model);
  });

  it('裸模型头部显示模型名、未测识图时不显示附图按钮，会话菜单可改名/复制/归档', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn(async () => {});
    const onArchive = vi.fn(async () => {});
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(
      <ChatThread
        api={api}
        userRole="owner"
        conversation={bareConversation}
        messages={[]}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn(async () => {})}
        onStop={vi.fn(async () => {})}
        allowImages={false}
        onRenameConversation={onRename}
        onArchiveConversation={onArchive}
      />
    );

    expect(screen.getByText('chat-main')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加图片' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '会话菜单' }));
    const menu = screen.getByRole('menu', { name: '会话菜单' });
    await user.click(within(menu).getByRole('menuitem', { name: '复制会话 ID' }));
    expect(writeText).toHaveBeenCalledWith(bareConversation.id);

    await user.click(within(menu).getByRole('menuitem', { name: '重命名' }));
    const nameInput = screen.getByLabelText('会话名称');
    await user.clear(nameInput);
    await user.type(nameInput, '晚餐吃什么');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(onRename).toHaveBeenCalledWith('晚餐吃什么');

    await user.click(screen.getByRole('button', { name: '会话菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
    expect(screen.queryByRole('menuitem', { name: '归档' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '确定归档' }));
    expect(onArchive).toHaveBeenCalledTimes(1);
  });

  it('家人群聊仍可复制会话 ID，但不显示改名和归档', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(
      <ChatThread
        api={api}
        userRole="family"
        conversation={groupConversation}
        messages={[]}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn(async () => {})}
        onStop={vi.fn(async () => {})}
      />
    );

    await user.click(screen.getByRole('button', { name: '会话菜单' }));
    const menu = screen.getByRole('menu', { name: '会话菜单' });
    expect(
      within(menu).queryByRole('menuitem', { name: '重命名' })
    ).not.toBeInTheDocument();
    expect(
      within(menu).queryByRole('menuitem', { name: '归档' })
    ).not.toBeInTheDocument();
    await user.click(within(menu).getByRole('menuitem', { name: '复制会话 ID' }));
    expect(writeText).toHaveBeenCalledWith(groupConversation.id);
  });

  it('改名失败只展示中文 userMessage，不露出英文技术错误', async () => {
    const user = userEvent.setup();
    const onRename = vi.fn(async () => {
      throw new ApiClientError(403, {
        code: ErrorCode.FORBIDDEN,
        message: 'Forbidden: owner only',
        userMessage: '只有主人可以重命名群聊',
      });
    });

    render(
      <ChatThread
        api={api}
        userRole="owner"
        conversation={groupConversation}
        messages={[]}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn(async () => {})}
        onStop={vi.fn(async () => {})}
        onRenameConversation={onRename}
      />
    );

    await user.click(screen.getByRole('button', { name: '会话菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '重命名' }));
    const input = screen.getByLabelText('会话名称');
    await user.clear(input);
    await user.type(input, '新标题');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('只有主人可以重命名群聊')).toBeInTheDocument();
    expect(screen.queryByText(/Forbidden: owner only/)).not.toBeInTheDocument();
  });

  it('刷新 /chat/<id> 深链直接回到原会话', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        const json = (data: unknown) =>
          new Response(JSON.stringify({ ok: true, data }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });

        if (url.includes('/api/v1/conversation-options')) {
          return json({ bots: [bot], models: [model] });
        }
        if (url.includes('/api/v1/conversations') && url.includes('/messages')) {
          return json({ items: [] });
        }
        if (url.includes('/api/v1/conversations')) {
          return json({ items: [dmConversation] });
        }
        if (url.includes('/api/v1/bots')) {
          return json({ items: [bot] });
        }
        return json({});
      });

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{ apiBase: '', accessToken: 'owner-token', refreshToken: 'r', user: owner, loginInstanceId: 'login-multisessionui-1', credentialRevision: 1, sid: null, dataEpoch: null }}
        >
          <AppContent initialPath={`/chat/${dmConversation.id}`} />
        </AuthProvider>
      );

      expect(await screen.findByLabelText('消息输入框')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: '配置 新会话' })
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(
          fetchMock.mock.calls.some((call) =>
            String(call[0]).includes(`/api/v1/conversations/${dmConversation.id}/messages`)
          )
        ).toBe(true);
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});
