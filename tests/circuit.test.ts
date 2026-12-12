import { describe, expect, it, vi, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { Env } from '../src/env';
import type { Identity, Principal } from '../src/auth';
import { HttpError } from '../src/http';
import { sealProviderKey } from '../src/seal';
import {
  classifyStreamError,
  classifyUpstreamFailure,
  DEFAULT_AUTH_COOLDOWN_SECONDS,
  DEFAULT_BILLING_COOLDOWN_SECONDS,
  DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
  DEFAULT_SERVER_COOLDOWN_SECONDS,
  isCoolingDown,
  parseDurationSeconds,
  parseResetSecondsFromJson,
  parseResetSecondsFromText,
  secondsUntilNextMondayUtc,
  summarizeReason,
} from '../src/circuit';
import { relayRoutes } from '../src/routes/relay';
import { providerRoutes } from '../src/routes/providers';
import { affinityHash, type AffinityKey } from '../src/routing';
import { rememberAffinity, resolveProvider } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
const ME = 'circuit-caller-addr';
const POOL_ADMIN = 'circuit-pool-admin';
const SELLER_A = 'circuit-seller-a';
const SELLER_B = 'circuit-seller-b';
const CONSUMER = 'con_circuit_test';
const MODEL = 'glm-5.3';

afterEach(() => {
  vi.restoreAllMocks();
});

/* ── 纯函数：熔断判定与重置时长解析 ────────────────────────────────── */

describe('circuit.ts：OpenCode Go 及通用上游熔断判定', () => {
  const SAT_NOW = Math.floor(Date.UTC(2026, 11, 12, 16, 0, 0) / 1000); // 2026-12-12 Sat 16:00 UTC

  it('OpenCode Go 429 周限额（GoUsageLimitError）：解析 Resets in 3 days 并压过短 Retry-After', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        type: 'GoUsageLimitError',
        message:
          'Weekly usage limit reached. Resets in 3 days. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go',
      },
    });
    const decision = classifyUpstreamFailure({
      status: 429,
      body,
      headers: new Headers({ 'retry-after': '60' }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(decision.trip).toBe(true);
    if (!decision.trip) return;
    expect(decision.kind).toBe('quota');
    expect(decision.cooldownSeconds).toBe(3 * 86_400);
    expect(decision.cooldownUntil).toBe(SAT_NOW + 3 * 86_400);
    expect(decision.reason).toContain('GoUsageLimitError');
    expect(decision.reason).toContain('Weekly usage limit reached');
  });

  it('OpenCode Go 429 5 小时复合时长（Resets in 2hr 15min）与月限额（Resets in 12 days）', () => {
    const fiveHour = classifyUpstreamFailure({
      status: 429,
      body: JSON.stringify({
        error: { type: 'GoUsageLimitError', message: '5-hour usage limit reached. Resets in 2hr 15min.' },
      }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(fiveHour.trip && fiveHour.cooldownSeconds).toBe(2 * 3_600 + 15 * 60);

    const monthly = classifyUpstreamFailure({
      status: 429,
      body: JSON.stringify({
        error: { type: 'GoUsageLimitError', message: 'Monthly usage limit reached. Resets in 12 days.' },
      }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(monthly.trip && monthly.cooldownSeconds).toBe(12 * 86_400);
  });

  it('OpenCode Go 429 周限额未附时长文本时，按官方文档算到下一个周一 00:00 UTC', () => {
    // 2026-12-12 Sat 16:00 UTC → 下一个周一 2026-12-14 Mon 00:00 UTC = 32 小时 = 115200 秒
    expect(secondsUntilNextMondayUtc(SAT_NOW)).toBe(32 * 3_600);
    const decision = classifyUpstreamFailure({
      status: 429,
      body: JSON.stringify({ error: { type: 'GoUsageLimitError', message: 'Weekly usage limit reached.' } }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(decision.trip && decision.cooldownSeconds).toBe(32 * 3_600);
  });

  it('JSON resetsAt / resets_in_seconds 与自然语言复合时长解析准确且不误吞后续数字', () => {
    expect(parseDurationSeconds('4hr 59min 30sec and then 999 things')).toBe(4 * 3_600 + 59 * 60 + 30);
    expect(parseDurationSeconds('45min')).toBe(45 * 60);
    expect(parseDurationSeconds('1 week 2 days')).toBe(9 * 86_400);
    expect(parseResetSecondsFromText('Please try again in 1h 30m. Error 500.', SAT_NOW)).toBe(5_400);
    expect(parseResetSecondsFromText('Quota resets at 2026-12-14T00:00:00Z.', SAT_NOW)).toBe(32 * 3_600);
    expect(
      parseResetSecondsFromJson({ error: { resetsAt: '2026-12-14T00:00:00.000Z' } }, SAT_NOW),
    ).toBe(32 * 3_600);
    expect(parseResetSecondsFromJson({ metadata: { resets_in_seconds: 900 } }, SAT_NOW)).toBe(900);
  });

  it('普通 429 / 402 / 401 / 403 / 5xx / 400 各自落到准确分支', () => {
    const plain429 = classifyUpstreamFailure({ status: 429, body: 'rate limited', nowSec: SAT_NOW });
    expect(plain429.trip && plain429.cooldownSeconds).toBe(DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS);

    const billing402 = classifyUpstreamFailure({ status: 402, body: 'insufficient balance', nowSec: SAT_NOW });
    expect(billing402.trip && billing402.cooldownSeconds).toBe(DEFAULT_BILLING_COOLDOWN_SECONDS);

    const auth401 = classifyUpstreamFailure({ status: 401, body: 'invalid api key', nowSec: SAT_NOW });
    expect(auth401.trip && auth401.cooldownSeconds).toBe(DEFAULT_AUTH_COOLDOWN_SECONDS);

    const entitlement403 = classifyUpstreamFailure({
      status: 403,
      body: JSON.stringify({ error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(entitlement403.trip && entitlement403.cooldownSeconds).toBe(DEFAULT_AUTH_COOLDOWN_SECONDS);

    // 单次请求内容安全 403 不应熔断整条上游
    const safety403 = classifyUpstreamFailure({
      status: 403,
      body: JSON.stringify({ error: { code: 'content_policy_violation', message: 'Blocked by content_filter' } }),
      nowSec: SAT_NOW,
    });
    expect(safety403.trip).toBe(false);

    const srv503 = classifyUpstreamFailure({ status: 503, body: 'overloaded', nowSec: SAT_NOW });
    expect(srv503.trip && srv503.cooldownSeconds).toBe(DEFAULT_SERVER_COOLDOWN_SECONDS);

    // 普通客户端 400 / 404 绝不熔断
    expect(
      classifyUpstreamFailure({
        status: 400,
        body: JSON.stringify({ error: { type: 'invalid_request_error', message: 'temperature must be <= 2' } }),
        nowSec: SAT_NOW,
      }).trip,
    ).toBe(false);
    expect(classifyUpstreamFailure({ status: 404, body: 'model not found', nowSec: SAT_NOW }).trip).toBe(false);

    // 伪装成 400 的配额耗尽应当熔断
    const quota400 = classifyUpstreamFailure({
      status: 400,
      body: JSON.stringify({ error: { type: 'GoUsageLimitError', message: 'Weekly usage limit reached. Resets in 2 days.' } }),
      protocol: 'opencode-go',
      nowSec: SAT_NOW,
    });
    expect(quota400.trip && quota400.cooldownSeconds).toBe(2 * 86_400);
  });

  it('summarizeReason 会脱敏密钥并截断超长文本；classifyStreamError 识别流式限额错', () => {
    const summary = summarizeReason(401, 'Invalid key sk-norm-secret1234567890abcdef ' + 'x'.repeat(300));
    expect(summary).not.toContain('secret1234567890');
    expect(summary).toContain('[redacted]');
    expect(summary.length).toBeLessThanOrEqual(200);

    const streamQuota = classifyStreamError(
      'Weekly usage limit reached. Resets in 2 days.',
      'opencode-go',
      SAT_NOW,
    );
    expect(streamQuota.trip && streamQuota.cooldownSeconds).toBe(2 * 86_400);
    expect(classifyStreamError('context_length_exceeded', 'opencode-go', SAT_NOW).trip).toBe(false);
    expect(isCoolingDown(SAT_NOW + 10, SAT_NOW)).toBe(true);
    expect(isCoolingDown(SAT_NOW, SAT_NOW)).toBe(false);
    expect(isCoolingDown(null, SAT_NOW)).toBe(false);
  });
});

/* ── SQLite 真库端到端：熔断、故障转移、粘性迁移与人工恢复 ─────────── */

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
    all: <T>() => Promise<{ results: T[]; meta: { rows_read: number; rows_written: number } }>;
    run: () => Promise<{ success: boolean; meta: { changes: number; rows_written: number } }>;
    first: <T>() => Promise<T | null>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const rows = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      return { results: rows, meta: { rows_read: rows.length, rows_written: isWrite ? written() : 0 } };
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
    async batch(statements: Array<{ all: () => Promise<unknown> }>) {
      const out: unknown[] = [];
      db.exec('BEGIN');
      try {
        for (const st of statements) out.push(await st.all());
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
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) } as unknown as Fetcher,
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: POOL_ADMIN,
  } as unknown as Env;
}

function makeRelayApp(address: string = ME) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  app.use('*', async (c, next) => {
    const row = await c.env.DB.prepare(
      'SELECT recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos FROM principals WHERE address = ?',
    )
      .bind(address)
      .first<{
        recharge_nanos: number;
        earn_nanos: number;
        gas_spend_nanos: number;
        token_spend_nanos: number;
        withdraw_nanos: number;
      }>();
    const balance = row
      ? row.recharge_nanos + row.earn_nanos - row.gas_spend_nanos - row.token_spend_nanos - row.withdraw_nanos
      : 0;
    c.set('principal', {
      address,
      consumerId: CONSUMER,
      consumerName: 'test',
      consumerKeyHint: 'sk-n…test',
      consumerCreatedAt: 1,
      balanceNanos: balance,
      consumerLastUsedAt: Math.floor(Date.now() / 1000),
      enabled: true,
      expiresAt: null,
      budgetNanos: null,
      spentNanos: 0,
      allowOwnProviders: true,
      allowMarket: true,
      modelsMode: 'all',
      maxRateBps: null,
    });
    await next();
  });
  app.route('/', relayRoutes);
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
    }
    throw error;
  });
  return app;
}

function makeProviderApp(address: string = ME) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/providers', providerRoutes);
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
    }
    throw error;
  });
  return app;
}

async function seedProvider(
  db: DatabaseSync,
  env: Env,
  opts: {
    id: string;
    address: string;
    protocol: 'opencode-go' | 'openai-chat';
    baseUrl: string;
    scope?: 'private' | 'pool';
    model?: string;
    isPublic?: boolean;
    priceRateBps?: number;
    cooldownUntil?: number | null;
    cooldownReason?: string | null;
  },
) {
  const sealed = await sealProviderKey({
    env,
    address: opts.address,
    providerId: opts.id,
    providerKey: `sk-test-${opts.id}`,
  });
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO providers
      (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, models_fetched_at, cooldown_until, cooldown_reason, created_at)
     VALUES (?, ?, ?, ?, 'sk-t…test', ?, 'aes-256-gcm+worker-secret', ?, ?, 1, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.address,
    opts.id,
    opts.baseUrl,
    sealed,
    opts.protocol,
    opts.scope ?? 'private',
    now,
    opts.cooldownUntil ?? null,
    opts.cooldownReason ?? null,
    now,
  );
  if (opts.model) {
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(opts.id, opts.model, now, opts.isPublic ? 1 : 0, opts.priceRateBps ?? 10_000);
  }
}

function seedAccountAndConsumer(db: DatabaseSync, address: string, balanceNanos: number = 100_000_000) {
  const now = Math.floor(Date.now() / 1000);
  db.prepare('INSERT OR IGNORE INTO principals (address, label, recharge_nanos, created_at) VALUES (?, ?, ?, ?)').run(
    address,
    address,
    balanceNanos,
    now,
  );
  if (address === ME) {
    db.prepare(
      `INSERT OR IGNORE INTO consumers (id, address, name, key_hint, key_sha256, last_used_at, created_at)
       VALUES (?, ?, 'test', 'sk-n…test', 'hash_test', ?, ?)`,
    ).run(CONSUMER, ME, now, now);
  }
}

function okChatResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-backup',
      object: 'chat.completion',
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('端到端熔断与 backup 故障转移（OpenCode Go 周限额场景）', () => {
  it('自有 OpenCode Go 触发周限额 429 → 立刻熔断、当次请求无缝切到公共池 backup，且后续请求不再打 OpenCode Go', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);
    seedAccountAndConsumer(db, POOL_ADMIN, 0);

    await seedProvider(db, env, {
      id: 'prv_opencode',
      address: ME,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
    });
    await seedProvider(db, env, {
      id: 'prv_backup_pool',
      address: POOL_ADMIN,
      protocol: 'openai-chat',
      baseUrl: 'https://backup.example.com/v1',
      scope: 'pool',
      model: MODEL,
    });
    db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(
      ME,
      'backup.example.com',
      Math.floor(Date.now() / 1000),
    );

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.startsWith('https://opencode.ai/inference/go')) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'GoUsageLimitError',
              message: 'Weekly usage limit reached. Resets in 3 days. Enable extra usage to continue.',
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '60' } },
        );
      }
      return okChatResponse('served-by-backup');
    });

    const app = makeRelayApp(ME);
    const send = () =>
      app.request(
        '/chat/completions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'thread-id': 'thread-weekly-1' },
          body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
        },
        env,
      );

    // 第 1 次请求：先打自有 OpenCode Go → 429 周限额 → 写熔断 → 同请求自动切到 backup 并 200 返回！
    const res1 = await send();
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body1.choices[0].message.content).toBe('served-by-backup');
    expect(calledUrls).toEqual([
      'https://opencode.ai/inference/go/openai/v1/chat/completions',
      'https://backup.example.com/v1/chat/completions',
    ]);

    // 核实 OpenCode Go 已被写入 3 天熔断窗口
    const row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_opencode') as { cooldown_until: number; cooldown_reason: string };
    const now = Math.floor(Date.now() / 1000);
    expect(row.cooldown_until).toBeGreaterThanOrEqual(now + 3 * 86_400 - 10);
    expect(row.cooldown_reason).toContain('Weekly usage limit reached');

    // 账本只记 1 笔成功请求（落点是 backup）
    const reqs = db.prepare('SELECT provider_id, status FROM requests').all() as Array<{
      provider_id: string;
      status: string;
    }>;
    expect(reqs).toEqual([{ provider_id: 'prv_backup_pool', status: 'ok' }]);

    // 第 2 次请求（同一 thread-id）：直接走 backup，绝不再碰已熔断的 OpenCode Go！
    calledUrls.length = 0;
    const res2 = await send();
    expect(res2.status).toBe(200);
    expect(calledUrls).toEqual(['https://backup.example.com/v1/chat/completions']);

    // 冷却窗口到期后：自有优先自动生效，无缝切回 OpenCode Go！
    db.prepare('UPDATE providers SET cooldown_until = ? WHERE id = ?').run(now - 1, 'prv_opencode');
    const affinity: AffinityKey = { source: 'thread-id', value: 'thread-weekly-1' };
    const recovered = await resolveProvider(env, ME, affinity, { model: MODEL });
    expect(recovered.provider.id).toBe('prv_opencode');
    expect(recovered.via).toBe('owned');
  });

  it('会话亲和原本钉在 OpenCode Go 上，一旦熔断立即跳过粘性快路径并迁移到自有 backup', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);

    await seedProvider(db, env, {
      id: 'prv_opencode',
      address: ME,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
    });
    await seedProvider(db, env, {
      id: 'prv_own_backup',
      address: ME,
      protocol: 'openai-chat',
      baseUrl: 'https://own-backup.example.com/v1',
      model: MODEL,
    });
    const now = Math.floor(Date.now() / 1000);
    await rememberAffinity(env, ME, affinityHash(ME, 'sticky-thread'), 'prv_opencode', now);

    // 将 prv_opencode 置入冷却中
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      now + 7200,
      '429 Weekly usage limit reached',
      'prv_opencode',
    );

    const choice = await resolveProvider(env, ME, { source: 'thread-id', value: 'sticky-thread' }, { model: MODEL });
    expect(choice.provider.id).toBe('prv_own_backup');
    expect(choice.sticky).toBe(false);
  });

  it('公开市场低价卖单熔断后，自动撮合下一档健康的 backup 卖单', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);
    seedAccountAndConsumer(db, SELLER_A, 0);
    seedAccountAndConsumer(db, SELLER_B, 0);

    await seedProvider(db, env, {
      id: 'prv_cheap_opencode',
      address: SELLER_A,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
      isPublic: true,
      priceRateBps: 5_000,
    });
    await seedProvider(db, env, {
      id: 'prv_backup_seller',
      address: SELLER_B,
      protocol: 'openai-chat',
      baseUrl: 'https://seller-b.example.com/v1',
      model: MODEL,
      isPublic: true,
      priceRateBps: 10_000,
    });
    const now = Math.floor(Date.now() / 1000);
    for (const host of ['opencode.ai', 'seller-b.example.com']) {
      db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(ME, host, now);
    }

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://opencode.ai/inference/go')) {
        return new Response(
          JSON.stringify({ error: { type: 'GoUsageLimitError', message: 'Weekly usage limit reached. Resets in 2 days.' } }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return okChatResponse('served-by-seller-b');
    });

    const app = makeRelayApp(ME);
    const res = await app.request(
      '/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe('served-by-seller-b');
  });

  it('没有 backup 时：首笔返回上游真实 429 原话并写熔断，后续请求在选址阶段直接 503 provider_circuit_open + Retry-After', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);

    await seedProvider(db, env, {
      id: 'prv_only_opencode',
      address: ME,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: { type: 'GoUsageLimitError', message: 'Weekly usage limit reached. Resets in 3 days.' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const app = makeRelayApp(ME);
    const send = () =>
      app.request(
        '/chat/completions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
        },
        env,
      );

    // 首笔撞上限额 → 原样回 429
    const res1 = await send();
    expect(res1.status).toBe(429);
    expect(await res1.text()).toContain('Weekly usage limit reached');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 第 2 笔：所有候选均在熔断中 → 直接 503 provider_circuit_open + Retry-After，0 次上游请求
    const res2 = await send();
    expect(res2.status).toBe(503);
    expect(Number(res2.headers.get('Retry-After'))).toBeGreaterThan(2 * 86_400);
    const body2 = (await res2.json()) as { error: string; message: string };
    expect(body2.error).toBe('provider_circuit_open');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('普通客户端 400 不触发熔断，也不切换上游', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);

    await seedProvider(db, env, {
      id: 'prv_opencode',
      address: ME,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
    });
    await seedProvider(db, env, {
      id: 'prv_backup',
      address: ME,
      protocol: 'openai-chat',
      baseUrl: 'https://backup.example.com/v1',
      model: MODEL,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad temperature' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const app = makeRelayApp(ME);
    const res = await app.request(
      '/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const coolingCount = db
      .prepare('SELECT COUNT(*) AS n FROM providers WHERE cooldown_until IS NOT NULL')
      .get() as { n: number };
    expect(coolingCount.n).toBe(0);
  });

  it('管理接口支持手动解除熔断（POST /:id/cooldown/reset），换密钥与重新启用也会自动复位熔断', async () => {
    const db = migrate();
    const env = makeEnv(db);
    seedAccountAndConsumer(db, ME);
    const future = Math.floor(Date.now() / 1000) + 86_400;

    await seedProvider(db, env, {
      id: 'prv_opencode',
      address: ME,
      protocol: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      model: MODEL,
      cooldownUntil: future,
      cooldownReason: '429 Weekly usage limit reached',
    });

    const pApp = makeProviderApp(ME);

    // 1. POST /:id/cooldown/reset 清除熔断
    const resetRes = await pApp.request('/providers/prv_opencode/cooldown/reset', { method: 'POST' }, env);
    expect(resetRes.status).toBe(200);
    let row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_opencode') as { cooldown_until: number | null; cooldown_reason: string | null };
    expect(row).toEqual({ cooldown_until: null, cooldown_reason: null });

    // 2. PATCH 更换密钥自动清除熔断
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      future,
      '429 limit',
      'prv_opencode',
    );
    const patchRes = await pApp.request(
      '/providers/prv_opencode',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider_key: 'sk-fresh-key-12345678' }),
      },
      env,
    );
    expect(patchRes.status).toBe(200);
    row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_opencode') as { cooldown_until: number | null; cooldown_reason: string | null };
    expect(row).toEqual({ cooldown_until: null, cooldown_reason: null });

    // 3. POST /:id/enabled = true 自动清除熔断
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      future,
      '429 limit',
      'prv_opencode',
    );
    const enableRes = await pApp.request(
      '/providers/prv_opencode/enabled',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      },
      env,
    );
    expect(enableRes.status).toBe(200);
    row = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_opencode') as { cooldown_until: number | null; cooldown_reason: string | null };
    expect(row).toEqual({ cooldown_until: null, cooldown_reason: null });
  });
});
