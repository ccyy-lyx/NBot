/**
 * Chat 费用估算纯函数（B1-2）。
 * 说明：只做「输入/输出 Token × 生效单价」的近似估算；缓存 Token 仅展示，
 * v1 不参与费用，避免不同协议下重复计费。没有单价或用量未知时不计费。
 */
import type { ChatUsageCostDto } from '@nbot/shared';

export interface ChatUsageTokens {
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface ChatPrice {
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface PricedUsageRow {
  model: string;
  startedAt: string | Date;
  usageKnown: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  price: ChatPrice | null;
}

export interface ChatPriceSnapshot {
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  effectiveFrom: string | Date;
}

/** 保留 6 位小数，避免浮点尾差进入展示 */
export function roundCost(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 一次调用的估算费用；输入/输出缺失按 0，单价非法返回 null */
export function computeUsageCost(
  tokens: ChatUsageTokens,
  price: ChatPrice | null
): number | null {
  if (!price) return null;
  if (
    !Number.isFinite(price.inputPerMillion) ||
    !Number.isFinite(price.outputPerMillion) ||
    price.inputPerMillion < 0 ||
    price.outputPerMillion < 0
  ) {
    return null;
  }
  const input = Number.isFinite(tokens.inputTokens ?? NaN)
    ? (tokens.inputTokens ?? 0)
    : 0;
  const output = Number.isFinite(tokens.outputTokens ?? NaN)
    ? (tokens.outputTokens ?? 0)
    : 0;
  return roundCost(
    (input / 1_000_000) * price.inputPerMillion +
      (output / 1_000_000) * price.outputPerMillion
  );
}

/** 取调用开始时间之前最近一条生效价格；未来价格不参与 */
export function pickEffectivePrice(
  prices: readonly ChatPriceSnapshot[],
  startedAt: string | Date
): ChatPrice | null {
  const target = new Date(startedAt).getTime();
  if (!Number.isFinite(target)) return null;
  let best: ChatPriceSnapshot | null = null;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const price of prices) {
    const time = new Date(price.effectiveFrom).getTime();
    if (!Number.isFinite(time) || time > target) continue;
    if (time > bestTime) {
      best = price;
      bestTime = time;
    }
  }
  if (!best) return null;
  return {
    currency: best.currency,
    inputPerMillion: best.inputPerMillion,
    outputPerMillion: best.outputPerMillion,
  };
}

export interface AggregatedCosts {
  costs: ChatUsageCostDto[];
  unpricedCalls: number;
}

/** 按币种聚合；无单价/用量未知计入 unpricedCalls，不补假 0 */
export function aggregateCosts(
  rows: readonly PricedUsageRow[]
): AggregatedCosts {
  const byCurrency = new Map<string, ChatUsageCostDto>();
  let unpricedCalls = 0;

  for (const row of rows) {
    if (!row.usageKnown || !row.price) {
      unpricedCalls += 1;
      continue;
    }
    const cost = computeUsageCost(
      { inputTokens: row.inputTokens, outputTokens: row.outputTokens },
      row.price
    );
    if (cost === null) {
      unpricedCalls += 1;
      continue;
    }
    const current = byCurrency.get(row.price.currency) ?? {
      currency: row.price.currency,
      amount: 0,
      pricedCalls: 0,
    };
    current.amount = roundCost(current.amount + cost);
    current.pricedCalls += 1;
    byCurrency.set(row.price.currency, current);
  }

  return {
    costs: Array.from(byCurrency.values()).sort((a, b) =>
      a.currency.localeCompare(b.currency)
    ),
    unpricedCalls,
  };
}
