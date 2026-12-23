/**
 * 数据库连接与双驱动底座（apps/server）
 * 职责：生产环境直连 PostgreSQL 16（node-postgres），自动化测试与无真库本地开发自动启用嵌入式 PostgreSQL 兼容引擎（PGlite），
 * 两者共享同一份 Drizzle SQL 迁移目录（apps/server/drizzle/*.sql）与单连接原子事务封装，确保 DDL、约束与查询 100% 真实执行。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import {
  drizzle as drizzlePg,
  type NodePgDatabase,
} from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import pg from 'pg';
import { runWorkerDeviceLegacyMigration } from '../services/workerDeviceMigration.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultMigrationsDir = path.resolve(currentDir, '../../drizzle');

export const DEFAULT_MIGRATIONS_DIR = defaultMigrationsDir;

export type DatabaseDriver = 'postgres' | 'pglite';

/** E-M03：只有这些 SQLSTATE 允许搜索索引迁移降级 */
export const APPROVED_SEARCH_INDEX_DEGRADATIONS = [
  '0A000',
  '42501',
  '42704',
  '58P01',
] as const;

export function isApprovedSearchIndexSqlState(code: string): boolean {
  return (APPROVED_SEARCH_INDEX_DEGRADATIONS as readonly string[]).includes(
    code.toUpperCase()
  );
}

/** 判断数据库错误是否为唯一约束冲突（SQLSTATE 23505），供幂等登记与并发裁决区分冲突分支。 */
export function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/** 迁移收尾/启动时幂等补建搜索索引；仅批准 SQLSTATE 降级，其余抛出 */
export async function ensureChatSearchIndex(
  db: DbContext
): Promise<SearchIndexStatus> {
  try {
    await db.exec(`
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE INDEX IF NOT EXISTS idx_chat_messages_content_trgm
        ON chat_messages USING gin (content gin_trgm_ops);
    `);
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? '');
    if (!isApprovedSearchIndexSqlState(code)) throw error;
    return {
      ready: false,
      degraded: true,
      reason: `搜索索引创建已降级（SQLSTATE ${code}）`,
    };
  }
  return getSearchIndexStatus(db);
}

export interface SearchIndexStatus {
  ready: boolean;
  degraded: boolean;
  reason: string | null;
}

/** 公开健康检查只暴露受控提示，原始数据库错误仅写服务端日志 */
export const SEARCH_INDEX_ERROR_REASON = '搜索索引检查异常，请查看服务端日志';

/** 可核验的搜索索引状态；不改表结构，仅查询 pg_indexes */
export async function getSearchIndexStatus(
  db: DbContext,
  logger?: {
    warn(obj: Record<string, unknown>, message?: string): void;
  }
): Promise<SearchIndexStatus> {
  try {
    // R6/E-M03：按 schema + 表名 + 索引名精确匹配，避免其他表同名索引误判就绪
    const rows = await db.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM pg_indexes
        WHERE schemaname = current_schema()
          AND tablename = 'chat_messages'
          AND indexname = 'idx_chat_messages_content_trgm'`
    );
    const ready = Number(rows[0]?.count ?? 0) > 0;
    return {
      ready,
      degraded: !ready,
      reason: ready ? null : 'pg_trgm 搜索索引不可用，中文检索已降级为 ILIKE',
    };
  } catch (err) {
    logger?.warn(
      { err: err instanceof Error ? err : new Error(String(err)) },
      '搜索索引状态检查异常'
    );
    return {
      ready: false,
      degraded: true,
      reason: SEARCH_INDEX_ERROR_REASON,
    };
  }
}

/** 事务内查询接口（保证多条 SQL 严格绑定在同一物理连接上） */
export interface DbTx {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sqlText: string,
    params?: unknown[]
  ): Promise<T[]>;
  exec(sqlText: string): Promise<void>;
  /** 在调用方已持有的 PostgreSQL 连接/事务内执行 COPY ... FROM STDIN。 */
  copyFromStdin?(sqlText: string, data: string): Promise<void>;
}

export interface DbContext extends DbTx {
  readonly driver: DatabaseDriver;
  readonly db: NodePgDatabase<Record<string, unknown>>;
  /** 在单一数据库事务与单一连接内原子执行回调，遇异常自动回滚 */
  withTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T>;
  /** 按版本号顺序执行 apps/server/drizzle/*.sql 迁移脚本 */
  runMigrations(migrationsDir?: string): Promise<string[]>;
  /** 当前尚未结束的业务事务数量（访问恢复期间排空使用）。 */
  getActiveTransactionCount(): number;
  /** 等待平台内已开启的业务事务全部结束。 */
  waitForTransactionsIdle(): Promise<void>;
  /** 释放连接池或关闭嵌入式引擎 */
  close(): Promise<void>;
}

/** 跟踪业务事务数量，确保备份切换前已接纳的数据库事务全部退出。 */
function createTransactionTracker(): {
  begin(): void;
  end(): void;
  count(): number;
  waitIdle(): Promise<void>;
} {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    begin() {
      active += 1;
    },
    end() {
      active = Math.max(0, active - 1);
      if (active === 0) {
        const pending = waiters.splice(0);
        for (const resolve of pending) resolve();
      }
    },
    count: () => active,
    waitIdle() {
      if (active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

export interface CreateDbOptions {
  /** 连接串：postgres://... 走 PostgreSQL 16；pglite://memory 或 pglite://./path 走嵌入式 PG */
  databaseUrl?: string;
}

/**
 * 创建数据库上下文实例。
 */
export async function createDbContext(
  options: CreateDbOptions = {}
): Promise<DbContext> {
  const configuredUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  // 生产环境严禁静默回退到内存数据库，防止重启丢数
  if (!configuredUrl && process.env.NODE_ENV === 'production') {
    throw new Error('生产环境必须配置 DATABASE_URL（PostgreSQL 16 连接串）');
  }
  const url = configuredUrl ?? 'pglite://memory';

  // 以 pglite:// 开头或显式 memory 模式时使用嵌入式 PostgreSQL 兼容引擎
  if (url.startsWith('pglite://') || url === ':memory:') {
    const rawTarget = url.startsWith('pglite://')
      ? url.slice('pglite://'.length)
      : '';
    const dataDir =
      !rawTarget || rawTarget === 'memory' ? undefined : path.resolve(rawTarget);
    if (dataDir) {
      await fs.mkdir(dataDir, { recursive: true });
    }
    const client = dataDir ? new PGlite(dataDir) : new PGlite();
    await client.waitReady;
    const db = drizzlePglite(client) as unknown as NodePgDatabase<
      Record<string, unknown>
    >;
    const transactionTracker = createTransactionTracker();

    const ctx: DbContext = {
      driver: 'pglite',
      db,
      async query<T extends Record<string, unknown>>(
        sqlText: string,
        params: unknown[] = []
      ): Promise<T[]> {
        const res = await client.query<T>(sqlText, params);
        return res.rows;
      },
      async exec(sqlText: string): Promise<void> {
        await client.exec(sqlText);
      },
      async withTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
        transactionTracker.begin();
        try {
          return await client.transaction(async (pgTx) => {
            const txWrapper: DbTx = {
              async query<R extends Record<string, unknown>>(
                sqlText: string,
                params: unknown[] = []
              ): Promise<R[]> {
                const res = await pgTx.query<R>(sqlText, params);
                return res.rows;
              },
              async exec(sqlText: string): Promise<void> {
                await pgTx.exec(sqlText);
              },
              async copyFromStdin(): Promise<void> {
                throw new Error('COPY FROM STDIN requires the PostgreSQL driver transaction');
              },
            };
            return fn(txWrapper);
          });
        } finally {
          transactionTracker.end();
        }
      },
      async runMigrations(migrationsDir = defaultMigrationsDir): Promise<string[]> {
        const applied = await applySqlMigrations(ctx, migrationsDir);
        // S13：0058 迁移与保表回退再升级后，在开放任何派发器前完成 0057 遗留输入分类与封口。
        await runWorkerDeviceLegacyMigration(ctx);
        await ensureChatSearchIndex(ctx);
        return applied;
      },
      getActiveTransactionCount: () => transactionTracker.count(),
      waitForTransactionsIdle: () => transactionTracker.waitIdle(),
      async close(): Promise<void> {
        await client.close();
      },
    };
    return ctx;
  }

  // 生产环境连接真实 PostgreSQL 16（原生支持 ARM64）
  const pool = new pg.Pool({ connectionString: url });
  const db = drizzlePg(pool);
  const transactionTracker = createTransactionTracker();

  const ctx: DbContext = {
    driver: 'postgres',
    db,
    async query<T extends Record<string, unknown>>(
      sqlText: string,
      params: unknown[] = []
    ): Promise<T[]> {
      const res = await pool.query<T>(sqlText, params);
      return res.rows;
    },
    async exec(sqlText: string): Promise<void> {
      await pool.query(sqlText);
    },
    async withTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
      // 从连接池借出独占连接，保证 BEGIN/SQL/COMMIT/ROLLBACK 严格落在同一物理会话
      transactionTracker.begin();
      let client: pg.PoolClient | null = null;
      try {
        client = await pool.connect();
        await client.query('BEGIN');
        const activeClient = client;
        const txWrapper: DbTx = {
          async query<R extends Record<string, unknown>>(
            sqlText: string,
            params: unknown[] = []
          ): Promise<R[]> {
            const res = await activeClient.query<R>(sqlText, params);
            return res.rows;
          },
          async exec(sqlText: string): Promise<void> {
            await activeClient.query(sqlText);
          },
          async copyFromStdin(sqlText: string, data: string): Promise<void> {
            await copyFromStdinOnClient(activeClient, sqlText, data);
          },
        };
        const result = await fn(txWrapper);
        await activeClient.query('COMMIT');
        return result;
      } catch (err) {
        if (client) {
          try {
            await client.query('ROLLBACK');
          } catch {
            // 连接已断开时由 release 收口
          }
        }
        throw err;
      } finally {
        client?.release();
        transactionTracker.end();
      }
    },
    async runMigrations(migrationsDir = defaultMigrationsDir): Promise<string[]> {
      const applied = await applySqlMigrations(ctx, migrationsDir);
      // S13：0058 迁移与保表回退再升级后，在开放任何派发器前完成 0057 遗留输入分类与封口。
      await runWorkerDeviceLegacyMigration(ctx);
      await ensureChatSearchIndex(ctx);
      return applied;
    },
    getActiveTransactionCount: () => transactionTracker.count(),
    waitForTransactionsIdle: () => transactionTracker.waitIdle(),
    async close(): Promise<void> {
      await pool.end();
    },
  };

  return ctx;
}

/** 列出迁移目录中按版本排序的 SQL 文件清单。 */
export async function listMigrationFiles(
  migrationsDir = defaultMigrationsDir
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(migrationsDir);
  } catch (err) {
    // 仅在迁移目录尚未创建（S0 空白阶段）返回空清单，其余文件系统权限异常照常上抛
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
  return entries.filter((f) => f.endsWith('.sql')).sort();
}

async function ensureMigrationsTable(executor: DbTx): Promise<void> {
  await executor.exec(`
    CREATE TABLE IF NOT EXISTS _nbot_migrations (
      filename VARCHAR(128) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

/**
 * 在调用方传入的已有连接/事务内按版本顺序补跑缺失迁移并同步登记。
 * 不新开连接、不自行提交，供原生恢复与事务回滚共用原子边界。
 */
export async function applyPendingMigrationsInTx(
  tx: DbTx,
  migrationsDir = defaultMigrationsDir
): Promise<string[]> {
  await ensureMigrationsTable(tx);
  const sqlFiles = await listMigrationFiles(migrationsDir);
  if (sqlFiles.length === 0) {
    return [];
  }
  const appliedRows = await tx.query<{ filename: string }>(
    'SELECT filename FROM _nbot_migrations'
  );
  const appliedSet = new Set(appliedRows.map((row) => row.filename));
  const newlyApplied: string[] = [];
  for (const file of sqlFiles) {
    if (appliedSet.has(file)) {
      continue;
    }
    const sqlText = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    await tx.exec(sqlText);
    await tx.query('INSERT INTO _nbot_migrations (filename) VALUES ($1)', [file]);
    newlyApplied.push(file);
  }
  return newlyApplied;
}

/**
 * 幂等执行全部增量 SQL 迁移文件，记录已执行版本号至 _nbot_migrations 表。
 */
async function applySqlMigrations(
  ctx: DbContext,
  migrationsDir: string
): Promise<string[]> {
  await ensureMigrationsTable(ctx);
  const sqlFiles = await listMigrationFiles(migrationsDir);
  if (sqlFiles.length === 0) {
    return [];
  }

  const appliedRows = await ctx.query<{ filename: string }>(
    'SELECT filename FROM _nbot_migrations'
  );
  const appliedSet = new Set(appliedRows.map((r) => r.filename));
  const newlyApplied: string[] = [];

  for (const file of sqlFiles) {
    if (appliedSet.has(file)) {
      continue;
    }
    const sqlText = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    // 在单物理连接事务内原子执行迁移 DDL 与版本登记，避免半迁移脏库
    await ctx.withTransaction(async (tx) => {
      await tx.exec(sqlText);
      await tx.query('INSERT INTO _nbot_migrations (filename) VALUES ($1)', [
        file,
      ]);
    });
    newlyApplied.push(file);
  }

  return newlyApplied;
}

/** 使用自定义 Query 在既有事务连接上发送 COPY FROM STDIN 数据块。 */
async function copyFromStdinOnClient(
  client: pg.PoolClient,
  sqlText: string,
  data: string
): Promise<void> {
  const payload = Buffer.from(data, 'utf8');
  await new Promise<void>((resolve, reject) => {
    const query = new pg.Query(sqlText, (error: Error | undefined) => {
      if (error) reject(error);
      else resolve();
    });
    const copyQuery = query as unknown as {
      handleCopyInResponse: (connection: {
        sendCopyFromChunk(chunk: Buffer): void;
        endCopyFrom(): void;
        sendCopyFail(message: string): void;
      }) => void;
    };
    copyQuery.handleCopyInResponse = (connection) => {
      try {
        const chunkSize = 64 * 1024;
        for (let offset = 0; offset < payload.length; offset += chunkSize) {
          connection.sendCopyFromChunk(payload.subarray(offset, offset + chunkSize));
        }
        connection.endCopyFrom();
      } catch {
        try {
          connection.sendCopyFail('copy data failed');
        } catch {
          // 连接已关闭时由查询错误回调收口
        }
      }
    };
    (client.query as unknown as (queryObject: unknown) => void).call(client, query);
  });
}
