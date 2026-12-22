import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env';
import { minBalanceNanos } from '../src/env';
import {
  D1_ROW_WRITES,
  D1_SETTLE_WRITES,
  DEFAULT_MIN_BALANCE_NANOS,
  GAS_AFFINITY_UPSERT_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_ENTRY_BASE_NANOS,
  GAS_FLOOR_NANOS,
  GAS_FORWARD_BASE_NANOS,
  GAS_MARGIN_BPS,
  GAS_SCHEDULE,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
  GasMeter,
  applyGasMargin,
  applyReadSubsidy,
} from '../src/gas';
import {
  consumerKeyHash,
  needsConsumerTouch,
  newConsumerKey,
  principalFromConsumerKey,
  touchConsumer,
} from '../src/consumers';
import { HttpError } from '../src/http';
import {
  applyProviderModels,
  dropProviderModel,
  dropProviderModels,
  forgetAffinity,
  rememberAffinity,
  resolveProvider,
} from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

/** 轻量 D1 适配器：跑真 SQLite，同时记录读/写语句次数以验证零计费 Overhead。 */
function spyD1(db: DatabaseSync) {
  let reads = 0;
  let writes = 0;

  type Bound = {
    sql: string;
    params: (string | number | null)[];
    first: <T>() => Promise<T | null>;
    all: <T>() => Promise<{ results: T[] }>;
    run: () => Promise<{ success: boolean; meta: { changes: number } }>;
  };

  const makeBound = (sql: string, params: (string | number | null)[]): Bound => ({
    sql,
    params,
    first: async <T>() => {
      reads += 1;
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    all: async <T>() => {
      reads += 1;
      const results = db.prepare(sql).all(...params) as T[];
      // 写语句（UPDATE … RETURNING）也走 all()：写了几行由 SQLite 自己说。
      const changed = db.prepare('SELECT changes() AS n').get() as { n: number } | undefined;
      return { results, meta: { rows_read: results.length, rows_written: Number(changed?.n ?? 0) } };
    },
    run: async () => {
      writes += 1;
      const result = db.prepare(sql).run(...params) as { changes?: number | bigint } | undefined;
      const changes = Number(result?.changes ?? 0);
      // rows_written 是 D1 的计费口径：真 SQLite 这里只数表行（测试库没有二级索引参与）。
      return { success: true, meta: { changes, rows_written: changes } };
    },
  });

  const DB = {
    prepare(sql: string) {
      return {
        bind(...params: (string | number | null)[]) {
          return makeBound(sql, params);
        },
      };
    },
    async batch(statements: Bound[]) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.run());
      }
      return results;
    },
  } as unknown as Env['DB'];

  return {
    DB,
    counts: () => ({ reads, writes }),
    resetCounts: () => {
      reads = 0;
      writes = 0;
    },
  };
}

/**
 * 结算那两段在 Gas 里的样子：扣款按实测 `meta.rows_written`（命中 1 行）、请求行按结构 1 行，
 * 然后冻结。生产路径见 `settleAndRecord`。
 */
function settleGauge(gas: GasMeter): number {
  gas.chargeD1Writes(1);
  gas.chargeD1Writes(D1_SETTLE_WRITES.request);
  gas.charge(GAS_SCHEDULE.ae_write);
  return gas.finalizeForSettlement();
}

describe('GasMeter 动态累加与四条硬约束', () => {
  it('起步价与稳态/当日首次/跨方言/流式/写亲和各路径金额精确匹配列表价', () => {
    expect(GAS_SCHEDULE.worker_invocation).toBe(300);
    expect(GAS_SCHEDULE.log_event).toBe(10);
    expect(GAS_SCHEDULE.ae_write).toBe(250);
    expect(GAS_SCHEDULE.read_subsidy_bps).toBe(0);
    expect(GAS_MARGIN_BPS).toBe(0);
    expect(GAS_ENTRY_BASE_NANOS).toBe(315);
    expect(GAS_SETTLE_NANOS).toBe(2_250);
    expect(GAS_TOKEN_TRANSFER_NANOS).toBe(1_000);
    expect(D1_ROW_WRITES.token_transfer).toBe(1);
    expect(GAS_AFFINITY_UPSERT_NANOS).toBe(1_000);
    expect(GAS_FLOOR_NANOS).toBe(2_565);
    expect(DEFAULT_MIN_BALANCE_NANOS).toBe(10_000);

    // 1. 稳态同日直通、非流式、自有上游（无写亲和、无跨用户转账）：
    //    入口 315 + 转发 CPU 558 + 结算(D1 2 行 2,000 + AE 1 点 250) = 3,123
    const steady = new GasMeter({ availableNanos: 100_000 });
    steady.charge(GAS_FORWARD_BASE_NANOS);
    expect(settleGauge(steady)).toBe(3_123);
    expect(steady.finalTotal()).toBe(3_123);

    // 1b. 稳态同日直通、非流式、公共池/他人上游（额外 1 行上游入账写库，实测到才收）：
    //     315 + 558 + 1,000 + 2,250 = 4,123
    const steadyPool = new GasMeter({ availableNanos: 100_000 });
    steadyPool.charge(GAS_FORWARD_BASE_NANOS);
    // chargeSettlement 实测到的转账行数（真扣到 Token 费才发生）：1 行
    steadyPool.chargeD1Writes(1);
    expect(settleGauge(steadyPool)).toBe(4_123);

    // 2. 同日直通 + 流式：3,123 + 60 = 3,183
    const steadyStream = new GasMeter({ availableNanos: 100_000 });
    steadyStream.charge(GAS_FORWARD_BASE_NANOS + GAS_SCHEDULE.cpu_stream);
    expect(settleGauge(steadyStream)).toBe(3_183);

    // 3. 同日跨方言桥接 + 非流式：3,123 + 100 = 3,223
    const bridge = new GasMeter({ availableNanos: 100_000 });
    bridge.charge(GAS_FORWARD_BASE_NANOS + GAS_SCHEDULE.cpu_bridge);
    expect(settleGauge(bridge)).toBe(3_223);

    // 4. 跨方言桥接 + 流式 + 当日首次 touch（1 行）+ 首次写亲和（WITHOUT ROWID 1 行）：
    //    315 + 558 + 100 + 60 + 1,000 + 1,000 + 2,250 = 5,283
    const fullFirst = new GasMeter({ availableNanos: 10_000 });
    expect(fullFirst.canStart()).toBe(true);
    fullFirst.chargeD1Writes(1); // 亲和 UPSERT 的 meta.rows_written
    fullFirst.charge(GAS_FORWARD_BASE_NANOS + GAS_SCHEDULE.cpu_bridge + GAS_SCHEDULE.cpu_stream);
    fullFirst.chargeD1Writes(1); // consumers.last_used_at 的 meta.rows_written
    expect(settleGauge(fullFirst)).toBe(5_283);
  });

  it('正式计费：余额为 0 在他人上游面前被闸门拒绝；欠费路径只在显式打开时放行，价格不变', () => {
    // 部署常量 ALLOW_OVERDRAFT = false：余额为 0 的账户进不了他人/公共池上游的转发面。
    // 归属钉住之后才是权威判定（选址前不知道这一单走谁的上游，见垫付额度那条用例）。
    const broke = new GasMeter({ availableNanos: 0 });
    broke.pinSelfHosted(false);
    expect(broke.canStart()).toBe(false);

    // 欠费策略仍可显式打开（测试期曾用它跑通冷启动链路），扣费口径不变。
    const overdraft = new GasMeter({ availableNanos: 0, allowOverdraft: true });
    expect(overdraft.canStart()).toBe(true);
    expect(overdraft.canAfford(1_000_000)).toBe(true);
    overdraft.charge(GAS_FORWARD_BASE_NANOS);
    expect(settleGauge(overdraft)).toBe(3_123);
  });

  it('自有上游 Gas 垫付不设额度：自转自免余额条件，他人上游仍按真实余额判定', () => {
    // 余额为 0：选址之前不知道这一单走谁的上游，闸门先放行让选址去问。
    const unknown = new GasMeter({ availableNanos: 0 });
    expect(unknown.canStart()).toBe(true);
    // 选址钉住「他人/公共池」：一分不垫，入口阈值立刻回到 402。
    unknown.pinSelfHosted(false);
    expect(unknown.canStart()).toBe(false);

    // 钉住「自有上游」：Gas 由站点垫付，没有额度这回事——余额为 0、甚至已经很负，照样放行。
    for (const availableNanos of [0, -1_000_000, -1_000_000_000_000]) {
      const own = new GasMeter({ availableNanos });
      own.pinSelfHosted(true);
      expect(own.canStart()).toBe(true);
      expect(own.canAfford(GAS_FORWARD_BASE_NANOS + GAS_SETTLE_NANOS)).toBe(true);
    }
  });

  it('余额低于安全阈值时只许走自有上游（requiresOwnedRoute）', () => {
    // 余额够：别人的上游照常可以接。
    expect(new GasMeter({ availableNanos: 50_000 }).requiresOwnedRoute()).toBe(false);
    // 余额低于安全阈值：只能走自己的上游（Gas 由站点垫付）。
    expect(new GasMeter({ availableNanos: 9_999 }).requiresOwnedRoute()).toBe(true);
    expect(new GasMeter({ availableNanos: -1_000_000 }).requiresOwnedRoute()).toBe(true);
    // 全局允许欠费时不收窄。
    expect(new GasMeter({ availableNanos: 0, allowOverdraft: true }).requiresOwnedRoute()).toBe(false);
  });

  it('约束 1：结算冻结后禁止再追加计费或重复结算，未冻结前禁止读取最终值', () => {
    const gas = new GasMeter({ availableNanos: 50_000 });
    expect(() => gas.finalTotal()).toThrow();

    const total = settleGauge(gas);
    expect(total).toBe(GAS_FLOOR_NANOS);
    expect(gas.isFinalized).toBe(true);

    expect(() => gas.charge(100)).toThrow();
    expect(() => gas.chargeD1Writes(1)).toThrow();
    expect(() => gas.finalizeForSettlement()).toThrow();
  });

  it('约束 2：毛利倍数向上取整，绝不向下截断少收', () => {
    expect(applyGasMargin(2_565, 0)).toBe(2_565);
    // +10%（1,000 bps）：2,565 × 1.1 = 2,821.5 → 2,822
    expect(applyGasMargin(2_565, 1_000)).toBe(2_822);
    // 出现小数时向上取整：1 × 1.0001 = 1.0001 → 2
    expect(applyGasMargin(1, 1)).toBe(2);
    // 通道 B 等比公共摊销：向上取整，消耗 DirectGas 越多承担越多且比例一致
    expect(applyReadSubsidy(3_000, 0)).toBe(3_000);
    expect(applyReadSubsidy(3_000, 1_500)).toBe(3_450);
    expect(applyReadSubsidy(6_000, 1_500)).toBe(6_900);
    expect(applyReadSubsidy(1, 1)).toBe(2);
  });

  it('约束 3：入口安全阈值（闸门 A）与预算检查（闸门 B/C）提前拒绝省费', () => {
    // 这几条验证的是闸门本身：显式传 allowOverdraft = false（与部署常量一致），
    // 闸门逻辑不许因为部署常量的取值而失效。
    const low = new GasMeter({ availableNanos: 9_999, allowOverdraft: false });
    low.pinSelfHosted(false);
    expect(low.canStart()).toBe(false);

    // 即使部署变量把 MIN_BALANCE_NANOS 设得比最低执行 Gas 还低，也会被抬到 GAS_FLOOR_NANOS
    expect(minBalanceNanos({ MIN_BALANCE_NANOS: '500' } as Env)).toBe(GAS_FLOOR_NANOS);
    expect(minBalanceNanos({ MIN_BALANCE_NANOS: '15000' } as Env)).toBe(15_000);
    expect(minBalanceNanos({} as Env)).toBe(DEFAULT_MIN_BALANCE_NANOS);

    // 闸门 C：余额不够覆盖「删模型(3行) + 删亲和(1行) + 二次 CPU + 结算(D1 2行 + AE 1点)」时放弃重试
    const tight = new GasMeter({ availableNanos: 6_000, allowOverdraft: false });
    tight.pinSelfHosted(false);
    tight.chargeD1Writes(D1_ROW_WRITES.consumer_touch); // 315 + 1,000 = 1,315
    const retryEstimate =
      (D1_ROW_WRITES.provider_model_delete + D1_ROW_WRITES.affinity_delete) * GAS_SCHEDULE.d1_row_write +
      GAS_FORWARD_BASE_NANOS +
      GAS_SETTLE_NANOS;
    // 1,315 + 4,000 + 558 + 2,250 = 8,123 > 6,000 → 放弃重试
    expect(tight.canAfford(retryEstimate)).toBe(false);
    // 结算本次第 1 次失败（1,315 + 2,250 = 3,565 <= 6,000）完全付得起
    expect(tight.canAfford(GAS_SETTLE_NANOS)).toBe(true);
  });

  it('consumers.last_used_at 按 UTC 自然日节流：从未用过或跨日才写', () => {
    const dayStart = 20_000 * 86_400; // 某个 UTC 00:00:00
    expect(needsConsumerTouch(null, dayStart)).toBe(true);
    expect(needsConsumerTouch(dayStart, dayStart + 1)).toBe(false);
    expect(needsConsumerTouch(dayStart, dayStart + 86_399)).toBe(false);
    expect(needsConsumerTouch(dayStart, dayStart + 86_400)).toBe(true);
  });
});

describe('D1 WITHOUT ROWID、零额外 Overhead 与集合 diff 验证', () => {
  it('迁移 0022：requests 与 affinities 均为 WITHOUT ROWID 且 0 二级索引，查询直走聚簇主键', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);

    const tables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('requests', 'affinities')")
      .all() as Array<{ name: string; sql: string }>;
    expect(tables).toHaveLength(2);
    for (const table of tables) {
      expect(table.sql.toUpperCase()).toContain('WITHOUT ROWID');
    }

    // 显式二级索引必须为 0（sqlite_autoindex_ 不会在 WITHOUT ROWID 上产生额外二级索引）
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('requests', 'affinities')")
      .all() as Array<{ name: string }>;
    expect(indexes).toEqual([]);

    const reqPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM requests WHERE address = ? AND id < ? ORDER BY id DESC LIMIT 50')
      .all('addr', '019') as Array<{ detail: string }>;
    expect(reqPlan.some((row) => row.detail.includes('USING PRIMARY KEY'))).toBe(true);

    const affPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT provider_id, expires_at FROM affinities WHERE address = ? AND affinity_hash = ?')
      .all('addr', 'hash') as Array<{ detail: string }>;
    expect(affPlan.some((row) => row.detail.includes('USING PRIMARY KEY'))).toBe(true);
  });

  it('鉴权单次 JOIN 读余额与 last_used_at 且 0 D1 写；确认执行时 touchConsumer 才写 1 行', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB } as unknown as Env;

    const address = 'gas-auth-fixture';
    const key = newConsumerKey();
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos, earn_nanos) VALUES (?, ?, ?, ?)').run(
      address,
      1_700_000_000,
      25_000,
      5_000,
    );
    db.prepare(
      'INSERT INTO consumers (id, address, name, key_sha256, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('con_1', address, 'bot', consumerKeyHash(key), 'sk-norm-1…1', 1_700_000_000);

    spy.resetCounts();
    const principal = await principalFromConsumerKey(env, key);
    expect(principal).toEqual({
      address,
      consumerId: 'con_1',
      balanceNanos: 30_000,
      consumerLastUsedAt: null,
      consumerName: 'bot',
      consumerKeyHint: 'sk-norm-1…1',
      consumerCreatedAt: 1_700_000_000,
      // 迁移 0042 的默认策略：同一行 JOIN 读出来，不额外读库。
      enabled: true,
      expiresAt: null,
      budgetNanos: null,
      spentNanos: 0,
      allowOwnProviders: true,
      allowMarket: true,
      maxRateBps: null,
      modelsMode: 'all',
    });
    expect(spy.counts()).toEqual({ reads: 1, writes: 0 });

    await touchConsumer(env, 'con_1');
    expect(spy.counts()).toEqual({ reads: 1, writes: 1 });
    const after = await principalFromConsumerKey(env, key);
    expect(typeof after.consumerLastUsedAt).toBe('number');
  });

  it('选址按真实归属判定：余额为 0 时自转自照常选址，他人上游 402 且 0 写库', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const me = 'gas-owned-route';
    const other = 'gas-external-route';
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(me, 1_700_000_000);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(other, 1_700_000_000);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run('site-pool-owner', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_own_route', me, 'own', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_pool_route', 'site-pool-owner', 'pool', 'https://pool.example.com/v1', 'sk-b…y', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 10000)`,
    ).run('prv_pool_route', 'gpt-4o-mini', 1_700_000_000);
    // 公共池里的他人上游要主机名命中白名单才参与选址。
    db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(
      other,
      'pool.example.com',
      1_700_000_000,
    );

    // 自转自：余额为 0，但垫付额度顶得住，选址必须给出自己那条上游。
    const ownMeter = new GasMeter({ availableNanos: 0 });
    const owned = await resolveProvider(env, me, { source: 'thread-id', value: 'thread-own' }, {
      gas: ownMeter,
      pendingRequiredNanos: GAS_CONSUMER_TOUCH_NANOS + GAS_SETTLE_NANOS,
      abortOnInsufficientBalance: true,
    });
    expect(owned.via).toBe('owned');
    expect(owned.provider.id).toBe('prv_own_route');

    // 同一个余额水平、同样开着垫付额度，但这一单只能走别人的上游：402，且一行都不写。
    const externalMeter = new GasMeter({ availableNanos: 0 });
    spy.resetCounts();
    let caught: unknown;
    try {
      await resolveProvider(env, other, { source: 'thread-id', value: 'thread-pool' }, {
        model: 'gpt-4o-mini',
        gas: externalMeter,
        pendingRequiredNanos: GAS_CONSUMER_TOUCH_NANOS + GAS_SETTLE_NANOS,
        abortOnInsufficientBalance: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(402);
    expect((caught as HttpError).code).toBe('insufficient_balance');
    expect(spy.counts().writes).toBe(0);
  });

  it('亲和不能把余额不足的账户粘在别人的上游上', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = { DB: spyD1(db).DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const me = 'affinity-owned-me';
    const poolOwner = 'affinity-owned-pool';
    for (const address of [me, poolOwner]) {
      db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(address, 1_700_000_000);
    }
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_aff_pool', poolOwner, 'pool', 'https://pool.example.com/v1', 'sk-b…y', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 10000)`,
    ).run('prv_aff_pool', 'gpt-4o-mini', 1_700_000_000);
    db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(me, 'pool.example.com', 1_700_000_000);

    const affinity = { source: 'thread-id', value: 'sticky-thread' } as const;
    // 1. 余额正常、自己还没有上游：这一单落在别人的上游上，并把亲和写回。
    const first = await resolveProvider(env, me, affinity, { model: 'gpt-4o-mini', gas: new GasMeter({ availableNanos: 50_000 }) });
    expect(first.provider.id).toBe('prv_aff_pool');
    expect(first.sticky).toBe(false);

    // 2. 现在给它加一条自己的上游，并把余额降到 0：这一刻它只许走自己的上游，
    //    已经写下的亲和不许再把它粘在池子那条上（那会替用户垫别人的 Token）。
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_aff_own', me, 'own', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 0, 10000)`,
    ).run('prv_aff_own', 'gpt-4o-mini', 1_700_000_000);

    const broke = new GasMeter({ availableNanos: 0 });
    const second = await resolveProvider(env, me, affinity, { model: 'gpt-4o-mini', gas: broke });
    expect(second.provider.id).toBe('prv_aff_own');
    expect(second.via).toBe('owned');
    // 归属钉住了：后面的闸门看得到「自转自」这一次，不会再拿余额把它挡回去。
    expect(broke.canAfford(0)).toBe(true);
  });

  it('ownedOnly：余额不够时不许换到别人的上游，没有自有上游就直接 402', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const env = { DB: spyD1(db).DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const me = 'owned-only-me';
    const poolOwner = 'owned-only-pool-owner';
    const noOwn = 'owned-only-no-provider';
    for (const address of [me, poolOwner, noOwn]) {
      db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(address, 1_700_000_000);
    }
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_stay_own', me, 'own', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_stay_pool', poolOwner, 'pool', 'https://pool.example.com/v1', 'sk-b…y', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 10000)`,
    ).run('prv_stay_pool', 'gpt-4o-mini', 1_700_000_000);
    db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(noOwn, 'pool.example.com', 1_700_000_000);

    // 有自己的上游：收窄到它，哪怕公共池里也有一条能跑的。
    const owned = await resolveProvider(env, me, { source: 'thread-id', value: 'thread-own' }, {
      gas: new GasMeter({ availableNanos: 0 }),
      ownedOnly: true,
      abortOnInsufficientBalance: true,
    });
    expect(owned.provider.id).toBe('prv_stay_own');
    expect(owned.via).toBe('owned');

    // 没有自己的上游：公共池那条不许接（那会替用户垫别人的 Token），直接 402。
    let caught: unknown;
    try {
      await resolveProvider(env, noOwn, { source: 'thread-id', value: 'thread-pool' }, {
        model: 'gpt-4o-mini',
        gas: new GasMeter({ availableNanos: 0 }),
        ownedOnly: true,
        abortOnInsufficientBalance: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(402);
    expect((caught as HttpError).code).toBe('insufficient_balance');
  });

  it('闸门 B：余额不够写亲和 + 后续必经成本时直接 402 中止且 0 行写入 affinities', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const address = 'gas-affinity-gate';
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      address,
      1_700_000_000,
      3_000,
    );
    // 这条上游必须是「别人的」：自转自的 Gas 由站点垫付、不设额度，永远不会在这道闸门被拦下。
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run('gas-pool-owner', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_1', 'gas-pool-owner', 'p1', 'https://pool.example.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, is_public, price_rate_bps) VALUES (?, ?, ?, 1, 10000)`,
    ).run('prv_1', 'gpt-4o-mini', 1_700_000_000);
    db.prepare('INSERT INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)').run(
      address,
      'pool.example.com',
      1_700_000_000,
    );

    // 余额 3,000：虽大于稳态最低 Gas 3,015，但写亲和(1,000) + touch(1,000) + settle(2,000) = 4,420 > 3,000
    const gas = new GasMeter({ availableNanos: 3_000, minBalanceNanos: GAS_FLOOR_NANOS, allowOverdraft: false });
    spy.resetCounts();
    let caught: unknown;
    try {
      await resolveProvider(env, address, { source: 'thread-id', value: 'thread-abc' }, {
        model: 'gpt-4o-mini',
        gas,
        pendingRequiredNanos: GAS_CONSUMER_TOUCH_NANOS + GAS_SETTLE_NANOS,
        abortOnInsufficientBalance: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(402);
    expect((caught as HttpError).code).toBe('insufficient_balance');
    expect(spy.counts().writes).toBe(0);
    const count = (db.prepare('SELECT COUNT(*) AS n FROM affinities').get() as { n: number }).n;
    expect(count).toBe(0);
  });

  it('rememberAffinity 单次 1 行写（不顺手删过期行），forgetAffinity 与 dropProviderModel 准确返回 changes', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const address = 'gas-affinity-without-rowid';
    const now = 1_700_010_000;
    db.prepare(
      'INSERT INTO affinities (address, affinity_hash, provider_id, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(address, 'expired_0', 'prv_1', now - 100, now - 200);

    spy.resetCounts();
    await rememberAffinity(env, address, 'fresh_hash', 'prv_1', now);
    // 严格 1 条写入语句，不顺手扫删旧过期行
    expect(spy.counts()).toEqual({ reads: 0, writes: 1 });
    const count = (db.prepare('SELECT COUNT(*) AS n FROM affinities WHERE address = ?').get(address) as { n: number }).n;
    expect(count).toBe(2);

    db.prepare('INSERT INTO provider_models (provider_id, model, fetched_at) VALUES (?, ?, ?)').run('prv_1', 'gpt-test', now);
    expect(await dropProviderModel(env, 'prv_1', 'gpt-test')).toBe(1);
    expect(await dropProviderModel(env, 'prv_1', 'gpt-test')).toBe(0);
    expect(await forgetAffinity(env, address, 'fresh_hash')).toBe(1);
    expect(await forgetAffinity(env, address, 'fresh_hash')).toBe(0);
  });

  it('dropProviderModels 只删点名的那些：别的行、别的上游一行不动，空输入 0 次写', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB } as unknown as Env;
    const now = 1_700_020_000;

    const insert = db.prepare('INSERT INTO provider_models (provider_id, model, fetched_at) VALUES (?, ?, ?)');
    for (const model of ['m-a', 'm-b', 'm-c']) insert.run('prv_b', model, now);
    // 同名行属于另一条上游：批量删除按 (上游, 名字) 划范围，不该殃及池鱼。
    insert.run('prv_other', 'm-a', now);

    // 勾两个，其中一个点两遍：去重后只删这两行，第三条留着；一条 DELETE 就装得下
    spy.resetCounts();
    expect(await dropProviderModels(env, 'prv_b', ['m-a', 'm-c', 'm-a'])).toEqual(['m-a', 'm-c']);
    expect(spy.counts().writes).toBe(1);

    const left = (id: string): string[] =>
      (db.prepare('SELECT model FROM provider_models WHERE provider_id = ? ORDER BY model').all(id) as Array<{ model: string }>)
        .map((row) => row.model);
    expect(left('prv_b')).toEqual(['m-b']);
    expect(left('prv_other')).toEqual(['m-a']);

    // 一个都不在表里：读一次确认，一行不写（不是「删了 0 行」的写语句）
    spy.resetCounts();
    expect(await dropProviderModels(env, 'prv_b', ['m-a', 'm-c'])).toEqual([]);
    expect(spy.counts()).toEqual({ reads: 1, writes: 0 });

    // 空数组 / 全空名字：连读都不做
    spy.resetCounts();
    expect(await dropProviderModels(env, 'prv_b', [])).toEqual([]);
    expect(await dropProviderModels(env, 'prv_b', ['', ''])).toEqual([]);
    expect(spy.counts()).toEqual({ reads: 0, writes: 0 });

    // 超过一块（MODEL_QUERY_CHUNK = 40）：切块删，一次调用把所有名字都删掉
    const many = Array.from({ length: 45 }, (_, index) => `bulk-${String(index).padStart(2, '0')}`);
    for (const model of many) insert.run('prv_bulk', model, now);
    spy.resetCounts();
    expect((await dropProviderModels(env, 'prv_bulk', many)).length).toBe(45);
    expect(spy.counts().writes).toBe(2); // 40 + 5 两块
    expect(left('prv_bulk')).toEqual([]);
  });

  it('applyProviderModels 只补缺失的行：勾的全是已有的就 0 次 D1 写', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB } as unknown as Env;

    const address = 'model-apply-fixture';
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(address, 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_m', address, 'p', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);

    // 第一次勾三个：三条新行 + 一次 models_fetched_at
    spy.resetCounts();
    const first = await applyProviderModels(env, 'prv_m', [{ id: 'm-a' }, { id: 'm-b' }, { id: 'm-c' }], 1_700_000_100);
    expect(first).toEqual({ added: 3 });
    expect(spy.counts().writes).toBe(2);

    // 再勾同一批：一条都不插，也就不写「拉取于」
    spy.resetCounts();
    const same = await applyProviderModels(env, 'prv_m', [{ id: 'm-c' }, { id: 'm-a' }, { id: 'm-b' }], 1_700_000_200);
    expect(same).toEqual({ added: 0 });
    expect(spy.counts().writes).toBe(0);

    // 上游这次只勾一个全新的名字：只插一行，旧的三行一个不删
    spy.resetCounts();
    const changed = await applyProviderModels(env, 'prv_m', [{ id: 'm-a' }, { id: 'm-d' }], 1_700_000_300);
    expect(changed).toEqual({ added: 1 });
    expect(spy.counts().writes).toBe(2); // 1 行 INSERT + 1 次 models_fetched_at

    const stored = (
      db.prepare('SELECT model, fetched_at FROM provider_models WHERE provider_id = ? ORDER BY model').all('prv_m') as Array<{
        model: string;
        fetched_at: number;
      }>
    );
    expect(stored.map((row) => row.model)).toEqual(['m-a', 'm-b', 'm-c', 'm-d']);
    // 旧行的确认时刻没被这次 apply 改掉
    expect(stored.filter((row) => row.model !== 'm-d').every((row) => row.fetched_at === 1_700_000_100)).toBe(true);
    expect(
      (db.prepare('SELECT models_fetched_at FROM providers WHERE id = ?').get('prv_m') as { models_fetched_at: number })
        .models_fetched_at,
    ).toBe(1_700_000_300);

    // 什么都没勾：一行不写，清单照旧
    spy.resetCounts();
    expect(await applyProviderModels(env, 'prv_m', [], 1_700_000_400)).toEqual({ added: 0 });
    expect(spy.counts().writes).toBe(0);
  });

  it('applyProviderModels 不动已有行：它带着的模态不会被上游这次的说法改写', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB } as unknown as Env;

    const address = 'model-apply-keep-fixture';
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(address, 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      'prv_keep',
      address,
      'p',
      'https://openrouter.ai/api/v1',
      'sk-a…z',
      'sealed',
      'aes-256-gcm',
      'openai-chat',
      1_700_000_000,
    );

    expect(
      await applyProviderModels(
        env,
        'prv_keep',
        [{ id: 'm', modalities: { input: ['text'], output: ['text'] } }],
        1_700_000_100,
      ),
    ).toEqual({ added: 1 });

    // 上游改口说它也能读图：名字已经有了就不再插，那一行的说法与时刻都留着。
    spy.resetCounts();
    const again = await applyProviderModels(
      env,
      'prv_keep',
      [{ id: 'm', modalities: { input: ['text', 'image'], output: ['text'] } }],
      1_700_000_200,
    );
    expect(again).toEqual({ added: 0 });
    expect(spy.counts().writes).toBe(0);

    const stored = db.prepare('SELECT modalities, fetched_at FROM provider_models WHERE provider_id = ?').get('prv_keep') as {
      modalities: string | null;
      fetched_at: number;
    };
    expect(JSON.parse(stored.modalities ?? '{}')).toEqual({ input: ['text'], output: ['text'] });
    expect(stored.fetched_at).toBe(1_700_000_100);
  });

  it('纯读模式（readOnly: true）绝不「读导致写」：命中亲和沿用，未命中不写 affinities', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    const address = 'pure-read-fixture';
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      address,
      1_700_000_000,
      100_000,
    );
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_ro', address, 'p1', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);

    spy.resetCounts();
    const choice = await resolveProvider(env, address, { source: 'thread-id', value: 'thread-readonly' }, {
      readOnly: true,
    });
    expect(choice.provider.id).toBe('prv_ro');
    expect(choice.sticky).toBe(false);
    expect(spy.counts().writes).toBe(0);
    const rows = (db.prepare('SELECT COUNT(*) AS n FROM affinities').get() as { n: number }).n;
    expect(rows).toBe(0);
  });

  it('亲和命中快路径（pinnedProvider）：在最新表结构下不报缺列、仅 2 次读命中，并在搜索/图像能力不匹配时正确回落', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const spy = spyD1(db);
    const env = { DB: spy.DB, AFFINITY_TTL_SECONDS: '3600' } as unknown as Env;

    // 迁移 0031 补齐 0030 重建 providers 后丢失的两条选址覆盖索引。
    const providerIndexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'providers'")
      .all() as { name: string }[];
    const indexNames = new Set(providerIndexes.map((row) => row.name));
    expect(indexNames.has('providers_serving_address')).toBe(true);
    expect(indexNames.has('providers_serving_pool')).toBe(false);

    const address = 'affinity-fastpath-fixture';
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      address,
      1_700_000_000,
      1_000_000,
    );
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_chat', address, 'chat', 'https://api.openai.com/v1', 'sk-a…z', 'sealed', 'aes-256-gcm', 'openai-chat', 1_700_000_000);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run('prv_ds', address, 'ds', 'https://api.deepseek.com', 'sk-b…z', 'sealed', 'aes-256-gcm', 'deepseek', 1_700_000_001);
    db.prepare(
      `INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      'prv_oauth',
      address,
      'oauth',
      'https://chatgpt.com/backend-api/codex',
      'acc_test',
      'sealed',
      'aes-256-gcm',
      'openai-oauth',
      1_700_000_002,
    );
    // 让 prv_chat 明确只服务 gpt-4o-mini，确保首次请求钉住它。
    db.prepare('UPDATE providers SET models_fetched_at = ? WHERE id IN (?, ?, ?)').run(
      1_700_000_010,
      'prv_chat',
      'prv_ds',
      'prv_oauth',
    );
    db.prepare('INSERT INTO provider_models (provider_id, model, fetched_at) VALUES (?, ?, ?)').run(
      'prv_chat',
      'gpt-4o-mini',
      1_700_000_010,
    );

    const key = { source: 'thread-id' as const, value: 'thread-fastpath-1' };

    // 第 1 次请求：未命中亲和，写入 affinities 钉住 prv_chat。
    const first = await resolveProvider(env, address, key, { model: 'gpt-4o-mini' });
    expect(first.provider.id).toBe('prv_chat');
    expect(first.sticky).toBe(false);

    // 第 2 次请求：命中亲和快路径（pinnedProvider），不应再扫全表，也不应报缺 last_nonce 列。
    spy.resetCounts();
    const second = await resolveProvider(env, address, key, { model: 'gpt-4o-mini' });
    expect(second.provider.id).toBe('prv_chat');
    expect(second.sticky).toBe(true);
    expect(second.via).toBe('owned');
    expect(spy.counts().reads).toBe(2); // 1 次 affinities + 1 次 pinnedProvider
    expect(spy.counts().writes).toBe(0);

    // 同一会话发起 deepseek 搜索请求：快路径必须识别 prv_chat 不会搜索，回落选出 prv_ds。
    const searchChoice = await resolveProvider(env, address, key, { search: 'deepseek-search', readOnly: true });
    expect(searchChoice.provider.id).toBe('prv_ds');

    // 同一会话发起图像请求：快路径必须识别 prv_chat 不会出图，回落选出 prv_oauth。
    const imageChoice = await resolveProvider(env, address, key, {
      readOnly: true,
      image: {
        model: 'gpt-image-1.5',
        prompt: 'a circle',
        size: 'auto',
        quality: 'auto',
        background: 'auto',
        outputFormat: 'png',
        outputCompression: 100,
        moderation: 'auto',
        referenceImages: [],
      },
    });
    expect(imageChoice.provider.id).toBe('prv_oauth');
  });
});
