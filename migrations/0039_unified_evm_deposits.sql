-- 多链同址统一 EVM 充值（NormDepositRouter）+ 0 费用 CCTP v2 Standard 回流 Base 主金库：
--   - deposit_watermarks 已具备 (address, rail) 复合主键，直接复用（evm-base-usdc / arb-usdc / op-usdc / polygon-usdc）。
--   - cctp_sweeps 追踪源链（Arbitrum / OP / Polygon）批量归集 burn 后、Base Relayer 调 MessageTransmitterV2.receiveMessage
--     足额铸入 Base NormVault 前的在途状态，确保公开验资每微美元严格守恒（无重复计数、无缺口）。

CREATE TABLE cctp_sweeps (
  id              TEXT PRIMARY KEY,
  rail            TEXT NOT NULL,
  source_domain   INTEGER NOT NULL,
  source_chain_id INTEGER NOT NULL,
  amount_usdc_raw INTEGER NOT NULL,
  source_tx_hash  TEXT NOT NULL UNIQUE,
  base_tx_hash    TEXT,
  status          TEXT NOT NULL CHECK (status IN ('burning', 'attesting', 'minting', 'confirmed', 'failed')),
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX cctp_sweeps_status ON cctp_sweeps(status, created_at);
