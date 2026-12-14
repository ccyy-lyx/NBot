-- Hub 发送时登记会话世代，保留历史输入和运行快照的兼容路径。
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS dispatch_seq BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS active_dispatch_seq BIGINT;

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS dispatch_seq BIGINT;

ALTER TABLE code_turn_runs
  ADD COLUMN IF NOT EXISTS dispatch_seq BIGINT;
