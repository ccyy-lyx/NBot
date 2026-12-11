-- O7：模型偏好 revision 从 INTEGER 升到 BIGINT，避免 21 亿次保存后无法递增。
-- 只做向前兼容的类型扩展，不重写历史值。
ALTER TABLE code_model_preferences
  ALTER COLUMN revision TYPE BIGINT;
