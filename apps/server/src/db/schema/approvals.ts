/**
 * M5 S10 审批与备用提醒通道 Drizzle 表定义（apps/server）
 * 职责：映射 code_approvals（无超时自动批准列）与 notification_channels（端到端加密地址与密钥）。
 */
import {
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { codePermissionRules, codeSessions } from './code.js';

export const codeApprovals = pgTable('code_approvals', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  workerReqId: varchar('worker_req_id', { length: 64 }).notNull().unique(),
  actionType: varchar('action_type', { length: 24 }).notNull(),
  targetPath: text('target_path'),
  diffText: text('diff_text'),
  commandText: text('command_text'),
  status: varchar('status', { length: 24 }).notNull().default('pending'),
  scope: varchar('scope', { length: 16 }).notNull().default('inside'),
  permissionMode: varchar('permission_mode', { length: 16 }),
  decisionKind: varchar('decision_kind', { length: 24 }),
  matchKey: varchar('match_key', { length: 128 }),
  ruleId: uuid('rule_id').references(() => codePermissionRules.id, {
    onDelete: 'set null',
  }),
  /** S3：provider 原始请求/选项与完整选项列表 */
  providerReqId: varchar('provider_req_id', { length: 128 }),
  providerOptionId: varchar('provider_option_id', { length: 128 }),
  optionsJson: jsonb('options_json').notNull().default([]),
  feedback: text('feedback'),
  /** M1 S7：决议下发回执与关闭原因 */
  deliveryStatus: varchar('delivery_status', { length: 16 })
    .notNull()
    .default('pending'),
  receivedAt: timestamp('received_at', { withTimezone: true }),
  closedReason: text('closed_reason'),
  /** M1 S7：MCP 服务/工具来源（仅 MCP 审批存在） */
  mcpServer: varchar('mcp_server', { length: 128 }),
  mcpTool: varchar('mcp_tool', { length: 128 }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const notificationChannels = pgTable('notification_channels', {
  id: uuid('id').defaultRandom().primaryKey(),
  channelType: varchar('channel_type', { length: 24 }).notNull(),
  name: varchar('name', { length: 64 }).notNull(),
  endpointEnc: text('endpoint_enc').notNull(),
  secretEnc: text('secret_enc'),
  enabled: boolean('enabled').notNull().default(true),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
