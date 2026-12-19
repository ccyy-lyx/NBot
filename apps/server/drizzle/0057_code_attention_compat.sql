-- 0057 S21 旧端固定检查点、兼容模式标记、会话数据代绑定与有界刷新原意图。
-- 检查点与刷新意图均为派生数据：不进入原生/逻辑备份，恢复换代时清空；
-- 检查点按 (owner_user_id, data_epoch) 每主人每代一行，刷新意图按 intent_id 全局唯一。
-- 可安全重复执行；旧端模式由保护版在观察到旧协议操作后登记，快照仅在受权读取时建立。
CREATE TABLE IF NOT EXISTS code_attention_legacy_checkpoints (
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data_epoch UUID NOT NULL,
  legacy_mode BOOLEAN NOT NULL DEFAULT FALSE,
  revision BIGINT NOT NULL DEFAULT 0,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_until TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  snapshot JSONB,
  snapshot_digest VARCHAR(64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_user_id, data_epoch),
  CONSTRAINT code_attention_legacy_checkpoints_revision_check CHECK (revision >= 0),
  CONSTRAINT code_attention_legacy_checkpoints_snapshot_check CHECK (
    (snapshot IS NULL AND snapshot_digest IS NULL)
    OR (snapshot IS NOT NULL AND snapshot_digest IS NOT NULL
        AND snapshot_digest ~ '^[0-9a-f]{64}$')
  ),
  CONSTRAINT code_attention_legacy_checkpoints_window_check CHECK (
    snapshot IS NULL OR valid_until > published_at
  )
);

CREATE INDEX IF NOT EXISTS idx_attention_legacy_checkpoints_epoch
  ON code_attention_legacy_checkpoints(data_epoch, owner_user_id);

-- 登录会话持久绑定签发时的数据代：恢复换代（含开始切换后回滚）后旧会话不能再续到新代。
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS data_epoch UUID;

-- 新协议同代挂起动作的原意图：绑定同登录、同数据代、同刷新凭据，并约束使用次数与有效窗。
CREATE TABLE IF NOT EXISTS code_attention_refresh_intents (
  intent_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id UUID NOT NULL,
  data_epoch UUID NOT NULL,
  uses INTEGER NOT NULL DEFAULT 1 CHECK (uses >= 1),
  first_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT code_attention_refresh_intents_window_check CHECK (expires_at > first_used_at)
);

CREATE INDEX IF NOT EXISTS idx_attention_refresh_intents_expiry
  ON code_attention_refresh_intents(expires_at);
