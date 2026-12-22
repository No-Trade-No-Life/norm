-- 1. 通道 B（只读公共摊销）升级为按直接 Gas 等比乘数分摊（dual_channel_reservoir_pi_v2）：
--    - 保留历史 Epoch 行与旧列（read_subsidy_nanos / read_ff_nanos / inferences_ewma）只追加不篡改；
--    - 新增 v2 等比乘数与直接 Gas 基数列：
--        * algorithm_version: 标识该行由 v1（按次固定 nUSD）还是 v2（按 DirectGas 等比 bps）产出；
--        * read_subsidy_bps: 公共摊销基点（10,000 bps = +100%，如 1500 = ×1.1500）；
--        * read_ff_bps: 通道 B 前馈 EWMA（bps）；
--        * direct_gas_ewma_nanos: 日直接 Gas 基数 EWMA（纳美元）；
--        * billed_direct_gas_nanos: 本窗口推理直接 Gas 总额（纳美元，不含通道 B 摊销）。
ALTER TABLE gas_epochs ADD COLUMN algorithm_version TEXT NOT NULL DEFAULT 'dual_channel_reservoir_pi_v1';
ALTER TABLE gas_epochs ADD COLUMN read_subsidy_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN read_ff_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN direct_gas_ewma_nanos INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gas_epochs ADD COLUMN billed_direct_gas_nanos INTEGER NOT NULL DEFAULT 0;

-- 2. 消除 D1 每日 ~6.6M 行全表扫（0 额外 D1 写行、0 额外 Gas）：
--    - principals.request_count：在结算同一条主键 UPDATE principals 中 +1（非索引列，0 额外写行），
--      让 GET /api/v1/stats 从扫整张 requests 表（50k+ 行）降为读 principals（~100 行，-99.8%）；
--    - principals.external_earn_count：仅在跨用户 Token 入账同一条 UPDATE principals 中 +1，
--      让 GET /api/v1/me 对纯自用/自转自账户彻底跳过无索引的 WHERE provider_user = ? 全表扫。
ALTER TABLE principals ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE principals ADD COLUMN external_earn_count INTEGER NOT NULL DEFAULT 0;

UPDATE principals
   SET request_count = (
         SELECT COUNT(*) FROM requests r WHERE r.address = principals.address
       ),
       external_earn_count = (
         SELECT COUNT(*)
           FROM requests r
          WHERE r.provider_user = principals.address
            AND r.address <> principals.address
            AND r.token_billed_nanos > 0
       );
