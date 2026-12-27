-- 独立的上游代理节点表：每个用户维护自己的上游代理连接方式（label、AES-256-GCM 密文、脱敏提示与健康观测），
-- 上游提供商通过 providers.proxy_id 外键链接到某条代理节点，多条上游可复用同一节点并共享健康状态与一键换址。
CREATE TABLE upstream_proxies (
  id          TEXT    PRIMARY KEY,
  address     TEXT    NOT NULL REFERENCES principals(address) ON DELETE CASCADE,
  label       TEXT,
  sealed_url  TEXT    NOT NULL,
  proxy_hint  TEXT    NOT NULL,
  status      TEXT,
  error       TEXT,
  checked_at  INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX upstream_proxies_address ON upstream_proxies(address, created_at DESC);

ALTER TABLE providers ADD COLUMN proxy_id TEXT REFERENCES upstream_proxies(id) ON DELETE SET NULL;

-- 零损迁移存量内联代理：保留原 providers.id 作为 upstream_proxies.id，使 AAD（address|id）保持逐字节一致，
-- 无需重新加密即可继续解封，随后把 providers.proxy_id 指向该节点并移除旧内联五列。
INSERT INTO upstream_proxies (
  id, address, label, sealed_url, proxy_hint, status, error, checked_at, created_at, updated_at
)
SELECT
  id,
  address,
  label,
  sealed_proxy,
  proxy_hint,
  proxy_status,
  proxy_error,
  proxy_checked_at,
  created_at,
  COALESCE(proxy_checked_at, created_at)
FROM providers
WHERE sealed_proxy != '' AND revoked_at IS NULL;

UPDATE providers
   SET proxy_id = id
 WHERE sealed_proxy != '' AND revoked_at IS NULL;

ALTER TABLE providers DROP COLUMN sealed_proxy;
ALTER TABLE providers DROP COLUMN proxy_hint;
ALTER TABLE providers DROP COLUMN proxy_status;
ALTER TABLE providers DROP COLUMN proxy_error;
ALTER TABLE providers DROP COLUMN proxy_checked_at;
