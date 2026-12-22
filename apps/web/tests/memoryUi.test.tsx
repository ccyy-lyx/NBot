import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BotDto,
  ChatMessageDto,
  ConversationDto,
  MemoryDto,
  UserSummary,
} from '@nbot/shared';
import { AppContent } from '../src/App';
import { MemoryInlineToast } from '../src/components/MemoryInlineToast';
import { AuthProvider, useAuth } from '../src/context/AuthContext';
import { getApiBaseGeneration, getApiBaseUrl } from '../src/lib/api';
import { SettingsPage } from '../src/pages/SettingsPage';

const envelopeOf = (auth: { user: UserSummary; accessToken: string; refreshToken: string }) => ({
  kind: 'login' as const,
  auth,
  origin: { apiBase: getApiBaseUrl(), serviceGeneration: getApiBaseGeneration() },
});


const __fakeIdbStores: Record<string, Map<unknown, unknown>> = {
  meta: new Map(), sessions: new Map(), tombstones: new Map(),
};
function __resetFakeIdb() {
  for (const store of Object.values(__fakeIdbStores)) store.clear();
}
function __installFakeIdb() {
  const db = {
    objectStoreNames: { contains: (name: string) => name in __fakeIdbStores },
    createObjectStore: (name: string) => {
      if (!(name in __fakeIdbStores)) __fakeIdbStores[name] = new Map();
      return {};
    },
    close: () => undefined,
    transaction: (storeNames: string[], mode: string) => {
      const tx: {
        oncomplete: (() => void) | null; onabort: (() => void) | null; onerror: (() => void) | null;
      } = { oncomplete: null, onabort: null, onerror: null };
      const draft: Record<string, Map<unknown, unknown>> = {};
      for (const name of storeNames) draft[name] = new Map(__fakeIdbStores[name] ?? []);
      let pending = 0;
      let settled = false;
      const maybeDone = () => {
        if (pending === 0 && !settled) {
          queueMicrotask(() => {
            if (pending === 0 && !settled) {
              settled = true;
              if (mode === 'readwrite') {
                for (const name of storeNames) __fakeIdbStores[name] = new Map(draft[name]!);
              }
              tx.oncomplete?.();
            }
          });
        }
      };
      const makeReq = (run: () => unknown) => {
        const req: {
          result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        } = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending += 1;
        queueMicrotask(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (error) {
            req.error = error;
            req.onerror?.();
            settled = true;
            tx.onabort?.();
            return;
          }
          pending -= 1;
          maybeDone();
        });
        return req;
      };
      return Object.assign(tx, {
        abort: () => {
          if (!settled) {
            settled = true;
            tx.onabort?.();
          }
        },
        objectStore: (name: string) => ({
          get: (key: unknown) => makeReq(() => draft[name]?.get(key)),
          put: (value: Record<string, unknown>) => makeReq(() => {
            const key = 'key' in value ? value.key : value.id;
            draft[name]!.set(key, value);
            return key;
          }),
          delete: (key: unknown) => makeReq(() => {
            draft[name]?.delete(key);
            return undefined;
          }),
        }),
      });
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const req: {
        result: unknown; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null; onblocked: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    },
  });
}
beforeEach(() => {
  __resetFakeIdb();
  __installFakeIdb();
});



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

const sharedMemory: MemoryDto = {
  id: 'mem-shared-1',
  tier: 'shared',
  ownerUserId: null,
  botId: null,
  content: '妈妈对海鲜过敏',
  sourceMessageId: 'msg-1',
  createdBy: partnerUser.id,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const partnerPrivateMemory: MemoryDto = {
  id: 'mem-priv-1',
  tier: 'private',
  ownerUserId: partnerUser.id,
  ownerName: '伴侣',
  botId: null,
  content: '打算下周偷偷给主人买一块手表作为惊喜',
  sourceMessageId: null,
  createdBy: partnerUser.id,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const botMemory: MemoryDto = {
  id: 'mem-bot-1',
  tier: 'bot',
  ownerUserId: null,
  botId: 'bot-tech-1',
  botName: '个人技术助手',
  content: '代码审查优先核查 ARM64 兼容性',
  sourceMessageId: null,
  createdBy: ownerUser.id,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('S6 记忆轻提示一键纠偏与三层记忆分权管理白卡片验证', () => {
  // 场景：消息下方轻提示展示「已记住（家庭共享）：妈妈对海鲜过敏」，原地点击修改与删除实时生效
  it('MemoryInlineToast 支持原地修改内容与一键删除并回调 API', async () => {
    const user = userEvent.setup();
    const editSpy = vi.fn();
    const deleteSpy = vi.fn();

    function ToastHarness() {
      const [mem, setMem] = useState<MemoryDto | null>(sharedMemory);
      if (!mem) return <div data-testid="deleted-state">已删除</div>;
      return (
        <MemoryInlineToast
          memory={mem}
          onEdit={async (id, patch) => {
            editSpy(id, patch);
            setMem((prev) =>
              prev
                ? {
                    ...prev,
                    content: patch.content ?? prev.content,
                    tier: patch.tier ?? prev.tier,
                  }
                : null
            );
          }}
          onDelete={async (id) => {
            deleteSpy(id);
            setMem(null);
          }}
        />
      );
    }

    render(<ToastHarness />);
    expect(
      screen.getByText(/已记住（家庭共享）：妈妈对海鲜过敏/)
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '修改' }));
    const contentInput = screen.getByLabelText('记忆内容');
    await user.clear(contentInput);
    await user.type(contentInput, '妈妈对虾蟹海鲜严重过敏');
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(editSpy).toHaveBeenCalledWith('mem-shared-1', {
      content: '妈妈对虾蟹海鲜严重过敏',
      tier: 'shared',
    });
    expect(
      screen.getByText(/已记住（家庭共享）：妈妈对虾蟹海鲜严重过敏/)
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '删除' }));
    expect(deleteSpy).toHaveBeenCalledWith('mem-shared-1');
    expect(screen.getByTestId('deleted-state')).toBeInTheDocument();
  });

  // 场景：主人可见全部三层（含伴侣私密与助手专属）并按成员/层级筛选；伴侣仅见本人私密+家庭共享+基础档案，DOM 彻底隐藏助手专属
  it('主人可见三层全局纠偏筛选，伴侣仅见本人私密与家庭共享且 DOM 绝不渲染助手专属标签', async () => {
    let roleMode: 'owner' | 'family' = 'owner';
    let emptyMemories = false;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/memories')) {
          if (emptyMemories) {
            return new Response(
              JSON.stringify({ ok: true, data: { items: [] } }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          const items =
            roleMode === 'owner'
              ? [partnerPrivateMemory, sharedMemory, botMemory]
              : [partnerPrivateMemory, sharedMemory];
          return new Response(JSON.stringify({ ok: true, data: { items } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/v1/profiles')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    userId: partnerUser.id,
                    displayName: '伴侣',
                    nickname: '伴侣',
                    dietaryNotes: '妈妈对海鲜过敏',
                    preferences: '淮扬菜',
                    importantDates: [],
                    habits: '',
                    updatedAt: new Date().toISOString(),
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/family/members')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { items: [ownerUser, partnerUser] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    try {
      // 1. 主人视角：全部三层（含伴侣私密与助手专属）+ 按成员筛选器可见
      const { unmount } = render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-memoryui-1',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(await screen.findByText('三层长期记忆全局管理')).toBeInTheDocument();
      expect(
        await screen.findByText('打算下周偷偷给主人买一块手表作为惊喜')
      ).toBeInTheDocument();
      expect(
        screen.getByText('代码审查优先核查 ARM64 兼容性')
      ).toBeInTheDocument();
      expect(screen.getByLabelText('按成员筛选记忆')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '助手专属' })).toBeInTheDocument();
      unmount();

      // 2. 伴侣视角：仅本人私密 + 家庭共享 + 公开基础档案，DOM 彻底无「助手专属」与成员筛选器
      roleMode = 'family';
      const { unmount: unmountFamily } = render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-memoryui-2',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(
        await screen.findByText('我的个人私密与家庭共享记忆')
      ).toBeInTheDocument();
      expect(
        await screen.findByText('打算下周偷偷给主人买一块手表作为惊喜')
      ).toBeInTheDocument();
      expect(screen.getByText('妈妈对海鲜过敏')).toBeInTheDocument();
      expect(screen.getByText('家庭成员公开基础档案')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: '助手专属' })
      ).not.toBeInTheDocument();
      expect(screen.queryByLabelText('按成员筛选记忆')).not.toBeInTheDocument();
      unmountFamily();

      // 3. 伴侣空记忆状态展示友好空态引导
      emptyMemories = true;
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-memoryui-3',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(await screen.findByText(/暂无长期记忆/)).toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：MemberProfileCard 展示并支持新增/保存生日与纪念日（importantDates）
  it('MemberProfileCard 支持展示与新增保存生日/纪念日 importantDates', async () => {
    const user = userEvent.setup();
    let savedDates: Array<{ label: string; date: string }> = [
      { label: '结婚纪念日', date: '10-01' },
    ];
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/profiles') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            importantDates?: Array<{ label: string; date: string }>;
          };
          savedDates = body.importantDates ?? [];
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                userId: partnerUser.id,
                displayName: '伴侣',
                nickname: '伴侣',
                dietaryNotes: '不吃海鲜',
                preferences: '淮扬菜',
                habits: '',
                importantDates: savedDates,
                updatedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/profiles')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    userId: partnerUser.id,
                    displayName: '伴侣',
                    nickname: '伴侣',
                    dietaryNotes: '不吃海鲜',
                    preferences: '淮扬菜',
                    habits: '',
                    importantDates: savedDates,
                    updatedAt: new Date().toISOString(),
                  },
                ],
              },
            }),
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
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-memoryui-4',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(await screen.findByText(/结婚纪念日（10-01）/)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '编辑档案 伴侣' }));
      await user.type(screen.getByPlaceholderText('名称（如：生日）'), '生日');
      await user.type(screen.getByPlaceholderText('日期（如：05-18）'), '05-18');
      await user.click(screen.getByRole('button', { name: '添加生日或纪念日' }));
      await user.click(screen.getByRole('button', { name: '保存档案' }));

      expect(await screen.findByText(/生日（05-18）/)).toBeInTheDocument();
      expect(savedDates).toHaveLength(2);
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：端到端 AppContent 收到 memory.extracted 渲染轻提示、原地修改/删除并验证登出切号清空缓存不跨账号残留
  it('AppContent 端到端渲染记忆轻提示、修改删除生效，登出切号彻底清空私密记忆缓存', async () => {
    const user = userEvent.setup();
    const sharedBot: BotDto = {
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: '家庭生活助理',
      roleDesc: '负责日常家务与餐食推荐',
      avatarColor: 'teal',
      systemPrompt: '你是家庭助理。',
      providerId: null,
      modelName: null,
      visibility: 'family_shared',
      capabilities: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const conv: ConversationDto = {
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      kind: 'dm',
      title: '家庭生活助理',
      createdBy: partnerUser.id,
      groupMode: 'A',
      coordinatorBotId: null,
      maxRounds: 5,
      members: [
        {
          memberType: 'user',
          id: partnerUser.id,
          name: '伴侣',
          avatarColor: 'purple',
          role: 'family',
        },
        {
          memberType: 'bot',
          id: sharedBot.id,
          name: sharedBot.name,
          avatarColor: 'teal',
          visibility: 'family_shared',
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const msg: ChatMessageDto = {
      id: 'msg-end2end-1',
      conversationId: conv.id,
      senderType: 'user',
      senderUserId: partnerUser.id,
      senderBotId: null,
      senderName: '伴侣',
      content: '偷偷记一下下周买手表惊喜',
      mentions: [],
      clientMsgId: null,
      meta: {},
      createdAt: new Date().toISOString(),
    };

    let patchCalled = false;
    let deleteCalled = false;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.includes('/api/v1/bots')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [sharedBot] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/conversations') && url.includes('/messages')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [msg] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/conversations')) {
          return new Response(
            JSON.stringify({ ok: true, data: { items: [conv] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/memories/') && method === 'PATCH') {
          patchCalled = true;
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            content?: string;
            tier?: MemoryDto['tier'];
          };
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                ...partnerPrivateMemory,
                content: body.content ?? partnerPrivateMemory.content,
                tier: body.tier ?? partnerPrivateMemory.tier,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/memories/') && method === 'DELETE') {
          deleteCalled = true;
          return new Response(
            JSON.stringify({ ok: true, data: { deletedId: partnerPrivateMemory.id } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    let triggerExtract: (() => void) | null = null;
    let triggerSilentRefresh: (() => Promise<boolean>) | null = null;
    let triggerSwitchToOwner: (() => Promise<boolean>) | null = null;

    function TestBridge() {
      const { emitWsEventForTest, setSession } = useAuth();
      triggerExtract = () =>
        emitWsEventForTest({
          type: 'memory.extracted',
          timestamp: new Date().toISOString(),
          payload: {
            conversationId: conv.id,
            messageId: msg.id,
            memory: partnerPrivateMemory,
          },
        });
      triggerSilentRefresh = () => {
        // 模拟同一账号 401 静默续期或冷启动核验产生新 user 对象引用（id 不变）
        return setSession(envelopeOf({
          accessToken: 'partner-token-refreshed',
          refreshToken: 'r-refreshed',
          user: { ...partnerUser },
        }));
      };
      triggerSwitchToOwner = () => {
        // 同帧直接切至另一账号，检验 activeConvId 与私密记忆缓存同步清零
        return setSession(envelopeOf({
          accessToken: 'owner-token-2',
          refreshToken: 'r2',
          user: ownerUser,
        }));
      };
      return null;
    }

    try {
      render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-memoryui-5',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <TestBridge />
          <AppContent />
        </AuthProvider>
      );

      // 打开会话列表中的单聊
      const convBtns = await screen.findAllByText('家庭生活助理');
      await user.click(convBtns[0]);
      expect(
        await screen.findByText('偷偷记一下下周买手表惊喜')
      ).toBeInTheDocument();

      // 注入后台提炼事件，消息下方立即出现轻提示
      act(() => {
        triggerExtract?.();
      });
      expect(
        await screen.findByText(/已记住（个人私密）：打算下周偷偷给主人买一块手表作为惊喜/)
      ).toBeInTheDocument();

      // 原地修改轻提示
      await user.click(screen.getByRole('button', { name: '修改' }));
      const editInput = screen.getByLabelText('记忆内容');
      await user.clear(editInput);
      await user.type(editInput, '下周买机械手表作为惊喜');
      await user.click(screen.getByRole('button', { name: '保存' }));
      expect(patchCalled).toBe(true);
      expect(
        await screen.findByText(/已记住（个人私密）：下周买机械手表作为惊喜/)
      ).toBeInTheDocument();

      // 输入草稿并触发同账号静默续期：草稿与记忆轻提示均必须保持不丢失
      const composer = screen.getByLabelText('消息输入框');
      await user.type(composer, '正在编辑中的未发送草稿');
      await act(async () => {
        await triggerSilentRefresh?.();
      });
      expect(screen.getByLabelText('消息输入框')).toHaveValue(
        '正在编辑中的未发送草稿'
      );
      expect(
        screen.getByText(/已记住（个人私密）：下周买机械手表作为惊喜/)
      ).toBeInTheDocument();

      // 切号登录主人后，原账号私密轻提示与消息缓存必须彻底清空
      await act(async () => {
        await triggerSwitchToOwner?.();
      });
      const convBtnsOwner = await screen.findAllByText('家庭生活助理');
      await user.click(convBtnsOwner[0]);
      expect(
        screen.queryByText(/下周买机械手表作为惊喜/)
      ).not.toBeInTheDocument();

      // 再次注入轻提示并验证一键删除生效
      act(() => {
        triggerExtract?.();
      });
      expect(
        await screen.findByText(/已记住（个人私密）：打算下周偷偷给主人买一块手表作为惊喜/)
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '删除' }));
      expect(deleteCalled).toBe(true);
      expect(
        screen.queryByText(/打算下周偷偷给主人买一块手表作为惊喜/)
      ).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
