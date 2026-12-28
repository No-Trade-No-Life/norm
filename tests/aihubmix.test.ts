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
const CONSUMER = 'con_aihubmix_test';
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
    consumerName: 'aihubmix-test',
    consumerKeyHint: 'sk-norm-…a',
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

async function seedAiHubMixProvider(db: DatabaseSync, envs: Env, models: string[]): Promise<void> {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ADDRESS,
    1_700_000_000,
    1_000_000_000,
  );
  db.prepare(
    'INSERT OR IGNORE INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ADDRESS, 'aihubmix-test', 'sha-aihubmix-test', 'sk-…a', 1_700_000_000);

  const sealed = await sealProviderKey({
    env: envs,
    address: ADDRESS,
    providerId: 'prv_aihubmix',
    providerKey: 'sk-aihubmix-secret',
  });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    'prv_aihubmix',
    ADDRESS,
    'AIHubMix',
    'https://aihubmix.com',
    'sk-a…et',
    sealed,
    'aes-256-gcm',
    'aihubmix',
    1_700_000_000,
  );
  for (const model of models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
    ).run('prv_aihubmix', model, 1_700_000_000, null, 10_000);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AIHubMix 协议：验密探针与协议内四方言路由', () => {
  it('probeProviderModels 先调 /dashboard/billing/remain 验密，无效密钥立即拦下', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_aihubmix',
      providerKey: 'sk-aihubmix-invalid',
    });

    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
        return new Response(JSON.stringify({ error: { message: 'invalid key' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const probe = await probeProviderModels({
      env: envs,
      address: ADDRESS,
      provider: {
        id: 'prv_aihubmix',
        base_url: 'https://aihubmix.com',
        sealed_key: sealed,
        sealed_proxy: '',
        protocol: 'aihubmix',
      },
    });

    expect(probe.ok).toBe(false);
    if (!probe.ok && probe.kind === 'upstream') {
      expect(probe.status).toBe(401);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://aihubmix.com/dashboard/billing/remain');
    expect(calls[0]?.headers.Authorization).toBe('Bearer sk-aihubmix-invalid');
  });

  it('probeProviderModels 验密通过后拉取 /v1/models 清单', async () => {
    const envs = { NORM_MASTER_KEY: MASTER_KEY } as unknown as Env;
    const sealed = await sealProviderKey({
      env: envs,
      address: ADDRESS,
      providerId: 'prv_aihubmix',
      providerKey: 'sk-aihubmix-secret',
    });

    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('/dashboard/billing/remain')) {
          return new Response(JSON.stringify({ object: 'list', total_usage: 12.5 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-4-6', owned_by: 'Anthropic' },
              { id: 'gemini-2.5-pro', owned_by: 'Google' },
              { id: 'gpt-5.4', owned_by: 'OpenAI' },
              { id: 'deepseek-chat', owned_by: 'DeepSeek' },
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
        id: 'prv_aihubmix',
        base_url: 'https://aihubmix.com',
        sealed_key: sealed,
        sealed_proxy: '',
        protocol: 'aihubmix',
      },
    });

    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.items.map((item) => item.id)).toEqual([
        'claude-sonnet-4-6',
        'deepseek-chat',
        'gemini-2.5-pro',
        'gpt-5.4',
      ]);
    }
    expect(calls).toEqual([
      'https://aihubmix.com/dashboard/billing/remain',
      'https://aihubmix.com/v1/models',
    ]);
  });

  it('Claude 模型 + Anthropic Messages 入站：直通 /v1/messages 并带 x-api-key', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedAiHubMixProvider(db, envs, ['claude-sonnet-4-6']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            id: 'msg_ahm_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'hello claude' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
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
          model: 'claude-sonnet-4-6',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://aihubmix.com/v1/messages');
    expect(sentHeaders['x-api-key']).toBe('sk-aihubmix-secret');
    expect(sentHeaders['anthropic-version']).toBe('2023-06-01');
  });

  it('Gemini 模型 + Google Gemini 入站：直通 /gemini/v1beta/models/{model}:generateContent 并带 x-goog-api-key', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedAiHubMixProvider(db, envs, ['gemini-2.5-pro']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'hello gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1beta/models/gemini-2.5-pro:generateContent',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hi gemini' }] }],
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://aihubmix.com/gemini/v1beta/models/gemini-2.5-pro:generateContent');
    expect(sentHeaders['x-goog-api-key']).toBe('sk-aihubmix-secret');
  });

  it('GPT-5.4 模型 + OpenAI Responses 入站：直通 /v1/responses 并带 Bearer 鉴权', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedAiHubMixProvider(db, envs, ['gpt-5.4']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            id: 'resp_ahm_1',
            object: 'response',
            status: 'completed',
            model: 'gpt-5.4',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello gpt' }] }],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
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
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hi gpt' }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://aihubmix.com/v1/responses');
    expect(sentHeaders.Authorization).toBe('Bearer sk-aihubmix-secret');
  });

  it('其他模型（如 DeepSeek）+ OpenAI Chat 入站：直通 /v1/chat/completions 并带 Bearer 鉴权', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedAiHubMixProvider(db, envs, ['deepseek-chat']);

    let sentUrl = '';
    let sentHeaders: Record<string, string> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        sentUrl = String(input);
        sentHeaders = (init?.headers ?? {}) as Record<string, string>;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_ahm_1',
            object: 'chat.completion',
            model: 'deepseek-chat',
            choices: [{ index: 0, message: { role: 'assistant', content: 'hello deepseek' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const res = await appFor(principalOf(ADDRESS)).request(
      'http://norm.test/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(sentUrl).toBe('https://aihubmix.com/v1/chat/completions');
    expect(sentHeaders.Authorization).toBe('Bearer sk-aihubmix-secret');
  });
});
