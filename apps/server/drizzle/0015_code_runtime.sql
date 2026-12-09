-- S1 迁移：原生运行时绑定、持久会话事件、结构化提问、附件与 provider 审批扩展。
-- 只做向前兼容扩展：不删除旧列、不改写历史行行为；历史会话 runtime_kind 默认 acp。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS runtime_kind VARCHAR(32) NOT NULL DEFAULT 'acp',
  ADD COLUMN IF NOT EXISTS runtime_impl VARCHAR(64),
  ADD COLUMN IF NOT EXISTS provider_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS requested_permission_mode VARCHAR(16),
  ADD COLUMN IF NOT EXISTS effective_permission_mode VARCHAR(16);

UPDATE code_sessions
   SET requested_permission_mode = permission_mode
 WHERE requested_permission_mode IS NULL;

ALTER TABLE code_sessions DROP CONSTRAINT IF EXISTS code_sessions_runtime_kind_check;
ALTER TABLE code_sessions
  ADD CONSTRAINT code_sessions_runtime_kind_check
  CHECK (runtime_kind IN ('acp', 'codex-app-server', 'opencode-server', 'cursor-sdk', 'dsh-sdk'));

CREATE INDEX IF NOT EXISTS idx_code_sessions_runtime
  ON code_sessions(runtime_kind, updated_at DESC);

ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE code_approvals
  ADD COLUMN IF NOT EXISTS provider_req_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS provider_option_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS feedback TEXT;

CREATE INDEX IF NOT EXISTS idx_code_approvals_provider_req
  ON code_approvals(provider_req_id);

-- 持久化会话事件：Hub 在事务内为每个会话分配单调游标，event_id 幂等去重。
CREATE TABLE IF NOT EXISTS code_session_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id   UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  seq               BIGINT NOT NULL,
  event_id          VARCHAR(128) NOT NULL,
  kind              VARCHAR(32) NOT NULL,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  run_id            VARCHAR(128),
  provider_item_id  VARCHAR(128),
  parent_id         VARCHAR(128),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_code_session_events_identity UNIQUE (code_session_id, event_id),
  CONSTRAINT uq_code_session_events_seq UNIQUE (code_session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_code_session_events_replay
  ON code_session_events(code_session_id, seq);

-- 结构化提问：保留 provider 请求 ID、原生题目/选项与答复，断线收尾可见。
CREATE TABLE IF NOT EXISTS code_questions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id   UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  req_id            VARCHAR(128) NOT NULL,
  title             TEXT NOT NULL,
  questions_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  response_mode     VARCHAR(16) NOT NULL DEFAULT 'blocking',
  status            VARCHAR(16) NOT NULL DEFAULT 'pending',
  answers_json      JSONB,
  closed_reason     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  answered_at       TIMESTAMPTZ,
  CONSTRAINT uq_code_questions_request UNIQUE (code_session_id, req_id)
);

CREATE INDEX IF NOT EXISTS idx_code_questions_session
  ON code_questions(code_session_id, created_at DESC);
