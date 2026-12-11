-- M1 S22：长输出完整内容引用（文件在 Worker 本地，Hub 只存元数据）。
CREATE TABLE IF NOT EXISTS code_event_artifacts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  event_id         VARCHAR(128) NOT NULL,
  worker_node_id   UUID NOT NULL,
  relative_path    TEXT NOT NULL,
  byte_size        BIGINT NOT NULL DEFAULT 0,
  encoding         VARCHAR(32) NOT NULL DEFAULT 'utf-8',
  is_binary        BOOLEAN NOT NULL DEFAULT FALSE,
  sha256           VARCHAR(64) NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at       TIMESTAMPTZ,
  CONSTRAINT code_event_artifacts_session_event_unique UNIQUE (code_session_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_code_event_artifacts_expires
  ON code_event_artifacts(expires_at);
