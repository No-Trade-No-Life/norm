import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import type { Env } from '../src/env';
import app from '../src/index';
import { sha256Hex, signingMessage } from '../src/crypto';
import { base58, nowSeconds } from '../src/ids';
import {
  BASE_USDC_RAIL,
  RELAY_FEE_NANOS,
  createGasWithdrawal,
  createUserWithdrawal,
  getReserveSnapshot,
  normalizeEvmAddress,
  refreshUserWithdrawal,
  syncAllDeposits,
  tickBaseVaultRelayer,
  watermarkRailKey,
} from '../src/vault';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const RECIPIENT = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const TREASURY_RECIPIENT = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const MOCK_VAULT_ADDR = '0x1111111111111111111111111111111111111111';
const MOCK_ROUTER_ADDR = '0x2222222222222222222222222222222222222222';
const MOCK_CCTP_ADDR = '0x3333333333333333333333333333333333333333';
const MOCK_COLD_ADDR = '0x056fcd786E381d6bb883C2DCd93f09851981FCA3';
const MOCK_AUTH_ADDR = '0xfD1f0484efEc76236b9DD457876381b6C94B183E';
const MOCK_DEPOSIT_ADDR = '0x4444444444444444444444444444444444444444';

function makeIdentity(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = ed25519.getPublicKey(priv);
  return { priv, pub, address: base58.encode(pub) };
}

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function d1(db: DatabaseSync): Env['DB'] {
  type Bound = {
    first: <T>() => Promise<T | null>;
    all: <T>() => Promise<{ results: T[]; meta: { changes: number; rows_written: number; rows_read: number } }>;
    run: () => Promise<{ success: true; meta: { changes: number; rows_written: number; rows_read: number } }>;
  };
  function makeStmt(sql: string, params: (string | number | null)[]): Bound {
    return {
      async first<T>() {
        return ((db.prepare(sql).get(...params) as T | undefined) ?? null);
      },
      async all<T>() {
        const results = db.prepare(sql).all(...params) as T[];
        return { results, meta: { changes: 0, rows_written: 0, rows_read: results.length } };
      },
      async run() {
        const res = db.prepare(sql).run(...params);
        const changes = Number(res.changes ?? 0);
        return { success: true, meta: { changes, rows_written: changes, rows_read: 0 } };
      },
    };
  }
  return {
    prepare(sql: string) {
      return {
        ...makeStmt(sql, []),
        bind(...params: (string | number | null)[]) {
          return makeStmt(sql, params);
        },
      };
    },
    async batch(statements: Bound[]) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const stmt of statements) out.push(await stmt.run());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as Env['DB'];
}

async function signedHeaders(identity: ReturnType<typeof makeIdentity>, method: string, path: string, body = ''): Promise<Record<string, string>> {
  const timestamp = String(nowSeconds());
  const msg = signingMessage({
    method,
    path: path.split('?')[0]!,
    timestamp,
    bodySha256Hex: await sha256Hex(new TextEncoder().encode(body)),
  });
  const sig = base58.encode(ed25519.sign(msg, identity.priv));
  return {
    'X-Norm-Address': identity.address,
    'X-Norm-Timestamp': timestamp,
    'X-Norm-Signature': sig,
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  };
}

function baseEnv(db: DatabaseSync, overrides: Partial<Env> = {}): Env {
  return {
    DB: d1(db),
    ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: '',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    BASEVAULT_URL: 'https://norm-vault.test',
    BASEVAULT_API_KEY: 'bv_test_secret',
    GAS_TREASURY_ADDRESSES: '',
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
    ...overrides,
  };
}

type MockBaseVaultState = {
  baseCumulative: number;
  arbCumulative: number;
  failNextCreateWithdrawal: boolean;
  tickCount: number;
  withdrawals: Map<string, Record<string, unknown>>;
};

function createMockBaseVault(state: MockBaseVaultState): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

    if (method === 'GET' && url.pathname === '/api/v1/health') {
      return json({
        ok: true,
        enabled: true,
        chain_id: 8453,
        withdraw_signing_enabled: true,
        relay_enabled: true,
        cctp_enabled: true,
        hot_cold_cap_enabled: true,
        timestamp: nowSeconds(),
      });
    }

    if (method === 'GET' && url.pathname === '/api/v1/rails') {
      return json({
        deposit_rails: [
          {
            rail: 'base-usdc',
            name: 'Base',
            short_name: 'Base',
            chain_id: 8453,
            cctp_domain: 6,
            usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            explorer_url: 'https://basescan.org',
            is_base: true,
          },
          {
            rail: 'arb-usdc',
            name: 'Arbitrum One',
            short_name: 'Arbitrum',
            chain_id: 42161,
            cctp_domain: 3,
            usdc_address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            explorer_url: 'https://arbiscan.io',
            is_base: false,
          },
        ],
        withdrawal_rails: [
          {
            rail: 'base-usdc',
            name: 'Base',
            short_name: 'Base',
            chain_id: 8453,
            cctp_domain: 6,
            usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            explorer_url: 'https://basescan.org',
            is_cctp: false,
            enabled: true,
            estimated_seconds: 5,
          },
          {
            rail: 'arb-usdc',
            name: 'Arbitrum One',
            short_name: 'Arbitrum',
            chain_id: 42161,
            cctp_domain: 3,
            usdc_address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            explorer_url: 'https://arbiscan.io',
            is_cctp: true,
            enabled: true,
            estimated_seconds: 20,
          },
        ],
      });
    }

    if (method === 'GET' && url.pathname === '/api/v1/reserve') {
      return json({
        enabled: true,
        chain_id: 8453,
        usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        vault_address: MOCK_VAULT_ADDR,
        deposit_router_address: MOCK_ROUTER_ADDR,
        deposit_sweeper_init_code_hash: '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a',
        signer_address: '0x5555555555555555555555555555555555555555',
        authority_address: MOCK_AUTH_ADDR,
        explorer_url: 'https://basescan.org',
        withdraw_signing_enabled: true,
        relay_enabled: true,
        cctp_enabled: true,
        cctp_router_address: MOCK_CCTP_ADDR,
        cctp_token_messenger_address: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
        hot_cold_cap_enabled: true,
        cold_treasury_address: MOCK_COLD_ADDR,
        hot_float_max_raw: 500_000_000,
        hot_float_target_raw: 250_000_000,
        deposit_rails: [],
        withdrawal_rails: [],
        reserve: {
          total_observed_deposits_raw: state.baseCumulative + state.arbCumulative,
          total_issued_withdrawals_raw: 0,
          total_rebalanced_to_cold_raw: 0,
          expected_onchain_usdc_raw: state.baseCumulative + state.arbCumulative,
          total_unswept_usdc_raw: state.arbCumulative,
          base_unswept_usdc_raw: 0,
          in_flight_cctp_usdc_raw: 0,
          tracked_slot_rails: 2,
        },
        onchain: {
          vault_usdc_raw: String(state.baseCumulative),
          cold_usdc_raw: '100000000',
          hot_exposure_raw: String(state.baseCumulative),
          total_onchain_usdc_raw: String(state.baseCumulative + state.arbCumulative + 100_000_000),
          delta_vs_expected_raw: '100000000',
          signer_address: '0x5555555555555555555555555555555555555555',
          authority_address: MOCK_AUTH_ADDR,
          checked_at: nowSeconds(),
        },
        recent_cctp_sweeps: [],
      });
    }

    if (method === 'GET' && url.pathname === '/api/v1/cctp/quote') {
      const rail = url.searchParams.get('rail') ?? '';
      const amount = Number(url.searchParams.get('amount_usdc_raw') ?? '0');
      if (rail !== 'arb-usdc') {
        return json({ error: { code: 'invalid_rail', message: 'unsupported rail' } }, 400);
      }
      if (amount < 200_000) {
        return json({ error: { code: 'amount_below_cctp_fee', message: 'amount too small for CCTP' } }, 400);
      }
      return json({
        rail,
        destination_domain: 3,
        amount_usdc_raw: amount,
        protocol_fee_bps: 1,
        protocol_fee_usdc_raw: 1_000,
        forward_fee_usdc_raw: 50_000,
        estimated_cctp_fee_usdc_raw: 51_000,
        max_fee_usdc_raw: 70_000,
        min_finality_threshold: 1000,
        estimated_receive_usdc_raw: amount - 51_000,
        min_receive_usdc_raw: amount - 70_000,
        estimated_seconds: 20,
      });
    }

    if (auth !== 'Bearer bv_test_secret') {
      return json({ error: { code: 'unauthorized', message: 'bad api key' } }, 401);
    }

    if (method === 'GET' && url.pathname.startsWith('/api/v1/deposits/')) {
      const slotId = decodeURIComponent(url.pathname.slice('/api/v1/deposits/'.length));
      return json({
        slot_id: slotId,
        slot_hex: '0x' + '11'.repeat(32),
        deposit_address: MOCK_DEPOSIT_ADDR,
        deposit_router_address: MOCK_ROUTER_ADDR,
        sweeper_init_code_hash: '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a',
        total_observed_cumulative_raw: state.baseCumulative + state.arbCumulative,
        total_unswept_usdc_raw: state.arbCumulative,
        rails: [
          {
            rail: 'base-usdc',
            name: 'Base',
            short_name: 'Base',
            chain_id: 8453,
            cctp_domain: 6,
            usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            explorer_url: 'https://basescan.org',
            is_base: true,
            observed_cumulative_raw: state.baseCumulative,
            unswept_usdc_raw: 0,
            updated_at: nowSeconds(),
          },
          {
            rail: 'arb-usdc',
            name: 'Arbitrum One',
            short_name: 'Arbitrum',
            chain_id: 42161,
            cctp_domain: 3,
            usdc_address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            explorer_url: 'https://arbiscan.io',
            is_base: false,
            observed_cumulative_raw: state.arbCumulative,
            unswept_usdc_raw: state.arbCumulative,
            updated_at: nowSeconds(),
          },
        ],
      });
    }

    if (method === 'POST' && url.pathname.endsWith('/sync') && url.pathname.startsWith('/api/v1/deposits/')) {
      const slotId = decodeURIComponent(url.pathname.slice('/api/v1/deposits/'.length, -'/sync'.length));
      return json({
        slot_id: slotId,
        slot_hex: '0x' + '11'.repeat(32),
        deposit_address: MOCK_DEPOSIT_ADDR,
        total_cumulative_usdc_raw: state.baseCumulative + state.arbCumulative,
        total_swept_usdc_raw: state.baseCumulative,
        total_unswept_usdc_raw: state.arbCumulative,
        total_observed_delta_raw: state.baseCumulative + state.arbCumulative,
        rails: [
          {
            rail: 'base-usdc',
            name: 'Base',
            short_name: 'Base',
            chain_id: 8453,
            cctp_domain: 6,
            usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            explorer_url: 'https://basescan.org',
            is_base: true,
            swept_usdc_raw: state.baseCumulative,
            unswept_usdc_raw: 0,
            cumulative_usdc_raw: state.baseCumulative,
            previous_observed_raw: 0,
            observed_delta_raw: state.baseCumulative,
            should_trigger_sweep: false,
            error: null,
          },
          {
            rail: 'arb-usdc',
            name: 'Arbitrum One',
            short_name: 'Arbitrum',
            chain_id: 42161,
            cctp_domain: 3,
            usdc_address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            explorer_url: 'https://arbiscan.io',
            is_base: false,
            swept_usdc_raw: 0,
            unswept_usdc_raw: state.arbCumulative,
            cumulative_usdc_raw: state.arbCumulative,
            previous_observed_raw: 0,
            observed_delta_raw: state.arbCumulative,
            should_trigger_sweep: false,
            error: null,
          },
        ],
        sweep_rails: [],
      });
    }

    if (method === 'POST' && url.pathname === '/api/v1/withdrawals') {
      if (state.failNextCreateWithdrawal) {
        state.failNextCreateWithdrawal = false;
        return json({ error: { code: 'internal_error', message: 'simulated transient outage' } }, 502);
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id: string;
        rail: string;
        mode: 'relay' | 'self';
        recipient: string;
        amount_usdc_raw: number;
      };
      const existing = state.withdrawals.get(body.id);
      if (existing) {
        return json({ idempotent_replay: true, withdrawal: existing }, 200);
      }
      const isCctp = body.rail !== BASE_USDC_RAIL;
      const now = nowSeconds();
      const wid = "0x" + Buffer.from(body.id).toString("hex").padEnd(64, "0").slice(0, 64);
      const record = {
        id: body.id,
        kind: 'user',
        withdraw_id_hex: wid,
        rail: body.rail,
        mode: body.mode,
        recipient: body.recipient,
        amount_usdc_raw: body.amount_usdc_raw,
        voucher_sig: '0x' + 'bb'.repeat(65),
        status: body.mode === 'self' ? 'self_claim' : 'submitted',
        tx_hash: body.mode === 'relay' ? '0x' + 'cc'.repeat(32) : null,
        last_error: null,
        cctp_salt_hex: isCctp ? '0x' + 'dd'.repeat(32) : null,
        cctp_dest_domain: isCctp ? 3 : null,
        cctp_max_fee_raw: isCctp ? 70_000 : null,
        cctp_min_finality: isCctp ? 1000 : null,
        cctp_hook_data: isCctp ? '0x636374702d666f72776172640000000000000000000000000000000000000000' : null,
        cctp_dest_tx_hash: null,
        cctp_forward_state: isCctp && body.mode === 'relay' ? 'PENDING' : null,
        created_at: now,
        updated_at: now,
        voucher: {
          chain_id: 8453,
          vault_address: MOCK_VAULT_ADDR,
          usdc_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          withdraw_id: wid,
          recipient: body.recipient,
          amount_usdc_raw: String(body.amount_usdc_raw),
          signature: '0x' + 'bb'.repeat(65),
          ...(isCctp
            ? {
                cctp: {
                  router_address: MOCK_CCTP_ADDR,
                  token_messenger_address: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
                  salt: '0x' + 'dd'.repeat(32),
                  destination_domain: 3,
                  mint_recipient: '0x000000000000000000000000' + body.recipient.slice(2).toLowerCase(),
                  max_fee_usdc_raw: '70000',
                  min_finality_threshold: 1000,
                  hook_data: '0x636374702d666f72776172640000000000000000000000000000000000000000',
                },
              }
            : {}),
        },
      };
      state.withdrawals.set(body.id, record);
      return json({ idempotent_replay: false, withdrawal: record }, 201);
    }

    if (method === 'POST' && url.pathname.endsWith('/refresh') && url.pathname.startsWith('/api/v1/withdrawals/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/v1/withdrawals/'.length, -'/refresh'.length));
      const existing = state.withdrawals.get(id);
      if (!existing) return json({ error: { code: 'not_found', message: 'missing' } }, 404);
      existing.status = 'confirmed';
      if (existing.cctp_dest_domain !== null) {
        existing.cctp_forward_state = 'CONFIRMED';
        existing.cctp_dest_tx_hash = '0x' + 'ee'.repeat(32);
      }
      return json({ withdrawal: existing }, 200);
    }

    if (method === 'POST' && url.pathname === '/api/v1/relayer/tick') {
      state.tickCount += 1;
      return json({ withdrawals_processed: 0, sweeps_processed: 0, pending_withdrawals: 0, pending_sweeps: 0 });
    }

    return json({ error: { code: 'not_found', message: `unhandled ${method} ${url.pathname}` } }, 404);
  }) as typeof fetch;
}

describe('Norm BaseVault 结算迁移适配层', () => {
  it('EIP-55 地址校验接受合法大小写并拒绝错误校验和与非法长度', () => {
    expect(normalizeEvmAddress(RECIPIENT)).toBe(RECIPIENT);
    expect(normalizeEvmAddress(RECIPIENT.toLowerCase())).toBe(RECIPIENT);
    expect(normalizeEvmAddress('0x90f79bf6EB2c4f870365E785982E1f101E93b906')).toBeNull();
    expect(normalizeEvmAddress('0x1234')).toBeNull();
  });

  it('未配置 BASEVAULT_URL 时优雅降级：公开验资 enabled=false，写接口返 503', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(1);
    const env = baseEnv(db, { BASEVAULT_URL: '', BASEVAULT_API_KEY: '' });

    const reserveRes = await app.request('http://norm.test/api/v1/funds/reserve', undefined, env);
    expect(reserveRes.status).toBe(200);
    const reserveJson = (await reserveRes.json()) as { enabled: boolean; vault_address: string | null };
    expect(reserveJson.enabled).toBe(false);
    expect(reserveJson.vault_address).toBeNull();

    const syncRes = await app.request(
      'http://norm.test/api/v1/funds/sync',
      { method: 'POST', headers: await signedHeaders(alice, 'POST', '/api/v1/funds/sync') },
      env,
    );
    expect(syncRes.status).toBe(503);
  });

  it('多链水表同步：bv:<rail> 与历史水表完全隔离且重复同步幂等不重记', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(2);
    const now = nowSeconds();
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      now,
      50_000_000_000,
    );
    // 模拟历史旧 NormVault/NormDepositRouter 水表行（不应与新 bv:* 冲突）
    db.prepare(
      'INSERT INTO deposit_watermarks (address, rail, synced_usdc_raw, unswept_usdc_raw, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(alice.address, 'evm-base-usdc', 50_000_000, 0, now);

    const state: MockBaseVaultState = {
      baseCumulative: 10_000_000, // $10 on Base
      arbCumulative: 2_500_000, // $2.50 on Arbitrum
      failNextCreateWithdrawal: false,
      tickCount: 0,
      withdrawals: new Map(),
    };
    const fetcher = createMockBaseVault(state);
    const env = baseEnv(db);

    const first = await syncAllDeposits(env, alice.address, { fetcher });
    expect(first.credited_nanos).toBe(12_500_000_000);
    expect(first.balance_nanos).toBe(62_500_000_000);
    expect(first.deposit_address).toBe(MOCK_DEPOSIT_ADDR);

    // 确认新水表写在 bv:base-usdc 与 bv:arb-usdc，历史行未被改动
    const wmRows = db
      .prepare('SELECT rail, synced_usdc_raw FROM deposit_watermarks WHERE address = ? ORDER BY rail')
      .all(alice.address) as Array<{ rail: string; synced_usdc_raw: number }>;
    expect(wmRows).toEqual([
      { rail: watermarkRailKey('arb-usdc'), synced_usdc_raw: 2_500_000 },
      { rail: watermarkRailKey('base-usdc'), synced_usdc_raw: 10_000_000 },
      { rail: 'evm-base-usdc', synced_usdc_raw: 50_000_000 },
    ]);

    // 再次同步幂等：credited_nanos = 0
    const second = await syncAllDeposits(env, alice.address, { fetcher });
    expect(second.credited_nanos).toBe(0);
    expect(second.balance_nanos).toBe(62_500_000_000);
  });

  it('提现全流程 + 跨服务瞬时故障按原 id 幂等补签恢复 + CCTP 跨链推进确认', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(3);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      nowSeconds(),
      20_000_000_000, // $20
    );

    const state: MockBaseVaultState = {
      baseCumulative: 20_000_000,
      arbCumulative: 0,
      failNextCreateWithdrawal: true,
      tickCount: 0,
      withdrawals: new Map(),
    };
    const fetcher = createMockBaseVault(state);
    const env = baseEnv(db);

    // 1. 首次发 Base 代发提现遭遇 BaseVault 瞬时 502：本地已扣账落单并标记待补签
    await expect(
      createUserWithdrawal(
        env,
        alice.address,
        { rail: 'base-usdc', recipient: RECIPIENT, amount_nanos: 5_000_000_000, mode: 'relay' },
        { fetcher },
      ),
    ).rejects.toMatchObject({ status: 502 });

    const pendingRow = db
      .prepare('SELECT id, voucher_sig, last_error FROM withdrawals WHERE address = ?')
      .get(alice.address) as { id: string; voucher_sig: string; last_error: string };
    expect(pendingRow.voucher_sig).toBe('');
    expect(pendingRow.last_error).toContain('待补签');

    // 2. 调用 refreshUserWithdrawal：用同一 id 幂等重放成功拿到支票，绝不重复扣款
    const recovered = await refreshUserWithdrawal(env, alice.address, pendingRow.id, { fetcher });
    expect(recovered.withdrawal.status).toBe('submitted');
    expect(recovered.withdrawal.voucher_sig).toBe('0x' + 'bb'.repeat(65));
    expect(recovered.voucher.vault_address).toBe(MOCK_VAULT_ADDR);

    // 3. 再刷新一次收敛为 confirmed
    const confirmed = await refreshUserWithdrawal(env, alice.address, pendingRow.id, { fetcher });
    expect(confirmed.withdrawal.status).toBe('confirmed');

    // 4. 发起一笔 Arbitrum CCTP 跨链提现（先报价预检，再扣账广播并推进到 CONFIRMED）
    const cctp = await createUserWithdrawal(
      env,
      alice.address,
      { rail: 'arb-usdc', recipient: RECIPIENT, amount_nanos: 3_000_000_000, mode: 'relay' },
      { fetcher },
    );
    expect(cctp.withdrawal.cctp_dest_domain).toBe(3);
    expect(cctp.withdrawal.cctp_forward_state).toBe('PENDING');
    expect(cctp.withdrawal.relay_fee_nanos).toBe(RELAY_FEE_NANOS);
    expect(cctp.voucher.cctp?.router_address).toBe(MOCK_CCTP_ADDR);

    const cctpDone = await refreshUserWithdrawal(env, alice.address, cctp.withdrawal.id, { fetcher });
    expect(cctpDone.withdrawal.status).toBe('confirmed');
    expect(cctpDone.withdrawal.cctp_forward_state).toBe('CONFIRMED');
    expect(cctpDone.withdrawal.cctp_dest_tx_hash).toBe('0x' + 'ee'.repeat(32));

    // 5. 余额精确守恒：$20 - $5 - $3 = $12（两笔各含 $0.01 代发费）
    expect(cctp.balance_nanos).toBe(12_000_000_000);
  });

  it('站点实收 Gas 提取受白名单与守恒式硬锁死，并验证定时 relayer tick', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const treasury = makeIdentity(4);
    const user = makeIdentity(5);
    const now = nowSeconds();
    // 用户充值 $10、消费 $2 Gas（剩余 $8 正余额），因此可提站点实收 Gas = $2
    db.prepare(
      'INSERT INTO principals (address, created_at, recharge_nanos, gas_spend_nanos) VALUES (?, ?, ?, ?)',
    ).run(user.address, now, 10_000_000_000, 2_000_000_000);

    const state: MockBaseVaultState = {
      baseCumulative: 10_000_000,
      arbCumulative: 0,
      failNextCreateWithdrawal: false,
      tickCount: 0,
      withdrawals: new Map(),
    };
    const fetcher = createMockBaseVault(state);
    const env = baseEnv(db, { GAS_TREASURY_ADDRESSES: treasury.address });

    // 非白名单拒绝 403
    await expect(
      createGasWithdrawal(env, user.address, { recipient: TREASURY_RECIPIENT, amount_nanos: 1_000_000_000 }, { fetcher }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' });

    // 超过 $2 守恒上限拒绝 400
    await expect(
      createGasWithdrawal(
        env,
        treasury.address,
        { recipient: TREASURY_RECIPIENT, amount_nanos: 2_500_000_000 },
        { fetcher },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'exceeds_withdrawable_gas' });

    // 提取 $1.50 成功，剩余可提精确为 $0.50
    const gasWd = await createGasWithdrawal(
      env,
      treasury.address,
      { recipient: TREASURY_RECIPIENT, amount_nanos: 1_500_000_000, mode: 'relay' },
      { fetcher },
    );
    expect(gasWd.withdrawal.id.startsWith('gas-')).toBe(true);
    expect(gasWd.withdrawal.status).toBe('submitted');

    const snap = await getReserveSnapshot(env);
    expect(snap.withdrawable_gas_nanos).toBe(500_000_000);
    expect(snap.expected_onchain_usdc_nanos).toBe(8_500_000_000);

    await tickBaseVaultRelayer(env, { fetcher });
    expect(state.tickCount).toBe(1);
  });
});
