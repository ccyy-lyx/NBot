/**
 * Chat Token 用量账本（M1 S18）。
 * 职责：从 OpenAI / Anthropic 兼容响应中提取 usage，并按一次上游调用写一条账本。
 * 约束：上游未返回 usage 时 usageKnown=false，不补 0、不做费用估算；写入失败不阻塞聊天。
 */
import type { DbContext } from '../db/index.js';
import type {
  ChatUsageDto,
  ChatUsagePurpose,
  ChatUsageSummaryDto,
  ChatUsageStatus,
} from '@nbot/shared';

export interface LlmUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface ChatUsageContext {
  requestId: string;
  providerId?: string | null;
  model: string;
  userId?: string | null;
  conversationId?: string | null;
  botId?: string | null;
  purpose: ChatUsagePurpose;
  retryOf?: string | null;
}

export interface RecordChatUsageParams extends ChatUsageContext {
  usage: LlmUsage | null;
  status: ChatUsageStatus;
  startedAt: Date;
  finishedAt: Date;
  errorCode?: string | null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function readUsageObject(raw: unknown): LlmUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  const inputTokens = asNumber(usage.input_tokens ?? usage.prompt_tokens);
  const outputTokens = asNumber(
    usage.output_tokens ?? usage.completion_tokens
  );
  const cachedDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const cachedInputTokens =
    asNumber(usage.cache_read_input_tokens) ??
    asNumber(cachedDetails?.cached_tokens);
  const cacheWriteTokens = asNumber(usage.cache_creation_input_tokens);
  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedInputTokens === null &&
    cacheWriteTokens === null
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
  };
}

/** 非流式 JSON 响应的 usage */
export function extractUsageFromPayload(
  data: Record<string, unknown>,
  _isAnthropic: boolean
): LlmUsage | null {
  return readUsageObject(data.usage);
}

/** 流式 SSE 数据块的 usage；OpenAI 在末块，Anthropic 在 message_start/message_delta */
export function extractUsageFromSsePayload(
  parsed: Record<string, unknown>,
  isAnthropic: boolean
): LlmUsage | null {
  if (isAnthropic) {
    const message =
      parsed.message && typeof parsed.message === 'object'
        ? (parsed.message as Record<string, unknown>)
        : null;
    return readUsageObject(message?.usage ?? parsed.usage);
  }
  return readUsageObject(parsed.usage);
}

export function mergeUsage(
  current: LlmUsage | null,
  next: LlmUsage | null
): LlmUsage | null {
  if (!next) return current;
  if (!current) return next;
  return {
    inputTokens: next.inputTokens ?? current.inputTokens,
    outputTokens: next.outputTokens ?? current.outputTokens,
    cachedInputTokens: next.cachedInputTokens ?? current.cachedInputTokens,
    cacheWriteTokens: next.cacheWriteTokens ?? current.cacheWriteTokens,
  };
}

export function hasUsage(usage: LlmUsage | null): usage is LlmUsage {
  return Boolean(usage);
}

export async function recordChatUsage(
  dbContext: DbContext,
  params: RecordChatUsageParams
): Promise<void> {
  const usage = params.usage;
  const known = usage !== null;
  await dbContext
    .query(
      `INSERT INTO chat_usage_ledger
         (request_id, retry_of, provider_id, model, user_id, conversation_id, bot_id,
          purpose, input_tokens, output_tokens, cached_input_tokens, cache_write_tokens,
          usage_known, status, error_code, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        params.requestId,
        params.retryOf ?? null,
        params.providerId ?? null,
        params.model.slice(0, 128),
        params.userId ?? null,
        params.conversationId ?? null,
        params.botId ?? null,
        params.purpose,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.cachedInputTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        known,
        params.status,
        params.errorCode ?? null,
        params.startedAt.toISOString(),
        params.finishedAt.toISOString(),
      ]
    )
    .catch(() => undefined);
}

export function emptyUsageSummary(): ChatUsageSummaryDto {
  return {
    totalCalls: 0,
    successCalls: 0,
    errorCalls: 0,
    abortedCalls: 0,
    unknownCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
  };
}

export function toChatUsageDto(row: {
  id: string;
  request_id: string;
  model: string;
  user_id: string | null;
  conversation_id: string | null;
  bot_id: string | null;
  purpose: string;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  cached_input_tokens: number | string | null;
  cache_write_tokens: number | string | null;
  usage_known: boolean;
  status: string;
  error_code: string | null;
  retry_of: string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
  created_at: Date | string;
}): ChatUsageDto {
  const num = (v: number | string | null) =>
    v === null || v === undefined ? null : Number(v);
  return {
    id: row.id,
    requestId: row.request_id,
    model: row.model,
    userId: row.user_id,
    conversationId: row.conversation_id,
    botId: row.bot_id,
    purpose: row.purpose as ChatUsageDto['purpose'],
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    cachedInputTokens: num(row.cached_input_tokens),
    cacheWriteTokens: num(row.cache_write_tokens),
    usageKnown: Boolean(row.usage_known),
    status: row.status as ChatUsageStatus,
    errorCode: row.error_code,
    retryOf: row.retry_of,
    startedAt:
      row.started_at instanceof Date
        ? row.started_at.toISOString()
        : String(row.started_at),
    finishedAt: row.finished_at
      ? row.finished_at instanceof Date
        ? row.finished_at.toISOString()
        : String(row.finished_at)
      : null,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}
