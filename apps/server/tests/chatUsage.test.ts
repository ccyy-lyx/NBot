import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { streamLlmReply } from '../src/services/llmClient.js';
import {
  extractUsageFromPayload,
  extractUsageFromSsePayload,
  mergeUsage,
} from '../src/services/chatUsage.js';

describe('M1 S18/S19 Chat 用量解析与聚合', () => {
  it('解析 OpenAI / Anthropic 非流式 usage', () => {
    expect(
      extractUsageFromPayload(
        {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 30 },
          },
        },
        false
      )
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 30,
      cacheWriteTokens: null,
    });

    expect(
      extractUsageFromPayload(
        {
          usage: {
            input_tokens: 80,
            output_tokens: 12,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 5,
          },
        },
        true
      )
    ).toEqual({
      inputTokens: 80,
      outputTokens: 12,
      cachedInputTokens: 10,
      cacheWriteTokens: 5,
    });
  });

  it('解析流式 usage 并合并输入/输出片段', () => {
    const start = extractUsageFromSsePayload(
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 60,
            cache_read_input_tokens: 20,
          },
        },
      },
      true
    );
    const delta = extractUsageFromSsePayload(
      { type: 'message_delta', usage: { output_tokens: 15 } },
      true
    );
    expect(mergeUsage(start, delta)).toEqual({
      inputTokens: 60,
      outputTokens: 15,
      cachedInputTokens: 20,
      cacheWriteTokens: null,
    });

    expect(
      extractUsageFromSsePayload(
        { usage: { prompt_tokens: 10, completion_tokens: 2 } },
        false
      )
    ).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      cachedInputTokens: null,
      cacheWriteTokens: null,
    });
  });

  it('用量接口返回汇总、分组与未知调用，不补假 0', async () => {    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-m1s18-test-master-key-32bytes!',
      jwtSecret: 'nbot-m1s18-test-jwt-secret-32bytes!',
      workerToken: 'nbot-m1s18-worker-token-2026!',
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_m1s18',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const auth = {
        authorization: `Bearer ${ownerRes.json().data.accessToken as string}`,
      };
      const ownerId = ownerRes.json().data.user.id as string;

      await bundle.dbContext.query(
        `INSERT INTO chat_usage_ledger
           (request_id, model, user_id, purpose, input_tokens, output_tokens,
            cached_input_tokens, usage_known, status, started_at, finished_at)
         VALUES
           ('req-1', 'gpt-6.2-sol', $1, 'chat', 100, 20, 30, TRUE, 'success', NOW(), NOW()),
           ('req-2', 'gpt-6.2-sol', $1, 'group_bot', NULL, NULL, NULL, FALSE, 'success', NOW(), NOW())`,
        [ownerId]
      );

      const list = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat',
        headers: auth,
      });
      expect(list.statusCode).toBe(200);
      const body = list.json().data;
      expect(body.items).toHaveLength(2);
      expect(body.summary).toMatchObject({
        totalCalls: 2,
        successCalls: 2,
        unknownCalls: 1,
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 30,
      });

      const stats = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat/summary',
        headers: auth,
      });
      expect(stats.statusCode).toBe(200);
      const statsBody = stats.json().data;
      expect(statsBody.summary.totalCalls).toBe(2);
      expect(statsBody.byModel[0]).toMatchObject({
        key: 'gpt-6.2-sol',
        totalCalls: 2,
        unknownCalls: 1,
      });
      expect(statsBody.byPurpose.map((row: { key: string }) => row.key)).toEqual(
        expect.arrayContaining(['chat', 'group_bot'])
      );
    } finally {
      await bundle.app.close();
    }
  });

  it('streamLlmReply 将流式 usage 写入账本', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-m1s18-stream-master-key-32bytes!',
      jwtSecret: 'nbot-m1s18-stream-jwt-secret-32bytes!',
      workerToken: 'nbot-m1s18-stream-worker-token-2026!',
    });
    const encoder = new TextEncoder();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"你"}}]}\n\n'
              )
            );
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"好"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n'
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    );
    try {
      const result = await streamLlmReply({
        target: {
          providerId: '00000000-0000-4000-8000-000000000001',
          providerName: 'Mock',
          kind: 'openai_compat',
          baseUrl: 'http://mock.local',
          apiKey: 'test-key',
          modelName: 'gpt-usage-test',
        },
        messages: [{ role: 'user', content: '你好' }],
        dbContext: bundle.dbContext,
        usageContext: {
          requestId: 'req-stream-1',
          userId: '00000000-0000-4000-8000-000000000002',
          purpose: 'chat',
        },
      });
      expect(result.text).toBe('你好');
      expect(result.usage).toMatchObject({
        inputTokens: 10,
        outputTokens: 2,
      });

      let row: { input_tokens: number; output_tokens: number; usage_known: boolean } | null =
        null;
      for (let i = 0; i < 50; i += 1) {
        const rows = await bundle.dbContext.query<{
          input_tokens: number;
          output_tokens: number;
          usage_known: boolean;
        }>(
          `SELECT input_tokens, output_tokens, usage_known
             FROM chat_usage_ledger WHERE request_id = $1`,
          ['req-stream-1']
        );
        if (rows[0]) {
          row = rows[0];
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(row).toMatchObject({
        input_tokens: 10,
        output_tokens: 2,
        usage_known: true,
      });
    } finally {
      fetchMock.mockRestore();
      await bundle.app.close();
    }
  });
});
