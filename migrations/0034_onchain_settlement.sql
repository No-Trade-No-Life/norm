-- 链上出入金（Base 原生 USDC · CREATE2 无私钥专属地址 + 单调水表 + 无权限代发中继）：
--
--   1. deposit_watermarks：按 (address, rail) 记录每条入金链路已入账的累计最小单位
--      （6 位小数，1 单位 = 1,000 nUSD）与该地址当前未归集余额。未来接入 Solana 等新链路
--      只需新增一个 rail，总余额仍由 principals.recharge_nanos 统一汇总。
--   2. withdrawals：用户提现单（支持 relay 代发直提交易所 与 self 钱包自领），
--      持久化永久 EIP-712 支票，任何时候用户都可取回原始支票在链上自领逃生。
--   3. gas_withdrawals：公开记录站点提取的实收 Gas 费，走同一条支票机制，合约零后门。

CREATE TABLE deposit_watermarks (
  address          TEXT NOT NULL REFERENCES principals(address) ON DELETE CASCADE,
  rail             TEXT NOT NULL,
  synced_usdc_raw  INTEGER NOT NULL DEFAULT 0,
  unswept_usdc_raw INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (address, rail)
) WITHOUT ROWID;

CREATE TABLE withdrawals (
  id              TEXT PRIMARY KEY,
  withdraw_id_hex TEXT NOT NULL UNIQUE,
  address         TEXT NOT NULL REFERENCES principals(address) ON DELETE CASCADE,
  rail            TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('relay', 'self')),
  recipient       TEXT NOT NULL,
  gross_nanos     INTEGER NOT NULL,
  relay_fee_nanos INTEGER NOT NULL,
  net_usdc_raw    INTEGER NOT NULL,
  voucher_sig     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'self_claim', 'failed')),
  tx_hash         TEXT,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX withdrawals_address_created ON withdrawals(address, created_at DESC);

CREATE TABLE gas_withdrawals (
  id              TEXT PRIMARY KEY,
  withdraw_id_hex TEXT NOT NULL UNIQUE,
  requested_by    TEXT NOT NULL,
  rail            TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('relay', 'self')),
  recipient       TEXT NOT NULL,
  amount_nanos    INTEGER NOT NULL,
  net_usdc_raw    INTEGER NOT NULL,
  voucher_sig     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'self_claim', 'failed')),
  tx_hash         TEXT,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
