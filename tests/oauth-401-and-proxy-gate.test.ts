import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import type { Principal, Identity } from '../src/auth';
import { HttpError } from '../src/http';
import { nowSeconds } from '../src/ids';
import { sealProviderKey, unsealProviderKey } from '../src/seal';
import { providerRoutes } from '../src/routes/providers';
import { proxyRoutes } from '../src/routes/proxies';
import { relayRoutes } from '../src/routes/relay';
import { PERMANENT_COOLDOWN_UNTIL, isPermanentCooldown } from '../src/circuit';
import {
  isPermanentCredentialError,
  providerCredential,
  refreshProviderCredentialOn401,
} from '../src/credentials';
import { resolveProvider } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const CALLER = 'oauth-test-caller';
const SELLER = 'oauth-test-seller';
const CONSUMER = 'con_oauth_test';
const MODEL = 'gpt-6.3-astra';

const base64url = (value: string): string =>
  btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function makeOpenAiJwt(exp: number, accountId = 'acct_test_1234', nonce = 'v1'): string {
  const payload = base64url(
    JSON.stringify({
      exp,
      jti: nonce,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    }),
  );
  return `hdr.${payload}.sig`;
}

function makeOpenAiKey(exp: number, refreshToken = 'rt_v1', nonce = 'v1'): string {
  return JSON.stringify({
    access_token: makeOpenAiJwt(exp, 'acct_test_1234', nonce),
    refresh_token: refreshToken,
  });
}

function makeXaiJwt(exp: number): string {
  const payload = base64url(JSON.stringify({ exp, sub: 'xai_user_1', email: 'test@example.com' }));
  return `hdr.${payload}.sig`;
}

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function makeD1(db: DatabaseSync): Env['DB'] {
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta?: { rows_read: number; rows_written: number } }>;
    run?: () => Promise<{ success: boolean; meta: { changes: number; rows_written: number } }>;
    first?: () => Promise<unknown>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      const rows = db.prepare(sql).all(...params) as T[];
      const n = isWrite ? written() : 0;
      return { results: rows, meta: { changes: n, rows_read: 0, rows_written: n } };
    },
    run: async () => {
      db.prepare(sql).run(...params);
      const n = written();
      return { success: true, meta: { changes: n, rows_written: n } };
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
          else out.push(await stmt.run?.());
        }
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
    DB: makeD1(db),
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;
}

function makeMgmtApp(address: string) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400);
    }
    throw error;
  });
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/providers', providerRoutes);
  app.route('/proxies', proxyRoutes);
  return app;
}

function makeRelayApp(address: string, balanceNanos = 10_000_000_000) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
    }
    throw error;
  });
  app.use('*', async (c, next) => {
    c.set('principal', {
      address,
      consumerId: CONSUMER,
      balanceNanos,
      consumerLastUsedAt: null,
      consumerName: 'oauth-test',
      consumerKeyHint: 'sk-…test',
      consumerCreatedAt: 1_700_000_000,
      enabled: true,
      expiresAt: null,
      budgetNanos: null,
      spentNanos: 0,
      allowOwnProviders: true,
      allowMarket: true,
      maxRateBps: null,
      modelsMode: 'all',
    });
    await next();
  });
  app.route('/', relayRoutes);
  return app;
}

function sseResponse(text = 'hello'): Response {
  const body = [
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        id: 'resp_test',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    })}\n\n`,
  ].join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('订阅类协议强制代理门禁（requires_proxy）', () => {
  it('创建 openai-oauth / github-copilot / xai-oauth 缺代理时返回 400 proxy_required，带代理后正常创建', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const now = nowSeconds();
    db.prepare('INSERT INTO principals (address, label, created_at) VALUES (?, ?, ?)').run(SELLER, '', now);
    const env = makeEnv(db);
    const app = makeMgmtApp(SELLER);

    const subscriptionCases: Array<{ protocol: string; provider_key: string }> = [
      { protocol: 'openai-oauth', provider_key: makeOpenAiKey(now + 3600) },
      { protocol: 'github-copilot', provider_key: 'ghu_testtoken1234567890' },
      {
        protocol: 'xai-oauth',
        provider_key: JSON.stringify({ access_token: makeXaiJwt(now + 3600), refresh_token: 'xrt_1' }),
      },
    ];

    // 1. 不带 proxy_id 全部被拦截
    for (const item of subscriptionCases) {
      const res = await app.request(
        '/providers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ protocol: item.protocol, provider_key: item.provider_key }),
        },
        env,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('proxy_required');
      expect(body.message).toContain(item.protocol);
    }

    // 2. 创建一个代理节点后，三条订阅协议均可正常创建
    const proxyRes = await app.request(
      '/proxies',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Fixed JP', proxy_url: 'http://user:pass@1.2.3.4:8888' }),
      },
      env,
    );
    expect(proxyRes.status).toBe(201);
    const proxy = (await proxyRes.json()) as { id: string };

    const createdIds: string[] = [];
    for (const item of subscriptionCases) {
      const res = await app.request(
        '/providers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            protocol: item.protocol,
            provider_key: item.provider_key,
            proxy_id: proxy.id,
          }),
        },
        env,
      );
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      createdIds.push(created.id);
    }

    // 3. 编辑时尝试把订阅上游的 proxy_id 设为 null（解除代理）必须返回 400 proxy_required
    const clearProxyRes = await app.request(
      `/providers/${createdIds[0]}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proxy_id: null }),
      },
      env,
    );
    expect(clearProxyRes.status).toBe(400);
    expect(((await clearProxyRes.json()) as { error: string }).error).toBe('proxy_required');

    // 4. 删除仍被订阅上游依赖的代理节点必须返回 409 proxy_required_by_provider，且代理仍存在
    const delProxyRes = await app.request(`/proxies/${proxy.id}`, { method: 'DELETE' }, env);
    expect(delProxyRes.status).toBe(409);
    const delBody = (await delProxyRes.json()) as { error: string; message: string };
    expect(delBody.error).toBe('proxy_required_by_provider');
    expect(delBody.message).toContain('3 条订阅类上游');

    // 5. 撤销三条订阅上游后，代理节点可以顺利删除
    for (const id of createdIds) {
      const rev = await app.request(`/providers/${id}`, { method: 'DELETE' }, env);
      expect(rev.status).toBe(200);
    }
    const delProxyAfter = await app.request(`/proxies/${proxy.id}`, { method: 'DELETE' }, env);
    expect(delProxyAfter.status).toBe(200);
  });
});

describe('OAuth 401 被动刷新自愈、CAS 防并发覆盖与死号持续熔断', () => {
  async function seedOauthScenario(opts: {
    expOffsetSec?: number;
    withBackup?: boolean;
  } = {}) {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const now = nowSeconds();
    db.prepare(
      'INSERT INTO principals (address, label, created_at, recharge_nanos, trust_official_hosts) VALUES (?, ?, ?, ?, 1)',
    ).run(CALLER, '', now, 10_000_000_000);
    db.prepare(
      'INSERT INTO principals (address, label, created_at, recharge_nanos, trust_official_hosts) VALUES (?, ?, ?, ?, 1)',
    ).run(SELLER, '', now, 0);
    db.prepare(
      'INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(CONSUMER, CALLER, 'test', 'hash_oauth_test', 'sk-norm-…test', now);

    const env = makeEnv(db);
    const oauthKey = makeOpenAiKey(now + (opts.expOffsetSec ?? 86_400), 'rt_old', 'old');
    const sealed = await sealProviderKey({
      env,
      address: SELLER,
      providerId: 'prv_oauth',
      providerKey: oauthKey,
    });
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      'prv_oauth',
      SELLER,
      'cheap-oauth',
      'https://chatgpt.com/backend-api/codex',
      'acct…1234',
      sealed,
      'hkdf-aes-256-gcm',
      'openai-oauth',
      now,
    );
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 100)',
    ).run('prv_oauth', MODEL, now);

    if (opts.withBackup) {
      const backupSealed = await sealProviderKey({
        env,
        address: SELLER,
        providerId: 'prv_backup',
        providerKey: 'sk-backup-key',
      });
      db.prepare(
        `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        'prv_backup',
        SELLER,
        'official-backup',
        'https://api.openai.com/v1',
        'sk-b…key',
        backupSealed,
        'hkdf-aes-256-gcm',
        'openai-responses',
        now,
      );
      db.prepare(
        'INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 10000)',
      ).run('prv_backup', MODEL, now);
    }

    return { db, env, now, sealed };
  }

  it('access_token 未到 exp 却被上游 401 作废，但 refresh_token 仍有效：被动刷新写回 D1 并单次重试自愈成功', async () => {
    const { db, env, now } = await seedOauthScenario({ expOffsetSec: 86_400 });
    const freshAccess = makeOpenAiJwt(now + 86_400 * 10, 'acct_test_1234', 'fresh');
    let upstreamCalls = 0;
    let refreshCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://auth.openai.com/oauth/token') {
          refreshCalls += 1;
          return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'rt_new' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://chatgpt.com/backend-api/codex/responses')) {
          upstreamCalls += 1;
          const auth = new Headers(init?.headers).get('Authorization');
          if (upstreamCalls === 1) {
            return new Response('Encountered invalidated oauth token for user, failing request', { status: 401 });
          }
          expect(auth).toBe(`Bearer ${freshAccess}`);
          return sseResponse('recovered');
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const app = makeRelayApp(CALLER);
    const res = await app.request(
      '/responses',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'prv_oauth',
        },
        body: JSON.stringify({ model: MODEL, stream: true, input: 'Hi' }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('recovered');
    expect(refreshCalls).toBe(1);
    expect(upstreamCalls).toBe(2);

    // 新凭据已持久化到 D1，且未触发任何熔断
    const row = db
      .prepare('SELECT sealed_key, cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_oauth') as { sealed_key: string; cooldown_until: number | null; cooldown_reason: string | null };
    expect(row.cooldown_until).toBeNull();
    const unsealed = JSON.parse(
      await unsealProviderKey({ env, address: SELLER, providerId: 'prv_oauth', sealed: row.sealed_key }),
    ) as { access_token: string; refresh_token: string };
    expect(unsealed.access_token).toBe(freshAccess);
    expect(unsealed.refresh_token).toBe('rt_new');
  });

  it('401 后刷新被授权端点明确拒绝（400 invalid_grant）：确证死号触发持续熔断，并自动切向健康 backup', async () => {
    const { db, env } = await seedOauthScenario({ expOffsetSec: 86_400, withBackup: true });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('https://chatgpt.com/backend-api/codex/responses')) {
          return new Response('Encountered invalidated oauth token for user, failing request', { status: 401 });
        }
        if (url === 'https://auth.openai.com/oauth/token') {
          return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh token revoked' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://api.openai.com/v1/responses')) {
          return sseResponse('backup-ok');
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const app = makeRelayApp(CALLER);
    const res = await app.request(
      '/responses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, stream: true, input: 'Hi' }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('backup-ok');

    // 低价死号已被打入持续熔断（不是 5 分钟！）
    const row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_oauth') as { cooldown_until: number | null; cooldown_reason: string | null };
    expect(row.cooldown_until).toBe(PERMANENT_COOLDOWN_UNTIL);
    expect(isPermanentCooldown(row.cooldown_until)).toBe(true);
    expect(row.cooldown_reason).toContain('auth_invalidated');

    // 如果只剩该死号在池中，resolveProvider 返回 503 且不给荒谬的 2100 年 Retry-After
    db.prepare('DELETE FROM providers WHERE id = ?').run('prv_backup');
    await expect(
      resolveProvider(env, CALLER, null, { model: MODEL }),
    ).rejects.toMatchObject({
      status: 503,
      code: 'provider_circuit_open',
      headers: undefined,
    });
  });

  it('401 后刷新成功但新 access_token 立刻重试仍 401：同样确证死号触发持续熔断', async () => {
    const { db, env, now } = await seedOauthScenario({ expOffsetSec: 86_400 });
    const freshAccess = makeOpenAiJwt(now + 86_400 * 10, 'acct_test_1234', 'fresh2');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://auth.openai.com/oauth/token') {
          return new Response(JSON.stringify({ access_token: freshAccess, refresh_token: 'rt_new_2' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://chatgpt.com/backend-api/codex/responses')) {
          return new Response('Encountered invalidated oauth token for user, failing request', { status: 401 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const app = makeRelayApp(CALLER);
    const res = await app.request(
      '/responses',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'prv_oauth',
        },
        body: JSON.stringify({ model: MODEL, stream: true, input: 'Hi' }),
      },
      env,
    );
    expect(res.status).toBe(401);

    const row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_oauth') as { cooldown_until: number | null; cooldown_reason: string | null };
    expect(row.cooldown_until).toBe(PERMANENT_COOLDOWN_UNTIL);
    expect(row.cooldown_reason).toContain('auth_invalidated');
  });

  it('401 后授权端点返回 503 临时故障：仅短冷却，绝不误判持续熔断', async () => {
    const { db, env, now } = await seedOauthScenario({ expOffsetSec: 86_400 });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('https://chatgpt.com/backend-api/codex/responses')) {
          return new Response('Encountered invalidated oauth token for user, failing request', { status: 401 });
        }
        if (url === 'https://auth.openai.com/oauth/token') {
          return new Response('Service Unavailable', { status: 503 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const app = makeRelayApp(CALLER);
    const res = await app.request(
      '/responses',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Norm-Provider-Id': 'prv_oauth',
        },
        body: JSON.stringify({ model: MODEL, stream: true, input: 'Hi' }),
      },
      env,
    );
    expect(res.status).toBe(401);

    const row = db
      .prepare('SELECT cooldown_until FROM providers WHERE id = ?')
      .get('prv_oauth') as { cooldown_until: number | null };
    expect(row.cooldown_until).not.toBeNull();
    expect(row.cooldown_until!).toBeGreaterThan(now);
    expect(row.cooldown_until!).toBeLessThan(PERMANENT_COOLDOWN_UNTIL);
  });

  it('并发刷新去重与 CAS 保护：D1 已被另一并发请求更新时直接复用新令牌，不二次轮换也不误判死号', async () => {
    const { db, env, now, sealed: staleSealed } = await seedOauthScenario({ expOffsetSec: -60 });
    const newerPlain = makeOpenAiKey(now + 86_400 * 10, 'rt_winner', 'winner');
    const newerSealed = await sealProviderKey({
      env,
      address: SELLER,
      providerId: 'prv_oauth',
      providerKey: newerPlain,
    });

    // 场景 A：401 回读前 D1 已被其他请求更新 → 0 次调用 auth.openai.com
    db.prepare('UPDATE providers SET sealed_key = ? WHERE id = ?').run(newerSealed, 'prv_oauth');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const target = { id: 'prv_oauth', protocol: 'openai-oauth' as const, sealed_key: staleSealed };
    const recovered = await refreshProviderCredentialOn401({ env, address: SELLER, provider: target });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(recovered.key).toBe(newerPlain);
    expect(recovered.wroteDb).toBe(false);

    // 场景 B：主动刷新途中与另一并发请求同时起跑，本方收到 400 refresh_token_reused 但 D1 已写入新密文 → 回读复用，不抛死号错
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'refresh_token_reused' }), {
          status: 400,
        });
      }),
    );
    const racingTarget = { id: 'prv_oauth', protocol: 'openai-oauth' as const, sealed_key: staleSealed };
    const key = await providerCredential({ env, address: SELLER, provider: racingTarget });
    expect(key).toBe(newerPlain);

    // 场景 C：D1 密文未变且令牌端点明确回 400 → 确认为永久错误
    db.prepare('UPDATE providers SET sealed_key = ? WHERE id = ?').run(staleSealed, 'prv_oauth');
    const deadTarget = { id: 'prv_oauth', protocol: 'openai-oauth' as const, sealed_key: staleSealed };
    await expect(providerCredential({ env, address: SELLER, provider: deadTarget })).rejects.toSatisfy((err: unknown) =>
      isPermanentCredentialError(err),
    );
  });
});
