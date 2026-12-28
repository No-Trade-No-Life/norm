/**
 * New API（QuantumNous/new-api，兼容 One API）开源自建中转网关协议常量、四方言路由与余额解码。
 *
 * New API 在同一部署地址下并存四套原生线缆入口（共享同一把平台签发的 `sk-` API Key）：
 *   1. Claude 模型族（`claude`、`claude-*`、`anthropic/claude*`）：
 *      走 `anthropic-messages` 方言、`POST {root}/v1/messages` 与 `x-api-key` + `anthropic-version`；
 *   2. Gemini / Gemma 模型族（`gemini`、`gemini-*`、`gemma`、`gemma-*`）：
 *      走 `google-gemini` 方言、`POST {root}/v1beta/models/{model}:generateContent`
 *      （流式 `:streamGenerateContent?alt=sse`）与 `x-goog-api-key`；
 *   3. OpenAI 现代 GPT / o / Codex 模型族（`gpt-6*`、`gpt-5*`、`gpt-4.1*`、`gpt-4o*`、
 *      `gpt-chat-latest`、`chatgpt-*`、`o1*`、`o3*`、`o4*`、`codex*`，排除 `gpt-oss-*` 与 `gpt-3.5*`）：
 *      走 `openai-responses` 方言、`POST {root}/v1/responses` 与 `Authorization: Bearer`；
 *   4. 其余模型（DeepSeek、Qwen、GLM、Kimi、Doubao、Llama、Mistral、GPT-OSS 等）：
 *      走 `openai-chat` 方言、`POST {root}/v1/chat/completions` 与 `Authorization: Bearer`。
 *
 * 余额与额度查询（只使用推理 `sk-` API Key，绝不索要控制台 PAT / 管理员凭据）：
 *   1. 优先查询原生只读接口 `GET {root}/api/usage/token/`（反代剥斜杠回 404/405 时自动尝试 `/api/usage/token`），
 *      并无鉴权拉取公开 `GET {root}/api/status` 读取站点真实 `quota_per_unit` 与货币展示类型；
 *   2. 旧版 New API / One API（无 `/api/usage/token` 路由，回 404/405）自动回退兼容账单接口
 *      `GET {root}/v1/dashboard/billing/subscription` + `GET {root}/v1/dashboard/billing/usage`，
 *      识别 `100000000` 无限额哨兵。
 */
import type { BalanceAmount, BalanceProbe, BalanceSnapshot, QuotaWindow } from './balance';
import type { Dialect } from './codecs';

export const NEW_API_ANTHROPIC_PATH = '/v1/messages';
export const NEW_API_OPENAI_RESPONSES_PATH = '/v1/responses';
export const NEW_API_OPENAI_CHAT_PATH = '/v1/chat/completions';
export const NEW_API_MODELS_PATH = '/v1/models';
export const NEW_API_EMBEDDINGS_PATH = '/v1/embeddings';

export const NEW_API_TOKEN_USAGE_PATH = '/api/usage/token/';
export const NEW_API_TOKEN_USAGE_ALT_PATH = '/api/usage/token';
export const NEW_API_STATUS_PATH = '/api/status';
export const NEW_API_BILLING_SUBSCRIPTION_PATH = '/v1/dashboard/billing/subscription';
export const NEW_API_BILLING_USAGE_PATH = '/v1/dashboard/billing/usage';

/** One API / New API 为不限额令牌（UnlimitedQuota）在兼容账单接口返回的哨兵值。 */
export const NEW_API_UNLIMITED_SENTINEL = 100_000_000;

/**
 * 归一化 New API 自建网关根基址：去除首尾空白与末尾斜杠，并剥离末段 `/v1` 或 `/v1beta`，
 * 保留部署子路径前缀（如 `https://host/newapi/v1` → `https://host/newapi`）。
 */
export function normalizeNewApiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const strippedPath = parsed.pathname.replace(/\/+$/, '').replace(/\/v1(?:beta)?$/i, '');
    return `${parsed.origin}${strippedPath}`;
  } catch {
    return trimmed.replace(/\/v1(?:beta)?$/i, '');
  }
}

function isClaudeModel(normalized: string): boolean {
  return (
    normalized === 'claude' ||
    normalized.startsWith('claude-') ||
    normalized.startsWith('anthropic/claude')
  );
}

function isGeminiModel(normalized: string): boolean {
  return (
    normalized === 'gemini' ||
    normalized.startsWith('gemini-') ||
    normalized === 'gemma' ||
    normalized.startsWith('gemma-')
  );
}

function isOpenAIResponsesModel(normalized: string): boolean {
  if (normalized.startsWith('gpt-oss-') || normalized.startsWith('gpt-3.5')) return false;
  return (
    normalized.startsWith('gpt-6') ||
    normalized.startsWith('gpt-5') ||
    normalized.startsWith('gpt-4.1') ||
    normalized.startsWith('gpt-4o') ||
    normalized === 'gpt-chat-latest' ||
    normalized.startsWith('chatgpt-') ||
    /^o[134](-|$)/.test(normalized) ||
    normalized === 'codex' ||
    normalized.startsWith('codex-')
  );
}

export function newApiDialectFor(model: string): Dialect {
  const normalized = model.trim().toLowerCase();
  if (isClaudeModel(normalized)) return 'anthropic-messages';
  if (isGeminiModel(normalized)) return 'google-gemini';
  if (isOpenAIResponsesModel(normalized)) return 'openai-responses';
  return 'openai-chat';
}

export function newApiPathFor(model: string): string {
  const dialect = newApiDialectFor(model);
  if (dialect === 'anthropic-messages') return NEW_API_ANTHROPIC_PATH;
  if (dialect === 'google-gemini') return `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  if (dialect === 'openai-responses') return NEW_API_OPENAI_RESPONSES_PATH;
  return NEW_API_OPENAI_CHAT_PATH;
}

export function newApiStreamPathFor(model: string): string {
  if (newApiDialectFor(model) === 'google-gemini') {
    return `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  }
  return newApiPathFor(model);
}

export function newApiBearerHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

export function newApiAnthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
}

export function newApiGeminiHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey };
}

export function newApiHeaders(apiKey: string, model?: string): Record<string, string> {
  if (model === undefined) return newApiBearerHeaders(apiKey);
  const dialect = newApiDialectFor(model);
  if (dialect === 'anthropic-messages') return newApiAnthropicHeaders(apiKey);
  if (dialect === 'google-gemini') return newApiGeminiHeaders(apiKey);
  return newApiBearerHeaders(apiKey);
}

export type NewApiStatusMeta = {
  quotaPerUnit: number | null;
  quotaDisplayType: 'USD' | 'CNY' | 'TOKENS' | 'CUSTOM' | null;
  displayInCurrency: boolean | null;
  usdExchangeRate: number | null;
  customCurrencySymbol: string | null;
};

/** 解析公开 `GET /api/status` 返回的站点额度换算元数据（绝不携带 API Key）。 */
export function parseNewApiStatus(json: unknown): NewApiStatusMeta | null {
  const root = asRecord(json);
  if (root === null) return null;
  const data = asRecord(root.data) ?? root;
  const qpu = finiteNumber(data.quota_per_unit);
  const rawType = nonEmptyString(data.quota_display_type)?.toUpperCase() ?? null;
  const quotaDisplayType =
    rawType === 'USD' || rawType === 'CNY' || rawType === 'TOKENS' || rawType === 'CUSTOM'
      ? rawType
      : null;
  const displayInCurrency = typeof data.display_in_currency === 'boolean' ? data.display_in_currency : null;
  const rate = finiteNumber(data.usd_exchange_rate);
  const customCurrencySymbol = nonEmptyString(data.custom_currency_symbol);
  if (qpu === null && quotaDisplayType === null && displayInCurrency === null) return null;
  return {
    quotaPerUnit: qpu !== null && qpu > 0 ? qpu : null,
    quotaDisplayType,
    displayInCurrency,
    usdExchangeRate: rate !== null && rate > 0 ? rate : null,
    customCurrencySymbol,
  };
}

type ConvertedQuota = { currency: string; value: number; formatted: string };

function convertQuota(rawQuota: number, status: NewApiStatusMeta | null): ConvertedQuota {
  if (status === null || status.quotaPerUnit === null || status.quotaPerUnit <= 0) {
    const rounded = Math.round(rawQuota);
    return { currency: 'QUOTA', value: rounded, formatted: String(rounded) };
  }
  const type = status.quotaDisplayType;
  if (type === 'TOKENS' || (type === null && status.displayInCurrency === false)) {
    const rounded = Math.round(rawQuota);
    return { currency: 'QUOTA', value: rounded, formatted: String(rounded) };
  }
  const usd = rawQuota / status.quotaPerUnit;
  if (type === 'CNY' && status.usdExchangeRate !== null && status.usdExchangeRate > 0) {
    const cny = roundMoney(usd * status.usdExchangeRate);
    return { currency: 'CNY', value: cny, formatted: formatDecimal(cny) };
  }
  if (type === 'CUSTOM' && status.customCurrencySymbol !== null) {
    const custom = roundMoney(usd);
    return { currency: status.customCurrencySymbol, value: custom, formatted: formatDecimal(custom) };
  }
  const roundedUsd = roundMoney(usd);
  return { currency: 'USD', value: roundedUsd, formatted: formatDecimal(roundedUsd) };
}

type DecodeResult = { ok: true; snapshot: BalanceSnapshot } | { ok: false; message: string };

/**
 * 解码 New API 原生 `GET /api/usage/token/` 响应。
 *
 * 严格区分 HTTP 200 业务报错、令牌不限额（含可选 `user_quota` 账户余额）、令牌到期与
 * 原始 quota 按 `/api/status` 真实单位换算（缺省 `/api/status` 时保留 `QUOTA`，绝不猜 USD）。
 */
export function decodeNewApiTokenUsage(
  json: unknown,
  status: NewApiStatusMeta | null,
  nowSec: number,
): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'New API 令牌用量响应不是 JSON 对象' };

  if (body.success === false || body.code === false || (body.error !== undefined && body.error !== null && body.error !== false)) {
    const errObj = asRecord(body.error);
    const msg =
      nonEmptyString(errObj?.message) ??
      nonEmptyString(body.message) ??
      nonEmptyString(body.error) ??
      'New API 令牌用量查询失败';
    return { ok: false, message: `New API 余额接口报错：${msg}` };
  }

  const data = asRecord(body.data);
  if (data === null) return { ok: false, message: 'New API 令牌用量响应缺少 data 字段' };

  const totalAvailable = finiteNumber(data.total_available);
  const totalGranted = finiteNumber(data.total_granted);
  const totalUsed = finiteNumber(data.total_used);
  const unlimitedQuota = data.unlimited_quota === true;
  if (totalAvailable === null && !unlimitedQuota) {
    return { ok: false, message: 'New API 令牌用量响应缺少 total_available' };
  }

  const expiresAt = parseTimestamp(data.expires_at);
  const expired = expiresAt !== null && expiresAt > 0 && expiresAt <= nowSec;
  const plan = nonEmptyString(data.name);
  const raw: Record<string, unknown> = status === null ? body : { ...body, _status: status };

  if (unlimitedQuota) {
    const userQuota = asRecord(data.user_quota);
    const userAvailable = finiteNumber(userQuota?.total_available);
    if (userAvailable !== null) {
      const converted = convertQuota(Math.max(0, userAvailable), status);
      return {
        ok: true,
        snapshot: {
          available: !expired && userAvailable > 0,
          plan: plan ?? 'unlimited-key',
          unlimited: false,
          balances: [{ currency: converted.currency, total: converted.formatted }],
          windows: [],
          raw,
        },
      };
    }
    return {
      ok: true,
      snapshot: {
        available: !expired,
        plan: plan ?? 'unlimited',
        unlimited: true,
        balances: [],
        windows: [],
        raw,
      },
    };
  }

  const avail = totalAvailable ?? 0;
  const convertedAvail = convertQuota(Math.max(0, avail), status);
  const balances: BalanceAmount[] = [{ currency: convertedAvail.currency, total: convertedAvail.formatted }];
  const windows: QuotaWindow[] = [];

  if (totalGranted !== null && totalGranted > 0) {
    const used = Math.max(0, totalUsed ?? totalGranted - avail);
    const usedPct = clampPercent((used / totalGranted) * 100);
    const convertedGranted = convertQuota(totalGranted, status);
    windows.push({
      id: 'token_quota',
      used_percent: usedPct,
      remaining_percent: clampPercent(100 - usedPct),
      entitlement: convertedGranted.value,
      remaining: convertedAvail.value,
      reset_at: expiresAt,
      window_seconds: null,
      unlimited: false,
      limited: expired || avail <= 0,
    });
  }

  return {
    ok: true,
    snapshot: {
      available: !expired && avail > 0,
      plan,
      unlimited: false,
      balances,
      windows,
      raw,
    },
  };
}

/**
 * 解码旧版 New API / One API 兼容账单接口：
 *   - `GET /v1/dashboard/billing/subscription` → `hard_limit_usd` / `system_hard_limit_usd`
 *   - `GET /v1/dashboard/billing/usage` → `total_usage`（为已用展示值的 100 倍）
 */
export function decodeNewApiBilling(
  subJson: unknown,
  usageJson: unknown,
  status: NewApiStatusMeta | null,
): DecodeResult {
  const sub = asRecord(subJson);
  const usage = asRecord(usageJson);
  if (sub === null) return { ok: false, message: 'New API 账单订阅响应不是 JSON 对象' };
  if (sub.error !== undefined && sub.error !== null && sub.error !== false) {
    const errObj = asRecord(sub.error);
    return { ok: false, message: `New API 账单接口报错：${nonEmptyString(errObj?.message) ?? 'subscription error'}` };
  }
  if (usage !== null && usage.error !== undefined && usage.error !== null && usage.error !== false) {
    const errObj = asRecord(usage.error);
    return { ok: false, message: `New API 用量接口报错：${nonEmptyString(errObj?.message) ?? 'usage error'}` };
  }

  const hardLimit = finiteNumber(sub.hard_limit_usd) ?? finiteNumber(sub.system_hard_limit_usd);
  if (hardLimit === null) return { ok: false, message: 'New API 账单响应缺少 hard_limit_usd' };

  const raw: Record<string, unknown> = {
    subscription: sub,
    usage: usage ?? null,
    ...(status === null ? {} : { _status: status }),
  };

  if (hardLimit >= NEW_API_UNLIMITED_SENTINEL) {
    return {
      ok: true,
      snapshot: { available: true, plan: 'unlimited', unlimited: true, balances: [], windows: [], raw },
    };
  }

  const rawTotalUsage = finiteNumber(usage?.total_usage) ?? 0;
  const used = roundMoney(Math.max(0, rawTotalUsage / 100));
  const remaining = roundMoney(Math.max(0, hardLimit - used));
  const currency = billingCurrencyFromStatus(status);
  const windows: QuotaWindow[] = [];
  if (hardLimit > 0) {
    const usedPct = clampPercent((used / hardLimit) * 100);
    windows.push({
      id: 'token_quota',
      used_percent: usedPct,
      remaining_percent: clampPercent(100 - usedPct),
      entitlement: roundMoney(hardLimit),
      remaining,
      reset_at: parseTimestamp(sub.access_until),
      window_seconds: null,
      unlimited: false,
      limited: remaining <= 0,
    });
  }

  return {
    ok: true,
    snapshot: {
      available: remaining > 0,
      plan: null,
      unlimited: false,
      balances: [{ currency, total: formatDecimal(remaining) }],
      windows,
      raw,
    },
  };
}

function billingCurrencyFromStatus(status: NewApiStatusMeta | null): string {
  if (status === null) return 'USD';
  if (status.quotaDisplayType === 'CNY') return 'CNY';
  if (status.quotaDisplayType === 'TOKENS' || (status.quotaDisplayType === null && status.displayInCurrency === false)) {
    return 'QUOTA';
  }
  if (status.quotaDisplayType === 'CUSTOM' && status.customCurrencySymbol !== null) {
    return status.customCurrencySymbol;
  }
  return 'USD';
}

export type BalanceGet = (
  url: string,
  headers: Record<string, string>,
) => Promise<{ ok: true; response: Response } | { ok: false; probe: BalanceProbe }>;

/**
 * 执行 New API 完整余额探测（供 `src/balance.ts` 委托调用）：
 *   1. `GET {root}/api/usage/token/`（404/405 重试无尾斜杠 `/api/usage/token`）+ 无鉴权 `GET {root}/api/status`；
 *   2. 两者均 404/405 时自动回退旧版 `/v1/dashboard/billing/subscription` + `/v1/dashboard/billing/usage`。
 */
export async function probeNewApiBalance({
  baseUrl,
  apiKey,
  nowSec,
  sendGet,
}: {
  baseUrl: string;
  apiKey: string;
  nowSec: number;
  sendGet: BalanceGet;
}): Promise<BalanceProbe> {
  const root = normalizeNewApiBaseUrl(baseUrl);
  const authHeaders = { Accept: 'application/json', ...newApiBearerHeaders(apiKey) };
  const startedAt = Date.now();

  let tokenRes = await sendGet(`${root}${NEW_API_TOKEN_USAGE_PATH}`, authHeaders);
  if (!tokenRes.ok) return tokenRes.probe;

  if (tokenRes.response.status === 404 || tokenRes.response.status === 405) {
    tokenRes = await sendGet(`${root}${NEW_API_TOKEN_USAGE_ALT_PATH}`, authHeaders);
    if (!tokenRes.ok) return tokenRes.probe;
  }

  if (tokenRes.response.ok) {
    let tokenJson: unknown;
    try {
      tokenJson = await tokenRes.response.json();
    } catch {
      return { ok: false, supported: true, kind: 'invalid', message: 'New API 令牌用量返回的不是合法 JSON' };
    }
    const status = await fetchOptionalNewApiStatus(root, sendGet);
    const decoded = decodeNewApiTokenUsage(tokenJson, status, nowSec);
    if (!decoded.ok) return { ok: false, supported: true, kind: 'invalid', message: decoded.message };
    return { ok: true, supported: true, snapshot: decoded.snapshot, latency_ms: Date.now() - startedAt };
  }

  if (tokenRes.response.status !== 404 && tokenRes.response.status !== 405) {
    return {
      ok: false,
      supported: true,
      kind: 'upstream',
      status: tokenRes.response.status,
      content_type: tokenRes.response.headers.get('Content-Type') ?? 'application/json',
      body: await tokenRes.response.text(),
    };
  }

  // 回退旧版 One API / New API 兼容账单接口。
  const subRes = await sendGet(`${root}${NEW_API_BILLING_SUBSCRIPTION_PATH}`, authHeaders);
  if (!subRes.ok) return subRes.probe;
  if (!subRes.response.ok) {
    return {
      ok: false,
      supported: true,
      kind: 'upstream',
      status: subRes.response.status,
      content_type: subRes.response.headers.get('Content-Type') ?? 'application/json',
      body: await subRes.response.text(),
    };
  }
  const usageRes = await sendGet(`${root}${NEW_API_BILLING_USAGE_PATH}`, authHeaders);
  if (!usageRes.ok) return usageRes.probe;
  if (!usageRes.response.ok) {
    return {
      ok: false,
      supported: true,
      kind: 'upstream',
      status: usageRes.response.status,
      content_type: usageRes.response.headers.get('Content-Type') ?? 'application/json',
      body: await usageRes.response.text(),
    };
  }

  let subJson: unknown;
  let usageJson: unknown;
  try {
    subJson = await subRes.response.json();
    usageJson = await usageRes.response.json();
  } catch {
    return { ok: false, supported: true, kind: 'invalid', message: 'New API 兼容账单返回的不是合法 JSON' };
  }
  const status = await fetchOptionalNewApiStatus(root, sendGet);
  const decoded = decodeNewApiBilling(subJson, usageJson, status);
  if (!decoded.ok) return { ok: false, supported: true, kind: 'invalid', message: decoded.message };
  return { ok: true, supported: true, snapshot: decoded.snapshot, latency_ms: Date.now() - startedAt };
}

async function fetchOptionalNewApiStatus(root: string, sendGet: BalanceGet): Promise<NewApiStatusMeta | null> {
  // 公共元数据接口不携带 API Key，失败或格式异常时静默降级为 raw QUOTA，绝不阻断主查询。
  const res = await sendGet(`${root}${NEW_API_STATUS_PATH}`, { Accept: 'application/json' });
  if (!res.ok || !res.response.ok) return null;
  try {
    return parseNewApiStatus(await res.response.json());
  } catch {
    return null;
  }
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
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function roundMoney(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function formatDecimal(value: number): string {
  const rounded = roundMoney(value);
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}
