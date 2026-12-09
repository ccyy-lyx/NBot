-- 模型识图 / 生图测试结果。与 models_json 分开存，避免把原来的模型名数组改成对象。
ALTER TABLE provider_configs
  ADD COLUMN IF NOT EXISTS model_caps_json JSONB NOT NULL DEFAULT '{}'::jsonb;
