-- Code 派发归属、停止确认及恢复封口。历史行保持原值。
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS active_dispatch_client_msg_id VARCHAR(64),
  ADD COLUMN IF NOT EXISTS dispatch_stop_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_stop_ack_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_stop_run_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS legacy_dispatch_fenced_at TIMESTAMPTZ;

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS dispatch_transport_state VARCHAR(16),
  ADD COLUMN IF NOT EXISTS dispatch_reservation_id UUID,
  ADD COLUMN IF NOT EXISTS dispatch_stop_epoch BIGINT,
  ADD COLUMN IF NOT EXISTS dispatch_run_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS dispatch_receipt_store_id UUID,
  ADD COLUMN IF NOT EXISTS dispatch_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS dispatch_close_reason VARCHAR(16);

ALTER TABLE code_send_queue
  ADD COLUMN IF NOT EXISTS lease_transport_state VARCHAR(16),
  ADD COLUMN IF NOT EXISTS lease_mode VARCHAR(16),
  ADD COLUMN IF NOT EXISTS last_receipt_probe_at TIMESTAMPTZ;

ALTER TABLE code_turn_runs
  ADD COLUMN IF NOT EXISTS terminal_seq BIGINT,
  ADD COLUMN IF NOT EXISTS terminal_message_id UUID,
  ADD COLUMN IF NOT EXISTS terminal_processed_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_code_message_dispatch_generation
  ON code_messages (code_session_id, dispatch_seq)
  WHERE dispatch_seq IS NOT NULL AND dispatch_transport_state IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_code_message_dispatch_reservation
  ON code_messages (code_session_id)
  WHERE dispatch_transport_state = 'reserved' AND dispatch_close_reason IS NULL;

CREATE INDEX IF NOT EXISTS idx_code_message_dispatch_reconcile
  ON code_messages (dispatch_changed_at, id)
  WHERE dispatch_close_reason IS NULL
    AND dispatch_transport_state IN ('reserved', 'call_pending', 'invoked', 'not_called');

CREATE INDEX IF NOT EXISTS idx_code_queue_lease_expiry
  ON code_send_queue (last_attempt_at, id)
  WHERE status = 'sending' AND last_attempt_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_code_sessions_stop_unconfirmed
  ON code_sessions (updated_at, id)
  WHERE dispatch_stop_epoch > COALESCE(dispatch_stop_ack_epoch, 0);

CREATE INDEX IF NOT EXISTS idx_code_runs_pending_terminal
  ON code_turn_runs (code_session_id, terminal_seq)
  WHERE terminal_seq IS NOT NULL AND terminal_processed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_code_events_run_replay
  ON code_session_events (code_session_id, run_id, seq)
  WHERE run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_code_events_run_applied_terminal
  ON code_session_events (code_session_id, run_id, seq DESC)
  WHERE run_id IS NOT NULL AND kind IN ('done', 'error')
    AND payload->>'terminalApplied' = 'true';
