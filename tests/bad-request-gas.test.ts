/**
 * 转发面 400 扣 Gas + deepseek-search 502 回归测试。
 *
 * 钉住四件事：
 *   1. `deepseek-search` query 超 128 字符在进入上游前直接返回 400 `query_too_long`（不再被吞成 502），
 *      0 次上游 fetch、照扣 Gas、写入 requests，且 AE 的 `host` 为空（不污染 `api.deepseek.com` 成功率）。
 *   2. `deepseek-search` 上游返回 `200 { results: [] }` 正常返回 200 `{ sources: [] }`，扣 Gas、0 Token 费。
 *   3. 全部四条转发面（chat / audio / image / search）鉴权后 400 坏请求：有余额一律扣 Gas 记账。
 *   4. 零余额未选址 400 不写库（防 D1 写放大）；停用钥匙先被 403 策略守卫拦截（0 写库）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import type { Env } from '../src/env';
import { sha256Hex, utf8 } from '../src/crypto';
import { sealProviderKey } from '../src/seal';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-400-gas';
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

type AePoint = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

function makeEnv(db: DatabaseSync) {
  let writes = 0;
  const aePoints: AePoint[] = [];

  type Bound = { all?: () => Promise<{ results: unknown[]; meta?: { rows_written?: number } }>; run?: () => Promise<unknown> };

  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const results = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      if (isWrite) writes += results.length;
      return { results, meta: { rows_read: 1, rows_written: isWrite ? results.length : 0 } };
    },
    run: async () => {
      const info = db.prepare(sql).run(...params);
      const changes = Number(info.changes);
      writes += changes;
      return { meta: { changes, rows_written: changes } };
    },
  });

  const env = {
    DB: {
      prepare(sql: string) {
        return {
          ...exec(sql, []),
          bind(...params: (string | number | null)[]) {
            return exec(sql, params);
          },
        };
      },
      async batch(statements: Bound[]) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const out: unknown[] = [];
          for (const stmt of statements) {
            if (stmt.all) out.push(await stmt.all());
            else if (stmt.run) out.push(await stmt.run());
          }
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
    AE: {
      writeDataPoint(point: AePoint) {
        aePoints.push(point);
      },
    },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;

  return { env, aePoints, getWrites: () => writes, resetWrites: () => { writes = 0; } };
}

async function seedAccount(
  db: DatabaseSync,
  env: Env,
  {
    address = ALICE,
    rechargeNanos = 1_000_000,
    disabled = false,
  }: { address?: string; rechargeNanos?: number; disabled?: boolean } = {},
) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(address, rechargeNanos);

  const key = `sk-norm-test-${address}-${disabled ? 'off' : 'on'}`;
  const hash = sha256Hex(utf8(key));
  const consumerId = `csm_${address}_${disabled ? 'off' : 'on'}`;
  db.prepare(
    `INSERT OR REPLACE INTO consumers (id, address, name, key_hint, key_sha256, enabled, created_at)
     VALUES (?, ?, 'test', 'sk-…test', ?, ?, 1700000000)`,
  ).run(consumerId, address, hash, disabled ? 0 : 1);

  const sealed = await sealProviderKey({
    env,
    address,
    providerId: 'prv_ds',
    providerKey: 'sk-ds-fake-key',
  });
  db.prepare(
    `INSERT OR REPLACE INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES ('prv_ds', ?, 'DeepSeek', 'https://api.deepseek.com', 'sk-…fake', ?, 'aes-256-gcm+worker-secret', 'deepseek', 'private', 1, 1700000000)`,
  ).run(address, sealed);
  db.prepare(
    `INSERT OR REPLACE INTO provider_models (provider_id, model, is_public, modalities, fetched_at)
     VALUES ('prv_ds', 'deepseek-search', 0, '{"input":["text"],"output":["text"]}', 1700000000)`,
  ).run();

  return { key, consumerId };
}

function gasSpendOf(db: DatabaseSync, address = ALICE): number {
  const row = db.prepare('SELECT gas_spend_nanos FROM principals WHERE address = ?').get(address) as {
    gas_spend_nanos: number;
  };
  return row.gas_spend_nanos;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deepseek-search 502 根因修复', () => {
  it('query 超 128 字符返回 400 query_too_long（不再是 502）、0 上游请求、照扣 Gas、不污染上游主机指标', async () => {
    const db = migrate();
    const { env, aePoints } = makeEnv(db);
    const { key } = await seedAccount(db, env);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const longQuery =
      '"Durable Objects" outbound WebSocket client "acceptWebSocket" hibernation site:developers.cloudflare.com OR site:community.cloudflare.com';
    expect([...longQuery].length).toBe(137);

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/web-search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'deepseek-search', query: longQuery }),
      }),
      env,
    );

    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();

    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('query_too_long');
    expect(body.message).toContain('128');

    const billedHeader = Number(res.headers.get('X-Norm-Gas-Fee-Nanos'));
    expect(billedHeader).toBeGreaterThan(0);
    expect(res.headers.get('X-Norm-Request-Id')).toBeTruthy();
    expect(gasSpendOf(db)).toBe(billedHeader);

    const row = db
      .prepare('SELECT provider_id, base_url, model, status, status_code, gas_billed_nanos, token_billed_nanos FROM requests')
      .get() as Record<string, unknown>;
    expect(row).toMatchObject({
      provider_id: null,
      base_url: '',
      model: 'deepseek-search',
      status: 'query_too_long',
      status_code: 400,
      gas_billed_nanos: billedHeader,
      token_billed_nanos: 0,
    });

    // AE 中 host (blob5) 为空，确保不计入 api.deepseek.com 的错误率。
    expect(aePoints).toHaveLength(1);
    expect(aePoints[0].blobs?.[4]).toBe('');
    expect(aePoints[0].blobs?.[6]).toBe('query_too_long');
    expect(aePoints[0].doubles?.[0]).toBe(400);
  });

  it('上游正常返回 200 空 results：返回 200 空 sources（不再是 502），扣 Gas 且 Token 费为 0', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { key } = await seedAccount(db, env);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/web-search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'deepseek-search', query: 'site:norm.ntnl.io' }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sources: unknown[];
      cost_usd_nanos: number;
      norm: { gas_billed_nanos: number; token_nanos: number; token_billed_nanos: number };
    };
    expect(body.sources).toEqual([]);
    expect(body.norm.gas_billed_nanos).toBeGreaterThan(0);
    expect(body.norm.token_nanos).toBe(0);
    expect(body.norm.token_billed_nanos).toBe(0);
    expect(body.cost_usd_nanos).toBe(body.norm.gas_billed_nanos);
    expect(gasSpendOf(db)).toBe(body.norm.gas_billed_nanos);
  });
});

describe('全站四条转发面鉴权后 400 统一扣 Gas', () => {
  it('chat / audio / image / search 有余额发 400 坏请求全部扣 Gas 记账', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { key } = await seedAccount(db, env);

    const cases: Array<{ path: string; body: string; expectedCode: string }> = [
      { path: '/v1/chat/completions', body: '{not-json', expectedCode: 'body_invalid' },
      { path: '/v1/chat/completions', body: JSON.stringify({ model: 'deepseek-search' }), expectedCode: 'model_is_search' },
      { path: '/v1/audio/speech', body: JSON.stringify({ model: 'qwen3-tts-flash', input: 'hi' }), expectedCode: 'audio_voice_required' },
      { path: '/v1/images/generations', body: JSON.stringify({ model: 'gpt-image-2' }), expectedCode: 'image_prompt_required' },
      { path: '/v1/web-search', body: JSON.stringify({ model: 'deepseek-search', query: '' }), expectedCode: 'query_required' },
    ];

    let totalBilled = 0;
    for (const tc of cases) {
      const res = await app.fetch(
        new Request(`https://norm.ntnl.io${tc.path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: tc.body,
        }),
        env,
      );
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string };
      expect(json.error).toBe(tc.expectedCode);
      const gasFee = Number(res.headers.get('X-Norm-Gas-Fee-Nanos'));
      expect(gasFee).toBeGreaterThan(0);
      totalBilled += gasFee;
    }

    expect(gasSpendOf(db)).toBe(totalBilled);
    const count = (db.prepare('SELECT COUNT(*) AS c FROM requests').get() as { c: number }).c;
    expect(count).toBe(cases.length);
  });

  it('零余额账户发未选址 400 不写 D1（防写放大）；停用钥匙先被 403 挡住（0 写库）', async () => {
    const db = migrate();
    const { env, getWrites, resetWrites } = makeEnv(db);
    const { key: zeroKey } = await seedAccount(db, env, { address: 'zero-user', rechargeNanos: 0 });
    const { key: disabledKey } = await seedAccount(db, env, { address: 'disabled-user', rechargeNanos: 1_000_000, disabled: true });
    resetWrites();

    const zeroRes = await app.fetch(
      new Request('https://norm.ntnl.io/v1/web-search', {
        method: 'POST',
        headers: { Authorization: `Bearer ${zeroKey}`, 'Content-Type': 'application/json' },
        body: '{bad',
      }),
      env,
    );
    expect(zeroRes.status).toBe(400);
    expect(zeroRes.headers.get('X-Norm-Gas-Fee-Nanos')).toBeNull();
    expect(getWrites()).toBe(0);

    const disabledRes = await app.fetch(
      new Request('https://norm.ntnl.io/v1/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${disabledKey}`, 'Content-Type': 'application/json' },
        body: '{bad',
      }),
      env,
    );
    expect(disabledRes.status).toBe(403);
    expect(getWrites()).toBe(0);
  });
});
