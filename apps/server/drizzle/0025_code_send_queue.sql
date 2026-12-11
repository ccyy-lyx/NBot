-- O10：Code 运行中发送的 Hub 持久队列。
-- 只存待发送内容与幂等键；真正派活仍复用现有 sendCodeMessage / code.run_turn。
CREATE TABLE IF NOT EXISTS code_send_queue (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id   UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  client_msg_id     VARCHAR(64) NOT NULL,
  content           TEXT NOT NULL,
  workflow_skill    VARCHAR(32) NOT NULL DEFAULT 'auto',
  attachments       JSONB NOT NULL DEFAULT '[]'::jsonb,
  status            VARCHAR(16) NOT NULL DEFAULT 'queued',
  position          INTEGER NOT NULL DEFAULT 1,
  error             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT code_send_queue_status_check CHECK (status IN ('queued', 'sending', 'sent', 'canceled')),
  CONSTRAINT code_send_queue_session_client_unique UNIQUE (code_session_id, client_msg_id)
);

CREATE INDEX IF NOT EXISTS idx_code_send_queue_session
  ON code_send_queue(code_session_id, position, created_at);
