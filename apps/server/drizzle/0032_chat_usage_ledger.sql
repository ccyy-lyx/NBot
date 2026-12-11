-- M1 S18：Chat Token 用量账本。
CREATE TABLE IF NOT EXISTS chat_usage_ledger (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id            VARCHAR(128) NOT NULL UNIQUE,
  retry_of              VARCHAR(128),
  provider_id           UUID,
  model                 VARCHAR(128) NOT NULL,
  user_id               UUID,
  conversation_id       UUID,
  bot_id                UUID,
  purpose               VARCHAR(32) NOT NULL,
  input_tokens          INTEGER,
  output_tokens         INTEGER,
  cached_input_tokens   INTEGER,
  cache_write_tokens    INTEGER,
  usage_known           BOOLEAN NOT NULL DEFAULT FALSE,
  status                VARCHAR(16) NOT NULL DEFAULT 'success',
  error_code            VARCHAR(64),
  started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_usage_user_time
  ON chat_usage_ledger(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_usage_conversation_time
  ON chat_usage_ledger(conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_usage_model_time
  ON chat_usage_ledger(model, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_usage_purpose_time
  ON chat_usage_ledger(purpose, created_at DESC);
