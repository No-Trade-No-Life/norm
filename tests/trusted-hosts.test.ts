/**
 * 用户级信任主机白名单：
 *   1. `normalizeTrustedHost` 归一化与非法输入拒绝；
 *   2. `narrowToTrusted` 纯函数过滤（自有默认受信任，公共池仅按精确主机名命中白名单）；
 *   3. 真实 SQLite（跑全量 migrations）：`trustedHostRoutes` CRUD、`listProviders`、
 *      `catalogProviders`、`resolveProvider` 与亲和快路径在移出白名单后立即失效。
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import { normalizeTrustedHost } from '../src/base-urls';
import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { narrowToTrusted } from '../src/routing';
import { trustedHostRoutes } from '../src/routes/trusted-hosts';
import {
  addTrustedHost,
  catalogProviders,
  listProviders,
  removeTrustedHost,
  resolveProvider,
} from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-trusted-hosts';
const POOL_OWNER = 'site-pool-owner';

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

function makeEnv(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;
}

function seedPrincipal(db: DatabaseSync, address: string): void {
  db.prepare('INSERT OR IGNORE INTO principals (address, created_at) VALUES (?, 1700000000)').run(address);
}

function seedProvider(
  db: DatabaseSync,
  { id, address, baseUrl, publicModel }: { id: string; address: string; baseUrl: string; publicModel?: string },
): void {
  seedPrincipal(db, address);
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
     VALUES (?, ?, ?, ?, 'sk-…1234', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, 1700000000)`,
  ).run(id, address, id, baseUrl);
  if (publicModel) {
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps)
       VALUES (?, ?, 1700000000, NULL, 1, 10000)`,
    ).run(id, publicModel);
  }
}

describe('normalizeTrustedHost', () => {
  it('归一化裸主机名、带端口主机名与完整 URL', () => {
    expect(normalizeTrustedHost('API.OpenAI.COM')).toBe('api.openai.com');
    expect(normalizeTrustedHost('  https://Api.Anthropic.com/v1/messages  ')).toBe('api.anthropic.com');
    expect(normalizeTrustedHost('http://127.0.0.1:8787/v1')).toBe('127.0.0.1:8787');
    expect(normalizeTrustedHost('127.0.0.1:8787')).toBe('127.0.0.1:8787');
  });

  it('拒绝非法输入、路径片段与非 http(s) 协议', () => {
    expect(normalizeTrustedHost('')).toBe('');
    expect(normalizeTrustedHost('   ')).toBe('');
    expect(normalizeTrustedHost('api.openai.com/v1')).toBe('');
    expect(normalizeTrustedHost('ftp://api.openai.com')).toBe('');
    expect(normalizeTrustedHost('user@api.openai.com')).toBe('');
    expect(normalizeTrustedHost('api openai.com')).toBe('');
  });
});

describe('narrowToTrusted', () => {
  const mine = { id: 'p-mine', address: ALICE, base_url: 'https://my-private.example.com/v1' };
  const poolOfficial = { id: 'p-pool-oa', address: POOL_OWNER, base_url: 'https://api.openai.com/v1' };
  const poolEvilSuffix = { id: 'p-pool-evil', address: POOL_OWNER, base_url: 'https://api.openai.com.evil.tld/v1' };

  it('白名单为空时只保留自有上游，不放行任何公共池上游', () => {
    expect(narrowToTrusted([mine, poolOfficial], ALICE, new Set())).toEqual([mine]);
    expect(narrowToTrusted([poolOfficial], ALICE, new Set())).toEqual([]);
  });

  it('按精确主机名放行公共池，拒绝后缀伪装域名', () => {
    const trusted = new Set(['api.openai.com']);
    expect(narrowToTrusted([poolOfficial, poolEvilSuffix], ALICE, trusted)).toEqual([poolOfficial]);
  });

  it('自有上游的主机名不会隐式让他人公共池受信任', () => {
    const myOpenAI = { id: 'p-my-oa', address: ALICE, base_url: 'https://api.openai.com/v1' };
    expect(narrowToTrusted([myOpenAI, poolOfficial], ALICE, new Set())).toEqual([myOpenAI]);
  });
});

describe('user_trusted_hosts 与路由/目录集成（真实 SQLite）', () => {
  it('未加入白名单时公共池被硬拦截；加入后可用；移出后连亲和快路径也立即拦截', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedPrincipal(db, ALICE);
    seedProvider(db, {
      id: 'pool-openai',
      address: POOL_OWNER,
      baseUrl: 'https://api.openai.com/v1',
      publicModel: 'gpt-4o-mini',
    });

    // 1. 初始白名单为空：管理面 listProviders 不返回他人上游；includePublic 时标 trusted=false，catalogProviders 为空，resolveProvider 拒绝。
    expect(await listProviders(env, ALICE)).toEqual([]);
    const listedBefore = await listProviders(env, ALICE, { includePublic: true });
    expect(listedBefore).toHaveLength(1);
    expect(listedBefore[0].trusted).toBe(false);
    expect(await catalogProviders(env, ALICE)).toEqual([]);
    await expect(resolveProvider(env, ALICE, null, { model: 'gpt-4o-mini' })).rejects.toThrow(HttpError);

    // 2. 加入白名单后：includePublic 标 trusted=true，catalogProviders 与 resolveProvider 均放行并写入亲和。
    await addTrustedHost(env, ALICE, 'api.openai.com', 1700000100);
    const listedAfter = await listProviders(env, ALICE, { includePublic: true });
    expect(listedAfter[0].trusted).toBe(true);
    expect((await catalogProviders(env, ALICE)).map((p) => p.id)).toEqual(['pool-openai']);

    const affinity = { source: 'session-id' as const, value: 'sess-trust-1' };
    const first = await resolveProvider(env, ALICE, affinity, { model: 'gpt-4o-mini' });
    expect(first.provider.id).toBe('pool-openai');
    expect(first.via).toBe('public');
    const second = await resolveProvider(env, ALICE, affinity, { model: 'gpt-4o-mini' });
    expect(second.provider.id).toBe('pool-openai');
    expect(second.sticky).toBe(true);

    // 3. 移出白名单后：即使亲和表里还钉着 pool-openai，也不能再绕过白名单。
    expect(await removeTrustedHost(env, ALICE, 'api.openai.com')).toBe(true);
    await expect(resolveProvider(env, ALICE, affinity, { model: 'gpt-4o-mini' })).rejects.toThrow(HttpError);
    expect(await catalogProviders(env, ALICE)).toEqual([]);
  });

  it('trustedHostRoutes 支持 GET / POST / DELETE 与非法主机 400 校验', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = makeEnv(db);
    seedPrincipal(db, ALICE);

    const app = new Hono<{ Bindings: Env; Variables: { principal: { address: string; opened: boolean } } }>();
    app.use('*', async (c, next) => {
      c.set('principal', { address: ALICE, opened: false });
      await next();
    });
    app.route('/trusted-hosts', trustedHostRoutes);
    app.onError((error, c) =>
      error instanceof HttpError
        ? c.json({ error: error.code, message: error.message }, error.status as 400)
        : c.json({ error: 'internal' }, 500),
    );

    const bad = await app.request(
      'https://norm.test/trusted-hosts',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: 'not a host' }) },
      env,
    );
    expect(bad.status).toBe(400);

    const added = await app.request(
      'https://norm.test/trusted-hosts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'https://API.DeepSeek.com/v1' }),
      },
      env,
    );
    expect(added.status).toBe(201);
    expect((await added.json() as { host: string }).host).toBe('api.deepseek.com');

    const listed = await (await app.request('https://norm.test/trusted-hosts', {}, env)).json() as {
      items: Array<{ host: string }>;
    };
    expect(listed.items.map((item) => item.host)).toEqual(['api.deepseek.com']);

    const removed = await (
      await app.request('https://norm.test/trusted-hosts/api.deepseek.com', { method: 'DELETE' }, env)
    ).json() as { deleted: boolean };
    expect(removed.deleted).toBe(true);

    const after = await (await app.request('https://norm.test/trusted-hosts', {}, env)).json() as {
      items: Array<{ host: string }>;
    };
    expect(after.items).toEqual([]);
  });
});
