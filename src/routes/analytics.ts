import { Hono, type Context } from 'hono';
import { AE_DATASET_NAME } from '../analytics';
import type { Identity } from '../auth';
import type { Env } from '../env';
import { fail } from '../http';
import { logError } from '../log';

/**
 * Analytics Engine 只读查询路由（基于 Cloudflare Analytics SQL Workers Binding）。
 *
 * 定位与原则：
 *   - 直接调用 `env.ANALYTICS_SQL.query({ query, params })`，由 Worker 绑定自动限定当前
 *     Cloudflare 账户，无需 CF API Token 或 Account ID；
 *   - 所有语句在服务端固定模板 + 参数绑定，绝不接受前端传入任意 SQL；
 *   - 统一 SQL API 已对 `COUNT / SUM / AVG / countIf / sumIf / avgIf` 自动应用自适应采样权重，
 *     仅 `quantileWeighted` 显式传 `"sampleInterval"`；
 *   - 个人消费侧强制 `index1 = $address`；卖方供给侧强制 `blob3 = $address AND index1 != $address`；
 *   - 全站公开侧绝不查询或返回 `index1 / blob1..4`，且走 `caches.default`（180s）共享边缘缓存，
 *     把全站读放大压到每 colo 每 3 分钟 1 次查询。
 */

const AE_TABLE = `events.analyticsEngine."${AE_DATASET_NAME}"`;
const PUBLIC_CACHE_TTL_SECONDS = 180;
const MODEL_VOLUMES_CACHE_PATH = "/__cache/model-volumes-30d";

export type AnalyticsWindow = '24h' | '7d' | '30d' | '90d';
export type PublicAnalyticsWindow = '7d' | '30d';
export type BreakdownDimension = 'model' | 'consumer' | 'provider' | 'kind';

type WindowSpec = {
  window: AnalyticsWindow;
  ms: number;
  bucketExpr: string;
  bucketLabel: '1h' | '6h' | '1d';
};

const WINDOW_SPECS: Record<AnalyticsWindow, WindowSpec> = {
  '24h': {
    window: '24h',
    ms: 24 * 3_600_000,
    bucketExpr: 'toStartOfHour(timestamp)',
    bucketLabel: '1h',
  },
  '7d': {
    window: '7d',
    ms: 7 * 86_400_000,
    bucketExpr: "toStartOfInterval(timestamp, INTERVAL '6' HOUR)",
    bucketLabel: '6h',
  },
  '30d': {
    window: '30d',
    ms: 30 * 86_400_000,
    bucketExpr: 'toStartOfDay(timestamp)',
    bucketLabel: '1d',
  },
  '90d': {
    window: '90d',
    ms: 90 * 86_400_000,
    bucketExpr: 'toStartOfDay(timestamp)',
    bucketLabel: '1d',
  },
};

const BREAKDOWN_COLUMN: Record<BreakdownDimension, string> = {
  model: 'blob6',
  consumer: 'blob4',
  provider: 'blob2',
  kind: 'blob8',
};

function parseWindow(raw: string | undefined, fallback: AnalyticsWindow = '7d'): WindowSpec {
  if (raw && raw in WINDOW_SPECS) return WINDOW_SPECS[raw as AnalyticsWindow];
  return WINDOW_SPECS[fallback];
}

function parsePublicWindow(raw: string | undefined): WindowSpec {
  if (raw === '30d') return WINDOW_SPECS['30d'];
  return WINDOW_SPECS['7d'];
}

function parseDimension(raw: string | undefined): BreakdownDimension {
  if (raw === 'consumer' || raw === 'provider' || raw === 'kind') return raw;
  return 'model';
}

function windowStartIso(spec: WindowSpec): string {
  return new Date(Date.now() - spec.ms).toISOString();
}

function cleanFilter(raw: string | undefined, maxLen = 160): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) fail(400, 'invalid_filter', '筛选条件过长');
  return trimmed;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function tpsOf(tokens: number, ms: number): number | null {
  return ms > 0 && tokens > 0 ? Math.round((tokens / ms) * 10_000) / 10 : null;
}

/** 把 ClickHouse 返回的时间桶（如 `2026-12-06 14:00:00` 或 ISO 串）规范为 UTC ISO 串。 */
export function normalizeBucket(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)) {
    return `${text.replace(' ', 'T')}Z`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return `${text}T00:00:00Z`;
  }
  return text;
}

function isMissingDatasetError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /unknown table|does not exist|dataset.*not found|table.*not found/i.test(msg);
}

/**
 * 执行单条 Analytics SQL 查询：
 *   - 遇到 `retryable === true` 时做一次短暂退避重试；
 *   - 数据集尚未产生首个点位时返回空数组，避免新部署直接报 502。
 */
async function runSql<T extends Record<string, unknown>>(
  binding: AnalyticsSQLBinding,
  query: string,
  params?: Readonly<Record<string, AnalyticsSQLParameter>>,
): Promise<T[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await binding.query<T>(params ? { query, params } : { query });
      return Array.isArray(res.data) ? res.data : [];
    } catch (error) {
      if (isMissingDatasetError(error)) return [];
      const retryable = Boolean((error as { retryable?: unknown })?.retryable);
      if (retryable && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      logError('analytics_sql_error', error, { attempt });
      fail(502, 'analytics_query_failed', '分析查询暂时不可用，请稍后重试');
    }
  }
  return [];
}

/**
 * 公开分析端点的边缘缓存封装：
 *   - 仅当 `ANALYTICS_SQL` 已绑定时写入缓存（避免未绑定态被缓存）；
 *   - 使用规范化的缓存键，防止无关查询参数穿透缓存。
 */
async function cachedPublic<T>(
  c: Context<{ Bindings: Env }>,
  canonicalPath: string,
  compute: () => Promise<T>,
): Promise<Response> {
  if (!c.env.ANALYTICS_SQL) {
    return c.json({ enabled: false }, 200, { 'Cache-Control': 'no-store' });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(new URL(canonicalPath, c.req.url).toString());
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const payload = await compute();
  const response = c.json(payload, 200, {
    'Cache-Control': `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}`,
  });
  if (cache) {
    c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

/* ── 1. 管理面：个人消费分析 & 卖方供给分析（Ed25519 签名鉴权） ──────────────── */

export const analyticsSignedRoutes = new Hono<{
  Bindings: Env;
  Variables: { principal: Identity };
}>();

/**
 * 图表 1 & 图表 3：个人消费走势（费用/Token/多模态 + 延迟分位 + 端到端 TPS）。
 * GET /api/v1/analytics/usage/series?window=24h|7d|30d|90d&model=&consumer_id=&provider_id=
 */
analyticsSignedRoutes.get('/usage/series', async (c) => {
  const sql = c.env.ANALYTICS_SQL;
  const spec = parseWindow(c.req.query('window'), '7d');
  if (!sql) {
    return c.json({ enabled: false, window: spec.window, bucket: spec.bucketLabel, series: [] });
  }

  const address = c.get('principal').address;
  const start = windowStartIso(spec);
  const model = cleanFilter(c.req.query('model'));
  const consumerId = cleanFilter(c.req.query('consumer_id'));
  const providerId = cleanFilter(c.req.query('provider_id'));

  const params: Record<string, AnalyticsSQLParameter> = { address, start };
  const filters: string[] = ['index1 = $address', 'timestamp >= $start'];
  if (model) {
    filters.push('blob6 = $model');
    params.model = model;
  }
  if (consumerId) {
    filters.push('blob4 = $consumer_id');
    params.consumer_id = consumerId;
  }
  if (providerId) {
    filters.push('blob2 = $provider_id');
    params.provider_id = providerId;
  }
  const where = filters.join(' AND ');

  type SeriesRow = {
    bucket: unknown;
    requests: unknown;
    ok_requests: unknown;
    gas_billed_nanos: unknown;
    token_billed_nanos: unknown;
    owned_token_nanos: unknown;
    market_token_nanos: unknown;
    input_tokens: unknown;
    cached_tokens: unknown;
    output_tokens: unknown;
    audio_ms: unknown;
    audio_characters: unknown;
    image_count: unknown;
    image_pixels: unknown;
    search_requests: unknown;
    decision_requests: unknown;
    embedding_requests: unknown;
    video_requests: unknown;
    p50_latency_ms: unknown;
    p95_latency_ms: unknown;
    tps_tokens: unknown;
    tps_ms: unknown;
    traffic_bytes: unknown;
    traffic_measured_requests: unknown;
  };
  type TtftRow = {
    bucket: unknown;
    streamed_requests: unknown;
    p50_ttft_ms: unknown;
    p95_ttft_ms: unknown;
  };

  const [mainRows, ttftRows] = await Promise.all([
    runSql<SeriesRow>(
      sql,
      `SELECT
         ${spec.bucketExpr} AS bucket,
         COUNT(*) AS requests,
         countIf(blob7 = 'ok') AS ok_requests,
         SUM(double13) AS gas_billed_nanos,
         SUM(double15) AS token_billed_nanos,
         sumIf(double15, blob11 = 'owned') AS owned_token_nanos,
         sumIf(double15, blob11 != 'owned') AS market_token_nanos,
         SUM(double5) AS input_tokens,
         SUM(double6) AS cached_tokens,
         SUM(double7) AS output_tokens,
         SUM(double8) AS audio_ms,
         SUM(double9) AS audio_characters,
         SUM(double10) AS image_count,
         SUM(double11) AS image_pixels,
         countIf(blob8 = 'search') AS search_requests,
         countIf(blob8 = 'decision') AS decision_requests,
         countIf(blob8 = 'embedding') AS embedding_requests,
         countIf(blob8 = 'video') AS video_requests,
         quantileWeighted(0.50, double2, "sampleInterval") AS p50_latency_ms,
         quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms,
         sumIf(double7, double7 > 0) AS tps_tokens,
         sumIf(double2, double7 > 0) AS tps_ms,
         SUM(double20) AS traffic_bytes,
         countIf(double20 > 0) AS traffic_measured_requests
       FROM ${AE_TABLE}
       WHERE ${where}
       GROUP BY bucket
       ORDER BY bucket ASC`,
      params,
    ),
    runSql<TtftRow>(
      sql,
      `SELECT
         ${spec.bucketExpr} AS bucket,
         COUNT(*) AS streamed_requests,
         quantileWeighted(0.50, double3, "sampleInterval") AS p50_ttft_ms,
         quantileWeighted(0.95, double3, "sampleInterval") AS p95_ttft_ms
       FROM ${AE_TABLE}
       WHERE ${where} AND double4 = 1 AND blob7 = 'ok'
       GROUP BY bucket
       ORDER BY bucket ASC`,
      params,
    ),
  ]);

  const ttftByBucket = new Map<string, { streamed: number; p50: number | null; p95: number | null }>();
  for (const row of ttftRows) {
    ttftByBucket.set(normalizeBucket(row.bucket), {
      streamed: Math.round(num(row.streamed_requests)),
      p50: optInt(row.p50_ttft_ms),
      p95: optInt(row.p95_ttft_ms),
    });
  }

  const series = mainRows.map((row) => {
    const bucket = normalizeBucket(row.bucket);
    const ttft = ttftByBucket.get(bucket);
    const requests = Math.round(num(row.requests));
    const okRequests = Math.round(num(row.ok_requests));
    const inputTokens = Math.round(num(row.input_tokens));
    const cachedTokens = Math.round(num(row.cached_tokens));
    const tpsTokens = num(row.tps_tokens);
    const tpsMs = num(row.tps_ms);
    return {
      bucket,
      requests,
      ok_requests: okRequests,
      error_requests: Math.max(0, requests - okRequests),
      gas_billed_nanos: Math.round(num(row.gas_billed_nanos)),
      token_billed_nanos: Math.round(num(row.token_billed_nanos)),
      owned_token_nanos: Math.round(num(row.owned_token_nanos)),
      market_token_nanos: Math.round(num(row.market_token_nanos)),
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      output_tokens: Math.round(num(row.output_tokens)),
      cache_hit_rate: inputTokens > 0 ? Math.min(1, cachedTokens / inputTokens) : null,
      audio_ms: Math.round(num(row.audio_ms)),
      audio_characters: Math.round(num(row.audio_characters)),
      image_count: Math.round(num(row.image_count)),
      image_pixels: Math.round(num(row.image_pixels)),
      search_requests: Math.round(num(row.search_requests)),
      decision_requests: Math.round(num(row.decision_requests)),
      embedding_requests: Math.round(num(row.embedding_requests)),
      video_requests: Math.round(num(row.video_requests)),
      p50_latency_ms: optInt(row.p50_latency_ms),
      p95_latency_ms: optInt(row.p95_latency_ms),
      streamed_requests: ttft?.streamed ?? 0,
      p50_ttft_ms: ttft?.p50 ?? null,
      p95_ttft_ms: ttft?.p95 ?? null,
      tps: tpsOf(tpsTokens, tpsMs),
      traffic_bytes: Math.round(num(row.traffic_bytes)),
      traffic_measured_requests: Math.round(num(row.traffic_measured_requests)),
    };
  });

  return c.json({
    enabled: true,
    window: spec.window,
    bucket: spec.bucketLabel,
    series,
  });
});

/**
 * 图表 2：消费归因拆解（按模型 / 消费者密钥 / 上游 / 能力类别）。
 * GET /api/v1/analytics/usage/breakdown?window=24h|7d|30d|90d&by=model|consumer|provider|kind
 */
analyticsSignedRoutes.get('/usage/breakdown', async (c) => {
  const sql = c.env.ANALYTICS_SQL;
  const spec = parseWindow(c.req.query('window'), '7d');
  const by = parseDimension(c.req.query('by'));
  if (!sql) {
    return c.json({ enabled: false, window: spec.window, by, items: [] });
  }

  const address = c.get('principal').address;
  const start = windowStartIso(spec);
  const col = BREAKDOWN_COLUMN[by];

  type BreakdownRow = {
    key: unknown;
    requests: unknown;
    ok_requests: unknown;
    gas_billed_nanos: unknown;
    token_billed_nanos: unknown;
    owned_token_nanos: unknown;
    market_token_nanos: unknown;
    input_tokens: unknown;
    cached_tokens: unknown;
    output_tokens: unknown;
    p50_latency_ms: unknown;
    p95_latency_ms: unknown;
    tps_tokens: unknown;
    tps_ms: unknown;
    traffic_bytes: unknown;
    traffic_measured_requests: unknown;
  };

  const rows = await runSql<BreakdownRow>(
    sql,
    `SELECT
       ${col} AS key,
       COUNT(*) AS requests,
       countIf(blob7 = 'ok') AS ok_requests,
       SUM(double13) AS gas_billed_nanos,
       SUM(double15) AS token_billed_nanos,
       sumIf(double15, blob11 = 'owned') AS owned_token_nanos,
       sumIf(double15, blob11 != 'owned') AS market_token_nanos,
       SUM(double5) AS input_tokens,
       SUM(double6) AS cached_tokens,
       SUM(double7) AS output_tokens,
       quantileWeighted(0.50, double2, "sampleInterval") AS p50_latency_ms,
       quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms,
       sumIf(double7, double7 > 0) AS tps_tokens,
       sumIf(double2, double7 > 0) AS tps_ms,
       SUM(double20) AS traffic_bytes,
       countIf(double20 > 0) AS traffic_measured_requests
     FROM ${AE_TABLE}
     WHERE index1 = $address AND timestamp >= $start
     GROUP BY key
     ORDER BY (SUM(double13) + SUM(double15)) DESC, requests DESC
     LIMIT 30`,
    { address, start },
  );

  const items = rows.map((row) => {
    const requests = Math.round(num(row.requests));
    const okRequests = Math.round(num(row.ok_requests));
    const inputTokens = Math.round(num(row.input_tokens));
    const cachedTokens = Math.round(num(row.cached_tokens));
    const gas = Math.round(num(row.gas_billed_nanos));
    const token = Math.round(num(row.token_billed_nanos));
    return {
      key: String(row.key ?? ''),
      requests,
      ok_requests: okRequests,
      success_rate: requests > 0 ? okRequests / requests : 1,
      gas_billed_nanos: gas,
      token_billed_nanos: token,
      total_billed_nanos: gas + token,
      owned_token_nanos: Math.round(num(row.owned_token_nanos)),
      market_token_nanos: Math.round(num(row.market_token_nanos)),
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      output_tokens: Math.round(num(row.output_tokens)),
      cache_hit_rate: inputTokens > 0 ? Math.min(1, cachedTokens / inputTokens) : null,
      p50_latency_ms: optInt(row.p50_latency_ms),
      p95_latency_ms: optInt(row.p95_latency_ms),
      tps: tpsOf(num(row.tps_tokens), num(row.tps_ms)),
      traffic_bytes: Math.round(num(row.traffic_bytes)),
      traffic_measured_requests: Math.round(num(row.traffic_measured_requests)),
    };
  });

  return c.json({ enabled: true, window: spec.window, by, items });
});

/**
 * 图表 4：稳定性与异常诊断（按时间错误码堆叠 + 上游×模型稳定性散点）。
 * GET /api/v1/analytics/usage/stability?window=24h|7d|30d|90d
 */
analyticsSignedRoutes.get('/usage/stability', async (c) => {
  const sql = c.env.ANALYTICS_SQL;
  const spec = parseWindow(c.req.query('window'), '7d');
  if (!sql) {
    return c.json({ enabled: false, window: spec.window, bucket: spec.bucketLabel, error_series: [], scatter: [] });
  }

  const address = c.get('principal').address;
  const start = windowStartIso(spec);

  type ErrorSeriesRow = {
    bucket: unknown;
    requests: unknown;
    err_429: unknown;
    err_5xx: unknown;
    err_4xx: unknown;
    err_network: unknown;
    err_other: unknown;
    retried_requests: unknown;
  };
  type ScatterRow = {
    provider_id: unknown;
    host: unknown;
    model: unknown;
    requests: unknown;
    ok_requests: unknown;
    err_429: unknown;
    retried_requests: unknown;
    p95_latency_ms: unknown;
  };
  type ScatterTtftRow = {
    provider_id: unknown;
    host: unknown;
    model: unknown;
    p95_ttft_ms: unknown;
  };

  const [errorRows, scatterRows, scatterTtftRows] = await Promise.all([
    runSql<ErrorSeriesRow>(
      sql,
      `SELECT
         ${spec.bucketExpr} AS bucket,
         COUNT(*) AS requests,
         countIf(blob7 != 'ok' AND double1 = 429) AS err_429,
         countIf(blob7 != 'ok' AND double1 >= 500) AS err_5xx,
         countIf(blob7 != 'ok' AND double1 >= 400 AND double1 < 500 AND double1 != 429) AS err_4xx,
         countIf(blob7 != 'ok' AND double1 = 0) AS err_network,
         countIf(blob7 != 'ok' AND double1 > 0 AND double1 < 400) AS err_other,
         countIf(double17 >= 2) AS retried_requests
       FROM ${AE_TABLE}
       WHERE index1 = $address AND timestamp >= $start
       GROUP BY bucket
       ORDER BY bucket ASC`,
      { address, start },
    ),
    runSql<ScatterRow>(
      sql,
      `SELECT
         blob2 AS provider_id,
         blob5 AS host,
         blob6 AS model,
         COUNT(*) AS requests,
         countIf(blob7 = 'ok') AS ok_requests,
         countIf(blob7 != 'ok' AND double1 = 429) AS err_429,
         countIf(double17 >= 2) AS retried_requests,
         quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms
       FROM ${AE_TABLE}
       WHERE index1 = $address AND timestamp >= $start
       GROUP BY provider_id, host, model
       ORDER BY requests DESC
       LIMIT 40`,
      { address, start },
    ),
    runSql<ScatterTtftRow>(
      sql,
      `SELECT
         blob2 AS provider_id,
         blob5 AS host,
         blob6 AS model,
         quantileWeighted(0.95, double3, "sampleInterval") AS p95_ttft_ms
       FROM ${AE_TABLE}
       WHERE index1 = $address AND timestamp >= $start AND double4 = 1 AND blob7 = 'ok'
       GROUP BY provider_id, host, model
       ORDER BY COUNT(*) DESC
       LIMIT 80`,
      { address, start },
    ),
  ]);

  const ttftMap = new Map<string, number | null>();
  for (const row of scatterTtftRows) {
    const k = `${String(row.provider_id ?? '')}\0${String(row.host ?? '')}\0${String(row.model ?? '')}`;
    ttftMap.set(k, optInt(row.p95_ttft_ms));
  }

  return c.json({
    enabled: true,
    window: spec.window,
    bucket: spec.bucketLabel,
    error_series: errorRows.map((row) => ({
      bucket: normalizeBucket(row.bucket),
      requests: Math.round(num(row.requests)),
      err_429: Math.round(num(row.err_429)),
      err_5xx: Math.round(num(row.err_5xx)),
      err_4xx: Math.round(num(row.err_4xx)),
      err_network: Math.round(num(row.err_network)),
      err_other: Math.round(num(row.err_other)),
      retried_requests: Math.round(num(row.retried_requests)),
    })),
    scatter: scatterRows.map((row) => {
      const providerId = String(row.provider_id ?? '');
      const host = String(row.host ?? '');
      const model = String(row.model ?? '');
      const requests = Math.round(num(row.requests));
      const okRequests = Math.round(num(row.ok_requests));
      const retried = Math.round(num(row.retried_requests));
      return {
        provider_id: providerId,
        host,
        model,
        requests,
        ok_requests: okRequests,
        success_rate: requests > 0 ? okRequests / requests : 1,
        err_429: Math.round(num(row.err_429)),
        retry_rate: requests > 0 ? retried / requests : 0,
        p95_latency_ms: optInt(row.p95_latency_ms),
        p95_ttft_ms: ttftMap.get(`${providerId}\0${host}\0${model}`) ?? null,
      };
    }),
  });
});

/**
 * 图表 5 & 个人方言→协议矩阵：缓存亲和效果与跨方言桥接对比。
 * GET /api/v1/analytics/usage/efficiency?window=24h|7d|30d|90d
 */
analyticsSignedRoutes.get('/usage/efficiency', async (c) => {
  const sql = c.env.ANALYTICS_SQL;
  const spec = parseWindow(c.req.query('window'), '30d');
  if (!sql) {
    return c.json({ enabled: false, window: spec.window, sticky_cache: [], bridge_matrix: [] });
  }

  const address = c.get('principal').address;
  const start = windowStartIso(spec);

  type StickyRow = {
    model: unknown;
    protocol: unknown;
    sticky: unknown;
    requests: unknown;
    input_tokens: unknown;
    cached_tokens: unknown;
  };
  type BridgeRow = {
    dialect: unknown;
    protocol: unknown;
    bridged: unknown;
    requests: unknown;
    ok_requests: unknown;
    p50_latency_ms: unknown;
    p95_latency_ms: unknown;
  };

  const [stickyRows, bridgeRows] = await Promise.all([
    runSql<StickyRow>(
      sql,
      `SELECT
         blob6 AS model,
         blob10 AS protocol,
         blob14 AS sticky,
         COUNT(*) AS requests,
         SUM(double5) AS input_tokens,
         SUM(double6) AS cached_tokens
       FROM ${AE_TABLE}
       WHERE index1 = $address AND timestamp >= $start AND blob8 = 'chat' AND double5 > 0
       GROUP BY model, protocol, sticky
       ORDER BY requests DESC
       LIMIT 40`,
      { address, start },
    ),
    runSql<BridgeRow>(
      sql,
      `SELECT
         blob9 AS dialect,
         blob10 AS protocol,
         blob13 AS bridged,
         COUNT(*) AS requests,
         countIf(blob7 = 'ok') AS ok_requests,
         quantileWeighted(0.50, double2, "sampleInterval") AS p50_latency_ms,
         quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms
       FROM ${AE_TABLE}
       WHERE index1 = $address AND timestamp >= $start
       GROUP BY dialect, protocol, bridged
       ORDER BY requests DESC
       LIMIT 40`,
      { address, start },
    ),
  ]);

  // 合并同一 model×protocol 下的 sticky=1 与 sticky=0 便于左右柱状对比。
  const stickyMap = new Map<
    string,
    {
      model: string;
      protocol: string;
      sticky_requests: number;
      sticky_input: number;
      sticky_cached: number;
      non_sticky_requests: number;
      non_sticky_input: number;
      non_sticky_cached: number;
    }
  >();
  for (const row of stickyRows) {
    const model = String(row.model ?? '');
    const protocol = String(row.protocol ?? '');
    const key = `${model}\0${protocol}`;
    let entry = stickyMap.get(key);
    if (!entry) {
      entry = {
        model,
        protocol,
        sticky_requests: 0,
        sticky_input: 0,
        sticky_cached: 0,
        non_sticky_requests: 0,
        non_sticky_input: 0,
        non_sticky_cached: 0,
      };
      stickyMap.set(key, entry);
    }
    const reqs = Math.round(num(row.requests));
    const inp = Math.round(num(row.input_tokens));
    const cached = Math.round(num(row.cached_tokens));
    if (String(row.sticky ?? '') === '1') {
      entry.sticky_requests += reqs;
      entry.sticky_input += inp;
      entry.sticky_cached += cached;
    } else {
      entry.non_sticky_requests += reqs;
      entry.non_sticky_input += inp;
      entry.non_sticky_cached += cached;
    }
  }

  const sticky_cache = [...stickyMap.values()]
    .sort((a, b) => b.sticky_requests + b.non_sticky_requests - (a.sticky_requests + a.non_sticky_requests))
    .slice(0, 12)
    .map((entry) => ({
      model: entry.model,
      protocol: entry.protocol,
      sticky_requests: entry.sticky_requests,
      sticky_cache_rate: entry.sticky_input > 0 ? Math.min(1, entry.sticky_cached / entry.sticky_input) : null,
      non_sticky_requests: entry.non_sticky_requests,
      non_sticky_cache_rate:
        entry.non_sticky_input > 0 ? Math.min(1, entry.non_sticky_cached / entry.non_sticky_input) : null,
    }));

  const bridge_matrix = bridgeRows.map((row) => {
    const requests = Math.round(num(row.requests));
    const okRequests = Math.round(num(row.ok_requests));
    return {
      dialect: String(row.dialect ?? ''),
      protocol: String(row.protocol ?? ''),
      bridged: String(row.bridged ?? '') === '1',
      requests,
      ok_requests: okRequests,
      success_rate: requests > 0 ? okRequests / requests : 1,
      p50_latency_ms: optInt(row.p50_latency_ms),
      p95_latency_ms: optInt(row.p95_latency_ms),
    };
  });

  return c.json({ enabled: true, window: spec.window, sticky_cache, bridge_matrix });
});

/**
 * 图表 6 & 图表 7：卖方供给收益走势与上游健康度矩阵。
 * 强制 `blob3 = $address AND index1 != $address`（剔除自转自，且不返回买方地址）。
 * GET /api/v1/analytics/earnings?window=24h|7d|30d|90d
 */
analyticsSignedRoutes.get('/earnings', async (c) => {
  const sql = c.env.ANALYTICS_SQL;
  const spec = parseWindow(c.req.query('window'), '30d');
  if (!sql) {
    return c.json({ enabled: false, window: spec.window, bucket: spec.bucketLabel, series: [], matrix: [] });
  }

  const address = c.get('principal').address;
  const start = windowStartIso(spec);

  type SellerSeriesRow = {
    bucket: unknown;
    requests: unknown;
    ok_requests: unknown;
    earned_nanos: unknown;
    input_tokens: unknown;
    output_tokens: unknown;
  };
  type SellerMatrixRow = {
    provider_id: unknown;
    host: unknown;
    model: unknown;
    requests: unknown;
    ok_requests: unknown;
    err_429: unknown;
    earned_nanos: unknown;
    input_tokens: unknown;
    output_tokens: unknown;
    p95_latency_ms: unknown;
    avg_rate_bps: unknown;
    rate_samples: unknown;
  };
  type SellerTtftRow = {
    provider_id: unknown;
    model: unknown;
    p95_ttft_ms: unknown;
  };

  const [seriesRows, matrixRows, ttftRows] = await Promise.all([
    runSql<SellerSeriesRow>(
      sql,
      `SELECT
         ${spec.bucketExpr} AS bucket,
         COUNT(*) AS requests,
         countIf(blob7 = 'ok') AS ok_requests,
         SUM(double15) AS earned_nanos,
         SUM(double5) AS input_tokens,
         SUM(double7) AS output_tokens
       FROM ${AE_TABLE}
       WHERE blob3 = $address AND index1 != $address AND timestamp >= $start
       GROUP BY bucket
       ORDER BY bucket ASC`,
      { address, start },
    ),
    runSql<SellerMatrixRow>(
      sql,
      `SELECT
         blob2 AS provider_id,
         blob5 AS host,
         blob6 AS model,
         COUNT(*) AS requests,
         countIf(blob7 = 'ok') AS ok_requests,
         countIf(blob7 != 'ok' AND double1 = 429) AS err_429,
         SUM(double15) AS earned_nanos,
         SUM(double5) AS input_tokens,
         SUM(double7) AS output_tokens,
         quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms,
         avgIf(double18, double18 > 0) AS avg_rate_bps,
         countIf(double18 > 0) AS rate_samples
       FROM ${AE_TABLE}
       WHERE blob3 = $address AND index1 != $address AND timestamp >= $start
       GROUP BY provider_id, host, model
       ORDER BY earned_nanos DESC, requests DESC
       LIMIT 40`,
      { address, start },
    ),
    runSql<SellerTtftRow>(
      sql,
      `SELECT
         blob2 AS provider_id,
         blob6 AS model,
         quantileWeighted(0.95, double3, "sampleInterval") AS p95_ttft_ms
       FROM ${AE_TABLE}
       WHERE blob3 = $address AND index1 != $address AND timestamp >= $start AND double4 = 1 AND blob7 = 'ok'
       GROUP BY provider_id, model
       ORDER BY COUNT(*) DESC
       LIMIT 80`,
      { address, start },
    ),
  ]);

  const ttftMap = new Map<string, number | null>();
  for (const row of ttftRows) {
    ttftMap.set(`${String(row.provider_id ?? '')}\0${String(row.model ?? '')}`, optInt(row.p95_ttft_ms));
  }

  return c.json({
    enabled: true,
    window: spec.window,
    bucket: spec.bucketLabel,
    series: seriesRows.map((row) => ({
      bucket: normalizeBucket(row.bucket),
      requests: Math.round(num(row.requests)),
      ok_requests: Math.round(num(row.ok_requests)),
      earned_nanos: Math.round(num(row.earned_nanos)),
      input_tokens: Math.round(num(row.input_tokens)),
      output_tokens: Math.round(num(row.output_tokens)),
    })),
    matrix: matrixRows.map((row) => {
      const providerId = String(row.provider_id ?? '');
      const model = String(row.model ?? '');
      const requests = Math.round(num(row.requests));
      const okRequests = Math.round(num(row.ok_requests));
      const err429 = Math.round(num(row.err_429));
      const rateSamples = Math.round(num(row.rate_samples));
      return {
        provider_id: providerId,
        host: String(row.host ?? ''),
        model,
        requests,
        ok_requests: okRequests,
        success_rate: requests > 0 ? okRequests / requests : 1,
        rate_429: requests > 0 ? err429 / requests : 0,
        earned_nanos: Math.round(num(row.earned_nanos)),
        input_tokens: Math.round(num(row.input_tokens)),
        output_tokens: Math.round(num(row.output_tokens)),
        p95_latency_ms: optInt(row.p95_latency_ms),
        p95_ttft_ms: ttftMap.get(`${providerId}\0${model}`) ?? null,
        avg_rate_bps: rateSamples > 0 ? optInt(row.avg_rate_bps) : null,
      };
    }),
  });
});

/* ── 2. 公开面：全站透明看板（匿名可读，边缘缓存 180s，绝不暴露个人/凭证标识） ── */

export const analyticsPublicRoutes = new Hono<{ Bindings: Env }>();

/**
 * 图表 8：全站主机实时 SLA 口碑（供 `/provenance` 懒加载）。
 * GET /api/v1/analytics/public/hosts?window=7d|30d
 */
analyticsPublicRoutes.get('/hosts', async (c) => {
  const spec = parsePublicWindow(c.req.query('window'));
  return cachedPublic(c, `/api/v1/analytics/public/hosts?window=${spec.window}`, async () => {
    const sql = c.env.ANALYTICS_SQL!;
    const start = windowStartIso(spec);

    type HostRow = {
      host: unknown;
      requests: unknown;
      ok_requests: unknown;
      err_429: unknown;
      err_5xx: unknown;
      p50_latency_ms: unknown;
      p95_latency_ms: unknown;
      tps_tokens: unknown;
      tps_ms: unknown;
    };
    type HostTtftRow = {
      host: unknown;
      streamed_requests: unknown;
      p50_ttft_ms: unknown;
      p95_ttft_ms: unknown;
    };
    type HostSparkRow = {
      bucket: unknown;
      host: unknown;
      requests: unknown;
    };

    const [hostRows, ttftRows, sparkRows] = await Promise.all([
      runSql<HostRow>(
        sql,
        `SELECT
           blob5 AS host,
           COUNT(*) AS requests,
           countIf(blob7 = 'ok') AS ok_requests,
           countIf(blob7 != 'ok' AND double1 = 429) AS err_429,
           countIf(blob7 != 'ok' AND double1 >= 500) AS err_5xx,
           quantileWeighted(0.50, double2, "sampleInterval") AS p50_latency_ms,
           quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms,
           sumIf(double7, double7 > 0) AS tps_tokens,
           sumIf(double2, double7 > 0) AS tps_ms
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob5 != ''
         GROUP BY host
         ORDER BY requests DESC
         LIMIT 60`,
        { start },
      ),
      runSql<HostTtftRow>(
        sql,
        `SELECT
           blob5 AS host,
           COUNT(*) AS streamed_requests,
           quantileWeighted(0.50, double3, "sampleInterval") AS p50_ttft_ms,
           quantileWeighted(0.95, double3, "sampleInterval") AS p95_ttft_ms
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob5 != '' AND double4 = 1 AND blob7 = 'ok'
         GROUP BY host
         ORDER BY streamed_requests DESC
         LIMIT 60`,
        { start },
      ),
      runSql<HostSparkRow>(
        sql,
        `SELECT
           toStartOfDay(timestamp) AS bucket,
           blob5 AS host,
           COUNT(*) AS requests
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob5 != ''
         GROUP BY bucket, host
         ORDER BY bucket ASC`,
        { start },
      ),
    ]);

    const ttftByHost = new Map<string, { streamed: number; p50: number | null; p95: number | null }>();
    for (const row of ttftRows) {
      ttftByHost.set(String(row.host ?? ''), {
        streamed: Math.round(num(row.streamed_requests)),
        p50: optInt(row.p50_ttft_ms),
        p95: optInt(row.p95_ttft_ms),
      });
    }

    const sparkByHost = new Map<string, Array<{ bucket: string; requests: number }>>();
    for (const row of sparkRows) {
      const host = String(row.host ?? '');
      let arr = sparkByHost.get(host);
      if (!arr) {
        arr = [];
        sparkByHost.set(host, arr);
      }
      arr.push({ bucket: normalizeBucket(row.bucket), requests: Math.round(num(row.requests)) });
    }

    return {
      enabled: true,
      window: spec.window,
      hosts: hostRows.map((row) => {
        const host = String(row.host ?? '');
        const requests = Math.round(num(row.requests));
        const okRequests = Math.round(num(row.ok_requests));
        const ttft = ttftByHost.get(host);
        return {
          host,
          requests,
          ok_requests: okRequests,
          success_rate: requests > 0 ? okRequests / requests : 1,
          err_429: Math.round(num(row.err_429)),
          err_5xx: Math.round(num(row.err_5xx)),
          p50_latency_ms: optInt(row.p50_latency_ms),
          p95_latency_ms: optInt(row.p95_latency_ms),
          streamed_requests: ttft?.streamed ?? 0,
          p50_ttft_ms: ttft?.p50 ?? null,
          p95_ttft_ms: ttft?.p95 ?? null,
          tps: tpsOf(num(row.tps_tokens), num(row.tps_ms)),
          sparkline: sparkByHost.get(host) ?? [],
        };
      }),
    };
  });
});

/**
 * 全站中转流量走势（口径一：AE `double20` 四段实测总流量，供 `/gas` 全站看板展示）。
 * GET /api/v1/analytics/public/traffic?window=24h|7d|30d|90d
 */
analyticsPublicRoutes.get('/traffic', async (c) => {
  const spec = parseWindow(c.req.query('window'), '7d');
  return cachedPublic(c, `/api/v1/analytics/public/traffic?window=${spec.window}`, async () => {
    const sql = c.env.ANALYTICS_SQL!;
    const start = windowStartIso(spec);

    type TrafficRow = {
      bucket: unknown;
      requests: unknown;
      measured_requests: unknown;
      traffic_bytes: unknown;
    };

    const rows = await runSql<TrafficRow>(
      sql,
      `SELECT
         ${spec.bucketExpr} AS bucket,
         COUNT(*) AS requests,
         countIf(double20 > 0) AS measured_requests,
         SUM(double20) AS traffic_bytes
       FROM ${AE_TABLE}
       WHERE timestamp >= $start
       GROUP BY bucket
       ORDER BY bucket ASC`,
      { start },
    );

    let totalRequests = 0;
    let totalMeasured = 0;
    let totalBytes = 0;

    const series = rows.map((row) => {
      const requests = Math.round(num(row.requests));
      const measured = Math.round(num(row.measured_requests));
      const trafficBytes = Math.round(num(row.traffic_bytes));
      totalRequests += requests;
      totalMeasured += measured;
      totalBytes += trafficBytes;
      return {
        bucket: normalizeBucket(row.bucket),
        requests,
        measured_requests: measured,
        traffic_bytes: trafficBytes,
        avg_bytes_per_request: measured > 0 ? Math.round(trafficBytes / measured) : null,
      };
    });

    return {
      enabled: true,
      window: spec.window,
      bucket: spec.bucketLabel,
      total_traffic_bytes: totalBytes,
      total_requests: totalRequests,
      measured_requests: totalMeasured,
      avg_bytes_per_request: totalMeasured > 0 ? Math.round(totalBytes / totalMeasured) : null,
      series,
    };
  });
});

/**
 * 图表 9 & 图表 11：全站成交热度、模式/能力结构趋势与方言→协议互通矩阵（供 `/market` 脉冲面板懒加载）。
 * GET /api/v1/analytics/public/market?window=7d|30d
 */
analyticsPublicRoutes.get('/market', async (c) => {
  const spec = parsePublicWindow(c.req.query('window'));
  return cachedPublic(c, `/api/v1/analytics/public/market?window=${spec.window}`, async () => {
    const sql = c.env.ANALYTICS_SQL!;
    const start = windowStartIso(spec);

    type TopModelRow = {
      model: unknown;
      requests: unknown;
      ok_requests: unknown;
      token_billed_nanos: unknown;
      input_tokens: unknown;
      output_tokens: unknown;
      avg_rate_bps: unknown;
      rate_samples: unknown;
    };
    type DailyViaRow = {
      bucket: unknown;
      via: unknown;
      requests: unknown;
      token_billed_nanos: unknown;
    };
    type DailyKindRow = {
      bucket: unknown;
      kind: unknown;
      requests: unknown;
      token_billed_nanos: unknown;
    };
    type FlowRow = {
      dialect: unknown;
      protocol: unknown;
      bridged: unknown;
      requests: unknown;
    };
    type ModelSparkRow = {
      bucket: unknown;
      model: unknown;
      requests: unknown;
    };

    const [topModelRows, viaRows, kindRows, flowRows, modelSparkRows] = await Promise.all([
      runSql<TopModelRow>(
        sql,
        `SELECT
           blob6 AS model,
           COUNT(*) AS requests,
           countIf(blob7 = 'ok') AS ok_requests,
           SUM(double15) AS token_billed_nanos,
           SUM(double5) AS input_tokens,
           SUM(double7) AS output_tokens,
           avgIf(double18, double18 > 0) AS avg_rate_bps,
           countIf(double18 > 0) AS rate_samples
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob6 != ''
         GROUP BY model
         ORDER BY token_billed_nanos DESC, requests DESC
         LIMIT 15`,
        { start },
      ),
      runSql<DailyViaRow>(
        sql,
        `SELECT
           toStartOfDay(timestamp) AS bucket,
           blob11 AS via,
           COUNT(*) AS requests,
           SUM(double15) AS token_billed_nanos
         FROM ${AE_TABLE}
         WHERE timestamp >= $start
         GROUP BY bucket, via
         ORDER BY bucket ASC`,
        { start },
      ),
      runSql<DailyKindRow>(
        sql,
        `SELECT
           toStartOfDay(timestamp) AS bucket,
           blob8 AS kind,
           COUNT(*) AS requests,
           SUM(double15) AS token_billed_nanos
         FROM ${AE_TABLE}
         WHERE timestamp >= $start
         GROUP BY bucket, kind
         ORDER BY bucket ASC`,
        { start },
      ),
      runSql<FlowRow>(
        sql,
        `SELECT
           blob9 AS dialect,
           blob10 AS protocol,
           blob13 AS bridged,
           COUNT(*) AS requests
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob9 != '' AND blob10 != ''
         GROUP BY dialect, protocol, bridged
         ORDER BY requests DESC
         LIMIT 30`,
        { start },
      ),
      runSql<ModelSparkRow>(
        sql,
        `SELECT
           toStartOfDay(timestamp) AS bucket,
           blob6 AS model,
           COUNT(*) AS requests
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob6 != ''
         GROUP BY bucket, model
         ORDER BY bucket ASC`,
        { start },
      ),
    ]);

    const sparkByModel = new Map<string, Array<{ bucket: string; requests: number }>>();
    for (const row of modelSparkRows) {
      const model = String(row.model ?? '');
      let arr = sparkByModel.get(model);
      if (!arr) {
        arr = [];
        sparkByModel.set(model, arr);
      }
      arr.push({ bucket: normalizeBucket(row.bucket), requests: Math.round(num(row.requests)) });
    }

    // 按日期聚合 via 与 kind，前端直接画堆叠柱状图。
    const viaByDay = new Map<
      string,
      {
        bucket: string;
        owned_requests: number;
        public_requests: number;
        pool_requests: number;
        owned_nanos: number;
        public_nanos: number;
        pool_nanos: number;
      }
    >();
    for (const row of viaRows) {
      const bucket = normalizeBucket(row.bucket);
      let entry = viaByDay.get(bucket);
      if (!entry) {
        entry = {
          bucket,
          owned_requests: 0,
          public_requests: 0,
          pool_requests: 0,
          owned_nanos: 0,
          public_nanos: 0,
          pool_nanos: 0,
        };
        viaByDay.set(bucket, entry);
      }
      const via = String(row.via ?? '');
      const reqs = Math.round(num(row.requests));
      const nanos = Math.round(num(row.token_billed_nanos));
      if (via === 'owned') {
        entry.owned_requests += reqs;
        entry.owned_nanos += nanos;
      } else if (via === 'public') {
        entry.public_requests += reqs;
        entry.public_nanos += nanos;
      } else {
        entry.pool_requests += reqs;
        entry.pool_nanos += nanos;
      }
    }

    const kindByDay = new Map<
      string,
      { bucket: string; chat: number; decision: number; embedding: number; image: number; audio: number; video: number; search: number }
    >();
    for (const row of kindRows) {
      const bucket = normalizeBucket(row.bucket);
      let entry = kindByDay.get(bucket);
      if (!entry) {
        entry = { bucket, chat: 0, decision: 0, embedding: 0, image: 0, audio: 0, video: 0, search: 0 };
        kindByDay.set(bucket, entry);
      }
      const kind = String(row.kind ?? '');
      const reqs = Math.round(num(row.requests));
      if (kind === 'chat') entry.chat += reqs;
      else if (kind === 'decision') entry.decision += reqs;
      else if (kind === 'image') entry.image += reqs;
      else if (kind === 'audio') entry.audio += reqs;
      else if (kind === 'search') entry.search += reqs;
      else if (kind === 'embedding') entry.embedding += reqs;
      else if (kind === 'video') entry.video += reqs;
    }

    return {
      enabled: true,
      window: spec.window,
      top_models: topModelRows.map((row) => {
        const model = String(row.model ?? '');
        const requests = Math.round(num(row.requests));
        const okRequests = Math.round(num(row.ok_requests));
        const rateSamples = Math.round(num(row.rate_samples));
        return {
          model,
          requests,
          ok_requests: okRequests,
          success_rate: requests > 0 ? okRequests / requests : 1,
          token_billed_nanos: Math.round(num(row.token_billed_nanos)),
          input_tokens: Math.round(num(row.input_tokens)),
          output_tokens: Math.round(num(row.output_tokens)),
          avg_rate_bps: rateSamples > 0 ? optInt(row.avg_rate_bps) : null,
          sparkline: sparkByModel.get(model) ?? [],
        };
      }),
      via_series: [...viaByDay.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
      kind_series: [...kindByDay.values()].sort((a, b) => a.bucket.localeCompare(b.bucket)),
      dialect_protocol: flowRows.map((row) => ({
        dialect: String(row.dialect ?? ''),
        protocol: String(row.protocol ?? ''),
        bridged: String(row.bridged ?? '') === '1',
        requests: Math.round(num(row.requests)),
      })),
    };
  });
});

/**
 * 图表 10：同模型跨主机实测对比 + 成交倍率走势（供 `/market` 右侧面板按模型懒加载）。
 * GET /api/v1/analytics/public/model?model=<model_id>&window=7d|30d
 */
analyticsPublicRoutes.get('/model', async (c) => {
  const model = cleanFilter(c.req.query('model'), 256);
  if (!model) fail(400, 'model_required', '缺少 model 参数');
  const spec = parsePublicWindow(c.req.query('window'));
  return cachedPublic(
    c,
    `/api/v1/analytics/public/model?model=${encodeURIComponent(model)}&window=${spec.window}`,
    async () => {
      const sql = c.env.ANALYTICS_SQL!;
      const start = windowStartIso(spec);

      type ModelHostRow = {
        host: unknown;
        requests: unknown;
        ok_requests: unknown;
        err_429: unknown;
        err_5xx: unknown;
        p50_latency_ms: unknown;
        p95_latency_ms: unknown;
        tps_tokens: unknown;
        tps_ms: unknown;
        avg_rate_bps: unknown;
        rate_samples: unknown;
      };
      type ModelHostTtftRow = {
        host: unknown;
        streamed_requests: unknown;
        p50_ttft_ms: unknown;
        p95_ttft_ms: unknown;
      };
      type ModelRateSeriesRow = {
        bucket: unknown;
        requests: unknown;
        avg_rate_bps: unknown;
        rate_samples: unknown;
      };

      const [hostRows, ttftRows, rateRows] = await Promise.all([
        runSql<ModelHostRow>(
          sql,
          `SELECT
             blob5 AS host,
             COUNT(*) AS requests,
             countIf(blob7 = 'ok') AS ok_requests,
             countIf(blob7 != 'ok' AND double1 = 429) AS err_429,
             countIf(blob7 != 'ok' AND double1 >= 500) AS err_5xx,
             quantileWeighted(0.50, double2, "sampleInterval") AS p50_latency_ms,
             quantileWeighted(0.95, double2, "sampleInterval") AS p95_latency_ms,
             sumIf(double7, double7 > 0) AS tps_tokens,
             sumIf(double2, double7 > 0) AS tps_ms,
             avgIf(double18, double18 > 0) AS avg_rate_bps,
             countIf(double18 > 0) AS rate_samples
           FROM ${AE_TABLE}
           WHERE timestamp >= $start AND blob6 = $model AND blob5 != ''
           GROUP BY host
           ORDER BY requests DESC
           LIMIT 20`,
          { start, model },
        ),
        runSql<ModelHostTtftRow>(
          sql,
          `SELECT
             blob5 AS host,
             COUNT(*) AS streamed_requests,
             quantileWeighted(0.50, double3, "sampleInterval") AS p50_ttft_ms,
             quantileWeighted(0.95, double3, "sampleInterval") AS p95_ttft_ms
           FROM ${AE_TABLE}
           WHERE timestamp >= $start AND blob6 = $model AND blob5 != '' AND double4 = 1 AND blob7 = 'ok'
           GROUP BY host
           ORDER BY streamed_requests DESC
           LIMIT 20`,
          { start, model },
        ),
        runSql<ModelRateSeriesRow>(
          sql,
          `SELECT
             toStartOfDay(timestamp) AS bucket,
             COUNT(*) AS requests,
             avgIf(double18, double18 > 0) AS avg_rate_bps,
             countIf(double18 > 0) AS rate_samples
           FROM ${AE_TABLE}
           WHERE timestamp >= $start AND blob6 = $model
           GROUP BY bucket
           ORDER BY bucket ASC`,
          { start, model },
        ),
      ]);

      const ttftByHost = new Map<string, { streamed: number; p50: number | null; p95: number | null }>();
      for (const row of ttftRows) {
        ttftByHost.set(String(row.host ?? ''), {
          streamed: Math.round(num(row.streamed_requests)),
          p50: optInt(row.p50_ttft_ms),
          p95: optInt(row.p95_ttft_ms),
        });
      }

      return {
        enabled: true,
        window: spec.window,
        model,
        hosts: hostRows.map((row) => {
          const host = String(row.host ?? '');
          const requests = Math.round(num(row.requests));
          const okRequests = Math.round(num(row.ok_requests));
          const ttft = ttftByHost.get(host);
          const rateSamples = Math.round(num(row.rate_samples));
          return {
            host,
            requests,
            ok_requests: okRequests,
            success_rate: requests > 0 ? okRequests / requests : 1,
            err_429: Math.round(num(row.err_429)),
            err_5xx: Math.round(num(row.err_5xx)),
            p50_latency_ms: optInt(row.p50_latency_ms),
            p95_latency_ms: optInt(row.p95_latency_ms),
            streamed_requests: ttft?.streamed ?? 0,
            p50_ttft_ms: ttft?.p50 ?? null,
            p95_ttft_ms: ttft?.p95 ?? null,
            tps: tpsOf(num(row.tps_tokens), num(row.tps_ms)),
            avg_rate_bps: rateSamples > 0 ? optInt(row.avg_rate_bps) : null,
          };
        }),
        rate_series: rateRows.map((row) => {
          const samples = Math.round(num(row.rate_samples));
          return {
            bucket: normalizeBucket(row.bucket),
            requests: Math.round(num(row.requests)),
            avg_rate_bps: samples > 0 ? optInt(row.avg_rate_bps) : null,
          };
        }),
      };
    },
  );
});


/**
 * 全站各模型近 30 天成交金额（纳美元，来自 Workers Analytics Engine `double15` = `token_billed_nanos`）。
 *
 * 供盘口接口（`GET /api/v1/market`、`GET /api/v1/models`）为每个模型附带 `volume_nanos`，
 * 让首页与盘口列表默认按成交金额降序展示热门模型，把无人问津的冷门模型沉到底部。
 *
 * 容错与性能契约：
 *   - 走 `caches.default` 边缘缓存 180 秒，与公开分析路由同口径；
 *   - 未绑定 `ANALYTICS_SQL`、数据集尚未产生点位或查询异常时静默降级为空 Map，绝不拖垮盘口接口。
 */
export async function loadModelVolumes(
  env: Env,
  opts?: { cacheOrigin?: string; waitUntil?: (promise: Promise<unknown>) => void },
): Promise<Map<string, number>> {
  const sql = env.ANALYTICS_SQL;
  if (!sql) return new Map();

  const cache = typeof caches !== "undefined" && opts?.cacheOrigin ? caches.default : null;
  const cacheKey = cache ? new Request(new URL(MODEL_VOLUMES_CACHE_PATH, opts!.cacheOrigin).toString()) : null;
  if (cache && cacheKey) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const parsed = (await hit.json()) as Record<string, number>;
        const cached = new Map<string, number>();
        for (const [model, value] of Object.entries(parsed)) {
          if (typeof value === "number" && Number.isFinite(value) && value > 0) cached.set(model, value);
        }
        return cached;
      }
    } catch {
      // 缓存读异常直接回落查 AE，不影响主流程。
    }
  }

  const start = windowStartIso(WINDOW_SPECS["30d"]);
  type VolumeRow = { model: unknown; token_billed_nanos: unknown };
  let rows: VolumeRow[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await sql.query<VolumeRow>({
        query: `SELECT
           blob6 AS model,
           SUM(double15) AS token_billed_nanos
         FROM ${AE_TABLE}
         WHERE timestamp >= $start AND blob6 != ''
         GROUP BY model
         ORDER BY token_billed_nanos DESC
         LIMIT 500`,
        params: { start },
      });
      rows = Array.isArray(res.data) ? res.data : [];
      break;
    } catch (error) {
      if (isMissingDatasetError(error)) return new Map();
      const retryable = Boolean((error as { retryable?: unknown })?.retryable);
      if (retryable && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      logError("model_volumes_sql_error", error, { attempt });
      return new Map();
    }
  }

  const map = new Map<string, number>();
  const serializable: Record<string, number> = {};
  for (const row of rows) {
    const model = String(row.model ?? "").trim();
    const nanos = Math.round(num(row.token_billed_nanos));
    if (model && nanos > 0) {
      map.set(model, nanos);
      serializable[model] = nanos;
    }
  }

  if (cache && cacheKey) {
    const response = new Response(JSON.stringify(serializable), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}`,
      },
    });
    const putPromise = cache.put(cacheKey, response).catch(() => {});
    if (opts?.waitUntil) opts.waitUntil(putPromise);
    else void putPromise;
  }

  return map;
}
