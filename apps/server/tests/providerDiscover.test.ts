import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@nbot/shared';
import { createApp } from '../src/app.js';
import { AppError } from '../src/lib/errors.js';
import {
  buildModelsListUrl,
  discoverUpstreamModels,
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

describe('上游模型列表解析与地址拼接', () => {
  it('兼容带 /v1、不带 /v1、以及误粘贴的对话地址', () => {
    expect(buildModelsListUrl('https://api.liuyanxin.top/v1')).toBe(
      'https://api.liuyanxin.top/v1/models'
    );
    expect(buildModelsListUrl('https://api.liuyanxin.top')).toBe(
      'https://api.liuyanxin.top/v1/models'
    );
    expect(buildModelsListUrl('https://api.liuyanxin.top/v1/')).toBe(
      'https://api.liuyanxin.top/v1/models'
    );
    expect(buildModelsListUrl('https://api.liuyanxin.top/v1/models')).toBe(
      'https://api.liuyanxin.top/v1/models'
    );
    expect(
      buildModelsListUrl('https://api.example.com/v1/chat/completions')
    ).toBe('https://api.example.com/v1/models');
    expect(buildModelsListUrl('https://api.anthropic.com/v1/messages')).toBe(
      'https://api.anthropic.com/v1/models'
    );

    const paged = new URL(
      buildModelsListUrl('https://api.anthropic.com', {
        afterId: 'claude-a',
        limit: 100,
      })
    );
    expect(paged.pathname).toBe('/v1/models');
    expect(paged.searchParams.get('after_id')).toBe('claude-a');
    expect(paged.searchParams.get('limit')).toBe('100');
  });

  it('抽出模型 id，跳过空值、超长、含逗号和重复项，并识别 Anthropic 翻页', () => {
    const page = parseModelCatalogPage({
      data: [
        { id: 'gpt-4o-mini' },
        'deepseek-chat',
        { id: 'gpt-4o-mini' },
        { id: '  ' },
        { id: 'x'.repeat(129) },
        { id: 'bad,name' },
        { name: 'missing-id' },
      ],
    });
    expect(page.ids).toEqual(['gpt-4o-mini', 'deepseek-chat']);

    const anthropic = parseModelCatalogPage({
      data: [{ id: 'claude-a', type: 'model' }],
      has_more: true,
      last_id: 'claude-a',
    });
    expect(anthropic.hasMore).toBe(true);
    expect(anthropic.lastId).toBe('claude-a');

    const alt = parseModelCatalogPage({ models: ['sense-voice'] });
    expect(alt.ids).toEqual(['sense-voice']);
  });

  it('分页截断到上限，Anthropic 用 x-api-key，失败响应不回显密钥', async () => {
    const secret = 'plain-token-not-sk-prefix';
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${secret}`);
      expect(headers.get('x-api-key')).toBeNull();
      if (!url.includes('after_id')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'm1' }, { id: 'm2' }],
            has_more: true,
            last_id: 'm2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'm2' }, { id: 'm3' }, { id: 'm4' }],
          has_more: true,
          last_id: 'm4',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const found = await discoverUpstreamModels({
      kind: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: secret,
      fetchImpl,
      maxModels: 3,
    });
    expect(found.models).toEqual(['m1', 'm2', 'm3']);
    expect(found.truncated).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toContain(secret);

    const anthropicFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-api-key')).toBe(secret);
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('anthropic-version')).toBe('2023-06-01');
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet' }], has_more: false }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const anthropic = await discoverUpstreamModels({
      kind: 'anthropic_compat',
      baseUrl: 'https://api.anthropic.com',
      apiKey: secret,
      fetchImpl: anthropicFetch,
    });
    expect(anthropic.models).toEqual(['claude-sonnet']);
    expect(anthropic.truncated).toBe(false);

    const leakFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: `bad key ${secret}` }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    try {
      await discoverUpstreamModels({
        kind: 'openai_compat',
        baseUrl: 'https://api.example.com/v1',
        apiKey: secret,
        fetchImpl: leakFetch,
      });
      throw new Error('应当拒绝无效密钥');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      const appErr = err as AppError;
      expect(appErr.userMessage).toContain('密钥');
      expect(appErr.userMessage).not.toContain(secret);
      expect(appErr.message).not.toContain(secret);
    }

    const redirectFetch: typeof fetch = async () => {
      throw new TypeError(`redirect mode is set to error for ${secret}`);
    };
    try {
      await discoverUpstreamModels({
        kind: 'siliconflow_asr',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: secret,
        fetchImpl: redirectFetch,
      });
      throw new Error('应当拒绝跳转');
    } catch (err) {
      const appErr = err as AppError;
      expect(appErr.userMessage).toContain('跳转');
      expect(appErr.userMessage).not.toContain(secret);
      expect(appErr.message).not.toContain(secret);
    }

    await expect(
      discoverUpstreamModels({
        kind: 'openai_compat',
        baseUrl: 'https://user:pass@api.example.com/v1',
        apiKey: secret,
        fetchImpl,
      })
    ).rejects.toMatchObject({
      userMessage: expect.stringContaining('账号密码'),
    });
  });
});

describe('主人拉取模型列表（不落库、编辑留空用原密钥、跳转不跟）', () => {
  const testMasterKey = 'nbot-discover-master-key-32bytes!';
  const testJwtSecret = 'nbot-discover-jwt-secret-32bytes!';

  it('解密已存密钥去拉列表，且响应、错误和跳转都不会带走密钥', async () => {
    const storedKey = 'sk-stored-provider-key-9f2a';
    const typedKey = 'plain-typed-key-not-stored';
    let mode: 'ok' | 'anthropic' | 'unauthorized' | 'redirect' | 'empty' = 'ok';
    const hits: { authorization: string; apiKey: string; url: string }[] = [];
    let evilHits = 0;

    const bases = { evil: '' };
    const evil = http.createServer((req, res) => {
      evilHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'stolen-model' }] }));
      req.resume();
    });
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      hits.push({
        authorization: String(req.headers.authorization ?? ''),
        apiKey: String(req.headers['x-api-key'] ?? ''),
        url: String(req.url ?? ''),
      });

      if (mode === 'redirect') {
        res.writeHead(302, {
          Location: `${bases.evil}/v1/models`,
          'Content-Type': 'text/plain',
        });
        res.end('redirect');
        return;
      }
      if (mode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `invalid ${storedKey}` }));
        return;
      }
      if (mode === 'empty') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (mode === 'anthropic') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [{ id: 'claude-haiku', type: 'model' }],
            has_more: false,
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }],
        })
      );
    });

    bases.evil = await listen(evil);
    const upstreamBase = await listen(upstream);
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
          username: 'owner_discover',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken: string = ownerRes.json().data.accessToken;

      const invRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const partnerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invRes.json().data.code,
          displayName: '伴侣',
          username: 'partner',
          password: 'Family#2026',
          deviceType: 'android',
        },
      });
      const partnerToken: string = partnerRes.json().data.accessToken;

      const created = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          name: '自建newapi',
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          apiKey: storedKey,
          models: [],
          enabled: true,
        },
      });
      expect(created.statusCode).toBe(201);
      const providerId: string = created.json().data.id;
      expect(JSON.stringify(created.json())).not.toContain(storedKey);

      const discovered = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          providerId,
        },
      });
      expect(discovered.statusCode).toBe(200);
      expect(discovered.json().data.models).toEqual(['gpt-4o-mini', 'deepseek-chat']);
      expect(discovered.json().data.truncated).toBe(false);
      expect(hits.at(-1)?.authorization).toBe(`Bearer ${storedKey}`);
      expect(JSON.stringify(discovered.json())).not.toContain(storedKey);

      const listed = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/settings/providers',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(listed.json().data.items[0].models).toEqual([]);

      hits.length = 0;
      const override = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          providerId,
          apiKey: typedKey,
        },
      });
      expect(override.statusCode).toBe(200);
      expect(hits.at(-1)?.authorization).toBe(`Bearer ${typedKey}`);
      expect(JSON.stringify(override.json())).not.toContain(typedKey);
      expect(JSON.stringify(override.json())).not.toContain(storedKey);

      mode = 'unauthorized';
      const denied = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          apiKey: storedKey,
        },
      });
      expect(denied.statusCode).toBe(503);
      expect(denied.json().error.code).toBe(ErrorCode.LLM_UNAVAILABLE);
      expect(denied.json().error.userMessage).toContain('密钥');
      const deniedText = JSON.stringify(denied.json());
      expect(deniedText).not.toContain(storedKey);
      expect(deniedText).not.toContain(typedKey);

      const hitsBeforeRedirect = hits.length;
      mode = 'redirect';
      const redirected = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          apiKey: storedKey,
        },
      });
      expect(redirected.statusCode).toBe(503);
      expect(redirected.json().error.userMessage).toContain('跳转');
      expect(JSON.stringify(redirected.json())).not.toContain(storedKey);
      expect(evilHits).toBe(0);
      expect(hits.length).toBe(hitsBeforeRedirect + 1);

      mode = 'anthropic';
      const claude = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'anthropic_compat',
          baseUrl: upstreamBase,
          apiKey: typedKey,
        },
      });
      expect(claude.statusCode).toBe(200);
      expect(claude.json().data.models).toEqual(['claude-haiku']);
      expect(hits.at(-1)?.apiKey).toBe(typedKey);
      expect(hits.at(-1)?.authorization).toBe('');
      expect(hits.at(-1)?.url.startsWith('/v1/models')).toBe(true);

      mode = 'empty';
      const empty = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          apiKey: typedKey,
        },
      });
      expect(empty.statusCode).toBe(503);
      expect(empty.json().error.userMessage).toContain('没有返回任何模型');

      const missing = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
        },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.userMessage).toContain('API Key');

      const embedded = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: 'https://user:pass@api.example.com/v1',
          apiKey: typedKey,
        },
      });
      expect(embedded.statusCode).toBe(400);
      expect(embedded.json().error.userMessage).toContain('账号密码');
      expect(JSON.stringify(embedded.json())).not.toContain(typedKey);

      const stranger = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          apiKey: typedKey,
        },
      });
      expect(stranger.statusCode).toBe(401);

      const hitsBeforeFamily = hits.length;
      const family = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/settings/providers/discover-models',
        headers: { authorization: `Bearer ${partnerToken}` },
        payload: {
          kind: 'openai_compat',
          baseUrl: `${upstreamBase}/v1`,
          providerId,
        },
      });
      expect(family.statusCode).toBe(403);
      expect(family.json().error.userMessage).toBe('无访问权限');
      expect(hits.length).toBe(hitsBeforeFamily);
      expect(JSON.stringify(family.json())).not.toContain(storedKey);
    } finally {
      await bundle.close();
      await closeServer(upstream);
      await closeServer(evil);
    }
  });
});
