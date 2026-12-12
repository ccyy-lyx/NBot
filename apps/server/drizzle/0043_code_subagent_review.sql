-- B2-6 S1：子智能体角色与 reviewer 结论。
ALTER TABLE code_subagent_runs
  ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'worker',
  ADD COLUMN IF NOT EXISTS verdict VARCHAR(16),
  ADD COLUMN IF NOT EXISTS review_of_session_id UUID REFERENCES code_sessions(id) ON DELETE SET NULL;
