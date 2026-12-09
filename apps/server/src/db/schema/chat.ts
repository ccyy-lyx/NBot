/**
 * M2 Drizzle 表结构定义（apps/server）
 * 职责：映射模型源、分层路由、多助手、会话、成员关系与聊天消息六张表。
 */
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './auth.js';

export const providerConfigs = pgTable('provider_configs', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 64 }).notNull(),
  kind: varchar('kind', { length: 24 }).notNull(),
  baseUrl: text('base_url').notNull(),
  apiKeyEnc: text('api_key_enc').notNull(),
  apiKeyMask: varchar('api_key_mask', { length: 32 }).notNull(),
  modelsJson: jsonb('models_json').notNull().default([]),
  modelCapsJson: jsonb('model_caps_json').notNull().default({}),
  familyModelsJson: jsonb('family_models_json').notNull().default([]),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const modelRoutes = pgTable('model_routes', {
  purpose: varchar('purpose', { length: 32 }).primaryKey(),
  providerId: uuid('provider_id')
    .notNull()
    .references(() => providerConfigs.id),
  modelName: varchar('model_name', { length: 128 }).notNull(),
  extraParams: jsonb('extra_params').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bots = pgTable('bots', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 64 }).notNull(),
  roleDesc: varchar('role_desc', { length: 160 }).notNull().default(''),
  avatarColor: varchar('avatar_color', { length: 24 }).notNull().default('teal'),
  systemPrompt: text('system_prompt').notNull(),
  visibility: varchar('visibility', { length: 16 }).notNull(),
  providerId: uuid('provider_id').references(() => providerConfigs.id),
  modelName: varchar('model_name', { length: 128 }),
  capabilities: jsonb('capabilities').notNull().default({}),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const conversations = pgTable('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  kind: varchar('kind', { length: 16 }).notNull(),
  title: varchar('title', { length: 80 }).notNull(),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  groupMode: varchar('group_mode', { length: 8 }).notNull().default('A'),
  coordinatorBotId: uuid('coordinator_bot_id').references(() => bots.id),
  maxRounds: integer('max_rounds').notNull().default(5),
  providerId: uuid('provider_id').references(() => providerConfigs.id, {
    onDelete: 'set null',
  }),
  modelName: varchar('model_name', { length: 128 }),
  titleSource: varchar('title_source', { length: 8 }).notNull().default('auto'),
  titleGeneratedAt: timestamp('title_generated_at', { withTimezone: true }),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index('idx_conversations_provider').on(table.providerId),
]);

export const conversationMembers = pgTable('conversation_members', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  memberType: varchar('member_type', { length: 8 }).notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  botId: uuid('bot_id').references(() => bots.id, { onDelete: 'cascade' }),
  joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
});

/** 会话置顶：按「会话 + 用户」唯一，只影响该用户自己的列表 */
export const conversationPins = pgTable(
  'conversation_pins',
  {
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pinnedAt: timestamp('pinned_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.userId] }),
    index('idx_conversation_pins_user').on(table.userId, table.pinnedAt),
  ]
);

export const chatMessages = pgTable('chat_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  senderType: varchar('sender_type', { length: 8 }).notNull(),
  senderUserId: uuid('sender_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  senderBotId: uuid('sender_bot_id').references(() => bots.id, {
    onDelete: 'set null',
  }),
  content: text('content').notNull(),
  mentionsJson: jsonb('mentions_json').notNull().default([]),
  clientMsgId: varchar('client_msg_id', { length: 64 }),
  metaJson: jsonb('meta_json').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
