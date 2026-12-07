-- M5 S9 迁移：主力电脑节点、授权项目白名单、Code 会话/消息与内置 coding_flow 状态表（全部仅主人可见）
CREATE TABLE IF NOT EXISTS worker_nodes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  node_key         VARCHAR(64) NOT NULL UNIQUE,
  hostname         VARCHAR(128) NOT NULL,
  platform         VARCHAR(32) NOT NULL,
  online           BOOLEAN NOT NULL DEFAULT FALSE,
  agents_status    JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS authorized_projects (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id   UUID NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  name             VARCHAR(80) NOT NULL,
  abs_path         TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS code_sessions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id            UUID NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  agent_id              VARCHAR(24) NOT NULL CHECK (agent_id IN ('codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh')),
  title                 VARCHAR(120) NOT NULL,
  active_workflow_skill VARCHAR(32) NOT NULL DEFAULT 'auto',
  status                VARCHAR(24) NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'waiting_approval', 'interrupted_offline', 'aborted', 'failed')),
  external_session_ref  VARCHAR(128),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_code_sessions_project_status
  ON code_sessions(project_id, status);

CREATE TABLE IF NOT EXISTS code_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  sender_type      VARCHAR(16) NOT NULL CHECK (sender_type IN ('owner', 'agent', 'system')),
  workflow_skill   VARCHAR(32),
  content          TEXT NOT NULL,
  events_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_msg_id    VARCHAR(64),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_code_messages_session
  ON code_messages(code_session_id, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_code_msg_client
  ON code_messages(code_session_id, client_msg_id)
  WHERE client_msg_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_bundle_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  source_path      TEXT NOT NULL DEFAULT '../AICodingWorkFlow/coding_flow',
  bundle_version   VARCHAR(64) NOT NULL,
  skills_json      JSONB NOT NULL,
  refreshed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
