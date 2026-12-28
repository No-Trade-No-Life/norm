/**
 * Sub2API（Wei-Shaw/sub2api）开源自建中转网关协议常量、四方言路由与余额解码。
 *
 * Sub2API 将 Claude / OpenAI Codex / Gemini 等上游账号聚合在同一自建网关地址下，
 * 同一把平台签发的 `sk-` API Key 可直通四条原生线缆端点：
 *   1. Claude 模型族（`claude`、`claude-*`、`anthropic/claude*`）：
 *      走 `anthropic-messages` 方言、`POST {root}/v1/messages` 与 `x-api-key` + `anthropic-version`；
 *   2. Gemini / Gemma 模型族（`gemini`、`gemini-*`、`gemma`、`gemma-*`）：
 *      走 `google-gemini` 方言、`POST {root}/v1beta/models/{model}:generateContent`
 *      （流式 `:streamGenerateContent?alt=sse`）与 `x-goog-api-key`；
 *   3. OpenAI 现代 GPT / o / Codex 模型族（`gpt-6*`、`gpt-5*`、`gpt-4.1*`、`gpt-4o*`、
 *      `gpt-chat-latest`、`chatgpt-*`、`o1*`、`o3*`、`o4*`、`codex*`，排除 `gpt-oss-*` 与 `gpt-3.5*`）：
 *      走 `openai-responses` 方言、`POST {root}/v1/responses` 与 `Authorization: Bearer`；
 *   4. 其余模型（DeepSeek、Qwen、Grok、GLM、Kimi、GPT-OSS 等）：
 *      走 `openai-chat` 方言、`POST {root}/v1/chat/completions` 与 `Authorization: Bearer`。
 *
 * 基址归一化：用户可能粘贴根地址（`https://relay.example.com`）或带版本段的 SDK 地址
 * （`https://relay.example.com/v1`、`https://relay.example.com/v1beta`），统一剥离末段
 * `/v1` 或 `/v1beta`（保留部署子路径如 `/gateway`），避免拼出 `/v1/v1/...` 或 `/v1/v1beta/...`。
 *
 * 余额与额度：`GET {root}/v1/usage`（`Authorization: Bearer`）区分订阅窗口（日/周/月及 `-1`
 * 无限额哨兵）、API Key 总额度（`quota`）、滚动限流窗口（`rate_limits`）与钱包余额（`remaining` / `balance`）。
 */
import type { BalanceAmount, BalanceSnapshot, QuotaWindow } from './balance';
import type { Dialect } from './codecs';

export const SUB2API_ANTHROPIC_PATH = '/v1/messages';
export const SUB2API_OPENAI_RESPONSES_PATH = '/v1/responses';
export const SUB2API_OPENAI_CHAT_PATH = '/v1/chat/completions';
export const SUB2API_MODELS_PATH = '/v1/models';
export const SUB2API_EMBEDDINGS_PATH = '/v1/embeddings';
export const SUB2API_USAGE_PATH = '/v1/usage';

/**
 * 归一化 Sub2API 自建网关根基址：去除首尾空白与末尾斜杠，并剥离末段 `/v1` 或 `/v1beta`，
 * 同时保留子路径前缀（如 `https://host/sub2api/v1` → `https://host/sub2api`）且绝不误伤主机名或 `/v10`。
 */
export function normalizeSub2ApiBaseUrl(baseUrl: string): string {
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

export function sub2apiDialectFor(model: string): Dialect {
  const normalized = model.trim().toLowerCase();
  if (isClaudeModel(normalized)) return 'anthropic-messages';
  if (isGeminiModel(normalized)) return 'google-gemini';
  if (isOpenAIResponsesModel(normalized)) return 'openai-responses';
  return 'openai-chat';
}

export function sub2apiPathFor(model: string): string {
  const dialect = sub2apiDialectFor(model);
  if (dialect === 'anthropic-messages') return SUB2API_ANTHROPIC_PATH;
  if (dialect === 'google-gemini') return `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  if (dialect === 'openai-responses') return SUB2API_OPENAI_RESPONSES_PATH;
  return SUB2API_OPENAI_CHAT_PATH;
}

export function sub2apiStreamPathFor(model: string): string {
  if (sub2apiDialectFor(model) === 'google-gemini') {
    return `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  }
  return sub2apiPathFor(model);
}

export function sub2apiBearerHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

export function sub2apiAnthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
}

export function sub2apiGeminiHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey };
}

export function sub2apiHeaders(apiKey: string, model?: string): Record<string, string> {
  if (model === undefined) return sub2apiBearerHeaders(apiKey);
  const dialect = sub2apiDialectFor(model);
  if (dialect === 'anthropic-messages') return sub2apiAnthropicHeaders(apiKey);
  if (dialect === 'google-gemini') return sub2apiGeminiHeaders(apiKey);
  return sub2apiBearerHeaders(apiKey);
}

type DecodeResult = { ok: true; snapshot: BalanceSnapshot } | { ok: false; message: string };

/**
 * 解码 Sub2API `GET /v1/usage` 响应。
 *
 * 区分四种形态（按服务端真实语义，不把 HTTP 200 错误体或 `-1` 订阅无限哨兵误解为零余额）：
 *   1. 订阅模式（`subscription` 对象）：解析日/周/月额度窗口及 `*_reset_at`，`remaining < 0` 为不限量；
 *   2. API Key 配额模式（`quota` 对象）：解析 `limit`/`used`/`remaining` 并输出 `key_quota` 窗口；
 *   3. 滚动限流窗口（`rate_limits`）：按需附加 `5h`/`1d`/`7d` 窗口；
 *   4. 钱包余额模式（`remaining` 或旧版 `balance`）：忠实保留真实金额（钱包允许负值欠费，不误判为无限）。
 */
export function decodeSub2ApiBalance(json: unknown): DecodeResult {
  const body = asRecord(json);
  if (body === null) return { ok: false, message: 'Sub2API 用量响应不是 JSON 对象' };

  if (body.error !== undefined && body.error !== null && body.error !== false) {
    const errObj = asRecord(body.error);
    const msg =
      nonEmptyString(errObj?.message) ??
      nonEmptyString(body.error) ??
      nonEmptyString(body.message) ??
      'Sub2API 用量接口返回错误';
    return { ok: false, message: `Sub2API 用量接口报错：${msg}` };
  }
  if (body.isValid === false || body.is_active === false) {
    const msg = nonEmptyString(body.message) ?? nonEmptyString(body.invalidMessage) ?? 'API Key 无效或已停用';
    return { ok: false, message: `Sub2API 密钥不可用：${msg}` };
  }

  const plan =
    nonEmptyString(body.planName) ??
    nonEmptyString(body.plan_name) ??
    nonEmptyString(body.name) ??
    null;
  const quota = asRecord(body.quota);
  const subscription = asRecord(body.subscription);
  const currency = nonEmptyString(body.unit) ?? nonEmptyString(quota?.unit) ?? 'USD';
  const topRemaining = finiteNumber(body.remaining);
  const legacyBalance = finiteNumber(body.balance);

  const windows: QuotaWindow[] = [];
  const balances: BalanceAmount[] = [];

  if (subscription !== null) {
    const specs: Array<{
      id: string;
      usedKey: string;
      limitKey: string;
      resetKey: string;
      windowSeconds: number;
    }> = [
      { id: 'daily', usedKey: 'daily_usage_usd', limitKey: 'daily_limit_usd', resetKey: 'daily_reset_at', windowSeconds: 86_400 },
      { id: 'weekly', usedKey: 'weekly_usage_usd', limitKey: 'weekly_limit_usd', resetKey: 'weekly_reset_at', windowSeconds: 604_800 },
      { id: 'monthly', usedKey: 'monthly_usage_usd', limitKey: 'monthly_limit_usd', resetKey: 'monthly_reset_at', windowSeconds: 2_592_000 },
    ];
    for (const spec of specs) {
      const limit = finiteNumber(subscription[spec.limitKey]);
      if (limit === null || limit <= 0) continue;
      const used = Math.max(0, finiteNumber(subscription[spec.usedKey]) ?? 0);
      const rem = roundMoney(Math.max(0, limit - used));
      const usedPct = clampPercent((used / limit) * 100);
      windows.push({
        id: spec.id,
        used_percent: usedPct,
        remaining_percent: clampPercent(100 - usedPct),
        entitlement: roundMoney(limit),
        remaining: rem,
        reset_at: parseTimestamp(subscription[spec.resetKey]),
        window_seconds: spec.windowSeconds,
        unlimited: false,
        limited: rem <= 0,
      });
    }

    appendRateLimitWindows(asRecord(body.rate_limits), windows);

    const isUnlimitedSub = topRemaining !== null && topRemaining < 0;
    if (!isUnlimitedSub && topRemaining !== null) {
      balances.push({ currency, total: formatDecimal(topRemaining) });
    }
    const available = isUnlimitedSub
      ? windows.every((w) => !w.limited)
      : topRemaining !== null
        ? topRemaining > 0 && windows.every((w) => !w.limited)
        : windows.length > 0
          ? windows.every((w) => !w.limited)
          : true;

    return {
      ok: true,
      snapshot: {
        available,
        plan: plan ?? 'subscription',
        unlimited: isUnlimitedSub && windows.length === 0,
        balances,
        windows,
        raw: body,
      },
    };
  }

  if (quota !== null) {
    const limit = finiteNumber(quota.limit);
    const used = finiteNumber(quota.used);
    const qRem =
      finiteNumber(quota.remaining) ??
      (limit !== null && limit > 0 && used !== null ? roundMoney(Math.max(0, limit - used)) : null);

    if (limit !== null && limit > 0) {
      const effectiveUsed = used ?? (qRem !== null ? Math.max(0, limit - qRem) : 0);
      const effectiveRem = qRem ?? roundMoney(Math.max(0, limit - effectiveUsed));
      const usedPct = clampPercent((effectiveUsed / limit) * 100);
      windows.push({
        id: 'key_quota',
        used_percent: usedPct,
        remaining_percent: clampPercent(100 - usedPct),
        entitlement: roundMoney(limit),
        remaining: roundMoney(Math.max(0, effectiveRem)),
        reset_at: parseTimestamp(quota.reset_at ?? quota.expires_at),
        window_seconds: null,
        unlimited: false,
        limited: effectiveRem <= 0,
      });
    }
    appendRateLimitWindows(asRecord(body.rate_limits), windows);

    const effectiveAmount = qRem ?? topRemaining ?? legacyBalance;
    if (effectiveAmount !== null) {
      balances.push({ currency, total: formatDecimal(effectiveAmount) });
    }
    if (balances.length > 0 || windows.length > 0) {
      const available =
        (effectiveAmount === null || effectiveAmount > 0) && windows.every((w) => !w.limited);
      return {
        ok: true,
        snapshot: {
          available,
          plan: plan ?? 'quota',
          unlimited: false,
          balances,
          windows,
          raw: body,
        },
      };
    }
  }

  appendRateLimitWindows(asRecord(body.rate_limits), windows);

  const walletAmount = topRemaining ?? legacyBalance;
  if (walletAmount !== null) {
    balances.push({ currency, total: formatDecimal(walletAmount) });
    return {
      ok: true,
      snapshot: {
        available: walletAmount > 0 && windows.every((w) => !w.limited),
        plan,
        unlimited: false,
        balances,
        windows,
        raw: body,
      },
    };
  }

  if (windows.length > 0) {
    return {
      ok: true,
      snapshot: {
        available: windows.every((w) => !w.limited),
        plan,
        unlimited: false,
        balances: [],
        windows,
        raw: body,
      },
    };
  }

  return { ok: false, message: 'Sub2API 用量响应缺少 remaining / balance / quota / subscription 字段' };
}

function appendRateLimitWindows(rateLimits: Record<string, unknown> | null, out: QuotaWindow[]): void {
  if (rateLimits === null) return;
  const knownWindows: Record<string, number> = {
    '5h': 18_000,
    '1d': 86_400,
    '7d': 604_800,
  };
  for (const [key, value] of Object.entries(rateLimits)) {
    const entry = asRecord(value);
    if (entry === null) continue;
    const limit = finiteNumber(entry.limit);
    if (limit === null || limit <= 0) continue;
    const used = Math.max(0, finiteNumber(entry.used) ?? 0);
    const rem = roundMoney(Math.max(0, finiteNumber(entry.remaining) ?? limit - used));
    const usedPct = clampPercent((used / limit) * 100);
    out.push({
      id: `rate_${key}`,
      used_percent: usedPct,
      remaining_percent: clampPercent(100 - usedPct),
      entitlement: roundMoney(limit),
      remaining: rem,
      reset_at: parseTimestamp(entry.reset_at),
      window_seconds: knownWindows[key] ?? null,
      unlimited: false,
      limited: rem <= 0,
    });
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
