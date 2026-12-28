<div align="center">

<img src="web/public/normai.svg" alt="Norm" width="64" height="64" />

# Norm

**Verifiable P2P AI Model Exchange & Private BYOK Gateway**
可验证的 P2P AI 算力市场与个人订阅托管网关 · Single Cloudflare Worker + D1 · Zero Data Retention

[![CI](https://github.com/zccz14/norm/actions/workflows/pr-check.yml/badge.svg)](https://github.com/zccz14/norm/actions/workflows/pr-check.yml)
[![Release](https://github.com/zccz14/norm/actions/workflows/release.yml/badge.svg)](https://github.com/zccz14/norm/actions/workflows/release.yml)
[![Live App](https://img.shields.io/badge/Live-norm.ntnl.io-000000)](https://norm.ntnl.io/)
[![Runtime](https://img.shields.io/badge/Cloudflare-Worker%20%2B%20D1-F38020)](cloudflare.config.ts)
[![Protocols](https://img.shields.io/badge/Dialects%20%E2%86%92%20Protocols-4%20%E2%86%92%2033-2563EB)](src/protocols.ts)
[![Markup](https://img.shields.io/badge/Token%20Markup-0%25-16A34A)](src/gas.ts)

[**Live App**](https://norm.ntnl.io/) · [**Model Catalog**](https://norm.ntnl.io/models/) · [**Pricing & Gas**](https://norm.ntnl.io/pricing/) · [**API Docs**](https://norm.ntnl.io/docs/) · [**Security & Vault**](https://norm.ntnl.io/security/) · [**Use Cases**](https://norm.ntnl.io/use-cases/) · [**Compare**](https://norm.ntnl.io/compare/) · [**llms.txt**](https://norm.ntnl.io/llms.txt)

[English Overview](#english-overview) · [中文完整说明 ↓](#中文完整说明) · [文档索引](#文档索引)

</div>

---

## At a Glance

| Dimension | Specification (Verified in Source) | Authoritative Source |
|---|---|---|
| **Runtime Footprint** | `1` Cloudflare Worker (Hono + same-origin React SPA) + `1` D1 SQLite + Workers Analytics Engine | [`cloudflare.config.ts`](cloudflare.config.ts) |
| **Token Markup** | **`0%`** — `100%` of P2P token fees settle directly to the seller's `earn_nanos` | [`src/gas.ts`](src/gas.ts) |
| **Dynamic Gas** | **`1.0×`** Cloudflare list-price marginal cost (`GAS_MARGIN_BPS = 0`), calibrated daily by a dual-channel reservoir PI controller | [`src/gas.ts`](src/gas.ts), [`src/gas-controller.ts`](src/gas-controller.ts) |
| **Protocol Matrix** | **`4` Native Wire Dialects → `33` Upstream Protocols** (`0` translation code added per vendor) | [`src/protocols.ts`](src/protocols.ts) |
| **Supervised Catalogs** | **`378` Models** (`256` chat, `46` audio, `24` video, `23` image, `20` decision, `9` embedding) & **`45` Reviewed Hosts** (`36` official + `9` relays) | [`catalog/models.json`](catalog/models.json), [`catalog/hosts.json`](catalog/hosts.json) |
| **Privacy & Integrity** | **Zero Data Retention (ZDR)** — prompts/responses never persisted; AES-256-GCM key sealing; reproducible `source_sha256` & `assets_sha256` | [`scripts/attest.mjs`](scripts/attest.mjs), [`/api/v1/attestation`](https://norm.ntnl.io/api/v1/attestation) |
| **On-Chain Settlement** | Multi-chain native USDC via decoupled **[BaseVault](https://github.com/zccz14/BaseVault)** (`norm-vault.ntnl.io`); live public reserve audit | [`docs/vault.md`](docs/vault.md), [`/api/v1/funds/reserve`](https://norm.ntnl.io/api/v1/funds/reserve) |

---

## English Overview

**Norm** (`https://norm.ntnl.io`) is an open-source, single-Worker AI inference exchange and personal BYOK gateway. It unifies two isolated modes under one browser-local **Ed25519** management identity and one **`sk-norm-…`** consumer API key:

1. **Mode A — Open P2P AI Model Exchange (`0%` Token Markup)**: Sellers list spare API quota or subscriptions per model at `0%–100%` of official retail prices anchored in [`catalog/models.json`](catalog/models.json) (`price_rate_bps <= 10000`). Buyers enforce personal **Trusted Host Whitelists** and per-model **`BUY LIMIT`** price caps; the router automatically matches the lowest-priced trusted ask and credits `100%` of token fees to the seller.
2. **Mode B — Private Hosted BYOK Gateway (Unlisted by Default)**: Connect personal subscriptions (`openai-oauth` via PKCE, `github-copilot` via Device Flow), multi-protocol aggregators (`derouter`, `aihubmix`, `sub2api`, `new-api`), or official API keys across 33 protocols. Owned upstreams remain private by default, route ahead of the public market with integer priorities (`-1000` to `1000`), and support zero-balance self-call Gas fronting protected by an edge rate limiter (`GAS_FRONT_LIMITER`).

### Quick Start (60 Seconds)

Open [**norm.ntnl.io**](https://norm.ntnl.io/) to generate a local Ed25519 identity (public key = account address, zero passwords or cookies), connect an upstream or trust market hosts, and mint an `sk-norm-…` consumer key.

- **One-Click Local Agent Setup (`/connect`)**: Generates ready-to-use configs for **Claude Code**, **Codex**, **OpenCode**, **OpenClaw**, **Cursor**, **Cline / Roo**, **DSH**, and **Direct API** — with browser File System Access API lossless AST/CST merging (`JSONC` / `TOML` / `YAML`) and dry-run validation for Claude Code, Codex, OpenCode, OpenClaw, and DSH.
- **Direct SDK / CLI Integration** (standard headers, zero proprietary SDK required):

```bash
# 1. OpenAI Responses API (Recommended for OpenAI SDK / Codex CLI)
curl https://norm.ntnl.io/v1/responses \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","input":"Hello Norm"}'

# 2. Anthropic Messages API (Claude Code: ANTHROPIC_BASE_URL=https://norm.ntnl.io)
curl https://norm.ntnl.io/v1/messages \
  -H "x-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"Hello Norm"}]}'

# 3. Google Gemini API
curl "https://norm.ntnl.io/v1/models/gemini-2.0-flash:generateContent" \
  -H "x-goog-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello Norm"}]}]}'

# 4. Read-only key self-inspection (0 Gas, 0 D1 writes; never exposes main account balance)
curl https://norm.ntnl.io/v1/consumer -H "Authorization: Bearer sk-norm-…"
```

### Core Capabilities

- **4 Native Dialects → 33 Upstream Protocols**: Same-dialect byte-level passthrough plus $4+4$ canonical cross-dialect bridging (streaming + tool calling), alongside unified multimodal endpoints for **Embeddings** (`/v1/embeddings`), **Decisions / System One** (`/v1/decisions`), **Images** (`/v1/images/generations`), **Async Videos** (`/v1/videos`), **Audio ASR / TTS** (`/v1/audio/*`, including keyless `edge-tts`), and **Web Search** (`/v1/web-search`).
- **Per-Key Consumer Policies & Hard Spend Caps**: Each `sk-norm-…` key enforces independent `enabled` state, `expires_at`, integer nano-USD `budget_nanos`, routing scope (`allow_own_providers` / `allow_market`), `max_rate_bps` price ceiling, and `models_mode` (`all` or explicit allowlist).
- **Resilient Routing & Proxy Intelligence**: Owned-first routing with priority tiers & negative-priority fallbacks, automatic 7-class circuit breaker (`15s`–`31d` cooldown matched to upstream quota reset windows), session affinity via Rendezvous hashing (preserving prompt cache hits), and an independent `upstream_proxies` registry with multi-source exit IP purity & AI suitability profiling.
- **Verifiable Everything**: Every live deployment publishes its `source_sha256` and `assets_sha256` at `/api/v1/attestation`, Gas calibration history at `/api/v1/gas/epochs`, and on-chain USDC solvency at `/api/v1/funds/reserve`.

> Full technical specification, architecture diagrams, 33-protocol matrix, economics, and `cf` CLI self-deployment guide continue below in Chinese, with deep dives in [`docs/`](#文档索引).

---

## 中文完整说明

**目录**：[核心模式与身份隔离](#1-核心模式与身份隔离) · [60 秒快速上手与 Agent 一键接入](#2-60-秒快速上手与-agent-一键接入) · [系统架构与请求生命周期](#3-系统架构与请求生命周期) · [P2P 市场规则、智能路由与治理](#4-p2p-市场规则智能路由与治理) · [4 种线缆方言 × 33 种上游协议与全模态接口](#5-4-种线缆方言--33-种上游协议与全模态接口) · [经济学：纳美元账本、动态 Gas 控制器与多链 USDC](#6-经济学纳美元账本动态-gas-控制器与多链-usdc) · [安全边界、可复现构建与公开透明面](#7-安全边界可复现构建与公开透明面) · [自部署、本地开发与工程门禁](#8-自部署本地开发与工程门禁) · [文档索引](#文档索引)

---

### 1. 核心模式与身份隔离

Norm 由单个 Cloudflare Worker（Hono + 同源 React SPA）、单个 D1 SQLite 数据库与 Workers Analytics Engine 构成，链上多链 USDC 结算委托给独立开源基础设施 **[BaseVault](https://github.com/zccz14/BaseVault)**（生产实例 `https://norm-vault.ntnl.io`）。

同一套引擎并行承载两种使用模式，共用一套管理身份与下游消费凭据：

| 维度 | Mode A · 公开 P2P 算力市场 | Mode B · 个人订阅托管网关 |
|---|---|---|
| **定位** | 按官方价折扣撮合闲置 API 额度与订阅 | 私人自用统一入口，聚合多厂商密钥与订阅 |
| **可见性** | 卖方按单个型号显式开启公开上架（`is_public`） | 默认完全私有不上架，上游备注名仅本人可见 |
| **定价与抽成** | 卖方按官方指导价倍率报价（`0–10000 bps`，最高 `100%`）；Token 费 `100%` 直达卖方，Norm **`0%`** 抽成 | 自有上游自转自，Token 净额恒为 `0` |
| **路由保护** | 受买方「信任主机白名单 + `BUY LIMIT` 限价」双重约束，自动撮合最低价可信卖单 | 自有上游永远高于市场优先级，支持整数优先级分级与负数兜底回退 |
| **Gas 结算** | 消费方按 Cloudflare 1.0× 列表价动态结算 Gas | 有余额时直接扣减；零余额账户自用时可由站点垫付（受 `GAS_FRONT_LIMITER` 边缘速率闸门保护） |

#### 管理身份与消费凭据物理切分

Norm 用路由前缀将「管资源的人」和「发请求的程序」彻底隔离，两侧互不越界：

| 角色 | 职责范围 | 鉴权凭据 | 入口前缀 |
|---|---|---|---|
| **管理身份（`Identity`）** | 账户、出入金、上游与挂牌、独立代理节点、白名单、`BUY LIMIT`、下游钥匙策略、账本与分析 | 浏览器本地生成的 **Ed25519** 逐请求签名（公钥即地址，兼容 Solana `id.json`，无密码与 Cookie） | `/api/v1/*` |
| **消费凭据（`Principal`）** | 推理、多模态、联网搜索、向量嵌入、决策模型、模型清单、单钥匙自查与费用对账 | **`sk-norm-…`** 下游消费者 Token（D1 仅存 SHA-256 哈希，可随时单把吊销或限额） | `/v1/*` |

---

### 2. 60 秒快速上手与 Agent 一键接入

打开 **[https://norm.ntnl.io](https://norm.ntnl.io/)**：
1. 浏览器本地自动生成 Ed25519 密钥对，首次签名即幂等开户（无注册表单）；
2. 在「上游提供者」接入自有订阅 / API Key，或在「公开市场」勾选信任主机并按需设置 `BUY LIMIT`；
3. 在「下游消费者」铸造一把 `sk-norm-…` 消费密钥，直接配置给 SDK、CLI 或 AI Agent。

#### 主流 Agent 一键无损写入（`/connect`）

控制台 `/connect` 内置 **8 类客户端**的即用配置生成器（遵循 OpenAI Responses 优先、原生 Anthropic Messages 优先、Chat Completions 仅作回退的原则），其中 **5 款本地 Agent 支持浏览器 File System Access API 一键无损写入本地配置文件**：

| 客户端 | 协议入口 | 本地配置文件 | 浏览器一键无损写入 |
|---|---|---|---|
| **Claude Code** | Anthropic Messages (`POST /v1/messages`) | `~/.claude/settings.json` | 支持（JSONC 无损合并） |
| **Codex** | OpenAI Responses (`POST /v1/responses`) | `~/.codex/config.toml` | 支持（TOML 校验后行级更新） |
| **OpenCode** | OpenAI Responses / Anthropic | OpenCode 配置目录 | 支持（JSONC 无损合并） |
| **OpenClaw** | OpenAI Responses / Anthropic | OpenClaw 配置目录 | 支持（JSONC 无损合并） |
| **DSH** | OpenAI Responses | DSH 配置目录 | 支持（YAML CST 无损合并） |
| **Cursor** / **Cline · Roo** / **Direct API** | Responses / Anthropic / Chat / Gemini | 复制配置片段或环境变量 | 提供一键复制与多平台命令 |

> 无损写入器采用**两阶段执行**：先读盘做干跑校验（语法损坏或结构冲突时立即中止，绝不覆盖原文件），确认无误后再铸造密钥并落盘，完整保留原文件中的注释与其他 provider 配置（实现见 [`web/src/lib/agent-config-writer.ts`](web/src/lib/agent-config-writer.ts)）。

#### 四种原生方言调用示例

程序侧使用原生标准头即可调用，切换模型或上游无需修改代码、不必更换 Token：

```bash
# 1) OpenAI Responses（推荐：OpenAI SDK / Codex CLI）
curl https://norm.ntnl.io/v1/responses \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","input":"hi"}'

# 2) OpenAI Chat Completions（通用兼容）
curl https://norm.ntnl.io/v1/chat/completions \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# 3) Anthropic Messages（Anthropic SDK / Claude Code）
#    Claude Code: export ANTHROPIC_BASE_URL=https://norm.ntnl.io ANTHROPIC_API_KEY=sk-norm-…
curl https://norm.ntnl.io/v1/messages \
  -H "x-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'

# 4) Google Gemini（Google GenAI SDK）
curl "https://norm.ntnl.io/v1/models/gemini-2.0-flash:generateContent" \
  -H "x-goog-api-key: sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'
```

---

### 3. 系统架构与请求生命周期

#### 整体拓扑

```mermaid
flowchart LR
  User["人 / 浏览器<br/>Ed25519 逐请求签名"] -->|"/api/v1/*"| RL
  SDK["Agent / SDK / CLI<br/>sk-norm-… Token"] -->|"/v1/*"| RL

  subgraph CF["Cloudflare 单源部署（cloudflare.config.ts）"]
    direction TB
    RL["边缘限速层（0 D1 读写）<br/>SITE_RATE_LIMITER · GAS_FRONT_LIMITER"]
    Admin["管理面（/api/v1/*）<br/>账户 · 上游与挂牌 · 代理画像<br/>白名单 · BUY LIMIT · 消费者策略"]
    Relay["转发面（/v1/*）<br/>策略校验 · 自有优先与熔断 · 最低价撮合<br/>4 方言直通/互译 · 全模态 · 纳美元结算"]
    Cron["定时任务（Triggers）<br/>UTC 00:00 双通道 PI Gas 校准<br/>每 5 分钟唤醒 BaseVault 中继"]
    D1[("D1 SQLite<br/>AES-256-GCM 密文 · 账本 · 盘口")]
    AE[("Analytics Engine<br/>norm_requests 90 天滚动分析")]

    RL --> Admin
    RL --> Relay
    Admin --> D1
    Relay --> D1
    Relay --> AE
    Cron --> D1
  end

  Proxy["可选独立 HTTP CONNECT 代理<br/>upstream_proxies（带出口 IP 纯净度画像）"]
  Upstream["33 种上游协议<br/>自有私有上游 / 公开 P2P 卖方"]
  BV["独立 BaseVault 服务<br/>norm-vault.ntnl.io"]
  Vault["Base 主网 BaseVault<br/>多链 USDC 统一流动性金库"]

  Relay -->|"内存现解现用 · 零内容留存"| Upstream
  Relay -.->|"配置代理时经隧道出站"| Proxy -.-> Upstream
  Admin -->|"API Key / 幂等支票"| BV
  Cron -->|"中继兜底唤醒"| BV
  BV -->|"四链同址归集 / EIP-712 支票<br/>Circle CCTP v2 / 冷热水位"| Vault
```

#### 转发面单次请求选址与结算管线

```mermaid
flowchart TD
  A["收到 /v1/* 请求"] --> B["SITE_RATE_LIMITER 边缘限流<br/>（拒单 0 D1 读写）"]
  B --> C["单次 JOIN 鉴权：consumers JOIN principals<br/>读取余额快照与消费者策略"]
  C --> D{"策略守卫通过？<br/>enabled · 未过期 · 预算未耗尽 · 模型白名单"}
  D -->|否| D1["返回明确 403 / 402 状态<br/>（可调 GET /v1/consumer 0 Gas 自查）"]
  D -->|是| E{"余额 ≥ 10,000 nUSD<br/>或命中 GAS_FRONT_LIMITER 垫付？"}
  E -->|否| E1["402 insufficient_balance<br/>（0 D1 写 · 0 上游调用）"]
  E -->|是| F["按模型覆盖 + 熔断冷却过滤健康候选"]
  F --> G{"存在自有可用上游且<br/>allow_own_providers = true？"}
  G -->|是| H["自有优先独占：仅保留最高 priority 档位<br/>（支持负数兜底如 -10）"]
  G -->|否| I["公开市场过滤：命中信任主机白名单<br/>且 price_rate_bps ≤ min(BUY LIMIT, 钥匙限价)"]
  I --> I1["仅保留最低报价卖单档位<br/>（超价返回 409 buy_limit_exceeded）"]
  H --> J["会话亲和（thread-id / session-id）<br/>+ Rendezvous 哈希稳定落点"]
  I1 --> J
  J --> K{"入口方言 == 上游方言？"}
  K -->|是| L1["原始字节直通（0 额外桥接 CPU）"]
  K -->|否| L2["4+4 规范中间态互译（含流式与 Tool Calling）"]
  L1 --> M["上游故障自动熔断并重试健康备份<br/>成功则原子落账 D1 + 抄送 Analytics Engine"]
  L2 --> M
```

#### 五条工程承诺

| 承诺 | 落地机制 |
|---|---|
| **Serverless 单源部署** | 单个 Cloudflare Worker 承载 API 与同源静态资产（静态资源边缘免费直出，仅 `/api/*` 与 `/v1/*` 进 Worker）+ 单个 D1 + Analytics Engine，链上结算解耦至独立 BaseVault |
| **用户自带密钥（BYOK）** | 上游密钥经 Worker secret（`NORM_MASTER_KEY`）做 **AES-256-GCM** 封装入 D1（AAD 绑定 `address\|providerId`），转发时在内存现解现用，不落明文、不写日志 |
| **管理与消费严格隔离** | `/api/v1/*` 只认 Ed25519 签名，`/v1/*` 只认 `sk-norm-…` Token；单把消费钥匙不能管理资源，也无法读出主账户余额 |
| **零留存（ZDR）与可复现构建** | 不留存请求体、响应体与明文密钥，D1 仅落记账最小字段；`src/` 与构建静态产物的 SHA-256 公开在 `/api/v1/attestation`，上线后由 CI 轮询逐字节核对 |
| **公开规格下的 P2P 交易** | 官方锚价由 [`catalog/models.json`](catalog/models.json) 公开评审；主机身份由 [`catalog/hosts.json`](catalog/hosts.json) 公开评审；上游 `base_url` 钉死入库且转发时不可被请求头改写 |

---

### 4. P2P 市场规则、智能路由与治理

#### 1) 两份受监督的公开目录

- **模型规格库（[`catalog/models.json`](catalog/models.json) · v14）**：收录 **`378`** 个型号（`256` 对话、`46` 音频、`24` 视频、`23` 图像、`20` 决策、`9` 向量嵌入），记录计费方式、输入/输出模态、官方参考价与可核对来源链接，公开在 `GET /api/v1/model-catalog` 并附带规范化 SHA-256。仅具备可核对锚价的型号允许公开上架。
- **主机名片目录（[`catalog/hosts.json`](catalog/hosts.json) · v1）**：收录 **`45`** 个公开评审的主机认证名片（`36` 家官方直连 + `9` 家认证中转站），公开在 `GET /api/v1/host-catalog`。它只负责提供公开可审的站点资料与身份标注，与用户个人的信任主机白名单完全解耦；任何中转站或官方服务均可按 [`docs/hosts.md`](docs/hosts.md) 提 PR 申请收录。

#### 2) 卖方挂牌与买方两道闸门

- **卖方逐型号挂牌**：按单个型号独立开关 `is_public` 并设定官方价倍率 `price_rate_bps`（`100 bps = 1%`，范围 `0–10000`，公开报价永不高于官方价）：
  ```text
  成交费用 = price_rate_bps × official_price / 10000
  ```
- **买方信任主机白名单（`/api/v1/trusted-hosts`）**：只管调用、不管看见。全站公开供给与实时成功率看板见 `GET /api/v1/base-urls` 与 `/provenance`；调用他人上游时其主机名必须命中买方白名单（自有上游默认受信任）。全站无供给返回 `404 model_not_served`，未命中白名单返回 `403 model_untrusted`。
- **买方最高限价（`/api/v1/buy-limits`）**：按型号设定 `BUY LIMIT`（`max_rate_bps`），自动剔除超价卖单并在可成交候选中匹配最低价；全部超价时返回 `409 buy_limit_exceeded`。

#### 3) 自有上游优先级、自动熔断与会话亲和

- **优先级分级与负数兜底（[`src/routing.ts`](src/routing.ts)）**：自有上游支持有界整数优先级 `priority ∈ [-1000, 1000]`（默认 `0`，数值越大越优先）。路由只保留当前健康候选中最高的一档；将低成本按量付费渠道设为负数（如 `-10`）即可在主力订阅正常时不消费、主力耗尽或熔断时无缝接管。
- **7 类故障自动熔断与精准冷却（[`src/circuit.ts`](src/circuit.ts)）**：识别 `quota`、`rate_limit`、`billing`、`auth`、`server`、`network`、`proxy` 七类上游故障，按上游响应头或正文解析出的真实限额重置窗口（如 5 小时 / 周 / 月订阅窗口）设置冷却时长（`15 秒` 至 `31 天`），当次请求与后续流量自动绕行至健康备份；普通客户端 `400` 绝不触发上游熔断。
- **提示词缓存亲和（Session Affinity）**：携带 `thread-id` 或 `session-id` 时，在候选集不变期间通过 Rendezvous 哈希固定路由至同一上游（增删上游仅迁移受影响会话），并按协议契约自动派生透传上游缓存亲和键（如 `prompt_cache_key`、Codex UUID `session-id`、Copilot `X-Interaction-Id`、`x-opencode-session`）。

#### 4) 下游消费者策略与硬预算帽

每把 `sk-norm-…` 消费密钥均可独立配置细粒度策略，适合发给不同 Agent、团队成员或自动化服务（实现见 [`src/consumers.ts`](src/consumers.ts)、[`src/routes/consumer.ts`](src/routes/consumer.ts)）：

| 策略字段 | 能力说明 |
|---|---|
| `enabled` / `expires_at` | 单把钥匙独立启停与到期时间；停用或过期时保留钥匙以便排查，绝不误报 401 |
| `budget_nanos` | 整数纳美元硬预算上限（`spent_nanos` 与余额在同一次 D1 事务内原子累加，耗尽即拦截） |
| `allow_own_providers` / `allow_market` | 精确隔离钥匙路由范围（仅走自有上游、仅走公开市场或两者皆可） |
| `max_rate_bps` | 单把钥匙的公开市场最高倍率封顶（与主账户 `BUY LIMIT` 取更严者） |
| `models_mode` + `models` | `all`（默认，转发面 0 额外查询）或显式 `allowlist` 模型白名单 |
| `GET /v1/consumer` | 钥匙拿自身 Token 即可纯读自查状态、剩余预算与策略（`0` Gas、`0` D1 写，绝不泄露主账户余额） |
| `POST /v1/requests/query` | 上层网关（如 Cybion）按本钥匙批量回查最多 `200` 笔已结算请求的实扣金额（纯读、`0` Gas） |

#### 5) 独立上游代理节点与出口 IP 多维度画像

Norm 将出站代理抽象为独立资源表 `upstream_proxies`（[`src/routes/proxies.ts`](src/routes/proxies.ts)、[`src/tunnel.ts`](src/tunnel.ts)、[`src/proxy-intel.ts`](src/proxy-intel.ts)），多条上游可复用同一代理并集中轮换：
- 支持 `http://` 与 `https://` HTTP CONNECT 隧道（含 Basic 认证），绕过 Cloudflare 出站 `cf-worker` 特征头对 ChatGPT 订阅等上游的拦截；
- 管理面显式检测代理连通性时，同步经代理并行探测真实出口 IP、国家/城市、ASN/运营商、IP 类型（`residential` / `isp` / `mobile` / `hosting`）、原生/广播属性、综合纯净度分（`0–100`）与 **AI 服务适用分（`0–100`）**（主源 `ipure.dev`，保底 `cloudflare.com/cdn-cgi/trace`，边缘回退 `api.ipquery.io`）。

---

### 5. 4 种线缆方言 × 33 种上游协议与全模态接口

Norm 将「线缆方言」与「上游厂商契约」彻底解耦（[`src/protocols.ts`](src/protocols.ts)）：
- **4 种线缆方言（`Dialect`）**：`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`。同方言按原始字节**直通**（保留厂商扩展字段且不收桥接 CPU）；跨方言经统一规范中间态互译（复杂度 $4+4$），完整支持流式输出与 Tool Calling 双向转换。
- **33 种上游协议（`Protocol`）**：只声明复用的方言与厂商传输/计价契约（固定基址、按模型族动态路由方言、OAuth / 设备码自动续期、分时阶梯价目、余额查询等），**新增任意上游协议的翻译代码恒为 `0`**。完整实时契约公开在 `GET /api/v1/protocols`。

#### 4 × 4 线缆方言互通矩阵

| 入口端点 | 典型客户端 | `openai-chat` | `openai-responses` | `anthropic-messages` | `google-gemini` |
|---|---|---|---|---|---|
| `POST /v1/chat/completions` | OpenAI SDK / 通用客户端 | **直通** | 桥接 | 桥接 | 桥接 |
| `POST /v1/responses` | Codex CLI / Responses SDK | 桥接 | **直通** | 桥接 | 桥接 |
| `POST /v1/messages` | Anthropic SDK / Claude Code | 桥接 | 桥接 | **直通** | 桥接 |
| `POST /v1/models/{model}:generateContent` | Google GenAI SDK | 桥接 | 桥接 | 桥接 | **直通** |

#### 全部 33 种上游协议分类一览

| 分类 | 数量 | 协议标识（`protocol`） | 核心契约亮点 |
|---|---:|---|---|
| **通用线缆方言** | 4 | `openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini` | 用户自定义 `base_url`；OpenAI / Gemini 同步支持 `/v1/embeddings` 与 `/v1/decisions` |
| **个人订阅托管（OAuth / 设备码）** | 2 | `openai-oauth`（ChatGPT PKCE）、`github-copilot`（GitHub Device Flow） | 自动续期令牌 + 提示词缓存亲和；`openai-oauth` 同时支持出图、转写与联网搜索；`github-copilot` 支持决策与额度查询 |
| **多协议聚合与开源自建中转** | 4 | `derouter`、`aihubmix`、`sub2api`、`new-api` | **协议内按模型族自动路由原生方言**（Claude→Messages、Gemini→Gemini、GPT/o→Responses、其余→Chat），全部支持实时余额/额度查询；`sub2api` / `new-api` 支持自填基址并自动归一化路径 |
| **全球与中国主流官方基座** | 17 | `deepseek`、`opencode-go`、`qwen`、`naive`、`minimax`、`minimax-intl`、`moonshot`、`moonshot-intl`、`zhipu`、`z-ai`、`volcengine`、`qianfan`、`hunyuan`、`stepfun`、`xiaomi-mimo`、`longcat`、`ant-ling` | 全部钉死官方基址；`deepseek` 内置分时高低谷两档计价 + Search + TTS + 余额查询；`qwen` 兼容层聊天/嵌入 + 原生 ASR/TTS；`opencode-go` 自动补全会话头与 `safety_identifier` + System One 决策；`naive` 自动剥离不可核对的 `service_tier`；`moonshot*` / `xiaomi-mimo` 支持实时余额查询 |
| **专职多模态、语音、视频与决策** | 6 | `openai-audio`、`openai-search`、`elevenlabs`、`edge-tts`、`pixverse`、`typesafe` | `edge-tts` **免 API Key** 直连 Microsoft Edge 300+ 神经音色（模型费 `$0`，仅收 Gas）；`elevenlabs` 原生 TTS/ASR；`pixverse` 异步视频生成与余额查询；`typesafe` 原生 System One 决策模型（Jev 系列） |

#### 全模态与实用端点汇总

同一把 `sk-norm-…` Token 覆盖全部转发面端点（完整请求/响应契约见 [`docs/api.md`](docs/api.md)）：

| 能力 | 入口端点 | 支持协议与计费方式 |
|---|---|---|
| **文本 / 视觉 / 工具调用** | `POST /v1/responses`<br/>`POST /v1/chat/completions`<br/>`POST /v1/messages`<br/>`POST /v1/models/{model}:generateContent` | 4 种方言全互通，按实际 input / cached / output token 纳美元结算 |
| **向量嵌入（Embeddings）** | `POST /v1/embeddings` | `openai-chat`、`openai-responses`、`google-gemini`、`opencode-go`、`qwen`、`naive`、`aihubmix`、`sub2api`、`new-api`、`zhipu`、`z-ai`、`volcengine`、`qianfan`、`hunyuan`；按输入 token 计费 |
| **决策模型（System One）** | `POST /v1/decisions` | `typesafe`（Jev 系列）、`opencode-go`、`openai-chat`、`openai-responses`、`google-gemini`、`github-copilot`；按次或 token 计费 |
| **图像生成与编辑** | `POST /v1/images/generations`<br/>`POST /v1/models/{model}:generateContent` | `openai-oauth`、`google-gemini`（文生图及最多 4 张参考图编辑）；按张或 token 计费，不落库 |
| **异步视频生成** | `POST /v1/videos`<br/>`GET /v1/videos/{id}` | `pixverse`（`pixverse-v7` / `pixverse-v6`，T2V / I2V / 首尾帧 / Fusion 多参考）；提交返回 `202`，轮询终态完成时幂等按秒结算 |
| **语音转写（ASR）** | `POST /v1/audio/transcriptions` | `openai-audio`、`qwen`、`openai-oauth`、`elevenlabs`；按音频秒数计费 |
| **语音合成（TTS）** | `POST /v1/audio/speech`<br/>`GET /v1/audio/voices?model=…` | `openai-audio`、`qwen`、`elevenlabs`、`deepseek`、`edge-tts`（免密钥、`$0` 模型费、300+ 神经音色）；按字符或 token 计费 |
| **联网搜索** | `POST /v1/web-search` | `deepseek`（`deepseek-search` 按次）、`openai-search` / `openai-oauth`（按 token）；统一返回 `sources[]` |
| **只读实用接口（0 Gas）** | `GET /v1/models`<br/>`GET /v1/consumer`<br/>`POST /v1/requests/query` | 模型总表归并、当前消费密钥自查（策略/预算/状态）、批量请求实扣费用对账（每次最多 200 笔），均不扣 Gas、不写 D1 |

---

### 6. 经济学：纳美元账本、动态 Gas 控制器与多链 USDC

#### 1) 纳美元双轨账本（0% 抽成 + 1.0× 成本 Gas）

账本全程使用**整数纳美元**（`1 USD = 1,000,000,000 nUSD`），彻底规避浮点误差，并将 **Token 费** 与 **动态 Gas** 分账核算：

- **Token 费（用户间 P2P 转移，Norm `0%` 抽成）**：调用公开市场时，实扣 Token 费 `100%` 记入卖方 `earn_nanos`；自有上游自转自净额恒为 `0`。账户净值恒满足 `净值 = 累计供给 − 累计消费`。
- **动态 Gas（付给 Norm，1.0× Cloudflare 列表价）**：基准单价表直接写入源码 [`src/gas.ts`](src/gas.ts)（随代码进入 `source_sha256` 可复现哈希），从 `300` nUSD 起步，按实际经过的资源逐项累加：
  - Worker 调用 `300` nUSD · 异常日志摊销 `10` nUSD · 基础 CPU `558` nUSD · 出站体积 CPU `448` nUSD/KB（仅与出站体积正相关）· 跨方言桥接 `+100` nUSD · 流式 SSE 拆帧 `+60` nUSD
  - D1 行读 `1` nUSD/行（入口预付 5 行，其余按 `meta.rows_read` 实测）· D1 行写 `1,000` nUSD/行（表行 + 每条二级索引按 `meta.rows_written` 实测）· Analytics Engine 写入 `250` nUSD/次
- **双通道水库 PI 动态 Gas 控制器（[`src/gas-controller.ts`](src/gas-controller.ts)）**：
  - 每日 UTC `00:00` 通过 Cloudflare GraphQL Telemetry 自动拉取前 24 小时全站真实消耗并闭环校准，算法版本 `dual_channel_reservoir_pi_v2`：
  - **通道 A（`cpu_multiplier_bps`）**：对账全站实测 CPU，按统一乘数缩放四项 CPU 单价，守住「谁用谁付」；
  - **通道 B（`read_subsidy_bps`）**：对账免费只读接口、公共运维与自用垫付坏账（含 Anti-Windup 硬上限），按本次请求的直接 Gas 等比乘以 `(1 + read_subsidy_bps / 10000)` 公平摊销。
  - 每一期校准观测与参数变化全部公开在 **`/gas`** 看板与 `GET /api/v1/gas/epochs`。
- **计费边界纪律**：
  - **入口余额闸门**：公开市场调用余额低于 `10,000` nUSD（`$0.00001`）在入口直接 `402` 拒绝（`0` D1 写、`0` 上游请求）。
  - **错误归属**：上游返回 4xx/5xx 或超时免收 Token 费、仅收 Gas；已通过鉴权的客户端 `400` 坏请求按「犯错方付 Gas」实扣（零余额账户不落账防放大 D1 写）。
  - **Mode B 零余额垫付**：自有上游自用且余额不足时，在 `GAS_FRONT_LIMITER` 边缘速率配额内由站点垫付 Gas（有余额账户完全不经过此桶）；提现永远严格校验 `available_nanos >= amount_nanos`，绝不允许透支。

完整单价拆解与降本记录见 [`docs/economics.md`](docs/economics.md)。

#### 2) 多链 USDC 出入金（独立 BaseVault）

Norm 将链上资金层完全委托给独立开源基础设施 **[BaseVault](https://github.com/zccz14/BaseVault)**（生产实例 `https://norm-vault.ntnl.io`），Norm Worker 自身不持有任何链上私钥：

- **四链同址零扫链充值**：通过确定性合约 `BaseVaultDepositRouter`，同一用户在 **Base / Arbitrum / OP / Polygon** 四条链上拥有完全一致的无私钥 `0x…` 专属充值地址（支持交易所直接提币）。入账仅靠单调水表原子同步，非 Base 链余额经 **Circle CCTP v2 Standard（`0` 协议费）** 攒批归集回 Base 单池。
- **多链 USDC 提现与冷热护栏**：先在 Norm D1 原子扣账，再按同一 `id` 幂等请求 BaseVault 签发无过期时间的 **EIP-712 永久支票**（支持 `authority` 零停机热签票轮换与冷金库水位封顶）：
  - **Base 直提**：代发直提（`relay`，固定代发费 `$0.01`，最低 `$0.10`，中继代付 ETH Gas）或钱包自领逃生（`self`，`$0` 手续费，最低 `$0.01`）。
  - **EVM 跨链提现**：经 `BaseVaultCctpRouter` + Circle CCTP v2 Forwarding Service 直达 **Arbitrum / OP / Polygon / Ethereum / Avalanche**，Circle 跨链费 `0` 加价透传。
- **全站匿名公开验资**：`GET /api/v1/funds/reserve` 实时公开全站充值、提现、用户正余额合计、站点可提/已提 Gas、在途 CCTP 归集与链上金库实时 USDC 余额，全程微美元守恒。详见 [`docs/vault.md`](docs/vault.md)。

---

### 7. 安全边界、可复现构建与公开透明面

#### 安全边界（防什么 / 显式信任边界）

| 类别 | 具体边界 |
|---|---|
| **已防御的威胁** | **拖库**：D1 仅存 AES-256-GCM 密文与 Token SHA-256 哈希；**会话劫持**：无密码、无 Cookie、无服务端会话；**管理面重放**：60 秒时间窗 + 幂等键；**暗中篡改转发目标**：上游 `base_url` 钉死入库且不可被请求头覆写；**静默篡改线上代码**：源码与静态产物 SHA-256 公开可复算 |
| **显式信任边界** | 转发运行期必须在 Worker 内存中接触明文密钥与请求内容，同时获取 `NORM_MASTER_KEY` 与 D1 可解封上游密钥；调用 BaseVault 写接口的 `BASEVAULT_API_KEY`（及 BaseVault 侧受冷金库水位封顶约束的 `WITHDRAW_SIGNER_KEY`）属于与 `NORM_MASTER_KEY` 同级的显式信任例外（详见 [`docs/vault.md`](docs/vault.md)）；Cloudflare 托管运行时不在自证范围内；信任白名单按精确主机名过滤，不构成对上游官方身份的密码学证明 |

#### 本地复算线上运行代码

任何人都可以克隆仓库、本地构建并逐字节比对线上运行版本：

```bash
git clone https://github.com/zccz14/norm && cd norm
pnpm install && pnpm build && pnpm attest
# 将输出的 source_sha256 / assets_sha256 与 https://norm.ntnl.io/api/v1/attestation 逐字节核对
# 模型规格库与主机名片目录哈希可在 /api/v1/model-catalog 与 /api/v1/host-catalog 核对
```

#### 匿名公开的透明接口与看板

| 公开端点 | 对应控制台页面 | 公开内容 |
|---|---|---|
| `GET /api/v1/attestation` | [`/attestation`](https://norm.ntnl.io/#/attestation) | 当前线上 `commit`、`built_at`、`source_sha256`、`assets_sha256` 与 CI Run URL |
| `GET /api/v1/pricing` & `/api/v1/gas/epochs` | [`/gas`](https://norm.ntnl.io/#/gas) | 实时生效的动态 Gas 单价表、双通道水库 PI 控制器每期对账账本 |
| `GET /api/v1/funds/reserve` | [`/funds`](https://norm.ntnl.io/#/funds) | 全站充值、提现、用户正余额、站点 Gas 收益与链上 BaseVault 实时 USDC 储备对账 |
| `GET /api/v1/market` & `/api/v1/base-urls` | [`/market`](https://norm.ntnl.io/#/market) · [`/provenance`](https://norm.ntnl.io/#/provenance) | 全站公开挂牌盘口、在线上游主机视图与来源健康度 |
| `GET /api/v1/stats` & `/api/v1/stats/users` | [`/users`](https://norm.ntnl.io/#/users) | 全站吞吐、活跃用户增长与留存统计 |
| `GET /api/v1/analytics/public/*` | [`/provenance`](https://norm.ntnl.io/#/provenance) | 基于 Analytics SQL 绑定的全站主机成功率、协议流向与模型分布（边缘缓存 180s） |
| `GET /api/v1/config-gaps` | — | 部署运行期环境变量、绑定与限流器配置完整性只读自检 |

---

### 8. 自部署、本地开发与工程门禁

Norm 使用 **`cf` CLI** 与 **[`cloudflare.config.ts`](cloudflare.config.ts)** 管理构建、迁移与部署。

#### 自部署一份自己的实例

```bash
git clone https://github.com/zccz14/norm && cd norm
pnpm install

# 1. 创建 D1 数据库，并将返回的 database_id 与自定义域名写入 cloudflare.config.ts
pnpm exec cf d1 create --name norm

# 2. 设置必填 Worker Secret：32 字节 base64url 主密钥（用于 AES-256-GCM 封装上游密钥）
pnpm exec cf workers secrets update NORM_MASTER_KEY \
  --worker norm --type secret_text \
  --text "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"

# 3. 应用远程 D1 迁移
pnpm db:migrate

# 4. 构建并部署 Worker（含可信构建证明自校验请运行 pnpm release）
pnpm deploy
```

> 如需启用链上多链 USDC 出入金，按 [`docs/vault.md`](docs/vault.md) 部署独立 BaseVault 实例并配置 `BASEVAULT_URL` 与 Secret `BASEVAULT_API_KEY`；留空时链上出入金接口自动优雅降级为未激活。GitHub Actions 持续部署与最小权限 Token 指南见 [`docs/deploy.md`](docs/deploy.md)。

#### 本地开发

```bash
# 首次运行：生成本地主密钥（.dev.vars 已加入 .gitignore）并初始化本地 D1
echo "NORM_MASTER_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > .dev.vars
pnpm db:migrate:local

# 常用命令
pnpm dev              # 启动本地 Cloudflare Worker + 本地 D1（cf dev）
pnpm preview          # Vite 前端开发服务器（127.0.0.1:5173）
pnpm check            # TypeScript 双向类型检查 + Vitest 单元测试 + cf build
pnpm attest           # 计算 source_sha256 与 assets_sha256
node scripts/e2e.mjs  # 启动模拟上游，用真实 Ed25519 签名跑端到端断言
```

#### CI/CD 质量门禁与可信发布

- **PR 门禁（[`.github/workflows/pr-check.yml`](.github/workflows/pr-check.yml)）**：每次 PR 与 `main` 推送强制运行 **Sutra 架构契约检查（`sutra check`）**、`pnpm typecheck`、`pnpm test`、`pnpm build`、空库迁移演练（`pnpm db:migrate:local`）与 `pnpm attest`。
- **自动可信发布（[`.github/workflows/release.yml`](.github/workflows/release.yml)）**：`main` 上 `pr-check` 通过后自动执行远程 D1 迁移、初次构建计算 `source_sha256` / `assets_sha256`、注入构建证明二次构建并复核逐字节一致、`cf deploy --prebuilt --force` 发布，最后轮询线上 `/api/v1/attestation` 直到线上哈希与本次构建完全一致。

仓库另含独立子包 [`promo/`](promo/README.md)（Three.js 产品宣传片渲染管线），与主 Worker 及构建哈希完全隔离。

---

## 文档索引

| 文档 | 内容说明 |
|---|---|
| [`docs/spec.md`](docs/spec.md) | 产品与架构完整规格（身份、BYOK、路由、计费、ZDR 与架构取舍） |
| [`docs/api.md`](docs/api.md) | 全部公开端点、管理面（`/api/v1/*`）与转发面（`/v1/*`）接口契约 |
| [`docs/crypto.md`](docs/crypto.md) | 密码学契约（Ed25519 展开密钥、签名与幂等键、AES-256-GCM 封装、Token 哈希） |
| [`docs/economics.md`](docs/economics.md) | 动态 Gas 单价表、双通道水库 PI 校准、Cloudflare 边际成本拆解与降本记录 |
| [`docs/hosts.md`](docs/hosts.md) | 主机名片目录（`catalog/hosts.json`）审核标准与 PR 提交流程 |
| [`docs/vault.md`](docs/vault.md) | 独立 BaseVault、四链同址充值、CCTP v2 跨链提现、公开验资与不可能三角 |
| [`docs/deploy.md`](docs/deploy.md) | 自部署、GitHub Actions 可信发布、最小权限 Token 与线上冒烟脚本 |
| [`docs/roadmap.md`](docs/roadmap.md) | 已完成能力里程碑与后续演进路线 |
