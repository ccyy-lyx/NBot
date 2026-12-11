/**
 * Chat 用量查询路由（M1 S19）。
 * 权限：主人可看全部；家人只看本人。只返回 Token 统计，不返回消息内容与凭据。
 */
import type { FastifyInstance } from 'fastify';
import {
  createSuccess,
  type ChatUsageDto,
  type ChatUsageListDto,
  type ChatUsageStatsDto,
  type ChatUsageSummaryDto,
} from '@nbot/shared';
import type { DbContext } from '../db/index.js';
import type { AuthGuards } from '../plugins/auth.js';
import { toChatUsageDto } from '../services/chatUsage.js';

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
      const result: ChatUsageListDto = {
        items,
        summary: toSummary(aggregate[0]),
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
      const result: ChatUsageStatsDto = {
        summary: toSummary(aggregate[0]),
        byModel: byModelRows.map((row) => ({
          key: row.key,
          ...toSummary(row),
        })),
        byPurpose: byPurposeRows.map((row) => ({
          key: row.key,
          ...toSummary(row),
        })),
      };
      return createSuccess(result);
    }
  );
}
