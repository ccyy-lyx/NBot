/**
 * M2 Drizzle 表结构定义（apps/server）
 * 职责：映射模型源、分层路由、多助手、会话、成员关系与聊天消息六张表。
 */
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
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
  avatarId: varchar('avatar_id', { length: 24 }),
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
  pdfSendDraftId: uuid('pdf_send_draft_id'),
  metaJson: jsonb('meta_json').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex('uq_chat_pdf_bound').on(table.pdfSendDraftId).where(sql`${table.pdfSendDraftId} IS NOT NULL`),
]);

const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

/** PDF 草稿仅供当前账号和会话短期使用，已绑定的历史消息独立保存。 */
export const chatPdfDrafts = pgTable('chat_pdf_drafts', {
  id: uuid('id').primaryKey(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  uploaderUserId: uuid('uploader_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  displayName: varchar('display_name', { length: 120 }).notNull(),
  state: varchar('state', { length: 16 }).notNull(),
  sizeBytes: integer('size_bytes').notNull().default(0),
  pageCount: smallint('page_count'),
  truncated: boolean('truncated').notNull().default(false),
  failureCode: varchar('failure_code', { length: 32 }),
  textCiphertext: bytea('text_ciphertext'),
  /** 0054 预留：第 4 步启用的尝试身份与封存标记；旧行双空按旧语义读取。 */
  attemptId: uuid('attempt_id'),
  publicationSealed: boolean('publication_sealed'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  boundMessageId: uuid('bound_message_id').unique().references(() => chatMessages.id, { onDelete: 'cascade' }),
}, (table) => [
  index('idx_chat_pdf_expiry').on(table.expiresAt, table.id),
  index('idx_chat_pdf_scope').on(table.conversationId, table.uploaderUserId),
  check('chat_pdf_drafts_state_check', sql`${table.state} IN ('uploading','reading','readable','no_text','unread','cancelled','bound')`),
  check('chat_pdf_drafts_size_bytes_check', sql`${table.sizeBytes} BETWEEN 0 AND 5000000`),
  check('chat_pdf_drafts_page_count_check', sql`${table.pageCount} BETWEEN 1 AND 50`),
  check('chat_pdf_drafts_check', sql`(${table.state} = 'readable') = (${table.textCiphertext} IS NOT NULL)`),
  check('chat_pdf_drafts_check1', sql`(${table.state} = 'bound') = (${table.boundMessageId} IS NOT NULL)`),
  check('chat_pdf_drafts_check2', sql`${table.expiresAt} <= ${table.createdAt} + INTERVAL '30 minutes'`),
  check('chat_pdf_drafts_display_name_check', sql`octet_length(${table.displayName}) <= 120`),
]);

/** M1 S18：Chat Token 用量账本（一次上游调用一条；不存内容与凭据） */
export const chatUsageLedger = pgTable(
  'chat_usage_ledger',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    requestId: varchar('request_id', { length: 128 }).notNull().unique(),
    retryOf: varchar('retry_of', { length: 128 }),
    providerId: uuid('provider_id'),
    model: varchar('model', { length: 128 }).notNull(),
    userId: uuid('user_id'),
    conversationId: uuid('conversation_id'),
    botId: uuid('bot_id'),
    purpose: varchar('purpose', { length: 32 }).notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cachedInputTokens: integer('cached_input_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    usageKnown: boolean('usage_known').notNull().default(false),
    status: varchar('status', { length: 16 }).notNull().default('success'),
    errorCode: varchar('error_code', { length: 64 }),
    startedAt: timestamp('started_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_usage_user_time').on(table.userId, table.createdAt),
    index('idx_chat_usage_conversation_time').on(
      table.conversationId,
      table.createdAt
    ),
    index('idx_chat_usage_model_time').on(table.model, table.createdAt),
    index('idx_chat_usage_purpose_time').on(table.purpose, table.createdAt),
  ]
);

/** Chat 费用估算：按模型维护多版本参考单价（只新增，不覆盖历史） */
/** B1-4：Chat 技能包（可审阅文本包，按需注入系统提示） */
export const chatSkillPacks = pgTable(
  'chat_skill_packs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 80 }).notNull().unique(),
    description: varchar('description', { length: 240 }).notNull().default(''),
    content: text('content').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    ownerOnly: boolean('owner_only').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_skill_packs_enabled').on(table.enabled, table.updatedAt),
  ]
);

/** B1-4：Chat 工具调用审计（仅预览，完整内容不入库） */
export const chatToolCalls = pgTable(
  'chat_tool_calls',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => chatMessages.id, {
      onDelete: 'set null',
    }),
    serverId: uuid('server_id').references(() => chatMcpServers.id, {
      onDelete: 'set null',
    }),
    serverName: varchar('server_name', { length: 80 }).notNull(),
    toolName: varchar('tool_name', { length: 200 }).notNull(),
    argumentsPreview: jsonb('arguments_preview').notNull().default({}),
    resultPreview: text('result_preview'),
    status: varchar('status', { length: 16 }).notNull(),
    errorCode: varchar('error_code', { length: 64 }),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_tool_calls_conversation').on(
      table.conversationId,
      table.createdAt
    ),
    index('idx_chat_tool_calls_message').on(table.messageId),
  ]
);

/** B1-4：Chat MCP 服务器配置（令牌加密，工具目录缓存） */
export const chatMcpServers = pgTable(
  'chat_mcp_servers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 80 }).notNull().unique(),
    url: text('url').notNull(),
    tokenEnc: text('token_enc'),
    tokenMask: varchar('token_mask', { length: 24 }),
    enabled: boolean('enabled').notNull().default(true),
    ownerOnly: boolean('owner_only').notNull().default(true),
    allowedTools: jsonb('allowed_tools').notNull().default([]),
    allowPrivateNetwork: boolean('allow_private_network')
      .notNull()
      .default(false),
    toolsJson: jsonb('tools_json').notNull().default([]),
    lastProbeAt: timestamp('last_probe_at', { withTimezone: true }),
    lastProbeStatus: varchar('last_probe_status', { length: 16 })
      .notNull()
      .default('never'),
    lastProbeError: text('last_probe_error'),
    createdBy: uuid('created_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_mcp_servers_enabled').on(table.enabled, table.updatedAt),
  ]
);

/** B4-5：生日/纪念日提醒去重；同一天同一日期只发一次 */
export const familyDateReminders = pgTable(
  'family_date_reminders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    profileUserId: uuid('profile_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: varchar('label', { length: 40 }).notNull(),
    dateMd: varchar('date_md', { length: 5 }).notNull(),
    sentOn: date('sent_on').notNull(),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex('family_date_reminders_unique').on(
      table.profileUserId,
      table.label,
      table.dateMd,
      table.sentOn
    ),
    index('idx_family_date_reminders_sent_on').on(table.sentOn),
  ]
);

/** B1-1：Chat 长对话压缩摘要；原始消息仍保留在 chat_messages */
export const chatConversationSummaries = pgTable(
  'chat_conversation_summaries',
  {
    conversationId: uuid('conversation_id')
      .primaryKey()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    summary: text('summary').notNull(),
    coveredUntilMessageId: uuid('covered_until_message_id'),
    coveredUntilCreatedAt: timestamp('covered_until_created_at', {
      withTimezone: true,
    }).notNull(),
    coveredMessageCount: integer('covered_message_count').notNull().default(0),
    model: varchar('model', { length: 128 }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_conversation_summaries_updated').on(table.updatedAt),
  ]
);

export const chatModelPrices = pgTable(
  'chat_model_prices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    model: varchar('model', { length: 128 }).notNull(),
    currency: varchar('currency', { length: 3 }).notNull().default('CNY'),
    inputPerMillion: numeric('input_per_million', {
      precision: 18,
      scale: 6,
    }).notNull(),
    outputPerMillion: numeric('output_per_million', {
      precision: 18,
      scale: 6,
    }).notNull(),
    cachedInputPerMillion: numeric('cached_input_per_million', {
      precision: 18,
      scale: 6,
    }),
    cacheWritePerMillion: numeric('cache_write_per_million', {
      precision: 18,
      scale: 6,
    }),
    effectiveFrom: timestamp('effective_from', { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('idx_chat_model_prices_model_effective').on(
      table.model,
      table.effectiveFrom
    ),
  ]
);
