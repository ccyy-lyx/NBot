import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode, type InviteSummary, type UserSummary } from '@nbot/shared';
import { App } from '../src/App';
import { AppShell } from '../src/components/AppShell';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { NBotApiClient } from '../src/lib/api';
import { NBotWsClient } from '../src/lib/wsClient';

const partnerUser: UserSummary = {
  id: '22222222-2222-2222-2222-222222222222',
  username: 'family_partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const disabledMember: UserSummary = {
  id: '33333333-3333-3333-3333-333333333333',
  username: 'family_disabled',
  displayName: '测试亲友',
  role: 'family',
  status: 'disabled',
  avatarColor: 'teal',
};

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const sampleInvite: InviteSummary = {
  id: '44444444-4444-4444-4444-444444444444',
  code: 'ABCD2345',
  qrPayload: 'nbot://join?code=ABCD2345',
  maxUses: 1,
  usedCount: 0,
  expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
  revokedAt: null,
  createdAt: new Date().toISOString(),
};

/** 测试辅助包装器：提供路由切换与 WS 事件触发入口 */
function Harness({
  user,
  startPath = '/',
}: {
  user: UserSummary;
  startPath?: string;
}) {
  return (
    <AuthProvider
      disableAutoWs
      initialSession={{
        accessToken: 'mock-access-token',
        refreshToken: 'mock-refresh-token',
        user,
      }}
    >
      <HarnessInner startPath={startPath} />
    </AuthProvider>
  );
}

function HarnessInner({ startPath }: { startPath: string }) {
  const { user, revokedReason, emitWsEventForTest } = useAuth();
  const [path, setPath] = useState(startPath);

  if (!user) {
    return (
      <div>
        <div data-testid="logged-out-banner">{revokedReason ?? '未登录'}</div>
      </div>
    );
  }

  return (
    <>
      <button type="button" onClick={() => setPath('/code')}>
        模拟地址栏跳转Code
      </button>
      <button type="button" onClick={() => setPath('/settings/system')}>
        模拟地址栏跳转系统设置
      </button>
      <button
        type="button"
        onClick={() =>
          emitWsEventForTest({
            type: 'session.revoked',
            payload: { reason: '账号已被停用或移除，已下线' },
            timestamp: new Date().toISOString(),
          })
        }
      >
        模拟推送移除事件
      </button>
      <AppShell
        theme="light"
        onToggleTheme={() => {}}
        currentPath={path}
        onNavigate={setPath}
      />
    </>
  );
}

describe('S2 双视角主框架、扫码加入、越权拦截与 WS/API 客户端验证', () => {
  // 场景：伴侣新加入无历史数据 -> 空态引导、隐藏 Code/设置、手机端无权页可见、session.revoked 瞬间下线
  it('伴侣视角空态友好、DOM 隐藏受限入口、手机端无权页可见且 session.revoked 瞬间下线', async () => {
    const user = userEvent.setup();
    render(<Harness user={partnerUser} />);

    expect(screen.getByText('欢迎来到 NBot，伴侣')).toBeInTheDocument();
    expect(
      screen.getByText(/暂无历史对话，随时可以开始你的第一条消息/)
    ).toBeInTheDocument();
    expect(screen.queryByText('Code 远程工作台')).not.toBeInTheDocument();
    expect(screen.queryByText('记忆与中枢设置')).not.toBeInTheDocument();

    // 设置与退出登录收进头像菜单，家人同样可见「个人信息 / 设置 / 退出登录」
    await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
    expect(screen.getByRole('menu', { name: '个人菜单' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '个人信息' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '设置' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '退出登录' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('menu', { name: '个人菜单' })
    ).not.toBeInTheDocument();

    // 伴侣手动直访 /code：渲染无访问权限页且 <main> 不含 mobile hidden 类（保证 390px 手机端直接可见）
    await user.click(screen.getByText('模拟地址栏跳转Code'));
    const forbiddenHeading = screen.getByText('无访问权限');
    expect(forbiddenHeading).toBeInTheDocument();
    const mainEl = forbiddenHeading.closest('main');
    expect(mainEl?.classList.contains('flex')).toBe(true);
    expect(mainEl?.classList.contains('hidden')).toBe(false);

    await user.click(screen.getByText('模拟地址栏跳转系统设置'));
    expect(screen.getByText('无访问权限')).toBeInTheDocument();

    // 推送 session.revoked 立即清态退回登录提示
    await act(async () => {
      await user.click(screen.getByText('模拟推送移除事件'));
    });
    expect(screen.getByTestId('logged-out-banner')).toHaveTextContent(
      '账号已被停用或移除，已下线'
    );
  });

  // 场景：主人视角成员管理、真实可扫二维码、作废邀请码与已停用成员仍可移除
  it('主人视角支持成员移除二选一（含已停用成员）、作废邀请码与真实二维码弹窗', async () => {
    let invitesState = [sampleInvite];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('/api/v1/family/members')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { items: [ownerUser, partnerUser, disabledMember] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (
          url.includes(`/api/v1/family/invites/${sampleInvite.id}`) &&
          init?.method === 'DELETE'
        ) {
          invitesState = [
            { ...sampleInvite, revokedAt: new Date().toISOString() },
          ];
          return new Response(
            JSON.stringify({ ok: true, data: invitesState[0] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/family/invites')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: invitesState } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ ok: true, data: { hasOwner: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

    try {
      const user = userEvent.setup();
      render(
        <App
          disableAutoWs
          initialSession={{
            accessToken: 'owner-token',
            refreshToken: 'owner-refresh',
            user: ownerUser,
          }}
          initialPath="/"
        />
      );

      expect(
        screen.getByRole('button', { name: '切换工作模式' })
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '打开个人菜单' }));
      await user.click(screen.getByRole('menuitem', { name: '设置' }));
      expect(await screen.findByText('家庭成员与邀请码管理')).toBeInTheDocument();

      // 活跃成员与已停用成员均可点击「移除」
      const removeBtns = await screen.findAllByRole('button', { name: '移除' });
      expect(removeBtns).toHaveLength(2);
      await user.click(removeBtns[0]);
      expect(screen.getByText('保留历史记录归档（推荐）')).toBeInTheDocument();
      expect(
        screen.getByText('一并永久清空聊天与个人私密记忆')
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '取消' }));

      // 查看标准 ISO 二维码弹窗（包含真实二维码模块且携带 ?code=）
      await user.click(screen.getByRole('button', { name: '查看二维码' }));
      const qrSvg = screen.getByRole('img', { name: /家庭邀请二维码.*\?code=ABCD2345/ });
      expect(qrSvg.querySelectorAll('rect').length).toBeGreaterThan(50);
      await user.click(screen.getByRole('button', { name: '完成' }));

      // 作废邀请码按钮实时更新状态为「已作废」
      await user.click(
        screen.getByRole('button', { name: '作废邀请码 ABCD2345' })
      );
      expect(await screen.findByText('已作废')).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：扫码链接 ?code= 自动回填到家人邀请码加入表单并成功登录进入主页
  it('AuthPage 支持扫码参数 ?code= 自动预填邀请码并完成家人加入', async () => {
    window.history.pushState({}, '', '/?code=SCAN8899');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/auth/status')) {
          return new Response(
            JSON.stringify({ ok: true, data: { hasOwner: true } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/auth/join-invite')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                accessToken: 'joined-token',
                refreshToken: 'joined-refresh',
                user: partnerUser,
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      const user = userEvent.setup();
      render(<App disableAutoWs initialSession={null} />);

      const codeInput = screen.getByPlaceholderText(/输入主人分享的 8 位邀请码/);
      expect(codeInput).toHaveValue('SCAN8899');

      await user.type(
        screen.getByPlaceholderText(/字母、数字或 _ \. -，至少 2 位/),
        'partner'
      );
      await user.type(screen.getByPlaceholderText('设置至少 6 位密码'), 'Family#2026');
      await user.type(
        screen.getByPlaceholderText(/例如：伴侣、妈妈、爸爸/),
        '伴侣'
      );
      await user.click(screen.getByRole('button', { name: '注册并加入家庭空间' }));
      expect(await screen.findByText('欢迎来到 NBot，伴侣')).toBeInTheDocument();
    } finally {
      window.history.pushState({}, '', '/');
      fetchMock.mockRestore();
    }
  });

  // 场景：NBotApiClient 401 过期静默续期重放、403 通知以及 NBotWsClient 首帧 auth 与 4001 禁止重连
  it('NBotApiClient 401 过期自动续期/403 回调与 NBotWsClient 首帧鉴权及 4001 不重连工作正常', async () => {
    let currentAccess = 'expired-token';
    const onForbidden = vi.fn();
    const onAuthRevoked = vi.fn();
    let meCalls = 0;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/auth/me')) {
          meCalls += 1;
          if (meCalls === 1) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: ErrorCode.UNAUTHORIZED,
                  message: 'expired',
                  userMessage: '已过期',
                },
              }),
              { status: 401, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({ ok: true, data: { user: partnerUser } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/auth/refresh')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                accessToken: 'fresh-token',
                refreshToken: 'mock-refresh',
                user: partnerUser,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: ErrorCode.FORBIDDEN,
              message: 'owner only',
              userMessage: '无访问权限',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      });

    try {
      const client = new NBotApiClient({
        getAccessToken: () => currentAccess,
        getRefreshToken: () => 'mock-refresh',
        onTokensRefreshed: (auth) => {
          currentAccess = auth.accessToken;
        },
        onAuthRevoked,
        onForbidden,
      });

      const me = await client.getMe();
      expect(me.user.id).toBe(partnerUser.id);
      expect(currentAccess).toBe('fresh-token');

      await expect(client.listMembers()).rejects.toThrow('owner only');
      expect(onForbidden).toHaveBeenCalledWith('无访问权限');

      // 验证 NBotWsClient 不在 URL 暴露明文 token，通过首帧发送 auth，并在 4001 关闭后不重连
      const createdSockets: Array<{
        url: string;
        sent: string[];
        onopen?: () => void;
        onclose?: (ev: { code: number }) => void;
        close: () => void;
      }> = [];

      class FakeWs {
        public readyState = 1;
        public sent: string[] = [];
        public onopen?: () => void;
        public onmessage?: (ev: { data: string }) => void;
        public onclose?: (ev: { code: number }) => void;
        constructor(public url: string) {
          createdSockets.push(this);
        }
        send(data: string) {
          this.sent.push(data);
        }
        close() {
          this.readyState = 3;
        }
      }

      const wsRevoked = vi.fn();
      const wsClient = new NBotWsClient({
        token: 'secret-jwt-token',
        onRevoked: wsRevoked,
        WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      });
      wsClient.connect();
      expect(createdSockets).toHaveLength(1);
      expect(createdSockets[0].url).not.toContain('secret-jwt-token');

      createdSockets[0].onopen?.();
      expect(JSON.parse(createdSockets[0].sent[0])).toEqual({
        type: 'auth',
        token: 'secret-jwt-token',
      });

      createdSockets[0].onclose?.({ code: 4001 });
      expect(wsRevoked).toHaveBeenCalledTimes(1);
      wsClient.dispose();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：通过真实 AuthProvider 验证 401 UNAUTHORIZED 自动续期后同步更新 tokenRef 并携带新 Bearer 重放成功
  it('AuthProvider 下令牌过期经 /auth/refresh 同步更新 tokenRef 后立即带新 Bearer 重放成功', async () => {
    const authHeadersSeen: string[] = [];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const authHeader = new Headers(init?.headers).get('Authorization') ?? '';
        if (url.includes('/api/v1/auth/me')) {
          authHeadersSeen.push(authHeader);
          if (authHeader === 'Bearer old-expired-jwt') {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: ErrorCode.UNAUTHORIZED,
                  message: 'expired',
                  userMessage: '已过期',
                },
              }),
              { status: 401, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({ ok: true, data: { user: partnerUser } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/auth/refresh')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                accessToken: 'brand-new-jwt',
                refreshToken: 'valid-refresh',
                user: partnerUser,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    function Probe() {
      const { api, accessToken } = useAuth();
      const [loadedName, setLoadedName] = useState('');
      return (
        <div>
          <span data-testid="probe-token">{accessToken}</span>
          <span data-testid="probe-name">{loadedName}</span>
          <button
            type="button"
            onClick={async () => {
              const res = await api.getMe();
              setLoadedName(res.user.displayName);
            }}
          >
            拉取当前用户
          </button>
        </div>
      );
    }

    try {
      const user = userEvent.setup();
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            accessToken: 'old-expired-jwt',
            refreshToken: 'valid-refresh',
            user: partnerUser,
          }}
        >
          <Probe />
        </AuthProvider>
      );

      await user.click(screen.getByRole('button', { name: '拉取当前用户' }));
      expect(await screen.findByTestId('probe-name')).toHaveTextContent('伴侣');
      expect(screen.getByTestId('probe-token')).toHaveTextContent(
        'brand-new-jwt'
      );
      expect(authHeadersSeen).toEqual([
        'Bearer old-expired-jwt',
        'Bearer brand-new-jwt',
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
