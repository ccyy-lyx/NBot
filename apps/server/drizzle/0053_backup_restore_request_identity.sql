-- 0053 只扩展保留的 backup_runs 审计记录：记录客户端恢复请求凭证、主人主体与令牌版本。
-- 三列均可空，旧记录和旧客户端保持全空；非空时必须三列齐全、为 restore 触发且令牌版本为正整数。
ALTER TABLE backup_runs ADD COLUMN request_id UUID DEFAULT NULL;
ALTER TABLE backup_runs ADD COLUMN request_owner_id UUID DEFAULT NULL;
ALTER TABLE backup_runs ADD COLUMN request_owner_token_version INTEGER DEFAULT NULL;
ALTER TABLE backup_runs ADD CONSTRAINT chk_backup_runs_request_identity CHECK (
  (request_id IS NULL AND request_owner_id IS NULL AND request_owner_token_version IS NULL)
  OR (
    request_id IS NOT NULL
    AND request_owner_id IS NOT NULL
    AND request_owner_token_version IS NOT NULL
    AND trigger_type = 'restore'
    AND request_owner_token_version > 0
  )
);
CREATE UNIQUE INDEX uq_backup_runs_request_owner_request
  ON backup_runs(request_owner_id, request_id)
  WHERE request_id IS NOT NULL;
