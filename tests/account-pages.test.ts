import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import { uuidv7 } from '../src/ids';
import { accountRoutes } from '../src/routes/account';

/**
 * 账本拆页之后，每一页各查各的：明细页要顺带拿到上游名字（不再为几个名字拉一次全量聚合），
 * 聚合页要能吃时间窗（不再每次把整个历史扫一遍）。这两条都属于「查询边界」，只能靠对着真
 * SQLite 跑一次才看得见——本地 mock 会把 SQL 写错这件事瞒过去。
 */

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-ledger-pages';
const DAY_MS = 86_400_000;

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

/** 跑真 SQLite 的最小 D1 适配器：账本路由只用到 prepare/bind/first/all。 */
function d1(db: DatabaseSync): Env['DB'] {
  /** batch 里每条语句可能是读（`all`，含 RETURNING）或写（`run`）；只要求它自己能执行。 */
  type Bound = { all?: () => Promise<{ results: unknown[] }>; run?: () => Promise<unknown> };

  return {
    prepare(sql: string) {
      return {
        bind(...params: (string | number | null)[]) {
          return {
            first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
            all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[] }),
          };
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

function client(db: DatabaseSync) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string } } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address: ALICE });
    await next();
  });
  app.route('/account', accountRoutes);
  const env = { DB: d1(db) } as unknown as Env;
  return async (path: string) => (await app.request(`https://norm.test${path}`, {}, env)).json() as Promise<any>;
}

function insertRequest(
  db: DatabaseSync,
  options: { id: string; providerId: string; providerUser: string; fee: number; at: number },
): void {
  db.prepare(
    `INSERT INTO requests
       (id, address, provider_id, provider_user, consumer_id, consumer_user, base_url, model, status, status_code, latency_ms,
        input_tokens, cached_tokens, output_tokens, gas_fee_nanos, gas_billed_nanos, token_nanos, token_billed_nanos,
        fee_nanos, unbilled_nanos, spend_before_nanos, spend_after_nanos, created_at)
     VALUES (?, ?, ?, ?, 'con_1', ?, 'https://api.example.com/v1', 'gpt-4o-mini', 'ok', 200, 100,
             100, 0, 20, ?, ?, 0, 0, ?, 0, 0, ?, ?)`,
  ).run(
    options.id,
    ALICE,
    options.providerId,
    options.providerUser,
    ALICE,
    options.fee,
    options.fee,
    options.fee,
    options.fee,
    Math.floor(options.at / 1000),
  );
}

function fixture(): { db: DatabaseSync; recentId: string; oldId: string } {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const now = Date.now();
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ALICE,
    1_700_000_000,
    10_000_000,
  );
  for (const [id, label] of [
    ['prv_recent', '主力上游'],
    ['prv_old', '旧上游'],
  ] as const) {
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(id, ALICE, label, 'https://api.example.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
  }

  const recentId = uuidv7(now - 60_000);
  const oldId = uuidv7(now - 20 * DAY_MS);
  insertRequest(db, { id: recentId, providerId: 'prv_recent', providerUser: ALICE, fee: 4_000, at: now - 60_000 });
  insertRequest(db, { id: oldId, providerId: 'prv_old', providerUser: ALICE, fee: 2_000, at: now - 20 * DAY_MS });
  return { db, recentId, oldId };
}

describe('账本拆页后的查询边界', () => {
  it('明细页一次拿齐上游名字：provider_label 跟着请求行回来，不用再拉聚合', async () => {
    const { db } = fixture();
    const get = client(db);

    const feed = await get('/account/usage?limit=50');
    expect(feed.items.map((row: any) => row.provider_label)).toEqual(['主力上游', '旧上游']);
    // 面板要用的字段仍然齐全（明细页不依赖任何聚合端点）。
    expect(feed.items[0]).toMatchObject({ model: 'gpt-4o-mini', fee_nanos: 4_000, gas_billed_nanos: 4_000 });
  });

  it('聚合页吃时间窗：days=7 只数最近的行，缺省/0 才是全部', async () => {
    const { db } = fixture();
    const get = client(db);

    const recent = await get('/account/usage/by-provider?days=7');
    expect(recent.items).toHaveLength(1);
    expect(recent.items[0]).toMatchObject({ provider_id: 'prv_recent', provider_label: '主力上游', requests: 1 });

    const all = await get('/account/usage/by-provider');
    expect(all.items.map((row: any) => row.provider_id).sort()).toEqual(['prv_old', 'prv_recent']);

    const explicitAll = await get('/account/usage/by-provider?days=0');
    expect(explicitAll.items).toHaveLength(2);

    const byConsumer = await get('/account/usage/by-consumer?days=7');
    expect(byConsumer.items).toEqual([
      expect.objectContaining({ consumer_id: 'con_1', consumer_name: null, requests: 1, fee_nanos: 4_000 }),
    ]);
  });

  it('时间窗按 UUID v7 主键切，不是把整段历史读出来再过滤', async () => {
    const { db, recentId, oldId } = fixture();
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) FROM requests WHERE requests.address = ? AND requests.id > ?')
      .all(ALICE, uuidv7(Date.now() - 7 * DAY_MS - 1)) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes('USING PRIMARY KEY'))).toBe(true);
    // 边界本身：20 天前的行落在窗外，刚发生的那条落在窗内。
    expect(oldId < uuidv7(Date.now() - 7 * DAY_MS)).toBe(true);
    expect(recentId > uuidv7(Date.now() - 7 * DAY_MS - 1)).toBe(true);
  });
});

describe('Analytics Engine 聚合优先与零 D1 requests 扫描', () => {
  function aeClient(
    db: DatabaseSync,
    aeHandler: (req: AnalyticsSQLQuery, idx: number) => Promise<Record<string, unknown>[]> | Record<string, unknown>[],
  ) {
    const d1Sqls: string[] = [];
    const aeCalls: Array<{ query: string; params?: AnalyticsSQLQuery['params'] }> = [];
    const rawD1 = d1(db);
    const trackedD1 = {
      ...rawD1,
      prepare(sql: string) {
        d1Sqls.push(sql);
        return rawD1.prepare(sql);
      },
    } as unknown as Env['DB'];

    const binding: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>(req: AnalyticsSQLQuery) {
        const idx = aeCalls.length;
        aeCalls.push({ query: req.query, params: req.params });
        const data = (await aeHandler(req, idx)) as T[];
        return {
          data,
          rows: data.length,
          statistics: { elapsed_ms: 4, rows_read: data.length, bytes_read: 512 },
        };
      },
    };

    const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string } } }>();
    app.use('*', async (c, next) => {
      c.set('principal', { address: ALICE });
      await next();
    });
    app.route('/account', accountRoutes);
    const env = { DB: trackedD1, ANALYTICS_SQL: binding } as unknown as Env;
    return {
      d1Sqls,
      aeCalls,
      get: async (path: string) => (await app.request(`https://norm.test${path}`, {}, env)).json() as Promise<any>,
    };
  }

  it('/me 优先走 AE 聚合且不扫描 D1 requests（0 外部供给只发 1 次 AE 查询，保留 principals 永久请求数）', async () => {
    const { db } = fixture();
    db.prepare('UPDATE principals SET request_count = 42, external_earn_count = 0 WHERE address = ?').run(ALICE);
    const { get, d1Sqls, aeCalls } = aeClient(db, () => [
      {
        n: 10,
        input_tokens: 12_000,
        cached_tokens: 4_000,
        output_tokens: 3_000,
        gas_fee_nanos: 30_000,
        gas_billed_nanos: 30_000,
        token_nanos: 100_000,
        token_billed_nanos: 90_000,
        unbilled_nanos: 10_000,
        avg_first_token_ms: 320.4,
        avg_latency_ms: 1500.6,
        streamed_requests: 8,
        tps_tokens: 3_000,
        tps_ms: 15_000,
      },
    ]);

    const body = await get('/account/me');
    expect(aeCalls).toHaveLength(1);
    expect(aeCalls[0].query).toContain('index1 = $address');
    expect(d1Sqls.some((sql) => /FROM\s+requests\b/i.test(sql))).toBe(false);
    // 永久计数器 42 大于近 90 天窗口 10，顶层 requests 不回落
    expect(body.requests).toBe(42);
    expect(body.usage).toEqual({ input_tokens: 12_000, cached_tokens: 4_000, output_tokens: 3_000 });
    expect(body.billed).toEqual({
      gas_fee_nanos: 30_000,
      gas_billed_nanos: 30_000,
      token_nanos: 100_000,
      token_billed_nanos: 90_000,
      unbilled_nanos: 10_000,
    });
    expect(body.latency).toEqual({
      avg_first_token_ms: 320,
      avg_latency_ms: 1501,
      streamed_requests: 8,
      tps: 200,
    });
    expect(body.earned).toEqual({ requests: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, token_nanos: 0 });
  });

  it('/me 存在外部供给时并发查 2 次 AE（含 blob3 卖方聚合），同样 0 次 D1 requests 扫描', async () => {
    const { db } = fixture();
    db.prepare('UPDATE principals SET external_earn_count = 3 WHERE address = ?').run(ALICE);
    const { get, d1Sqls, aeCalls } = aeClient(db, (req) => {
      if (req.query.includes('blob3 = $address')) {
        return [{ n: 3, input_tokens: 500, cached_tokens: 100, output_tokens: 200, token_billed_nanos: 77_000 }];
      }
      return [{ n: 5, input_tokens: 1_000, cached_tokens: 0, output_tokens: 400, gas_fee_nanos: 5_000, gas_billed_nanos: 5_000, token_nanos: 0, token_billed_nanos: 0, unbilled_nanos: 0, avg_first_token_ms: 0, avg_latency_ms: 200, streamed_requests: 0, tps_tokens: 400, tps_ms: 1_000 }];
    });

    const body = await get('/account/me');
    expect(aeCalls).toHaveLength(2);
    expect(d1Sqls.some((sql) => /FROM\s+requests\b/i.test(sql))).toBe(false);
    expect(body.earned).toEqual({
      requests: 3,
      input_tokens: 500,
      cached_tokens: 100,
      output_tokens: 200,
      token_nanos: 77_000,
    });
  });

  it('/usage/by-consumer 与 /usage/by-provider 走 AE 聚合、轻量补全本户名称且不泄露他人上游 label', async () => {
    const { db } = fixture();
    db.prepare(
      `INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at)
       VALUES ('con_1', ?, '主应用', 'hash_1', 'nk-1…a', 1700000000)`,
    ).run(ALICE);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run('bob-seller', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES ('prv_bob', 'bob-seller', 'Bob私密名', 'https://api.example.com/v1', 'sk-b…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1, 1700000000)`,
    ).run();

    const { get, d1Sqls, aeCalls } = aeClient(db, (req) => {
      if (req.query.includes('GROUP BY blob4')) {
        return [
          { consumer_id: 'con_1', requests: 7, input_tokens: 700, cached_tokens: 70, output_tokens: 140, gas_fee_nanos: 7_000, token_nanos: 21_000 },
        ];
      }
      return [
        { provider_id: 'prv_recent', own_hits: 4, requests: 4, input_tokens: 400, cached_tokens: 0, output_tokens: 80, gas_fee_nanos: 4_000, token_nanos: 12_000 },
        { provider_id: 'prv_bob', own_hits: 0, requests: 3, input_tokens: 300, cached_tokens: 0, output_tokens: 60, gas_fee_nanos: 3_000, token_nanos: 9_000 },
      ];
    });

    const byConsumer = await get('/account/usage/by-consumer?days=30');
    expect(byConsumer.items).toEqual([
      {
        consumer_id: 'con_1',
        consumer_name: '主应用',
        key_hint: 'nk-1…a',
        requests: 7,
        input_tokens: 700,
        cached_tokens: 70,
        output_tokens: 140,
        gas_fee_nanos: 7_000,
        token_nanos: 21_000,
        fee_nanos: 28_000,
      },
    ]);

    const byProvider = await get('/account/usage/by-provider?days=30');
    expect(byProvider.items).toEqual([
      {
        provider_id: 'prv_recent',
        provider_label: '主力上游',
        is_own: 1,
        requests: 4,
        input_tokens: 400,
        cached_tokens: 0,
        output_tokens: 80,
        gas_fee_nanos: 4_000,
        token_nanos: 12_000,
        fee_nanos: 16_000,
      },
      {
        provider_id: 'prv_bob',
        provider_label: null,
        is_own: 0,
        requests: 3,
        input_tokens: 300,
        cached_tokens: 0,
        output_tokens: 60,
        gas_fee_nanos: 3_000,
        token_nanos: 9_000,
        fee_nanos: 12_000,
      },
    ]);

    expect(aeCalls).toHaveLength(2);
    expect(aeCalls.every((c) => Boolean(c.params && !Array.isArray(c.params) && (c.params as Record<string, unknown>).start))).toBe(true);
    expect(d1Sqls.some((sql) => /FROM\s+requests\b/i.test(sql))).toBe(false);
  });


  it('所有账户 AE 查询（含 /account/me 与 /account/earnings）均强制携带 timestamp >= $start，且 /earnings 仅按主键点查回表', async () => {
    const { db } = fixture();
    db.prepare(`INSERT INTO principals (address, created_at) VALUES (?, ?)`).run('bob_addr', 1_765_000_000);
    // 写入一条他人（BOB）调用 ALICE 上游产生的外部收入记录
    db.prepare(
      `INSERT INTO requests
         (id, address, provider_id, provider_user, consumer_id, consumer_user, base_url, model,
          status, status_code, latency_ms, input_tokens, cached_tokens, output_tokens,
          gas_fee_nanos, gas_billed_nanos, token_nanos, token_billed_nanos, fee_nanos, unbilled_nanos,
          spend_before_nanos, spend_after_nanos, earn_before_nanos, earn_after_nanos, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', 200, 120, 100, 0, 50, 3000, 3000, 9000, 9000, 12000, 0, 0, 12000, 0, 9000, ?)`,
    ).run('01a2d13d-2d00-7655-bd9e-4912799a80a9', 'bob_addr', 'prv_recent', ALICE, 'con_bob', 'bob_addr', 'https://api.example.com', 'gpt-5', 1_765_000_000);
    db.prepare(`UPDATE principals SET earn_nanos = 9000, external_earn_count = 1 WHERE address = ?`).run(ALICE);

    const { get, aeCalls, d1Sqls } = aeClient(db, (opts) => {
      if (opts.query.includes('SELECT index1 AS address, blob1 AS id')) {
        return [{ address: 'bob_addr', id: '01a2d13d-2d00-7655-bd9e-4912799a80a9' }];
      }
      if (opts.query.includes('blob3 = $address')) {
        return [{ n: 1, input_tokens: 100, cached_tokens: 0, output_tokens: 50, token_billed_nanos: 9000 }];
      }
      return [{ n: 1, input_tokens: 100, cached_tokens: 0, output_tokens: 50, gas_fee_nanos: 3000, gas_billed_nanos: 3000, token_nanos: 0, token_billed_nanos: 0, unbilled_nanos: 0, avg_first_token_ms: 0, avg_latency_ms: 100, streamed_requests: 0, tps_tokens: 50, tps_ms: 100 }];
    });

    await get('/account/me');
    const earnings = (await get('/account/earnings?limit=20')) as { items: Array<{ id: string; earn_after_nanos: number }> };

    expect(earnings.items).toHaveLength(1);
    expect(earnings.items[0].id).toBe('01a2d13d-2d00-7655-bd9e-4912799a80a9');
    expect(earnings.items[0].earn_after_nanos).toBe(9000);

    // 所有 AE 查询必须包含 timestamp >= $start 与非空 params.start
    expect(aeCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of aeCalls) {
      expect(call.query).toContain('timestamp >= $start');
      expect(typeof (call.params as Record<string, unknown>)?.start).toBe('string');
    }
    // D1 不得执行无主键条件的 requests 全表扫（仅允许包含 (r.address = ? AND r.id = ?) 主键点查）
    const requestSqls = d1Sqls.filter((sql) => /FROM\s+requests\b/i.test(sql));
    expect(requestSqls).toHaveLength(1);
    expect(requestSqls[0]).toContain('(r.address = ? AND r.id = ?)');
  });

  it('AE 瞬时异常时自动静默降级回 D1，不中断账户接口', async () => {
    const { db } = fixture();
    const { get, d1Sqls } = aeClient(db, () => {
      throw new Error('simulated AE timeout');
    });

    const body = await get('/account/usage/by-provider?days=7');
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ provider_id: 'prv_recent', provider_label: '主力上游', requests: 1 });
    expect(d1Sqls.some((sql) => /FROM\s+requests\b/i.test(sql))).toBe(true);
  });
});
