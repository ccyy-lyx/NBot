-- B1-1：Chat 长对话压缩与中文历史检索
-- summary：按会话保存早期消息摘要；原始 chat_messages 不删除
CREATE TABLE IF NOT EXISTS chat_conversation_summaries (
  conversation_id         UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  summary                 TEXT NOT NULL,
  covered_until_message_id UUID,
  covered_until_created_at TIMESTAMPTZ NOT NULL,
  covered_message_count   INTEGER NOT NULL DEFAULT 0,
  model                   VARCHAR(128),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_conversation_summaries_updated
  ON chat_conversation_summaries(updated_at DESC);

-- 中文检索优先使用 pg_trgm；没有权限或 PGlite 不支持时安全降级为 ILIKE 全表扫描
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS idx_chat_messages_content_trgm
    ON chat_messages USING gin (content gin_trgm_ops);
EXCEPTION
  -- 仅对明确批准的能力缺失/权限不足降级；其他意外错误必须失败以便重试
  WHEN SQLSTATE '0A000' OR SQLSTATE '42501' OR SQLSTATE '42704' OR SQLSTATE '58P01' THEN
    NULL;
END $$;
