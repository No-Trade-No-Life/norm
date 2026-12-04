-- 买家限价单（BUY LIMIT）：按 (address, model) 设定愿意成交的最高挂牌倍率（基点，100 bps = 1%，10000 = 100% 官方价）。
--
-- 与 `user_trusted_hosts` 同样是用户级交易偏好、只在调用他人/公共池上游时生效（自有上游自转自不受限）：
--   - 未设置（没有行）= 接受任意合法卖单（≤ 10000 bps）；
--   - 已设置 = 选址只匹配挂牌价 ≤ max_rate_bps 的卖单，并在符合条件的卖单里优先撮合最低价；
--   - 无任何卖单低于该限价时返回 `409 buy_limit_exceeded` 并附带当前最低卖价，供用户调整限价。
--
-- WITHOUT ROWID 聚簇表，0 二级索引：转发路径按 (address, model) 主键点查只需 1 次索引检索，
-- 不引入额外的写放大。
CREATE TABLE IF NOT EXISTS user_buy_limits (
  address      TEXT    NOT NULL,
  model        TEXT    NOT NULL,
  max_rate_bps INTEGER NOT NULL CHECK (max_rate_bps >= 1 AND max_rate_bps <= 10000),
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (address, model)
) WITHOUT ROWID;
