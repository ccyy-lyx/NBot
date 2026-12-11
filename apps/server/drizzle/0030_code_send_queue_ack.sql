-- M1 S14：发送队列 Worker 回执与重启对账。
ALTER TABLE code_send_queue
  ADD COLUMN IF NOT EXISTS worker_ack_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS run_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE INDEX IF NOT EXISTS idx_code_send_queue_sending
  ON code_send_queue(code_session_id, last_attempt_at)
  WHERE status = 'sending';
