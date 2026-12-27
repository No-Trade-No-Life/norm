-- 自有上游选址优先级：整数，数值越大越优先，默认 0，支持负数（如纯兜底渠道设为 -10）。
-- 仅作用于同一账户的自有上游选址（公开市场仍只按最低价撮合）；同档继续沿用粘性与 rendezvous 均摊。
-- 不建二级索引：稳态选址仅多读 1 列整数，0 额外索引写开销。
ALTER TABLE providers ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
