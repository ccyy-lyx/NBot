-- M1 S6/S7：审批撤回、下发回执与 MCP 来源展示。
-- 只做向前兼容扩展；不删除既有审批数据。
ALTER TABLE code_approvals
  DROP CONSTRAINT IF EXISTS code_approvals_status_check;

ALTER TABLE code_approvals
  ADD CONSTRAINT code_approvals_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'aborted', 'withdrawn', 'interrupted_offline'));

ALTER TABLE code_approvals
  ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(16) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_reason TEXT,
  ADD COLUMN IF NOT EXISTS mcp_server VARCHAR(128),
  ADD COLUMN IF NOT EXISTS mcp_tool VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_code_approvals_delivery
  ON code_approvals(code_session_id, delivery_status)
  WHERE status = 'pending';
