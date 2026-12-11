-- 内置工作流 GitHub 手动更新：来源、上游提交、上次检查与失败原因
-- 说明：只追加可空/带默认值的列，旧行默认 builtin；回滚不删除列，保证向前兼容。
ALTER TABLE workflow_bundle_state
  ADD COLUMN IF NOT EXISTS source_kind VARCHAR(16) NOT NULL DEFAULT 'builtin',
  ADD COLUMN IF NOT EXISTS upstream_ref VARCHAR(128),
  ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error TEXT;
