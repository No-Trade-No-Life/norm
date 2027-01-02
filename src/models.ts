/**
 * 问一条上游提供商「你现在有哪些模型」。只问，不写库。
 *
 * 只有一个调用时机：人在上游页/模型页按下「拉取」。数据面 `GET /v1/models` 与管理面
 * `GET /api/v1/models` 都只读 `provider_models` 这张表，不在这里问——清单是被人维护的
 * 事实，不是每次读都去上游猜一遍。所以「解封密钥 → 打清单端点 → 归一成 ModelInfo」
 * 只写在这一个地方。
 *
 * 答案回到调用方手上，由人在弹窗里勾选；写库是另一件事（`applyProviderModels`）。
 * 它不扣费：列清单不是一次生成，没有 token，也没有人去改写它。
 */
import { audioCodecFor } from './audio';
import { decisionCodecFor } from './decisions';
import { imageCodecFor } from './images';
import { isPixVerseBalanceOk } from './pixverse';
import { isSandAiBalanceOk } from './sand-ai';
import {
  DEROUTER_MODELS_PATH,
  DEROUTER_OPENAI_MODELS_PATH,
  derouterAnthropicHeaders,
  derouterBearerHeaders,
} from './derouter';
import {
  AIHUBMIX_BALANCE_PATH,
  AIHUBMIX_MODELS_PATH,
  aihubmixBearerHeaders,
} from './aihubmix';
import { videoCodecFor } from './videos';
import { dialectCodecFor, type Modalities, type ModelInfo } from './codecs';
import type { Env } from './env';
import { decodeOauthModels } from './oauth';
import { decodeXaiOAuthModels } from './xai-oauth';
import { decodeElevenModels } from './elevenlabs';
import { decodeTypeSafeModels } from './typesafe';
import { catalogFor, type Billing, type CatalogEntry as FactEntry, type ModelKind } from './catalog';
import { isSearchModel } from './search';
import { ratesFor, type Rates } from './pricing';
import { protocolFor, tariffFor, type Protocol } from './protocols';
import { providerCredential } from './credentials';
import {
  PROXY_DIAG_TIMEOUT_MS,
  isProxyTunnelError,
  probeProviderProxy,
  sendUpstream,
  type ProxyFailureStage,
} from './tunnel';
import { vendorOf } from './vendors';

export type ModelProbe =
  | { ok: true; items: ModelInfo[]; latency_ms: number }
  /** 配置了代理且代理自身不通（连接失败、外层 TLS、认证失败、CONNECT 被拒或超时）。 */
  | { ok: false; kind: 'proxy'; stage: ProxyFailureStage; status_code: number | null; message: string }
  /**
   * 打不出去：DNS、超时、TLS。这里没有上游原话可以交回，只有我们自己的一句说明。
   * 超时单独成句——「6 秒没动静」与「域名解析不了」是两种完全不同的坏法。
   */
  | { ok: false; kind: 'unreachable'; message: string; proxy_ok?: boolean; proxy_latency_ms?: number }
  /** 密钥解不开（master key 轮换过、密文坏了）。这是本站的问题，不是上游的。 */
  | { ok: false; kind: 'local'; message: string }
  /** 上游自己拒了：状态码与响应体原样带回，怎么呈现由调用方决定。 */
  | { ok: false; kind: 'upstream'; status: number; content_type: string; body: string };

/** 清单端点是「顺手问一句」，不该拖住整页：6 秒没有结果就当这条这次没答。 */
export const MODEL_PROBE_TIMEOUT_MS = 6000;

/**
 * 打一次清单端点所需要的那几列。
 *
 * 收成结构类型而不是整行 `ProviderRow`：新建一条上游时行才刚写进去，手里只有这几列，
 * 重新查一遍库只为凑齐类型没有意义。
 */
export type ProbeTarget = {
  id: string;
  base_url: string;
  protocol: Protocol;
  sealed_key: string;
  /** 链接到的上游代理节点 ID（可选，用于解封代理密文的 AAD）。 */
  proxy_id?: string | null;
  /** 代理密文。清单请求和转发请求得走同一条路，否则配了代理的上游永远抓不到型号。 */
  sealed_proxy: string;
};

export async function probeProviderModels({
  env,
  address,
  provider,
  timeoutMs = MODEL_PROBE_TIMEOUT_MS,
}: {
  env: Env;
  address: string;
  provider: ProbeTarget;
  timeoutMs?: number;
}): Promise<ModelProbe> {
  let upstreamKey: string;
  try {
    // 解封 +（OAuth 协议的）换新都在这里：清单端点与转发面用的是同一把新鲜凭据。
    upstreamKey = await providerCredential({ env, address, provider });
  } catch (error) {
    return { ok: false, kind: 'local', message: `上游凭据用不了：${(error as Error).message}` };
  }

  if (provider.protocol === 'derouter') {
    return probeDeRouterModels({ env, address, provider, upstreamKey, timeoutMs });
  }
  if (provider.protocol === 'aihubmix') {
    return probeAiHubMixModels({ env, address, provider, upstreamKey, timeoutMs });
  }

  const profile = protocolFor(provider.protocol);
  const codec = dialectCodecFor(profile.dialect);
  const baseUrl = profile.normalizeBaseUrl(provider.base_url);
  const startedAt = Date.now();

  const fetched = await fetchModelsResponse({
    env,
    address,
    provider,
    url: `${baseUrl}${profile.modelsPath()}`,
    headers: { Accept: 'application/json', ...profile.headers(upstreamKey) },
    timeoutMs,
  });
  if (!fetched.ok) return fetched.probe;
  const upstream = fetched.response;

  if (!upstream.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: upstream.status,
      content_type: upstream.headers.get('Content-Type') ?? 'application/json',
      body: await upstream.text(),
    };
  }

  // 清单没人读、也没人改写：形状不认识就当空清单，不猜。
  let parsed: unknown;
  try {
    parsed = await upstream.json();
  } catch {
    parsed = {};
  }

  // 上游清单 + 协议替它补的型号：Qwen 的兼容层清单只列兼容层型号，转写与合成两条原生
  // 接口不在里面，而它们的型号表在代码里（`qwen.ts`）。不补这一步，音频调用会在选址时
  // 被「清单里没有它」划掉——那条规则本来是用来记住「上游自己承认跑不了」的。
  // 清单形状由协议决定：OAuth 那条回 `{models:[{slug}]}`，ElevenLabs 回一个裸数组
  // （`[{model_id,…}]`），别的方言一律走 codec。
  // PixVerse 没有 /models 清单端点，改用只读余额接口探活：HTTP 200 下也必须校验 ErrCode === 0。
  if (provider.protocol === 'pixverse') {
    if (!isPixVerseBalanceOk(parsed)) {
      return {
        ok: false,
        kind: 'upstream',
        status: 400,
        content_type: 'application/json',
        body: JSON.stringify(parsed),
      };
    }
    return { ok: true, items: declaredModelsFor('pixverse'), latency_ms: Date.now() - startedAt };
  }

  // Sand.AI（国际站 / 中国站）没有 /models 清单端点，改用只读 GET /v1/balance 探活并返回对应站点声明型号。
  if (provider.protocol === 'sand-ai' || provider.protocol === 'sand-ai-cn') {
    if (!isSandAiBalanceOk(parsed)) {
      return {
        ok: false,
        kind: 'upstream',
        status: 502,
        content_type: 'application/json',
        body: JSON.stringify(parsed),
      };
    }
    return { ok: true, items: declaredModelsFor(provider.protocol), latency_ms: Date.now() - startedAt };
  }

  // Edge TTS 没有 /models 端点：借 Bing voices/list 探活（返回非空神经音色数组）并返回声明的 edge-tts 模型。
  if (provider.protocol === 'edge-tts') {
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return {
        ok: false,
        kind: 'upstream',
        status: 502,
        content_type: 'application/json',
        body: JSON.stringify(parsed),
      };
    }
    return { ok: true, items: declaredModelsFor('edge-tts'), latency_ms: Date.now() - startedAt };
  }

  const read =
    provider.protocol === 'openai-oauth'
      ? decodeOauthModels
      : provider.protocol === 'xai-oauth'
        ? decodeXaiOAuthModels
        : provider.protocol === 'elevenlabs'
        ? decodeElevenModels
        : provider.protocol === 'typesafe'
          ? decodeTypeSafeModels
          : codec.decodeModels;
  return { ok: true, items: unionModels([...read(parsed), ...declaredModelsFor(provider.protocol)]), latency_ms: Date.now() - startedAt };
}

async function fetchModelsResponse({
  env,
  address,
  provider,
  url,
  headers,
  timeoutMs,
}: {
  env: Env;
  address: string;
  provider: ProbeTarget;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
}): Promise<{ ok: true; response: Response } | { ok: false; probe: ModelProbe }> {
  try {
    const response = await sendUpstream({
      env,
      address,
      provider,
      url,
      init: { method: 'GET', headers },
    });
    return { ok: true, response };
  } catch (error) {
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        probe: {
          ok: false,
          kind: 'proxy',
          stage: error.stage,
          status_code: error.statusCode,
          message: error.message,
        },
      };
    }
    const timedOut = (error as Error).name === 'TimeoutError';
    const baseMessage = timedOut
      ? `上游在那 ${Math.round(timeoutMs / 1000)} 秒里没有回清单`
      : `上游不可达：${(error as Error).message}`;
    // 配了代理却在内层遇到模糊网络错误时，额外复核一次代理连通性，避免把代理坏当成上游坏。
    if (provider.sealed_proxy !== '') {
      const check = await probeProviderProxy({ env, address, provider, timeoutMs: PROXY_DIAG_TIMEOUT_MS });
      if (!check.ok) {
        return {
          ok: false,
          probe: {
            ok: false,
            kind: 'proxy',
            stage: check.stage,
            status_code: check.status_code,
            message: check.error ?? '代理不可达',
          },
        };
      }
      return {
        ok: false,
        probe: {
          ok: false,
          kind: 'unreachable',
          proxy_ok: true,
          proxy_latency_ms: check.latency_ms,
          message: `代理连通正常（${check.latency_ms} ms），但${baseMessage}`,
        },
      };
    }
    return {
      ok: false,
      probe: {
        ok: false,
        kind: 'unreachable',
        message: baseMessage,
      },
    };
  }
}

/**
 * DeRouter 模型探针：先打 `GET /openai/v1/models` 真实校验密钥真伪（`/proxy/v1/models` 不验密），
 * 通过后再拉 `GET /proxy/v1/models` 获取全量 Claude + GPT 清单并与 OpenAI 侧合并去重。
 */
async function probeDeRouterModels({
  env,
  address,
  provider,
  upstreamKey,
  timeoutMs,
}: {
  env: Env;
  address: string;
  provider: ProbeTarget;
  upstreamKey: string;
  timeoutMs: number;
}): Promise<ModelProbe> {
  const baseUrl = provider.base_url.replace(/\/+$/, '');
  const startedAt = Date.now();

  const authFetch = await fetchModelsResponse({
    env,
    address,
    provider,
    url: `${baseUrl}${DEROUTER_OPENAI_MODELS_PATH}`,
    headers: { Accept: 'application/json', ...derouterBearerHeaders(upstreamKey) },
    timeoutMs,
  });
  if (!authFetch.ok) return authFetch.probe;
  if (!authFetch.response.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: authFetch.response.status,
      content_type: authFetch.response.headers.get('Content-Type') ?? 'application/json',
      body: await authFetch.response.text(),
    };
  }

  const catalogFetch = await fetchModelsResponse({
    env,
    address,
    provider,
    url: `${baseUrl}${DEROUTER_MODELS_PATH}`,
    headers: { Accept: 'application/json', ...derouterAnthropicHeaders(upstreamKey) },
    timeoutMs,
  });
  if (!catalogFetch.ok) return catalogFetch.probe;
  if (!catalogFetch.response.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: catalogFetch.response.status,
      content_type: catalogFetch.response.headers.get('Content-Type') ?? 'application/json',
      body: await catalogFetch.response.text(),
    };
  }

  let openaiJson: unknown;
  try {
    openaiJson = await authFetch.response.json();
  } catch {
    openaiJson = {};
  }
  let anthropicJson: unknown;
  try {
    anthropicJson = await catalogFetch.response.json();
  } catch {
    anthropicJson = {};
  }

  const anthropicItems = dialectCodecFor('anthropic-messages').decodeModels(anthropicJson);
  const openaiItems = dialectCodecFor('openai-responses').decodeModels(openaiJson);
  return {
    ok: true,
    items: unionModels([...anthropicItems, ...openaiItems, ...declaredModelsFor('derouter')]),
    latency_ms: Date.now() - startedAt,
  };
}

/**
 * AIHubMix 的 `GET /v1/models` 不校验密钥真伪（无效密钥也会返 200 公开目录）。
 * 探针先用 `GET /dashboard/billing/remain` 真实校验密钥，通过后再拉取 `/v1/models` 清单。
 */
async function probeAiHubMixModels({
  env,
  address,
  provider,
  upstreamKey,
  timeoutMs,
}: {
  env: Env;
  address: string;
  provider: ProbeTarget;
  upstreamKey: string;
  timeoutMs: number;
}): Promise<ModelProbe> {
  const baseUrl = provider.base_url.replace(/\/+$/, '');
  const startedAt = Date.now();
  const headers = { Accept: 'application/json', ...aihubmixBearerHeaders(upstreamKey) };

  const authFetch = await fetchModelsResponse({
    env,
    address,
    provider,
    url: `${baseUrl}${AIHUBMIX_BALANCE_PATH}`,
    headers,
    timeoutMs,
  });
  if (!authFetch.ok) return authFetch.probe;
  if (!authFetch.response.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: authFetch.response.status,
      content_type: authFetch.response.headers.get('Content-Type') ?? 'application/json',
      body: await authFetch.response.text(),
    };
  }

  const catalogFetch = await fetchModelsResponse({
    env,
    address,
    provider,
    url: `${baseUrl}${AIHUBMIX_MODELS_PATH}`,
    headers,
    timeoutMs,
  });
  if (!catalogFetch.ok) return catalogFetch.probe;
  if (!catalogFetch.response.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: catalogFetch.response.status,
      content_type: catalogFetch.response.headers.get('Content-Type') ?? 'application/json',
      body: await catalogFetch.response.text(),
    };
  }

  let modelsJson: unknown;
  try {
    modelsJson = await catalogFetch.response.json();
  } catch {
    modelsJson = {};
  }
  const items = dialectCodecFor('openai-chat').decodeModels(modelsJson);
  return {
    ok: true,
    items: unionModels([...items, ...declaredModelsFor('aihubmix')]),
    latency_ms: Date.now() - startedAt,
  };
}

/**
 * 这条协议替上游补进清单的型号。
 *
 * 两处能力会带自己的型号表：音频原生方言（Qwen，兼容层清单里没有那两条原生接口）与
 * 图像工具方言（ChatGPT 的清单端点答不上话，型号表只能写在代码里）。直通方言由上游
 * 自己列，这里不替它说。
 */
export function declaredModelsFor(protocol: Protocol): ModelInfo[] {
  const profile = protocolFor(protocol);
  const audio = profile.audio === undefined ? [] : audioCodecFor(profile.audio).catalog();
  const image = profile.image === undefined ? [] : imageCodecFor(profile.image).catalog();
  const video = profile.video === undefined ? [] : videoCodecFor(profile.video).catalog();
  const decision = profile.decision === undefined ? [] : (decisionCodecFor(profile.decision).catalog?.() ?? []);
  return [...audio, ...image, ...video, ...decision];
}

/**
 * 把「问不出来、只能由协议声明」的型号并进一份清单。
 *
 * 问的是同一条上游的清单端点，可它答不了全部：图像工具方言没有 `/images/generations`
 * 可列（型号表在 `OPENAI_IMAGE_MODELS` 里），音频原生方言的那两条原生接口也不在兼容层
 * 清单里。这些型号属于账户里**启用的那些协议**，而不属于这一次恰好被选中的那一条——
 * 图像入口自己按能力选址，所以清单里不报出来，下游网关就永远发现不了图片型号，只能靠
 * 人照着价目表一行行抄进来（并对不上上游真正支持的那几个）。
 *
 * 只并声明过的那部分：直通方言的型号是上游自己列的，替它编就是撒谎。
 */
export function mergeDeclaredModels(items: ModelInfo[], protocols: readonly Protocol[]): ModelInfo[] {
  const seen = new Set(items.map((item) => item.id));
  const merged = [...items];
  for (const protocol of protocols) {
    for (const declared of declaredModelsFor(protocol)) {
      if (seen.has(declared.id)) continue;
      seen.add(declared.id);
      merged.push(declared);
    }
  }
  return merged;
}

/**
 * 库里 `modalities` 那一列 → 模态。坏值 / NULL 都是「没说」：读不出来不该把整页打成
 * 500，也不该替上游编一个「只能文本」。空数组同样归成「没说」——那一列本来就不存空。
 */
export function parseModalitiesText(raw: string | null | undefined): Modalities | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const source = parsed as { input?: unknown; output?: unknown };
  const tokens = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((token): token is string => typeof token === 'string') : [];
  const input = tokens(source.input);
  const output = tokens(source.output);
  return input.length === 0 && output.length === 0 ? undefined : { input, output };
}

/**
 * 把几条上游的清单并成一条：同名只留一份，先给的不被覆盖，结果按名字排序。
 *
 * 数据面清单要回答的是「这个账户现在能调什么」，可每条上游只知道自己那一份。
 * 抽样回答就是抽样一份残缺的清单——同名上游轮流被选中，同一个账户连着问会拿到
 * 15 条、50 条、或者某条上游的 400。所以问到的每一条都要并进来：`created` /
 * `owned_by` 先给的不被覆盖，后来的能补空（与 `mergeCatalog` 同一条规矩，只是这里
 * 只留出口方言要的那几列）。
 */
export function unionModels(items: ModelInfo[]): ModelInfo[] {
  const byId = new Map<string, ModelInfo>();
  for (const item of items) {
    const existing = byId.get(item.id);
    if (existing === undefined) {
      byId.set(item.id, {
        ...item,
        ...(item.modalities === undefined
          ? {}
          : { modalities: { input: [...item.modalities.input], output: [...item.modalities.output] } }),
      });
      continue;
    }
    if (existing.created === undefined && item.created !== undefined) existing.created = item.created;
    if (existing.owned_by === undefined && item.owned_by !== undefined) existing.owned_by = item.owned_by;
    if (item.modalities !== undefined) {
      const input = new Set([...(existing.modalities?.input ?? []), ...item.modalities.input]);
      const output = new Set([...(existing.modalities?.output ?? []), ...item.modalities.output]);
      existing.modalities = { input: orderModalities(input), output: orderModalities(output) };
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** `GET /v1/models?kind=...` 支持的模型能力筛选维度。 */
export const MODEL_LIST_KINDS = [
  'chat',
  'decision',
  'embedding',
  'image',
  'audio',
  'video',
  'search',
  'tts',
  'sst',
  'stt',
] as const;
export type ModelListKind = (typeof MODEL_LIST_KINDS)[number];

export function parseModelListKind(raw: string): ModelListKind | null {
  const normalized = raw.trim().toLowerCase();
  return (MODEL_LIST_KINDS as readonly string[]).includes(normalized) ? (normalized as ModelListKind) : null;
}

/**
 * 按能力维度过滤转发面模型清单：综合上游/协议声明模态与受监督目录 `catalog/models.json`，
 * 绝不按模型名瞎猜，同时把带音频模态的多模态聊天/视频模型排除在专用 `tts`/`sst` 之外。
 */
export function matchesModelKind(item: ModelInfo, kind: ModelListKind): boolean {
  const entry = catalogFor(item.id);
  const resolvedKind = resolveModelKind(
    item.id,
    entry,
    item.modalities ? new Set(item.modalities.output) : undefined,
  );
  const input = item.modalities?.input ?? entry?.input ?? [];
  const output = item.modalities?.output ?? entry?.output ?? [];

  if (kind === 'tts') {
    return (
      (resolvedKind === 'audio' || resolvedKind === null) &&
      output.includes('audio') &&
      !output.includes('text') &&
      !output.includes('video')
    );
  }
  if (kind === 'sst' || kind === 'stt') {
    return (
      (resolvedKind === 'audio' || resolvedKind === null) &&
      input.includes('audio') &&
      output.includes('text') &&
      !input.includes('text')
    );
  }
  if (kind === 'image') {
    return resolvedKind === 'image' || output.includes('image');
  }
  if (kind === 'audio') {
    return resolvedKind === 'audio' || (resolvedKind === null && (input.includes('audio') || output.includes('audio')));
  }
  return resolvedKind === kind;
}

/** 上游失败时压成一句话：状态码 + 上游原话的前一小段（换行压平，宁短勿长）。 */
export function probeErrorText(probe: ModelProbe): string | null {
  if (probe.ok) return null;
  if (probe.kind !== 'upstream') return probe.message;
  const snippet = probe.body.replace(/\s+/g, ' ').trim().slice(0, 160);
  return snippet ? `上游回 ${probe.status}：${snippet}` : `上游回 ${probe.status}`;
}

/**
 * 一条上游这次回了什么（拿不到就空着，由调用方决定怎么记）。
 *
 * 带着 `protocol`：官方价锚点要按「提供它的这条协议」取——同一批型号挂在不同协议上，
 * 定价模式可能不一样（`deepseek` 分时，通用协议不分时）。
 */
/** 一条挂牌卖单：来自哪条上游、挂牌倍率（基点，10000 = 100% 官方价）与公开方式。 */
export type CatalogAsk = {
  provider_id: string;
  /** 卖方挂牌倍率（基点，100 bps = 1%，10000 = 100% 官方指导价）。 */
  price_rate_bps: number;
  /** listed = 逐型号公开挂牌；owned = 自己的私有上游。 */
  source: 'listed' | 'owned';
};

/** 合并目录时的单个型号项：在 ModelInfo 基础上可选携带这条上游的报价倍率与来源。 */
export type CatalogItem = ModelInfo & {
  price_rate_bps?: number;
  source?: 'listed' | 'owned';
};

export type CatalogEntry = { provider_id: string; protocol: Protocol; items: CatalogItem[] };

/**
 * 一条模型行：名字、谁有它、以及官方按量付费价这个锚点。
 *
 * `official` 来自与记账同源的那张价目表（纳美元 / 1M token）：协议自带定价模式时
 * （`deepseek` 的高峰 / 低谷）用它的**高峰价**当锚点、低谷价单列；没有就用通用表。
 * 以后做定价撮合，一个上游的报价就是「这张表的 x 倍」，不必再维护第二份价格。
 * 型号没被收录时它是 null —— 不猜。
 */
export type CatalogModelRow = Omit<ModelInfo, 'modalities'> & {
  /**
   * 厂商，从模型名的命名习惯读出来（见 `vendors.ts`）；读不出来就是 `unknown`。
   * 它是**一列用来分组的读法**，不是上游声明的事实——对方清单里根本没有这一项。
   */
  vendor: string;
  /** 一等模型类型（chat / decision / embedding / image / audio / video / search）；资料未收录且无明确信号时为 null。 */
  kind: ModelKind | null;
  providers: string[];
  /** 逐条上游的报价盘口，按 price_rate_bps 升序（最低卖价在前）。 */
  asks?: CatalogAsk[];
  /** 当前最低卖价倍率（基点）；无报价时为 null。 */
  best_ask_bps?: number | null;
  /** 近 30 天全站成交金额（纳美元，来自 Analytics Engine token_billed_nanos 聚合）；缺省或无成交时为 0。 */
  volume_nanos?: number;
  official: (Rates & { match: string; off_peak?: Rates }) | null;
  /**
   * 计费方式，以及它是按哪一条资料算的。
   *
   * 与 `official` 分开：`official` 只回答「每百万 token 多少钱」，而按时长 / 按张计费的
   * 型号根本没有这个数——它们需要的是「怎么算钱」。所以 `official` 为 null 时 `billing`
   * 仍可能是 `duration` / `other`：那是「不按 token 计价」，不是「没收录」。
   */
  billing: { kind: Billing; match: string } | null;
  /**
   * 命中的那条模型资料（模型名、来源、核对日期、备注）；null = 资料没收录这个模型名。
   *
   * `modalities` / `billing` 只带得回「是什么」，带不回「凭什么」——详情页要能点回来源，
   * 所以把出处一起回。上游自己声明了模态时它也照样在：那一行说的仍是「这份资料怎么描述
   * 这个型号」，只是模态没被采用。
   */
  facts: { match: string; source: string; checked_at: string; note?: string } | null;
  /**
   * 上游自述的输入 / 输出模态；**谁都没声明就是 null**，不是「只能文本」。
   *
   * `declared` 是这一行有几条上游真的说了，少于 `providers` 的条数时，`input` / `output`
   * 是几条上游的并集：有上游说能读图，不代表随便落到一条上都能读。这个数就是给读的人
   * 判断「全票还是一票」用的，所以它必须跟着数组一起走，不能只留并集。
   */
  modalities: CatalogModalities | null;
};

/** 一份合成的模态：并集 + 有几句上游说过。 */
export type CatalogModalities = {
  input: string[];
  output: string[];
  /** 有几条上游在清单里自己声明了模态；0 = 这一份是模型资料补的。 */
  declared: number;
  /** `upstream` = 这次上游答话里说的；`catalog` = Norm 模型资料里受监督的那条。 */
  source: 'upstream' | 'catalog';
  /** source = catalog 时命中的模型名，回答「凭什么是它」。 */
  match?: string;
};

/** 展示次序：常见的几种按固定顺序排，认不得的按字母跟在后面。 */
const MODALITY_ORDER = ['text', 'image', 'audio', 'video', 'file'];

/**
 * 一组模态排成稳定的次序。
 *
 * 不用「上游答话的先后」：同一个模型名下，谁先回清单会把 `图,文` 排成 `文,图`，
 * 而这两行说的是一模一样的事。次序要能被眼睛比出来，所以钉死在这里。
 */
function orderModalities(tokens: ReadonlySet<string>): string[] {
  const known = MODALITY_ORDER.filter((token) => tokens.has(token));
  const rest = [...tokens].filter((token) => !MODALITY_ORDER.includes(token)).sort();
  return [...known, ...rest];
}

/**
 * 一行模型的官方价锚点：先问这条协议有没有自己的定价模式，没有才回通用表。
 *
 * 高峰价当锚点、低谷价单列，是因为撮合要的是**一个确定的数**：拿低谷价去乘倍数会把
 * 折扣算两遍，而高峰价是上界，也是最容易被用户对着官网核出来的那个数。
 */
function anchorOf(protocol: Protocol, model: string): CatalogModelRow['official'] {
  // 搜索型号有自己独立的按次/宿主计价，不套用聊天模型的价目。
  if (isSearchModel(model)) return null;
  const tariff = tariffFor(protocol, model);
  if (tariff) {
    return { match: tariff.match, ...tariff.peak, ...(tariff.off_peak ? { off_peak: tariff.off_peak } : {}) };
  }
  const flat = ratesFor(model);
  return flat.match === null ? null : { match: flat.match, ...flat.rates };
}

/**
 * 把几条上游的清单并成一张表：一行一个模型名，顺序按名字。
 *
 * 合并规则只有三条：
 *   1. 同名就是同一条模型（Norm 转发时模型名原样透传，叫同一个名字就能打到同一处）；
 *   2. `created` / `owned_by` 先给的不被覆盖，后来的能补空；
 *   3. 模态取并集，并记下有几条上游真的说过——说过的不能被没说的拖回去，没说的也不能
 *      被说过的替它作答。
 *
 * 同一家把同一个模型列两遍（见过）不会让它在 `providers` 里出现两次。
 */
/**
 * 推导一条模型的一等类型：
 *   1. 搜索型号（`deepseek-search` / `openai-search`）恒为 `search`；
 *   2. 命中受监督模型资料（`catalog/models.json`）时取资料的 `kind`；
 *   3. 资料未收录但上游自述输出包含 `embedding` 时判为 `embedding`（兼容第三方兼容上游）；
 *   4. 否则返回 `null`——不按模型名瞎猜。
 */
export function resolveModelKind(
  model: string,
  entry: FactEntry | null,
  upstreamOutput?: ReadonlySet<string>,
): ModelKind | null {
  if (isSearchModel(model)) return 'search';
  if (entry !== null) return entry.kind;
  if (upstreamOutput?.has('embedding')) return 'embedding';
  if (upstreamOutput?.has('decision')) return 'decision';
  return null;
}

export function mergeCatalog(entries: CatalogEntry[]): CatalogModelRow[] {
  // kind / billing / facts 是整行合并完才说得出的（要用最终价目与资料），草稿阶段先不算。
  type Draft = Omit<CatalogModelRow, 'kind' | 'modalities' | 'billing' | 'facts' | 'asks' | 'best_ask_bps'> & {
    input: Set<string>;
    output: Set<string>;
    /** 真的声明了模态的那几条上游 id：同一个名字被几家提供时，只算「有人说过」。 */
    declaring: Set<string>;
    /** 按 provider_id 去重记录卖单报价（同上游重复列出只保留更低报价）。 */
    asksByProvider: Map<string, CatalogAsk>;
  };
  const byId = new Map<string, Draft>();

  for (const entry of entries) {
    for (const item of entry.items) {
      const existing = byId.get(item.id);
      const ask: CatalogAsk | null =
        item.price_rate_bps === undefined
          ? null
          : {
              provider_id: entry.provider_id,
              price_rate_bps: item.price_rate_bps,
              source: item.source ?? 'listed',
            };
      if (!existing) {
        const asksByProvider = new Map<string, CatalogAsk>();
        if (ask !== null) asksByProvider.set(entry.provider_id, ask);
        byId.set(item.id, {
          id: item.id,
          vendor: vendorOf(item.id),
          providers: [entry.provider_id],
          official: anchorOf(entry.protocol, item.id),
          input: new Set(item.modalities?.input ?? []),
          output: new Set(item.modalities?.output ?? []),
          declaring: new Set(item.modalities === undefined ? [] : [entry.provider_id]),
          asksByProvider,
          ...(item.created === undefined ? {} : { created: item.created }),
          ...(item.owned_by === undefined ? {} : { owned_by: item.owned_by }),
        });
        continue;
      }
      existing.providers.push(entry.provider_id);
      if (ask !== null) {
        const prev = existing.asksByProvider.get(entry.provider_id);
        if (prev === undefined || ask.price_rate_bps < prev.price_rate_bps || (ask.price_rate_bps === prev.price_rate_bps && ask.source === 'listed')) {
          existing.asksByProvider.set(entry.provider_id, ask);
        }
      }
      // 同一个型号被几家上游提供时，锚点以「带分时价的那一条」为准：官方价是型号的事实，
      // 不该因为先答话的那条上游恰好挂在通用协议上，就把低谷价藏起来。
      if (!existing.official?.off_peak) {
        const anchor = anchorOf(entry.protocol, item.id);
        if (anchor?.off_peak) existing.official = anchor;
      }
      if (item.modalities !== undefined) {
        for (const token of item.modalities.input) existing.input.add(token);
        for (const token of item.modalities.output) existing.output.add(token);
        existing.declaring.add(entry.provider_id);
      }
      if (existing.created === undefined && item.created !== undefined) existing.created = item.created;
      if (existing.owned_by === undefined && item.owned_by !== undefined) existing.owned_by = item.owned_by;
    }
  }

  return [...byId.values()]
    .map(({ input, output, declaring, asksByProvider, ...row }) => {
      const providers = [...new Set(row.providers)];
      const asks = [...asksByProvider.values()].sort(
        (a, b) => a.price_rate_bps - b.price_rate_bps || a.provider_id.localeCompare(b.provider_id),
      );
      const askFields =
        asks.length === 0 ? {} : { asks, best_ask_bps: asks[0].price_rate_bps };
      const entry = catalogFor(row.id);
      // 资料出处：即使模态用的是上游答话，这一行仍要说清 Norm 资料怎么描述这个型号
      // （计费方式、价格来源），所以不跟着模态的来源走。
      const facts =
        entry === null
          ? null
          : {
              match: entry.match,
              source: entry.source,
              checked_at: entry.checked_at,
              ...(entry.note === undefined ? {} : { note: entry.note }),
            };
      const kind = resolveModelKind(row.id, entry, output);
      // 有价目就是 token 计价（价目只挂在 token 条目上）；搜索型号走自身按次/宿主计价；
      // 没有价目时看资料怎么说，资料也没收录才是「不知道」。
      const billing =
        row.official !== null
          ? { kind: 'token' as const, match: row.official.match }
          : isSearchModel(row.id)
            ? { kind: 'other' as const, match: row.id }
            : entry === null
              ? null
              : { kind: entry.billing, match: entry.match };
      // 上游自己说过就以上游为准（它是这次的真实答话）；谁都没说时才由模型资料补，
      // 并标明来源与命中的模型名。资料也没收录就留 null，不按模型名猜。
      // 上游输出里的 `embedding` / `decision` 已独立成 `kind`，不再混在输出感官模态数组里。
      const cleanedOutput = new Set([...output].filter((token) => token !== 'embedding' && token !== 'decision'));
      if (declaring.size > 0) {
        return {
          ...row,
          kind,
          providers,
          ...askFields,
          billing,
          facts,
          modalities: {
            input: orderModalities(input),
            output: orderModalities(cleanedOutput),
            declared: declaring.size,
            source: 'upstream' as const,
          },
        };
      }
      return {
        ...row,
        kind,
        providers,
        ...askFields,
        billing,
        facts,
        modalities:
          entry === null
            ? null
            : {
                input: [...entry.input],
                output: [...entry.output],
                declared: 0,
                source: 'catalog' as const,
                match: entry.match,
              },
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 上游这句话是不是在说「我没有这个型号」。
 *
 * 只认 400 / 404，并且要求错误体里同时出现这次的模型名与 model 这个词：型号拼错的请求、
 * 密钥用光的请求、参数写错的请求同样会拿到 400，凭状态码就划掉清单里的一行，等于让
 * 一次坏请求把一条好上游从路由里删掉。上游原话里点了这次的模型，才算它自己承认跑不了。
 */
export function isModelNotServed(status: number, body: string, model: string): boolean {
  if (model.length === 0) return false;
  if (status !== 400 && status !== 404) return false;
  const text = body.toLowerCase();
  return text.includes(model.toLowerCase()) && text.includes('model');
}

/**
 * 请求体里的 `modalities` → 能落库的模态声明。
 *
 * 只收一层 `{input: [...], output: [...]}`，词元是小写字母开头、32 字节以内的标识符
 * （`text` / `image` / `audio` / `video` / `file`，以及上游以后可能加的新词）。不认识
 * 的词元照存不误：把它压成「不认识就丢」，等于让一次协议升级悄悄改掉上游的自述。
 *
 * 两边都是空数组与整个字段缺席是同一件事——「这条上游这次没说」——都落成 `undefined`，
 * 由 `provider_models.modalities` 的 NULL 表示。
 */
export function parseModalitiesInput(
  input: unknown,
): { ok: true; modalities?: Modalities } | { ok: false; message: string } {
  if (input === undefined || input === null) return { ok: true };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'modalities 必须是对象' };
  }
  const row = input as { input?: unknown; output?: unknown };
  const read = (value: unknown, field: 'input' | 'output'): string[] | string => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) return `modalities.${field} 必须是字符串数组`;
    const tokens: string[] = [];
    for (const token of value) {
      if (typeof token !== 'string') return `modalities.${field} 必须是字符串数组`;
      const text = token.trim().toLowerCase();
      if (!MODALITY_TOKEN.test(text)) return `modalities.${field} 里有不认识的词元：${JSON.stringify(token)}`;
      if (!tokens.includes(text)) tokens.push(text);
    }
    if (tokens.length > MAX_MODALITY_TOKENS) {
      return `modalities.${field} 最多 ${MAX_MODALITY_TOKENS} 个词元`;
    }
    return tokens;
  };
  const inputTokens = read(row.input, 'input');
  if (typeof inputTokens === 'string') return { ok: false, message: inputTokens };
  const outputTokens = read(row.output, 'output');
  if (typeof outputTokens === 'string') return { ok: false, message: outputTokens };
  if (inputTokens.length === 0 && outputTokens.length === 0) return { ok: true };
  return { ok: true, modalities: { input: inputTokens, output: outputTokens } };
}

/** 一个模态词元的形状：`text`、`image`、`audio`…都是这个形状，不限定词表。 */
const MODALITY_TOKEN = /^[a-z][a-z0-9_-]{0,31}$/;

/** 一侧最多记几个词元。四种模态 + 以后的补充，16 已经很宽。 */
const MAX_MODALITY_TOKENS = 16;
