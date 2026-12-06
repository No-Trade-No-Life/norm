import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import app from '../src/index';
import type { Env } from '../src/env';
import type { Principal } from '../src/auth';
import { HttpError } from '../src/http';
import { relayRoutes } from '../src/routes/relay';
import { GAS_FRONT_LIMIT_KEY, SITE_RATE_LIMIT_KEY } from '../src/rate-limit';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ME = 'rate-limit-caller';
const MODEL = 'rate-limit-model';
const CONSUMER = 'con_rate_limit';
/** 明确高于安全阈值（GAS_FLOOR_NANOS 只有 2,565 纳）的余额。 */
const BALANCE_ENOUGH = 100_000;

/** 限流器桩：记下每次用哪个 key 调过，以及按剧本放行 / 超限 / 抛异常。 */
type LimiterStub = RateLimit & { calls: string[] };

function stubLimiter(outcome: 'allow' | 'deny' | 'throw'): LimiterStub {
  const calls: string[] = [];
  return {
    calls,
    async limit(options: RateLimitOptions): Promise<RateLimitOutcome> {
      calls.push(options.key);
      if (outcome === 'throw') throw new Error('rate limiter unavailable');
      return { success: outcome === 'allow' };
    },
  } as LimiterStub;
}

/** `/api/v1/*` 与 `/v1/*` 的公开端点够用：health / attestation / protocols 都不碰 D1。 */
function siteEnv(limiter?: RateLimit): Env {
  return {
    DB: {} as Env['DB'],
    MIN_BALANCE_NANOS: '10000',
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: '',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ATTEST_COMMIT: 'test-commit',
    ATTEST_BUILT_AT: 'test-built-at',
    ATTEST_SOURCE_SHA256: 'test-source',
    ATTEST_ASSETS_SHA256: 'test-assets',
    ATTEST_RUN_URL: 'test-run',
    ...(limiter ? { SITE_RATE_LIMITER: limiter } : {}),
  } as unknown as Env;
}

describe('SITE_RATE_LIMITER：全站边缘限速', () => {
  it('限额内放行，且用唯一的全站桶键计数', async () => {
    const limiter = stubLimiter('allow');
    const res = await app.request('https://norm.test/api/v1/protocols', {}, siteEnv(limiter));
    expect(res.status).toBe(200);
    expect(limiter.calls).toEqual([SITE_RATE_LIMIT_KEY]);
  });

  it('超限回 429 rate_limited + Retry-After: 10（管理面与转发面同一层）', async () => {
    const signed = await app.request('https://norm.test/api/v1/protocols', {}, siteEnv(stubLimiter('deny')));
    expect(signed.status).toBe(429);
    expect(signed.headers.get('Retry-After')).toBe('10');
    expect(await signed.json()).toEqual({
      error: 'rate_limited',
      message: '全站请求频率过高，请稍后重试',
    });

    // `/v1/*` 同样在任何鉴权之前就被挡下：没有 Bearer 也拿到 429，而不是 401。
    const relay = await app.request(
      'https://norm.test/v1/chat/completions',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      siteEnv(stubLimiter('deny')),
    );
    expect(relay.status).toBe(429);
  });

  it('健康检查与构建证明豁免：限流器超限也不拦，且不消耗桶', async () => {
    const limiter = stubLimiter('deny');
    const health = await app.request('https://norm.test/api/v1/health', {}, siteEnv(limiter));
    expect(health.status).toBe(200);
    const attestation = await app.request('https://norm.test/api/v1/attestation', {}, siteEnv(limiter));
    expect(attestation.status).toBe(200);
    expect(limiter.calls).toEqual([]);
  });

  it('未绑定限流器时放行（单测 / 自部署兼容）', async () => {
    const res = await app.request('https://norm.test/api/v1/protocols', {}, siteEnv());
    expect(res.status).toBe(200);
  });

  it('限流器自身抛异常时 fail-open，不误杀全站', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await app.request('https://norm.test/api/v1/protocols', {}, siteEnv(stubLimiter('throw')));
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

// ── 转发面：GAS_FRONT_LIMITER + GasMeter + 真实 relayRoutes ──────────────────

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

/** 跑真 SQLite 的 D1 适配器；`statements` 记下这次请求碰过多少次 D1（读与写都算）。 */
function d1(db: DatabaseSync, statements: { count: number }): Env['DB'] {
  type Bound = {
    all?: () => Promise<{ results: unknown[] }>;
    run?: () => Promise<unknown>;
    first?: () => Promise<unknown>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const rows = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      return { results: rows, meta: { rows_read: 0, rows_written: isWrite ? written() : 0 } };
    },
    run: async () => {
      db.prepare(sql).run(...params);
      return { success: true, meta: { changes: written(), rows_written: written() } };
    },
  });
  return {
    prepare(sql: string) {
      statements.count += 1;
      return {
        ...make(sql, []),
        bind(...params: (string | number | null)[]) {
          return make(sql, params);
        },
      };
    },
    async batch(statementsToRun: Bound[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const stmt of statementsToRun) {
          if (stmt.all) out.push(await stmt.all());
          else await stmt.run?.();
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as Env['DB'];
}

function gasEnv(db: DatabaseSync, statements: { count: number }, limiter?: RateLimit): Env {
  return {
    ...siteEnv(),
    DB: d1(db, statements),
    MIN_BALANCE_NANOS: '1',
    ...(limiter ? { GAS_FRONT_LIMITER: limiter } : {}),
  } as unknown as Env;
}

function appFor(principal: Principal) {
  const a = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  a.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  a.route('/v1', relayRoutes);
  // 和 src/index.ts 一样把 HttpError 交回调用方：测试要直接断言状态码与错误码。
  a.onError((err) => {
    throw err;
  });
  return a;
}

function principalOf(balanceNanos: number): Principal {
  return {
    address: ME,
    consumerId: CONSUMER,
    balanceNanos,
    consumerLastUsedAt: null,
    consumerName: 'rate-limit',
    consumerKeyHint: 'sk-norm-…r',
    consumerCreatedAt: 1_700_000_000,
    enabled: true,
    expiresAt: null,
    budgetNanos: null,
    spentNanos: 0,
    allowOwnProviders: true,
    allowMarket: true,
    maxRateBps: null,
    modelsMode: 'all',
  };
}

/** 账户 + 一把钥匙 + 一条自己名下的上游：零余额时走的就是「自转自免费垫付」。 */
function seed(db: DatabaseSync, balanceNanos: number): void {
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ME,
    1_700_000_000,
    balanceNanos,
  );
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ME, 'rate-limit', 'sha-rate-limit', 'sk-…r', 1_700_000_000);
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run('prv_rate_limit', ME, 'own', 'https://api.openai.com/v1', 'sk-o…n', 'sealed', 'aes-256-gcm', 'openai-chat', 'private', 1_700_000_000);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
  ).run('prv_rate_limit', MODEL, 1_700_000_000, null, 10_000);
}

async function chat(target: Hono<{ Bindings: Env; Variables: { principal: Principal } }>, envs: Env) {
  try {
    const res = await target.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
      },
      envs,
    );
    return { res };
  } catch (error) {
    return { error };
  }
}

describe('GAS_FRONT_LIMITER：零余额账户的免费 Gas 垫付速率上限', () => {
  beforeEach(() => {
    // 任何被垫付的请求都走不到真上游（测试里 sealed_key 是占位密文），这里兜住「不该发生的 fetch」。
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('upstream should not be called in this test');
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('正余额账户（>= minBalance）完全不调用 GAS_FRONT_LIMITER', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, BALANCE_ENOUGH);
    const stats = { count: 0 };
    const limiter = stubLimiter('deny');

    const { error } = await chat(appFor(principalOf(BALANCE_ENOUGH)), gasEnv(db, stats, limiter));

    // 桶如果被调用就会超限 → 402；这里连一次都没有调用。
    expect(limiter.calls).toEqual([]);
    expect(error instanceof HttpError ? error.code : null).not.toBe('insufficient_balance');
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('零余额账户在限额内照常垫付，走自有上游', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, 0);
    const stats = { count: 0 };
    const limiter = stubLimiter('allow');

    const { error } = await chat(appFor(principalOf(0)), gasEnv(db, stats, limiter));

    expect(limiter.calls).toEqual([GAS_FRONT_LIMIT_KEY]);
    // 垫付真的发生了：过了闸门 A/B，选址与当日 touch 都走过了（失败只可能发生在解封占位密文）。
    const code = error instanceof HttpError ? error.code : null;
    expect(code).not.toBe('insufficient_balance');
    const touched = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get(CONSUMER) as {
      last_used_at: number | null;
    };
    expect(typeof touched.last_used_at).toBe('number');
  });

  it('零余额账户超限：闸门 A 直接 402，0 次 D1 读/写、0 上游 fetch，提示说明垫付已达上限', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, 0);
    const stats = { count: 0 };
    const limiter = stubLimiter('deny');

    const { error } = await chat(appFor(principalOf(0)), gasEnv(db, stats, limiter));

    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(402);
    expect(httpError.code).toBe('insufficient_balance');
    expect(httpError.message).toContain('免费 Gas 垫付已达速率上限');
    expect(httpError.message).toContain('充值后');
    expect(limiter.calls).toEqual([GAS_FRONT_LIMIT_KEY]);

    // 0 次 D1：拒单发生在鉴权之后、任何选址 / 写库之前。
    expect(stats.count).toBe(0);
    const requests = db.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number };
    expect(requests.n).toBe(0);
    const touched = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get(CONSUMER) as {
      last_used_at: number | null;
    };
    expect(touched.last_used_at).toBeNull();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('余额恢复正值后立刻不再受限（即使全站垫付桶仍然超限）', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, 0);
    const stats = { count: 0 };
    const limiter = stubLimiter('deny');

    const blocked = await chat(appFor(principalOf(0)), gasEnv(db, stats, limiter));
    expect(blocked.error).toBeInstanceOf(HttpError);
    expect((blocked.error as HttpError).code).toBe('insufficient_balance');
    expect(limiter.calls).toEqual([GAS_FRONT_LIMIT_KEY]);

    // 充值：余额回到安全阈值以上。
    db.prepare('UPDATE principals SET recharge_nanos = ? WHERE address = ?').run(BALANCE_ENOUGH, ME);
    const { error } = await chat(appFor(principalOf(BALANCE_ENOUGH)), gasEnv(db, stats, limiter));

    // 桶仍然超限，但正余额账户根本不经过它，所以照常放行。
    expect(limiter.calls).toEqual([GAS_FRONT_LIMIT_KEY]);
    expect(error instanceof HttpError ? error.code : null).not.toBe('insufficient_balance');
  });
});
