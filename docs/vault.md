# 链上出入金（独立 BaseVault · Base 原生 USDC）

Norm 的链上资金层采用独立开源 USDC 出入金基础设施 **[BaseVault](https://github.com/zccz14/BaseVault)**（生产实例：`https://norm-vault.ntnl.io`），自身 Worker 仅保留账本记账、单调水表同步、幂等提现编排与公开验资接口（`src/basevault-client.ts` + `src/vault.ts` + `src/routes/vault.ts`），**不再内嵌 Solidity 合约、链上私钥或 `BaseRelayerDO` Durable Object**。

核心立场与账本层保持一致：**无常驻扫链守护进程、无提现审批、全站验资公开可复算**，并把唯一无法消除的信任例外摆在台面上。

## 1. 信任边界与不可能三角（`WITHDRAW_SIGNER_KEY` 显式例外）

Norm 整体坚持「无特权用户 / 无管理员」立场，但在链上资金结算中，BaseVault 持有的 **`WITHDRAW_SIGNER_KEY`（对应 `BaseVault.signer` 热签票地址）是一个显式声明的特殊例外**：

- **合约层面的约束（BaseVault）**：`BaseVault` 无 `pause`、无 `adminWithdraw`、无升级代理、不设链上出金限速；同时引入了两个冷安全护栏：
  1. **零停机热签票轮换（`authority`）**：冷钱包 `authority` 可调用 `setSigner(newSigner)` 轮换热签票密钥，不迁移资金、不改变用户充值地址，也不影响已签发支票的审计记录。
  2. **热/冷金库水位封顶（`COLD_TREASURY_ADDRESS` / `HOT_FLOAT_MAX_RAW`）**：当热金库现金超过上限时，BaseVault 中继自动把超出部分归集至冷金库，将热密钥暴露敞口限制在热池水位以内。
- **实际信任边界**：`BaseVault.withdraw` 凭 `signer` 的 EIP-712 支票放款；Norm 经 `BASEVAULT_API_KEY` 请求 BaseVault 签发支票。因此 `BASEVAULT_API_KEY` 与 BaseVault 侧的 `WITHDRAW_SIGNER_KEY` 同属于与 `NORM_MASTER_KEY` 同级的信任边界（依赖开源可复现构建 `/api/v1/attestation`、Cloudflare 运行环境安全与 `/api/v1/funds/reserve` 公开储备对账）。

### 为什么接受这个例外：链上资金的不可能三角

在 AI 中转站场景下，以下三点构成密码学与工程上的**不可能三角**：

1. **极低成本与零摩擦接入**：单 Cloudflare Worker Serverless、消费侧兼容标准 `Authorization: Bearer`（不改客户端/SDK）、支持交易所直充与随时秒提；
2. **每笔推理不上链**：避免为每笔微小的 AI Token 计费支付远超推理本身的链上 Gas 费与延迟；
3. **密码学彻底去托管**：即便服务端完全不可信，合约也能独立判断某用户的精确可提余额并阻止服务端挪用。

三者无法同时成立：若每笔消费上链会直接破坏边际成本；若在链下计费前提下引入用户逐笔签名支付通道，则会带来挑战期、Watchtower、破坏纯 `Bearer` 兼容以及高复杂度状态机带来的新漏洞风险。因此 Norm + BaseVault 选择把防线放在**极简合约 + 热/冷水位封顶 + 公开实时验资 + 压低单户存量**上。

## 2. 架构边界：Norm 与 BaseVault 的职责切分

| 职责 | Norm (`norm.ntnl.io`) | BaseVault (`norm-vault.ntnl.io`) |
|---|---|---|
| 账本与计费 | 维护 `principals` 五计数器、`ledger`、`deposit_watermarks`、`withdrawals`、`gas_withdrawals` | 不感知业务账本，仅记录充值槽、支票与链上代发状态 |
| 密钥边界 | 仅持 `BASEVAULT_API_KEY`（无任何 EVM 私钥） | 持有 `WITHDRAW_SIGNER_KEY`（热签票）与 `RELAYER_ETH_KEY`（无合约特权，仅付 Gas） |
| 链上合约 | 无（`contracts/` 已整体迁出至 `zccz14/BaseVault`） | `BaseVault`、`BaseVaultDepositRouter`（四链同址）、`BaseVaultCctpRouter` |
| 运行时拓扑 | 单 Worker + D1 + Analytics Engine + 每 5 分钟 Cron 兜底 `tick` | 无状态单 Worker + D1（无 Durable Object、无 Cron） |

## 3. 零扫链充值：四链同址无私钥地址 + 命名空间隔离水表

1. **全 EVM 同址统一充值（`BaseVaultDepositRouter`）**：通过全 EVM 通用确定性工厂（Nick's Factory `0x4e59b44847b379578588920cA78FbF26c0B4956C`）在 **Base / Arbitrum / OP / Polygon** 四链同址部署 `BaseVaultDepositRouter`，同一 Norm 用户（以 Ed25519 公钥作为 `user_id`）在四条链上拥有完全一致的 `0x…` 无私钥专属充值地址，支持交易所直接提币。
2. **单调水表同步与命名空间隔离**：
   - 用户点击同步（`POST /api/v1/funds/sync`）时，Norm 调用 BaseVault `POST /api/v1/deposits/:user_id/sync` 读取各链单调累计水表 `cumulative_usdc_raw = swept_total + unswept_balance`。
   - Norm 在本地 D1 `deposit_watermarks` 中为 BaseVault 轨道键加 `bv:` 前缀（如 `bv:base-usdc`、`bv:arb-usdc`），与历史旧金库水表行彻底隔离，并通过乐观锁将单调增量精确原子入账一次到 `principals.recharge_nanos` 与 `ledger`。
3. **0 费用 CCTP Standard 回流 Base**：非 Base 链余额攒批后由 BaseVault 经 Circle **CCTP v2 Standard Transfer（`minFinalityThreshold = 2000`, `maxFee = 0`）** 销毁并在 Base 足额铸入 `BaseVault`，全站流动性始终统一在 Base 单池。

### 提现到自己的充值地址（自指回流，允许）

把 USDC 提到本账户自己的专属充值地址是允许的：出金时 `withdraw_nanos` 减去净额、代发费计入 `gas_spend_nanos`；回流部分在下次同步时按水表增量重新入账。核对资金时请以 `positive_balances_nanos` 与实际链上余额对账，不要把 `total_recharge_nanos` 当外部净入金。

## 4. 出金：跨服务幂等补签 + 代发中继 + 永久支票自领逃生

提现永远不允许透支（无论 `ALLOW_OVERDRAFT` 取值，均严格校验 `available_nanos >= amount_nanos`）。

1. **防双扣/防吞账的跨服务幂等流程**：
   - 第一步：Norm 在本地 D1 单句原子扣减用户余额，并落 `withdrawals` 本地订单（固定 `id = uuidv7()`，初始 `voucher_sig = ''`）。
   - 第二步：以同一 `id` 调用 BaseVault `POST /api/v1/withdrawals` 签发无过期时间（无 `deadline`）的 EIP-712 永久支票并按需代发广播，回写 `voucher_sig`、`tx_hash`、`status`。
   - 断网自愈：若第二步因网络超时中断，用户调用 `POST /api/v1/funds/withdrawals/:id/refresh` 会以原 `id` 向 BaseVault 幂等重放补签，绝不二次扣款，也不吞账。
2. **两种提现模式**：

| 模式 | 适用场景 | 代发费 | 最低额 | 说明 |
|---|---|---|---|---|
| `relay`（代发直提） | 直提回交易所或无 ETH 钱包 | `$0.01`（记入 `gas_spend_nanos`） | `$0.10` | BaseVault 中继代付 Base ETH Gas 广播；前端每 4 秒轮询刷新状态，Norm 每 5 分钟 Cron 兜底推进 `POST /api/v1/relayer/tick` |
| `self`（钱包自领） | 自有钱包零手续费领币 / 逃生通道 | `$0` | `$0.01` | 返回完整 EIP-712 支票载荷（含 `vault` / `cctp_router` 合约地址），用户可随时用任意钱包无许可自领 |

3. **EVM 跨链提现（Circle CCTP v2 + Forwarding Service）**：支持 `arb-usdc` / `op-usdc` / `polygon-usdc` / `eth-usdc` / `avax-usdc` 五条 EVM 链原生 USDC 跨链提现。参数承诺绑定进 `withdrawId` 防篡改，带抗抢跑滞留保护，Circle 跨链与目标链转发费 `0` 加价透传（实时报价：`GET /api/v1/funds/cctp-quote`）。

## 5. 站点实收 Gas 提取守恒式与公开验资

Norm 赚取的 Gas 费与用户提现共用同一条 `BaseVault.withdraw` 支票路径，合约不单独设置管理员提款方法。站点可提上限由公开可复算的守恒式在 D1 单句 SQL 内原子强制执行：

```
withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
```

- **绝不挪用用户余额**：负余额账户（`available < 0`）会直接抬高 `Σmax(available, 0)` 相对净流入的占比，自动从站点可提 Gas 中扣除欠费缺口。
- **完全透明**：`GET /api/v1/funds/reserve` 匿名公开全站账本聚合数、实时聚合的 BaseVault 链上储备快照（含热金库余额、冷金库余额与水位上限、`authority` / `signer` / `deposit_router` / `cctp_router` 地址、在途 CCTP 归集）以及全部站点 Gas 提取记录。

## 6. Norm 侧配置与激活清单

Norm 不再管理链上私钥与合约编译，仅需配置两项绑定即可接入独立 BaseVault 实例：

1. 在 `cloudflare.config.ts` 中配置公开地址 `BASEVAULT_URL`（生产为 `https://norm-vault.ntnl.io`）。
2. 为 Norm Worker 写入受保护密钥 `BASEVAULT_API_KEY`（与 BaseVault 侧 `API_KEY` 一致）：
   ```bash
   cf workers secrets update norm BASEVAULT_API_KEY
   ```
3. 当 `BASEVAULT_URL` 或 `BASEVAULT_API_KEY` 缺失时，Norm 的资金接口自动平稳降级（`GET /api/v1/funds` 返回 `enabled: false`，写接口返回 `503 vault_not_configured`），不影响 AI 转发与账本查询。

合约部署、密钥轮换与冷热水位运维请参见独立仓库 [zccz14/BaseVault](https://github.com/zccz14/BaseVault) 及线上公开验资接口 `https://norm-vault.ntnl.io/api/v1/reserve`。
