-- 上游提供商代理健康状态观测字段：
--   - proxy_status：'ok' / 'error' / NULL（未配代理或尚未观测）；
--   - proxy_error：最近一次代理不通的简短原因摘要（截断脱敏，严守 ZDR）；
--   - proxy_checked_at：最近一次代理检查或观测时刻（unix 秒）。
-- 三列均不建二级索引：稳态选址 0 额外 D1 读/写；转发面代理故障与熔断合并在同一次按主键 UPDATE（仍严格 1 行写）。
ALTER TABLE providers ADD COLUMN proxy_status TEXT;
ALTER TABLE providers ADD COLUMN proxy_error TEXT;
ALTER TABLE providers ADD COLUMN proxy_checked_at INTEGER;
