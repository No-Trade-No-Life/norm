/**
 * 上游精确锁定请求头（X-Norm-Provider-Id）与上游观测响应头（X-Norm-Provider-Id / X-Norm-Host / X-Norm-Protocol）：
 *   1. 纯函数：pinnedProviderIdOf / upstreamHeaders / receiptHeaders / failureHeaders；
 *   2. resolveProvider 精确锁定：
 *      - 可跳过自有优先与优先级，点名低优自有上游或市场非最低价卖单；
 *      - 严格守住私有隔离（404）、消费者策略（403）、白名单（403）、BUY LIMIT / max_rate_bps（409）、
 *        余额安全阈值（402）与熔断冷却（503）；
 *      - 不读也不写 affinities，绝不污染正常会话亲和；
 *   3. 转发面端到端（/v1/chat/completions）：
 *      - 非流式、流式、失败均返回 X-Norm-Provider-Id / X-Norm-Host / X-Norm-Protocol；
 *      - 不传 X-Norm-Provider-Id 走常规最低价撮合，传入则精准命中指定上游；
 *      - 指定上游失败（500）时绝不静默 failover 到其他上游。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import type { Principal } from '../src/auth';
import { authenticateConsumer } from '../src/auth';
import { consumerKeyHash, consumerKeyHint, newConsumerKey } from '../src/consumers';
import { HttpError } from '../src/http';
import { relayRoutes } from '../src/routes/relay';
import { failureHeaders, upstreamHeaders } from '../src/routes/billing';
import { affinityHash, pinnedProviderIdOf } from '../src/routing';
import { sealProviderKey } from '../src/seal';
import { rememberAffinity, resolveProvider, setBuyLimit } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
const ME = 'pin-caller';
const SELLER = 'pin-seller';
const MODEL = 'gpt-6-luna';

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

function makeEnv(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    MIN_BALANCE_NANOS: '1',
    NORM_MASTER_KEY: MASTER_KEY,
  } as unknown as Env;
}

function seedPrincipal(db: DatabaseSync, address: string, rechargeNanos = 10_000_000_000): void {
  db.prepare('INSERT OR IGNORE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1000)')
    .run(address, rechargeNanos);
}

async function seedProvider(
  env: Env,
  db: DatabaseSync,
  opts: {
    id: string;
    address: string;
    baseUrl: string;
    protocol?: string;
    enabled?: number;
    priority?: number;
    cooldownUntil?: number | null;
    models?: Array<{ model: string; isPublic?: number; rateBps?: number }>;
  },
): Promise<void> {
  const sealed = await sealProviderKey({ env, address: opts.address, providerId: opts.id, providerKey: 'sk-upstream-test' });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, protocol, sealed_key, key_hint, kdf, enabled, priority, cooldown_until, models_fetched_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'aes-256-gcm+worker-secret', ?, ?, ?, 1000, 1000)`,
  ).run(
    opts.id,
    opts.address,
    opts.id,
    opts.baseUrl,
    opts.protocol ?? 'openai-chat',
    sealed,
    'sk-u…test',
    opts.enabled ?? 1,
    opts.priority ?? 0,
    opts.cooldownUntil ?? null,
  );
  for (const m of opts.models ?? [{ model: MODEL, isPublic: 0, rateBps: 10_000 }]) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, is_public, price_rate_bps, fetched_at) VALUES (?, ?, ?, ?, 1000)',
    ).run(opts.id, m.model, m.isPublic ?? 0, m.rateBps ?? 10_000);
  }
}

function trustHost(db: DatabaseSync, address: string, host: string): void {
  db.prepare('INSERT OR IGNORE INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, 1000)').run(
    address,
    host,
  );
}

async function seedConsumer(db: DatabaseSync, address: string): Promise<string> {
  const key = newConsumerKey();
  const hash = consumerKeyHash(key);
  db.prepare(
    `INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at, enabled, allow_own_providers, allow_market, models_mode)
     VALUES ('cons_pin', ?, 'pin-test', ?, ?, 1000, 1, 1, 1, 'all')`,
  ).run(address, hash, consumerKeyHint(key));
  return key;
}

function buildApp(): Hono<{ Bindings: Env; Variables: { principal: Principal } }> {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
    }
    throw error;
  });
  app.use('/v1/*', async (c, next) => {
    c.set('principal', await authenticateConsumer(c.req.raw, c.env));
    await next();
  });
  app.route('/v1', relayRoutes);
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('纯函数：锁定头解析与上游观测头', () => {
  it('pinnedProviderIdOf 去除首尾空白，缺省或空串返回 null', () => {
    expect(pinnedProviderIdOf(new Headers())).toBeNull();
    expect(pinnedProviderIdOf(new Headers({ 'X-Norm-Provider-Id': '   ' }))).toBeNull();
    expect(pinnedProviderIdOf(new Headers({ 'x-norm-provider-id': '  prov_abc  ' }))).toBe('prov_abc');
  });

  it('upstreamHeaders 与 failureHeaders 只输出非空字段', () => {
    expect(upstreamHeaders()).toEqual({});
    expect(upstreamHeaders({ providerId: null, host: '', protocol: '' })).toEqual({});
    expect(upstreamHeaders({ providerId: 'p1', host: 'api.deepseek.com', protocol: 'deepseek' })).toEqual({
      'X-Norm-Provider-Id': 'p1',
      'X-Norm-Host': 'api.deepseek.com',
      'X-Norm-Protocol': 'deepseek',
    });
    expect(
      failureHeaders(
        'req_f1',
        { billedNanos: 100, gasBilledNanos: 100, tokenBilledNanos: 0, unbilledNanos: 0, balanceNanos: 900 },
        { providerId: 'p1', host: 'opencode.ai', protocol: 'opencode-go' },
      ),
    ).toEqual({
      'X-Norm-Request-Id': 'req_f1',
      'X-Norm-Gas-Fee-Nanos': '100',
      'X-Norm-Provider-Id': 'p1',
      'X-Norm-Host': 'opencode.ai',
      'X-Norm-Protocol': 'opencode-go',
    });
  });
});

describe('resolveProvider：X-Norm-Provider-Id 精确锁定与护栏', () => {
  it('可跳过自有优先、优先级与市场最低价，精准命中指定上游且不污染亲和表', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedPrincipal(db, ME);
    seedPrincipal(db, SELLER);

    await seedProvider(env, db, { id: 'own-hi', address: ME, baseUrl: 'https://own-hi.example.com/v1', priority: 10 });
    await seedProvider(env, db, { id: 'own-lo', address: ME, baseUrl: 'https://own-lo.example.com/v1', priority: -5 });
    await seedProvider(env, db, {
      id: 'mkt-cheap',
      address: SELLER,
      baseUrl: 'https://cheap.example.com/v1',
      models: [{ model: MODEL, isPublic: 1, rateBps: 1000 }],
    });
    await seedProvider(env, db, {
      id: 'mkt-full',
      address: SELLER,
      baseUrl: 'https://full.example.com/v1',
      models: [{ model: MODEL, isPublic: 1, rateBps: 10_000 }],
    });
    trustHost(db, ME, 'cheap.example.com');
    trustHost(db, ME, 'full.example.com');

    // 先建立一条指向 own-hi 的正常亲和
    const key = { source: 'session-id' as const, value: 'sess-pin-check' };
    await rememberAffinity(env, ME, affinityHash(ME, key.value), 'own-hi', Math.floor(Date.now() / 1000));

    // 默认选址：命中自有高优
    const normal = await resolveProvider(env, ME, key, { model: MODEL });
    expect(normal.provider.id).toBe('own-hi');

    // 点名低优自有上游：精准命中，且不改写亲和表
    const pinnedOwnLo = await resolveProvider(env, ME, key, { model: MODEL, providerId: 'own-lo' });
    expect(pinnedOwnLo.provider.id).toBe('own-lo');
    expect(pinnedOwnLo.via).toBe('owned');
    expect(pinnedOwnLo.sticky).toBe(false);

    // 即使自己有自有上游且市场上有 1 折卖单，点名原价卖单也能精准命中
    const pinnedFull = await resolveProvider(env, ME, key, { model: MODEL, providerId: 'mkt-full' });
    expect(pinnedFull.provider.id).toBe('mkt-full');
    expect(pinnedFull.via).toBe('public');
    expect(pinnedFull.listingRateBps).toBe(10_000);
    expect(pinnedFull.sticky).toBe(false);

    // 验证原有亲和表未被改写，仍指向 own-hi
    const aff = db
      .prepare('SELECT provider_id FROM affinities WHERE address = ? AND affinity_hash = ?')
      .get(ME, affinityHash(ME, key.value)) as { provider_id: string };
    expect(aff.provider_id).toBe('own-hi');
  });

  it('严守私有隔离、白名单、消费者策略、BUY LIMIT、余额边界与熔断冷却', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedPrincipal(db, ME);
    seedPrincipal(db, SELLER);

    await seedProvider(env, db, {
      id: 'seller-private',
      address: SELLER,
      baseUrl: 'https://priv.example.com/v1',
      models: [{ model: MODEL, isPublic: 0, rateBps: 10_000 }],
    });
    await seedProvider(env, db, {
      id: 'seller-disabled',
      address: SELLER,
      baseUrl: 'https://dis.example.com/v1',
      enabled: 0,
      models: [{ model: MODEL, isPublic: 1, rateBps: 10_000 }],
    });
    await seedProvider(env, db, {
      id: 'seller-untrusted',
      address: SELLER,
      baseUrl: 'https://untrusted.example.com/v1',
      models: [{ model: MODEL, isPublic: 1, rateBps: 5000 }],
    });
    await seedProvider(env, db, {
      id: 'seller-expensive',
      address: SELLER,
      baseUrl: 'https://exp.example.com/v1',
      models: [{ model: MODEL, isPublic: 1, rateBps: 9000 }],
    });
    await seedProvider(env, db, {
      id: 'seller-cooling',
      address: SELLER,
      baseUrl: 'https://cool.example.com/v1',
      cooldownUntil: Math.floor(Date.now() / 1000) + 300,
      models: [{ model: MODEL, isPublic: 1, rateBps: 2000 }],
    });
    trustHost(db, ME, 'exp.example.com');
    trustHost(db, ME, 'cool.example.com');
    await setBuyLimit(env, ME, MODEL, 5000, 1000);

    const expectErr = async (fn: () => Promise<unknown>, status: number, code: string) => {
      try {
        await fn();
        expect.unreachable(`expected ${status} ${code}`);
      } catch (e) {
        expect(e).toBeInstanceOf(HttpError);
        expect((e as HttpError).status).toBe(status);
        expect((e as HttpError).code).toBe(code);
      }
    };

    // 不存在 / 已禁用 / 他人私有均统一 404 provider_not_found（不泄露存在性）
    await expectErr(() => resolveProvider(env, ME, null, { model: MODEL, providerId: 'missing' }), 404, 'provider_not_found');
    await expectErr(() => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-private' }), 404, 'provider_not_found');
    await expectErr(() => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-disabled' }), 404, 'provider_not_found');

    // 未在信任白名单 → 403 model_untrusted
    await expectErr(() => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-untrusted' }), 403, 'model_untrusted');

    // Consumer 禁止市场 → 403 consumer_route_forbidden
    await expectErr(
      () => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-expensive', allowMarket: false }),
      403,
      'consumer_route_forbidden',
    );

    // 超出 BUY LIMIT → 409 buy_limit_exceeded
    await expectErr(
      () => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-expensive' }),
      409,
      'buy_limit_exceeded',
    );

    // 余额不足（ownedOnly）锁定他人上游 → 402 insufficient_balance
    await expectErr(
      () => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-expensive', ownedOnly: true }),
      402,
      'insufficient_balance',
    );

    // 熔断冷却中 → 503 provider_circuit_open
    await expectErr(
      () => resolveProvider(env, ME, null, { model: MODEL, providerId: 'seller-cooling' }),
      503,
      'provider_circuit_open',
    );
  });
});

describe('转发面端到端：响应观测头与精确锁定不切换', () => {
  it('非流式与流式响应均返回 X-Norm-Provider-Id / X-Norm-Host / X-Norm-Protocol，且支持精确锁定与失败不切换', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedPrincipal(db, ME);
    seedPrincipal(db, SELLER);
    const consumerKey = await seedConsumer(db, ME);

    await seedProvider(env, db, {
      id: 'mkt-a',
      address: SELLER,
      baseUrl: 'https://host-a.example.com/v1',
      protocol: 'openai-chat',
      models: [{ model: MODEL, isPublic: 1, rateBps: 1000 }],
    });
    await seedProvider(env, db, {
      id: 'mkt-b',
      address: SELLER,
      baseUrl: 'https://host-b.example.com/v1',
      protocol: 'openai-chat',
      models: [{ model: MODEL, isPublic: 1, rateBps: 9000 }],
    });
    trustHost(db, ME, 'host-a.example.com');
    trustHost(db, ME, 'host-b.example.com');

    const hits: string[] = [];
    let failHostB = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      hits.push(url);
      if (failHostB && url.includes('host-b.example.com')) {
        return new Response(JSON.stringify({ error: { message: 'boom from b' } }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const reqBody = JSON.parse(String(init?.body ?? '{}'));
      if (reqBody.stream) {
        const sse =
          'data: {"id":"chatcmpl-s1","object":"chat.completion.chunk","model":"gpt-6-luna","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n' +
          'data: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          model: MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const app = buildApp();

    // 1) 不带 X-Norm-Provider-Id：按最低价走 mkt-a (host-a)
    const rDefault = await app.fetch(
      new Request('https://norm.ntnl.io/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${consumerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] }),
      }),
      env,
    );
    expect(rDefault.status).toBe(200);
    expect(rDefault.headers.get('X-Norm-Provider-Id')).toBe('mkt-a');
    expect(rDefault.headers.get('X-Norm-Host')).toBe('host-a.example.com');
    expect(rDefault.headers.get('X-Norm-Protocol')).toBe('openai-chat');
    const bodyDefault = (await rDefault.json()) as { norm: { provider_id: string; host: string; protocol: string } };
    expect(bodyDefault.norm.provider_id).toBe('mkt-a');
    expect(bodyDefault.norm.host).toBe('host-a.example.com');
    expect(bodyDefault.norm.protocol).toBe('openai-chat');

    // 2) 带 X-Norm-Provider-Id: mkt-b（非流式）：精准打到 host-b
    const rPinned = await app.fetch(
      new Request('https://norm.ntnl.io/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${consumerKey}`,
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'mkt-b',
        },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] }),
      }),
      env,
    );
    expect(rPinned.status).toBe(200);
    expect(rPinned.headers.get('X-Norm-Provider-Id')).toBe('mkt-b');
    expect(rPinned.headers.get('X-Norm-Host')).toBe('host-b.example.com');
    expect(rPinned.headers.get('X-Norm-Protocol')).toBe('openai-chat');

    // 3) 带 X-Norm-Provider-Id: mkt-b（流式）：响应头立刻给出上游身份
    const rStream = await app.fetch(
      new Request('https://norm.ntnl.io/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${consumerKey}`,
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'mkt-b',
        },
        body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'ping' }] }),
      }),
      env,
    );
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get('X-Norm-Provider-Id')).toBe('mkt-b');
    expect(rStream.headers.get('X-Norm-Host')).toBe('host-b.example.com');
    expect(rStream.headers.get('X-Norm-Protocol')).toBe('openai-chat');
    await rStream.text();

    // 4) 带 X-Norm-Provider-Id: mkt-b 但 host-b 500：绝不静默切去 host-a，并带回 mkt-b 的失败观测头
    hits.length = 0;
    failHostB = true;
    const rFail = await app.fetch(
      new Request('https://norm.ntnl.io/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${consumerKey}`,
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'mkt-b',
        },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] }),
      }),
      env,
    );
    expect(rFail.status).toBe(500);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('host-b.example.com');
    expect(rFail.headers.get('X-Norm-Provider-Id')).toBe('mkt-b');
    expect(rFail.headers.get('X-Norm-Host')).toBe('host-b.example.com');
    expect(rFail.headers.get('X-Norm-Protocol')).toBe('openai-chat');
  });
});
