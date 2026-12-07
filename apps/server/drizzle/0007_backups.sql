-- =====================================================================
-- M6 (S12) 异地加密备份配置与执行记录表（仅主人可见）
-- =====================================================================

CREATE TABLE IF NOT EXISTS backup_configs (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  target_type     VARCHAR(24) NOT NULL CHECK (target_type IN ('s3_r2', 'webdav')),
  config_enc      TEXT NOT NULL,
  cron_expr       VARCHAR(32) NOT NULL DEFAULT '0 3 * * *',
  retention_days  INTEGER NOT NULL DEFAULT 14 CHECK (retention_days BETWEEN 1 AND 365),
  enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS backup_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_type    VARCHAR(16) NOT NULL CHECK (trigger_type IN ('scheduled', 'manual', 'restore')),
  status          VARCHAR(16) NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  object_key      TEXT,
  size_bytes      BIGINT,
  sha256_hex      VARCHAR(64),
  error_detail    TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_backup_runs_started
  ON backup_runs(started_at DESC);
