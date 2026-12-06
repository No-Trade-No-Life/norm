<div align="center">

# Norm

**可验证的 AI 中转与 P2P 模型市场。** 一份开源、零留存、构建哈希与计费规则公开可复算的转发与结算协议。

https://norm.ntnl.io

</div>

## 这是什么

Norm 是一个运行在 Cloudflare 边缘基础设施上的 **Serverless AI 中转与点对点（P2P）模型交易市场**：由单个 Cloudflare Worker（Hono + 同源 SPA）、一个 D1 数据库、一个用于链上代发中继的 Durable Object（`BaseRelayerDO`）、Workers Analytics Engine 数据集与 Base 主网不可升级 USDC 金库（`NormVault`）组成。

在 Norm 里，**上游提供商与下游消费者是直接的 P2P 关系，双方在公开规格下进行交易**：

- **中转可验证**：仓库不放任何上游密钥，服务端不签发会话、不留存请求体与响应体；源码与前端产物的 SHA-256 公开在 `/api/v1/attestation`，任何人可独立构建复算。
- **规格下交易**：模型的模态、计费方式与按 token 官方零售价统一维护在受监督的 [`catalog/models.json`](catalog/models.json) 中；上游提供商可逐型号公开上架并按官方价倍率（上限 `100%`）报价，下游消费者通过个人信任主机白名单自主筛选；Token 费用 `100%` 直接转入上游提供方账户，Norm 不抽成，仅按实际 Cloudflare 执行成本收取动态 Gas。

```mermaid
flowchart LR
  User["人 / 浏览器<br/>Ed25519 逐请求签名"] -->|"/api/v1/*"| Admin
  SDK["程序 / SDK / CLI<br/>sk-norm-… Token"] -->|"/v1/*"| Relay

  subgraph CF["Cloudflare 单源部署"]
    direction TB
    Admin["管理面：账户 / 上游与挂牌 / 白名单 / Token / 模型总表"]
    Relay["转发面：模型与白名单筛选 · 自有优先/市场兜底 · 会话亲和<br/>四方言互通桥 · 图像/音频/搜索 · 纳美元记账"]
    DO["BaseRelayerDO<br/>无权限代发中继"]
    D1[("D1<br/>AES-256-GCM 密文 · 账本 · 模型挂牌")]
    AE[("Analytics Engine<br/>请求级分析抄送")]
    Admin --> D1
    Relay --> D1
    Relay --> AE
    Admin --> DO
  end

  Relay -->|"内存现解现用<br/>不留请求/响应内容"| Upstream["上游提供商（P2P 供给方）<br/>OpenAI · Anthropic · Gemini · DeepSeek · Qwen 等"]
  DO -->|"CREATE2 归集 / EIP-712 支票"| Vault["Base 主网 NormVault<br/>不可升级 USDC 金库"]
```

## 五条架构承诺

| 承诺 | 落地方式 |
|---|---|
| **Serverless，单一部署** | 单个 Cloudflare Worker（Hono + 同源静态资源）+ D1 + `BaseRelayerDO` + Analytics Engine。没有常驻业务服务器，静态资源由边缘直出，有请求才计费 |
| **用户自带密钥（BYOK）** | 上游密钥仅在创建或更换时经请求体传一次，服务端以 Worker secret（`NORM_MASTER_KEY`）做 AES-256-GCM 封装入 D1（AAD 绑定 `address\|providerId`），转发时在内存现解现用，不落明文、不写日志 |
| **管理与消费严格隔离** | 管理身份 = 浏览器本地持有的 Ed25519 密钥对（64 字节展开形式 `seed‖publicKey`，兼容 Solana `id.json`，无注册、无密码、无 Cookie）；消费凭据 = `sk-norm-…` Token（库中只存 SHA-256，不绑定上游） |
| **零留存（ZDR）与可复现构建** | 不留存请求体、响应体与明文密钥，D1 仅保存记账所需最小字段；构建哈希公开在 `/api/v1/attestation`，任何人可 `pnpm build && pnpm attest` 本地复算 |
| **公开规格下的 P2P 交易与白名单** | 模型资料与官方价由 [`catalog/models.json`](catalog/models.json) 公开校验；上游 `base_url` 钉死在库中且转发时不可被请求头改写；全站公开模型目录对所有账户可见，真正发起调用时仅允许自有上游与命中个人白名单（`/api/v1/trusted-hosts`）的主机参与选址 |

## 在规格下进行 P2P 交易

Norm 不做黑盒转售，也不把上游与下游隔绝在平台定价背后。双方围绕四项公开规则直接交易：

1. **受监督的模型规格（`catalog/models.json`）**：每条模型记录包含模型名前缀、计费方式（`token` / `duration` / `other`）、输入/输出模态、官方指导价（按 token 的美元 / 1M token，或按秒 / 按字符的美元单位价）及可核对的官方来源链接。每次构建与测试逐条校验格式与排序，并在 `GET /api/v1/model-catalog` 公开内容与规范化 SHA-256。
2. **逐型号公开上架与官方价倍率**：上游提供商无需将整条上游整包开放，可以在上游的模型清单页对**单个型号**独立开启或关闭公开上架（`is_public`），并设置结算倍率 `price_rate_bps`（`100 bps = 1%`，有效范围 `0–10000`，即**公开报价永不高于官方零售价**）：
   ```text
   正式费用 = price_rate_bps × official_price / 10000    （按 token、按秒、按字符同一个公式）
   ```
   有可核对锚点的型号才允许公开上架：官方指导价（按 token、按秒、按字符，或图像的每张价），或搜索型号自带的报价（按成功调用一口价 / 按上游报的 token）；按秒 / 按字符计费的型号倍率乘在单位价上（转写按音频秒数），按张计费的图像型号倍率乘在每张价上；每笔请求的成交倍率写入账本，双方均可逐笔复核；未上架型号仍仅归提供方本人使用。
3. **买家个人信任主机白名单（只管调用，不管看见）**：全站上游主机聚合视图公开在 `GET /api/v1/base-urls`，模型总表（`GET /api/v1/models`）按全站公开片与个人片返回，新账户未配白名单也能先浏览全站可交易模型。用户通过 `/api/v1/trusted-hosts` 维护精确主机名白名单（例如 `api.openai.com`）：自有上游默认受信任，他人公开上架或公共池中的上游只有在主机名命中买家白名单时才允许被实际调用。
4. **选址顺序与点对点结算**：
   - **按模型与白名单筛选**：根据 `provider_models` 排除已拉取清单但不含该型号的上游（尚未拉取清单的保留）；全站无上游提供返回 `404 model_not_served`，全站有上游提供但主机均未加入白名单且名下无自有上游时返回 `403 model_untrusted`（指名需加白名单的主机）。若上游仍回 `400`/`404` 称无该型号，自动清除错误快照与亲和并换候选重试一次。
   - **自有优先，市场兜底**：名下有可用上游时只用自己的；没有时才落入命中白名单的他家公开上架型号或站点公共池（响应 `norm.pool: true` 明示）。
   - **会话亲和**：请求携带 `thread-id` 或 `session-id` 时，在候选不变期间固定路由到同一条上游以保护提示词缓存；不带时按 rendezvous（最高随机权重）稳定分布。
   - **Token 价值 100% 直达上游**：调用他人上游时，实扣的 Token 费直接记入该上游提供方的 `earn_nanos`，Norm 0 抽成。

## 快速上手与两种身份

打开 https://norm.ntnl.io，浏览器会在本地生成一把 Ed25519 密钥——**公钥地址就是账号**，首次签名即自动开户，初始余额为 `0`。添加上游提供商（或配置信任主机白名单调用公开市场）后，即可在控制台工具页或通过 `sk-norm-…` Token 发起调用。

### 两种身份，各管一段

| 角色 | 用途 | 凭据 | 入口前缀 |
|---|---|---|---|
| **管理身份** | 管理账户、资金、上游提供商与挂牌、信任白名单、下游 Token、模型总表 | Ed25519 逐请求签名（私钥仅留浏览器本地） | `/api/v1/*` |
| **消费凭据** | 真正消费：调用模型、音频、图像、联网搜索、拉取上游清单与查询单笔费用 | `sk-norm-…` Token（库中只存 SHA-256） | `/v1/*` |

**两侧互不越界：转发面 `/v1/*` 只认 Token，管理面 `/api/v1/*` 只认签名。** 签名可以管理资源但不能花钱，Token 可以消费但不能改配置。程序侧无需理解签名，也不需要任何 Norm 专有请求头，一把 API Key 即可直接接入主流 SDK 与 CLI：

```bash
# 1) OpenAI SDK / Codex CLI / curl（Authorization: Bearer）
curl https://norm.ntnl.io/v1/chat/completions \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'

# 2) Anthropic SDK / Claude Code（x-api-key）
#    Claude Code 配置：ANTHROPIC_BASE_URL=https://norm.ntnl.io  ANTHROPIC_API_KEY=sk-norm-…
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

## 多模态能力与协议体系

### 两层分离：四方言互通 + 厂商协议零翻译复用

Norm 将「线缆方言」与「上游厂商契约」拆为两层，避免成对翻译的 $M \times N$ 膨胀：

1. **线缆方言层（`Dialect`，4 种）**：`openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`。所有跨方言转换均经统一规范中间态中转（入站 4 段 + 出站 4 段，复杂度为 $4 + 4$）。
2. **上游协议层（`Protocol`，12 种）**：仅声明复用哪一种 `dialect` 并叠加厂商传输与计价契约（固定 `base_url`、路径前缀、会话头、OAuth 刷新、分时价目或专用多模态能力），不包含任何翻译代码。

| 入口端点 | 常见客户端 | `openai-chat`<br/>（含 `opencode-go`、`naive`、`github-copilot`、`qwen`） | `openai-responses`<br/>（含 `deepseek`、`openai-oauth`） | `anthropic-messages` | `google-gemini` |
|---|---|---|---|---|---|
| `POST /v1/chat/completions` | OpenAI SDK / curl | **直通** | 桥接 | 桥接 | 桥接 |
| `POST /v1/responses` | Codex CLI | 桥接 | **直通** | 桥接 | 桥接 |
| `POST /v1/messages` | Anthropic SDK / Claude Code | 桥接 | 桥接 | **直通** | 桥接 |
| `POST /v1/models/{model}:generateContent` | Google SDK | 桥接 | 桥接 | 桥接 | **直通** |

- **同方言直通**：只要入口方言与上游方言一致，请求按原始字节发出、响应原样返回，不破坏厂商扩展字段（仅对 chat 流式补 `stream_options.include_usage` 以便记账）。
- **跨方言桥接**：经规范中间态互译，完整支持流式输出与跨方言 Tool Calling（`tools` / `tool_choice` / `tool_calls` / 工具结果双向转换）。
- **统一模型清单**：`GET /v1/models` 归并为 OpenAI 形状，**不扣 Gas、不写账本**。

### 多模态入口与厂商协议契约

除文本与视觉（`image_url` 多模态内容透传）外，转发面还通过同一把 Token 与同一本账提供图像、音频与联网搜索能力：

| 能力 | 入口端点 | 支持的上游协议与说明 |
|---|---|---|
| **图像生成与编辑** | `POST /v1/images/generations`<br/>`POST /v1/models/{model}:generateContent` | `openai-oauth`（将图像请求转为 Responses 的 `image_generation` 工具调用并返回图片）与 `google-gemini`（支持文生图及最多 4 张参考图编辑），一次往返、不落库 |
| **语音转写（ASR）** | `POST /v1/audio/transcriptions` | `openai-audio`（兼容直通）、`qwen`（走 Qwen 原生多模态接口）、`openai-oauth`（走桌面端 `/backend-api/transcribe`）；按秒计价，价目表未收录型号直接拒单 |
| **语音合成（TTS）** | `POST /v1/audio/speech` | `openai-audio`、`qwen`；返回 WAV 字节流，账单通过响应头返回；按字符或 token 计价，不猜单位 |
| **联网搜索** | `POST /v1/web-search` | 独立端点，**搜索是一种型号**：`deepseek-search`（直连搜索引擎，按次计费）与 `openai-search`（上游宿主模型 + `web_search`，按 token 计费），与聊天型号同一张清单、同一条上架；旧写法 `source` 仍收。统一返回 `sources[]` |

```bash
# 图像生成
curl https://norm.ntnl.io/v1/images/generations \
  -H "Authorization: Bearer sk-norm-…" -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-1","prompt":"minimalist monochrome architectural ring"}'

# 语音转写 / 合成
curl https://norm.ntnl.io/v1/audio/transcriptions \
  -H "Authorization: Bearer sk-norm-…" -F 'file=@sample.wav' -F 'model=qwen-audio-3.0-asr-flash'
curl https://norm.ntnl.io/v1/audio/speech \
  -H "Authorization: Bearer sk-norm-…" -H "Content-Type: application/json" \
  -d '{"input":"你好，世界","model":"qwen3-tts-flash","voice":"Cherry"}' --output speech.wav

# 联网搜索
curl https://norm.ntnl.io/v1/web-search \
  -H "Authorization: Bearer sk-norm-…" -H "Content-Type: application/json" \
  -d '{"source":"deepseek","query":"rust release notes","max_results":5}'
```

**内置厂商契约与上游专属代理**：

- `deepseek`：固定官方基址、复用 `openai-responses` 并按官方高峰/低谷时段与节假日两档计价，同时支持 `deepseek` 搜索协议。
- `opencode-go`：固定官方推理基址、复用 `openai-chat` 并自动派生 `x-opencode-session` 头以复用提示词缓存。
- `naive`：固定基址、复用 `openai-chat`，发往上游前自动剥离上游不回显计费档位的 `service_tier`。
- `qwen`：文本/视觉走兼容层，转写与合成走原生接口。
- `github-copilot`：接入 GitHub Copilot 订阅（复用 `openai-chat`，基址固定为 `https://api.githubcopilot.com`；凭据不是能贴的 API key 而是一次 GitHub 设备码授权——点「连接 GitHub」、在 `github.com/login/device` 敲一串码，Norm 拿到 `ghu_` 令牌后只在调用时换一枚约半小时有效的 Copilot 令牌并写回库；请求一律带上客户端身份头，清单走同一条基址的 `/models`。PAT 换不出 Copilot 令牌，因为换令牌端点只认它认得的 App）。
- `openai-oauth`：接入 ChatGPT 订阅（OAuth 令牌过期前自动刷新写回、强制流式、支持转写与图像生成）。
- **上游专属代理隧道**（[`src/proxy.ts`](src/proxy.ts) / [`src/tunnel.ts`](src/tunnel.ts)）：每条上游可选配置独立的 `http://` 或 `https://` HTTP CONNECT 代理（支持鉴权），使出站请求经代理出口发出并避开 Cloudflare Worker 自动附加的 `cf-*` 保留头。

完整协议清单公开在 `GET /api/v1/protocols`。

## 计费、价值守恒与链上资金

### 动态 Gas 与 Token 费分开结算

所有账本金额统一使用**整数纳美元**（`1 USD = 1,000,000,000` 纳美元，无浮点误差）：

- **动态 Gas 费（付给 Norm，1.0× 成本价）**：单价表写在 [`src/gas.ts`](src/gas.ts)（当前 `GAS_MARGIN_BPS = 0`，公开在 `GET /api/v1/pricing`）。从 **300 纳美元**（Worker 调用）起步，按实际经过的 Cloudflare 资源成本累加：
  - 自有上游稳态同日直通非流式基础为 **3,141 纳美元**（`$0.00000314`：`300` 调用 + `10` 异常日志摊销 + `5` 预留 D1 读 + `576` 基础 CPU + `2,000` 结算 2 行 D1 写 + `250` Analytics Engine 抄送），另按出站体积累加 **+462 纳/KB**（按输出 token × 4 B 折算）与实测额外 D1 行读；
  - 附加项：流式拆帧 `+60`、跨方言桥接 `+100`、当日首次刷新消费者密钥活跃日 `+1,000`、新会话写亲和 `+1,000`、跨用户 P2P Token 转账入账 `+1,000`。
- **Token 费（用户间 P2P 价值转移，Norm 0 抽成）**：按 `input_tokens` / `cached_tokens` / `output_tokens` 分别结算（价目来自 [`catalog/models.json`](catalog/models.json) 或厂商协议分时表，公共上架型号再乘成交倍率 `price_rate_bps / 10000`）；图像按张结算，公共上架的图像型号同样乘 `price_rate_bps / 10000`。
  - 调用**自有上游**时按真价记为自转自（同一账户 `token_spend_nanos` 与 `earn_nanos` 同增，余额只减 Gas）；
  - 调用**他人公开上架或公共池上游**时，实扣的 Token 费直接转入该上游提供方的 `earn_nanos`。
- **供给 / 消费 / 净值**：同一把尺子衡量双边——`累计供给`（`earn_nanos`）记录名下上游被调用的 Token 价值，`累计消费`（`token_spend_nanos`）记录名下下游消耗的 Token 价值，`净值 = 供给 − 消费` 即账户向其他用户提供的净价值；Gas 单独记账，不计入该式。
- **失败规则与余额熔断**：请求已打到上游但返回 4xx/5xx 或超时时，照收 Gas、免收 Token 费；未打到上游的校验失败不记账不扣费。
  - **正式计费（当前，[`src/gas.ts`](src/gas.ts) 中 `ALLOW_OVERDRAFT = false`）**：余额低于安全阈值 `MIN_BALANCE_NANOS = 10,000`（`$0.00001`）返回 `402 insufficient_balance`（0 次 D1 写、0 次上游调用；归属要在选址之后才知道，所以余额不足的他人上游请求晚在选址那几次只读查询之后被拒，仍然 0 写库），推理余额永不为负，扣不满的差额记入 `unbilled_nanos` 而不是把余额扣成负数；
  - **自有上游（自转自）的 Gas 由站点垫付，不设额度**：自转自的 Token 费在同一个账户里自收自付、净额恒为 0，站点真实付出的只有 Gas，所以余额耗尽（甚至已经为负）后调用**自己名下**的上游仍然放行，Gas 照实记账、余额可以一直为负；他人 / 公共池上游一分不垫（那会变成替用户垫别人的 Token 钱），那一侧仍是「扣不满就少扣、差额记 `unbilled_nanos`」。不设每账户额度是因为账户本身免费：额度挡不住换号，只会让真正在用的人去换号；
  - **提现永远不允许透支**：无论 `ALLOW_OVERDRAFT` 取值，提现都严格校验 `available_nanos >= amount_nanos`；测试期历史欠费账户在下一次充值前会被入口闸门拒绝。
- **纯读零写库**：`GET /v1/models` 与管理面读接口不计费、不产生写库副作用。

> Norm 坚持 1.0× 成本价计费与工程降本直接反哺用户（减少 D1 写库、关闭逐请求 invocation logs、精简索引都会自动体现在单价表里），不做烧钱补贴，也不做黑盒倍率。详细拆解见 [`docs/economics.md`](docs/economics.md)。

### 链上出入金与公开验资（Base 原生 USDC）

Norm 已在 Base 主网（Chain ID `8453`）部署不可升级资金金库 [`contracts/src/NormVault.sol`](contracts/src/NormVault.sol)（`0xfa43B9c0202252Ab397F5AcFD7a67Ac807878fD8`），无 `owner`、无 `pause`、无代理升级与管理后门：

- **零扫链充值（支持交易所直提）**：根据用户的 Ed25519 公钥经 `CREATE2` 推导专属无私钥 Base 地址（`NormSweeper`），可直接从任意交易所或钱包提 Base 原生 USDC；同步时仅需一次 `eth_call` 读取单调水表 `totalDeposited + balanceOf` 差额原子入账，无需 7×24 后台扫链进程。
- **两种提现模式**：每次提现均签发一张无过期时间的 EIP-712 永久支票：
  - **代发直提（`relay`）**：固定代发费 `$0.01`（最低 `$0.10`），由同 Worker 内的单实例 `BaseRelayerDO` 无权限代付 Base ETH Gas 广播上链（现金不足时自动原子执行 `sweepAndWithdraw`），可直接提回交易所；
  - **钱包自领（`self`）**：`$0` 手续费（最低 `$0.01`），用户可随时用自有钱包在链上直接调用 `NormVault.withdraw(...)` 无许可自领逃生。
- **全站匿名公开验资**：`GET /api/v1/funds/reserve` 实时公开全站累计充值、用户提现、用户正余额合计、历史测试期欠费缺口、自有上游垫付的 Gas 缺口、站点可提/已提 Gas 与链上 `NormVault` 实时 USDC 余额。站点提取实收 Gas 与用户共用同一条支票路径，上限由守恒式在 D1 单句原子限制，绝不挪用用户正余额。详见 [`docs/vault.md`](docs/vault.md)。

## 安全边界与可复现构建

Norm 将「防什么、不防什么」完整公开：

- **防什么**：拖库（D1 仅有 AES-256-GCM 密文与 Token SHA-256）、会话劫持（无密码、无 Cookie、无服务端会话）、管理面重放（60 秒时间窗 + 幂等键）、暗中篡改转发目的地（`base_url` 钉死入库，忽略覆盖头）、静默篡改线上逻辑（源码与前端产物哈希公开）。
- **不防什么**：转发运行期必然在内存中接触明文密钥与明文内容，因此同时拿到 `NORM_MASTER_KEY` 与 D1 即可解封上游密钥；链上出金的 `WITHDRAW_SIGNER_KEY` 是与 `NORM_MASTER_KEY` 同级的显式信任例外（源于链下微计费、极简接入与去托管之间的不可能三角，详见 [`docs/vault.md`](docs/vault.md)）；Cloudflare Workers 托管运行时本身不在自证范围内；个人信任白名单按精确主机名过滤，不是上游官方身份的密码学证明。

**本地复算线上运行代码：**

```bash
git clone https://github.com/No-Trade-No-Life/norm && cd norm
pnpm install && pnpm build && pnpm attest
# 将输出的 source_sha256 / assets_sha256 与 https://norm.ntnl.io/api/v1/attestation 逐字对照
# 模型资料库哈希可在 https://norm.ntnl.io/api/v1/model-catalog 核对 sha256
```

## 自己部署一份

任何人都可以独立部署一套 Norm，不同实例之间没有任何信任依赖：

```bash
pnpm install
pnpm exec wrangler d1 create norm               # 1. 将返回的 database_id 填入 wrangler.jsonc
                                                # 2. 按需修改 wrangler.jsonc 中的 routes、POOL_ADMIN_ADDRESSES 等变量
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=' \
  | pnpm exec wrangler secret put NORM_MASTER_KEY --config wrangler.jsonc
                                                # 3. 必填：32 字节 base64url 主密钥（缺失会 500）
pnpm db:migrate                                 # 4. 应用远程 D1 迁移
pnpm deploy                                     # 5. 构建前端并部署 Worker（写入构建证明请用 pnpm release）
```

如需启用 Base USDC 链上出入金，按 [`docs/vault.md`](docs/vault.md) 部署 `NormVault`，配置 `BASE_VAULT_ADDRESS` / `BASE_SWEEPER_INIT_CODE_HASH` / `BASE_WITHDRAW_SIGNER_ADDRESS`，并通过 `wrangler secret put` 写入 `WITHDRAW_SIGNER_KEY` 与 `RELAYER_ETH_KEY`（留空则链上出入金接口优雅降级为未激活）。完整 CI 自动发布与最小权限 Token 指南见 [`docs/deploy.md`](docs/deploy.md)。

## 本地开发

首次运行前准备本地主密钥与本地 D1 迁移（`.dev.vars` 已加入 `.gitignore`）：

```bash
echo "NORM_MASTER_KEY=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > .dev.vars
pnpm db:migrate:local
```

常用命令：

```bash
pnpm dev              # wrangler dev（127.0.0.1:8787），本地 Worker + 本地 D1
pnpm preview          # Vite 前端开发服（127.0.0.1:5173），/api 与 /v1 代理到 8787
pnpm check            # typecheck + vitest 单元测试 + vite build
node scripts/e2e.mjs  # 启动模拟上游，用真实签名打本地 Worker 跑端到端断言
pnpm attest           # 计算 source_sha256 / assets_sha256，与 /api/v1/attestation 对照
```

仓库另含独立子包 [`promo/`](promo/README.md)（Three.js 产品宣传片实时片场与 1080p 60fps 渲染管线），与主 Worker 及构建哈希完全隔离。

## 文档索引

| 文档 | 内容 |
|---|---|
| [`docs/spec.md`](docs/spec.md) | 产品与架构完整规格（身份、BYOK、路由、计费、ZDR、取舍） |
| [`docs/api.md`](docs/api.md) | 全部公开、管理面（`/api/v1/*`）与转发面（`/v1/*`）接口契约 |
| [`docs/crypto.md`](docs/crypto.md) | 密码学契约（Ed25519 展开密钥、签名与幂等键、AES-256-GCM 封装、Token 哈希） |
| [`docs/economics.md`](docs/economics.md) | 动态 Gas 单价表、Cloudflare 边际成本拆解、日志建模与降本记录 |
| [`docs/vault.md`](docs/vault.md) | Base 原生 USDC 不可升级金库、零扫链水表、代发/自领提现、公开验资与不可能三角 |
| [`docs/deploy.md`](docs/deploy.md) | 自部署、GitHub Actions 可信发布、最小权限 Token 与线上冒烟 |
| [`docs/roadmap.md`](docs/roadmap.md) | 已完成能力与后续路线 |
