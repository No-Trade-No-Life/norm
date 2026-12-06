/**
 * 下游消费者策略配置底座（管理面 + 自查）：
 *   1. 迁移 0042：策略列默认宽松、不新增任何二级索引、consumer_models 是 WITHOUT ROWID；
 *   2. `principalFromConsumerKey`：一次 `consumers JOIN principals` 读全策略（0 额外 D1 读）；
 *   3. `/api/v1/consumers`：GET 列表（白名单批量查、不 N+1）、POST 初始策略、PATCH 局部更新
 *      （原子 budget_delta_nanos、reset_spent、白名单集合 diff、严格校验）；
 *   4. `GET /v1/consumer`：纯读自查（0 写库、0 Gas、不更新 last_used_at）、停用/过期/超预算仍 200、
 *      隐私边界（绝不返回主账户余额）。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import type { Identity, Principal } from '../src/auth';
import { authenticateConsumer } from '../src/auth';
import { consumerKeyHash, consumerKeyHint, newConsumerKey, principalFromConsumerKey } from '../src/consumers';
import { HttpError } from '../src/http';
import { consumerRoutes } from '../src/routes/consumers';
import { consumerRoutes as consumerSelfRoutes } from '../src/routes/consumer';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-consumer-policy';

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

type Counters = { reads: number; writes: number; sql: string[] };

/** 跑真 SQLite 的 D1 适配器：统计读/写语句，用来断言「0 写库」「单次 JOIN」「白名单只批量查一次」。 */
function d1(db: DatabaseSync, counters: Counters): Env['DB'] {
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta: { rows_read: number; rows_written: number } }>;
    run?: () => Promise<{ success: boolean; meta: { changes: number; rows_written: number } }>;
    first?: () => Promise<unknown>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => {
      counters.reads += 1;
      counters.sql.push(sql);
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    all: async <T>() => {
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      if (isWrite) counters.writes += 1;
      else counters.reads += 1;
      counters.sql.push(sql);
      const results = db.prepare(sql).all(...params) as T[];
      return {
        results,
        meta: { rows_read: isWrite ? 0 : results.length, rows_written: isWrite ? written() : 0 },
      };
    },
    run: async () => {
      counters.writes += 1;
      counters.sql.push(sql);
      db.prepare(sql).run(...params);
      return { success: true, meta: { changes: written(), rows_written: written() } };
    },
  });
  return {
    prepare(sql: string) {
      return {
        ...make(sql, []),
        bind(...params: (string | number | null)[]) {
          return make(sql, params);
        },
      };
    },
    async batch(statements: Bound[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const statement of statements) out.push(await statement.all?.());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as Env['DB'];
}

function makeEnv(db: DatabaseSync, counters: Counters): Env {
  return {
    DB: d1(db, counters),
    MIN_BALANCE_NANOS: '1000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;
}

function seedPrincipal(db: DatabaseSync, address: string, recharge = 1_000_000): void {
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, 1700000000, ?)').run(
    address,
    recharge,
  );
}

function seedConsumer(
  db: DatabaseSync,
  { id, key, name = id }: { id: string; key: string; name?: string },
): void {
  db.prepare(
    `INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at)
     VALUES (?, ?, ?, ?, ?, 1700000000)`,
  ).run(id, ALICE, name, consumerKeyHash(key), consumerKeyHint(key));
}

function managementApp(address: string) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/api/v1/consumers', consumerRoutes);
  app.onError((error) => {
    throw error;
  });
  return app;
}

function relayApp() {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.use('*', async (c, next) => {
    c.set('principal', await authenticateConsumer(c.req.raw, c.env));
    await next();
  });
  app.route('/v1', consumerSelfRoutes);
  app.onError((error) => {
    throw error;
  });
  return app;
}

type CallResult = { status: number; body: Record<string, unknown> } | { error: HttpError };

async function call(
  target: Hono<never>,
  env: Env,
  method: string,
  path: string,
  body?: unknown,
): Promise<CallResult> {
  try {
    const response = await target.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env as never,
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  } catch (error) {
    return { error: error as HttpError };
  }
}

describe('迁移 0042：策略列与 consumer_models', () => {
  it('策略列全部默认宽松，且新列上没有任何二级索引', () => {
    const db = migrate();
    const columns = db.prepare('PRAGMA table_info(consumers)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const byName = new Map(columns.map((column) => [column.name, column]));
    expect(byName.get('enabled')).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '1' });
    expect(byName.get('expires_at')).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });
    expect(byName.get('budget_nanos')).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });
    expect(byName.get('spent_nanos')).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
    expect(byName.get('allow_own_providers')).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '1' });
    expect(byName.get('allow_market')).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '1' });
    expect(byName.get('max_rate_bps')).toMatchObject({ type: 'INTEGER', notnull: 0, dflt_value: null });
    expect(byName.get('models_mode')).toMatchObject({ type: 'TEXT', notnull: 1, dflt_value: "'all'" });

    // 新列不进任何索引：否则结算那条按主键的 UPDATE 就会从 1 行写变成多行写。
    const indexes = db.prepare('PRAGMA index_list(consumers)').all() as Array<{ name: string }>;
    for (const index of indexes) {
      const info = db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>;
      for (const column of info) {
        expect(['id', 'address', 'key_sha256', 'created_at']).toContain(column.name);
      }
    }
  });

  it('consumer_models 是 WITHOUT ROWID 聚簇表、0 二级索引，并随消费者级联删除', () => {
    const db = migrate();
    const table = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'consumer_models'")
      .get() as { sql: string };
    expect(table.sql).toContain('WITHOUT ROWID');
    expect(table.sql).toContain('PRIMARY KEY (consumer_id, model)');
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'consumer_models'")
      .all() as Array<{ name: string }>;
    expect(indexes).toEqual([]);

    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_cascade', key: 'sk-norm-cascade' });
    db.prepare('INSERT INTO consumer_models (consumer_id, model, created_at) VALUES (?, ?, ?)').run(
      'cons_cascade',
      'gpt-test',
      1_700_000_000,
    );
    db.prepare('DELETE FROM consumers WHERE id = ?').run('cons_cascade');
    const rows = db.prepare('SELECT model FROM consumer_models').all();
    expect(rows).toEqual([]);
  });

  it('存量密钥升级后行为不变：默认启用、永不过期、无预算、自有与市场都放开、全部型号', () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_legacy', key: 'sk-norm-legacy' });
    const row = db
      .prepare(
        `SELECT enabled, expires_at, budget_nanos, spent_nanos, allow_own_providers, allow_market,
                max_rate_bps, models_mode
           FROM consumers WHERE id = 'cons_legacy'`,
      )
      .get() as Record<string, unknown>;
    expect(row).toEqual({
      enabled: 1,
      expires_at: null,
      budget_nanos: null,
      spent_nanos: 0,
      allow_own_providers: 1,
      allow_market: 1,
      max_rate_bps: null,
      models_mode: 'all',
    });
  });
});

describe('principalFromConsumerKey：单次 JOIN 读全策略', () => {
  it('一次 D1 读拿到策略字段与余额快照，停用/过期不改变鉴权结果', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    const key = newConsumerKey();
    seedConsumer(db, { id: 'cons_join', key, name: 'join-key' });
    db.prepare(
      `UPDATE consumers
          SET enabled = 0, expires_at = 123, budget_nanos = 900, spent_nanos = 100,
              allow_own_providers = 0, allow_market = 1, max_rate_bps = 8000, models_mode = 'allowlist'
        WHERE id = 'cons_join'`,
    ).run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const principal = await principalFromConsumerKey(makeEnv(db, counters), key);
    expect(counters.reads).toBe(1);
    expect(principal).toMatchObject({
      address: ALICE,
      consumerId: 'cons_join',
      consumerName: 'join-key',
      enabled: false,
      expiresAt: 123,
      budgetNanos: 900,
      spentNanos: 100,
      allowOwnProviders: false,
      allowMarket: true,
      maxRateBps: 8000,
      modelsMode: 'allowlist',
    });
  });

  it('无效或已撤销的密钥才回 401', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_revoked', key: 'sk-norm-revoked' });
    db.prepare('UPDATE consumers SET revoked_at = 1 WHERE id = ?').run('cons_revoked');
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await expect(principalFromConsumerKey(env, 'sk-norm-revoked')).rejects.toMatchObject({
      status: 401,
      code: 'consumer_key_invalid',
    });
    await expect(principalFromConsumerKey(env, 'sk-norm-missing')).rejects.toMatchObject({
      status: 401,
      code: 'consumer_key_invalid',
    });
  });
});

describe('/api/v1/consumers：创建、列表与策略字段', () => {
  it('只传 name 即可创建，返回完整默认策略与一次性明文密钥', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    const result = await call(managementApp(ALICE) as never, makeEnv(db, { reads: 0, writes: 0, sql: [] }), 'POST', '/api/v1/consumers', {
      name: '  my-key  ',
    });
    expect(result).toMatchObject({ status: 201 });
    if (!('body' in result)) throw new Error('expected body');
    expect(result.body).toMatchObject({
      name: 'my-key',
      enabled: true,
      expires_at: null,
      budget_nanos: null,
      spent_nanos: 0,
      allow_own_providers: true,
      allow_market: true,
      max_rate_bps: null,
      models_mode: 'all',
      models: [],
      last_used_at: null,
    });
    expect(String(result.body.key)).toMatch(/^sk-norm-/);
    expect(result.body.key_hint).toBe(consumerKeyHint(String(result.body.key)));

    const row = db.prepare('SELECT spent_nanos, enabled FROM consumers WHERE id = ?').get(String(result.body.id)) as Record<string, unknown>;
    expect(row).toEqual({ spent_nanos: 0, enabled: 1 });
  });

  it('创建时接受初始策略，且两个上游开关不能同时关掉', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    const created = await call(managementApp(ALICE) as never, env, 'POST', '/api/v1/consumers', {
      name: 'scoped',
      enabled: false,
      expires_at: 1_900_000_000,
      budget_nanos: 5_000_000,
      allow_own_providers: false,
      allow_market: true,
      max_rate_bps: 7500,
      models_mode: 'allowlist',
      models: [' gpt-a ', 'gpt-a', 'gpt-b', ''],
    });
    expect(created).toMatchObject({ status: 201 });
    if (!('body' in created)) throw new Error('expected body');
    expect(created.body).toMatchObject({
      enabled: false,
      expires_at: 1_900_000_000,
      budget_nanos: 5_000_000,
      allow_own_providers: false,
      allow_market: true,
      max_rate_bps: 7500,
      models_mode: 'allowlist',
      models: ['gpt-a', 'gpt-b'],
    });

    const invalid = await call(managementApp(ALICE) as never, env, 'POST', '/api/v1/consumers', {
      name: 'broken',
      allow_own_providers: false,
      allow_market: false,
    });
    expect(invalid).toMatchObject({ error: { status: 400, code: 'policy_invalid' } });
  });

  it('列表返回每把钥匙的完整策略，白名单只批量查一次（不做 N+1）', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_all', key: 'sk-norm-all' });
    seedConsumer(db, { id: 'cons_listed', key: 'sk-norm-listed' });
    db.prepare("UPDATE consumers SET models_mode = 'allowlist', budget_nanos = 100, spent_nanos = 10 WHERE id = 'cons_listed'").run();
    for (const model of ['m-b', 'm-a']) {
      db.prepare('INSERT INTO consumer_models (consumer_id, model, created_at) VALUES (?, ?, 1)').run(
        'cons_listed',
        model,
      );
    }
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const result = await call(managementApp(ALICE) as never, makeEnv(db, counters), 'GET', '/api/v1/consumers');
    expect(result).toMatchObject({ status: 200 });
    if (!('body' in result)) throw new Error('expected body');
    const items = result.body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    const listed = items.find((item) => item.id === 'cons_listed');
    expect(listed).toMatchObject({
      models_mode: 'allowlist',
      models: ['m-a', 'm-b'],
      budget_nanos: 100,
      spent_nanos: 10,
      enabled: true,
      allow_own_providers: true,
      allow_market: true,
    });
    const plain = items.find((item) => item.id === 'cons_all');
    expect(plain).toMatchObject({ models_mode: 'all', models: [] });
    for (const item of items) expect(item).not.toHaveProperty('key_sha256');
    const modelQueries = counters.sql.filter(
      (sql) => /^\s*SELECT consumer_id, model FROM consumer_models/i.test(sql),
    );
    expect(modelQueries).toHaveLength(1);
  });
});

describe('/api/v1/consumers/:id：PATCH 局部更新与严格校验', () => {
  it('budget_delta_nanos 原子增减，结果不得为负；与 budget_nanos 互斥', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_budget', key: 'sk-norm-budget' });
    const app = managementApp(ALICE) as never;
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });

    db.prepare('UPDATE consumers SET budget_nanos = 1000 WHERE id = ?').run('cons_budget');
    const minus = await call(app, env, 'PATCH', '/api/v1/consumers/cons_budget', { budget_delta_nanos: -400 });
    expect(minus).toMatchObject({ status: 200, body: { budget_nanos: 600 } });
    const plus = await call(app, env, 'PATCH', '/api/v1/consumers/cons_budget', { budget_delta_nanos: 100 });
    expect(plus).toMatchObject({ status: 200, body: { budget_nanos: 700 } });

    const negative = await call(app, env, 'PATCH', '/api/v1/consumers/cons_budget', {
      budget_delta_nanos: -701,
    });
    expect(negative).toMatchObject({ error: { status: 400, code: 'budget_negative' } });
    const unchanged = db.prepare('SELECT budget_nanos FROM consumers WHERE id = ?').get('cons_budget') as {
      budget_nanos: number;
    };
    expect(unchanged.budget_nanos).toBe(700);

    const conflict = await call(app, env, 'PATCH', '/api/v1/consumers/cons_budget', {
      budget_nanos: 1,
      budget_delta_nanos: 1,
    });
    expect(conflict).toMatchObject({ error: { status: 400, code: 'budget_conflict' } });

    const zero = await call(app, env, 'PATCH', '/api/v1/consumers/cons_budget', { budget_delta_nanos: 0 });
    expect(zero).toMatchObject({ error: { status: 400, code: 'budget_delta_invalid' } });
  });

  it('reset_spent 清零累计消费，budget_nanos: null 取消上限', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_reset', key: 'sk-norm-reset' });
    db.prepare('UPDATE consumers SET budget_nanos = 5000, spent_nanos = 4321 WHERE id = ?').run('cons_reset');
    const result = await call(
      managementApp(ALICE) as never,
      makeEnv(db, { reads: 0, writes: 0, sql: [] }),
      'PATCH',
      '/api/v1/consumers/cons_reset',
      { reset_spent: true, budget_nanos: null },
    );
    expect(result).toMatchObject({ status: 200, body: { spent_nanos: 0, budget_nanos: null } });
  });

  it('两个上游开关按最终生效值校验：只改一边也不能把两边都关掉', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_flags', key: 'sk-norm-flags' });
    const app = managementApp(ALICE) as never;
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });

    const first = await call(app, env, 'PATCH', '/api/v1/consumers/cons_flags', {
      allow_own_providers: false,
    });
    expect(first).toMatchObject({ status: 200, body: { allow_own_providers: false, allow_market: true } });
    const second = await call(app, env, 'PATCH', '/api/v1/consumers/cons_flags', { allow_market: false });
    expect(second).toMatchObject({ error: { status: 400, code: 'policy_invalid' } });
    const row = db.prepare('SELECT allow_own_providers, allow_market FROM consumers WHERE id = ?').get('cons_flags') as Record<string, unknown>;
    expect(row).toEqual({ allow_own_providers: 0, allow_market: 1 });
  });

  it('白名单按集合 diff 同步：新增/删除/去重/trim，清单没变 0 写库', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_models', key: 'sk-norm-models' });
    db.prepare("UPDATE consumers SET models_mode = 'allowlist' WHERE id = ?").run('cons_models');
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const app = managementApp(ALICE) as never;
    const env = makeEnv(db, counters);

    const added = await call(app, env, 'PATCH', '/api/v1/consumers/cons_models', {
      models: [' m-1 ', 'm-2', 'm-2', ''],
    });
    expect(added).toMatchObject({ status: 200, body: { models_mode: 'allowlist', models: ['m-1', 'm-2'] } });
    const rows = db
      .prepare('SELECT model FROM consumer_models WHERE consumer_id = ? ORDER BY model')
      .all('cons_models') as Array<{ model: string }>;
    expect(rows.map((row) => row.model)).toEqual(['m-1', 'm-2']);

    const before = counters.writes;
    const same = await call(app, env, 'PATCH', '/api/v1/consumers/cons_models', {
      models: ['m-2', 'm-1', 'm-1'],
    });
    expect(same).toMatchObject({ status: 200 });
    expect(counters.writes).toBe(before);

    const diffed = await call(app, env, 'PATCH', '/api/v1/consumers/cons_models', {
      models: ['m-2', 'm-3'],
    });
    expect(diffed).toMatchObject({ status: 200, body: { models: ['m-2', 'm-3'] } });
    const after = db
      .prepare('SELECT model FROM consumer_models WHERE consumer_id = ? ORDER BY model')
      .all('cons_models') as Array<{ model: string }>;
    expect(after.map((row) => row.model)).toEqual(['m-2', 'm-3']);
  });

  it('数值/类型非法一律 400，并给出清晰错误码', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_invalid', key: 'sk-norm-invalid' });
    const app = managementApp(ALICE) as never;
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: '   ' }, 'name_missing'],
      [{ enabled: 'yes' }, 'enabled_invalid'],
      [{ expires_at: 1.5 }, 'expires_at_invalid'],
      [{ expires_at: -1 }, 'expires_at_invalid'],
      [{ budget_nanos: -1 }, 'budget_invalid'],
      [{ budget_nanos: 1.2 }, 'budget_invalid'],
      [{ budget_delta_nanos: 1.2 }, 'budget_delta_invalid'],
      [{ max_rate_bps: 0 }, 'max_rate_bps_invalid'],
      [{ max_rate_bps: 10_001 }, 'max_rate_bps_invalid'],
      [{ models_mode: 'some' }, 'models_mode_invalid'],
      [{ models: 'gpt' }, 'models_invalid'],
      [{ models: [1] }, 'models_invalid'],
      [{ allow_own_providers: 'no' }, 'allow_own_providers_invalid'],
      [{ allow_market: 1 }, 'allow_market_invalid'],
      [{ reset_spent: 'yes' }, 'reset_spent_invalid'],
    ];
    for (const [body, code] of cases) {
      const result = await call(app, env, 'PATCH', '/api/v1/consumers/cons_invalid', body);
      expect(result, JSON.stringify(body)).toMatchObject({ error: { status: 400, code } });
    }
    const missing = await call(app, env, 'PATCH', '/api/v1/consumers/cons_missing', { name: 'x' });
    expect(missing).toMatchObject({ error: { status: 404, code: 'consumer_not_found' } });
  });

  it('原有 rotate / name / delete 路由保持向后兼容', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_legacy_route', key: 'sk-norm-old' });
    const app = managementApp(ALICE) as never;
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });

    const renamed = await call(app, env, 'POST', '/api/v1/consumers/cons_legacy_route/name', { name: 'new-name' });
    expect(renamed).toMatchObject({ status: 200, body: { name: 'new-name' } });
    const rotated = await call(app, env, 'POST', '/api/v1/consumers/cons_legacy_route/rotate');
    expect(rotated).toMatchObject({ status: 200 });
    if (!('body' in rotated)) throw new Error('expected body');
    expect(String(rotated.body.key)).toMatch(/^sk-norm-/);
    const removed = await call(app, env, 'DELETE', '/api/v1/consumers/cons_legacy_route');
    expect(removed).toMatchObject({ status: 200, body: { revoked: true } });
    const listed = await call(app, env, 'GET', '/api/v1/consumers');
    expect(listed).toMatchObject({ status: 200, body: { items: [] } });
  });
});

describe('GET /v1/consumer：纯读自查与隐私边界', () => {
  it('返回这把钥匙自己的策略；0 写库、0 Gas、不更新 last_used_at、不泄露主账户余额', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE, 9_999_999);
    const key = newConsumerKey();
    seedConsumer(db, { id: 'cons_self', key, name: 'self-key' });
    db.prepare("UPDATE consumers SET models_mode = 'allowlist', last_used_at = 1700000100 WHERE id = 'cons_self'").run();
    db.prepare('INSERT INTO consumer_models (consumer_id, model, created_at) VALUES (?, ?, 1)').run(
      'cons_self',
      'm-a',
    );
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const response = await relayApp().request(
      '/v1/consumer',
      { headers: { 'x-api-key': key } },
      makeEnv(db, counters) as never,
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      id: 'cons_self',
      name: 'self-key',
      key_hint: consumerKeyHint(key),
      enabled: true,
      expires_at: null,
      expired: false,
      budget_nanos: null,
      spent_nanos: 0,
      remaining_nanos: null,
      budget_exhausted: false,
      allow_own_providers: true,
      allow_market: true,
      max_rate_bps: null,
      models_mode: 'allowlist',
      models: ['m-a'],
      last_used_at: 1_700_000_100,
    });
    // 隐私边界：不出现主账户余额与主账户资源。
    for (const forbidden of ['balance_nanos', 'recharge_nanos', 'earn_nanos', 'gas_spend_nanos', 'token_spend_nanos', 'withdraw_nanos', 'address']) {
      expect(body).not.toHaveProperty(forbidden);
    }
    // 纯读：没有任何写语句，last_used_at 也没被顺手刷新。
    expect(counters.writes).toBe(0);
    const row = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get('cons_self') as {
      last_used_at: number;
    };
    expect(row.last_used_at).toBe(1_700_000_100);
  });

  it('停用、过期、预算耗尽仍回 200，并由字段说清原因', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    for (const id of ['cons_disabled', 'cons_expired', 'cons_exhausted']) {
      seedConsumer(db, { id, key: `sk-norm-${id}` });
    }
    db.prepare('UPDATE consumers SET enabled = 0 WHERE id = ?').run('cons_disabled');
    db.prepare('UPDATE consumers SET expires_at = 1 WHERE id = ?').run('cons_expired');
    db.prepare('UPDATE consumers SET budget_nanos = 100, spent_nanos = 0 WHERE id = ?').run('cons_exhausted');

    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    const app = relayApp();
    const disabled = await app.request('/v1/consumer', { headers: { 'x-api-key': 'sk-norm-cons_disabled' } }, env as never);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({ enabled: false, expired: false });

    const expired = await app.request('/v1/consumer', { headers: { 'x-api-key': 'sk-norm-cons_expired' } }, env as never);
    expect(expired.status).toBe(200);
    expect(await expired.json()).toMatchObject({ enabled: true, expired: true, expires_at: 1 });

    const exhausted = await app.request('/v1/consumer', { headers: { 'x-api-key': 'sk-norm-cons_exhausted' } }, env as never);
    expect(exhausted.status).toBe(200);
    expect(await exhausted.json()).toMatchObject({
      budget_nanos: 100,
      spent_nanos: 0,
      remaining_nanos: 100,
      budget_exhausted: true,
    });
  });

  it('无效或已撤销的密钥回 401', async () => {
    const db = migrate();
    seedPrincipal(db, ALICE);
    seedConsumer(db, { id: 'cons_dead', key: 'sk-norm-dead' });
    db.prepare('UPDATE consumers SET revoked_at = 2 WHERE id = ?').run('cons_dead');
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await expect(principalFromConsumerKey(env, 'sk-norm-dead')).rejects.toMatchObject({
      status: 401,
      code: 'consumer_key_invalid',
    });
  });
});
