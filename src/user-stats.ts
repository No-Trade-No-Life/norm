import type { Env } from './env';
import { nowSeconds } from './ids';

/**
 * 用户看板公开聚合缓存 TTL：10 分钟（600 秒）。
 *
 * 用户规模、激活漏斗与 30 日开户趋势属于宏观运营指标，不需要秒级实时；
 * 10 分钟多层缓存（Isolate 内存 + Cloudflare Edge `caches.default` + 同实例 Single-Flight 合并）
 * 可将全站任意并发访客对 D1 的读开销压缩到「每 PoP 每 10 分钟最多 1 次轻量小表 batch」。
 */
export const USER_STATS_CACHE_TTL_SECONDS = 600;
export const USER_STATS_STALE_WHILE_REVALIDATE_SECONDS = 300;
export const USER_STATS_TREND_DAYS = 30;

const DAY_SECONDS = 86_400;

export interface UserStatsDailyPoint {
  day_utc: string;
  new_accounts: number;
}

export interface UserStatsSnapshot {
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
}

type PrincipalsAggRow = {
  total_principals: number | null;
  with_requests: number | null;
  with_10plus_requests: number | null;
  total_requests: number | null;
  with_recharge: number | null;
  with_withdraw: number | null;
  with_earn: number | null;
  with_spend: number | null;
  positive_balance: number | null;
  new_24h: number | null;
  new_7d: number | null;
  new_30d: number | null;
  first_created_at: number | null;
  last_created_at: number | null;
};

type ConsumersAggRow = {
  total_consumers: number | null;
  users_with_consumer: number | null;
  users_with_active_consumer: number | null;
  users_ever_used_consumer: number | null;
  active_users_24h: number | null;
  active_users_7d: number | null;
  active_users_30d: number | null;
};

type ProvidersAggRow = {
  total_providers: number | null;
  active_providers: number | null;
  users_with_any_provider: number | null;
  users_with_active_provider: number | null;
  users_with_public_listing: number | null;
};

type EngagementAggRow = {
  users_with_trusted_hosts: number | null;
  users_with_buy_limits: number | null;
  non_empty_principals: number | null;
};

type DailySignupRow = {
  day_utc: string;
  new_accounts: number | null;
};

function intOrZero(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function nullableInt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** 将 Unix 秒格式化为 UTC `YYYY-MM-DD`。 */
export function formatUtcDay(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 补齐连续 N 个 UTC 自然日（含今天），无新增日期填 0，供前端直接渲染等距柱状图。
 */
export function fillDailySignupSeries(
  rows: ReadonlyArray<{ day_utc: string; new_accounts: number | null }>,
  nowSec: number,
  days: number = USER_STATS_TREND_DAYS,
): UserStatsDailyPoint[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.day_utc === 'string' && row.day_utc.length === 10) {
      counts.set(row.day_utc, intOrZero(row.new_accounts));
    }
  }
  const todayStartSec = Math.floor(nowSec / DAY_SECONDS) * DAY_SECONDS;
  const startSec = todayStartSec - (days - 1) * DAY_SECONDS;
  const series: UserStatsDailyPoint[] = [];
  for (let i = 0; i < days; i += 1) {
    const day = formatUtcDay(startSec + i * DAY_SECONDS);
    series.push({ day_utc: day, new_accounts: counts.get(day) ?? 0 });
  }
  return series;
}

/**
 * 一次性通过 `DB.batch` 聚合全部用户看板指标。
 *
 * 严格约束：只读取 `principals` / `consumers` / `providers` / `provider_models` /
 * `user_trusted_hosts` / `user_buy_limits` 等小表，绝不扫描 `requests` 或 `ledger` 大表，
 * 且绝不返回任何用户公钥地址、备注或密钥提示。
 */
export async function queryUserStatsSnapshot(
  env: Pick<Env, 'DB'>,
  nowSec: number = nowSeconds(),
): Promise<UserStatsSnapshot> {
  const since24h = nowSec - DAY_SECONDS;
  const since7d = nowSec - 7 * DAY_SECONDS;
  const since30d = nowSec - 30 * DAY_SECONDS;
  const todayStartSec = Math.floor(nowSec / DAY_SECONDS) * DAY_SECONDS;
  const trendStartSec = todayStartSec - (USER_STATS_TREND_DAYS - 1) * DAY_SECONDS;

  const statements = [
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_principals,
         COALESCE(SUM(CASE WHEN request_count > 0 THEN 1 ELSE 0 END), 0) AS with_requests,
         COALESCE(SUM(CASE WHEN request_count >= 10 THEN 1 ELSE 0 END), 0) AS with_10plus_requests,
         COALESCE(SUM(request_count), 0) AS total_requests,
         COALESCE(SUM(CASE WHEN recharge_nanos > 0 THEN 1 ELSE 0 END), 0) AS with_recharge,
         COALESCE(SUM(CASE WHEN withdraw_nanos > 0 THEN 1 ELSE 0 END), 0) AS with_withdraw,
         COALESCE(SUM(CASE WHEN earn_nanos > 0 OR external_earn_count > 0 THEN 1 ELSE 0 END), 0) AS with_earn,
         COALESCE(SUM(CASE WHEN (gas_spend_nanos + token_spend_nanos) > 0 THEN 1 ELSE 0 END), 0) AS with_spend,
         COALESCE(SUM(CASE WHEN (recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos) > 0 THEN 1 ELSE 0 END), 0) AS positive_balance,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS new_24h,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS new_7d,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END), 0) AS new_30d,
         MIN(created_at) AS first_created_at,
         MAX(created_at) AS last_created_at
       FROM principals`,
    ).bind(since24h, since7d, since30d),

    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_consumers,
         COUNT(DISTINCT address) AS users_with_consumer,
         COUNT(DISTINCT CASE WHEN revoked_at IS NULL AND enabled = 1 THEN address END) AS users_with_active_consumer,
         COUNT(DISTINCT CASE WHEN last_used_at IS NOT NULL THEN address END) AS users_ever_used_consumer,
         COUNT(DISTINCT CASE WHEN last_used_at >= ? THEN address END) AS active_users_24h,
         COUNT(DISTINCT CASE WHEN last_used_at >= ? THEN address END) AS active_users_7d,
         COUNT(DISTINCT CASE WHEN last_used_at >= ? THEN address END) AS active_users_30d
       FROM consumers`,
    ).bind(since24h, since7d, since30d),

    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_providers,
         COALESCE(SUM(CASE WHEN revoked_at IS NULL AND enabled = 1 THEN 1 ELSE 0 END), 0) AS active_providers,
         COUNT(DISTINCT address) AS users_with_any_provider,
         COUNT(DISTINCT CASE WHEN revoked_at IS NULL AND enabled = 1 THEN address END) AS users_with_active_provider,
         COUNT(DISTINCT CASE WHEN revoked_at IS NULL AND enabled = 1 AND id IN (SELECT DISTINCT provider_id FROM provider_models WHERE is_public = 1) THEN address END) AS users_with_public_listing
       FROM providers`,
    ),

    env.DB.prepare(
      `SELECT
         (SELECT COUNT(DISTINCT address) FROM user_trusted_hosts) AS users_with_trusted_hosts,
         (SELECT COUNT(DISTINCT address) FROM user_buy_limits) AS users_with_buy_limits,
         (SELECT COUNT(*) FROM principals
          WHERE request_count > 0
             OR recharge_nanos > 0
             OR earn_nanos > 0
             OR withdraw_nanos > 0
             OR gas_spend_nanos > 0
             OR token_spend_nanos > 0
             OR address IN (
               SELECT address FROM providers
               UNION
               SELECT address FROM consumers
               UNION
               SELECT address FROM user_trusted_hosts
               UNION
               SELECT address FROM user_buy_limits
             )
         ) AS non_empty_principals`,
    ),

    env.DB.prepare(
      `SELECT
         strftime('%Y-%m-%d', created_at, 'unixepoch') AS day_utc,
         COUNT(*) AS new_accounts
       FROM principals
       WHERE created_at >= ?
       GROUP BY day_utc
       ORDER BY day_utc ASC`,
    ).bind(trendStartSec),
  ];

  const [principalsRes, consumersRes, providersRes, engagementRes, dailyRes] = await env.DB.batch(statements);

  const p = (principalsRes?.results?.[0] ?? {}) as Partial<PrincipalsAggRow>;
  const c = (consumersRes?.results?.[0] ?? {}) as Partial<ConsumersAggRow>;
  const pr = (providersRes?.results?.[0] ?? {}) as Partial<ProvidersAggRow>;
  const e = (engagementRes?.results?.[0] ?? {}) as Partial<EngagementAggRow>;
  const dailyRows = (dailyRes?.results ?? []) as DailySignupRow[];

  const totalPrincipals = intOrZero(p.total_principals);
  const nonEmptyPrincipals = Math.min(totalPrincipals, intOrZero(e.non_empty_principals));
  const emptyPrincipals = Math.max(0, totalPrincipals - nonEmptyPrincipals);

  return {
    generated_at: nowSec,
    cache_ttl_seconds: USER_STATS_CACHE_TTL_SECONDS,
    next_refresh_at: nowSec + USER_STATS_CACHE_TTL_SECONDS,
    summary: {
      total_principals: totalPrincipals,
      non_empty_principals: nonEmptyPrincipals,
      empty_principals: emptyPrincipals,
      with_requests: intOrZero(p.with_requests),
      with_10plus_requests: intOrZero(p.with_10plus_requests),
      total_requests: intOrZero(p.total_requests),
      with_recharge: intOrZero(p.with_recharge),
      with_withdraw: intOrZero(p.with_withdraw),
      with_earn: intOrZero(p.with_earn),
      with_spend: intOrZero(p.with_spend),
      positive_balance: intOrZero(p.positive_balance),
      first_created_at: nullableInt(p.first_created_at),
      last_created_at: nullableInt(p.last_created_at),
    },
    activity: {
      new_24h: intOrZero(p.new_24h),
      new_7d: intOrZero(p.new_7d),
      new_30d: intOrZero(p.new_30d),
      active_users_24h: intOrZero(c.active_users_24h),
      active_users_7d: intOrZero(c.active_users_7d),
      active_users_30d: intOrZero(c.active_users_30d),
    },
    consumers: {
      total_consumers: intOrZero(c.total_consumers),
      users_with_consumer: intOrZero(c.users_with_consumer),
      users_with_active_consumer: intOrZero(c.users_with_active_consumer),
      users_ever_used_consumer: intOrZero(c.users_ever_used_consumer),
    },
    roles: {
      total_providers: intOrZero(pr.total_providers),
      active_providers: intOrZero(pr.active_providers),
      users_with_any_provider: intOrZero(pr.users_with_any_provider),
      users_with_active_provider: intOrZero(pr.users_with_active_provider),
      users_with_public_listing: intOrZero(pr.users_with_public_listing),
      users_with_trusted_hosts: intOrZero(e.users_with_trusted_hosts),
      users_with_buy_limits: intOrZero(e.users_with_buy_limits),
    },
    daily_new_accounts_30d: fillDailySignupSeries(dailyRows, nowSec, USER_STATS_TREND_DAYS),
  };
}

// ── Isolate 级 10 分钟内存缓存 + Single-Flight 并发合并 ────────────────────────

type MemoryCacheEntry = {
  db: D1Database;
  snapshot: UserStatsSnapshot;
  expiresAtMs: number;
};

type InFlightEntry = {
  db: D1Database;
  promise: Promise<UserStatsSnapshot>;
};

let memoryCache: MemoryCacheEntry | null = null;
let inFlight: InFlightEntry | null = null;

/** 单测复位 Isolate 内存缓存与在途合并状态。 */
export function resetUserStatsCacheForTests(): void {
  memoryCache = null;
  inFlight = null;
}

/** 仅读取未过期的 Isolate 内存缓存，不触发 D1 查询。 */
export function peekCachedUserStats(
  env: Pick<Env, 'DB'>,
  nowMs: number = Date.now(),
): { snapshot: UserStatsSnapshot; remainingSeconds: number } | null {
  if (!memoryCache || memoryCache.db !== env.DB || nowMs >= memoryCache.expiresAtMs) {
    return null;
  }
  const remainingSeconds = Math.max(1, Math.ceil((memoryCache.expiresAtMs - nowMs) / 1000));
  return { snapshot: memoryCache.snapshot, remainingSeconds };
}

/** 将从 Edge Cache 命中的有效快照回填进 Isolate 内存，后续同实例请求直接零 I/O 返回。 */
export function primeCachedUserStats(
  env: Pick<Env, 'DB'>,
  snapshot: UserStatsSnapshot,
  nowMs: number = Date.now(),
): void {
  const expiresAtMs = snapshot.next_refresh_at * 1000;
  if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs) {
    memoryCache = { db: env.DB, snapshot, expiresAtMs };
  }
}

/**
 * 读取用户看板快照（带 Single-Flight 合并与 Isolate 内存缓存）：
 *   - 命中内存缓存：0 次 D1 读；
 *   - 缓存失效瞬间并发 N 个请求：合并为 1 次 `DB.batch`，避免惊群打穿 D1。
 */
export async function loadUserStatsSnapshot(
  env: Pick<Env, 'DB'>,
  options?: { nowMs?: number },
): Promise<{ snapshot: UserStatsSnapshot; fromMemory: boolean }> {
  const nowMs = options?.nowMs ?? Date.now();
  const hit = peekCachedUserStats(env, nowMs);
  if (hit) {
    return { snapshot: hit.snapshot, fromMemory: true };
  }

  if (inFlight && inFlight.db === env.DB) {
    const snapshot = await inFlight.promise;
    return { snapshot, fromMemory: false };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const promise = queryUserStatsSnapshot(env, nowSec)
    .then((snapshot) => {
      memoryCache = {
        db: env.DB,
        snapshot,
        expiresAtMs: nowMs + USER_STATS_CACHE_TTL_SECONDS * 1000,
      };
      return snapshot;
    })
    .finally(() => {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    });

  inFlight = { db: env.DB, promise };
  const snapshot = await promise;
  return { snapshot, fromMemory: false };
}
