import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import type { Env } from '../src/env';
import { catalogFor } from '../src/catalog';
import { dialectCodecFor } from '../src/codecs';
import { sha256Hex, utf8 } from '../src/crypto';
import {
  decisionCodecFor,
  estimateDecisionTokens,
  isDecisionModel,
  readDecisionAsk,
} from '../src/decisions';
import { mergeCatalog } from '../src/models';
import { sealProviderKey } from '../src/seal';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-decision-test';
const MASTER_KEY = Buffer.alloc(32, 11).toString('base64');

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

async function seedUser(db: DatabaseSync, env: Env, protocol: string, baseUrl: string, models: string[]) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(ALICE, 10_000_000);
  const rawToken = 'sk-norm-decision-token';
  const tokenHash = sha256Hex(utf8(rawToken));
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
  ).run('con_dec', ALICE, 'dec-key', tokenHash, '...dec');
  const providerId = 'prv_dec';
  const sealed = await sealProviderKey({ env, address: ALICE, providerId, providerKey: 'upstream-secret' });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, scope, enabled, created_at, models_fetched_at)
     VALUES (?, ?, 'own', ?, ?, 'aes-256-gcm+worker-secret', 'upst...cret', ?, 'private', 1, 1700000000, 1700000000)`,
  ).run(providerId, ALICE, baseUrl, sealed, protocol);
  for (const model of models) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, NULL)',
    ).run(providerId, model);
  }
  return { rawToken, providerId };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readDecisionAsk & 决策模型类型守门', () => {
  it('解析 noul（含 predicate 别名）、choice、score 三种题型并保留问题键顺序', () => {
    const ask = readDecisionAsk(
      JSON.stringify({
        model: 'jev-1.14',
        state: 'User says: cancel my subscription immediately',
        questions: {
          is_urgent: {
            type: 'predicate',
            instructions: 'Is this urgent?',
            criteria: { true_description: 'Immediate action needed', false_description: 'Can wait' },
          },
          intent: {
            type: 'choice',
            instructions: 'Classify user intent',
            criteria: { cancel: 'Wants to cancel', support: 'Needs help', other: null },
          },
          frustration: {
            type: 'score',
            instructions: 'Rate frustration level',
            criteria: ['calm', 'annoyed', 'angry'],
          },
        },
        user: 'cybion-thread-42',
      }),
    );

    expect(ask.model).toBe('jev-1.14');
    expect(Object.keys(ask.questions)).toEqual(['is_urgent', 'intent', 'frustration']);
    expect(ask.questions.is_urgent).toEqual({
      type: 'noul',
      instructions: 'Is this urgent?',
      criteria: { true: 'Immediate action needed', false: 'Can wait' },
    });
    expect(ask.questions.intent).toEqual({
      type: 'choice',
      instructions: 'Classify user intent',
      criteria: { cancel: 'Wants to cancel', support: 'Needs help', other: null },
    });
    expect(ask.questions.frustration).toEqual({
      type: 'score',
      instructions: 'Rate frustration level',
      criteria: ['calm', 'annoyed', 'angry'],
    });
    expect(ask.user).toBe('cybion-thread-42');
  });

  it('放行已知 decision 型号、双模 gpt-6-luna 与未收录自定义型号；拒绝非决策已知型号与非法参数', () => {
    expect(isDecisionModel('jev-1.14')).toBe(true);
    expect(isDecisionModel('gemini-decision-1')).toBe(true);
    expect(isDecisionModel('gpt-6-luna-decision')).toBe(true);
    expect(isDecisionModel('clef')).toBe(true);
    expect(isDecisionModel('clef-omni')).toBe(true);
    expect(isDecisionModel('gpt-5.4-mini')).toBe(false);

    const dualMode = readDecisionAsk(
      JSON.stringify({
        model: 'gpt-6-luna',
        state: { order_id: 7 },
        questions: { ok: { type: 'noul', instructions: 'Looks valid?' } },
      }),
    );
    expect(dualMode.model).toBe('gpt-6-luna');

    const custom = readDecisionAsk(
      JSON.stringify({
        model: 'custom-sys1-v1',
        state: ['a', 'b'],
        questions: { ok: { type: 'noul', instructions: 'Valid?' } },
      }),
    );
    expect(custom.model).toBe('custom-sys1-v1');

    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'gpt-5.4-mini',
          state: 'hi',
          questions: { ok: { type: 'noul', instructions: 'Valid?' } },
        }),
      ),
    ).toThrow(/不是决策模型/);
    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'text-embedding-3-small',
          state: 'hi',
          questions: { ok: { type: 'noul', instructions: 'Valid?' } },
        }),
      ),
    ).toThrow(/不是决策模型/);
    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'deepseek-search',
          state: 'hi',
          questions: { ok: { type: 'noul', instructions: 'Valid?' } },
        }),
      ),
    ).toThrow(/搜索型号/);
    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'jev-1.14',
          stream: true,
          state: 'hi',
          questions: { ok: { type: 'noul', instructions: 'Valid?' } },
        }),
      ),
    ).toThrow(/stream/);
    expect(() =>
      readDecisionAsk(JSON.stringify({ model: 'jev-1.14', state: '', questions: { ok: { type: 'noul', instructions: 'x' } } })),
    ).toThrow(/state/);
    expect(() =>
      readDecisionAsk(JSON.stringify({ model: 'jev-1.14', state: 'hi', questions: {} })),
    ).toThrow(/至少包含 1 个问题/);
    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'jev-1.14',
          state: 'hi',
          questions: { bad: { type: 'choice', instructions: 'Pick', criteria: { only_one: '1' } } },
        }),
      ),
    ).toThrow(/2 到/);
    expect(() =>
      readDecisionAsk(
        JSON.stringify({
          model: 'jev-1.14',
          state: 'hi',
          questions: { bad: { type: 'score', instructions: 'Rate', criteria: ['only_one'] } },
        }),
      ),
    ).toThrow(/2 到/);
  });
});

describe('决策三方言编解码（systemone / google-gemini / openai-decisions）', () => {
  const sampleAsk = readDecisionAsk(
    JSON.stringify({
      model: 'jev-1.14',
      state: 'Customer asks for a refund on damaged item.',
      questions: {
        eligible: {
          type: 'noul',
          instructions: 'Is refund eligible?',
          criteria: { true: 'Damaged or defective', false: 'Buyer remorse' },
        },
        route: {
          type: 'choice',
          instructions: 'Which queue?',
          criteria: { billing: 'Refunds', tech: 'Bugs' },
        },
        severity: {
          type: 'score',
          instructions: 'Severity',
          criteria: ['low', 'medium', 'high'],
        },
      },
      user: 'user-99',
    }),
  );

  it('systemone 方言：直通编码，自动解包 Cloudflare { success, result } 并补全 confidence 与 legend', async () => {
    const codec = decisionCodecFor('systemone');
    const call = codec.encode(sampleAsk, '/systemone/v1/systemone');
    expect(call.path).toBe('/systemone/v1/systemone');
    const sent = JSON.parse(call.body);
    expect(sent.model).toBe('jev-1.14');
    expect(sent.questions.eligible.type).toBe('noul');

    // 测试 Cloudflare Workers AI 的 `{ success: true, result: { answers, usage } }` 包装与缺失 confidence/legend 补全
    const ans = await codec.read(
      new Response(
        JSON.stringify({
          success: true,
          result: {
            model: 'jev-1.14',
            answers: {
              eligible: { type: 'noul', noul: 0.92 },
              route: { type: 'choice', choice: 'billing', probabilities: { billing: 0.88, tech: 0.12 } },
              severity: { type: 'score', score: 2, probabilities: { '0': 0.05, '1': 0.25, '2': 0.7 } },
            },
            usage: { input_tokens: 420, input_tokens_details: { cached_tokens: 120 } },
          },
        }),
        { status: 200 },
      ),
      sampleAsk,
    );

    expect(ans.answers.eligible).toEqual({ type: 'noul', noul: 0.92, confidence: 0.92 });
    expect(ans.answers.route).toEqual({
      type: 'choice',
      choice: 'billing',
      probabilities: { billing: 0.88, tech: 0.12 },
      confidence: 0.88,
    });
    expect(ans.answers.severity).toEqual({
      type: 'score',
      score: 2,
      probabilities: { '0': 0.05, '1': 0.25, '2': 0.7 },
      legend: { '0': 'low', '1': 'medium', '2': 'high' },
      confidence: 0.7,
    });
    expect(ans.usage).toEqual({ input: 420, cached: 120, output: 0 });
  });

  it('google-gemini 方言：state→扁平多模态 input、true/false→true_description/false_description、解析 usageMetadata', async () => {
    const codec = decisionCodecFor('google-gemini');
    const multiAsk = readDecisionAsk(
      JSON.stringify({
        model: 'models/gemini-decision-1',
        state: [
          { type: 'text', text: 'Inspect photo' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'input_audio', input_audio: { format: 'mp3', data: 'BBBB' } },
        ],
        questions: {
          ok: { type: 'noul', instructions: 'Pass QA?', criteria: { true: 'Clean', false: 'Defective' } },
        },
      }),
    );

    const call = codec.encode(multiAsk, '/v1beta/decisions');
    expect(call.path).toBe('/v1beta/decisions');
    const sent = JSON.parse(call.body);
    expect(sent.model).toBe('gemini-decision-1');
    expect(sent.input).toEqual([
      { type: 'text', text: 'Inspect photo' },
      { type: 'image', mime_type: 'image/png', data: 'AAAA' },
      { type: 'audio', mime_type: 'audio/mpeg', data: 'BBBB' },
    ]);
    expect(sent.questions.ok).toEqual({
      type: 'noul',
      instructions: 'Pass QA?',
      criteria: { true_description: 'Clean', false_description: 'Defective' },
    });

    const ans = await codec.read(
      new Response(
        JSON.stringify({
          model: 'gemini-decision-1',
          answers: { ok: { type: 'noul', noul: 0.15, confidence: 0.85 } },
          usageMetadata: { promptTokenCount: 256, cachedContentTokenCount: 64 },
        }),
        { status: 200 },
      ),
      multiAsk,
    );
    expect(ans.answers.ok).toEqual({ type: 'noul', noul: 0.15, confidence: 0.85 });
    expect(ans.usage).toEqual({ input: 256, cached: 64, output: 0 });
  });

  it('openai-decisions 方言：字典键控 ↔ 有序数组 questions[]/answers[]、noul ↔ predicate、refusal 与保底 token 估算', async () => {
    const codec = decisionCodecFor('openai-decisions');
    const ask = readDecisionAsk(
      JSON.stringify({
        model: 'gpt-6-luna-decision',
        state: { ticket: 'T-100', amount: 50 },
        questions: {
          fraud: { type: 'noul', instructions: 'Is fraudulent?', criteria: { true: 'Suspicious' } },
          tier: { type: 'choice', instructions: 'Pick tier', criteria: { auto: 'Auto-approve', manual: null } },
          risk: { type: 'score', instructions: 'Risk level', criteria: ['safe', 'high'] },
          blocked: { type: 'noul', instructions: 'Disallowed query?' },
        },
        user: 'cybion-u1',
      }),
    );

    const call = codec.encode(ask, '/decisions');
    expect(call.path).toBe('/decisions');
    const sent = JSON.parse(call.body);
    expect(sent.input).toEqual([{ role: 'user', content: [{ type: 'input_json', data: { ticket: 'T-100', amount: 50 } }] }]);
    expect(sent.safety_identifier).toBe('cybion-u1');
    expect(sent.questions).toEqual([
      { type: 'predicate', name: 'fraud', instructions: 'Is fraudulent?\nTrue means: Suspicious' },
      {
        type: 'choice',
        name: 'tier',
        instructions: 'Pick tier',
        choices: [{ value: 'auto', description: 'Auto-approve' }, { value: 'manual' }],
      },
      {
        type: 'score',
        name: 'risk',
        instructions: 'Risk level',
        levels: [{ label: 'safe' }, { label: 'high' }],
      },
      { type: 'predicate', name: 'blocked', instructions: 'Disallowed query?' },
    ]);

    const ans = await codec.read(
      new Response(
        JSON.stringify({
          model: 'gpt-6-luna-decision',
          answers: [
            { type: 'predicate', name: 'fraud', probability: 0.08 },
            {
              type: 'choice',
              name: 'tier',
              choice: 'auto',
              probabilities: [
                { value: 'auto', probability: 0.94 },
                { value: 'manual', probability: 0.06 },
              ],
            },
            {
              type: 'score',
              name: 'risk',
              score: 0,
              probabilities: [
                { value: 0, label: 'safe', probability: 0.9 },
                { value: 1, label: 'high', probability: 0.1 },
              ],
            },
            { type: 'refusal', name: 'blocked' },
          ],
        }),
        { status: 200 },
      ),
      ask,
    );

    expect(ans.answers.fraud).toEqual({ type: 'noul', noul: 0.08, confidence: 0.92 });
    expect(ans.answers.tier).toEqual({
      type: 'choice',
      choice: 'auto',
      probabilities: { auto: 0.94, manual: 0.06 },
      confidence: 0.94,
    });
    expect(ans.answers.risk).toEqual({
      type: 'score',
      score: 0,
      probabilities: { '0': 0.9, '1': 0.1 },
      legend: { '0': 'safe', '1': 'high' },
      confidence: 0.9,
    });
    expect(ans.answers.blocked).toEqual({ type: 'refusal' });
    // 上游未给 usage 时按 UTF-8 字节数保底估算，output 恒为 0
    expect(ans.usage.input).toBe(estimateDecisionTokens(ask));
    expect(ans.usage.output).toBe(0);
  });
});

describe('目录分类与 OpenCode Go 模态清单解析', () => {
  it('catalog/models.json 精确收录主流决策模型，output 为 [] 且 official.output 为 "0"', () => {
    for (const id of ['jev-1.14', 'jev-1.16', 'gemini-decision-1', 'gemini-decision-2', 'gpt-6-luna-decision', 'clef', 'clef-omni']) {
      const entry = catalogFor(id);
      expect(entry, `${id} 应在目录中`).not.toBeNull();
      expect(entry?.kind).toBe('decision');
      expect(entry?.output).toEqual([]);
      if (entry?.price && 'output' in entry.price) {
        expect(entry.price.output).toBe('0');
      }
    }
  });

  it('codecs.ts 读入 OpenCode Go 清单模态（含 MIME 归一），mergeCatalog 据此推断未知型号 kind="decision" 且清空感官输出模态', () => {
    const codec = dialectCodecFor('openai-chat');
    const items = codec.decodeModels({
      data: [
        {
          id: 'jev-1.14',
          type: 'decision',
          modalities: { input: ['text'], output: ['decision'] },
        },
        {
          id: 'brand-new-decision-model',
          type: 'decision',
          modalities: { input: ['text', 'image/png', 'application/pdf'], output: ['decision'] },
        },
      ],
    });
    expect(items).toEqual([
      { id: 'jev-1.14', modalities: { input: ['text'], output: ['decision'] } },
      { id: 'brand-new-decision-model', modalities: { input: ['text', 'image', 'file'], output: ['decision'] } },
    ]);

    const merged = mergeCatalog([{ provider_id: 'p1', protocol: 'opencode-go', items }]);
    expect(merged.every((row) => row.kind === 'decision')).toBe(true);
    expect(merged.every((row) => row.modalities?.output.length === 0)).toBe(true);
    const unknownRow = merged.find((row) => row.id === 'brand-new-decision-model');
    expect(unknownRow?.modalities?.input).toEqual(['text', 'image', 'file']);
  });
});

describe('POST /v1/decisions 与 GET /v1/models?kind=decision 端到端转发与计费（SQLite 真库）', () => {
  it('opencode-go 上游（jev-1.14）：走 /systemone/v1/systemone，补齐会话头，按输入 token 计费并记 AE decision', async () => {
    const db = migrate();
    const { env, aePoints } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'opencode-go', 'https://opencode.ai/inference/go', [
      'jev-1.14',
      'gpt-5.4-mini',
    ]);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://opencode.ai/inference/go/systemone/v1/systemone');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer upstream-secret');
      expect(headers.get('x-opencode-session')).toMatch(/^ses_[0-9a-f]{64}$/);
      const sent = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      expect(sent.model).toBe('jev-1.14');

      return new Response(
        JSON.stringify({
          model: 'jev-1.14',
          answers: {
            is_spam: { type: 'noul', noul: 0.97, confidence: 0.97 },
          },
          usage: { input_tokens: 2000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await app.fetch(
      new Request('https://norm.test/v1/decisions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'jev-1.14',
          state: 'Win $1,000,000 now! Click here!',
          questions: {
            is_spam: { type: 'noul', instructions: 'Is this spam?' },
          },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as {
      object: string;
      model: string;
      answers: { is_spam: { type: string; noul: number; confidence: number } };
      usage: { input_tokens: number; cached_tokens: number; output_tokens: number; total_tokens: number };
      cost_usd_nanos: number;
      norm: { input_tokens: number; output_tokens: number; token_nanos: number; gas_billed_nanos: number };
    };
    expect(body.object).toBe('decision');
    expect(body.model).toBe('jev-1.14');
    expect(body.answers.is_spam).toEqual({ type: 'noul', noul: 0.97, confidence: 0.97 });
    expect(body.usage).toEqual({ input_tokens: 2000, cached_tokens: 0, output_tokens: 0, total_tokens: 2000 });
    // jev-1.14 官方价 $0.042 / 1M input × 2000 tokens = 84,000 nanos
    expect(body.norm.token_nanos).toBe(84_000);
    expect(body.cost_usd_nanos).toBe(body.norm.token_nanos + body.norm.gas_billed_nanos);
    expect(body.norm.output_tokens).toBe(0);
    expect(body.norm.gas_billed_nanos).toBeGreaterThan(0);
    expect(aePoints).toHaveLength(1);
    expect(aePoints[0].blobs?.[7]).toBe('decision');

    // 验证 GET /v1/models?kind=decision 只返回决策模型
    const listRes = await app.fetch(
      new Request('https://norm.test/v1/models?kind=decision', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { data: Array<{ id: string; object: string }> };
    expect(listed.data.map((m) => m.id)).toEqual(['jev-1.14']);
    expect(listed.data[0].object).toBe('model');

    // 验证 GET /v1/models?kind=chat 不会混入决策模型
    const chatListRes = await app.fetch(
      new Request('https://norm.test/v1/models?kind=chat', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );
    expect(chatListRes.status).toBe(200);
    const chatListed = (await chatListRes.json()) as { data: Array<{ id: string }> };
    expect(chatListed.data.map((m) => m.id)).toEqual(['gpt-5.4-mini']);
  });

  it('google-gemini 上游（gemini-decision-1）：走 /v1beta/decisions 并按 $0.10/1M 计费', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'google-gemini', 'https://generativelanguage.googleapis.com', [
      'gemini-decision-1',
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-goog-api-key')).toBe('upstream-secret');
      return new Response(
        JSON.stringify({
          model: 'gemini-decision-1',
          answers: { safe: { type: 'noul', noul: 0.99 } },
          usageMetadata: { promptTokenCount: 4000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await app.fetch(
      new Request('https://norm.test/v1/decisions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-decision-1',
          state: 'Hello world',
          questions: { safe: { type: 'noul', instructions: 'Is safe?' } },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { norm: { token_nanos: number }; answers: { safe: { confidence: number } } };
    // $0.10 / 1M × 4000 = 400,000 nanos
    expect(body.norm.token_nanos).toBe(400_000);
    expect(body.answers.safe.confidence).toBe(0.99);
  });

  it('openai-responses 上游（gpt-6-luna-decision）：走 /decisions 并支持缓存命中折扣计费', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'openai-responses', 'https://api.openai.com/v1', [
      'gpt-6-luna-decision',
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://api.openai.com/v1/decisions');
      const sent = JSON.parse(String(init?.body ?? '{}')) as { questions: Array<{ type: string; name: string }> };
      expect(sent.questions[0].type).toBe('predicate');
      expect(sent.questions[0].name).toBe('ok');
      return new Response(
        JSON.stringify({
          model: 'gpt-6-luna-decision',
          answers: [{ type: 'predicate', name: 'ok', probability: 0.8 }],
          usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 5_000 } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await app.fetch(
      new Request('https://norm.test/v1/decisions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-6-luna-decision',
          state: 'Approve PR #123?',
          questions: { ok: { type: 'noul', instructions: 'Looks safe?' } },
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      usage: { input_tokens: number; cached_tokens: number };
      norm: { token_nanos: number };
      answers: { ok: { type: string; noul: number; confidence: number } };
    };
    expect(body.answers.ok).toEqual({ type: 'noul', noul: 0.8, confidence: 0.8 });
    // gpt-6-luna-decision: $0.10/1M input + $0.01/1M cached → 5000*100 + 5000*10 = 550,000 nanos
    expect(body.norm.token_nanos).toBe(550_000);
    expect(body.usage.cached_tokens).toBe(5_000);
  });

  it('聊天入口与向量入口误调决策模型均返回 400 并扣 Gas，且不触发上游请求', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'opencode-go', 'https://opencode.ai/inference/go', ['jev-1.14']);
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const chatRes = await app.fetch(
      new Request('https://norm.test/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'jev-1.14', messages: [{ role: 'user', content: 'hi' }] }),
      }),
      env,
    );
    expect(chatRes.status).toBe(400);
    expect(((await chatRes.json()) as { error: string }).error).toBe('model_is_decision');
    expect(Number(chatRes.headers.get('X-Norm-Gas-Fee-Nanos'))).toBeGreaterThan(0);

    const embRes = await app.fetch(
      new Request('https://norm.test/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'jev-1.14', input: 'hi' }),
      }),
      env,
    );
    expect(embRes.status).toBe(400);
    expect(Number(embRes.headers.get('X-Norm-Gas-Fee-Nanos'))).toBeGreaterThan(0);

    // 决策入口坏请求（空 questions）同样扣 Gas、0 上游请求
    const badDecRes = await app.fetch(
      new Request('https://norm.test/v1/decisions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'jev-1.14', state: 'hi', questions: {} }),
      }),
      env,
    );
    expect(badDecRes.status).toBe(400);
    expect(((await badDecRes.json()) as { error: string }).error).toBe('questions_invalid');
    expect(Number(badDecRes.headers.get('X-Norm-Gas-Fee-Nanos'))).toBeGreaterThan(0);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('无支持 decision 协议的上游时返回 404 decision_not_served', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    const { rawToken } = await seedUser(db, env, 'anthropic-messages', 'https://api.anthropic.com', ['jev-1.14']);

    const res = await app.fetch(
      new Request('https://norm.test/v1/decisions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'jev-1.14',
          state: 'hello',
          questions: { ok: { type: 'noul', instructions: 'ok?' } },
        }),
      }),
      env,
    );

    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe('decision_not_served');
  });
});
