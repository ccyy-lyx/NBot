-- 助手定时推送：按北京时间的 5 段 Cron，把生成内容发到指定单聊或群聊。
CREATE TABLE IF NOT EXISTS bot_schedules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id          UUID NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title           VARCHAR(40) NOT NULL DEFAULT '',
  prompt          TEXT NOT NULL,
  cron_expr       VARCHAR(32) NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at     TIMESTAMPTZ,
  created_by      UUID NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_schedules_bot
  ON bot_schedules(bot_id, enabled);
