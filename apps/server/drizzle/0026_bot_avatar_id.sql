-- 内置 3D 机器人头像：仅新增可空列，历史助手保持 NULL 并由前端按名称稳定兜底
ALTER TABLE bots ADD COLUMN IF NOT EXISTS avatar_id VARCHAR(24);
