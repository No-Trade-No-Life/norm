import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Principal } from '../src/auth';
import { probeProviderBalance } from '../src/balance';
import type { Env } from '../src/env';
import { probeProviderModels } from '../src/models';
import { decodeNewApiBilling, decodeNewApiTokenUsage, parseNewApiStatus } from '../src/new-api';
import { providerRoutes } from '../src/routes/providers';
import { relayRoutes } from '../src/routes/relay';
import { sealProviderKey } from '../src/seal';
import { decodeSub2ApiBalance } from '../src/sub2api';

const ADDRESS = '7Xq2cJmVbYyfzJ4yTn5wXoPVcUJ1kKZ9dGm4bQ3rS6hL';
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const CONSUMER = 'con_relay_gw_test';
const MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function d1(db: DatabaseSync): Env['DB'] {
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
        for (const stmt of statements) {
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

function envOf(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    MIN_BALANCE_NANOS: '1',
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    NORM_MASTER_KEY: MASTER_KEY,
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
  } as unknown as Env;
}

function principalOf(address: string): Principal {
  return {
    address,
    consumerId: CONSUMER,
    balanceNanos: 1_000_000_000,
    consumerLastUsedAt: null,
    consumerName: 'relay-gw-test',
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

function appFor(principal: Principal) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  app.route('/api/v1/providers', providerRoutes);
  app.route('/v1', relayRoutes);
  app.route('/v1beta', relayRoutes);
  app.onError((err) => {
    throw err;
  });
  return app;
}

async function seedGatewayProvider(
  db: DatabaseSync,
  envs: Env,
  opts: { id: string; protocol: 'sub2api' | 'new-api'; baseUrl: string; key: string; models: string[] },
): Promise<string> {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ADDRESS,
    1_700_000_000,
    1_000_000_000,
  );
  db.prepare(
    'INSERT OR IGNORE INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ADDRESS, 'relay-gw-test', 'sha-relay-gw-test', 'sk-…r', 1_700_000_000);

  const sealed = await sealProviderKey({
    env: envs,
    address: ADDRESS,
    providerId: opts.id,
    providerKey: opts.key,
  });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, models_fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    opts.id,
    ADDRESS,
    opts.protocol,
    opts.baseUrl,
    'sk-…test',
    sealed,
    'hkdf-sha256-v1',
    opts.protocol,
    1_700_000_000,
    1_700_000_000,
  );
  for (const model of opts.models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, price_rate_bps) VALUES (?, ?, ?, ?, ?)',
    ).run(opts.id, model, 1_700_000_000, null, 10_000);
  }
  return sealed;
}

describe('Sub2API 与 New API 自建中转网关端到端测试', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('创建与更新 sub2api / new-api 上游时自动归一化基址（剥离末尾 /v1 或 /v1beta 并保留子路径）', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      ADDRESS,
      1_700_000_000,
      1_000_000_000,
    );
    const envs = envOf(db);
    const app = appFor(principalOf(ADDRESS));

    const createSub = await app.request(
      '/api/v1/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'my-sub2api',
          protocol: 'sub2api',
          base_url: 'https://sub.example.com/v1/',
          provider_key: 'sk-sub-secret-1234',
        }),
      },
      envs,
    );
    expect(createSub.status).toBe(201);
    const subCreated = (await createSub.json()) as { id: string; provider?: { base_url: string; protocol: string } };
    const subDb = db.prepare('SELECT protocol, base_url FROM providers WHERE id = ?').get(subCreated.id) as { protocol: string; base_url: string };
    expect(subDb.protocol).toBe('sub2api');
    expect(subDb.base_url).toBe('https://sub.example.com');

    const createNewApi = await app.request(
      '/api/v1/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'my-newapi',
          protocol: 'new-api',
          base_url: 'https://relay.example.com/gateway/v1beta',
          provider_key: 'sk-newapi-secret-5678',
        }),
      },
      envs,
    );
    expect(createNewApi.status).toBe(201);
    const naCreated = (await createNewApi.json()) as { id: string };
    const naDb = db.prepare('SELECT protocol, base_url FROM providers WHERE id = ?').get(naCreated.id) as { protocol: string; base_url: string };
    expect(naDb.protocol).toBe('new-api');
    expect(naDb.base_url).toBe('https://relay.example.com/gateway');

    const patchRes = await app.request(
      `/api/v1/providers/${naCreated.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base_url: 'https://relay.example.com/gateway/v1' }),
      },
      envs,
    );
    expect(patchRes.status).toBe(200);
    const naPatchedDb = db.prepare('SELECT base_url FROM providers WHERE id = ?').get(naCreated.id) as { base_url: string };
    expect(naPatchedDb.base_url).toBe('https://relay.example.com/gateway');
  });

  it('probeProviderModels(sub2api / new-api)：即使 base_url 含 /v1 也准确探测 {root}/v1/models', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    const subSealed = await seedGatewayProvider(db, envs, {
      id: 'prv_sub_models',
      protocol: 'sub2api',
      baseUrl: 'https://sub.example.com/v1',
      key: 'sk-sub-live',
      models: [],
    });
    const naSealed = await seedGatewayProvider(db, envs, {
      id: 'prv_na_models',
      protocol: 'new-api',
      baseUrl: 'https://na.example.com/api-gw/v1beta',
      key: 'sk-na-live',
      models: [],
    });

    const seen: Array<{ url: string; auth: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      seen.push({ url, auth: headers.get('Authorization') ?? '' });
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'claude-sonnet-4-6', created: 1730000000, owned_by: 'anthropic' },
            { id: 'gpt-5.4', created: 1730000001, owned_by: 'openai' },
            { id: 'gemini-2.5-pro', created: 1730000002, owned_by: 'google' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const subProbe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_sub_models',
        base_url: 'https://sub.example.com/v1',
        sealed_key: subSealed,
        sealed_proxy: '',
        protocol: 'sub2api',
      },
    });
    expect(subProbe.ok).toBe(true);
    if (subProbe.ok) expect(subProbe.items.map((m) => m.id)).toEqual(['claude-sonnet-4-6', 'gemini-2.5-pro', 'gpt-5.4']);

    const naProbe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_na_models',
        base_url: 'https://na.example.com/api-gw/v1beta',
        sealed_key: naSealed,
        sealed_proxy: '',
        protocol: 'new-api',
      },
    });
    expect(naProbe.ok).toBe(true);
    expect(seen).toEqual([
      { url: 'https://sub.example.com/v1/models', auth: 'Bearer sk-sub-live' },
      { url: 'https://na.example.com/api-gw/v1/models', auth: 'Bearer sk-na-live' },
    ]);
  });

  it('sub2api 与 new-api 转发面按模型族精准路由四条原生方言端点与鉴权头', async () => {
    for (const protocol of ['sub2api', 'new-api'] as const) {
      const db = new DatabaseSync(':memory:');
      migrate(db);
      const envs = envOf(db);
      const baseUrl = protocol === 'sub2api' ? 'https://sub.example.com' : 'https://na.example.com';
      const key = `sk-${protocol}-secret`;
      await seedGatewayProvider(db, envs, {
        id: `prv_${protocol}`,
        protocol,
        baseUrl,
        key,
        models: ['claude-sonnet-4-6', 'gemini-2.5-pro', 'gpt-5.4', 'deepseek-chat'],
      });
      const app = appFor(principalOf(ADDRESS));

      const calls: Array<{ url: string; headers: Record<string, string> }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const h = new Headers(init?.headers as HeadersInit | undefined);
        const headers: Record<string, string> = {};
        h.forEach((v, k) => {
          headers[k] = v;
        });
        calls.push({ url, headers });

        if (url.endsWith('/v1/messages')) {
          return new Response(
            JSON.stringify({
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: 'hi claude' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 10, output_tokens: 4 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes(':generateContent')) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'hi gemini' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/v1/responses')) {
          return new Response(
            JSON.stringify({
              id: 'resp_1',
              object: 'response',
              status: 'completed',
              model: 'gpt-5.4',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'hi gpt' }],
                },
              ],
              usage: { input_tokens: 8, output_tokens: 3 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_1',
            object: 'chat.completion',
            created: 1730000000,
            model: 'deepseek-chat',
            choices: [{ index: 0, message: { role: 'assistant', content: 'hi deepseek' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      // 1. Claude -> /v1/messages + x-api-key
      const r1 = await app.request(
        '/v1/messages',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
        },
        envs,
      );
      expect(r1.status).toBe(200);

      // 2. Gemini -> /v1beta/models/gemini-2.5-pro:generateContent + x-goog-api-key
      const r2 = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }] }),
        },
        envs,
      );
      expect(r2.status).toBe(200);

      // 3. GPT-5.4 -> /v1/responses + Bearer
      const r3 = await app.request(
        '/v1/responses',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-5.4', input: 'hi' }),
        },
        envs,
      );
      expect(r3.status).toBe(200);

      // 4. DeepSeek -> /v1/chat/completions + Bearer
      const r4 = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
        },
        envs,
      );
      expect(r4.status).toBe(200);

      expect(calls[0]?.url).toBe(`${baseUrl}/v1/messages`);
      expect(calls[0]?.headers['x-api-key']).toBe(key);
      expect(calls[0]?.headers['anthropic-version']).toBe('2023-06-01');

      expect(calls[1]?.url).toBe(`${baseUrl}/v1beta/models/gemini-2.5-pro:generateContent`);
      expect(calls[1]?.headers['x-goog-api-key']).toBe(key);

      expect(calls[2]?.url).toBe(`${baseUrl}/v1/responses`);
      expect(calls[2]?.headers.authorization).toBe(`Bearer ${key}`);

      expect(calls[3]?.url).toBe(`${baseUrl}/v1/chat/completions`);
      expect(calls[3]?.headers.authorization).toBe(`Bearer ${key}`);

      vi.restoreAllMocks();
    }
  });
});

describe('Sub2API 余额解码与 probeProviderBalance', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodeSub2ApiBalance：准确区分钱包余额（含负值欠费）、API Key 配额、订阅窗口与 -1 无限哨兵', () => {
    // 钱包模式（含负值欠费，绝不误判为无限）
    const negWallet = decodeSub2ApiBalance({ remaining: -12.5, unit: 'USD', planName: 'Wallet' });
    expect(negWallet.ok).toBe(true);
    if (negWallet.ok) {
      expect(negWallet.snapshot.available).toBe(false);
      expect(negWallet.snapshot.unlimited).toBe(false);
      expect(negWallet.snapshot.balances).toEqual([{ currency: 'USD', total: '-12.5' }]);
    }

    // 订阅模式（日/周/月窗口 + reset_at）
    const sub = decodeSub2ApiBalance({
      planName: 'Claude Max Pool',
      remaining: 18.5,
      unit: 'USD',
      subscription: {
        daily_usage_usd: 1.5,
        daily_limit_usd: 20,
        daily_reset_at: '2026-12-29T00:00:00Z',
        monthly_usage_usd: 45,
        monthly_limit_usd: 100,
        monthly_reset_at: '2027-01-01T00:00:00Z',
      },
    });
    expect(sub.ok).toBe(true);
    if (sub.ok) {
      expect(sub.snapshot.available).toBe(true);
      expect(sub.snapshot.plan).toBe('Claude Max Pool');
      expect(sub.snapshot.balances).toEqual([{ currency: 'USD', total: '18.5' }]);
      expect(sub.snapshot.windows.map((w) => w.id)).toEqual(['daily', 'monthly']);
      expect(sub.snapshot.windows[0]?.used_percent).toBe(7.5);
      expect(sub.snapshot.windows[0]?.remaining).toBe(18.5);
    }

    // 订阅不限量哨兵（remaining: -1 且无窗口上限）
    const unlimitedSub = decodeSub2ApiBalance({
      planName: 'Unlimited Team',
      remaining: -1,
      subscription: {},
    });
    expect(unlimitedSub.ok).toBe(true);
    if (unlimitedSub.ok) {
      expect(unlimitedSub.snapshot.available).toBe(true);
      expect(unlimitedSub.snapshot.unlimited).toBe(true);
      expect(unlimitedSub.snapshot.balances).toEqual([]);
    }

    // API Key 配额模式 + 滚动限流窗口
    const quota = decodeSub2ApiBalance({
      mode: 'quota_limited',
      quota: { limit: 50, used: 12.5, remaining: 37.5, unit: 'USD' },
      rate_limits: { '5h': { limit: 10, used: 2, remaining: 8 } },
    });
    expect(quota.ok).toBe(true);
    if (quota.ok) {
      expect(quota.snapshot.available).toBe(true);
      expect(quota.snapshot.balances).toEqual([{ currency: 'USD', total: '37.5' }]);
      expect(quota.snapshot.windows.map((w) => w.id)).toEqual(['key_quota', 'rate_5h']);
      expect(quota.snapshot.windows[0]?.used_percent).toBe(25);
    }

    // HTTP 200 业务错误不误显示为零余额
    const bad = decodeSub2ApiBalance({ isValid: false, message: 'key disabled' });
    expect(bad.ok).toBe(false);
  });

  it('probeProviderBalance(sub2api)：自动归一化带 /v1 的基址后请求 {root}/v1/usage', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    const sealed = await seedGatewayProvider(db, envs, {
      id: 'prv_sub_bal',
      protocol: 'sub2api',
      baseUrl: 'https://sub.example.com/v1',
      key: 'sk-sub-bal',
      models: [],
    });

    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ balance: 42.25, unit: 'USD' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const res = await probeProviderBalance({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_sub_bal',
        base_url: 'https://sub.example.com/v1',
        protocol: 'sub2api',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(urls).toEqual(['https://sub.example.com/v1/usage']);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '42.25' }]);
    }
  });
});

describe('New API 余额解码与 probeProviderBalance（含 /api/status 与旧版 billing 回退）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodeNewApiTokenUsage：支持 USD/CNY/raw QUOTA、unlimited_quota、user_quota 与过期判定', () => {
    const usdStatus = parseNewApiStatus({
      success: true,
      data: { quota_per_unit: 500_000, quota_display_type: 'USD', display_in_currency: true },
    });
    const usd = decodeNewApiTokenUsage(
      {
        code: true,
        message: 'ok',
        data: {
          object: 'token_usage',
          name: 'Prod Key',
          total_granted: 10_000_000,
          total_used: 2_500_000,
          total_available: 7_500_000,
          unlimited_quota: false,
          expires_at: 0,
        },
      },
      usdStatus,
      1_700_000_000,
    );
    expect(usd.ok).toBe(true);
    if (usd.ok) {
      expect(usd.snapshot.available).toBe(true);
      expect(usd.snapshot.plan).toBe('Prod Key');
      expect(usd.snapshot.balances).toEqual([{ currency: 'USD', total: '15' }]);
      expect(usd.snapshot.windows[0]?.used_percent).toBe(25);
      expect(usd.snapshot.windows[0]?.entitlement).toBe(20);
      expect(usd.snapshot.windows[0]?.remaining).toBe(15);
    }

    // CNY 站点按 usd_exchange_rate 换算
    const cnyStatus = parseNewApiStatus({
      data: { quota_per_unit: 500_000, quota_display_type: 'CNY', usd_exchange_rate: 7.2 },
    });
    const cny = decodeNewApiTokenUsage(
      { code: true, data: { total_available: 500_000, total_granted: 500_000, total_used: 0, unlimited_quota: false, expires_at: 0 } },
      cnyStatus,
      1_700_000_000,
    );
    expect(cny.ok).toBe(true);
    if (cny.ok) expect(cny.snapshot.balances).toEqual([{ currency: 'CNY', total: '7.2' }]);

    // 缺少 /api/status 时保留诚实 QUOTA 单位，不假定美元
    const raw = decodeNewApiTokenUsage(
      { code: true, data: { total_available: 1_234_567, unlimited_quota: false, expires_at: 0 } },
      null,
      1_700_000_000,
    );
    expect(raw.ok).toBe(true);
    if (raw.ok) expect(raw.snapshot.balances).toEqual([{ currency: 'QUOTA', total: '1234567' }]);

    // 不限额令牌 + 返回账户 user_quota 时展示账户钱包余额
    const unlimWithAccount = decodeNewApiTokenUsage(
      {
        code: true,
        data: {
          name: 'Uncapped Key',
          unlimited_quota: true,
          expires_at: 0,
          user_quota: { total_available: 25_000_000, total_used: 5_000_000 },
        },
      },
      usdStatus,
      1_700_000_000,
    );
    expect(unlimWithAccount.ok).toBe(true);
    if (unlimWithAccount.ok) {
      expect(unlimWithAccount.snapshot.unlimited).toBe(false);
      expect(unlimWithAccount.snapshot.balances).toEqual([{ currency: 'USD', total: '50' }]);
    }

    // 过期令牌标记 available: false
    const expired = decodeNewApiTokenUsage(
      { code: true, data: { total_available: 500_000, total_granted: 500_000, total_used: 0, unlimited_quota: false, expires_at: 1_699_999_999 } },
      usdStatus,
      1_700_000_000,
    );
    expect(expired.ok).toBe(true);
    if (expired.ok) {
      expect(expired.snapshot.available).toBe(false);
      expect(expired.snapshot.windows[0]?.limited).toBe(true);
    }

    // 业务报错拒绝
    expect(decodeNewApiTokenUsage({ success: false, message: 'token not found' }, usdStatus, 1_700_000_000).ok).toBe(
      false,
    );
  });

  it('probeProviderBalance(new-api)：先查 /api/usage/token/ 并无鉴权查 /api/status；404 时依次回退 /api/usage/token 与 billing', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    const sealed = await seedGatewayProvider(db, envs, {
      id: 'prv_na_bal',
      protocol: 'new-api',
      baseUrl: 'https://na.example.com/v1',
      key: 'sk-na-bal',
      models: [],
    });

    // 场景 A：原生 /api/usage/token/ 成功 + /api/status 不带 Authorization 头
    const callsA: Array<{ url: string; auth: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers as HeadersInit | undefined).get('Authorization');
      callsA.push({ url, auth });
      if (url === 'https://na.example.com/api/usage/token/') {
        return new Response(
          JSON.stringify({
            code: true,
            data: { total_granted: 5_000_000, total_used: 1_000_000, total_available: 4_000_000, unlimited_quota: false, expires_at: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://na.example.com/api/status') {
        return new Response(
          JSON.stringify({ success: true, data: { quota_per_unit: 500_000, quota_display_type: 'USD' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const resA = await probeProviderBalance({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_na_bal',
        base_url: 'https://na.example.com/v1',
        protocol: 'new-api',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(callsA).toEqual([
      { url: 'https://na.example.com/api/usage/token/', auth: 'Bearer sk-na-bal' },
      { url: 'https://na.example.com/api/status', auth: null },
    ]);
    expect(resA.ok).toBe(true);
    if (resA.ok) {
      expect(resA.snapshot.balances).toEqual([{ currency: 'USD', total: '8' }]);
    }

    vi.restoreAllMocks();

    // 场景 B：/api/usage/token/ 与 /api/usage/token 均 404 → 回退旧版 billing（含 100000000 哨兵与普通余额）
    const callsB: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      callsB.push(url);
      if (url === 'https://na.example.com/v1/dashboard/billing/subscription') {
        return new Response(JSON.stringify({ object: 'billing_subscription', hard_limit_usd: 50 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://na.example.com/v1/dashboard/billing/usage') {
        return new Response(JSON.stringify({ object: 'list', total_usage: 1250 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const resB = await probeProviderBalance({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_na_bal',
        base_url: 'https://na.example.com/v1',
        protocol: 'new-api',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(callsB).toEqual([
      'https://na.example.com/api/usage/token/',
      'https://na.example.com/api/usage/token',
      'https://na.example.com/v1/dashboard/billing/subscription',
      'https://na.example.com/v1/dashboard/billing/usage',
      'https://na.example.com/api/status',
    ]);
    expect(resB.ok).toBe(true);
    if (resB.ok) {
      expect(resB.snapshot.balances).toEqual([{ currency: 'USD', total: '37.5' }]);
      expect(resB.snapshot.windows[0]?.used_percent).toBe(25);
    }

    // 哨兵 100000000 解码为 unlimited
    const unlimBilling = decodeNewApiBilling({ hard_limit_usd: 100_000_000 }, { total_usage: 500 }, null);
    expect(unlimBilling.ok).toBe(true);
    if (unlimBilling.ok) {
      expect(unlimBilling.snapshot.unlimited).toBe(true);
      expect(unlimBilling.snapshot.balances).toEqual([]);
    }
  });
});
