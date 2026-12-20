import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type {
  BotDto,
  ConversationDto,
  UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { CreateGroupModal } from '../src/components/CreateGroupModal';
import { AuthProvider, useAuth } from '../src/context/AuthContext';

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const partnerUser: UserSummary = {
  id: '22222222-2222-2222-2222-222222222222',
  username: 'partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const sharedBotA: BotDto = {
  id: 'aaaa1111-1111-4111-8111-111111111111',
  name: '旅行大总管',
  roleDesc: '主控调度',
  avatarColor: 'teal',
  systemPrompt: '你是旅行大总管',
  visibility: 'family_shared',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const sharedBotB: BotDto = {
  id: 'bbbb2222-2222-4222-8222-222222222222',
  name: '行程策划师',
  roleDesc: '路线交通',
  avatarColor: 'blue',
  systemPrompt: '你是行程策划师',
  visibility: 'family_shared',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const secretBot: BotDto = {
  id: 'cccc3333-3333-4333-8333-333333333333',
  name: '个人技术私密参谋',
  roleDesc: '仅主人可见',
  avatarColor: 'purple',
  systemPrompt: '私密',
  visibility: 'owner_only',
  providerId: null,
  modelName: null,
  capabilities: {},
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const soloGroup: ConversationDto = {
  id: 'dddd4444-4444-4444-8444-444444444444',
  kind: 'group',
  title: '专属参谋群',
  createdBy: ownerUser.id,
  groupMode: 'B',
  coordinatorBotId: sharedBotA.id,
  maxRounds: 5,
  members: [
    {
      memberType: 'user',
      id: ownerUser.id,
      name: '主人',
      avatarColor: 'slate',
      role: 'owner',
    },
    {
      memberType: 'bot',
      id: sharedBotA.id,
      name: sharedBotA.name,
      avatarColor: sharedBotA.avatarColor,
      visibility: 'family_shared',
    },
    {
      memberType: 'bot',
      id: sharedBotB.id,
      name: sharedBotB.name,
      avatarColor: sharedBotB.avatarColor,
      visibility: 'family_shared',
    },
  ],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const familyGroup: ConversationDto = {
  id: 'eeee5555-5555-4555-8555-555555555555',
  kind: 'group',
  title: '一家人家庭群',
  createdBy: ownerUser.id,
  groupMode: 'A',
  coordinatorBotId: null,
  maxRounds: 5,
  members: [
    {
      memberType: 'user',
      id: ownerUser.id,
      name: '主人',
      avatarColor: 'slate',
      role: 'owner',
    },
    {
      memberType: 'user',
      id: partnerUser.id,
      name: '伴侣',
      avatarColor: 'purple',
      role: 'family',
    },
    {
      memberType: 'bot',
      id: sharedBotA.id,
      name: sharedBotA.name,
      avatarColor: sharedBotA.avatarColor,
      visibility: 'family_shared',
    },
    {
      memberType: 'bot',
      id: sharedBotB.id,
      name: sharedBotB.name,
      avatarColor: sharedBotB.avatarColor,
      visibility: 'family_shared',
    },
  ],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('S8 新建群聊弹窗、三灵偶群头像、悬浮协作进度胶囊与打断交互验证', () => {
  // 场景：伴侣切模式 C（无权看轮数调节控件）+ 点击「发起讨论」发消息带 triggerCollab: true + 输入 @ 弹出助手选择
  it('伴侣可切模式 C 且 DOM 无轮数上限控件，发起讨论携带 triggerCollab=true 且支持 @ 助手选择', async () => {
    const user = userEvent.setup();
    const captured: {
      modePatchBody: Record<string, unknown> | null;
      lastSendBody: Record<string, unknown> | null;
    } = {
      modePatchBody: null,
      lastSendBody: null,
    };
    let currentConv: ConversationDto = { ...familyGroup };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/bots')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [sharedBotA, sharedBotB] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/mode') && method === 'PATCH') {
          captured.modePatchBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          currentConv = {
            ...currentConv,
            groupMode: captured.modePatchBody.groupMode as 'A' | 'B' | 'C',
            maxRounds: 6,
          };
          return new Response(JSON.stringify({ ok: true, data: currentConv }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/collab')) {
          return new Response(
            JSON.stringify({ ok: true, data: { active: null } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/messages') && method === 'POST') {
          captured.lastSendBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                userMessage: {
                  id: 'msg-grp-1',
                  conversationId: currentConv.id,
                  senderType: 'user',
                  senderUserId: partnerUser.id,
                  senderBotId: null,
                  senderName: '伴侣',
                  content: String(captured.lastSendBody.content ?? ''),
                  mentions: (captured.lastSendBody.mentionBotIds as string[]) ?? [],
                  clientMsgId: String(captured.lastSendBody.clientMsgId ?? ''),
                  meta: {},
                  createdAt: new Date().toISOString(),
                },
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/conversations')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [currentConv] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-groupcollabui-1',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <AppContent />
        </AuthProvider>
      );

      // 打开家庭群
      await user.click(await screen.findByText('一家人家庭群'));

      // 展开顶部悬浮模式胶囊，切至模式 C
      await user.click(screen.getByRole('button', { name: '切换群聊协作模式' }));
      await user.click(screen.getByText('模式 C：多助手圆桌讨论'));
      // 断言伴侣 DOM 绝不渲染 2~15 轮上限输入框
      expect(
        screen.queryByLabelText('最大连续轮数上限')
      ).not.toBeInTheDocument();
      // 断言多人家庭群闲聊静默提示可见
      expect(screen.getByText(/多人家庭群日常闲聊时助手自动保持静默/)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '保存模式' }));
      expect(captured.modePatchBody).toMatchObject({ groupMode: 'C' });
      expect(captured.modePatchBody?.maxRounds).toBeUndefined();

      // 点击输入框左侧「发起讨论」并输入 @ 选择助手后发消息
      await user.click(await screen.findByRole('button', { name: '发起讨论' }));
      const composer = screen.getByLabelText('消息输入框');
      await user.type(composer, '@');
      await user.click(await screen.findByRole('option', { name: '@旅行大总管' }));
      await user.type(composer, '换不换投影仪？');
      await user.click(screen.getByRole('button', { name: '发送消息' }));

      expect(captured.lastSendBody?.triggerCollab).toBe(true);
      expect(captured.lastSendBody?.mentionBotIds).toContain(sharedBotA.id);
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：主人进入协作中的专属参谋群（第 2/5 轮），点击顶部悬浮胶囊「停止」调用 /stop 并清空运行态；主人可见 2~15 轮调节控件
  it('主人可见协作中第 2/5 轮与 2~15 轮上限控件，点击顶部停止按钮立即调用 /stop', async () => {
    const user = userEvent.setup();
    let stopCalled = false;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/bots')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { items: [sharedBotA, sharedBotB, secretBot] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/collab')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                active: {
                  conversationId: soloGroup.id,
                  runId: 'run-solo-1',
                  mode: 'B',
                  status: 'running',
                  currentRound: 2,
                  maxRounds: 5,
                  activeBotId: sharedBotB.id,
                  activeBotName: sharedBotB.name,
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/stop') && method === 'POST') {
          stopCalled = true;
          return new Response(
            JSON.stringify({ ok: true, data: { stopped: true } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/conversations')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [soloGroup] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    let emitCollabRunning: (() => void) | null = null;
    function Bridge() {
      const { emitWsEventForTest } = useAuth();
      emitCollabRunning = () =>
        emitWsEventForTest({
          type: 'group.collab.state',
          timestamp: new Date().toISOString(),
          payload: {
            conversationId: soloGroup.id,
            runId: 'run-solo-1',
            mode: 'B',
            status: 'running',
            currentRound: 2,
            maxRounds: 5,
            activeBotId: sharedBotB.id,
            activeBotName: sharedBotB.name,
          },
        });
      return null;
    }

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-groupcollabui-2',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <Bridge />
          <AppContent />
        </AuthProvider>
      );

      await user.click(await screen.findByText('专属参谋群'));
      act(() => {
        emitCollabRunning?.();
      });

      expect(await screen.findByText('协作中（第 2/5 轮）')).toBeInTheDocument();

      // 展开胶囊校验主人可见 2~15 轮上限输入框
      await user.click(screen.getByRole('button', { name: '切换群聊协作模式' }));
      expect(screen.getByLabelText('最大连续轮数上限')).toBeInTheDocument();

      // 点击顶部停止按钮
      await user.click(
        screen.getByRole('button', { name: '停止协作并清空队列' })
      );
      expect(stopCalled).toBe(true);
      expect(
        screen.queryByText('协作中（第 2/5 轮）')
      ).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：新建群聊弹窗在勾选普通家人后自动隐藏并移除「仅主人可见」私密助手
  it('CreateGroupModal 勾选普通家人时自动隐藏 owner_only 私密助手', async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/family/members')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [ownerUser, partnerUser] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-groupcollabui-3',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <CreateGroupModal
            open
            bots={[sharedBotA, secretBot]}
            onClose={() => undefined}
            onCreated={() => undefined}
          />
        </AuthProvider>
      );

      // 初始未勾家人（专属参谋群）时，主人可见私密助手
      expect(await screen.findByText('个人技术私密参谋')).toBeInTheDocument();
      // 勾选普通家人「伴侣」后，私密助手立刻从 DOM 隐藏
      await user.click(await screen.findByText('伴侣'));
      expect(screen.queryByText('个人技术私密参谋')).not.toBeInTheDocument();
      expect(screen.getByText('旅行大总管')).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：验证红线 6（模式切换失败家人只见中文 userMessage 无英文报错）与删掉 @ 后不残留幽灵 mentionBotIds + 中文紧贴 @ 唤醒
  it('模式保存失败对家人仅显通俗中文提示，删除 @助手名 后不残留幽灵提及', async () => {
    const user = userEvent.setup();
    const captured = { lastSendBody: null as Record<string, unknown> | null };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/bots')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [sharedBotA, sharedBotB] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/mode') && method === 'PATCH') {
          return new Response(
            JSON.stringify({
              ok: false,
              error: {
                code: 'INTERNAL_ERROR',
                message: 'Upstream HTTP 502 Bad Gateway',
                userMessage: '网络开小差了，切换模式未成功，请稍后再试',
              },
            }),
            { status: 502, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/collab')) {
          return new Response(
            JSON.stringify({ ok: true, data: { active: null } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/messages') && method === 'POST') {
          captured.lastSendBody = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                userMessage: {
                  id: 'msg-ghost-check',
                  conversationId: familyGroup.id,
                  senderType: 'user',
                  senderUserId: partnerUser.id,
                  senderBotId: null,
                  senderName: '伴侣',
                  content: String(captured.lastSendBody.content ?? ''),
                  mentions: (captured.lastSendBody.mentionBotIds as string[]) ?? [],
                  clientMsgId: String(captured.lastSendBody.clientMsgId ?? ''),
                  meta: {},
                  createdAt: new Date().toISOString(),
                },
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/conversations')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [familyGroup] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-groupcollabui-4',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <AppContent />
        </AuthProvider>
      );

      await user.click(await screen.findByText('一家人家庭群'));

      // 1. 切换模式遇到 502 时，必须只展示中文 userMessage，绝不泄露 502 或 Bad Gateway
      await user.click(screen.getByRole('button', { name: '切换群聊协作模式' }));
      await user.click(screen.getByText('模式 C：多助手圆桌讨论'));
      await user.click(screen.getByRole('button', { name: '保存模式' }));
      const alertBox = await screen.findByRole('alert');
      expect(alertBox.textContent).toContain('切换模式未成功');
      expect(alertBox.textContent).not.toContain('502');
      expect(alertBox.textContent).not.toContain('Bad Gateway');
      await user.click(screen.getByRole('button', { name: '取消' }));

      // 2. 中文紧贴输入 @ 唤醒选择器，勾选后把输入框里的 @助手名 删净改发闲聊 -> mentionBotIds 必为 []
      const composer = screen.getByLabelText('消息输入框');
      await user.type(composer, '帮我问下@');
      await user.click(await screen.findByRole('option', { name: '@旅行大总管' }));
      await user.clear(composer);
      await user.type(composer, '晚上谁去买菜呀');
      await user.click(screen.getByRole('button', { name: '发送消息' }));

      expect(captured.lastSendBody?.mentionBotIds).toEqual([]);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
