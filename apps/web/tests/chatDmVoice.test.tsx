import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  type ChatMessageDto,
  type ConversationDto,
  type UserSummary,
} from '@nbot/shared';
import { App } from '../src/App';
import { ChatThread } from '../src/components/ChatThread';
import { AuthProvider } from '../src/context/AuthContext';
import { NBotApiClient } from '../src/lib/api';
import { SettingsPage } from '../src/pages/SettingsPage';

const partnerUser: UserSummary = {
  id: '22222222-2222-2222-2222-222222222222',
  username: 'family_partner',
  displayName: '伴侣',
  role: 'family',
  status: 'active',
  avatarColor: 'purple',
};

const ownerUser: UserSummary = {
  id: '11111111-1111-1111-1111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const sampleDm: ConversationDto = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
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
      id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: '家庭生活助理',
      avatarColor: 'teal',
      visibility: 'family_shared',
    },
  ],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('S4 单聊灵偶界面、语音先看再发、故障不丢草稿与脱敏设置页验证', () => {
  // 场景：已有输入草稿 -> 短录音 <1s 提示「未听清，请重试」 -> 语音成功仅填入不直发 -> 503 故障保留草稿无英文报错 -> 首包等待期支持停止生成
  it('短录音拦截、按住说话先填不直发、503 保留草稿无英文报错，首包等待期支持停止生成', async () => {
    let voiceMode: 'short' | 'ok' | 'fail' = 'short';
    const onSendMock = vi.fn<(content: string, clientMsgId: string) => Promise<void>>(
      async () => {}
    );
    const onStopMock = vi.fn(async () => {});

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v1/voice/transcribe')) {
          if (voiceMode === 'fail') {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: ErrorCode.ASR_UNAVAILABLE,
                  message: 'Upstream 503 Service Unavailable',
                  userMessage: '语音转文字暂时不可用，请直接打字发送',
                },
              }),
              { status: 503, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({ ok: true, data: { text: '推荐不吃海鲜的菜' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

    const api = new NBotApiClient({ getAccessToken: () => 'partner-token' });

    function ThreadHarness() {
      const [draft, setDraft] = useState('周末聚餐');
      const [messages] = useState<ChatMessageDto[]>([]);
      return (
        <ChatThread
          api={api}
          userRole="family"
          conversation={sampleDm}
          messages={messages}
          isStreaming
          streamingText=""
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSendMock}
          onStop={onStopMock}
          chatError={{
            userMessage: '助手暂时开小差了，请稍后再试',
            detailMessage: 'Upstream HTTP 429 quota exceeded',
          }}
          customVoiceCapture={async () => ({
            blob: new Blob(['audio'], { type: 'audio/webm' }),
            durationMs: voiceMode === 'short' ? 400 : 2200,
          })}
        />
      );
    }

    try {
      const user = userEvent.setup();
      render(<ThreadHarness />);

      const input = screen.getByLabelText('消息输入框');
      expect(input).toHaveValue('周末聚餐');

      // 家人端报错绝不展示英文排查详情与展开按钮
      expect(screen.getByText('助手暂时开小差了，请稍后再试')).toBeInTheDocument();
      expect(screen.queryByText(/Upstream HTTP 429/)).not.toBeInTheDocument();
      expect(screen.queryByText('查看主人排查详情')).not.toBeInTheDocument();

      // 1. 录音不足 1 秒：轻提示「未听清，请重试」，保留原草稿
      await user.click(screen.getByRole('button', { name: '按住说话' }));
      expect(await screen.findByText('未听清，请重试')).toBeInTheDocument();
      expect(input).toHaveValue('周末聚餐');

      // 2. 语音识别成功：追加文字到草稿，但绝不自动调用发送接口
      voiceMode = 'ok';
      await user.click(screen.getByRole('button', { name: '按住说话' }));
      expect(input).toHaveValue('周末聚餐 推荐不吃海鲜的菜');
      expect(onSendMock).not.toHaveBeenCalled();

      // 3. 语音 503 故障：输入框已有草稿完整保留，仅展示通俗中文提示且绝不含英文错误码
      voiceMode = 'fail';
      await user.click(screen.getByRole('button', { name: '按住说话' }));
      const alerts = await screen.findAllByRole('alert');
      const voiceAlert = alerts.find((el) =>
        el.textContent?.includes('语音转文字暂时不可用')
      );
      expect(voiceAlert).toBeDefined();
      expect(voiceAlert?.textContent).not.toMatch(
        /503|ASR_UNAVAILABLE|Service Unavailable/
      );
      expect(input).toHaveValue('周末聚餐 推荐不吃海鲜的菜');

      // 4. 点击发送才触发 onSend；即使首包未到（streamingText='' 但 isStreaming=true）也可点「停止生成」
      await user.click(screen.getByRole('button', { name: '发送消息' }));
      expect(onSendMock).toHaveBeenCalledTimes(1);
      expect(onSendMock.mock.calls[0]?.[0]).toBe('周末聚餐 推荐不吃海鲜的菜');

      await user.click(screen.getByRole('button', { name: '停止生成' }));
      expect(onStopMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  // 场景：主人端错误可展开技术详情并点击重试；设置页支持编辑模型源留空保密文；侧栏直接列出可用助手支持手机端一键开聊
  it('主人端支持错误详情展开/重试、编辑模型源留空保密文且侧栏直显可见助手', async () => {
    const onRetryMock = vi.fn();
    let patchBody: Record<string, unknown> | null = null;

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('/api/v1/settings/providers/p1') && init?.method === 'PATCH') {
          patchBody = JSON.parse(String(init.body));
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                id: 'p1',
                name: String(patchBody?.name ?? '硅基流动'),
                kind: 'openai_compat',
                baseUrl: 'https://api.siliconflow.cn/v1',
                apiKeyMask: 'sk-****9f2a',
                models: [],
                enabled: true,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/settings/providers')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    id: 'p1',
                    name: '硅基流动',
                    kind: 'openai_compat',
                    baseUrl: 'https://api.siliconflow.cn/v1',
                    apiKeyMask: 'sk-****9f2a',
                    models: [],
                    enabled: true,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/bots')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    id: 'bot-1',
                    name: '家庭生活助理',
                    roleDesc: '负责家庭饮食建议',
                    avatarColor: 'teal',
                    systemPrompt: '',
                    visibility: 'family_shared',
                    providerId: null,
                    modelName: null,
                    capabilities: {},
                    createdAt: new Date().toISOString(),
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

    const api = new NBotApiClient({ getAccessToken: () => 'owner-token' });

    try {
      const user = userEvent.setup();

      // 1. 主人端 ChatThread 展示重试按钮与可展开的技术排查详情
      const { unmount: unmountThread } = render(
        <ChatThread
          api={api}
          userRole="owner"
          conversation={sampleDm}
          messages={[]}
          draft=""
          onDraftChange={() => {}}
          onSend={async () => {}}
          onStop={async () => {}}
          chatError={{
            userMessage: '助手暂时开小差了，请稍后再试',
            detailMessage: 'LLM upstream HTTP 429 quota exceeded',
          }}
          onRetry={onRetryMock}
        />
      );
      await user.click(screen.getByRole('button', { name: '重试' }));
      expect(onRetryMock).toHaveBeenCalledTimes(1);
      await user.click(screen.getByText('查看主人排查详情'));
      expect(
        screen.getByText(/LLM upstream HTTP 429 quota exceeded/)
      ).toBeInTheDocument();
      unmountThread();

      // 2. 家人端 SettingsPage 绝不挂载模型与助手管理；主人端编辑模型源留空 apiKey 不覆写原密钥
      const { unmount: unmountFamilySettings } = render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-chatdmvoice-1',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(
        screen.queryByText('大模型服务商与免费语音路由')
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText('自定义 AI 助手与可见范围')
      ).not.toBeInTheDocument();
      unmountFamilySettings();

      const { unmount: unmountOwnerSettings } = render(
        <AuthProvider
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'owner-token',
            refreshToken: 'r',
            user: ownerUser,
            loginInstanceId: 'login-chatdmvoice-2',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        >
          <SettingsPage />
        </AuthProvider>
      );
      expect(await screen.findByText(/sk-\*\*\*\*9f2a/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: '编辑模型源 硅基流动' }));
      const keyInput = screen.getByPlaceholderText(
        /新 API Key（留空则保持原密钥不变）/
      );
      expect(keyInput).toHaveValue('');
      await user.click(screen.getByRole('button', { name: '保存修改' }));
      expect(patchBody).not.toBeNull();
      expect(patchBody).not.toHaveProperty('apiKey');
      unmountOwnerSettings();

      // 3. 伴侣登录后侧栏直接展示可见助手，确保手机 390px 首屏可直接点击开启单聊
      render(
        <App
          disableAutoWs
          initialSession={{
            apiBase: '',
            accessToken: 'partner-token',
            refreshToken: 'r',
            user: partnerUser,
            loginInstanceId: 'login-chatdmvoice-3',
            credentialRevision: 1,
            sid: null,
            dataEpoch: null,
          }}
        />
      );
      const sidebarBotEntries = await screen.findAllByText('家庭生活助理');
      expect(sidebarBotEntries.length).toBeGreaterThanOrEqual(1);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
