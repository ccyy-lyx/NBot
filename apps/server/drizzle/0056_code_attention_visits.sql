-- 0056 收件箱点击访问、固定批次、已显示 K 分块与历史引用。
-- 访问/批次/分块/历史均为可按权威来源重建的派生数据，恢复时从原生/逻辑备份排除并清空。
-- 旧行无需回填；本迁移只新增派生表、约束与索引，可安全重复执行。

CREATE TABLE IF NOT EXISTS code_attention_visits (
  visit_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sid VARCHAR(64) NOT NULL,
  permission_generation BIGINT NOT NULL CHECK (permission_generation > 0),
  data_epoch UUID NOT NULL,
  entry_id UUID NOT NULL,
  entry_seq BIGINT NOT NULL CHECK (entry_seq > 0),
  session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  lower_revision BIGINT NOT NULL DEFAULT 0 CHECK (lower_revision >= 0),
  upper_revision BIGINT NOT NULL CHECK (upper_revision >= lower_revision),
  has_lower_watermark BOOLEAN NOT NULL DEFAULT FALSE,
  queue_state VARCHAR(24) NOT NULL DEFAULT 'queued'
    CHECK (queue_state IN ('queued','scanning','sealed','executing','completed','closed','expired')),
  intake_expires_at TIMESTAMPTZ NOT NULL,
  execution_expires_at TIMESTAMPTZ NOT NULL,
  sealed_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  candidate_digest VARCHAR(64) NOT NULL,
  candidate_count INTEGER NOT NULL CHECK (candidate_count >= 0),
  candidate_chunk_count INTEGER NOT NULL CHECK (candidate_chunk_count >= 0),
  k_received_chunks INTEGER NOT NULL DEFAULT 0 CHECK (k_received_chunks >= 0),
  scan_done BOOLEAN NOT NULL DEFAULT FALSE,
  scan_cursor_bucket SMALLINT NOT NULL DEFAULT 0 CHECK (scan_cursor_bucket IN (0,1)),
  scan_cursor_occurred_at TIMESTAMPTZ,
  scan_cursor_id UUID,
  scanned_count BIGINT NOT NULL DEFAULT 0 CHECK (scanned_count >= 0),
  selected_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  budget_planned BOOLEAN NOT NULL DEFAULT FALSE,
  queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_progress_at TIMESTAMPTZ,
  progress_steps INTEGER NOT NULL DEFAULT 0 CHECK (progress_steps >= 0),
  last_channel SMALLINT,
  lock_wait_ms BIGINT NOT NULL DEFAULT 0 CHECK (lock_wait_ms >= 0),
  lock_wait_count INTEGER NOT NULL DEFAULT 0 CHECK (lock_wait_count >= 0),
  last_lock_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (last_lock_wait_ms >= 0),
  no_progress_count INTEGER NOT NULL DEFAULT 0 CHECK (no_progress_count >= 0),
  pages_used INTEGER NOT NULL DEFAULT 0 CHECK (pages_used >= 0),
  page_budget_total INTEGER NOT NULL DEFAULT 1000 CHECK (page_budget_total > 0),
  pending_total BIGINT NOT NULL DEFAULT 0 CHECK (pending_total >= 0),
  recent_total BIGINT NOT NULL DEFAULT 0 CHECK (recent_total >= 0),
  pending_allowed BIGINT NOT NULL DEFAULT 0 CHECK (pending_allowed >= 0),
  recent_allowed BIGINT NOT NULL DEFAULT 0 CHECK (recent_allowed >= 0),
  pending_scanned BIGINT NOT NULL DEFAULT 0 CHECK (pending_scanned >= 0),
  recent_scanned BIGINT NOT NULL DEFAULT 0 CHECK (recent_scanned >= 0),
  remaining_unconfirmed BIGINT NOT NULL DEFAULT 0 CHECK (remaining_unconfirmed >= 0),
  budget_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT code_attention_visits_entry_unique UNIQUE (owner_user_id, entry_id, entry_seq),
  CONSTRAINT code_attention_visits_execution_window_check CHECK (execution_expires_at > intake_expires_at OR execution_expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_attention_visits_owner_queue
  ON code_attention_visits(owner_user_id, queue_state, created_at, visit_id);
CREATE INDEX IF NOT EXISTS idx_attention_visits_owner_entry
  ON code_attention_visits(owner_user_id, entry_id, entry_seq DESC);
CREATE INDEX IF NOT EXISTS idx_attention_visits_session
  ON code_attention_visits(owner_user_id, session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS code_attention_visit_k_chunks (
  visit_id UUID NOT NULL REFERENCES code_attention_visits(visit_id) ON DELETE CASCADE,
  chunk_no INTEGER NOT NULL CHECK (chunk_no > 0),
  page_proof TEXT NOT NULL,
  digest VARCHAR(64) NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count > 0),
  ordinal_start INTEGER NOT NULL CHECK (ordinal_start >= 0),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (visit_id, chunk_no),
  CONSTRAINT code_attention_visit_k_chunks_unique_digest UNIQUE (visit_id, chunk_no, digest)
);

CREATE TABLE IF NOT EXISTS code_attention_visit_k_items (
  visit_id UUID NOT NULL REFERENCES code_attention_visits(visit_id) ON DELETE CASCADE,
  chunk_no INTEGER NOT NULL,
  kind VARCHAR(24) NOT NULL
    CHECK (kind IN ('approval','question','failed','disconnected','aborted','root_completed')),
  source_id UUID,
  source_event_id UUID NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (visit_id, source_event_id),
  FOREIGN KEY (visit_id, chunk_no) REFERENCES code_attention_visit_k_chunks(visit_id, chunk_no) ON DELETE CASCADE,
  CONSTRAINT code_attention_visit_k_items_identity_check CHECK ((kind IN ('approval','question')) = (source_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_attention_visit_k_items_ordinal
  ON code_attention_visit_k_items(visit_id, ordinal);

CREATE TABLE IF NOT EXISTS code_attention_visit_history_refs (
  reference_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  visit_id UUID NOT NULL REFERENCES code_attention_visits(visit_id) ON DELETE CASCADE,
  kind VARCHAR(24) NOT NULL
    CHECK (kind IN ('approval','question','failed','disconnected','aborted','root_completed')),
  source_id UUID,
  source_event_id UUID NOT NULL,
  sort_at TIMESTAMPTZ NOT NULL,
  sort_tie_id UUID NOT NULL,
  group_options JSONB NOT NULL DEFAULT '{}'::jsonb,
  session_id UUID NOT NULL,
  permission_generation BIGINT NOT NULL,
  read_at TIMESTAMPTZ,
  ignored_at TIMESTAMPTZ,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reference_revision BIGINT NOT NULL CHECK (reference_revision >= 0),
  born_revision BIGINT,
  eligibility_from_revision BIGINT,
  eligibility_changed_revision BIGINT,
  allowed_ignored BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT code_attention_visit_history_refs_unique UNIQUE (visit_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_attention_visit_history_refs_order
  ON code_attention_visit_history_refs(visit_id, kind, sort_at DESC, sort_tie_id DESC);
CREATE INDEX IF NOT EXISTS idx_attention_visit_history_refs_session
  ON code_attention_visit_history_refs(visit_id, session_id, sort_at DESC, sort_tie_id DESC);

CREATE TABLE IF NOT EXISTS code_attention_visit_candidates (
  visit_id UUID NOT NULL REFERENCES code_attention_visits(visit_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  kind VARCHAR(24) NOT NULL
    CHECK (kind IN ('approval','question','failed','disconnected','aborted','root_completed')),
  source_id UUID,
  source_event_id UUID NOT NULL,
  batch_no INTEGER CHECK (batch_no IS NULL OR batch_no > 0),
  born_revision BIGINT,
  eligibility_from_revision BIGINT,
  eligibility_changed_revision BIGINT,
  eligibility_outcome VARCHAR(16) NOT NULL
    CHECK (eligibility_outcome IN ('eligible','outside','ambiguous')),
  from_k BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_ignored BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (visit_id, ordinal),
  CONSTRAINT code_attention_visit_candidates_unique_event UNIQUE (visit_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_attention_visit_candidates_batch
  ON code_attention_visit_candidates(visit_id, batch_no, ordinal);

CREATE TABLE IF NOT EXISTS code_attention_visit_batches (
  visit_id UUID NOT NULL REFERENCES code_attention_visits(visit_id) ON DELETE CASCADE,
  batch_no INTEGER NOT NULL CHECK (batch_no > 0),
  state VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','accepted','executing','committed','cancelled','expired')),
  commit_token_hash VARCHAR(64),
  permit_expires_at TIMESTAMPTZ,
  result_revision BIGINT,
  result_summary JSONB,
  accepted_at TIMESTAMPTZ,
  committed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (visit_id, batch_no)
);
CREATE INDEX IF NOT EXISTS idx_attention_visit_batches_state
  ON code_attention_visit_batches(state, permit_expires_at);

-- 队列观测列：兼容已执行初版 0056 的本地派生库，重复执行安全。
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS budget_planned BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS last_progress_at TIMESTAMPTZ;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS progress_steps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS last_channel SMALLINT;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS lock_wait_ms BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS lock_wait_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS last_lock_wait_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS no_progress_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS pages_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS page_budget_total INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS pending_total BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS recent_total BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS pending_allowed BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS recent_allowed BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS pending_scanned BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS recent_scanned BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS remaining_unconfirmed BIGINT NOT NULL DEFAULT 0;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS budget_exhausted BOOLEAN NOT NULL DEFAULT FALSE;

-- 跨实例公平领取/租约列：数据库事务领取全局最多两条通道，租约过期后可被其他实例回收。
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_instance_id VARCHAR(128);
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_token UUID;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_channel SMALLINT
  CHECK (queue_lease_channel IS NULL OR queue_lease_channel BETWEEN 1 AND 2);
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_lease_expires_at TIMESTAMPTZ;
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_claim_seq BIGINT NOT NULL DEFAULT 0
  CHECK (queue_claim_seq >= 0);
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_last_instance_id VARCHAR(128);
ALTER TABLE code_attention_visits ADD COLUMN IF NOT EXISTS queue_last_claimed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_attention_visits_active_lease
  ON code_attention_visits(queue_lease_expires_at) WHERE queue_lease_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attention_visits_claim_rotation
  ON code_attention_visits(owner_user_id, sid, queue_claim_seq DESC);
