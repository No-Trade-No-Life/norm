-- 下线公共池机制（`providers.scope = 'pool'`），全站公开语义统一收口为逐型号上架（`provider_models.is_public = 1`）。
--
-- SQLite 执行 DROP COLUMN 前必须先删除引用该列的所有索引：
--   - `providers_scope`（0014_pool_and_affinity.sql）
--   - `providers_serving_pool`（0027 / 0031）
DROP INDEX IF EXISTS providers_scope;
DROP INDEX IF EXISTS providers_serving_pool;
ALTER TABLE providers DROP COLUMN scope;
