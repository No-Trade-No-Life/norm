# 链上出入金（Base 原生 USDC · 不可升级金库）

Norm 的链上资金层（`contracts/src/NormVault.sol` + `src/vault.ts` + `src/relayer-do.ts`）坚持与账本层一致的极简与透明立场：**合约无管理后门、无常驻扫链守护进程、无提现审批、全站验资公开可复算**，并把唯一无法消除的信任例外摆在台面上。

## 1. 信任边界与不可能三角（`WITHDRAW_SIGNER_KEY` 显式例外）

Norm 整体坚持「无特权用户 / 无管理员」立场，但在链上资金结算中，**`WITHDRAW_SIGNER_KEY`（对应合约内不可变的 `SIGNER` 地址）是一个显式声明的特殊例外**：

- **合约层面的约束**：`NormVault` 不包含 `owner`、`guardian`、`pause`、`setSigner`、`adminWithdraw` 或任何代理升级入口，且不设链上出金限速；`USDC`、`SIGNER`、`SWEEPER_INIT_CODE_HASH` 均在构造时写死为 `immutable`。
- **实际信任边界**：`NormVault.withdraw` 仅凭 `SIGNER` 的 EIP-712 支票放款。这意味着从资金控制力看，持有 `WITHDRAW_SIGNER_KEY` 的运行环境能够签发任意金额的提现支票——它与封装上游 API Key 的 `NORM_MASTER_KEY` 处于同一信任层级（依赖开源可复现构建 `/api/v1/attestation`、Cloudflare 运行环境安全与 `/api/v1/funds/reserve` 公开储备对账）。

### 为什么接受这个例外：链上资金的不可能三角

在 AI 中转站场景下，以下三点构成密码学与工程上的**不可能三角**：

1. **极低成本与零摩擦接入**：单 Cloudflare Worker Serverless、消费侧兼容标准 `Authorization: Bearer`（不改客户端/SDK）、支持交易所直充与随时秒提；
2. **每笔推理不上链**：避免为每笔微小的 AI Token 计费支付远超推理本身的链上 Gas 费与延迟；
3. **密码学彻底去托管**：即便服务端完全不可信，合约也能独立判断某用户的精确可提余额并阻止服务端挪用。

三者无法同时成立：

- **若每笔消费上链**：会带来巨额额外 Gas 费，直接破坏 Norm 压低中转边际成本的核心价值。
- **若消费不上链**：链上合约无法获知用户在链下 D1 扣减后的精确可提余额。在系统不可信的前提下，唯一出路是引入用户逐笔签名的支付通道（需要用户对每笔累计消费签字同意）；但此时**用户与系统双方同时不可信**，必须叠加挑战期（退出延迟）、后台 Watchtower 盯盘、本地签名代理（破坏纯 `Bearer` 兼容）以及复杂的跨用户公共池分账机制。
- **复杂度本身就是安全风险**：为防范极小概率的系统级失陷，引入大幅膨胀的链上状态机、限速规则或通道协议，工程维护代价极高，且高复杂度反而容易引入新的合约与结算漏洞。

### Norm 的控险策略：极简合约 + 压低金库存量

与其在合约里堆砌复杂的防盗/限速状态机，Norm 选择把防线放在**限制潜在损失敞口**上：

- **合约保持极简不可升级**：只做 `CREATE2` 归集与 EIP-712 支票兑付，最小化代码面与漏洞概率；
- **全站储备匿名公开**：`/api/v1/funds/reserve` 实时公开全站充值、用户提现、用户正余额合计、欠费缺口、站点可提/已提 Gas 与链上金库余额，任何异常可被外部独立察觉；
- **压低金库总额（路线图）**：鼓励按需小额充值，并在后续迭代中支持**用户自定义自动提现阈值**（定期检查余额，超过阈值即自动触发提现至用户指定地址），避免单个账户与金库中沉淀无法承受的资金损失。

## 2. 不可升级合约结构（`NormVault` / `NormSweeper`）

- **无管理后门**：合约不包含 `owner`、`guardian`、`pause`、`setSigner`、`adminWithdraw` 或任何升级代理入口。
- **全部关键地址不可变**：`USDC`、`SIGNER`、`SWEEPER_INIT_CODE_HASH` 均在 `constructor` 中写死为 `immutable`。若未来需要轮换 `SIGNER` 或升级规则，只能部署新版本合约并公告迁移，旧合约永远按既定字节码运行。
- **单向归集**：每个用户充值地址对应由 `NormVault` 通过 `CREATE2`（`salt = bytes32(normEd25519Pubkey)`）推导的 `NormSweeper` 地址。`NormSweeper` 唯一的方法 `sweep()` 只认 `VAULT` 调用，且资金只能流向 `VAULT`。

## 3. 零扫链充值：无私钥专属地址 + 单调水表

1. **支持交易所直接提币**：每个用户的 Base 充值地址都是标准 `0x...` EVM 地址（确定性 `CREATE2`），无需连接钱包签名，也不需要用户粘贴 TxHash；直接从 Binance / Coinbase / OKX 等交易所选 Base 网络提 USDC 到该地址即可。
2. **单调水表对账（`depositState`）**：
   ```
   cumulative(pubkey) = totalDeposited[pubkey] + USDC.balanceOf(depositAddress(pubkey))
   ```
   - `depositState(bytes32)` 在同一区块快照内同时返回 `(sweptTotal, unsweptBalance)`。
   - 无论 `sweep` 何时发生，两者之和严格单调不减。
   - Worker 收到 `POST /api/v1/funds/sync` 时只需一次 `eth_call`（生产默认 `safe` 区块标签防重组），把差额经 `deposit_watermarks(address, rail)` 乐观锁原子计入 `principals.recharge_nanos` 与 `ledger`，彻底免去 7×24 后台扫链进程。
3. **多链抽象**：`deposit_watermarks` 以 `(address, rail)` 为复合主键（当前为 `base-usdc`）。未来接入 Solana 等其他链路时只需增加新的 `rail`，账户可用余额仍由 `principals.recharge_nanos` 统一汇总。

### 提现到自己的充值地址（自指回流，允许）

把 USDC 提到本账户自己的专属充值地址是允许的，不做拦截：它等价于「钱绕回同一个水池」。
账面自洽——出金时 `withdraw_nanos` 减去净额、代发费计入 `gas_spend_nanos`；回流部分在下次同步时
按水表 `cumulative = totalDeposited[pubkey] + USDC.balanceOf(depositAddress)` 的增量重新入账。
实测：金库归集 $2.00 → 代发 $0.99 回本地址 → 水表从 `2 000 000` 推到 `2 990 000`，用户净支出 $0.01 代发费。

两点读法：

1. `total_recharge_nanos` 记的是「水表累计进账」，**不是外部真实入金**。一次 `$1.00 → $0.99` 的回流会让
   recharge 涨 0.99、withdraw 记 1.00，而外部资金实际只动了 0.01（代发费）。核对资金时用
   `positive_balances_nanos` 与实际链上余额对账，不要用 `total_recharge_nanos` 当入金量。
2. 水表按区块快照读取：提现交易尚未确认时刷新页面会读到旧水表（表现为「没入账」），确认后再同步一次即可。

## 4. 出金：无权限代发中继 + 永久支票自领逃生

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

`BaseRelayerDO` 持有的 `RELAYER_ETH_KEY` 在合约内**没有任何权限**（只付极少量 Base ETH Gas，且可随时热换，不影响合约）。当 `NormVault` 现金余额不足以兑付当前提现时，中继自动从 D1 `deposit_watermarks` 选出未归集余额最大的充值地址，单笔原子调用：

```solidity
NormVault.sweepAndWithdraw(normPubkeys, withdrawId, recipient, amount, signature)
```

同一笔交易内先将未归集资金扫入金库，再立即向用户打款，省去等待两块延迟与额外基础 Gas。

## 5. 站点实收 Gas 提取守恒式与公开验资

Norm 赚取的 Gas 费与用户提现共用同一条 `NormVault.withdraw` 支票路径，合约不单独设置管理员提款方法。站点可提上限由公开可复算的守恒式在 D1 单句 SQL 内原子强制执行：

```
withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
```

- **绝不挪用用户余额**：测试期历史透支产生的负余额账户（`available < 0`）会直接抬高 `Σmax(available, 0)` 相对净流入的占比，从而自动从站点可提 Gas 中扣除欠费缺口。
- **完全透明**：`GET /api/v1/funds/reserve` 匿名公开全站账本聚合数、实时链上 `NormVault` USDC 余额、合约地址与所有站点 Gas 提取记录。

## 6. 主网部署与激活清单

**已部署实例（Base 主网 · Chain ID 8453）**

| 项 | 值 |
| :--- | :--- |
| `NormVault` | `0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8` |
| 部署交易 | `0xed5bc76f4d0e262f56a21cfba030f91cea9b6c1fd63d4c6f67a29e4f1898ccb7` |
| `USDC()` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| `SIGNER()` | `0x4D0844c9f52523c6b8C0867fEB17C5f55C11A22C` |
| `SWEEPER_INIT_CODE_HASH()` | `0xbdea7cd588d706c5cfcf366e457503599c51accdc45c8e223c20ec2387e6aa77` |

部署者 / 代发中继地址：`0x7Df7931B2B96794A7a754E78dF9F22bA2BeB34a4`（合约中无任何权限，可随时热换）。

1. **生成两把独立 EVM 密钥**（切勿混用）：
   - `WITHDRAW_SIGNER_KEY`：支票签发私钥（对应构造时写死为 `immutable` 的 `SIGNER` 地址，平时不需要 ETH；显式信任例外，务必妥善离线备份）。
   - `RELAYER_ETH_KEY`：无权限代发中继私钥（只需充入少量 Base ETH 付 Gas，如 0.003–0.01 ETH，无合约权限，可随时热换）。
2. **编译并部署 `NormVault`**：
   ```bash
   forge test --root contracts -vvv
   USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
   WITHDRAW_SIGNER_ADDRESS=0x<SIGNER地址> \
   forge script script/DeployNormVault.s.sol:DeployNormVault \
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
