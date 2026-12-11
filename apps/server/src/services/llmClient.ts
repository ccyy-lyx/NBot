/**
 * 多模型服务商统一调用适配器（apps/server）
 * 职责：解密数据库中的服务商 API Key，支持 OpenAI 兼容与 Anthropic 兼容协议的流式与非流式推理，
 * 内置 30 秒真实首包数据超时、流 Reader 安全释放、EOF 尾行刷新与 AbortSignal 中断，所有上游异常均脱敏并附带家人端中文兜底。
 */
import crypto from 'node:crypto';
import {
  ErrorCode,
  redactSensitiveText,
  type ChatImageAttachment,
  type ChatUsagePurpose,
  type ChatUsageStatus,
  type ProviderKind,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { decryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import {
  extractUsageFromPayload,
  extractUsageFromSsePayload,
  mergeUsage,
  recordChatUsage,
  type LlmUsage,
} from './chatUsage.js';

/** 外部大模型首包数据超时时间（30 秒，对齐 02 §7） */
const FIRST_BYTE_TIMEOUT_MS = 30000;

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  /** 仅用户消息携带。没有图片时仍按纯文本发送，保持原有对话协议不变 */
  images?: ChatImageAttachment[];
}

function toWireMessage(
  message: LlmMessage,
  anthropic: boolean
): { role: string; content: unknown } {
  if (!message.images?.length || message.role !== 'user') {
    return { role: message.role, content: message.content };
  }
  const text = message.content.trim() || '请看这张图片';
  if (anthropic) {
    return {
      role: message.role,
      content: [
        ...message.images.map((img) => ({
          type: 'image',
          source: {
            type: 'base64',
            media_type: img.mime,
            data: img.dataBase64,
          },
        })),
        { type: 'text', text },
      ],
    };
  }
  return {
    role: message.role,
    content: [
      { type: 'text', text },
      ...message.images.map((img) => ({
        type: 'image_url',
        image_url: { url: `data:${img.mime};base64,${img.dataBase64}` },
      })),
    ],
  };
}

export interface ResolvedModelTarget {
  providerId: string;
  providerName: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  modelName: string;
}

export interface StreamTurnOptions {
  target: ResolvedModelTarget;
  messages: LlmMessage[];
  signal?: AbortSignal;
  onDelta?: (chunk: string) => void;
  firstByteTimeoutMs?: number;
  /** M1 S18：可选用量账本上下文；缺省不记账 */
  dbContext?: DbContext;
  usageContext?: {
    requestId?: string;
    userId?: string | null;
    conversationId?: string | null;
    botId?: string | null;
    purpose: ChatUsagePurpose;
    retryOf?: string | null;
  };
}

interface ProviderWithRouteRow {
  provider_id: string;
  provider_name: string;
  kind: ProviderKind;
  base_url: string;
  api_key_enc: string;
  model_name: string;
}

/** 拼接接口 URL（兼容 baseUrl 是否已带 /v1） */
function joinApiPath(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1') && suffix.startsWith('/v1/')) {
    return `${clean}${suffix.slice(3)}`;
  }
  return `${clean}${suffix}`;
}

/**
 * 解析指定用途或指定助手绑定的模型服务商与解密后的调用密钥。
 */
export async function resolveModelTarget(
  dbContext: DbContext,
  options: {
    purpose: 'chat_default' | 'memory_extract' | 'asr_voice';
    overrideProviderId?: string | null;
    overrideModelName?: string | null;
    masterKey?: string;
  }
): Promise<ResolvedModelTarget> {
  if (options.overrideProviderId && options.overrideModelName) {
    const rows = await dbContext.query<
      Omit<ProviderWithRouteRow, 'model_name'> & Record<string, unknown>
    >(
      `SELECT id AS provider_id, name AS provider_name, kind, base_url, api_key_enc
       FROM provider_configs
       WHERE id = $1 AND enabled = TRUE`,
      [options.overrideProviderId]
    );
    const row = rows[0];
    if (row) {
      return {
        providerId: row.provider_id,
        providerName: row.provider_name,
        kind: row.kind,
        baseUrl: row.base_url,
        apiKey: decryptSecret(row.api_key_enc, options.masterKey),
        modelName: options.overrideModelName,
      };
    }
  }

  const routeRows = await dbContext.query<
    ProviderWithRouteRow & Record<string, unknown>
  >(
    `SELECT r.provider_id, p.name AS provider_name, p.kind, p.base_url, p.api_key_enc, r.model_name
     FROM model_routes r
     JOIN provider_configs p ON p.id = r.provider_id
     WHERE r.purpose = $1 AND p.enabled = TRUE`,
    [options.purpose]
  );
  const route = routeRows[0];
  if (!route) {
    throw new AppError({
      statusCode: 503,
      code:
        options.purpose === 'asr_voice'
          ? ErrorCode.ASR_UNAVAILABLE
          : ErrorCode.LLM_UNAVAILABLE,
      message: `Model route ${options.purpose} is not configured or provider disabled`,
      userMessage:
        options.purpose === 'asr_voice'
          ? '语音识别还没配置好，请到「设置 → 模型服务商」检查语音路由和密钥'
          : '助手暂时开小差了，请稍后再试',
    });
  }

  return {
    providerId: route.provider_id,
    providerName: route.provider_name,
    kind: route.kind,
    baseUrl: route.base_url,
    apiKey: decryptSecret(route.api_key_enc, options.masterKey),
    modelName: options.overrideModelName || route.model_name,
  };
}

/**
 * 调用大模型并流式吐出文本增量（支持 OpenAI 兼容 SSE、Anthropic 兼容 SSE 及普通 JSON 回退）。
 */
export async function streamLlmReply(
  options: StreamTurnOptions
): Promise<{ text: string; aborted: boolean; usage: LlmUsage | null }> {
  const {
    target,
    messages,
    signal,
    onDelta,
    firstByteTimeoutMs = FIRST_BYTE_TIMEOUT_MS,
  } = options;

  const startedAt = new Date();
  const requestId = options.usageContext?.requestId ?? crypto.randomUUID();
  let usageAccum: LlmUsage | null = null;
  let usageRecorded = false;

  const recordUsage = (status: ChatUsageStatus, errorCode?: string | null) => {
    if (usageRecorded || !options.dbContext || !options.usageContext) return;
    usageRecorded = true;
    void recordChatUsage(options.dbContext, {
      requestId,
      providerId: target.providerId,
      model: target.modelName,
      ...options.usageContext,
      usage: usageAccum,
      status,
      startedAt,
      finishedAt: new Date(),
      errorCode: errorCode ?? null,
    });
  };

  const controller = new AbortController();
  let timedOut = false;
  let accumulated = '';
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      recordUsage('aborted');
      return { text: '', aborted: true, usage: usageAccum };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // 直到收到首个有效正文数据块才清除首包超时定时器，防止上游只回响应头后卡死连接
  let firstByteCleared = false;
  const clearFirstByteTimer = () => {
    if (!firstByteCleared) {
      firstByteCleared = true;
      clearTimeout(firstByteTimer);
    }
  };

  const firstByteTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, firstByteTimeoutMs);

  try {
    const isAnthropic = target.kind === 'anthropic_compat';
    const endpoint = isAnthropic
      ? joinApiPath(target.baseUrl, '/v1/messages')
      : joinApiPath(target.baseUrl, '/v1/chat/completions');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let reqBody: Record<string, unknown>;

    if (isAnthropic) {
      headers['x-api-key'] = target.apiKey;
      headers['anthropic-version'] = '2023-06-01';
      const systemParts = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');
      const dialog = messages
        .filter((m) => m.role !== 'system')
        .map((m) => toWireMessage(m, true));
      reqBody = {
        model: target.modelName,
        max_tokens: 2048,
        system: systemParts || undefined,
        messages: dialog,
        stream: true,
      };
    } else {
      headers.Authorization = `Bearer ${target.apiKey}`;
      reqBody = {
        model: target.modelName,
        messages: messages.map((m) => toWireMessage(m, false)),
        stream: true,
        stream_options: { include_usage: true },
      };
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
      signal: controller.signal,
    });

    if (!res.ok) {
      clearFirstByteTimer();
      const errText = await res.text().catch(() => '');
      throw new AppError({
        statusCode: 503,
        code: ErrorCode.LLM_UNAVAILABLE,
        message: redactSensitiveText(
          `LLM upstream HTTP ${res.status} (${target.providerName}): ${errText.slice(0, 240)}`
        ),
        userMessage: '助手暂时开小差了，请稍后再试',
      });
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();

    // 兼容非流式 JSON 响应
    if (contentType.includes('application/json') || !res.body) {
      const data = (await res.json()) as Record<string, unknown>;
      clearFirstByteTimer();
      usageAccum = mergeUsage(
        usageAccum,
        extractUsageFromPayload(data, isAnthropic)
      );
      const text = extractNonStreamText(data, isAnthropic);
      if (text) {
        accumulated = text;
        onDelta?.(text);
      }
      recordUsage('success');
      return { text: accumulated, aborted: false, usage: usageAccum };
    }

    // 逐行解析 SSE 流式数据块，并保证 EOF 残余尾行不丢字
    reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        usageAccum = mergeUsage(
          usageAccum,
          extractUsageFromSsePayload(parsed, isAnthropic)
        );
      } catch {
        // 非 JSON data 行忽略；正文解析仍走下方 extractSseDelta
      }
      const delta = extractSseDelta(payload, isAnthropic);
      if (delta) {
        accumulated += delta;
        onDelta?.(delta);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value && value.byteLength > 0) {
        clearFirstByteTimer();
      }
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const tailLine of buffer.split(/\r?\n/)) {
            processLine(tailLine);
          }
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        processLine(rawLine);
      }
    }

    clearFirstByteTimer();
    recordUsage('success');
    return { text: accumulated, aborted: false, usage: usageAccum };
  } catch (err) {
    if (err instanceof AppError) {
      recordUsage('error', err.code);
      throw err;
    }
    if (signal?.aborted && !timedOut) {
      recordUsage('aborted');
      return { text: accumulated, aborted: true, usage: usageAccum };
    }
    recordUsage('error', ErrorCode.LLM_UNAVAILABLE);
    throw new AppError({
      statusCode: 503,
      code: ErrorCode.LLM_UNAVAILABLE,
      message: redactSensitiveText(
        timedOut
          ? `LLM upstream timed out after ${firstByteTimeoutMs}ms (${target.providerName})`
          : `LLM request failed (${target.providerName}): ${err instanceof Error ? err.message : String(err)}`
      ),
      userMessage: '助手暂时开小差了，请稍后再试',
    });
  } finally {
    clearFirstByteTimer();
    signal?.removeEventListener('abort', onExternalAbort);
    if (reader) {
      // 触发异步流取消不阻塞退出，避免对端卡死 socket 时 finally 永久悬挂
      void reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // 忽略已释放锁
      }
    }
  }
}

function extractNonStreamText(
  data: Record<string, unknown>,
  isAnthropic: boolean
): string {
  if (isAnthropic) {
    const content = data.content as Array<{ type?: string; text?: string }> | undefined;
    return (content ?? [])
      .filter((c) => c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
  }
  const choices = data.choices as
    | Array<{ message?: { content?: string } }>
    | undefined;
  return choices?.[0]?.message?.content ?? '';
}

function extractSseDelta(payload: string, isAnthropic: boolean): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (isAnthropic) {
      if (parsed.type === 'content_block_delta') {
        const delta = parsed.delta as { text?: string } | undefined;
        return typeof delta?.text === 'string' ? delta.text : '';
      }
      return '';
    }
    const choices = parsed.choices as
      | Array<{ delta?: { content?: string } }>
      | undefined;
    const text = choices?.[0]?.delta?.content;
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}
