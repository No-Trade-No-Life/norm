import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import type { Env } from '../src/env';
import { sha256Hex, utf8 } from '../src/crypto';
import {
  embeddingCodecFor,
  encodeFloat32Base64,
  estimateEmbeddingTokens,
  isEmbeddingModel,
  readEmbeddingAsk,
} from '../src/embeddings';
import { mergeCatalog } from '../src/models';
import { sealProviderKey } from '../src/seal';
import {
  cosineSimilarity,
  decodeFloat32Base64,
  l2Norm,
  readEmbeddingOutcome,
  similarityMatrix,
} from '../web/src/lib/embeddings';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-embedding-test';
const MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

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
  const aePoints: AePoint[] = [];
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
      writeDataPoint(point: AePoint) {
        aePoints.push(point);
      },
    },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;

  return { env, aePoints };
}

async function seedUser(db: DatabaseSync, env: Env, protocol: string, baseUrl: string, model: string) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(ALICE, 10_000_000);
  const rawToken = 'sk-norm-embedding-token';
  const tokenHash = sha256Hex(utf8(rawToken));
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
  ).run('con_emb', ALICE, 'emb-key', tokenHash, '...emb');
  const providerId = 'prv_emb';
  const sealed = await sealProviderKey({ env, address: ALICE, providerId, providerKey: 'upstream-secret' });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, scope, enabled, created_at, models_fetched_at)
     VALUES (?, ?, 'own', ?, ?, 'aes-256-gcm+worker-secret', 'upst...cret', ?, 'private', 1, 1700000000, 1700000000)`,
  ).run(providerId, ALICE, baseUrl, sealed, protocol);
  db.prepare(
    'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, NULL)',
  ).run(providerId, model);
  return { rawToken, providerId };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readEmbeddingAsk & 模型类型守门', () => {
  it('接受单条字符串与字符串数组，并校验可选参数', () => {
    const single = readEmbeddingAsk(JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' }));
    expect(single).toEqual({
      model: 'text-embedding-3-small',
      inputs: ['hello'],
      wasArray: false,
      encoding_format: 'float',
    });

    const batch = readEmbeddingAsk(
      JSON.stringify({
        model: 'gemini-embedding-2',
        input: ['a', 'b'],
        dimensions: 256,
        encoding_format: 'base64',
      }),
    );
    expect(batch).toEqual({
      model: 'gemini-embedding-2',
      inputs: ['a', 'b'],
      wasArray: true,
      dimensions: 256,
      encoding_format: 'base64',
    });
  });

  it('拒绝非 embedding 类型的已知模型与非法参数', () => {
    expect(isEmbeddingModel('text-embedding-3-small')).toBe(true);
    expect(isEmbeddingModel('gpt-5.4-mini')).toBe(false);
    expect(() => readEmbeddingAsk(JSON.stringify({ model: 'gpt-5.4-mini', input: 'hi' }))).toThrow(/不是向量嵌入模型/);
    expect(() => readEmbeddingAsk(JSON.stringify({ model: 'deepseek-search', input: 'hi' }))).toThrow(/搜索型号/);
    expect(() => readEmbeddingAsk(JSON.stringify({ model: 'text-embedding-3-small', input: [] }))).toThrow(/不能为空/);
    expect(() => readEmbeddingAsk(JSON.stringify({ model: 'text-embedding-3-small', input: 'hi', dimensions: 0 }))).toThrow(
      /dimensions/,
    );
    expect(() =>
      readEmbeddingAsk(JSON.stringify({ model: 'text-embedding-3-small', input: 'hi', encoding_format: 'hex' })),
    ).toThrow(/encoding_format/);
  });

  it('未收录的自定义 embedding 模型放行', () => {
    const custom = readEmbeddingAsk(JSON.stringify({ model: 'bge-m3-custom', input: 'hello' }));
    expect(custom.model).toBe('bge-m3-custom');
  });
});

describe('Embedding 双协议编解码（OpenAI / Gemini）', () => {
  it('Gemini 单条与批量编解码，并支持 float32 base64 往返', async () => {
    const codec = embeddingCodecFor('google-gemini');

    const singleAsk = readEmbeddingAsk(
      JSON.stringify({ model: 'gemini-embedding-2', input: 'hello', dimensions: 3, encoding_format: 'base64' }),
    );
    const singleCall = codec.encode(singleAsk, '/embeddings');
    expect(singleCall.path).toBe('/v1beta/models/gemini-embedding-2:embedContent');
    expect(JSON.parse(singleCall.body)).toEqual({
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text: 'hello' }] },
      outputDimensionality: 3,
    });
    const singleAns = await codec.read(
      new Response(JSON.stringify({ embedding: { values: [0.5, -0.5, 1.0] } }), { status: 200 }),
      singleAsk,
    );
    expect(typeof singleAns.data[0].embedding).toBe('string');
    expect(decodeFloat32Base64(singleAns.data[0].embedding as string)).toEqual([0.5, -0.5, 1]);
    expect(singleAns.usage.input).toBe(estimateEmbeddingTokens(['hello']));
    expect(singleAns.usage.output).toBe(0);

    const batchAsk = readEmbeddingAsk(JSON.stringify({ model: 'gemini-embedding-2', input: ['cat', 'dog'] }));
    const batchCall = codec.encode(batchAsk, '/embeddings');
    expect(batchCall.path).toBe('/v1beta/models/gemini-embedding-2:batchEmbedContents');
    const batchAns = await codec.read(
      new Response(
        JSON.stringify({
          embeddings: [{ values: [1, 0] }, { values: [0, 1] }],
          usageMetadata: { promptTokenCount: 12 },
        }),
        { status: 200 },
      ),
      batchAsk,
    );
    expect(batchAns.data).toEqual([
      { index: 0, embedding: [1, 0] },
      { index: 1, embedding: [0, 1] },
    ]);
    expect(batchAns.usage).toEqual({ input: 12, cached: 0, output: 0 });
  });

  it('mergeCatalog 赋予一等 kind，且搜索型号不再误命中聊天价格', () => {
    const rows = mergeCatalog([
      {
        provider_id: 'p1',
        protocol: 'deepseek',
        items: [{ id: 'deepseek-search' }, { id: 'text-embedding-3-small' }, { id: 'gpt-5.4-mini' }],
      },
    ]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get('deepseek-search')?.kind).toBe('search');
    expect(byId.get('deepseek-search')?.official).toBeNull();
    expect(byId.get('text-embedding-3-small')?.kind).toBe('embedding');
    expect(byId.get('text-embedding-3-small')?.modalities?.output).toEqual([]);
    expect(byId.get('gpt-5.4-mini')?.kind).toBe('chat');
  });
});

describe('POST /v1/embeddings 端到端转发与计费（SQLite 真库）', () => {
  it('OpenAI 兼容上游（opencode-go）直通转发、补齐会话头、按输入 token 计费并记 AE embedding 类别', async () => {
    const db = migrate();
    const { env, aePoints } = makeEnv(db);
    const { rawToken } = await seedUser(
      db,
      env,
      'opencode-go',
      'https://opencode.ai/inference/go',
      'text-embedding-3-small',
    );

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://opencode.ai/inference/go/openai/v1/embeddings');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer upstream-secret');
      expect(headers.get('x-opencode-session')).toMatch(/^ses_[0-9a-f]{64}$/);
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { object: 'embedding', index: 0, embedding: [0.6, 0.8] },
            { object: 'embedding', index: 1, embedding: [0.8, 0.6] },
          ],
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 1000, total_tokens: 1000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await app.fetch(
      new Request('https://norm.test/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: ['alpha', 'beta'] }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as {
      object: string;
      data: Array<{ index: number; embedding: number[] }>;
      usage: { prompt_tokens: number; total_tokens: number };
      norm: { input_tokens: number; output_tokens: number; token_nanos: number; gas_billed_nanos: number };
    };
    expect(body.object).toBe('list');
    expect(body.data).toHaveLength(2);
    expect(body.usage).toEqual({ prompt_tokens: 1000, total_tokens: 1000 });
    // $0.02 / 1M × 1000 tokens = 20,000 nanos
    expect(body.norm.token_nanos).toBe(20_000);
    expect(body.norm.input_tokens).toBe(1000);
    expect(body.norm.output_tokens).toBe(0);
    expect(body.norm.gas_billed_nanos).toBeGreaterThan(0);
    expect(aePoints).toHaveLength(1);
    expect(aePoints[0].blobs?.[7]).toBe('embedding');
  });

  it('聊天入口误调 embedding 模型返回 400 model_is_embedding 并按全站规则扣 Gas', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'openai-chat', 'https://api.openai.com/v1', 'text-embedding-3-small');
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const res = await app.fetch(
      new Request('https://norm.test/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'text-embedding-3-small',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      env,
    );

    expect(res.status).toBe(400);
    const payload = (await res.json()) as { error: string };
    expect(payload.error).toBe('model_is_embedding');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Number(res.headers.get('X-Norm-Gas-Fee-Nanos'))).toBeGreaterThan(0);
  });

  it('无支持 embedding 协议的上游时返回 404 embedding_not_served', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(
      db,
      env,
      'anthropic-messages',
      'https://api.anthropic.com',
      'text-embedding-3-small',
    );

    const res = await app.fetch(
      new Request('https://norm.test/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' }),
      }),
      env,
    );

    expect(res.status).toBe(404);
    const payload = (await res.json()) as { error: string };
    expect(payload.error).toBe('embedding_not_served');
  });
});

describe('前端向量工具纯计算（web/src/lib/embeddings.ts）', () => {
  it('解析 float 与 base64 向量、计算 L2 范数与余弦相似度矩阵', () => {
    const b64 = encodeFloat32Base64([3, 4]);
    const outcome = readEmbeddingOutcome({
      model: 'text-embedding-3-small',
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: b64 },
      ],
      usage: { prompt_tokens: 9, total_tokens: 9 },
    });
    expect(outcome.model).toBe('text-embedding-3-small');
    expect(outcome.vectors[0].index).toBe(0);
    expect(outcome.vectors[0].values).toEqual([3, 4]);
    expect(outcome.vectors[0].norm).toBeCloseTo(5, 5);
    expect(l2Norm([0, 1])).toBe(1);
    expect(cosineSimilarity([3, 4], [0, 1])).toBeCloseTo(0.8, 5);
    const mat = similarityMatrix(outcome.vectors);
    expect(mat[0][0]).toBe(1);
    expect(mat[0][1]).toBeCloseTo(0.8, 5);
    expect(mat[1][0]).toBeCloseTo(0.8, 5);
    expect(mat[1][1]).toBe(1);
  });
});
