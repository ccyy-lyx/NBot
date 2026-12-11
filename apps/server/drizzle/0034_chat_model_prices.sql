-- Chat 费用估算：按模型维护多版本参考单价（可选功能）。
CREATE TABLE IF NOT EXISTS chat_model_prices (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model                    VARCHAR(128) NOT NULL,
  currency                 VARCHAR(3) NOT NULL DEFAULT 'CNY',
  input_per_million        NUMERIC(18,6) NOT NULL,
  output_per_million       NUMERIC(18,6) NOT NULL,
  cached_input_per_million NUMERIC(18,6),
  cache_write_per_million  NUMERIC(18,6),
  effective_from           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by               UUID,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_model_prices_currency_check CHECK (currency IN ('CNY', 'USD')),
  CONSTRAINT chat_model_prices_non_negative CHECK (
    input_per_million >= 0
    AND output_per_million >= 0
    AND (cached_input_per_million IS NULL OR cached_input_per_million >= 0)
    AND (cache_write_per_million IS NULL OR cache_write_per_million >= 0)
  ),
  CONSTRAINT chat_model_prices_model_effective_unique UNIQUE (model, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_chat_model_prices_model_effective
  ON chat_model_prices(model, effective_from DESC);
