import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import type { Env } from '../src/env';
import { catalogFor } from '../src/catalog';
import { collectModelGaps, hasOfficialPriceAnchor } from '../src/config-gaps';
import { sha256Hex, utf8 } from '../src/crypto';
import { decisionCodecFor, isDecisionModel, readDecisionAsk } from '../src/decisions';
import { declaredModelsFor, probeProviderModels } from '../src/models';
import { sealProviderKey } from '../src/seal';
import { bareTypeSafeModel, decodeTypeSafeModels, TYPESAFE_BASE_URL } from '../src/typesafe';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-typesafe-test';
const MASTER_KEY = Buffer.alloc(32, 17).toString('base64');

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

function makeEnv(db: DatabaseSync) {
  const aePoints: Array<{ indexes?: string[]; blobs?: string[]; doubles?: number[] }> = [];
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta?: { rows_written?: number } }>;
    run?: () => Promise<unknown>;
  };

  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const results = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      return { results, meta: { rows_read: 1, rows_written: isWrite ? results.length : 0 } };
    },
    run: async () => {
      const info = db.prepare(sql).run(...params);
      const changes = Number(info.changes);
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
      writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }) {
        aePoints.push(point);
      },
    },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;

  return { env, aePoints };
}

async function seedTypeSafeUser(db: DatabaseSync, env: Env, models: string[]) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(ALICE, 10_000_000);
  const rawToken = 'sk-norm-typesafe-token';
  const tokenHash = sha256Hex(utf8(rawToken));
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
  ).run('con_ts', ALICE, 'ts-key', tokenHash, '...ts');
  const providerId = 'prv_ts';
  const sealed = await sealProviderKey({ env, address: ALICE, providerId, providerKey: 'apikey_typesafe_secret' });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, enabled, created_at, models_fetched_at)
     VALUES (?, ?, 'TypeSafe', ?, ?, 'aes-256-gcm+worker-secret', 'apik...cret', 'typesafe', 1, 1700000000, 1700000000)`,
  ).run(providerId, ALICE, TYPESAFE_BASE_URL, sealed);
  for (const model of models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, NULL)',
    ).run(providerId, model);
  }
  return { rawToken, providerId, sealed };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TypeSafe AI 原生协议（src/typesafe.ts）', () => {
  it('decodeTypeSafeModels 解析 { models: [{ name, release_date }] } 并容错去重', () => {
    const items = decodeTypeSafeModels({
      models: [
        {
          name: 'jev-latest',
          description: "The latest iteration of TypeSafe's System One Model: Jev",
          release_date: '2026-10-22T02:00:00+00:00',
        },
        {
          name: 'jev-preview',
          description: 'Preview',
          release_date: '2026-10-14T20:14:00+00:00',
        },
        { name: 'jev-latest', description: 'dup', release_date: 'invalid' },
        { name: '  ', release_date: '2026-10-14' },
        null,
      ],
    });
    expect(items).toEqual([
      {
        id: 'jev-latest',
        created: Math.floor(Date.parse('2026-10-22T02:00:00+00:00') / 1000),
        owned_by: 'typesafe',
        modalities: { input: ['text', 'image'], output: [] },
      },
      {
        id: 'jev-preview',
        created: Math.floor(Date.parse('2026-10-14T20:14:00+00:00') / 1000),
        owned_by: 'typesafe',
        modalities: { input: ['text', 'image'], output: [] },
      },
    ]);
    expect(decodeTypeSafeModels(null)).toEqual([]);
    expect(decodeTypeSafeModels({ data: [] })).toEqual([]);
  });

  it('bareTypeSafeModel 剥离可选 typesafe/ 或 typesafe: 前缀，保持原生 ID 不变', () => {
    expect(bareTypeSafeModel('jev-1.16.0')).toBe('jev-1.16.0');
    expect(bareTypeSafeModel('typesafe/jev-1.16.0')).toBe('jev-1.16.0');
    expect(bareTypeSafeModel('TypeSafe:jev-latest')).toBe('jev-latest');
  });

  it('catalog 与 config-gaps 全覆盖 TypeSafe 原生型号（jev-1.13.0 / 1.14.0 / 1.16.0 / latest / preview）', () => {
    const models = ['jev-1.13.0', 'jev-1.14.0', 'jev-1.16.0', 'jev-latest', 'jev-preview'];
    for (const model of models) {
      expect(isDecisionModel(model)).toBe(true);
      expect(catalogFor(model)?.kind).toBe('decision');
      expect(hasOfficialPriceAnchor(model)).toBe(true);
    }
    expect(declaredModelsFor('typesafe').map((m) => m.id)).toEqual(['jev-1.16.0', 'jev-1.14.0', 'jev-1.13.0']);
    const gaps = collectModelGaps([]).filter((g) => g.target.startsWith('jev-'));
    expect(gaps).toEqual([]);
  });

  it('typesafe-native 编解码剥离 user 字段并按原生 System One 形状读写', async () => {
    const codec = decisionCodecFor('typesafe-native');
    const ask = readDecisionAsk(
      JSON.stringify({
        model: 'typesafe/jev-1.16.0',
        state: { msg: 'Charged twice, please refund ASAP' },
        questions: {
          billing: { type: 'noul', instructions: 'Is this billing?' },
          tone: { type: 'choice', instructions: 'Tone?', criteria: { calm: 'polite', urgent: 'urgent' } },
          urgency: { type: 'score', instructions: 'Urgency?', criteria: ['low', 'medium', 'high'] },
        },
        user: 'should-be-stripped',
      }),
    );

    const call = codec.encode(ask, '/v1/systemone');
    expect(call.path).toBe('/v1/systemone');
    const sent = JSON.parse(call.body) as Record<string, unknown>;
    expect(sent.model).toBe('jev-1.16.0');
    expect(sent.user).toBeUndefined();
    expect(sent.state).toEqual({ msg: 'Charged twice, please refund ASAP' });

    const ans = await codec.read(
      new Response(
        JSON.stringify({
          model: 'jev-1.16.0',
          answers: {
            billing: { type: 'noul', noul: 0.99 },
            tone: { type: 'choice', choice: 'urgent', confidence: 1.0, probabilities: { calm: 0.0, urgent: 1.0 } },
            urgency: {
              type: 'score',
              score: 1.98,
              confidence: 0.97,
              legend: { '0': 'low', '1': 'medium', '2': 'high' },
              probabilities: { '0': 0.0, '1': 0.02, '2': 0.98 },
            },
          },
          usage: { input_tokens: 382, output_tokens: 63 },
        }),
        { status: 200 },
      ),
      ask,
    );

    expect(ans.model).toBe('jev-1.16.0');
    expect(ans.answers.billing).toEqual({ type: 'noul', noul: 0.99, confidence: 0.99 });
    expect(ans.answers.tone).toEqual({
      type: 'choice',
      choice: 'urgent',
      confidence: 1.0,
      probabilities: { calm: 0.0, urgent: 1.0 },
    });
    expect(ans.usage).toEqual({ input: 382, cached: 0, output: 0 });
  });

  it('probeProviderModels(typesafe) 校验密钥、合并实时别名与固定版本且不重复', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { providerId, sealed } = await seedTypeSafeUser(db, env, []);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://api.typesafe.ai/v1/models');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer apikey_typesafe_secret');
      return new Response(
        JSON.stringify({
          models: [
            { name: 'jev-latest', description: 'Latest', release_date: '2026-10-22T02:00:00+00:00' },
            { name: 'jev-preview', description: 'Preview', release_date: '2026-10-14T20:14:00+00:00' },
            { name: 'jev-1.16.0', description: 'LTSafe', release_date: '2026-12-16T00:00:00+00:00' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const probe = await probeProviderModels({
      env,
      address: ALICE,
      provider: {
        id: providerId,
        base_url: TYPESAFE_BASE_URL,
        protocol: 'typesafe',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.items.map((m) => m.id)).toEqual([
        'jev-1.13.0',
        'jev-1.14.0',
        'jev-1.16.0',
        'jev-latest',
        'jev-preview',
      ]);
    }
  });

  it('probeProviderModels(typesafe) 在密钥无效时原样返回上游 401', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { providerId, sealed } = await seedTypeSafeUser(db, env, []);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ detail: { error_type: 'authentication_error', message: 'Cannot authenticate' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const probe = await probeProviderModels({
      env,
      address: ALICE,
      provider: {
        id: providerId,
        base_url: TYPESAFE_BASE_URL,
        protocol: 'typesafe',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });

    expect(probe.ok).toBe(false);
    if (!probe.ok && probe.kind === 'upstream') {
      expect(probe.status).toBe(401);
    }
  });

  it('端到端 POST /v1/decisions 直连 TypeSafe /v1/systemone，剥离 user、非桥接且按 $0.042/1M 输入计价', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedTypeSafeUser(db, env, ['jev-1.16.0', 'jev-latest']);

    let upstreamUrl = '';
    let upstreamAuth = '';
    let upstreamBody: Record<string, unknown> = {};

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      upstreamUrl = String(input);
      upstreamAuth = new Headers(init?.headers).get('Authorization') ?? '';
      upstreamBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: 'jev-1.16.0',
          answers: {
            is_error: { type: 'noul', noul: 0.99 },
          },
          usage: { input_tokens: 1000, output_tokens: 21 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/decisions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rawToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'jev-1.16.0',
          state: 'HTTP 500 returned on checkout.',
          questions: {
            is_error: { type: 'noul', instructions: 'Is there an error?' },
          },
          user: 'caller-user-id',
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(upstreamUrl).toBe('https://api.typesafe.ai/v1/systemone');
    expect(upstreamAuth).toBe('Bearer apikey_typesafe_secret');
    expect(upstreamBody).toEqual({
      model: 'jev-1.16.0',
      state: 'HTTP 500 returned on checkout.',
      questions: {
        is_error: { type: 'noul', instructions: 'Is there an error?' },
      },
    });

    const body = (await res.json()) as {
      object: string;
      model: string;
      answers: { is_error: { type: string; noul: number; confidence: number } };
      usage: { input_tokens: number; cached_tokens: number; output_tokens: number; total_tokens: number };
      norm: { token_nanos: number; host: string };
    };
    expect(body.object).toBe('decision');
    expect(body.model).toBe('jev-1.16.0');
    expect(body.answers.is_error).toEqual({ type: 'noul', noul: 0.99, confidence: 0.99 });
    expect(body.usage).toEqual({ input_tokens: 1000, cached_tokens: 0, output_tokens: 0, total_tokens: 1000 });
    // 1000 input tokens * $0.042 / 1M = 42,000 nUSD
    expect(body.norm.token_nanos).toBe(42_000);
    expect(body.norm.host).toBe('api.typesafe.ai');
  });

  it('聊天入口误调 jev-1.16.0 返回 400 model_is_decision', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedTypeSafeUser(db, env, ['jev-1.16.0']);

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rawToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'jev-1.16.0',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      env,
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('model_is_decision');
  });
});
