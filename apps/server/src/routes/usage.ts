/**
 * Chat 用量查询路由（M1 S19 + B1-2 费用估算）。
 * 权限：主人可看全部；家人只看本人。费用字段与单价管理只对主人返回。
 * 只返回 Token / 费用统计，不返回消息内容与凭据。
 */
import type { FastifyInstance } from 'fastify';
import {
  ErrorCode,
  createSuccess,
  type ChatModelPriceDto,
  type ChatUsageDto,
  type ChatUsageListDto,
  type ChatUsageStatsDto,
  type ChatUsageSummaryDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import { AppError } from '../lib/errors.js';
import type { AuthGuards } from '../plugins/auth.js';
import { toChatUsageDto } from '../services/chatUsage.js';
import {
  aggregateCosts,
  pickEffectivePrice,
  type ChatPriceSnapshot,
  type PricedUsageRow,
} from '../services/chatPricing.js';

interface UsageRow {
  [key: string]: unknown;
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
}

interface AggregateRow {
  [key: string]: unknown;
  total_calls: string | number;
  success_calls: string | number;
  error_calls: string | number;
  aborted_calls: string | number;
  unknown_calls: string | number;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  cached_input_tokens: string | number | null;
  cache_write_tokens: string | number | null;
}

interface PriceRow {
  [key: string]: unknown;
  id: string;
  model: string;
  currency: string;
  input_per_million: number | string;
  output_per_million: number | string;
  cached_input_per_million: number | string | null;
  cache_write_per_million: number | string | null;
  effective_from: Date | string;
  created_at: Date | string;
}

interface CostUsageRow {
  [key: string]: unknown;
  model: string;
  started_at: Date | string;
  usage_known: boolean;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PRICE_COLUMNS = `id, model, currency, input_per_million, output_per_million,
  cached_input_per_million, cache_write_per_million, effective_from, created_at`;

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonNegativeNumber(value: unknown): number | null {
  const parsed = numberOrNull(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function toSummary(row: AggregateRow | undefined): ChatUsageSummaryDto {
  return {
    totalCalls: Number(row?.total_calls ?? 0),
    successCalls: Number(row?.success_calls ?? 0),
    errorCalls: Number(row?.error_calls ?? 0),
    abortedCalls: Number(row?.aborted_calls ?? 0),
    unknownCalls: Number(row?.unknown_calls ?? 0),
    inputTokens: Number(row?.input_tokens ?? 0),
    outputTokens: Number(row?.output_tokens ?? 0),
    cachedInputTokens: Number(row?.cached_input_tokens ?? 0),
    cacheWriteTokens: Number(row?.cache_write_tokens ?? 0),
  };
}

function toPriceDto(row: PriceRow): ChatModelPriceDto {
  return {
    id: row.id,
    model: row.model,
    currency: row.currency,
    inputPerMillion: Number(row.input_per_million),
    outputPerMillion: Number(row.output_per_million),
    cachedInputPerMillion: numberOrNull(row.cached_input_per_million),
    cacheWritePerMillion: numberOrNull(row.cache_write_per_million),
    effectiveFrom:
      row.effective_from instanceof Date
        ? row.effective_from.toISOString()
        : String(row.effective_from),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

function toPriceLike(row: PriceRow): ChatPriceSnapshot {
  return {
    currency: row.currency,
    inputPerMillion: Number(row.input_per_million),
    outputPerMillion: Number(row.output_per_million),
    effectiveFrom: row.effective_from,
  };
}

/** 取账本行 + 每条调用当时生效的单价；只在主入口调用 */
async function loadPricedRows(
  dbContext: DbContext,
  where: string,
  params: unknown[]
): Promise<PricedUsageRow[]> {
  const priceRows = await dbContext.query<PriceRow>(
    `SELECT ${PRICE_COLUMNS} FROM chat_model_prices
      ORDER BY model ASC, effective_from DESC`
  );
  const pricesByModel = new Map<string, ChatPriceSnapshot[]>();
  for (const row of priceRows) {
    const list = pricesByModel.get(row.model) ?? [];
    list.push(toPriceLike(row));
    pricesByModel.set(row.model, list);
  }

  const usageRows = await dbContext.query<CostUsageRow>(
    `SELECT model, started_at, usage_known, input_tokens, output_tokens
       FROM chat_usage_ledger ${where}`,
    params
  );
  return usageRows.map((row) => ({
    model: row.model,
    startedAt: row.started_at,
    usageKnown: Boolean(row.usage_known),
    inputTokens: numberOrNull(row.input_tokens),
    outputTokens: numberOrNull(row.output_tokens),
    price: pickEffectivePrice(
      pricesByModel.get(row.model) ?? [],
      row.started_at
    ),
  }));
}

function attachCosts<T extends ChatUsageSummaryDto>(
  summary: T,
  rows: PricedUsageRow[]
): T & { costs: ChatUsageSummaryDto['costs']; unpricedCalls: number } {
  const { costs, unpricedCalls } = aggregateCosts(rows);
  return { ...summary, costs, unpricedCalls };
}

function badRequest(message: string): AppError {
  return new AppError({
    statusCode: 400,
    code: ErrorCode.VALIDATION_ERROR,
    message,
    userMessage: message,
  });
}

const SUMMARY_COLUMNS = `
  COUNT(*) AS total_calls,
  COUNT(*) FILTER (WHERE status = 'success') AS success_calls,
  COUNT(*) FILTER (WHERE status = 'error') AS error_calls,
  COUNT(*) FILTER (WHERE status = 'aborted') AS aborted_calls,
  COUNT(*) FILTER (WHERE usage_known = FALSE) AS unknown_calls,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
`;

export function registerUsageRoutes(
  app: FastifyInstance,
  dbContext: DbContext,
  guards: AuthGuards
): void {
  // Chat 费用估算：价格列表（仅主人）
  app.get(
    '/api/v1/usage/chat/prices',
    { preHandler: [guards.requireOwner] },
    async () => {
      const rows = await dbContext.query<PriceRow>(
        `SELECT ${PRICE_COLUMNS} FROM chat_model_prices
          ORDER BY model ASC, effective_from DESC`
      );
      return createSuccess({ items: rows.map(toPriceDto) });
    }
  );

  // 新增一条价格；同一模型同一生效时间允许修正
  app.put(
    '/api/v1/usage/chat/prices',
    { preHandler: [guards.requireOwner] },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      if (!model || model.length > 128) {
        throw badRequest('请填写模型名（1–128 个字符）');
      }
      const currency = body.currency === 'USD' ? 'USD' : 'CNY';
      const inputPerMillion = nonNegativeNumber(body.inputPerMillion);
      const outputPerMillion = nonNegativeNumber(body.outputPerMillion);
      const cachedInputPerMillion =
        body.cachedInputPerMillion === undefined ||
        body.cachedInputPerMillion === null
          ? null
          : nonNegativeNumber(body.cachedInputPerMillion);
      const cacheWritePerMillion =
        body.cacheWritePerMillion === undefined ||
        body.cacheWritePerMillion === null
          ? null
          : nonNegativeNumber(body.cacheWritePerMillion);
      if (inputPerMillion === null || outputPerMillion === null) {
        throw badRequest('输入/输出单价必须是不小于 0 的数字');
      }
      if (
        (body.cachedInputPerMillion != null && cachedInputPerMillion === null) ||
        (body.cacheWritePerMillion != null && cacheWritePerMillion === null)
      ) {
        throw badRequest('缓存单价必须是不小于 0 的数字');
      }
      const effectiveAt = body.effectiveFrom
        ? new Date(String(body.effectiveFrom))
        : new Date();
      if (!Number.isFinite(effectiveAt.getTime())) {
        throw badRequest('生效时间格式不正确');
      }

      const rows = await dbContext.query<PriceRow>(
        `INSERT INTO chat_model_prices
           (model, currency, input_per_million, output_per_million,
            cached_input_per_million, cache_write_per_million,
            effective_from, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (model, effective_from) DO UPDATE SET
           currency = EXCLUDED.currency,
           input_per_million = EXCLUDED.input_per_million,
           output_per_million = EXCLUDED.output_per_million,
           cached_input_per_million = EXCLUDED.cached_input_per_million,
           cache_write_per_million = EXCLUDED.cache_write_per_million
         RETURNING ${PRICE_COLUMNS}`,
        [
          model,
          currency,
          inputPerMillion,
          outputPerMillion,
          cachedInputPerMillion,
          cacheWritePerMillion,
          effectiveAt.toISOString(),
          request.authUser!.id,
        ]
      );
      return reply.status(201).send(createSuccess(toPriceDto(rows[0])));
    }
  );

  // 删除一条价格（只影响后续查询）
  app.delete(
    '/api/v1/usage/chat/prices/:id',
    { preHandler: [guards.requireOwner] },
    async (request) => {
      const { id } = request.params as { id: string };
      if (!UUID_PATTERN.test(id)) {
        throw badRequest('价格记录 ID 不合法');
      }
      await dbContext.query(`DELETE FROM chat_model_prices WHERE id = $1`, [id]);
      return createSuccess({ deletedId: id });
    }
  );

  app.get(
    '/api/v1/usage/chat',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const user = request.authUser!;
      const query = request.query as {
        from?: string;
        to?: string;
        model?: string;
        purpose?: string;
        before?: string;
        limit?: string;
      };
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (user.role !== 'owner') {
        params.push(user.id);
        conditions.push(`user_id = $${params.length}`);
      }
      if (query.from) {
        params.push(query.from);
        conditions.push(`created_at >= $${params.length}::timestamptz`);
      }
      if (query.to) {
        params.push(query.to);
        conditions.push(`created_at <= $${params.length}::timestamptz`);
      }
      if (query.model) {
        params.push(query.model);
        conditions.push(`model = $${params.length}`);
      }
      if (query.purpose) {
        params.push(query.purpose);
        conditions.push(`purpose = $${params.length}`);
      }
      if (query.before) {
        params.push(query.before);
        conditions.push(`created_at < $${params.length}::timestamptz`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const limit = Math.min(
        100,
        Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50)
      );

      const aggregate = await dbContext.query<AggregateRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM chat_usage_ledger ${where}`,
        params
      );
      const rows = await dbContext.query<UsageRow>(
        `SELECT id, request_id, model, user_id, conversation_id, bot_id, purpose,
                input_tokens, output_tokens, cached_input_tokens, cache_write_tokens,
                usage_known, status, error_code, retry_of, started_at, finished_at, created_at
           FROM chat_usage_ledger
           ${where}
           ORDER BY created_at DESC
           LIMIT ${limit + 1}`,
        params
      );
      const hasMore = rows.length > limit;
      const items: ChatUsageDto[] = rows
        .slice(0, limit)
        .map((row) => toChatUsageDto(row));
      const last = items[items.length - 1];
      let summary = toSummary(aggregate[0]);
      if (user.role === 'owner') {
        summary = attachCosts(
          summary,
          await loadPricedRows(dbContext, where, params)
        );
      }
      const result: ChatUsageListDto = {
        items,
        summary,
        nextCursor: hasMore && last ? last.createdAt : null,
      };
      return createSuccess(result);
    }
  );

  app.get(
    '/api/v1/usage/chat/summary',
    { preHandler: [guards.requireAuth] },
    async (request) => {
      const user = request.authUser!;
      const query = request.query as {
        from?: string;
        to?: string;
        groupBy?: string;
      };
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (user.role !== 'owner') {
        params.push(user.id);
        conditions.push(`user_id = $${params.length}`);
      }
      if (query.from) {
        params.push(query.from);
        conditions.push(`created_at >= $${params.length}::timestamptz`);
      }
      if (query.to) {
        params.push(query.to);
        conditions.push(`created_at <= $${params.length}::timestamptz`);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

      const aggregate = await dbContext.query<AggregateRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM chat_usage_ledger ${where}`,
        params
      );
      const byModelRows = await dbContext.query<AggregateRow & { key: string }>(
        `SELECT model AS key, ${SUMMARY_COLUMNS}
           FROM chat_usage_ledger
           ${where}
          GROUP BY model
          ORDER BY total_calls DESC`,
        params
      );
      const byPurposeRows = await dbContext.query<
        AggregateRow & { key: string }
      >(
        `SELECT purpose AS key, ${SUMMARY_COLUMNS}
           FROM chat_usage_ledger
           ${where}
          GROUP BY purpose
          ORDER BY total_calls DESC`,
        params
      );

      let summary = toSummary(aggregate[0]);
      let byModel: Array<ChatUsageSummaryDto & { key: string }> = byModelRows.map(
        (row) => ({
          key: row.key,
          ...toSummary(row),
        })
      );

      if (user.role === 'owner') {
        const pricedRows = await loadPricedRows(dbContext, where, params);
        summary = attachCosts(summary, pricedRows);

        const byModelCosts = new Map<string, PricedUsageRow[]>();
        for (const row of pricedRows) {
          const list = byModelCosts.get(row.model) ?? [];
          list.push(row);
          byModelCosts.set(row.model, list);
        }
        byModel = byModel.map((row) =>
          attachCosts(row, byModelCosts.get(row.key) ?? [])
        );
      }

      const result: ChatUsageStatsDto = {
        summary,
        byModel,
        byPurpose: byPurposeRows.map((row) => ({
          key: row.key,
          ...toSummary(row),
        })),
      };
      return createSuccess(result);
    }
  );
}
