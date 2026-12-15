import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../src/env';
import {
  availableNanos,
  chargeSettlement,
  totalSpendNanos,
  type PrincipalCounters,
  type RequestRecord,
} from '../src/store';
import { createUserWithdrawal } from '../src/vault';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-concurrent';
const BOB = 'bob-concurrent-upstream';
const RECIPIENT = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

/**
 * 跑真 SQLite 的 D1 适配器，**并模拟 D1 的单写者语义**：
 * `batch` 串成一条队列（同一时刻只有一个事务在跑），批内 `BEGIN IMMEDIATE ... COMMIT`。
 *
 * 没有这条队列，`Promise.all` 里的第二个 batch 会在第一个事务还开着的时候再开一个，
 * 那是「测试库允许多写者」的假象，不是 D1 的真实行为。
 */
function d1(db: DatabaseSync): Env['DB'] {
  type Bound = {
    all?: () => Promise<{ results: unknown[] }>;
    run?: () => Promise<unknown>;
    first?: <T>() => Promise<T | null>;
  };
  const written = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n);
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const make = (sql: string, params: (string | number | null)[]): Bound => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const results = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      return { results, meta: { rows_read: 0, rows_written: isWrite ? written() : 0 } };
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
    batch(statements: Bound[]) {
      return exclusive(async () => {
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
      });
    },
  } as unknown as Env['DB'];
}

function env(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    MIN_BALANCE_NANOS: '10000',
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: '',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    BASEVAULT_URL: 'https://vault.test',
    BASEVAULT_API_KEY: 'bv_test_key',
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
  } as unknown as Env;
}


function mockBaseVaultFetch(): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const id = String(body.id ?? "wd-mock");
    const wid = "0x" + Buffer.from(id).toString("hex").padEnd(64, "0").slice(0, 64);
    const withdrawal = {
      id,
      kind: "user",
      withdraw_id_hex: wid,
      rail: body.rail ?? "base-usdc",
      mode: body.mode ?? "self",
      recipient: body.recipient ?? RECIPIENT,
      amount_usdc_raw: Number(body.amount_usdc_raw ?? 0),
      voucher_sig: "0x" + "cd".repeat(65),
      status: body.mode === "self" ? "self_claim" : "pending",
      tx_hash: null,
      last_error: null,
      cctp_salt_hex: null,
      cctp_dest_domain: null,
      cctp_max_fee_raw: null,
      cctp_min_finality: null,
      cctp_hook_data: null,
      cctp_dest_tx_hash: null,
      cctp_forward_state: null,
      created_at: 1_700_000_200,
      updated_at: 1_700_000_200,
      voucher: {
        chain_id: 8453,
        vault_address: "0x1111111111111111111111111111111111111111",
        usdc_address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        withdraw_id: wid,
        recipient: body.recipient ?? RECIPIENT,
        amount_usdc_raw: String(body.amount_usdc_raw ?? 0),
        signature: "0x" + "cd".repeat(65),
      },
    };
    return new Response(JSON.stringify({ idempotent_replay: false, withdrawal }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function seedAccount(db: DatabaseSync, address: string, rechargeNanos: number): void {
  db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
    address,
    1_700_000_000,
    rechargeNanos,
  );
}

function countersOf(db: DatabaseSync, address: string): PrincipalCounters {
  return db
    .prepare(
      'SELECT recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos FROM principals WHERE address = ?',
    )
    .get(address) as PrincipalCounters;
}

let sequence = 0;

function record(gasFeeNanos: number, tokenNanos: number, providerUser: string): RequestRecord {
  sequence += 1;
  return {
    requestId: `01930000-0000-7000-8000-${String(sequence).padStart(12, '0')}`,
    address: ALICE,
    providerId: 'prv_concurrent',
    providerUser,
    consumerUser: ALICE,
    consumerId: 'con_concurrent',
    baseUrl: 'https://api.example.com/v1',
    model: 'fixture-model',
    status: 'ok',
    statusCode: 200,
    latencyMs: 1,
    firstTokenMs: null,
    inputTokens: 100,
    cachedTokens: 0,
    outputTokens: 50,
    audioMs: 0,
    audioCharacters: 0,
    imageCount: 0,
    imagePixels: 0,
    gasFeeNanos,
    priceRateBps: 10_000,
    tokenNanos,
    feeNanos: 0,
    unbilledNanos: 0,
    at: 1_700_000_100 + sequence,
  };
}

/** 并发跑一批任务：任何一笔返回「未收」都说明还留着「冲突三次就丢账」那条路。 */
async function allSettled<T>(tasks: Promise<T>[]): Promise<T[]> {
  return Promise.all(tasks);
}

describe('扣款与提现的并发不变量（原子 SQL，不再有 3 次乐观锁上限）', () => {
  it('同一账户 24 笔并发扣款：一笔都不丢，账面严格等于逐笔相加', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const gasFee = 3_400;
    const tokenFee = 1_200;
    seedAccount(db, ALICE, 24 * (gasFee + tokenFee));
    seedAccount(db, BOB, 0);
    const envs = env(db);

    const charges = await allSettled(
      Array.from({ length: 24 }, () => chargeSettlement(envs, record(gasFee, tokenFee, BOB), false)),
    );

    // 高并发下没有任何一笔掉进「collected: false」。
    expect(charges.filter((charge) => !charge.collected)).toEqual([]);
    for (const charge of charges) {
      expect(charge.gasBilledNanos).toBe(gasFee);
      expect(charge.tokenBilledNanos).toBe(tokenFee);
      expect(charge.rowsWritten).toBeGreaterThanOrEqual(1);
    }

    const alice = countersOf(db, ALICE);
    const bob = countersOf(db, BOB);
    expect(alice.gas_spend_nanos).toBe(24 * gasFee);
    expect(alice.token_spend_nanos).toBe(24 * tokenFee);
    expect(bob.earn_nanos).toBe(24 * tokenFee);
    expect(availableNanos(alice)).toBe(0);
    // 全站守恒：充进去的 − 还在账上的 = 站点实收 Gas；Token 价值一分不少地停在 Bob 的账上。
    expect(availableNanos(alice) + availableNanos(bob)).toBe(24 * tokenFee);
    expect(24 * (gasFee + tokenFee) - (availableNanos(alice) + availableNanos(bob))).toBe(24 * gasFee);
    expect(totalSpendNanos(alice)).toBe(24 * (gasFee + tokenFee));
  });

  it('余额只够一部分时并发扣款：总扣费不超过余额，余额永不透支、总账守恒', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const recharge = 25_000;
    const gasFee = 2_000;
    const tokenFee = 3_000;
    seedAccount(db, ALICE, recharge);
    seedAccount(db, BOB, 0);
    const envs = env(db);

    const charges = await allSettled(
      Array.from({ length: 24 }, () => chargeSettlement(envs, record(gasFee, tokenFee, BOB), false)),
    );

    expect(charges.filter((charge) => !charge.collected)).toEqual([]);
    const gasBilled = charges.reduce((sum, charge) => sum + charge.gasBilledNanos, 0);
    const tokenBilled = charges.reduce((sum, charge) => sum + charge.tokenBilledNanos, 0);
    // 先扣 Gas 再扣 Token：每一笔都不越过余额，合计正好把余额扣干净。
    expect(gasBilled + tokenBilled).toBe(recharge);
    // 余额只够 5 笔：前 5 笔各扣 2,000 Gas + 3,000 Token 正好把 25,000 扣干净，后 19 笔一纳都扣不到。
    expect(gasBilled).toBe(5 * gasFee);
    expect(tokenBilled).toBe(5 * tokenFee);
    // 单笔截断仍然守得住：Gas 不会超过该扣的，余额不会变成负数。
    for (const charge of charges) {
      expect(charge.gasBilledNanos).toBeLessThanOrEqual(gasFee);
      expect(charge.tokenBilledNanos).toBeLessThanOrEqual(tokenFee);
      expect(charge.balanceNanos).toBeGreaterThanOrEqual(0);
    }

    const alice = countersOf(db, ALICE);
    const bob = countersOf(db, BOB);
    expect(alice.gas_spend_nanos).toBe(gasBilled);
    expect(alice.token_spend_nanos).toBe(tokenBilled);
    expect(availableNanos(alice)).toBe(0);
    // 一分钱都没有凭空增发：上游拿到的正好是消费方真被扣到的 Token 费。
    expect(bob.earn_nanos).toBe(tokenBilled);
    expect(totalSpendNanos(alice)).toBe(recharge);
  });

  it('并发提现：余额只够两笔时正好两笔成功，其余 402，账面不透支', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const amount = 10_000_000;
    seedAccount(db, ALICE, 2 * amount + 5_000_000);
    const envs = env(db);

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        createUserWithdrawal(envs, ALICE, { recipient: RECIPIENT, amount_nanos: amount, mode: 'self' }, { fetcher: mockBaseVaultFetch() }),
      ),
    );

    const ok = results.filter((result) => result.status === 'fulfilled');
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(ok).toHaveLength(2);
    expect(failed).toHaveLength(6);
    for (const failure of failed) {
      expect(failure.reason).toMatchObject({ status: 402, code: 'insufficient_balance' });
    }

    const alice = countersOf(db, ALICE);
    expect(alice.withdraw_nanos).toBe(2 * amount);
    expect(availableNanos(alice)).toBe(5_000_000);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM withdrawals WHERE address = ?').get(ALICE) as { n: number };
    expect(rows.n).toBe(2);
  });

  it('推理扣款与提现交错并发：互不挤失败，各自记账，余额不越界', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const gasFee = 3_400;
    const tokenFee = 1_200;
    const withdrawal = 10_000_000;
    const recharge = 200_000_000;
    seedAccount(db, ALICE, recharge);
    seedAccount(db, BOB, 0);
    const envs = env(db);

    const results = await Promise.all([
      ...Array.from({ length: 10 }, () => chargeSettlement(envs, record(gasFee, tokenFee, BOB), false)),
      ...Array.from({ length: 4 }, () =>
        createUserWithdrawal(envs, ALICE, { recipient: RECIPIENT, amount_nanos: withdrawal, mode: 'self' }, { fetcher: mockBaseVaultFetch() }),
      ),
    ]);

    const charges = results.slice(0, 10) as Awaited<ReturnType<typeof chargeSettlement>>[];
    expect(charges.filter((charge) => !charge.collected)).toEqual([]);
    expect(results.slice(10)).toHaveLength(4);

    const alice = countersOf(db, ALICE);
    const bob = countersOf(db, BOB);
    expect(alice.gas_spend_nanos).toBe(10 * gasFee);
    expect(alice.token_spend_nanos).toBe(10 * tokenFee);
    expect(alice.withdraw_nanos).toBe(4 * withdrawal);
    expect(bob.earn_nanos).toBe(10 * tokenFee);
    expect(availableNanos(alice)).toBe(recharge - 10 * (gasFee + tokenFee) - 4 * withdrawal);
    expect(availableNanos(alice)).toBeGreaterThan(0);
  });
});
