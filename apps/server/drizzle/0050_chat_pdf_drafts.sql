-- PDF 原件不入库，草稿只在短期内保存经认证加密的提取文字。
CREATE TABLE chat_pdf_drafts (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  uploader_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name VARCHAR(120) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN
    ('uploading','reading','readable','no_text','unread','cancelled','bound')),
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes BETWEEN 0 AND 5000000),
  page_count SMALLINT CHECK (page_count BETWEEN 1 AND 50),
  truncated BOOLEAN NOT NULL DEFAULT FALSE,
  failure_code VARCHAR(32),
  text_ciphertext BYTEA,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  bound_message_id UUID UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
  CHECK ((state = 'readable') = (text_ciphertext IS NOT NULL)),
  CHECK ((state = 'bound') = (bound_message_id IS NOT NULL)),
  CHECK (expires_at <= created_at + INTERVAL '30 minutes'),
  CHECK (octet_length(display_name) <= 120)
);
CREATE INDEX idx_chat_pdf_expiry ON chat_pdf_drafts(expires_at,id);
CREATE INDEX idx_chat_pdf_scope ON chat_pdf_drafts(conversation_id,uploader_user_id);
ALTER TABLE chat_messages ADD COLUMN pdf_send_draft_id UUID;
CREATE UNIQUE INDEX uq_chat_pdf_bound ON chat_messages(pdf_send_draft_id)
  WHERE pdf_send_draft_id IS NOT NULL;
