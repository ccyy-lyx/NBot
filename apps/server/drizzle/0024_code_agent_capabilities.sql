-- O9（S4–S12）：工作流三模式、联网三态、能力透视、MCP 白名单与审计。
-- 只做向前兼容新增；历史会话默认 nbot / inherit，工作区默认 all。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS workflow_mode VARCHAR(16) NOT NULL DEFAULT 'nbot',
  ADD COLUMN IF NOT EXISTS web_search_mode VARCHAR(16) NOT NULL DEFAULT 'inherit',
  ADD COLUMN IF NOT EXISTS capability_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS workflow_mode VARCHAR(16);

ALTER TABLE code_sessions DROP CONSTRAINT IF EXISTS code_sessions_workflow_mode_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_workflow_mode_check
  CHECK (workflow_mode IN ('nbot', 'native', 'off'));

ALTER TABLE code_sessions DROP CONSTRAINT IF EXISTS code_sessions_web_search_mode_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_web_search_mode_check
  CHECK (web_search_mode IN ('inherit', 'on', 'off'));

ALTER TABLE authorized_projects
  ADD COLUMN IF NOT EXISTS mcp_policy_mode VARCHAR(16) NOT NULL DEFAULT 'all';

ALTER TABLE authorized_projects DROP CONSTRAINT IF EXISTS authorized_projects_mcp_policy_mode_check;
ALTER TABLE authorized_projects
  ADD CONSTRAINT authorized_projects_mcp_policy_mode_check
  CHECK (mcp_policy_mode IN ('all', 'allowlist'));

ALTER TABLE worker_nodes
  ADD COLUMN IF NOT EXISTS mcp_servers JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS code_mcp_server_policies (
  project_id    UUID NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  server_name   VARCHAR(128) NOT NULL,
  mode          VARCHAR(16) NOT NULL DEFAULT 'allow',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, server_name),
  CONSTRAINT code_mcp_server_policies_mode_check CHECK (mode IN ('allow'))
);

CREATE TABLE IF NOT EXISTS code_mcp_audit (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id     UUID REFERENCES code_sessions(id) ON DELETE SET NULL,
  session_title       VARCHAR(120) NOT NULL,
  project_id          UUID REFERENCES authorized_projects(id) ON DELETE SET NULL,
  event_id            VARCHAR(128) NOT NULL,
  server_name         VARCHAR(128) NOT NULL,
  tool_name           VARCHAR(128) NOT NULL,
  risk                VARCHAR(16) NOT NULL DEFAULT 'unknown',
  status              VARCHAR(32) NOT NULL,
  duration_ms         INTEGER,
  arguments_preview   TEXT NOT NULL DEFAULT '',
  result_preview      TEXT NOT NULL DEFAULT '',
  actor_user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT code_mcp_audit_risk_check CHECK (risk IN ('read', 'write', 'unknown')),
  CONSTRAINT code_mcp_audit_status_check CHECK (status IN ('completed', 'failed', 'cancelled')),
  CONSTRAINT code_mcp_audit_event_unique UNIQUE (event_id)
);

CREATE INDEX IF NOT EXISTS idx_code_mcp_audit_created
  ON code_mcp_audit(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_code_mcp_audit_session
  ON code_mcp_audit(code_session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_code_mcp_audit_server
  ON code_mcp_audit(server_name, status, created_at DESC);
