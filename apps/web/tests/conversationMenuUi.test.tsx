import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { UserSummary } from '@nbot/shared';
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

  it('家人群聊不显示重命名，单聊仍可重命名', () => {
    const { rerender } = renderSidebar({ user: family }, [groupItem, dmItem]);

    fireEvent.contextMenu(screen.getByText('全家日常'));
    const groupMenu = screen.getByRole('menu', { name: /全家日常/ });
    expect(
      within(groupMenu).queryByRole('menuitem', { name: '重命名' })
    ).not.toBeInTheDocument();

    rerender(
      <Sidebar
        user={family}
        theme="light"
        activeNav="chat"
        activeItemId={null}
        items={[groupItem, dmItem]}
        availableBots={[]}
        onToggleTheme={vi.fn()}
        onSelectNav={vi.fn()}
        onSelectItem={vi.fn()}
        onLogout={vi.fn()}
        onCopyConversationId={vi.fn()}
        onRequestRename={vi.fn()}
      />
    );

    fireEvent.contextMenu(screen.getByText('和家庭医生的单聊'));
    expect(
      screen.getByRole('menuitem', { name: '重命名' })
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
    expect(
      screen.getByRole('menuitem', { name: /取消置顶/ })
    ).toBeInTheDocument();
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
