import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { BotDto, UserSummary } from '@nbot/shared';
import { Sidebar, type SidebarItem } from '../src/components/Sidebar';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const memberUser: UserSummary = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'family_partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const botA: BotDto = {
  id: 'aaaa1111-1111-4111-8111-111111111111',
  name: '生活助理',
  roleDesc: '日常起居',
  avatarColor: 'teal',
  systemPrompt: '你是生活助理',
  visibility: 'family_shared',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const botB: BotDto = {
  id: 'bbbb2222-2222-4222-8222-222222222222',
  name: '记账助手',
  roleDesc: '记账',
  avatarColor: 'amber',
  systemPrompt: '你是记账助手',
  visibility: 'family_shared',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const groupItem: SidebarItem = {
  id: 'conv-group',
  title: '全家日常',
  subtitle: '模式 discuss · 4 成员',
  kind: 'group',
  groupBots: [{ id: botA.id, name: botA.name, avatarColor: botA.avatarColor }],
  group: 'chat',
};

const dmItem: SidebarItem = {
  id: 'conv-dm',
  title: '和记账助手的单聊',
  subtitle: 'AI 助手单聊',
  kind: 'dm',
  group: 'chat',
};

const pendingItem: SidebarItem = {
  id: 'code:1',
  title: '重构首页',
  subtitle: '2 条敏感改动待审批',
  group: 'code_pending',
};

function renderSidebar(
  overrides: Partial<Parameters<typeof Sidebar>[0]> = {}
) {
  const props = {
    user: ownerUser,
    theme: 'light' as const,
    activeNav: 'chat' as const,
    activeItemId: null,
    items: [groupItem, dmItem],
    availableBots: [botA, botB],
    onToggleTheme: vi.fn(),
    onSelectNav: vi.fn(),
    onSelectItem: vi.fn(),
    onSelectBot: vi.fn(),
    onNewGroup: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<Sidebar {...props} />) };
}

describe('侧栏会话分类与头像菜单', () => {
  it('默认「全部」按群聊 / 单聊 / 助手分组，切换分类后只显示对应内容', async () => {
    const user = userEvent.setup();
    renderSidebar();

    const tablist = screen.getByRole('tablist', { name: '会话分类' });
    expect(within(tablist).getByRole('tab', { name: '全部' })).toHaveAttribute(
      'aria-selected',
      'true'
    );

    expect(screen.getByText('群聊', { selector: 'div' })).toBeInTheDocument();
    expect(screen.getByText('单聊', { selector: 'div' })).toBeInTheDocument();
    expect(screen.getByText('助手', { selector: 'div' })).toBeInTheDocument();
    expect(screen.getByText('全家日常')).toBeInTheDocument();
    expect(screen.getByText('和记账助手的单聊')).toBeInTheDocument();
    expect(screen.getByText('生活助理')).toBeInTheDocument();
    expect(screen.getByText('记账助手')).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '群聊' }));
    expect(screen.getByText('全家日常')).toBeInTheDocument();
    expect(screen.queryByText('和记账助手的单聊')).not.toBeInTheDocument();
    expect(screen.queryByText('生活助理')).not.toBeInTheDocument();
    expect(screen.queryByText('助手')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '单聊' }));
    expect(screen.getByText('和记账助手的单聊')).toBeInTheDocument();
    expect(screen.queryByText('全家日常')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Bot' }));
    expect(screen.getByText('生活助理')).toBeInTheDocument();
    expect(screen.getByText('记账助手')).toBeInTheDocument();
    expect(screen.queryByText('全家日常')).not.toBeInTheDocument();
    expect(screen.queryByText('和记账助手的单聊')).not.toBeInTheDocument();

    expect(window.localStorage.getItem('nbot.sidebar.conversationFilter')).toBe(
      'bot'
    );
  });

  it('重新打开时沿用上次选中的分类，空分类给出对应提示', async () => {
    window.localStorage.setItem('nbot.sidebar.conversationFilter', 'group');
    renderSidebar({ items: [dmItem], availableBots: [] });

    expect(screen.queryByText('和记账助手的单聊')).not.toBeInTheDocument();
    expect(
      screen.getByText('还没有群聊，点右上角的按钮新建一个。')
    ).toBeInTheDocument();
  });

  it('点头像打开个人菜单，可看个人信息并触发设置与退出登录', async () => {
    const user = userEvent.setup();
    const { props } = renderSidebar();

    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    const menu = screen.getByRole('menu', { name: '个人菜单' });
    expect(within(menu).getByRole('menuitem', { name: '个人信息' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: '设置' })).toBeInTheDocument();
    expect(
      within(menu).getByRole('menuitem', { name: '退出登录' })
    ).toBeInTheDocument();

    await user.click(within(menu).getByRole('menuitem', { name: '个人信息' }));
    expect(screen.getByText('@owner')).toBeInTheDocument();
    expect(screen.getByText('身份 · 主人')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '个人信息' }));
    await user.click(screen.getByRole('menuitem', { name: '设置' }));
    expect(props.onSelectNav).toHaveBeenCalledWith('settings');
    expect(
      screen.queryByRole('menu', { name: '个人菜单' })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '退出登录' }));
    expect(props.onLogout).toHaveBeenCalledTimes(1);
    expect(props.onSelectNav).toHaveBeenCalledTimes(1);
  });

  it('点击菜单外或按 Escape 会收起菜单，Code 待办不受聊天分类影响', async () => {
    const user = userEvent.setup();
    renderSidebar({ items: [groupItem, dmItem, pendingItem] });

    await user.click(screen.getByRole('tab', { name: '群聊' }));
    expect(screen.getByText('待处理 · Code 审批')).toBeInTheDocument();
    expect(screen.getByText('重构首页')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    expect(screen.getByRole('menu', { name: '个人菜单' })).toBeInTheDocument();
    await user.click(document.body);
    expect(
      screen.queryByRole('menu', { name: '个人菜单' })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('menu', { name: '个人菜单' })
    ).not.toBeInTheDocument();
  });

  it('家人头像菜单同样可用，且只显示自己的账号信息', async () => {
    const user = userEvent.setup();
    renderSidebar({
      user: memberUser,
      items: [],
      availableBots: [],
      onSelectBot: undefined,
      onNewGroup: undefined,
    });

    expect(
      screen.getByText('暂无历史对话，随时可以开始你的第一条消息。')
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    await user.click(screen.getByRole('menuitem', { name: '个人信息' }));
    expect(screen.getByText('@family_partner')).toBeInTheDocument();
    expect(screen.getByText('身份 · 家庭成员')).toBeInTheDocument();
  });

  it('Code 模式已归档固定在滚动区外、账号栏上方', async () => {
    const user = userEvent.setup();
    const onOpenCodeArchived = vi.fn();
    renderSidebar({
      activeNav: 'code',
      codeSidebar: <div data-testid="code-list">工作区列表</div>,
      codeArchivedCount: 3,
      onOpenCodeArchived,
    });

    const archived = screen.getByRole('button', { name: /已归档/ });
    expect(archived).toHaveTextContent('3');
    // 归档入口不能跟随工作区列表滚动
    expect(archived.closest('.overflow-y-auto')).toBeNull();
    expect(
      screen.getByTestId('code-list').closest('.overflow-y-auto')
    ).not.toBeNull();

    await user.click(archived);
    expect(onOpenCodeArchived).toHaveBeenCalledTimes(1);
  });
});
