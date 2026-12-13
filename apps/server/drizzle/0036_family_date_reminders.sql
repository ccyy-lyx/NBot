-- B4-5：生日/纪念日主动提醒去重
CREATE TABLE IF NOT EXISTS family_date_reminders (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label         VARCHAR(40) NOT NULL,
  date_md       VARCHAR(5) NOT NULL,
  sent_on       DATE NOT NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT family_date_reminders_unique UNIQUE (profile_user_id, label, date_md, sent_on)
);

CREATE INDEX IF NOT EXISTS idx_family_date_reminders_sent_on
  ON family_date_reminders(sent_on DESC);
