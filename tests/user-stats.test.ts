import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { publicRoutes } from '../src/routes/public';
import {
  fillDailySignupSeries,
  loadUserStatsSnapshot,
  resetUserStatsCacheForTests,
  USER_STATS_CACHE_TTL_SECONDS,
  type UserStatsSnapshot,
} from '../src/user-stats';

class FakeCache {
  store = new Map<string, Response>();
  writes = 0;

  async match(request: Request): Promise<Response | undefined> {
    return this.store.get(request.url)?.clone();
  }

  async put(request: Request, response: Response): Promise<void> {
    this.writes += 1;
    this.store.set(request.url, response.clone());
  }
}

function executionCtx(): { ctx: ExecutionContext; settled: () => Promise<unknown[]> } {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
    settled: () => Promise.all(pending),
  };
}

function makeBatchEnv(options?: {
  onBatch?: () => Promise<void>;
  empty?: boolean;
}) {
  const seenSql: string[] = [];
  let batchCalls = 0;

  const env = {
    DB: {
      prepare(sql: string) {
        return {
          sql,
          bind(..._params: unknown[]) {
            return { sql };
          },
        };
      },
      async batch(statements: Array<{ sql: string }>) {
        batchCalls += 1;
        for (const stmt of statements) seenSql.push(stmt.sql);
        if (options?.onBatch) await options.onBatch();
        if (options?.empty) {
          return [
            { results: [{ total_principals: 0 }] },
            { results: [{ total_consumers: 0 }] },
            { results: [{ total_providers: 0 }] },
            { results: [{ non_empty_principals: 0 }] },
            { results: [] },
          ];
        }
        return [
          {
            results: [
              {
                total_principals: 107,
                with_requests: 12,
                with_10plus_requests: 6,
                total_requests: 73_633,
                with_recharge: 6,
                with_withdraw: 1,
                with_earn: 4,
                with_spend: 12,
                positive_balance: 6,
                new_24h: 1,
                new_7d: 3,
                new_30d: 77,
                first_created_at: 1_795_533_359,
                last_created_at: 1_798_450_785,
              },
            ],
          },
          {
            results: [
              {
                total_consumers: 86,
                users_with_consumer: 44,
                users_with_active_consumer: 41,
                users_ever_used_consumer: 20,
                active_users_24h: 3,
                active_users_7d: 6,
                active_users_30d: 9,
              },
            ],
          },
          {
            results: [
              {
                total_providers: 33,
                active_providers: 21,
                users_with_any_provider: 10,
                users_with_active_provider: 5,
                users_with_public_listing: 1,
              },
            ],
          },
          {
            results: [
              {
                users_with_trusted_hosts: 10,
                users_with_buy_limits: 1,
                non_empty_principals: 47,
              },
            ],
          },
          {
            results: [
              { day_utc: '2026-12-20', new_accounts: 8 },
              { day_utc: '2026-12-28', new_accounts: 1 },
            ],
          },
        ];
      },
    },
  } as unknown as Env;

  return { env, seenSql, getBatchCalls: () => batchCalls };
}

describe('/api/v1/stats/users 用户看板接口与多层缓存', () => {
  let cache: FakeCache;

  beforeEach(() => {
    resetUserStatsCacheForTests();
    cache = new FakeCache();
    (globalThis as unknown as { caches: { default: FakeCache } }).caches = { default: cache };
  });

  afterEach(() => {
    resetUserStatsCacheForTests();
    delete (globalThis as unknown as { caches?: unknown }).caches;
  });

  it('只读小表 batch、绝不扫 requests/ledger，并正确计算非空/空账户与 30 天连续序列', async () => {
    const { env, seenSql, getBatchCalls } = makeBatchEnv();
    const { ctx, settled } = executionCtx();

    const first = await publicRoutes.request('https://norm.ntnl.io/stats/users', {}, env, ctx);
    expect(first.status).toBe(200);
    expect(first.headers.get('x-norm-cache')).toBe('MISS');
    expect(first.headers.get('cache-control')).toBe(
      `public, max-age=${USER_STATS_CACHE_TTL_SECONDS}, s-maxage=${USER_STATS_CACHE_TTL_SECONDS}, stale-while-revalidate=300`,
    );
    expect(getBatchCalls()).toBe(1);
    expect(seenSql).toHaveLength(5);
    for (const sql of seenSql) {
      expect(sql).not.toMatch(/FROM\s+requests\b/i);
      expect(sql).not.toMatch(/FROM\s+ledger\b/i);
    }

    const body = (await first.json()) as UserStatsSnapshot;
    expect(body.cache_ttl_seconds).toBe(600);
    expect(body.next_refresh_at).toBe(body.generated_at + 600);
    expect(body.summary.total_principals).toBe(107);
    expect(body.summary.non_empty_principals).toBe(47);
    expect(body.summary.empty_principals).toBe(60);
    expect(body.activity.active_users_7d).toBe(6);
    expect(body.consumers.users_ever_used_consumer).toBe(20);
    expect(body.roles.users_with_public_listing).toBe(1);
    expect(body.daily_new_accounts_30d).toHaveLength(30);
    await settled();
    expect(cache.writes).toBe(1);

    // 同实例第二次请求（即便带任意查询串）直接命中内存缓存，0 次 D1 batch。
    const second = await publicRoutes.request('https://norm.ntnl.io/stats/users?bust=123', {}, env, ctx);
    expect(second.status).toBe(200);
    expect(second.headers.get('x-norm-cache')).toBe('HIT-MEM');
    expect(await second.json()).toEqual(body);
    expect(getBatchCalls()).toBe(1);

    // 模拟换了一个冷启动 Isolate（清空进程内存），命中 Edge Cache，仍为 0 次 D1 batch。
    resetUserStatsCacheForTests();
    const third = await publicRoutes.request('https://norm.ntnl.io/stats/users?t=999', {}, env, ctx);
    expect(third.status).toBe(200);
    expect(third.headers.get('x-norm-cache')).toBe('HIT-EDGE');
    expect(await third.json()).toEqual(body);
    await settled();
    expect(getBatchCalls()).toBe(1);

    // Edge 命中已回填内存缓存，第四次直接 HIT-MEM。
    const fourth = await publicRoutes.request('https://norm.ntnl.io/stats/users', {}, env, ctx);
    expect(fourth.headers.get('x-norm-cache')).toBe('HIT-MEM');
    expect(getBatchCalls()).toBe(1);
  });

  it('并发缓存失效请求通过 Single-Flight 合并为单次 D1 batch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { env, getBatchCalls } = makeBatchEnv({ onBatch: () => gate });

    const p1 = loadUserStatsSnapshot(env, { nowMs: 1_798_451_340_000 });
    const p2 = loadUserStatsSnapshot(env, { nowMs: 1_798_451_340_000 });
    const p3 = loadUserStatsSnapshot(env, { nowMs: 1_798_451_340_000 });

    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(getBatchCalls()).toBe(1);
    expect(r1.snapshot).toEqual(r2.snapshot);
    expect(r2.snapshot).toEqual(r3.snapshot);
  });

  it('空库零值安全，且 fillDailySignupSeries 按 UTC 补齐连续 30 天', async () => {
    const { env } = makeBatchEnv({ empty: true });
    const { snapshot } = await loadUserStatsSnapshot(env, { nowMs: Date.UTC(2026, 11, 28, 12, 0, 0) });
    expect(snapshot.summary.total_principals).toBe(0);
    expect(snapshot.summary.empty_principals).toBe(0);
    expect(snapshot.summary.first_created_at).toBeNull();
    expect(snapshot.daily_new_accounts_30d).toHaveLength(30);
    expect(snapshot.daily_new_accounts_30d[0]).toEqual({ day_utc: '2026-11-29', new_accounts: 0 });
    expect(snapshot.daily_new_accounts_30d[29]).toEqual({ day_utc: '2026-12-28', new_accounts: 0 });

    const filled = fillDailySignupSeries(
      [
        { day_utc: '2026-12-20', new_accounts: 8 },
        { day_utc: '2026-12-28', new_accounts: 1 },
      ],
      Math.floor(Date.UTC(2026, 11, 28, 12, 0, 0) / 1000),
      30,
    );
    expect(filled.find((d) => d.day_utc === '2026-12-20')?.new_accounts).toBe(8);
    expect(filled.find((d) => d.day_utc === '2026-12-28')?.new_accounts).toBe(1);
    expect(filled.find((d) => d.day_utc === '2026-12-27')?.new_accounts).toBe(0);
  });
});
