/**
 * 自有上游渠道优先级（providers.priority）：
 *   1. API 创建、更新与校验：默认 0、支持正数与负数、拒绝非法值，列表按 priority DESC 排序；
 *   2. 选址收窄：数值越大越优先（+10 > 0 > -10，-5 > -10），同档保留多条走粘性与 rendezvous；
 *   3. 熔断降级与粘性自动回切：高优熔断后切至低优并写粘性，高优恢复后打破低优粘性自动回切；
 *   4. 模型与市场边界：模型硬约束优先于优先级；高优不支持该模型时不破坏低优快路径；
 *      他人上游的私有 priority 不参与公开市场撮合、也不在列表里泄露。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import type { Identity } from '../src/auth';
import { HttpError } from '../src/http';
import { nowSeconds } from '../src/ids';
import { providerRoutes } from '../src/routes/providers';
import {
  addTrustedHost,
  clearProviderCooldown,
  listProviders,
  rememberAffinity,
  resolveProvider,
  tripProviderCooldown,
} from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ME = 'priority-owner';
const SELLER = 'priority-seller';
const MODEL = 'gpt-5-mini';

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

function d1(db: DatabaseSync): Env['DB'] {
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta: { rows_read: number; rows_written: number } }>;
    run?: () => Promise<{ success: boolean; meta: { changes: number; rows_written: number } }>;
    first?: () => Promise<unknown>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      const results = db.prepare(sql).all(...params) as T[];
      return {
        results,
        meta: { rows_read: isWrite ? 0 : results.length, rows_written: isWrite ? written() : 0 },
      };
    },
    run: async () => {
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
  } as unknown as Env['DB'];
}

function makeEnv(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    NORM_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    MIN_BALANCE_NANOS: '1',
  } as unknown as Env;
}

function makeApp(address: string) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400 | 404);
    }
    throw error;
  });
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/providers', providerRoutes);
  return app;
}

function seedPrincipal(db: DatabaseSync, address: string): void {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at) VALUES (?, ?)').run(address, 1_700_000_000);
}

function seedProvider(
  db: DatabaseSync,
  opts: {
    id: string;
    address: string;
    label?: string;
    baseUrl?: string;
    priority?: number;
    models?: Array<{ model: string; isPublic?: boolean; rateBps?: number }>;
    modelsFetchedAt?: number;
    createdAt?: number;
  },
): void {
  seedPrincipal(db, opts.address);
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, priority, models_fetched_at, created_at)
     VALUES (?, ?, ?, ?, 'sk-…1234', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.address,
    opts.label ?? opts.id,
    opts.baseUrl ?? `https://${opts.id}.example/v1`,
    opts.priority ?? 0,
    opts.modelsFetchedAt ?? 0,
    opts.createdAt ?? 1_700_000_000,
  );
  for (const item of opts.models ?? []) {
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(opts.id, item.model, 1_700_000_000, item.isPublic ? 1 : 0, item.rateBps ?? 10_000);
  }
}

describe('providers.priority API 与校验', () => {
  it('创建与编辑支持默认 0、正数、负数，拒绝非法值，且列表按 priority DESC 排序', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    const env = makeEnv(db);
    const app = makeApp(ME);

    const post = (body: Record<string, unknown>) =>
      app.request(
        'https://norm.test/providers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );

    // 1. 缺省默认 0
    const rDefault = await post({
      label: 'Default',
      base_url: 'https://default.example/v1',
      provider_key: 'sk-default-1234',
    });
    expect(rDefault.status).toBe(201);
    const { id: idDefault } = (await rDefault.json()) as { id: string };

    // 2. 负数兜底 -10
    const rFallback = await post({
      label: 'Fallback',
      base_url: 'https://fallback.example/v1',
      provider_key: 'sk-fallback-1234',
      priority: -10,
    });
    expect(rFallback.status).toBe(201);
    const { id: idFallback } = (await rFallback.json()) as { id: string };

    // 3. 正数主力 +20
    const rPrimary = await post({
      label: 'Primary',
      base_url: 'https://primary.example/v1',
      provider_key: 'sk-primary-1234',
      priority: 20,
    });
    expect(rPrimary.status).toBe(201);
    const { id: idPrimary } = (await rPrimary.json()) as { id: string };

    // 4. 非法优先级一律 400 priority_invalid
    for (const bad of [1.5, '10', null, -1001, 1001]) {
      const res = await post({
        label: 'Bad',
        base_url: 'https://bad.example/v1',
        provider_key: 'sk-bad-1234',
        priority: bad,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('priority_invalid');
    }

    // 5. 列表按 priority DESC 排序
    const listRes = await app.request('https://norm.test/providers', {}, env);
    expect(listRes.status).toBe(200);
    const { items } = (await listRes.json()) as { items: Array<{ id: string; priority: number }> };
    expect(items.map((item) => [item.id, item.priority])).toEqual([
      [idPrimary, 20],
      [idDefault, 0],
      [idFallback, -10],
    ]);

    // 6. PATCH 可改 priority 为负数/正数；省略 priority 时保持原值
    const patchRes = await app.request(
      `https://norm.test/providers/${idDefault}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: -50 }),
      },
      env,
    );
    expect(patchRes.status).toBe(200);

    const patchKeepRes = await app.request(
      `https://norm.test/providers/${idDefault}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Default Renamed' }),
      },
      env,
    );
    expect(patchKeepRes.status).toBe(200);

    const afterList = (await (await app.request('https://norm.test/providers', {}, env)).json()) as {
      items: Array<{ id: string; priority: number }>;
    };
    expect(afterList.items.map((item) => [item.id, item.priority])).toEqual([
      [idPrimary, 20],
      [idFallback, -10],
      [idDefault, -50],
    ]);
  });

  it('公开市场他人上游不向调用方泄露持有者的私有 priority', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedPrincipal(db, ME);
    seedProvider(db, {
      id: 'prv_seller_pub',
      address: SELLER,
      priority: 99,
      models: [{ model: MODEL, isPublic: true, rateBps: 9000 }],
    });
    const rows = await listProviders(env, ME, { includePublic: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].mine).toBe(false);
    expect(rows[0].priority).toBe(0);
  });
});

describe('providers.priority 选址、降级与粘性回切', () => {
  it('按数值越大越优先收窄（+10 > 0 > -10，且 -5 > -10）', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedProvider(db, { id: 'p_fallback', address: ME, priority: -10, models: [{ model: MODEL }] });
    seedProvider(db, { id: 'p_default', address: ME, priority: 0, models: [{ model: MODEL }] });
    seedProvider(db, { id: 'p_primary', address: ME, priority: 10, models: [{ model: MODEL }] });

    for (let i = 0; i < 15; i += 1) {
      const choice = await resolveProvider(env, ME, { source: 'thread-id', value: `t-${i}` }, { model: MODEL });
      expect(choice.provider.id).toBe('p_primary');
    }

    // 禁用 +10 后，0 胜过 -10
    db.prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run('p_primary');
    const second = await resolveProvider(env, ME, null, { model: MODEL });
    expect(second.provider.id).toBe('p_default');

    // 禁用 0 并新增 -5 后，-5 胜过 -10
    db.prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run('p_default');
    seedProvider(db, { id: 'p_neg_higher', address: ME, priority: -5, models: [{ model: MODEL }] });
    const third = await resolveProvider(env, ME, null, { model: MODEL });
    expect(third.provider.id).toBe('p_neg_higher');
  });

  it('同优先级多条保留全部：不同会话经 rendezvous 均摊，同一会话保持粘性', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedProvider(db, { id: 'p_hi_a', address: ME, priority: 10, models: [{ model: MODEL }] });
    seedProvider(db, { id: 'p_hi_b', address: ME, priority: 10, models: [{ model: MODEL }] });
    seedProvider(db, { id: 'p_low', address: ME, priority: 0, models: [{ model: MODEL }] });

    const seen = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const key = { source: 'thread-id' as const, value: `same-tier-${i}` };
      const first = await resolveProvider(env, ME, key, { model: MODEL });
      seen.add(first.provider.id);
      const second = await resolveProvider(env, ME, key, { model: MODEL });
      expect(second.provider.id).toBe(first.provider.id);
      expect(second.sticky).toBe(true);
    }
    expect(seen).toEqual(new Set(['p_hi_a', 'p_hi_b']));
  });

  it('高优熔断时自动切下一档，高优恢复后打破低优粘性自动回切', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedProvider(db, { id: 'p_hi', address: ME, priority: 10, models: [{ model: MODEL }] });
    seedProvider(db, { id: 'p_lo', address: ME, priority: -10, models: [{ model: MODEL }] });

    const affinity = { source: 'thread-id' as const, value: 'thread-failover' };
    // 1. 正常走高优
    const r1 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r1.provider.id).toBe('p_hi');

    // 2. 高优熔断 → 切到负数兜底并刷新亲和
    const now = nowSeconds();
    await tripProviderCooldown(env, 'p_hi', now + 300, 'upstream_429');
    const r2 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r2.provider.id).toBe('p_lo');
    expect(r2.sticky).toBe(false);

    // 3. 高优仍在熔断期 → 稳定命中低优粘性快路径
    const r3 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r3.provider.id).toBe('p_lo');
    expect(r3.sticky).toBe(true);

    // 4. 高优恢复（解除熔断）→ 同一会话主动打破低优粘性，自动回切高优
    await clearProviderCooldown(env, ME, 'p_hi');
    const r4 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r4.provider.id).toBe('p_hi');
    expect(r4.sticky).toBe(false);

    // 5. 后续稳定粘在高优快路径
    const r5 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r5.provider.id).toBe('p_hi');
    expect(r5.sticky).toBe(true);
  });

  it('高优不支持某模型（或清单未知而低优明确支持）时，低优稳定命中粘性快路径', async () => {
    const db = migrate();
    const env = makeEnv(db);
    // p_hi 清单已知，但只含 other-model
    seedProvider(db, {
      id: 'p_hi_other_model',
      address: ME,
      priority: 10,
      modelsFetchedAt: 1_700_000_000,
      models: [{ model: 'other-model' }],
    });
    // p_hi_unknown 清单未知
    seedProvider(db, {
      id: 'p_hi_unknown',
      address: ME,
      priority: 20,
      modelsFetchedAt: 0,
    });
    // p_lo 明确支持 MODEL
    seedProvider(db, {
      id: 'p_lo_serving',
      address: ME,
      priority: -10,
      modelsFetchedAt: 1_700_000_000,
      models: [{ model: MODEL }],
    });

    const affinity = { source: 'thread-id' as const, value: 'thread-model-gate' };
    const r1 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r1.provider.id).toBe('p_lo_serving');

    // 下一次必须直接走粘性快路径（sticky: true），不能被 p_hi_other_model 或 p_hi_unknown 误打破
    const r2 = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(r2.provider.id).toBe('p_lo_serving');
    expect(r2.sticky).toBe(true);
  });

  it('他人公开市场的私有 priority 不干扰市场最低价撮合', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedPrincipal(db, ME);
    await addTrustedHost(env, ME, 'expensive.example', nowSeconds());
    await addTrustedHost(env, ME, 'cheap.example', nowSeconds());
    seedProvider(db, {
      id: 'p_expensive_high_pri',
      address: SELLER,
      baseUrl: 'https://expensive.example/v1',
      priority: 100,
      models: [{ model: MODEL, isPublic: true, rateBps: 10_000 }],
    });
    seedProvider(db, {
      id: 'p_cheap_low_pri',
      address: SELLER,
      baseUrl: 'https://cheap.example/v1',
      priority: -100,
      models: [{ model: MODEL, isPublic: true, rateBps: 8_000 }],
    });

    // 手工给 ME 写一条过期外的亲和不在测试范围内，直接选址应按最低价选中 cheap
    const choice = await resolveProvider(env, ME, null, { model: MODEL });
    expect(choice.via).toBe('public');
    expect(choice.provider.id).toBe('p_cheap_low_pri');

    // 即便先记住 cheap 的亲和，再次请求也继续命中 cheap
    await rememberAffinity(env, ME, 'manual-check', 'p_cheap_low_pri', nowSeconds());
    const stickyChoice = await resolveProvider(env, ME, { source: 'thread-id', value: 't-market' }, { model: MODEL });
    expect(stickyChoice.provider.id).toBe('p_cheap_low_pri');
  });
});
