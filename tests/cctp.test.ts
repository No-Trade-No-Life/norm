import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import type { Env } from '../src/env';
import app from '../src/index';
import {
  CCTP_FORWARD_HOOK_DATA,
  EVM_BASE_DEPOSIT_RAIL,
  computeCctpFeeBreakdown,
  fetchCctpAttestation,
  fetchCctpForwardStatus,
  parseIrisAttestation,
  parseIrisForwardStatus,
} from '../src/cctp';
import { sha256Hex, signingMessage } from '../src/crypto';
import { base58, nowSeconds } from '../src/ids';
import {
  BaseRpcClient,
  computeCctpWithdrawId,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  recoverWithdrawalSigner,
} from '../src/evm';
import { BaseRelayerDO } from '../src/relayer-do';
import {
  BASE_USDC_RAIL,
  RELAY_FEE_NANOS,
  buildVoucherPayload,
  createUserWithdrawal,
  deriveUserUnifiedDepositAddress,
  getReserveSnapshot,
  quoteCctpWithdrawal,
  refreshUserWithdrawal,
  syncAllDeposits,
} from '../src/vault';
import { baseVaultConfig } from '../src/env';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SIGNER_ADDR = evmAddressFromPrivateKey(SIGNER_KEY);
const RELAYER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ROUTER_ADDR = '0x2222222222222222222222222222222222222222';
const RECIPIENT = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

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
  type BoundStatement = {
    sql: string;
    params: (string | number | null)[];
    first: <T>() => Promise<T | null>;
    all: <T>() => Promise<{ results: T[]; meta: { changes: number; rows_written: number; rows_read: number } }>;
    run: () => Promise<{ success: true; meta: { changes: number; rows_written: number; rows_read: number } }>;
  };

  function makeStmt(sql: string, params: (string | number | null)[]): BoundStatement {
    return {
      sql,
      params,
      async first<T>() {
        return (db.prepare(sql).get(...params) as T | undefined) ?? null;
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
      const base = makeStmt(sql, []);
      return {
        ...base,
        bind(...params: (string | number | null)[]) {
          return makeStmt(sql, params);
        },
      };
    },
    async batch(statements: BoundStatement[]) {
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

function makeFakeDoState(): { state: DurableObjectState; getAlarm: () => number | null } {
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const state = {
    storage: {
      async get<T>(key: string) {
        return kv.get(key) as T | undefined;
      },
      async put(key: string, value: unknown) {
        kv.set(key, value);
      },
      async delete(key: string) {
        return kv.delete(key);
      },
      async getAlarm() {
        return alarmAt;
      },
      async setAlarm(time: number | Date) {
        alarmAt = typeof time === 'number' ? time : time.getTime();
      },
    },
  } as unknown as DurableObjectState;
  return { state, getAlarm: () => alarmAt };
}

function signedHeaders(identity: ReturnType<typeof makeIdentity>, method: string, path: string, body = ''): Record<string, string> {
  const timestamp = String(nowSeconds());
  const msg = signingMessage({
    method,
    path: path.split('?')[0]!,
    timestamp,
    bodySha256Hex: sha256Hex(new TextEncoder().encode(body)),
  });
  const sig = base58.encode(ed25519.sign(msg, identity.priv));
  return {
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    'X-Norm-Address': identity.address,
    'X-Norm-Timestamp': timestamp,
    'X-Norm-Signature': sig,
  };
}

function makeEnv(db: DatabaseSync, overrides: Partial<Env> = {}): Env {
  return {
    DB: d1(db),
    ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    MIN_BALANCE_NANOS: '10000',
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    POOL_ADMIN_ADDRESSES: '',
    NORM_MASTER_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    BASE_CHAIN_ID: '8453',
    BASE_RPC_URL: 'http://127.0.0.1:0',
    BASE_USDC_ADDRESS: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    BASE_VAULT_ADDRESS: '0x1111111111111111111111111111111111111111',
    BASE_SWEEPER_INIT_CODE_HASH: '0x' + 'aa'.repeat(32),
    BASE_WITHDRAW_SIGNER_ADDRESS: SIGNER_ADDR,
    BASE_EXPLORER_URL: 'https://basescan.org',
    BASE_CCTP_ROUTER_ADDRESS: ROUTER_ADDR,
    CCTP_IRIS_API_URL: 'https://iris.test',
    WITHDRAW_SIGNER_KEY: SIGNER_KEY,
    RELAYER_ETH_KEY: RELAYER_KEY,
    ATTEST_COMMIT: 'test',
    ATTEST_BUILT_AT: 'test',
    ATTEST_SOURCE_SHA256: 'test',
    ATTEST_ASSETS_SHA256: 'test',
    ATTEST_RUN_URL: 'test',
    ...overrides,
  };
}

const SAMPLE_ARB_FEES = [
  { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 66223, med: 67768, high: 69313 } },
  { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 66223, med: 67768, high: 69313 } },
];

describe('Circle CCTP v2 费率计算与 Iris Forwarding 解析', () => {
  it('按整数向上取整精确计算 Fast Transfer 协议费与 Forwarding 费用上限', () => {
    const out = computeCctpFeeBreakdown(SAMPLE_ARB_FEES, 10_000_000n); // $10.00
    // 10_000_000 * 1.3 bps = 1300 raw ($0.0013)
    expect(out.protocolFeeBps).toBe(1.3);
    expect(out.protocolFeeUsdcRaw).toBe(1300);
    expect(out.forwardFeeMedUsdcRaw).toBe(67768);
    expect(out.forwardFeeHighUsdcRaw).toBe(69313);
    expect(out.estimatedCctpFeeUsdcRaw).toBe(1300 + 67768);
    // maxFee = ceil((1300 + 69313) * 1.2) = ceil(84735.6) = 84736
    expect(out.maxFeeUsdcRaw).toBe(84736);
    expect(out.minFinalityThreshold).toBe(1000);
    expect(out.estimatedSeconds).toBe(20);
  });

  it('无 forwardFee 时明确报错，避免错误放行', () => {
    expect(() => computeCctpFeeBreakdown([{ finalityThreshold: 1000, minimumFee: 1.3 }], 1_000_000n)).toThrow();
  });

  it('Iris 转发状态解析覆盖 404 未索引、PENDING、CONFIRMED 与 FAILED', async () => {
    const notIndexed = await fetchCctpForwardStatus(
      'https://iris.test',
      '0x' + '11'.repeat(32),
      (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch,
    );
    expect(notIndexed).toEqual({
      indexed: false,
      attestationStatus: null,
      forwardState: 'PENDING',
      forwardTxHash: null,
    });

    expect(
      parseIrisForwardStatus({
        messages: [{ status: 'pending_confirmations', forwardState: 'PENDING' }],
      }),
    ).toEqual({
      indexed: true,
      attestationStatus: 'pending_confirmations',
      forwardState: 'PENDING',
      forwardTxHash: null,
    });

    const destTx = '0x' + 'ab'.repeat(32);
    expect(
      parseIrisForwardStatus({
        messages: [{ status: 'complete', forwardState: 'SUCCEEDED', forwardTxHash: destTx.toUpperCase() }],
      }),
    ).toEqual({
      indexed: true,
      attestationStatus: 'complete',
      forwardState: 'CONFIRMED',
      forwardTxHash: destTx,
    });

    expect(
      parseIrisForwardStatus({
        messages: [{ status: 'complete', forwardState: 'FAILED' }],
      }),
    ).toEqual({
      indexed: true,
      attestationStatus: 'complete',
      forwardState: 'FAILED',
      forwardTxHash: null,
    });
  });
});

describe('CCTP v2 跨链提现业务流、路由与 BaseRelayerDO 追踪', () => {
  it('未配置 NormCctpRouter 时跨链提现平稳降级 503，公开验资仍列出支持链路且 Base 正常', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(21);
    const env = makeEnv(db, { BASE_CCTP_ROUTER_ADDRESS: '' });

    const reserveRes = await app.request('https://norm.test/api/v1/funds/reserve', {}, env);
    expect(reserveRes.status).toBe(200);
    const reserve = (await reserveRes.json()) as {
      cctp_enabled: boolean;
      cctp_router_address: string | null;
      withdrawal_rails: Array<{ rail: string; enabled: boolean; is_cctp: boolean }>;
    };
    expect(reserve.cctp_enabled).toBe(false);
    expect(reserve.cctp_router_address).toBeNull();
    expect(reserve.withdrawal_rails.find((r) => r.rail === BASE_USDC_RAIL)?.enabled).toBe(true);
    expect(reserve.withdrawal_rails.find((r) => r.rail === 'arb-usdc')?.enabled).toBe(false);

    await expect(
      quoteCctpWithdrawal(env, { rail: 'arb-usdc', amount_nanos: 1_000_000_000, mode: 'relay' }),
    ).rejects.toMatchObject({ status: 503, code: 'cctp_not_configured' });

    const body = JSON.stringify({ rail: 'arb-usdc', recipient: RECIPIENT, amount_nanos: 1_000_000_000, mode: 'self' });
    const withdrawRes = await app.request(
      'https://norm.test/api/v1/funds/withdraw',
      { method: 'POST', headers: signedHeaders(alice, 'POST', '/api/v1/funds/withdraw', body), body },
      env,
    );
    expect(withdrawRes.status).toBe(503);
  });

  it('跨链报价拒绝过小金额，自领 CCTP 支票正确绑定 NormCctpRouter 与跨链参数', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(22);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      1_700_000_000,
      20_000_000_000, // $20
    );
    const env = makeEnv(db);
    const irisFetcher = (async () => Response.json(SAMPLE_ARB_FEES)) as unknown as typeof fetch;

    // $0.12 扣除 $0.01 代发费与 ~$0.068 跨链费后不足 $0.10 最低预计实到 -> 400
    await expect(
      quoteCctpWithdrawal(env, { rail: 'arb-usdc', amount_nanos: 120_000_000, mode: 'relay' }, { fetcher: irisFetcher }),
    ).rejects.toMatchObject({ status: 400, code: 'amount_below_cctp_fee' });

    // 自领 $5.00 到 Arbitrum
    const res = await createUserWithdrawal(
      env,
      alice.address,
      { rail: 'arb-usdc', recipient: RECIPIENT, amount_nanos: 5_000_000_000, mode: 'self' },
      { fetcher: irisFetcher },
    );

    expect(res.withdrawal.rail).toBe('arb-usdc');
    expect(res.withdrawal.status).toBe('self_claim');
    expect(res.withdrawal.relay_fee_nanos).toBe(0);
    expect(res.withdrawal.net_usdc_raw).toBe(5_000_000);
    expect(res.withdrawal.cctp_dest_domain).toBe(3);
    expect(res.withdrawal.cctp_hook_data).toBe(CCTP_FORWARD_HOOK_DATA);

    // 验证 withdraw_id 承诺哈希与 EIP-712 支票签名（NormVault 的 recipient 必须是 NormCctpRouter！）
    const expectedWithdrawId = computeCctpWithdrawId({
      saltHex: res.withdrawal.cctp_salt_hex!,
      destinationDomain: 3,
      mintRecipientBytes32: evmAddressToBytes32(RECIPIENT),
      amountUsdcRaw: 5_000_000n,
      maxFeeUsdcRaw: BigInt(res.withdrawal.cctp_max_fee_raw!),
      minFinalityThreshold: 1000,
      hookDataHex: CCTP_FORWARD_HOOK_DATA,
    });
    expect(res.withdrawal.withdraw_id_hex).toBe(expectedWithdrawId);
    expect(
      recoverWithdrawalSigner(res.withdrawal.voucher_sig, {
        chainId: 8453n,
        vaultAddress: env.BASE_VAULT_ADDRESS!,
        withdrawIdHex: expectedWithdrawId,
        recipient: ROUTER_ADDR,
        amountUsdcRaw: 5_000_000n,
      }),
    ).toBe(SIGNER_ADDR);

    const voucher = buildVoucherPayload(baseVaultConfig(env), res.withdrawal);
    expect('cctp' in voucher && voucher.cctp?.router_address).toBe(ROUTER_ADDR);
    expect('cctp' in voucher && voucher.cctp?.destination_domain).toBe(3);

    // 刷新自领状态：查 NormCctpRouter.routed(withdrawId)
    let routed = false;
    const fakeRpc = {
      isCctpWithdrawalRouted: async (router: string, wid: string) => {
        expect(router).toBe(ROUTER_ADDR);
        expect(wid).toBe(expectedWithdrawId);
        return routed;
      },
    } as unknown as BaseRpcClient;

    const r1 = await refreshUserWithdrawal(env, alice.address, res.withdrawal.id, { rpc: fakeRpc });
    expect(r1.status).toBe('self_claim');

    routed = true;
    const r2 = await refreshUserWithdrawal(env, alice.address, res.withdrawal.id, { rpc: fakeRpc });
    expect(r2.status).toBe('confirmed');
  });

  it('BaseRelayerDO 原子 sweepAndWithdrawViaCctp 广播 + Circle Iris PENDING -> CONFIRMED 全闭环且账本守恒', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(23);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      1_700_000_000,
      20_000_000_000, // $20
    );
    db.prepare(
      'INSERT INTO deposit_watermarks (address, rail, synced_usdc_raw, unswept_usdc_raw, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(alice.address, BASE_USDC_RAIL, 20_000_000, 20_000_000, 1_700_000_000);

    const env = makeEnv(db);
    const baseBurnTxHash = '0x' + 'cc'.repeat(32);
    const destMintTxHash = '0x' + 'dd'.repeat(32);
    let sentTo = '';
    let sentData = '';
    let irisPhase: '404' | 'pending' | 'confirmed' = '404';

    const fakeRpc = {
      isCctpWithdrawalRouted: async () => false,
      getErc20Balance: async () => 0n, // 金库现金为 0，迫使触发原子 sweepAndWithdrawViaCctp
      estimateGas: async (_from: string, to: string, data: string) => {
        sentTo = to;
        sentData = data;
        return 260_000n;
      },
      getFeeParams: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 5_000_000n }),
      getTransactionCount: async () => 0n,
      sendRawTransaction: async () => baseBurnTxHash,
      getTransactionReceipt: async (hash: string) =>
        hash === baseBurnTxHash ? { transactionHash: baseBurnTxHash, blockNumber: '0x1', status: '0x1' } : null,
    } as unknown as BaseRpcClient;

    const irisFetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v2/burn/USDC/fees/')) {
        return Response.json(SAMPLE_ARB_FEES);
      }
      if (irisPhase === '404') return new Response('not indexed yet', { status: 404 });
      if (irisPhase === 'pending') {
        return Response.json({ messages: [{ status: 'pending_confirmations', forwardState: 'PENDING' }] });
      }
      return Response.json({
        messages: [{ status: 'complete', forwardState: 'CONFIRMED', forwardTxHash: destMintTxHash }],
      });
    }) as unknown as typeof fetch;

    const doHolder = makeFakeDoState();
    const relayer = new BaseRelayerDO(doHolder.state, env, () => fakeRpc, irisFetcher);
    env.BASE_RELAYER = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) => relayer.fetch(new Request(input, init)),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;

    // 1. 发起 $10.00 代发跨链提现至 Arbitrum
    const created = await createUserWithdrawal(
      env,
      alice.address,
      { rail: 'arb-usdc', recipient: RECIPIENT, amount_nanos: 10_000_000_000, mode: 'relay' },
      { fetcher: irisFetcher },
    );

    // 验证打向 NormCctpRouter 且走 sweepAndWithdrawViaCctp，并已清空未归集水表
    expect(sentTo).toBe(ROUTER_ADDR);
    expect(sentData.startsWith('0x')).toBe(true);
    expect(sentData.length).toBe(2 + 1096);
    expect(created.withdrawal.tx_hash).toBe(baseBurnTxHash);
    expect(created.withdrawal.status).toBe('submitted');
    expect(created.withdrawal.cctp_forward_state).toBe('PENDING');
    expect(created.withdrawal.cctp_dest_tx_hash).toBeNull();
    expect(doHolder.getAlarm()).not.toBeNull();

    const wm = db
      .prepare('SELECT unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?')
      .get(alice.address, BASE_USDC_RAIL) as { unswept_usdc_raw: number };
    expect(wm.unswept_usdc_raw).toBe(0);

    // 2. 账本守恒校验：只有 $0.01 Base 代发费进入站点可提 Gas，完整 $9.99 销毁离库
    const snap = await getReserveSnapshot(env);
    expect(snap.withdrawable_gas_nanos).toBe(RELAY_FEE_NANOS);
    expect(snap.positive_balances_nanos).toBe(10_000_000_000);
    expect(snap.expected_onchain_usdc_nanos).toBe(10_010_000_000); // $10 用户余额 + $0.01 站点 Gas

    // 3. Iris 变为 CONFIRMED 并返回目标链 Mint 交易哈希 -> 刷新即收敛为 confirmed
    irisPhase = 'confirmed';
    const refreshed = await refreshUserWithdrawal(env, alice.address, created.withdrawal.id);
    expect(refreshed.status).toBe('confirmed');
    expect(refreshed.cctp_forward_state).toBe('CONFIRMED');
    expect(refreshed.cctp_dest_tx_hash).toBe(destMintTxHash);
    expect(refreshed.tx_hash).toBe(baseBurnTxHash);
  });

  it('Circle Forwarding 返回 FAILED 时记录明确提示且后台 alarm 不再无限轮询', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(24);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      1_700_000_000,
      10_000_000_000,
    );
    const env = makeEnv(db);
    const baseBurnTxHash = '0x' + 'ee'.repeat(32);

    const fakeRpc = {
      isCctpWithdrawalRouted: async () => false,
      getErc20Balance: async () => 10_000_000n,
      estimateGas: async () => 220_000n,
      getFeeParams: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 5_000_000n }),
      getTransactionCount: async () => 0n,
      sendRawTransaction: async () => baseBurnTxHash,
      getTransactionReceipt: async () => ({ transactionHash: baseBurnTxHash, blockNumber: '0x1', status: '0x1' }),
    } as unknown as BaseRpcClient;

    let irisHits = 0;
    const irisFetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v2/burn/USDC/fees/')) return Response.json(SAMPLE_ARB_FEES);
      irisHits += 1;
      return Response.json({ messages: [{ status: 'complete', forwardState: 'FAILED' }] });
    }) as unknown as typeof fetch;

    const doHolder = makeFakeDoState();
    const relayer = new BaseRelayerDO(doHolder.state, env, () => fakeRpc, irisFetcher);
    env.BASE_RELAYER = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () =>
        ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) => relayer.fetch(new Request(input, init)),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;

    const created = await createUserWithdrawal(
      env,
      alice.address,
      { rail: 'op-usdc', recipient: RECIPIENT, amount_nanos: 5_000_000_000, mode: 'relay' },
      { fetcher: irisFetcher },
    );
    expect(created.withdrawal.status).toBe('submitted');
    expect(created.withdrawal.cctp_forward_state).toBe('FAILED');
    expect(created.withdrawal.last_error).toContain('Circle Attestation');
    expect(doHolder.getAlarm()).toBeNull();

    // 手动触发 alarm 不应再重复查询 FAILED 记录
    const hitsBeforeAlarm = irisHits;
    await relayer.alarm();
    expect(irisHits).toBe(hitsBeforeAlarm);
  });
});

describe('多链同址统一 EVM 充值（NormDepositRouter + 0 费用 CCTP Standard 回流 Base）', () => {
  const DEPOSIT_ROUTER = '0x8601f9C5a12C658ac6aBe7fB1c3D37bfbc6CFAca';

  it('Iris Attestation 解析覆盖 404 未就绪、pending 与 complete', async () => {
    const notReady = await fetchCctpAttestation(
      'https://iris.test',
      3,
      '0x' + '11'.repeat(32),
      (async () => new Response('not found', { status: 404 })) as unknown as typeof fetch,
    );
    expect(notReady).toEqual({ ready: false, status: null });

    expect(parseIrisAttestation({ messages: [{ status: 'pending_confirmations' }] })).toEqual({
      ready: false,
      status: 'pending_confirmations',
    });

    expect(
      parseIrisAttestation({
        messages: [{ status: 'complete', message: '0xAABB', attestation: '0xCCDD' }],
      }),
    ).toEqual({
      ready: true,
      status: 'complete',
      messageHex: '0xaabb',
      attestationHex: '0xccdd',
    });
  });

  it('全 EVM 链路共用同一专属充值地址，并行同步容忍单链 RPC 异常，Polygon 使用 finalized 标签', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(31);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(alice.address, 1_700_000_000);

    const env = makeEnv(db, {
      DEPOSIT_ROUTER_ADDRESS: DEPOSIT_ROUTER,
      DEPOSIT_ENABLED_RAILS: 'evm-base-usdc,arb-usdc,op-usdc,polygon-usdc',
      BASE_RELAYER: {} as unknown as DurableObjectNamespace,
    });

    const unifiedAddr = deriveUserUnifiedDepositAddress(env, alice.address);
    expect(unifiedAddr).toMatch(/^0x[0-9a-fA-F]{40}$/);

    const observedTags = new Map<string, string>();
    const rpcFactory = (rail: string) =>
      ({
        getDepositState: async (_contract: string, _pk: string, tag: string) => {
          observedTags.set(rail, tag);
          if (rail === 'op-usdc') throw new Error('RPC HTTP 429');
          if (rail === 'arb-usdc') return { sweptTotal: 0n, unsweptBalance: 60_000_000n }; // $60
          if (rail === 'polygon-usdc') return { sweptTotal: 0n, unsweptBalance: 15_000_000n }; // $15
          if (rail === EVM_BASE_DEPOSIT_RAIL) return { sweptTotal: 0n, unsweptBalance: 5_000_000n }; // $5
          return { sweptTotal: 0n, unsweptBalance: 0n };
        },
      }) as unknown as BaseRpcClient;

    const r1 = await syncAllDeposits(env, alice.address, { rpcFactory });
    expect(r1.deposit_address).toBe(unifiedAddr);
    // $60 (Arb) + $15 (Polygon) + $5 (Base) = $80，OP 429 不阻塞其他 3 条链入账
    expect(r1.credited_nanos).toBe(80_000_000_000);
    expect(r1.balance_nanos).toBe(80_000_000_000);
    expect(r1.rails.filter((x) => !x.legacy).every((x) => x.deposit_address === unifiedAddr)).toBe(true);
    expect(r1.rails.find((x) => x.rail === 'op-usdc')?.error).toContain('429');
    expect(r1.sweep_rails).toEqual(['arb-usdc']); // 仅 Arbitrum >= $50 阈值
    expect(observedTags.get('polygon-usdc')).toBe('finalized');
    expect(observedTags.get('arb-usdc')).toBe('safe');
    expect(observedTags.get(EVM_BASE_DEPOSIT_RAIL)).toBe('safe');

    // 二次同步严格幂等（0 增量）
    const r2 = await syncAllDeposits(env, alice.address, { rpcFactory });
    expect(r2.credited_nanos).toBe(0);
    expect(r2.balance_nanos).toBe(80_000_000_000);
  });

  it('Spoke 归集 -> Circle Standard Attestation -> Base receiveMessage 0 费用铸币全闭环且储备全程守恒', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(32);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      alice.address,
      1_700_000_000,
      60_000_000_000, // $60
    );
    db.prepare(
      'INSERT INTO deposit_watermarks (address, rail, synced_usdc_raw, unswept_usdc_raw, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(alice.address, 'arb-usdc', 60_000_000, 60_000_000, 1_700_000_000);

    const env = makeEnv(db, {
      DEPOSIT_ROUTER_ADDRESS: DEPOSIT_ROUTER,
      DEPOSIT_ENABLED_RAILS: 'evm-base-usdc,arb-usdc,op-usdc,polygon-usdc',
      ARB_RPC_URL: 'https://arb.rpc.test',
    });

    const arbBurnTx = '0x' + 'a1'.repeat(32);
    const baseMintTx = '0x' + 'b2'.repeat(32);
    let arbMined = false;
    let irisReady = false;
    let baseMined = false;
    let baseMintTo = '';
    let baseMintData = '';

    const rpcFactory = (urls: string | string[]) => {
      const list = Array.isArray(urls) ? urls : [urls];
      const isArb = list.some((u) => u.includes('arb.rpc.test'));
      if (isArb) {
        return {
          estimateGas: async (_from: string, to: string) => {
            expect(to).toBe(DEPOSIT_ROUTER);
            return 220_000n;
          },
          getFeeParams: async () => ({ maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 5_000_000n }),
          getTransactionCount: async () => 0n,
          sendRawTransaction: async () => arbBurnTx,
          getTransactionReceipt: async () =>
            arbMined ? { transactionHash: arbBurnTx, blockNumber: '0x10', status: '0x1' } : null,
        } as unknown as BaseRpcClient;
      }
      return {
        estimateGas: async (_from: string, to: string, data: string) => {
          baseMintTo = to;
          baseMintData = data;
          return 180_000n;
        },
        getFeeParams: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 5_000_000n }),
        getTransactionCount: async () => 0n,
        sendRawTransaction: async () => baseMintTx,
        getTransactionReceipt: async () =>
          baseMined ? { transactionHash: baseMintTx, blockNumber: '0x20', status: '0x1' } : null,
      } as unknown as BaseRpcClient;
    };

    const irisFetcher = (async () => {
      if (!irisReady) {
        return Response.json({ messages: [{ status: 'pending_confirmations' }] });
      }
      return Response.json({
        messages: [
          {
            status: 'complete',
            message: '0x' + '11'.repeat(64),
            attestation: '0x' + '22'.repeat(65),
          },
        ],
      });
    }) as unknown as typeof fetch;

    const doHolder = makeFakeDoState();
    const relayer = new BaseRelayerDO(doHolder.state, env, rpcFactory, irisFetcher);

    // 1. 触发 Arbitrum 批量归集 -> 写入 cctp_sweeps(burning)，此时未归集仍为 $60、在途为 0（不重复计数）
    const swept = await relayer.sweepUnswept('arb-usdc');
    expect(swept).toEqual({ swept_count: 1, tx_hash: arbBurnTx });
    const snapBurning = await getReserveSnapshot(env);
    expect(snapBurning.total_unswept_usdc_raw).toBe(60_000_000);
    expect(snapBurning.in_flight_cctp_usdc_raw).toBe(0);

    // 2. Arbitrum 交易确认 -> 原子清零 unswept_usdc_raw 并进入 attesting（待归集 0 + 在途 $60 = $60）
    arbMined = true;
    await relayer.alarm();
    const snapAttesting = await getReserveSnapshot(env);
    expect(snapAttesting.total_unswept_usdc_raw).toBe(0);
    expect(snapAttesting.in_flight_cctp_usdc_raw).toBe(60_000_000);

    // 3. Circle Iris Standard Attestation 就绪 -> Base Relayer 调 MessageTransmitterV2.receiveMessage
    irisReady = true;
    baseMined = true;
    await relayer.alarm();
    expect(baseMintTo).toBe('0x81D40F21F12A8F0E3252Bccb954D722d4c464B64');
    expect(baseMintData.slice(0, 10)).toBe('0x57ecfd28');

    // 4. Base Mint 确认 -> 归集状态为 confirmed，在途清零（$60 100% 落入 Base NormVault）
    const snapFinal = await getReserveSnapshot(env);
    expect(snapFinal.total_unswept_usdc_raw).toBe(0);
    expect(snapFinal.in_flight_cctp_usdc_raw).toBe(0);
    const sweepRow = db.prepare('SELECT status, base_tx_hash FROM cctp_sweeps WHERE source_tx_hash = ?').get(arbBurnTx) as {
      status: string;
      base_tx_hash: string;
    };
    expect(sweepRow).toEqual({ status: 'confirmed', base_tx_hash: baseMintTx });
  });
});
