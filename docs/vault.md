# 链上出入金（Base 原生 USDC · 零特权金库）

Norm 的链上资金层（`contracts/src/NormVault.sol` + `src/vault.ts` + `src/relayer-do.ts`）坚持与账本层相同的立场：**无管理员、无常驻扫链守护进程、无提现审批、全站验资公开可复算**。

## 1. 零特权不可升级合约（`NormVault` / `NormSweeper`）

- **没有任何管理方法**：合约不包含 `owner`、`guardian`、`pause`、`setSigner`、`adminWithdraw` 或任何升级代理入口。
- **全部关键地址不可变**：`USDC`、`SIGNER`、`SWEEPER_INIT_CODE_HASH` 均在 `constructor` 中写死为 `immutable`。若未来需要轮换签名密钥或升级规则，只能部署新版本合约并公告迁移，旧合约永远按既定字节码运行。
- **单向归集**：每个用户充值地址对应由 `NormVault` 通过 `CREATE2`（`salt = bytes32(normEd25519Pubkey)`）推导的 `NormSweeper` 地址。`NormSweeper` 唯一的方法 `sweep()` 只认 `VAULT` 调用，且资金只能流向 `VAULT`。

## 2. 零扫链充值：无私钥专属地址 + 单调水表

1. **支持交易所直接提币**：每个用户的 Base 充值地址都是标准 `0x...` EVM 地址（确定性 `CREATE2`），无需连接钱包签名，也不需要用户粘贴 TxHash；直接从 Binance / Coinbase / OKX 等交易所选 Base 网络提 USDC 到该地址即可。
2. **单调水表对账（`depositState`）**：
   ```
   cumulative(pubkey) = totalDeposited[pubkey] + USDC.balanceOf(depositAddress(pubkey))
   ```
   - `depositState(bytes32)` 在同一区块快照内同时返回 `(sweptTotal, unsweptBalance)`。
   - 无论 `sweep` 何时发生，两者之和严格单调不减。
   - Worker 收到 `POST /api/v1/funds/sync` 时只需一次 `eth_call`（生产默认 `safe` 区块标签防重组），把差额经 `deposit_watermarks(address, rail)` 乐观锁原子计入 `principals.recharge_nanos` 与 `ledger`，彻底免去 7×24 后台扫链进程。
3. **多链抽象**：`deposit_watermarks` 以 `(address, rail)` 为复合主键（当前为 `base-usdc`）。未来接入 Solana 等其他链路时只需增加新的 `rail`，账户可用余额仍由 `principals.recharge_nanos` 统一汇总。

## 3. 出金：无权限代发中继 + 永久支票自领逃生

提现永远不允许透支（即使测试期 `ALLOW_OVERDRAFT = true`，提现仍严格校验 `available_nanos >= amount_nanos`）。

每次提现先在 D1 通过乐观锁扣除余额，再由 `WITHDRAW_SIGNER_KEY` 签发一张 **不设过期时间（无 `deadline`）** 的 EIP-712 支票并持久化至 `withdrawals`：

```
Withdraw(bytes32 withdrawId, address recipient, uint256 amount)
```

提供两种模式：

| 模式 | 适用场景 | 代发费 | 最低额 | 说明 |
|---|---|---|---|---|
| `relay`（代发直提） | 直提回交易所或无 ETH 钱包 | `$0.01`（记入 `gas_spend_nanos`） | `$0.10` | 由同 Worker 内的单实例 `BaseRelayerDO` 串行拿 Nonce 代付 Base ETH Gas 广播上链 |
| `self`（钱包自领） | 自有钱包零手续费领币 / 逃生通道 | `$0` | `$0.01` | 返回完整 EIP-712 支票载荷，用户可随时用任意钱包调用 `NormVault.withdraw(...)` 无许可自领 |

### 原子归集出金（`sweepAndWithdraw`）

`BaseRelayerDO` 持有的 `RELAYER_ETH_KEY` 在合约内**没有任何特权**（只付极少量 Base ETH Gas）。当 `NormVault` 现金余额不足以兑付当前提现时，中继自动从 D1 `deposit_watermarks` 选出未归集余额最大的充值地址，单笔原子调用：

```solidity
NormVault.sweepAndWithdraw(normPubkeys, withdrawId, recipient, amount, signature)
```

同一笔交易内先将未归集资金扫入金库，再立即向用户打款，省去等待两块延迟与额外基础 Gas。

## 4. 站点实收 Gas 提取守恒式与公开验资

Norm 赚取的 Gas 费与用户提现共用同一条 `NormVault.withdraw` 支票路径，合约没有任何管理员提取后门。站点可提上限由公开可复算的守恒式在 D1 单句 SQL 内原子强制执行：

```
withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
```

- **绝不挪用用户余额**：测试期历史透支产生的负余额账户（`available < 0`）会直接抬高 `Σmax(available, 0)` 相对净流入的占比，从而自动从站点可提 Gas 中扣除欠费缺口。
- **完全透明**：`GET /api/v1/funds/reserve` 匿名公开全站账本聚合数、实时链上 `NormVault` USDC 余额、合约地址与所有站点 Gas 提取记录。

## 5. 主网部署与激活清单

1. **生成两把独立 EVM 密钥**（切勿混用）：
   - `WITHDRAW_SIGNER_KEY`：支票签发私钥（对应构造时写死为 `immutable` 的 `SIGNER` 地址，平时不需要 ETH）。
   - `RELAYER_ETH_KEY`：无权限代发中继私钥（只需充入少量 Base ETH 付 Gas，如 0.01 ETH）。
2. **编译并部署 `NormVault`**：
   ```bash
   forge test --root contracts -vvv
   BASE_USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
   WITHDRAW_SIGNER=0x<SIGNER地址> \
   forge script contracts/script/DeployNormVault.s.sol:DeployNormVault \
     --root contracts --rpc-url https://mainnet.base.org \
     --private-key "$DEPLOYER_KEY" --broadcast --verify
   ```
   记录输出的 `NormVault` 地址与 `SWEEPER_INIT_CODE_HASH`。
3. **写入配置与 Secret**：
   - 将 `BASE_VAULT_ADDRESS`、`BASE_SWEEPER_INIT_CODE_HASH`、`BASE_WITHDRAW_SIGNER_ADDRESS` 写入 `wrangler.jsonc` 并通过 PR 上线。
   - 通过 `wrangler secret put` 写入运行期密钥：
     ```bash
     pnpm exec wrangler secret put WITHDRAW_SIGNER_KEY --config wrangler.jsonc
     pnpm exec wrangler secret put RELAYER_ETH_KEY --config wrangler.jsonc
     ```
4. **实测闭环后关闭测试期欠费**：在主网验证一笔小额充值 + 代发提现 + 自领提现无误后，再将 `src/gas.ts` 中的 `ALLOW_OVERDRAFT` 切换为 `false`。
