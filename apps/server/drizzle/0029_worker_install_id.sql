-- M1 S11：Worker 安装身份。
-- 允许同一 node_key 保留多条历史安装；新安装用 install_id 区分，不再继承旧授权。
ALTER TABLE worker_nodes
  ADD COLUMN IF NOT EXISTS install_id VARCHAR(64);

-- 旧迁移里 node_key 是 UNIQUE（内联约束通常命名为 worker_nodes_node_key_key）
ALTER TABLE worker_nodes
  DROP CONSTRAINT IF EXISTS worker_nodes_node_key_key;
ALTER TABLE worker_nodes
  DROP CONSTRAINT IF EXISTS worker_nodes_node_key_unique;

CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_nodes_install_id
  ON worker_nodes(install_id)
  WHERE install_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_worker_nodes_node_key
  ON worker_nodes(node_key);
