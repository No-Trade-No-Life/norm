-- 补全项目级 Cloudflare 物理观测真值与完整账单对账列：
--   - cf_d1_storage_bytes: D1 主库存储峰值字节（d1StorageAdaptiveGroups.max.databaseSizeBytes）
--   - cf_ae_writes: Workers Analytics Engine 写入数据点数（norm_requests 窗口内写入点数）
--   - cf_ae_reads: Workers Analytics Engine SQL 读取查询次数（NULL 表示 Cloudflare 项目级 API 尚未公开）
--   - cf_log_events: Workers Logs 事件条数（logs.workersLogs, scriptName='norm'）
--   - billed_gas_total_nanos: 窗口内 Norm 账单实收 Gas 总额（SUM(gas_billed_nanos)）
--   - billed_ae_write_nanos: 窗口内推理账单已收 AE 写入费（billed_inferences × 250 纳）
ALTER TABLE gas_epochs ADD COLUMN cf_d1_storage_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN cf_ae_writes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN cf_ae_reads INTEGER;
ALTER TABLE gas_epochs ADD COLUMN cf_log_events INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN billed_gas_total_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN billed_ae_write_nanos INTEGER NOT NULL DEFAULT 0;
