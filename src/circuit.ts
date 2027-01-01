/**
 * 上游提供商熔断判定与冷却时长解析：纯函数，零 IO。
 *
 * 解决的核心问题：当某条上游提供商（如 OpenCode Go）达到 5 小时 / 周 / 月限额、余额耗尽、
 * 凭据失效或服务端故障时，及时将其置入与真实重置窗口匹配的冷却期，使当次请求与后续请求
 * 自动避开它、切向健康的 backup 上游；同时绝不因普通客户端 400 / 模型名不匹配错伤整条上游。
 */
import { nowSeconds } from './ids';
import type { Protocol } from './protocols';
import { isProxyTunnelError, type ProxyFailureStage } from './tunnel';

/** 冷却下限（秒）：避免 0s / 1s 等于没熔断。 */
export const MIN_COOLDOWN_SECONDS = 15;
/** 冷却上限（秒）：31 天，足够覆盖月度订阅限额，又避免异常时间戳把上游永久锁死。 */
export const MAX_COOLDOWN_SECONDS = 31 * 86_400;
/**
 * 不可自愈凭据失效（如 OAuth refresh_token 已被吊销，或刚换新令牌后上游仍 401）的持续熔断哨兵时刻。
 * 沿用既有 cooldown_until 列（0 迁移），直到提供方更新密钥、重新启用或手动解除熔断才会清空。
 */
export const PERMANENT_COOLDOWN_UNTIL = 4_102_444_800;

/** 各类上游故障在响应未给出明确重置时间时的默认冷却时长（秒）。 */
export const DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS = 60;
export const DEFAULT_QUOTA_COOLDOWN_SECONDS = 3_600;
export const DEFAULT_MONTHLY_QUOTA_COOLDOWN_SECONDS = 6 * 3_600;
export const DEFAULT_BILLING_COOLDOWN_SECONDS = 600;
export const DEFAULT_AUTH_COOLDOWN_SECONDS = 300;
export const DEFAULT_SERVER_COOLDOWN_SECONDS = 30;
export const DEFAULT_NETWORK_COOLDOWN_SECONDS = 30;
export const DEFAULT_PROXY_COOLDOWN_SECONDS = 60;
export const DEFAULT_CREDENTIAL_COOLDOWN_SECONDS = 300;
export const MAX_SERVER_COOLDOWN_SECONDS = 3_600;

const MAX_REASON_LENGTH = 200;

export type CircuitTripKind = 'quota' | 'rate_limit' | 'billing' | 'auth' | 'server' | 'network' | 'proxy';

export type CircuitDecision =
  | { trip: false }
  | {
      trip: true;
      kind: CircuitTripKind;
      cooldownSeconds: number;
      cooldownUntil: number;
      reason: string;
    };

export type UpstreamFailureInput = {
  status: number;
  body: string;
  headers?: { get(name: string): string | null } | null;
  protocol?: Protocol;
  nowSec?: number;
};

/** 这条上游此刻是否仍在熔断冷却期内。 */
export function isCoolingDown(cooldownUntil: number | null | undefined, nowSec: number = nowSeconds()): boolean {
  return typeof cooldownUntil === 'number' && Number.isFinite(cooldownUntil) && cooldownUntil > nowSec;
}

/** 该冷却时刻是否属于「不可自愈凭据失效」触发的持续熔断。 */
export function isPermanentCooldown(cooldownUntil: number | null | undefined): boolean {
  return typeof cooldownUntil === 'number' && Number.isFinite(cooldownUntil) && cooldownUntil >= PERMANENT_COOLDOWN_UNTIL;
}

/** 夹紧冷却秒数到合法区间 `[min, max]`。 */
function clampCooldown(seconds: number, min: number = MIN_COOLDOWN_SECONDS, max: number = MAX_COOLDOWN_SECONDS): number {
  if (!Number.isFinite(seconds)) return min;
  return Math.max(min, Math.min(max, Math.ceil(seconds)));
}

const UNIT_SECONDS: Record<string, number> = {
  w: 7 * 86_400,
  wk: 7 * 86_400,
  wks: 7 * 86_400,
  week: 7 * 86_400,
  weeks: 7 * 86_400,
  d: 86_400,
  day: 86_400,
  days: 86_400,
  h: 3_600,
  hr: 3_600,
  hrs: 3_600,
  hour: 3_600,
  hours: 3_600,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  ms: 0.001,
  msec: 0.001,
  millisecond: 0.001,
  milliseconds: 0.001,
};

const DURATION_COMPONENT_RE =
  /^\s*(?:(?:and|,)\s*)?(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|weeks?|wks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i;

/**
 * 解析一段连续的复合时长文本，如 `"2hr 15min"`、`"3 days"`、`"4hr 59min 30sec"`、`"45min"`、`"1d 3h 20m"`。
 * 只累加紧邻相连的时间分量，遇到非时间文本立刻停下，避免误把后文里的其他数字拼进来。
 */
export function parseDurationSeconds(text: string): number | null {
  let remaining = text.trimStart();
  let total = 0;
  let matched = false;
  while (remaining.length > 0) {
    const m = DURATION_COMPONENT_RE.exec(remaining);
    if (!m) break;
    const value = Number(m[1]);
    const unit = UNIT_SECONDS[m[2].toLowerCase()];
    if (!Number.isFinite(value) || value < 0 || unit === undefined) return null;
    total += value * unit;
    matched = true;
    remaining = remaining.slice(m[0].length);
  }
  if (!matched || !Number.isFinite(total) || total <= 0) return null;
  return Math.ceil(total);
}

/** 解析 HTTP `Retry-After` 头（纯数字秒数或 HTTP-date）。 */
export function parseRetryAfterSeconds(headerValue: string | null | undefined, nowSec: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs) : null;
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const delta = Math.ceil((parsedMs - nowSec * 1000) / 1000);
    return delta > 0 ? delta : null;
  }
  return null;
}

/** 解析类似 `x-ratelimit-reset*` 头里的时长（如 `2h15m30s`）或 unix epoch / ISO 时间。 */
function parseResetHeaderValue(headerValue: string | null | undefined, nowSec: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    // 大于 1e12 按毫秒时间戳，大于 1e9 按秒时间戳，否则按相对秒数。
    if (num >= 1e12) {
      const delta = Math.ceil(num / 1000 - nowSec);
      return delta > 0 ? delta : null;
    }
    if (num >= 1e9) {
      const delta = Math.ceil(num - nowSec);
      return delta > 0 ? delta : null;
    }
    return Math.ceil(num);
  }
  const dur = parseDurationSeconds(trimmed);
  if (dur !== null) return dur;
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const delta = Math.ceil((parsedMs - nowSec * 1000) / 1000);
    return delta > 0 ? delta : null;
  }
  return null;
}

function parseTimestampValue(value: unknown, nowSec: number): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    if (value >= 1e12) {
      const delta = Math.ceil(value / 1000 - nowSec);
      return delta > 0 ? delta : null;
    }
    if (value >= 1e9) {
      const delta = Math.ceil(value - nowSec);
      return delta > 0 ? delta : null;
    }
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampValue(Number(trimmed), nowSec);
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      const delta = Math.ceil((parsedMs - nowSec * 1000) / 1000);
      return delta > 0 ? delta : null;
    }
  }
  return null;
}

function parseRelativeSecondsValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.ceil(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const secs = Number(trimmed);
      return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs) : null;
    }
    return parseDurationSeconds(trimmed);
  }
  return null;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const TIMESTAMP_KEYS = ['resetsAt', 'resets_at', 'reset_at', 'resetAt', 'retry_at', 'retryAt'] as const;
const DURATION_KEYS = [
  'resets_in_seconds',
  'resetsInSeconds',
  'reset_after_seconds',
  'resetAfterSeconds',
  'retry_after_seconds',
  'retryAfterSeconds',
  'retry_after',
  'retryAfter',
] as const;

/** 从上游 JSON 响应体中提取明确的重置剩余秒数（检查顶层、`error`、`metadata`、`rate_limit`）。 */
export function parseResetSecondsFromJson(json: unknown, nowSec: number): number | null {
  const root = asObj(json);
  if (!root) return null;
  const scopes: Record<string, unknown>[] = [root];
  for (const key of ['error', 'metadata', 'rate_limit', 'rateLimit']) {
    const child = asObj(root[key]);
    if (child) scopes.push(child);
  }
  const errObj = asObj(root.error);
  if (errObj) {
    const errMeta = asObj(errObj.metadata);
    if (errMeta) scopes.push(errMeta);
  }

  let best: number | null = null;
  const consider = (secs: number | null) => {
    if (secs !== null && secs > 0 && (best === null || secs > best)) best = secs;
  };
  for (const scope of scopes) {
    for (const key of TIMESTAMP_KEYS) consider(parseTimestampValue(scope[key], nowSec));
    for (const key of DURATION_KEYS) consider(parseRelativeSecondsValue(scope[key]));
  }
  return best;
}

const RESET_IN_MARKER_RE = /\b(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|available\s+(?:again\s+)?in)\s+/gi;
const RESET_AT_ISO_RE = /\b(?:resets?\s+(?:at|on)|until)\s+(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/gi;

/**
 * 从自然语言报错文本中解析重置时长或 ISO 时间戳：
 *   - OpenCode Go `GoUsageLimitError`: `"Weekly usage limit reached. Resets in 3 days."` / `"Resets in 2hr 15min."`
 *   - OpenAI / Anthropic / 通用限流: `"Please try again in 45min."` / `"Resets at 2026-12-14T00:00:00Z"`
 */
export function parseResetSecondsFromText(text: string, nowSec: number): number | null {
  if (!text) return null;
  let best: number | null = null;
  const consider = (secs: number | null) => {
    if (secs !== null && secs > 0 && (best === null || secs > best)) best = secs;
  };

  RESET_IN_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESET_IN_MARKER_RE.exec(text)) !== null) {
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 80);
    consider(parseDurationSeconds(tail));
  }

  RESET_AT_ISO_RE.lastIndex = 0;
  while ((match = RESET_AT_ISO_RE.exec(text)) !== null) {
    const parsedMs = Date.parse(match[1]);
    if (Number.isFinite(parsedMs)) {
      consider(Math.ceil((parsedMs - nowSec * 1000) / 1000));
    }
  }
  return best;
}

/**
 * 计算距下一个周一 00:00:00 UTC 的秒数（OpenCode Go 官方文档规定的每周限额重置时刻）。
 */
export function secondsUntilNextMondayUtc(nowSec: number): number {
  const date = new Date(nowSec * 1000);
  // getUTCDay(): 0=Sun, 1=Mon, ..., 6=Sat
  const day = date.getUTCDay();
  const daysUntilMonday = (8 - day) % 7 || 7;
  const nextMondayMs = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + daysUntilMonday,
    0,
    0,
    0,
    0,
  );
  const delta = Math.ceil((nextMondayMs - nowSec * 1000) / 1000);
  return delta > 0 ? delta : 7 * 86_400;
}

function parseHeaderCooldown(headers: { get(name: string): string | null } | null | undefined, nowSec: number): number | null {
  if (!headers) return null;
  const retryAfter = parseRetryAfterSeconds(headers.get('retry-after'), nowSec);
  if (retryAfter !== null) return retryAfter;
  let best: number | null = null;
  for (const name of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset']) {
    const secs = parseResetHeaderValue(headers.get(name), nowSec);
    if (secs !== null && (best === null || secs > best)) best = secs;
  }
  return best;
}

/**
 * 从报错体提取适合落库的简短原因摘要：
 *   - 优先取 JSON 中的 `error.message` / `message`；
 *   - 脱敏可能被上游回显的密钥片段；
 *   - 压平空白并截断到 200 字符（严守 ZDR，绝不存用户请求内容）。
 */
export function summarizeReason(status: number | null, bodyOrMessage: string): string {
  let extracted = bodyOrMessage;
  if (bodyOrMessage.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyOrMessage) as unknown;
      const root = asObj(parsed);
      const errObj = asObj(root?.error);
      const errType = typeof errObj?.type === 'string' && errObj.type.trim() ? errObj.type.trim() : null;
      const msg =
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (typeof root?.message === 'string' && root.message.trim()) ||
        (typeof root?.error === 'string' && root.error.trim()) ||
        null;
      if (msg) {
        extracted = errType && !msg.includes(errType) ? `${errType}: ${msg}` : msg;
      }
    } catch {
      // 非 JSON 按原文截断即可。
    }
  }
  const cleaned = extracted
    // 防御性脱敏：上游极少数错误会回显 Bearer / API key，落库前掩掉。
    .replace(/\b(?:sk|ghu|gho|oc_sk|Bearer)[_-]?[A-Za-z0-9._-]{16,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  const prefix = status !== null ? `${status} ` : '';
  const full = cleaned ? `${prefix}${cleaned}` : status !== null ? `HTTP ${status}` : 'upstream_error';
  return full.length > MAX_REASON_LENGTH ? `${full.slice(0, MAX_REASON_LENGTH - 1)}…` : full;
}

const WEEKLY_LIMIT_RE = /\b(?:weekly|week\s+limit|7-?day)\b|周限额/i;
const MONTHLY_LIMIT_RE = /\b(?:monthly|month\s+limit|billing\s+period)\b|月限额/i;
const ROLLING_OR_QUOTA_RE =
  /\b(?:5-?hour|five[- ]hour|rolling|daily|day\s+limit|gousagelimiterror|usage\s+limit|quota|insufficient_quota|billing_hard_limit)\b/i;

/** 400 响应体里明确表示「账户配额/余额耗尽」而非客户端参数错的强信号。 */
const QUOTA_400_RE =
  /\b(?:gousagelimiterror|weekly\s+usage\s+limit|monthly\s+usage\s+limit|5-?hour\s+usage\s+limit|usage\s+limit\s+reached|insufficient_quota|billing_hard_limit_reached|exceeded\s+your\s+current\s+quota|insufficient\s+balance|credit\s+balance\s+is\s+too\s+low)\b/i;

/** 403 里属于单次请求内容安全/审核拒答的信号（不应熔断整条上游）。 */
const CONTENT_SAFETY_403_RE =
  /\b(?:content_policy|content_filter|moderation|safety_filter|prompt\s+blocked|policy\s+violation)\b/i;
const AUTH_ENTITLEMENT_403_RE =
  /\b(?:entitlement|subscription|unauthorized|invalid.*key|api\s*key|suspended|disabled|quota|billing|forbidden|access\s+denied)\b/i;

function heuristicQuotaCooldown(text: string, protocol: Protocol | undefined, nowSec: number): number | null {
  if (WEEKLY_LIMIT_RE.test(text)) {
    return protocol === 'opencode-go' ? secondsUntilNextMondayUtc(nowSec) : DEFAULT_QUOTA_COOLDOWN_SECONDS;
  }
  if (MONTHLY_LIMIT_RE.test(text)) {
    return DEFAULT_MONTHLY_QUOTA_COOLDOWN_SECONDS;
  }
  if (ROLLING_OR_QUOTA_RE.test(text)) {
    return DEFAULT_QUOTA_COOLDOWN_SECONDS;
  }
  return null;
}

function parseBodyHints(body: string, nowSec: number): { resetSec: number | null; text: string } {
  let jsonReset: number | null = null;
  let searchText = body;
  if (body.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as unknown;
      jsonReset = parseResetSecondsFromJson(parsed, nowSec);
      const root = asObj(parsed);
      const errObj = asObj(root?.error);
      const parts: string[] = [];
      if (typeof errObj?.type === 'string') parts.push(errObj.type);
      if (typeof errObj?.code === 'string') parts.push(errObj.code);
      if (typeof errObj?.message === 'string') parts.push(errObj.message);
      if (typeof root?.message === 'string') parts.push(root.message);
      if (parts.length > 0) searchText = parts.join(' ');
    } catch {
      // 忽略 JSON 解析失败，直接扫原始文本。
    }
  }
  const textReset = parseResetSecondsFromText(searchText, nowSec);
  const resetSec =
    jsonReset !== null && textReset !== null
      ? Math.max(jsonReset, textReset)
      : (jsonReset ?? textReset);
  return { resetSec, text: searchText };
}

/**
 * 判定一次上游 HTTP 非 2xx 响应是否应触发熔断，以及应冷却多长时间。
 */
export function classifyUpstreamFailure(input: UpstreamFailureInput): CircuitDecision {
  const nowSec = input.nowSec ?? nowSeconds();
  const { status, body, headers, protocol } = input;

  // 429：限流或订阅配额耗尽（含 OpenCode Go 5h / 周 / 月限额）——必定熔断。
  if (status === 429) {
    const headerSec = parseHeaderCooldown(headers, nowSec);
    const { resetSec: bodySec, text } = parseBodyHints(body, nowSec);
    const explicit =
      headerSec !== null && bodySec !== null
        ? Math.max(headerSec, bodySec)
        : (bodySec ?? headerSec);
    const heuristic = explicit === null ? heuristicQuotaCooldown(text, protocol, nowSec) : null;
    const isQuota =
      WEEKLY_LIMIT_RE.test(text) || MONTHLY_LIMIT_RE.test(text) || ROLLING_OR_QUOTA_RE.test(text);
    const cooldownSeconds = clampCooldown(explicit ?? heuristic ?? DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS);
    return {
      trip: true,
      kind: isQuota ? 'quota' : 'rate_limit',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(status, body),
    };
  }

  // 402：上游账户欠费 / 余额不足。
  if (status === 402) {
    const headerSec = parseHeaderCooldown(headers, nowSec);
    const { resetSec: bodySec, text } = parseBodyHints(body, nowSec);
    const explicit =
      headerSec !== null && bodySec !== null
        ? Math.max(headerSec, bodySec)
        : (bodySec ?? headerSec);
    const heuristic = explicit === null ? heuristicQuotaCooldown(text, protocol, nowSec) : null;
    const cooldownSeconds = clampCooldown(explicit ?? heuristic ?? DEFAULT_BILLING_COOLDOWN_SECONDS);
    return {
      trip: true,
      kind: 'billing',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(status, body),
    };
  }

  // 401 / 403：上游凭据失效或订阅权限失效（如 OpenCode Go EntitlementError）。
  // 排除 403 中明显是单次请求触发的内容安全审核拒答，避免错伤健康上游。
  if (status === 401 || status === 403) {
    if (status === 403 && CONTENT_SAFETY_403_RE.test(body) && !AUTH_ENTITLEMENT_403_RE.test(body)) {
      return { trip: false };
    }
    const cooldownSeconds = DEFAULT_AUTH_COOLDOWN_SECONDS;
    return {
      trip: true,
      kind: 'auth',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(status, body),
    };
  }

  // 5xx：上游服务端异常或过载，短冷却（尊重 Retry-After，上限 1 小时）。
  if (status >= 500 && status <= 599) {
    const headerSec = parseRetryAfterSeconds(headers?.get('retry-after'), nowSec);
    const cooldownSeconds = clampCooldown(
      headerSec ?? DEFAULT_SERVER_COOLDOWN_SECONDS,
      MIN_COOLDOWN_SECONDS,
      MAX_SERVER_COOLDOWN_SECONDS,
    );
    return {
      trip: true,
      kind: 'server',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(status, body),
    };
  }

  // 400：绝大多数是客户端参数错，绝不熔断；仅对极少数把配额/余额耗尽包成 400 的上游熔断。
  if (status === 400) {
    const { resetSec, text } = parseBodyHints(body, nowSec);
    if (QUOTA_400_RE.test(text)) {
      const heuristic = resetSec === null ? heuristicQuotaCooldown(text, protocol, nowSec) : null;
      const cooldownSeconds = clampCooldown(resetSec ?? heuristic ?? DEFAULT_BILLING_COOLDOWN_SECONDS);
      return {
        trip: true,
        kind: 'quota',
        cooldownSeconds,
        cooldownUntil: nowSec + cooldownSeconds,
        reason: summarizeReason(status, body),
      };
    }
  }

  return { trip: false };
}

/** 流式 200 响应在 0 字输出时吐出错误帧：若明确属于限额 / 限流 / 欠费 / 过载，熔断该上游保护后续请求。 */
export function classifyStreamError(
  message: string,
  protocol?: Protocol,
  nowSec: number = nowSeconds(),
): CircuitDecision {
  if (!message) return { trip: false };
  const text = message.trim();
  if (QUOTA_400_RE.test(text) || WEEKLY_LIMIT_RE.test(text) || MONTHLY_LIMIT_RE.test(text) || ROLLING_OR_QUOTA_RE.test(text)) {
    const resetSec = parseResetSecondsFromText(text, nowSec);
    const heuristic = resetSec === null ? heuristicQuotaCooldown(text, protocol, nowSec) : null;
    const cooldownSeconds = clampCooldown(resetSec ?? heuristic ?? DEFAULT_QUOTA_COOLDOWN_SECONDS);
    return {
      trip: true,
      kind: 'quota',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(null, text),
    };
  }
  if (/\b(?:rate[- ]?limit|too\s+many\s+requests|429)\b/i.test(text)) {
    const resetSec = parseResetSecondsFromText(text, nowSec);
    const cooldownSeconds = clampCooldown(resetSec ?? DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS);
    return {
      trip: true,
      kind: 'rate_limit',
      cooldownSeconds,
      cooldownUntil: nowSec + cooldownSeconds,
      reason: summarizeReason(null, text),
    };
  }
  if (/\b(?:overloaded|service\s+unavailable|bad\s+gateway|internal\s+server\s+error)\b/i.test(text)) {
    return {
      trip: true,
      kind: 'server',
      cooldownSeconds: DEFAULT_SERVER_COOLDOWN_SECONDS,
      cooldownUntil: nowSec + DEFAULT_SERVER_COOLDOWN_SECONDS,
      reason: summarizeReason(null, text),
    };
  }
  return { trip: false };
}

export function tripNetworkDecision(message: string, nowSec: number = nowSeconds()): Extract<CircuitDecision, { trip: true }> {
  return {
    trip: true,
    kind: 'network',
    cooldownSeconds: DEFAULT_NETWORK_COOLDOWN_SECONDS,
    cooldownUntil: nowSec + DEFAULT_NETWORK_COOLDOWN_SECONDS,
    reason: summarizeReason(502, `network_error: ${message}`),
  };
}

/** 脱敏并截断代理错误摘要（<= 200 字符，严守 ZDR，供 providers.proxy_error 持久化）。 */
export function summarizeProxyError(message: string): string {
  return summarizeReason(null, message);
}

/** 代理自身故障熔断决策：带明确 `proxy_error:` 前缀，与普通上游网络波动清晰区分。 */
export function tripProxyDecision(message: string, nowSec: number = nowSeconds()): Extract<CircuitDecision, { trip: true }> {
  return {
    trip: true,
    kind: 'proxy',
    cooldownSeconds: DEFAULT_PROXY_COOLDOWN_SECONDS,
    cooldownUntil: nowSec + DEFAULT_PROXY_COOLDOWN_SECONDS,
    reason: summarizeReason(502, `proxy_error: ${message}`),
  };
}

export type TransportFailureDecision = {
  isProxy: boolean;
  proxyStage?: ProxyFailureStage;
  errorCode: 'provider_proxy_unreachable' | 'provider_unreachable';
  message: string;
  responseMessage: string;
  decision: Extract<CircuitDecision, { trip: true }>;
  proxyFailure?: { error: string; checkedAt: number };
};

/**
 * 统一分类一次转发面传输层异常：代理阶段错误归因为 `provider_proxy_unreachable` 并标记代理异常，
 * 其余网络错误保持 `provider_unreachable`。
 */
export function tripTransportDecision(error: unknown, nowSec: number = nowSeconds()): TransportFailureDecision {
  const message = error instanceof Error ? error.message : String(error ?? 'unknown_error');
  if (isProxyTunnelError(error)) {
    return {
      isProxy: true,
      proxyStage: error.stage,
      errorCode: 'provider_proxy_unreachable',
      message,
      responseMessage: `上游代理不可达：${message}`,
      decision: tripProxyDecision(message, nowSec),
      proxyFailure: { error: summarizeProxyError(message), checkedAt: nowSec },
    };
  }
  return {
    isProxy: false,
    errorCode: 'provider_unreachable',
    message,
    responseMessage: `Provider 不可达：${message}`,
    decision: tripNetworkDecision(message, nowSec),
  };
}

export function tripPermanentAuthDecision(message: string, nowSec: number = nowSeconds()): Extract<CircuitDecision, { trip: true }> {
  return {
    trip: true,
    kind: 'auth',
    cooldownSeconds: Math.max(DEFAULT_CREDENTIAL_COOLDOWN_SECONDS, PERMANENT_COOLDOWN_UNTIL - nowSec),
    cooldownUntil: PERMANENT_COOLDOWN_UNTIL,
    reason: summarizeReason(401, `auth_invalidated: ${message}`),
  };
}

export function tripCredentialDecision(
  message: string,
  nowSec: number = nowSeconds(),
  options?: { permanent?: boolean },
): Extract<CircuitDecision, { trip: true }> {
  if (options?.permanent === true) {
    return tripPermanentAuthDecision(message, nowSec);
  }
  return {
    trip: true,
    kind: 'auth',
    cooldownSeconds: DEFAULT_CREDENTIAL_COOLDOWN_SECONDS,
    cooldownUntil: nowSec + DEFAULT_CREDENTIAL_COOLDOWN_SECONDS,
    reason: summarizeReason(502, `credential_unavailable: ${message}`),
  };
}
