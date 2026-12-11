/**
 * 家庭设置页历史记录交互：
 * - 默认只展示 active 成员与可用邀请码，不请求历史；
 * - hasHistory=true 时显示低调「历史记录」入口，点击才加载已移除成员/失效邀请码；
 * - 无历史时不显示入口。
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InviteSummary, UserSummary } from '@nbot/shared';
import { FamilyMemberCard } from '../src/components/FamilyMemberCard';

const mocks = vi.hoisted(() => ({
  listMembers: vi.fn(),
  listInvites: vi.fn(),
  createInvite: vi.fn(),
  revokeInvite: vi.fn(),
  removeMember: vi.fn(),
  disableMember: vi.fn(),
}));

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({ api: mocks }),
}));

const ACTIVE_MEMBER: UserSummary = {
  id: 'u-active',
  username: 'family_active',
  displayName: '家人甲',
  role: 'family',
  status: 'active',
  avatarColor: 'blue',
};

const REMOVED_MEMBER: UserSummary = {
  id: 'u-removed',
  username: 'family_removed',
  displayName: '已移除家人',
  role: 'family',
  status: 'removed',
  avatarColor: 'blue',
};

const VALID_INVITE: InviteSummary = {
  id: 'invite-valid',
  code: 'VALID001',
  qrPayload: 'nbot://join?code=VALID001',
  maxUses: 1,
  usedCount: 0,
  expiresAt: '2099-01-01T00:00:00.000Z',
  revokedAt: null,
  createdAt: '2026-12-11T10:00:00.000Z',
};

const USED_INVITE: InviteSummary = {
  id: 'invite-used',
  code: 'USED001',
  qrPayload: 'nbot://join?code=USED001',
  maxUses: 1,
  usedCount: 1,
  expiresAt: '2099-01-01T00:00:00.000Z',
  revokedAt: null,
  createdAt: '2026-12-10T10:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listMembers.mockImplementation(async (includeRemoved = false) => ({
    items: includeRemoved ? [ACTIVE_MEMBER, REMOVED_MEMBER] : [ACTIVE_MEMBER],
    hasHistory: true,
  }));
  mocks.listInvites.mockImplementation(async (includeHistory = false) => ({
    items: includeHistory ? [USED_INVITE, VALID_INVITE] : [VALID_INVITE],
    hasHistory: true,
  }));
});

describe('家庭设置页历史记录', () => {
  it('默认只显示当前成员与可用邀请码，不请求历史', async () => {
    render(<FamilyMemberCard />);

    expect(await screen.findByText('家人甲')).toBeTruthy();
    expect(screen.getByText('VALID001')).toBeTruthy();
    expect(screen.queryByText('已移除家人')).toBeNull();
    expect(screen.queryByText('USED001')).toBeNull();
    expect(mocks.listMembers).toHaveBeenCalledWith();
    expect(mocks.listInvites).toHaveBeenCalledWith();
  });

  it('点历史记录才按需加载已移除成员与失效邀请码', async () => {
    const user = userEvent.setup();
    render(<FamilyMemberCard />);

    await screen.findByText('家人甲');
    await user.click(screen.getByRole('button', { name: '历史记录' }));

    expect(await screen.findByText('已移除家人')).toBeTruthy();
    expect(screen.getByText('USED001')).toBeTruthy();
    expect(screen.getByText('已用完')).toBeTruthy();
    expect(mocks.listMembers).toHaveBeenLastCalledWith(true);
    expect(mocks.listInvites).toHaveBeenLastCalledWith(true);
  });

  it('无历史时不显示历史记录入口', async () => {
    mocks.listMembers.mockResolvedValue({
      items: [ACTIVE_MEMBER],
      hasHistory: false,
    });
    mocks.listInvites.mockResolvedValue({
      items: [VALID_INVITE],
      hasHistory: false,
    });
    render(<FamilyMemberCard />);

    await screen.findByText('家人甲');
    expect(screen.queryByRole('button', { name: '历史记录' })).toBeNull();
    await waitFor(() => expect(mocks.listMembers).toHaveBeenCalledTimes(1));
    expect(mocks.listInvites).toHaveBeenCalledTimes(1);
  });
});
