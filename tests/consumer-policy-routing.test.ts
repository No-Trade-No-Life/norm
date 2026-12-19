/**
 * 下游消费者策略在转发面上的表现：
 *   1. 统一守卫：停用 / 过期 / 预算耗尽 / 型号白名单 → 403/402，且 0 写库、0 上游；
 *   2. 选址约束：`allow_own_providers` / `allow_market` / `max_rate_bps` 在完整选址与
 *      亲和快路径两处都生效，倍率与主账户 BUY LIMIT 取严；
 *   3. 预算扣账：设了 budget_nanos 时结算多写 1 行 consumers.spent_nanos（含自转自的 Token
 *      价值），没设预算时 0 额外写、0 额外 Gas；
 *   4. `GET /v1/models` 与 `/v1/models/:model` 遵守上游范围与型号白名单。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import type { Principal } from '../src/auth';
import { authenticateConsumer } from '../src/auth';
import { consumerKeyHash, consumerKeyHint, newConsumerKey } from '../src/consumers';
import {
  D1_ROW_WRITES,
  GAS_CONSUMER_BUDGET_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_FORWARD_BASE_NANOS,
  GAS_SCHEDULE,
  GAS_SETTLE_NANOS,
} from '../src/gas';
import { HttpError } from '../src/http';
import { relayRoutes } from '../src/routes/relay';
import { modelRoutes } from '../src/routes/models';
import { affinityHash } from '../src/routing';
import { chargeSettlement, rememberAffinity, resolveProvider, setBuyLimit, type RequestRecord } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ME = 'policy-caller';
const SELLER = 'policy-seller';
const MODEL = 'policy-model';

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

type Counters = { reads: number; writes: number; sql: string[] };

/** 跑真 SQLite 的 D1 适配器：统计语句，用来断言守卫路径 0 写库、白名单不查也不多查。 */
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
    MIN_BALANCE_NANOS: '1',
    AFFINITY_TTL_SECONDS: '604800',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    SIGNATURE_WINDOW_SECONDS: '60',
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
  } as unknown as Env;
}

function seedPrincipal(db: DatabaseSync, address: string, recharge = 10_000_000): void {
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, 1700000000, ?)').run(
    address,
    recharge,
  );
}

function seedConsumer(
  db: DatabaseSync,
  key: string,
  policy: {
    budget?: number | null;
    spent?: number;
    enabled?: number;
    expiresAt?: number | null;
    allowOwn?: number;
    allowMarket?: number;
    maxRate?: number | null;
    modelsMode?: 'all' | 'allowlist';
  } = {},
): string {
  const id = `cons_${key.slice(-6)}`;
  db.prepare(
    `INSERT INTO consumers
       (id, address, name, key_sha256, key_hint, created_at,
        enabled, expires_at, budget_nanos, spent_nanos, allow_own_providers, allow_market, max_rate_bps, models_mode)
     VALUES (?, ?, ?, ?, ?, 1700000000, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    ME,
    id,
    consumerKeyHash(key),
    consumerKeyHint(key),
    policy.enabled ?? 1,
    policy.expiresAt ?? null,
    policy.budget ?? null,
    policy.spent ?? 0,
    policy.allowOwn ?? 1,
    policy.allowMarket ?? 1,
    policy.maxRate ?? null,
    policy.modelsMode ?? 'all',
  );
  return id;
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

function relayApp(auth: 'key' | Principal) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.use('*', async (c, next) => {
    if (auth === 'key') c.set('principal', await authenticateConsumer(c.req.raw, c.env));
    else c.set('principal', auth);
    await next();
  });
  app.route('/v1', relayRoutes);
  app.onError((error) => {
    throw error;
  });
  return app;
}

function modelsApp(principal: Principal) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  app.route('/v1/models', modelRoutes);
  app.onError((error) => {
    throw error;
  });
  return app;
}

function principalOf(overrides: Partial<Principal> = {}): Principal {
  return {
    address: ME,
    consumerId: 'cons_models',
    balanceNanos: 10_000_000,
    consumerLastUsedAt: null,
    consumerName: 'models',
    consumerKeyHint: 'sk-norm-…test',
    consumerCreatedAt: 1_700_000_000,
    enabled: true,
    expiresAt: null,
    budgetNanos: null,
    spentNanos: 0,
    allowOwnProviders: true,
    allowMarket: true,
    maxRateBps: null,
    modelsMode: 'all',
    ...overrides,
  };
}

async function chat(app: ReturnType<typeof relayApp>, env: Env, key: string, model = MODEL) {
  try {
    const response = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      },
      env as never,
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  } catch (error) {
    return { error: error as HttpError };
  }
}

async function resolve(db: DatabaseSync, request: Parameters<typeof resolveProvider>[3]) {
  const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
  try {
    return { choice: await resolveProvider(env, ME, null, request) };
  } catch (error) {
    return { error: error as HttpError };
  }
}

describe('统一策略守卫：403/402，0 写库、0 上游', () => {
  it('停用的钥匙 → 403 consumer_disabled，没有任何 D1 写', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    const key = newConsumerKey();
    seedConsumer(db, key, { enabled: 0 });
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const result = await chat(relayApp('key'), makeEnv(db, counters), key);
    expect(result).toMatchObject({ error: { status: 403, code: 'consumer_disabled' } });
    expect(counters.writes).toBe(0);
  });

  it('过期的钥匙 → 403 consumer_expired，没有任何 D1 写', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    const key = newConsumerKey();
    seedConsumer(db, key, { expiresAt: 1 });
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const result = await chat(relayApp('key'), makeEnv(db, counters), key);
    expect(result).toMatchObject({ error: { status: 403, code: 'consumer_expired' } });
    expect(counters.writes).toBe(0);
  });

  it('预算剩余低于安全阈值 → 402 consumer_budget_exceeded（自转自也不豁免），没有任何 D1 写', async () => {
    const db = migrate();
    seedOwnerProvider(db);
    const key = newConsumerKey();
    seedConsumer(db, key, { budget: 2_000, spent: 0 });
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const result = await chat(relayApp('key'), makeEnv(db, counters), key);
    expect(result).toMatchObject({ error: { status: 402, code: 'consumer_budget_exceeded' } });
    expect(counters.writes).toBe(0);
  });

  it('型号不在白名单 → 403 model_not_allowed（1 次点查、0 写库）；命中则继续走到选址', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    const key = newConsumerKey();
    const id = seedConsumer(db, key, { modelsMode: 'allowlist' });
    db.prepare('INSERT INTO consumer_models (consumer_id, model, created_at) VALUES (?, ?, 1)').run(id, 'allowed-model');
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const env = makeEnv(db, counters);
    const app = relayApp('key');

    const denied = await chat(app, env, key, 'other-model');
    expect(denied).toMatchObject({ error: { status: 403, code: 'model_not_allowed' } });
    expect(counters.writes).toBe(0);
    const pointQueries = counters.sql.filter((sql) => /FROM consumer_models WHERE consumer_id = \? AND model = \?/i.test(sql));
    expect(pointQueries).toHaveLength(1);

    // 命中白名单：守卫放行，随后因为没有上游而 provider_missing（证明它确实走到了选址，并由转发面统一结算 400 Gas）。
    const passed = await chat(app, env, key, 'allowed-model');
    expect(passed).toMatchObject({ status: 400, body: { error: 'provider_missing' } });
  });

  it('models_mode = all 时 0 次 consumer_models 查询', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    const key = newConsumerKey();
    seedConsumer(db, key);
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    await chat(relayApp('key'), makeEnv(db, counters), key);
    expect(counters.sql.some((sql) => /consumer_models/i.test(sql))).toBe(false);
  });
});

function seedOwnerProvider(db: DatabaseSync, model = MODEL): void {
  seedPrincipal(db, ME);
  seedProvider(db, { id: 'prv_own', address: ME, baseUrl: 'https://api.openai.com/v1' });
  seedListing(db, { providerId: 'prv_own', model, bps: 10_000, isPublic: 0 });
}

function seedMarket(db: DatabaseSync, { bps = 10_000, model = MODEL } = {}): void {
  seedPrincipal(db, SELLER, 0);
  seedProvider(db, { id: 'prv_seller', address: SELLER, baseUrl: 'https://seller.example.com/v1' });
  seedListing(db, { providerId: 'prv_seller', model, bps });
  db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, 1)').run(
    ME,
    'seller.example.com',
  );
}

describe('选址约束：allow_own_providers / allow_market', () => {
  it('禁自有 → 走市场上的公开卖单；禁市场 → 只走自有上游', async () => {
    const db = migrate();
    seedOwnerProvider(db);
    seedMarket(db);
    const noOwn = await resolve(db, { model: MODEL, allowOwnProviders: false });
    expect(noOwn).toMatchObject({ choice: { provider: { id: 'prv_seller' }, via: 'public' } });
    const noMarket = await resolve(db, { model: MODEL, allowMarket: false });
    expect(noMarket).toMatchObject({ choice: { provider: { id: 'prv_own' }, via: 'owned' } });
  });

  it('只剩被禁掉的一类上游时给出 403 consumer_route_forbidden', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db);
    const result = await resolve(db, { model: MODEL, allowMarket: false });
    expect(result).toMatchObject({ error: { status: 403, code: 'consumer_route_forbidden' } });

    const both = await resolve(db, { model: MODEL, allowOwnProviders: false, allowMarket: false });
    expect(both).toMatchObject({ error: { status: 403, code: 'consumer_route_forbidden' } });
  });

  it('余额低于安全阈值且禁止自有 → 402 insufficient_balance', async () => {
    const db = migrate();
    seedOwnerProvider(db);
    seedMarket(db);
    const result = await resolve(db, {
      model: MODEL,
      ownedOnly: true,
      allowOwnProviders: false,
    });
    expect(result).toMatchObject({ error: { status: 402, code: 'insufficient_balance' } });
  });

  it('max_rate_bps 与主账户 BUY LIMIT 取严，并在错误话里说清是哪一条', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db, { bps: 12_000 });

    const tooExpensive = await resolve(db, { model: MODEL, consumerMaxRateBps: 10_000 });
    expect(tooExpensive).toMatchObject({ error: { status: 409, code: 'buy_limit_exceeded' } });
    expect(String((tooExpensive as { error: HttpError }).error.message)).toContain('max_rate_bps');

    const lenient = await resolve(db, { model: MODEL, consumerMaxRateBps: 13_000 });
    expect(lenient).toMatchObject({ choice: { provider: { id: 'prv_seller' }, listingRateBps: 12_000 } });

    // 账户 BUY LIMIT 更严：钥匙放到 100%，仍按 90% 卡住，并且错误话指向 BUY LIMIT。
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await setBuyLimit(env, ME, MODEL, 9_000, 1_700_000_000);
    const accountBinding = await resolve(db, { model: MODEL, consumerMaxRateBps: 10_000 });
    expect(accountBinding).toMatchObject({ error: { status: 409, code: 'buy_limit_exceeded' } });
    expect(String((accountBinding as { error: HttpError }).error.message)).toContain('BUY LIMIT');

    // 钥匙更严：账户放到 100%，钥匙 90% 生效，错误话指向 max_rate_bps。
    await setBuyLimit(env, ME, MODEL, 10_000, 1_700_000_000);
    const keyBinding = await resolve(db, { model: MODEL, consumerMaxRateBps: 9_000 });
    expect(keyBinding).toMatchObject({ error: { status: 409, code: 'buy_limit_exceeded' } });
    expect(String((keyBinding as { error: HttpError }).error.message)).toContain('max_rate_bps');
  });
});

describe('亲和快路径同样尊重钥匙策略', () => {
  it('亲和钉住自有上游，但钥匙禁止自有 → 回落到市场卖单', async () => {
    const db = migrate();
    seedOwnerProvider(db);
    seedMarket(db);
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await rememberAffinity(env, ME, affinityHash(ME, 'thread-1'), 'prv_own', Math.floor(Date.now() / 1000));
    const result = await resolveProvider(env, ME, { source: 'thread-id', value: 'thread-1' }, {
      model: MODEL,
      allowOwnProviders: false,
    });
    expect(result).toMatchObject({ provider: { id: 'prv_seller' }, via: 'public', sticky: false });
  });

  it('亲和钉住市场上的卖单，但钥匙禁止市场 → 403，而不是偷偷沿用旧亲和', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db);
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await rememberAffinity(env, ME, affinityHash(ME, 'thread-2'), 'prv_seller', Math.floor(Date.now() / 1000));
    await expect(
      resolveProvider(env, ME, { source: 'thread-id', value: 'thread-2' }, { model: MODEL, allowMarket: false }),
    ).rejects.toMatchObject({ status: 403, code: 'consumer_route_forbidden' });
  });

  it('亲和钉住的卖单超过钥匙倍率上限 → 亲和失效并回落到 409', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db, { bps: 12_000 });
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    await rememberAffinity(env, ME, affinityHash(ME, 'thread-3'), 'prv_seller', Math.floor(Date.now() / 1000));
    await expect(
      resolveProvider(env, ME, { source: 'thread-id', value: 'thread-3' }, {
        model: MODEL,
        consumerMaxRateBps: 10_000,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'buy_limit_exceeded' });
  });
});

describe('闸门 B：预算帽才多算一条 consumers 行写', () => {
  it('同一余额下，有预算帽的钥匙在闸门 B 被 402 挡住，无预算帽的钥匙照样放行', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db, { bps: 10_000 });
    const budgetKey = newConsumerKey();
    seedConsumer(db, budgetKey, { budget: 1_000_000 });
    const plainKey = newConsumerKey();
    seedConsumer(db, plainKey);
    // 他人上游不看 Gas 垫付（自转自才有那条豁免），余额刚好覆盖无预算帽的完整执行，
    // 差 1,000 纳覆盖不了预算累计那一行。
    db.prepare('UPDATE principals SET recharge_nanos = 5500 WHERE address = ?').run(ME);
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    const app = relayApp('key');

    const budget = await chat(app, env, budgetKey);
    expect(budget).toMatchObject({ error: { status: 402, code: 'insufficient_balance' } });
    expect(String((budget as { error: HttpError }).error.message)).toContain('预计需要');

    // 无预算帽：闸门 B 通过，走到解封上游密钥这一步（测试里 sealed_key 是占位密文）。
    const plain = await chat(app, env, plainKey);
    expect(plain).toMatchObject({ status: 502, body: { error: 'provider_credential_unavailable' } });
  });

  it('GAS_CONSUMER_BUDGET_NANOS = 1 行写 × 1,000 纳', () => {
    expect(D1_ROW_WRITES.consumer_budget).toBe(1);
    expect(GAS_CONSUMER_BUDGET_NANOS).toBe(GAS_SCHEDULE.d1_row_write);
    expect(GAS_CONSUMER_TOUCH_NANOS).toBe(GAS_CONSUMER_BUDGET_NANOS);
    expect(GAS_FORWARD_BASE_NANOS + GAS_SETTLE_NANOS).toBeGreaterThan(0);
  });
});

describe('结算：spent_nanos 累计与 1 行写 Gas', () => {
  function record(overrides: Partial<RequestRecord>): RequestRecord {
    return {
      requestId: 'req_consumer_budget',
      address: ME,
      providerId: 'prv_seller',
      providerUser: SELLER,
      consumerUser: ME,
      consumerId: 'cons_budget',
      baseUrl: 'https://seller.example.com/v1',
      model: MODEL,
      status: 'ok',
      statusCode: 200,
      latencyMs: 10,
      firstTokenMs: null,
      inputTokens: 10,
      cachedTokens: 0,
      outputTokensTokens: 0,
      audioMs: 0,
      audioCharacters: 0,
      imageCount: 0,
      imagePixels: 0,
      gasFeeNanos: 1_000,
      tokenNanos: 500,
      priceRateBps: 10_000,
      feeNanos: 0,
      unbilledNanos: 0,
      at: 1_700_000_000,
      ...overrides,
    } as RequestRecord;
  }

  it('设了预算帽：spent_nanos 累计 gas+token，并把那条 UPDATE 的实测行写计进 rowsWritten', async () => {
    const db = migrate();
    seedPrincipal(db, ME, 100_000);
    seedPrincipal(db, SELLER, 0);
    seedConsumer(db, newConsumerKey(), { budget: 10_000_000 });
    db.prepare("UPDATE consumers SET id = 'cons_budget' WHERE id LIKE 'cons_%'").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const charge = await chargeSettlement(makeEnv(db, counters), record({}), false, true);
    expect(charge).toMatchObject({ collected: true, gasBilledNanos: 1_000, tokenBilledNanos: 500, rowsWritten: 3 });
    const spent = db.prepare("SELECT spent_nanos FROM consumers WHERE id = 'cons_budget'").get() as {
      spent_nanos: number;
    };
    expect(spent.spent_nanos).toBe(1_500);
    expect(counters.sql.some((sql) => /UPDATE consumers SET spent_nanos = spent_nanos \+ \?/i.test(sql))).toBe(true);
  });

  it('设了预算帽且自转自：Token 价值同样计入 spent_nanos（否则预算帽会被自有上游绕过）', async () => {
    const db = migrate();
    seedPrincipal(db, ME, 100_000);
    seedConsumer(db, newConsumerKey(), { budget: 10_000_000 });
    db.prepare("UPDATE consumers SET id = 'cons_budget' WHERE id LIKE 'cons_%'").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const charge = await chargeSettlement(
      makeEnv(db, counters),
      record({ providerUser: ME, providerId: 'prv_own' }),
      false,
      true,
    );
    expect(charge.rowsWritten).toBe(2);
    const spent = db.prepare("SELECT spent_nanos FROM consumers WHERE id = 'cons_budget'").get() as {
      spent_nanos: number;
    };
    expect(spent.spent_nanos).toBe(1_500);
  });

  it('没设预算帽：完全不写 consumers，spent_nanos 保持 0（稳态 0 额外写）', async () => {
    const db = migrate();
    seedPrincipal(db, ME, 100_000);
    seedPrincipal(db, SELLER, 0);
    seedConsumer(db, newConsumerKey());
    db.prepare("UPDATE consumers SET id = 'cons_plain' WHERE id LIKE 'cons_%'").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const charge = await chargeSettlement(makeEnv(db, counters), record({}), false, false);
    expect(charge.rowsWritten).toBe(2);
    expect(counters.sql.some((sql) => /UPDATE consumers SET spent_nanos/i.test(sql))).toBe(false);
    const spent = db.prepare("SELECT spent_nanos FROM consumers WHERE id = 'cons_plain'").get() as {
      spent_nanos: number;
    };
    expect(spent.spent_nanos).toBe(0);
  });
});

describe('GET /v1/models：上游范围与型号白名单', () => {
  it('禁止自有上游时清单只报市场上的来源', async () => {
    const db = migrate();
    seedOwnerProvider(db, 'own-model');
    seedMarket(db, { model: 'pool-model' });
    db.prepare("UPDATE providers SET scope = 'pool' WHERE id = 'prv_seller'").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const app = modelsApp(principalOf({ allowOwnProviders: false }));
    const response = await app.request('/v1/models', {}, makeEnv(db, counters) as never);
    const body = (await response.json()) as { data: Array<{ id: string }> };
    expect(response.status).toBe(200);
    expect(body.data.map((item) => item.id)).toEqual(['pool-model']);
    expect(counters.writes).toBe(0);
  });

  it('allowlist 只返回白名单型号；/:model 对白名单外型号回 403', async () => {
    const db = migrate();
    seedOwnerProvider(db, 'model-a');
    seedListing(db, { providerId: 'prv_own', model: 'model-b', bps: 10_000, isPublic: 0 });
    seedConsumer(db, newConsumerKey());
    db.prepare("UPDATE consumers SET id = 'cons_models', models_mode = 'allowlist' WHERE id LIKE 'cons_%'").run();
    db.prepare("INSERT INTO consumer_models (consumer_id, model, created_at) VALUES ('cons_models', 'model-b', 1)").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const app = modelsApp(principalOf({ modelsMode: 'allowlist', consumerId: 'cons_models' }));
    const env = makeEnv(db, counters);

    const list = await app.request('/v1/models', {}, env as never);
    const body = (await list.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((item) => item.id)).toEqual(['model-b']);

    await expect(app.request('/v1/models/model-a', {}, env as never)).rejects.toMatchObject({
      status: 403,
      code: 'model_not_allowed',
    });

    const allowed = await app.request('/v1/models/model-b', {}, env as never);
    expect(allowed.status).toBe(200);
    expect(counters.writes).toBe(0);
  });

  it('模型列表 = 自有 + 已信任市场提供方：别家只露公开行，未信任的整条不露', async () => {
    const db = migrate();
    seedOwnerProvider(db, 'own-model');
    seedMarket(db, { model: 'listed-model' });
    // 同一个卖家还有一条没公开的私有型号：别家看不见。
    seedListing(db, { providerId: 'prv_seller', model: 'seller-private', bps: 10_000, isPublic: 0 });
    // 另一条市场提供方的主机不在白名单里：整条不进入列表。
    seedPrincipal(db, 'untrusted-seller', 0);
    seedProvider(db, {
      id: 'prv_untrusted',
      address: 'untrusted-seller',
      baseUrl: 'https://untrusted.example.com/v1',
    });
    seedListing(db, { providerId: 'prv_untrusted', model: 'untrusted-model', bps: 10_000 });

    const app = modelsApp(principalOf());
    const env = makeEnv(db, { reads: 0, writes: 0, sql: [] });
    const response = await app.request('/v1/models', {}, env as never);
    const body = (await response.json()) as { data: Array<{ id: string }> };
    // 有自有上游也不再把市场整批挤掉（不再整表级自有优先）。
    expect(body.data.map((item) => item.id)).toEqual(['listed-model', 'own-model']);

    const listed = await app.request('/v1/models/listed-model', {}, env as never);
    expect(listed.status).toBe(200);
    await expect(app.request('/v1/models/seller-private', {}, env as never)).rejects.toMatchObject({
      status: 404,
      code: 'model_not_found',
    });
  });

  it('禁止市场且没有自有上游时清单为空（0 写库）', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedMarket(db);
    db.prepare("UPDATE providers SET scope = 'pool' WHERE id = 'prv_seller'").run();
    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const app = modelsApp(principalOf({ allowMarket: false }));
    const response = await app.request('/v1/models', {}, makeEnv(db, counters) as never);
    const body = (await response.json()) as { data: unknown[] };
    expect(response.status).toBe(200);
    expect(body.data).toEqual([]);
    expect(counters.writes).toBe(0);
  });

  it('按 ?kind=tts / sst / stt / image / chat 过滤模型清单并拒绝未知 kind', async () => {
    const db = migrate();
    seedPrincipal(db, ME);
    seedProvider(db, {
      id: 'prv_qwen',
      address: ME,
      baseUrl: 'https://dashscope.aliyuncs.com',
    });
    db.prepare("UPDATE providers SET protocol = 'qwen' WHERE id = 'prv_qwen'").run();
    seedListing(db, { providerId: 'prv_qwen', model: 'gpt-5.4', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'gemini-2.5-pro', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'qwen3.8-omni-flash', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'pixverse-v7', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'gpt-image', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'deepseek-tts', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'eleven_v3', bps: 10_000, isPublic: 0 });
    seedListing(db, { providerId: 'prv_qwen', model: 'scribe_v2', bps: 10_000, isPublic: 0 });

    const counters: Counters = { reads: 0, writes: 0, sql: [] };
    const app = modelsApp(principalOf({ allowMarket: false }));
    const env = makeEnv(db, counters);

    // 1) ?kind=tts 只返回专用语音合成模型，不含聊天/多模态全能/视频/ASR/图像模型
    const ttsRes = await app.request('/v1/models?kind=tts', {}, env as never);
    const ttsBody = (await ttsRes.json()) as { data: Array<{ id: string }> };
    expect(ttsRes.status).toBe(200);
    expect(ttsBody.data.map((item) => item.id)).toEqual([
      'cosyvoice-v3.5-flash',
      'cosyvoice-v3.5-plus',
      'deepseek-tts',
      'eleven_v3',
      'qwen-audio-3.1-tts-flash',
      'qwen3-tts-flash',
    ]);

    // 2) ?kind=sst 与 ?kind=stt 只返回专用语音转写模型，不含带音频输入的聊天/视频模型
    for (const q of ['sst', 'stt']) {
      const asrRes = await app.request(`/v1/models?kind=${q}`, {}, env as never);
      const asrBody = (await asrRes.json()) as { data: Array<{ id: string }> };
      expect(asrRes.status).toBe(200);
      expect(asrBody.data.map((item) => item.id)).toEqual([
        'qwen-audio-3.0-asr-flash',
        'scribe_v2',
      ]);
    }

    // 3) ?kind=image 只返回图像生成模型
    const imgRes = await app.request('/v1/models?kind=image', {}, env as never);
    const imgBody = (await imgRes.json()) as { data: Array<{ id: string }> };
    expect(imgRes.status).toBe(200);
    expect(imgBody.data.map((item) => item.id)).toEqual(['gpt-image']);

    // 4) ?kind=chat 只返回聊天模型
    const chatRes = await app.request('/v1/models?kind=chat', {}, env as never);
    const chatBody = (await chatRes.json()) as { data: Array<{ id: string }> };
    expect(chatRes.status).toBe(200);
    expect(chatBody.data.map((item) => item.id)).toEqual([
      'gemini-2.5-pro',
      'gpt-5.4',
      'qwen3.8-omni-flash',
    ]);

    // 5) 非法 kind 返回 400，且全程 0 写库
    await expect(app.request('/v1/models?kind=bogus', {}, env as never)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_model_kind',
    });
    expect(counters.writes).toBe(0);
  });
});
