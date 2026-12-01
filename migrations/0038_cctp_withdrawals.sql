-- EVM CCTP v2 跨链提现扩展（Base 统一流动性金库 -> 目标 EVM 链原生 USDC）：
--   - 所有资金仍统一沉淀在 Base NormVault，0 流动性割裂、0 人工跨链调拨、0 目标链 Gas 运维。
--   - 新增列仅在跨链提现（rail != 'base-usdc'）时填充，已有 Base 直提记录全部为 NULL，完全兼容。

ALTER TABLE withdrawals ADD COLUMN cctp_salt_hex TEXT;
ALTER TABLE withdrawals ADD COLUMN cctp_dest_domain INTEGER;
ALTER TABLE withdrawals ADD COLUMN cctp_max_fee_raw INTEGER;
ALTER TABLE withdrawals ADD COLUMN cctp_min_finality INTEGER;
ALTER TABLE withdrawals ADD COLUMN cctp_hook_data TEXT;
ALTER TABLE withdrawals ADD COLUMN cctp_dest_tx_hash TEXT;
ALTER TABLE withdrawals ADD COLUMN cctp_forward_state TEXT;
