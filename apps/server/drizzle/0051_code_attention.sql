CREATE TABLE code_attention_meta (
  singleton BOOLEAN PRIMARY KEY CHECK (singleton),
  forward_from TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO code_attention_meta(singleton) VALUES (TRUE);
CREATE TABLE code_attention_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  kind VARCHAR(24) NOT NULL CHECK (kind IN
    ('approval','question','failed','disconnected','aborted','root_completed')),
  source_key VARCHAR(160) NOT NULL,
  source_id UUID,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  ignored_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  settled_reason VARCHAR(32),
  UNIQUE (owner_user_id,code_session_id,source_key),
  CHECK ((settled_at IS NULL) = (settled_reason IS NULL)),
  CHECK ((kind IN ('approval','question')) = (source_id IS NOT NULL))
);
CREATE INDEX idx_attention_active ON code_attention_events(owner_user_id,occurred_at DESC,id)
  WHERE settled_at IS NULL;
CREATE INDEX idx_attention_active_session ON code_attention_events(code_session_id,kind,occurred_at,id)
  WHERE settled_at IS NULL;
CREATE INDEX idx_attention_session ON code_attention_events(code_session_id);
CREATE TABLE code_attention_owner_state (
  owner_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  quiet BOOLEAN NOT NULL DEFAULT FALSE,
  revision BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE code_sessions
  ADD COLUMN attention_archived_through_at TIMESTAMPTZ,
  ADD COLUMN attention_resolved_through_seq BIGINT,
  ADD COLUMN attention_resolved_through_at TIMESTAMPTZ;
