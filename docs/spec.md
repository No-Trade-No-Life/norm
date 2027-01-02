# Norm — 可验证的 AI 中转

> Serverless，开源可复现。BYOK + Ed25519 身份 + 逐请求隔离计费 + 按 base_url 聚合的上游提供商 + 可信发布。

## 1. 灵魂

Norm 是一份**开源、零留存、公开可复现的 AI 转发规则**。
任何人都可以部署它，任何人都可以核对它的字节，因此「中转站可信」不再是一份承诺，而是一个可以自己跑一遍的构建。

## 2. 五条硬承诺

| # | 承诺 | Param Norm 的落地方式 |
|---|---|---|
| 1 | Serverless，单一部署 | 一个 Cloudflare Worker（Hono）+ 一个 D1 + 静态资源同源。没有运维机器、没有后台进程 |
| 2 | 用户 BYOK | 上游提供商密钥只经手一次（创建时），服务端用 Worker secret 封装入 D1，调用时现解现用。仓库里没有任何上游提供商密钥 |
| 3 | Ed25519（base58）身份 | 公钥即地址，私钥永不离开浏览器。每个请求都要签名，服务端不签发会话、不存密码 |
| 4 | ZDR，可信发布 | 不留请求体、不留响应体、不留上游提供商密钥；构建产物哈希公开，任何人可 `pnpm build` 复算 |
| 5 | 上游提供商可核验 | 后端不对上游提供商做价值判断，只存事实：base_url（只有本人能改、转发时不可改写）、协议、启停。信任是一份 base_url 清单，命中与否由 `/api/v1/base-urls` 公开 |

## 3. 身份

- 用户身份 = Ed25519 密钥对。地址 = `base58(publicKey)`（32 字节公钥 → 44 字符左右）。
- 私钥以**拓展形式**存在：64 字节的 `seed || publicKey`，与 Solana 的密钥种子一致。
  只存在于用户浏览器（localStorage），可导出为 base58 或 Solana `id.json` 的 JSON 数组以便换设备。
  旧版 32 字节种子在首次读取时原地升级，地址不变。
- 没有注册、没有邮箱、没有密码、没有 cookie 会话。
- 每个 API 请求自带签名：

```
X-Norm-Address:   <base58 公钥>
X-Norm-Timestamp: <unix 秒>
X-Norm-Signature: <base58 的 ed25519 签名>

message = "norm-v1\n" + METHOD + "\n" + PATH + "\n" + timestamp + "\n" + sha256hex(body)
```

服务端校验：时间窗 ±60 秒、签名通过公钥验证。鉴权本身不写任何行；传输层全程走 TLS，不维护 nonce 或重放状态。地址首次出现时自动开户。

细节见 `docs/crypto.md` 第 2 节。

## 4. BYOK 与两侧身份

### 4.1 上游提供商密钥的存放

- `label` 只是人看的名字，**可选、可空**（库里 `NULL` = 没有标签）：它不是选址依据，也不是信任依据，缺了它一条上游照样完整。
- 添加一个上游提供商时明文只经过一次请求体。服务端立刻用 `NORM_MASTER_KEY`（Worker secret，32 字节）
  做 AES-256-GCM 封装，AAD 绑 `address|providerId`。库里存：label、base_url、
  `sealed_key`、`kdf`、`key_hint`（前 4 后 4），以及两个用户配置项（上游提供商协议、启停）。
  没有上游提供商一列：谁家的上游提供商由 base_url 说话，品牌名只是 label 里的一段字。
- 调用模型时 Worker 现解现用，明文只在本次请求的作用域里存在——不写日志、不进 D1、不回响应。
- 结论：单拿数据库拿不到任何上游提供商密钥；拿到 `NORM_MASTER_KEY` 又拿到库才能解开，所以它是 secret 而不是配置项。

为什么不是「用户口令」：口令只保护存储中的副本，而中转站每次调用都必然看见明文，它防不住运行期、
只能防拖库。既然如此就用一把系统配置的高熵密钥，既不引入弱口令风险，也不用每次调用重输。

### 4.2 身份管资源，Token 管消费

两侧不是「同一种凭据的两个版本」，而是两件不同的事：

| | 凭据 | 谁在说 | 管什么 | 生命周期 |
|---|---|---|---|---|
| **身份** | Ed25519 逐请求签名（公钥即地址） | 人 | 自己的资源：账户、上游提供商、下游 Token | 种子在浏览器里，可导出换设备 |
| **消费** | `Authorization: Bearer sk-norm-…` | 代码 | 一次模型调用 | 库里只存 sha256；明文只在创建/轮换时出现一次 |

**Token 只回答「谁的代码在调用」，不绑定上游提供商。** 因此程序侧一次调用只要一个 api key
（Bearer、`x-api-key`、`x-goog-api-key` 三选一，取决于用哪家 SDK），
不需要签名、也不需要任何 Norm 专有的头。

走哪条上游是**每次转发自己的决定**，而调用方不参与：**自己的上游优先，公开市场兜底**，
同一个 `thread-id` / `session-id` 粘在同一条上（判定全在 `src/routing.ts` 与
`store.resolveProvider`）。在此之前这里要求请求头 `X-Norm-Provider` 指名、多条又没指名就
`409 provider_ambiguous`；那个头删掉了——它要求每个客户端多填一个参数，而下游不肯采纳的
正是这一部分。规则挪到服务端之后，「添一条上游、建一条 Token、当普通 api key 用」才是真的全部；
换上游也不必重新发钥匙，因为绑定从来不是身份的一部分。

粘性为什么是一张会过期的表、而不是一个纯哈希：候选集是会变的（上游被禁用、被撤销、自己的
上游恢复后把池子挤掉），纯哈希会随着候选集变化把会话整批搬到另一台上去；有表就能钉住一条，
直到它真的不可用。没有亲和键的请求按 rendezvous 摊开——候选增减时只有该搬的那部分会话搬家。

这条边界同时是权限边界，而且**两侧互不越界**：`/api/v1/*` 只认签名（管理面），`/v1/*` 只认 Token（转发面）。
一把 Token 因此不能凭空再铸一把 Token，也撤销不了上游提供商；反过来，签名也换不来一次推理——
签名能管资源，不能花钱，所以每一笔消费都必然落在一条具体的钥匙上，账本永远答得出「这段代码是谁」。
推理接口上带着签名头来，得到的是 `401 consumer_key_required`，而不是一次免费或匿名直连。

## 5. 计费：Gas 费与 Token 费分开处理

一次调用涉及两笔性质完全不同的钱，必须分开结算、分开统计：

| 项 | 归属 | 怎么算 | 为什么 |
|---|---|---|---|
| `gas_fee_nanos` / `gas_billed_nanos` | **付给 Norm**（基础设施费） | 动态 Gas：从 300 纳美元（Worker 调用）起步，按实际经过的付费点逐项累加，结算前冻结，见 `src/gas.ts` 与 `GET /api/v1/pricing` | 如实覆盖 Cloudflare Serverless 侧的边际资源成本（Worker 调用、D1 行写、日志、CPU）——当前 1.0× 纯成本价，与 token 无关、与成败无关 |
| `token_nanos` / `token_billed_nanos` | **上游那边的 Token 价值**（自有上游 = 自转自；他人公开上架 = 价值转移） | 三项 token 各自乘单价，见 `src/pricing.ts` 与 `GET /api/v1/pricing` | **调用自有上游（`provider_user === address`）也按真价记**：`token_spend_nanos` 与 `earn_nanos` 同增（自己转给了自己），余额只减 Gas，`token_self_nanos` 标出这部分，记账结果绝不写成 0；**调用他人公开上架上游（`provider_user !== address`）时，实扣的 `token_billed_nanos` 直接转入上游提供方的 `earn_nanos`**，Norm 不截留任何 Token 费用 |

三种 token 分开记，因为它们的价不同、含义也不同：

- `input_tokens`：输入总量，**含**缓存命中
- `cached_tokens`：其中命中上游提供商缓存的（便宜一个量级）
- `output_tokens`：输出（最贵）

四家上游提供商的用量口径不一致（Anthropic 的 `input_tokens` 不含缓存读，OpenAI 的 `prompt_tokens` 含），
归一化只发生在 `src/dialects.ts` 的四个 extract 与流式嗅探器里，账本只认上面这三种数字。

其他约定：

- 价目表写在代码里而不是部署变量里：价格是「公开可复现的转发规则」的一部分，
  改价 = 改代码 = 一次可被审查的合并；没定价的模型走兜底价，不会变成免费。
- 账户维护五块只增累计数：`recharge_nanos`（充值）、`earn_nanos`（作为上游提供方收到的 Token 收入）、`gas_spend_nanos`（付给 Norm 的 Gas 支出）、`token_spend_nanos`（调用上游产生的 Token 支出）、`withdraw_nanos`（提现）。
  可用余额永远由算式得出：`recharge + earn − gas_spend − token_spend − withdraw`。全站只有单一真实价值口径，不设管理员发券或不可提现抵扣券。
- 消费与收入的账都在请求表里：每条请求带 `gas_billed_nanos` / `token_billed_nanos`、`spend_before_nanos` / `spend_after_nanos` 与（跨用户时的）`earn_before_nanos` / `earn_after_nanos`。
- `ledger` 只记账户级的钱，纯追加：`recharge`（充值）/ `withdraw`（提现）。
- 余额单位是**纳美元**（integer，1e9 = $1），不用浮点：一次便宜的调用可能只值几十纳美元，
  微美元会把它们四舍五入成 0，而浮点存钱迟早在某一次求和里差一分钱。
  新地址余额从 0 开始，没有管理员也没有抵扣券；是否允许欠费由代码级部署常量 `ALLOW_OVERDRAFT` 统一控制，现为 `false`（正式计费：余额不足即 402）。
  唯一例外是自转自的 Gas 垫付（不设额度）：调用自己名下上游时 Token 净额为 0，站点真实付出的只有 Gas，所以余额耗尽后照样放行、Gas 把余额扣成负数；他人公开上架上游一分不垫。该垫付受全站免费垫付速率保护（Cloudflare 原生限速 `GAS_FRONT_LIMITER`，30 次 / 60 秒），且每日自动 Gas 控制器以现金口径将全站负余额净增量 `Δoverdraft_deficit` 并入通道 B 摊销（充值冲销时自动回吐）：超限后停止垫付，请求在入口直接 402，要求账户有正余额；有余额的用户完全不经过这个桶。
- 失败收 Gas、不收 token：上游提供商报错或不可达时 `token_nanos = 0`，
  `fee_nanos = gas_billed_nanos`。Gas 买的是「这次被执行」本身——上游回 500 不代表 Worker 没被调用过。
  没打到上游的请求（体不是 JSON、余额不足）不记账也不扣，因为那没有「执行」可言。
- 余额不足时**先扣 Gas、余下扣 Token**，余额扣到 0 永不为负，差额记在 `unbilled_nanos`；上游提供方只收到实际扣到的 `token_billed_nanos`，保证全站价值严格守恒（绝不凭空增发）。
- 演示版不接入真实支付网络；链上 USDC 结算由 Midas 线路承担，见 `docs/roadmap.md`。

## 6. Provider

### 6.1 后端只存事实，判断留给清单

一个中转站可以自称「官方 Key」，没有人能证伪。Norm 的做法不是让中转站自证，而是**把可证伪的部分剥离出去**：

- 上游提供商创建时填写 `base_url`（`deepseek` 这类厂商协议的基址由协议给定，不填），之后只有主人能改。
  转发只用库里那条上游提供商的地址，**不读任何请求头**
  （早期版本的 `X-Norm-Base-Url` 已删除；它一存在，「钉死」就只是句口号）。e2e 有专门一条断言盯着。
  可编辑的字段是 `label` / `protocol` / `enabled` / `base_url` / `provider_key`；
  密钥**可换不可看**：替换时重新封装并更新 `key_hint`，明文任何路径都不回。
- 信任范围由**账户级默认策略 + 精确主机名白名单**（`principals.trust_official_hosts` + `user_trusted_hosts`，通过 `/api/v1/trusted-hosts` 管理）共同决定：
  - 自己添加的上游恒受信任（`trusted = true`），不自动放行他人同主机名的公开市场上游；
  - 新老账户默认开启 `trust_official_hosts = true`，自动信任受监督目录 `catalog/hosts.json` 中全部 `category = 'official'` 的官方直连厂商端点（用户可随时关闭该策略退回纯手动白名单）；
  - 公开市场里的第三方中转站（`relay`）与未登记主机仅在主机名精确命中当前用户白名单时才参与选址与模型目录（`api.openai.com.evil.tld` 与 `api.openai.com` 是两台机器），未命中绝不兜底。

### 6.2 两层分离：四种线缆方言 + 可复用的上游协议

Norm 把**线缆方言（`Dialect`）**和**上游协议契约（`Protocol`）**拆成两层：

- **线缆方言只有四种**（`openai-responses` / `anthropic-messages` / `google-gemini` / `openai-chat`，其中 `openai-chat` 为 Legacy 兼容方言），入站与出站共用同一套方言名。
- **上游协议是「方言 + 厂商契约」**：四条通用方言协议由用户填写 `base_url`；厂商协议（如 `deepseek`、`opencode-go`）在 `src/protocols.ts` 里声明复用哪一种 `dialect` 并叠加固定基址、路径前缀、会话头或分时计价，**不包含任何翻译代码**。

直通判定只比较线缆方言（`entry.dialect === profile.dialectFor(model)`）：同方言时**不转换**——请求体按原始字节发出去，响应体原样回来，一个字段都不碰（包括我们不打算理解的 `tools`、`response_format`）。

例外只有一个：流式请求打向 Legacy `openai-chat` 方言的上游时补 `stream_options.include_usage`，
因为那种上游默认不回用量，而账本必须知道这次花了多少 token。多出来的那条用量帧
客户端没要就不转发。

跨方言请求才经过规范中间态（Hub）桥接：入口方言 → `ChatBody`（`src/dialects.ts`）→ 上游方言编解码（`src/codecs.ts`）→ 回来时经 `AnswerCore` / `StreamEvent` 渲染成入口方言。
桥只在规范中间态居中出现，因此翻译是 **4 段入站 + 4 段出站（复杂度 $M + N$）**，不是 $M \times N$ 矩阵：每新增一个上游厂商协议，新增翻译量为 **0**；即使未来引入第 5 种线缆方言，也只需补 1 份「方言 ↔ 规范中间态」编解码。

**工具调用同样过桥**：四家的 `tools` / `tool_choice` / `tool_calls` / 工具结果的形状各不相同，
所以规范形式只留扁平的「工具声明」「一次调用」「一条结果」三样（见 `src/codecs.ts` 的
`ChatTool` / `ChatToolCall`）。入口读进来、出口说回去，`finish_reason` / `stop_reason` 也跟着
改成「在等工具」。同方言直通不受影响，因为那一路我们根本不看请求体。

这条边界是为了让「直通」有意义：如果一切都先归一化再重建，`responses → responses`
这种本来一致的调用也会丢字段、白费 CPU，直通就成了借口而不是承诺。

| `protocol` | 复用方言（`dialect`） | 协议路径 | 关键差异 |
|---|---|---|---|
| `openai-chat` | `openai-chat` | `{base}/chat/completions` | Legacy 通用兼容方言，基址由用户填（仅用于不支持 Responses 的旧上游） |
| `openai-responses` | `openai-responses` | `{base}/responses` | 请求用 `input`；响应用 `output[].content[].text`；usage 是 `input/output_tokens` |
| `anthropic-messages` | `anthropic-messages` | `{base}/v1/messages` | `x-api-key` + `anthropic-version` 头；`system` 独立字段；content blocks |
| `google-gemini` | `google-gemini` | `{base}/v1beta/models/{model}:generateContent` | `x-goog-api-key`；`contents/parts`；流式走 `:streamGenerateContent?alt=sse` |
| `deepseek` | `openai-responses` | `{base}/responses` | 零翻译复用 `openai-responses`；叠加官方固定基址与高峰 / 低谷两档分时计价（见 `src/deepseek.ts`） |
| `opencode-go` | `openai-responses` | `{base}/openai/v1/responses` | 零翻译复用 `openai-responses`；叠加官方推理面基址（`https://opencode.ai/inference/go`）、版本段路径（全量 Go 文本模型通用）、必带会话头（`x-opencode-session: ses_<sha256>`）与出站 `safety_identifier`（64 位匿名哈希，均由 `src/sessions.ts` 派生） |
| `openai-oauth` | `openai-responses` | `{base}/responses` | 零翻译复用 `openai-responses`；叠加**凭据契约**（一对 OAuth 令牌而不是 API key：用之前拿 `refresh_token` 换新的，换完写回库——上游会轮换 `refresh_token`，不写回这条上游就只剩重连，见 `src/oauth.ts` / `src/credentials.ts`）、两个头（`chatgpt-account-id` + `originator: codex_cli_rs`）、**基址由用户填**（必须是一跳自己的转发：Worker 出站被盖 `cf-worker`，chatgpt.com 回 403；一跳同时决定出口 IP，等同 LB 的 `http_proxy_url`）与**只认流式**（缺 `stream: true` 上游直接 400，转发层提前挡住） |

| `openai-audio` | `openai-chat` | `{base}/chat/completions`（同一个基址上还有音频） | 把一条**已经说 OpenAI 音频**的上游接进来（Qwen LB / OpenAI / 任何兼容实现）：`{base}/audio/transcriptions` 与 `{base}/audio/speech` 零翻译直通，基址由用户填——这正是 Qwen LB 接进 NormAI 的那种接法，只是换了个入口 |
| `qwen` | `openai-chat` | `{base}/compatible-mode/v1/chat/completions` | 百炼：文本与视觉零翻译复用 `openai-chat`（`image_url` 内容块原样透传）；音频走 `qwen-native` 方言（原生多模态生成 / 语音合成器），因为兼容层没有转写端点 |
| `elevenlabs` | `openai-chat` | `{base}`（没有聊天端点） | 零翻译复用 `openai-chat` 的壳子只是为了满足协议必须有方言；ElevenLabs 没有聊天端点，文本请求会拿到它自己的 404 原话。基址钉死 `https://api.elevenlabs.io`，头换成 `xi-api-key`，音频走 `elevenlabs-native` 方言（合成与转写两条原生端点，见 6.7）；模型清单读 `GET /v1/models`（上游回裸数组，见 `src/elevenlabs.ts`） |
| `naive` | `openai-chat` | `{base}/chat/completions` | NaiveAI（`api.naive.ai/v1`，官方只有 Chat Completions 与 Anthropic Messages，没有 Responses）：零翻译复用 `openai-chat`；钉死官方基址，并叠加一条请求契约 `drop_service_tier`——`ultrafast` 贵 10 倍且上游不回显档位，接住了就无法核对，转发层在发出去之前把它删掉 |
| `pixverse` | `openai-chat` | `{base}`（没有聊天端点） | PixVerse 官方异步视频 API（基址钉死 `https://app-api.pixverse.ai`，鉴权头 `API-KEY` + 每次新 UUID `Ai-trace-id`），支持 `pixverse-v7`（3–60s，480p–2K，文生/图生/多参考 Fusion 融合）与 `pixverse-v6`（含首尾帧插值），只读余额与探活走 `GET /openapi/v2/account/balance` |
| `sand-ai` | `openai-chat` | `{base}`（没有聊天端点） | Sand.AI 国际站官方异步视频 API（基址钉死 `https://api.sand.ai`，Bearer 鉴权，USD 结算），经方舟兼容端点支持 `magi-2`（1080p，4–30s，原生同步音频，文生/首尾帧/多参考），只读余额与探活走 `GET /v1/balance` |
| `sand-ai-cn` | `openai-chat` | `{base}`（没有聊天端点） | Sand.AI 中国站官方异步视频 API（基址钉死 `https://api.sandai.cn`，Bearer 鉴权，CNY 结算，与国际站密钥独立），经方舟兼容端点支持 `magi-2` 与 `magi-2-5`（1080p，4–30s，最多 70 个多模态参考），只读余额与探活走 `GET /v1/balance` |
| `github-copilot` | `openai-responses` | `{base}/chat/completions` | 对外暴露 `openai-responses` 方言，协议内部通过 `src/copilot-responses.ts` 与 Copilot `/chat/completions` 方言（含 `reasoning_text` / `reasoning_opaque` 思考签名）等价互译；基址钉死为 `https://api.githubcopilot.com`，并叠加**两层凭据**（凭据来自 GitHub 的设备码 OAuth——公共客户端 `Iv1.b507a08c87ecfe98`，发的 `ghu_` 令牌；转发前在 `api.github.com/copilot_internal/v2/token` 换一枚约半小时有效的 Copilot 令牌写回库，见 `src/copilot.ts`；PAT 换不出来，因为该端点只认它认得的 App）与客户端身份头（`Copilot-Integration-Id: vscode-chat` + `Editor-Version` + `Editor-Plugin-Version` + `X-GitHub-Api-Version`，缺一个网关就拒）；换令牌应答里的 `endpoints.api` 故意不用，地址永远是协议的常量 |
| `derouter` | 按模型动态路由：Claude 走 `anthropic-messages`、GPT 走 `openai-responses` | Claude：`{base}/proxy/v1/messages`；GPT：`{base}/openai/v1/responses` | DeRouter.AI 专属协议，推理基址钉死为 `https://api-direct.derouter.ai`，零新增翻译代码；协议内通过 `dialectFor(model)` 与 `headers(key, model)` 按模型族自动选择方言、路径与鉴权头（Claude 用 `x-api-key` + `anthropic-version`，GPT 用 `Authorization: Bearer`）；模型探针先打 `GET /openai/v1/models` 真实校验密钥真伪，通过后再拉 `GET /proxy/v1/models` 合并全量 Claude + GPT 清单；余额查询走独立管理域名 `https://cf-api.derouter.ai`（自动兼容 Account Key `/balance` 与 Client Key `/sub-key/balance`） |
| `zerouter` | 按模型动态路由：`third-party/*` 走 `openai-chat`、Claude / 官方 Kimi 走 `anthropic-messages`、Gemini / Gemma 走 `google-gemini`、现代 GPT / o / Codex / Grok 走 `openai-responses`、其余走 `openai-chat` | Claude / Kimi：`{base}/v1/messages`；Gemini：`{base}/v1beta/models/{model}:generateContent`（流式 `:streamGenerateContent?alt=sse`）；GPT / o / Codex / Grok：`{base}/v1/responses`；`third-party/*` 与其余：`{base}/v1/chat/completions` | ZeRouter 统一聚合网关专属协议，基址钉死为 `https://api.zerouter.ai`，零新增翻译代码；按模型族自动匹配四种原生线缆方言、路径与鉴权头（`x-api-key` / `x-goog-api-key` / `Authorization: Bearer`）；模型探针走 `GET /v1/models` 真实校验密钥并拉取全量清单 |
| `aihubmix` | 按模型动态路由：Claude 走 `anthropic-messages`、Gemini/Gemma 走 `google-gemini`、现代 GPT/o/Codex 走 `openai-responses`、其余走 `openai-chat` | Claude：`{base}/v1/messages`；Gemini：`{base}/gemini/v1beta/models/{model}:generateContent`（流式 `:streamGenerateContent?alt=sse`）；GPT/o/Codex：`{base}/v1/responses`；其余：`{base}/v1/chat/completions` | AIHubMix 统一聚合网关专属协议，基址钉死为 `https://aihubmix.com`，零新增翻译代码；按模型族自动匹配四种原生线缆方言、路径与鉴权头（`x-api-key` / `x-goog-api-key` / `Authorization: Bearer`）；支持 `/v1/embeddings` 向量嵌入；模型探针先打 `GET /dashboard/billing/remain` 真实校验密钥真伪再拉 `GET /v1/models`；余额查询同走 `GET /dashboard/billing/remain` 并自动识别无额度上限 Key 的负值与 `100000000` 哨兵 |
| `sub2api` | 按模型动态路由：Claude 走 `anthropic-messages`、Gemini/Gemma 走 `google-gemini`、现代 GPT/o/Codex 走 `openai-responses`、其余走 `openai-chat` | Claude：`{root}/v1/messages`；Gemini：`{root}/v1beta/models/{model}:generateContent`（流式 `:streamGenerateContent?alt=sse`）；GPT/o/Codex：`{root}/v1/responses`；其余：`{root}/v1/chat/completions` | Sub2API（`Wei-Shaw/sub2api`）开源自建中转网关协议，基址由用户填写（自动剥离末尾 `/v1` 或 `/v1beta` 保留部署子路径），零新增翻译代码；按模型族自动匹配四种原生线缆方言与鉴权头，支持 `GET /v1/models`、`POST /v1/embeddings` 与 `GET /v1/usage` 实时查询钱包余额、Key 配额、滚动限流窗口与日/周/月订阅窗口（识别 `-1` 不限量订阅哨兵） |
| `new-api` | 按模型动态路由：Claude 走 `anthropic-messages`、Gemini/Gemma 走 `google-gemini`、现代 GPT/o/Codex 走 `openai-responses`、其余走 `openai-chat` | Claude：`{root}/v1/messages`；Gemini：`{root}/v1beta/models/{model}:generateContent`（流式 `:streamGenerateContent?alt=sse`）；GPT/o/Codex：`{root}/v1/responses`；其余：`{root}/v1/chat/completions` | New API（`QuantumNous/new-api`，兼容 One API）开源自建中转网关协议，基址由用户填写（自动剥离末尾 `/v1` 或 `/v1beta` 保留部署子路径），零新增翻译代码；按模型族自动匹配四种原生线缆方言与鉴权头，支持 `GET /v1/models`、`POST /v1/embeddings` 与余额查询（优先 `GET /api/usage/token/` + 无鉴权 `GET /api/status` 按真实 `quota_per_unit` 与货币展示类型换算，旧站自动回退 `/v1/dashboard/billing/subscription` + `usage` 并识别 `100000000` 不限量哨兵） |
| `typesafe` | `openai-chat` | `{base}`（没有聊天端点，决策走 `{base}/v1/systemone`） | TypeSafe AI 官方原生 System One 决策模型协议（基址钉死 `https://api.typesafe.ai`，鉴权头标准 `Authorization: Bearer`）；决策推理走 `typesafe-native` 方言（直通原生 `{ model, state, questions }` 并剥离 `user` 等上游拒绝的多余顶层字段）；模型探针拉取 `GET /v1/models` 验密并解码 `models[].name`（实时别名 `jev-latest` / `jev-preview`），与协议声明的固定版本 `jev-1.16.0` / `jev-1.14.0` / `jev-1.13.0` 合并去重 |
| `minimax` / `minimax-intl` | `openai-chat` | `{base}/chat/completions` | MiniMax（稀宇科技）官方国内站（`https://api.minimax.cn/v1`）与国际站（`https://api.minimax.io/v1`），复用 `openai-chat` 方言与标准 Bearer 鉴权，两站密钥独立 |
| `moonshot` / `moonshot-intl` | `openai-chat` | `{base}/chat/completions` | 月之暗面 Kimi 官方国内站（`https://api.moonshot.cn/v1`）与国际站（`https://api.moonshot.ai/v1`），复用 `openai-chat` 方言，支持 `GET /v1/users/me/balance` 实时查询人民币 / 美元余额 |
| `zhipu` / `z-ai` | `openai-chat` | `{base}/chat/completions` | 智谱 AI 官方国内站（`https://open.bigmodel.cn/api/paas/v4`）与国际站 Z.ai（`https://api.z.ai/api/paas/v4`），复用 `openai-chat` 方言并支持 `/embeddings` 向量嵌入 |
| `volcengine` | `openai-chat` | `{base}/chat/completions` | 字节跳动 · 火山方舟（豆包）官方推理平台（`https://ark.cn-beijing.volces.com/api/v3`），复用 `openai-chat` 方言并支持 `/embeddings` 向量嵌入 |
| `qianfan` | `openai-chat` | `{base}/chat/completions` | 百度智能云 · 千帆 V2（文心 ERNIE）官方推理平台（`https://qianfan.baidubce.com/v2`），复用 `openai-chat` 方言并支持 `/embeddings` 向量嵌入 |
| `hunyuan` | `openai-chat` | `{base}/chat/completions` | 腾讯云 TokenHub（腾讯混元 Hy4 / Hy3）官方统一推理平台（`https://tokenhub.tencentmaas.com/v1`），复用 `openai-chat` 方言并支持 `/embeddings` 向量嵌入 |
| `stepfun` | `openai-chat` | `{base}/chat/completions` | 阶跃星辰 StepFun 官方开放平台（`https://api.stepfun.com/v1`），复用 `openai-chat` 方言 |
| `xiaomi-mimo` | `openai-chat` | `{base}/chat/completions` | 小米 MiMo 大模型官方开放平台（`https://api.xiaomimimo.com/v1`），复用 `openai-chat` 方言并支持 `GET /v1/platform/balance` 实时查询余额 |
| `longcat` | `openai-chat` | `{base}/chat/completions` | 美团 LongCat 官方开放平台（`https://api.longcat.chat/openai/v1`），复用 `openai-chat` 方言 |
| `ant-ling` | `openai-chat` | `{base}/chat/completions` | 蚂蚁百灵 Ant Ling 官方开放平台（`https://api.ant-ling.com/v1`），复用 `openai-chat` 方言 |

四种方言都支持流式：同方言直通时上游 SSE 原样透传（仅 `openai-chat` 入口在流末补一条 `norm` 事件与 `data: [DONE]`）；跨方言时由 `src/codecs.ts` 拆成规范事件，再由 `src/dialects.ts` 渲染成入口方言自己的 SSE 帧。

### 6.3 两件该由用户配置的事

| 字段 | 取值 | 含义 |
|---|---|---|
| `protocol` | 上表那些（四种通用方言 + 厂商契约协议） | 上游提供商说哪种协议 |
| `enabled` | `true` / `false` | 这条上游提供商现在用不用。禁用后不参与选址 |

「公开」只有一个粒度：

- `provider_models.is_public`：**逐个型号上架**（`0037`），按倍率 × 官方价成交。所有模型
  （含聊天、音频、图像、视频、搜索型号 `deepseek-search` / `openai-search`）都走这一条。

历史按渠道公开的旧机制已全部下线：`visibility` 与 `public_listed`（`0019`）以及按上游整条公开的
`providers.scope = 'pool'` 公共池开关（`0048`）均已删除。公开与信任相互独立。

`enabled` 与撤销（`revoked_at`）也不是一回事：禁用是**可逆**的减法——密钥、历史记账、
看板计数都留着，拨回来立刻恢复；撤销是永久退场，那条 id 再也不会被用到。所以「这个月
先不用它」应该禁用，「这个 key 泄露了」才撤销。

### 6.4 公开视图

`GET /api/v1/base-urls` 按 `base_url` 聚合，返回每个上游提供商的 `host`、上游提供商数、
有公开上架型号的条数（`listed`）、协议集合、最近添加时间。只统计**启用**的上游提供商：禁用的那条不在服务，
把它算进「这个上游有几条」会让看板替用户声称一件不成立的事。
这是后端关于全站上游的唯一公开视图——只陈述地址与计数，信任由每个用户自己在白名单中决定。

### 6.5 模型清单：一句问话，四条方言各自回答

`GET /v1/models`（以及 `GET /v1/models/{model}`）走转发面，所以同样只认消费者 Token：
「这个上游有哪些模型」只有拿着那把上游密钥的人才知道，而密钥在服务端——客户端不该为了
问一句话就去碰明文密钥。

出口只有一种方言：OpenAI 的 `/models`（`{object:"list", data:[{id, object:"model"}]}`）。
四种上游的清单形状互不相干（`data[].id` / `models[].name` / `id` + `created_at` 的 ISO 字符串），
在 `upstreams.ts` 里被归一成同一个 `ModelInfo`，与请求那条路一样：**规范形式居中，方言只在两侧**。
选 OpenAI 形状做出口不是偏袒，是因为 `/v1/messages` 与 `:generateContent` 天生没有「列模型」
这个方法，四家 SDK 里只有这一种形状是公共语言。

它是**唯一**一条打了上游却不扣 Gas 的路径：列清单不是一次生成，没有 token；它确实消耗了一次
Worker 调用，那一笔由站点自己吃掉（SDK 常在启动时先问一次模型清单，把「能不能用」也计费不划算）。
所以它不写 `requests`、不动账本，只在响应里挂一个 `fee_nanos: 0` 与 `gas_fee_nanos: 0` 的 `norm`——
「这次没花钱」也是需要被如实说明的事实。

### 6.6 转发按模型筛上游：`provider_models`

选址不是只有「账户 + 会话」两件事。这张表补上第三件：**这次要跑的型号，上游到底有没有**。

数据只有两个来源，都是上游自己的清单端点（`GET /models`）：读模型总表时
（`GET /api/v1/models`），以及新增 / 编辑一条上游时（响应之后的 `waitUntil`）。转发路径上
**不**联网探测——那会把一次调用变成两次，而选址得是毫秒级的。

于是每个候选有三种处境，必须分得开：

| 处境 | 判定 | 选址怎么用 |
|---|---|---|
| 抓过清单、有它 | `models_fetched_at > 0` 且 `provider_models` 里有这一行 | 参与 |
| 抓过清单、没有它 | `models_fetched_at > 0` 且表里没有这一行 | 这次不参与——不是优先级低，是跑不了 |
| 从没抓过清单 | `models_fetched_at = 0` | 保留：没有证据不等于有证据说没有 |

筛选在「自有优先」**之前**：模型跑得了是硬约束，自有优先是偏好。反过来的顺序会让「自己那条
不支持这个型号的上游」把请求卡死在它身上，而池子里那条能跑的反而用不上。

筛完一条不剩时回 `404 model_not_served`，明确说出「没有上游提供这个模型」，而不是把请求丢给
一条明知道没有它的上游、让下游去读上游的 400 原话。

还有一条兜底：上游用 400 / 404 并且在原话里点了这次的模型（`isModelNotServed`），说明清单里
那一行是错的——删掉它、忘掉这条会话的亲和，换一条候选重试一次。没有这一步，一次按错清单的
选择会让同一条会话错满亲和表的整个 TTL（7 天）。

### 6.7 音频：一种入口线缆，五种上游方言

文本那层的「四方言」在音频这边只剩一种：下游只有 OpenAI 的 `/v1/audio/transcriptions` 与
`/v1/audio/speech`。四家 SDK 里只有它把这件事件说成公共语言，Qwen LB 与 NormAI 也都对齐在
它这一侧，所以音频入口不带方言参数——方言只在上游：

| 上游音频方言 | 谁在用 | 怎么转发 |
|---|---|---|
| `openai-audio` | Qwen LB、OpenAI、任何兼容实现（`openai-audio` 协议） | 请求体按原始字节转发，应答原样读：转写读 `text` 与用量，合成直接把字节交回 |
| `qwen-native` | 百炼（`qwen` 协议） | 构造原生请求、归一化应答：转写折成 `input_audio` data URI，合成按型号的调用方式走两条原生接口，音频再从上游给的地址下载一次 |
| `chatgpt-desktop` | 一份 ChatGPT 订阅（`openai-oauth` 协议） | 请求体按原始字节转发到桌面专属的 `/backend-api/transcribe`（地址在 Codex 根旁边），身份换成桌面客户端；应答读 `text` 与可选的时长。只接转写——订阅额度里没有合成的路 |
| `deepseek-native` | DeepSeek（`deepseek` 协议） | 只有合成：`POST /v1/tools/tts`（Bearer 鉴权），请求体说 `{text, voice_id, format:"wav", filter_markdown:true}`，回 WAV 字节流；两个音色 `stella` / `tide`；按**计费字符**算钱（汉字算 2 个、其他算 1 个）。模型名是 Norm 侧的 `deepseek-tts`（端点本身没有型号字段），与 `deepseek-search` 同一种能力型号 |
| `elevenlabs-native` | ElevenLabs（`elevenlabs` 协议） | 构造原生请求、归一化应答：合成打 `POST /v1/text-to-speech/{voice_id}?output_format=mp3_44100_128`（`{text, model_id}`，用量按输入字符计），转写打 `POST /v1/speech-to-text`（multipart 的 `model_id` / `file` / 可选 `language_code`，时长读 `audio_duration_secs`，缺失退到 `words[].end` 最大值）。型号表 `ELEVENLABS_AUDIO_MODELS` 在 `src/elevenlabs.ts`，按整名匹配（不收录实时转写、音乐、音效与变声器型号）。基址钉死、头换成 `xi-api-key` |

音频的型号表与价目都在代码里：`qwen.ts` 说「哪个型号是转写还是合成、走哪条原生接口」，
`pricing.ts` 说「按秒、按字符还是按 token」。音频**没有兜底价**——认不出的型号在转发之前就
回 `400 audio_model_unpriced`，0 次上游请求、0 笔记账：按秒与按字符不是同一个单位，猜错方向
会差几个数量级。型号表还替上游补进清单（`provider_models`），所以 `/v1/models` 与模型总表上
看得见 `qwen3-tts-flash` 这类型号，音频调用才选得中那条上游。

同一条道理对图像也成立：ChatGPT 订阅没有 `/images/generations` 可列，图片型号表在
`OPENAI_IMAGE_MODELS` 里。数据面清单因此不只看「这一次被选中的那条上游答了什么」——
问不出来的型号按账户里启用的协议一并报出（`mergeDeclaredModels`）。漏掉这一步的代价是
可观测的：下游网关同步模型时只看得见文本型号，图片调用在它自己那一侧就被判成
「没有上游提供这个型号」，永远走不到 Norm 的图像入口。

记账沿用同一本账：`gas_fee_nanos` 照收（这次执行真的发生过），`token_nanos` 仍是「转给上游
提供方的价值」（调用自有上游时为 0），只是用量多了两列——`audio_ms` 与 `audio_characters`。
音频的账单也随响应回去：转写把 `cost_usd_nanos` 写进响应体，合成挂在 `X-Norm-Fee-Nanos`
头上。**没有事后回捞的接口**——上层网关拿到的就是实扣金额，一次往返结清；异步对账那套在
Worker 上要多一次调用与一次 D1 读，换的还是同一个数。

音频不走重试：文本那条「换一条候选再试一次」是为了纠正清单里错的一行，而音频的型号表是代码
里钉死的或上游自己列的，没有那种误差可纠。

### 6.8 联网搜索：一条独立端点，搜索是一种型号

搜索不是一次对话。DeepSeek 的 Search API（`/v1/tools/search`）本身就是搜索引擎：一次 JSON
请求、一页结构化结果、按次计费，中间**没有宿主模型**。所以它是一个独立端点：

```
POST /v1/web-search   { model: "deepseek-search" | "openai-search", query, ...这条协议自己的参数 }
      │
      ├─ 解析：只有 model 与 query 是公共的；其余参数交给方言逐个认领，不认识和拒
      ├─ 选址：按**型号**筛候选（model 是这两条之一）——与聊天型号同一张清单、同一道
      │        上架门：别人的上游要接这一单，它的这一行必须标了 is_public
      └─ 转发：`{base_url}` + 方言自己的路径，一页结果回来就结算（挂牌倍率作用在这笔报价上）
```

**搜索是一种型号，不是一条「协议能力」。** 型号名就是方言名（`deepseek-search` /
`openai-search`），它与聊天型号共用 `provider_models`：建上游时协议自带的那一行就落地了
（`ensureProviderSearchModel`），因此它能被**单独上架**（`is_public` + `price_rate_bps`）、
单独计价、单独在 `GET /v1/models` 里被下游发现。旧写法 `source`（`deepseek` / `openai`）
仍收，它就等于这两个型号各自的搜索协议；两个都写又对不上回 `400 source_conflict`。

**为什么必须是一行。** 历史按渠道公开的公共池（`providers.scope = 'pool'`）已彻底下线（`0048`），
搜索要能被他人使用，同样作为一个独立型号挂在逐型号上架这套规矩上。

**两条协议，同一封信封。**

| 方言 | 谁在用 | 怎么把搜索做出来 | 计价 |
|---|---|---|---|
| `deepseek-search` | `deepseek` 协议 | 直连 Search API：没有模型、没有 tool 循环 | 按成功的调用，一次 750,000 纳美元 |
| `openai-search` | `openai-search` 协议（基址由用户填）· `openai-oauth` 订阅 | 上游把**宿主模型 + `web_search` 工具**包成同一条搜索信封（OpenAI LB 的 `/v1/web-search`）；订阅没有这个端点，由 Norm 自己包一次只调 `web_search` 的 Responses 请求 | 按上游报的 token，通用价目表折价 |

**同一条方言，不止一条上游。** `openai-search` 有两个来源：一种是把信封已经做好、整件事
卖给我们的服务（`openai-search` 协议，基址由用户填）；另一种是一条 ChatGPT 订阅
（`openai-oauth`）——它只有 `/responses`，`web_search` 在那里是一个**工具**，于是 Norm
自己把「宿主模型 + `web_search`」包成一次搜索（`tool_choice` 钉死、`include` 要
`web_search_call.action.sources`，来源再从文本消息的 `url_citation` 注解里补齐 title）。
所以编解码按**协议**取（`searchCodecForProtocol`），不按方言名取：方言说的是「这是什么
能力」，协议说的是「跟谁说、怎么说」。对下游一个字都没变：`source` 仍是 `openai`。

**为什么下游没有「宿主模型」这个选项。** 搜索型号说的是「要哪种搜索能力」，不是「用哪个
宿主模型」：`deepseek-search` 根本不跑宿主模型；`openai-search` 的宿主模型是那条上游部署
时定下的（`web_search_host_model`），订阅那条则是 `hosts.ts` 里的一张候选表（同一个订阅
里可达的型号不同，按序试，只有上游说「这个型号不认」时才换下一个）——两种都不是调用方的
参数。两条路的真实区别是**上游怎么把搜索做出来**：一条直连搜索引擎，一条把模型回合封在
上游那一侧。这正是两个型号的差别，所以 `model` 只收这两个名字，写别的回 `400 model_invalid`；
按聊天端点调这两个名字回 `400 model_is_search`，它们有自己的入口。

**为什么对下游不暴露 `tools`。** 那条路要求先有一个能调工具的宿主模型：模型读题、决定搜
什么、再写一段散文把结果复述回来。代价是三重的——多一次推理（贵且慢）、多一份不确定性
（同一句 query 两次可能搜出两页东西）、同一次搜索按 token 再收一遍钱。宿主模型那条路只活
在上游一侧（`openai-search` 协议），或者在订阅上游上由 Norm 替它包成**一次只调工具的**
请求——两次都是「上游的形状」，`/v1/web-search` 的信封不变。

**方言挂在协议上，型号名就是方言名。** `ProtocolProfile.search` 存的是**方言名**，与
`audio` 存方言名同一个道理：对外一个型号，对内可以有多条实现。将来别的搜索引擎——Tavily、
Exa、Bing，或者一家自己的搜索服务——都可以包成同一条方言，各给一条路径、一个请求体、一个
读法、一个报价；真要当成新东西卖，就再给一个型号名，走同一条上架。

**计价按各自的方式。** `deepseek-search` 按**成功的调用**（`deepseek.ts` 的
`DEEPSEEK_SEARCH_CALL_NANOS = 750_000`，每 1,000 次 0.75 美元，美元价、不经汇率折算）；
`openai-search` 按上游回的 **token** 用通用价目表折价——宿主模型不在 `pricing.ts` 的模型表
里（自有上游那条 Norm 看不见它，订阅那条虽然看得见名字，价目表里也没有那一行），猜只会猜
错，改价只改价目表。上架了那一行，成交价 = 挂牌倍率 × 这个报价 / 10000（`applyBps`），与
聊天型号「倍率 × 官方价」同一条规矩。两条都不进 `pricing.ts` 那张按 token 记价的通用模型
表：它们的价不是「每百万 token 多少钱」那种形状。失败、超时与「一条结果都没有」只收 Gas；
调用自有上游时按真价记成**自转自**（余额只减 Gas），不记 0。

### 6.9 一等模型类型（`kind`）与向量嵌入（`POST /v1/embeddings`）

模型类型（`kind`：`chat` / `embedding` / `image` / `audio` / `video` / `search`）是独立于感官模态
（`text` / `image` / `audio` / `video` / `file`）的一等事实，写在 `catalog/models.json` 中并随
模型目录与市场行情一起返回：

- 向量嵌入模型不再混在输出模态中，而是以 `kind: "embedding"`、`output: []` 独立存在（未来多模态嵌入的输入模态仍可自由组合，如 `gemini-embedding-2` 的 `text / image / audio / video / file`）；
- 独立转发端点 `POST /v1/embeddings` 对齐 OpenAI Embeddings 形状：OpenAI 兼容上游直通，Google Gemini 自动桥接到 `:embedContent` / `:batchEmbedContents`，按输入 token 计费（`output = 0`），并配套独立控制台工具页 `/embeddings`（支持批量编码与余弦相似度矩阵）；
- 转发面按类型守门：聊天入口调 `embedding` 模型返回 `400 model_is_embedding`，`/v1/embeddings` 调非嵌入模型返回 `400 model_not_embedding`。

### 6.10 异步视频转发面（`POST /v1/videos` · `GET /v1/videos/:id`）

下游采用 2026 年行业最大公约数（对齐 OpenRouter Videos API）的统一异步形状，单入口覆盖文生视频（T2V）、图生视频（I2V）、首尾帧插值（Transition）与多模态参考融合（Fusion / `@name` 绑定）：

- **两段式生命周期与原子幂等结算**：`POST /v1/videos` 提交时仅收本次请求 Gas 并写入最小路由账表 `video_jobs`（`WITHOUT ROWID`，主键 `(address, job_id)`），返回 `202 Accepted`；`GET /v1/videos/:id` 轮询原上游，首次见到 `completed` 时通过 `UPDATE video_jobs SET status = 'completed', settled = 1 WHERE address = ? AND job_id = ? AND settled = 0` 原子抢占结算权后再扣视频费（审核未通过或生成失败不收视频费）。
- **严格 ZDR**：`video_jobs` 仅存归属地址、上游绑定与计费秒数（含参考视频实际时长之和向上取整），绝不存 prompt、参考素材 URL 或输出视频 URL；已完成任务再次轮询仍直向上游取回最新链接而不重复扣费。
- **按类型守门**：聊天入口误调 `kind = "video"` 模型返回 `400 model_is_video`。

### 6.11 决策模型与统一 System One 方言（`POST /v1/decisions`）

决策模型（Decision Models / System One，如 TypeSafe Jev、Google Gemini Decision 1/2、OpenAI GPT-6 Luna Decision、Cloudflare Clef、Microsoft Decision）不做自回归文本生成，而是在单次前向传播中针对共享 `state` 并行评估封闭式类型化问题，直接返回校准概率分布与置信度，输出 token 恒为 `0`：

- **一等模型类型**：`kind = "decision"`、`output: []`、仅按输入 token 计价（`price.output = "0"`，支持缓存命中折扣），在 `GET /v1/models?kind=decision` 中独立可筛，与 `embedding` 一致从感官输出模态中剥离；
- **下游统一方言（System One / OpenRouter Decisions v1 最大公约数）**：`POST /v1/decisions` 接收 `{ model, state, questions: { [key]: Question }, user? }`，支持 `noul`（兼容别名 `predicate`）、`choice`（2–255 选项）与 `score`（2–255 有序等级）三种跨厂商通用原语；返回 `{ object: "decision", model, answers: { [key]: Answer }, usage, cost_usd_nanos, norm }`，所有 `noul` / `choice` / `score` 答案均保证带 `confidence`（`score` 保证带 `legend`），供 Cybion 等 Agent 引擎以键名 O(1) 直接分支；
- **四条上游方言分流（`DecisionDialect`）**：`typesafe` 直通官方原生 `typesafe-native`（`/v1/systemone`，剥离 `user` 字段），`opencode-go` 直通原生 `systemone`（`/systemone/v1/systemone`），`google-gemini` 桥接到 `/v1beta/decisions`（`state` → 扁平多模态 `input`、`true/false` → `true_description/false_description`），`openai-chat` / `openai-responses` / `github-copilot` 桥接到 OpenAI Decisions（键控字典 ↔ 有序 `questions[]` / `answers[]`、`noul` ↔ `predicate`）；
- **按类型守门**：聊天入口误调 `kind = "decision"` 模型返回 `400 model_is_decision`，`/v1/decisions` 误调非决策模型（除双模 `gpt-6-luna`）返回 `400 model_not_decision`，传入 `stream: true` 返回 `400 unsupported_stream`。

## 7. ZDR 与可信发布

- 不留请求体、不留响应体、不留上游提供商密钥。唯一的持久化是记账所需的最小字段（模型名、token 数、状态、延迟、费用）。
- `GET /api/v1/attestation` 返回：git commit、构建时间、Worker 产物 sha256、前端产物 sha256、GitHub Actions Run 链接。
- 任何人 `git clone && pnpm i && pnpm build` 后算一次 sha256，与本页数字对比即可确认线上跑的代码就是这个仓库。
- 发布走 GitHub Actions + Cloudflare API Token，`main` 合并即上线，没有手工 `wrangler deploy`。

## 8. 这一版不做什么

- **不做多租户运营后台**：没有管理员、没有用户列表、没有封禁——谁也不需要谁的批准才能开户或开一把钥匙。
- **不做复杂限速**：下游消费者策略已经落地——每把 `sk-norm-…` 可以暂停（`enabled`）、设过期时间（`expires_at`）、设**纯累计的硬预算帽**（`budget_nanos` / `spent_nanos`，剩余低于余额安全阈值即 `402 consumer_budget_exceeded`）、限定上游范围（`allow_own_providers` / `allow_market`）与型号白名单（`models_mode` / `models`）、限定成交倍率上限（`max_rate_bps`），按钥匙分账也已进账本（`requests.consumer_id`），`GET /v1/consumer` 让钥匙自己回答「为什么调不动」。但不做 QPS / 令牌桶 / 并发数这类**按时间窗**的限速：预算帽是纯累计量，触顶即拒，没有滑动窗口；周期预算由定时 PATCH `budget_delta_nanos` 增发，Norm 不内置日历与运营策略。
- 链上资金金库不引入高复杂度的逐笔上链计费、用户双向支付通道或链上出金限速：详见 `docs/vault.md` 对「不可能三角」的取舍说明——`WITHDRAW_SIGNER_KEY` 作为显式声明的信任例外（与 `NORM_MASTER_KEY` 同级），并通过公开储备验资与后续「用户自定义自动提现阈值」来压低金库资金存量。

## 9. 模型资料：一份受监督的 JSON 资源

`catalog/models.json` 不是抓来的数据文件，而是随代码评审、随构建发布的**资源**。它记录三件公开事实：型号的输入 / 输出模态、它的计费方式（按 token / 按时长 / 其他），以及厂商公布的官方指导价（按 token 的美元 / 1M token，或按秒 / 按字符的美元单位价）。条目按 `match` 精确匹配（也认 `openai/gpt-5.4-mini` 这种带厂商命名空间的写法，只剥命名空间；不做前缀回退）。

受监督的意思是四件事，缺一不可：

1. **读入即校验**：`src/catalog.ts` 的 `parseCatalog` 逐条检查字段、模态词、计费方式（`token` / `duration` / `other`）、价目写法（美元字符串，最多六位小数；按 token 的三档只挂在 `token` 上，按秒 / 按字符的单价只挂在 `duration` / `other` 上）、来源必须 https、核对日期不晚于资料日期、条目严格升序且不重复。一条不合规就让构建与测试失败，而不是带着错数据上线。
2. **单一来源**：`src/pricing.ts` 的账本价目由这份资料生成（DeepSeek 的分时价仍在 `deepseek.ts`），模型目录的官方价锚点也读它。页面上写的价与账本收的价不可能各说各话。
3. **可复核**：每条都带 `source` 与 `checked_at`；没写价格的条目就是「还没核对到」，不猜。按张 / 按次计费的图像、视频只收模态与计费方式，不硬塞 token 单价；按秒 / 按字符卖的（转写、合成）收**单位价**，因为厂商公布的官方价目本来就是每秒 / 每字符多少钱。列表上写「其他」或「按时长」，而不是一个误导性的「未收录」。
4. **可核验的发布**：`GET /api/v1/model-catalog` 公开整份资料，带 `version` 与对规范化 JSON 求的 `sha256`，内容不变时按 ETag 回 304。外部核验者可以拿页面上的数字与这份 JSON、以及各厂商价目页三方对账。

模态的优先级是「上游这次答话」高于「资料」：上游自己声明过，就用它的；谁都没声明时才由资料补齐，并在页面上标出「资料」与命中的型号。两边都没有就留空——不按模型名猜。
