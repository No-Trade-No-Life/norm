-- 现金口径自用透支摊销（方案 A）：
--   1. 将全站负余额亏空快照 D_t 与 24h 净变化 ΔD_t = D_t - D_{t-1} 纳入 gas_epochs 只追加账本；
--   2. overdraft_deficit_nanos 允许为 NULL：历史旧周期保持 NULL 不伪造历史，
--      升级后的首个周期以当前快照锚定基线（ΔD = 0），次日起按现金口径将新增自用垫付白条
--      （ΔD > 0）并入通道 B（read_subsidy_bps）摊销、并在历史欠费充值冲销（ΔD < 0）时自动回吐水库；
--   3. 零二级索引，不增加热路径任何 D1 读写。
ALTER TABLE gas_epochs ADD COLUMN overdraft_deficit_nanos INTEGER;
ALTER TABLE gas_epochs ADD COLUMN overdraft_delta_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN accountable_overdraft_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN cash_direct_gas_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN cash_read_subsidy_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN overdraft_anomaly_clamped INTEGER NOT NULL DEFAULT 0;
