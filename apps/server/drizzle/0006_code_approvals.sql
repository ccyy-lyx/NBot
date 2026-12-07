-- M5 S10 迁移：敏感操作永久暂停审批表（刻意不设自动放行过期字段）与可选备用外部提醒通道表
CREATE TABLE IF NOT EXISTS code_approvals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id  UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  worker_req_id    VARCHAR(64) NOT NULL UNIQUE,
  action_type      VARCHAR(24) NOT NULL CHECK (action_type IN ('file_write', 'file_delete', 'terminal_exec')),
  target_path      TEXT,
  diff_text        TEXT,
  command_text     TEXT,
  status           VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'aborted', 'interrupted_offline')),
  -- 严格落实红线 3 / D-06 永久等待铁律：绝不设 expires_at 自动批准字段
  decided_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_code_approvals_pending
  ON code_approvals(code_session_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS notification_channels (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_type     VARCHAR(24) NOT NULL CHECK (channel_type IN ('ntfy', 'feishu_webhook', 'wecom_webhook', 'generic_webhook')),
  name             VARCHAR(64) NOT NULL,
  endpoint_enc     TEXT NOT NULL,
  secret_enc       TEXT,
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  last_error       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
