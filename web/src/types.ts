/** 与 docs/api.md、src/store.ts 对齐的响应形状。 */

export type LoginResponse = {
  address: string;
  balance_nanos: number;
  recharge_nanos: number;
  earn_nanos: number;
  gas_spend_nanos: number;
  token_spend_nanos: number;
  spend_nanos: number;
  withdraw_nanos: number;
  created: boolean;
};

/** 三项 token 的合计口径：input 含 cache 命中，cached 是其中命中的那部分。 */
export type TokenTotals = {
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
};

/** 钱的构成：Gas 费（付给 Norm）与 Token 费（转给他人上游）分开记，外加未收部分。 */
export type MoneyTotals = {
  gas_fee_nanos: number;
  gas_billed_nanos: number;
  token_nanos: number;
  token_billed_nanos: number;
  unbilled_nanos: number;
};

/** 作为上游提供方服务他人收到的 Token 价值转移汇总。 */
export type EarnedTotals = TokenTotals & {
  requests: number;
  token_nanos: number;
};

export type Me = {
  address: string;
  label: string;
  /** 算出来的可用余额 = 充值 + 累计供给 − Gas 支出 − 累计消费 − 提现。 */
  balance_nanos: number;
  recharge_nanos: number;
  /** 累计供给：你的上游被调用（他人调用 + 你自己用自有上游）产生过的 Token 价值。 */
  earn_nanos: number;
  gas_spend_nanos: number;
  /** 累计消费：你的下游调用（他人上游 + 自有上游）产生过的 Token 价值。 */
  token_spend_nanos: number;
  /** 累计花费 = Gas + Token（口径与请求表一致）。 */
  spend_nanos: number;
  /** 你对其他用户的净值 = 累计供给 − 累计消费；Gas 不在其中。 */
  net_supply_nanos: number;
  withdraw_nanos: number;
  requests: number;
  providers: number;
  usage: TokenTotals;
  billed: MoneyTotals;
  earned: EarnedTotals;
  /**
   * 体感：平均首字（只统计有首字的调用）、平均总耗时，与端到端速度。
   *
   * `tps` = Σoutput_tokens / Σlatency_ms，算上全部真正产出了字的调用（含非流式）。
   * 不扣首字：等首字的时间也是用户等掉的时间；扣掉之后那个数还会被上游攒批下发抬高。
   * null 表示没有可算的样本，不是「0 token/s」。
   */
  latency: {
    avg_first_token_ms: number;
    avg_latency_ms: number;
    streamed_requests: number;
    tps: number | null;
  };
  created_at: number;
};

/** 一次调用里关于上游提供商的唯一事实：它落在哪台主机上。 */
export type CallFacts = { host: string };

/** 按 base_url 聚合的全站上游客观视图。信任判断由每个用户自己的白名单决定。 */
export type BaseUrlGroup = {
  base_url: string;
  host: string;
  providers: number;
  /** 其中有几条在公开市场上架了至少一个型号。 */
  listed: number;
  protocols: string[];
  last_seen_at: number;
};

/** 用户级信任主机白名单条目：仅作用于公共池里的他人上游，自有上游默认信任。 */
export type TrustedHost = {
  host: string;
  created_at: number;
};

export type TrustedHostsResponse = {
  trust_official_hosts: boolean;
  official_hosts: string[];
  items: TrustedHost[];
};

/** 买方限价单（BUY LIMIT）：某型号愿意成交的最高挂牌倍率（基点，10000 = 100% 官方价）。 */
export type BuyLimit = {
  model: string;
  max_rate_bps: number;
  updated_at: number;
};

/** 市场里的一条卖单报价：来自哪条上游、挂牌倍率（基点）与来源类型。 */
export type CatalogAsk = {
  provider_id: string;
  price_rate_bps: number;
  source: 'listed' | 'owned';
};

/** 公开市场行情（GET /api/v1/market）：全站一致、匿名可读。 */
export type PublicMarket = {
  fetched_at: number;
  catalog?: {
    version: number;
    updated_at: string;
    sha256: string;
    count: number;
  };
  providers: SiteProvider[];
  models: CatalogModel[];
};

export type ProviderProxyStatus = 'ok' | 'error';
export type ProxyFailureStage = 'config' | 'connect' | 'auth' | 'handshake' | 'refused' | 'timeout';

export type ProxyExitFlags = {
  is_datacenter: boolean;
  is_proxy: boolean;
  is_vpn: boolean;
  is_tor: boolean;
  is_mobile: boolean;
  is_relay: boolean;
};

export type ProxyExitSource = 'ipure' | 'ipquery' | 'cloudflare';

export type ProxyExitIntel = {
  ip: string;
  country_code: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  asn: string | null;
  org: string | null;
  usage_type: string | null;
  native_type: string | null;
  purity_score: number | null;
  ai_score: number | null;
  flags: ProxyExitFlags | null;
  source: ProxyExitSource;
  report_url: string | null;
};

/** 独立上游代理节点（`GET /api/v1/proxies`）。不含密文，附带出口画像与未撤销的关联上游数。 */
export type UpstreamProxy = {
  id: string;
  label: string | null;
  proxy_hint: string;
  status: ProviderProxyStatus | null;
  error: string | null;
  checked_at: number | null;
  exit_ip: string | null;
  exit_intel: ProxyExitIntel | null;
  providers_count: number;
  created_at: number;
  updated_at: number;
};

export type Provider = {
  id: string;
  address: string;
  /** 人看的名字。`null` = 没填标签：它从来不是必填项，列表里用主机名顶上。 */
  label: string | null;
  base_url: string;
  key_hint: string;
  sealed_key: string;
  /** 链接到的上游代理节点 ID；null = 直连。别人的那条一律为 null。 */
  proxy_id: string | null;
  /** 链接到的代理节点标签；直连或未命名时为 null。 */
  proxy_label: string | null;
  /** 代理地址的密文；空串 = 直连。别人的那条这两列一律是空串。 */
  sealed_proxy: string;
  /** 展示用提示：`http://***@host:port`。空串 = 没配代理。 */
  proxy_hint: string;
  /** 最近一次代理健康状态：'ok' / 'error'；null = 未配代理或尚未检查。 */
  proxy_status: ProviderProxyStatus | null;
  /** 最近一次代理不通的原因摘要；正常或未配代理时为 null。 */
  proxy_error: string | null;
  /** 最近一次代理检测时刻（unix 秒）；null = 尚未观测。 */
  proxy_checked_at: number | null;
  /** 最近一次代理检测观测到的出口 IP；直连或未检测为 null。 */
  proxy_exit_ip: string | null;
  /** 最近一次代理检测观测到的出口多维度画像；非自有上游严格为 null。 */
  proxy_exit_intel?: ProxyExitIntel | null;
  kdf: string;
  protocol: Protocol;
  /** true = 本账户名下的上游。 */
  mine: boolean;
  /** 1 = 启用，0 = 禁用。禁用后不参与选址。 */
  enabled: number;
  /** 自有上游选址优先级：整数，数值越大越优先，默认 0，支持负数。 */
  priority: number;
  /** 熔断截止时刻（unix 秒）；null 或 <= 当前时刻 = 健康可用。 */
  cooldown_until: number | null;
  /** 触发熔断的简短原因摘要；null = 未熔断。 */
  cooldown_reason: string | null;
  /** true = 自有上游（默认受信任），或主机名命中本账户的信任白名单。 */
  trusted: boolean;
  /** 清单里有几个型号（`provider_models` 的行数），与 `models_fetched_at` 一起提示这条上游有没有清单。 */
  models_count: number;
  /** 上一次「拉取」的时刻；0 = 从没拉过（表里的行都是人手动加的）。 */
  models_fetched_at: number;
  created_at: number;
  revoked_at: number | null;
};

/** 一等模型类型：回答「这个模型干什么用、走哪条转发端点」。 */
export const MODEL_KINDS = ['chat', 'decision', 'embedding', 'image', 'audio', 'video', 'search'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** 模型资料里的官方指导价：按 token 的三档，或一个按单位的单价。 */
export type ProviderModelPrice =
  | { input: string; cached: string; output: string }
  | { unit: 'second' | 'character'; amount: string };

/** 模型资料 JSON 里命中的那条：官方指导价与模态的出处。 */
export type ProviderModelOfficial = {
  match: string;
  kind?: ModelKind;
  billing: 'token' | 'duration' | 'other';
  input: string[];
  output: string[];
  /**
   * 官方指导价，两种形态之一：按 token 的（美元 / 1M token），或按单位卖的
   * （`unit: second` 是美元 / 秒，`unit: character` 是美元 / 字符）。没有价就是没收录价目。
   */
  price?: ProviderModelPrice;
  /**
   * 官方每张价（美元 / 张，低 / 中 / 高三个质量档）。只有按张计费的图像型号才有：
   * 每张多少钱不在模型资料里，在图像价目表（`pricing.ts` 的 `IMAGE_RATES`）里。
   */
  image_price?: { low: string; medium: string; high: string };
  /** 官方视频每秒价（美元 / 秒，按分辨率档位）。 */
  video_price?: Partial<Record<'480p' | '720p' | '1080p' | '2k', string>>;
  source: string;
  checked_at: string;
  note?: string;
};

/** `provider_models` 里的一行：这条上游承认的一个名字。 */
export type ProviderModel = {
  model: string;
  /** 上游自己声明的模态；null = 没说。 */
  modalities: { input: string[]; output: string[] } | null;
  /** 这一行最后一次被确认的时刻（拉取时是拉取时刻，手加时是加它的时刻）。 */
  fetched_at: number;
  /** 这个型号是否公开上架给别的账户调用。 */
  is_public: boolean;
  /** 公开成交倍率（基点，10000 = 官方价）。 */
  price_rate_bps: number;
  /**
   * 搜索型号的自有事实（`deepseek-search` / `openai-search`）；null = 这一行不是搜索。
   *
   * `priced_by` 说它怎么算钱：`call` = 按成功调用一口价（`call_nanos` 就是那一个价），
   * `tokens` = 按上游报的 token 与通用价目表。搜索的锚点在这里，不在 `official` 里。
   */
  search: { dialect: string; priced_by: 'call' | 'tokens'; call_nanos: number | null } | null;
  /** 模型资料里命中的那条；null = 资料没收录这个型号。 */
  official: ProviderModelOfficial | null;
  /** 资料里有官方指导价（按 token、按单位或按张）= 可以上架。 */
  can_list: boolean;
  /** 正式 Token 价（纳美元 / 1M token）；按 token 计价的型号才有。 */
  rates: { input: number; cached: number; output: number } | null;
  /** 正式单位价（纳美元 / 秒或字符）；按秒 / 按字符计价的型号才有。 */
  unit_rates: { unit: 'second' | 'character'; nanos: number } | null;
  /** 正式挂单价（纳美元 / 张，低 / 中 / 高）；按张计费的图像型号才有。 */
  image_rates: { low: number; medium: number; high: number } | null;
  /** 正式挂单价（纳美元 / 秒，按分辨率档位）；视频型号才有。 */
  video_rates?: Partial<Record<'480p' | '720p' | '1080p' | '2k', number>> | null;
};

/** 一条上游的清单（`GET /api/v1/providers/:id/models`）。没有第二份名单，这就是全部。 */
export type ProviderModelList = {
  id: string;
  models: ProviderModel[];
  /** 上一次「拉取」的时刻；0 = 从没拉过。 */
  models_fetched_at: number;
};

/**
 * 问一次上游清单的答复（`POST /api/v1/providers/:id/models/probe`）。
 *
 * **只答不写**：这是「拉取」的第一步，答案只是候选，写不写由人在弹窗里勾。
 */
export type ProviderModelProbe = {
  ok: boolean;
  /** 上游这次列出的型号（带它自述的模态）；失败时为空数组——没看到不等于没有。 */
  models: Array<{ model: string; modalities: { input: string[]; output: string[] } | null }>;
  /** 抓不到时上游的原话（或我们自己那句说明）；抓到了就是 null。 */
  error: string | null;
  /** 失败归因来源：'proxy' = 代理自身不通；'upstream' = 上游问题；'local' = 本站凭据问题。 */
  error_source?: 'proxy' | 'upstream' | 'local' | null;
  /** 当 error_source === 'proxy' 时的具体失败阶段。 */
  proxy_stage?: ProxyFailureStage;
};

/**
 * apply 请求体里的一行：名字，加上上游这次自述的模态（没有就不带）。
 *
 * 模态只对**新行**有意义：表里已经有的名字原样留着，这一行不会去改它。
 */
export type ApplyModel = {
  model: string;
  modalities?: { input: string[]; output: string[] } | null;
};

/** 把勾中的型号补进清单的答复（`POST /api/v1/providers/:id/models/apply`）。 */
/** 上游返回的一条金额余额（保留字符串精度）。 */
export type ProviderBalanceAmount = {
  currency: string;
  total: string;
  granted?: string;
  topped_up?: string;
};

/** 上游返回的一条订阅额度 / 限流窗口。 */
export type ProviderQuotaWindow = {
  id: string;
  used_percent: number | null;
  remaining_percent: number | null;
  entitlement: number | null;
  remaining: number | null;
  reset_at: number | null;
  window_seconds: number | null;
  unlimited: boolean;
  limited: boolean;
  overage_count?: number;
  overage_permitted?: boolean;
};

/** 问一次上游余额 / 额度的答复（`GET /api/v1/providers/:id/balance`）。 */
export type ProviderBalance = {
  id: string;
  protocol: Protocol;
  supported: boolean;
  ok: boolean;
  fetched_at: number;
  latency_ms: number;
  available: boolean | null;
  plan: string | null;
  unlimited: boolean;
  balances: ProviderBalanceAmount[];
  windows: ProviderQuotaWindow[];
  raw: Record<string, unknown> | null;
  error: string | null;
  error_source?: 'proxy' | 'upstream' | 'local' | null;
  proxy_stage?: ProxyFailureStage;
};

/** 问一次上游代理连通状态的答复（`POST /api/v1/proxies/probe`、`/proxies/:id/probe` 或 `/providers/:id/proxy/probe`）。 */
export type ProviderProxyProbe = {
  id?: string;
  proxy_id?: string | null;
  proxy_label?: string | null;
  configured: boolean;
  ok: boolean;
  stage: 'ok' | ProxyFailureStage;
  proxy_hint: string;
  target: string;
  status_code: number | null;
  latency_ms: number;
  checked_at: number;
  error: string | null;
  exit: ProxyExitIntel | null;
};

export type ProviderModelApply = ProviderModelList & {
  /** 这次真的插进去了几行。勾的全是已有的就是 0。 */
  added: number;
};

/**
 * 一条请求记录。账本要回答的四件事都在这里：
 * 打给谁（base_url / provider_id）、谁发起（consumer_id）、用了多少 token、
 * 钱怎么算出来的（gas_fee + token − unbilled = fee）。
 */
export type RequestRow = {
  id: string;
  address: string;
  provider_id: string | null;
  /** 收钱那一方的地址（Ed25519 公钥）：公共池时不是调用方自己。 */
  provider_user: string | null;
  /** 花钱那一方的地址：消费者密钥属于谁；签名直连时为空。 */
  consumer_user: string | null;
  consumer_id: string | null;
  base_url: string;
  model: string;
  status: string;
  status_code: number | null;
  latency_ms: number;
  /** 首字延迟：流式调用才有；非流式没有这个事件，为 null。 */
  first_token_ms: number | null;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  /** 音频用量：转写覆盖的毫秒数、合成的字符数；文本调用为 0。 */
  audio_ms: number;
  audio_characters: number;
  gas_fee_nanos: number;
  gas_billed_nanos: number;
  token_nanos: number;
  token_billed_nanos: number;
  fee_nanos: number;
  /**
   * 这条上游的名字，跟着明细一起回来（服务端按 `providers` 主键顺带查的）。
   * 明细页要显示「打给谁」，但不该为了几个名字去拉一次全量聚合。
   */
  provider_label?: string | null;
  unbilled_nanos: number;
  /** 这一笔之前 / 之后的累计消费：delta 就是 fee，最后一条的 after 就是这个账户花掉的总数。 */
  spend_before_nanos: number;
  spend_after_nanos: number;
  /** 跨用户调用时，上游提供方在本次转账前后的累计收入。 */
  earn_before_nanos: number;
  earn_after_nanos: number;
  created_at: number;
};

/** 一条上游收入记录：他人调用本账户上游（公共池）时转入本账户的 Token 费用。 */
export type EarningRow = {
  id: string;
  consumer_address: string;
  provider_id: string | null;
  provider_label: string | null;
  base_url: string;
  model: string;
  status: string;
  status_code: number | null;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  token_nanos: number;
  token_billed_nanos: number;
  earn_before_nanos: number;
  earn_after_nanos: number;
  created_at: number;
};

/**
 * 账本只记账户级的钱：充值、提现。
 *
 * 消费不在这里——每次调用花掉多少是请求自己的事，请求行带着
 * `spend_before_nanos` / `spend_after_nanos`，那一笔的 delta 就是 fee。
 */
export type LedgerRow = {
  /** 翻页游标（D1 rowid）：这张表只追加，rowid 序就是时间序。 */
  cursor: number;
  id: string;
  address: string;
  kind: 'recharge' | 'withdraw';
  amount_nanos: number;
  available_after_nanos: number;
  created_at: number;
};

/** 下游消费者的模型权限：全部型号，或只允许白名单里那几个名字。 */
export type ConsumerModelsMode = 'all' | 'allowlist';

/**
 * 一条下游消费者（`sk-norm-…`）连同它的整份策略。
 *
 * 策略挂在钥匙上，不挂在请求上：暂停、过期、预算、上游范围、模型白名单都跟着这把钥匙走，
 * 调用方不必在请求里多带任何 Norm 专有的头。库里只有 sha256 与提示，明文只在创建 / 轮换
 * 那一次出现。金额一律是**纳美元整数**（1e9 = $1）——浮点美元在账本上没有位置。
 */
export type Consumer = {
  id: string;
  /** 人读的备注名，也是唯一必填的字段。 */
  name: string;
  /** 密钥提示（`sk-norm-…` 的尾巴），够人认出是哪一把，不够拿来用。 */
  key_hint: string;
  enabled: boolean;
  /** Unix 秒；null = 永不过期。 */
  expires_at: number | null;
  /** 预算硬顶（纳美元）；null = 无上限。 */
  budget_nanos: number | null;
  /** 累计已用（纳美元）：`reset_spent` 能从界面清零，换结算周期时用。 */
  spent_nanos: number;
  /** 允许走本账户自己的上游提供商。 */
  allow_own_providers: boolean;
  /** 允许走公开市场（他人上游）。两个开关不能同时为 false。 */
  allow_market: boolean;
  /** 公开市场最高成交倍率（基点，100 = 1%）；null = 继承主账户 BUY LIMIT。 */
  max_rate_bps: number | null;
  models_mode: ConsumerModelsMode;
  /** 白名单型号；`models_mode = 'all'` 时后端恒回空数组，别把它读成「只有零个模型」。 */
  models: string[];
  created_at: number;
  last_used_at: number | null;
};

/**
 * `PATCH /api/v1/consumers/:id` 的请求体：只传要改的字段，其余原样保留。
 *
 * 预算是两条互斥的路：`budget_nanos` 设定新值，`budget_delta_nanos` 由服务端原子加减
 * （并发加两次不会互相覆盖）——两者同时传后端会 400。
 */
export type ConsumerPatch = {
  name?: string;
  enabled?: boolean;
  expires_at?: number | null;
  budget_nanos?: number | null;
  /** 非零整数纳美元：正数加、负数减；减成负数会被原样拒绝。 */
  budget_delta_nanos?: number;
  /** true = 把累计已用清零（与预算本身无关）。 */
  reset_spent?: boolean;
  allow_own_providers?: boolean;
  allow_market?: boolean;
  max_rate_bps?: number | null;
  models_mode?: ConsumerModelsMode;
  models?: string[];
};

/**
 * `GET /v1/consumer` 的自查结果：拿到一把 `sk-norm-…` 的人只凭这把钥匙就能问
 * 「我是谁、我为什么调不动」。
 *
 * 停用 / 过期 / 预算耗尽都回 200——这三种状态正是它在回答的问题，不是鉴权失败。
 * `expired` 与 `budget_exhausted` 由服务端按它自己的时钟与最小余额算出，前端不再猜一遍。
 */
export type ConsumerSelf = {
  id: string;
  name: string;
  key_hint: string;
  enabled: boolean;
  expires_at: number | null;
  expired: boolean;
  budget_nanos: number | null;
  spent_nanos: number;
  /** 剩余 = 上限 − 已用，不低于 0；null = 无上限。 */
  remaining_nanos: number | null;
  budget_exhausted: boolean;
  allow_own_providers: boolean;
  allow_market: boolean;
  max_rate_bps: number | null;
  models_mode: ConsumerModelsMode;
  models: string[];
  created_at: number;
  last_used_at: number | null;
};

export type Attestation = {
  service: string;
  repository: string;
  commit: string | null;
  built_at: string | null;
  source_sha256: string | null;
  assets_sha256: string | null;
  run_url: string | null;
  policy: { logs: string; storage: string; keys: string };
};

/** 一次调用的账单结论（响应里的 `norm` 字段，流式里是末帧）。 */
export type CallBill = {
  request_id: string;
  /** 本次调用的真实价值 = gas_billed + token_billed = gas_fee + token − unbilled。 */
  fee_nanos: number;
  gas_fee_nanos: number;
  gas_billed_nanos?: number;
  token_nanos: number;
  token_billed_nanos?: number;
  /** 其中自转自（自有上游）的部分：计进价值，但不动余额——余额只减 Gas。 */
  token_self_nanos?: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  /** 余额不足时没能收上来的部分；正常为 0。 */
  unbilled_nanos: number;
  balance_nanos: number | null;
  latency_ms: number;
  host: string;
  /** true = 这一单落到了公共池（他人上游），Token 费转给别人；false = 自有上游，Token 费自转自。 */
  pool: boolean;
  /** 音频用量：转写覆盖的毫秒数、合成念的字数；文本调用没有这两项。 */
  audio_ms?: number;
  audio_characters?: number;
};

/** 按下游消费者密钥聚合的用量：哪把钥匙花了多少（Gas vs Token）。 */
export type ConsumerUsage = {
  consumer_id: string | null;
  consumer_name: string | null;
  key_hint: string | null;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  gas_fee_nanos: number;
  token_nanos: number;
  fee_nanos: number;
};

/** 按上游提供商聚合的用量：钱花在哪个上游提供商（Gas vs Token）。 */
export type ProviderUsage = {
  provider_id: string | null;
  provider_label: string | null;
  is_own: number;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  gas_fee_nanos: number;
  token_nanos: number;
  fee_nanos: number;
};

/** 公开价目表：纳美元 / 每百万 token。 */
/** 三项单价（纳美元 / 1M token）。 */
export type PricingRates = { input: number; cached: number; output: number };

/**
 * 协议自带的定价模式：同一批型号两档价，按请求时刻选档（目前只有 `deepseek`）。
 * `peak_windows_utc` 是高峰时段，`peak_weekdays` 是高峰星期（ISO：1 = 周一），
 * `off_peak_days` 是全天按低谷的法定节假日。
 */
export type ProtocolPricing = {
  protocol: Protocol;
  kind: 'time-tiered';
  peak_windows_utc: string[];
  peak_weekdays: number[];
  off_peak_days: string[];
  models: Array<{ match: string; peak: PricingRates; off_peak?: PricingRates }>;
};

/** `/api/v1/pricing`：通用平表 + 协议自带的定价模式。 */
export type Pricing = {
  unit: string;
  default: PricingRates;
  models: Array<{ match: string } & PricingRates>;
  /** 老版本后端没有这段：读的时候当空表。 */
  protocols?: ProtocolPricing[];
  gas_fee: {
    nanos: number;
    base_nanos: number;
    floor_nanos: number;
    min_balance_nanos: number;
    margin_bps: number;
    schedule: {
      worker_invocation: number;
      log_event: number;
      cpu_base: number;
      cpu_per_kb?: number;
      cpu_bridge: number;
      cpu_stream: number;
      d1_reads: number;
      d1_row_write: number;
      ae_write: number;
      read_subsidy_bps: number;
      d1_writes: Record<string, number>;
    };
    controller?: {
      mode: string;
      algorithm: string;
      epoch_id: number;
      effective_at: number;
      cpu_multiplier_bps: number;
      read_subsidy_bps: number;
      window_seconds: number;
      bounds: {
        cpu_multiplier_bps: [number, number];
        read_subsidy_bps: [number, number];
      };
      epochs_endpoint: string;
    };
    note: string;
  };
};

/** `/api/v1/gas/epochs`：自动 Gas 控制器公开只追加账本（供独立复算）。 */
export type CfOfficialRateEntry = {
  list_price: string;
  included_monthly: string;
  nanos_per_unit?: number;
  nanos_per_gb_day?: number;
  unit: string;
};

export type CfOfficialRates = {
  worker_invocation: CfOfficialRateEntry;
  worker_cpu_ms: CfOfficialRateEntry;
  worker_log_event: CfOfficialRateEntry;
  d1_row_read: CfOfficialRateEntry;
  d1_row_write: CfOfficialRateEntry;
  d1_storage_gb_month: CfOfficialRateEntry;
  ae_write: CfOfficialRateEntry;
  ae_read_query: CfOfficialRateEntry;
};

export type LiveGasTelemetry24h = {
  window_start: number;
  window_end: number;
  fetched_at: number;
  source: 'analytics_sql';
  cf_invocations: number;
  cf_cpu_us: number;
  cf_log_events: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_read_queries: number;
  cf_d1_write_queries: number;
  cf_d1_storage_bytes: number;
  cf_ae_writes: number;
  cf_ae_reads: number | null;
  billed_inferences: number;
  billed_output_tokens: number;
  stream_inferences: number;
  bridged_inferences: number;
  external_transfers: number;
  traffic_bytes?: number;
  traffic_measured_inferences?: number;
  gas_fee_total_nanos: number;
  billed_gas_total_nanos: number;
  billed_worker_invocation_nanos: number;
  billed_log_event_nanos: number;
  billed_cpu_nanos: number;
  billed_direct_gas_nanos?: number;
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos: number;
  billed_d1_write_nanos: number;
  billed_ae_write_nanos: number;
  actual_worker_invocation_nanos: number;
  actual_cpu_nanos: number;
  actual_log_event_nanos: number;
  actual_d1_read_nanos: number;
  actual_d1_write_nanos: number;
  actual_d1_storage_nanos: number;
  actual_ae_write_nanos: number;
  actual_total_nanos: number;
  overdraft_deficit_nanos?: number | null;
  overdraft_delta_nanos?: number | null;
  datasets: {
    workers: boolean;
    d1: boolean;
    d1_storage: boolean;
    ae_writes: boolean;
    logs: boolean;
  };
};

export type GasEpoch = {
  epoch_id: number;
  algorithm_version?: string;
  effective_at: number;
  window_start: number;
  window_end: number;
  cf_invocations: number;
  cf_cpu_us: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_storage_bytes?: number;
  cf_ae_writes?: number;
  cf_ae_reads?: number | null;
  cf_log_events?: number;
  billed_inferences: number;
  billed_output_tokens: number;
  billed_cpu_nanos: number;
  billed_direct_gas_nanos?: number;
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos?: number;
  billed_d1_write_nanos?: number;
  billed_gas_total_nanos?: number;
  billed_ae_write_nanos?: number;
  overdraft_deficit_nanos?: number | null;
  overdraft_delta_nanos?: number;
  accountable_overdraft_nanos?: number;
  cash_direct_gas_nanos?: number;
  cash_read_subsidy_nanos?: number;
  overdraft_anomaly_clamped?: number;
  actual_cpu_nanos: number;
  actual_read_cost_nanos: number;
  accountable_read_cost_nanos: number;
  read_ratio_bps: number;
  read_anomaly_clamped: number;
  cpu_ff_bps: number;
  cpu_pool_nanos: number;
  read_ff_nanos: number;
  read_ff_bps?: number;
  read_pool_nanos: number;
  direct_gas_ewma_nanos?: number;
  cpu_multiplier_bps: number;
  cpu_base_nanos: number;
  cpu_per_kb_nanos: number;
  cpu_bridge_nanos: number;
  cpu_stream_nanos: number;
  read_subsidy_nanos: number;
  read_subsidy_bps?: number;
  trigger_source: string;
  skipped_reason: string | null;
  created_at: number;
};

export type GasLifetimeSummary = {
  epoch_count: number;
  window_start: number;
  window_end: number;
  cf_invocations: number;
  cf_cpu_us: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_storage_byte_days: number;
  cf_ae_writes: number;
  cf_log_events: number;
  actual_cpu_nanos: number;
  billed_inferences: number;
  billed_gas_total_nanos: number;
  billed_gas_exact_epochs: number;
  latest_overdraft_deficit_nanos: number | null;
};

export type GasEpochsResponse = {
  params: {
    algorithm: string;
    window_seconds: number;
    min_epoch_gap_seconds?: number;
    min_inferences_for_step?: number;
    sample_weight_ref_inferences?: number;
    cache_ttl_ms?: number;
    nanos_per_cpu_ms?: number;
    cpu: {
      base_cpu_base?: number;
      base_cpu_per_kb?: number;
      base_cpu_bridge?: number;
      base_cpu_stream?: number;
      min_multiplier_bps: number;
      max_multiplier_bps: number;
      max_step_log?: number;
      alpha_ff?: number;
      k_pool?: number;
      horizon_windows?: number;
    };
    read_subsidy: {
      min_bps: number;
      max_bps: number;
      max_step_bps?: number;
      max_accountable_read_ratio_bps: number;
      max_accountable_overdraft_bps?: number;
      alpha_ff?: number;
      k_pool?: number;
      horizon_windows?: number;
    };
  };
  official_rates?: CfOfficialRates;
  active: {
    epoch_id: number;
    effective_at: number;
    cpu_multiplier_bps: number;
    cpu_base: number;
    cpu_per_kb: number;
    cpu_bridge: number;
    cpu_stream: number;
    read_subsidy_bps: number;
  };
  lifetime?: GasLifetimeSummary | null;
  live_24h?: LiveGasTelemetry24h | null;
  epochs: GasEpoch[];
};

export type ChatChunk = {
  id?: string;
  model?: string;
  choices?: Array<{ delta?: { content?: string; reasoning_content?: string; role?: string }; finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  };
  norm?: CallBill;
  /** 上游在流里报的错（HTTP 可能还是 200）：Norm 会把它原样交出来。 */
  error?: { message?: string } | string;
  message?: string;
};

/**
 * 全部上游协议：四条通用方言协议 + 复用这些方言的厂商契约协议（`deepseek` / `opencode-go` /
 * `github-copilot` 等）。
 * 表单字段由 `GET /api/v1/protocols` 动态驱动，这里供筛选器与类型标注使用。
 */
export const PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-gemini',
  'deepseek',
  'opencode-go',
  'openai-oauth',
  'openai-audio',
  'qwen',
  'naive',
  'elevenlabs',
  'edge-tts',
  'github-copilot',
  'xai-oauth',
  'pixverse',
  'sand-ai',
  'sand-ai-cn',
  'derouter',
  'zerouter',
  'aihubmix',
  'sub2api',
  'new-api',
  'typesafe',
  'minimax',
  'minimax-intl',
  'moonshot',
  'moonshot-intl',
  'zhipu',
  'z-ai',
  'volcengine',
  'qianfan',
  'hunyuan',
  'stepfun',
  'xiaomi-mimo',
  'longcat',
  'ant-ling',
] as const;
export type Protocol = (typeof PROTOCOLS)[number];

/**
 * 一条协议的上游契约（`GET /api/v1/protocols`）：说哪种方言、基址从哪来、配置一条这种
 * 上游要填哪些字段。表单「先选协议、再按协议渲染字段」读的就是它——前端不再自己记
 * 「哪条协议不要 base_url」。
 */
export type ProtocolSchema = {
  protocol: Protocol;
  /** 线缆上的方言：`deepseek` 是 `openai-responses`。 */
  dialect: string;
  /** 协议钉死的上游基址；null = 由用户填。 */
  base_url: string | null;
  /** 要填的字段，按表单顺序。 */
  fields: Array<'base_url' | 'provider_key'>;
  /** 凭据是一对 OAuth 令牌：这里渲染「连接」这一步，而不是一个密钥输入框。 */
  oauth: boolean;
  /** `pkce` = 授权码（ChatGPT）；`device` = 设备码（GitHub Copilot）；`null` = 自己贴密钥。 */
  oauth_flow: 'pkce' | 'device' | null;
  /** 上游只接受流式请求，非流式调用会被服务端挡住。 */
  stream_only: boolean;
  /** 订阅类上游强制绑定固定出口代理（兼容旧缓存响应，按可选读）。 */
  requires_proxy?: boolean;
  /** 这条协议还能接的音频调用；空数组 = 它没有音频能力。 */
  audio: Array<'transcriptions' | 'speech'>;
  /** 这条协议支不支持决策模型转发（`POST /v1/decisions`）。 */
  decision?: boolean;
  /** 这条协议支不支持向量嵌入（`POST /v1/embeddings`）。 */
  embedding?: boolean;
  /** 这条协议支不支持异步视频生成（`POST /v1/videos`）。 */
  video?: boolean;
  /** 这条协议支不支持查询上游余额 / 额度（兼容旧缓存响应，按可选读）。 */
  balance?: boolean;
};

/** 管理面看到的模型：一行一个模型名，providers 是提供它的上游提供商 id。 */
export type CatalogModel = {
  id: string;
  /**
   * 厂商，从模型名的命名习惯读出来（后端 `vendors.ts`）；读不出来就是 `unknown`。
   * 它不是上游清单里的事实——那一列在谁家清单里都没有。
   */
  vendor: string;
  /** 一等模型类型（chat / embedding / image / audio / video / search）；未分类时为 null。 */
  kind?: ModelKind | null;
  providers: string[];
  /** 卖单盘口（按 price_rate_bps 升序，最低卖价在前）。 */
  asks?: CatalogAsk[];
  /** 最低卖价倍率（基点）；无挂牌时为 null。 */
  best_ask_bps?: number | null;
  /** 近 30 天全站成交金额（纳美元）；缺省或无成交时为 0。 */
  volume_nanos?: number;
  created?: number;
  owned_by?: string;
  /**
   * 官方按量付费价（纳美元 / 1M token），只作锚点；没收录就是 null。
   * `input / cached / output` 是高峰价，按时段折价的上游多一个 `off_peak`。
   */
  official: {
    match: string;
    input: number;
    cached: number;
    output: number;
    off_peak?: { input: number; cached: number; output: number };
  } | null;
  /**
   * 计费方式：`token` 按 token、`duration` 按时长、`other` 按张 / 按字符 / 按次。
   * `official` 为 null 时它仍可能有值——「不按 token 计价」不是「没收录」。
   * `match` 是说出这句话的资料型号。
   */
  billing: { kind: 'token' | 'duration' | 'other'; match: string } | null;
  /** 命中的那条模型资料；null = 资料没收录这个模型名。 */
  facts: { match: string; source: string; checked_at: string; note?: string } | null;
  /**
   * 上游**自己声明**的输入 / 输出模态；谁都没声明就是 null——不是「只能文本」。
   * `declared` 是这一行有几条上游真的说了，少于 `providers.length` 时说明数组是并集。
   */
  modalities: {
    input: string[];
    output: string[];
    declared: number;
    /** upstream = 上游清单自己声明的；catalog = Norm 模型资料补的。 */
    source?: 'upstream' | 'catalog';
    /** source = catalog 时命中的型号。 */
    match?: string;
  } | null;
};

/**
 * 「全站」那片切片里的一条上游：池子里的，或别家公开上架了型号的。
 *
 * 它不随账户变化——两个账户读到的是同一批行，所以这里没有 `trusted` / `mine` 这类字段。
 * 「我信不信它」「它是不是我的」由我的那片切片（白名单 + 自有上游）在页面上合出来。
 */
export type SiteProvider = {
  id: string;
  base_url: string;
  host: string;
  protocol: Protocol;
  /** 它在「全站」这一片里露出来的公开上架型号数。 */
  count: number;
  /** 其中公开上架了几个型号。 */
  public_models: number;
  /** 上一次「拉取」的时刻；0 = 从没拉过。 */
  models_fetched_at: number;
};

/** 「我的」那片切片里的一条上游：自己名下的（含已禁用的）。 */
export type OwnedProvider = Omit<SiteProvider, 'count'> & {
  /** 仅自己可见的备注名；第三方/公开视角不会下发。 */
  label: string | null;
  /** 1 = 启用中；0 = 禁用（照列一行，但不贡献任何模型行）。 */
  enabled: number;
  count: number;
};

/**
 * 模型目录：两片。
 *
 * `site` 全站一致——站点现在能替任何人跑哪些型号，谁读都是这一份，供市场与目录浏览；
 * `mine` 这个账户独有——自己名下的上游、它们的清单，以及自己的信任主机白名单。
 * 选择器与 `GET /v1/models` 的模型列表统一为「自有 + 已经信任的市场提供方」。
 */
export type ModelCatalog = {
  fetched_at: number;
  /** 模型资料（`catalog/models.json`）的版本与摘要。 */
  catalog?: {
    version: number;
    updated_at: string;
    sha256: string;
    count: number;
  };
  site: {
    providers: SiteProvider[];
    models: CatalogModel[];
  };
  mine: {
    providers: OwnedProvider[];
    models: CatalogModel[];
    /** 是否开启「默认信任所有官方直连主机」策略（默认 true）。 */
    trust_official_hosts?: boolean;
    /** 实际生效的受信任主机列表（显式白名单 ∪ 官方直连策略主机）。 */
    trusted_hosts: string[];
    /** 手动加入 `user_trusted_hosts` 的显式白名单主机列表。 */
    explicit_trusted_hosts?: string[];
    /** 我的买方限价单（BUY LIMIT）：按型号设定最高成交倍率。 */
    buy_limits?: BuyLimit[];
  };
};

/**
 * 账单条要画的那几项。每个字段都可空：合成只回响应头（没有余额与延迟），
 * 失败的调用只有 Gas。有就说，没有就不说——不补一个 0 上去假装知道。
 */
export type Bill = {
  request_id?: string | null;
  fee_nanos?: number | null;
  gas_billed_nanos?: number | null;
  gas_fee_nanos?: number | null;
  token_billed_nanos?: number | null;
  token_nanos?: number | null;
  /** 其中自转自（自有上游）的部分：计进总价，但不从余额里扣。 */
  token_self_nanos?: number | null;
  balance_nanos?: number | null;
  latency_ms?: number | null;
  provider_id?: string | null;
  host?: string | null;
  protocol?: string | null;
  pool?: boolean | null;
  audio_ms?: number | null;
  audio_characters?: number | null;
};

/** 永久 EIP-712 提现支票载荷：不设过期时间，用户任何时候均可凭此在链上自领（含 CCTP v2 跨链参数）。 */
export type WithdrawalVoucher = {
  chain_id: number;
  vault_address: string | null;
  usdc_address: string;
  withdraw_id: string;
  recipient: string;
  amount_usdc_raw: string;
  signature: string;
  cctp?: {
    router_address: string | null;
    token_messenger_address: string;
    salt: string;
    destination_domain: number;
    mint_recipient: string;
    max_fee_usdc_raw: string;
    min_finality_threshold: number;
    hook_data: string;
  };
};

export type WithdrawalRailInfo = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_cctp: boolean;
  enabled: boolean;
  estimated_seconds: number;
};

export type CctpWithdrawalQuote = {
  rail: string;
  destination_domain: number;
  mode: WithdrawalMode;
  gross_nanos: number;
  relay_fee_nanos: number;
  burn_usdc_raw: number;
  protocol_fee_bps: number;
  protocol_fee_usdc_raw: number;
  forward_fee_usdc_raw: number;
  estimated_cctp_fee_usdc_raw: number;
  max_fee_usdc_raw: number;
  min_finality_threshold: number;
  estimated_receive_usdc_raw: number;
  min_receive_usdc_raw: number;
  estimated_seconds: number;
};

export type WithdrawalStatus = 'pending' | 'submitted' | 'confirmed' | 'self_claim' | 'failed';
export type WithdrawalMode = 'relay' | 'self';

export type WithdrawalRecord = {
  id: string;
  withdraw_id_hex: string;
  address: string;
  rail: string;
  mode: WithdrawalMode;
  recipient: string;
  gross_nanos: number;
  relay_fee_nanos: number;
  net_usdc_raw: number;
  voucher_sig: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  cctp_salt_hex?: string | null;
  cctp_dest_domain?: number | null;
  cctp_max_fee_raw?: number | null;
  cctp_min_finality?: number | null;
  cctp_hook_data?: string | null;
  cctp_dest_tx_hash?: string | null;
  cctp_forward_state?: string | null;
  voucher: WithdrawalVoucher;
};

export type PublicGasWithdrawal = {
  id: string;
  withdraw_id_hex: string;
  requested_by: string;
  rail: string;
  mode: WithdrawalMode;
  recipient: string;
  amount_nanos: number;
  net_usdc_raw: number;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type DepositRailInfo = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_base: boolean;
  synced_usdc_raw?: number;
  unswept_usdc_raw?: number;
  updated_at?: number | null;
};

export type ReserveLedger = {
  total_recharge_nanos: number;
  total_user_withdraw_nanos: number;
  total_gas_spend_nanos: number;
  positive_balances_nanos: number;
  overdraft_deficit_nanos: number;
  total_gas_withdrawn_nanos: number;
  withdrawable_gas_nanos: number;
  expected_onchain_usdc_nanos: number;
  total_unswept_usdc_raw: number;
  in_flight_cctp_usdc_raw?: number;
};

export type FundsReserve = {
  enabled: boolean;
  basevault_url?: string | null;
  rail: string;
  chain_id: number;
  usdc_address: string;
  vault_address: string | null;
  sweeper_init_code_hash: string | null;
  signer_address: string | null;
  authority_address?: string | null;
  explorer_url: string;
  withdraw_signing_enabled: boolean;
  relay_enabled: boolean;
  cctp_enabled: boolean;
  cctp_router_address: string | null;
  cctp_token_messenger_address: string;
  unified_deposit_enabled?: boolean;
  deposit_router_address?: string | null;
  deposit_sweeper_init_code_hash?: string | null;
  hot_cold_cap_enabled?: boolean;
  cold_treasury_address?: string | null;
  hot_float_max_raw?: number | null;
  hot_float_target_raw?: number | null;
  deposit_rails?: DepositRailInfo[];
  withdrawal_rails: WithdrawalRailInfo[];
  relay_fee_nanos: number;
  min_relay_withdraw_nanos: number;
  min_self_withdraw_nanos: number;
  ledger: ReserveLedger;
  onchain: {
    vault_usdc_raw: string;
    cold_usdc_raw?: string | null;
    hot_exposure_raw?: string | null;
    total_onchain_usdc_raw?: string | null;
    checked_at: number;
  } | null;
  recent_gas_withdrawals: PublicGasWithdrawal[];
};

export type FundsOverview = {
  enabled: boolean;
  basevault_url?: string | null;
  rail: string;
  chain_id: number;
  usdc_address: string;
  vault_address: string | null;
  sweeper_init_code_hash: string | null;
  signer_address: string | null;
  explorer_url: string;
  withdraw_signing_enabled: boolean;
  relay_enabled: boolean;
  cctp_enabled: boolean;
  cctp_router_address: string | null;
  cctp_token_messenger_address: string;
  unified_deposit_enabled?: boolean;
  deposit_router_address?: string | null;
  deposit_sweeper_init_code_hash?: string | null;
  deposit_rails?: DepositRailInfo[];
  withdrawal_rails: WithdrawalRailInfo[];
  relay_fee_nanos: number;
  min_relay_withdraw_nanos: number;
  min_self_withdraw_nanos: number;
  can_withdraw_gas: boolean;
  deposit_address: string | null;
  legacy_base_deposit_address?: string | null;
  legacy_base_watermark?: {
    synced_usdc_raw: number;
    unswept_usdc_raw: number;
    updated_at: number | null;
  } | null;
  norm_pubkey_hex: string | null;
  watermark: {
    synced_usdc_raw: number;
    unswept_usdc_raw: number;
    updated_at: number | null;
  };
  balance_nanos: number;
  recharge_nanos: number;
  withdraw_nanos: number;
  withdrawals: WithdrawalRecord[];
};

export type DepositRailSyncItem = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  explorer_url: string;
  deposit_address: string;
  legacy: boolean;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  synced_usdc_raw: number;
  credited_nanos: number;
  should_trigger_sweep: boolean;
  error: string | null;
};

export type DepositSyncResponse = {
  rail: string;
  deposit_address: string;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  synced_usdc_raw: number;
  credited_nanos: number;
  balance_nanos: number;
  should_trigger_sweep: boolean;
  rails?: DepositRailSyncItem[];
  sweep_rails?: string[];
};

/* ── Analytics Engine 只读图表类型 ─────────────────────────────────────────── */

export type AnalyticsWindow = '24h' | '7d' | '30d' | '90d';
export type PublicAnalyticsWindow = '7d' | '30d';
export type BreakdownDimension = 'model' | 'consumer' | 'provider' | 'kind';

export type UsageSeriesPoint = {
  bucket: string;
  requests: number;
  ok_requests: number;
  error_requests: number;
  gas_billed_nanos: number;
  token_billed_nanos: number;
  owned_token_nanos: number;
  market_token_nanos: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  cache_hit_rate: number | null;
  audio_ms: number;
  audio_characters: number;
  image_count: number;
  image_pixels: number;
  search_requests: number;
  decision_requests?: number;
  embedding_requests?: number;
  video_requests?: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  streamed_requests: number;
  p50_ttft_ms: number | null;
  p95_ttft_ms: number | null;
  tps: number | null;
  traffic_bytes?: number;
  traffic_measured_requests?: number;
};

export type UsageSeriesResponse = {
  enabled: boolean;
  window: AnalyticsWindow;
  bucket: '1h' | '6h' | '1d';
  series: UsageSeriesPoint[];
};

export type UsageBreakdownItem = {
  key: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  gas_billed_nanos: number;
  token_billed_nanos: number;
  total_billed_nanos: number;
  owned_token_nanos: number;
  market_token_nanos: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  cache_hit_rate: number | null;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  tps: number | null;
  traffic_bytes?: number;
  traffic_measured_requests?: number;
};

export type UsageBreakdownResponse = {
  enabled: boolean;
  window: AnalyticsWindow;
  by: BreakdownDimension;
  items: UsageBreakdownItem[];
};

export type StabilityErrorPoint = {
  bucket: string;
  requests: number;
  err_429: number;
  err_5xx: number;
  err_4xx: number;
  err_network: number;
  err_other: number;
  retried_requests: number;
};

export type StabilityScatterItem = {
  provider_id: string;
  host: string;
  model: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  err_429: number;
  retry_rate: number;
  p95_latency_ms: number | null;
  p95_ttft_ms: number | null;
};

export type UsageStabilityResponse = {
  enabled: boolean;
  window: AnalyticsWindow;
  bucket: '1h' | '6h' | '1d';
  error_series: StabilityErrorPoint[];
  scatter: StabilityScatterItem[];
};

export type StickyCacheItem = {
  model: string;
  protocol: string;
  sticky_requests: number;
  sticky_cache_rate: number | null;
  non_sticky_requests: number;
  non_sticky_cache_rate: number | null;
};

export type BridgeMatrixItem = {
  dialect: string;
  protocol: string;
  bridged: boolean;
  requests: number;
  ok_requests: number;
  success_rate: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
};

export type UsageEfficiencyResponse = {
  enabled: boolean;
  window: AnalyticsWindow;
  sticky_cache: StickyCacheItem[];
  bridge_matrix: BridgeMatrixItem[];
};

export type EarningsSeriesPoint = {
  bucket: string;
  requests: number;
  ok_requests: number;
  earned_nanos: number;
  input_tokens: number;
  output_tokens: number;
};

export type EarningsMatrixItem = {
  provider_id: string;
  host: string;
  model: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  rate_429: number;
  earned_nanos: number;
  input_tokens: number;
  output_tokens: number;
  p95_latency_ms: number | null;
  p95_ttft_ms: number | null;
  avg_rate_bps: number | null;
};

export type EarningsAnalyticsResponse = {
  enabled: boolean;
  window: AnalyticsWindow;
  bucket: '1h' | '6h' | '1d';
  series: EarningsSeriesPoint[];
  matrix: EarningsMatrixItem[];
};

export type SparklinePoint = { bucket: string; requests: number };

export type PublicHostSlaItem = {
  host: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  err_429: number;
  err_5xx: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  streamed_requests: number;
  p50_ttft_ms: number | null;
  p95_ttft_ms: number | null;
  tps: number | null;
  sparkline: SparklinePoint[];
};

export type PublicHostsAnalyticsResponse = {
  enabled: boolean;
  window?: PublicAnalyticsWindow;
  hosts?: PublicHostSlaItem[];
};

export type PublicMarketTopModel = {
  model: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  token_billed_nanos: number;
  input_tokens: number;
  output_tokens: number;
  avg_rate_bps: number | null;
  sparkline: SparklinePoint[];
};

export type PublicMarketViaPoint = {
  bucket: string;
  owned_requests: number;
  public_requests: number;
  pool_requests: number;
  owned_nanos: number;
  public_nanos: number;
  pool_nanos: number;
};

export type PublicMarketKindPoint = {
  bucket: string;
  chat: number;
  embedding?: number;
  image: number;
  audio: number;
  video?: number;
  search: number;
};

export type PublicDialectProtocolFlow = {
  dialect: string;
  protocol: string;
  bridged: boolean;
  requests: number;
};

export type PublicTrafficSeriesPoint = {
  bucket: string;
  requests: number;
  measured_requests: number;
  traffic_bytes: number;
  avg_bytes_per_request: number | null;
};

export type PublicTrafficAnalyticsResponse = {
  enabled: boolean;
  window?: AnalyticsWindow;
  bucket?: '1h' | '6h' | '1d';
  total_traffic_bytes?: number;
  total_requests?: number;
  measured_requests?: number;
  avg_bytes_per_request?: number | null;
  series?: PublicTrafficSeriesPoint[];
};

export type PublicMarketAnalyticsResponse = {
  enabled: boolean;
  window?: PublicAnalyticsWindow;
  top_models?: PublicMarketTopModel[];
  via_series?: PublicMarketViaPoint[];
  kind_series?: PublicMarketKindPoint[];
  dialect_protocol?: PublicDialectProtocolFlow[];
};

export type PublicModelHostSlaItem = {
  host: string;
  requests: number;
  ok_requests: number;
  success_rate: number;
  err_429: number;
  err_5xx: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  streamed_requests: number;
  p50_ttft_ms: number | null;
  p95_ttft_ms: number | null;
  tps: number | null;
  avg_rate_bps: number | null;
};

export type PublicModelRatePoint = {
  bucket: string;
  requests: number;
  avg_rate_bps: number | null;
};

export type PublicModelAnalyticsResponse = {
  enabled: boolean;
  window?: PublicAnalyticsWindow;
  model?: string;
  hosts?: PublicModelHostSlaItem[];
  rate_series?: PublicModelRatePoint[];
};

/** 一个可选音色：`id` 是发给上游的 `voice` 值，`name` / `note` 给人看（`GET /v1/audio/voices` 的 `data[]`）。 */
export type AudioVoice = { id: string; name: string; note: string | null };

/** `/api/v1/stats/users`：公开用户规模、激活漏斗与 30 日新开户看板快照（10 分钟多层缓存）。 */
export type UserStatsDailyPoint = {
  day_utc: string;
  new_accounts: number;
};

export type UserStatsResponse = {
  generated_at: number;
  cache_ttl_seconds: number;
  next_refresh_at: number;
  summary: {
    total_principals: number;
    non_empty_principals: number;
    empty_principals: number;
    with_requests: number;
    with_10plus_requests: number;
    total_requests: number;
    with_recharge: number;
    with_withdraw: number;
    with_earn: number;
    with_spend: number;
    positive_balance: number;
    first_created_at: number | null;
    last_created_at: number | null;
  };
  activity: {
    new_24h: number;
    new_7d: number;
    new_30d: number;
    active_users_24h: number;
    active_users_7d: number;
    active_users_30d: number;
  };
  consumers: {
    total_consumers: number;
    users_with_consumer: number;
    users_with_active_consumer: number;
    users_ever_used_consumer: number;
  };
  roles: {
    total_providers: number;
    active_providers: number;
    users_with_any_provider: number;
    users_with_active_provider: number;
    users_with_public_listing: number;
    users_with_trusted_hosts: number;
    users_with_buy_limits: number;
  };
  daily_new_accounts_30d: UserStatsDailyPoint[];
};

export type FingerprintLogprobItem = {
  token: string;
  logprob: number;
};

export type FingerprintVerdict = "exact" | "loose" | "wrong" | "empty" | "error";

export type FingerprintSysProbe = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  hidden_system_prompt: "yes" | "no" | "other";
  answer_excerpt: string;
  logprobs_supported: boolean;
  logprobs_top: FingerprintLogprobItem[];
  has_reasoning: boolean;
  error?: string;
};

export type FingerprintCntProbe = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  word: string;
  target_char: string;
  expected: number;
  parsed: number | null;
  verdict: FingerprintVerdict;
  answer_excerpt: string;
  has_reasoning: boolean;
  error?: string;
};

export type FingerprintCodeProbe = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  expression: string;
  expected: number;
  parsed: number | null;
  verdict: FingerprintVerdict;
  answer_excerpt: string;
  has_reasoning: boolean;
  error?: string;
};

export type FingerprintSummary = {
  suite_version: string;
  sys_probe: FingerprintSysProbe;
  cnt_probe: FingerprintCntProbe;
  code_probe: FingerprintCodeProbe;
};

export type FingerprintStatus = "ok" | "partial" | "error";

export type FingerprintRecord = {
  model: string;
  provider_id: string;
  host: string;
  protocol: string;
  suite_version: string;
  probed_at: number;
  probed_by: string;
  status: FingerprintStatus;
  cost_nanos: number;
  latency_ms: number;
  summary: FingerprintSummary;
  price_rate_bps: number | null;
};

export type PublicFingerprintsResponse = {
  suite_version: string;
  items: FingerprintRecord[];
};

export type RunFingerprintResponse = {
  cached: boolean;
  scope: "public" | "private";
  item: FingerprintRecord;
};
