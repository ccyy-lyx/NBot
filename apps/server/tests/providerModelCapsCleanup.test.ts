/**
 * 模型服务商更新时清理孤儿能力记录：
 * - 模型被删除/改名后，model_caps_json 不再保留旧模型 id；
 * - 显式提交的 modelCaps 也按当前 models 过滤，避免徽标挂到不存在的模型。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type ServerBundle } from '../src/app.js';

let bundle: ServerBundle | null = null;

afterEach(async () => {
  if (bundle) {
    await bundle.close();
    bundle = null;
  }
});

describe('模型服务商能力记录清理', () => {
  it('删除模型或显式提交孤儿能力时按当前 models 过滤', async () => {
    const app = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-provider-caps-master-32bytes!!',
      jwtSecret: 'nbot-provider-caps-jwt-32bytes!!!',
      workerToken: 'nbot-provider-caps-worker-token!',
    });
    bundle = app;

    const owner = await app.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup-owner',
      payload: {
        username: 'owner_caps',
        displayName: '主人',
        password: 'Password#2026',
      },
    });
    const token = owner.json().data.accessToken as string;
    const headers = { authorization: `Bearer ${token}` };

    const created = await app.app.inject({
      method: 'POST',
      url: '/api/v1/settings/providers',
      headers,
      payload: {
        name: '能力测试源',
        kind: 'openai_compat',
        baseUrl: 'https://example.com/v1',
        apiKey: 'sk-test-provider-caps',
        models: ['model-a', 'model-b'],
        modelCaps: {
          'model-a': { vision: 'yes', imageGen: false },
          'model-b': { vision: 'no', imageGen: false },
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const providerId = created.json().data.id as string;

    const removed = await app.app.inject({
      method: 'PATCH',
      url: `/api/v1/settings/providers/${providerId}`,
      headers,
      payload: { models: ['model-a'] },
    });
    expect(removed.statusCode).toBe(200);
    expect(Object.keys(removed.json().data.modelCaps)).toEqual(['model-a']);

    const explicitOrphans = await app.app.inject({
      method: 'PATCH',
      url: `/api/v1/settings/providers/${providerId}`,
      headers,
      payload: {
        models: ['model-a', 'model-c'],
        modelCaps: {
          'model-a': { vision: 'yes', imageGen: false },
          'model-b': { vision: 'no', imageGen: false },
          'model-c': { vision: 'yes', imageGen: false },
        },
      },
    });
    expect(explicitOrphans.statusCode).toBe(200);
    expect(
      Object.keys(explicitOrphans.json().data.modelCaps).sort()
    ).toEqual(['model-a', 'model-c']);
  }, 30000);
});
