import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('S8 注入预览接口：Worker 离线明确拒绝', () => {
  it('未连接电脑时返回 409，不伪造预览', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-s8-test-master-key-32bytes!!',
      jwtSecret: 'nbot-s8-test-jwt-secret-32bytes!!',
      workerToken: 'nbot-s8-test-worker-token-2026!',
    });
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_s8',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const res = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/workflow/injection-preview',
        headers: {
          authorization: `Bearer ${owner.json().data.accessToken as string}`,
        },
        payload: { skill: 'auto', userPrompt: '示例任务' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.userMessage).toContain('目标电脑离线，无法读取注入内容');

      const invalid = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/code/workflow/injection-preview',
        headers: {
          authorization: `Bearer ${owner.json().data.accessToken as string}`,
        },
        payload: { skill: 'not-a-skill' },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await bundle.close();
    }
  }, 20000);
});
