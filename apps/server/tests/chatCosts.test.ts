import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('B1-2 Chat 费用估算接口', () => {
  it('按生效时间计费、按币种聚合，家人看不到费用', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-chat-cost-master-key-32bytes!!',
      jwtSecret: 'nbot-chat-cost-jwt-secret-32bytes!!',
      workerToken: 'nbot-chat-cost-worker-token-2026!',
    });
    try {
      const ownerRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup-owner',
        payload: {
          username: 'owner_chat_cost',
          displayName: '主人',
          password: 'Password#2026',
        },
      });
      const ownerToken = ownerRes.json().data.accessToken as string;
      const ownerId = ownerRes.json().data.user.id as string;

      const janPrice = await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/usage/chat/prices',
        headers: auth(ownerToken),
        payload: {
          model: 'gpt-test',
          currency: 'CNY',
          inputPerMillion: 2,
          outputPerMillion: 8,
          effectiveFrom: '2026-01-01T00:00:00Z',
        },
      });
      expect(janPrice.statusCode).toBe(201);
      expect(janPrice.json().data).toMatchObject({
        model: 'gpt-test',
        currency: 'CNY',
        inputPerMillion: 2,
        outputPerMillion: 8,
      });

      await bundle.app.inject({
        method: 'PUT',
        url: '/api/v1/usage/chat/prices',
        headers: auth(ownerToken),
        payload: {
          model: 'gpt-test',
          currency: 'CNY',
          inputPerMillion: 4,
          outputPerMillion: 10,
          effectiveFrom: '2026-09-01T00:00:00Z',
        },
      });

      await bundle.dbContext.query(
        `INSERT INTO chat_usage_ledger
           (request_id, model, user_id, purpose, input_tokens, output_tokens,
            usage_known, status, started_at, finished_at, created_at)
         VALUES
           ('cost-1', 'gpt-test', $1, 'chat', 1000, 200, TRUE, 'success',
            '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z'),
           ('cost-2', 'gpt-test', $1, 'chat', 1000, 200, TRUE, 'success',
            '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
           ('cost-3', 'gpt-test', $1, 'chat', NULL, NULL, FALSE, 'success',
            '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')`,
        [ownerId]
      );

      const ownerSummary = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat/summary?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z',
        headers: auth(ownerToken),
      });
      expect(ownerSummary.statusCode).toBe(200);
      const ownerBody = ownerSummary.json().data;
      expect(ownerBody.summary.costs).toEqual([
        { currency: 'CNY', amount: 0.0096, pricedCalls: 2 },
      ]);
      expect(ownerBody.summary.unpricedCalls).toBe(1);
      expect(ownerBody.byModel[0].costs).toEqual([
        { currency: 'CNY', amount: 0.0096, pricedCalls: 2 },
      ]);

      const prices = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat/prices',
        headers: auth(ownerToken),
      });
      expect(prices.statusCode).toBe(200);
      expect(prices.json().data.items).toHaveLength(2);

      // 家人：只看到本人 Token，不返回费用字段，也不能管理单价
      const invite = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/family/invites',
        headers: auth(ownerToken),
        payload: { expiresHours: 24, maxUses: 1 },
      });
      const join = await bundle.app.inject({
        method: 'POST',
        url: '/api/v1/auth/join-invite',
        payload: {
          inviteCode: invite.json().data.code as string,
          displayName: '家人',
          username: 'family_chat_cost',
          password: 'FamilyPass#2026',
          deviceType: 'android',
        },
      });
      expect(join.statusCode).toBe(201);
      const familyToken = join.json().data.accessToken as string;
      const familyId = join.json().data.user.id as string;

      await bundle.dbContext.query(
        `INSERT INTO chat_usage_ledger
           (request_id, model, user_id, purpose, input_tokens, output_tokens,
            usage_known, status, started_at, finished_at, created_at)
         VALUES ('cost-family-1', 'gpt-test', $1, 'chat', 1000, 200, TRUE,
                 'success', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z',
                 '2026-12-03T00:00:00Z')`,
        [familyId]
      );

      const familySummary = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat/summary?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z',
        headers: auth(familyToken),
      });
      expect(familySummary.statusCode).toBe(200);
      const familyBody = familySummary.json().data;
      expect(familyBody.summary.totalCalls).toBe(1);
      expect(familyBody.summary.costs).toBeUndefined();
      expect(familyBody.byModel[0].costs).toBeUndefined();

      const familyPrices = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/usage/chat/prices',
        headers: auth(familyToken),
      });
      expect(familyPrices.statusCode).toBe(403);
    } finally {
      await bundle.app.close();
    }
  });
});
