import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('模型偏好并发保存', () => {
  let bundle: Awaited<ReturnType<typeof createApp>>;
  let headers: { authorization: string };

  beforeAll(async () => {
    bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-s2-test-master-key-32bytes!!',
      jwtSecret: 'nbot-s2-test-jwt-secret-32bytes!!',
      workerToken: 'nbot-s2-worker-secret-token-2026!',
    });
    const owner = await bundle.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup-owner',
      payload: {
        username: 'owner_preferences',
        displayName: '主人',
        password: 'Password#2026',
      },
    });
    expect(owner.statusCode).toBe(201);
    headers = { authorization: `Bearer ${owner.json().data.accessToken}` };
  }, 30000);

  afterAll(async () => {
    await bundle?.close();
  });

  function save(
    agentId: string,
    hiddenModels: string[],
    favoriteModels: string[],
    expectedRevision?: number,
    modelOrder: string[] = []
  ) {
    return bundle.app.inject({
      method: 'PUT',
      url: `/api/v1/code/agents/${agentId}/model-preferences`,
      headers,
      payload: {
        hiddenModels,
        favoriteModels,
        modelOrder,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      },
    });
  }

  async function saveConcurrently(agentId: string, expectedRevision: number) {
    // 当前实现使用单条条件写入，不会触发下面的读屏障；若将来回退成“先读 revision 再写”，
    // 屏障会等两个请求都读完再放行，用来稳定复现双 200 覆盖。保留作为回归探针。
    const originalQuery = bundle.dbContext.query;
    let reads = 0;
    let releaseReads: () => void = () => undefined;
    const readsFinished = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const timer = setTimeout(releaseReads, 3000);
    bundle.dbContext.query = async <T extends Record<string, unknown>>(
      sqlText: string,
      params?: unknown[]
    ): Promise<T[]> => {
      const rows = await originalQuery<T>(sqlText, params);
      if (
        sqlText.includes('FROM code_model_preferences') &&
        sqlText.includes('WHERE user_id = $1 AND agent_id = $2')
      ) {
        reads += 1;
        if (reads === 2) releaseReads();
        await readsFinished;
      }
      return rows;
    };
    try {
      return await Promise.all([
        save(agentId, ['hidden-a'], [], expectedRevision, ['hidden-a', 'favorite-b']),
        save(agentId, [], ['favorite-b'], expectedRevision, ['favorite-b', 'hidden-a']),
      ]);
    } finally {
      clearTimeout(timer);
      releaseReads();
      bundle.dbContext.query = originalQuery;
    }
  }

  async function expectOneWrite(
    agentId: string,
    expectedRevision: number,
    responses: Awaited<ReturnType<typeof save>>[]
  ) {
    expect(responses.map((res) => res.statusCode).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    const success = responses.find((res) => res.statusCode === 200)!;
    const conflict = responses.find((res) => res.statusCode === 409)!;
    expect(conflict.json().error.code).toBe('CONFLICT');
    const winner = success.json().data;
    expect(winner.revision).toBe(expectedRevision + 1);
    expect(winner).toMatchObject(
      success === responses[0]
        ? { hiddenModels: ['hidden-a'], favoriteModels: [], modelOrder: ['hidden-a', 'favorite-b'] }
        : { hiddenModels: [], favoriteModels: ['favorite-b'], modelOrder: ['favorite-b', 'hidden-a'] }
    );
    const persisted = await bundle.dbContext.query<{
      hidden_models: string[];
      favorite_models: string[];
      model_order: string[];
      revision: number;
    }>(
      `SELECT hidden_models, favorite_models, model_order, revision
       FROM code_model_preferences WHERE agent_id = $1`,
      [agentId]
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      hidden_models: winner.hiddenModels,
      favorite_models: winner.favoriteModels,
      model_order: winner.modelOrder,
      revision: expectedRevision + 1,
    });
  }

  it('同版本首次并发创建只有一个成功', async () => {
    const responses = await saveConcurrently('codex', 0);
    await expectOneWrite('codex', 0, responses);
  });

  it('同版本并发更新已有记录只有一个成功', async () => {
    const initial = await save('claude', ['initial'], [], 0);
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data.revision).toBe(1);

    const responses = await saveConcurrently('claude', 1);
    await expectOneWrite('claude', 1, responses);
  });

  it('过期版本和不存在记录的非零版本返回冲突', async () => {
    const initial = await save('cursor', [], ['initial'], 0);
    expect(initial.statusCode).toBe(200);
    expect((await save('cursor', [], ['stale'], 0)).statusCode).toBe(409);
    expect((await save('dsh', [], ['missing'], 4)).statusCode).toBe(409);
    expect((await save('cursor', [], ['out-of-range'], 2_147_483_648)).statusCode).toBe(409);
    expect((await save('dsh', [], ['out-of-range'], Number.MAX_SAFE_INTEGER)).statusCode).toBe(409);
    const rows = await bundle.dbContext.query<{ favorite_models: string[] }>(
      `SELECT favorite_models FROM code_model_preferences WHERE agent_id = $1`,
      ['cursor']
    );
    expect(rows[0].favorite_models).toEqual(['initial']);

    expect((await save('opencode', [], ['max-initial'], 0)).statusCode).toBe(200);
    await bundle.dbContext.query(
      `UPDATE code_model_preferences SET revision = 9007199254740990 WHERE agent_id = 'opencode'`
    );
    // O7：revision 已升 BIGINT，旧的 INTEGER 上限不再是天花板；到 JS 安全整数上限才按冲突处理。
    expect((await save('opencode', [], ['near-max'], 9007199254740990)).statusCode).toBe(200);
    expect((await save('opencode', [], ['max-expected'], 9007199254740991)).statusCode).toBe(409);
    expect((await save('opencode', [], ['legacy-max'])).statusCode).toBe(409);
    const maxRows = await bundle.dbContext.query<{ favorite_models: string[]; revision: number | string }>(
      `SELECT favorite_models, revision FROM code_model_preferences WHERE agent_id = 'opencode'`
    );
    expect(maxRows[0]).toMatchObject({
      favorite_models: ['near-max'],
    });
    expect(Number(maxRows[0].revision)).toBe(9007199254740991);
  });

  it('旧客户端未提供版本号时仍可创建和更新', async () => {
    const created = await save('agy', ['first'], []);
    expect(created.statusCode).toBe(200);
    expect(created.json().data.revision).toBe(1);

    const updated = await save('agy', [], ['second']);
    expect(updated.statusCode).toBe(200);
    expect(updated.json().data).toMatchObject({
      hiddenModels: [],
      favoriteModels: ['second'],
      revision: 2,
    });
  });
});
