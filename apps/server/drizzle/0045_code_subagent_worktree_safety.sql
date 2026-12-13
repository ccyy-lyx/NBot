-- R2：子任务唤醒幂等、隔离基线与保留状态、归档删除防级联误删
-- 只新增可空列/默认值；不修改已执行的 0040。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS worktree_base_path TEXT,
  ADD COLUMN IF NOT EXISTS worktree_keep BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS wake_summary_written_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS wake_delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS wake_client_msg_id VARCHAR(128);

ALTER TABLE code_subagent_runs
  ADD COLUMN IF NOT EXISTS worktree_fallback BOOLEAN NOT NULL DEFAULT FALSE;

-- 子会话血缘不再隐式级联删除：删除归档父会话前必须在事务内逐棵校验。
ALTER TABLE code_sessions
  DROP CONSTRAINT IF EXISTS code_sessions_parent_session_id_fkey;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_parent_session_id_fkey
  FOREIGN KEY (parent_session_id) REFERENCES code_sessions(id) ON DELETE RESTRICT;

ALTER TABLE code_sessions
  DROP CONSTRAINT IF EXISTS code_sessions_root_session_id_fkey;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_root_session_id_fkey
  FOREIGN KEY (root_session_id) REFERENCES code_sessions(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_code_subagent_runs_active
  ON code_subagent_runs(parent_session_id, status)
  WHERE status IN ('queued', 'running', 'waiting_approval', 'waiting_question');
