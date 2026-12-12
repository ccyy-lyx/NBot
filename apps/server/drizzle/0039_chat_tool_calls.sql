-- B1-4 S5：Chat 工具调用审计（预览脱敏并截断，完整内容不入库）
CREATE TABLE IF NOT EXISTS chat_tool_calls (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id   UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id        UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
  server_id         UUID REFERENCES chat_mcp_servers(id) ON DELETE SET NULL,
  server_name       VARCHAR(80) NOT NULL,
  tool_name         VARCHAR(200) NOT NULL,
  arguments_preview JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_preview    TEXT,
  status            VARCHAR(16) NOT NULL,
  error_code        VARCHAR(64),
  duration_ms       INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_tool_calls_conversation
  ON chat_tool_calls(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_tool_calls_message
  ON chat_tool_calls(message_id);
