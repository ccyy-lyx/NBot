-- Code 会话软归档：归档后从主列表移出，可在「已归档」恢复或永久删除
ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_code_sessions_project_archived
  ON code_sessions (project_id, archived_at);

-- 生命周期审计复用 code_permission_audit，扩展允许的事件类型
ALTER TABLE code_permission_audit
  DROP CONSTRAINT IF EXISTS code_permission_audit_event_type_check;
ALTER TABLE code_permission_audit
  ADD CONSTRAINT code_permission_audit_event_type_check CHECK (event_type IN (
    'approval_created', 'approved_once', 'always_allowed', 'denied', 'rule_revoked',
    'agent_switched', 'permission_changed',
    'code_session.archive', 'code_session.unarchive', 'code_session.delete'
  ));
