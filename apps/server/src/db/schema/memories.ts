/**
 * M3 Drizzle 表结构定义（apps/server）
 * 职责：映射三层长期记忆表 memories，供类型安全查询与外键引用。
 */
import { pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users } from './auth.js';
import { bots, chatMessages } from './chat.js';

export const memories = pgTable('memories', {
  id: uuid('id').defaultRandom().primaryKey(),
  tier: varchar('tier', { length: 16 }).notNull(),
  ownerUserId: uuid('owner_user_id').references(() => users.id, {
    onDelete: 'cascade',
  }),
  botId: uuid('bot_id').references(() => bots.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  sourceMessageId: uuid('source_message_id').references(() => chatMessages.id, {
    onDelete: 'set null',
  }),
  createdBy: uuid('created_by').references(() => users.id, {
    onDelete: 'set null',
  }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
