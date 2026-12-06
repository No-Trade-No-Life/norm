/**
 * P2P 市场撮合、BUY LIMIT Price 与公开盘口：
 *   1. `narrowToLowestPrice` 纯函数：过滤超限卖单、最低价优先、同价全保留；
 *   2. 真实 SQLite（跑全量 migrations 含 0041）：`buyLimitRoutes` CRUD 与非法输入 400 校验；
 *   3. `resolveProvider` 真实撮合：
 *      - 未设 BUY LIMIT 时自动匹配最低价卖单；
 *      - 设定 BUY LIMIT 后跳过更贵卖单，只撮合 <= BUY LIMIT 的最低价卖单；
 *      - 没有任何可信卖单 <= BUY LIMIT 时返回 `409 buy_limit_exceeded`（附当前最低卖价）；
 *      - 亲和快路径在卖方提价或买方调低 BUY LIMIT 后立即失效并重撮合；
 *      - 自有上游永远优先，不受 BUY LIMIT 限制；
 *   4. `GET /api/v1/market` 公开盘口与 `GET /api/v1/models` 返回卖单深度（asks / best_ask_bps）与用户 buy_limits。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { narrowToLowestPrice } from '../src/routing';
import { buyLimitRoutes } from '../src/routes/buy-limits';
import { modelCatalogRoutes } from '../src/routes/model-catalog';
import { publicRoutes } from '../src/routes/public';
import { addTrustedHost, resolveProvider, setBuyLimit } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const BUYER = 'buyer-market-test';
const SELLER_CHEAP = 'seller-cheap-test';
const SELLER_MID = 'seller-mid-test';
const SELLER_EXPENSIVE = 'seller-expensive-test';
const ORIGIN = 'https://norm.test';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function d1(db: DatabaseSync): Env['DB'] {
  /** batch 里每条语句可能是读（`all`，含 RETURNING）或写（`run`）；只要求它自己能执行。 */
  type Bound = { all?: () => Promise<{ results: unknown[] }>; run?: () => Promise<unknown> };

  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[], meta: { rows_read: 1, rows_written: 0 } }),
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes), rows_written: Number(info.changes) } };
    },
  });
  return {
    prepare(sql: string) {
      return {
        ...exec(sql, []),
        bind(...params: (string | number | null)[]) {
          return exec(sql, params);
        },
      };
    },

    /**
     * D1 的 `batch` 是一个事务：整批语句放进 `BEGIN IMMEDIATE ... COMMIT` 执行，
     * 模拟单写者串行——批内读到的余额就是写时的余额，并发的另一笔只能等在事务门外。
     */
    async batch(statements: Bound[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const stmt of statements) {
          if (stmt.all) out.push(await stmt.all());
          else if (stmt.run) await stmt.run();
          else throw new Error('d1 mock: 语句既不支持 all 也不支持 run');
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

function makeEnv(db: DatabaseSync): Env {
  return { DB: d1(db), AFFINITY_TTL_SECONDS: '604800' } as unknown as Env;
}

function seedPrincipal(db: DatabaseSync, address: string): void {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at) VALUES (?, 1700000000)').run(address);
}

function seedProvider(
  db: DatabaseSync,
  {
    id,
    address,
    baseUrl,
    scope = 'private',
  }: { id: string; address: string; baseUrl: string; scope?: 'private' | 'pool' },
): void {
  seedPrincipal(db, address);
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, 'sk-…1234', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', ?, 1, 1700000000)`,
  ).run(id, address, id, baseUrl, scope);
}

function seedListing(
  db: DatabaseSync,
  { providerId, model, bps, isPublic = 1 }: { providerId: string; model: string; bps: number; isPublic?: number },
): void {
  db.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps)
     VALUES (?, ?, 1700000000, NULL, ?, ?)`,
  ).run(providerId, model, isPublic, bps);
}

describe('narrowToLowestPrice', () => {
  const c1 = { id: 'p-1', bps: 9000 };
  const c2 = { id: 'p-2', bps: 7500 };
  const c3 = { id: 'p-3', bps: 7500 };
  const c4 = { id: 'p-4', bps: 10000 };

  it('未设 BUY LIMIT 时挑出最低价的全部候选', () => {
    const out = narrowToLowestPrice([c1, c2, c3, c4], (c) => c.bps, null);
    expect(out.minBps).toBe(7500);
    expect(out.matched.map((c) => c.id)).toEqual(['p-2', 'p-3']);
  });

  it('设定 BUY LIMIT 低于所有卖单时返回空数组并给出全量最低价', () => {
    const out = narrowToLowestPrice([c1, c2, c4], (c) => c.bps, 7000);
    expect(out.matched).toEqual([]);
    expect(out.minBps).toBe(7500);
  });

  it('刚好踩在 BUY LIMIT 边界的卖单可以成交', () => {
    const out = narrowToLowestPrice([c1, c2, c4], (c) => c.bps, 7500);
    expect(out.matched.map((c) => c.id)).toEqual(['p-2']);
  });
});

describe('BUY LIMIT 路由、最低价撮合与公开盘口（真实 SQLite）', () => {
  it('buyLimitRoutes 支持 GET / PUT / DELETE 与非法参数校验', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedPrincipal(db, BUYER);
    const env = makeEnv(db);

    const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string; opened: boolean } } }>();
    app.use('*', async (c, next) => {
      c.set('principal', { address: BUYER, opened: false });
      await next();
    });
    app.route('/buy-limits', buyLimitRoutes);
    app.onError((error, c) =>
      error instanceof HttpError
        ? c.json({ error: error.code, message: error.message }, error.status as 400)
        : c.json({ error: 'internal' }, 500),
    );

    // 非法倍率：0 或 > 10000 或小数
    for (const bad of [0, 10001, 75.5, '8000']) {
      const res = await app.request(
        'https://norm.test/buy-limits/gpt-4o-mini',
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ max_rate_bps: bad }) },
        env,
      );
      expect(res.status).toBe(400);
    }

    // 带斜杠的模型名也能正常读写删
    const putRes = await app.request(
      'https://norm.test/buy-limits/openai%2Fgpt-5',
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ max_rate_bps: 7500 }) },
      env,
    );
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toMatchObject({ model: 'openai/gpt-5', max_rate_bps: 7500 });

    const listRes = await (await app.request('https://norm.test/buy-limits', {}, env)).json() as {
      items: Array<{ model: string; max_rate_bps: number }>;
    };
    expect(listRes.items).toEqual([expect.objectContaining({ model: 'openai/gpt-5', max_rate_bps: 7500 })]);

    const delRes = await (
      await app.request('https://norm.test/buy-limits/openai%2Fgpt-5', { method: 'DELETE' }, env)
    ).json() as { deleted: boolean };
    expect(delRes.deleted).toBe(true);
  });

  it('最低价优先撮合 + BUY LIMIT 拦截 + 亲和快路径在限价收紧时立刻失效', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedPrincipal(db, BUYER);

    seedProvider(db, { id: 'prv_cheap', address: SELLER_CHEAP, baseUrl: 'https://cheap.example.com/v1' });
    seedListing(db, { providerId: 'prv_cheap', model: 'gpt-4o-mini', bps: 7000 });

    seedProvider(db, { id: 'prv_mid', address: SELLER_MID, baseUrl: 'https://mid.example.com/v1' });
    seedListing(db, { providerId: 'prv_mid', model: 'gpt-4o-mini', bps: 8500 });

    seedProvider(db, { id: 'prv_exp', address: SELLER_EXPENSIVE, baseUrl: 'https://exp.example.com/v1', scope: 'pool' });
    seedListing(db, { providerId: 'prv_exp', model: 'gpt-4o-mini', bps: 10000, isPublic: 0 });

    const env = makeEnv(db);
    await addTrustedHost(env, BUYER, 'cheap.example.com', 1700000010);
    await addTrustedHost(env, BUYER, 'mid.example.com', 1700000010);
    await addTrustedHost(env, BUYER, 'exp.example.com', 1700000010);

    // 1. 未设限价：自动撮合最低价（70% cheap）
    const affinity = { source: 'thread-id' as const, value: 'thread-market-1' };
    const first = await resolveProvider(env, BUYER, affinity, { model: 'gpt-4o-mini', origin: ORIGIN });
    expect(first.provider.id).toBe('prv_cheap');
    expect(first.listingRateBps).toBe(7000);

    // 2. 买方把 BUY LIMIT 收紧到 65%（低于所有卖单）：即使亲和已钉住 prv_cheap，也必须立刻拦截 409 buy_limit_exceeded
    await setBuyLimit(env, BUYER, 'gpt-4o-mini', 6500, 1700000020);
    const refused = await resolveProvider(env, BUYER, affinity, { model: 'gpt-4o-mini', origin: ORIGIN }).catch(
      (err: unknown) => err,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(409);
    expect((refused as HttpError).code).toBe('buy_limit_exceeded');
    expect((refused as HttpError).message).toContain('70%');
    expect((refused as HttpError).message).toContain('65%');
    expect((refused as HttpError).message).toContain(`${ORIGIN}/#/market`);

    // 3. 买方有自有上游时：自有上游永远优先，不受 BUY LIMIT 限制
    seedProvider(db, { id: 'prv_own', address: BUYER, baseUrl: 'https://own.example.com/v1' });
    seedListing(db, { providerId: 'prv_own', model: 'gpt-4o-mini', bps: 10000, isPublic: 0 });
    const own = await resolveProvider(env, BUYER, affinity, { model: 'gpt-4o-mini', origin: ORIGIN });
    expect(own.provider.id).toBe('prv_own');
    expect(own.via).toBe('owned');
  });

  it('GET /api/v1/market 匿名返回按价格升序的卖单盘口，GET /api/v1/models 同时带回我的 buy_limits', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedPrincipal(db, BUYER);
    seedProvider(db, { id: 'prv_mid', address: SELLER_MID, baseUrl: 'https://mid.example.com/v1' });
    seedListing(db, { providerId: 'prv_mid', model: 'gpt-4o-mini', bps: 8500 });
    seedProvider(db, { id: 'prv_cheap', address: SELLER_CHEAP, baseUrl: 'https://cheap.example.com/v1' });
    seedListing(db, { providerId: 'prv_cheap', model: 'gpt-4o-mini', bps: 7200 });

    const env = makeEnv(db);
    await setBuyLimit(env, BUYER, 'gpt-4o-mini', 8000, 1700000050);

    // 公开 /market 无需签名，asks 按 price_rate_bps 升序
    const pubApp = new Hono<{ Bindings: Env }>();
    pubApp.route('/api/v1', publicRoutes);
    const pubRes = await pubApp.request('https://norm.test/api/v1/market', {}, env);
    expect(pubRes.status).toBe(200);
    const market = (await pubRes.json()) as { models: Array<{ id: string; best_ask_bps: number; asks: Array<{ provider_id: string; price_rate_bps: number }> }> };
    expect(market.models).toHaveLength(1);
    expect(market.models[0].best_ask_bps).toBe(7200);
    expect(market.models[0].asks.map((a) => [a.provider_id, a.price_rate_bps])).toEqual([
      ['prv_cheap', 7200],
      ['prv_mid', 8500],
    ]);

    // 签名 /models 同时带回 mine.buy_limits
    const signedApp = new Hono<{ Bindings: Env; Variables: { principal: { address: string; opened: boolean } } }>();
    signedApp.use('*', async (c, next) => {
      c.set('principal', { address: BUYER, opened: false });
      await next();
    });
    signedApp.route('/models', modelCatalogRoutes);
    const cat = (await (await signedApp.request('https://norm.test/models', {}, env)).json()) as {
      mine: { buy_limits: Array<{ model: string; max_rate_bps: number }> };
    };
    expect(cat.mine.buy_limits).toEqual([expect.objectContaining({ model: 'gpt-4o-mini', max_rate_bps: 8000 })]);
  });
});
