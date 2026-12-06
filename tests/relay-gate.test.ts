import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { Env } from '../src/env';
import type { Principal } from '../src/auth';
import { HttpError } from '../src/http';
import {
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_ENTRY_BASE_NANOS,
  GAS_FORWARD_BASE_NANOS,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
} from '../src/gas';
import { relayRoutes } from '../src/routes/relay';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ME = 'gate-b-caller';
const SELLER = 'gate-b-seller';
const MODEL = 'market-model';
const CONSUMER = 'con_gate_b';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

/** 跑真 SQLite 的 D1 适配器：够这条链路用到闸门 B 为止（读 + 一次 batch 事务）。 */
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
      // 只有写语句才收行写 Gas；SELECT 之后 `changes()` 仍停在上一条 DML 上，不能拿它当读数。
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

function env(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    MIN_BALANCE_NANOS: '1',
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: '',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
  } as unknown as Env;
}

function app(principal: Principal) {
  const a = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
  a.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  a.route('/v1', relayRoutes);
  // 和 src/index.ts 一样把 HttpError 交回调用方：测试要直接断言状态码与错误码。
  a.onError((err) => {
    throw err;
  });
  return a;
}

function principalOf(balanceNanos: number): Principal {
  return {
    address: ME,
    consumerId: CONSUMER,
    balanceNanos,
    consumerLastUsedAt: null,
    consumerName: 'gate-b',
    consumerKeyHint: 'sk-norm-…b',
    consumerCreatedAt: 1_700_000_000,
    // 默认策略：启用、永不过期、无预算上限、自有与市场都放开——与迁移 0042 的默认值一致。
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

function seed(db: DatabaseSync, balanceNanos: number): void {
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    ME,
    1_700_000_000,
    balanceNanos,
  );
  db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(SELLER, 1_700_000_000);
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(CONSUMER, ME, 'gate-b', 'sha-gate-b', 'sk-…b', 1_700_000_000);
}

/** 别家私有上游 · 这个型号公开上架：选址给出 `via = 'public'`。 */
function seedPublicListing(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run('prv_seller', SELLER, 'seller', 'https://seller.example.com/v1', 'sk-s…r', 'sealed', 'aes-256-gcm', 'openai-chat', 'private', 1_700_000_000);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 1, ?)',
  ).run('prv_seller', MODEL, 1_700_000_000, null, 10_000);
  db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(
    ME,
    'seller.example.com',
    1_700_000_000,
  );
}

/** 自己名下的一条上游：选址给出 `via = 'owned'`（自转自，不转账）。 */
function seedOwnProvider(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run('prv_own', ME, 'own', 'https://api.openai.com/v1', 'sk-o…n', 'sealed', 'aes-256-gcm', 'openai-chat', 'private', 1_700_000_000);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps) VALUES (?, ?, ?, ?, 0, ?)',
  ).run('prv_own', MODEL, 1_700_000_000, null, 10_000);
}

async function chat(target: Hono<{ Bindings: Env; Variables: { principal: Principal } }>, envs: Env) {
  try {
    const res = await target.request(
      '/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
      },
      envs,
    );
    return { res };
  } catch (error) {
    return { error };
  }
}

/**
 * 闸门 B 要预留的原始 Gas（除已累计的入口基础成本之外）：
 * 这一轮的基础 CPU + 当日首次 touch + 跨用户转账（仅非自转自）+ 结算两行。
 */
const GATE_B_RAW =
  GAS_FORWARD_BASE_NANOS + GAS_CONSUMER_TOUCH_NANOS + GAS_TOKEN_TRANSFER_NANOS + GAS_SETTLE_NANOS;
/** 刚好够一次「要转账」的转发：差一纳就该被闸门 B 挡下。 */
const BALANCE_BELOW = GAS_ENTRY_BASE_NANOS + GATE_B_RAW - 1;
const BALANCE_EXACT = GAS_ENTRY_BASE_NANOS + GATE_B_RAW;

describe('转发闸门 B：公开市场（P2P 上架）的转账行写 Gas 必须预留', () => {
  it('公开上架的型号：余额差一纳就被 402 挡下，且 0 次写库', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, BALANCE_BELOW);
    seedPublicListing(db);
    const envs = env(db);

    const { error } = await chat(app(principalOf(BALANCE_BELOW)), envs);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(402);
    expect((error as HttpError).code).toBe('insufficient_balance');

    // 闸门 B 在第一轮转发之前：连 consumers.last_used_at 都没写。
    const touched = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get(CONSUMER) as {
      last_used_at: number | null;
    };
    expect(touched.last_used_at).toBeNull();
  });

  it('公开上架的型号：余额刚好够（含那 1,000 纳转账行）就放行到上游那一步', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, BALANCE_EXACT);
    seedPublicListing(db);
    const envs = env(db);

    const { error } = await chat(app(principalOf(BALANCE_EXACT)), envs);
    // 过了闸门 B 之后才去解封上游密钥：这里没有真密钥，失败是预期的——但不能是余额不足。
    const code = error instanceof HttpError ? error.code : null;
    expect(code).not.toBe('insufficient_balance');
    const touched = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get(CONSUMER) as {
      last_used_at: number | null;
    };
    expect(typeof touched.last_used_at).toBe('number');
  });

  it('自转自（自有上游）不预留转账 Gas：同样的余额不必多留那 1,000 纳', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    seed(db, BALANCE_BELOW);
    seedOwnProvider(db);
    const envs = env(db);

    const { error } = await chat(app(principalOf(BALANCE_BELOW)), envs);
    const code = error instanceof HttpError ? error.code : null;
    expect(code).not.toBe('insufficient_balance');
    const touched = db.prepare('SELECT last_used_at FROM consumers WHERE id = ?').get(CONSUMER) as {
      last_used_at: number | null;
    };
    expect(typeof touched.last_used_at).toBe('number');
  });
});
