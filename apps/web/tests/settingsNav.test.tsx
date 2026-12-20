import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserSummary } from '@nbot/shared';
import { AuthProvider } from '../src/context/AuthContext';
import { SettingsPage } from '../src/pages/SettingsPage';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const partnerUser: UserSummary = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'family_partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

function renderSettings(user: UserSummary) {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'token',
        refreshToken: 'r',
        user,
        loginInstanceId: 'login-settingsnav-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <SettingsPage />
    </AuthProvider>
  );
}

describe('设置页目录', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('主人可从目录跳到模型服务商，家人目录不出现技术配置', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const user = userEvent.setup();
    const { unmount } = renderSettings(ownerUser);
    expect(await screen.findByText(/暂无长期记忆/)).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '设置目录' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '模型服务商' }));
    expect(scrollIntoView).toHaveBeenCalled();
    const target = document.getElementById('settings-providers');
    expect(target).not.toBeNull();
    expect(scrollIntoView.mock.instances[0]).toBe(target);
    unmount();

    renderSettings(partnerUser);
    expect(await screen.findByText(/暂无长期记忆/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '我的记忆' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '模型服务商' })).not.toBeInTheDocument();
    expect(screen.queryByText('大模型服务商与免费语音路由')).not.toBeInTheDocument();
  });
});
