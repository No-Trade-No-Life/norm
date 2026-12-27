/**
 * 上游代理出口 IP 与多维度画像探测（地区、ASN/运营商、住宅/机房类型、原生/广播、纯净度与风险标志）。
 *
 * 设计边界：
 *   - 仅由管理面显式「检测代理」触发，转发面故障复核绝不调用；
 *   - 任何外部画像源超时、限流或返回异常都静默降级（回退保底源或返回 null），永不把已连通的代理误判为失败。
 */
import type { ProxyTarget } from './proxy';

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
  /** 代理真实出站 IP（IPv4 或 IPv6）。 */
  ip: string;
  /** ISO-3166-1 alpha-2 国家/地区码（如 JP、US、TW）。 */
  country_code: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  /** 自治系统号（如 AS38136）。 */
  asn: string | null;
  /** 运营商或组织名。 */
  org: string | null;
  /** IP 使用类型：residential / isp / mobile / business / hosting 等。 */
  usage_type: string | null;
  /** 原生 / 广播：native / broadcast。 */
  native_type: string | null;
  /** 综合纯净度评分（0–100，越高越纯净）。 */
  purity_score: number | null;
  /** AI 服务适用评分（0–100，越高越不易触发 AI 平台风控）。 */
  ai_score: number | null;
  /** 多维风险与网络属性标记。 */
  flags: ProxyExitFlags | null;
  /** 画像数据来源。 */
  source: ProxyExitSource;
  /** 可跳转查看明细的完整报告链接（如有）。 */
  report_url: string | null;
};

export type ProxyExitViaProxyFn = (args: {
  proxy: ProxyTarget;
  url: string;
  init: { method: string; headers: Record<string, string> };
}) => Promise<Response>;

const IPURE_LOOKUP_URL = 'https://ipure.dev/api/lookup';
const CLOUDFLARE_TRACE_URL = 'https://cloudflare.com/cdn-cgi/trace';
const IPQUERY_BASE_URL = 'https://api.ipquery.io/';
const DEFAULT_EXIT_TIMEOUT_MS = 5_500;
const FALLBACK_IPQUERY_TIMEOUT_MS = 3_500;

function trimText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function clampScore(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function isPlausibleIp(value: string): boolean {
  if (value.length < 3 || value.length > 64) return false;
  return /^[0-9a-fA-F:.]+$/.test(value) && (value.includes('.') || value.includes(':'));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 解析 Cloudflare `/cdn-cgi/trace` 键值对纯文本，提取出口 `ip` 与国家码 `loc`。 */
export function parseCloudflareTrace(text: string): { ip: string; country_code: string | null } | null {
  let ip: string | null = null;
  let loc: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    const val = rawLine.slice(eq + 1).trim();
    if (key === 'ip' && isPlausibleIp(val)) ip = val;
    if (key === 'loc' && /^[A-Za-z]{2}$/.test(val)) loc = val.toUpperCase();
  }
  if (!ip) return null;
  return { ip, country_code: loc };
}

/** 解析 `ipure.dev/api/lookup` 返回的出口 IP 与多维度纯净度画像。 */
export function parseIpureLookup(payload: unknown): ProxyExitIntel | null {
  const root = asRecord(payload);
  if (!root) return null;
  const ip = trimText(root.ip);
  if (!ip || !isPlausibleIp(ip)) return null;

  const geo = asRecord(root.geo);
  const asnObj = asRecord(root.asn);
  const flagsObj = asRecord(root.flags);
  const riskObj = asRecord(root.risk);
  const scenarios = Array.isArray(root.scenarios) ? root.scenarios : [];

  const countryCodeRaw = trimText(geo?.country);
  const countryCode = countryCodeRaw && /^[A-Za-z]{2}$/.test(countryCodeRaw) ? countryCodeRaw.toUpperCase() : null;

  const asnNum = asnObj?.asn;
  const asn =
    typeof asnNum === 'number' && Number.isFinite(asnNum)
      ? `AS${Math.trunc(asnNum)}`
      : trimText(asnNum);

  const usageType = trimText(root.usageType)?.toLowerCase() ?? null;
  const nativeType = trimText(root.nativeType)?.toLowerCase() ?? null;

  let aiScore: number | null = null;
  for (const item of scenarios) {
    const rec = asRecord(item);
    if (rec?.id === 'ai') {
      aiScore = clampScore(rec.score);
      break;
    }
  }

  const flags: ProxyExitFlags | null = flagsObj
    ? {
        is_datacenter: Boolean(flagsObj.isHosting) || usageType === 'hosting',
        is_proxy: Boolean(flagsObj.isProxy),
        is_vpn: Boolean(flagsObj.isVpn),
        is_tor: Boolean(flagsObj.isTor),
        is_mobile: Boolean(flagsObj.isMobile) || usageType === 'mobile',
        is_relay: Boolean(flagsObj.isRelay),
      }
    : null;

  const rawReportUrl = trimText(root.reportUrl);
  const reportUrl =
    rawReportUrl && rawReportUrl.startsWith('https://')
      ? rawReportUrl
      : `https://ipure.dev/ip/${encodeURIComponent(ip)}`;

  return {
    ip,
    country_code: countryCode,
    country: trimText(geo?.countryName),
    region: trimText(geo?.region),
    city: trimText(geo?.city),
    asn,
    org: trimText(asnObj?.org) ?? trimText(asnObj?.name),
    usage_type: usageType,
    native_type: nativeType,
    purity_score: clampScore(riskObj?.purity),
    ai_score: aiScore,
    flags,
    source: 'ipure',
    report_url: reportUrl,
  };
}

/** 解析 `api.ipquery.io/{ip}?format=json` 备选画像响应。 */
export function parseIpqueryLookup(payload: unknown): ProxyExitIntel | null {
  const root = asRecord(payload);
  if (!root) return null;
  const ip = trimText(root.ip);
  if (!ip || !isPlausibleIp(ip)) return null;

  const loc = asRecord(root.location);
  const isp = asRecord(root.isp);
  const risk = asRecord(root.risk);

  const ccRaw = trimText(loc?.country_code);
  const countryCode = ccRaw && /^[A-Za-z]{2}$/.test(ccRaw) ? ccRaw.toUpperCase() : null;

  const isDatacenter = Boolean(risk?.is_datacenter);
  const isMobile = Boolean(risk?.is_mobile);
  const usageType = risk ? (isDatacenter ? 'hosting' : isMobile ? 'mobile' : 'isp') : null;
  const riskScore = clampScore(risk?.risk_score);

  return {
    ip,
    country_code: countryCode,
    country: trimText(loc?.country),
    region: trimText(loc?.state),
    city: trimText(loc?.city),
    asn: trimText(isp?.asn),
    org: trimText(isp?.org) ?? trimText(isp?.isp),
    usage_type: usageType,
    native_type: null,
    purity_score: riskScore === null ? null : Math.max(0, Math.min(100, 100 - riskScore)),
    ai_score: null,
    flags: risk
      ? {
          is_datacenter: isDatacenter,
          is_proxy: Boolean(risk.is_proxy),
          is_vpn: Boolean(risk.is_vpn),
          is_tor: Boolean(risk.is_tor),
          is_mobile: isMobile,
          is_relay: false,
        }
      : null,
    source: 'ipquery',
    report_url: null,
  };
}

/** 从 D1 文本列安全还原已持久化的出口画像，损坏或为空时返回 null。 */
export function parseExitIntelJson(raw: string | null | undefined): ProxyExitIntel | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    const ip = trimText(parsed.ip);
    if (!ip || !isPlausibleIp(ip)) return null;
    const source = parsed.source;
    if (source !== 'ipure' && source !== 'ipquery' && source !== 'cloudflare') return null;
    const flagsRec = asRecord(parsed.flags);
    return {
      ip,
      country_code: trimText(parsed.country_code),
      country: trimText(parsed.country),
      region: trimText(parsed.region),
      city: trimText(parsed.city),
      asn: trimText(parsed.asn),
      org: trimText(parsed.org),
      usage_type: trimText(parsed.usage_type),
      native_type: trimText(parsed.native_type),
      purity_score: clampScore(parsed.purity_score),
      ai_score: clampScore(parsed.ai_score),
      flags: flagsRec
        ? {
            is_datacenter: Boolean(flagsRec.is_datacenter),
            is_proxy: Boolean(flagsRec.is_proxy),
            is_vpn: Boolean(flagsRec.is_vpn),
            is_tor: Boolean(flagsRec.is_tor),
            is_mobile: Boolean(flagsRec.is_mobile),
            is_relay: Boolean(flagsRec.is_relay),
          }
        : null,
      source,
      report_url: trimText(parsed.report_url),
    };
  } catch {
    return null;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('exit_intel_timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readViaProxyJson(
  fetchViaProxyFn: ProxyExitViaProxyFn,
  proxy: ProxyTarget,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const response = await withTimeout(
    fetchViaProxyFn({
      proxy,
      url,
      init: {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'norm-proxy-probe/1.0',
        },
      },
    }),
    timeoutMs,
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  return withTimeout(response.json(), timeoutMs);
}

async function readViaProxyText(
  fetchViaProxyFn: ProxyExitViaProxyFn,
  proxy: ProxyTarget,
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  const response = await withTimeout(
    fetchViaProxyFn({
      proxy,
      url,
      init: {
        method: 'GET',
        headers: {
          'User-Agent': 'norm-proxy-probe/1.0',
        },
      },
    }),
    timeoutMs,
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  return withTimeout(response.text(), timeoutMs);
}

async function lookupIpqueryFallback(
  ip: string,
  directFetch: typeof fetch,
  timeoutMs: number,
): Promise<ProxyExitIntel | null> {
  try {
    const response = await withTimeout(
      directFetch(`${IPQUERY_BASE_URL}${encodeURIComponent(ip)}?format=json`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'norm-proxy-probe/1.0',
        },
      }),
      timeoutMs,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const json = await withTimeout(response.json(), timeoutMs);
    return parseIpqueryLookup(json);
  } catch {
    return null;
  }
}

/**
 * 经由已验证连通的代理出站探测真实出口 IP 与多维度画像：
 *   1. 并行经代理查询 `ipure.dev/api/lookup`（一站式拿出口 IP + 地区 + ASN + 类型 + 纯净度/AI 分）
 *      与 `cloudflare.com/cdn-cgi/trace`（极速保底拿真实出口 IP + 国家码）；
 *   2. 若主画像源失败但已拿到出口 IP，则由边缘直连 `api.ipquery.io/{ip}` 补齐地区、ASN 与风险维度；
 *   3. 若所有画像源均失败但拿到了出口 IP，退回仅含 IP 与国家码的最小结构；全部失败返回 `null`。
 */
export async function inspectProxyExit({
  proxy,
  fetchViaProxyFn,
  directFetch = fetch,
  timeoutMs = DEFAULT_EXIT_TIMEOUT_MS,
}: {
  proxy: ProxyTarget;
  fetchViaProxyFn: ProxyExitViaProxyFn;
  directFetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<ProxyExitIntel | null> {
  const [ipureResult, traceResult] = await Promise.allSettled([
    readViaProxyJson(fetchViaProxyFn, proxy, IPURE_LOOKUP_URL, timeoutMs).then(parseIpureLookup),
    readViaProxyText(fetchViaProxyFn, proxy, CLOUDFLARE_TRACE_URL, Math.min(timeoutMs, 3_500)).then((text) =>
      text ? parseCloudflareTrace(text) : null,
    ),
  ]);

  const ipure = ipureResult.status === 'fulfilled' ? ipureResult.value : null;
  const trace = traceResult.status === 'fulfilled' ? traceResult.value : null;

  if (ipure) {
    return {
      ...ipure,
      country_code: ipure.country_code ?? trace?.country_code ?? null,
    };
  }

  if (!trace) return null;

  const ipquery = await lookupIpqueryFallback(
    trace.ip,
    directFetch,
    Math.min(timeoutMs, FALLBACK_IPQUERY_TIMEOUT_MS),
  );
  if (ipquery) {
    return {
      ...ipquery,
      country_code: ipquery.country_code ?? trace.country_code,
    };
  }

  return {
    ip: trace.ip,
    country_code: trace.country_code,
    country: null,
    region: null,
    city: null,
    asn: null,
    org: null,
    usage_type: null,
    native_type: null,
    purity_score: null,
    ai_score: null,
    flags: null,
    source: 'cloudflare',
    report_url: null,
  };
}
