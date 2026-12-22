import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UserSummary } from '@nbot/shared';
import { ProviderSettingsCard } from '../src/components/ProviderSettingsCard';
import { AuthProvider } from '../src/context/AuthContext';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const savedProviderId = '22222222-2222-4222-8222-222222222222';

function renderCard() {
  return render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-providerdiscover-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <ProviderSettingsCard />
    </AuthProvider>
  );
}

describe('设置页自动获取模型列表', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('填好地址和密钥后自动填入模型名，且不会立刻保存服务商', async () => {
    const discoverBodies: Record<string, unknown>[] = [];
    const savePosts: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/discover-models') && method === 'POST') {
        discoverBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              models: ['gpt-4o-mini', 'deepseek-chat'],
              truncated: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (method === 'POST' && url.endsWith('/api/v1/settings/providers')) {
        savePosts.push(url);
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const user = userEvent.setup();
    renderCard();
    expect(await screen.findByText(/还没有服务商/)).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: '添加第一个服务商' })
    );

    await user.type(
      screen.getByPlaceholderText(/接口地址/),
      'https://api.liuyanxin.top/v1'
    );
    await user.type(
      screen.getByPlaceholderText(/输入 API Key/),
      'sk-test-key-123456'
    );

    expect(
      await screen.findByDisplayValue('gpt-4o-mini, deepseek-chat', {}, { timeout: 3000 })
    ).toBeInTheDocument();
    expect(await screen.findByText(/已获取 2 个模型/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '使用模型 deepseek-chat' }));
    expect(screen.getByPlaceholderText(/可用模型列表/)).toHaveValue('gpt-4o-mini');
    expect(screen.getByRole('checkbox', { name: '使用模型 deepseek-chat' })).not.toBeChecked();
    expect(discoverBodies.length).toBeGreaterThan(0);
    expect(discoverBodies.at(-1)).toMatchObject({
      kind: 'openai_compat',
      baseUrl: 'https://api.liuyanxin.top/v1',
      apiKey: 'sk-test-key-123456',
    });
    expect(discoverBodies.at(-1)).not.toHaveProperty('providerId');
    expect(savePosts).toHaveLength(0);
  });

  it('已手填模型时不自动覆盖，点按钮才会替换；编辑留空密钥时带 providerId', async () => {
    const discoverBodies: Record<string, unknown>[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/discover-models') && method === 'POST') {
        discoverBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            ok: true,
            data: { models: ['remote-model-a', 'remote-model-b'], truncated: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/v1/settings/providers') && method === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  id: savedProviderId,
                  name: '自建newapi',
                  kind: 'openai_compat',
                  baseUrl: 'https://api.liuyanxin.top/v1',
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
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const user = userEvent.setup();
    renderCard();
    await user.click(await screen.findByRole('button', { name: '添加服务商' }));
    const modelsInput = await screen.findByPlaceholderText(/可用模型列表/);
    await user.type(modelsInput, 'my-custom-model');
    await user.type(
      screen.getByPlaceholderText(/接口地址/),
      'https://api.liuyanxin.top/v1'
    );
    await user.type(
      screen.getByPlaceholderText(/输入 API Key/),
      'sk-test-key-123456'
    );
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(modelsInput).toHaveValue('my-custom-model');
    expect(discoverBodies).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '获取模型列表' }));
    expect(await screen.findByDisplayValue('remote-model-a, remote-model-b')).toBeInTheDocument();
    expect(discoverBodies).toHaveLength(1);
    expect(discoverBodies[0]).toMatchObject({
      apiKey: 'sk-test-key-123456',
    });

    discoverBodies.length = 0;
    await user.click(screen.getByRole('button', { name: '编辑模型源 自建newapi' }));
    const keyInput = screen.getByPlaceholderText(/新 API Key（留空则保持原密钥不变）/);
    expect(keyInput).toHaveValue('');
    expect(screen.getByPlaceholderText(/可用模型列表/)).toHaveValue('');
    expect(await screen.findByText(/已获取 2 个模型/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/可用模型列表/)).toHaveValue(
      'remote-model-a, remote-model-b'
    );
    expect(discoverBodies.length).toBeGreaterThan(0);
    expect(discoverBodies.at(-1)).toMatchObject({
      providerId: savedProviderId,
      baseUrl: 'https://api.liuyanxin.top/v1',
    });
    expect(discoverBodies.at(-1)).not.toHaveProperty('apiKey');
  });

  it('主人可逐个勾选家人可用的裸模型，保存时只提交白名单且默认全关', async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    const provider = {
      id: savedProviderId,
      name: '家庭模型源',
      kind: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      apiKeyMask: 'sk-****abcd',
      models: ['chat-main', 'vision-model', 'gpt-image-1'],
      modelCaps: {},
      familyModels: [],
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const json = (data: unknown) =>
      new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/v1/settings/providers/') && method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return json({ ...provider, familyModels: ['chat-main'] });
      }
      if (url.includes('/api/v1/settings/providers') && method === 'GET') {
        return json({ items: [provider] });
      }
      if (url.includes('/api/v1/settings/routes') && method === 'GET') {
        return json({ items: [] });
      }
      return json({ items: [] });
    });

    const user = userEvent.setup();
    renderCard();
    await user.click(
      await screen.findByRole('button', { name: '模型管理' })
    );

    const familyModel = await screen.findByRole('checkbox', {
      name: '家人可用模型 chat-main',
    });
    expect(familyModel).not.toBeChecked();
    expect(
      screen.queryByRole('checkbox', { name: '家人可用模型 gpt-image-1' })
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: '家人可用模型 vision-model' })
    ).not.toBeChecked();

    await user.click(familyModel);
    expect(
      await screen.findByText('家人现在可以使用「chat-main」')
    ).toBeInTheDocument();
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]).toEqual({ familyModels: ['chat-main'] });
  });
});
