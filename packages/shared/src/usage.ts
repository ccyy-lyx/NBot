/**
 * Chat 用量账本共享契约（M1 S17）。
 * 只记录上游真实返回的 Token；未返回时 usageKnown=false，不补 0、不做费用估算。
 */
export type ChatUsagePurpose =
  | 'chat'
  | 'group_bot'
  | 'summary'
  | 'memory'
  | 'schedule'
  | 'retry';

export type ChatUsageStatus = 'success' | 'error' | 'aborted';

export interface ChatUsageDto {
  id: string;
  requestId: string;
  model: string;
  userId: string | null;
  conversationId: string | null;
  botId: string | null;
  purpose: ChatUsagePurpose;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  usageKnown: boolean;
  status: ChatUsageStatus;
  errorCode: string | null;
  retryOf: string | null;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface ChatUsageCostDto {
  /** 币种（CNY / USD） */
  currency: string;
  /** 估算费用，按 1M Token 单价折算，保留 6 位小数 */
  amount: number;
  /** 已匹配单价且有真实用量的调用数 */
  pricedCalls: number;
}

export interface ChatModelPriceDto {
  id: string;
  model: string;
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion: number | null;
  cacheWritePerMillion: number | null;
  effectiveFrom: string;
  createdAt: string;
}

export interface ChatUsageSummaryDto {
  totalCalls: number;
  successCalls: number;
  errorCalls: number;
  abortedCalls: number;
  unknownCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  /** 仅主人响应返回；按币种分别汇总，不跨币种相加 */
  costs?: ChatUsageCostDto[];
  /** 仅主人响应返回；无单价或用量未知、无法计费的调用数 */
  unpricedCalls?: number;
}

export interface ChatUsageListDto {
  items: ChatUsageDto[];
  summary: ChatUsageSummaryDto;
  nextCursor: string | null;
}

export interface ChatUsageStatsDto {
  summary: ChatUsageSummaryDto;
  byModel: Array<ChatUsageSummaryDto & { key: string }>;
  byPurpose: Array<ChatUsageSummaryDto & { key: string }>;
}
