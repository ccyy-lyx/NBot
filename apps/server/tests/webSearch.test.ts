import { describe, expect, it } from 'vitest';
import { shouldSearchQuery } from '@nbot/shared';
import { createApp } from '../src/app.js';
import {
  parseBraveJson,
  parseDuckDuckGoHtml,
  parseGrokSearchText,
  parseSogouHtml,
  parseTavilyJson,
  runAggregatedSearch,
} from '../src/services/webSearch.js';

describe('聚合搜索解析与配置', () => {
  it('抽出 DuckDuckGo、搜狗、Tavily、Brave 和 Grok 的结果，并跳过闲聊', () => {
    expect(shouldSearchQuery('你好')).toBe(false);
    expect(shouldSearchQuery('今天天气怎么样')).toBe(true);

    const ddg = parseDuckDuckGoHtml(`
      <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fnews.example%2Fa">新闻标题</a>
      <a class="result__snippet" href="https://news.example/a">这是摘要</a>
    `);
    expect(ddg[0]).toMatchObject({
      source: 'DuckDuckGo',
      title: '新闻标题',
      url: 'https://news.example/a',
    });

    const sogou = parseSogouHtml(`
      <h3 class="vr-title"><a href="https://news.example/b">搜狗标题</a></h3>
      <h3 class="vr-title"><a href="https://www.sogou.com/link">站内</a></h3>
    `);
    expect(sogou.map((item) => item.url)).toEqual(['https://news.example/b']);

    expect(
      parseTavilyJson({
        results: [{ title: 'T', url: 'https://t.example', content: '正文' }],
      })[0]?.source
    ).toBe('Tavily');
    expect(
      parseBraveJson({
        web: { results: [{ title: 'B', url: 'https://b.example', description: '描述' }] },
      })[0]?.title
    ).toBe('B');
    expect(
      parseGrokSearchText('```json\n[{"title":"G","url":"https://g.example","snippet":"摘"}]\n```')[0]
        ?.url
    ).toBe('https://g.example');
  });

  it('多个 Key 轮流使用，第一个失败会换下一个', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const key = String((init?.headers as Record<string, string> | undefined)?.['X-Subscription-Token'] ?? '');
      seen.push(key);
      if (key === 'brave-key-1') {
        return new Response('no', { status: 401 });
      }
      return new Response(
        JSON.stringify({
          web: { results: [{ title: '可用结果', url: 'https://ok.example', description: '说明' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const hits = await runAggregatedSearch(
      {
        enabled: true,
        freeEngines: [],
        apis: [
          {
            id: 'brave-1',
            kind: 'brave',
            enabled: true,
            keys: ['brave-key-1', 'brave-key-2'],
            cx: '',
          },
        ],
        grok: { enabled: false, baseUrl: '', keys: [], models: [], model: '' },
      },
      '今天的新闻',
      fetchImpl
    );
    expect(seen).toEqual(['brave-key-1', 'brave-key-2']);
    expect(hits[0]?.title).toBe('可用结果');
    expect(JSON.stringify(hits)).not.toContain('brave-key');
  });

  it('保存搜索 Key 后读接口只有掩码，原文不会返回', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-search-master-key-32bytes!',
      jwtSecret: 'nbot-search-jwt-secret-32bytes!',
    });
    try {
      const owner = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_search',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const token: string = owner.json().data.accessToken;
      const secret = 'tvly-live-secret-key-1234';
      const saved = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/search',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          enabled: true,
          freeEngines: ['duckduckgo'],
          apis: [{ kind: 'tavily', enabled: true, keys: [secret, 'tvly-second-key-9876'] }],
          grok: { enabled: false, baseUrl: '', models: [], model: '' },
        },
      });
      expect(saved.statusCode).toBe(200);
      const body = JSON.stringify(saved.json());
      expect(body).not.toContain(secret);
      expect(saved.json().data.apis[0].keyMasks).toHaveLength(2);

      const again = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/settings/search',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          enabled: true,
          freeEngines: ['duckduckgo', 'sogou'],
          apis: [
            {
              id: saved.json().data.apis[0].id,
              kind: 'tavily',
              enabled: true,
            },
          ],
          grok: {
            enabled: true,
            baseUrl: 'https://relay.example/v1',
            keys: ['grok-relay-key-5566'],
            models: ['grok-3'],
            model: 'grok-3',
          },
        },
      });
      expect(again.statusCode).toBe(200);
      expect(again.json().data.apis[0].keyMasks).toHaveLength(2);
      expect(JSON.stringify(again.json())).not.toContain('grok-relay-key-5566');
      expect(again.json().data.grok.model).toBe('grok-3');
    } finally {
      await bundle.close();
    }
  });
});
