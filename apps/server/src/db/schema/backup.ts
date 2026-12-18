/**
 * M6 (S12) 异地加密备份 Drizzle Schema 定义（apps/server）
 * 对应迁移文件：apps/server/drizzle/0007_backups.sql
 */
import {
  bigint,
  boolean,
  check,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const backupConfigs = pgTable('backup_configs', {
  id: integer('id').primaryKey(),
  targetType: varchar('target_type', { length: 24 }).notNull(),
  configEnc: text('config_enc').notNull(),
  cronExpr: varchar('cron_expr', { length: 32 }).notNull().default('0 3 * * *'),
  retentionDays: integer('retention_days').notNull().default(14),
  enabled: boolean('enabled').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** 0055：数据代控制记录；原生/逻辑备份均排除，恢复时保留当前值并由 S21 推进新代。 */
export const backupRestoreDataEpoch = pgTable('backup_restore_data_epoch', {
  singleton: boolean('singleton').primaryKey(),
  dataEpoch: uuid('data_epoch').notNull().defaultRandom(),
  generation: bigint('generation', { mode: 'bigint' }).notNull().default(1n),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('backup_restore_data_epoch_singleton_check', sql`${table.singleton}`),
  check('backup_restore_data_epoch_generation_check', sql`${table.generation} > 0`),
]);

export const backupRuns = pgTable('backup_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  triggerType: varchar('trigger_type', { length: 16 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  objectKey: text('object_key'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  sha256Hex: varchar('sha256_hex', { length: 64 }),
  errorDetail: text('error_detail'),
  startedAt: timestamp('started_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // 0053：客户端请求凭证、接纳时的主人主体与令牌版本，三列全空或全非空。
  requestId: uuid('request_id'),
  requestOwnerId: uuid('request_owner_id'),
  requestOwnerTokenVersion: integer('request_owner_token_version'),
}, (table) => [
  check(
    'chk_backup_runs_request_identity',
    sql`(${table.requestId} IS NULL AND ${table.requestOwnerId} IS NULL AND ${table.requestOwnerTokenVersion} IS NULL)
      OR (${table.requestId} IS NOT NULL AND ${table.requestOwnerId} IS NOT NULL
        AND ${table.requestOwnerTokenVersion} IS NOT NULL AND ${table.triggerType} = 'restore'
        AND ${table.requestOwnerTokenVersion} > 0)`
  ),
  uniqueIndex('uq_backup_runs_request_owner_request')
    .on(table.requestOwnerId, table.requestId)
    .where(sql`${table.requestId} IS NOT NULL`),
]);
