-- 上游提供商熔断冷却窗口：
--   - cooldown_until：unix 秒，NULL 或 <= 当前时刻表示健康可参与路由；
--   - cooldown_reason：触发熔断的简短原因摘要（不含请求体或密钥，严守 ZDR）。
-- 两列不建二级索引：稳态选址 0 额外 D1 读/写；触发熔断按主键 UPDATE 严格 1 行写（1,000 纳）。
ALTER TABLE providers ADD COLUMN cooldown_until INTEGER;
ALTER TABLE providers ADD COLUMN cooldown_reason TEXT;
