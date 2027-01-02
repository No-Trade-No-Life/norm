<div align="center">

<img src="web/public/normai.svg" alt="Norm" width="56" height="56" />

# Norm

**你唯一需要的 AI 网关 · The only AI gateway you need.**
AI 算力路由，不该是黑盒生意 — Verifiable P2P AI model exchange & private BYOK gateway on one Cloudflare Worker + D1, zero data retention.

[![CI](https://github.com/zccz14/norm/actions/workflows/pr-check.yml/badge.svg)](https://github.com/zccz14/norm/actions/workflows/pr-check.yml)
[![Release](https://github.com/zccz14/norm/actions/workflows/release.yml/badge.svg)](https://github.com/zccz14/norm/actions/workflows/release.yml)
[![Live](https://img.shields.io/badge/Live-norm.ntnl.io-000000)](https://norm.ntnl.io/)
[![Protocols](https://img.shields.io/badge/Dialects%20%E2%86%92%20Protocols-4%20%E2%86%92%2034-2563EB)](src/protocols.ts)
[![Markup](https://img.shields.io/badge/Token%20Markup-0%25-16A34A)](src/gas.ts)

[**立即体验 · norm.ntnl.io**](https://norm.ntnl.io/) · [**60 秒上手场景**](https://norm.ntnl.io/use-cases/) · [**横向对比**](https://norm.ntnl.io/compare/) · [**模型目录 (378)**](https://norm.ntnl.io/models/) · [**动态 Gas 价目**](https://norm.ntnl.io/pricing/) · [**API 文档**](https://norm.ntnl.io/docs/) · [**安全与金库**](https://norm.ntnl.io/security/)

</div>

> **English TL;DR** — Open [**norm.ntnl.io**](https://norm.ntnl.io/) (zero signup, browser-local Ed25519 identity) to: **(1)** wire personal ChatGPT / GitHub Copilot subscriptions & 34 upstream protocols into Claude Code, Codex, or any OpenAI/Anthropic/Gemini SDK privately; **(2)** put hard nano-USD spend caps (`budget_nanos`) & model allowlists on autonomous Agent keys; or **(3)** trade spare quota on an open `0%`-markup P2P order book with `BUY LIMIT` caps and trusted-host whitelists. Runs on one Cloudflare Worker + D1 with zero data retention (ZDR) and reproducible builds. See [**Use Cases**](https://norm.ntnl.io/use-cases/) and [**Comparison**](https://norm.ntnl.io/compare/).

---

## 为什么用 Norm？三个 60 秒可跑通的场景

不需要先读完规格书，也不用先充钱。挑一个你现在就遇到的痛点，打开 [norm.ntnl.io](https://norm.ntnl.io/) 即可直接用：

| 痛点场景 | Norm 怎么解决 | 为什么零摩擦 |
|---|---|---|
| **1. 个人订阅与多厂商 Key 割裂**<br/>买了 ChatGPT / GitHub Copilot 订阅和多家 API Key，想在 Claude Code、Codex、多台设备间统一复用，又不想维护本地代理脚本 | 接入个人订阅（OAuth PKCE / 设备码自动续期）与 34 种上游协议，统一成 1 把 `sk-norm-…` 密钥，支持 **4 种原生方言互通**、提示词缓存亲和、整数优先级/负数兜底与 7 类故障自动熔断 | 默认完全私有不上架；控制台 [`/connect`](https://norm.ntnl.io/#/connect) 支持对 Claude Code / Codex / OpenCode / OpenClaw / DSH **一键无损写入本地配置**；自有上游自用 Gas 由站点垫付 |
| **2. 自主 Agent 失控烧钱**<br/>把主账号 Key 直接给编程 Agent、CI 任务或外部协作，死循环一夜就能刷穿余额 | 每把 `sk-norm-…` 消费密钥独立绑定 **6 道硬守卫**：整数纳美元硬预算帽（`budget_nanos`）、过期时间、单键暂停、型号白名单、上游范围（仅自有/仅市场）与最高倍率封顶 | 触顶前在入口 `402` 熔断（0 写库、0 上游调用）；程序可调 `GET /v1/consumer` **0 Gas 自查剩余预算**，绝不泄露主账户余额 |
| **3. 官价贵、灰色中转站黑盒掺假、闲置额度浪费**<br/>买便宜算力怕被偷换弱模型，手头用不完的订阅与额度又只能过期作废 | 公开 P2P 算力盘口：卖方按 `catalog/models.json` 官方锚价的 **`0%–100%`** 逐型号挂牌；买方设 **信任主机白名单 + `BUY LIMIT` 最高倍率**，自动撮合最低价可信卖单，超价 `409` 拒单 | **Norm `0%` Token 抽成**（100% 直达卖方）；多链原生 USDC 出入金，随时可提现，全站实时公开验资 |

### 60 秒跑通第一条请求

1. 打开 **[norm.ntnl.io](https://norm.ntnl.io/)**（浏览器本地自动生成 Ed25519 密钥对，免注册、无密码）；
2. 在「上游提供者」接入你的订阅 / API Key（或在「公开市场」勾选信任主机），在「下游消费者」铸造一把 `sk-norm-…`；
3. 前往 **[`/connect`](https://norm.ntnl.io/#/connect)** 一键无损写入本地 Agent 配置，或直接按标准协议调用：

```bash
# OpenAI Responses（推荐：OpenAI SDK / Codex CLI）
curl https://norm.ntnl.io/v1/responses \
  -H "Authorization: Bearer sk-norm-…" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","input":"hi"}'

# Anthropic Messages（Claude Code: ANTHROPIC_BASE_URL=https://norm.ntnl.io  ANTHROPIC_API_KEY=sk-norm-…）
curl https://norm.ntnl.io/v1/messages \
  -H "x-api-key: sk-norm-…" -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

---

## 为什么选 Norm，而不是其他方案？

| 维度 | **Norm (`norm.ntnl.io`)** | 中心化聚合平台<br/>（如 OpenRouter） | 灰色中转站<br/>（不透明渠道） | 自建代理网关<br/>（LiteLLM / One-API） |
|---|---|---|---|---|
| **Token 抽成** | **`0%`**（P2P 100% 直达卖方，公开报价 `≤100%` 官价） | 充值手续费 + 隐性渠道差价 | 黑盒倍率，利润常靠暗中换弱模型 | `0%`（直接付给厂商） |
| **执行成本与运维** | 单 Cloudflare Worker + D1；**`1.0×` 公开云成本动态 Gas**（自有 BYOK 站点垫付） | 免运维，成本由抽成覆盖 | 免运维，可用性与限流难预测 | 常驻 VPS 账单 + 扩容/备份/升级维护 |
| **防掺假与控价** | 精确主机白名单 + 逐型号 `BUY LIMIT`（超价 `409`）+ `base_url` 钉死入库 | 依赖平台信誉筛选 | 提示词篡改或降智风险高 | 仅调度自己的 Key，无市场流动性 |
| **个人订阅与 Agent 控费** | 原生 ChatGPT / Copilot OAuth 托管 + 钥匙级 `budget_nanos` 硬预算帽与白名单 | 不支持个人订阅托管 | 共享中转 Key，粗粒度配额 | 需自行拼装 OAuth 续期与预算插件 |
| **资金与隐私自证** | **零留存（ZDR）+ 开源 + 构建哈希复算 + BaseVault 实时公开验资** | 闭源托管余额，通常不可原路退回 | 跑路风险高，明文经手可留存日志 | 完全留在自有基础设施内 |

> 完整对比与 FAQ 见 **[norm.ntnl.io/compare/](https://norm.ntnl.io/compare/)**。

### 坦诚边界：什么时候**不该**选 Norm

- **需要法币对公发票与账期结算**：Norm 只走公开市场 USDC 结算或个人 BYOK 自用，不提供企业开票与 Net-30 账期。
- **需要企业 SLA 与 SOC-2 / BAA 合同**：Norm 是开源无管理员协议，不签定制合规协议。
- **拒绝任何热签名密钥的大额资金托管**：BaseVault 链上提现由热签票密钥签发 EIP-712 支票（受冷金库水位封顶与 `authority` 零停机轮换约束）；不要把超出日常消耗所需的大额资金长期沉淀在金库中（边界详见 [`docs/vault.md`](docs/vault.md)）。

---

## 核心架构与能力版图

```mermaid
flowchart LR
  User["人 / 浏览器<br/>Ed25519 逐请求签名"] -->|"/api/v1/* 管理面"| Worker
  Agent["Agent / SDK / CLI<br/>sk-norm-… 消费密钥"] -->|"/v1/* 转发面"| Worker

  subgraph CF["单个 Cloudflare Worker + D1 + Analytics Engine"]
    Worker["边缘限速 · 消费者预算守卫 · 自有优先/熔断<br/>4 方言直通与 4+4 互译 · 纳美元记账 · 每日 PI Gas 校准"]
    D1[("D1 SQLite<br/>AES-256-GCM 密文 · 账本")]
    Worker --> D1
  end

  Worker -->|"内存现解现用 · 零留存<br/>（可选独立代理 + 出口 IP 纯净度画像）"| Upstream["34 种上游协议<br/>自有私有 / P2P 公开卖方"]
  Worker -.->|"多链 USDC 充提与公开验资"| BV["独立 BaseVault<br/>norm-vault.ntnl.io"]
```

- **4 种线缆方言 → 36 种上游协议（[`src/protocols.ts`](src/protocols.ts)）**：OpenAI Responses / Chat、Anthropic Messages、Google Gemini 同方言原始字节直通、跨方言 $4+4$ 互译（支持流式与 Tool Calling），并覆盖 `openai-oauth`、`github-copilot`、`derouter`、`zerouter`、`aihubmix`、`sub2api`、`new-api`、`deepseek`、`qwen`、`minimax*`、`moonshot*`、`zhipu`、`volcengine`、`qianfan`、`hunyuan`、`stepfun`、`xiaomi-mimo`、`longcat`、`ant-ling`、`typesafe`、`pixverse`、`sand-ai`、`sand-ai-cn`、`elevenlabs` 与免密钥 `$0` 模型费的 `edge-tts`。
- **全模态统一入口**：同一把 `sk-norm-…` 覆盖对话、向量嵌入（`/v1/embeddings`）、决策模型（`/v1/decisions`）、图像生成/编辑（`/v1/images/generations`）、异步视频（`/v1/videos`）、语音转写与合成（`/v1/audio/*`）、联网搜索（`/v1/web-search`）与批量费用对账（`POST /v1/requests/query`）。
- **两份公开评审目录**：[`catalog/models.json`](catalog/models.json)（**378 个型号**官方指导价）与 [`catalog/hosts.json`](catalog/hosts.json)（**45 个认证主机名片**：36 官方直连 + 9 中转站，与个人信任白名单解耦，见 [`docs/hosts.md`](docs/hosts.md)）。
- **透明经济学**：整数纳美元分账（`1 USD = 10⁹ nUSD`），`0%` Token 抽成 + `1.0×` Cloudflare 成本动态 Gas（每日 UTC 00:00 由双通道水库 PI 控制器自动对账校准，公开于 [`/gas`](https://norm.ntnl.io/#/gas)）；Base / Arbitrum / OP / Polygon 四链同址零扫链充值与 Circle CCTP v2 跨链提现由独立开源 **[BaseVault](https://github.com/zccz14/BaseVault)** 承接。

---

## 反黑盒立场与可验证承诺

- **无管理员、无运营后台**：全站账号遵循同一套账本守恒，没有特权接口。
- **管理与消费物理隔离**：`/api/v1/*` 只认 Ed25519 签名（管资源、不能消费），`/v1/*` 只认 `sk-norm-…` Token（可消费、不能改配置也看不见主账户余额）。
- **零留存（ZDR）与可复现构建**：不存储提示词、响应体与明文密钥；D1 仅存 AES-256-GCM 密文与 Token SHA-256 哈希。线上实时公开 [`/api/v1/attestation`](https://norm.ntnl.io/api/v1/attestation) 与 [`/api/v1/funds/reserve`](https://norm.ntnl.io/api/v1/funds/reserve)，任何人可本地逐字节复算线上运行代码：

```bash
git clone https://github.com/zccz14/norm && cd norm
pnpm install && pnpm build && pnpm attest
# 将输出的 source_sha256 / assets_sha256 与 https://norm.ntnl.io/api/v1/attestation 逐字节对照
```

---

## 自部署与本地开发

Norm 使用 **`cf` CLI** 与 **[`cloudflare.config.ts`](cloudflare.config.ts)** 管理构建、迁移与发布：

```bash
# 自部署一份自己的实例
git clone https://github.com/zccz14/norm && cd norm && pnpm install
pnpm exec cf d1 create --name norm                    # 1. 将 database_id 与域名写入 cloudflare.config.ts
pnpm exec cf workers secrets update NORM_MASTER_KEY \
  --worker norm --type secret_text \
  --text "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"   # 2. 必填：32 字节主密钥
pnpm db:migrate && pnpm deploy                        # 3. 远程迁移并发布（含构建证明校验用 pnpm release）
```

```bash
# 本地开发
echo "NORM_MASTER_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > .dev.vars
pnpm db:migrate:local && pnpm dev                     # 本地 Worker + D1；前端热更新用 pnpm preview
pnpm check                                            # typecheck + vitest 单元测试 + cf build
```

> 启用多链 USDC 出入金需配置 `BASEVAULT_URL` 与 `BASEVAULT_API_KEY`（留空则链上接口优雅降级），详见 [`docs/vault.md`](docs/vault.md) 与 [`docs/deploy.md`](docs/deploy.md)。仓库另含与主 Worker 隔离的 [`promo/`](promo/README.md) 宣传片渲染管线。

---

## 深入文档

| 文档 | 内容 |
|---|---|
| [`docs/spec.md`](docs/spec.md) | 完整产品与架构规格（身份、BYOK、路由、计费、ZDR 与取舍） |
| [`docs/api.md`](docs/api.md) | 全部公开、管理面（`/api/v1/*`）与转发面（`/v1/*`）接口契约 |
| [`docs/crypto.md`](docs/crypto.md) | 密码学契约（Ed25519、签名与幂等键、AES-256-GCM 封装、Token 哈希） |
| [`docs/economics.md`](docs/economics.md) | 动态 Gas 单价表、双通道水库 PI 校准与 Cloudflare 边际成本拆解 |
| [`docs/hosts.md`](docs/hosts.md) | 主机名片目录（`catalog/hosts.json`）审核标准与 PR 提交流程 |
| [`docs/vault.md`](docs/vault.md) | 独立 BaseVault、多链同址充值、CCTP v2 跨链提现、公开验资与不可能三角 |
| [`docs/deploy.md`](docs/deploy.md) | 自部署、GitHub Actions 可信发布、最小权限 Token 与线上冒烟 |
| [`docs/roadmap.md`](docs/roadmap.md) | 已完成能力与后续路线 |
