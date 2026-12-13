-- B2-3 S1：会话级 Git worktree 隔离（创建/合并/清理的持久字段）。
-- 只新增列与索引；历史会话 worktree_status='none'，行为不变。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS worktree_path TEXT,
  ADD COLUMN IF NOT EXISTS worktree_branch VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_base_ref VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_base_branch VARCHAR(128),
  ADD COLUMN IF NOT EXISTS worktree_status VARCHAR(24) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS worktree_error TEXT,
  ADD COLUMN IF NOT EXISTS worktree_last_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_code_sessions_worktree
  ON code_sessions(worktree_status)
  WHERE worktree_status <> 'none';
