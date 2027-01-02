/**
 * 上游协议契约层（Protocol Profiles）：只声明「方言 + 厂商契约」，不包含任何翻译逻辑。
 *
 * 两层彻底分离：
 *   1. 线缆方言（`Dialect`，见 `src/codecs.ts` 与 `src/dialects.ts`）：全系统只有 4 份，负责
 *      请求 / 响应 / 流式 / 模型清单 ↔ 规范中间态的互译；
 *   2. 上游协议（`Protocol`，本文件）：声明这条上游说哪一种方言，并按需叠加厂商特有契约
 *      （固定 `base_url`、路径前缀、会话头、分时计价）。
 *
 * 类型约束强制保证：`ProtocolProfile` 与 `ResolvedProtocol` 上都不存在翻译方法——
 * 新增一条厂商协议（如 `deepseek`、`opencode-go` 或未来的任何厂商）只能通过 `dialect`
 * 复用既有方言，新增翻译代码恒为 0，不存在「每加一个上游就要加 4 种翻译」的矩阵膨胀。
 */
import {
  DIALECTS,
  dialectCodecFor,
  isDialect,
  sanitizeGeminiSchema,
  toolArguments,
  type ChatBody,
  type ChatContentPart,
  type ChatImagePart,
  type ChatMessage,
  type ChatTool,
  type ChatToolCall,
  type ChatToolChoice,
  type Dialect,
  type DialectCodec,
  type Modalities,
  type ModelInfo,
  type StreamEvent,
} from './codecs';
import { audioCodecFor, type AudioDialect, type AudioKind } from './audio';
import type { SearchDialect } from './search';
import type { BalanceDialect } from './balance';
import type { ImageDialect } from './images';
import type { DecisionDialect } from './decisions';
import type { EmbeddingDialect } from './embeddings';
import type { VideoDialect } from './videos';
import { EDGE_TTS_BASE_URL, edgeHttpHeaders, edgeVoicesPath } from './edge-tts';
import { PIXVERSE_BALANCE_PATH, PIXVERSE_BASE_URL, pixverseHeaders } from './pixverse';
import { SAND_AI_BALANCE_PATH, SAND_AI_BASE_URL, SAND_AI_CN_BASE_URL } from './sand-ai';
import {
  DEROUTER_BASE_URL,
  DEROUTER_MODELS_PATH,
  derouterDialectFor,
  derouterHeaders,
  derouterPathFor,
} from './derouter';
import {
  AIHUBMIX_BASE_URL,
  AIHUBMIX_EMBEDDINGS_PATH,
  AIHUBMIX_MODELS_PATH,
  aihubmixDialectFor,
  aihubmixHeaders,
  aihubmixPathFor,
  aihubmixStreamPathFor,
} from './aihubmix';
import {
  ZEROUTER_BASE_URL,
  ZEROUTER_MODELS_PATH,
  zerouterDialectFor,
  zerouterHeaders,
  zerouterPathFor,
  zerouterStreamPathFor,
} from './zerouter';
import {
  SUB2API_EMBEDDINGS_PATH,
  SUB2API_MODELS_PATH,
  normalizeSub2ApiBaseUrl,
  sub2apiDialectFor,
  sub2apiHeaders,
  sub2apiPathFor,
  sub2apiStreamPathFor,
} from './sub2api';
import {
  NEW_API_EMBEDDINGS_PATH,
  NEW_API_MODELS_PATH,
  newApiDialectFor,
  newApiHeaders,
  newApiPathFor,
  newApiStreamPathFor,
  normalizeNewApiBaseUrl,
} from './new-api';
import { TYPESAFE_BASE_URL, TYPESAFE_DECISIONS_PATH, TYPESAFE_MODELS_PATH } from './typesafe';
import { DEEPSEEK_HOLIDAYS, DEEPSEEK_PEAK_WEEKDAYS, DEEPSEEK_PEAK_WINDOWS_UTC, DEEPSEEK_TARIFFS } from './deepseek';
import { OAUTH_CLIENT_VERSION, openaiHeaders } from './oauth';
import { XAI_OAUTH_BASE_URL, XAI_OAUTH_MODELS_PATH, xaiOAuthHeaders } from './xai-oauth';
import { copilotHeaders } from './copilot';
import { exactMatch, type PriceAnchor, type Tariff } from './pricing';
import { SESSION_HEADER, type SessionIdFormat } from './sessions';

export {
  DIALECTS,
  dialectCodecFor,
  isDialect,
  sanitizeGeminiSchema,
  toolArguments,
  type ChatBody,
  type ChatContentPart,
  type ChatImagePart,
  type ChatMessage,
  type ChatTool,
  type ChatToolCall,
  type ChatToolChoice,
  type Dialect,
  type DialectCodec,
  type Modalities,
  type ModelInfo,
  type StreamEvent,
};

export type Protocol =
  | Dialect
  | 'deepseek'
  | 'opencode-go'
  | 'openai-oauth'
  | 'openai-audio'
  | 'openai-search'
  | 'qwen'
  | 'naive'
  | 'elevenlabs'
  | 'edge-tts'
  | 'pixverse'
  | 'sand-ai'
  | 'sand-ai-cn'
  | 'github-copilot'
  | 'xai-oauth'
  | 'derouter'
  | 'zerouter'
  | 'aihubmix'
  | 'sub2api'
  | 'new-api'
  | 'typesafe'
  | 'minimax'
  | 'minimax-intl'
  | 'moonshot'
  | 'moonshot-intl'
  | 'zhipu'
  | 'z-ai'
  | 'volcengine'
  | 'qianfan'
  | 'hunyuan'
  | 'stepfun'
  | 'xiaomi-mimo'
  | 'longcat'
  | 'ant-ling';

export const PROTOCOLS: Protocol[] = [
  ...DIALECTS,
  'deepseek',
  'opencode-go',
  'openai-oauth',
  'openai-audio',
  'openai-search',
  'qwen',
  'naive',
  'elevenlabs',
  'edge-tts',
  'pixverse',
  'sand-ai',
  'sand-ai-cn',
  'github-copilot',
  'xai-oauth',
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
];

export function isProtocol(value: string): value is Protocol {
  return (PROTOCOLS as string[]).includes(value);
}

/**
 * 一条协议自带的定价模式。`GET /api/v1/pricing` 原样回出去，让人能核对
 * 「这个时刻为什么是这个价」。
 */
export type PricingMode = {
  /** `time-tiered`：同一批型号两档价，按请求时刻选档。 */
  kind: 'time-tiered';
  /** 高峰时段（UTC，半开区间）。 */
  peak_windows_utc: string[];
  /** 高峰只落在这些星期（ISO：1 = 周一 … 7 = 周日）。 */
  peak_weekdays: number[];
  /** 这些日期整天按低谷（法定节假日，UTC 日历日）。 */
  off_peak_days: string[];
};

/** 协议自带的价目与它的选档规则。 */
export type ProtocolPricing = {
  mode: PricingMode;
  /** 整张价目：精确模型名 → 两档价，匹配规则与通用表同一套。 */
  tariffs: Tariff[];
};

/**
 * 一条协议的上游契约（`GET /api/v1/protocols` 的一条）。
 *
 * 「Base URL + API key」不是两个可以自由组合的输入框，而是协议的一部分：厂商协议
 * （如 `deepseek`、`opencode-go`）的地址由协议给定，用户只需要给密钥；四条通用方言协议
 * 才由用户填自己的上游地址。前端「先选协议、再按协议渲染字段」读的就是这张表。
 */
export type ProtocolSchema = {
  protocol: Protocol;
  /** 线缆上的方言：`deepseek` 与 `opencode-go` 都是 `openai-responses`。 */
  dialect: Dialect;
  /** 这条协议钉死的上游基址；null = 由用户填。 */
  base_url: string | null;
  /** 配置一条这种上游要填的字段，按表单顺序；免密钥协议（如 `edge-tts`）不含 `provider_key`。 */
  fields: Array<'base_url' | 'provider_key'>;
  /** 凭据是一对 OAuth 令牌：前端要渲染「连接」这一步，而不是一个密钥输入框。 */
  oauth: boolean;
  /**
   * 凭据从哪一步来：`null` = 用户自己贴一把密钥（绝大多数协议）；`pkce` = 浏览器里走授权码
   * （ChatGPT 订阅，把回调那行贴回来）；`device` = 设备码（GitHub Copilot，把一串码敲进
   * github.com/login/device，页面自己轮询）。前端按它渲染「连接」那一步长什么样。
   */
  oauth_flow: 'pkce' | 'device' | null;
  /** 上游只接受流式请求：非流式调用会被转发层挡下并说清原因。 */
  stream_only: boolean;
  /** 订阅类上游强制绑定固定出口代理（禁止走 Worker 共享出口直连，防止风控掉号）。 */
  requires_proxy: boolean;
  /**
   * 这条协议能接的音频调用。空数组 = 这条上游没有音频能力，`/v1/audio/*` 不会选它。
   * 音频入口只有一种线缆（OpenAI 的 `/v1/audio/*`），所以这里只说「能不能」，不说「说哪种方言」。
   */
  audio: AudioKind[];
  /**
   * 这条协议能不能接图像生成（`/v1/images/generations`）。与 `audio` 同一个口径：
   * 入口只有一种线缆（OpenAI 的 Images），这里只说「能不能」，不说「说哪种方言」。
   */
  image: boolean;
  /**
   * 这条协议的上游自带搜索能力（`POST /v1/web-search` 会不会选它）。
   *
   * 与 `audio` / `image` 同一个口径：入口只有一种线缆，这里只说「能不能」，不说「说哪条
   * 方言」——方言是上游自己的事。
   */
  search: boolean;
  /**
   * 这条协议支不支持查询上游余额 / 额度（`GET /api/v1/providers/:id/balance`）。
   * 前端据此决定是否展示「余额 / 额度」入口，不在界面层写死协议名判断。
   */
  /** 这条协议支不支持决策模型转发（`POST /v1/decisions`）。 */
  decision: boolean;
  /** 这条协议支不支持向量嵌入（`POST /v1/embeddings`）。 */
  embedding: boolean;
  /** 这条协议支不支持异步视频生成（`POST /v1/videos`）。 */
  video: boolean;
  balance: boolean;
};

/**
 * 声明式的上游协议配置：只绑定一种 `dialect`，并按需覆写厂商特有的传输与计价契约。
 * 刻意不接受任何编解码回调——翻译逻辑只能活在 `src/codecs.ts` 与 `src/dialects.ts`。
 */
export type ProtocolProfile = {
  /** 这条上游的默认线缆方言。直通判定、编解码、用量嗅探默认按它分发。 */
  dialect: Dialect;
  /** 可选：按模型动态决定本次转发的线缆方言（如 `derouter` 在协议内按模型族路由方言）。 */
  dialectFor?: (model: string) => Dialect;
  /** 协议钉死的上游基址；不写 = 由用户填（四条通用方言及通用开源自建中转协议）。 */
  base_url?: string;
  /** 可选：归一化用户填写的基址（如自建多协议中转自动剥离末尾 /v1 或 /v1beta，保留部署子路径）。 */
  normalizeBaseUrl?: (baseUrl: string) => string;
  /** 覆写推理路径（缺省沿用方言默认路径）。 */
  path?: (model: string) => string;
  /** 覆写流式推理路径（缺省优先沿用 `path`，否则沿用方言默认流式路径）。 */
  streamPath?: (model: string) => string;
  /** 覆写鉴权头（缺省沿用方言默认鉴权头；按模型路由方言时接收 model 以匹配目标端点）。 */
  headers?: (apiKey: string, model?: string) => Record<string, string>;
  /** 覆写模型清单路径（缺省沿用方言默认清单路径）。 */
  modelsPath?: () => string;
  /** 覆写向量嵌入路径（缺省 `/embeddings`）。 */
  embeddingsPath?: () => string;
  /** 覆写决策模型路径（缺省 `/decisions`）。 */
  decisionsPath?: () => string;
  /**
   * 这条协议要求上游「本次会话」的头名（如 OpenCode Go 的 `x-opencode-session`）。
   * 只声明要哪个头，值由 `sessions.ts` 从请求派生——协议不碰派生规则。
   */
  session_header?: string;
  /**
   * 这条协议自带的定价（整张表）。不写 = 没有自定义定价，账本用 `pricing.ts` 的通用表。
   * 只有按时刻变价的厂商才需要它。
   */
  pricing?: ProtocolPricing;
  /**
   * 凭据是一对会过期的 OAuth 令牌：用之前先拿 refresh_token 换新的，换完写回库
   * （见 `src/credentials.ts`）。这是**凭据契约**，不是编解码——翻译仍然只在 codecs.ts 里。
   */
  oauth?: true;
  /** 凭据怎么来：`pkce` = 授权码，`device` = 设备码。不写 = 用户自己贴密钥。 */
  oauth_flow?: 'pkce' | 'device';
  /** 上游公开免鉴权（如 Microsoft Edge TTS）：不需要填写 API Key，建商与转发均跳过密钥。 */
  keyless?: true;
  /**
   * 凭据是一枚长效令牌，转发前要拿它去换一枚短命令牌（GitHub Copilot：`gho_…` → `tid=…`）。
   * 与 `oauth` 同一层意思：这是**凭据契约**，不是编解码——换算在 `src/copilot.ts`，
   * 换完写回库在 `src/credentials.ts`。
   */
  copilot?: true;
  /**
   * 上游只接受流式请求（ChatGPT 的 responses 端点缺 `stream: true` 直接 400）。
   * 声明在这里，转发层就能把注定失败的请求挡在自己这一侧，并说清为什么。
   */
  stream_only?: true;
  /** 订阅类上游必须绑定固定出口代理，新建/编辑与删代理处强制拦截。 */
  requires_proxy?: true;
  /**
   * 这条协议的上游音频方言：`openai-audio` 原样转发、`qwen-native` 走 Qwen 原生接口。
   * 不写 = 这条上游没有音频能力。方言名而不是编解码函数，与 `dialect` 同一条纪律：
   * 编解码只能活在 `audio.ts` 里。
   */
  audio?: AudioDialect;
  /**
   * 这条协议的上游搜索方言（见 `src/search.ts`）：`/v1/web-search` 只在声明了它的上游里选址。
   *
   * 不写 = 这条上游搜不了。存的是**方言名**而不是一个布尔：搜索是对外一条线缆、对内可以
   * 有多种实现的事（今天是 DeepSeek 的 Search API，将来任何搜索引擎都能包成同一条方言），
   * 与 `audio` 存方言名同一个道理——编解码只能活在 `search.ts` 里。
   *
   * 它挂在协议上、不挂在模型上：搜索不跑模型，没有 token，也没有「这次用哪个型号」可问。
   */
  search?: SearchDialect;
  /**
   * 这条协议的上游图像方言（见 `src/images.ts`）。不写 = 这条上游没有图像能力，
   * `/v1/images/generations` 不会选它。与 `audio` 同一条纪律：方言名而不是编解码函数。
   */
  image?: ImageDialect;
  /** 这条协议的决策模型方言（见 `src/decisions.ts`）。不写 = 不支持 `/v1/decisions`。 */
  decision?: DecisionDialect;
  /** 这条协议的向量嵌入方言（见 `src/embeddings.ts`）。不写 = 不支持 `/v1/embeddings`。 */
  embedding?: EmbeddingDialect;
  /** 这条协议的异步视频方言（见 `src/videos.ts`）。不写 = 不支持 `/v1/videos`。 */
  video?: VideoDialect;
  /**
   * 这条协议的上游余额 / 额度查询方言（见 `src/balance.ts`）。
   * 不写 = 这条上游没有凭据可查的余额或额度端点。
   */
  balance?: BalanceDialect;
  /**
   * 上游只认 `store: false`（同一个端点：带上 `store` 为真、或干脆没写，回
   * `400 Store must be set to false`）。声明在这里，转发层发出去之前补上这一个字段——
   * 它是这条上游的请求契约，不是方言翻译。
   */
  store_false?: true;
  /**
   * 池化上游的提示词缓存亲和键：请求体里带一个稳定的字符串（字段名与 OpenAI 一致，
   * `prompt_cache_key`），把同一段对话钉在同一台后端引擎上。不写 = 这条上游不需要它。
   *
   * 缺了它，同一个账户的相邻请求会在副本之间随机落点，每换一台就把整个前缀重算一遍；
   * 账本上的形状是命中量掉到只剩公共静态前缀（实测 15 万 token 的线程在 4% 与 99%
   * 之间跳，相差 30 秒）。值由 `sessions.ts` 派生，与会话头同源。
   */
  prompt_cache_key?: true;
  /**
   * 上游把亲和键读在**请求头**里时，写它的头名（GitHub Copilot 的 `X-Interaction-Id`）。
   * 值与会话头、`prompt_cache_key` 同源——都是 `sessions.ts` 派生的会话 id。
   *
   * 为什么单列一个字段：Copilot 的 CAPI 明确按 `X-Interaction-Id` 分缓存域（CAPI 的
   * 提示词缓存键），而它收下 `prompt_cache_key` 却不用。两者可以同时声明。
   */
  prompt_cache_header?: string;
  /**
   * 派生会话 / 缓存亲和键的线缆格式：省略默认 `ses_<64 hex>`（OpenCode Go / Copilot）；
   * 写 `'uuid'` 则输出 36 字符确定性 UUID v5（ChatGPT Codex 后端对 `session-id` 与 `prompt_cache_key` 认 UUID 形状且无下划线）。
   */
  session_id_format?: SessionIdFormat;
  /**
   * 这条上游吃 `service_tier` 却不回显档位（`naive` 的 `ultrafast` 贵 10 倍）：声明在这里，
   * 转发层发出去之前把那个字段删掉。收下它等于让调用方一句话就把这条上游的成本乘十，
   * 而账本还按标准价收——不认识的档位不该被当成默认档位发出去。
   */
  drop_service_tier?: true;
  /**
   * 上游要求请求体带非空终端用户安全标识（OpenCode Go 的部分上游模型如 `muse-ember-1.1-free`
   * 缺了它直接 400 `This request requires an end-user identifier`）。声明在这里，转发层在
   * 最后一份出站字节上自动补全由 `sessions.ts` 派生的 64 位匿名哈希，调用方无感。
   */
  safety_identifier?: true;
};

/** 补齐方言默认传输规则后的协议契约（仍不含任何翻译方法）。 */
export type ResolvedProtocol = {
  protocol: Protocol;
  dialect: Dialect;
  dialectFor: (model: string) => Dialect;
  base_url?: string;
  normalizeBaseUrl: (baseUrl: string) => string;
  path: (model: string) => string;
  streamPath: (model: string) => string;
  headers: (apiKey: string, model?: string) => Record<string, string>;
  modelsPath: () => string;
  embeddingsPath: () => string;
  decisionsPath: () => string;
  session_header?: string;
  pricing?: ProtocolPricing;
  oauth?: true;
  oauth_flow?: 'pkce' | 'device';
  keyless?: true;
  copilot?: true;
  stream_only?: true;
  requires_proxy?: true;
  store_false?: true;
  drop_service_tier?: true;
  prompt_cache_key?: true;
  prompt_cache_header?: string;
  session_id_format?: SessionIdFormat;
  safety_identifier?: true;
  audio?: AudioDialect;
  image?: ImageDialect;
  decision?: DecisionDialect;
  embedding?: EmbeddingDialect;
  video?: VideoDialect;
  search?: SearchDialect;
  balance?: BalanceDialect;
};

const PROTOCOL_PROFILES: Record<Protocol, ProtocolProfile> = {
  // 四条通用方言协议：全部传输规则沿用方言默认，基址由用户填写。
  'openai-chat': { dialect: 'openai-chat', decision: 'openai-decisions', embedding: 'openai-embeddings' },
  'openai-responses': { dialect: 'openai-responses', decision: 'openai-decisions', embedding: 'openai-embeddings' },
  'anthropic-messages': { dialect: 'anthropic-messages' },
  'google-gemini': { dialect: 'google-gemini', decision: 'google-gemini', decisionsPath: () => '/v1beta/decisions', embedding: 'google-gemini' },

  /**
   * deepseek：复用 `openai-responses` 方言，只叠加官方基址与分时两档价目。
   * 基址填 `https://api.deepseek.com`（与 DeepSeek LB 的 upstream_base 同一个）。
   */
  deepseek: {
    dialect: 'openai-responses',
    base_url: 'https://api.deepseek.com',
    // 同一条基址上还挂着 Search API（`/v1/tools/search`）与 TTS（`/v1/tools/tts`）：
    // 搜索不走模型，直连就是一次调用；语音合成走 `deepseek-native` 方言，模型名 `deepseek-tts`。
    search: 'deepseek-search',
    audio: 'deepseek-native',
    balance: 'deepseek',
    pricing: {
      mode: {
        kind: 'time-tiered',
        peak_windows_utc: DEEPSEEK_PEAK_WINDOWS_UTC,
        peak_weekdays: DEEPSEEK_PEAK_WEEKDAYS,
        off_peak_days: DEEPSEEK_HOLIDAYS,
      },
      tariffs: DEEPSEEK_TARIFFS,
    },
  },

  /**
   * opencode-go：复用 `openai-responses` 方言，叠加 OpenCode Go 推理面的四条契约：
   *   1. 基址钉死为官方推理面 `https://opencode.ai/inference/go`；
   *   2. 路径自带版本段 `/openai/v1/responses`（全量 Go 文本模型通用；清单同在 `/openai/v1/models`）；
   *   3. 每个请求必须带 `x-opencode-session: ses_<64 hex>`（缺了上游回 `400 MissingSessionID`）；
   *   4. 出站请求体自动补全 `safety_identifier`（64 位匿名哈希；部分上游模型如 `muse-ember-1.1-free`
   *      缺了它直接 400 `This request requires an end-user identifier`）。
   */
  'opencode-go': {
    dialect: 'openai-responses',
    base_url: 'https://opencode.ai/inference/go',
    path: () => '/openai/v1/responses',
    modelsPath: () => '/openai/v1/models',
    embeddingsPath: () => '/openai/v1/embeddings',
    decisionsPath: () => '/systemone/v1/systemone',
    decision: 'systemone',
    embedding: 'openai-embeddings',
    session_header: SESSION_HEADER,
    safety_identifier: true,
    balance: 'opencode-go',
  },

  /**
   * openai-oauth：复用 `openai-responses` 方言，把一份 ChatGPT 订阅接成一条上游
   * （Codex CLI 走的就是这条路）。叠加的只有凭据与传输契约：
   *   1. 请求头由 `oauth.ts` 给：Bearer + `chatgpt-account-id` + `originator: codex_cli_rs`；
   *   2. 凭据是一对 OAuth 令牌（`oauth: true`）：转发前先换新，换完写回库；
   *   3. 上游只认流式（`stream_only: true`）：非流式调用在 Norm 这一侧就被挡住。
   *
   * 它也是唯一一条能转写的订阅上游（`audio: 'chatgpt-desktop'`）：订阅额度里没有 OpenAI
   * 平台的 `/v1/audio/transcriptions`，只有桌面客户端的 `/backend-api/transcribe`——地址在
   * Codex 根旁边，身份也要换成桌面那一个（见 `audio.ts` 的 `chatgpt-desktop`）。只有转写。
   *
   * 基址钉死为官方那一个：没有第二个合法的 ChatGPT 订阅地址，让人填只是把「该不该有出口」
   * 这个决定混进地址里。出站问题由另一维解决——`proxy_url`（`src/tunnel.ts`）：Worker 的
   * `fetch` 会在出站请求上盖 `cf-worker` / `cf-connecting-ip`，chatgpt.com 见到直接回 403
   * 一页 HTML（实测：直连 200、从边缘出去 403、换成真实 IP 也一样），隧道里的字节由代理
   * 重新发出，这些头不存在。所以「打给谁」是协议的常量，「从哪儿出去」是这条上游的配置。
   *
   * 4. 它也是唯一一条能出图的订阅上游（`image: 'openai-image-tool'`）：ChatGPT 没有
   *    `/images/generations`，出图走 Responses 的 `image_generation` 工具——宿主模型与
   *    事件流的读法都在 `src/images.ts` 里。
   *
   * 5. 它同样能接 `openai-search`（`search: 'openai-search'`）：ChatGPT 也没有
   *    `/v1/web-search`，`web_search` 在 Responses 上是一个工具，于是由 Norm 自己把
   *    「宿主模型 + `web_search`」包成一次搜索（见 `src/search.ts` 的 `openai-oauth`
   *    那一条）。下游仍然只写 `source: "openai"`，换的是上游是谁。
   *
   * 清单是它自己的一种形状，不是任何一种方言的：`GET {base}/models?client_version=<v>`
   * 回 `{models:[{slug, …}]}`（解码见 `oauth.ts` 的 `decodeOauthModels`）。这一条必须问——
   * 问不到清单的上游在选址那里只是「清单未知」，新模型不会出现在任何一张表里。
   */
  'openai-oauth': {
    dialect: 'openai-responses',
    base_url: 'https://chatgpt.com/backend-api/codex',
    headers: openaiHeaders,
    modelsPath: () => `/models?client_version=${OAUTH_CLIENT_VERSION}`,
    oauth: true,
    oauth_flow: 'pkce',
    stream_only: true,
    requires_proxy: true,
    store_false: true,
    // ChatGPT Codex 后端靠 `session-id` 头与请求体 `prompt_cache_key` 做提示词缓存副本亲和；
    // 缺了它同一会话会被随机打散到不同副本，缓存命中率跌至 0%–10%（与 Copilot 同理）。
    prompt_cache_key: true,
    prompt_cache_header: 'session-id',
    session_id_format: 'uuid',
    image: 'openai-image-tool',
    // 同一条方言两种上游：`openai-search` 协议把信封做好卖给我们，这条自己包工具（见第 5 条）。
    search: 'openai-search',
    audio: 'chatgpt-desktop',
    balance: 'openai-oauth',
  },

  /**
   * openai-audio：把一条**已经说 OpenAI 音频**的上游接进来（Qwen LB、OpenAI、任何兼容实现）。
   * 零翻译复用 `openai-audio` 方言：`{base}/audio/transcriptions` 与 `{base}/audio/speech`
   * 两个端点原样转发，基址由用户填——这正是 Qwen LB 接进 NormAI 的那种接法，只是换了入口。
   * `dialect` 声明 `openai-chat`：同一个基址上的 `/chat/completions` 也归它（OpenAI 就是这样），
   * 只提供音频的上游（Qwen LB）在文本调用上会回它自己的 404，原话交回去。
   */
  'openai-audio': {
    dialect: 'openai-chat',
    audio: 'openai-audio',
  },

  /**
   * qwen：阿里云百炼。一条协议上挂着两处能力，各有各的路径：
   *   1. 文本与视觉走 OpenAI 兼容层（`/compatible-mode/v1`），零翻译复用 `openai-chat`
   *      方言——`image_url` / `video_url` 内容块按原始字节透传，多模态输入不需要 Norm 认识它；
   *   2. 转写与合成走原生接口（`audio: 'qwen-native'`），因为兼容层根本没有
   *      `/audio/transcriptions`：`qwen-audio-3.0-asr-flash` 只认原生多模态生成。
   *
   * 基址钉死为百炼的根，路径按能力分别给：兼容层带版本段，原生接口自带 `/api/v1`。
   * 音频型号与价目在 `qwen.ts` 与 `pricing.ts` 里，跟着代码进构建哈希。
   */
  /**
   * openai-search：一条把**宿主模型 + `web_search` 工具**包成搜索信封的上游（OpenAI LB 的
   * `/v1/web-search` 就是这条）。基址由用户填：它可以是任何说这套信封的搜索服务。
   *
   * 宿主模型是这条上游的部署设置，不是调用方的参数——所以协议上只声明「会说这条搜索方言」，
   * 一个字都不提型号。
   */
  'openai-search': {
    dialect: 'openai-chat',
    search: 'openai-search',
  },

  qwen: {
    dialect: 'openai-chat',
    base_url: 'https://dashscope.aliyuncs.com',
    path: () => '/compatible-mode/v1/chat/completions',
    modelsPath: () => '/compatible-mode/v1/models',
    embeddingsPath: () => '/compatible-mode/v1/embeddings',
    embedding: 'openai-embeddings',
    audio: 'qwen-native',
  },

  /**
   * naive：NaiveAI（`api.naive.ai`）。官方只给 OpenAI Chat Completions 与 Anthropic Messages，
   * 没有 Responses；所以这条协议复用 `openai-chat` 方言，钉死官方基址，只要一把密钥。
   *
   * 唯一的额外契约是 `drop_service_tier`：NaiveAI 的 `ultrafast` 贵 10 倍且不回显档位，
   * 收下就无法核对，调用方一句话就能把这条上游的成本乘十而账本仍按标准价收
   * （`naive-lb` 上做过同一个决定，理由在这里同样成立）。
   *
   * 别的都不必声明：`max_tokens` 只在调用方显式给了 `max_output_tokens` 时才发——`openai-chat`
   * 编解码本来就是「没给就不写字段」，而 NaiveAI 把它当作「思考 + 正文」的总预算，补一个默认值
   * 会把正文吃干净；内置工具（`image_generation` / `web_search` / `audio_transcription`）在
   * 桥接时只会剩下 `function` 工具，没有 Chat 对等物的条目本来就发不出去。型号清单就是标准的
   * `{base}/models`，没有隐藏型号要补。
   */
  naive: {
    dialect: 'openai-chat',
    base_url: 'https://api.naive.ai/v1',
    embedding: 'openai-embeddings',
    drop_service_tier: true,
  },

  /**
   * elevenlabs：ElevenLabs（`elevenlabs.io`）的语音上游。它**没有聊天端点**，只有音频：
   *   1. 合成走 `POST {base}/v1/text-to-speech/{voice_id}?output_format=…`，声音在路径里，
   *      请求体只有 `text` 与 `model_id`；
   *   2. 转写走 `POST {base}/v1/speech-to-text`，multipart 字段叫 `model_id` / `language_code`
   *      （不是 OpenAI 的 `model` / `language`），所以由方言重拼一份；
   *   3. 身份是 `xi-api-key` 头，不是 Bearer；
   *   4. 清单 `GET {base}/v1/models` 回的是一个**数组**（`model_id`），不是 `{data:[…]}`，
   *      读法在 `models.ts` 里按协议分派（`decodeElevenModels`）。
   *
   * `dialect` 仍声明 `openai-chat`（与 `openai-audio` 同一条纪律：协议类型必须有一个方言，
   * 而它连 `/chat/completions` 都没有——文本调用会得到 ElevenLabs 自己的 404，原话交回去）。
   * 型号表与端点在 `src/elevenlabs.ts`，价目在 `catalog/models.json`（官方指导价：合成按字符、
   * 转写按小时折成每秒）。
   */
  elevenlabs: {
    dialect: 'openai-chat',
    base_url: 'https://api.elevenlabs.io',
    headers: (apiKey) => ({ 'xi-api-key': apiKey }),
    modelsPath: () => '/v1/models',
    audio: 'elevenlabs-native',
  },

  /**
   * edge-tts：Microsoft Edge 在线神经语音（Read Aloud / Edge TTS）。免 API Key、固定基址为
   * `https://speech.platform.bing.com`，音色清单走 Bing voices/list（含 300+ 神经音色），
   * 合成走 WebSocket + Sec-MS-GEC v2 签名，模型单价 0 美元（仅收 Norm 正常 Gas）。
   */
  'edge-tts': {
    dialect: 'openai-chat',
    base_url: EDGE_TTS_BASE_URL,
    headers: () => edgeHttpHeaders(),
    modelsPath: () => edgeVoicesPath(),
    keyless: true,
    audio: 'edge-tts-native',
  },

  /**
   * pixverse：爱诗科技 PixVerse（app-api.pixverse.ai）的异步视频上游。它没有聊天与 /models
   * 端点，只有视频生成与只读余额查询：
   *   1. 基址钉死为 https://app-api.pixverse.ai，鉴权头为 API-KEY + 每次请求唯一 UUID Ai-trace-id；
   *   2. 声明支持 pixverse-v7（3–60s、480p–2K、T2V / I2V / 多参考 Fusion）与 pixverse-v6（含首尾帧）；
   *   3. 探活与余额查询复用只读的 GET /openapi/v2/account/balance。
   */
  pixverse: {
    dialect: 'openai-chat',
    base_url: PIXVERSE_BASE_URL,
    headers: (apiKey) => pixverseHeaders(apiKey),
    modelsPath: () => PIXVERSE_BALANCE_PATH,
    video: 'pixverse-native',
    balance: 'pixverse',
  },

  /**
   * sand-ai：Sand.AI 国际站（`api.sand.ai`）官方异步视频上游（MAGI-2，USD 结算）。
   * 没有聊天与 `/models` 端点，只有视频生成与只读组织余额查询：
   *   1. 基址钉死为 `https://api.sand.ai`，鉴权复用标准 `Authorization: Bearer <API_KEY>`；
   *   2. 转发走方舟兼容接口 `/compatible/ark/api/v3/contents/generations/tasks`（覆盖 T2V / I2V / 首尾帧 / 多参考与 HTTPS 直链）；
   *   3. 探活与余额查询复用只读的 `GET /v1/balance`（返回 USD 组织可用余额）。
   */
  'sand-ai': {
    dialect: 'openai-chat',
    base_url: SAND_AI_BASE_URL,
    modelsPath: () => SAND_AI_BALANCE_PATH,
    video: 'sand-ai-ark',
    balance: 'sand-ai',
  },

  /**
   * sand-ai-cn：Sand.AI 中国站（`api.sandai.cn`）官方异步视频上游（MAGI-2 / MAGI-2.5，CNY 结算，与国际站密钥独立）。
   *   1. 基址钉死为 `https://api.sandai.cn`，鉴权复用标准 `Authorization: Bearer <API_KEY>`；
   *   2. 声明支持 `magi-2` 与 `magi-2-5`（4–30s，1080p，含原生同步音频与最多 70 个多模态参考）；
   *   3. 探活与余额查询复用只读的 `GET /v1/balance`（返回 CNY 组织可用余额）。
   */
  'sand-ai-cn': {
    dialect: 'openai-chat',
    base_url: SAND_AI_CN_BASE_URL,
    modelsPath: () => SAND_AI_BALANCE_PATH,
    video: 'sand-ai-cn-ark',
    balance: 'sand-ai-cn',
  },

  /**
   * github-copilot：把一份 GitHub Copilot 订阅接成一条上游。对外暴露 `openai-responses`
   * 方言，由协议内部的适配器（`src/copilot-responses.ts`）与 Copilot 的 `/chat/completions`
   * 方言（含 `reasoning_text` / `reasoning_opaque` 加密思考签名）等价互译，再交给统一转译层：
   *   1. 凭据是**两层**（`copilot: true`）：用户交长效 GitHub token，转发前换一枚约半小时
   *      有效的短命令牌当 Bearer，换完写回库（见 `src/copilot.ts` / `src/credentials.ts`）；
   *   2. 每个请求都要带客户端身份四件套（`Copilot-Integration-Id` / `Editor-Version` /
   *      `Editor-Plugin-Version` / `User-Agent`）与 CAPI 版本头——少一个，网关回一句
   *      `missing required Copilot-Integration-Id header`；
   *   3. 基址钉死为 `https://api.githubcopilot.com`，线缆端点仍走 `/chat/completions`，清单在 `/models`。
   *
   * 换令牌的应答里可能带 `endpoints.api`（部分账户是 `api.individual.githubcopilot.com`），
   * 那一个**不用**：只活在令牌里的主机名会绕开 base_url 的钉死与买家的信任主机白名单。
   * 与 ChatGPT 订阅（`openai-oauth`）一样，出口问题由 `proxy_url` 解决，不由地址解决。
   */
  'github-copilot': {
    dialect: 'openai-responses',
    base_url: 'https://api.githubcopilot.com',
    path: () => '/chat/completions',
    headers: copilotHeaders,
    copilot: true,
    requires_proxy: true,
    prompt_cache_key: true,
    prompt_cache_header: 'X-Interaction-Id',
    oauth_flow: 'device',
    decisionsPath: () => '/v1/decisions',
    decision: 'openai-decisions',
    balance: 'github-copilot',
  },

  /**
   * xai-oauth：复用 `openai-responses` 方言，把一份 SuperGrok / X Premium+ 订阅接成一条上游
   * （Grok Build CLI 走的就是这条路）。零新增翻译代码，叠加的只有凭据与传输契约：
   *   1. 基址钉死为第一方订阅代理 `https://cli-chat-proxy.grok.com/v1`（不打按量计费的 `api.x.ai`）；
   *   2. 请求头由 `xai-oauth.ts` 注入：Bearer + `X-XAI-Token-Auth: xai-grok-cli` +
   *      `x-authenticateresponse: authenticate-response` + `x-grok-client-version`（防 426）+
   *      `x-userid` 与 `x-grok-model-override`；
   *   3. 授权走 RFC 8628 设备码（`oauth_flow: 'device'`），凭据为 `{access_token, refresh_token}`
   *      并在临近过期时自动刷新写回库（`oauth: true`）；
   *   4. 账户动态模型清单走 `GET /v1/models-v2`，订阅额度走 `GET /v1/billing?format=credits`（`balance: 'xai-oauth'`）。
   */
  'xai-oauth': {
    dialect: 'openai-responses',
    base_url: XAI_OAUTH_BASE_URL,
    headers: xaiOAuthHeaders,
    modelsPath: () => XAI_OAUTH_MODELS_PATH,
    oauth: true,
    oauth_flow: 'device',
    requires_proxy: true,
    balance: 'xai-oauth',
  },

  /**
   * derouter：DeRouter.AI 专属协议。推理基址钉死为 `https://api-direct.derouter.ai`，协议内部按模型族
   * 自动路由线缆方言（零新增翻译代码）：
   *   1. Claude 模型族（`claude` / `claude-*`）走 `anthropic-messages` 方言、`POST /proxy/v1/messages` 与 `x-api-key`；
   *   2. 其余模型（GPT 等）走 `openai-responses` 方言、`POST /openai/v1/responses` 与 `Authorization: Bearer`；
   *   3. 余额查询走独立管理域名 `https://cf-api.derouter.ai`（自动兼容 Account Key 与 Client Key）。
   */
  derouter: {
    dialect: 'openai-responses',
    dialectFor: derouterDialectFor,
    base_url: DEROUTER_BASE_URL,
    path: derouterPathFor,
    headers: derouterHeaders,
    modelsPath: () => DEROUTER_MODELS_PATH,
    balance: 'derouter',
  },

  /**
   * zerouter：ZeRouter 统一聚合网关专属协议。基址钉死为 `https://api.zerouter.ai`，
   * 协议内部按模型族自动路由四种原生线缆方言（零新增翻译代码）：
   *   1. `third-party/*` 第三方托管渠道模型走 `openai-chat`（`POST /v1/chat/completions`，`Authorization: Bearer`）；
   *   2. Claude 与官方 Kimi 模型族走 `anthropic-messages`（`POST /v1/messages`，`x-api-key`）；
   *   3. Gemini / Gemma 模型族走 `google-gemini`（`POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent?alt=sse`，`x-goog-api-key`）；
   *   4. OpenAI 现代 GPT / o / Codex 与 xAI Grok 走 `openai-responses`（`POST /v1/responses`，`Authorization: Bearer`）；
   *   5. 其余兼容模型走 `openai-chat`（`POST /v1/chat/completions`，`Authorization: Bearer`），清单与验密走 `GET /v1/models`。
   */
  zerouter: {
    dialect: 'openai-chat',
    dialectFor: zerouterDialectFor,
    base_url: ZEROUTER_BASE_URL,
    path: zerouterPathFor,
    streamPath: zerouterStreamPathFor,
    headers: zerouterHeaders,
    modelsPath: () => ZEROUTER_MODELS_PATH,
  },

  /**
   * aihubmix：AIHubMix 统一聚合网关专属协议。基址钉死为 `https://aihubmix.com`，
   * 协议内部按模型族自动路由四种线缆方言（零新增翻译代码）：
   *   1. Claude 模型族走 `anthropic-messages`（`POST /v1/messages`，`x-api-key`）；
   *   2. Gemini / Gemma 模型族走 `google-gemini`（`POST /gemini/v1beta/models/{model}:generateContent` / `:streamGenerateContent?alt=sse`，`x-goog-api-key`）；
   *   3. 现代 OpenAI GPT / o / Codex 走 `openai-responses`（`POST /v1/responses`，`Authorization: Bearer`）；
   *   4. 其余全系模型走 `openai-chat`（`POST /v1/chat/completions`，`Authorization: Bearer`）；
   *   5. 向量嵌入走 `POST /v1/embeddings`，余额与验密走 `GET /dashboard/billing/remain`。
   */
  aihubmix: {
    dialect: 'openai-chat',
    dialectFor: aihubmixDialectFor,
    base_url: AIHUBMIX_BASE_URL,
    path: aihubmixPathFor,
    streamPath: aihubmixStreamPathFor,
    headers: aihubmixHeaders,
    modelsPath: () => AIHUBMIX_MODELS_PATH,
    embeddingsPath: () => AIHUBMIX_EMBEDDINGS_PATH,
    embedding: 'openai-embeddings',
    balance: 'aihubmix',
  },

  /**
   * sub2api：Sub2API（Wei-Shaw/sub2api）开源自建中转网关协议。基址由用户填写（自动剥离末尾
   * /v1 或 /v1beta 保留部署子路径），协议内部按模型族自动路由四种原生方言（零新增翻译代码）：
   *   1. Claude 模型族走 anthropic-messages（POST /v1/messages，x-api-key）；
   *   2. Gemini / Gemma 模型族走 google-gemini（POST /v1beta/models/{model}:generateContent / :streamGenerateContent?alt=sse，x-goog-api-key）；
   *   3. 现代 OpenAI GPT / o / Codex 走 openai-responses（POST /v1/responses，Authorization: Bearer）；
   *   4. 其余全系模型走 openai-chat（POST /v1/chat/completions，Authorization: Bearer）；
   *   5. 清单走 GET /v1/models、向量嵌入走 POST /v1/embeddings、余额与订阅窗口走 GET /v1/usage。
   */
  sub2api: {
    dialect: 'openai-chat',
    dialectFor: sub2apiDialectFor,
    normalizeBaseUrl: normalizeSub2ApiBaseUrl,
    path: sub2apiPathFor,
    streamPath: sub2apiStreamPathFor,
    headers: sub2apiHeaders,
    modelsPath: () => SUB2API_MODELS_PATH,
    embeddingsPath: () => SUB2API_EMBEDDINGS_PATH,
    embedding: 'openai-embeddings',
    balance: 'sub2api',
  },

  /**
   * new-api：New API（QuantumNous/new-api，兼容 One API）开源自建中转网关协议。基址由用户填写
   * （自动剥离末尾 /v1 或 /v1beta 保留部署子路径），协议内部按模型族自动路由四种原生方言：
   *   1. Claude 模型族走 anthropic-messages（POST /v1/messages，x-api-key）；
   *   2. Gemini / Gemma 模型族走 google-gemini（POST /v1beta/models/{model}:generateContent / :streamGenerateContent?alt=sse，x-goog-api-key）；
   *   3. 现代 OpenAI GPT / o / Codex 走 openai-responses（POST /v1/responses，Authorization: Bearer）；
   *   4. 其余全系模型走 openai-chat（POST /v1/chat/completions，Authorization: Bearer）；
   *   5. 清单走 GET /v1/models、向量嵌入走 POST /v1/embeddings、余额优先走 GET /api/usage/token/
   *      并按 /api/status 单位换算（旧站回退 /v1/dashboard/billing/subscription + usage）。
   */
  'new-api': {
    dialect: 'openai-chat',
    dialectFor: newApiDialectFor,
    normalizeBaseUrl: normalizeNewApiBaseUrl,
    path: newApiPathFor,
    streamPath: newApiStreamPathFor,
    headers: newApiHeaders,
    modelsPath: () => NEW_API_MODELS_PATH,
    embeddingsPath: () => NEW_API_EMBEDDINGS_PATH,
    embedding: 'openai-embeddings',
    balance: 'new-api',
  },

  /**
   * typesafe：TypeSafe AI（`api.typesafe.ai`）原生 System One 决策模型上游（Jev 系列）。
   * 它**没有聊天端点**，只有决策推理与模型清单：
   *   1. 基址钉死为 `https://api.typesafe.ai`，鉴权头复用标准 `Authorization: Bearer <API_KEY>`；
   *   2. 决策推理走 `POST /v1/systemone`（`decision: 'typesafe-native'`，剥离 `user` 等上游拒绝的字段）；
   *   3. 清单探活走 `GET /v1/models`（解码 `{ models: [{ name, release_date }] }` 并合并固定版本 `jev-1.16.0` / `jev-1.14.0` / `jev-1.13.0`）。
   */
  typesafe: {
    dialect: 'openai-chat',
    base_url: TYPESAFE_BASE_URL,
    modelsPath: () => TYPESAFE_MODELS_PATH,
    decisionsPath: () => TYPESAFE_DECISIONS_PATH,
    decision: 'typesafe-native',
  },

  /**
   * minimax：MiniMax（稀宇科技）官方国内站（`api.minimax.cn`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.minimax.cn/v1`，只需填国内站 API Key。
   */
  minimax: {
    dialect: 'openai-chat',
    base_url: 'https://api.minimax.cn/v1',
  },

  /**
   * minimax-intl：MiniMax（稀宇科技）官方国际站（`api.minimax.io`，与国内站密钥独立）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.minimax.io/v1`，只需填国际站 API Key。
   */
  'minimax-intl': {
    dialect: 'openai-chat',
    base_url: 'https://api.minimax.io/v1',
  },

  /**
   * moonshot：月之暗面 Kimi 官方国内站（`api.moonshot.cn`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.moonshot.cn/v1`，支持 `GET /v1/users/me/balance` 实时查询人民币余额。
   */
  moonshot: {
    dialect: 'openai-chat',
    base_url: 'https://api.moonshot.cn/v1',
    balance: 'moonshot-cn',
  },

  /**
   * moonshot-intl：月之暗面 Kimi 官方国际站（`api.moonshot.ai`，与国内站密钥独立）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.moonshot.ai/v1`，支持 `GET /v1/users/me/balance` 实时查询美元余额。
   */
  'moonshot-intl': {
    dialect: 'openai-chat',
    base_url: 'https://api.moonshot.ai/v1',
    balance: 'moonshot-intl',
  },

  /**
   * zhipu：智谱 AI（BigModel）官方国内开放平台（`open.bigmodel.cn`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://open.bigmodel.cn/api/paas/v4`，同时支持 OpenAI 兼容文本向量嵌入（`/embeddings`）。
   */
  zhipu: {
    dialect: 'openai-chat',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    embedding: 'openai-embeddings',
  },

  /**
   * z-ai：智谱 AI 官方国际站 Z.ai（`api.z.ai`，与国内站密钥独立）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.z.ai/api/paas/v4`，同时支持向量嵌入（`/embeddings`）。
   */
  'z-ai': {
    dialect: 'openai-chat',
    base_url: 'https://api.z.ai/api/paas/v4',
    embedding: 'openai-embeddings',
  },

  /**
   * volcengine：字节跳动 · 火山方舟（豆包 Doubao 官方推理平台，`ark.cn-beijing.volces.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://ark.cn-beijing.volces.com/api/v3`，同时支持向量嵌入（`/embeddings`）。
   */
  volcengine: {
    dialect: 'openai-chat',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    embedding: 'openai-embeddings',
  },

  /**
   * qianfan：百度智能云 · 千帆大模型平台（文心 ERNIE 官方 V2 接口，`qianfan.baidubce.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://qianfan.baidubce.com/v2`，同时支持向量嵌入（`/embeddings`）。
   */
  qianfan: {
    dialect: 'openai-chat',
    base_url: 'https://qianfan.baidubce.com/v2',
    embedding: 'openai-embeddings',
  },

  /**
   * hunyuan：腾讯云 TokenHub（腾讯混元 Hy4 / Hy3 官方统一推理平台，`tokenhub.tencentmaas.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://tokenhub.tencentmaas.com/v1`，同时支持向量嵌入（`/embeddings`）。
   */
  hunyuan: {
    dialect: 'openai-chat',
    base_url: 'https://tokenhub.tencentmaas.com/v1',
    embedding: 'openai-embeddings',
  },

  /**
   * stepfun：阶跃星辰 StepFun 官方开放平台（`api.stepfun.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.stepfun.com/v1`。
   */
  stepfun: {
    dialect: 'openai-chat',
    base_url: 'https://api.stepfun.com/v1',
  },

  /**
   * xiaomi-mimo：小米 MiMo 大模型官方开放平台（`api.xiaomimimo.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.xiaomimimo.com/v1`，支持 `GET /v1/platform/balance` 实时查询账户余额。
   */
  'xiaomi-mimo': {
    dialect: 'openai-chat',
    base_url: 'https://api.xiaomimimo.com/v1',
    balance: 'xiaomi-mimo',
  },

  /**
   * longcat：美团 LongCat 官方开放平台（`api.longcat.chat`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.longcat.chat/openai/v1`。
   */
  longcat: {
    dialect: 'openai-chat',
    base_url: 'https://api.longcat.chat/openai/v1',
  },

  /**
   * ant-ling：蚂蚁百灵 Ant Ling 官方开放平台（`api.ant-ling.com`）。
   * 复用 `openai-chat` 方言，基址钉死为 `https://api.ant-ling.com/v1`。
   */
  'ant-ling': {
    dialect: 'openai-chat',
    base_url: 'https://api.ant-ling.com/v1',
  },
};

function resolveProtocol(protocol: Protocol): ResolvedProtocol {
  const profile = PROTOCOL_PROFILES[protocol];
  const codec = dialectCodecFor(profile.dialect);
  const dialectFor = profile.dialectFor ?? (() => profile.dialect);
  const defaultHeaders = (apiKey: string, model?: string): Record<string, string> =>
    model === undefined ? codec.defaultHeaders(apiKey) : dialectCodecFor(dialectFor(model)).defaultHeaders(apiKey);
  return {
    protocol,
    dialect: profile.dialect,
    dialectFor,
    ...(profile.base_url === undefined ? {} : { base_url: profile.base_url }),
    normalizeBaseUrl: profile.normalizeBaseUrl ?? ((url: string) => url.trim().replace(/\/+$/, '')),
    path: profile.path ?? codec.defaultPath,
    streamPath: profile.streamPath ?? profile.path ?? codec.streamPath,
    headers: profile.headers ?? defaultHeaders,
    modelsPath: profile.modelsPath ?? codec.defaultModelsPath,
    embeddingsPath: profile.embeddingsPath ?? (() => '/embeddings'),
    decisionsPath: profile.decisionsPath ?? (() => '/decisions'),
    ...(profile.session_header === undefined ? {} : { session_header: profile.session_header }),
    ...(profile.pricing === undefined ? {} : { pricing: profile.pricing }),
    ...(profile.oauth === undefined ? {} : { oauth: profile.oauth }),
    ...(profile.oauth_flow === undefined ? {} : { oauth_flow: profile.oauth_flow }),
    ...(profile.keyless === undefined ? {} : { keyless: profile.keyless }),
    ...(profile.copilot === undefined ? {} : { copilot: profile.copilot }),
    ...(profile.stream_only === undefined ? {} : { stream_only: profile.stream_only }),
    ...(profile.requires_proxy === undefined ? {} : { requires_proxy: profile.requires_proxy }),
    ...(profile.store_false === undefined ? {} : { store_false: profile.store_false }),
    ...(profile.prompt_cache_key === undefined ? {} : { prompt_cache_key: profile.prompt_cache_key }),
    ...(profile.prompt_cache_header === undefined ? {} : { prompt_cache_header: profile.prompt_cache_header }),
    ...(profile.session_id_format === undefined ? {} : { session_id_format: profile.session_id_format }),
    ...(profile.drop_service_tier === undefined ? {} : { drop_service_tier: profile.drop_service_tier }),
    ...(profile.safety_identifier === undefined ? {} : { safety_identifier: profile.safety_identifier }),
    ...(profile.audio === undefined ? {} : { audio: profile.audio }),
    ...(profile.image === undefined ? {} : { image: profile.image }),
    ...(profile.decision === undefined ? {} : { decision: profile.decision }),
    ...(profile.embedding === undefined ? {} : { embedding: profile.embedding }),
    ...(profile.video === undefined ? {} : { video: profile.video }),
    ...(profile.search === undefined ? {} : { search: profile.search }),
    ...(profile.balance === undefined ? {} : { balance: profile.balance }),
  };
}

const RESOLVED_PROTOCOLS: Record<Protocol, ResolvedProtocol> = {
  'openai-chat': resolveProtocol('openai-chat'),
  'openai-responses': resolveProtocol('openai-responses'),
  'anthropic-messages': resolveProtocol('anthropic-messages'),
  'google-gemini': resolveProtocol('google-gemini'),
  deepseek: resolveProtocol('deepseek'),
  'opencode-go': resolveProtocol('opencode-go'),
  'openai-oauth': resolveProtocol('openai-oauth'),
  'openai-audio': resolveProtocol('openai-audio'),
  'openai-search': resolveProtocol('openai-search'),
  qwen: resolveProtocol('qwen'),
  naive: resolveProtocol('naive'),
  elevenlabs: resolveProtocol('elevenlabs'),
  'edge-tts': resolveProtocol('edge-tts'),
  pixverse: resolveProtocol('pixverse'),
  'sand-ai': resolveProtocol('sand-ai'),
  'sand-ai-cn': resolveProtocol('sand-ai-cn'),
  'github-copilot': resolveProtocol('github-copilot'),
  'xai-oauth': resolveProtocol('xai-oauth'),
  derouter: resolveProtocol('derouter'),
  zerouter: resolveProtocol('zerouter'),
  aihubmix: resolveProtocol('aihubmix'),
  sub2api: resolveProtocol('sub2api'),
  'new-api': resolveProtocol('new-api'),
  typesafe: resolveProtocol('typesafe'),
  minimax: resolveProtocol('minimax'),
  'minimax-intl': resolveProtocol('minimax-intl'),
  moonshot: resolveProtocol('moonshot'),
  'moonshot-intl': resolveProtocol('moonshot-intl'),
  zhipu: resolveProtocol('zhipu'),
  'z-ai': resolveProtocol('z-ai'),
  volcengine: resolveProtocol('volcengine'),
  qianfan: resolveProtocol('qianfan'),
  hunyuan: resolveProtocol('hunyuan'),
  stepfun: resolveProtocol('stepfun'),
  'xiaomi-mimo': resolveProtocol('xiaomi-mimo'),
  longcat: resolveProtocol('longcat'),
  'ant-ling': resolveProtocol('ant-ling'),
};

/** 取一条上游协议的传输与计价契约（编解码请按 `.dialect` 调 `dialectCodecFor`）。 */
export function protocolFor(protocol: Protocol): ResolvedProtocol {
  return RESOLVED_PROTOCOLS[protocol];
}

/** 一条协议的上游契约（`GET /api/v1/protocols` 的一条）。 */
export function schemaOf(protocol: Protocol): ProtocolSchema {
  const profile = protocolFor(protocol);
  const fixed = profile.base_url ?? null;
  const fields: Array<'base_url' | 'provider_key'> = [];
  if (fixed === null) fields.push('base_url');
  if (profile.keyless !== true) fields.push('provider_key');
  return {
    protocol,
    dialect: profile.dialect,
    base_url: fixed,
    fields,
    oauth: profile.oauth === true,
    oauth_flow: profile.oauth_flow ?? null,
    stream_only: profile.stream_only === true,
    requires_proxy: profile.requires_proxy === true,
    // 音频能力是方言的事实：`openai-oauth` 只接转写，这里不另写一份「哪条协议能合成」。
    audio: profile.audio === undefined ? [] : audioCodecFor(profile.audio).kinds,
    image: profile.image !== undefined,
    decision: profile.decision !== undefined,
    embedding: profile.embedding !== undefined,
    video: profile.video !== undefined,
    search: profile.search !== undefined,
    balance: profile.balance !== undefined,
  };
}

/** 全部协议的契约，一次算好：这是「先选协议、再渲染字段」的唯一一份数据。 */
export const PROTOCOL_SCHEMAS: ProtocolSchema[] = PROTOCOLS.map(schemaOf);

/** 这条协议对这个型号的官方价目；null = 这条协议没有自定义定价。 */
export function tariffFor(protocol: Protocol, model: string): Tariff | null {
  const tariffs = protocolFor(protocol).pricing?.tariffs;
  return tariffs ? exactMatch(tariffs, model) : null;
}

/**
 * 请求开始时该按哪一档计价；null = 这条协议不分时，账本用通用价目表。
 *
 * 档位按**请求开始的时刻**定一次（与 DeepSeek LB 同一口径）：一个请求跨过档位边界时
 * 按它的起点算，不按收尾算。调用方要把结果存下来、算账时复用，别在收尾时重算一遍。
 */
export function rateAt(protocol: Protocol, model: string, utcSeconds: number): PriceAnchor | null {
  const tariff = tariffFor(protocol, model);
  if (tariff === null) return null;
  const offPeak = tariff.tier?.(utcSeconds) === 'off_peak';
  return { match: tariff.match, rates: (offPeak ? tariff.off_peak : undefined) ?? tariff.peak };
}

/** 流式推理路径：由协议契约决定（默认继承其方言的流式路径，如 Gemini 的 `:streamGenerateContent?alt=sse`）。 */
export function streamPathFor(protocol: Protocol, model: string): string {
  return protocolFor(protocol).streamPath(model);
}

export function protocolUrlFor(protocol: Protocol, baseUrl: string, model: string, stream: boolean): string {
  const resolved = protocolFor(protocol);
  const base = resolved.normalizeBaseUrl(baseUrl);
  return `${base}${stream ? resolved.streamPath(model) : resolved.path(model)}`;
}
