-- M9 前置迁移：外部代码助手新增 OpenCode（第 7 个），放宽 code_sessions.agent_id 检查约束。
-- 既有库中 0005 迁移创建的是未命名列级 CHECK，PostgreSQL 默认名为 code_sessions_agent_id_check；
-- IF EXISTS 兼容测试库/全新库，随后重建为包含 opencode 的完整枚举。
ALTER TABLE code_sessions DROP CONSTRAINT IF EXISTS code_sessions_agent_id_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_agent_id_check
  CHECK (agent_id IN ('codex', 'claude', 'cursor', 'workbuddy', 'agy', 'dsh', 'opencode'));
