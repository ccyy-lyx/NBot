-- 0058 桌面端内置 Worker 设备绑定、首次配对申请与一次性签名挑战。
-- 每个 Hub 独立存储：绑定以 Hub 分配的随机 install_id 为主键，owner 删除时级联清理；
-- 申请以 (owner_id, client_request_id) 唯一登记并绑定原安装公钥指纹，挑战一次消费、60 秒有效。
-- 本迁移只扩展新增表与触发器，可安全重复执行；迁移器按 SQL 文件名记入 _nbot_migrations。

CREATE TABLE IF NOT EXISTS worker_device_bindings (
  install_id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_id UUID UNIQUE REFERENCES worker_nodes(id) ON DELETE SET NULL,
  bound_at TIMESTAMPTZ,
  installation_public_key BYTEA NOT NULL UNIQUE,
  hostname VARCHAR(128) NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  phase TEXT NOT NULL CHECK (phase IN ('pending', 'active', 'revoked')),
  credential_hash BYTEA UNIQUE,
  attempt_id UUID NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_device_bindings_node_bound_check CHECK (node_id IS NULL OR bound_at IS NOT NULL),
  CONSTRAINT worker_device_bindings_public_key_len_check CHECK (octet_length(installation_public_key) = 32),
  CONSTRAINT worker_device_bindings_credential_check CHECK (
    (phase = 'revoked' AND credential_hash IS NULL)
    OR (phase <> 'revoked' AND credential_hash IS NOT NULL AND octet_length(credential_hash) = 32)
  )
);

CREATE INDEX IF NOT EXISTS worker_device_owner_idx
  ON worker_device_bindings(owner_id, install_id);

-- 节点删除导致外键置空时，同一事务内清摘要、升版并写撤销墓碑，永久保留 bound_at 曾绑定事实。
-- 已撤销的墓碑行再次置空保持幂等，不重复升版；同 UUID 节点导回也不会恢复引用。
CREATE OR REPLACE FUNCTION worker_device_bindings_revoke_on_node_detach()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.node_id IS NOT NULL AND NEW.node_id IS NULL AND OLD.phase <> 'revoked' THEN
    NEW.revision := OLD.revision + 1;
    NEW.phase := 'revoked';
    NEW.credential_hash := NULL;
    NEW.changed_at := NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS worker_device_bindings_node_detach ON worker_device_bindings;
CREATE TRIGGER worker_device_bindings_node_detach
  BEFORE UPDATE OF node_id ON worker_device_bindings
  FOR EACH ROW
  WHEN (OLD.node_id IS NOT NULL AND NEW.node_id IS NULL)
  EXECUTE FUNCTION worker_device_bindings_revoke_on_node_detach();

-- 首次配对申请：Hub 先持久登记原申请再发挑战；同一主人与请求键唯一，每个公钥指纹只允许一笔当前申请。
-- 取消墓碑保留原号；唯一后继通过 previous_install_id 指向已取消的原申请，重复确认返回同一后继。
CREATE TABLE IF NOT EXISTS worker_device_pairing_requests (
  install_id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id UUID NOT NULL,
  installation_public_key BYTEA NOT NULL,
  public_key_fingerprint BYTEA NOT NULL,
  attempt_id UUID NOT NULL,
  data_epoch UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'issued', 'cancelled')),
  previous_install_id UUID REFERENCES worker_device_pairing_requests(install_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  CONSTRAINT worker_device_pairing_requests_owner_key UNIQUE (owner_id, client_request_id),
  CONSTRAINT worker_device_pairing_requests_previous_unique UNIQUE (previous_install_id),
  CONSTRAINT worker_device_pairing_requests_public_key_len_check
    CHECK (octet_length(installation_public_key) = 32),
  CONSTRAINT worker_device_pairing_requests_fingerprint_len_check
    CHECK (octet_length(public_key_fingerprint) = 32),
  CONSTRAINT worker_device_pairing_requests_decision_check CHECK (
    (status = 'pending' AND decided_at IS NULL)
    OR (status <> 'pending' AND decided_at IS NOT NULL)
  ),
  CONSTRAINT worker_device_pairing_requests_previous_check
    CHECK (previous_install_id IS NULL OR previous_install_id <> install_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_device_pairing_active_fingerprint
  ON worker_device_pairing_requests(public_key_fingerprint)
  WHERE status <> 'cancelled';

-- 一次性签名挑战：保存 Hub 固定编码的签名原文与上下文，原子核销后不可重放。
-- 过期、取消或版本变化后的旧挑战不再可用；续发只在原申请/原绑定上生成新行。
CREATE TABLE IF NOT EXISTS worker_device_challenges (
  challenge_id UUID PRIMARY KEY,
  install_id UUID NOT NULL REFERENCES worker_device_pairing_requests(install_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sid UUID NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('initial', 'recoverPending', 'repair')),
  nonce BYTEA NOT NULL,
  public_key_fingerprint BYTEA NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  attempt_id UUID NOT NULL,
  context JSONB NOT NULL,
  signing_bytes BYTEA NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_device_challenges_nonce_len_check CHECK (octet_length(nonce) = 32),
  CONSTRAINT worker_device_challenges_fingerprint_len_check
    CHECK (octet_length(public_key_fingerprint) = 32),
  CONSTRAINT worker_device_challenges_window_check CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_worker_device_challenges_install
  ON worker_device_challenges(install_id, purpose, created_at DESC);

-- ===== M2 S6：原输入不可变归属与安装登录代 =====
-- 每安装登录代：按安装号与登录 sid 持久保存单调递增代际；退休代保留墓碑且不可重新登记。
-- 同 sid 自然续期/普通断线重连复用当前代；新登录合规则退休旧代并登记新代（Hub 在安装授权门内完成）。
CREATE TABLE IF NOT EXISTS worker_device_login_generations (
  install_id UUID NOT NULL REFERENCES worker_device_bindings(install_id) ON DELETE CASCADE,
  generation BIGINT NOT NULL CHECK (generation > 0),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sid UUID NOT NULL,
  data_epoch UUID NOT NULL,
  permission_generation TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at TIMESTAMPTZ,
  retired_reason TEXT,
  PRIMARY KEY (install_id, generation),
  CONSTRAINT worker_device_login_generations_install_sid_key UNIQUE (install_id, sid)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_device_login_generations_active
  ON worker_device_login_generations(install_id)
  WHERE retired_at IS NULL;

-- 直发预占（code_messages）与发送队列（code_send_queue）共用同一份原输入归属快照。
-- 0057 遗留行保持全空（旧通道兼容/回退分流由后续迁移口径处理），新输入按目标通道原子写入。
ALTER TABLE code_messages
  ADD COLUMN IF NOT EXISTS origin_data_epoch UUID,
  ADD COLUMN IF NOT EXISTS origin_owner_id UUID,
  ADD COLUMN IF NOT EXISTS origin_sid UUID,
  ADD COLUMN IF NOT EXISTS origin_permission_generation TEXT,
  ADD COLUMN IF NOT EXISTS target_project_id UUID,
  ADD COLUMN IF NOT EXISTS target_node_id UUID,
  ADD COLUMN IF NOT EXISTS target_channel TEXT,
  ADD COLUMN IF NOT EXISTS target_install_id UUID,
  ADD COLUMN IF NOT EXISTS target_revision INTEGER,
  ADD COLUMN IF NOT EXISTS target_desktop_sid UUID,
  ADD COLUMN IF NOT EXISTS target_login_generation BIGINT;

ALTER TABLE code_send_queue
  ADD COLUMN IF NOT EXISTS origin_data_epoch UUID,
  ADD COLUMN IF NOT EXISTS origin_owner_id UUID,
  ADD COLUMN IF NOT EXISTS origin_sid UUID,
  ADD COLUMN IF NOT EXISTS origin_permission_generation TEXT,
  ADD COLUMN IF NOT EXISTS target_project_id UUID,
  ADD COLUMN IF NOT EXISTS target_node_id UUID,
  ADD COLUMN IF NOT EXISTS target_channel TEXT,
  ADD COLUMN IF NOT EXISTS target_install_id UUID,
  ADD COLUMN IF NOT EXISTS target_revision INTEGER,
  ADD COLUMN IF NOT EXISTS target_desktop_sid UUID,
  ADD COLUMN IF NOT EXISTS target_login_generation BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'code_messages_origin_binding_check') THEN
    ALTER TABLE code_messages ADD CONSTRAINT code_messages_origin_binding_check CHECK (
      (target_channel IS NULL AND origin_data_epoch IS NULL AND origin_owner_id IS NULL
        AND origin_sid IS NULL AND origin_permission_generation IS NULL AND target_project_id IS NULL
        AND target_node_id IS NULL AND target_install_id IS NULL AND target_revision IS NULL
        AND target_desktop_sid IS NULL AND target_login_generation IS NULL)
      OR
      (target_channel = 'cli' AND origin_data_epoch IS NOT NULL AND origin_owner_id IS NOT NULL
        AND origin_sid IS NOT NULL AND origin_permission_generation IS NOT NULL AND target_project_id IS NOT NULL
        AND target_node_id IS NOT NULL AND target_install_id IS NULL AND target_revision IS NULL
        AND target_desktop_sid IS NULL AND target_login_generation IS NULL)
      OR
      (target_channel = 'desktop' AND origin_data_epoch IS NOT NULL AND origin_owner_id IS NOT NULL
        AND origin_sid IS NOT NULL AND origin_permission_generation IS NOT NULL AND target_project_id IS NOT NULL
        AND target_node_id IS NOT NULL AND target_install_id IS NOT NULL AND target_revision IS NOT NULL
        AND target_revision > 0 AND target_desktop_sid IS NOT NULL AND target_login_generation IS NOT NULL
        AND target_login_generation > 0)
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'code_send_queue_origin_binding_check') THEN
    ALTER TABLE code_send_queue ADD CONSTRAINT code_send_queue_origin_binding_check CHECK (
      (target_channel IS NULL AND origin_data_epoch IS NULL AND origin_owner_id IS NULL
        AND origin_sid IS NULL AND origin_permission_generation IS NULL AND target_project_id IS NULL
        AND target_node_id IS NULL AND target_install_id IS NULL AND target_revision IS NULL
        AND target_desktop_sid IS NULL AND target_login_generation IS NULL)
      OR
      (target_channel = 'cli' AND origin_data_epoch IS NOT NULL AND origin_owner_id IS NOT NULL
        AND origin_sid IS NOT NULL AND origin_permission_generation IS NOT NULL AND target_project_id IS NOT NULL
        AND target_node_id IS NOT NULL AND target_install_id IS NULL AND target_revision IS NULL
        AND target_desktop_sid IS NULL AND target_login_generation IS NULL)
      OR
      (target_channel = 'desktop' AND origin_data_epoch IS NOT NULL AND origin_owner_id IS NOT NULL
        AND origin_sid IS NOT NULL AND origin_permission_generation IS NOT NULL AND target_project_id IS NOT NULL
        AND target_node_id IS NOT NULL AND target_install_id IS NOT NULL AND target_revision IS NOT NULL
        AND target_revision > 0 AND target_desktop_sid IS NOT NULL AND target_login_generation IS NOT NULL
        AND target_login_generation > 0)
    );
  END IF;
END $$;


-- ===== M2 S9：停工证据一次性挑战与原安装签名的停止回执 =====
-- 停证通道只对当前 active 绑定、当前主人桌面 sid 与原安装公钥开放；挑战一次核销，回执按原输入唯一封口。
CREATE TABLE IF NOT EXISTS worker_device_stop_evidence_challenges (
  challenge_id UUID PRIMARY KEY,
  install_id UUID NOT NULL REFERENCES worker_device_bindings(install_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sid UUID NOT NULL,
  data_epoch UUID NOT NULL,
  receipt_store_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  client_msg_id VARCHAR(64) NOT NULL,
  dispatch_seq BIGINT NOT NULL CHECK (dispatch_seq >= 0),
  run_id VARCHAR(128) NOT NULL,
  stop_epoch BIGINT NOT NULL CHECK (stop_epoch > 0),
  expected_revision INTEGER NOT NULL CHECK (expected_revision > 0),
  nonce BYTEA NOT NULL,
  public_key_fingerprint BYTEA NOT NULL,
  context JSONB NOT NULL,
  signing_bytes BYTEA NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  invalidated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_device_stop_evidence_challenges_nonce_len_check
    CHECK (octet_length(nonce) = 32),
  CONSTRAINT worker_device_stop_evidence_challenges_fingerprint_len_check
    CHECK (octet_length(public_key_fingerprint) = 32),
  CONSTRAINT worker_device_stop_evidence_challenges_window_check
    CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS idx_worker_device_stop_evidence_challenges_install
  ON worker_device_stop_evidence_challenges(install_id, session_id, client_msg_id, created_at DESC);

CREATE TABLE IF NOT EXISTS worker_device_stop_evidence_receipts (
  receipt_id UUID PRIMARY KEY,
  challenge_id UUID NOT NULL UNIQUE
    REFERENCES worker_device_stop_evidence_challenges(challenge_id) ON DELETE RESTRICT,
  install_id UUID NOT NULL REFERENCES worker_device_bindings(install_id) ON DELETE CASCADE,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  client_msg_id VARCHAR(64) NOT NULL,
  dispatch_seq BIGINT NOT NULL CHECK (dispatch_seq >= 0),
  run_id VARCHAR(128) NOT NULL,
  receipt_store_id UUID NOT NULL,
  stop_epoch BIGINT NOT NULL CHECK (stop_epoch > 0),
  stop_watermark BIGINT NOT NULL CHECK (stop_watermark > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('interrupted', 'canceled')),
  evidence_digest BYTEA NOT NULL,
  submitted_sid UUID NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision > 0),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_device_stop_evidence_receipts_input_key
    UNIQUE (session_id, client_msg_id, dispatch_seq),
  CONSTRAINT worker_device_stop_evidence_receipts_digest_len_check
    CHECK (octet_length(evidence_digest) = 32),
  CONSTRAINT worker_device_stop_evidence_receipts_watermark_check
    CHECK (stop_watermark = stop_epoch)
);

CREATE INDEX IF NOT EXISTS idx_worker_device_stop_evidence_receipts_install
  ON worker_device_stop_evidence_receipts(install_id, session_id, client_msg_id);

-- ===== M3 S13：0057 遗留输入迁移分类、防回退封口与台账 =====
-- 原归属缺任一适用字段的未决旧输入持久标记 legacy_unbound；队列行同步写既有终态 canceled，
-- 保留正文、原去重键与执行证据，使保表回退后的 0057 应用领取/扫描/直发去重都无法再命中该键。
ALTER TABLE code_messages ADD COLUMN IF NOT EXISTS legacy_unbound BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE code_send_queue ADD COLUMN IF NOT EXISTS legacy_unbound BOOLEAN NOT NULL DEFAULT FALSE;

-- 迁移分类台账：清楚区分已停（already_stopped）、确认未发（confirmed_unsent）与未确认（unconfirmed）。
-- 恢复后重新派生，不进入逻辑备份清单；原生归档回放后同事务清空并按当前数据重新分类。
CREATE TABLE IF NOT EXISTS worker_device_input_migration_ledger (
  ledger_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_session_id UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  client_msg_id VARCHAR(64) NOT NULL,
  ownership_kind TEXT NOT NULL CHECK (ownership_kind IN ('legacy_unbound', 'owned_stale')),
  classification TEXT NOT NULL CHECK (classification IN ('already_stopped', 'confirmed_unsent', 'unconfirmed')),
  disposition TEXT NOT NULL CHECK (disposition IN ('kept_terminal', 'sealed_canceled', 'sealed_unconfirmed')),
  reason TEXT,
  queue_id UUID,
  previous_queue_status VARCHAR(16),
  queue_status_after VARCHAR(16),
  previous_close_reason VARCHAR(16),
  message_closed BOOLEAN NOT NULL DEFAULT FALSE,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  data_epoch UUID,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT worker_device_input_ledger_input_key UNIQUE (code_session_id, client_msg_id),
  CONSTRAINT worker_device_input_ledger_disp_check CHECK (
    (classification = 'already_stopped' AND disposition IN ('kept_terminal', 'sealed_canceled'))
    OR (classification = 'confirmed_unsent' AND disposition = 'sealed_canceled')
    OR (classification = 'unconfirmed' AND disposition = 'sealed_unconfirmed')
  )
);

CREATE INDEX IF NOT EXISTS idx_worker_device_input_migration_ledger_class
  ON worker_device_input_migration_ledger(classification, ownership_kind, migrated_at);
