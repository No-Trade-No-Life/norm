-- 下游消费者（Consumer Key）策略：让一把钥匙可以被暂停、过期、限预算、限上游范围与型号范围。
--
-- 全部默认宽松，100% 兼容存量密钥：升级后行为一字不变（启用、永不过期、无预算上限、
-- 自有与市场都允许、不限倍率、全部型号）。
--
-- 新列刻意不建任何二级索引：结算时
--   UPDATE consumers SET spent_nanos = spent_nanos + ? WHERE id = ?
-- 必须严格 1 行写（按主键命中，且 spent_nanos / budget_nanos / enabled 等新列都不在索引里）。
ALTER TABLE consumers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE consumers ADD COLUMN expires_at INTEGER;
ALTER TABLE consumers ADD COLUMN budget_nanos INTEGER;
ALTER TABLE consumers ADD COLUMN spent_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE consumers ADD COLUMN allow_own_providers INTEGER NOT NULL DEFAULT 1;
ALTER TABLE consumers ADD COLUMN allow_market INTEGER NOT NULL DEFAULT 1;
ALTER TABLE consumers ADD COLUMN max_rate_bps INTEGER;
ALTER TABLE consumers ADD COLUMN models_mode TEXT NOT NULL DEFAULT 'all' CHECK (models_mode IN ('all', 'allowlist'));

-- 型号白名单：`models_mode = 'allowlist'` 时这把钥匙能调的型号集合。
-- WITHOUT ROWID 聚簇表、0 二级索引：转发面按 (consumer_id, model) 主键点查 1 行，
-- 管理面按 consumer_id 前缀扫也走同一棵 B 树，不引入任何额外写放大。
CREATE TABLE IF NOT EXISTS consumer_models (
  consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
  model       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (consumer_id, model)
) WITHOUT ROWID;
