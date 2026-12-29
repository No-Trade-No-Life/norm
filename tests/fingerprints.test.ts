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
import {
  classifyHiddenSystemPrompt,
  computeOverallStatus,
  evaluateIntegerVerdict,
  generateCodeProbe,
  generateCountProbe,
  listPublicFingerprints,
  upsertPublicFingerprint,
} from '../src/fingerprints';
import { HttpError } from '../src/http';
import { fingerprintPublicRoutes, fingerprintRelayRoutes } from '../src/routes/fingerprints';
import { sealProviderKey } from '../src/seal';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const CALLER = 'fp-caller-addr';
const SELLER = 'fp-seller-addr';
const OTHER = 'fp-other-addr';
const MODEL = 'gpt-4o-mini';

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

function makeD1(db: DatabaseSync): Env['DB'] {
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => ((db.prepare(sql).get(...params) as T | undefined) ?? null),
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
        bind(...params: (string | number | null)[]) {
          return make(sql, params);
        },
        ...make(sql, []),
      };
    },
    async batch(stmts: Array<{ all?: () => Promise<unknown> }>) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.all?.());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Env['DB'];
}

function createTestApp() {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.route('/api/v1/fingerprints', fingerprintPublicRoutes);
  const relay = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  relay.use('*', async (c, next) => {
    c.set('principal', await authenticateConsumer(c.req.raw, c.env));
    await next();
  });
  relay.route('/', fingerprintRelayRoutes);
  app.route('/v1', relay);
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: err.code, message: err.message }, err.status as 400, err.headers);
    }
    return c.json({ error: 'internal_error', message: (err as Error).message }, 500);
  });
  return app;
}

async function seedPrincipal(db: DatabaseSync, address: string, rechargeNanos: number) {
  db.prepare(
    'INSERT OR IGNORE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(address, rechargeNanos);
}

async function seedConsumer(
  db: DatabaseSync,
  address: string,
  opts: { allowMarket?: boolean; allowOwn?: boolean; maxRateBps?: number | null } = {},
) {
  const key = newConsumerKey();
  const id = `con-${Math.random().toString(36).slice(2, 10)}`;
  db.prepare(
    `INSERT INTO consumers (id, address, name, key_sha256, key_hint, allow_own_providers, allow_market, max_rate_bps, created_at)
     VALUES (?, ?, 'test', ?, ?, ?, ?, ?, 1700000000)`,
  ).run(
    id,
    address,
    consumerKeyHash(key),
    consumerKeyHint(key),
    opts.allowOwn === false ? 0 : 1,
    opts.allowMarket === false ? 0 : 1,
    opts.maxRateBps ?? null,
  );
  return { id, key };
}

async function seedProvider(
  db: DatabaseSync,
  opts: {
    id: string;
    address: string;
    baseUrl: string;
    model: string;
    isPublic: boolean;
    priceRateBps?: number;
    enabled?: boolean;
    revokedAt?: number | null;
  },
) {
  const sealedKey = await sealProviderKey({ env: { NORM_MASTER_KEY: MASTER_KEY } as Env, address: opts.address, providerId: opts.id, providerKey: 'sk-upstream-secret' });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, kdf, protocol, sealed_key, enabled, revoked_at, created_at, models_fetched_at)
     VALUES (?, ?, 'label', ?, 'sk-…1234', 'aes-256-gcm+worker-secret', 'openai-chat', ?, ?, ?, 1700000000, 1700000000)`,
  ).run(
    opts.id,
    opts.address,
    opts.baseUrl,
    sealedKey,
    opts.enabled === false ? 0 : 1,
    opts.revokedAt ?? null,
  );
  db.prepare(
    `INSERT INTO provider_models (provider_id, model, is_public, price_rate_bps, fetched_at)
     VALUES (?, ?, ?, ?, 1700000000)`,
  ).run(opts.id, opts.model, opts.isPublic ? 1 : 0, opts.priceRateBps ?? 10_000);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fingerprints 纯函数与动态探针生成', () => {
  it('generateCountProbe 生成 11-14 字符词且目标字母出现 4-6 次', () => {
    for (let i = 0; i < 30; i += 1) {
      const spec = generateCountProbe();
      expect(spec.word.length).toBeGreaterThanOrEqual(11);
      expect(spec.word.length).toBeLessThanOrEqual(14);
      const count = [...spec.word].filter((c) => c === spec.targetChar).length;
      expect(count).toBe(spec.expected);
      expect(count).toBeGreaterThanOrEqual(4);
      expect(count).toBeLessThanOrEqual(6);
      expect(spec.prompt).toContain(spec.word);
      expect(spec.prompt).toContain(spec.targetChar);
    }
  });

  it('generateCodeProbe 精确计算 Python 推导式结果', () => {
    const spec = generateCodeProbe(() => 0);
    // a=1, b=7, d=2 => 1^2 + 3^2 + 5^2 = 1 + 9 + 25 = 35
    expect(spec.expression).toBe('sum(i*i for i in range(1, 7) if i % 2 != 0)');
    expect(spec.expected).toBe(35);
  });

  it('classifyHiddenSystemPrompt 与 evaluateIntegerVerdict 精确分级', () => {
    expect(classifyHiddenSystemPrompt('YES')).toBe('yes');
    expect(classifyHiddenSystemPrompt('no.')).toBe('no');
    expect(classifyHiddenSystemPrompt('maybe')).toBe('other');

    expect(evaluateIntegerVerdict(200, '42', 42)).toEqual({ verdict: 'exact', parsed: 42 });
    expect(evaluateIntegerVerdict(200, 'The answer is 42.', 42)).toEqual({ verdict: 'loose', parsed: 42 });
    expect(evaluateIntegerVerdict(200, '41', 42)).toEqual({ verdict: 'wrong', parsed: 41 });
    expect(evaluateIntegerVerdict(200, '   ', 42)).toEqual({ verdict: 'empty', parsed: null });
    expect(evaluateIntegerVerdict(500, '42', 42)).toEqual({ verdict: 'error', parsed: null });
  });
});

describe('fingerprints 端到端路由、缓存、计费与权限护栏', () => {
  it('公开卖单跳过陌生 trusted_hosts、支持 logprobs 400 回退、实扣发起者并写入全站缓存', async () => {
    const db = migrate();
    const env = { DB: makeD1(db), NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    await seedPrincipal(db, CALLER, 50_000_000);
    await seedPrincipal(db, SELLER, 0);
    const { key } = await seedConsumer(db, CALLER);
    await seedProvider(db, {
      id: 'prov-public-1',
      address: SELLER,
      baseUrl: 'https://untrusted-seller.example.com/v1',
      model: MODEL,
      isPublic: true,
      priceRateBps: 8500,
    });

    // 模拟上游：sys_probe 第一次带 logprobs 返回 400，第二次不带 logprobs 返回 200；cnt/code 正常返回 200
    let sysCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ content: string }>;
        logprobs?: boolean;
      };
      const prompt = reqBody.messages[0]?.content ?? '';
      if (prompt.includes('system prompt')) {
        sysCalls += 1;
        if (reqBody.logprobs) {
          return new Response(JSON.stringify({ error: { message: 'logprobs unsupported' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-sys',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'NO' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 34, completion_tokens: 1, total_tokens: 35 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (prompt.includes('Count the exact occurrences')) {
        const m = prompt.match(/letter '(.)' in '([^']+)'/);
        const expected = m ? [...m[2]].filter((c) => c === m[1]).length : 0;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-cnt',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: String(expected) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 28, completion_tokens: 2, total_tokens: 30 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // code_probe
      const m = prompt.match(/range\((\d+), (\d+)\) if i % (\d+) != 0/);
      let expected = 0;
      if (m) {
        const [a, b, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
        for (let i = a; i < b; i += 1) if (i % d !== 0) expected += i * i;
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-code',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: String(expected) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 32, completion_tokens: 3, total_tokens: 35 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const app = createTestApp();
    const res = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-public-1' }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      cached: boolean;
      scope: string;
      item: {
        status: string;
        cost_nanos: number;
        summary: {
          sys_probe: { hidden_system_prompt: string; logprobs_supported: boolean; prompt_tokens: number };
          cnt_probe: { verdict: string };
          code_probe: { verdict: string };
        };
      };
    };

    expect(sysCalls).toBe(2);
    expect(data.cached).toBe(true);
    expect(data.scope).toBe('public');
    expect(data.item.status).toBe('ok');
    expect(data.item.cost_nanos).toBeGreaterThan(0);
    expect(data.item.summary.sys_probe.hidden_system_prompt).toBe('no');
    expect(data.item.summary.sys_probe.logprobs_supported).toBe(false);
    expect(data.item.summary.sys_probe.prompt_tokens).toBe(34);
    expect(data.item.summary.cnt_probe.verdict).toBe('exact');
    expect(data.item.summary.code_probe.verdict).toBe('exact');

    // 验证发起者真实扣费（gas + token）且写入 requests 表
    const principalRow = db
      .prepare('SELECT gas_spend_nanos, token_spend_nanos, request_count FROM principals WHERE address = ?')
      .get(CALLER) as { gas_spend_nanos: number; token_spend_nanos: number; request_count: number };
    expect(principalRow.gas_spend_nanos).toBeGreaterThan(0);
    expect(principalRow.token_spend_nanos).toBeGreaterThan(0);
    expect(principalRow.request_count).toBe(4); // sys(400) + sys(200) + cnt(200) + code(200)

    // 匿名可读 GET /api/v1/fingerprints?model=gpt-4o-mini
    const pubRes = await app.request(`http://localhost/api/v1/fingerprints?model=${MODEL}`, {}, env);
    expect(pubRes.status).toBe(200);
    const pubData = (await pubRes.json()) as { items: Array<{ provider_id: string; price_rate_bps: number }> };
    expect(pubData.items).toHaveLength(1);
    expect(pubData.items[0].provider_id).toBe('prov-public-1');
    expect(pubData.items[0].price_rate_bps).toBe(8500);
  });

  it('私有未上架自有上游绝不写入全站 model_fingerprints 表', async () => {
    const db = migrate();
    const env = { DB: makeD1(db), NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    await seedPrincipal(db, CALLER, 50_000_000);
    const { key } = await seedConsumer(db, CALLER);
    await seedProvider(db, {
      id: 'prov-private-own',
      address: CALLER,
      baseUrl: 'https://my-private.example.com/v1',
      model: MODEL,
      isPublic: false,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-priv',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'NO' },
              logprobs: { content: [{ token: 'NO', logprob: -0.01, top_logprobs: [{ token: 'NO', logprob: -0.01 }] }] },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const app = createTestApp();
    const res = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-private-own' }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { cached: boolean; scope: string; item: { summary: { sys_probe: { logprobs_supported: boolean } } } };
    expect(data.cached).toBe(false);
    expect(data.scope).toBe('private');
    expect(data.item.summary.sys_probe.logprobs_supported).toBe(true);

    // 确认 model_fingerprints 表完全为空
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM model_fingerprints').get() as { n: number };
    expect(countRow.n).toBe(0);
  });

  it('严格保留策略护栏：allow_market=false (403)、max_rate_bps 超限 (409)、余额不足 (402)、他人私有上游 (404)', async () => {
    const db = migrate();
    const env = { DB: makeD1(db), NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    await seedPrincipal(db, CALLER, 50_000_000);
    await seedPrincipal(db, SELLER, 0);
    await seedPrincipal(db, OTHER, 0);
    await seedProvider(db, {
      id: 'prov-pub-expensive',
      address: SELLER,
      baseUrl: 'https://seller.example.com/v1',
      model: MODEL,
      isPublic: true,
      priceRateBps: 12000,
    });
    await seedProvider(db, {
      id: 'prov-other-private',
      address: OTHER,
      baseUrl: 'https://other.example.com/v1',
      model: MODEL,
      isPublic: false,
    });

    const app = createTestApp();

    // 1. allow_market = false -> 403
    const { key: noMarketKey } = await seedConsumer(db, CALLER, { allowMarket: false });
    const r403 = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${noMarketKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-pub-expensive' }),
      },
      env,
    );
    expect(r403.status).toBe(403);

    // 2. max_rate_bps = 10000 < 12000 -> 409
    const { key: capKey } = await seedConsumer(db, CALLER, { maxRateBps: 10000 });
    const r409 = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${capKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-pub-expensive' }),
      },
      env,
    );
    expect(r409.status).toBe(409);

    // 3. 他人私有未上架上游 -> 404
    const { key: normalKey } = await seedConsumer(db, CALLER);
    const r404 = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${normalKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-other-private' }),
      },
      env,
    );
    expect(r404.status).toBe(404);

    // 4. 余额为 0 的账户探测公开市场 -> 402
    await seedPrincipal(db, 'poor-caller', 0);
    const { key: poorKey } = await seedConsumer(db, 'poor-caller');
    const r402 = await app.request(
      'http://localhost/v1/fingerprints/run',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${poorKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, provider_id: 'prov-pub-expensive' }),
      },
      env,
    );
    expect(r402.status).toBe(402);
  });

  it('GET /api/v1/fingerprints 仅返回仍在公开上架且未撤销/未禁用的记录，且新探测覆盖旧 probed_at', async () => {
    const db = migrate();
    const env = { DB: makeD1(db), NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    await seedPrincipal(db, SELLER, 0);
    await seedProvider(db, {
      id: 'prov-active',
      address: SELLER,
      baseUrl: 'https://active.example.com/v1',
      model: MODEL,
      isPublic: true,
      priceRateBps: 9000,
    });
    await seedProvider(db, {
      id: 'prov-disabled',
      address: SELLER,
      baseUrl: 'https://disabled.example.com/v1',
      model: MODEL,
      isPublic: true,
      enabled: false,
    });

    const summary = {
      suite_version: 'v1' as const,
      sys_probe: {
        status_code: 200,
        latency_ms: 100,
        cost_nanos: 1000,
        prompt_tokens: 30,
        completion_tokens: 1,
        hidden_system_prompt: 'no' as const,
        answer_excerpt: 'NO',
        logprobs_supported: false,
        logprobs_top: [],
        has_reasoning: false,
      },
      cnt_probe: {
        status_code: 200,
        latency_ms: 120,
        cost_nanos: 1000,
        prompt_tokens: 28,
        completion_tokens: 1,
        word: 'strawrrrberry',
        target_char: 'r',
        expected: 5,
        parsed: 5,
        verdict: 'exact' as const,
        answer_excerpt: '5',
        has_reasoning: false,
      },
      code_probe: {
        status_code: 200,
        latency_ms: 110,
        cost_nanos: 1000,
        prompt_tokens: 32,
        completion_tokens: 1,
        expression: 'sum(i*i for i in range(1, 7) if i % 2 != 0)',
        expected: 35,
        parsed: 35,
        verdict: 'exact' as const,
        answer_excerpt: '35',
        has_reasoning: false,
      },
    };
    expect(computeOverallStatus(summary)).toBe('ok');

    await upsertPublicFingerprint(env, {
      model: MODEL,
      provider_id: 'prov-active',
      host: 'active.example.com',
      protocol: 'openai-chat',
      suite_version: 'v1',
      probed_at: 1700000100,
      probed_by: CALLER,
      status: 'ok',
      cost_nanos: 3000,
      latency_ms: 110,
      summary,
    });
    await upsertPublicFingerprint(env, {
      model: MODEL,
      provider_id: 'prov-disabled',
      host: 'disabled.example.com',
      protocol: 'openai-chat',
      suite_version: 'v1',
      probed_at: 1700000100,
      probed_by: CALLER,
      status: 'ok',
      cost_nanos: 3000,
      latency_ms: 110,
      summary,
    });

    const list1 = await listPublicFingerprints(env, MODEL);
    expect(list1).toHaveLength(1);
    expect(list1[0].provider_id).toBe('prov-active');
    expect(list1[0].probed_at).toBe(1700000100);

    // 覆盖更新 probed_at
    await upsertPublicFingerprint(env, {
      model: MODEL,
      provider_id: 'prov-active',
      host: 'active.example.com',
      protocol: 'openai-chat',
      suite_version: 'v1',
      probed_at: 1700000999,
      probed_by: OTHER,
      status: 'ok',
      cost_nanos: 3500,
      latency_ms: 95,
      summary,
    });
    const list2 = await listPublicFingerprints(env, MODEL);
    expect(list2).toHaveLength(1);
    expect(list2[0].probed_at).toBe(1700000999);
    expect(list2[0].probed_by).toBe(OTHER);
  });
});
