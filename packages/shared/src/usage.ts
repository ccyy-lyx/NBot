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
