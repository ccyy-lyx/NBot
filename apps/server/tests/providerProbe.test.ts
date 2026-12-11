import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  parseModelCatalogPage,
} from '../src/services/providerModelCatalog.js';

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

describe('S28 上游模型元数据解析', () => {
  it('保留上下文/最大输出/输入模态，读不到不猜', () => {
    const page = parseModelCatalogPage({
      data: [
        {
          id: 'gpt-4o',
          context_length: 128000,
          top_provider: { max_completion_tokens: 16384 },
          architecture: { input_modalities: ['text', 'image'] },
          supported_parameters: ['tools', 'temperature'],
        },
        { id: 'deepseek-chat' },
      ],
    });
    expect(page.metadata['gpt-4o']).toEqual({
      contextWindow: 128000,
      maxOutputTokens: 16384,
      inputModalities: ['text', 'image'],
      supportedParameters: ['tools', 'temperature'],
      metadataSource: 'upstream',
    });
    expect(page.metadata['deepseek-chat']).toBeUndefined();

    const anthropic = parseModelCatalogPage({
      data: [
        {
          id: 'claude-sonnet',
          max_input_tokens: 200000,
          max_tokens: 8192,
          capabilities: { image_input: { supported: true } },
        },
      ],
    });
    expect(anthropic.metadata['claude-sonnet']).toMatchObject({
      contextWindow: 200000,
      maxOutputTokens: 8192,
      inputModalities: ['text', 'image'],
    });

    const invalid = parseModelCatalogPage({
      data: [{ id: 'broken', context_length: -1, max_tokens: 'oops' }],
    });
    expect(invalid.metadata).toEqual({});
  });
});

describe('S29 三项能力测试与批量串行', () => {
  const testMasterKey = 'nbot-probe-master-key-32bytes!!';
  const testJwtSecret = 'nbot-probe-jwt-secret-32bytes!!';

  it('识图/工具测试写回、失败不覆盖上次成功、元数据同步、批量与超限', async () => {
    type Mode = 'vision-ok' | 'vision-no' | 'error' | 'tool-ok' | 'tool-none';
    let mode: Mode = 'vision-ok';
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf-8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ url: String(req.url ?? ''), body });
      res.setHeader('Content-Type', 'application/json');

      if (String(req.url).startsWith('/v1/models')) {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'gpt-4o',
                context_length: 128000,
                top_provider: { max_completion_tokens: 16384 },
                architecture: { input_modalities: ['text', 'image'] },
              },
              { id: 'deepseek-chat' },
            ],
          })
        );
        return;
      }
      if (String(req.url) === '/v1/messages') {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            content: [
              { type: 'tool_use', id: 'toolu_1', name: 'get_test_color', input: {} },
            ],
          })
        );
        return;
      }
      if (mode === 'vision-no') {
        res.writeHead(400);
        res.end(
          JSON.stringify({ error: { message: 'image_url is not supported' } })
        );
        return;
      }
      if (mode === 'error') {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: 'upstream exploded' } }));
        return;
      }
      if (mode === 'tool-ok') {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'get_test_color', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          })
        );
        return;
      }
      if (mode === 'tool-none') {
        res.writeHead(200);
        res.end(
          JSON.stringify({ choices: [{ message: { content: '红色' } }] })
        );
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({ choices: [{ message: { content: '图片是红色的' } }] })
      );
    });

    const base = await listen(upstream);
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: testMasterKey,
      jwtSecret: testJwtSecret,
    });

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_probe',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const auth = { authorization: `Bearer ${ownerToken}` };

      const created = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: auth,
        payload: {
          name: '探针上游',
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          apiKey: 'sk-probe-test-key',
          models: ['gpt-4o', 'deepseek-chat'],
          enabled: true,
        },
      });
      expect(created.statusCode).toBe(201);
      const providerId: string = created.json().data.id;

      // 拉取模型列表时同步上游元数据，手动值不覆盖的逻辑在 shared 单测里覆盖
      const discovered = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
        },
      });
      expect(discovered.statusCode).toBe(200);
      expect(discovered.json().data.metadata['gpt-4o']).toMatchObject({
        contextWindow: 128000,
        maxOutputTokens: 16384,
      });
      expect(discovered.json().data.modelCaps['gpt-4o']).toMatchObject({
        contextWindow: 128000,
        maxOutputTokens: 16384,
        multimodal: 'yes',
        contextSource: 'upstream',
      });
      expect(
        discovered.json().data.modelCaps['deepseek-chat']
      ).toBeUndefined();

      // 识图成功
      mode = 'vision-ok';
      const visionYes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
          probe: 'vision',
        },
      });
      expect(visionYes.statusCode).toBe(200);
      expect(visionYes.json().data.capability.vision).toBe('yes');
      expect(visionYes.json().data.persisted).toBe(true);
      expect(visionYes.json().data.results[0]).toMatchObject({
        probe: 'vision',
        status: 'yes',
      });
      expect(visionYes.json().data.results[0].latencyMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(visionYes.json())).not.toContain('sk-probe-test-key');

      // 上游明确拒绝识图：属于有效结果，写回 no
      mode = 'vision-no';
      const visionNo = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
        },
      });
      expect(visionNo.statusCode).toBe(200);
      expect(visionNo.json().data.capability.vision).toBe('no');
      expect(visionNo.json().data.results[0].status).toBe('no');

      // 先测成功，再遇到上游 500：保留上次成功并标 stale
      mode = 'vision-ok';
      await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
        },
      });
      mode = 'error';
      const failed = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
        },
      });
      expect(failed.statusCode).toBe(200);
      expect(failed.json().data.capability.vision).toBe('yes');
      expect(failed.json().data.capability.stale).toBe(true);
      expect(failed.json().data.capability.probeNote).toContain('识图测试没有完成');
      expect(failed.json().data.results[0]).toMatchObject({
        probe: 'vision',
        status: 'error',
      });
      expect(failed.json().data.results[0].userMessage).toBeTruthy();
      expect(JSON.stringify(failed.json())).not.toContain('sk-probe-test-key');

      // 工具调用：成功与明确不支持
      mode = 'tool-ok';
      const toolYes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
          probe: 'tool',
        },
      });
      expect(toolYes.statusCode).toBe(200);
      expect(toolYes.json().data.capability.toolCall).toBe('yes');
      const toolRequest = requests
        .filter((item) => item.url === '/v1/chat/completions')
        .at(-1);
      expect(toolRequest?.body.tool_choice).toBe('required');
      expect(Array.isArray(toolRequest?.body.tools)).toBe(true);

      mode = 'tool-none';
      const toolNo = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'gpt-4o',
          probe: 'tool',
        },
      });
      expect(toolNo.statusCode).toBe(200);
      expect(toolNo.json().data.capability.toolCall).toBe('no');

      // 批量串行：两个模型都跑，按顺序返回
      mode = 'vision-ok';
      const batch = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-models',
        headers: auth,
        payload: {
          providerId,
          modelIds: ['gpt-4o', 'deepseek-chat'],
          probe: 'vision',
        },
      });
      expect(batch.statusCode).toBe(200);
      expect(batch.json().data.total).toBe(2);
      expect(batch.json().data.failed).toBe(0);
      expect(batch.json().data.items.map((item: { model: string }) => item.model)).toEqual([
        'gpt-4o',
        'deepseek-chat',
      ]);
      expect(
        batch.json().data.items.every(
          (item: { capability: { vision: string } }) =>
            item.capability.vision === 'yes'
        )
      ).toBe(true);

      const unknownModel = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-models',
        headers: auth,
        payload: { providerId, modelIds: ['not-saved-model'] },
      });
      expect(unknownModel.statusCode).toBe(400);
      expect(unknownModel.json().error.userMessage).toContain('已保存清单');

      const tooMany = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-models',
        headers: auth,
        payload: {
          providerId,
          modelIds: Array.from({ length: 21 }, (_, index) => `m-${index}`),
        },
      });
      expect(tooMany.statusCode).toBe(400);

      // 未保存草稿也能测试，但不写库
      const draft = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          apiKey: 'sk-draft-key',
          model: 'gpt-4o',
        },
      });
      expect(draft.statusCode).toBe(200);
      expect(draft.json().data.persisted).toBe(false);

      // Anthropic 协议工具调用：走 tools + tool_choice any
      mode = 'vision-ok';
      const anthropic = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'anthropic_compat',
          baseUrl: `${base}/v1`,
          apiKey: 'sk-anthropic-key',
          model: 'claude-sonnet',
          probe: 'tool',
        },
      });
      expect(anthropic.statusCode).toBe(200);
      expect(anthropic.json().data.capability.toolCall).toBe('yes');
      const anthropicRequest = requests
        .filter((item) => item.url === '/v1/messages')
        .at(-1);
      expect(anthropicRequest?.body.tool_choice).toEqual({ type: 'any' });

      const stranger = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-models',
        payload: { providerId, modelIds: ['gpt-4o'] },
      });
      expect(stranger.statusCode).toBe(401);
    } finally {
      await bundle.close();
      await closeServer(upstream);
    }
  });
});
