-- B2-1 S1：Code 子智能体会话、父子血缘与子任务运行记录。
-- 只新增列/表；历史会话保持无父子关系，root_session_id 为空时按 id 兼容。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS parent_session_id UUID REFERENCES code_sessions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS root_session_id UUID REFERENCES code_sessions(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS relationship_to_parent VARCHAR(16),
  ADD COLUMN IF NOT EXISTS delegated_from JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 0;

ALTER TABLE code_sessions
  DROP CONSTRAINT IF EXISTS code_sessions_status_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_status_check
  CHECK (status IN ('idle', 'running', 'waiting_approval', 'waiting_subagent',
                    'interrupted_offline', 'aborted', 'failed'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'code_sessions_relationship_to_parent_check'
  ) THEN
    ALTER TABLE code_sessions
      ADD CONSTRAINT code_sessions_relationship_to_parent_check
      CHECK (relationship_to_parent IN ('subagent', 'fork') OR relationship_to_parent IS NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_code_sessions_parent
  ON code_sessions(parent_session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_code_sessions_root
  ON code_sessions(root_session_id, created_at);

CREATE TABLE IF NOT EXISTS code_subagent_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  child_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  parent_run_id     VARCHAR(128),
  child_run_id      VARCHAR(128),
  title             VARCHAR(120) NOT NULL,
  prompt            TEXT NOT NULL,
  status            VARCHAR(24) NOT NULL DEFAULT 'queued',
  permission_mode   VARCHAR(16) NOT NULL DEFAULT 'readonly',
  writable          BOOLEAN NOT NULL DEFAULT FALSE,
  awaited           BOOLEAN NOT NULL DEFAULT TRUE,
  delegated_from    JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary    TEXT,
  error_reason      TEXT,
  idempotency_key   VARCHAR(128) NOT NULL UNIQUE,
  started_at        TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT code_subagent_runs_status_check CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'waiting_question',
               'done', 'failed', 'canceled', 'timeout', 'interrupted_offline')
  )
);

CREATE INDEX IF NOT EXISTS idx_code_subagent_runs_parent
  ON code_subagent_runs(parent_session_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_code_subagent_runs_child
  ON code_subagent_runs(child_session_id, created_at);
