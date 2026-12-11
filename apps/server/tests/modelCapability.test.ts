import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  applyUpstreamModelMetadata,
  isGptImageModel,
  normalizeModelCaps,
  visionBlockUserMessage,
} from '@nbot/shared';
import { createApp } from '../src/app.js';
import { classifyVisionHttp, replyDeniesVision } from '../src/services/modelProbe.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe('模型识图与生图口径', () => {
  it('认出 gpt-image，并按能否看图给出提醒', () => {
    expect(isGptImageModel('gpt-image-1')).toBe(true);
    expect(isGptImageModel('openai/gpt-image-1.5')).toBe(true);
    expect(isGptImageModel('gpt-4o')).toBe(false);

    expect(
      visionBlockUserMessage('gpt-4o-mini', {
        vision: 'untested',
        imageGen: false,
      })
    ).toContain('还没确认');
    expect(
      visionBlockUserMessage('gpt-4o', { vision: 'no', imageGen: false })
    ).toContain('不能识别图片');
    expect(
      visionBlockUserMessage('gpt-4o', { vision: 'yes', imageGen: false })
    ).toBeNull();
    expect(
      visionBlockUserMessage('gpt-image-1', { vision: 'no', imageGen: true })
    ).toContain('生图模型');

    expect(classifyVisionHttp(400, 'image_url is only supported by certain models')).toBe(
      'no'
    );
    expect(classifyVisionHttp(200, '{"choices":[]}')).toBe('yes');
    expect(classifyVisionHttp(500, 'upstream exploded')).toBe('error');
    expect(replyDeniesVision('我看不到图片')).toBe(true);
    expect(replyDeniesVision('红色')).toBe(false);
  });

  it('旧能力数据兼容：缺省字段自动补 untested，JSON 字符串也能解析', () => {
    const legacy = normalizeModelCaps(
      '{"old-model":{"vision":"yes","imageGen":false}}'
    );
    expect(legacy['old-model']).toMatchObject({
      vision: 'yes',
      imageGen: false,
      multimodal: 'untested',
      toolCall: 'untested',
      contextSource: 'unknown',
      stale: false,
    });
    expect(normalizeModelCaps('{broken-json')).toEqual({});
    expect(normalizeModelCaps(null)).toEqual({});
  });

  it('上游元数据只补空：手动上下文优先，缺字段保持未知', () => {    const manual = normalizeModelCaps({
      'model-a': {
        vision: 'yes',
        imageGen: false,
        contextWindow: 32000,
        contextSource: 'manual',
      },
    });
    const merged = applyUpstreamModelMetadata(manual, 'model-a', {
      contextWindow: 128000,
      maxOutputTokens: 8192,
      inputModalities: ['text', 'image'],
    });
    expect(merged['model-a'].contextWindow).toBe(32000);
    expect(merged['model-a'].contextSource).toBe('manual');
    expect(merged['model-a'].maxOutputTokens).toBe(8192);
    expect(merged['model-a'].multimodal).toBe('yes');

    const empty = applyUpstreamModelMetadata({}, 'model-b', {
      inputModalities: ['text'],
    });
    expect(empty['model-b'].contextWindow).toBeUndefined();
    expect(empty['model-b'].contextSource).toBe('unknown');
    expect(empty['model-b'].multimodal).toBe('untested');
  });

  it('不能看图就拒绝发图；测过能看图才把图片交给模型；gpt-image 按文字生图', async () => {
    let mode: 'reject' | 'vision-json' | 'sse' | 'image' = 'reject';
    let sawImageUrl = false;

    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = String(req.url ?? '');

      if (url.includes('/images/generations')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG }] }));
        return;
      }

      if (mode === 'reject') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'image_url is only supported by certain models' },
          })
        );
        return;
      }

      if (mode === 'vision-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '红色' } }],
          })
        );
        return;
      }

      sawImageUrl = raw.includes('image_url');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const text = raw.includes('image_url') ? '看到了红色' : '纯文本回复';
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`
      );
    });

    const base = await listen(upstream);
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-vision-master-key-32bytes!!',
      jwtSecret: 'nbot-vision-jwt-secret-32bytes!!',
    });

    const waitBot = async (
      token: string,
      conversationId: string,
      matches: (message: { content: string; meta: { images?: unknown[] } }) => boolean
    ) => {
      for (let i = 0; i < 40; i += 1) {
        const listed = await bundle.app.inject({
          method: 'GET',
          url: `/api/v1/conversations/${conversationId}/messages`,
          headers: { authorization: `Bearer ${token}` },
        });
        const items = listed.json().data.items as Array<{
          senderType: string;
          content: string;
          meta: { images?: unknown[] };
        }>;
        const bot = [...items].reverse().find((item) => item.senderType === 'bot' && matches(item));
        if (bot) return bot;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('助手没有在预期时间内回复');
    };

    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_vision',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;
      const auth = { authorization: `Bearer ${ownerToken}` };

      const providerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: auth,
        payload: {
          name: '自建newapi',
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          apiKey: 'sk-vision-test-key',
          models: ['vision-model', 'gpt-image-1'],
          enabled: true,
        },
      });
      expect(providerRes.statusCode).toBe(201);
      const providerId: string = providerRes.json().data.id;

      const probedNo = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'vision-model',
        },
      });
      expect(probedNo.statusCode).toBe(200);
      expect(probedNo.json().data.capability.vision).toBe('no');
      expect(JSON.stringify(probedNo.json())).not.toContain('sk-vision-test-key');

      const botRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/bots',
        headers: auth,
        payload: {
          name: '看图助手',
          roleDesc: '',
          avatarColor: 'teal',
          systemPrompt: '你是助手',
          visibility: 'owner_only',
          providerId,
          modelName: 'vision-model',
        },
      });
      expect(botRes.statusCode).toBe(201);
      const botId: string = botRes.json().data.id;

      const convRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/conversations',
        headers: auth,
        payload: { kind: 'dm', title: '看图', botIds: [botId] },
      });
      expect(convRes.statusCode).toBe(201);
      const conversationId: string = convRes.json().data.id;

      const blocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: auth,
        payload: {
          content: '这是什么',
          clientMsgId: 'img-blocked-1',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(blocked.statusCode).toBe(400);
      expect(blocked.json().error.userMessage).toContain('不能识别图片');
      const afterBlock = await bundle.app.inject({
        method: 'GET',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: auth,
      });
      expect(afterBlock.json().data.items).toHaveLength(0);

      mode = 'vision-json';
      const probedYes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/probe-model',
        headers: auth,
        payload: {
          kind: 'openai_compat',
          baseUrl: `${base}/v1`,
          providerId,
          model: 'vision-model',
        },
      });
      expect(probedYes.statusCode).toBe(200);
      expect(probedYes.json().data.capability.vision).toBe('yes');

      mode = 'sse';
      const sent = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: auth,
        payload: {
          content: '这是什么颜色',
          clientMsgId: 'img-ok-1',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(sent.statusCode).toBe(201);
      const seen = await waitBot(ownerToken, conversationId, (message) =>
        message.content.includes('看到了红色')
      );
      expect(seen.content).toContain('看到了红色');
      expect(sawImageUrl).toBe(true);

      const patched = await bundle.app.inject({
        method: 'PATCH',
        url: `/api/v1/bots/${botId}`,
        headers: auth,
        payload: { modelName: 'gpt-image-1' },
      });
      expect(patched.statusCode).toBe(200);

      const imageBlocked = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: auth,
        payload: {
          content: '看看这张',
          clientMsgId: 'img-gen-block',
          images: [{ mime: 'image/png', dataBase64: TINY_PNG }],
        },
      });
      expect(imageBlocked.statusCode).toBe(400);
      expect(imageBlocked.json().error.userMessage).toContain('生图模型');

      mode = 'image';
      const draw = await bundle.app.inject({
        method: 'POST',
        url: `/api/v1/conversations/${conversationId}/messages`,
        headers: auth,
        payload: {
          content: '画一个红色圆点',
          clientMsgId: 'draw-1',
        },
      });
      expect(draw.statusCode).toBe(201);
      const drawn = await waitBot(ownerToken, conversationId, (message) =>
        message.content.includes('已按你的描述生成图片')
      );
      expect(drawn.content).toContain('已按你的描述生成图片');
      expect(Array.isArray(drawn.meta.images)).toBe(true);
      expect(drawn.meta.images?.length).toBe(1);
    } finally {
      await bundle.close();
      await new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      });
    }
  });
});
