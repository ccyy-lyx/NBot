-- M7 多会话与裸模型：会话级模型绑定、标题来源，以及家人可用的裸模型白名单。
ALTER TABLE provider_configs
  ADD COLUMN IF NOT EXISTS family_models_json JSONB NOT NULL DEFAULT '[]';

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS provider_id UUID REFERENCES provider_configs(id) ON DELETE SET NULL;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS model_name VARCHAR(128);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS title_source VARCHAR(8) NOT NULL DEFAULT 'auto';

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS title_generated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_provider
  ON conversations(provider_id);

-- 旧单聊的标题是助手名，升级后保留原名，不再被首条消息自动覆盖
UPDATE conversations SET title_source = 'manual' WHERE kind = 'dm';
