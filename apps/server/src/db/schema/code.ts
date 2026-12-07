/**
 * M5 S9 Code 核心表 Drizzle 定义（apps/server）
 * 职责：映射 worker_nodes、authorized_projects、code_sessions、code_messages、workflow_bundle_state 五张表。
 */
import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const workerNodes = pgTable('worker_nodes', {
  id: uuid('id').defaultRandom().primaryKey(),
  nodeKey: varchar('node_key', { length: 64 }).notNull().unique(),
  hostname: varchar('hostname', { length: 128 }).notNull(),
  platform: varchar('platform', { length: 32 }).notNull(),
  online: boolean('online').notNull().default(false),
  agentsStatus: jsonb('agents_status').notNull().default({}),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const authorizedProjects = pgTable('authorized_projects', {
  id: uuid('id').defaultRandom().primaryKey(),
  workerNodeId: uuid('worker_node_id')
    .notNull()
    .references(() => workerNodes.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 80 }).notNull(),
  absPath: text('abs_path').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const codeSessions = pgTable('code_sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => authorizedProjects.id, { onDelete: 'cascade' }),
  agentId: varchar('agent_id', { length: 24 }).notNull(),
  title: varchar('title', { length: 120 }).notNull(),
  activeWorkflowSkill: varchar('active_workflow_skill', { length: 32 })
    .notNull()
    .default('auto'),
  status: varchar('status', { length: 24 }).notNull().default('idle'),
  externalSessionRef: varchar('external_session_ref', { length: 128 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const codeMessages = pgTable('code_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  codeSessionId: uuid('code_session_id')
    .notNull()
    .references(() => codeSessions.id, { onDelete: 'cascade' }),
  senderType: varchar('sender_type', { length: 16 }).notNull(),
  workflowSkill: varchar('workflow_skill', { length: 32 }),
  content: text('content').notNull(),
  eventsJson: jsonb('events_json').notNull().default([]),
  clientMsgId: varchar('client_msg_id', { length: 64 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const workflowBundleState = pgTable('workflow_bundle_state', {
  id: integer('id').primaryKey(),
  sourcePath: text('source_path').notNull().default('../AICodingWorkFlow/coding_flow'),
  bundleVersion: varchar('bundle_version', { length: 64 }).notNull(),
  skillsJson: jsonb('skills_json').notNull(),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).defaultNow().notNull(),
});
