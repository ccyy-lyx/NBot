CREATE TABLE code_session_context_cache (
  code_session_id UUID PRIMARY KEY REFERENCES code_sessions(id) ON DELETE CASCADE,
  scope_key CHAR(64) NOT NULL,
  settings_key CHAR(64) NOT NULL,
  worker_node_id UUID NOT NULL REFERENCES worker_nodes(id) ON DELETE CASCADE,
  scan_generation BIGINT NOT NULL DEFAULT 0,
  last_scanned_at TIMESTAMPTZ,
  last_failure_code VARCHAR(32),
  last_attempt_at TIMESTAMPTZ,
  snapshot JSONB,
  read_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK ((last_scanned_at IS NULL) = (snapshot IS NULL))
);
CREATE INDEX idx_context_worker ON code_session_context_cache(worker_node_id);
ALTER TABLE code_sessions ADD COLUMN context_session_exclusions JSONB;
ALTER TABLE code_sessions ADD COLUMN context_prefs_revision BIGINT;
ALTER TABLE code_messages ADD COLUMN context_exclusion_snapshot JSONB;
ALTER TABLE code_messages ADD COLUMN context_delivery JSONB;
ALTER TABLE code_send_queue ADD COLUMN context_exclusion_snapshot JSONB;
ALTER TABLE code_send_queue ADD COLUMN context_delivery JSONB;
