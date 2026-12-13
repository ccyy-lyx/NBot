-- R1：队列租约标识、轮次与消息绑定、恢复批次号（向前兼容，只加可空列/默认值）
ALTER TABLE code_send_queue
  ADD COLUMN IF NOT EXISTS lease_token VARCHAR(64),
  ADD COLUMN IF NOT EXISTS lease_version BIGINT NOT NULL DEFAULT 0;

-- 运行快照绑定同一条入队消息，防止按时间窗误认回执
ALTER TABLE code_turn_runs
  ADD COLUMN IF NOT EXISTS client_msg_id VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_code_turn_runs_session_msg
  ON code_turn_runs(code_session_id, client_msg_id);

-- 恢复批次：每次中断/认领/放弃递增，用于条件写回，防止双端覆盖
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS recovery_batch BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_code_sessions_recovery_pending
  ON code_sessions(recovery_status)
  WHERE recovery_status = 'pending';
