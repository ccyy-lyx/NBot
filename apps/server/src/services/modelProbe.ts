/**
 * 模型识图探测与 GPT Image 生图（apps/server）
 * 职责：点模型名时用一张小图问上游能不能看图；名称里带 gpt-image 的模型走生图接口，不拿去识图。
 * 密钥只放在请求头里，错误文案里会抹掉。
 */
import { ErrorCode, redactSensitiveText, type ProviderKind } from '@nbot/shared';
import { AppError } from '../lib/errors.js';

/** 1x1 红色 PNG，用来探测上游是否接受图片输入 */
const PROBE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PROBE_TIMEOUT_MS = 20_000;
const IMAGE_TIMEOUT_MS = 60_000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export type VisionVerdict = 'yes' | 'no';

export interface VisionProbeOutcome {
  vision: VisionVerdict;
  note: string;
}

function joinApiPath(baseUrl: string, suffix: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/v1') && suffix.startsWith('/v1/')) {
    return `${clean}${suffix.slice(3)}`;
  }
  return `${clean}${suffix}`;
}

function scrubSecret(text: string, apiKey: string): string {
  const stripped = apiKey ? text.split(apiKey).join('[REDACTED]') : text;
  return redactSensitiveText(stripped).slice(0, 300);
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

function mapTransportError(err: unknown, apiKey: string, timeoutMs: number): AppError {
  if (err instanceof AppError) return err;
  const raw = errorChainText(err);
  const safe = scrubSecret(raw, apiKey);
  if (/timeout|timed out/i.test(raw)) {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: `Model probe timed out after ${timeoutMs}ms: ${safe}`,
      userMessage: '测试超时。请确认 NBot 服务器能访问这个接口地址',
    });
  }
  if (/redirect/i.test(raw)) {
    return new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: `Model probe blocked redirect: ${safe}`,
      userMessage: '该地址发生了跳转，已停止请求，避免密钥被带到其他网站',
    });
  }
  return new AppError({
    statusCode: 503,
    code: ErrorCode.LLM_UNAVAILABLE,
    message: `Model probe failed: ${safe}`,
    userMessage: '连不上该接口地址。请确认 NBot 服务器能访问它',
  });
}

/** 根据状态码和正文判断上游是收下了图片，还是明确拒绝识图 */
export function classifyVisionHttp(status: number, bodyText: string): VisionVerdict | 'error' {
  if (status >= 200 && status < 300) return 'yes';
  if (
    /image_url|image input|input image|vision|multimodal|does not support image|do not support image|not support image|unsupported image|cannot process image|can't process image|invalid content type|不支持图片|不支持图像|无法识别图片|不能看图|不能识别图/i.test(
      bodyText
    )
  ) {
    return 'no';
  }
  return 'error';
}

/** 模型嘴上说自己没看到图时，不能算作能识图 */
export function replyDeniesVision(reply: string): boolean {
  return /看不到图|看不见图|无法看到|不能识别图|没有收到图|未收到图|no image|cannot see the image|can't see the image|unable to view|don't see an image|do not see an image/i.test(
    reply
  );
}

function extractReplyText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const obj = payload as Record<string, unknown>;
  const choices = obj.choices;
  if (Array.isArray(choices) && choices[0] && typeof choices[0] === 'object') {
    const message = (choices[0] as { message?: { content?: unknown } }).message;
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : ''
        )
        .join('');
    }
  }
  const content = obj.content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('');
  }
  return '';
}

async function readText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: 'Upstream body too large',
      userMessage: '上游返回的内容过大，已中止',
    });
  }
  const text = await res.text();
  if (text.length > maxBytes) {
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: 'Upstream body too large',
      userMessage: '上游返回的内容过大，已中止',
    });
  }
  return text;
}

/**
 * 向对话接口发一张小图。上游接受并给出文字，记为能看图；明确拒绝图片，记为不能看图。
 */
export async function probeVision(options: {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): Promise<VisionProbeOutcome> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const isAnthropic = options.kind === 'anthropic_compat';
  const endpoint = isAnthropic
    ? joinApiPath(options.baseUrl, '/v1/messages')
    : joinApiPath(options.baseUrl, '/v1/chat/completions');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;
  if (isAnthropic) {
    headers['x-api-key'] = options.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: options.model,
      max_tokens: 32,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: PROBE_PNG_BASE64,
              },
            },
            { type: 'text', text: '图里主色是什么？只回答一个颜色词。' },
          ],
        },
      ],
    };
  } else {
    headers.Authorization = `Bearer ${options.apiKey}`;
    body = {
      model: options.model,
      max_tokens: 32,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '图里主色是什么？只回答一个颜色词。' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${PROBE_PNG_BASE64}` },
            },
          ],
        },
      ],
    };
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status === 0 || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Vision probe blocked redirect status ${res.status}`,
        userMessage: '该地址发生了跳转，已停止请求，避免密钥被带到其他网站',
      });
    }
    const rawText = await readText(res, 200_000);
    const verdict = classifyVisionHttp(res.status, rawText);
    if (verdict === 'error') {
      if (res.status === 401 || res.status === 403) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: `Vision probe HTTP ${res.status}`,
          userMessage: '密钥无效或没有调用这个模型的权限',
        });
      }
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Vision probe HTTP ${res.status}: ${scrubSecret(rawText.slice(0, 180), options.apiKey)}`,
        userMessage: '识图测试没有完成。请检查模型名、协议类型和接口是否可从服务器访问',
      });
    }
    if (verdict === 'no') {
      return { vision: 'no', note: '上游拒绝了图片输入' };
    }
    let reply = '';
    try {
      reply = extractReplyText(JSON.parse(rawText) as unknown);
    } catch {
      reply = '';
    }
    if (!reply.trim() || replyDeniesVision(reply)) {
      return { vision: 'no', note: '上游没有确认看到图片，先按不能识图处理' };
    }
    return { vision: 'yes', note: '上游接受了图片并给出了回复' };
  } catch (err) {
    throw mapTransportError(err, options.apiKey, PROBE_TIMEOUT_MS);
  }
}

export type ToolProbeVerdict = 'yes' | 'no';

export interface ToolProbeOutcome {
  toolCall: ToolProbeVerdict;
  note: string;
}

/**
 * 工具调用探测（M1 B3）：提供一个无副作用的 get_test_color，要求模型必须调用。
 * OpenAI 兼容走 tools + tool_choice，Anthropic 兼容走 tools + tool_choice: any。
 */
export async function probeToolCall(options: {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}): Promise<ToolProbeOutcome> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const isAnthropic = options.kind === 'anthropic_compat';
  const endpoint = isAnthropic
    ? joinApiPath(options.baseUrl, '/v1/messages')
    : joinApiPath(options.baseUrl, '/v1/chat/completions');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let body: Record<string, unknown>;
  const tool = {
    name: 'get_test_color',
    description: '返回本次测试使用的颜色，无副作用；调用时必须传空对象参数。',
    input_schema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  };
  if (isAnthropic) {
    headers['x-api-key'] = options.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: options.model,
      max_tokens: 128,
      messages: [
        {
          role: 'user',
          content:
            '请调用 get_test_color 工具，参数传空对象 {}；不要直接用文字回答。',
        },
      ],
      tools: [tool],
      tool_choice: { type: 'any' },
    };
  } else {
    headers.Authorization = `Bearer ${options.apiKey}`;
    body = {
      model: options.model,
      max_tokens: 128,
      stream: false,
      messages: [
        {
          role: 'user',
          content:
            '请调用 get_test_color 工具，参数传空对象 {}；不要直接用文字回答。',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.input_schema,
          },
        },
      ],
      tool_choice: 'required',
    };
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (
      res.status === 0 ||
      res.type === 'opaqueredirect' ||
      (res.status >= 300 && res.status < 400)
    ) {
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Tool probe blocked redirect status ${res.status}`,
        userMessage: '该地址发生了跳转，已停止请求，避免密钥被带到其他网站',
      });
    }
    const rawText = await readText(res, 200_000);
    if (!res.ok) {
      const lower = rawText.toLowerCase();
      if (
        res.status === 400 &&
        (lower.includes('tool') ||
          lower.includes('function') ||
          lower.includes('not support'))
      ) {
        return {
          toolCall: 'no',
          note: `上游不支持工具调用（HTTP ${res.status}）`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: `Tool probe HTTP ${res.status}`,
          userMessage: '密钥无效或没有调用这个模型的权限',
        });
      }
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Tool probe HTTP ${res.status}: ${scrubSecret(rawText.slice(0, 180), options.apiKey)}`,
        userMessage: '工具调用测试没有完成。请检查模型名、协议类型和接口是否可从服务器访问',
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      return { toolCall: 'no', note: '上游返回的不是 JSON，无法确认工具调用' };
    }
    const called = isAnthropic
      ? hasAnthropicToolUse(parsed)
      : hasOpenAiToolCall(parsed);
    return called
      ? { toolCall: 'yes', note: '上游返回了 get_test_color 工具调用' }
      : { toolCall: 'no', note: '上游没有返回合法的 get_test_color 工具调用' };
  } catch (err) {
    throw mapTransportError(err, options.apiKey, PROBE_TIMEOUT_MS);
  }
}

function hasOpenAiToolCall(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const message =
    choices[0] && typeof choices[0] === 'object'
      ? (choices[0] as { message?: Record<string, unknown> }).message
      : null;
  const toolCalls = message?.tool_calls;
  if (Array.isArray(toolCalls)) {
    return toolCalls.some(
      (call) =>
        call &&
        typeof call === 'object' &&
        (call as { function?: { name?: string } }).function?.name ===
          'get_test_color'
    );
  }
  const fn = message?.function_call as { name?: string } | undefined;
  return fn?.name === 'get_test_color';
}

function hasAnthropicToolUse(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const content = (payload as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      (block as { type?: string }).type === 'tool_use' &&
      (block as { name?: string }).name === 'get_test_color'
  );
}

function mimeFromBase64(dataBase64: string): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  if (dataBase64.startsWith('iVBORw0')) return 'image/png';
  if (dataBase64.startsWith('/9j/')) return 'image/jpeg';
  if (dataBase64.startsWith('R0lGOD')) return 'image/gif';
  if (dataBase64.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

/**
 * 调用 OpenAI GPT Image 的 /v1/images/generations。
 * 只用于模型名里带 gpt-image 的模型。
 */
export async function generateGptImage(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<{ mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; dataBase64: string }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = joinApiPath(options.baseUrl, '/v1/images/generations');
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, IMAGE_TIMEOUT_MS);

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify({
        model: options.model,
        prompt: options.prompt.slice(0, 4000),
        size: '1024x1024',
        n: 1,
      }),
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 0 || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Image generation blocked redirect status ${res.status}`,
        userMessage: '生图地址发生了跳转，已停止请求',
      });
    }
    const rawText = await readText(res, MAX_IMAGE_BYTES);
    if (!res.ok) {
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: `Image generation HTTP ${res.status}: ${scrubSecret(rawText.slice(0, 180), options.apiKey)}`,
        userMessage:
          res.status === 401 || res.status === 403
            ? '密钥无效或没有调用这个生图模型的权限'
            : '生图失败。请确认这个 gpt-image 模型名和接口地址是对的',
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawText) as unknown;
    } catch {
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: 'Image generation returned non-JSON',
        userMessage: '生图接口没有返回图片',
      });
    }
    const data =
      payload && typeof payload === 'object'
        ? (payload as { data?: unknown }).data
        : undefined;
    const first = Array.isArray(data) ? data[0] : undefined;
    const b64 =
      first && typeof first === 'object'
        ? (first as { b64_json?: unknown }).b64_json
        : undefined;
    if (typeof b64 === 'string' && b64.trim()) {
      const dataBase64 = b64.replace(/\s+/g, '');
      if (dataBase64.length > MAX_IMAGE_BYTES) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: 'Generated image too large',
          userMessage: '生成的图片太大，没有保存',
        });
      }
      return { mime: mimeFromBase64(dataBase64), dataBase64 };
    }
    const url =
      first && typeof first === 'object' ? (first as { url?: unknown }).url : undefined;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      const imgRes = await fetchImpl(url, {
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!imgRes.ok) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: `Generated image URL HTTP ${imgRes.status}`,
          userMessage: '生图结果下载失败',
        });
      }
      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.byteLength > MAX_IMAGE_BYTES) {
        throw new AppError({
          statusCode: 503,
          code: ErrorCode.LLM_UNAVAILABLE,
          message: 'Generated image too large',
          userMessage: '生成的图片太大，没有保存',
        });
      }
      const dataBase64 = buf.toString('base64');
      return { mime: mimeFromBase64(dataBase64), dataBase64 };
    }
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: 'Image generation JSON had no image',
      userMessage: '生图接口没有返回图片',
    });
  } catch (err) {
    if (options.signal?.aborted) {
      throw err;
    }
    if (timedOut) {
      throw mapTransportError(
        new Error(`timed out after ${IMAGE_TIMEOUT_MS}ms`),
        options.apiKey,
        IMAGE_TIMEOUT_MS
      );
    }
    throw mapTransportError(err, options.apiKey, IMAGE_TIMEOUT_MS);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
