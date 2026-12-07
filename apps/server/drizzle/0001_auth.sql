-- M1：账号、家庭邀请码、设备会话与成员基础档案表（与 02-NBot-方案设计.md §6.1 对齐）
CREATE TABLE IF NOT EXISTS users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username        VARCHAR(64) NOT NULL UNIQUE,
  display_name    VARCHAR(64) NOT NULL,
  password_hash   TEXT,
  role            VARCHAR(16) NOT NULL CHECK (role IN ('owner', 'family')),
  status          VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'removed')),
  token_version   INTEGER NOT NULL DEFAULT 1,
  avatar_color    VARCHAR(24) NOT NULL DEFAULT 'purple',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_single_owner
  ON users(role) WHERE role = 'owner';

CREATE TABLE IF NOT EXISTS family_invites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            VARCHAR(32) NOT NULL UNIQUE,
  created_by      UUID NOT NULL REFERENCES users(id),
  max_uses        INTEGER NOT NULL DEFAULT 1,
  used_count      INTEGER NOT NULL DEFAULT 0,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (used_count >= 0 AND used_count <= max_uses)
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_type     VARCHAR(16) NOT NULL CHECK (device_type IN ('web', 'desktop', 'android')),
  device_label    VARCHAR(80) NOT NULL DEFAULT '',
  refresh_hash    TEXT NOT NULL,
  revoked_at      TIMESTAMPTZ,
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user
  ON user_sessions(user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS member_profiles (
  user_id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  nickname         VARCHAR(64) NOT NULL DEFAULT '',
  dietary_notes    TEXT NOT NULL DEFAULT '',
  preferences      TEXT NOT NULL DEFAULT '',
  important_dates  JSONB NOT NULL DEFAULT '[]'::jsonb,
  habits           TEXT NOT NULL DEFAULT '',
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
