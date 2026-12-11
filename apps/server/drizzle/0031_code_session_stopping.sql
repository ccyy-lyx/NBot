-- M1 S15：停止请求与确认窗口。
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS stop_requested_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_code_sessions_stopping
  ON code_sessions(stop_requested_at)
  WHERE stop_requested_at IS NOT NULL;
