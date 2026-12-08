-- 聚合联网搜索配置。API Key 以 AES-256-GCM 密文放在 config_json 里，接口只回掩码。
CREATE TABLE IF NOT EXISTS search_settings (
  id          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO search_settings (id, config_json)
VALUES (1, '{}'::jsonb)
ON CONFLICT (id) DO NOTHING;
