/**
 * 上游模型目录拉取（apps/server）
 * 职责：用主人填写的接口地址和密钥，按 OpenAI / Anthropic 兼容协议请求模型列表。
 * 不落库、不回显密钥；遇到跳转立即停止，避免把密钥带到别的主机。
 */
import {
  ErrorCode,
  redactSensitiveText,
  type ProviderKind,
  type ProviderModelMetadata,
} from '@nbot/shared';
import { AppError } from '../lib/errors.js';

/** 单次最多采纳的模型名数量，避免把超长目录整段塞进表单 */
const DEFAULT_MAX_MODELS = 400;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PAGES = 6;
const MAX_BODY_BYTES = 1_500_000;
/** 与服务商 models 字段校验对齐，超长或含逗号的名称无法按逗号分隔保存 */
const MAX_MODEL_ID_LEN = 128;

/** 用户有时会把对话地址整段粘进来，先剥掉这些动作路径再拼 /models */
const ACTION_SUFFIX =
  /\/(chat\/completions|completions|responses|messages|audio\/transcriptions|embeddings)$/i;

export interface ModelCatalogPage {
  ids: string[];
  metadata: Record<string, ProviderModelMetadata>;
  hasMore: boolean;
  lastId?: string;
}

export interface DiscoverModelsResult {
  models: string[];
  truncated: boolean;
  metadata: Record<string, ProviderModelMetadata>;
}

export interface DiscoverUpstreamOptions {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  maxModels?: number;
  timeoutMs?: number;
}

/**
 * 把服务商 baseUrl 收成 GET /v1/models。
 * 已带 /v1 时不再重复拼接；已是 /v1/models 时保持原路径。
 */
export function buildModelsListUrl(
  baseUrl: string,
  options?: { afterId?: string; limit?: number }
): string {
  const url = new URL(baseUrl.trim());
  let path = url.pathname.replace(/\/+$/, '');
  if (path === '/' || path === '') {
    path = '';
  }
  const alreadyModels = /\/models$/i.test(path);
  if (!alreadyModels) {
    path = path.replace(ACTION_SUFFIX, '').replace(/\/+$/, '');
    if (path.endsWith('/v1')) {
      path = `${path}/models`;
    } else {
      path = `${path}/v1/models`;
    }
  }
  url.pathname = path.startsWith('/') ? path : `/${path}`;
  url.hash = '';
  if (options?.limit && options.limit > 0) {
    url.searchParams.set('limit', String(Math.floor(options.limit)));
  }
  if (options?.afterId) {
    url.searchParams.set('after_id', options.afterId);
  }
  return url.toString();
}

function acceptModelId(raw: string): string | null {
  const id = raw.trim();
  if (!id || id.length > MAX_MODEL_ID_LEN) return null;
  if (/[,\r\n]/.test(id)) return null;
  return id;
}

function collectIds(list: unknown[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const push = (raw: string) => {
    const id = acceptModelId(raw);
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const item of list) {
    if (typeof item === 'string') {
      push(item);
      continue;
    }
    if (item && typeof item === 'object' && 'id' in item) {
      push(String((item as { id: unknown }).id ?? ''));
    }
  }
  return ids;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveInt(value: unknown): number | undefined {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) return undefined;
  const rounded = Math.floor(num);
  return rounded > 0 && rounded <= 100_000_000 ? rounded : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 24);
  return list.length > 0 ? Array.from(new Set(list)) : undefined;
}

/**
 * 解析上游 /v1/models 单个条目的上下文/最大输出/输入模态。
 * 兼容 OpenRouter 风格（context_length / top_provider / architecture）与 Anthropic（max_input_tokens / capabilities）。
 * 读不到就返回 null，绝不按模型名猜测。
 */
export function parseModelMetadata(item: unknown): ProviderModelMetadata | null {
  const obj = asRecord(item);
  if (!obj) return null;
  const topProvider = asRecord(obj.top_provider);
  const architecture = asRecord(obj.architecture);
  const capabilities = asRecord(obj.capabilities);

  const contextWindow =
    positiveInt(obj.context_length) ??
    positiveInt(obj.context_window) ??
    positiveInt(obj.max_input_tokens) ??
    positiveInt(topProvider?.context_length);
  const maxOutputTokens =
    positiveInt(obj.max_completion_tokens) ??
    positiveInt(obj.max_output_tokens) ??
    positiveInt(obj.max_tokens) ??
    positiveInt(topProvider?.max_completion_tokens);

  let inputModalities =
    stringList(architecture?.input_modalities) ??
    stringList(obj.input_modalities);
  if (!inputModalities) {
    const imageInput = asRecord(capabilities?.image_input);
    if (imageInput?.supported === true) inputModalities = ['text', 'image'];
  }
  const supportedParameters = stringList(obj.supported_parameters);

  if (
    contextWindow === undefined &&
    maxOutputTokens === undefined &&
    inputModalities === undefined &&
    supportedParameters === undefined
  ) {
    return null;
  }
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(supportedParameters ? { supportedParameters } : {}),
    metadataSource: 'upstream',
  };
}

function collectMetadata(
  list: unknown[]
): Record<string, ProviderModelMetadata> {
  const metadata: Record<string, ProviderModelMetadata> = {};
  for (const item of list) {
    const obj = asRecord(item);
    if (!obj) continue;
    const id = acceptModelId(String(obj.id ?? ''));
    if (!id || metadata[id]) continue;
    const parsed = parseModelMetadata(obj);
    if (parsed) metadata[id] = parsed;
  }
  return metadata;
}

/** 从 OpenAI 兼容或 Anthropic 的一页 JSON 里抽出模型 id 与可用元数据 */
export function parseModelCatalogPage(payload: unknown): ModelCatalogPage {
  if (Array.isArray(payload)) {
    return {
      ids: collectIds(payload),
      metadata: collectMetadata(payload),
      hasMore: false,
    };
  }
  if (!payload || typeof payload !== 'object') {
    return { ids: [], metadata: {}, hasMore: false };
  }
  const obj = payload as Record<string, unknown>;
  const rawList = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const lastId =
    typeof obj.last_id === 'string' && obj.last_id.trim()
      ? obj.last_id.trim()
      : undefined;
  return {
    ids: collectIds(rawList),
    metadata: collectMetadata(rawList),
    hasMore: obj.has_more === true && Boolean(lastId),
    lastId,
  };
}

function scrubSecret(text: string, apiKey: string): string {
  let out = text;
  if (apiKey) {
    out = out.split(apiKey).join('[REDACTED]');
  }
  return redactSensitiveText(out).slice(0, 300);
}

function assertFetchableBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Invalid provider baseUrl',
      userMessage: '请输入合法的 HTTP/HTTPS 接口地址',
    });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: `Unsupported protocol ${url.protocol}`,
      userMessage: '接口地址必须以 http:// 或 https:// 开头',
    });
  }
  if (url.username || url.password) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'baseUrl must not embed credentials',
      userMessage: '接口地址里不要带账号密码，密钥请填在 API Key',
    });
  }
  if (!url.hostname) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'baseUrl missing hostname',
      userMessage: '请输入合法的 HTTP/HTTPS 接口地址',
    });
  }
}

function catalogHeaders(
  kind: ProviderKind,
  apiKey: string
): Record<string, string> {
  if (kind === 'anthropic_compat') {
    return {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      accept: 'application/json',
    };
  }
  return {
    Authorization: `Bearer ${apiKey}`,
    accept: 'application/json',
  };
}

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('BODY_TOO_LARGE');
  }
  if (!res.body) {
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new Error('BODY_TOO_LARGE');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error('BODY_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 流已结束时取消会失败，忽略即可
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

function userMessageForStatus(status: number): string {
  if (status === 401 || status === 403) {
    return '密钥无效或没有列出模型的权限，请检查 API Key';
  }
  if (status === 404) {
    return '这个地址上没有模型列表。请确认接口类似 https://主机/v1，并且协议类型选对';
  }
  if (status === 429) {
    return '上游限流了，请稍后再获取模型列表';
  }
  return '获取模型列表失败，请检查接口地址、密钥和协议类型';
}

function errorChainText(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      current = current.cause;
      continue;
    }
    parts.push(String(current));
    break;
  }
  return parts.join(' ');
}

function mapTransportError(err: unknown, apiKey: string): AppError {
  if (err instanceof AppError) return err;
  const name = err instanceof Error ? err.name : '';
  const raw = errorChainText(err);
  const safe = scrubSecret(raw, apiKey);
  if (raw.includes('BODY_TOO_LARGE')) {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: 'Upstream model list exceeded size limit',
      userMessage: '上游返回的内容过大，已中止获取',
    });
  }
  if (name === 'TimeoutError' || /timeout|timed out/i.test(raw)) {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: `Discover models timed out: ${safe}`,
      userMessage: '获取模型列表超时。请确认 NBot 服务器能访问这个接口地址',
    });
  }
  if (/redirect/i.test(raw)) {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: `Discover models blocked redirect: ${safe}`,
      userMessage:
        '该地址发生了跳转，已停止请求，避免密钥被带到其他网站。请填写跳转后的最终地址',
    });
  }
  return new AppError({
    statusCode: 503,
    code: ErrorCode.LLM_UNAVAILABLE,
    message: `Discover models failed: ${safe}`,
    userMessage:
      '连不上该接口地址。请确认 NBot 服务器能访问它（浏览器能打开不等于服务器能访问）',
  });
}

/**
 * 向上游拉取模型 id。调用方负责提供明文密钥；本函数只返回名称列表。
 */
export async function discoverUpstreamModels(
  options: DiscoverUpstreamOptions
): Promise<DiscoverModelsResult> {
  const {
    kind,
    baseUrl,
    apiKey,
    fetchImpl = globalThis.fetch,
    maxModels = DEFAULT_MAX_MODELS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;

  assertFetchableBaseUrl(baseUrl);
  if (!apiKey.trim()) {
    throw new AppError({
      statusCode: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Missing api key for model discovery',
      userMessage: '请先填写 API Key，或编辑已保存的服务商后再获取',
    });
  }

  const headers = catalogHeaders(kind, apiKey);
  const seen = new Set<string>();
  const models: string[] = [];
  const metadata: Record<string, ProviderModelMetadata> = {};
  let truncated = false;
  let afterId: string | undefined;

  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const pageLimit = kind === 'anthropic_compat' ? 100 : undefined;
      const url = buildModelsListUrl(baseUrl, {
        afterId,
        limit: pageLimit,
      });
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (
        res.type === 'opaqueredirect' ||
        res.status === 0 ||
        (res.status >= 300 && res.status < 400)
      ) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: `Discover models blocked redirect status ${res.status}`,
          userMessage:
            '该地址发生了跳转，已停止请求，避免密钥被带到其他网站。请填写跳转后的最终地址',
        });
      }

      const rawText = await readLimitedText(res, MAX_BODY_BYTES);
      if (!res.ok) {
        const snippet = scrubSecret(rawText.slice(0, 180), apiKey);
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: `Upstream models HTTP ${res.status}: ${snippet}`,
          userMessage: userMessageForStatus(res.status),
        });
      }

      const trimmed = rawText.trim();
      if (!trimmed || trimmed.startsWith('<')) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: 'Upstream model list was not JSON',
          userMessage:
            '接口返回的不是模型列表。请确认地址一般以 /v1 结尾，并且协议类型选对',
        });
      }

      let payload: unknown;
      try {
        payload = JSON.parse(trimmed) as unknown;
      } catch {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: 'Upstream model list was not JSON',
          userMessage:
            '接口返回的不是模型列表。请确认地址一般以 /v1 结尾，并且协议类型选对',
        });
      }

      const parsed = parseModelCatalogPage(payload);
      for (const id of parsed.ids) {
        if (seen.has(id)) continue;
        if (models.length >= maxModels) {
          truncated = true;
          break;
        }
        seen.add(id);
        models.push(id);
        const meta = parsed.metadata[id];
        if (meta) metadata[id] = meta;
      }

      if (truncated) break;
      if (!parsed.hasMore || !parsed.lastId || parsed.lastId === afterId) {
        break;
      }
      afterId = parsed.lastId;
    }
  } catch (err) {
    throw mapTransportError(err, apiKey);
  }

  if (models.length === 0) {
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: 'Upstream model list was empty',
      userMessage: '接口连通了，但没有返回任何模型名称',
    });
  }

  return { models, truncated, metadata };
}
