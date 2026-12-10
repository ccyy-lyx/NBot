-- S2 迁移：会话级模型档位（Reasoning / Context / Fast 等）。
-- 只做向前兼容新增：不动历史行，空对象表示“由助手默认值决定”。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS model_options JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 部分 provider 的 effort 标识可能超过 16 字符；只加宽，不改变历史值。
ALTER TABLE code_sessions
  ALTER COLUMN reasoning_effort TYPE VARCHAR(128);
