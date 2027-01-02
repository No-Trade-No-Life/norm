/**
 * 上游余额 / 额度查询（按协议分派）：只问、不写库（除 OAuth 凭据自然保鲜外）。
 *
 * 与模型清单探针（`src/models.ts`）同一条纪律：
 *   - 只在用户显式查询 `GET /api/v1/providers/:id/balance` 时发一次上游请求，绝不在列表页
 *     静默扇出；
 *   - 协议支不支持查余额由 `src/protocols.ts` 的 `balance` 字段声明，前端与调用方读
 *     `GET /api/v1/protocols` 的 `balance: boolean`，不在外围写死协议名判断；
 *   - 金额余额（DeepSeek 现金/赠金、OpenAI 额外 credits）与订阅额度窗口（OpenCode Go、
 *     ChatGPT 订阅、GitHub Copilot）各自保留诚实字段，绝不把余额编造成百分比、也不把
 *     无限制桶画成 0% 或 100%。
 */
import { copilotCredentialOf, COPILOT_USER_URL, copilotUserHeaders } from './copilot';
import { providerCredential } from './credentials';
import type { Env } from './env';
import { nowSeconds } from './ids';
import { openaiHeaders } from './oauth';
import { XAI_OAUTH_BILLING_PATH, XAI_OAUTH_USER_PATH, parseXaiOAuthUserId, xaiOAuthHeaders } from './xai-oauth';
import { PIXVERSE_BALANCE_PATH, pixverseHeaders, unwrapPixVerseEnvelope } from './pixverse';
import { SAND_AI_BALANCE_PATH } from './sand-ai';
import {
  DEROUTER_ACCOUNT_BALANCE_PATH,
  DEROUTER_ADMIN_BASE_URL,
  DEROUTER_CLIENT_BALANCE_PATH,
  derouterBearerHeaders,
} from './derouter';
import {
  AIHUBMIX_BALANCE_PATH,
  AIHUBMIX_UNLIMITED_SENTINEL,
  aihubmixBearerHeaders,
} from './aihubmix';
import {
  SUB2API_USAGE_PATH,
  decodeSub2ApiBalance,
  normalizeSub2ApiBaseUrl,
  sub2apiBearerHeaders,
} from './sub2api';
import { probeNewApiBalance } from './new-api';
import { protocolFor, type Protocol } from './protocols';
import { unsealProviderKey } from './seal';
import {
  PROXY_DIAG_TIMEOUT_MS,
  isProxyTunnelError,
  probeProviderProxy,
  sendUpstream,
  type ProxyFailureStage,
} from './tunnel';

/** 支持查询上游余额 / 额度的协议方言。 */
export type BalanceDialect =
  | 'deepseek'
  | 'opencode-go'
  | 'openai-oauth'
  | 'github-copilot'
  | 'xai-oauth'
  | 'pixverse'
  | 'sand-ai'
  | 'sand-ai-cn'
  | 'derouter'
  | 'aihubmix'
  | 'sub2api'
  | 'new-api'
  | 'moonshot-cn'
  | 'moonshot-intl'
  | 'xiaomi-mimo';

/** 金额余额（保留字符串精度，避免浮点误差）。 */
export type BalanceAmount = {
  currency: string;
  total: string;
  granted?: string;
  topped_up?: string;
};

/** 单个额度 / 限流窗口（已用百分比、剩余百分比、配额计数与重置时刻）。 */
export type QuotaWindow = {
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

/** 一次成功的上游余额 / 额度快照。 */
export type BalanceSnapshot = {
  available: boolean | null;
  plan: string | null;
  unlimited: boolean;
  balances: BalanceAmount[];
  windows: QuotaWindow[];
  /** 上游原始 JSON 对象，供调用方按需读取协议扩展字段。 */
  raw: Record<string, unknown>;
};

export type BalanceProbe =
  | { ok: true; supported: true; snapshot: BalanceSnapshot; latency_ms: number }
  /** 该协议本身没有凭据可查的上游余额 / 额度接口。 */
  | { ok: false; supported: false; kind: 'unsupported'; message: string }
  /** 配置了代理且代理自身不通（连接失败、外层 TLS、认证失败、CONNECT 被拒或超时）。 */
  | { ok: false; supported: true; kind: 'proxy'; stage: ProxyFailureStage; status_code: number | null; message: string }
  /** 打不出去：DNS、超时、TLS。 */
  | { ok: false; supported: true; kind: 'unreachable'; message: string; proxy_ok?: boolean; proxy_latency_ms?: number }
  /** 密钥解不开或凭据格式损坏（本站或凭据配置问题）。 */
  | { ok: false; supported: true; kind: 'local'; message: string }
  /** 上游返回非 2xx：状态码与响应体原样带回。 */
  | { ok: false; supported: true; kind: 'upstream'; status: number; content_type: string; body: string }
  /** 上游返回 2xx，但响应体不是预期 JSON 形状。 */
  | { ok: false; supported: true; kind: 'invalid'; message: string };

export type BalanceTarget = {
  id: string;
  base_url: string;
  protocol: Protocol;
  sealed_key: string;
  /** 链接到的上游代理节点 ID（可选，用于解封代理密文的 AAD）。 */
  proxy_id?: string | null;
  /** 代理密文：查余额和转发必须走同一条出口，否则配了代理的上游会被 CF 边缘 403 挡住。 */
  sealed_proxy: string;
};

type DecodeResult = { ok: true; snapshot: BalanceSnapshot } | { ok: false; message: string };

type BalanceRequestSpec = {
  url: string;
  headers: Record<string, string>;
};

type BalanceAdapter = {
  dialect: BalanceDialect;
  request: (ctx: {
    env: Env;
    address: string;
    provider: BalanceTarget;
  }) => Promise<BalanceRequestSpec>;
  decode: (json: unknown, nowSec: number) => DecodeResult;
  /** 明确回退端点：当主端点命中指定状态码时尝试第二端点（如 DeRouter Account Key → Client Key）。 */
  fallback?: {
    statuses: readonly number[];
    request: (ctx: {
      env: Env;
      address: string;
      provider: BalanceTarget;
    }) => Promise<BalanceRequestSpec>;
    decode: (json: unknown, nowSec: number) => DecodeResult;
  };
};

const deepseekAdapter: BalanceAdapter = {
  dialect: 'deepseek',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    return {
      url: `${baseUrl}/user/balance`,
      headers: { Accept: 'application/json', ...protocolFor('deepseek').headers(key) },
    };
  },
  decode: decodeDeepSeekBalance,
};

const opencodeGoAdapter: BalanceAdapter = {
  dialect: 'opencode-go',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    return {
      url: `${baseUrl}/v1/usage`,
      headers: { Accept: 'application/json', ...protocolFor('opencode-go').headers(key) },
    };
  },
  decode: decodeOpenCodeGoBalance,
};

const openaiOAuthAdapter: BalanceAdapter = {
  dialect: 'openai-oauth',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    // 与 audio.ts 的 `/backend-api/transcribe` 同理：基址去掉 `/codex` 得到 `/backend-api` 根。
    const root = provider.base_url.replace(/\/+$/, '').replace(/\/codex$/, '');
    return {
      url: `${root}/wham/usage`,
      headers: { Accept: 'application/json', ...openaiHeaders(key) },
    };
  },
  decode: decodeOpenAIOAuthBalance,
};

const xaiOAuthAdapter: BalanceAdapter = {
  dialect: 'xai-oauth',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    // 与 Grok Build CLI 一致：先问 `GET /v1/user` 取服务端真实 userId 填进 `x-userid`，
    // 再查 `/v1/billing?format=credits`（若 `/v1/user` 暂不可用则降级为不带 `x-userid` 继续查）。
    let userId: string | undefined;
    try {
      const identityRes = await sendUpstream({
        env,
        address,
        provider,
        url: `${baseUrl}${XAI_OAUTH_USER_PATH}`,
        init: { method: 'GET', headers: { Accept: 'application/json', ...xaiOAuthHeaders(key) } },
      });
      if (identityRes.ok) {
        const parsed = parseXaiOAuthUserId(await identityRes.json());
        if (parsed !== null) userId = parsed;
      }
    } catch {
      userId = undefined;
    }
    return {
      url: `${baseUrl}${XAI_OAUTH_BILLING_PATH}`,
      headers: { Accept: 'application/json', ...xaiOAuthHeaders(key, undefined, userId) },
    };
  },
  decode: decodeXaiOAuthBalance,
};

const githubCopilotAdapter: BalanceAdapter = {
  dialect: 'github-copilot',
  async request({ env, address, provider }) {
    // `/copilot_internal/user` 认的是长效 GitHub token（`Authorization: token ghu_…`），
    // 不需要也不应该先去换短命推理令牌。
    const sealed = await unsealProviderKey({ env, address, providerId: provider.id, sealed: provider.sealed_key });
    const parsed = copilotCredentialOf(sealed);
    if (!parsed.ok) throw new Error(`这条上游的 Copilot 凭据读不出来：${parsed.message}`);
    return {
      url: COPILOT_USER_URL,
      headers: copilotUserHeaders(parsed.credential.github_token),
    };
  },
  decode: decodeCopilotBalance,
};

const pixverseAdapter: BalanceAdapter = {
  dialect: 'pixverse',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    return {
      url: `${baseUrl}${PIXVERSE_BALANCE_PATH}`,
      headers: { Accept: 'application/json', ...pixverseHeaders(key) },
    };
  },
  decode: decodePixVerseBalance,
};

function sandAiAdapter(dialect: 'sand-ai' | 'sand-ai-cn', defaultCurrency: 'USD' | 'CNY'): BalanceAdapter {
  return {
    dialect,
    async request({ env, address, provider }) {
      const key = await providerCredential({ env, address, provider });
      const baseUrl = provider.base_url.replace(/\/+$/, '');
      return {
        url: `${baseUrl}${SAND_AI_BALANCE_PATH}`,
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      };
    },
    decode: (json) => decodeSandAiBalance(json, defaultCurrency),
  };
}

const sandAiIntlAdapter: BalanceAdapter = sandAiAdapter('sand-ai', 'USD');
const sandAiCnAdapter: BalanceAdapter = sandAiAdapter('sand-ai-cn', 'CNY');

const derouterAdapter: BalanceAdapter = {
  dialect: 'derouter',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    return {
      url: `${DEROUTER_ADMIN_BASE_URL}${DEROUTER_ACCOUNT_BALANCE_PATH}`,
      headers: { Accept: 'application/json', ...derouterBearerHeaders(key) },
    };
  },
  decode: decodeDeRouterAccountBalance,
  // RECOVERY: DeRouter 的 Account Key 与 Client Key 均以 Authorization: Bearer 鉴权但分属
  // /balance 与 /sub-key/balance 两个管理端点；/balance 返回 401/403 时回退一次 /sub-key/balance。
  fallback: {
    statuses: [401, 403],
    async request({ env, address, provider }) {
      const key = await providerCredential({ env, address, provider });
      return {
        url: `${DEROUTER_ADMIN_BASE_URL}${DEROUTER_CLIENT_BALANCE_PATH}`,
        headers: { Accept: 'application/json', ...derouterBearerHeaders(key) },
      };
    },
    decode: decodeDeRouterClientBalance,
  },
};

function moonshotAdapter(dialect: 'moonshot-cn' | 'moonshot-intl', currency: 'CNY' | 'USD'): BalanceAdapter {
  const protocol = dialect === 'moonshot-cn' ? 'moonshot' : 'moonshot-intl';
  return {
    dialect,
    async request({ env, address, provider }) {
      const key = await providerCredential({ env, address, provider });
      const baseUrl = provider.base_url.replace(/\/+$/, '');
      return {
        url: `${baseUrl}/users/me/balance`,
        headers: { Accept: 'application/json', ...protocolFor(protocol).headers(key) },
      };
    },
    decode: (json) => decodeMoonshotBalance(json, currency),
  };
}

const moonshotCnAdapter: BalanceAdapter = moonshotAdapter('moonshot-cn', 'CNY');
const moonshotIntlAdapter: BalanceAdapter = moonshotAdapter('moonshot-intl', 'USD');

const xiaomiMimoAdapter: BalanceAdapter = {
  dialect: 'xiaomi-mimo',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    return {
      url: `${baseUrl}/platform/balance`,
      headers: { Accept: 'application/json', ...protocolFor('xiaomi-mimo').headers(key) },
    };
  },
  decode: decodeXiaomiMimoBalance,
};

const aihubmixAdapter: BalanceAdapter = {
  dialect: 'aihubmix',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = provider.base_url.replace(/\/+$/, '');
    return {
      url: `${baseUrl}${AIHUBMIX_BALANCE_PATH}`,
      headers: { Accept: 'application/json', ...aihubmixBearerHeaders(key) },
    };
  },
  decode: decodeAiHubMixBalance,
};

const sub2apiAdapter: BalanceAdapter = {
  dialect: 'sub2api',
  async request({ env, address, provider }) {
    const key = await providerCredential({ env, address, provider });
    const baseUrl = normalizeSub2ApiBaseUrl(provider.base_url);
    return {
      url: `${baseUrl}${SUB2API_USAGE_PATH}`,
      headers: { Accept: 'application/json', ...sub2apiBearerHeaders(key) },
    };
  },
  decode: decodeSub2ApiBalance,
};

const BALANCE_ADAPTERS: Record<Exclude<BalanceDialect, 'new-api'>, BalanceAdapter> = {
  deepseek: deepseekAdapter,
  'opencode-go': opencodeGoAdapter,
  'openai-oauth': openaiOAuthAdapter,
  'github-copilot': githubCopilotAdapter,
  'xai-oauth': xaiOAuthAdapter,
  pixverse: pixverseAdapter,
  'sand-ai': sandAiIntlAdapter,
  'sand-ai-cn': sandAiCnAdapter,
  derouter: derouterAdapter,
  aihubmix: aihubmixAdapter,
  sub2api: sub2apiAdapter,
  'moonshot-cn': moonshotCnAdapter,
  'moonshot-intl': moonshotIntlAdapter,
  'xiaomi-mimo': xiaomiMimoAdapter,
};

export async function probeProviderBalance({
  env,
  address,
  provider,
  nowSec = nowSeconds(),
}: {
  env: Env;
  address: string;
  provider: BalanceTarget;
  nowSec?: number;
}): Promise<BalanceProbe> {
  const dialect = protocolFor(provider.protocol).balance;
  if (dialect === undefined) {
    return {
      ok: false,
      supported: false,
      kind: 'unsupported',
      message: `${provider.protocol} 协议不支持查询上游余额或额度`,
    };
  }

  if (dialect === 'new-api') {
    let key: string;
    try {
      key = await providerCredential({ env, address, provider });
    } catch (error) {
      return { ok: false, supported: true, kind: 'local', message: `上游凭据用不了：${(error as Error).message}` };
    }
    return probeNewApiBalance({
      baseUrl: provider.base_url,
      apiKey: key,
      nowSec,
      sendGet: (url, headers) => fetchBalanceResponse({ env, address, provider, req: { url, headers } }),
    });
  }

  const adapter = BALANCE_ADAPTERS[dialect];
  let req: { url: string; headers: Record<string, string> };
  try {
    req = await adapter.request({ env, address, provider });
  } catch (error) {
    return { ok: false, supported: true, kind: 'local', message: `上游凭据用不了：${(error as Error).message}` };
  }

  const startedAt = Date.now();
  const primary = await fetchBalanceResponse({ env, address, provider, req });
  if (!primary.ok) return primary.probe;

  let upstream = primary.response;
  let decoder = adapter.decode;

  if (!upstream.ok && adapter.fallback !== undefined && adapter.fallback.statuses.includes(upstream.status)) {
    let fallbackReq: BalanceRequestSpec;
    try {
      fallbackReq = await adapter.fallback.request({ env, address, provider });
    } catch (error) {
      return { ok: false, supported: true, kind: 'local', message: `上游凭据用不了：${(error as Error).message}` };
    }
    const secondary = await fetchBalanceResponse({ env, address, provider, req: fallbackReq });
    if (!secondary.ok) return secondary.probe;
    upstream = secondary.response;
    decoder = adapter.fallback.decode;
  }

  if (!upstream.ok) {
    return {
      ok: false,
      supported: true,
      kind: 'upstream',
      status: upstream.status,
      content_type: upstream.headers.get('Content-Type') ?? 'application/json',
      body: await upstream.text(),
    };
  }

  let parsed: unknown;
  try {
    parsed = await upstream.json();
  } catch {
    return { ok: false, supported: true, kind: 'invalid', message: '上游返回的不是合法 JSON' };
  }

  const decoded = decoder(parsed, nowSec);
  if (!decoded.ok) {
    return { ok: false, supported: true, kind: 'invalid', message: decoded.message };
  }
  return { ok: true, supported: true, snapshot: decoded.snapshot, latency_ms: Date.now() - startedAt };
}

async function fetchBalanceResponse({
  env,
  address,
  provider,
  req,
}: {
  env: Env;
  address: string;
  provider: BalanceTarget;
  req: BalanceRequestSpec;
}): Promise<{ ok: true; response: Response } | { ok: false; probe: BalanceProbe }> {
  try {
    const response = await sendUpstream({
      env,
      address,
      provider,
      url: req.url,
      init: { method: 'GET', headers: req.headers },
    });
    return { ok: true, response };
  } catch (error) {
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        probe: {
          ok: false,
          supported: true,
          kind: 'proxy',
          stage: error.stage,
          status_code: error.statusCode,
          message: error.message,
        },
      };
    }
    const baseMessage = `上游不可达：${(error as Error).message}`;
    if (provider.sealed_proxy !== '') {
      const check = await probeProviderProxy({ env, address, provider, timeoutMs: PROXY_DIAG_TIMEOUT_MS });
      if (!check.ok) {
        return {
          ok: false,
          probe: {
            ok: false,
            supported: true,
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
          supported: true,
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
        supported: true,
        kind: 'unreachable',
        message: baseMessage,
      },
    };
  }
}

/** 上游失败时压成一句话：与 `probeErrorText` 同口径。 */
export function balanceErrorText(probe: BalanceProbe): string | null {
  if (probe.ok) return null;
  if (probe.kind !== 'upstream') return probe.message;
  const snippet = probe.body.replace(/\s+/g, ' ').trim().slice(0, 160);
  return snippet ? `上游回 ${probe.status}：${snippet}` : `上游回 ${probe.status}`;
}

/**
 * DeepSeek：`GET https://api.deepseek.com/user/balance`
 * 形状：`{ is_available: boolean, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }`
 */
export function decodeDeepSeekBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'DeepSeek 余额响应不是 JSON 对象' };
  const available = typeof body.is_available === 'boolean' ? body.is_available : null;
  if (available === null && !Array.isArray(body.balance_infos)) {
    return { ok: false, message: 'DeepSeek 余额响应缺少 is_available 与 balance_infos' };
  }
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const balances: BalanceAmount[] = [];
  for (const entry of infos) {
    const row = asRecord(entry);
    if (row === null) continue;
    const currency = nonEmptyString(row.currency);
    const total = numericString(row.total_balance);
    if (currency === null || total === null) continue;
    const granted = numericString(row.granted_balance);
    const toppedUp = numericString(row.topped_up_balance);
    balances.push({
      currency,
      total,
      ...(granted === null ? {} : { granted }),
      ...(toppedUp === null ? {} : { topped_up: toppedUp }),
    });
  }
  return {
    ok: true,
    snapshot: { available, plan: null, unlimited: false, balances, windows: [], raw: body },
  };
}

/**
 * OpenCode Go：`GET https://opencode.ai/inference/go/v1/usage`
 * 形状：`{ usage: { rolling: { status, percent, resetsAt }, weekly: {...}, monthly: {...} } }`
 * 文档明确 `percent` 是 0..100 的已用百分比（`1` = 1%，`0.5` = 0.5%）。
 */
export function decodeOpenCodeGoBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'OpenCode Go 额度响应不是 JSON 对象' };
  const usage = asRecord(body.usage);
  if (usage === null) return { ok: false, message: 'OpenCode Go 额度响应缺少 usage 字段' };

  const slots: Array<{ key: 'rolling' | 'weekly' | 'monthly'; windowSeconds: number | null }> = [
    { key: 'rolling', windowSeconds: 5 * 3600 },
    { key: 'weekly', windowSeconds: 7 * 86400 },
    { key: 'monthly', windowSeconds: null },
  ];
  const windows: QuotaWindow[] = [];
  for (const slot of slots) {
    const entry = asRecord(usage[slot.key]);
    if (entry === null) continue;
    const usedRaw = finiteNumber(entry.percent);
    const used = usedRaw === null ? null : clampPercent(usedRaw);
    const remaining = used === null ? null : roundPercent(100 - used);
    const status = nonEmptyString(entry.status);
    const limited = status === 'rate-limited' || (used !== null && used >= 100);
    windows.push({
      id: slot.key,
      used_percent: used,
      remaining_percent: remaining,
      entitlement: null,
      remaining: null,
      reset_at: parseTimestamp(entry.resetsAt),
      window_seconds: slot.windowSeconds,
      unlimited: false,
      limited,
    });
  }
  const available = windows.length === 0 ? null : windows.every((w) => !w.limited);
  return {
    ok: true,
    snapshot: { available, plan: null, unlimited: false, balances: [], windows, raw: body },
  };
}

/**
 * OpenAI OAuth（ChatGPT 订阅）：`GET https://chatgpt.com/backend-api/wham/usage`
 * 形状：`{ plan_type, rate_limit: { allowed?, limit_reached?, primary_window?, secondary_window? }, credits?: { unlimited?, balance? } }`
 */
export function decodeOpenAIOAuthBalance(json: unknown, nowSec: number): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'ChatGPT 额度响应不是 JSON 对象' };
  const rateLimit = asRecord(body.rate_limit);
  const credits = asRecord(body.credits);
  const plan = nonEmptyString(body.plan_type);
  if (rateLimit === null && credits === null && plan === null) {
    return { ok: false, message: 'ChatGPT 额度响应缺少 plan_type / rate_limit / credits' };
  }

  const windows: QuotaWindow[] = [];
  if (rateLimit !== null) {
    const primary = decodeOpenAIWindow('primary', rateLimit.primary_window, nowSec);
    if (primary !== null) windows.push(primary);
    const secondary = decodeOpenAIWindow('secondary', rateLimit.secondary_window, nowSec);
    if (secondary !== null) windows.push(secondary);
  }

  const unlimited = credits?.unlimited === true;
  const balances: BalanceAmount[] = [];
  const creditBalance = credits === null ? null : numericString(credits.balance);
  if (creditBalance !== null) {
    balances.push({ currency: 'USD', total: creditBalance });
  }

  let available: boolean | null = null;
  if (rateLimit?.limit_reached === true || rateLimit?.allowed === false) {
    available = false;
  } else if (rateLimit?.allowed === true || unlimited) {
    available = true;
  } else if (windows.length > 0) {
    available = windows.every((w) => !w.limited);
  }

  return {
    ok: true,
    snapshot: { available, plan, unlimited, balances, windows, raw: body },
  };
}

function decodeOpenAIWindow(id: string, raw: unknown, nowSec: number): QuotaWindow | null {
  const entry = asRecord(raw);
  if (entry === null) return null;
  const usedRaw = finiteNumber(entry.used_percent);
  const used = usedRaw === null ? null : clampPercent(usedRaw);
  const remaining = used === null ? null : roundPercent(100 - used);
  const resetAfter = finiteNumber(entry.reset_after_seconds);
  const resetAt =
    parseTimestamp(entry.reset_at) ?? (resetAfter !== null && resetAfter >= 0 ? nowSec + Math.round(resetAfter) : null);
  const windowSeconds = finiteNumber(entry.limit_window_seconds);
  return {
    id,
    used_percent: used,
    remaining_percent: remaining,
    entitlement: null,
    remaining: null,
    reset_at: resetAt,
    window_seconds: windowSeconds !== null && windowSeconds > 0 ? Math.round(windowSeconds) : null,
    unlimited: false,
    limited: used !== null && used >= 100,
  };
}

/**
 * GitHub Copilot：`GET https://api.github.com/copilot_internal/user`
 * 形状：`{ copilot_plan, access_type_sku, quota_reset_date_utc?, quota_reset_date?, quota_snapshots?: { premium_interactions, chat, completions }, limited_user_quotas?, monthly_quotas? }`
 */
export function decodeCopilotBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'GitHub Copilot 额度响应不是 JSON 对象' };
  const snapshots = asRecord(body.quota_snapshots) ?? asRecord(body.quotaSnapshots);
  const limitedQuotas = asRecord(body.limited_user_quotas);
  const monthlyQuotas = asRecord(body.monthly_quotas);
  const plan = nonEmptyString(body.copilot_plan) ?? nonEmptyString(body.access_type_sku);
  if (snapshots === null && limitedQuotas === null && plan === null) {
    return { ok: false, message: 'GitHub Copilot 额度响应缺少 copilot_plan 与 quota_snapshots' };
  }

  const resetAt = parseDateOrTimestamp(body.quota_reset_date_utc) ?? parseDateOrTimestamp(body.quota_reset_date);
  const windows: QuotaWindow[] = [];

  if (snapshots !== null) {
    for (const id of ['premium_interactions', 'chat', 'completions'] as const) {
      const parsed = decodeCopilotSnapshot(id, snapshots[id], resetAt);
      if (parsed !== null) windows.push(parsed);
    }
  }

  // 老版免费档形态（无 quota_snapshots 时回退到 limited_user_quotas / monthly_quotas）。
  if (windows.length === 0 && limitedQuotas !== null) {
    for (const id of ['chat', 'completions'] as const) {
      const remaining = finiteNumber(limitedQuotas[id]);
      const entitlement = monthlyQuotas === null ? null : finiteNumber(monthlyQuotas[id]);
      if (remaining === null && entitlement === null) continue;
      const remainingPct =
        remaining !== null && entitlement !== null && entitlement > 0
          ? clampPercent((remaining / entitlement) * 100)
          : null;
      const usedPct = remainingPct === null ? null : roundPercent(100 - remainingPct);
      windows.push({
        id,
        used_percent: usedPct,
        remaining_percent: remainingPct,
        entitlement,
        remaining,
        reset_at: resetAt,
        window_seconds: null,
        unlimited: false,
        limited: remaining !== null && remaining <= 0,
      });
    }
  }

  const finiteWindows = windows.filter((w) => !w.unlimited);
  const unlimited = windows.length > 0 && finiteWindows.length === 0;
  const available =
    windows.length === 0 ? null : unlimited ? true : finiteWindows.some((w) => !w.limited);

  return {
    ok: true,
    snapshot: { available, plan, unlimited, balances: [], windows, raw: body },
  };
}

function decodeCopilotSnapshot(id: string, raw: unknown, resetAt: number | null): QuotaWindow | null {
  const entry = asRecord(raw);
  if (entry === null) return null;

  const entitlementRaw = finiteNumber(entry.entitlement);
  const remainingRaw = finiteNumber(entry.remaining) ?? finiteNumber(entry.quota_remaining);
  const isUnlimited = entry.unlimited === true || entitlementRaw === -1 || remainingRaw === -1;

  if (isUnlimited) {
    return {
      id,
      used_percent: null,
      remaining_percent: null,
      entitlement: null,
      remaining: null,
      reset_at: resetAt,
      window_seconds: null,
      unlimited: true,
      limited: false,
    };
  }

  // 该账号本身没有此类配额（占位桶）：跳过，不伪造 100% 已用。
  if (entry.has_quota === false && !entitlementRaw && !remainingRaw) return null;
  if (entitlementRaw === 0 && remainingRaw === 0) return null;

  let remainingPct = parseCopilotPercent(entry.percent_remaining);
  if (remainingPct === null && entitlementRaw !== null && entitlementRaw > 0 && remainingRaw !== null) {
    remainingPct = clampPercent((remainingRaw / entitlementRaw) * 100);
  }
  const usedPct = remainingPct === null ? null : roundPercent(100 - remainingPct);
  const overageCount = finiteNumber(entry.overage_count);
  const overagePermitted = typeof entry.overage_permitted === 'boolean' ? entry.overage_permitted : undefined;
  const limited =
    overagePermitted !== true &&
    ((remainingPct !== null && remainingPct <= 0) || (remainingRaw !== null && remainingRaw <= 0));

  return {
    id,
    used_percent: usedPct,
    remaining_percent: remainingPct,
    entitlement: entitlementRaw,
    remaining: remainingRaw,
    reset_at: resetAt,
    window_seconds: null,
    unlimited: false,
    limited,
    ...(overageCount === null ? {} : { overage_count: overageCount }),
    ...(overagePermitted === undefined ? {} : { overage_permitted: overagePermitted }),
  };
}

function parseCopilotPercent(value: unknown): number | null {
  const raw = finiteNumber(value);
  if (raw === null) return null;
  // GitHub 正常回 0..100，个别接口形态回 (0, 1) 小数：严格开区间按比例还原。
  return clampPercent(raw > 0 && raw < 1 ? raw * 100 : raw);
}

/**
 * PixVerse：`GET https://app-api.pixverse.ai/openapi/v2/account/balance`
 * 形状：`{ ErrCode: 0, Resp: { account_id, credit_monthly, credit_package } }`
 * 两类积分均以 Credits 计价（225 Credits = $1 USD）：`credit_monthly` 为月度周期额度，
 * `credit_package` 为充值包永久额度，合计为可用总 Credits。
 */
export function decodePixVerseBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'PixVerse 余额响应不是 JSON 对象' };
  const unwrapped = unwrapPixVerseEnvelope<Record<string, unknown>>(body);
  if (!unwrapped.ok) {
    return { ok: false, message: `PixVerse 余额接口报错：${unwrapped.message}` };
  }
  const resp = unwrapped.resp;
  const monthly = finiteNumber(resp.credit_monthly) ?? 0;
  const pkg = finiteNumber(resp.credit_package) ?? 0;
  const total = Math.max(0, monthly + pkg);
  const balances: BalanceAmount[] = [
    {
      currency: 'CREDITS',
      total: String(total),
      granted: String(Math.max(0, monthly)),
      topped_up: String(Math.max(0, pkg)),
    },
  ];
  return {
    ok: true,
    snapshot: {
      available: total > 0,
      plan: null,
      unlimited: false,
      balances,
      windows: [],
      raw: body,
    },
  };
}

/**
 * Sand.AI（国际站 `https://api.sand.ai/v1/balance` · 中国站 `https://api.sandai.cn/v1/balance`）
 * 形状：`{ availableBalance: "110.50", currency: "USD" | "CNY", asOf: "2027-01-02T12:00:00.000Z" }`
 * 保留原始十进制字符串精度避免浮点误差，`currency` 缺省按站点默认币种回退。
 */
export function decodeSandAiBalance(json: unknown, defaultCurrency: 'USD' | 'CNY' = 'USD'): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'Sand.AI 余额响应不是 JSON 对象' };
  const total = numericString(body.availableBalance);
  if (total === null) {
    return { ok: false, message: 'Sand.AI 余额响应缺少有效的 availableBalance' };
  }
  const currency =
    typeof body.currency === 'string' && body.currency.trim() !== '' ? body.currency.trim().toUpperCase() : defaultCurrency;
  return {
    ok: true,
    snapshot: {
      available: Number(total) > 0,
      plan: null,
      unlimited: false,
      balances: [{ currency, total }],
      windows: [],
      raw: body,
    },
  };
}

/**
 * DeRouter Account Key：`GET https://cf-api.derouter.ai/balance`
 * 形状：`{ balance: "100.0000", locked_balance: "20.0000", available: "80.0000" }`
 * 以 `available`（缺失时退回 `balance`）作为主展示可用美元余额，完整字段保留在 `raw`。
 */
export function decodeDeRouterAccountBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'DeRouter 账户余额响应不是 JSON 对象' };
  const availableText = numericString(body.available);
  const balanceText = numericString(body.balance);
  const total = availableText ?? balanceText;
  if (total === null) {
    return { ok: false, message: 'DeRouter 账户余额响应缺少 available 与 balance' };
  }
  return {
    ok: true,
    snapshot: {
      available: Number(total) > 0,
      plan: 'account',
      unlimited: false,
      balances: [{ currency: 'USD', total }],
      windows: [],
      raw: body,
    },
  };
}

/**
 * DeRouter Client Key（Sub-Key）：`GET https://cf-api.derouter.ai/sub-key/balance`
 * 形状：`{ budget: 200, spent: 50, remaining: 150, label?: "Client A", usage?: { today, week, month, total } }`
 */
export function decodeDeRouterClientBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'DeRouter 客户密钥余额响应不是 JSON 对象' };
  const remainingText = numericString(body.remaining);
  const budgetNum = finiteNumber(body.budget);
  const spentNum = finiteNumber(body.spent);
  const remainingNum = finiteNumber(body.remaining) ?? (remainingText === null ? null : Number(remainingText));
  if (remainingText === null && budgetNum === null) {
    return { ok: false, message: 'DeRouter 客户密钥余额响应缺少 remaining 与 budget' };
  }
  const total = remainingText ?? String(budgetNum);
  const label = nonEmptyString(body.label);
  const plan = label === null ? 'client' : `client · ${label}`;
  const windows: QuotaWindow[] = [];
  if (budgetNum !== null && budgetNum > 0) {
    const rem = remainingNum ?? (spentNum !== null ? Math.max(0, budgetNum - spentNum) : null);
    const usedVal = spentNum ?? (rem !== null ? Math.max(0, budgetNum - rem) : null);
    const usedPct = usedVal === null ? null : clampPercent((usedVal / budgetNum) * 100);
    const remainingPct = usedPct === null ? null : roundPercent(100 - usedPct);
    windows.push({
      id: 'budget',
      used_percent: usedPct,
      remaining_percent: remainingPct,
      entitlement: budgetNum,
      remaining: rem,
      reset_at: null,
      window_seconds: null,
      unlimited: false,
      limited: (rem !== null && rem <= 0) || (usedPct !== null && usedPct >= 100),
    });
  }
  return {
    ok: true,
    snapshot: {
      available: (remainingNum ?? Number(total)) > 0,
      plan,
      unlimited: false,
      balances: [{ currency: 'USD', total }],
      windows,
      raw: body,
    },
  };
}

/**
 * 月之暗面 Kimi：`GET https://api.moonshot.cn/v1/users/me/balance`（CNY）或
 * `GET https://api.moonshot.ai/v1/users/me/balance`（USD）。
 * 形状：`{ code: 0, status: true, scode: "0x0", data: { available_balance, voucher_balance, cash_balance } }`
 */
export function decodeMoonshotBalance(json: unknown, currency: 'CNY' | 'USD' = 'CNY'): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'Moonshot 余额响应不是 JSON 对象' };
  if (body.status === false || (typeof body.code === 'number' && body.code !== 0)) {
    const msg = nonEmptyString(body.message) ?? `code=${String(body.code ?? 'error')}`;
    return { ok: false, message: `Moonshot 余额接口报错：${msg}` };
  }
  const data = asRecord(body.data);
  if (data === null) return { ok: false, message: 'Moonshot 余额响应缺少 data 字段' };
  const total = numericString(data.available_balance);
  if (total === null) return { ok: false, message: 'Moonshot 余额响应缺少 available_balance' };
  const voucher = numericString(data.voucher_balance);
  const cash = numericString(data.cash_balance);
  return {
    ok: true,
    snapshot: {
      available: Number(total) > 0,
      plan: null,
      unlimited: false,
      balances: [
        {
          currency,
          total,
          ...(voucher === null ? {} : { granted: voucher }),
          ...(cash === null ? {} : { topped_up: cash }),
        },
      ],
      windows: [],
      raw: body,
    },
  };
}

/**
 * 小米 MiMo：`GET https://api.xiaomimimo.com/v1/platform/balance`
 * 形状：`{ object: "balance", is_available: boolean, balance_infos: [{ currency, cash_balance, gift_balance, frozen_balance, credit_limit, credit_available, total_available }] }`
 */
export function decodeXiaomiMimoBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'Xiaomi MiMo 余额响应不是 JSON 对象' };
  const available = typeof body.is_available === 'boolean' ? body.is_available : null;
  if (available === null && !Array.isArray(body.balance_infos)) {
    return { ok: false, message: 'Xiaomi MiMo 余额响应缺少 is_available 与 balance_infos' };
  }
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
  const balances: BalanceAmount[] = [];
  for (const entry of infos) {
    const row = asRecord(entry);
    if (row === null) continue;
    const currency = nonEmptyString(row.currency);
    const total = numericString(row.total_available);
    if (currency === null || total === null) continue;
    const granted = numericString(row.gift_balance);
    const toppedUp = numericString(row.cash_balance);
    balances.push({
      currency,
      total,
      ...(granted === null ? {} : { granted }),
      ...(toppedUp === null ? {} : { topped_up: toppedUp }),
    });
  }
  return {
    ok: true,
    snapshot: { available, plan: null, unlimited: false, balances, windows: [], raw: body },
  };
}

/**
 * AIHubMix：`GET https://aihubmix.com/dashboard/billing/remain`
 * 形状：`{ object: "list", total_usage: number }`（`total_usage` 实为该 Key 剩余可用 USD 额度）。
 * 无额度上限（unlimited_quota）的 API Key 会返回负值（如 `-0.000002`）或哨兵 `100000000`，
 * 需识别为 `unlimited: true`，避免误展示为 1 亿美元余额。
 */
export function decodeAiHubMixBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'AIHubMix 余额响应不是 JSON 对象' };
  const remainStr = numericString(body.total_usage);
  const remainNum = remainStr === null ? null : Number(remainStr);
  if (remainStr === null || remainNum === null || !Number.isFinite(remainNum)) {
    return { ok: false, message: 'AIHubMix 余额响应缺少 total_usage' };
  }
  if (remainNum < 0 || remainNum >= AIHUBMIX_UNLIMITED_SENTINEL) {
    return {
      ok: true,
      snapshot: {
        available: true,
        plan: 'unlimited',
        unlimited: true,
        balances: [],
        windows: [],
        raw: body,
      },
    };
  }
  return {
    ok: true,
    snapshot: {
      available: remainNum > 0,
      plan: null,
      unlimited: false,
      balances: [{ currency: 'USD', total: remainStr }],
      windows: [],
      raw: body,
    },
  };
}

/**
 * xAI Grok OAuth（SuperGrok / X Premium+）：`GET https://cli-chat-proxy.grok.com/v1/billing?format=credits`
 *
 * 真实响应采用 proto3 JSON 编码，外层通常包在 `{ config: { ... } }` 内（亦兼容平铺对象）：
 *   1. 金额字段为美分包装对象 `{ val: number | string }`（proto3 零值可能编码为 `{}` 或省略），
 *      如 `monthlyLimit`、`used`、`onDemandCap`、`onDemandUsed`、`prepaidBalance`（换算为美元）；
 *   2. 周期信息在 `currentPeriod: { type, start, end }` 或 `billingPeriodStart` / `billingPeriodEnd`；
 *   3. `creditUsagePercent` 为 0 时会被 proto3 省略：只要响应含 `currentPeriod` 或
 *      `isUnifiedBillingUser: true`，即按 0% 已用构造周期窗口，避免误报「缺少字段」。
 */
export function decodeXaiOAuthBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'xAI 额度响应不是 JSON 对象' };

  const config = asRecord(body.config) ?? asRecord(body.billingConfig) ?? asRecord(body.billing) ?? body;
  const hasConfigEnvelope = config !== body;
  const isUnifiedBilling =
    config.isUnifiedBillingUser === true ||
    config.is_unified_billing_user === true ||
    body.isUnifiedBillingUser === true;

  const plan =
    nonEmptyString(config.plan) ??
    nonEmptyString(config.planName) ??
    nonEmptyString(config.subscriptionTier) ??
    nonEmptyString(config.tier) ??
    nonEmptyString(body.plan) ??
    nonEmptyString(body.planName) ??
    nonEmptyString(body.subscriptionTier) ??
    nonEmptyString(body.tier) ??
    (isUnifiedBilling ? 'Unified Billing' : null);

  const currentPeriod = asRecord(config.currentPeriod) ?? asRecord(config.current_period);
  const periodTypeRaw =
    currentPeriod?.type ??
    currentPeriod?.periodType ??
    config.usagePeriodType ??
    config.periodType ??
    body.usagePeriodType ??
    body.periodType;
  const periodType = typeof periodTypeRaw === 'string' ? periodTypeRaw.trim() : '';
  const isWeekly = periodType.toUpperCase().includes('WEEK');
  const isMonthly = periodType.toUpperCase().includes('MONTH');

  const periodStart =
    parseXaiTimestamp(currentPeriod?.start) ??
    parseXaiTimestamp(currentPeriod?.startTime) ??
    parseXaiTimestamp(config.billingPeriodStart) ??
    parseXaiTimestamp(config.billing_period_start);
  const resetAt =
    parseXaiTimestamp(currentPeriod?.end) ??
    parseXaiTimestamp(currentPeriod?.endTime) ??
    parseXaiTimestamp(config.billingPeriodEnd) ??
    parseXaiTimestamp(config.billing_period_end) ??
    parseXaiTimestamp(config.resetsAt) ??
    parseXaiTimestamp(config.resetAt) ??
    parseXaiTimestamp(config.periodEnd) ??
    parseXaiTimestamp(config.periodEndTime) ??
    parseXaiTimestamp(body.resetsAt) ??
    parseXaiTimestamp(body.resetAt) ??
    parseXaiTimestamp(body.periodEnd) ??
    parseXaiTimestamp(body.periodEndTime);

  const derivedPeriodSeconds =
    periodStart !== null && resetAt !== null && resetAt > periodStart ? resetAt - periodStart : null;
  const periodWindowSeconds =
    derivedPeriodSeconds ?? (isWeekly ? 7 * 86400 : isMonthly ? 30 * 86400 : null);

  const balances: BalanceAmount[] = [];
  const prepaidRaw =
    config.prepaidBalance ?? config.prepaid_balance ?? body.prepaidBalance ?? body.prepaid_balance;
  const prepaidAmount = readXaiAmount(prepaidRaw);
  if (prepaidAmount !== null && prepaidAmount.amount > 0) {
    balances.push({ currency: 'USD', total: prepaidAmount.amount.toFixed(2) });
  }

  const windows: QuotaWindow[] = [];
  const explicitPercent =
    finiteNumberOrString(config.creditUsagePercent) ??
    finiteNumberOrString(config.credit_usage_percent) ??
    finiteNumberOrString(config.usagePercent) ??
    finiteNumberOrString(config.usedPercent) ??
    finiteNumberOrString(currentPeriod?.creditUsagePercent) ??
    finiteNumberOrString(currentPeriod?.usagePercent) ??
    finiteNumberOrString(body.creditUsagePercent) ??
    finiteNumberOrString(body.usagePercent) ??
    finiteNumberOrString(body.usedPercent);

  const monthlyLimit = readXaiAmount(
    config.monthlyLimit ?? config.monthly_limit ?? body.monthlyLimit ?? body.monthly_limit,
  );
  const monthlyUsed = readXaiAmount(
    config.used ??
      config.monthlyUsed ??
      config.monthly_used ??
      body.used ??
      body.monthlyUsed ??
      body.monthly_used,
  );

  // proto3 在 creditUsagePercent === 0 时会省略该字段：只要存在周期或统一计费标识，按 0% 补齐。
  const periodWindowId = isWeekly ? 'weekly' : isMonthly ? 'monthly' : 'credits';
  const hasPeriodSignal = currentPeriod !== null || isUnifiedBilling || resetAt !== null;
  const monthlyCoversSameWindow =
    monthlyLimit !== null && monthlyLimit.amount > 0 && periodWindowId === 'monthly';
  const effectivePercent =
    explicitPercent !== null
      ? explicitPercent
      : hasPeriodSignal && !monthlyCoversSameWindow
        ? 0
        : null;

  if (effectivePercent !== null) {
    const used = clampPercent(effectivePercent);
    windows.push({
      id: periodWindowId,
      used_percent: used,
      remaining_percent: roundPercent(100 - used),
      entitlement: null,
      remaining: null,
      reset_at: resetAt,
      window_seconds: periodWindowSeconds,
      unlimited: false,
      limited: used >= 100,
    });
  }

  if (monthlyLimit !== null && monthlyLimit.amount > 0) {
    const usedVal = monthlyUsed !== null && monthlyUsed.amount >= 0 ? monthlyUsed.amount : 0;
    const usedPercent = clampPercent((usedVal / monthlyLimit.amount) * 100);
    const remaining = Math.max(0, roundPercent(monthlyLimit.amount - usedVal));
    const monthlyId = windows.some((w) => w.id === 'monthly') ? 'monthly_limit' : 'monthly';
    windows.push({
      id: monthlyId,
      used_percent: usedPercent,
      remaining_percent: roundPercent(100 - usedPercent),
      entitlement: monthlyLimit.amount,
      remaining,
      reset_at: resetAt,
      window_seconds: 30 * 86400,
      unlimited: false,
      limited: usedVal >= monthlyLimit.amount,
    });
  }

  const onDemandCap = readXaiAmount(
    config.onDemandCap ?? config.on_demand_cap ?? body.onDemandCap ?? body.on_demand_cap,
  );
  const onDemandUsed = readXaiAmount(
    config.onDemandUsed ?? config.on_demand_used ?? body.onDemandUsed ?? body.on_demand_used,
  );
  if (onDemandCap !== null && onDemandCap.amount > 0) {
    const usedVal = onDemandUsed !== null && onDemandUsed.amount >= 0 ? onDemandUsed.amount : 0;
    const usedPercent = clampPercent((usedVal / onDemandCap.amount) * 100);
    const remaining = Math.max(0, roundPercent(onDemandCap.amount - usedVal));
    windows.push({
      id: 'on_demand',
      used_percent: usedPercent,
      remaining_percent: roundPercent(100 - usedPercent),
      entitlement: onDemandCap.amount,
      remaining,
      reset_at: resetAt,
      window_seconds: null,
      unlimited: false,
      limited: usedVal >= onDemandCap.amount,
    });
  }

  const productUsage = Array.isArray(config.productUsage)
    ? config.productUsage
    : Array.isArray(config.product_usage)
      ? config.product_usage
      : [];
  if (windows.length === 0 && productUsage.length > 0) {
    const seen = new Set<string>();
    for (const entry of productUsage) {
      const row = asRecord(entry);
      if (row === null) continue;
      const product = nonEmptyString(row.product) ?? nonEmptyString(row.name);
      if (product === null || seen.has(product)) continue;
      seen.add(product);
      const pct = finiteNumberOrString(row.usagePercent ?? row.usage_percent) ?? 0;
      const used = clampPercent(pct);
      windows.push({
        id: product,
        used_percent: used,
        remaining_percent: roundPercent(100 - used),
        entitlement: null,
        remaining: null,
        reset_at: resetAt,
        window_seconds: periodWindowSeconds,
        unlimited: false,
        limited: used >= 100,
      });
    }
  }

  if (
    windows.length === 0 &&
    balances.length === 0 &&
    plan === null &&
    prepaidAmount === null &&
    !hasConfigEnvelope
  ) {
    return { ok: false, message: 'xAI 额度响应缺少 config / creditUsagePercent / monthlyLimit / plan 字段' };
  }

  const available =
    windows.length > 0
      ? windows.some((w) => !w.limited)
      : balances.length > 0
        ? balances.some((b) => Number(b.total) > 0)
        : null;
  return {
    ok: true,
    snapshot: { available, plan, unlimited: false, balances, windows, raw: body },
  };
}

function readXaiAmount(value: unknown): { amount: number; isCentsWrapper: boolean } | null {
  const direct = finiteNumberOrString(value);
  if (direct !== null) return { amount: direct, isCentsWrapper: false };
  const record = asRecord(value);
  if (record === null) return null;
  const rawCents =
    finiteNumberOrString(record.val) ??
    finiteNumberOrString(record.cents) ??
    finiteNumberOrString(record.amount);
  if (rawCents !== null) {
    return { amount: roundPercent(rawCents / 100), isCentsWrapper: true };
  }
  // proto3 把 { val: 0 } 序列化为空对象 {}。
  if (Object.keys(record).length === 0) {
    return { amount: 0, isCentsWrapper: true };
  }
  return null;
}

function finiteNumberOrString(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseXaiTimestamp(value: unknown): number | null {
  const direct = parseDateOrTimestamp(value);
  if (direct !== null) return direct;
  const record = asRecord(value);
  if (record === null) return null;
  const seconds = finiteNumberOrString(record.seconds);
  return seconds !== null && seconds > 0 ? Math.floor(seconds) : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numericString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !Number.isFinite(Number(trimmed))) return null;
  return trimmed;
}

function clampPercent(value: number): number {
  return roundPercent(Math.min(100, Math.max(0, value)));
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // 毫秒级时间戳自动归一到秒。
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}

function parseDateOrTimestamp(value: unknown): number | null {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const ms = Date.parse(`${value.trim()}T00:00:00Z`);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  return parseTimestamp(value);
}
