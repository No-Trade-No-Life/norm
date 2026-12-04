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
3. **全 EVM 同址统一充值（`NormDepositRouter` + 0 费用 CCTP Standard 回流 Base）**：
   - 通过全 EVM 通用确定性工厂（Nick's Factory `0x4e59b44847b379578588920cA78FbF26c0B4956C`）以相同 `salt` 在 Base / Arbitrum / OP / Polygon 部署零构造参数的 [`contracts/src/NormDepositRouter.sol`](../contracts/src/NormDepositRouter.sol)（配合零参 `NormUniversalSweeper`），使同一用户在所有 EVM 链上拥有**完全一致的同一个 `0x...` 专属充值地址**，彻底杜绝充错链。
   - 用户点击同步（`POST /api/v1/funds/sync`）时，Worker 并行向各启用链发一次 `eth_call` 抄水表（Base / Arbitrum / OP 用 `safe`，Polygon 用 `finalized`）并兼容检查历史旧 Base 地址，确认即入账到统一的 `principals.recharge_nanos`。
   - 后台攒批归集（`≥ $50` 或 Base 缺现时自动触发）：Base 链直接扫入现有 `NormVault`；Arbitrum / OP / Polygon 经 Circle **CCTP v2 Standard Transfer（`minFinalityThreshold = 2000`, `maxFee = 0`）** 销毁后由现有 `BaseRelayerDO` 在 Base 调用 `MessageTransmitterV2.receiveMessage` **0 协议费、100.000000% 足额铸入 `NormVault`**，全站流动性始终统一在 Base 单池。
   - 在途归集通过 `cctp_sweeps` 表公开追踪，储备公式全程微美元守恒：`Vault 实时 USDC + 待归集估算 + 在途 CCTP 归集 = 应有链上 USDC`。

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

提现永远不允许透支（无论 `ALLOW_OVERDRAFT` 取值，提现仍严格校验 `available_nanos >= amount_nanos`）。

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

## 5. EVM 跨链提现（统一流动性 · Circle CCTP v2 + Forwarding Service）

Norm 坚持**统一流动性优先**立场：全站资金始终沉淀在 Base 主网唯一 `NormVault` 池中，不在多链分散备付金、不做人工跨链调拨、也不在任何目标链运维原生 Gas 钱包。

通过新增极简、不可升级、零资金留存的 [`contracts/src/NormCctpRouter.sol`](../contracts/src/NormCctpRouter.sol)（复用现有已部署的 Base `NormVault`，不迁移任何存量资金与充值地址），支持将 Base 统一金库中的 USDC 经 Circle **CCTP v2 + Forwarding Service** 原生销毁并自动铸造到以下 EVM 主流链（仅覆盖 Circle 官方支持原生 USDC + Forwarding 的网络；BSC 无 Circle 原生 USDC 且 CCTP Domain 17 仅支持 USYC，故不纳入）：

| `rail` | 目标链 | Chain ID | CCTP Domain | 目标链原生 USDC |
| :--- | :--- | :---: | :---: | :--- |
| `arb-usdc` | Arbitrum One | `42161` | `3` | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` |
| `op-usdc` | OP Mainnet | `10` | `2` | `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85` |
| `polygon-usdc` | Polygon PoS | `137` | `7` | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` |
| `eth-usdc` | Ethereum | `1` | `0` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| `avax-usdc` | Avalanche C-Chain | `43114` | `1` | `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E` |

### 防抢跑与抗滞留安全模型

1. **参数承诺绑定 `withdrawId`**：签发跨链支票时，`withdrawId = keccak256(abi.encode(CCTP_WITHDRAW_TAG, salt, destinationDomain, mintRecipient, amount, maxFee, minFinalityThreshold, keccak256(hookData)))`，且 EIP-712 支票的 `NormVault` 收款人钉死为 `NormCctpRouter`。任何人在链上改动任意 1 字节跨链参数都会使 `withdrawId` 变化并被 `NormVault` 拒签。
2. **抗直接调用滞留（Anti-Griefing）**：若有人抢跑绕过路由直接调用 `NormVault.withdraw(withdrawId, NormCctpRouter, amount, sig)` 把资金先转进路由合约，`NormCctpRouter` 在发现 `VAULT.used(withdrawId) == true` 且 `!routed[withdrawId]` 时会自行复验同一张 `SIGNER` 支票并直接执行 CCTP burn，彻底杜绝资金滞留。
3. **无许可逃生与零目标链 Gas**：调用 `TokenMessengerV2.depositForBurnWithHook` 时附带 `cctp-forward` hook（Circle 自动代付目标链 Mint Gas）且 `destinationCaller = bytes32(0)`。即便 Circle Forwarding 服务短暂异常，用户仍可凭 Base 销毁交易哈希从 Circle Iris 取回 Attestation 在目标链无许可自领。
4. **账本守恒与 0 加价**：Base 侧仅收原固定 `$0.01` 代发费（`self` 模式 `$0`），完整净额 `burn_usdc_raw` 离库销毁并记入 `withdraw_nanos`，使 Base `NormVault` 储备账目精确到微美元；Circle 协议费与目标链转发费由 Circle 在目标链 Mint 时按实扣减（不超过链上承诺的 `maxFee`），Norm 不加价。

## 6. 站点实收 Gas 提取守恒式与公开验资

Norm 赚取的 Gas 费与用户提现共用同一条 `NormVault.withdraw` 支票路径，合约不单独设置管理员提款方法。站点可提上限由公开可复算的守恒式在 D1 单句 SQL 内原子强制执行：

```
withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
```

- **绝不挪用用户余额**：负余额账户（`available < 0`，来源只有两种：测试期历史透支、以及自转自的 Gas 垫付）会直接抬高 `Σmax(available, 0)` 相对净流入的占比，从而自动从站点可提 Gas 中扣除欠费缺口。
- **完全透明**：`GET /api/v1/funds/reserve` 匿名公开全站账本聚合数、实时链上 `NormVault` USDC 余额、合约地址与所有站点 Gas 提取记录。

## 7. 主网部署与激活清单

**已部署实例（Base 主网 · Chain ID 8453）**

| 项 | 值 |
| :--- | :--- |
| `NormVault` | `0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8` |
| `NormVault` 部署交易 | `0xed5bc76f4d0e262f56a21cfba030f91cea9b6c1fd63d4c6f67a29e4f1898ccb7` |
| `USDC()` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| `SIGNER()` | `0x4D0844c9f52523c6b8C0867fEB17C5f55C11A22C` |
| `SWEEPER_INIT_CODE_HASH()` | `0xbdea7cd588d706c5cfcf366e457503599c51accdc45c8e223c20ec2387e6aa77` |
| `NormCctpRouter` | `0x807B51E26aac32ff7243DD803492F188c072861e` |
| `NormCctpRouter` 部署交易 | `0x33dd0707c7152b9c0503cc238cbaf560ef00ddc17ae5f523e1102f148fe62baf`（Block `64729394`） |
| `TOKEN_MESSENGER()` | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d`（Circle CCTP v2） |
| `NormDepositRouter`（四链同址） | `0x8601f9C5a12C658ac6aBe7fB1c3D37bfbc6CFAca` |
| `NormDepositRouter.SWEEPER_INIT_CODE_HASH` | `0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a` |
| Base (`8453`) 部署交易 | `0x9f35100a096c82e0d555e2b5f167cd41c7ed95db0483338cb1508b5e311aaf76` |
| Arbitrum (`42161`) 部署交易 | `0xcc053ca0a1e0947e4f1ea0ec6ed4137e18f225be1741678430c088cb9946801d` |
| OP Mainnet (`10`) 部署交易 | `0x1c5ca86c4714939565bc4dda6166738d40c66b3e429cc8c135aeb19d8c1e405c` |
| Polygon PoS (`137`) 部署交易 | `0xdf96699a199650769424aedc5e5a07bd217094a80fe662f2a5870bd0a27b1c4c` |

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
4. **部署 `NormCctpRouter` 激活 EVM CCTP v2 跨链提现（复用现有 `NormVault`）**：
   ```bash
   cd contracts
   forge test -vvv
   VAULT_ADDRESS=0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8 \
   TOKEN_MESSENGER_V2_ADDRESS=0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d \
   forge script script/DeployNormCctpRouter.s.sol:DeployNormCctpRouter \
     --rpc-url https://mainnet.base.org \
     --private-key "$DEPLOYER_KEY" --broadcast
   ```
   将部署输出的 `NormCctpRouter` 地址写入 `wrangler.jsonc` 中的 `BASE_CCTP_ROUTER_ADDRESS` 并合并发布即自动激活（无需新增 Secret，也无需在任何目标链充 Gas）。
5. **部署 `NormDepositRouter` 激活四链同址统一 EVM 充值（Base / Arbitrum / OP / Polygon）**：
   ```bash
   cd contracts
   forge test -vvv
   # 在 4 条链上用同一份脚本依次部署（确定性 CREATE2 保证 4 链合约地址完全一致：0x8601f9C5a12C658ac6aBe7fB1c3D37bfbc6CFAca）
   for rpc in \
     https://mainnet.base.org \
     https://arb1.arbitrum.io/rpc \
     https://mainnet.optimism.io \
     https://polygon-bor-rpc.publicnode.com; do
     forge script script/DeployNormDepositRouter.s.sol:DeployNormDepositRouter \
       --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --broadcast
   done
   ```
   将确定性地址写入 `wrangler.jsonc` 中的 `DEPOSIT_ROUTER_ADDRESS`（并确保 `RELAYER_ETH_KEY` 对应地址在 Arbitrum / OP / Polygon 备有少量原生 Gas 币用于攒批归集，如各 \$1–\$2），合并发布即自动激活。
6. **测试期欠费已关闭**：在主网验证一笔小额充值 + 代发提现 + 自领提现无误后，`src/gas.ts` 中的 `ALLOW_OVERDRAFT` 已切为 `false`（正式计费）；测试期留下的负余额账户在下一次充值前会在他人上游上被入口闸门拒绝。唯一保留的垫付是自转自的 Gas（`SELF_HOSTED_GAS_CREDIT_NANOS`，每账户 `$0.01`），它由调用自有上游的 Token 净额为 0 决定，不会替代真实的 Token 消费。
