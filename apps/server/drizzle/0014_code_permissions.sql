-- M9 S1 迁移：会话权限/模型设置、工作区外审批、按工作区「总是允许」规则、审计与 Agent 交接。
-- 历史会话 permission_mode 回填 approval，避免行为突变；新会话 API 默认 full。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS permission_mode VARCHAR(16) NOT NULL DEFAULT 'approval',
  ADD COLUMN IF NOT EXISTS model_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS reasoning_effort VARCHAR(16),
  ADD COLUMN IF NOT EXISTS agent_switched_at TIMESTAMPTZ;

ALTER TABLE code_sessions DROP CONSTRAINT IF EXISTS code_sessions_permission_mode_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_permission_mode_check
  CHECK (permission_mode IN ('full', 'approval', 'readonly'));

ALTER TABLE code_approvals
  ADD COLUMN IF NOT EXISTS scope VARCHAR(16) NOT NULL DEFAULT 'inside',
  ADD COLUMN IF NOT EXISTS permission_mode VARCHAR(16),
  ADD COLUMN IF NOT EXISTS decision_kind VARCHAR(24),
  ADD COLUMN IF NOT EXISTS match_key VARCHAR(128),
  ADD COLUMN IF NOT EXISTS rule_id UUID;

ALTER TABLE code_approvals DROP CONSTRAINT IF EXISTS code_approvals_scope_check;
ALTER TABLE code_approvals
  ADD CONSTRAINT code_approvals_scope_check
  CHECK (scope IN ('inside', 'outside'));

ALTER TABLE code_approvals DROP CONSTRAINT IF EXISTS code_approvals_decision_kind_check;
ALTER TABLE code_approvals
  ADD CONSTRAINT code_approvals_decision_kind_check
  CHECK (decision_kind IS NULL OR decision_kind IN ('once', 'always', 'deny'));

CREATE TABLE IF NOT EXISTS code_permission_rules (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id   UUID NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  project_id       UUID NOT NULL REFERENCES authorized_projects(id) ON DELETE CASCADE,
  action_type      VARCHAR(24) NOT NULL CHECK (action_type IN ('file_write', 'file_delete', 'terminal_exec')),
  match_key        VARCHAR(128) NOT NULL,
  target_path      TEXT,
  command_text     TEXT,
  created_by       UUID NOT NULL REFERENCES users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at     TIMESTAMPTZ,
  use_count        INTEGER NOT NULL DEFAULT 0,
  revoked_at       TIMESTAMPTZ,
  revoked_by       UUID REFERENCES users(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_code_permission_rules_active
  ON code_permission_rules(project_id, match_key)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_code_permission_rules_project
  ON code_permission_rules(project_id, created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'code_approvals_rule_id_fkey'
  ) THEN
    ALTER TABLE code_approvals
      ADD CONSTRAINT code_approvals_rule_id_fkey
      FOREIGN KEY (rule_id) REFERENCES code_permission_rules(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS code_permission_audit (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_node_id   UUID NOT NULL,
  project_id       UUID NOT NULL,
  code_session_id  UUID,
  actor_user_id    UUID NOT NULL,
  event_type       VARCHAR(32) NOT NULL CHECK (event_type IN (
    'approval_created', 'approved_once', 'always_allowed', 'denied', 'rule_revoked',
    'agent_switched', 'permission_changed'
  )),
  action_type      VARCHAR(24),
  target_path      TEXT,
  command_text     TEXT,
  rule_id          UUID,
  metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_code_permission_audit_project
  ON code_permission_audit(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS code_session_handoffs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  from_agent_id    VARCHAR(24) NOT NULL,
  to_agent_id      VARCHAR(24) NOT NULL,
  summary_text     TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_code_session_handoffs_session
  ON code_session_handoffs(code_session_id, created_at DESC);
