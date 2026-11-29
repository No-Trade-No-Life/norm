-- 用户级信任主机白名单：
--   - 自己添加的上游默认受信任，无需写入此表；
--   - 公共池里的他人上游仅在主机名命中当前用户的白名单时才视为受信任，并参与路由选址与模型目录。
-- WITHOUT ROWID 聚簇表，0 条二级索引：按 (address, host) 点查与按 address 范围查均为 1 次主键检索。
CREATE TABLE IF NOT EXISTS user_trusted_hosts (
  address    TEXT    NOT NULL,
  host       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (address, host)
) WITHOUT ROWID;
