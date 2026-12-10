-- S8 迁移：按「用户 + 助手」保存模型可见性/收藏/排序偏好。
-- 只做向前兼容新增；孤儿模型 ID 保留，模型回归后可恢复偏好。

CREATE TABLE IF NOT EXISTS code_model_preferences (
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id         VARCHAR(24) NOT NULL,
  hidden_models    JSONB NOT NULL DEFAULT '[]'::jsonb,
  favorite_models  JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_order      JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision         INTEGER NOT NULL DEFAULT 1,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_code_model_preferences_user_agent UNIQUE (user_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_code_model_preferences_user
  ON code_model_preferences(user_id, updated_at DESC);
