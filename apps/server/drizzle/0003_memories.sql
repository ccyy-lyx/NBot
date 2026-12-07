-- M3：三层长期家人记忆表（与 02-NBot-方案设计.md §6.1 完全对齐）
CREATE TABLE IF NOT EXISTS memories (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tier              VARCHAR(16) NOT NULL CHECK (tier IN ('private', 'shared', 'bot')),
  owner_user_id     UUID REFERENCES users(id) ON DELETE CASCADE,
  bot_id            UUID REFERENCES bots(id) ON DELETE CASCADE,
  content           TEXT NOT NULL,
  source_message_id UUID REFERENCES chat_messages(id) ON DELETE SET NULL,
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  deleted_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((tier = 'private' AND owner_user_id IS NOT NULL AND bot_id IS NULL)
      OR (tier = 'shared'  AND owner_user_id IS NULL     AND bot_id IS NULL)
      OR (tier = 'bot'     AND bot_id IS NOT NULL        AND owner_user_id IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_memories_tier_user
  ON memories(tier, owner_user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memories_tier_bot
  ON memories(tier, bot_id) WHERE deleted_at IS NULL;
