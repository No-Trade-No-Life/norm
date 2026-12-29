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
const CONSUMER = 'con_zerouter_test';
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
    consumerName: 'zerouter-test',
    consumerKeyHint: 'sk-norm-…z',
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
  app.route('/v1beta', relayRoutes);
  app.onError((err) => {
    throw err;
  });
  return app;
}

async function seedZeRouterProvider(db: DatabaseSync, envs: Env, models: string[]): Promise<void> {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ADDRESS,
    1_700_000_000,
    1_000_000_000,
  );
  db.prepare(
    'INSERT OR IGNORE INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ADDRESS, 'zerouter-test', 'sha-zerouter-test', 'sk-…z', 1_700_000_000);

  const sealed = await sealProviderKey({
    env: envs,
    address: ADDRESS,
    providerId: 'prv_zerouter',
    providerKey: 'sk-zerouter-secret',
  });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    'prv_zerouter',
    ADDRESS,
    'ZeRouter',
    'https://api.zerouter.ai',
    'sk-z…et',
    sealed,
    'aes-256-gcm',
    'zerouter',
    1_700_000_000,
  );
  for (const model of models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
    ).run('prv_zerouter', model, 1_700_000_000, null, 10_000);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ZeRouter 协议：验密探针与协议内四方言路由', () => {
  it('probeProviderModels 调用 /v1/models 真实校验密钥，无效密钥立即拦下', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_zerouter',
      providerKey: 'sk-zerouter-invalid',
    });

    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
        return new Response(
          JSON.stringify({
            error: { code: 'invalid_api_key', message: 'invalid or expired API key', type: 'invalid_api_key' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const probe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_zerouter',
        base_url: 'https://api.zerouter.ai',
        sealed_key: sealed,
        sealed_proxy: '',
        protocol: 'zerouter',
      },
    });

    expect(probe.ok).toBe(false);
    if (!probe.ok && probe.kind === 'upstream') {
      expect(probe.status).toBe(401);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.zerouter.ai/v1/models');
    expect(calls[0]?.headers.Authorization).toBe('Bearer sk-zerouter-invalid');
  });

  it('probeProviderModels 有效密钥一次拉取全部模型家族清单', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_zerouter',
      providerKey: 'sk-zerouter-valid',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe('https://api.zerouter.ai/v1/models');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-zerouter-valid');
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'claude-fable-5-2', object: 'model', owned_by: 'anthropic' },
              { id: 'gpt-6-luna', object: 'model', owned_by: 'openai' },
              { id: 'gemini-4-neon', object: 'model', owned_by: 'gemini' },
              { id: 'agy/claude-sonnet-5-5', object: 'model', owned_by: 'gemini' },
              { id: 'grok-4.7', object: 'model', owned_by: 'grok' },
              { id: 'kimi-k3', object: 'model', owned_by: 'kimi' },
              { id: 'third-party/kimi-k3', object: 'model', owned_by: 'third-party' },
              { id: 'third-party/glm-5.3-flash', object: 'model', owned_by: 'third-party' },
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
        id: 'prv_zerouter',
        base_url: 'https://api.zerouter.ai',
        sealed_key: sealed,
        sealed_proxy: '',
        protocol: 'zerouter',
      },
    });

    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.items.map((item) => item.id)).toEqual([
        'agy/claude-sonnet-5-5',
        'claude-fable-5-2',
        'gemini-4-neon',
        'gpt-6-luna',
        'grok-4.7',
        'kimi-k3',
        'third-party/glm-5.3-flash',
        'third-party/kimi-k3',
      ]);
    }
  });

  it('Claude / 官方 Kimi / agy/claude-* + Anthropic Messages 入站：直通 /v1/messages 并带 x-api-key', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedZeRouterProvider(db, envs, ['claude-fable-5-2', 'kimi-k3', 'agy/claude-sonnet-5-5']);

    const seen: Array<{ url: string; headers: Record<string, string>; model: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        seen.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          model: parsed.model,
        });
        return new Response(
          JSON.stringify({
            id: 'msg_zr_1',
            type: 'message',
            role: 'assistant',
            model: parsed.model,
            content: [{ type: 'text', text: 'OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const app = appFor(principalOf(ADDRESS));
    for (const model of ['claude-fable-5-2', 'kimi-k3', 'agy/claude-sonnet-5-5']) {
      const res = await app.request(
        '/v1/messages',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            max_tokens: 16,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        },
        envs,
      );
      expect(res.status).toBe(200);
    }

    expect(seen).toHaveLength(3);
    for (const call of seen) {
      expect(call.url).toBe('https://api.zerouter.ai/v1/messages');
      expect(call.headers['x-api-key']).toBe('sk-zerouter-secret');
      expect(call.headers['anthropic-version']).toBe('2023-06-01');
      expect(call.headers.Authorization).toBeUndefined();
    }
  });

  it('Gemini 模型 + Google Gemini 入站：直通 /v1beta/models/{model}:generateContent 并带 x-goog-api-key', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedZeRouterProvider(db, envs, ['gemini-4-neon']);

    let upstreamUrl = '';
    let upstreamHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        upstreamUrl = String(input);
        upstreamHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const app = appFor(principalOf(ADDRESS));
    const res = await app.request(
      '/v1beta/models/gemini-4-neon:generateContent',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(upstreamUrl).toBe('https://api.zerouter.ai/v1beta/models/gemini-4-neon:generateContent');
    expect(upstreamHeaders['x-goog-api-key']).toBe('sk-zerouter-secret');
    expect(upstreamHeaders.Authorization).toBeUndefined();
  });

  it('GPT 与 Grok 模型 + OpenAI Responses 入站：直通 /v1/responses 并带 Bearer 鉴权', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedZeRouterProvider(db, envs, ['gpt-6-luna', 'grok-4.7']);

    const seen: Array<{ url: string; headers: Record<string, string>; model: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        seen.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          model: parsed.model,
        });
        return new Response(
          JSON.stringify({
            id: 'resp_zr_1',
            object: 'response',
            status: 'completed',
            model: parsed.model,
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
            usage: { input_tokens: 9, output_tokens: 5, total_tokens: 14 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const app = appFor(principalOf(ADDRESS));
    for (const model of ['gpt-6-luna', 'grok-4.7']) {
      const res = await app.request(
        '/v1/responses',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, input: 'hi' }),
        },
        envs,
      );
      expect(res.status).toBe(200);
    }

    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.url).toBe('https://api.zerouter.ai/v1/responses');
      expect(call.headers.Authorization).toBe('Bearer sk-zerouter-secret');
      expect(call.headers['x-api-key']).toBeUndefined();
    }
  });

  it('third-party/*（含 third-party/kimi-k3）+ OpenAI Chat 入站：直通 /v1/chat/completions 并带 Bearer 鉴权', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedZeRouterProvider(db, envs, ['third-party/kimi-k3', 'third-party/glm-5.3-flash']);

    const seen: Array<{ url: string; headers: Record<string, string>; model: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        seen.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          model: parsed.model,
        });
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_zr_1',
            object: 'chat.completion',
            model: parsed.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const app = appFor(principalOf(ADDRESS));
    for (const model of ['third-party/kimi-k3', 'third-party/glm-5.3-flash']) {
      const res = await app.request(
        '/v1/chat/completions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
        },
        envs,
      );
      expect(res.status).toBe(200);
    }

    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.url).toBe('https://api.zerouter.ai/v1/chat/completions');
      expect(call.headers.Authorization).toBe('Bearer sk-zerouter-secret');
      expect(call.headers['x-api-key']).toBeUndefined();
    }
  });

  it('跨方言桥接：OpenAI Chat 入站调 claude-fable-5-2 自动翻译至 /v1/messages 并返回 OpenAI Chat 响应', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedZeRouterProvider(db, envs, ['claude-fable-5-2']);

    let upstreamUrl = '';
    let upstreamHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        upstreamUrl = String(input);
        upstreamHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            id: 'msg_zr_bridge',
            type: 'message',
            role: 'assistant',
            model: 'claude-fable-5-2',
            content: [{ type: 'text', text: 'Bridged OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 11, output_tokens: 3 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const app = appFor(principalOf(ADDRESS));
    const res = await app.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-fable-5-2',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(upstreamUrl).toBe('https://api.zerouter.ai/v1/messages');
    expect(upstreamHeaders['x-api-key']).toBe('sk-zerouter-secret');
    expect(upstreamHeaders['anthropic-version']).toBe('2023-06-01');
    const json = (await res.json()) as {
      object: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.object).toBe('chat.completion');
    expect(json.choices[0]?.message.content).toBe('Bridged OK');
  });
});
