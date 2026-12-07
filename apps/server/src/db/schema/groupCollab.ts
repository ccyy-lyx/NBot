/**
 * M4 群聊协作运行 Drizzle 表定义（apps/server）
 * 职责：映射 group_collab_runs 表，支撑单群单活跃锁与模式 B/C 轮次审计。
 */
import {
  integer,
  jsonb,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { chatMessages, conversations } from './chat.js';

export const groupCollabRuns = pgTable('group_collab_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  triggerMsgId: uuid('trigger_msg_id')
    .notNull()
    .references(() => chatMessages.id, { onDelete: 'cascade' }),
  mode: varchar('mode', { length: 8 }).notNull(),
  currentRound: integer('current_round').notNull().default(0),
  maxRounds: integer('max_rounds').notNull(),
  queueBotIds: jsonb('queue_bot_ids').notNull().default([]),
  status: varchar('status', { length: 24 }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});
