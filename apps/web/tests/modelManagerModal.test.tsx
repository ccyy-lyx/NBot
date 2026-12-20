import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderSummary, UserSummary } from '@nbot/shared';
import { ModelManagerModal } from '../src/components/providers/ModelManagerModal';
import { AuthProvider } from '../src/context/AuthContext';

const ownerUser: UserSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'owner',
  displayName: '主人',
  role: 'owner',
  status: 'active',
  avatarColor: 'slate',
};

const providerId = '22222222-2222-4222-8222-222222222222';

const baseProvider: ProviderSummary = {
  id: providerId,
  name: '测试服务商',
  kind: 'openai_compat',
  baseUrl: 'https://api.example.com/v1',
  apiKeyMask: 'sk-****abcd',
  models: ['gpt-4o', 'deepseek-chat', 'gpt-image-1'],
  modelCaps: {},
  familyModels: [],
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-10T08:30:00.000Z',
};

function json(data: unknown) {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderModal(provider: ProviderSummary = baseProvider, onUpdate = vi.fn()) {
  render(
    <AuthProvider
      disableAutoWs
      initialSession={{
        apiBase: '',
        accessToken: 'owner-token',
        refreshToken: 'r',
        user: ownerUser,
        loginInstanceId: 'login-modelmanagermodal-1',
        credentialRevision: 1,
        sid: null,
        dataEpoch: null,
      }}
    >
      <ModelManagerModal
        open
        provider={provider}
        onClose={() => undefined}
        onProviderUpdated={onUpdate}
        onDiscover={() => undefined}
        onNotify={() => undefined}
      />
    </AuthProvider>
  );
  return onUpdate;
}

describe('S31/S32/S33 模型管理与能力测试面板', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('搜索与待测试筛选生效，空结果有清空入口', async () => {
    const user = userEvent.setup();
    renderModal();

    await user.type(screen.getByLabelText('搜索模型'), 'deepseek');
    expect(screen.getByTestId('model-row-deepseek-chat')).toBeInTheDocument();
    expect(screen.queryByTestId('model-row-gpt-4o')).not.toBeInTheDocument();

    await user.clear(screen.getByLabelText('搜索模型'));
    await user.selectOptions(screen.getByLabelText('筛选模型'), 'untested');
    expect(screen.getByTestId('model-row-gpt-4o')).toBeInTheDocument();
    expect(screen.getByTestId('model-row-deepseek-chat')).toBeInTheDocument();
    expect(
      screen.queryByTestId('model-row-gpt-image-1')
    ).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('搜索模型'), 'no-such-model');
    expect(screen.getByText('没有符合条件的模型')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '清空筛选' }));
    expect(screen.getByTestId('model-row-gpt-4o')).toBeInTheDocument();
  });

  it('单项测试带 providerId 写回能力，批量测试走 probe-models 并显示进度', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.includes('/probe-models')) {
        const ids = body.modelIds as string[];
        return json({
          items: ids.map((model) => ({
            model,
            capability: {
              vision: 'yes',
              imageGen: false,
              multimodal: 'yes',
              toolCall: 'yes',
              contextSource: 'unknown',
              stale: false,
              testedAt: '2026-12-11T00:00:00.000Z',
            },
            persisted: true,
            results: [
              { probe: 'vision', status: 'yes', latencyMs: 500, evidence: '看到红色' },
              { probe: 'tool', status: 'yes', latencyMs: 600, evidence: '返回工具调用' },
            ],
          })),
          total: ids.length,
          failed: 0,
        });
      }
      if (url.includes('/probe-model')) {
        return json({
          model: 'gpt-4o',
          capability: {
            vision: 'yes',
            imageGen: false,
            multimodal: 'yes',
            toolCall: 'untested',
            contextSource: 'unknown',
            stale: false,
            probedAt: '2026-12-11T00:00:00.000Z',
            testedAt: '2026-12-11T00:00:00.000Z',
          },
          persisted: true,
          results: [
            {
              probe: 'vision',
              status: 'yes',
              latencyMs: 800,
              evidence: '上游接受了图片并给出了回复',
            },
          ],
        });
      }
      return json({});
    });

    const user = userEvent.setup();
    const onUpdate = renderModal();

    await user.click(
      screen.getByRole('button', { name: '测试识图 gpt-4o' })
    );
    expect(await screen.findByText(/识图 · 通过/)).toBeInTheDocument();
    const single = calls.find((call) => call.url.endsWith('/probe-model'));
    expect(single?.body).toMatchObject({
      providerId,
      model: 'gpt-4o',
      probe: 'vision',
    });
    expect(onUpdate).toHaveBeenCalled();
    const updated = onUpdate.mock.calls.at(-1)?.[0] as ProviderSummary;
    expect(updated.modelCaps['gpt-4o'].vision).toBe('yes');

    await user.click(
      screen.getByRole('button', { name: /全部测试（3）/ })
    );
    await waitFor(() =>
      expect(
        calls.some((call) => call.url.endsWith('/probe-models'))
      ).toBe(true)
    );
    const batch = calls.find((call) => call.url.endsWith('/probe-models'));
    expect(batch?.body).toMatchObject({ providerId, probe: 'all' });
    expect((batch?.body.modelIds as string[]).sort()).toEqual([
      'deepseek-chat',
      'gpt-4o',
      'gpt-image-1',
    ]);
    const batchUpdate = onUpdate.mock.calls.at(-1)?.[0] as ProviderSummary;
    expect(batchUpdate.modelCaps['deepseek-chat']).toMatchObject({
      vision: 'yes',
      toolCall: 'yes',
    });
  });

  it('家人开关立即保存，手动上下文以 manual 来源写回', async () => {
    const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      patches.push({ url, body });
      if ('familyModels' in body) {
        return json({ ...baseProvider, familyModels: body.familyModels });
      }
      if ('modelCaps' in body) {
        return json({ ...baseProvider, modelCaps: body.modelCaps });
      }
      return json(baseProvider);
    });

    const user = userEvent.setup();
    const onUpdate = renderModal();

    await user.click(
      screen.getByLabelText('家人可用模型 gpt-4o')
    );
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].body).toEqual({ familyModels: ['gpt-4o'] });

    const row = screen.getByTestId('model-row-deepseek-chat');
    await user.click(
      within(row).getByRole('button', { name: '手动填上下文' })
    );
    await user.type(
      within(row).getByLabelText('上下文窗口 deepseek-chat'),
      '128000'
    );
    await user.type(
      within(row).getByLabelText('最大输出 deepseek-chat'),
      '8192'
    );
    await user.click(within(row).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(
        patches.some((patch) => 'modelCaps' in patch.body)
      ).toBe(true)
    );
    const savedCap = (
      patches.at(-1)?.body.modelCaps as Record<
        string,
        { contextWindow?: number; maxOutputTokens?: number; contextSource?: string }
      >
    )['deepseek-chat'];
    expect(savedCap).toMatchObject({
      contextWindow: 128000,
      maxOutputTokens: 8192,
      contextSource: 'manual',
    });
    expect(onUpdate).toHaveBeenCalled();
  });
});
