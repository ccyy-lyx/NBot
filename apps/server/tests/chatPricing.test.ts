import { describe, expect, it } from 'vitest';
import {
  aggregateCosts,
  computeUsageCost,
  pickEffectivePrice,
  roundCost,
  type ChatPriceSnapshot,
  type PricedUsageRow,
} from '../src/services/chatPricing.js';

const price = (input: number, output: number) => ({
  currency: 'CNY',
  inputPerMillion: input,
  outputPerMillion: output,
});

describe('B1-2 Chat 费用估算纯函数', () => {
  it('按 1M Token 折算输入/输出，保留 6 位小数', () => {
    expect(
      computeUsageCost({ inputTokens: 1000, outputTokens: 200 }, price(2, 8))
    ).toBe(0.0036);
    expect(
      computeUsageCost({ inputTokens: null, outputTokens: 200 }, price(2, 8))
    ).toBe(0.0016);
    expect(computeUsageCost({ inputTokens: 0, outputTokens: 0 }, price(2, 8))).toBe(
      0
    );
    expect(roundCost(0.1 + 0.2)).toBe(0.3);
  });

  it('没有单价或单价非法时返回 null，不补 0', () => {
    expect(computeUsageCost({ inputTokens: 1000, outputTokens: 200 }, null)).toBeNull();
    expect(
      computeUsageCost(
        { inputTokens: 1000, outputTokens: 200 },
        { currency: 'CNY', inputPerMillion: -1, outputPerMillion: 8 }
      )
    ).toBeNull();
  });

  it('按调用时间取最近一条已生效价格，未来价格不参与', () => {
    const prices: ChatPriceSnapshot[] = [
      { ...price(1, 1), effectiveFrom: '2026-01-01T00:00:00Z' },
      { ...price(3, 3), effectiveFrom: '2026-06-01T00:00:00Z' },
      { ...price(5, 5), effectiveFrom: '2026-12-01T00:00:00Z' },
    ];
    expect(pickEffectivePrice(prices, '2026-03-01T00:00:00Z')).toMatchObject({
      inputPerMillion: 1,
    });
    expect(pickEffectivePrice(prices, '2026-07-01T00:00:00Z')).toMatchObject({
      inputPerMillion: 3,
    });
    expect(pickEffectivePrice(prices, '2025-12-31T00:00:00Z')).toBeNull();
    expect(pickEffectivePrice(prices, '2026-12-02T00:00:00Z')).toMatchObject({
      inputPerMillion: 5,
    });
  });

  it('按币种聚合，未配单价或用量未知计入 unpricedCalls', () => {
    const rows: PricedUsageRow[] = [
      {
        model: 'm1',
        startedAt: '2026-06-01T00:00:00Z',
        usageKnown: true,
        inputTokens: 1000,
        outputTokens: 200,
        price: price(2, 8),
      },
      {
        model: 'm1',
        startedAt: '2026-06-02T00:00:00Z',
        usageKnown: true,
        inputTokens: 1000,
        outputTokens: 200,
        price: price(2, 8),
      },
      {
        model: 'm2',
        startedAt: '2026-06-03T00:00:00Z',
        usageKnown: true,
        inputTokens: 1000,
        outputTokens: 200,
        price: { currency: 'USD', inputPerMillion: 1, outputPerMillion: 4 },
      },
      {
        model: 'm3',
        startedAt: '2026-06-04T00:00:00Z',
        usageKnown: false,
        inputTokens: null,
        outputTokens: null,
        price: null,
      },
    ];
    const result = aggregateCosts(rows);
    expect(result.unpricedCalls).toBe(1);
    expect(result.costs).toEqual([
      { currency: 'CNY', amount: 0.0072, pricedCalls: 2 },
      { currency: 'USD', amount: 0.0018, pricedCalls: 1 },
    ]);
  });
});
