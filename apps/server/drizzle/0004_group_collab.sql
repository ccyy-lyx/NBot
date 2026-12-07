-- M4 迁移：多助手可控群聊协作运行表与单群单活跃锁
CREATE TABLE IF NOT EXISTS group_collab_runs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  trigger_msg_id   UUID NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  mode             VARCHAR(8) NOT NULL CHECK (mode IN ('B', 'C')),
  current_round    INTEGER NOT NULL DEFAULT 0,
  max_rounds       INTEGER NOT NULL CHECK (max_rounds BETWEEN 2 AND 15),
  queue_bot_ids    JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           VARCHAR(24) NOT NULL CHECK (status IN ('running', 'completed', 'stopped', 'max_rounds_reached', 'failed')),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at      TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_collab_per_conv
  ON group_collab_runs(conversation_id)
  WHERE status = 'running';
