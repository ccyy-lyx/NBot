import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationDto, UserSummary } from '@nbot/shared';
import { ArchivedConversationsSheet } from '../src/components/ArchivedConversationsSheet';
import { DeleteConversationDialog } from '../src/components/DeleteConversationDialog';
import { RenameConversationDialog } from '../src/components/RenameConversationDialog';
import { Sidebar, type SidebarItem } from '../src/components/Sidebar';
import { ToastHost } from '../src/components/ToastHost';

const owner: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const family: UserSummary = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'family',
  displayName: '家人',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const dmItem: SidebarItem = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: '和家庭医生的单聊',
  subtitle: '家庭医生',
  kind: 'dm',
  group: 'chat',
};

const groupItem: SidebarItem = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: '全家日常',
  subtitle: '模式 A · 4 成员',
  kind: 'group',
  group: 'chat',
  groupBots: [
    {
      id: 'bot-1',
      name: '生活助理',
      avatarColor: 'teal',
    },
  ],
};

const archivedBotMember = {
  memberType: 'bot' as const,
  id: 'bot-1',
  name: '生活助理',
  avatarColor: 'teal',
};

const archivedUserMember = {
  memberType: 'user' as const,
  id: owner.id,
  name: owner.displayName,
  avatarColor: 'slate',
};

const archivedGroup: ConversationDto = {
  id: groupItem.id,
  kind: 'group',
  title: groupItem.title,
  createdBy: owner.id,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [archivedUserMember, archivedBotMember],
  archivedAt: '2026-12-05T10:00:00.000Z',
  pinnedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-05T10:00:00.000Z',
};

const archivedDm: ConversationDto = {
  id: dmItem.id,
  kind: 'dm',
  title: dmItem.title,
  createdBy: owner.id,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [archivedUserMember, archivedBotMember],
  archivedAt: '2026-12-04T10:00:00.000Z',
  pinnedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
};

function renderSidebar(
  overrides: Partial<Parameters<typeof Sidebar>[0]> = {},
  items: SidebarItem[] = [dmItem, groupItem]
) {
  const props = {
    user: owner,
    theme: 'light' as const,
    activeNav: 'chat' as const,
    activeItemId: null,
    items,
    availableBots: [],
    onToggleTheme: vi.fn(),
    onSelectNav: vi.fn(),
    onSelectItem: vi.fn(),
    onLogout: vi.fn(),
    onCopyConversationId: vi.fn(),
    onRequestRename: vi.fn(),
    onArchiveConversation: vi.fn(),
    onRequestDelete: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<Sidebar {...props} />) };
}

describe('会话右键菜单', () => {
  it('右键单聊打开菜单，复制 ID 与重命名都只回调当前会话', async () => {
    const user = userEvent.setup();
    const { props } = renderSidebar();

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));

    const menu = screen.getByRole('menu', { name: /和家庭医生的单聊/ });
    expect(
      within(menu).getByRole('menuitem', { name: '复制会话 ID' })
    ).toBeInTheDocument();
    expect(
      within(menu).getByRole('menuitem', { name: '重命名' })
    ).toBeInTheDocument();

    await user.click(
      within(menu).getByRole('menuitem', { name: '复制会话 ID' })
    );
    expect(props.onCopyConversationId).toHaveBeenCalledWith(dmItem.id);

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));
    await user.click(screen.getByRole('menuitem', { name: '重命名' }));
    expect(props.onRequestRename).toHaveBeenCalledWith(dmItem.id);
  });

  it('行尾更多按钮和 Shift+F10 也能打开同一个菜单', async () => {
    const user = userEvent.setup();
    renderSidebar();

    await user.click(
      screen.getByRole('button', { name: '和家庭医生的单聊 更多操作' })
    );
    expect(
      screen.getByRole('menu', { name: /和家庭医生的单聊/ })
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('menuitem', { name: '复制会话 ID' })
    );

    const rowButton = screen
      .getByText('和家庭医生的单聊')
      .closest('button');
    expect(rowButton).not.toBeNull();
    rowButton?.focus();
    fireEvent.keyDown(rowButton!, { key: 'F10', shiftKey: true });
    expect(
      screen.getByRole('menu', { name: /和家庭医生的单聊/ })
    ).toBeInTheDocument();
  });

  it('家人群聊不显示重命名、归档、删除，单聊仍可管理', () => {
    const { props, rerender } = renderSidebar({ user: family }, [
      groupItem,
      dmItem,
    ]);

    fireEvent.contextMenu(screen.getByText('全家日常'));
    const groupMenu = screen.getByRole('menu', { name: /全家日常/ });
    expect(
      within(groupMenu).queryByRole('menuitem', { name: '重命名' })
    ).not.toBeInTheDocument();
    expect(
      within(groupMenu).queryByRole('menuitem', { name: /归档/ })
    ).not.toBeInTheDocument();
    expect(
      within(groupMenu).queryByRole('menuitem', { name: /删除/ })
    ).not.toBeInTheDocument();

    rerender(
      <Sidebar
        {...props}
        user={family}
        items={[groupItem, dmItem]}
        availableBots={[]}
      />
    );

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));
    const dmMenu = screen.getByRole('menu', { name: /和家庭医生的单聊/ });
    expect(
      within(dmMenu).getByRole('menuitem', { name: '重命名' })
    ).toBeInTheDocument();
    expect(
      within(dmMenu).getByRole('menuitem', { name: /归档/ })
    ).toBeInTheDocument();
    expect(
      within(dmMenu).getByRole('menuitem', { name: /删除/ })
    ).toBeInTheDocument();
  });

  it('主人群聊菜单可重命名、归档和删除', () => {
    renderSidebar();

    fireEvent.contextMenu(screen.getByText('全家日常'));
    const menu = screen.getByRole('menu', { name: /全家日常/ });
    expect(
      within(menu).getByRole('menuitem', { name: '重命名' })
    ).toBeInTheDocument();
    expect(
      within(menu).getByRole('menuitem', { name: /归档/ })
    ).toBeInTheDocument();
    expect(
      within(menu).getByRole('menuitem', { name: /删除/ })
    ).toBeInTheDocument();
  });

  it('置顶项进入置顶区，已归档入口可见，置顶菜单可取消', async () => {
    const user = userEvent.setup();
    const onPinConversation = vi.fn();
    const onOpenArchived = vi.fn();
    const { props, rerender } = renderSidebar({
      onPinConversation,
      onOpenArchived,
      archivedCount: 2,
    });

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));
    const menu = screen.getByRole('menu', { name: /和家庭医生的单聊/ });
    await user.click(within(menu).getByRole('menuitem', { name: '置顶' }));
    expect(onPinConversation).toHaveBeenCalledWith(dmItem.id, true);

    await user.click(screen.getByRole('button', { name: /已归档/ }));
    expect(onOpenArchived).toHaveBeenCalledTimes(1);

    rerender(
      <Sidebar
        {...props}
        items={[
          { ...dmItem, pinnedAt: new Date().toISOString() },
          groupItem,
        ]}
      />
    );

    expect(screen.getByText('置顶')).toBeInTheDocument();
    expect(screen.getByLabelText('已置顶')).toBeInTheDocument();

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));
    await user.click(screen.getByRole('menuitem', { name: /取消置顶/ }));
    expect(onPinConversation).toHaveBeenLastCalledWith(dmItem.id, false);
  });
});

describe('重命名弹窗与轻提示', () => {
  it('重命名弹窗回车保存 trim 后的名称', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(
      <RenameConversationDialog
        open
        initialTitle="旧名字"
        saving={false}
        error={null}
        onClose={vi.fn()}
        onSave={onSave}
      />
    );

    const input = screen.getByLabelText('会话名称');
    await user.clear(input);
    await user.type(input, '  新名字  ');
    await user.keyboard('{Enter}');

    expect(onSave).toHaveBeenCalledWith('新名字');
  });

  it('空名称不能保存', () => {
    render(
      <RenameConversationDialog
        open
        initialTitle="旧名字"
        saving={false}
        error={null}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    );

    const input = screen.getByLabelText('会话名称');
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('轻提示的撤销动作会先执行回调再关闭', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    render(
      <ToastHost
        toast={{
          id: 1,
          title: '已归档「全家日常」',
          detail: '可在已归档恢复',
          actionLabel: '撤销',
          onAction,
        }}
        onDismiss={onDismiss}
      />
    );

    await user.click(screen.getByRole('button', { name: '撤销' }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('已归档抽屉与永久删除', () => {
  it('家人只能恢复自己的单聊，群聊不显示永久删除', async () => {
    const user = userEvent.setup();
    const onRestore = vi.fn();
    const onPurge = vi.fn();
    render(
      <ArchivedConversationsSheet
        open
        items={[archivedGroup, archivedDm]}
        isOwner={false}
        onClose={vi.fn()}
        onRestore={onRestore}
        onPurge={onPurge}
      />
    );

    expect(screen.getByText('已归档')).toBeInTheDocument();
    expect(screen.getByText('全家日常')).toBeInTheDocument();
    expect(screen.getByText('和家庭医生的单聊')).toBeInTheDocument();

    // 群聊只有主人能永久删除，家人只看到恢复
    expect(screen.getAllByRole('button', { name: '永久删除' })).toHaveLength(1);
    await user.click(screen.getAllByRole('button', { name: '恢复' })[0]);
    expect(onRestore).toHaveBeenCalledWith(archivedGroup.id);
    await user.click(screen.getByRole('button', { name: '永久删除' }));
    expect(onPurge).toHaveBeenCalledWith(archivedDm.id);
  });

  it('主人能看到群聊永久删除入口', () => {
    render(
      <ArchivedConversationsSheet
        open
        items={[archivedGroup]}
        isOwner
        onClose={vi.fn()}
        onRestore={vi.fn()}
        onPurge={vi.fn()}
      />
    );

    expect(
      screen.getByRole('button', { name: '永久删除' })
    ).toBeInTheDocument();
  });

  it('永久删除必须勾选确认后才能提交', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <DeleteConversationDialog
        open
        title="全家日常"
        kind="group"
        busy={false}
        error={null}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />
    );

    const confirmButton = screen.getByRole('button', { name: '永久删除' });
    expect(confirmButton).toBeDisabled();

    await user.click(screen.getByRole('checkbox'));
    expect(confirmButton).toBeEnabled();
    await user.click(confirmButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
