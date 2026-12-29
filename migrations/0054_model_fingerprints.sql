-- 全站共享的模型指纹探针缓存（公开上架卖单的合成探针结果）。
-- WITHOUT ROWID + 聚簇主键 (model, provider_id)，0 二级索引最省写 Gas，
-- 按 model 前缀查全模型所有卖单直接走主键范围扫描。
CREATE TABLE IF NOT EXISTS model_fingerprints (
  model TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  host TEXT NOT NULL,
  protocol TEXT NOT NULL,
  suite_version TEXT NOT NULL,
  probed_at INTEGER NOT NULL,
  probed_by TEXT NOT NULL,
  status TEXT NOT NULL,
  cost_nanos INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  PRIMARY KEY (model, provider_id)
) WITHOUT ROWID;
