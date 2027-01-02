import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Principal } from '../src/auth';
import { dialectCodecFor, type Dialect } from '../src/codecs';
import { parseInbound } from '../src/dialects';
import type { Env } from '../src/env';
import { extractJsonBlobs, spliceJsonBlobs } from '../src/json-blob-splice';
import { relayRoutes } from '../src/routes/relay';
import { sealProviderKey } from '../src/seal';

const RED_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const REMOTE_URL = 'https://example.com/photo.jpg';

const ADDRESS = '7Xq2cJmVbYyfzJ4yTn5wXoPVcUJ1kKZ9dGm4bQ3rS6hL';
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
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
    consumerId: 'con_multimodal',
    balanceNanos: 1_000_000_000,
    consumerLastUsedAt: null,
    consumerName: 'multimodal-test',
    consumerKeyHint: 'sk-norm-…m',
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('跨方言多模态图片无损桥接', () => {
  it('Responses input_image → OpenAI Chat / Anthropic / Gemini 全部保留图片块', () => {
    const raw = {
      model: 'deepseek-v4.1-flash',
      instructions: 'Describe the image.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '这张图里有什么？' },
            { type: 'input_image', image_url: RED_DATA_URL, detail: 'high' },
            { type: 'input_image', image_url: REMOTE_URL },
          ],
        },
      ],
    };
    const canonical = parseInbound('openai-responses', raw, 'deepseek-v4.1-flash', false);

    // → OpenAI Chat
    const chatOut = dialectCodecFor('openai-chat').encodeRequest(canonical, 'deepseek-v4.1-flash') as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(chatOut.messages[0]).toEqual({ role: 'system', content: 'Describe the image.' });
    expect(chatOut.messages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '这张图里有什么？' },
        { type: 'image_url', image_url: { url: RED_DATA_URL, detail: 'high' } },
        { type: 'image_url', image_url: { url: REMOTE_URL } },
      ],
    });

    // → Anthropic Messages
    const anthropicOut = dialectCodecFor('anthropic-messages').encodeRequest(canonical, 'claude-sonnet-4-5') as {
      messages: Array<{ role: string; content: unknown[] }>;
    };
    expect(anthropicOut.messages[0].content).toEqual([
      { type: 'text', text: '这张图里有什么？' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: RED_DATA_URL.slice('data:image/png;base64,'.length),
        },
      },
      { type: 'image', source: { type: 'url', url: REMOTE_URL } },
    ]);

    // → Google Gemini
    const geminiOut = dialectCodecFor('google-gemini').encodeRequest(canonical, 'gemini-2.5-flash') as {
      contents: Array<{ role: string; parts: unknown[] }>;
    };
    expect(geminiOut.contents[0].parts).toEqual([
      { text: '这张图里有什么？' },
      { inlineData: { mimeType: 'image/png', data: RED_DATA_URL.slice('data:image/png;base64,'.length) } },
      { fileData: { fileUri: REMOTE_URL } },
    ]);
  });

  it('Responses function_call_output 携带图片（Cybion view_image 路径）跨方言不丢图且不破坏 tool 序列', () => {
    const raw = {
      model: 'deepseek-v4.1-flash',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看下截图' }] },
        { type: 'function_call', call_id: 'call_img_1', name: 'view_image', arguments: '{"path":"/tmp/a.png"}' },
        {
          type: 'function_call_output',
          call_id: 'call_img_1',
          output: [
            { type: 'input_text', text: 'Loaded /tmp/a.png' },
            { type: 'input_image', image_url: RED_DATA_URL },
          ],
        },
      ],
    };
    const canonical = parseInbound('openai-responses', raw, 'deepseek-v4.1-flash', false);

    // → OpenAI Chat：tool 消息保持字符串 content，紧随其后补 user 消息携带图片
    const chatOut = dialectCodecFor('openai-chat').encodeRequest(canonical, 'deepseek-v4.1-flash') as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
    };
    expect(chatOut.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(chatOut.messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'call_img_1',
      content: 'Loaded /tmp/a.png',
    });
    expect(chatOut.messages[3].content).toEqual([
      { type: 'text', text: 'Images returned by the preceding tool call(s):' },
      { type: 'image_url', image_url: { url: RED_DATA_URL } },
    ]);

    // → Anthropic：tool_result.content 原生保留 image 块
    const anthropicOut = dialectCodecFor('anthropic-messages').encodeRequest(canonical, 'claude-sonnet-4-5') as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(anthropicOut.messages[2].content[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'call_img_1',
      content: [
        { type: 'text', text: 'Loaded /tmp/a.png' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: RED_DATA_URL.slice('data:image/png;base64,'.length),
          },
        },
      ],
    });

    // → Gemini：functionResponse 后同 turn 附加 inlineData
    const geminiOut = dialectCodecFor('google-gemini').encodeRequest(canonical, 'gemini-2.5-flash') as {
      contents: Array<{ role: string; parts: unknown[] }>;
    };
    expect(geminiOut.contents[2].parts).toEqual([
      { functionResponse: { name: 'view_image', response: { result: 'Loaded /tmp/a.png' } } },
      { inlineData: { mimeType: 'image/png', data: RED_DATA_URL.slice('data:image/png;base64,'.length) } },
    ]);
  });

  it('Chat / Anthropic / Gemini 各自入站纯图消息（无文字）也能无损翻译到 OpenAI Responses', () => {
    const cases: Array<{ dialect: Dialect; raw: Record<string, unknown>; expectedUrl: string }> = [
      {
        dialect: 'openai-chat',
        raw: {
          model: 'm',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: REMOTE_URL, detail: 'low' } }] }],
        },
        expectedUrl: REMOTE_URL,
      },
      {
        dialect: 'anthropic-messages',
        raw: {
          model: 'm',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: RED_DATA_URL.slice('data:image/png;base64,'.length),
                  },
                },
              ],
            },
          ],
        },
        expectedUrl: RED_DATA_URL,
      },
      {
        dialect: 'google-gemini',
        raw: {
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'image/png', data: RED_DATA_URL.slice('data:image/png;base64,'.length) } },
              ],
            },
          ],
        },
        expectedUrl: RED_DATA_URL,
      },
    ];

    for (const item of cases) {
      const canonical = parseInbound(item.dialect, item.raw, 'm', false);
      const responsesOut = dialectCodecFor('openai-responses').encodeRequest(canonical, 'm') as {
        input: Array<{ role: string; content: Array<Record<string, unknown>> }>;
      };
      expect(responsesOut.input).toHaveLength(1);
      expect(responsesOut.input[0].content[0].type).toBe('input_image');
      expect(responsesOut.input[0].content[0].image_url).toBe(item.expectedUrl);
    }
  });

  it('大图片零拷贝占位符（json-blob-splice）跨方言桥接后字节级无损还原', () => {
    const hugeBase64 = 'A'.repeat(40_000);
    const hugeDataUrl = `data:image/png;base64,${hugeBase64}`;
    const inbound = JSON.stringify({
      model: 'm',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'check' },
            { type: 'input_image', image_url: hugeDataUrl },
          ],
        },
      ],
    });
    const rawBytes = new TextEncoder().encode(inbound);
    const ctx = extractJsonBlobs(rawBytes, { bodyThresholdBytes: 1024, minBlobBytes: 1024 });
    expect(ctx).not.toBeNull();

    const parsedSkeleton = JSON.parse(ctx!.skeleton) as Record<string, unknown>;
    const canonical = parseInbound('openai-responses', parsedSkeleton, 'm', false);

    // 桥接到 Anthropic（剥离 data:image/png;base64, 前缀，只保留占位符在 source.data 里）
    const anthropicSkeleton = JSON.stringify(dialectCodecFor('anthropic-messages').encodeRequest(canonical, 'm'));
    const splicedAnthropic = spliceJsonBlobs(anthropicSkeleton, ctx!);
    const rebuiltAnthropic = JSON.parse(
      new TextDecoder().decode(Buffer.concat(splicedAnthropic.chunks.map((c) => Buffer.from(c)))),
    ) as { messages: Array<{ content: Array<{ type: string; source?: { media_type: string; data: string } }> }> };
    expect(rebuiltAnthropic.messages[0].content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: hugeBase64 },
    });

    // 桥接到 OpenAI Chat（保留完整 data URL）
    const chatSkeleton = JSON.stringify(dialectCodecFor('openai-chat').encodeRequest(canonical, 'm'));
    const splicedChat = spliceJsonBlobs(chatSkeleton, ctx!);
    const rebuiltChat = JSON.parse(
      new TextDecoder().decode(Buffer.concat(splicedChat.chunks.map((c) => Buffer.from(c)))),
    ) as { messages: Array<{ content: Array<{ type: string; image_url?: { url: string } }> }> };
    expect(rebuiltChat.messages[0].content[1].image_url?.url).toBe(hugeDataUrl);
  });

  it('POST /v1/responses 在同优先级候选平手时优先命中 opencode-go 同方言直通并完整透传 input_image', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = envOf(db);
    db.prepare('INSERT OR IGNORE INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      ADDRESS,
      1_700_000_000,
      1_000_000_000,
    );
    const sealedOc = await sealProviderKey({
      env,
      address: ADDRESS,
      providerId: 'prv_oc_img',
      providerKey: 'oc_sk_test_key',
    });
    const sealedChat = await sealProviderKey({
      env,
      address: ADDRESS,
      providerId: 'prv_legacy_chat',
      providerKey: 'sk_legacy_key',
    });
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
    ).run(
      'prv_oc_img',
      ADDRESS,
      'opencode-go',
      'https://opencode.ai/inference/go',
      'oc_s...key',
      sealedOc,
      'aes-256-gcm+worker-secret',
      'opencode-go',
      1_700_000_000,
    );
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
    ).run(
      'prv_legacy_chat',
      ADDRESS,
      'legacy-chat',
      'https://legacy-chat.example.com/v1',
      'sk_l...key',
      sealedChat,
      'aes-256-gcm+worker-secret',
      'openai-chat',
      1_700_000_000,
    );
    db.prepare('INSERT INTO provider_models (provider_id, model, fetched_at) VALUES (?, ?, ?)').run(
      'prv_oc_img',
      'deepseek-v4.1-flash',
      1_700_000_000,
    );
    db.prepare('INSERT INTO provider_models (provider_id, model, fetched_at) VALUES (?, ?, ?)').run(
      'prv_legacy_chat',
      'deepseek-v4.1-flash',
      1_700_000_000,
    );

    const captured: { url: string; body: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          id: 'resp_img_1',
          object: 'response',
          created_at: 1_700_000_000,
          model: 'deepseek-v4.1-flash',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'red' }] }],
          usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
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
          model: 'deepseek-v4.1-flash',
          stream: false,
          input: [
            {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: 'what color?' },
                { type: 'input_image', image_url: RED_DATA_URL },
              ],
            },
          ],
        }),
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://opencode.ai/inference/go/openai/v1/responses');
    const sentInput = captured[0].body.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    expect(sentInput[0].content[1]).toEqual({ type: 'input_image', image_url: RED_DATA_URL });
  });
});
