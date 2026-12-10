import { describe, expect, it } from 'vitest';
import {
  filterSidebarItemsByMode,
  type SidebarItem,
} from '../src/components/Sidebar';

const items: SidebarItem[] = [
  { id: 'chat-1', title: '家庭群', subtitle: '闲聊', group: 'chat', mode: 'chat' },
  {
    id: 'code:pending',
    title: '待审批会话',
    subtitle: '1 条敏感改动待审批',
    group: 'code_pending',
    mode: 'code',
    attention: true,
  },
  {
    id: 'code:active',
    title: '修复登录',
    subtitle: 'demo-repo · 执行中',
    group: 'active',
    mode: 'code',
  },
  { id: 'legacy', title: '旧条目', subtitle: '无 mode', group: 'chat' },
];

describe('S7 Chat/Code 侧栏模式隔离', () => {
  it('聊天模式只保留 Chat 条目，Code 待审批与进行中都不混入', () => {
    const visible = filterSidebarItemsByMode(items, 'chat');
    expect(visible.map((item) => item.id)).toEqual(['chat-1', 'legacy']);
  });

  it('编程模式只保留 Code 条目，Chat 会话不混入', () => {
    const visible = filterSidebarItemsByMode(items, 'code');
    expect(visible.map((item) => item.id)).toEqual([
      'code:pending',
      'code:active',
      'legacy',
    ]);
  });

  it('设置页按聊天条目降级，不泄露 Code 待审批', () => {
    const visible = filterSidebarItemsByMode(items, 'settings');
    expect(visible.some((item) => item.group === 'code_pending')).toBe(false);
  });
});
