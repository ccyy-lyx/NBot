/**
 * 聚合联网搜索契约（packages/shared）
 * 职责：约定免费引擎、可选搜索 API 和中转站 Grok 的配置形状。密钥明文只出现在保存请求里，读接口只回掩码。
 */
import { z } from 'zod';

/** 不需要 Key、默认可用的网页搜索 */
export const FreeSearchEngineSchema = z.enum(['duckduckgo', 'sogou']);
export type FreeSearchEngine = z.infer<typeof FreeSearchEngineSchema>;

/** 有免费额度、需要用户自己填写 Key 的搜索 API */
export const SearchApiKindSchema = z.enum(['tavily', 'brave', 'google_cse']);
export type SearchApiKind = z.infer<typeof SearchApiKindSchema>;

export const FREE_SEARCH_ENGINE_LABEL: Record<FreeSearchEngine, string> = {
  duckduckgo: 'DuckDuckGo',
  sogou: '搜狗',
};

export const SEARCH_API_KIND_LABEL: Record<SearchApiKind, string> = {
  tavily: 'Tavily',
  brave: 'Brave Search',
  google_cse: '谷歌可编程搜索',
};

const KeyListSchema = z.array(z.string().trim().min(1).max(512)).max(20);

export const SearchApiInputSchema = z.object({
  id: z.string().uuid().optional(),
  kind: SearchApiKindSchema,
  enabled: z.boolean().default(true),
  /** 留空表示不改已保存的 Key */
  keys: KeyListSchema.optional(),
  /** 仅谷歌可编程搜索需要，搜索引擎 ID */
  cx: z.string().trim().max(128).optional(),
});
export type SearchApiInput = z.infer<typeof SearchApiInputSchema>;

export const SearchGrokInputSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().trim().max(300).default(''),
  keys: KeyListSchema.optional(),
  models: z.array(z.string().trim().min(1).max(128)).max(200).default([]),
  model: z.string().trim().max(128).default(''),
});
export type SearchGrokInput = z.infer<typeof SearchGrokInputSchema>;

export const SearchSettingsUpdateSchema = z
  .object({
    enabled: z.boolean(),
    freeEngines: z.array(FreeSearchEngineSchema).max(4),
    apis: z.array(SearchApiInputSchema).max(12),
    grok: SearchGrokInputSchema,
  })
  .superRefine((body, ctx) => {
    if (!body.grok.enabled) return;
    const url = body.grok.baseUrl;
    if (!/^https?:\/\//i.test(url)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['grok', 'baseUrl'],
        message: 'Grok 中转地址必须以 http:// 或 https:// 开头',
      });
    }
    if (!body.grok.model.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['grok', 'model'],
        message: '请选择或填写用来搜索的 Grok 模型',
      });
    }
  });
export type SearchSettingsUpdate = z.infer<typeof SearchSettingsUpdateSchema>;

export const SearchGrokDiscoverReqSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .url('请输入合法的 HTTP/HTTPS 接口地址')
    .refine(
      (u) => u.startsWith('http://') || u.startsWith('https://'),
      '接口地址必须以 http:// 或 https:// 开头'
    ),
  apiKey: z.string().trim().min(1).max(512).optional(),
});
export type SearchGrokDiscoverReq = z.infer<typeof SearchGrokDiscoverReqSchema>;

export const SearchTryReqSchema = z.object({
  query: z.string().trim().min(1, '请填写要试搜的内容').max(300),
});
export type SearchTryReq = z.infer<typeof SearchTryReqSchema>;

export interface SearchApiSummary {
  id: string;
  kind: SearchApiKind;
  enabled: boolean;
  keyMasks: string[];
  cx: string;
}

export interface SearchGrokSummary {
  enabled: boolean;
  baseUrl: string;
  keyMasks: string[];
  models: string[];
  model: string;
}

export interface SearchSettingsDto {
  enabled: boolean;
  freeEngines: FreeSearchEngine[];
  apis: SearchApiSummary[];
  grok: SearchGrokSummary;
}

export interface SearchHit {
  source: string;
  title: string;
  url: string;
  snippet: string;
}

/** 很短的闲聊不搜，提问和稍长的话才交给聚合搜索 */
export function shouldSearchQuery(text: string): boolean {
  const query = text.trim();
  if (query.length < 4 || query === '（图片）') return false;
  if (/[?？]/.test(query)) return true;
  if (
    /搜索|查一下|查一查|最新|新闻|天气|谁是|是什么|什么时候|哪里|官网|多少|为什么|怎么样|发生/.test(
      query
    )
  ) {
    return true;
  }
  return query.length >= 40;
}
