/**
 * M1 Drizzle 表结构定义（apps/server）
 * 职责：映射 users、family_invites、user_sessions、member_profiles 四张表，供 Drizzle 类型安全查询与后续外键引用。
 */
import {
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  username: varchar('username', { length: 64 }).notNull().unique(),
  displayName: varchar('display_name', { length: 64 }).notNull(),
  passwordHash: text('password_hash'),
  role: varchar('role', { length: 16 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('active'),
  tokenVersion: integer('token_version').notNull().default(1),
  avatarColor: varchar('avatar_color', { length: 24 }).notNull().default('purple'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const familyInvites = pgTable('family_invites', {
  id: uuid('id').defaultRandom().primaryKey(),
  code: varchar('code', { length: 32 }).notNull().unique(),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  maxUses: integer('max_uses').notNull().default(1),
  usedCount: integer('used_count').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const userSessions = pgTable('user_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  deviceType: varchar('device_type', { length: 16 }).notNull(),
  deviceLabel: varchar('device_label', { length: 80 }).notNull().default(''),
  refreshHash: text('refresh_hash').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const memberProfiles = pgTable('member_profiles', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  nickname: varchar('nickname', { length: 64 }).notNull().default(''),
  dietaryNotes: text('dietary_notes').notNull().default(''),
  preferences: text('preferences').notNull().default(''),
  importantDates: jsonb('important_dates').notNull().default([]),
  habits: text('habits').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
