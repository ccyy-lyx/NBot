-- R3：为已执行过 0035 的旧库补一次可重试的搜索索引创建；
-- 仅对明确批准的能力缺失/权限不足降级，其他错误保留失败。
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS idx_chat_messages_content_trgm
    ON chat_messages USING gin (content gin_trgm_ops);
EXCEPTION
  WHEN SQLSTATE '0A000' OR SQLSTATE '42501' OR SQLSTATE '42704' OR SQLSTATE '58P01' THEN
    NULL;
END $$;
