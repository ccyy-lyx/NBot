-- M2：模型服务商、分层模型路由、多助手、会话、成员与聊天消息表（与 02-NBot-方案设计.md §6.1 对齐）
CREATE TABLE IF NOT EXISTS provider_configs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(64) NOT NULL,
  kind            VARCHAR(24) NOT NULL CHECK (kind IN ('openai_compat', 'siliconflow_asr', 'anthropic_compat')),
  base_url        TEXT NOT NULL,
  api_key_enc     TEXT NOT NULL,
  api_key_mask    VARCHAR(32) NOT NULL,
  models_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS model_routes (
  purpose         VARCHAR(32) PRIMARY KEY CHECK (purpose IN ('chat_default', 'memory_extract', 'asr_voice')),
  provider_id     UUID NOT NULL REFERENCES provider_configs(id),
  model_name      VARCHAR(128) NOT NULL,
  extra_params    JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(64) NOT NULL,
  role_desc       VARCHAR(160) NOT NULL DEFAULT '',
  avatar_color    VARCHAR(24) NOT NULL DEFAULT 'teal',
  system_prompt   TEXT NOT NULL,
  visibility      VARCHAR(16) NOT NULL CHECK (visibility IN ('owner_only', 'family_shared')),
  provider_id     UUID REFERENCES provider_configs(id),
  model_name      VARCHAR(128),
  capabilities    JSONB NOT NULL DEFAULT '{}'::jsonb,
  archived_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                VARCHAR(16) NOT NULL CHECK (kind IN ('dm', 'group')),
  title               VARCHAR(80) NOT NULL,
  created_by          UUID NOT NULL REFERENCES users(id),
  group_mode          VARCHAR(8) NOT NULL DEFAULT 'A' CHECK (group_mode IN ('A', 'B', 'C')),
  coordinator_bot_id  UUID REFERENCES bots(id),
  max_rounds          INTEGER NOT NULL DEFAULT 5 CHECK (max_rounds BETWEEN 2 AND 15),
  archived_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversation_members (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  member_type      VARCHAR(8) NOT NULL CHECK (member_type IN ('user', 'bot')),
  user_id          UUID REFERENCES users(id) ON DELETE CASCADE,
  bot_id           UUID REFERENCES bots(id) ON DELETE CASCADE,
  joined_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((member_type = 'user' AND user_id IS NOT NULL AND bot_id IS NULL)
      OR (member_type = 'bot'  AND bot_id IS NOT NULL  AND user_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conv_user
  ON conversation_members(conversation_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_conv_bot
  ON conversation_members(conversation_id, bot_id) WHERE bot_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_type      VARCHAR(8) NOT NULL CHECK (sender_type IN ('user', 'bot', 'system')),
  sender_user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  sender_bot_id    UUID REFERENCES bots(id) ON DELETE SET NULL,
  content          TEXT NOT NULL,
  mentions_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_msg_id    VARCHAR(64),
  meta_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_time
  ON chat_messages(conversation_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_msg_client
  ON chat_messages(conversation_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
