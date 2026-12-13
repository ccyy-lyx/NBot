-- B2-4 S2：原生会话恢复状态与账号校验。
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS recovery_status VARCHAR(24) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS recovery_error TEXT,
  ADD COLUMN IF NOT EXISTS recovery_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovery_account_hash VARCHAR(128);
