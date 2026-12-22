-- 0055 收件箱数据代、权限代控制记录与逐来源顺序证据列。
-- 控制记录均从原生/逻辑备份排除并在恢复时保留当前值；旧行只补所属数据代，不倒填出生/资格证据。
-- 本迁移可安全重复执行（恢复旧归档时在事务内补齐缺失迁移时当前控制记录保持不变）。

CREATE TABLE IF NOT EXISTS backup_restore_data_epoch (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  data_epoch UUID NOT NULL DEFAULT gen_random_uuid(),
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO backup_restore_data_epoch (singleton) VALUES (TRUE)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS code_attention_permission_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO code_attention_permission_state (singleton) VALUES (TRUE)
ON CONFLICT (singleton) DO NOTHING;

ALTER TABLE code_attention_events ADD COLUMN IF NOT EXISTS data_epoch UUID;
ALTER TABLE code_attention_events ADD COLUMN IF NOT EXISTS born_revision BIGINT;
ALTER TABLE code_attention_events ADD COLUMN IF NOT EXISTS eligibility_from_revision BIGINT;
ALTER TABLE code_attention_events ADD COLUMN IF NOT EXISTS eligibility_changed_revision BIGINT;

-- 迁移前已存在的行只证明属于当前代，不伪造顺序证据。
UPDATE code_attention_events
SET data_epoch = (SELECT data_epoch FROM backup_restore_data_epoch WHERE singleton)
WHERE data_epoch IS NULL;
