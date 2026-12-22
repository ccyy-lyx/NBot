-- 0054 收件箱分组缓存与 PDF 决议预留列。
-- 两张派生表均可从权威收件箱来源与账号状态重建；草稿两列仅预留，旧行保持双空。

CREATE TABLE code_attention_group_cache_meta (
  owner_user_id UUID PRIMARY KEY REFERENCES code_attention_owner_state(owner_user_id) ON DELETE CASCADE,
  source_revision BIGINT NOT NULL DEFAULT 0,
  generation BIGINT NOT NULL DEFAULT 0,
  dirty BOOLEAN NOT NULL DEFAULT TRUE,
  recent_unread_count BIGINT NOT NULL DEFAULT 0,
  valid_until TIMESTAMPTZ,
  CONSTRAINT code_attention_group_cache_meta_source_revision_check CHECK (source_revision >= 0),
  CONSTRAINT code_attention_group_cache_meta_generation_check CHECK (generation >= 0),
  CONSTRAINT code_attention_group_cache_meta_recent_unread_count_check CHECK (recent_unread_count >= 0)
);

CREATE TABLE code_attention_recent_groups (
  owner_user_id UUID NOT NULL REFERENCES code_attention_group_cache_meta(owner_user_id) ON DELETE CASCADE,
  anchor_id UUID NOT NULL,
  code_session_id UUID NOT NULL,
  kind VARCHAR(24) NOT NULL,
  first_at TIMESTAMPTZ NOT NULL,
  last_at TIMESTAMPTZ NOT NULL,
  source_count BIGINT NOT NULL,
  unread_count BIGINT NOT NULL,
  generation BIGINT NOT NULL,
  PRIMARY KEY (owner_user_id, anchor_id),
  CONSTRAINT code_attention_recent_groups_kind_check CHECK (kind IN ('failed','disconnected','aborted','root_completed')),
  CONSTRAINT code_attention_recent_groups_first_at_check CHECK (first_at <= last_at),
  CONSTRAINT code_attention_recent_groups_source_count_check CHECK (source_count > 0),
  CONSTRAINT code_attention_recent_groups_unread_count_check CHECK (unread_count >= 0 AND unread_count <= source_count),
  CONSTRAINT code_attention_recent_groups_generation_check CHECK (generation >= 0)
);

CREATE INDEX idx_attention_groups_recent
  ON code_attention_recent_groups(owner_user_id, last_at DESC, anchor_id DESC);
CREATE INDEX idx_attention_groups_session_recent
  ON code_attention_recent_groups(owner_user_id, code_session_id, last_at DESC, anchor_id DESC);
CREATE INDEX idx_attention_groups_search
  ON code_attention_recent_groups(owner_user_id, code_session_id, kind, first_at, anchor_id);

CREATE INDEX idx_attention_recent_source
  ON code_attention_events(owner_user_id, code_session_id, kind, occurred_at, id)
  WHERE settled_at IS NULL AND ignored_at IS NULL
    AND kind IN ('failed','disconnected','aborted','root_completed');

-- 待办与已忽略视图各自按主人与时间顺序限量读取的最小索引；由执行计划实测确认需要补齐。
CREATE INDEX idx_attention_pending_owner
  ON code_attention_events(owner_user_id, occurred_at DESC, id DESC)
  WHERE settled_at IS NULL AND kind IN ('approval','question');
CREATE INDEX idx_attention_ignored_owner
  ON code_attention_events(owner_user_id, occurred_at DESC, id DESC)
  WHERE settled_at IS NULL AND ignored_at IS NOT NULL;

ALTER TABLE chat_pdf_drafts ADD COLUMN attempt_id UUID DEFAULT NULL;
ALTER TABLE chat_pdf_drafts ADD COLUMN publication_sealed BOOLEAN DEFAULT NULL;
