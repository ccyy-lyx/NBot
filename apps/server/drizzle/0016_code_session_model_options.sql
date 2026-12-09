-- S2 迁移：会话级模型档位（Reasoning / Context / Fast 等）。
-- 只做向前兼容新增：不动历史行，空对象表示“由助手默认值决定”。

ALTER TABLE code_sessions
  ADD COLUMN IF NOT EXISTS model_options JSONB NOT NULL DEFAULT '{}'::jsonb;
