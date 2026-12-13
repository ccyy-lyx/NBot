-- B1-4：Chat MCP 服务器配置（令牌加密存储，只回显掩码）
CREATE TABLE IF NOT EXISTS chat_mcp_servers (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  VARCHAR(80) NOT NULL UNIQUE,
  url                   TEXT NOT NULL,
  token_enc             TEXT,
  token_mask            VARCHAR(24),
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  owner_only            BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_tools         JSONB NOT NULL DEFAULT '[]'::jsonb,
  allow_private_network BOOLEAN NOT NULL DEFAULT FALSE,
  tools_json            JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_probe_at         TIMESTAMPTZ,
  last_probe_status     VARCHAR(16) NOT NULL DEFAULT 'never',
  last_probe_error      TEXT,
  created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_mcp_servers_enabled
  ON chat_mcp_servers(enabled, updated_at DESC);
