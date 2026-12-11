-- M1 S2：运行轮次快照，供断线续跑/重连对账。
-- 只新增表与可空列，回滚不删除数据。
CREATE TABLE IF NOT EXISTS code_turn_runs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  worker_node_id   UUID NOT NULL,
  run_id           VARCHAR(128) NOT NULL,
  status           VARCHAR(24) NOT NULL DEFAULT 'running',
  last_seq         BIGINT NOT NULL DEFAULT 0,
  current_tool     TEXT,
  error_reason     TEXT,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at         TIMESTAMPTZ,
  CONSTRAINT code_turn_runs_session_run_unique UNIQUE (code_session_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_code_turn_runs_session
  ON code_turn_runs(code_session_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_code_turn_runs_status
  ON code_turn_runs(status);

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS active_run_id VARCHAR(128);
