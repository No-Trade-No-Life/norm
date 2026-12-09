import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Principal } from '../src/auth';
import type { Env } from '../src/env';
import { PROTOCOLS, protocolFor } from '../src/protocols';
import { relayRoutes } from '../src/routes/relay';
import { sealProviderKey } from '../src/seal';
import { safetyIdentifierFor, withSafetyIdentifier } from '../src/sessions';

const ADDRESS = '7Xq2cJmVbYyfzJ4yTn5wXoPVcUJ1kKZ9dGm4bQ3rS6hL';
const OTHER_ADDRESS = 'So11111111111111111111111111111111111111112';
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const CONSUMER = 'con_safety_id';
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
    POOL_ADMIN_ADDRESSES: '',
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
    consumerName: 'safety-test',
    consumerKeyHint: 'sk-norm-…s',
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

async function seedProvider(
  db: DatabaseSync,
  envs: Env,
  opts: { id: string; protocol: 'opencode-go' | 'openai-chat'; baseUrl: string; model: string },
): Promise<void> {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ADDRESS,
    1_700_000_000,
    1_000_000_000,
  );
  db.prepare(
    'INSERT OR IGNORE INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ADDRESS, 'safety-test', 'sha-safety-test', 'sk-…s', 1_700_000_000);
  const sealed = await sealProviderKey({
    env: envs,
    address: ADDRESS,
    providerId: opts.id,
    providerKey: 'oc_sk_test_key_123456',
  });
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(opts.id, ADDRESS, opts.protocol, opts.baseUrl, 'oc_s…56', sealed, 'aes-256-gcm', opts.protocol, 'private', 1_700_000_000);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
  ).run(opts.id, opts.model, 1_700_000_000, null, 10_000);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('safety_identifier 协议契约与派生', () => {
  it('只有 opencode-go 声明 safety_identifier，其余协议一个字节都不多发', () => {
    expect(PROTOCOLS.filter((protocol) => protocolFor(protocol).safety_identifier === true)).toEqual(['opencode-go']);
  });

  it('输出恒为 64 位小写十六进制（满足 maxLength: 64 约束）', () => {
    const id = safetyIdentifierFor({ address: ADDRESS, body: {} });
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id.length).toBe(64);
  });

  it('调用方未提供时按账户稳定派生：跨不同对话内容一致，不同账户不同', () => {
    const a = safetyIdentifierFor({ address: ADDRESS, body: { input: '第一段对话' } });
    const b = safetyIdentifierFor({ address: ADDRESS, body: { input: '完全不同的第二段对话' } });
    const other = safetyIdentifierFor({ address: OTHER_ADDRESS, body: { input: '第一段对话' } });
    expect(a).toBe(b);
    expect(a).not.toBe(other);
  });

  it('调用方自报 safety_identifier / user 时细分子用户、优先取 safety_identifier、忽略空白且原值不上行', () => {
    const bySafety = safetyIdentifierFor({ address: ADDRESS, body: { safety_identifier: 'alice@example.com' } });
    const byBoth = safetyIdentifierFor({
      address: ADDRESS,
      body: { safety_identifier: 'alice@example.com', user: 'bob' },
    });
    const byUser = safetyIdentifierFor({ address: ADDRESS, body: { user: 'alice@example.com' } });
    const byBlank = safetyIdentifierFor({ address: ADDRESS, body: { safety_identifier: '   ', user: '' } });
    const fallback = safetyIdentifierFor({ address: ADDRESS, body: {} });
    const otherAccount = safetyIdentifierFor({
      address: OTHER_ADDRESS,
      body: { safety_identifier: 'alice@example.com' },
    });

    expect(byBoth).toBe(bySafety);
    expect(bySafety).not.toBe(byUser);
    expect(byBlank).toBe(fallback);
    expect(bySafety).not.toBe(fallback);
    expect(bySafety).not.toBe(otherAccount);
    expect(bySafety).not.toContain('alice');
    expect(bySafety).not.toContain('@');
  });

  it('withSafetyIdentifier 补全或覆写字段且保留原字段，非 JSON 对象原样返回', () => {
    const added = JSON.parse(withSafetyIdentifier(JSON.stringify({ model: 'muse-ember-1.1-free', stream: false }), 'a'.repeat(64)));
    expect(added).toEqual({
      model: 'muse-ember-1.1-free',
      stream: false,
      safety_identifier: 'a'.repeat(64),
    });

    const overwritten = JSON.parse(
      withSafetyIdentifier(JSON.stringify({ model: 'muse-ember-1.1-free', safety_identifier: 'raw-email@x.com' }), 'b'.repeat(64)),
    );
    expect(overwritten.safety_identifier).toBe('b'.repeat(64));
    expect(JSON.stringify(overwritten)).not.toContain('raw-email');

    expect(withSafetyIdentifier('not json', 'a'.repeat(64))).toBe('not json');
    expect(withSafetyIdentifier('[1,2]', 'a'.repeat(64))).toBe('[1,2]');
    expect(withSafetyIdentifier('null', 'a'.repeat(64))).toBe('null');
  });
});

describe('转发层对 opencode-go 自动出站补全 safety_identifier', () => {
  it('Responses 跨方言桥接到 opencode-go（Cybion 路径）：自动补全 64 位 safety_identifier 与 x-opencode-session', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedProvider(db, envs, {
      id: 'prv_oc_go',
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: 'muse-ember-1.1-free',
    });

    const captured: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'muse-ember-1.1-free',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await appFor(principalOf(ADDRESS)).request(
      '/v1/responses',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'muse-ember-1.1-free',
          input: [{ role: 'user', content: 'ping' }],
          store: false,
          stream: false,
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://opencode.ai/inference/go/openai/v1/chat/completions');
    expect(captured[0].headers.get('x-opencode-session')).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(captured[0].body.safety_identifier).toBe(safetyIdentifierFor({ address: ADDRESS, body: {} }));
    expect(captured[0].body.safety_identifier).toMatch(/^[0-9a-f]{64}$/);
  });

  it('Chat 同方言直通到 opencode-go：缺省时补全，调用方带明文时哈希覆写', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedProvider(db, envs, {
      id: 'prv_oc_go_chat',
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: 'muse-ember-1.1-free',
    });

    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'muse-ember-1.1-free',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const target = appFor(principalOf(ADDRESS));
    const res1 = await target.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'muse-ember-1.1-free',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
      envs,
    );
    expect(res1.status).toBe(200);

    const res2 = await target.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'muse-ember-1.1-free',
          messages: [{ role: 'user', content: 'hi' }],
          safety_identifier: 'raw-user@company.com',
        }),
      },
      envs,
    );
    expect(res2.status).toBe(200);

    expect(bodies).toHaveLength(2);
    expect(bodies[0].safety_identifier).toBe(safetyIdentifierFor({ address: ADDRESS, body: {} }));
    expect(bodies[1].safety_identifier).toBe(
      safetyIdentifierFor({ address: ADDRESS, body: { safety_identifier: 'raw-user@company.com' } }),
    );
    expect(String(bodies[1].safety_identifier)).not.toContain('raw-user');
  });

  it('普通 openai-chat 协议不声明 safety_identifier：出站请求体一个字节都不多加', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const envs = envOf(db);
    await seedProvider(db, envs, {
      id: 'prv_plain_chat',
      protocol: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      model: 'plain-model',
    });

    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1_700_000_000,
          model: 'plain-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await appFor(principalOf(ADDRESS)).request(
      '/v1/responses',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'plain-model',
          input: [{ role: 'user', content: 'ping' }],
          stream: false,
        }),
      },
      envs,
    );

    expect(res.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect('safety_identifier' in bodies[0]).toBe(false);
  });
});
