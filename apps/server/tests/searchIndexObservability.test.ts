import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  getSearchIndexStatus,
  isApprovedSearchIndexSqlState,
} from '../src/db/index.js';

describe('R3 0035 搜索索引迁移可观测性', () => {
  it('只批准明确的能力缺失/权限不足 SQLSTATE', () => {
    for (const code of ['0A000', '42501', '42704', '58P01']) {
      expect(isApprovedSearchIndexSqlState(code)).toBe(true);
    }
    expect(isApprovedSearchIndexSqlState('42P01')).toBe(false);
    expect(isApprovedSearchIndexSqlState('XX000')).toBe(false);
  });

  it('迁移文件不再吞掉所有异常，并能查询索引状态', async () => {
    const sql = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/server/drizzle/0035_chat_summaries_search.sql'),
      'utf8'
    );
    expect(sql).not.toContain('WHEN OTHERS');
    expect(sql).toContain("SQLSTATE '0A000'");
    expect(sql).toContain("SQLSTATE '42501'");
    expect(sql).toContain("SQLSTATE '42704'");
    expect(sql).toContain("SQLSTATE '58P01'");

    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-r3-index-master-key-32bytes!',
      jwtSecret: 'nbot-r3-index-jwt-secret-32bytes!',
      workerToken: 'nbot-r3-index-worker-token-2026!',
    });
    try {
      const status = await getSearchIndexStatus(bundle.dbContext);
      expect(typeof status.ready).toBe('boolean');
      expect(typeof status.degraded).toBe('boolean');
      if (!status.ready) expect(status.reason).toBeTruthy();
      const health = await bundle.app.inject({
        method: 'GET',
        url: '/api/v1/health',
      });
      expect(health.statusCode).toBe(200);
      expect(health.json().data.searchIndex).toMatchObject({
        ready: expect.any(Boolean),
        degraded: expect.any(Boolean),
      });
    } finally {
      await bundle.close();
    }
  });
});
