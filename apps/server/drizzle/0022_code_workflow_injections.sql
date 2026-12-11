-- 已接入项目的工作流升级清单：按项目记录上次接入版本与 NBot 写入文件的 SHA-256
CREATE TABLE IF NOT EXISTS code_workflow_injections (
  project_id UUID PRIMARY KEY REFERENCES authorized_projects(id) ON DELETE CASCADE,
  bundle_version VARCHAR(64) NOT NULL,
  manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  injected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL
);
