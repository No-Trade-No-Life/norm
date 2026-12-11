/**
 * 大请求体单次解析/序列化与 Copilot 工具图转发集成回归测试。
 *
 * 钉住三件事：
 *   1. `POST /v1/responses` 走 `github-copilot`（含 > 512 KiB 图片载荷 + `prompt_cache_key` +
 *      `function_call_output` 内嵌 `input_image`）整条转发链仅对入站大请求体做 1 次 `JSON.parse`，
 *      同时把工具返回图片完整转译到紧随 `role: "tool"` 后的 `role: "user"` 消息里。
 *   2. `POST /v1/responses` 走 `openai-oauth`（含 > 512 KiB 载荷 + `instructions` + `store_false` +
 *      `prompt_cache_key`）同样仅对入站大请求体做 1 次 `JSON.parse`，且一次性完成全部字段改写。
 *   3. 非对象 JSON 请求体（数组 / null）返回 400 `body_invalid`。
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
const ALICE = 'alice-large-body';
const MASTER_KEY = Buffer.alloc(32, 9).toString('base64');

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

function makeEnv(db: DatabaseSync): Env {
  type Bound = { all?: () => Promise<{ results: unknown[]; meta?: { rows_written?: number } }>; run?: () => Promise<unknown> };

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

  return {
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
}

async function seedProvider(
  db: DatabaseSync,
  env: Env,
  opts: { id: string; protocol: string; baseUrl: string; model: string; key: string },
) {
  db.prepare(
    'INSERT OR IGNORE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(ALICE, 10_000_000);

  const consumerKey = 'sk-norm-test-large-body';
  db.prepare(
    `INSERT OR IGNORE INTO consumers (id, address, name, key_hint, key_sha256, enabled, created_at)
     VALUES ('csm_large', ?, 'large-body', 'sk-…large', ?, 1, 1700000000)`,
  ).run(ALICE, sha256Hex(utf8(consumerKey)));

  const sealed = await sealProviderKey({
    env,
    address: ALICE,
    providerId: opts.id,
    providerKey: opts.key,
  });
  db.prepare(
    `INSERT OR REPLACE INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, 'sk-…fake', ?, 'aes-256-gcm+worker-secret', ?, 'private', 1, 1700000000)`,
  ).run(opts.id, ALICE, opts.id, opts.baseUrl, sealed, opts.protocol);
  db.prepare(
    `INSERT OR REPLACE INTO provider_models (provider_id, model, is_public, modalities, fetched_at)
     VALUES (?, ?, 0, '{"input":["text","image"],"output":["text"]}', 1700000000)`,
  ).run(opts.id, opts.model);

  return consumerKey;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('大请求体单次解析与 Copilot 工具图转发', () => {
  it('github-copilot：超过 512 KiB 的多图请求仅对大请求体 JSON.parse 一次并透传工具图片', async () => {
    const db = migrate();
    const env = makeEnv(db);
    const consumerKey = await seedProvider(db, env, {
      id: 'prv_copilot',
      protocol: 'github-copilot',
      baseUrl: 'https://api.githubcopilot.com',
      model: 'gemini-4-neon',
      key: 'ghu_fake_copilot_token',
    });

    const largeBase64 = 'A'.repeat(700 * 1024);
    const largeImageUrl = `data:image/png;base64,${largeBase64}`;
    const inboundBody = JSON.stringify({
      model: 'gemini-4-neon',
      stream: false,
      input: [
        { role: 'user', content: '查看截图' },
        { type: 'function_call', call_id: 'call_img_1', name: 'view_image', arguments: '{"path":"shot.png"}' },
        {
          type: 'function_call_output',
          call_id: 'call_img_1',
          output: [{ type: 'input_image', image_url: largeImageUrl }],
        },
      ],
    });
    expect(inboundBody.length).toBeGreaterThan(512 * 1024);

    let forwardedBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (href.includes('copilot_internal/v2/token')) {
          return new Response(
            JSON.stringify({ token: 'tid=fake_copilot_bearer', expires_at: 9999999999 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        forwardedBody = typeof init?.body === 'string' ? init.body : '';
        return new Response(
          JSON.stringify({
            model: 'gemini-4-neon',
            choices: [{ index: 0, message: { role: 'assistant', content: '已收到大图' } }],
            usage: { prompt_tokens: 1000, completion_tokens: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const origParse = JSON.parse;
    let largeParseCount = 0;
    vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (typeof text === 'string' && text.length > 512 * 1024) largeParseCount += 1;
      return origParse(text, reviver);
    }) as typeof JSON.parse);

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${consumerKey}`,
          'Content-Type': 'application/json',
          'x-thread-id': 'thread-large-copilot',
        },
        body: inboundBody,
      }),
      env,
    );

    expect(res.status).toBe(200);
    // 整条转发链从入站到送往 Copilot 上游，大字符串仅允许 parse 一次（杜绝重复解析放大内存）
    expect(largeParseCount).toBe(1);

    const forwarded = origParse(forwardedBody) as {
      model: string;
      prompt_cache_key?: string;
      messages: Array<Record<string, unknown>>;
    };
    expect(forwarded.model).toBe('gemini-4-neon');
    expect(forwarded.prompt_cache_key).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(forwarded.messages).toEqual([
      { role: 'user', content: '查看截图' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_img_1', type: 'function', function: { name: 'view_image', arguments: '{"path":"shot.png"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_img_1', content: '[image attached in following user message]' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Images returned by tool call(s):' },
          { type: 'image_url', image_url: { url: largeImageUrl } },
        ],
      },
    ]);
  });

  it('openai-oauth：超过 512 KiB 的请求仅 parse 一次并一次性完成 store/instructions 改写', async () => {
    const db = migrate();
    const env = makeEnv(db);
    const consumerKey = await seedProvider(db, env, {
      id: 'prv_oauth',
      protocol: 'openai-oauth',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      model: 'gpt-5.6-luna',
      key: JSON.stringify({ access_token: 'eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjX3Rlc3RfMSJ9LCJleHAiOjk5OTk5OTk5OTl9.sig', refresh_token: 'ref_fake', expires_at: 9999999999, account_id: 'acc_test_1' }),
    });

    const largeBase64 = 'B'.repeat(700 * 1024);
    const inboundBody = JSON.stringify({
      model: 'gpt-5.6-luna',
      stream: true,
      instructions: 'System guidance.',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '看图' },
            { type: 'input_image', image_url: `data:image/png;base64,${largeBase64}` },
          ],
        },
      ],
    });

    let forwardedBody = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        forwardedBody = typeof init?.body === 'string' ? init.body : '';
        const sse =
          "event: response.completed\n" +
          "data: " +
          JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_1",
              object: "response",
              status: "completed",
              model: "gpt-5.6-luna",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
              usage: { input_tokens: 100, output_tokens: 5 },
            },
          }) +
          "\n\n";
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }),
    );

    const origParse = JSON.parse;
    let largeParseCount = 0;
    vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (typeof text === 'string' && text.length > 512 * 1024) largeParseCount += 1;
      return origParse(text, reviver);
    }) as typeof JSON.parse);

    const res = await app.fetch(
      new Request('https://norm.ntnl.io/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${consumerKey}`,
          'Content-Type': 'application/json',
          'x-thread-id': 'thread-large-oauth',
        },
        body: inboundBody,
      }),
      env,
    );

    expect(res.status).toBe(200);
    await res.text();
    expect(largeParseCount).toBe(1);

    const forwarded = origParse(forwardedBody) as {
      store?: boolean;
      instructions?: string;
      prompt_cache_key?: string;
      input: Array<Record<string, unknown>>;
    };
    expect(forwarded.store).toBe(false);
    expect(forwarded.instructions).toBeUndefined();
    expect(forwarded.input[0]).toEqual({
      role: 'developer',
      content: [{ type: 'input_text', text: 'System guidance.' }],
    });
  });

  it('非对象 JSON 请求体返回 400 body_invalid', async () => {
    const db = migrate();
    const env = makeEnv(db);
    const consumerKey = await seedProvider(db, env, {
      id: 'prv_copilot',
      protocol: 'github-copilot',
      baseUrl: 'https://api.githubcopilot.com',
      model: 'gemini-4-neon',
      key: 'ghu_fake_copilot_token',
    });

    for (const badBody of ['[]', 'null', '123']) {
      const res = await app.fetch(
        new Request('https://norm.ntnl.io/v1/responses', {
          method: 'POST',
          headers: { Authorization: `Bearer ${consumerKey}`, 'Content-Type': 'application/json' },
          body: badBody,
        }),
        env,
      );
      expect(res.status).toBe(400);
      const err = (await res.json()) as { error?: string };
      expect(err.error).toBe('body_invalid');
    }
  });
});
