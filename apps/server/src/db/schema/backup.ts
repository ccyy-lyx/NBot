/**
 * M6 (S12) 异地加密备份 Drizzle Schema 定义（apps/server）
 * 对应迁移文件：apps/server/drizzle/0007_backups.sql
 */
import {
  bigint,
  boolean,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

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
});
