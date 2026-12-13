-- B1-4：Chat 技能包（可审阅文本包，按需注入系统提示）
CREATE TABLE IF NOT EXISTS chat_skill_packs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        VARCHAR(80) NOT NULL UNIQUE,
  description VARCHAR(240) NOT NULL DEFAULT '',
  content     TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  owner_only  BOOLEAN NOT NULL DEFAULT TRUE,
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_skill_packs_enabled
  ON chat_skill_packs(enabled, updated_at DESC);
