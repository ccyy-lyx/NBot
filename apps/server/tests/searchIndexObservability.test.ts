import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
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

  it('R6/E-M03 其他表同名索引不得误判搜索索引就绪', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-r6-index-master-key-32bytes!',
      jwtSecret: 'nbot-r6-index-jwt-secret-32bytes!',
      workerToken: 'nbot-r6-index-worker-token-2026!',
    });
    try {
      await bundle.dbContext.query(
        `DROP INDEX IF EXISTS idx_chat_messages_content_trgm`
      );
      await bundle.dbContext.query(
        `CREATE TABLE r6_other_search_content (content TEXT)`
      );
      await bundle.dbContext.query(
        `CREATE INDEX idx_chat_messages_content_trgm
           ON r6_other_search_content (content)`
      );
      const status = await getSearchIndexStatus(bundle.dbContext);
      expect(status.ready).toBe(false);
      expect(status.degraded).toBe(true);
    } finally {
      await bundle.close();
    }
  });

  it('R7/E6 健康检查日志使用请求级 reqId 并脱敏错误对象', async () => {
    const stream = new PassThrough();
    let logs = '';
    stream.on('data', (chunk: Buffer) => {
      logs += chunk.toString();
    });
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: true,
      loggerStream: stream,
      masterKey: 'nbot-r7-health-master-key-32bytes!',
      jwtSecret: 'nbot-r7-health-jwt-secret-32bytes!',
      workerToken: 'nbot-r7-health-worker-token-2026!',
    });
    try {
      const original = bundle.dbContext.query.bind(bundle.dbContext);
      const spy = vi
        .spyOn(bundle.dbContext, 'query')
        .mockImplementation((async (sqlText: string, params: unknown[] = []) => {
          if (String(sqlText).includes('FROM pg_indexes')) {
            throw new Error('数据库连接失败 password=SuperSecret123');
          }
          return original(sqlText, params);
        }) as typeof bundle.dbContext.query);
      try {
        const health = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/health',
        });
        expect(health.statusCode).toBe(200);
        expect(health.body).not.toContain('SuperSecret123');
        const reason = String(
          (health.json().data.searchIndex as { reason: string }).reason
        );
        const reqId = /追踪号 ([^）]+)/.exec(reason)?.[1];
        expect(reqId).toBeTruthy();

        const deadline = Date.now() + 3000;
        let warnLine: Record<string, unknown> | undefined;
        while (Date.now() < deadline && !warnLine) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          for (const line of logs.split('\n')) {
            if (!line.trim().startsWith('{')) continue;
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (parsed.msg === '搜索索引状态检查异常') {
                warnLine = parsed;
                break;
              }
            } catch {
              // 忽略非 JSON 日志片段
            }
          }
        }
        expect(warnLine).toBeTruthy();
        expect(warnLine?.reqId).toBe(reqId);
        const err = warnLine?.err as
          | { message?: string; stack?: string }
          | undefined;
        expect(err?.message).toBeTruthy();
        expect(err?.stack).toBeTruthy();
        expect(JSON.stringify(warnLine)).not.toContain('SuperSecret123');
        expect(err?.message).toContain('[REDACTED]');
      } finally {
        spy.mockRestore();
      }
    } finally {
      await bundle.close();
    }
  });

  it('R6/E-M03 公开健康检查不返回数据库原始错误', async () => {
    const bundle = await createApp({
      databaseUrl: 'pglite://memory',
      logger: false,
      masterKey: 'nbot-r6-health-master-key-32bytes!',
      jwtSecret: 'nbot-r6-health-jwt-secret-32bytes!',
      workerToken: 'nbot-r6-health-worker-token-2026!',
    });
    try {
      const original = bundle.dbContext.query.bind(bundle.dbContext);
      const spy = vi
        .spyOn(bundle.dbContext, 'query')
        .mockImplementation((async (sqlText: string, params: unknown[] = []) => {
          if (String(sqlText).includes('FROM pg_indexes')) {
            throw new Error('SECRET_DB_ERROR_RAW');
          }
          return original(sqlText, params);
        }) as typeof bundle.dbContext.query);
      try {
        const health = await bundle.app.inject({
          method: 'GET',
          url: '/api/v1/health',
        });
        expect(health.statusCode).toBe(200);
        expect(health.body).not.toContain('SECRET_DB_ERROR_RAW');
        const searchIndex = health.json().data.searchIndex as {
          ready: boolean;
          degraded: boolean;
          reason: string;
        };
        expect(searchIndex).toMatchObject({ ready: false, degraded: true });
        expect(searchIndex.reason).toContain('搜索索引检查异常');
        expect(searchIndex.reason).toContain('追踪号');
      } finally {
        spy.mockRestore();
      }
    } finally {
      await bundle.close();
    }
  });
});
