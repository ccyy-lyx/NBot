-- M8 会话置顶：按「会话 + 用户」唯一，只影响该用户自己的列表；家人之间互不影响。
CREATE TABLE IF NOT EXISTS conversation_pins (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pinned_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_conversation_pins_user
  ON conversation_pins(user_id, pinned_at DESC);
