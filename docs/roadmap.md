# Norm 路线图

这一版（Demo，`norm.ntnl.io`）已经把五条硬承诺里**能用一个 Worker 兑现的部分**全部落到了线上。
下面按「哪一条承诺还没兑现」组织，不按工时组织。

## 已完成（Demo）

- Ed25519（base58）身份：公钥即地址，逐请求签名，时间窗管新鲜度 + 请求自带幂等键管一次性（读不写任何去重状态），无会话无密码
- BYOK：明文密钥仅在创建/更换时经请求体传一次，服务端用 Worker secret（`NORM_MASTER_KEY`）做 AES-256-GCM 封装入 D1，转发时现解现用
- 逐请求隔离计费：`requests` 每笔自带累计消费前后，`ledger` 只记充值/提现，整数纳美元，失败收 Gas、token 按量
- 上游提供商来源核验：`host` / `key_prefix` / `models_probe` 三路信号，公开可读
- 转发按模型筛上游：`provider_models` 记下每条上游自己的清单，候选里跑不了这个型号的整批去掉
- ZDR：不留请求体、响应体、上游提供商密钥；`/api/v1/attestation` 公开构建哈希
- 可信发布：GitHub Actions 构建 → 算哈希 → 部署 → 上线后自校验哈希一致

## 已完成：下游消费者策略与 Token 硬预算帽（Spend Cap，PR #182）

- 每把 `sk-norm-…` 有自己的策略：暂停开关（`enabled`）、过期时间（`expires_at`）、**纯累计硬预算帽**（`budget_nanos` / `spent_nanos`，剩余低于余额安全阈值即 `402 consumer_budget_exceeded`）、上游范围（`allow_own_providers` / `allow_market`）、型号白名单（`models_mode` / `models`）与成交倍率上限（`max_rate_bps`）。默认全部宽松，与存量密钥行为一字不变。
- 预算帽是防止失控 Agent 循环烧穿账户余额的保险丝，但没有引入运营后台：没有管理员、没有配额审批，用户自己 PATCH 自己的钥匙。
- 结算只在条件成立时才付费：没设预算帽的钥匙一次都不碰 `consumers`（稳态 0 行写、0 Gas 增长）；设了的钥匙每次结算多 1 行 `UPDATE consumers SET spent_nanos = spent_nanos + ?`，按实测收 1,000 纳。
- `GET /v1/consumer` 让钥匙自查「我是谁、我为什么调不动」：纯读、0 次 D1 写、0 Gas、不更新 `last_used_at`；停用 / 过期 / 超预算也照样回 200，且不泄露主账户余额。
- **周期预算**（例如「每月 $50」）不需要新机制：后续定时对同一把钥匙 PATCH `{"reset_spent": true, "budget_delta_nanos": N}`，就能把额度与用量一起归零重开（`budget_nanos = COALESCE(budget_nanos, 0) + N` 是原子增发，并发不丢更新）。

## 已实现（待主网部署激活）：链上出入金（Base 原生 USDC）

- 不可升级、无管理后门合约 `contracts/src/NormVault.sol`（无 owner / guardian / pause / adminWithdraw，不设链上出金限速，全部关键参数 `immutable`；`WITHDRAW_SIGNER_KEY` 作为显式信任例外，不可能三角取舍见 `docs/vault.md`）
- 按用户 32 字节 Ed25519 公钥经 `CREATE2` 推导专属无私钥 Base 充值地址，支持交易所直提，单次 `eth_call` 单调水表增量入账（零扫链）
- 同 Worker 内单实例 `BaseRelayerDO` 无权限代发中继（支持 `$0.01` 固定代发费直提回交易所、金库缺现时单笔原子 `sweepAndWithdraw`）+ 永久 EIP-712 支票 `0` 手续费钱包自领逃生通道
- 站点实收 Gas 守恒式提取与 `/api/v1/funds/reserve` 公开验资，`deposit_watermarks(address, rail)` 为未来扩展 Solana 等多链通道预留抽象
- 已完成：Base 主网 `NormVault` 已部署并验证真链充提闭环，`ALLOW_OVERDRAFT` 已切回 `false`（正式计费）；远期可在此框架上扩展 Solana / CCTP 多链入金

## 待做：用户自定义自动提现阈值（压低金库资金存量）

- 背景：由于链下计费 + 无感 `Bearer` 消费 + 彻底去托管构成不可能三角（见 `docs/vault.md` 第 1 节），`WITHDRAW_SIGNER_KEY` 是系统内显式保留的特殊信任例外；与其引入高复杂度链上通道或限速状态机（高 Gas 成本且易引入新漏洞），不如从源头把单个账户与金库的资金存量压低。
- 目标：支持用户为账户配置**自动提现阈值**与默认收款地址，系统定期检查账户余额，一旦可用余额超过阈值即自动触发提现，避免账户与金库中沉淀用户无法承受的资金损失。

## 归档说明：早期出入金设计笔记

- 当时：没有充值与提现入口，测试期按实际用量记账（余额可以为负）——该状态已结束，现已上线 Base / CCTP 链上充提与正式计费。
- 目标：用 EVM 链上 USDC/USDT 充值，走 Midas 的纳美元账本（带 pre/post 余额链），同时支持**随时、无审批原路提现**剩余可用余额（不扣留沉淀资金）。
- 关键设计问题：**Worker 不能持有私钥**。收款地址只用来收款，入账靠链上事件扫描 +
  用户自签的「这笔钱属于地址 X」凭据，而不是靠服务端猜测；出金由独立的链上结算执行器凭用户 Ed25519 签名请求处理。
- 在那之前，这个 Demo 不接真实支付，也不做「余额不足就自动降级」的花哨逻辑。

## 待做：来源核验从「信号」升级为「证据」

- 现在：`host` 与 `key_prefix` 是启发式信号，`models_probe` 是可用性探测（`E0: declared`）。
- 目标按三层逐步演进：
  1. **E1 调用收据（零配合）**：在满足 ZDR（不落库原文）的前提下，于响应头与流式尾帧返回上游追踪 ID（如 `x-request-id`）、响应声明的真实 `model`、`req/res_sha256` 及 `attestation_sha256`，方便 BYOK 用户直接去官方后台核账。
  2. **E2 上游验签协议（`norm-proof-v1`）**：让合作上游（例如 `-LB` 一族）对响应元数据摘要做 Ed25519 签名，Norm 验签并透传原始签名供用户二次复验，同时将公共池抽检摘要公开留档以供重放。
  3. **E3 强证明与运行底座（远期）**：通过离线 TLSNotary 抽检或可选 TEE 运行底座补齐「线上字节与运行环境」的最后信任边界。
- 一个必须承认的边界：**官方订阅额度无法在协议层证明**，只能标注「声明」并公开核验信号。

## 待做：可信发布的完整闭环

- 现在：证明「线上跑的字节 == 这个 commit 构建出来的字节」（`source_sha256` / `assets_sha256`）。
- 目标：把 Worker 产物也钉进 Release（附 SHA256），并让 attestation 页直接链到那次 Release，
  这样连「构建用了什么依赖」也能自证（`pnpm-lock.yaml` 已经在仓库里）。

## 明确不做

- 不做限速策略（这一版的定位是「一份可复现的转发规则」）
- 不做运营后台：没有管理员、没有用户列表、没有封禁
