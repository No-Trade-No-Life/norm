/**
 * 模型目录的两片，以及「信任只管调用、不管看见」。
 *
 *   1. `GET /api/v1/models` 的 `site` 那片对谁都一样：新账户没配任何东西也看得见全站目录；
 *      `mine` 那片只装自己名下的上游与自己的白名单。
 *   2. 真实 SQLite（跑全量 migrations）：调用落在信任范围外时，`resolveProvider` 说的是
 *      「去加白名单」并带上白名单页地址，而不是含糊的「没有上游」；加上主机之后同一次调用就通。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { modelCatalogRoutes } from '../src/routes/model-catalog';
import { publicRoutes } from '../src/routes/public';
import { OFFICIAL_HOSTS } from '../src/host-catalog';
import { addTrustedHost, listProviders, resolveProvider, setTrustOfficialHosts } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-model-catalog';
const BOB = 'bob-model-catalog';
const CAROL = 'carol-model-catalog';
const POOL_OWNER = 'site-pool-owner';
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
    enabled = 1,
    protocol = 'openai-chat',
  }: {
    id: string;
    address: string;
    baseUrl: string;
    enabled?: number;
    protocol?: string;
  },
): void {
  seedPrincipal(db, address);
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
     VALUES (?, ?, ?, ?, 'sk-…1234', 'sealed', 'aes-256-gcm+worker-secret', ?, ?, 1700000000)`,
  ).run(id, address, id, baseUrl, protocol, enabled);
}

function seedModel(
  db: DatabaseSync,
  { providerId, model, isPublic = 0 }: { providerId: string; model: string; isPublic?: number },
): void {
  db.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps)
     VALUES (?, ?, 1700000000, NULL, ?, 10000)`,
  ).run(providerId, model, isPublic);
}

/** 一套有池子、有别人公开上架、也有自己私货的站：三片数据各说各的。 */
function seedSite(db: DatabaseSync): void {
  seedProvider(db, { id: 'prv_pool', address: POOL_OWNER, baseUrl: 'https://pool.example.com/v1' });
  seedModel(db, { providerId: 'prv_pool', model: 'pool-only', isPublic: 1 });

  seedProvider(db, { id: 'prv_alice', address: ALICE, baseUrl: 'https://alice.example.com/v1' });
  seedModel(db, { providerId: 'prv_alice', model: 'alice-private' });
  seedModel(db, { providerId: 'prv_alice', model: 'alice-listed', isPublic: 1 });

  seedProvider(db, { id: 'prv_bob', address: BOB, baseUrl: 'https://bob.example.com/v1' });
  seedModel(db, { providerId: 'prv_bob', model: 'bob-listed', isPublic: 1 });
  seedModel(db, { providerId: 'prv_bob', model: 'bob-private' });
}

/** 以某个地址的身份打一次管理面模型目录。 */
async function readCatalog(env: Env, address: string): Promise<Record<string, any>> {
  const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string; opened: boolean } } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/models', modelCatalogRoutes);
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: error.code, message: error.message }, error.status as 400)
      : c.json({ error: 'internal' }, 500),
  );
  const response = await app.request('https://norm.test/models', {}, env);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, any>;
}

describe('GET /api/v1/models 的两片切片', () => {
  it('site 对谁都一样：新账户、有上游的账户读到的是同一份', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const env = makeEnv(db);

    const alice = await readCatalog(env, ALICE);
    const bob = await readCatalog(env, BOB);
    const carol = await readCatalog(env, CAROL);

    // 全站那片一个字节都不差——它对谁都一样，正是它敢被缓存、被对比的前提。
    expect(carol.site).toEqual(alice.site);
    expect(bob.site).toEqual(alice.site);

    // 池子的、别家公开上架的都在；别家的私有型号一条都不该露。
    expect(alice.site.models.map((model: { id: string }) => model.id)).toEqual([
      'alice-listed',
      'bob-listed',
      'pool-only',
    ]);
    expect((alice.site.providers as Array<{ id: string }>).map((provider) => provider.id).sort()).toEqual([
      'prv_alice',
      'prv_bob',
      'prv_pool',
    ]);
    // 隐私：上游备注名 label 是持有者私密字段，全站切片绝不下发。
    for (const provider of alice.site.providers as Array<Record<string, unknown>>) {
      expect('label' in provider).toBe(false);
    }
  });

  it('上游备注名(label)对第三方严格隐藏：公开盘口、他人目录与他人列表均不暴露，本人切片保留', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    db.prepare('UPDATE providers SET label = ? WHERE id = ?').run('Alice 私密备注', 'prv_alice');
    db.prepare('UPDATE providers SET label = ? WHERE id = ?').run('Bob 个人账号名', 'prv_bob');
    db.prepare('UPDATE providers SET label = ? WHERE id = ?').run('站点内部池子备注', 'prv_pool');
    const env = makeEnv(db);

    // 1. 匿名公开盘口 GET /api/v1/market 不包含任何上游 label
    const pubApp = new Hono<{ Bindings: Env }>();
    pubApp.route('/api/v1', publicRoutes);
    const marketRes = await pubApp.request('https://norm.test/api/v1/market', {}, env);
    expect(marketRes.status).toBe(200);
    const marketBody = (await marketRes.json()) as { providers: Array<Record<string, unknown>> };
    expect(marketBody.providers.length).toBe(3);
    for (const provider of marketBody.providers) {
      expect('label' in provider).toBe(false);
    }
    expect(JSON.stringify(marketBody)).not.toContain('Alice 私密备注');
    expect(JSON.stringify(marketBody)).not.toContain('Bob 个人账号名');
    expect(JSON.stringify(marketBody)).not.toContain('站点内部池子备注');

    // 2. Alice 调 GET /api/v1/models：mine 保留自己的 label，site 与任何地方不漏 Bob / Pool 的 label
    const aliceCatalog = await readCatalog(env, ALICE);
    expect(aliceCatalog.mine.providers).toEqual([
      expect.objectContaining({ id: 'prv_alice', label: 'Alice 私密备注' }),
    ]);
    expect(JSON.stringify(aliceCatalog)).not.toContain('Bob 个人账号名');
    expect(JSON.stringify(aliceCatalog)).not.toContain('站点内部池子备注');

    // 3. listProviders（/api/v1/providers）：他人/公共池上游的 label 被清空为 null，自有上游保留
    const aliceProviders = await listProviders(env, ALICE, { includePublic: true });
    const byId = new Map(aliceProviders.map((p) => [p.id, p]));
    expect(byId.get('prv_alice')?.label).toBe('Alice 私密备注');
    expect(byId.get('prv_bob')?.label).toBeNull();
    expect(byId.get('prv_pool')?.label).toBeNull();
  });

  it('mine 只装自己的：自己的私有型号在内，别人的一行都没有', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const env = makeEnv(db);

    const alice = await readCatalog(env, ALICE);
    expect((alice.mine.providers as Array<{ id: string }>).map((provider) => provider.id)).toEqual(['prv_alice']);
    expect(alice.mine.models.map((model: { id: string }) => model.id)).toEqual(['alice-listed', 'alice-private']);
    expect(alice.mine.trust_official_hosts).toBe(true);
    expect(alice.mine.explicit_trusted_hosts).toEqual([]);
    expect(alice.mine.trusted_hosts).toEqual([...OFFICIAL_HOSTS]);

    // 新账户两片的关系：看得见全站，自己那片是空的。
    const carol = await readCatalog(env, CAROL);
    expect(carol.mine.providers).toEqual([]);
    expect(carol.mine.models).toEqual([]);
    expect(carol.site.models.length).toBeGreaterThan(0);
  });

  it('禁用的自有上游照列一行，但不贡献任何型号行', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedPrincipal(db, ALICE);
    seedProvider(db, { id: 'prv_off', address: ALICE, baseUrl: 'https://off.example.com/v1', enabled: 0 });
    seedModel(db, { providerId: 'prv_off', model: 'off-model' });

    const mine = (await readCatalog(makeEnv(db), ALICE)).mine as {
      providers: Array<{ id: string; enabled: number; count: number }>;
      models: unknown[];
    };
    expect(mine.providers).toHaveLength(1);
    expect(mine.providers[0]).toMatchObject({ id: 'prv_off', enabled: 0, count: 1 });
    expect(mine.models).toEqual([]);
  });
});

describe('信任只管调用，不管看见', () => {
  it('新账户能在目录里看见池子的型号；调用才要白名单，错误话带上页面地址', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const env = makeEnv(db);

    // 1. 目录里有它——先能选。
    const carol = await readCatalog(env, CAROL);
    expect((carol.site.models as Array<{ id: string }>).map((model) => model.id)).toContain('pool-only');

    // 2. 真调的时候才拦：403，并指名要加的那台主机与白名单页地址。
    const refused = await resolveProvider(env, CAROL, null, { model: 'pool-only', origin: ORIGIN }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(403);
    expect((refused as HttpError).code).toBe('model_untrusted');
    expect((refused as HttpError).message).toContain('pool.example.com');
    expect((refused as HttpError).message).toContain(`${ORIGIN}/#/provenance`);

    // 3. 把主机加进白名单，同一次调用就通了。
    await addTrustedHost(env, CAROL, 'pool.example.com', 1700000100);
    const choice = await resolveProvider(env, CAROL, null, { model: 'pool-only', origin: ORIGIN });
    expect(choice.provider.id).toBe('prv_pool');
    expect(choice.via).toBe('public');
  });

  it('自己有上游、但它跑不了这个型号时，说的仍是「去加白名单」而不是「没有这个型号」', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const env = makeEnv(db);

    // Alice 自己有一条（受信任），但它没有 pool-only：能跑它的只有白名单外的池子。
    const refused = await resolveProvider(env, ALICE, null, { model: 'pool-only', origin: ORIGIN }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).code).toBe('model_untrusted');
    expect((refused as HttpError).message).toContain('pool.example.com');
  });

  it('全站真的没有这个型号时，仍然是 model_not_served', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const env = makeEnv(db);

    const refused = await resolveProvider(env, ALICE, null, { model: 'nobody-has-this', origin: ORIGIN }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(404);
    expect((refused as HttpError).code).toBe('model_not_served');
  });

  it('自己有非音频上游（如 deepseek）、未信任 dashscope.aliyuncs.com 时，调用 qwen-audio-3.0-asr-flash 报 403 model_untrusted 而非 404 audio_not_served；加白后立即可用', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, {
      id: 'prv_alice_deepseek',
      address: ALICE,
      baseUrl: 'https://api.deepseek.com',
      protocol: 'deepseek',
    });
    seedModel(db, { providerId: 'prv_alice_deepseek', model: 'deepseek-tts' });
    seedProvider(db, {
      id: 'prv_pool_qwen',
      address: POOL_OWNER,
      baseUrl: 'https://dashscope.aliyuncs.com',
      protocol: 'qwen',
    });
    seedModel(db, { providerId: 'prv_pool_qwen', model: 'qwen-audio-3.0-asr-flash', isPublic: 1 });

    const audio = {
      kind: 'transcriptions' as const,
      model: 'qwen-audio-3.0-asr-flash',
      language: null,
      file: { bytes: new Uint8Array([1, 2, 3]), filename: 'sample.wav', mime: 'audio/wav' },
    };

    // 默认策略下 dashscope.aliyuncs.com 为官方直连，无需手工加白即可路由；
    // 关闭 trust_official_hosts 后则明确返回 403 model_untrusted 而非误导性的 404 audio_not_served。
    const defaultChoice = await resolveProvider(env, ALICE, null, {
      model: 'qwen-audio-3.0-asr-flash',
      audio,
      origin: ORIGIN,
    });
    expect(defaultChoice.provider.id).toBe('prv_pool_qwen');

    await setTrustOfficialHosts(env, ALICE, false, 1700000150);

    const refused = await resolveProvider(env, ALICE, null, {
      model: 'qwen-audio-3.0-asr-flash',
      audio,
      origin: ORIGIN,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(403);
    expect((refused as HttpError).code).toBe('model_untrusted');
    expect((refused as HttpError).message).toContain('dashscope.aliyuncs.com');
    expect((refused as HttpError).message).toContain(`${ORIGIN}/#/provenance`);

    await addTrustedHost(env, ALICE, 'dashscope.aliyuncs.com', 1700000200);
    const choice = await resolveProvider(env, ALICE, null, {
      model: 'qwen-audio-3.0-asr-flash',
      audio,
      origin: ORIGIN,
    });
    expect(choice.provider.id).toBe('prv_pool_qwen');
    expect(choice.via).toBe('public');
    expect(choice.listingRateBps).toBe(10_000);
  });

  it('白名单外只有不具备音频方言的上游挂了同名模型时，仍回 404 audio_not_served，不误导用户加白名单', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, {
      id: 'prv_alice_chat',
      address: ALICE,
      baseUrl: 'https://alice.example.com/v1',
      protocol: 'openai-chat',
    });
    seedProvider(db, {
      id: 'prv_bob_chat_fake_asr',
      address: BOB,
      baseUrl: 'https://fake-asr.example.com/v1',
      protocol: 'openai-chat',
    });
    seedModel(db, { providerId: 'prv_bob_chat_fake_asr', model: 'qwen-audio-3.0-asr-flash', isPublic: 1 });

    const refused = await resolveProvider(env, ALICE, null, {
      model: 'qwen-audio-3.0-asr-flash',
      audio: {
        kind: 'transcriptions',
        model: 'qwen-audio-3.0-asr-flash',
        language: null,
        file: { bytes: new Uint8Array([1]), filename: 'a.wav', mime: 'audio/wav' },
      },
      origin: ORIGIN,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(404);
    expect((refused as HttpError).code).toBe('audio_not_served');
  });

  it('搜索与视频等专用能力在受信任候选均不支持、但白名单外有对应能力上游时，同样报 403 model_untrusted', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, {
      id: 'prv_alice_chat',
      address: ALICE,
      baseUrl: 'https://alice.example.com/v1',
      protocol: 'openai-chat',
    });
    seedProvider(db, {
      id: 'prv_pool_deepseek',
      address: POOL_OWNER,
      baseUrl: 'https://api.deepseek.com',
      protocol: 'deepseek',
    });
    seedModel(db, { providerId: 'prv_pool_deepseek', model: 'deepseek-search', isPublic: 1 });
    await setTrustOfficialHosts(env, ALICE, false, 1700000150);

    const searchRefused = await resolveProvider(env, ALICE, null, {
      model: 'deepseek-search',
      search: 'deepseek-search',
      origin: ORIGIN,
    }).catch((error: unknown) => error);
    expect(searchRefused).toBeInstanceOf(HttpError);
    expect((searchRefused as HttpError).status).toBe(403);
    expect((searchRefused as HttpError).code).toBe('model_untrusted');
    expect((searchRefused as HttpError).message).toContain('api.deepseek.com');
  });
});


describe('盘口按近 30 天成交金额降序与容错', () => {
  it('绑定 ANALYTICS_SQL 时，/api/v1/market 与 /api/v1/models 附带 volume_nanos 并按成交金额降序返回', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const analyticsSql: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>() {
        const data = [
          { model: 'pool-only', token_billed_nanos: 900_000_000_000 },
          { model: 'bob-listed', token_billed_nanos: 25_000_000_000 },
          { model: 'alice-private', token_billed_nanos: 10_000_000_000 },
        ] as unknown as T[];
        return { data, rows: data.length, statistics: { elapsed_ms: 2, rows_read: data.length, bytes_read: 256 } };
      },
    };
    const env = { ...makeEnv(db), ANALYTICS_SQL: analyticsSql } as Env;

    const pubApp = new Hono<{ Bindings: Env }>();
    pubApp.route('/api/v1', publicRoutes);
    const marketRes = await pubApp.request('https://norm.test/api/v1/market', {}, env);
    expect(marketRes.status).toBe(200);
    const marketBody = (await marketRes.json()) as { models: Array<{ id: string; volume_nanos: number }> };
    expect(marketBody.models.map((m) => [m.id, m.volume_nanos])).toEqual([
      ['pool-only', 900_000_000_000],
      ['bob-listed', 25_000_000_000],
      ['alice-listed', 0],
    ]);

    const aliceCatalog = await readCatalog(env, ALICE);
    expect((aliceCatalog.site.models as Array<{ id: string; volume_nanos: number }>).map((m) => [m.id, m.volume_nanos])).toEqual([
      ['pool-only', 900_000_000_000],
      ['bob-listed', 25_000_000_000],
      ['alice-listed', 0],
    ]);
    expect((aliceCatalog.mine.models as Array<{ id: string; volume_nanos: number }>).map((m) => [m.id, m.volume_nanos])).toEqual([
      ['alice-private', 10_000_000_000],
      ['alice-listed', 0],
    ]);
  });

  it('ANALYTICS_SQL 查询异常时静默降级为 volume_nanos = 0，不影响盘口接口可用性', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seedSite(db);
    const brokenSql: AnalyticsSQLBinding = {
      async query() {
        throw new Error('simulated analytics outage');
      },
    };
    const env = { ...makeEnv(db), ANALYTICS_SQL: brokenSql } as Env;

    const pubApp = new Hono<{ Bindings: Env }>();
    pubApp.route('/api/v1', publicRoutes);
    const marketRes = await pubApp.request('https://norm.test/api/v1/market', {}, env);
    expect(marketRes.status).toBe(200);
    const marketBody = (await marketRes.json()) as { models: Array<{ id: string; volume_nanos: number }> };
    expect(marketBody.models.map((m) => [m.id, m.volume_nanos])).toEqual([
      ['alice-listed', 0],
      ['bob-listed', 0],
      ['pool-only', 0],
    ]);
  });
});
