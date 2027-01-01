/**
 * 音色清单入口 `GET /v1/audio/voices?model=…`。
 *
 * 钉住四件事：
 *   1. Qwen / OpenAI 的固定音色表在方言里，一问就回，**不打上游**；
 *   2. ElevenLabs 的一问打它自己的 `GET /v1/voices`（头是 `xi-api-key`，由协议给），
 *      回的 `voice_id` / `name` / `labels` 折成 `{id, name, note}`；
 *   3. 纯读：0 Gas（响应上没有 Gas 头）、0 行 `requests`、0 次写库；
 *   4. 缺 model 400、型号没人提供 404 `model_not_served`。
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
const ALICE = 'alice-audio-voices';
const MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

function makeEnv(db: DatabaseSync) {
  let writes = 0;
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta?: { rows_read?: number; rows_written?: number } }>;
    run?: () => Promise<unknown>;
  };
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
    AE: { writeDataPoint() {} },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;

  return { env, getWrites: () => writes };
}

async function seedUser(db: DatabaseSync, env: Env, protocol: string, baseUrl: string, model: string) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(ALICE, 10_000_000);
  const rawToken = 'sk-norm-audio-voices-token';
  const tokenHash = sha256Hex(utf8(rawToken));
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
  ).run('con_voices', ALICE, 'voices-key', tokenHash, '...voi');
  const providerId = 'prv_voices';
  const sealed = await sealProviderKey({ env, address: ALICE, providerId, providerKey: 'upstream-secret' });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, enabled, created_at, models_fetched_at)
     VALUES (?, ?, 'own', ?, ?, 'aes-256-gcm+worker-secret', 'upst...cret', ?, 1, 1700000000, 1700000000)`,
  ).run(providerId, ALICE, baseUrl, sealed, protocol);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, NULL)',
  ).run(providerId, model);
  return { rawToken };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /v1/audio/voices', () => {
  it('Qwen 型号：固定音色表直接回，不打上游、0 Gas、0 行请求', async () => {
    const db = migrate();
    const { env, getWrites } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'qwen', 'https://dashscope.aliyuncs.com', 'qwen3-tts-flash');
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const writesBefore = getWrites();

    const res = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=qwen3-tts-flash', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = (await res.json()) as { object: string; model: string; protocol: string; data: Array<{ id: string; name: string; note: string | null }> };
    expect(body.object).toBe('list');
    expect(body.model).toBe('qwen3-tts-flash');
    expect(body.protocol).toBe('qwen');
    expect(body.data.map((voice) => voice.id)).toEqual(['Cherry', 'Serena', 'Ethan', 'Chelsie']);
    // 纯读：没有 Gas 头、没有 requests 行、写库计数为零。
    expect(res.headers.get('X-Norm-Gas-Fee-Nanos')).toBeNull();
    expect((db.prepare('SELECT COUNT(*) AS c FROM requests').get() as { c: number }).c).toBe(0);
    expect(getWrites()).toBe(writesBefore);
  });

  it('ElevenLabs 型号：拿上游密钥打 GET /v1/voices，把 voice_id 折成 {id,name,note}', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'elevenlabs', 'https://api.elevenlabs.io', 'eleven_v4');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          voices: [
            {
              voice_id: 'CwhRBWXzGAHq8TQ4Fs17',
              name: 'Roger',
              category: 'premade',
              labels: { gender: 'male', accent: 'american' },
            },
            { voice_id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=eleven_v4', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.elevenlabs.io/v1/voices');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>)['xi-api-key']).toBe('upstream-secret');
    const body = (await res.json()) as { protocol: string; data: Array<{ id: string; name: string; note: string | null }> };
    expect(body.protocol).toBe('elevenlabs');
    expect(body.data).toEqual([
      { id: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger', note: 'premade · male · american' },
      { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George', note: null },
    ]);
  });

  it('缺 model 是 400，型号没人提供是 404 model_not_served', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'qwen', 'https://dashscope.aliyuncs.com', 'qwen3-tts-flash');

    const missing = await app.fetch(
      new Request('https://norm.test/v1/audio/voices', { headers: { Authorization: `Bearer ${rawToken}` } }),
      env,
    );
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('model_required');

    const stranger = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=eleven_v4', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );
    expect(stranger.status).toBe(404);
    expect(((await stranger.json()) as { error: string }).error).toBe('model_not_served');
  });

  it('支持通过 X-Norm-Provider-Id 锁定指定上游查音色，不存在则回 404 provider_not_found', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'qwen', 'https://dashscope.aliyuncs.com', 'qwen3-tts-flash');

    const ok = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=qwen3-tts-flash', {
        headers: {
          Authorization: `Bearer ${rawToken}`,
          'X-Norm-Provider-Id': 'prv_voices',
        },
      }),
      env,
    );
    expect(ok.status).toBe(200);

    const missing = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=qwen3-tts-flash', {
        headers: {
          Authorization: `Bearer ${rawToken}`,
          'X-Norm-Provider-Id': 'prv_nonexistent',
        },
      }),
      env,
    );
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe('provider_not_found');
  });
});
