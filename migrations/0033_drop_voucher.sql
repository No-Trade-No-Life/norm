-- 彻底删除「抵扣券（voucher）」概念：
--
-- Norm 坚持无特权用户 / 无管理员立场，也不做贴钱留客：
--   - 不存在可以凭空发券的管理员角色，也不再向新地址赠送测试额度；
--   - 账本回归五块只增累计数：充值 + 累计供给 − Gas 支出 − 累计消费 − 提现；
--   - 不再区分「可提现 / 不可提现」两类余额，全站只有单一真实价值口径。
--
-- 清理历史测试期残留的 voucher 流水行并收紧 ledger.kind 约束，同时删除 principals.voucher_nanos 列。

CREATE TABLE ledger_new (
  id                    TEXT PRIMARY KEY,
  address               TEXT NOT NULL REFERENCES principals(address) ON DELETE CASCADE,
  kind                  TEXT NOT NULL CHECK (kind IN ('recharge', 'withdraw')),
  amount_nanos          INTEGER NOT NULL,
  available_after_nanos INTEGER NOT NULL,
  created_at            INTEGER NOT NULL
);

INSERT INTO ledger_new (id, address, kind, amount_nanos, available_after_nanos, created_at)
SELECT id, address, kind, amount_nanos, available_after_nanos, created_at
FROM ledger
WHERE kind IN ('recharge', 'withdraw');

DROP TABLE ledger;
ALTER TABLE ledger_new RENAME TO ledger;
CREATE INDEX ledger_address_created ON ledger(address, created_at DESC);

ALTER TABLE principals DROP COLUMN voucher_nanos;
