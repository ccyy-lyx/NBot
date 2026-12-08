/**
 * 聚合联网搜索（apps/server）
 * 职责：并行查询免配置引擎、用户配置的搜索 API（多 Key 轮询）和中转站 Grok，合并去重后交给对话模型。
 * 任一来源失败都不影响其他来源，也不把 Key 写进错误或日志。
 */
import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  shouldSearchQuery,
  type FreeSearchEngine,
  type SearchApiKind,
  type SearchGrokSummary,
  type SearchHit,
  type SearchSettingsDto,
  type SearchSettingsUpdate,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { decryptSecret, encryptSecret, maskApiKey } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { discoverUpstreamModels } from './providerModelCatalog.js';

const SOURCE_TIMEOUT_MS = 8000;
const MAX_PER_SOURCE = 5;
const MAX_MERGED = 8;
const searchCache = new Map<string, { at: number; text: string }>();

interface StoredApi {
  id: string;
  kind: SearchApiKind;
  enabled: boolean;
  keysEnc: string[];
  cx: string;
}

interface StoredGrok {
  enabled: boolean;
  baseUrl: string;
  keysEnc: string[];
  models: string[];
  model: string;
}

interface StoredSearchConfig {
  enabled: boolean;
  freeEngines: FreeSearchEngine[];
  apis: StoredApi[];
  grok: StoredGrok;
}

export interface ResolvedSearchConfig {
  enabled: boolean;
  freeEngines: FreeSearchEngine[];
  apis: Array<{
    id: string;
    kind: SearchApiKind;
    enabled: boolean;
    keys: string[];
    cx: string;
  }>;
  grok: {
    enabled: boolean;
    baseUrl: string;
    keys: string[];
    models: string[];
    model: string;
  };
}

const keyCursor = new Map<string, number>();

function emptyStored(): StoredSearchConfig {
  return {
    enabled: true,
    freeEngines: ['duckduckgo', 'sogou'],
    apis: [],
    grok: { enabled: false, baseUrl: '', keysEnc: [], models: [], model: '' },
  };
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function normalizeStored(raw: unknown): StoredSearchConfig {
  const base = emptyStored();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled === 'boolean') base.enabled = obj.enabled;
  const engines = asStringArray(obj.freeEngines).filter(
    (item): item is FreeSearchEngine => item === 'duckduckgo' || item === 'sogou'
  );
  if (Array.isArray(obj.freeEngines)) base.freeEngines = engines;
  if (Array.isArray(obj.apis)) {
    base.apis = obj.apis.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const row = item as Record<string, unknown>;
      const kind = row.kind;
      if (kind !== 'tavily' && kind !== 'brave' && kind !== 'google_cse') return [];
      const id = typeof row.id === 'string' && row.id ? row.id : randomUUID();
      return [
        {
          id,
          kind,
          enabled: row.enabled !== false,
          keysEnc: asStringArray(row.keysEnc),
          cx: typeof row.cx === 'string' ? row.cx : '',
        },
      ];
    });
  }
  if (obj.grok && typeof obj.grok === 'object') {
    const grok = obj.grok as Record<string, unknown>;
    base.grok = {
      enabled: grok.enabled === true,
      baseUrl: typeof grok.baseUrl === 'string' ? grok.baseUrl : '',
      keysEnc: asStringArray(grok.keysEnc),
      models: asStringArray(grok.models).slice(0, 200),
      model: typeof grok.model === 'string' ? grok.model : '',
    };
  }
  return base;
}

function decryptKeys(keysEnc: string[], masterKey?: string): string[] {
  const keys: string[] = [];
  for (const enc of keysEnc) {
    try {
      const plain = decryptSecret(enc, masterKey).trim();
      if (plain) keys.push(plain);
    } catch {
      // 坏密文跳过，不中断其他 Key
    }
  }
  return keys;
}

function toDto(stored: StoredSearchConfig, masterKey?: string): SearchSettingsDto {
  const grokKeys = decryptKeys(stored.grok.keysEnc, masterKey);
  const grok: SearchGrokSummary = {
    enabled: stored.grok.enabled,
    baseUrl: stored.grok.baseUrl,
    keyMasks: grokKeys.map((key) => maskApiKey(key)),
    models: stored.grok.models,
    model: stored.grok.model,
  };
  return {
    enabled: stored.enabled,
    freeEngines: stored.freeEngines,
    apis: stored.apis.map((api) => ({
      id: api.id,
      kind: api.kind,
      enabled: api.enabled,
      keyMasks: decryptKeys(api.keysEnc, masterKey).map((key) => maskApiKey(key)),
      cx: api.cx,
    })),
    grok,
  };
}

function resolveConfig(stored: StoredSearchConfig, masterKey?: string): ResolvedSearchConfig {
  return {
    enabled: stored.enabled,
    freeEngines: stored.freeEngines,
    apis: stored.apis.map((api) => ({
      id: api.id,
      kind: api.kind,
      enabled: api.enabled,
      keys: decryptKeys(api.keysEnc, masterKey),
      cx: api.cx,
    })),
    grok: {
      enabled: stored.grok.enabled,
      baseUrl: stored.grok.baseUrl,
      keys: decryptKeys(stored.grok.keysEnc, masterKey),
      models: stored.grok.models,
      model: stored.grok.model,
    },
  };
}

export async function loadSearchSettings(
  db: DbContext,
  masterKey?: string
): Promise<SearchSettingsDto> {
  const rows = await db.query<{ config_json: unknown }>(
    `SELECT config_json FROM search_settings WHERE id = 1`
  );
  return toDto(normalizeStored(rows[0]?.config_json), masterKey);
}

export async function saveSearchSettings(
  db: DbContext,
  body: SearchSettingsUpdate,
  masterKey?: string
): Promise<SearchSettingsDto> {
  const current = normalizeStored(
    (
      await db.query<{ config_json: unknown }>(
        `SELECT config_json FROM search_settings WHERE id = 1`
      )
    )[0]?.config_json
  );
  const apis: StoredApi[] = body.apis.map((input) => {
    const prev = input.id ? current.apis.find((item) => item.id === input.id) : undefined;
    const keysEnc =
      input.keys && input.keys.length > 0
        ? input.keys.map((key) => encryptSecret(key.trim(), masterKey))
        : (prev?.keysEnc ?? []);
    if (keysEnc.length === 0) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Search API keys missing',
        userMessage: '每个搜索 API 至少要有一个 Key。留空表示继续用已保存的 Key',
      });
    }
    const cx = (input.cx ?? prev?.cx ?? '').trim();
    if (input.kind === 'google_cse' && !cx) {
      throw new AppError({
        statusCode: 400,
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Google CSE cx missing',
        userMessage: '谷歌可编程搜索还要填写搜索引擎 ID（cx）',
      });
    }
    return {
      id: prev?.id ?? input.id ?? randomUUID(),
      kind: input.kind,
      enabled: input.enabled,
      keysEnc,
      cx,
    };
  });

  let grokKeysEnc = current.grok.keysEnc;
  if (body.grok.keys && body.grok.keys.length > 0) {
    grokKeysEnc = body.grok.keys.map((key) => encryptSecret(key.trim(), masterKey));
  }
  if (body.grok.enabled && grokKeysEnc.length === 0) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Grok search keys missing',
      userMessage: '启用 Grok 搜索前，请至少填写一个中转站 API Key',
    });
  }

  const next: StoredSearchConfig = {
    enabled: body.enabled,
    freeEngines: body.freeEngines,
    apis,
    grok: {
      enabled: body.grok.enabled,
      baseUrl: body.grok.baseUrl.trim(),
      keysEnc: grokKeysEnc,
      models: body.grok.models,
      model: body.grok.model.trim(),
    },
  };
  await db.query(
    `INSERT INTO search_settings (id, config_json, updated_at)
     VALUES (1, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE
       SET config_json = EXCLUDED.config_json, updated_at = NOW()`,
    [JSON.stringify(next)]
  );
  return toDto(next, masterKey);
}

export async function discoverGrokSearchModels(
  db: DbContext,
  options: { baseUrl: string; apiKey?: string; masterKey?: string }
): Promise<string[]> {
  let apiKey = options.apiKey?.trim() ?? '';
  if (!apiKey) {
    const rows = await db.query<{ config_json: unknown }>(
      `SELECT config_json FROM search_settings WHERE id = 1`
    );
    const stored = normalizeStored(rows[0]?.config_json);
    apiKey = decryptKeys(stored.grok.keysEnc, options.masterKey)[0] ?? '';
  }
  if (!apiKey) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Missing grok api key',
      userMessage: '请先填写一个中转站 API Key，再获取模型列表',
    });
  }
  const found = await discoverUpstreamModels({
    kind: 'openai_compat',
    baseUrl: options.baseUrl,
    apiKey,
  });
  return found.models;
}

function decodeHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function unwrapDuckLink(href: string): string {
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    const uddg = url.searchParams.get('uddg');
    if (uddg) return uddg;
  } catch {
    return href;
  }
  return href;
}

function pushHit(
  hits: SearchHit[],
  source: string,
  title: string,
  url: string,
  snippet: string
): void {
  const cleanUrl = url.trim();
  const cleanTitle = decodeHtml(title).slice(0, 180);
  if (!/^https?:\/\//i.test(cleanUrl) || !cleanTitle) return;
  if (hits.some((item) => item.url === cleanUrl)) return;
  if (hits.length >= MAX_PER_SOURCE) return;
  hits.push({
    source,
    title: cleanTitle,
    url: cleanUrl,
    snippet: decodeHtml(snippet).slice(0, 280),
  });
}

/** 从 DuckDuckGo HTML 结果页抽出标题、链接和摘要 */
export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const re =
    /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,500}?<(?:a|td)[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|td)>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    pushHit(hits, 'DuckDuckGo', match[2] ?? '', unwrapDuckLink(match[1] ?? ''), match[3] ?? '');
  }
  return hits;
}

/** 从搜狗网页结果抽出标题和链接 */
export function parseSogouHtml(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const re =
    /<h3[^>]*class="[^"]*vr-title[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const href = match[1] ?? '';
    if (/sogou\.com/i.test(href)) continue;
    pushHit(hits, '搜狗', match[2] ?? '', href, '');
  }
  return hits;
}

export function parseTavilyJson(payload: unknown): SearchHit[] {
  const hits: SearchHit[] = [];
  const results =
    payload && typeof payload === 'object'
      ? (payload as { results?: unknown }).results
      : undefined;
  if (!Array.isArray(results)) return hits;
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { title?: unknown; url?: unknown; content?: unknown };
    pushHit(
      hits,
      'Tavily',
      String(row.title ?? ''),
      String(row.url ?? ''),
      String(row.content ?? '')
    );
  }
  return hits;
}

export function parseBraveJson(payload: unknown): SearchHit[] {
  const hits: SearchHit[] = [];
  const web =
    payload && typeof payload === 'object'
      ? (payload as { web?: { results?: unknown } }).web
      : undefined;
  const results = web?.results;
  if (!Array.isArray(results)) return hits;
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { title?: unknown; url?: unknown; description?: unknown };
    pushHit(
      hits,
      'Brave',
      String(row.title ?? ''),
      String(row.url ?? ''),
      String(row.description ?? '')
    );
  }
  return hits;
}

export function parseGoogleCseJson(payload: unknown): SearchHit[] {
  const hits: SearchHit[] = [];
  const items =
    payload && typeof payload === 'object'
      ? (payload as { items?: unknown }).items
      : undefined;
  if (!Array.isArray(items)) return hits;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { title?: unknown; link?: unknown; snippet?: unknown };
    pushHit(
      hits,
      '谷歌',
      String(row.title ?? ''),
      String(row.link ?? ''),
      String(row.snippet ?? '')
    );
  }
  return hits;
}

/** 从 Grok 回复里取 JSON 结果；没有 JSON 时退回正文里的链接 */
export function parseGrokSearchText(text: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const row = item as { title?: unknown; url?: unknown; snippet?: unknown };
          pushHit(
            hits,
            'Grok',
            String(row.title ?? row.url ?? ''),
            String(row.url ?? ''),
            String(row.snippet ?? '')
          );
        }
      }
    } catch {
      // 继续用链接兜底
    }
  }
  if (hits.length > 0) return hits;
  const urlRe = /https?:\/\/[^\s)\]>"']+/g;
  let found: RegExpExecArray | null;
  while ((found = urlRe.exec(text))) {
    pushHit(hits, 'Grok', found[0], found[0], '');
  }
  return hits;
}

async function readLimited(res: Response, max = 500_000): Promise<string> {
  const text = await res.text();
  return text.slice(0, max);
}

async function fetchText(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch
): Promise<string | null> {
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await readLimited(res);
  } catch {
    return null;
  }
}

function nextKeyIndex(id: string, length: number): number {
  const current = keyCursor.get(id) ?? 0;
  const index = current % length;
  keyCursor.set(id, (index + 1) % length);
  return index;
}

async function searchWithKeys(
  id: string,
  keys: string[],
  run: (key: string) => Promise<SearchHit[]>
): Promise<SearchHit[]> {
  if (keys.length === 0) return [];
  const start = nextKeyIndex(id, keys.length);
  for (let offset = 0; offset < keys.length; offset += 1) {
    const key = keys[(start + offset) % keys.length];
    try {
      const hits = await run(key);
      if (hits.length > 0) {
        keyCursor.set(id, (start + offset + 1) % keys.length);
        return hits;
      }
    } catch {
      // 这个 Key 失败就换下一个
    }
  }
  return [];
}

function joinApiPath(baseUrl: string, suffix: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/v1') && suffix.startsWith('/v1/')) {
    return `${clean}${suffix.slice(3)}`;
  }
  return `${clean}${suffix}`;
}

async function searchDuckDuckGo(query: string, fetchImpl: typeof fetch): Promise<SearchHit[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const html = await fetchText(
    url,
    {
      method: 'GET',
      headers: { 'User-Agent': 'NBotSearch/1.0', Accept: 'text/html' },
    },
    fetchImpl
  );
  return html ? parseDuckDuckGoHtml(html) : [];
}

async function searchSogou(query: string, fetchImpl: typeof fetch): Promise<SearchHit[]> {
  const url = `https://www.sogou.com/web?query=${encodeURIComponent(query)}`;
  const html = await fetchText(
    url,
    {
      method: 'GET',
      headers: { 'User-Agent': 'NBotSearch/1.0', Accept: 'text/html' },
    },
    fetchImpl
  );
  return html ? parseSogouHtml(html) : [];
}

async function searchTavily(key: string, query: string, fetchImpl: typeof fetch): Promise<SearchHit[]> {
  const text = await fetchText(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        query,
        max_results: MAX_PER_SOURCE,
        search_depth: 'basic',
      }),
    },
    fetchImpl
  );
  if (!text) return [];
  try {
    return parseTavilyJson(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
}

async function searchBrave(key: string, query: string, fetchImpl: typeof fetch): Promise<SearchHit[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_PER_SOURCE}`;
  const text = await fetchText(
    url,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': key,
      },
    },
    fetchImpl
  );
  if (!text) return [];
  try {
    return parseBraveJson(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
}

async function searchGoogle(
  key: string,
  cx: string,
  query: string,
  fetchImpl: typeof fetch
): Promise<SearchHit[]> {
  const url = new URL('https://www.googleapis.com/customsearch/v1');
  url.searchParams.set('key', key);
  url.searchParams.set('cx', cx);
  url.searchParams.set('q', query);
  url.searchParams.set('num', String(MAX_PER_SOURCE));
  const text = await fetchText(url.toString(), { method: 'GET' }, fetchImpl);
  if (!text) return [];
  try {
    return parseGoogleCseJson(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
}

async function searchGrok(
  baseUrl: string,
  key: string,
  model: string,
  query: string,
  fetchImpl: typeof fetch
): Promise<SearchHit[]> {
  const endpoint = joinApiPath(baseUrl, '/v1/chat/completions');
  const text = await fetchText(
    endpoint,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        stream: false,
        // 中转站若透传该字段，会打开 Grok 自带的联网搜索
        search_parameters: { mode: 'on', return_citations: true },
        messages: [
          {
            role: 'system',
            content:
              '请联网搜索用户的问题。只返回 JSON 数组，每项包含 title、url、snippet。不要编造网址，查不到就返回 []。',
          },
          { role: 'user', content: query },
        ],
      }),
    },
    fetchImpl
  );
  if (!text) return [];
  try {
    const payload = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      citations?: unknown;
    };
    const content = payload.choices?.[0]?.message?.content;
    const fromText = parseGrokSearchText(typeof content === 'string' ? content : '');
    if (fromText.length > 0) return fromText;
    if (Array.isArray(payload.citations)) {
      return parseGrokSearchText(JSON.stringify(payload.citations));
    }
    return [];
  } catch {
    return parseGrokSearchText(text);
  }
}

function mergeHits(groups: SearchHit[][]): SearchHit[] {
  const merged: SearchHit[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const hit of group) {
      if (seen.has(hit.url) || merged.length >= MAX_MERGED) continue;
      seen.add(hit.url);
      merged.push(hit);
    }
  }
  return merged;
}

/** 按当前配置并行搜索。测试可注入 fetchImpl。 */
export async function runAggregatedSearch(
  config: ResolvedSearchConfig,
  query: string,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<SearchHit[]> {
  if (!config.enabled) return [];
  const tasks: Array<Promise<SearchHit[]>> = [];
  if (config.freeEngines.includes('duckduckgo')) {
    tasks.push(searchDuckDuckGo(query, fetchImpl));
  }
  if (config.freeEngines.includes('sogou')) {
    tasks.push(searchSogou(query, fetchImpl));
  }
  for (const api of config.apis) {
    if (!api.enabled) continue;
    if (api.kind === 'tavily') {
      tasks.push(searchWithKeys(api.id, api.keys, (key) => searchTavily(key, query, fetchImpl)));
    } else if (api.kind === 'brave') {
      tasks.push(searchWithKeys(api.id, api.keys, (key) => searchBrave(key, query, fetchImpl)));
    } else if (api.kind === 'google_cse' && api.cx) {
      tasks.push(
        searchWithKeys(api.id, api.keys, (key) => searchGoogle(key, api.cx, query, fetchImpl))
      );
    }
  }
  if (config.grok.enabled && config.grok.baseUrl && config.grok.model) {
    tasks.push(
      searchWithKeys('grok', config.grok.keys, (key) =>
        searchGrok(config.grok.baseUrl, key, config.grok.model, query, fetchImpl)
      )
    );
  }
  const groups = await Promise.all(tasks.map(async (task) => task.catch(() => [] as SearchHit[])));
  return mergeHits(groups);
}

export function formatSearchContext(hits: SearchHit[]): string {
  if (hits.length === 0) return '';
  const lines = hits.map((hit, index) => {
    const snippet = hit.snippet ? `\n   ${hit.snippet}` : '';
    return `${index + 1}. [${hit.source}] ${hit.title}${snippet}\n   ${hit.url}`;
  });
  return [
    '【联网搜索】下面是刚刚聚合到的网页结果。请据此回答，并在用到时提到来源标题。结果与问题无关就忽略，不要编造没有给出的链接。',
    ...lines,
  ].join('\n');
}

/**
 * 给对话拼一段搜索材料。闲聊、生图和关闭搜索时返回空字符串。
 * 同一问题在短时间内复用上一次结果，避免群聊里每个助手都再搜一遍。
 */
/** 设置页试搜：忽略闲聊过滤，直接按已保存配置查一次 */
export async function previewAggregatedSearch(
  db: DbContext,
  masterKey: string | undefined,
  query: string
): Promise<SearchHit[]> {
  const rows = await db.query<{ config_json: unknown }>(
    `SELECT config_json FROM search_settings WHERE id = 1`
  );
  const config = resolveConfig(normalizeStored(rows[0]?.config_json), masterKey);
  if (!config.enabled) return [];
  return runAggregatedSearch(config, query.trim().slice(0, 300));
}

export async function buildChatSearchSupplement(
  db: DbContext,
  masterKey: string | undefined,
  query: string,
  fetchImpl?: typeof fetch
): Promise<string> {
  const trimmed = query.trim();
  if (!shouldSearchQuery(trimmed)) return '';
  // 自动化测试不访问外网搜索，避免每条对话都空等超时
  if (!fetchImpl && process.env.VITEST) return '';
  try {
    if (!fetchImpl) {
      const cached = searchCache.get(trimmed);
      if (cached && Date.now() - cached.at < 20_000) return cached.text;
    }
    const rows = await db.query<{ config_json: unknown }>(
      `SELECT config_json FROM search_settings WHERE id = 1`
    );
    const config = resolveConfig(normalizeStored(rows[0]?.config_json), masterKey);
    if (!config.enabled) return '';
    const hits = await runAggregatedSearch(config, trimmed.slice(0, 300), fetchImpl);
    const text = formatSearchContext(hits);
    if (!fetchImpl) searchCache.set(trimmed, { at: Date.now(), text });
    return text;
  } catch {
    return '';
  }
}
