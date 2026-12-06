/**
 * 搜索是一种型号：它有自己的行、能单独上架、按型号选址、按型号计价。
 *
 * 这一份钉住四件事：
 *
 *   1. `ensureProviderSearchModel` 给一条会搜索的上游落下一行，且幂等；不会搜索的协议什么都不写。
 *   2. 迁移 `0040` 把老上游的搜索能力补成行（部署在既有数据上跑的就是它）。
 *   3. 上架那一行不需要 `catalog/models.json` 有条目：锚点是方言自己的报价。
 *   4. 别家的搜索型号只有标了公开才算候选，成交价带着挂牌倍率——与聊天型号同一条门。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { providerRoutes } from '../src/routes/providers';
import { addTrustedHost, ensureProviderSearchModel, resolveProvider } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-search-model';
const BOB = 'bob-search-model';
const CAROL = 'carol-search-model';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function d1(db: DatabaseSync): Env['DB'] {
  /** batch 里每条语句可能是读（`all`，含 RETURNING）或写（`run`）；只要求它自己能执行。 */
  type Bound = { all?: () => Promise<{ results: unknown[] }>; run?: () => Promise<unknown> };

  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[], meta: { rows_read: 1, rows_written: 0 } }),
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes), rows_written: Number(info.changes) } };
    },
  });
  return {
    prepare(sql: string) {
      return {
        ...exec(sql, []),
        bind(...params: (string | number | null)[]) {
          return exec(sql, params);
        },
      };
    },

    /**
     * D1 的 `batch` 是一个事务：整批语句放进 `BEGIN IMMEDIATE ... COMMIT` 执行，
     * 模拟单写者串行——批内读到的余额就是写时的余额，并发的另一笔只能等在事务门外。
     */
    async batch(statements: Bound[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const stmt of statements) {
          if (stmt.all) out.push(await stmt.all());
          else if (stmt.run) await stmt.run();
          else throw new Error('d1 mock: 语句既不支持 all 也不支持 run');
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

const makeEnv = (db: DatabaseSync): Env => ({ DB: d1(db), AFFINITY_TTL_SECONDS: '604800' }) as unknown as Env;

function seedProvider(
  db: DatabaseSync,
  { id, address, baseUrl, protocol }: { id: string; address: string; baseUrl: string; protocol: string },
): void {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at) VALUES (?, 1700000000)').run(address);
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, scope, enabled, created_at)
     VALUES (?, ?, ?, ?, 'sk-…1234', 'sealed', 'aes-256-gcm+worker-secret', ?, 'private', 1, 1700000000)`,
  ).run(id, address, id, baseUrl, protocol);
}

const modelsOf = (db: DatabaseSync, providerId: string): string[] =>
  (db.prepare('SELECT model FROM provider_models WHERE provider_id = ? ORDER BY model').all(providerId) as {
    model: string;
  }[]).map((row) => row.model);

describe('搜索型号落地成 provider_models 的一行', () => {
  it('会搜索的协议各有一行，名字就是型号名；再叫一次不写第二行', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, { id: 'prv_ds', address: ALICE, baseUrl: 'https://api.deepseek.com', protocol: 'deepseek' });
    seedProvider(db, { id: 'prv_oa', address: ALICE, baseUrl: 'https://chatgpt.com/backend-api/codex', protocol: 'openai-oauth' });
    seedProvider(db, { id: 'prv_chat', address: ALICE, baseUrl: 'https://api.openai.com/v1', protocol: 'openai-chat' });

    expect(await ensureProviderSearchModel(env, 'prv_ds', 'deepseek', 1700000000)).toBe(true);
    expect(await ensureProviderSearchModel(env, 'prv_oa', 'openai-oauth', 1700000000)).toBe(true);
    expect(await ensureProviderSearchModel(env, 'prv_chat', 'openai-chat', 1700000000)).toBe(false);
    // 幂等：建上游、拉清单、迁移都会叫它。
    expect(await ensureProviderSearchModel(env, 'prv_ds', 'deepseek', 1700000001)).toBe(false);

    expect(modelsOf(db, 'prv_ds')).toEqual(['deepseek-search']);
    expect(modelsOf(db, 'prv_oa')).toEqual(['openai-search']);
    expect(modelsOf(db, 'prv_chat')).toEqual([]);

    // 模态记成「文本进、文本出」：一次查询进去，一页带 url 的来源出来。
    const row = db.prepare("SELECT modalities FROM provider_models WHERE provider_id = 'prv_ds'").get() as {
      modalities: string;
    };
    expect(JSON.parse(row.modalities)).toEqual({ input: ['text'], output: ['text'] });
  });

  it('迁移 0040 把老上游的搜索能力补成行，且不碰别的协议', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    // 迁移跑完之后才建的上游：模拟「部署时库里已经有这些行」的那一刻。
    seedProvider(db, { id: 'prv_ds', address: ALICE, baseUrl: 'https://api.deepseek.com', protocol: 'deepseek' });
    seedProvider(db, { id: 'prv_os', address: ALICE, baseUrl: 'https://search.example.com', protocol: 'openai-search' });
    seedProvider(db, { id: 'prv_chat', address: ALICE, baseUrl: 'https://api.openai.com/v1', protocol: 'openai-chat' });

    db.exec(readFileSync(join(MIGRATIONS, '0040_search_is_a_model.sql'), 'utf8'));
    db.exec(readFileSync(join(MIGRATIONS, '0040_search_is_a_model.sql'), 'utf8'));

    expect(modelsOf(db, 'prv_ds')).toEqual(['deepseek-search']);
    expect(modelsOf(db, 'prv_os')).toEqual(['openai-search']);
    expect(modelsOf(db, 'prv_chat')).toEqual([]);
  });
});

/** 以某个地址的身份打一次管理面的上游路由。 */
async function callProviders(
  env: Env,
  address: string,
  path: string,
  init: { method: string; body?: string },
): Promise<{ status: number; body: Record<string, any> }> {
  const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string; opened: boolean } } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/providers', providerRoutes);
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: error.code, message: error.message }, error.status as 400)
      : c.json({ error: 'internal' }, 500),
  );
  const response = await app.request(`https://norm.test/providers${path}`, init, env);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe('搜索型号的上架：锚点在方言自己的报价里', () => {
  it('没有 catalog 条目也能上架，视图说清它怎么算钱', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, { id: 'prv_ds', address: ALICE, baseUrl: 'https://api.deepseek.com', protocol: 'deepseek' });
    await ensureProviderSearchModel(env, 'prv_ds', 'deepseek', 1700000000);

    const listed = await callProviders(env, ALICE, '/prv_ds/models/deepseek-search', {
      method: 'PATCH',
      body: JSON.stringify({ is_public: true, price_rate_bps: 8000 }),
    });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      model: 'deepseek-search',
      is_public: true,
      price_rate_bps: 8000,
      can_list: true,
      official: null,
      rates: null,
      search: { dialect: 'deepseek-search', priced_by: 'call', call_nanos: 750_000 },
    });
  });

  it('按对话卖的型号没有官方价时仍然不许上架，搜索是唯一的例外', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, { id: 'prv_ds', address: ALICE, baseUrl: 'https://api.deepseek.com', protocol: 'deepseek' });
    db.prepare(
      "INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES ('prv_ds', 'some-unlisted-chat-model', 1700000000, NULL)",
    ).run();

    const rejected = await callProviders(env, ALICE, '/prv_ds/models/some-unlisted-chat-model', {
      method: 'PATCH',
      body: JSON.stringify({ is_public: true }),
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('model_not_listable');
  });
});

describe('别的账户只在搜索型号标了公开时才接这一单', () => {
  const searchRequest = { model: 'deepseek-search' as const, search: 'deepseek-search' as const };

  it('没上架：候选里没有它，说的是「这个型号没人服务」', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, { id: 'prv_bob', address: BOB, baseUrl: 'https://bob-search.example.com', protocol: 'deepseek' });
    await ensureProviderSearchModel(env, 'prv_bob', 'deepseek', 1700000000);
    await addTrustedHost(env, CAROL, 'bob-search.example.com', 1700000000);

    // 没上架连候选表都进不去：对 Carol 来说这台机器上就没有可用上游，而不是「这个型号没人服务」。
    await expect(resolveProvider(env, CAROL, null, searchRequest)).rejects.toMatchObject({
      status: 400,
      code: 'provider_missing',
    });
  });

  it('上架 80%：它成为候选，成交倍率跟着这一行走', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedProvider(db, { id: 'prv_bob', address: BOB, baseUrl: 'https://bob-search.example.com', protocol: 'deepseek' });
    await ensureProviderSearchModel(env, 'prv_bob', 'deepseek', 1700000000);
    db.prepare(
      "UPDATE provider_models SET is_public = 1, price_rate_bps = 8000 WHERE provider_id = 'prv_bob' AND model = 'deepseek-search'",
    ).run();
    await addTrustedHost(env, CAROL, 'bob-search.example.com', 1700000000);

    const choice = await resolveProvider(env, CAROL, null, searchRequest);
    expect(choice.provider.id).toBe('prv_bob');
    expect(choice.via).toBe('public');
    // 搜索的报价是 750,000 纳美元一次；倍率就是结算时乘上去的那一个数。
    expect(choice.listingRateBps).toBe(8000);
  });
});
