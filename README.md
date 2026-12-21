<div align="center">

# Norm

**A verifiable P2P AI model exchange &amp; private BYOK API gateway.**
可验证的 P2P AI 算力市场与个人订阅托管网关 · Open-source, zero-data-retention (ZDR), single Cloudflare Worker + D1.

[**Live App · norm.ntnl.io**](https://norm.ntnl.io/) · [**Model Catalog**](https://norm.ntnl.io/models/) · [**Pricing &amp; Gas**](https://norm.ntnl.io/pricing/) · [**API &amp; SDK Docs**](https://norm.ntnl.io/docs/) · [**Security &amp; Vault**](https://norm.ntnl.io/security/) · [**llms.txt**](https://norm.ntnl.io/llms.txt) · [**中文说明 ↓**](#这是什么)

[产品规格](docs/spec.md) · [接口契约](docs/api.md) · [经济学](docs/economics.md) · [链上金库](docs/vault.md)

</div>

## Overview (English)

**Norm** (`https://norm.ntnl.io`) runs on a single Cloudflare Worker (Hono + same-origin static assets), one D1 SQLite database, and Analytics Engine, delegating on-chain USDC settlement to an independent **[BaseVault](https://github.com/zccz14/BaseVault)** instance (`https://norm-vault.ntnl.io`).

It serves **two cleanly separated modes** under one browser-local Ed25519 identity and one `sk-norm-…` consumer API key:

1. **Mode A — Open P2P AI Model Exchange (0% Token Markup)**: Sellers list spare API quota or subscriptions per model at any discount up to 100% of official retail prices anchored in [`catalog/models.json`](catalog/models.json) (`price_rate_bps <= 10000`). Buyers set personal trusted-host whitelists and per-model `BUY LIMIT` caps — routing fills the cheapest trusted ask automatically, and **100% of token fees go directly to sellers**.
2. **Mode B — Private Hosted BYOK Gateway (Unlisted by Default)**: Connect personal ChatGPT subscriptions (OAuth PKCE), GitHub Copilot (Device Flow), OpenAI, Anthropic, Google Gemini, DeepSeek, Qwen, or custom endpoints. Private and unlisted by default; owned upstreams always route first, with self-call Gas fronted uncapped.

### Key Guarantees

- **Zero Data Retention (ZDR) &amp; Reproducible Builds**: Prompts, responses, and unsealed upstream keys stay strictly in Worker memory. Upstream keys are sealed at rest with AES-256-GCM; consumer tokens are stored only as SHA-256 hashes. Verify live code anytime with `pnpm install && pnpm build && pnpm attest` against [`/api/v1/attestation`](https://norm.ntnl.io/api/v1/attestation).
- **4 Native Dialects → 12 Upstream Protocols**: Drop-in compatibility with OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`, incl. Claude Code), and Google Gemini (`/v1/models/{model}:generateContent`), plus images, audio transcription/TTS, and web search.
- **1.0× Cost Dynamic Gas**: Metered in integer nano-USD starting at 300 nUSD (Worker invocation) plus actual Cloudflare CPU, D1, and Analytics Engine costs (`GAS_MARGIN_BPS = 0`) — live schedule in [`src/gas.ts`](src/gas.ts) and [`/api/v1/pricing`](https://norm.ntnl.io/api/v1/pricing).
- **Multi-Chain Native USDC &amp; Public Reserve Audit**: One deterministic `0x` deposit address shared across Base, Arbitrum, Optimism, and Polygon (`BaseVaultDepositRouter`), sweeping at 0% fee via Circle CCTP v2 into Base `BaseVault` with cold-treasury float caps and zero-downtime signer rotation. Live reserve audit at [`/api/v1/funds/reserve`](https://norm.ntnl.io/api/v1/funds/reserve).

```bash
# OpenAI SDK / Codex CLI / curl
curl https://norm.ntnl.io/v1/chat/completions \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello Norm"}]}'

# Anthropic SDK / Claude Code
export ANTHROPIC_BASE_URL=https://norm.ntnl.io
export ANTHROPIC_API_KEY=sk-norm-…
claude
```

---

## 这是什么

Norm 由单个 Cloudflare Worker（Hono + 同源 SPA）、一个 D1 数据库与 Workers Analytics Engine 数据集构成，链上多链 USDC 结算委托给独立开源基础设施 [BaseVault](https://github.com/zccz14/BaseVault)（`norm-vault.ntnl.io`）。

同一套引擎并行承载两种使用方式，共用一套密钥体系与一把消费 Token（`sk-norm-…`）：

| 模式 | 定位 | 核心机制 |
|---|---|---|
| **Mode A · 公开 P2P 算力市场** | 按官方价折扣撮合算力 | 卖方按型号独立上架闲置 API 额度或订阅并报价（上限 `100%` 官方价）；买方配置信任主机白名单与 `BUY LIMIT` 限价，自动撮合最低价可信卖单。Token 费 `100%` 直达卖方，Norm `0%` 抽成 |
| **Mode B · 个人订阅托管网关** | 私人自用，默认不上架 | 接入自有 ChatGPT 订阅（`openai-oauth`）、GitHub Copilot 订阅（`github-copilot`）或各家 API Key，统一发给 Claude Code、Codex、OpenAI SDK 与多台设备。自有上游永远最高优先级，自转自 Gas 由站点垫付、不设额度 |

## 60 秒快速上手

打开 [https://norm.ntnl.io](https://norm.ntnl.io)，浏览器会在本地生成一把 Ed25519 密钥对——**公钥地址即账号**，无需注册、密码或 Cookie，首次签名自动开户。

Norm 将**管理身份**与**消费凭据**物理切分，两侧互不越界：

| 角色 | 用途 | 凭据 | 入口前缀 |
|---|---|---|---|
| **管理身份** | 管理账户、资金、上游与挂牌、白名单、`BUY LIMIT`、下游 Token | Ed25519 逐请求签名（私钥仅留浏览器本地，兼容 Solana `id.json`） | `/api/v1/*` |
| **消费凭据** | 发起推理、图像、音频、联网搜索与拉取模型清单 | `sk-norm-…` Token（库中只存 SHA-256，不绑定上游） | `/v1/*` |

配置好自有上游（或信任主机白名单）并生成一把 `sk-norm-…` 后，程序侧无需理解签名，也不需要任何专有请求头，可直接接入主流 SDK 与 CLI：

```bash
# 1) OpenAI SDK / Codex CLI / curl（Authorization: Bearer）
curl https://norm.ntnl.io/v1/chat/completions \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# 2) Anthropic SDK / Claude Code（x-api-key）
#    Claude Code: ANTHROPIC_BASE_URL=https://norm.ntnl.io  ANTHROPIC_API_KEY=sk-norm-…
curl https://norm.ntnl.io/v1/messages \
  -H "x-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'

# 3) Google Gemini SDK（x-goog-api-key）
curl "https://norm.ntnl.io/v1/models/gemini-2.0-flash:generateContent" \
  -H "x-goog-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'
```

切换模型或上游无需改动程序代码，也不必更换 Token。

## 架构与五条承诺

```mermaid
flowchart LR
  User["人 / 浏览器<br/>Ed25519 逐请求签名"] -->|"/api/v1/*"| Admin
  SDK["程序 / SDK / CLI<br/>sk-norm-… Token"] -->|"/v1/*"| Relay

  subgraph CF["Cloudflare 单源部署"]
    direction TB
    Admin["管理面：账户 / 上游与挂牌 / 白名单 / BUY LIMIT / Token / 盘口"]
    Relay["转发面：自有优先 · 最低价撮合 · 会话亲和<br/>四方言互通桥 · 多模态 · 纳美元记账"]
    BV["BaseVault<br/>独立 USDC 出入金服务<br/>norm-vault.ntnl.io"]
    D1[("D1<br/>AES-256-GCM 密文 · 账本 · 盘口")]
    AE[("Analytics Engine<br/>请求级分析抄送")]
    Admin --> D1
    Relay --> D1
    Relay --> AE
    Admin -->|"API Key / 幂等支票"| BV
  end

  Relay -->|"内存现解现用<br/>零内容留存"| Upstream["上游提供商（自有私有 / P2P 卖方）<br/>OpenAI · Anthropic · Gemini · DeepSeek · Copilot · Qwen 等"]
  BV -->|"多链同址归集 / EIP-712 支票<br/>Circle CCTP v2 / 冷热水位"| Vault["Base 主网 BaseVault<br/>USDC 统一流动性金库"]
```

| 承诺 | 落地方式 |
|---|---|
| **Serverless，单一部署** | 单个 Cloudflare Worker（Hono + 同源静态资源）+ D1 + Analytics Engine，链上结算完全解耦至独立 BaseVault Worker。无常驻业务服务器，静态资源边缘直出，有请求才计费 |
| **用户自带密钥（BYOK）** | 上游密钥仅在创建或更换时经请求体传一次，服务端以 Worker secret（`NORM_MASTER_KEY`）做 AES-256-GCM 封装入 D1（AAD 绑定 `address\|providerId`），转发时在内存现解现用，不落明文、不写日志 |
| **管理与消费严格隔离** | `/api/v1/*` 只认 Ed25519 签名（可管理资源、不能消费），`/v1/*` 只认 `sk-norm-…` Token（可消费、不能改配置） |
| **零留存（ZDR）与可复现构建** | 不留存请求体、响应体与明文密钥，D1 仅保存记账所需最小字段；源码与前端产物 SHA-256 公开在 `/api/v1/attestation`，任何人可独立构建复算 |
| **公开规格下的 P2P 交易** | 模型官方锚价由 [`catalog/models.json`](catalog/models.json) 公开校验；上游 `base_url` 钉死入库且转发时不可被请求头改写；全站公开盘口对所有人可见，发起调用受个人信任主机白名单与 `BUY LIMIT` 双重约束 |

## P2P 交易规则与路由

在 Norm 中，卖方与买方围绕四条公开规则直接撮合：

1. **受监督的模型规格库（[`catalog/models.json`](catalog/models.json)）**：记录各型号的计费方式、输入/输出模态、官方指导价（按 token、按秒、按字符、按张或搜索报价）及可核对来源链接，公开在 `GET /api/v1/model-catalog` 并附带规范化 SHA-256。
2. **卖方逐型号挂牌与倍率报价**：卖方可对单个型号独立开关公开上架（`is_public`），并设置官方价倍率 `price_rate_bps`（`100 bps = 1%`，有效范围 `0–10000`，即公开报价永不高于官方价）：
   ```text
   成交费用 = price_rate_bps × official_price / 10000
   ```
   仅具备可核对锚价的型号允许公开上架；未上架型号保持完全私有，且上游备注名（`label`）仅持有者本人可见。
3. **买方两道闸门（白名单 + `BUY LIMIT`）**：
   - **信任主机白名单（`/api/v1/trusted-hosts`）**：只管调用，不管看见。全站主机视图公开在 `GET /api/v1/base-urls`，调用他人上架型号时，上游主机名必须命中买方白名单（自有上游默认受信任）。全站无供给返回 `404 model_not_served`，未命中白名单返回 `403 model_untrusted`。
   - **买方最高限价（`/api/v1/buy-limits`）**：买方可按型号设定 `BUY LIMIT`（`max_rate_bps`），撮合时自动过滤超价卖单并在可成交候选中优先匹配最低价；若所有可信卖单均超出限价，直接返回 `409 buy_limit_exceeded`。
4. **选址优先级与会话亲和**：
   - **自有优先，市场兜底**：名下有可用上游时始终走自己的（私有直连）；没有时才匹配市场最低价可信卖单或站点公共池（响应标明 `norm.pool: true`）。
   - **会话亲和**：请求携带 `thread-id` 或 `session-id` 时，在候选不变期间固定路由至同一上游以保护提示词缓存；不带时按 rendezvous 哈希稳定分布。

## 协议互通与多模态能力

Norm 将「线缆方言」与「上游厂商契约」拆为两层：

- **4 种线缆方言（`Dialect`）**：`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`。同方言按原始字节**直通**（保留厂商扩展字段）；跨方言经统一规范中间态互译（复杂度 $4 + 4$），完整支持流式输出与 Tool Calling 双向转换。
- **12 种上游协议（`Protocol`）**：声明复用的方言并叠加厂商传输与计价契约（固定基址、OAuth / GitHub 设备码自动续期、分时价目或专用多模态端点），完整清单公开在 `GET /api/v1/protocols`。

| 入口端点 | 常见客户端 | `openai-chat`<br/>（含 `opencode-go`、`naive`、`qwen`） | `openai-responses`<br/>（含 `deepseek`、`openai-oauth`、`github-copilot`） | `anthropic-messages` | `google-gemini` |
|---|---|---|---|---|---|
| `POST /v1/chat/completions` | OpenAI SDK / curl | **直通** | 桥接 | 桥接 | 桥接 |
| `POST /v1/responses` | Codex CLI | 桥接 | **直通** | 桥接 | 桥接 |
| `POST /v1/messages` | Anthropic SDK / Claude Code | 桥接 | 桥接 | **直通** | 桥接 |
| `POST /v1/models/{model}:generateContent` | Google SDK | 桥接 | 桥接 | 桥接 | **直通** |

除文本与视觉透传外，同一把 Token 还支持以下多模态端点（完整参数与示例见 [`docs/api.md`](docs/api.md)）：

| 能力 | 入口端点 | 支持协议与计费说明 |
|---|---|---|
| **图像生成与编辑** | `POST /v1/images/generations`<br/>`POST /v1/models/{model}:generateContent` | `openai-oauth`、`google-gemini`（支持文生图及最多 4 张参考图编辑），按张或按 token 计费，不落库 |
| **异步视频生成** | `POST /v1/videos`<br/>`GET /v1/videos/{id}` | `pixverse`（`pixverse-v7` / `pixverse-v6`），单入口覆盖 T2V / I2V / 首尾帧 / Fusion 多参考融合，提交返回 `202`，轮询终态完成时幂等按秒结算 |
| **语音转写（ASR）** | `POST /v1/audio/transcriptions` | `openai-audio`、`qwen`、`openai-oauth`、`elevenlabs`；按音频秒数计费 |
| **语音合成（TTS）** | `POST /v1/audio/speech`<br/>`GET /v1/audio/voices?model=…` | `openai-audio`、`qwen`、`elevenlabs`、`deepseek`；返回音频字节流（WAV / MP3），按字符或 token 计费；`voices` 列出该型号可用的音色 |
| **联网搜索** | `POST /v1/web-search` | 搜索作为标准型号参与上架与计价（`deepseek-search` 按次、`openai-search` 按 token），统一返回 `sources[]` |

此外，每条上游均支持可选配置独立的 `http://` / `https://` HTTP CONNECT 代理隧道（[`src/proxy.ts`](src/proxy.ts) / [`src/tunnel.ts`](src/tunnel.ts)），使出站请求经指定代理出口发出。`GET /v1/models` 归并模型清单为 OpenAI 形状，不扣 Gas、不写库。

## 计费与多链 USDC 结算

### 纳美元双轨计费（0% 抽成 + 1.0× 成本 Gas）

账本统一采用**整数纳美元**（`1 USD = 1,000,000,000` 纳美元），将 **Token 费** 与 **动态 Gas** 分开结算：

- **Token 费（用户间 P2P 价值转移，Norm `0%` 抽成）**：调用公开市场或公共池上游时，实扣的 Token 费 `100%` 记入卖方的 `earn_nanos`；调用自有上游时记为自转自（净额为 `0`）。账户净值恒满足 `净值 = 累计供给 − 累计消费`。
- **动态 Gas（付给 Norm，1.0× Cloudflare 成本价）**：单价表写入源码 [`src/gas.ts`](src/gas.ts)（`GAS_MARGIN_BPS = 0`）并实时公开在 `GET /api/v1/pricing`。从 `300` 纳美元（Worker 调用）起步，按实际消耗的 CPU、D1 读写、Analytics Engine 抄送、流式拆帧与跨方言桥接累加；工程降本直接反映在公开单价中。
- **正式计费与自有上游垫付**：
  - 公开市场 / 公共池调用：余额低于安全阈值 `10,000` 纳美元（`$0.00001`）在转发前直接返回 `402 insufficient_balance`（`0` 次 D1 写、`0` 次上游调用）；上游返回 4xx/5xx 或超时时仅收 Gas、免收 Token 费。
  - 自有上游（Mode B 个人自用）：自转自的 Token 净额恒为 `0`，其 Gas 由站点垫付、不设额度。
  - 提现永远严格校验 `available_nanos >= amount_nanos`，绝不允许透支。

完整单价拆解与降本记录见 [`docs/economics.md`](docs/economics.md)。

### Base 统一流动性金库与多链 USDC 出入金（BaseVault）

Norm 将链上多链 USDC 结算委托给独立开源基础设施 **[BaseVault](https://github.com/zccz14/BaseVault)**（生产实例 `https://norm-vault.ntnl.io`），Norm Worker 本身不持有任何链上私钥，也没有 Durable Object：

- **四链同址零扫链充值**：通过确定性合约 `BaseVaultDepositRouter`，同一用户在 **Base / Arbitrum / OP / Polygon** 四条链上拥有完全一致的无私钥 `0x…` 专属充值地址，支持交易所直接提币。同步时仅靠单调水表原子入账，无需 7×24 后台扫链；非 Base 链余额经 Circle CCTP v2 Standard（`0` 协议费）攒批归集回 Base 单池。
- **多链 USDC 提现与冷热安全**：每次提现先在 Norm D1 原子扣账再按同 `id` 幂等请求 BaseVault 签发无过期时间的 EIP-712 永久支票，同时具备 `authority` 零停机热签票轮换与冷金库水位封顶护栏：
  - **Base 直提**：支持代发直提（`relay`，固定代发费 `$0.01`，最低 `$0.10`，由 BaseVault 无状态中继代付 ETH Gas 上链）或钱包自领逃生（`self`，`$0` 手续费，最低 `$0.01`，直接调用 `BaseVault.withdraw`）。
  - **EVM 跨链提现**：经 `BaseVaultCctpRouter` + Circle CCTP v2 Forwarding Service 直达 **Arbitrum / OP / Polygon / Ethereum / Avalanche**，Circle 跨链费 `0` 加价透传。
- **全站匿名公开验资**：`GET /api/v1/funds/reserve` 实时公开全站充值、提现、用户正余额合计、站点可提/已提 Gas、在途 CCTP 归集与链上金库实时 USDC 余额，全程微美元守恒。详见 [`docs/vault.md`](docs/vault.md)。

## 安全边界与可复现构建

Norm 将「防什么、不防什么」明确写在明处：

- **防什么**：拖库（D1 仅存 AES-256-GCM 密文与 Token SHA-256）、会话劫持（无密码、无 Cookie、无服务端会话）、管理面重放（60 秒时间窗 + 幂等键）、暗中篡改转发目的地（`base_url` 钉死入库）、静默篡改线上代码（源码与前端产物哈希公开）。
- **不防什么**：转发运行期必须在内存中接触明文密钥与内容，同时获取 `NORM_MASTER_KEY` 与 D1 可解封上游密钥；链上出金的 `BASEVAULT_API_KEY`（及 BaseVault 侧热签票 `WITHDRAW_SIGNER_KEY`，受冷金库水位封顶与 `authority` 轮换约束）是与 `NORM_MASTER_KEY` 同级的显式信任例外（源于链下微计费、零摩擦接入与去托管的不可能三角，详见 [`docs/vault.md`](docs/vault.md)）；Cloudflare 托管运行时本身不在自证范围内；信任白名单按精确主机名过滤，不构成上游官方身份的密码学证明。

**本地复算线上运行代码：**

```bash
git clone https://github.com/No-Trade-No-Life/norm && cd norm
pnpm install && pnpm build && pnpm attest
# 将输出的 source_sha256 / assets_sha256 与 https://norm.ntnl.io/api/v1/attestation 逐字对照
# 模型规格库哈希可在 https://norm.ntnl.io/api/v1/model-catalog 核对 sha256
```

## 自部署与本地开发

### 部署一份自己的实例

```bash
pnpm install
pnpm exec wrangler d1 create norm               # 1. 将 database_id 填入 wrangler.jsonc
                                                # 2. 按需修改 cloudflare.config.ts 中的 domains、GAS_TREASURY_ADDRESSES 等变量
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' \
  | pnpm exec wrangler secret put NORM_MASTER_KEY --config wrangler.jsonc
                                                # 3. 必填：32 字节 base64url 主密钥
pnpm db:migrate                                 # 4. 应用远程 D1 迁移
pnpm deploy                                     # 5. 构建前端并部署 Worker（带构建证明请用 pnpm release）
```

如需启用链上 USDC 出入金，按 [`docs/vault.md`](docs/vault.md) 部署合约并配置对应环境变量与 Secret（留空则链上接口优雅降级为未激活）。CI 可信发布与最小权限 Token 指南见 [`docs/deploy.md`](docs/deploy.md)。

### 本地开发

```bash
# 首次运行：生成本地主密钥并初始化本地 D1（.dev.vars 已加入 .gitignore）
echo "NORM_MASTER_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > .dev.vars
pnpm db:migrate:local

# 常用命令
pnpm dev              # wrangler dev（127.0.0.1:8787），本地 Worker + 本地 D1
pnpm preview          # Vite 前端开发服（127.0.0.1:5173），/api 与 /v1 代理到 8787
pnpm check            # typecheck + vitest 单元测试 + vite build
node scripts/e2e.mjs  # 启动模拟上游，用真实签名跑本地 Worker 端到端断言
pnpm attest           # 计算 source_sha256 / assets_sha256
```

仓库另含独立子包 [`promo/`](promo/README.md)（Three.js 产品宣传片渲染管线），与主 Worker 及构建哈希完全隔离。

## 文档索引

| 文档 | 内容 |
|---|---|
| [`docs/spec.md`](docs/spec.md) | 产品与架构完整规格（身份、BYOK、路由、计费、ZDR、取舍） |
| [`docs/api.md`](docs/api.md) | 全部公开、管理面（`/api/v1/*`）与转发面（`/v1/*`）接口契约 |
| [`docs/crypto.md`](docs/crypto.md) | 密码学契约（Ed25519 展开密钥、签名与幂等键、AES-256-GCM 封装、Token 哈希） |
| [`docs/economics.md`](docs/economics.md) | 动态 Gas 单价表、Cloudflare 边际成本拆解、日志建模与降本记录 |
| [`docs/vault.md`](docs/vault.md) | Base 不可升级金库、多链同址充值、CCTP v2 跨链提现、公开验资与不可能三角 |
| [`docs/deploy.md`](docs/deploy.md) | 自部署、GitHub Actions 可信发布、最小权限 Token 与线上冒烟 |
| [`docs/roadmap.md`](docs/roadmap.md) | 已完成能力与后续路线 |
