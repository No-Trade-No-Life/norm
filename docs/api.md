# Norm API

Base: `https://norm.ntnl.io`。

两种身份，职责不同，按前缀划分：

| 前缀 | 接受什么 | 用来干什么 |
|---|---|---|
| `/api/v1/*` | **只**接受 Ed25519 请求签名 | 管理面：账户、上游提供商、下游消费者 Token，都是「浏览器里的人在操作」 |
| `/v1/*` | **只**接受 `Authorization: Bearer sk-norm-…`（`x-api-key` / `x-goog-api-key` 同义） | 转发面：消费。程序拿一条 Token 就能调用，没有任何 Norm 专有的头 |

一句话：**身份只管资源，消费只用一个 api key。** 转发面没有签名入口——签名能管资源，不能花钱，
所以 `POST /v1/chat/completions` 带着 `X-Norm-Address` 那三个头来，只会拿到 `401 consumer_key_required`。
下游 Token 不绑定上游提供商，消费侧也没有任何 Norm 专有的头：走哪条上游由服务端按
「自己的上游优先、公开市场兜底、会话粘住」自己挑。

公开接口（`health` / `stats` / `base-urls` / `attestation`）两种都不需要。

## 全站限速

`/api/v1/*` 与 `/v1/*` 在鉴权与任何 D1 查询之前先过一层边缘限速（Cloudflare 原生 Rate Limiting
Binding，每 PoP 本地计数、0 次 D1 读写）。超限时：

| 状态码 | `error` | 响应 |
|---|---|---|
| `429` | `rate_limited` | `{ "error": "rate_limited", "message": "全站请求频率过高，请稍后重试" }`，带响应头 `Retry-After: 10` |

`GET /api/v1/health` 与 `GET /api/v1/attestation` **豁免**这层限速：部署流水线的 smoke test 与线上
自检不能被误拦。限流器自身异常或未绑定时 fail-open（放行）。

转发面的免费 Gas 垫付另有独立的 30 次 / 60 秒全站上限，只作用于零余额账户的自转自垫付（见
`docs/economics.md`）：超限后入口直接 `402 insufficient_balance`，提示说明垫付已达速率上限、充值后
可无限制调用；有余额的账户完全不经过这个桶，不受任何影响。

## 签名

```
message = "norm-v1\n" + METHOD + "\n" + PATH + "\n" + timestamp + "\n" + sha256hex(body)
```

请求头：`X-Norm-Address`、`X-Norm-Timestamp`、`X-Norm-Signature`（公钥与签名为 base58，时间戳为十进制 unix 秒）。

超过时间窗（±60 秒）的签名一律 `401 timestamp_out_of_window`。传输层全程走 TLS，服务端不维护 nonce / 重放表。

## 公开

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/health` | `{ok, service, version, now}` |
| GET | `/api/v1/stats` | `{principals, providers, requests, gas_spend_nanos, token_spend_nanos, earn_nanos, spend_nanos, window_hours}`（`providers` 只计启用的） |
| GET | `/api/v1/base-urls` | 按 base_url 聚合的全站上游客观视图（不含个人信任判断） |
| GET | `/api/v1/attestation` | 构建证明 |
| GET | `/api/v1/config-gaps` | 全站配置与信息缺失巡检报告（集中列出缺目录条目/缺官方价模型、未归属厂商、目录未填价条目与运行期配置缺口；不含任何用户或上游隐私字段；支持 `?category=` / `?severity=` / `?code=` 过滤） |

`/api/v1/attestation` 的 `policy` 只给机器可读的编号，措辞由客户端自己决定（英文界面不该显示中文句子）：

| 字段 | 取值 | 含义 |
|---|---|---|
| `policy.logs` | `no-bodies` | 不留请求体、不留响应体、不留上游提供商密钥 |
| `policy.storage` | `billing-fields-only` | D1 只存记账所需的最小字段 |
| `policy.keys` | `sealed-at-rest` | 上游提供商密钥仅在创建/更换时提交一次，服务端 AES-256-GCM 封装存库，库里只有密文 |

不在表里的取值原样显示——后端新增一条策略不会让前端白屏或吞掉信息。

### 配置缺失巡检（无需签名）

`GET /api/v1/config-gaps` 面向自动化巡检工具（如 Cybion 终极机器）集中输出全站配置与信息缺失项，严格不返回任何账户地址、上游 ID、备注、基址或密钥值。

可选查询参数（均支持逗号分隔多值，非法取值返回 `400 invalid_filter`）：

- `category`：`model` / `catalog` / `runtime`
- `severity`：`error` / `warning`
- `code`：`missing_catalog_entry` / `missing_official_price` / `unknown_vendor` / `catalog_price_missing` / `runtime_config_missing`

响应顶层含 `ok`（过滤后 `summary.total === 0`）、`checked_at`、`catalog`、`filters`、`summary` 与按严重程度排序的 `items[]`（每项含 `code` / `category` / `severity` / `target` / `message` / `action` / `files` / `details`）。对已核实无官方统一价、在 `catalog/models.json` 写明 `note` 且 `public_listings === 0` 的模型不报 `missing_official_price`（若存在公开上架则仍报 `error`）。

```bash
# 巡检阻断级配置缺失（例如活跃模型缺目录或官方价、半配置变量）；无缺口时退出 0
curl -fsS "https://norm.ntnl.io/api/v1/config-gaps?severity=error" | jq -e '.ok == true'
```

### 公开验资（无需签名）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/funds/reserve` | 匿名公开链上金库配置（`vault_address` / `deposit_router_address` / `cctp_router_address` / `usdc_address` / `signer_address` / `deposit_rails` / `withdrawal_rails`）、全站账本聚合数（含 `in_flight_cctp_usdc_raw` 在途归集）、金库实时 USDC 余额及近期站点 Gas 提取与 CCTP 归集审计列表 |
| GET | `/api/v1/funds/cctp-quote` | 匿名实时查询 CCTP v2 跨链提现费率报价（`?rail=arb-usdc&amount_nanos=...&mode=relay\|self`），0 D1 写入，透明透传 Circle Iris v2 Fast + Forwarding 费用估算与链上 `maxFee` 上限 |

## 资金（签名，全 EVM 同址统一充值 + Base 统一流动性金库 + EVM CCTP v2 跨链提现）

详见 `docs/vault.md`。当 `BASEVAULT_URL` 或 `BASEVAULT_API_KEY` 未配置时，`GET /api/v1/funds` 返回 `enabled: false`，写接口返回 `503 vault_not_configured`；接入独立 BaseVault 后自动启用 Base / Arbitrum / OP / Polygon 四链同址充值与 Base + 五链 CCTP v2 提现。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/funds` | 向 BaseVault 查询当前账户的专属充值地址（`BaseVaultDepositRouter` 四链同址 `0x...`）、各链本地水表快照（`deposit_rails`）、可用提现链路清单（`withdrawal_rails`）、余额及提现记录（每条附带永久 EIP-712 支票） |
| POST | `/api/v1/funds/sync` | 调用 BaseVault 同步各充值链单调水表，将新到账 USDC 增量按 `bv:<rail>` 命名空间经乐观锁原子入账至 `principals.recharge_nanos` 与 `ledger`（源链 0 费用 CCTP Standard 由 BaseVault 攒批回流 Base） |
| POST | `/api/v1/funds/withdraw` | 发起提现（`{ rail?: "base-usdc" \| "arb-usdc" \| "op-usdc" \| "polygon-usdc" \| "eth-usdc" \| "avax-usdc", recipient, amount_nanos, mode: "relay" \| "self" }`）。先在 D1 单句原子扣账并落本地订单，再按同 `id` 幂等调用 BaseVault 签发永久支票（Base 直提走 `BaseVault.withdraw`，跨链经 `BaseVaultCctpRouter` + Circle CCTP v2 Forwarding Service）。`relay` 收固定 `$0.01` 代发费由 BaseVault 无状态中继广播；`self` 0 代发费供钱包自领。提现永不允许透支 |
| POST | `/api/v1/funds/withdrawals/{id}/refresh` | 刷新单笔提现状态：若本地尚未写回 `voucher_sig`（跨服务断网），按原 `id` 向 BaseVault 幂等重放补签；否则推进链上回执 / Circle Iris v2 Forwarding 目标链 Mint 状态 |
| POST | `/api/v1/funds/gas-withdraw` | 仅 `GAS_TREASURY_ADDRESSES` 清单内地址可调用；受守恒式单句 SQL 原子限制上限，走同一条 BaseVault 支票路径并公开记入 `gas_withdrawals`（合约不单独设管理员提款入口） |

## 身份

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/auth/login` | 签名访问一次即开户。返回 `{address, balance_nanos, created}` |

## 账户（签名）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/account/me` | `{address, label, balance_nanos, recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, spend_nanos, net_supply_nanos, withdraw_nanos, requests, providers, usage:{input_tokens,cached_tokens,output_tokens}, billed:{gas_fee_nanos,gas_billed_nanos,token_nanos,token_billed_nanos,unbilled_nanos}, earned:{requests,input_tokens,cached_tokens,output_tokens,token_nanos}, latency:{avg_first_token_ms,avg_latency_ms,streamed_requests,tps}}` |
| GET | `/api/v1/account/usage?limit=50&before=<request_id>` | 消费请求记录（不含内容），按 `request_id`（UUID v7）倒序游标翻页；每行顺带 `provider_label`（按 `providers` 主键查出），明细页不必再拉聚合 |
| GET | `/api/v1/account/earnings?limit=50&before=<request_id>` | 上游 Token 收入记录（他人调用本账户上游转入的 Token 明细，含 `earn_before_nanos` / `earn_after_nanos`） |
| GET | `/api/v1/account/ledger?limit=50&cursor=<rowid>` | 账户级记账流水（充值 / 提现），游标是上一页最后一行的 `cursor` |
| GET | `/api/v1/account/usage/by-consumer?days=30` | 按下游消费者密钥聚合：`{consumer_id, consumer_name, key_hint, requests, input_tokens, cached_tokens, output_tokens, gas_fee_nanos, token_nanos, fee_nanos}`。`days` 是时间窗（缺省或 `0` = 全部历史），服务端按 UUID v7 主键区间切，不扫窗外历史 |
| GET | `/api/v1/account/usage/by-provider?days=30` | 按上游提供商聚合（同上，`provider_id` / `provider_label` / `is_own`），时间窗同 `by-consumer` |

请求记录里每一行都能自己重算一遍：

```
fee_nanos = gas_billed_nanos + token_billed_nanos = gas_fee_nanos + token_nanos − unbilled_nanos
```

Gas 费（付给 Norm）与 Token 费（上游那边的 Token 价值）分开处理：
- 调用**自己的上游**（`provider_user === address`）：Token 费按真价记成**自转自**——同一账户的
  `token_spend_nanos` 与 `earn_nanos` 同增，余额只减 Gas（所以 `token_nanos` 不是 0，账本才答得出
  「这次实际花了多少钱」）；响应里 `norm.token_self_nanos` 就是其中自己转给自己的那一部分，
  **余额变化 = `fee_nanos` − `token_self_nanos`**；
- 调用**他人公开上架上游**（`provider_user !== address`）：先扣 Gas，余下余额扣 `token_billed_nanos` 并等额转入 `provider_user` 的 `earn_nanos`（记录在 `earn_before_nanos` / `earn_after_nanos`）。

### 累计供给、累计消费与净值

同一把尺子量两端：

- **累计供给**（`earn_nanos`）：你的上游被调用产生过的 Token 价值——他人调用你的上游，或你自己用
  自有上游（自转自）；
- **累计消费**（`token_spend_nanos`）：你的下游调用产生过的 Token 价值——打到他人公开上架上游，或打到
  你自己的上游；
- **净值**（`net_supply_nanos = earn_nanos − token_spend_nanos`）：你给其他用户提供的净值。自己用自己的
  上游时两边同增，净值不动；Gas 不进这条算式，它付给 Norm。

`latency.tps` 是端到端速度：

```
tps = Σoutput_tokens / Σlatency_ms   // 含首字，算上全部真正产出了字的调用（含非流式）
```

用「先求和再相除」，不是「每一笔的比值取平均」——后者会让 3 个 token 的回答与 3000 个的等权。
`null` 表示没有可算的样本。不扣首字：等首字的时间也是用户等掉的时间；扣掉首字之后那个数
取决于上游何时攒批下发（一帧塞进几百 token 就会读出上千 tok/s），不是可信的测速。

`input_tokens` **含**缓存命中，`cached_tokens` 是其中命中上游提供商缓存的量（按便宜的价算），
`output_tokens` 单独计价。余额不够时 `unbilled_nanos` 大于 0，上游提供方仅收到实际扣到的 `token_billed_nanos`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/pricing` | 公开价目表：`{unit, default, models, protocols, gas_fee}`，单位是**纳美元 / 每百万 token** |
| GET | `/api/v1/model-catalog` | 公开的模型资料（模态 + 官方价）：`{version, updated_at, sha256, count, models:[{match, billing, input, output, price?, nanos?, source, checked_at, note?}]}`；`billing` 是 `token` / `duration` / `other`（价目按计费方式分两种形态：按 token 的 `{input, cached, output}` 只挂在 `token` 上，按单位的 `{unit, amount}` 只挂在 `duration`（`second`）/ `other`（`character`）上）；`nanos` 是同一价目的账本单位（纳美元 / 1M token 或纳美元 / 单位）；带 `ETag`，内容没变回 `304` |
| GET | `/api/v1/host-catalog` | 公开的主机名片目录（`catalog/hosts.json`）：`{version, updated_at, sha256, count, hosts:[{host, name, name_zh?, category, vendor?, tagline, description, website, docs_url?, tags?, checked_at}]}`；`category` 为 `official`（官方直连）或 `relay`（认证路由/中转站），带 `ETag`，内容未变回 `304`；提交指引见 [`docs/hosts.md`](hosts.md) |
| GET | `/api/v1/protocols` | 协议契约：`{items:[{protocol, dialect, base_url, fields, oauth, oauth_flow, stream_only, audio, image, search, balance}]}`，前端据此「先选协议、再渲染字段与能力入口」 |

`models` 是通用平表（一个型号一个价）；`protocols` 是协议自带的定价模式——目前只有
`deepseek`：同一批型号两档价（`peak` / `off_peak`），外加 `peak_windows_utc`、
`peak_weekdays`（ISO：1 = 周一）与 `off_peak_days`（法定节假日）。平表里 DeepSeek 只有
高峰价，低谷价只在那条协议上生效。

## 上游提供商（签名）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/providers` | 本人的上游提供商（含密文与 hint，不含明文密钥） |
| POST | `/api/v1/providers` | 新建，body 见下 |
| PATCH | `/api/v1/providers/:id` | 编辑已保存的配置，body 同下（全部可选，密钥留空即不改） |
| POST | `/api/v1/providers/:id/enabled` | `{enabled: bool}`，禁用/启用 |
| GET | `/api/v1/providers/:id/balance` | 按协议实时查询上游余额 / 额度，**只答不写**（带 `Cache-Control: no-store`）：`{id, protocol, supported, ok, fetched_at, latency_ms, available, plan, unlimited, balances, windows, raw, error}`；当前支持 `deepseek`（`GET /user/balance`）、`opencode-go`（`GET /v1/usage`）、`openai-oauth`（`GET /backend-api/wham/usage`，自动刷新 OAuth 凭据并复用代理）、`github-copilot`（`GET https://api.github.com/copilot_internal/user`，直用长效 `github_token`）、`pixverse`（`GET /openapi/v2/account/balance`）、`sand-ai` / `sand-ai-cn`（`GET /v1/balance`）、`derouter`（`GET https://cf-api.derouter.ai/balance`，401/403 时自动回退 `/sub-key/balance` 兼容 Client Key）、`aihubmix`（`GET /dashboard/billing/remain`，自动识别无上限 Key 的负值与 `100000000` 哨兵）、`sub2api`（`GET /v1/usage`，区分钱包余额、Key 配额与日/周/月订阅窗口）、`new-api`（优先 `GET /api/usage/token/` + `GET /api/status` 按真实单位换算，旧站回退 `/v1/dashboard/billing/subscription` + `usage`）、`moonshot` / `moonshot-intl`（`GET /v1/users/me/balance`）、`xiaomi-mimo`（`GET /v1/platform/balance`）；其余协议回 `supported: false` |
| GET | `/api/v1/providers/:id/models` | 这条上游的清单：`{id, models:[{model, modalities, fetched_at}], models_fetched_at}` |
| POST | `/api/v1/providers/:id/models` | `{model: string}`，手动加一行（已在清单里 → `409 model_exists`） |
| DELETE | `/api/v1/providers/:id/models/{model}` | 手动删一行（不在清单里 → `404 model_not_found`） |
| POST | `/api/v1/providers/:id/models/probe` | 现在就问一次上游，**只答不写**：`{ok, models:[{model, modalities}], error}` |
| POST | `/api/v1/providers/:id/models/apply` | `{models:[{model, modalities?}]}`，把勾中的那几个**补进**清单（已有的不动），答 `{id, added, models, models_fetched_at}` |
| POST | `/api/v1/providers/:id/models/remove` | `{models:[string]}`，**删掉**点名的那些（别的行不动），答 `{id, models, count}`；全都不在清单里 → `404 model_not_found` |
| DELETE | `/api/v1/providers/:id` | 撤销 |
| POST | `/api/v1/providers/copilot/device/start` | GitHub 设备码授权第一步：`{device_code, user_code, verification_uri, interval, expires_in}`（服务端不存流程状态） |
| POST | `/api/v1/providers/copilot/device/poll` | 第二步（反复执行）：`{device_code}` → `pending` / `slow_down` / `expired` / `denied`，成了回 `{state:'ok', provider_key, login}` |

基址从哪来由**协议**决定（见 `GET /api/v1/protocols` 的 `base_url` / `fields`）：四条通用方言
要 `base_url` + `provider_key`；`deepseek` / `qwen` / `naive` / `github-copilot` / `openai-oauth` 的基址由协议钉死，只填凭据。
给固定基址的协议另填一个不同的 `base_url` 会被拒（`400 base_url_fixed`）——那不是在配置，
是在以为它能选。

`github-copilot` 与 `openai-oauth` 一样是「连接」而不是「贴密钥」，但手势是设备码：点「连接 GitHub」
→ 打开 `github.com/login/device` 输入一串码 → 浏览器里轮询，成了就把一枚 `ghu_…` 交回来当
`provider_key`。两个端点各自**不存任何流程状态**（`device_code` 只在这只浏览器与 GitHub 之间流转），
也不需要 `client_secret`——设备码流程是公共客户端。换令牌端点只认它认得的 GitHub App 发的令牌，
所以 PAT（`ghp_` / `github_pat_`）在这条协议上换不出东西：这不是 Norm 的限制，是上游的。

`openai-oauth` **只填凭据**（它还能出图、搜索与转写：图像走 `image_generation` 工具，
搜索由 Norm 包 `web_search`，转写走桌面端点的 `chatgpt-desktop` 方言）：基址钉死为官方地址 `https://chatgpt.com/backend-api/codex`，
`fields` 里没有 `base_url`。但这条上游还要一条 `proxy_url`：Worker 的 `fetch` 会在出站请求上盖
`cf-worker` / `cf-connecting-ip`，chatgpt.com 见到直接 403（实测：直连 200、从边缘出去 403、
换成真实 IP 也一样）；隧道里的字节由代理重新发出，这些头不存在。语义与 OpenAI-LB 的
`http_proxy_url` 完全一致——「打给谁」是协议的常量，「从哪儿出去」是这条上游的配置。
配方见 `docs/deploy.md` 末节。

```jsonc
// POST /api/v1/providers  → 201 { id }
{
  "label": "OpenAI 个人",                     // 可选，人看的名字。不填 / 空串 / null 都是
                                            // 「没有标签」，库里存 NULL，页面改用主机名认它
  "base_url": "https://api.openai.com/v1",    // 通用方言必填；创建后只有本人能改。
                                            // 厂商协议（deepseek / qwen / minimax / minimax-intl / moonshot /
                                            // moonshot-intl / zhipu / z-ai / volcengine / qianfan / hunyuan /
                                            // stepfun / xiaomi-mimo / longcat / ant-ling / opencode-go / naive /
                                            // github-copilot / derouter / zerouter / aihubmix / typesafe / elevenlabs / edge-tts / pixverse）
                                            // 的基址由协议给定，不能也不用填
  "provider_key": "sk-…",                     // 明文，只在这一次请求里；服务端立刻 AES-256-GCM 封装

  // 可选。protocol 默认走现代的 openai-responses；
  // enabled 默认 true——新加的一条上游提供商就是拿来用的，禁用是用户主动做的减法。
  "protocol": "openai-responses",    // openai-responses | anthropic-messages
                                     // | google-gemini | openai-chat（Legacy）
                                     // | deepseek（说 Responses，按官方时段分两档计价）
                                     // | opencode-go（说 Responses，基址是 OpenCode Go 官方推理面，
                                     //    每个请求自动带 x-opencode-session 与 safety_identifier）
                                     // | naive（说 Chat，基址是 NaiveAI 官方的 /v1，
                                     //    发出去之前剥掉 service_tier）
                                     // | github-copilot（对外说 Responses、内部适配 Copilot /chat/completions
                                     //    保留思考签名，基址是 api.githubcopilot.com，
                                     //    provider_key 是「连接 GitHub」设备码授权发的 ghu_ 令牌，
                                     //    转发前换一枚约半小时有效的 Copilot 令牌；PAT 换不出来）
                                     // | derouter（基址是 api-direct.derouter.ai，协议内按模型族
                                     //    路由方言：Claude 走 Anthropic Messages，GPT 走 OpenAI Responses，
                                     //    余额查 cf-api.derouter.ai 并兼容 Account Key / Client Key）
                                     // | zerouter（基址是 api.zerouter.ai，协议内按模型族路由四种原生方言：
                                     //    Claude / Kimi 走 /v1/messages、Gemini / Gemma 走 /v1beta、
                                     //    现代 GPT / o / Codex / Grok 走 /v1/responses、third-party/* 与其余
                                     //    模型走 /v1/chat/completions；清单与验密走 GET /v1/models）
                                     // | aihubmix（基址是 aihubmix.com，协议内按模型族路由四种原生方言：
                                     //    Claude 走 /v1/messages、Gemini 走 /gemini/v1beta、现代 GPT/o/Codex
                                     //    走 /v1/responses、其余走 /v1/chat/completions；支持 /v1/embeddings
                                     //    与 /dashboard/billing/remain 实时验密和余额查询）
                                     // | sub2api（自建 Sub2API 中转站，需填写站点 base_url，自动剥离末尾 /v1 或 /v1beta；
                                     //    协议内按模型族路由四种原生方言：Claude 走 /v1/messages、Gemini 走 /v1beta、
                                     //    现代 GPT/o/Codex 走 /v1/responses、其余走 /v1/chat/completions；支持
                                     //    /v1/embeddings 与 /v1/usage 实时余额及订阅窗口查询）
                                     // | new-api（自建 New API / One API 中转站，需填写站点 base_url，自动剥离末尾
                                     //    /v1 或 /v1beta；协议内按模型族路由四种原生方言：Claude 走 /v1/messages、
                                     //    Gemini 走 /v1beta、现代 GPT/o/Codex 走 /v1/responses、其余走
                                     //    /v1/chat/completions；支持 /v1/embeddings 与 /api/usage/token/ 实时额度查询）
                                     // | typesafe（基址是 api.typesafe.ai，直连 TypeSafe AI 原生 System One
                                     //    决策模型接口 POST /v1/systemone，仅需 API Key，支持 jev-1.16.0 /
                                     //    jev-1.14.0 / jev-1.13.0 及 jev-latest / jev-preview）
                                     // | minimax / minimax-intl（MiniMax 国内站 api.minimax.cn/v1 与国际站 api.minimax.io/v1）
                                     // | moonshot / moonshot-intl（月之暗面 Kimi 国内站 api.moonshot.cn/v1 与国际站 api.moonshot.ai/v1，含 /users/me/balance 实时余额查询）
                                     // | zhipu / z-ai（智谱 AI 国内站 open.bigmodel.cn/api/paas/v4 与国际站 api.z.ai/api/paas/v4，含向量嵌入）
                                     // | volcengine（字节火山方舟 ark.cn-beijing.volces.com/api/v3，含向量嵌入）
                                     // | qianfan（百度千帆 qianfan.baidubce.com/v2，含向量嵌入）
                                     // | hunyuan（腾讯云 TokenHub tokenhub.tencentmaas.com/v1，含向量嵌入）
                                     // | stepfun（阶跃星辰 api.stepfun.com/v1）
                                     // | xiaomi-mimo（小米 MiMo api.xiaomimimo.com/v1，含 /platform/balance 实时余额查询）
                                     // | longcat（美团 LongCat api.longcat.chat/openai/v1）
                                     // | ant-ling（蚂蚁百灵 api.ant-ling.com/v1）
                                     // | qwen / openai-oauth / openai-search / openai-audio
  "enabled": true,                  // 禁用后不参与选址

  // 可选。这条上游专用的 HTTP 代理（CONNECT 隧道）：http://host:port，可带 user:pass。
  // 填了它，这次请求就从代理出去——目标站看到的不是 Cloudflare 的边缘出口，也没有 cf-* 头。
  // 不填 = 直连。与 base_url 正交：一个决定「打给谁」，一个决定「从哪儿出去」。
  "proxy_url": "http://user:pass@1.2.3.4:8888"
}
```

`key_hint` 由服务端从明文算出（前 4 + `…` + 后 4），不接受客户端自报——否则提示与真实密钥可以不一致。
这也是已保存密钥**唯一**的展示方式：`PATCH` 只能替换它（`provider_key` 给新值就重新封装并更新提示），
没有任何一条路径能把明文读回来。

`PATCH /api/v1/providers/:id` 的字段全部可选：`label` / `protocol` / `enabled` /
`base_url` / `provider_key` / `proxy_url`。`proxy_url` 有三种意思：字段不出现 = 保持原值、
空串 = 拆掉这条代理、有值 = 换一条。`label` 也有三种意思：不出现 = 保持原值、`null` 或空串 = 清掉标签、
有值 = 换一个名字——**它从来不是必填项**，没有标签的上游照样选址、照样记账。
基址仍由协议决定——固定基址的协议不接受另一个地址（`400 base_url_fixed`）；
从固定基址换到通用方言时要带上新的 `base_url`，否则 `400 base_url_invalid`。

响应里的每条上游提供商还带一个 `trusted` 布尔：自有上游恒为 `true`；公开市场里的他人上游仅在
`base_url` 的主机名精确命中本账户的信任白名单（`/api/v1/trusted-hosts`）时才为 `true`。

### 模型清单：一张表，没有第二份名单

`provider_models` 就是「这条上游承认哪些模型」的全部事实：一行一个名字，主键
`(provider_id, model)`。没有并集、没有自定义名单、没有「同名以谁为准」——上游说的和人加的
都在这张表里，删一行就是不再承认它。

写入口只有三个：

| 动作 | 入口 | 语义 |
|---|---|---|
| 拉取 | `POST …/models/probe` → `POST …/models/apply` | 先只问一次上游（不写库），人在弹窗里勾选，勾中的那几个再补进表里。**只补缺失的行**：已有的名字连模态带时刻原样留着；这次没勾的名字不会被删。抓不到时表里一行不动 |
| 加一行 | `POST /api/v1/providers/:id/models` | `{"model": "gpt-4o-mini"}`；去首尾空白，单个名字 UTF-8 不超过 128 字节，不接受控制字符（否则 `400 model_invalid`） |
| 删一行 | `DELETE /api/v1/providers/:id/models/{model}` | 名字里可能带斜杠，整段作为路径最后一段 |
| 删一批 | `POST /api/v1/providers/:id/models/remove` | `{"models": ["gpt-4o-mini", "gpt-4o"]}`，一次划掉点名的那些；只删点名的行，别的行与 `models_fetched_at` 都不动 |
| 上架 / 下架 | `PATCH /api/v1/providers/:id/models/{model}` | `{"is_public": true, "price_rate_bps": 8000}`；逐型号公开，见下节 |

**没有自动探测**：新建、编辑上游、打开模型总表都不会去打上游的 `/models`。页面上的
「拉取」是唯一的批量更新动作，而且它分两步：`probe` 只问不写，`apply` 只写人勾中的那几个。
`models_fetched_at` 记的是最后一次 **apply 真的补进了新行**的时刻（0 = 从没拉过）；手加的
行带自己的 `fetched_at`，但不改 `models_fetched_at`。

`apply` 的规则是**只补缺失**：表里已经有的名字一行不动（模态、`fetched_at` 都保留），
上游这次没勾的名字也不会被删。想改一行的模态，先删掉它再勾一次；想删就调 `DELETE`。

选址按这张表筛：清单建立过（`models_fetched_at > 0` 或表里有任何一行）就必须真有这个型号；
一行都没有、也从没拉过 = 清单未知，仍然允许兜底一试（新加的上游不该因为一张空表被判死刑）。

### 逐型号公开上架：引用官方资料，按倍率成交

公开的粒度是**一行**，不是整条上游：同一条上游里愿意让出来的型号标公开，其余的仍然只给
自己用。一行能不能上架，看它有没有**可核对的官方指导价**——按计费方式分三个家：

- **按 token**：模型资料 JSON（`catalog/models.json`）里那条的 `price`（美元 / 1M token）；
- **按秒 / 按字符**：资料里那条的单位价（`{ unit, amount }`）；
- **按张（图像）**：图像价目表（`pricing.ts` 的 `IMAGE_RATES`），回在 `official.image_price`
  （美元 / 张，低 / 中 / 高三个质量档）——每张多少钱不写在模型资料里；
- 三个家都没有，`can_list` 就是 `false`，上架请求会被 `400 model_not_listable` 拒绝；
- 官方指导价是成交锚点，没有它就算不出正式费用。按时长、按张卖不等于没有官方价：转写的
  官方价目本来就是「每秒多少钱」、图像的本来就是「每张多少钱」，所以它们也能上架。

正式费用只由两个数决定（按 token、按秒、按字符、按张同一个公式）：

```
fee = price_rate_bps × official_price / 10000        # 按秒时再乘音频秒数，按张时再乘张数
```

`100 bps = 1%`，`10000 bps = 100% = 官方零售价`。倍率上限就是 10000：公开报价只允许
**不高于**官方价，买家不必再维护一份价格上限，卖家也不可能把一条已经开始的会话抬到官方价
以上。`price_rate_bps` 默认 10000（按官方价原价），范围 `1..10000` 的整数。

公开之后，别的账户在模型目录的「全站」那片里能看见这一行（只露公开的那几个型号）；
选址时只有它标了公开的型号会进候选，并且仍然要过买家自己的「可信上游」白名单。成交时
`requests.price_rate_bps` 记下这一单实际用的倍率——倍率是可变的，不记下来就没人能复核
这笔钱是按哪一档算的。

`GET /api/v1/providers/:id/models` 回这份清单本身：

```jsonc
{
  "id": "prv_…",
  "models": [
    {
      "model": "claude-3-5-haiku",
      "modalities": null,
      "fetched_at": 1730000000,
      "is_public": true,
      "price_rate_bps": 8000,
      "official": {
        "match": "claude-3-5-haiku",
        "billing": "token",
        "input": ["text", "image"],
        "output": ["text"],
        "price": { "input": "0.80", "cached": "0.08", "output": "4.00" },
        "source": "https://platform.claude.com/docs/en/about-claude/pricing",
        "checked_at": "2026-11-30"
      },
      "can_list": true,
      "rates": { "input": 640000000, "cached": 64000000, "output": 3200000000 },
      "unit_rates": null
    },
    {
      "model": "qwen-audio-3.0-asr-flash",
      "modalities": null,
      "fetched_at": 1730000000,
      "is_public": true,
      "price_rate_bps": 8000,
      "official": {
        "match": "qwen-audio-3.0-asr-flash",
        "billing": "duration",
        "input": ["audio"],
        "output": ["text"],
        "price": { "unit": "second", "amount": "0.00003" },
        "source": "https://www.alibabacloud.com/help/en/model-studio/qwen-audio-3-0-asr-flash",
        "checked_at": "2026-12-02"
      },
      "can_list": true,
      "rates": null,
      "unit_rates": { "unit": "second", "nanos": 24000 }
    },
    {
      "model": "my-private-model",
      "modalities": null,
      "fetched_at": 1730000000,
      "is_public": false,
      "price_rate_bps": 10000,
      "official": null,
      "can_list": false,
      "rates": null,
      "unit_rates": null
    }
  ],
  "models_fetched_at": 1730000000
}
```

`rates` 是当前倍率下的正式 Token 价（纳美元 / 1M token），`unit_rates` 是正式单位价
（纳美元 / 秒或 / 字符），`image_rates` 是正式挂单价（纳美元 / 张，低 / 中 / 高），都等于
`price_rate_bps × 官方指导价 / 10000`；按 token 计价的型号只有 `rates`，按秒 / 按字符计价的
只有 `unit_rates`，按张计费的图像型号只有 `image_rates`，不能上架时三者都是 `null`。

按张计费的那一行（例如 `gpt-image-2`）长这样：

```jsonc
{
  "model": "gpt-image-2",
  "is_public": true,
  "price_rate_bps": 8000,
  "official": {
    "match": "gpt-image",
    "billing": "other",
    "input": ["text", "image"],
    "output": ["image"],
    "image_price": { "low": "0.006", "medium": "0.053", "high": "0.211" },
    "source": "https://developers.openai.com/api/docs/pricing",
    "checked_at": "2026-11-30"
  },
  "search": null,
  "can_list": true,
  "rates": null,
  "unit_rates": null,
  "image_rates": { "low": 4800000, "medium": 42400000, "high": 168800000 }
}
```

模态只抄上游清单里的原话（NULL = 没说，不是「只能文本」）；将来上游报价也挂在这张表的行上。
它与凭证配置是两条独立的接口：改清单不用重新提交密钥，`PATCH /api/v1/providers/:id` 也不接受
模型名——两件不相干的事不该挤进同一张表单。

## 信任主机策略与白名单（签名）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/trusted-hosts` | 当前账户的信任策略与显式白名单 `{trust_official_hosts, official_hosts, items:[{host, created_at}]}`（`trust_official_hosts` 默认 `true`，自动信任 `catalog/hosts.json` 中全部 `category = 'official'` 官方直连主机） |
| PATCH | `/api/v1/trusted-hosts` | `{trust_official_hosts: boolean}`，开启或关闭「默认信任所有官方直连主机」策略，返回 `{trust_official_hosts, official_hosts}` |
| POST | `/api/v1/trusted-hosts` | `{host}`（支持裸主机名或完整 URL），归一化后幂等加入显式白名单 |
| DELETE | `/api/v1/trusted-hosts/:host` | 将主机名移出当前账户的显式白名单 |

`enabled = 0` 只是暂时不用它：密钥、历史记账、看板计数都还在，拨回来立刻恢复。
撤销（`DELETE`）才是永久退场。禁用同时影响三处：自动选址跳过它、`/v1/models` 拒绝它、
`/api/v1/base-urls` 与 `/api/v1/stats` 不再计入它。

## 模型目录（签名）

`GET /api/v1/models` 把响应切成两片，是「模型目录」的浏览视图（市场页与目录页读它）：

| 切片 | 内容 | 谁读都一样吗 |
|---|---|---|
| `site` | 站点现在能替任何人跑哪些型号：全站启用中上游在公开市场上逐型号上架的模型（只露 `is_public = 1` 行） | **一样**。查询里没有调用者地址，可以缓存、可以互相核对 |
| `mine` | 自己名下的每条上游（含已禁用的，`enabled: 0` 只列不贡献型号）、它们的清单，以及自己的 `trusted_hosts` 白名单 | 不一样，随账户变化 |

```jsonc
{
  "fetched_at": 1730000000,
  "catalog": { "version": 3, "updated_at": "2026-11-20", "sha256": "…", "count": 57 },
  "site": {
    "providers": [{ "id": "prv_…", "host": "api.example.com", "protocol": "openai-chat",
                    "count": 12, "public_models": 12, "models_fetched_at": 1730000000 }],
    "models":  [{ "id": "gpt-4o-mini", "providers": ["prv_…"], "vendor": "openai", "modalities": {…}, "official": {…} }]
  },
  "mine": {
    "providers": [{ "id": "prv_…", "host": "my.example.com", "protocol": "openai-chat",
                    "enabled": 1, "count": 3, "public_models": 1, "models_fetched_at": 1730000000 }],
    "models":  [],
    "trusted_hosts": ["api.example.com"]
  }
}
```

为什么这么切：目录要让人先看见市场里有什么、再决定信任哪条主机——所以 `site` 是全站
目录，不按账户裁剪。**可选模型列表**（页面上的模型选择器与转发面 `GET /v1/models`）
则统一收敛成一条规则：**自有上游 + 已经信任的市场提供方**（主机名命中
本账户 `trusted_hosts` 的公开上架方）。目录页把两片合起来：列表主体是 `site`，自己的
私有型号补在其后，「我的状态」按 `mine` 判：自有 → 已信任 → 需加白名单。

这一路**不扣费、不联网、不写库**：清单只在人按下「拉取」并 `apply` 后才变。

### 调用落在信任范围外：`model_untrusted`

全站目录里有的型号，若提供它的主机都不在本账户的信任白名单里（且自己名下没有能跑它的
上游），转发面回 `403 model_untrusted`，并指名要加的那几台主机与白名单页地址：

```json
{
  "error": "model_untrusted",
  "message": "在信任范围内没有可用的上游能跑 gpt-4o-mini：api.example.com 在提供它，但这些主机不在你的白名单里。先到「可信上游」页（https://norm.ntnl.io/#/provenance）把它们加入白名单"
}
```

全站确实没人提供这个型号时仍是 `404 model_not_served`；一条候选都没有时按「自己的都禁用了」
（`409 provider_disabled`）与「压根没有上游」（`400 provider_missing`）分开说。

## 下游消费者 Token（签名）

给下游程序用的 `sk-norm-…`。**只要一个名字**就能开工：Token 说明「这段代码是谁在调用」，
不绑定任何上游提供商（走哪条上游是转发时自己的决定）。明文只在创建与轮换的响应里出现一次，
之后只有 `key_hint`。

建钥时给的其余字段全部是**策略**，缺省一律「宽松」——与存量密钥的行为一字不变：启用、
永不过期、无预算上限、自有与市场都放开、不限倍率、全部型号。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/consumers` | `{items: [ConsumerView]}`，按 `created_at DESC` 排；白名单型号一次批量查完（不做 N+1） |
| POST | `/api/v1/consumers` | `{name, …策略}` → `201 ConsumerView + {key}`，`key` 只此一次 |
| GET | `/api/v1/consumers/:id` | 单条 `ConsumerView`；不存在或已撤销 → `404 consumer_not_found` |
| PATCH | `/api/v1/consumers/:id` | 局部更新策略（只改传了的字段）→ `ConsumerView` |
| POST | `/api/v1/consumers/:id/rotate` | → `{id, key, key_hint}`，旧钥立刻失效，名字与策略不变 |
| POST | `/api/v1/consumers/:id/name` | `{name}` → `{id, name}` |
| DELETE | `/api/v1/consumers/:id` | 撤销 → `{id, revoked: true}` |

`ConsumerView` 是列表项、单条、创建与 PATCH 响应共用的那一个形状（`key_sha256` 绝不出现在
任何响应里——它虽然不是明文，却是「哪把钥匙属于这一行」的可下载指纹）：

```jsonc
{
  "id": "cons_…",
  "name": "prod-gateway",
  "key_hint": "sk-norm-abcd…wxyz",   // 明文只在创建 / 轮换那一次出现
  "enabled": true,
  "expires_at": null,                 // 正整数 unix 秒；null = 永不过期
  "budget_nanos": null,               // 纳美元；null = 无预算上限
  "spent_nanos": 0,                   // 累计已用 = Gas + Token（按实收累加）
  "allow_own_providers": true,
  "allow_market": true,
  "max_rate_bps": null,               // 基点；null = 继承主账户 BUY LIMIT
  "models_mode": "all",               // 'all' | 'allowlist'
  "models": [],                       // 只在 allowlist 时有内容，按字典序
  "created_at": 1764…,
  "last_used_at": null                // 按 UTC 自然日节流写入，同日后续调用 0 写
}
```

`enabled` / `allow_own_providers` / `allow_market` 出口一律是布尔（库里存 `0` / `1`）：策略是给
人配的，不该让每个调用方自己记得「1 是真」。

### 策略字段与校验错误码

| 字段 | 类型 | 缺省 | 校验失败 |
|---|---|---|---|
| `name` | 字符串，trim 后非空 | 必填 | `400 name_missing` |
| `enabled` | 布尔 | `true` | `400 enabled_invalid` |
| `expires_at` | 正整数 unix 秒，或 `null` | `null` | `400 expires_at_invalid` |
| `budget_nanos` | 非负安全整数（纳美元），或 `null` | `null` | `400 budget_invalid` |
| `budget_delta_nanos` | **非零**安全整数，正数加、负数减（仅 PATCH） | 不传 | `400 budget_delta_invalid` |
| `reset_spent` | 布尔；`true` 时把 `spent_nanos` 清零（仅 PATCH） | `false` | `400 reset_spent_invalid` |
| `allow_own_providers` | 布尔 | `true` | `400 allow_own_providers_invalid` |
| `allow_market` | 布尔 | `true` | `400 allow_market_invalid` |
| `max_rate_bps` | `1..10000` 的整数，或 `null` | `null` | `400 max_rate_bps_invalid` |
| `models_mode` | `'all'` / `'allowlist'` | `'all'` | `400 models_mode_invalid` |
| `models` | 字符串数组（自动去重、trim、丢空串） | `[]` | `400 models_invalid` |

三条跨字段规则，全部在写库之前判：

- **两个上游开关不能同时关掉**：`allow_own_providers` 与 `allow_market` 同时为 `false` →
  `400 policy_invalid`（那把钥匙一条上游都走不了，只会在调用时撞 `403`）。PATCH 只改一边时，
  另一边取库里的现值，按**最终生效值**判。
- **`budget_nanos` 与 `budget_delta_nanos` 不能同传** → `400 budget_conflict`：一个是设定值、
  一个是原子增减，同时给就说不清要哪个。
- **预算不能被减成负数** → `400 budget_negative`。这条不是「先读后判」：
  `budget_nanos = COALESCE(budget_nanos, 0) + ?` 与 `… + ? >= 0` 的守卫写在**同一条 UPDATE** 里，
  并发加减不会互相覆盖，也不会先扣成负数再回滚（守卫不命中 → 0 行写）。
- 白名单落库按**集合 diff** 同步：清单没变就 0 次写库，`models` 只在 `models_mode = 'allowlist'`
  时有意义（`all` 时出口恒回 `[]`，别让人误以为它只允许这几个）。

请求体里若还带着旧的 `provider_id`，直接忽略。

### 周期预算：定时增发 `budget_delta_nanos`

`budget_delta_nanos` 做的是原子的 `budget_nanos = COALESCE(budget_nanos, 0) + delta`。周期预算
（例如「每月 $50」）因此不需要新机制：一个定时任务每月对同一把钥匙 PATCH 一次
`{"reset_spent": true, "budget_delta_nanos": 50000000000}`，就把额度与累计用量一起归零重开
（`reset_spent` 清 `spent_nanos`，与预算本身是两件事）。没有预算帽的钥匙（`budget_nanos` 为
`null`）加 `delta` 时按 0 起算。

## 转发（只认 Bearer 消费者密钥）

线缆方言只有**四种**（入站与出站共用同一套方言名，其中 `openai-chat` 为 Legacy 兼容方言）；上游协议在方言之上声明厂商契约（`deepseek`、`opencode-go` 与 `openai-oauth` 复用 `openai-responses`、`derouter` 在协议内按模型于 `anthropic-messages` 与 `openai-responses` 间分流，新增厂商协议零新增翻译代码）。跨方言桥接同时无损保留文本、工具调用与多模态图片（含工具结果返回的图片）。**直通判定只比线缆上的方言**（`entry.dialect === profile.dialectFor(model)`），同等优先级或同等最低价的多条候选平手时优先同方言直通、其次避开 Legacy `openai-chat`：

| 入口 | 客户端 | `openai-responses`（含 `deepseek`、`opencode-go`、`openai-oauth`） | `anthropic-messages` | `google-gemini` | `openai-chat`（Legacy，含 `naive`） |
|---|---|---|---|---|---|
| `POST /v1/responses` | OpenAI SDK / Codex CLI / Cybion | 直通 | 桥接 | 桥接 | 桥接 |
| `POST /v1/messages` | Anthropic SDK / Claude Code | 桥接 | 直通 | 桥接 | 桥接 |
| `POST /v1/models/{model}:generateContent` | Google SDK | 桥接 | 桥接 | 直通 | 桥接 |
| `POST /v1/chat/completions` | Legacy OpenAI Chat 客户端 | 桥接 | 桥接 | 桥接 | 直通 |

**同方言直通不转换。** 入口方言等于上游协议所声明的线缆方言（`dialect`）时，请求体按原始字节发给上游提供商，
响应体原样返回（只多一个 `norm` 字段）。一个字段都不碰，包括 `tools`、`tool_choice`、
`response_format` 这些我们没打算理解的字段。

**唯一会改请求体的地方**：流式请求打向 Legacy `openai-chat` 方言的上游时，Norm 会补一个
`stream_options.include_usage: true`——那种上游默认不回 token 用量，而账本就靠它算钱。
它额外产生的那条用量帧（`choices: []`，只带 `usage`）由 Norm 吃掉：客户端没要，就不会
突然收到一条它没预期的帧；客户端本来就要了（`include_usage: true`），就原样转发。

**跨方言才过规范中间态桥接**：入口方言 → 规范中间态（`src/dialects.ts`）→ 上游方言编解码（`src/codecs.ts`）→ 回来时渲染成入口方言。
桥只按 4 种线缆方言组织（4 段入站 + 4 段出站，复杂度 $M + N$），厂商协议只复用方言，不产生新的翻译路径。

**跨方言翻译工具调用。** 四家的 `tools` / `tool_choice` / `tool_calls` / 工具结果形状各不相同，
Norm 把它们归一成一份扁平的规范形式再各自说回去：Chat 套一层 `function`、Anthropic 用
`tool_use` / `tool_result` 块、Responses 用独立的 `function_call` 条目、Gemini 用
`functionCall` / `functionResponse`。工具结果按调用 id 对齐（Gemini 只说得出函数名，按名字回溯）。
有工具调用的回答，Chat 的 `finish_reason` 是 `tool_calls`、Anthropic 的 `stop_reason` 是
`tool_use`；`tool_choice` 的四种说法（`auto` / `none` / `required` / 点名一个）同样互译。
同格式直通不受影响（我们不碰请求体）。

流式：`stream: true` 或 Gemini 的 `:streamGenerateContent`。跨方言时上游提供商 SSE 被翻译成
入口方言自己的帧（`response.output_text.delta` / `content_block_delta` / `candidates`
裸 data 帧）。用量一边转发一边从上游提供商的帧里嗅出来（四家的位置各不相同：chat 在末帧、
Anthropic 在 `message_start` + `message_delta`、Gemini 每帧累计、Responses 在
`response.completed`），所以**收尾帧里的 token 数就是记账用的那一份**；上游提供商一次都没给时
三项都是 0，账单也就只有 Gas 费。
同格式直通时上游提供商的帧原样到达，一个事件都不加——`request_id` 从 `X-Norm-Request-Id` 响应头读。
唯一的例外是 `/v1/chat/completions` 直通：流末插一条 `{"norm":…}`，因为「多轮对话」是它的客户端。

| 头 | 是否必填 |
|---|---|
| `Authorization: Bearer sk-norm-…` | 三选一（OpenAI SDK 的形状） |
| `x-api-key: sk-norm-…` | 三选一（Anthropic SDK / Claude Code 的形状） |
| `x-goog-api-key: sk-norm-…` | 三选一（Google SDK 的形状） |
| `thread-id` / `session-id` | 可选：只影响「粘在哪条上游上」，不影响能不能调通 |
| `X-Norm-Provider-Id` | 可选：精确锁定某一条合法可见的上游 ID（跳过自有优先与比价竞争，不读写亲和、不切 backup；不带则走常规比价路由） |
| `X-Norm-Address` 等三个签名头 | 不收：本面没有签名入口 |

上游提供商密钥始终由服务端解密，客户端不接触它。

**走哪条上游由服务端决定**：自己的上游优先（启用中、未撤销），一条都不可用时落到**公开市场**（他人逐型号公开上架且主机名已信任的上游，按最低价撮合）；
同一个 `thread-id` / `session-id` 在候选不变时粘在同一条上（`thread-id` 优先），两个头都没有的
请求按 rendezvous 摊开。两条都没有可用上游时：自己的上游都被禁用 → `409 provider_disabled`；
压根没有上游 → `400 provider_missing`。账单里的 `norm.pool` 说明这一单是否落在他人公开市场上游（非自有）。
这条规则与身份无关：绑定不是身份的一部分，是每次转发自己的决定。

三个 api key 头里只有带 `sk-norm-` 前缀的值会被当成消费者密钥；一个都没有（或放的是别家的 key）时
不会退回去验签，而是 `401 consumer_key_required`——转发面只有 Token 这一条路。

### 一把钥匙自己的策略：五个拒绝码

一把钥匙可能被**账户之外**的东西挡住：它自己被暂停、已过期、预算用完、型号不在白名单，或者它被
禁止走这次唯一能走的那条上游。这五种都不是鉴权失败（密钥无效或已撤销才是 `401 consumer_key_invalid`，
见下一节自查），所以各有独立的状态码与错误码，逐条告诉人该去改什么：

| 状态码 | `error` | 触发条件 |
|---|---|---|
| `403` | `consumer_disabled` | 这把钥匙 `enabled = false` |
| `403` | `consumer_expired` | 有 `expires_at` 且 `now >= expires_at`（秒级） |
| `402` | `consumer_budget_exceeded` | 设了 `budget_nanos`，且 `budget_nanos - spent_nanos` 已低于余额安全阈值（默认 10,000 纳） |
| `403` | `model_not_allowed` | `models_mode = 'allowlist'`，而这次请求的型号不在白名单 |
| `403` | `consumer_route_forbidden` | `allow_market = false` 而自己没有能跑它的上游；或 `allow_own_providers = false` 而市场上没有可用上游 |

暂停 / 过期 / 超预算这三条用的是鉴权那一次 `consumers JOIN principals` 已经读到的字段，所以被挡下的
请求**连一笔 D1 都不产生**：判定排在读请求体之前，0 次 D1 读、0 次写、0 次上游。型号白名单在
`models_mode = 'all'` 时 **0 查询**，`allowlist` 时按 `(consumer_id, model)` 主键点查 1 行，那一行
读按实测计入 Gas；拒绝发生在选址之前，不打上游。

**预算是这把钥匙的硬顶，与「Gas 由谁垫付」是两件事。** 余额低于安全阈值时站点只垫付自有上游的
Gas，但预算检查刻意**不享受自转自垫付豁免**——否则一把针对自有上游的预算帽会被「自转自走」
绕过，预算就名存实亡。反过来，余额只够走自有上游而 `allow_own_providers = false` 时回的是
`402 insufficient_balance`：那不是选址失败，是真的没有钱可走。

`max_rate_bps` 与账户的 BUY LIMIT **取严**（取更小的那个）：连会话亲和命中的候选也过同一道门，
穿过限价的上游在选址时就被丢掉。`allow_own_providers` / `allow_market` 是纯内存过滤：
0 额外 D1 读、0 写库，放在白名单与型号筛之前。

### 自查：`GET /v1/consumer`（只认 Bearer 消费者密钥）

拿自己的钥匙问「我是哪把钥匙、我为什么调不动」。这个端点存在的理由很具体：暂停、过期、预算
耗尽都**不是**鉴权失败，不能让用户拿着一把被停用的钥匙去猜自己错在哪。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/consumer` | 回这把钥匙自己的名字、策略、预算与用量；**纯读**：0 次 D1 写、0 Gas、不更新 `last_used_at` |

三条硬约束：

- **认证方式与转发面其余端点完全一致**：`Authorization: Bearer` / `x-api-key` / `x-goog-api-key`
  三头之一，值必须是 `sk-norm-…`。无效或已撤销仍是 `401 consumer_key_invalid`。
- **已停用 / 已过期 / 超预算照样回 `200`**：那三种状态正是它要回答的问题，不是拒绝的理由。
- **不泄露主账户**：只回答这把钥匙自己的事，绝不带出主账户余额（`principals`）或任何主账户的
  其他资源。钥匙是发给程序用的，程序不该因为拿到钥匙就看到账户全貌。

```jsonc
{
  "id": "cons_…",
  "name": "prod-gateway",
  "key_hint": "sk-norm-abcd…wxyz",
  "enabled": true,
  "expires_at": null,
  "expired": false,                 // 服务端按当前秒算好，省得调用方自己比时间
  "budget_nanos": null,
  "spent_nanos": 0,                 // 累计已用 = Gas + Token（按实收）
  "remaining_nanos": null,          // 未设预算时 null；设了则 max(budget - spent, 0)
  "budget_exhausted": false,        // 剩余低于余额安全阈值（默认 10,000 纳）即为 true
  "allow_own_providers": true,
  "allow_market": true,
  "max_rate_bps": null,
  "models_mode": "all",
  "models": [],                     // allowlist 时按字典序；all 时恒为空数组
  "created_at": 1764…,
  "last_used_at": null
}
```

`expired` 与 `budget_exhausted` 是**服务端的判定**，与上面那三个拒绝码用的是同一套阈值与比较：
它们都为 `false` 而请求仍然调不通，问题就不在这把钥匙上（余额、型号、上游范围，或上游自己的错）。

```bash
curl https://norm.ntnl.io/v1/consumer -H "Authorization: Bearer sk-norm-…"
```

```bash
# 一条 api key 就是完整的一次调用：没有签名头，也没有 Norm 专有的头
curl https://norm.ntnl.io/v1/chat/completions \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'
```

```bash
# Claude Code 的形状：x-api-key + Anthropic Messages 入口，同样不需要别的头
# （上游提供商的 protocol 是 anthropic-messages 时这一路是直通；别的协议由 Norm 翻译）
curl https://norm.ntnl.io/v1/messages \
  -H "x-api-key: sk-norm-…" \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

请求头**不能**任意改写目标 URL：早期版本的 `X-Norm-Base-Url` 已删除，带上它也不会生效
（e2e 里有专门一条断言盯着这件事）。若需要做模型指纹对照或点名排查，可传可选请求头
`X-Norm-Provider-Id` 精确锁定某一条上游 ID：它只跳过「自有优先 / 优先级 / 最低价撮合」与亲和表，
**仍严格校验归属可见性（不可访问他人私有上游）、消费者策略、信任白名单、能力与型号、熔断冷却及 BUY LIMIT**，
且失败时绝不静默切换至其他上游；普通 harness 不填此头，自动回落常规比价路由。

Non-stream 响应在标准 body 之外附带 `norm` 对象：

```jsonc
{
  "...": "OpenAI 响应原样",
  "norm": { "request_id": "req_…", "fee_nanos": 2420, "gas_fee_nanos": 2420, "gas_billed_nanos": 2420,
            "token_nanos": 0, "token_billed_nanos": 0,
            "unbilled_nanos": 0, "balance_nanos": 999997580, "latency_ms": 812, "host": "api.openai.com",
            "pool": false }
}
```

**失败也收 Gas。** 上游提供商 4xx/5xx 或网络不可达时，响应体是上游的原话（一个字节都不改写，
也不带 `norm`），账单与实际命中的上游身份挂在响应头上：`X-Norm-Request-Id`、`X-Norm-Gas-Fee-Nanos`（这一次真正扣掉的
Gas），以及命中的 `X-Norm-Provider-Id`、`X-Norm-Host`、`X-Norm-Protocol`。此时 `token_nanos = 0`、`fee_nanos = gas_fee_nanos`——请求已经被执行过，只是没拿到答案。
没打到上游的请求（体不是 JSON、余额不足、没配上游提供商）不记账也不扣。

`/v1/chat/completions` 的流式在最后一个 SSE 事件之前插入一条 `data: {"norm":{...}}`；
另外三条入口的流式不插（那些 SDK 按 `type` 严格分派，插一个它们不认识的事件比丢一条记账信息更糟）。

## 音频（只认 Bearer 消费者密钥）

下游只有一种形状：OpenAI 的音频接口。上游怎么说不重要——`qwen` 协议在这里把 Qwen 的原生
接口翻成这两个端点（Qwen LB 的逻辑，落在 Norm 的一个协议里），`openai-audio` 协议则把请求
原样转给一条已经说 OpenAI 音频的上游。

**ElevenLabs**（`elevenlabs` 协议）走 `elevenlabs-native` 方言：合成用 `eleven_v4` / `eleven_multilingual_v2` /
`eleven_flash_v2_5` 这类 TTS 型号（`POST /v1/text-to-speech/{voice_id}`，输出固定 `mp3_44100_128`，
按输入字符计费），转写用 `scribe_v2` / `scribe_v1` 这类 STT 型号（`POST /v1/speech-to-text`，
按音频秒数计费）。`voice` 字段换成 ElevenLabs 的 `voice_id`（例如 `CwhRBWXzGAHq8TQ4Fs17`；免费档
用不了 library voice，得从可用音色清单里挑 premade 的）。
它的模型清单来自 `GET /v1/models`，上游回的是裸数组而不是 OpenAI 的 `{data:[…]}` 形状。

**DeepSeek**（`deepseek` 协议）走 `deepseek-native` 方言，只有合成：`POST /v1/tools/tts`（Bearer 鉴权），
请求体 `{text, voice_id, format:"wav", filter_markdown:true}`，回 WAV 字节流；型号写 `deepseek-tts`，
音色是 `stella`（海星，女声，默认）或 `tide`（暗潮，男声）。按**计费字符**计费（官方口径：汉字算 2 个
字符，英文字母、数字、空格等算 1 个）：价目 $0.45 / 1 万计费字符。

**列音色**：`GET /v1/audio/voices?model=…` 回这个合成型号可用的音色，形状
`{object:"list", model, protocol, data:[{id, name, note}]}`——`id` 就是填进 `voice` 的那个值
（Qwen 的 `Cherry`、ElevenLabs 的 `CwhRBWXzGAHq8TQ4Fs17`）。Qwen 与 OpenAI 回的是方言里写死的
固定表（不打上游），ElevenLabs 则拿着这条上游的密钥现问 `GET /v1/voices`（所以账号档位下真能用的
音色才出现）。纯读：不扣 Gas、不写 `requests`、不动 `last_used_at`。

一份 **ChatGPT 订阅**（`openai-oauth`）也能转写：它没有平台的 `/v1/audio/transcriptions`，
只有桌面客户端的 `/backend-api/transcribe`（`chatgpt-desktop` 方言——地址在 Codex 根旁边，
User-Agent 也换成桌面那一个）。型号写 `gpt-4o-transcribe`；它只接转写，`/v1/audio/speech`
上没有这条上游。

```bash
# 转写：multipart，file 必填，model / language 可选（language 留空或 auto 由上游自己认）
curl https://norm.ntnl.io/v1/audio/transcriptions \
  -H "Authorization: Bearer sk-norm-…" \
  -F 'file=@sample.wav' -F 'model=qwen-audio-3.0-asr-flash' -F 'language=zh'

# → 200 {"text":"…","cost_usd_nanos":76390,"norm":{…}}
#   cost_usd_nanos 是这次**实扣**的总额，就写在响应里：上层网关按它记账，不必第二次回来问。
#   norm 是别处那个账单结论（同一个数在 norm.fee_nanos），多两项音频用量：
#   audio_ms（这次转写覆盖的音频毫秒数）、audio_characters（合成念的字数，转写恒为 0）

# 合成：JSON，input / model / voice 三个字段缺一不可，回音频字节（OpenAI 形状是 WAV，ElevenLabs 是 MP3）
curl https://norm.ntnl.io/v1/audio/speech \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"input":"你好，世界","model":"qwen3-tts-flash","voice":"Cherry"}' --output speech.wav

# 这个合成型号有哪些音色（语音合成页的第二个选择器就靠它）
curl 'https://norm.ntnl.io/v1/audio/voices?model=eleven_v4' \
  -H "Authorization: Bearer sk-norm-…"
# → 200 {"object":"list","model":"eleven_v4","protocol":"elevenlabs",
#        "data":[{"id":"CwhRBWXzGAHq8TQ4Fs17","name":"Roger","note":"premade · male · american"}, …]}
```

合成回的是字节，钱没法塞进音频里，所以挂在响应头上。**这四个头每一条非流式响应都带**，
文本与音频同一套：`X-Norm-Fee-Nanos`（实扣总额）、`X-Norm-Request-Id`、
`X-Norm-Gas-Billed-Nanos`、`X-Norm-Token-Billed-Nanos`、`X-Norm-Token-Self-Nanos`，
以及实际命中的上游观测头 `X-Norm-Provider-Id`、`X-Norm-Host`、`X-Norm-Protocol`（流式与失败响应同样附带）。

文本的非流式应答另有顶层 `cost_usd_nanos`（与 `norm.fee_nanos` 同值），方便只读体的网关。

**费用永远随响应一起回来**：一个请求一次往返，Norm 在回响应之前就把这一笔结完了。**没有
后台轮询，也没有「先记 pending 再对账」**——那套形状在 Cloudflare Worker 上要多一次调用、
多一次 D1 读，换来的还是同一个数。

### 请求费用查询（只认 Bearer 消费者密钥）

`POST /v1/requests/query`：给定一批请求 ID，回它们各自已经落库的金额。

这个端点不是为了「回捞自己刚花掉的钱」——那笔钱就在响应体与回执头里。它服务的是**上层
网关**：网关手里的 ID 来自那次响应，而它结账的时刻与那次 HTTP 响应的生命周期并不重合
（Cybion 就是这么结算的）。形状与网关从自己上游收的那一份一致，所以一条 Norm 可以被当作
上游直接接进去。

```bash
curl https://norm.ntnl.io/v1/requests/query \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"ids":["01930000-…","01930000-…"]}'
```

```jsonc
{
  "requests": [{
    "request_id": "01930000-…",
    "status": "ok", "model": "deepseek-flash",
    "input_tokens": 1200, "cached_tokens": 900, "output_tokens": 40,
    "cost_usd_nanos": 80390,      // = norm.fee_nanos，这次实扣的总额
    "settlement_pending": false,  // 恒为 false：Norm 在回响应之前已经结完账
    "created_at": 1764…
  }],
  "missing": ["01930000-…"]        // 没记录过、或不属于这把 Token
}
```

三条纪律：

- **只认本消费者**：查询条件里带着 `address` 与 `consumer_id`，拿着别人的请求 ID 也读不到
  别人的金额——同一个 ID 在另一个账户、或同一账户的另一把 Token 下都是 `missing`。
- **`settlement_pending` 恒为 `false`**：没有「还没算完」的那一态。字段留着是因为契约里有它，
  调用方按 `null` 判断时会自然通过。
- **纯读**：不写 `consumers.last_used_at`、不动账本、不计 Gas。一次最多问 200 个 ID，
  空数组与超量都是 `400`。

两条限制都是硬拒绝，都在打上游之前：

- **一次转写最多 24 MiB 音频**（base64 之后仍在上游限制内），超了回 `413 audio_too_large`。
- **型号必须出现在音频价目表里**，否则回 `400 audio_model_unpriced`：音频按秒、按字符或按
  token 计价，没有兜底价可言。价目表在 `src/pricing.ts` 的 `AUDIO_RATES`，`GET /api/v1/pricing`
  回的就是它的当前值。

上游回的错原话照回（状态码与响应体都不改），那一笔只收 Gas、不收 Token 费——与推理路径同一口径。

## 决策模型（只认 Bearer 消费者密钥）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/decisions` | 决策模型统一转发入口（System One / OpenRouter Decisions v1 字典键控方言）：入参 `{ model, state, questions: { [key]: { type: "noul" \| "predicate" \| "choice" \| "score", instructions, criteria? } }, user? }`；回 `{ object: "decision", model, answers: { [key]: Answer }, usage: { input_tokens, cached_tokens, output_tokens: 0, total_tokens }, cost_usd_nanos, norm }`。`typesafe`（`/v1/systemone`）与 `opencode-go`（`/systemone/v1/systemone`）直通原生 System One，`google-gemini` 自动桥接到 `/v1beta/decisions`，`openai-chat` / `openai-responses` / `github-copilot` 自动桥接到 OpenAI Decisions 数组格式；仅按输入 token（含缓存读折扣，`output = 0`）计费。聊天入口误调 `kind = "decision"` 模型返回 `400 model_is_decision`，`/v1/decisions` 调非决策模型（除双模 `gpt-6-luna`）返回 `400 model_not_decision`，`stream: true` 返回 `400 unsupported_stream`；发现可用决策模型走 `GET /v1/models?kind=decision` |

```bash
curl -sS https://norm.ntnl.io/v1/decisions \
  -H "Authorization: Bearer sk-norm-..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "jev-1.14",
    "state": "Checkout returns 500 for all users.",
    "questions": {
      "is_urgent": { "type": "noul", "instructions": "Does this require urgent attention?" },
      "route": {
        "type": "choice",
        "instructions": "Which team should handle this?",
        "criteria": { "billing": "Payments", "technical": "Outages and bugs", "other": "Else" }
      },
      "severity": {
        "type": "score",
        "instructions": "How severe is the impact?",
        "criteria": ["Low", "Medium", "High"]
      }
    }
  }'
```

## 向量嵌入（只认 Bearer 消费者密钥）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/embeddings` | OpenAI Embeddings 兼容入口：入参 `{model, input: string \| string[], dimensions?, encoding_format?: "float" \| "base64", user?}`，回 `{object: "list", data: [{object: "embedding", index, embedding}], model, usage: {prompt_tokens, total_tokens}, cost_usd_nanos, norm}`；OpenAI 兼容协议（`openai-chat` / `openai-responses` / `opencode-go` / `qwen` / `naive`）直通各自 `/embeddings` 端点，`google-gemini` 自动桥接到 `:embedContent` / `:batchEmbedContents`；按输入 token 计费（`output = 0`），命中模型目录官方指导价 × 挂牌倍率；在聊天入口误调 `kind = "embedding"` 模型返回 `400 model_is_embedding`（并按全站口径扣 Gas），在 `/v1/embeddings` 调非嵌入模型返回 `400 model_not_embedding` |

## 视频（只认 Bearer 消费者密钥）

统一异步视频转发面，单入口覆盖文生视频、图生视频、首尾帧插值与多参考融合（当前支持 `pixverse` 的 `pixverse-v7` / `pixverse-v6` 与 `sand-ai` / `sand-ai-cn` 的 `magi-2` / `magi-2-5`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/videos` | 提交异步视频任务，返回 `202 Accepted` 与 `id: "vid_…"`（本次仅收提交 Gas）。入参：`{model, prompt?, duration? (1–60), resolution? ("480p"\|"720p"\|"1080p"\|"2k"), aspect_ratio?, generate_audio?, seed?, frame_images?: [{frame_type: "first_frame"\|"last_frame", url}], input_references?: [{type: "image"\|"video"\|"audio", url, name?}]}`（兼容 `seconds` / `size` / `quality` / `image_url` 别名）。 |
| GET | `/v1/videos/:id` | 按任务 ID 定向轮询原上游，统一状态机 `pending` / `in_progress` / `completed` / `failed` / `cancelled` / `expired`。首次 `completed` 时按分辨率每秒单价 × `(输出秒数 + ceil(Σ参考视频实际秒数))` 原子幂等结算视频费并返回 `urls[]`；重复轮询永不重复扣费，失败/审核不通过不收视频费。 |

## 图像（只认 Bearer 消费者密钥）

下游只有一种形状：OpenAI 的 `/v1/images/generations`。上游不一定有这个概念——ChatGPT 订阅
（`openai-oauth`）没有 Images 端点，Norm 把一次请求说成一次 `image_generation` 工具调用，
从事件流里把图取出来，再按 Images 的形状交回去；这一层在 `src/images.ts`，调用方看不到。

```bash
# 文生图：model / prompt 必填，其余可选（默认 size=auto、quality=auto、output_format=png）
curl https://norm.ntnl.io/v1/images/generations \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2","prompt":"一只在机房里打盹的猫","size":"1024x1024","quality":"low"}'

# → 200 {"created":…,"data":[{"b64_json":"…","revised_prompt":"…"}],
#        "usage":{…},"cost_usd_nanos":…,"norm":{…}}
#   图只在这次响应里存在一次（不落库、不留档）。norm 里多两项图像用量：
#   image_count（这次画了几张）、image_pixels（一张图多少像素）。
```

字段口径：

- **一次只画一张**：`n` 只接受 `1`，`stream` 与 `response_format=url` 一律拒绝
  （`image_n_unsupported` / `image_stream_unsupported` / `image_response_format_unsupported`）。
- **`size`**：`auto` 或 `WIDTHxHEIGHT`；两个数字是 16 的倍数、边长不超过 3840、像素数
  655,360–8,294,400、宽高比不超过 3:1（上游的硬规则，在 Norm 这一侧先校验）。
- **`quality`**：`auto` / `low` / `medium` / `high`；`background`、`output_format`、`moderation`
  同样只认自己声明的枚举值，`reference_images` 最多 4 张 base64 data URL（PNG / JPEG / WEBP / GIF）。
- **钱按张算**：一张图的价钱与上游回的那几十个 token 差着几个数量级，所以图像价目单独一张表
  （`src/pricing.ts` 的 `IMAGE_RATES`，单位是「每张 1024×1024），`GET /api/v1/pricing` 的 `image`
  段就是它的当前值。上回声显的质量与尺寸是算账依据——请求写 `auto` 时只有上游知道那张图多大。
- **没有兜底价**：型号不在图像价目表里回 `400 image_model_unpriced`；没有一条上游能接这次
  调用（协议没有图像能力）回 `404 image_not_served`。

## 联网搜索（只认 Bearer 消费者密钥）

搜索是一条**独立端点**，不是 `/v1/responses` 上的 `tools`：它一次请求一次应答，没有 tool
循环。**搜索在 Norm 里是一种型号**（`deepseek-search` / `openai-search`）：与聊天型号同一张
清单（`provider_models`）、同一道选址、同一条上架——谁能调它、按什么价成交，都写在那一行上。
`source` 是旧写法，仍收：它说的就是这两条搜索协议，与型号一对一。

```bash
curl https://norm.ntnl.io/v1/web-search \
  -H "Authorization: Bearer sk-norm-…" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-search","query":"rust 1.93 release notes","max_results":5}'

# → 200 {"created":1780000000,
#        "model":"deepseek-search",
#        "source":"deepseek",
#        "sources":[{"url":"https://…","title":"…","snippet":"…","published_at":"…"}],
#        "cost_usd_nanos":754000,
#        "norm":{…}}
```

**两个型号**：

| `model` | 旧写法 `source` | 上游 | 这个型号认的参数 | 计价 |
|---|---|---|---|---|
| `deepseek-search` | `deepseek` | DeepSeek Search API（`/v1/tools/search`） | `max_results`、`need_content`、`allowed_domains`、`blocked_domains` | 按成功的调用：一次 `750,000` 纳美元 |
| `openai-search` | `openai` | 一条把宿主模型 + `web_search` 工具包成搜索信封的上游（`openai-search` 协议），或一条 ChatGPT 订阅（`openai-oauth`，由 Norm 自己包同样的工具） | `search_context_size`、`filters`、`user_location` | 按上游报的 token，通用价目表折价 |

| 公共字段 | 说明 |
|---|---|
| `model` | 必填，`deepseek-search` 或 `openai-search`；写别的回 `400 model_invalid` |
| `source` | 旧写法，`deepseek` 或 `openai`（= 两个型号各自的搜索协议）。只写它也行；与 `model` 同时写又对不上回 `400 source_conflict` |
| `query` | 必填，非空字符串；`deepseek-search` 带上域名过滤之后不超过 128 个字符 |

两个都不写回 `400 model_required`。搜索型号是**协议自带**的：一条上游会不会搜索由它的协议
决定，建上游时那一行就已经在清单里了（手加这个型号名回 `400 model_is_search`，按聊天调它
回 `400 model_is_search`——它有自己的入口）。

`deepseek` 的参数：`max_results` 1–50（缺省 8，上游管它叫 `count`）、`need_content`（缺省
false）、`allowed_domains` / `blocked_domains`（裸域名数组、互斥，转发前折成 `site:` /
`-site:`）。`openai` 的参数原样转给上游，由那条上游校验。

`openai` 这一条有两类上游，走势都一样：一类是把 `web_search` 工具已经包好的搜索服务
（`openai-search` 协议，基址自己填），一类是一份 ChatGPT 订阅（`openai-oauth`）——订阅
没有搜索端点，Norm 自己把同一个工具包成一次只调 `web_search` 的请求（宿主模型按候选表
逐个试，只有上游说「这个型号不认」时才换下一个）。换的是上游是谁，不是这个接口。

**给错协议给了别人的参数**回 `400 param_unsupported`，话里点名它属于哪条协议——静默忽略是
最坏的一种：调用方以为过滤生效了，拿到的是没过滤的一页。

`sources[]` 每条必有 `url`，其余字段（`title` / `snippet` / `summary` / `content` /
`published_at` / `site_name` / `authority` / `rerank_score`）上游给什么带什么；没有 `url` 的
条目直接丢掉。信封两条协议同一个形状。

**计费**：`deepseek-search` 按成功的调用（外部价目每 1,000 次 0.75 美元，即一次 `750,000`
纳美元）；`openai-search` 按上游报的 token 折价（宿主模型是那条上游的部署设置，Norm 看不到
型号）。失败、超时与「一条结果都没有」的那次都不收 Token 费，只收 Gas
（`X-Norm-Gas-Fee-Nanos`）。调用自有上游时按真价记成**自转自**（`token_self_nanos`，余额只减
Gas），不记 0——与文本、音频同一口径。

上架了那一行就是另一件事：成交价 = **挂牌倍率 × 上面这个报价 / 10000**（与聊天型号「倍率 ×
官方价」同一条规矩，上限 10000 = 不打折）。锚点在方言自己的报价里（`src/search.ts` 与
`GET /api/v1/pricing`），所以搜索型号不需要 `catalog/models.json` 里有条目也能上架。

## 模型清单（只认 Bearer 消费者密钥）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/models` | 模型列表 = **自有 + 已经信任的市场提供方**：自己名下启用中的上游，以及公开上架了型号且主机名命中本账户信任白名单的别家上游。自有读整张 `provider_models` 表并包含协议声明型号；别家只露公开上架的那几行（逐型号公开），不补协议声明型号。同名的合成一行。**遵循这把钥匙的策略**（上游范围 + 型号白名单）。`{object:"list", data:[{id, object:"model", created?, owned_by?}], norm:{hosts:[…]}}`。**不联网**：清单只在人按下「拉取」时更新，下游网关据它同步模型行 |
| GET | `/v1/models/{model}` | 单个模型；哪条上游的清单里都没有它 → `404 model_not_found` |

它读的是表，不选区、不打上游——列清单本来就是一次纯读。

清单也服从**这把钥匙的策略**（转发面只认消费者钥匙，策略在鉴权时已一并读出，不额外读库）：

- `allow_own_providers = false` 不报自有来源的型号，`allow_market = false` 不报公开市场来源
  的型号——「能调什么」与「允许走哪条上游」必须是同一个答案，否则清单会推荐一条注定 403 的路。
- `models_mode = 'allowlist'` 时只报白名单里的型号（一次取完再按集合过滤；`all` 时 0 查询）。
- `GET /v1/models/{model}` **先判白名单**：不在名单里是 `403 model_not_allowed`，而不是 `404`——
  这把钥匙确实不许用它，那与「没人提供」是两件事。都没提供才是 `404 model_not_found`。
上游的清单在「拉取」时被归一成 OpenAI 形状，所以一个客户端不必知道自己接的是哪家：

| `upstream_protocol` | 问的上游路径 | 上游回什么 |
|---|---|---|
| `openai-chat` / `openai-responses` / `deepseek` / `naive` / `github-copilot` | `{base}/models` | `data[].id` + `created` + `owned_by` |
| `opencode-go` | `{base}/openai/v1/models` | `data[].id` + `created` + `owned_by` |
| `openai-oauth` | `{base}/models?client_version=<v>` | `models[].slug`：形状与四种方言都不同，而且按客户端版本发——版本太旧回一张空表。`v` 钉在 `oauth.ts` 的 `OAUTH_CLIENT_VERSION`，上游抬门槛时跟着抬 |
| `anthropic-messages` | `{base}/v1/models` | `data[].id` + `created_at`（ISO 字符串 → unix 秒），没有 `owned_by` |
| `google-gemini` | `{base}/v1beta/models` | `models[].name`，`models/` 前缀被剥掉 |
| `derouter` | 先 `{base}/openai/v1/models`（Bearer 验密），再 `{base}/proxy/v1/models`（`x-api-key` 全量清单） | 合并去重后的全量 Claude + GPT 型号与 `created_at` |
| `zerouter` | `{base}/v1/models`（Bearer 验密） | 标准 OpenAI `data[].id` + `owned_by` 全量模型清单 |
| `aihubmix` | 先 `{base}/dashboard/billing/remain`（Bearer 验密），再 `{base}/v1/models` | 标准 OpenAI `data[].id` + `created` + `owned_by` 全量模型清单 |
| `sub2api` / `new-api` | `{root}/v1/models`（自动剥离基址末尾 `/v1` 或 `/v1beta`，Bearer 验密） | 标准 OpenAI `data[].id` + `created` + `owned_by` 全量模型清单 |
| `typesafe` | `{base}/v1/models`（Bearer 验密） | `models[].name` + `release_date`（实时别名 `jev-latest` / `jev-preview`），并与协议声明的固定版本（`jev-1.16.0` / `jev-1.14.0` / `jev-1.13.0`）合并去重 |

### 模态是上游的原话，不是 Norm 的判断

输入 / 输出模态只在**管理面**的模型总表里出现（`GET /api/v1/models`，签名），而且只写
上游自己声明过的那一句。官方清单里本来就没有这个字段，只有 OpenRouter 那一系（以及照抄它
形状的聚合型上游）会多带一段 `architecture`；认得三种写法：

| 写法 | 说明 |
|---|---|
| `architecture.input_modalities` / `output_modalities` | 主字段，字符串数组 |
| `architecture.modality` | 老字段，一个字符串：`text+image->text` |
| `input_modalities` / `output_modalities` | 摊平在顶层的抄法 |

总表的一行因此多一个字段：

```jsonc
{
  "id": "openai/gpt-4o-mini",
  "providers": ["prv_…"],
  "modalities": { "input": ["text", "image"], "output": ["text"], "declared": 1 }
}
```

- **谁都没声明就是 `null`**，不是「只能文本」。OpenAI / Anthropic / Google 的官方清单里根本
  没有这个字段，所以 `null` 是常态，没人会替你补一个默认的 `["text"]`。
- `declared` 是这一行有几条上游真的说了。少于 `providers.length` 时，`input` / `output` 是
  **并集**：有上游说能读图，不代表随便落到一条上都能读。这个数就是给读的人判断全票还是一票的。
- 一个词认不出（不在 `[a-z0-9_.-]{1,16}` 里）就丢掉，不往表里塞；只声明了一半的照实只写一半。
- 数据面 `GET /v1/models` **不变**：它照 OpenAI 的形状回答（`id` / `created` / `owned_by`），
  模态不进来——那是给客户端列模型的，不是给人挑模型的。

`created` / `owned_by` 不是每家都给，缺了就不编——**空字段比假字段好**。模型名里可能有斜杠
（`meta-llama/Llama-3`、`models/gemini-2.0-flash`），所以 `/v1/models/{model}` 收整段剩余路径。

**这一路不扣费**：列清单不是一次生成，没有 token；它确实消耗一次 Worker 调用，那一笔由站点自己吃掉。
它不写请求记录、不动账本，响应里的 `norm` 明确写着 `fee_nanos: 0`、`gas_fee_nanos: 0`、
`balance_nanos: null`（没去读余额，所以不报一个可能过期的数）。
拉取失败时上游的原话原样返回（`POST …/models/probe` 的 `error`），表里的旧行一行不动。

```bash
curl https://norm.ntnl.io/v1/models -H "Authorization: Bearer sk-norm-…"
```
