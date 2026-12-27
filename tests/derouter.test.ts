import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Principal } from '../src/auth';
import type { Env } from '../src/env';
import { probeProviderModels } from '../src/models';
import { relayRoutes } from '../src/routes/relay';
import { sealProviderKey } from '../src/seal';

const ADDRESS = '7Xq2cJmVbYyfzJ4yTn5wXoPVcUJ1kKZ9dGm4bQ3rS6hL';
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const CONSUMER = 'con_derouter_test';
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
    consumerName: 'derouter-test',
    consumerKeyHint: 'sk-norm-…d',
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
  app.route('/v1', relayRoutes);
  app.onError((err) => {
    throw err;
  });
  return app;
}

async function seedDeRouterProvider(db: DatabaseSync, envs: Env, models: string[]): Promise<void> {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ADDRESS,
    1_700_000_000,
    1_000_000_000,
  );
  db.prepare(
    'INSERT OR IGNORE INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ADDRESS, 'derouter-test', 'sha-derouter-test', 'sk-…d', 1_700_000_000);
  const sealed = await sealProviderKey({
    env: envs,
    address: ADDRESS,
    providerId: 'prv_derouter',
    providerKey: 'sk-ant-derouter-secret',
  });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    'prv_derouter',
    ADDRESS,
    'DeRouter',
    'https://api-direct.derouter.ai',
    'sk-a…et',
    sealed,
    'aes-256-gcm',
    'derouter',
    1_700_000_000,
  );
  for (const model of models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
    ).run('prv_derouter', model, 1_700_000_000, null, 10_000);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DeRouter 模型清单探针（验密 + 全量合并）', () => {
  it('先用 Bearer 调 /openai/v1/models 校验密钥，无效密钥直接 401 拒绝且不拉 /proxy/v1/models', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_dr_probe',
      providerKey: 'sk-ant-bad-key',
    });
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ error: 'Invalid API key' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const probe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_dr_probe',
        base_url: 'https://api-direct.derouter.ai',
        protocol: 'derouter',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(urls).toEqual(['https://api-direct.derouter.ai/openai/v1/models']);
    expect(probe.ok).toBe(false);
    if (probe.ok || probe.kind !== 'upstream') return;
    expect(probe.status).toBe(401);
  });

  it('验密通过后拉取 /proxy/v1/models 全量 Claude + GPT 清单并与 OpenAI 侧合并去重', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_dr_probe_ok',
      providerKey: 'sk-ant-valid-key',
    });
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
        if (url === 'https://api-direct.derouter.ai/openai/v1/models') {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'gpt-6-sol', object: 'model', created: 1765891474, owned_by: 'openai' },
                { id: 'gpt-6-extra', object: 'model', created: 1765891500, owned_by: 'openai' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: 'claude-opus-4-6', type: 'model', created_at: '2026-12-22T06:58:55.000Z' },
              { id: 'gpt-6-sol', type: 'model', created_at: '2026-12-16T13:24:34.000Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const probe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_dr_probe_ok',
        base_url: 'https://api-direct.derouter.ai',
        protocol: 'derouter',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://api-direct.derouter.ai/openai/v1/models',
      'https://api-direct.derouter.ai/proxy/v1/models',
    ]);
    expect(calls[0].headers.Authorization).toBe('Bearer sk-ant-valid-key');
    expect(calls[1].headers['x-api-key']).toBe('sk-ant-valid-key');
    expect(calls[1].headers['anthropic-version']).toBe('2023-06-01');
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.items.map((item) => item.id)).toEqual(['claude-opus-4-6', 'gpt-6-extra', 'gpt-6-sol']);
    expect(probe.items.find((item) => item.id === 'claude-opus-4-6')?.created).toBe(
      Math.floor(Date.parse('2026-12-22T06:58:55.000Z') / 1000),
    );
  });
});

describe('DeRouter 协议内方言路由转发（直通与跨方言桥接）', () => {
  it('Anthropic Messages 入站 + Claude 模型：同方言直通 /proxy/v1/messages 且字节零改动', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedDeRouterProvider(db, envs, ['claude-opus-4-6', 'gpt-6-sol']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    let sentBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        sentBody = typeof init?.body === 'string' ? init.body : '';
        return new Response(
          JSON.stringify({
            id: 'msg_dr_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-4-6',
            content: [{ type: 'text', text: 'hello from claude' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 6 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const rawInput = '{"model":"claude-opus-4-6","max_tokens":128,"messages":[{"role":"user","content":"hi"}]}';
    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1/messages',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawInput,
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://api-direct.derouter.ai/proxy/v1/messages');
    expect(sentHeaders['x-api-key']).toBe('sk-ant-derouter-secret');
    expect(sentHeaders['anthropic-version']).toBe('2023-06-01');
    expect(sentHeaders.Authorization).toBeUndefined();
    expect(sentBody).toBe(rawInput);
    const body = (await res.json()) as { content?: Array<{ text?: string }> };
    expect(body.content?.[0]?.text).toBe('hello from claude');
  });

  it('OpenAI Responses 入站 + GPT 模型：同方言直通 /openai/v1/responses 且字节零改动', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedDeRouterProvider(db, envs, ['claude-opus-4-6', 'gpt-6-sol']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    let sentBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        sentBody = typeof init?.body === 'string' ? init.body : '';
        return new Response(
          JSON.stringify({
            id: 'resp_dr_1',
            object: 'response',
            status: 'completed',
            model: 'gpt-6-sol',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello from gpt' }] }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const rawInput = '{"model":"gpt-6-sol","input":"hi"}';
    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1/responses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawInput,
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://api-direct.derouter.ai/openai/v1/responses');
    expect(sentHeaders.Authorization).toBe('Bearer sk-ant-derouter-secret');
    expect(sentHeaders['x-api-key']).toBeUndefined();
    expect(sentBody).toBe(rawInput);
    const body = (await res.json()) as { output?: Array<{ content?: Array<{ text?: string }> }> };
    expect(body.output?.[0]?.content?.[0]?.text).toBe('hello from gpt');
  });

  it('OpenAI Responses 入站 + Claude 模型：自动桥接到 /proxy/v1/messages 并翻译回 Responses', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedDeRouterProvider(db, envs, ['claude-opus-4-6', 'gpt-6-sol']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        sentBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'msg_dr_bridge',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-4-6',
            content: [{ type: 'text', text: 'bridged claude answer' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 14, output_tokens: 7 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1/responses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-4-6', input: 'hi claude' }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://api-direct.derouter.ai/proxy/v1/messages');
    expect(sentHeaders['x-api-key']).toBe('sk-ant-derouter-secret');
    expect(Array.isArray(sentBody.messages)).toBe(true);
    const body = (await res.json()) as { object?: string; output?: Array<{ content?: Array<{ text?: string }> }> };
    expect(body.object).toBe('response');
    expect(body.output?.[0]?.content?.[0]?.text).toBe('bridged claude answer');
  });

  it('Anthropic Messages 入站 + GPT 模型：自动桥接到 /openai/v1/responses 并翻译回 Anthropic', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedDeRouterProvider(db, envs, ['claude-opus-4-6', 'gpt-6-sol']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    let sentBody: Record<string, unknown> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        sentBody = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: 'resp_dr_bridge',
            object: 'response',
            status: 'completed',
            model: 'gpt-6-sol',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'bridged gpt answer' }] }],
            usage: { input_tokens: 11, output_tokens: 8, total_tokens: 19 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1/messages',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-6-sol',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hi gpt' }],
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://api-direct.derouter.ai/openai/v1/responses');
    expect(sentHeaders.Authorization).toBe('Bearer sk-ant-derouter-secret');
    expect(Array.isArray(sentBody.input)).toBe(true);
    const body = (await res.json()) as { type?: string; content?: Array<{ text?: string }> };
    expect(body.type).toBe('message');
    expect(body.content?.[0]?.text).toBe('bridged gpt answer');
  });
});
