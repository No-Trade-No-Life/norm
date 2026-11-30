import { afterAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import type { Env } from '../src/env';
import app from '../src/index';
import { sha256Hex, signingMessage } from '../src/crypto';
import { base58, nowSeconds } from '../src/ids';
import {
  BaseRpcClient,
  checksumAddress,
  computeCreate2Address,
  decodeUint256,
  encodeWithdrawCall,
  evmAddressFromPrivateKey,
  normAddressToBytes32,
  recoverWithdrawalSigner,
  signEip1559Transaction,
} from '../src/evm';
import { BaseRelayerDO } from '../src/relayer-do';
import {
  BASE_USDC_RAIL,
  RELAY_FEE_NANOS,
  createGasWithdrawal,
  createUserWithdrawal,
  deriveUserBaseDepositAddress,
  getReserveSnapshot,
  refreshUserWithdrawal,
  syncBaseDeposit,
} from '../src/vault';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const CONTRACTS_DIR = fileURLToPath(new URL('../contracts', import.meta.url));

// Foundry Anvil 默认测试私钥（公开常量，仅用于本地测试）
const SIGNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SIGNER_ADDR = evmAddressFromPrivateKey(SIGNER_KEY);
const RELAYER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const RELAYER_ADDR = evmAddressFromPrivateKey(RELAYER_KEY);
const SELF_CLAIMER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const EXCHANGE_RECIPIENT = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const TREASURY_RECIPIENT = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';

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

/** 跑真 SQLite 的 D1 适配器（支持 prepare/bind/first/all/run/batch）。 */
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
        for (const stmt of statements) {
          out.push(await stmt.run());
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

function makeFakeDoState(): DurableObjectState {
  const kv = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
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
}

function attachRelayer(env: Env, rpcFactory?: (url: string | string[]) => BaseRpcClient): BaseRelayerDO {
  const relayer = new BaseRelayerDO(makeFakeDoState(), env, rpcFactory);
  env.BASE_RELAYER = {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get() {
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => relayer.fetch(new Request(input, init)),
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
  return relayer;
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

function baseEnv(db: DatabaseSync, overrides: Partial<Env> = {}): Env {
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

describe('链上资金金库路由与账本不变量（SQLite 真库）', () => {
  it('未配置合约地址时线上接口平稳降级，公开验资免签、个人资金必须验签', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(1);
    const env = baseEnv(db, { BASE_VAULT_ADDRESS: '', BASE_SWEEPER_INIT_CODE_HASH: '' });

    // 公开验资无需签名
    const reserveRes = await app.request('https://norm.test/api/v1/funds/reserve', {}, env);
    expect(reserveRes.status).toBe(200);
    const reserveBody = (await reserveRes.json()) as { enabled: boolean; ledger: { total_recharge_nanos: number } };
    expect(reserveBody.enabled).toBe(false);
    expect(reserveBody.ledger.total_recharge_nanos).toBe(0);

    // 个人资金必须签名
    const unauth = await app.request('https://norm.test/api/v1/funds', {}, env);
    expect(unauth.status).toBe(401);

    // 带签名访问返回 enabled: false
    const authed = await app.request('https://norm.test/api/v1/funds', {
      headers: signedHeaders(alice, 'GET', '/api/v1/funds'),
    }, env);
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { enabled: boolean; deposit_address: string | null };
    expect(body.enabled).toBe(false);
    expect(body.deposit_address).toBeNull();

    // 未配置合约时同步水表返回 503
    const syncRes = await app.request('https://norm.test/api/v1/funds/sync', {
      method: 'POST',
      headers: signedHeaders(alice, 'POST', '/api/v1/funds/sync'),
    }, env);
    expect(syncRes.status).toBe(503);
  });

  it('单调水表增量入账幂等、不重复记账，并准确追踪未归集余额', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(2);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(alice.address, 1_700_000_000);
    const env = baseEnv(db);

    let chainState = { sweptTotal: 0n, unsweptBalance: 25_000_000n }; // $25 未归集
    const fakeRpc = {
      getDepositState: async () => chainState,
    } as unknown as BaseRpcClient;

    const r1 = await syncBaseDeposit(env, alice.address, { rpc: fakeRpc });
    expect(r1.credited_nanos).toBe(25_000_000_000);
    expect(r1.balance_nanos).toBe(25_000_000_000);
    expect(r1.unswept_usdc_raw).toBe(25_000_000);

    // 同一水表再次同步：0 增量
    const r2 = await syncBaseDeposit(env, alice.address, { rpc: fakeRpc });
    expect(r2.credited_nanos).toBe(0);
    expect(r2.balance_nanos).toBe(25_000_000_000);

    // 归集了 25 USDC 后，用户又新充 10 USDC（swept=25, unswept=10, cumulative=35）
    chainState = { sweptTotal: 25_000_000n, unsweptBalance: 10_000_000n };
    const r3 = await syncBaseDeposit(env, alice.address, { rpc: fakeRpc });
    expect(r3.credited_nanos).toBe(10_000_000_000);
    expect(r3.balance_nanos).toBe(35_000_000_000);

    const ledgerRows = db.prepare('SELECT kind, amount_nanos FROM ledger WHERE address = ? ORDER BY rowid').all(alice.address);
    expect(ledgerRows).toEqual([
      { kind: 'recharge', amount_nanos: 25_000_000_000 },
      { kind: 'recharge', amount_nanos: 10_000_000_000 },
    ]);
  });

  it('提现绝不透支、严格校验地址与精度，代发费准确计入 Gas 并保护用户正余额', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const alice = makeIdentity(3);
    const bobOverdraft = makeIdentity(4);
    const treasury = makeIdentity(5);

    // Alice 充值 $10，消耗 $2 Gas（余额 $8）
    db.prepare(
      'INSERT INTO principals (address, created_at, recharge_nanos, gas_spend_nanos) VALUES (?, ?, ?, ?)',
    ).run(alice.address, 1_700_000_000, 10_000_000_000, 2_000_000_000);
    // Bob 测试期欠费 -$0.50（无充值，消费 $0.50 Gas）
    db.prepare(
      'INSERT INTO principals (address, created_at, recharge_nanos, gas_spend_nanos) VALUES (?, ?, ?, ?)',
    ).run(bobOverdraft.address, 1_700_000_000, 0, 500_000_000);
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(treasury.address, 1_700_000_000);

    const env = baseEnv(db, { GAS_TREASURY_ADDRESSES: treasury.address });

    // Bob 欠费不能提现（无视 ALLOW_OVERDRAFT=true）
    await expect(
      createUserWithdrawal(env, bobOverdraft.address, {
        recipient: EXCHANGE_RECIPIENT,
        amount_nanos: 100_000_000,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 402, code: 'insufficient_balance' });

    // Alice 不能超额提现
    await expect(
      createUserWithdrawal(env, alice.address, {
        recipient: EXCHANGE_RECIPIENT,
        amount_nanos: 8_001_000_000,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 402, code: 'insufficient_balance' });

    // 精度不是 1,000 nUSD 整数倍被拒
    await expect(
      createUserWithdrawal(env, alice.address, {
        recipient: EXCHANGE_RECIPIENT,
        amount_nanos: 100_000_500,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_amount_precision' });

    // 非法地址被拒
    await expect(
      createUserWithdrawal(env, alice.address, {
        recipient: '0x0000000000000000000000000000000000000000',
        amount_nanos: 100_000_000,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_recipient' });

    // Alice 自领 $1.00（0 手续费），得到可验证的 EIP-712 支票
    const selfW = await createUserWithdrawal(env, alice.address, {
      recipient: EXCHANGE_RECIPIENT.toLowerCase(),
      amount_nanos: 1_000_000_000,
      mode: 'self',
    });
    expect(selfW.withdrawal.status).toBe('self_claim');
    expect(selfW.withdrawal.relay_fee_nanos).toBe(0);
    expect(selfW.withdrawal.net_usdc_raw).toBe(1_000_000);
    expect(selfW.balance_nanos).toBe(7_000_000_000);
    expect(
      recoverWithdrawalSigner(selfW.withdrawal.voucher_sig, {
        chainId: 8453n,
        vaultAddress: env.BASE_VAULT_ADDRESS!,
        withdrawIdHex: selfW.withdrawal.withdraw_id_hex,
        recipient: checksumAddress(EXCHANGE_RECIPIENT),
        amountUsdcRaw: 1_000_000n,
      }),
    ).toBe(SIGNER_ADDR);

    // 此时：Σrecharge = 10, Σuser_withdraw = 1 -> 净流入 = 9
    // Σmax(avail, 0) = Alice(7) + Bob(0) = 7
    // 理论实收可提 Gas = 9 - 7 = $2.00（正好等于 Alice 实付的 $2 Gas，自动扣除了 Bob 的 -$0.50 透支！）
    const snap = await getReserveSnapshot(env);
    expect(snap.total_recharge_nanos).toBe(10_000_000_000);
    expect(snap.total_user_withdraw_nanos).toBe(1_000_000_000);
    expect(snap.positive_balances_nanos).toBe(7_000_000_000);
    expect(snap.overdraft_deficit_nanos).toBe(500_000_000);
    expect(snap.withdrawable_gas_nanos).toBe(2_000_000_000);

    // 非 Treasury 地址尝试提 Gas -> 403
    await expect(
      createGasWithdrawal(env, alice.address, {
        recipient: TREASURY_RECIPIENT,
        amount_nanos: 1_000_000_000,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' });

    // Treasury 试图多提 1,000 nUSD -> 守恒式原子拦截
    await expect(
      createGasWithdrawal(env, treasury.address, {
        recipient: TREASURY_RECIPIENT,
        amount_nanos: 2_000_001_000,
        mode: 'self',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'exceeds_withdrawable_gas' });

    // Treasury 提 $1.50 成功，剩余可提精确变为 $0.50
    const g1 = await createGasWithdrawal(env, treasury.address, {
      recipient: TREASURY_RECIPIENT,
      amount_nanos: 1_500_000_000,
      mode: 'self',
    });
    expect(g1.net_usdc_raw).toBe(1_500_000);
    const snapAfter = await getReserveSnapshot(env);
    expect(snapAfter.withdrawable_gas_nanos).toBe(500_000_000);
    expect(snapAfter.expected_onchain_usdc_nanos).toBe(7_500_000_000); // Alice 7 + 剩余 Gas 0.5
  });
});

// ---------------------------------------------------------------------------
// Anvil 真链端到端闭环（本地有 anvil + forge 时自动执行，CI 无 Foundry 时自动跳过）
// ---------------------------------------------------------------------------

function toolExists(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return reject(new Error('failed to allocate port'));
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

const hasFoundry = toolExists('anvil') && toolExists('forge') && existsSync(join(CONTRACTS_DIR, 'src/NormVault.sol'));

describe.skipIf(!hasFoundry)('Anvil 本地真链全闭环（CREATE2 + 水表 + sweepAndWithdraw + 自领防重放 + 站点 Gas）', () => {
  let anvilProc: ChildProcess | null = null;

  afterAll(() => {
    if (anvilProc && !anvilProc.killed) {
      anvilProc.kill('SIGTERM');
    }
  });

  it(
    'TS 密码学/ABI/DO 中继与真实编译的 NormVault.sol 逐字节一致并走通全流程',
    async () => {
      // 1. 编译合约并读取 artifact
      execFileSync('forge', ['build', '--root', CONTRACTS_DIR], { stdio: 'pipe' });
      const usdcArtifact = JSON.parse(
        readFileSync(join(CONTRACTS_DIR, 'out/NormVault.t.sol/MockUSDC.json'), 'utf8'),
      ) as { bytecode: { object: string } };
      const vaultArtifact = JSON.parse(
        readFileSync(join(CONTRACTS_DIR, 'out/NormVault.sol/NormVault.json'), 'utf8'),
      ) as { bytecode: { object: string } };

      // 2. 启动独立端口的本地 Anvil 节点
      const port = await freePort();
      const rpcUrl = `http://127.0.0.1:${port}`;
      anvilProc = spawn('anvil', ['--port', String(port), '--chain-id', '31337', '--silent'], {
        stdio: 'ignore',
      });

      const rpc = new BaseRpcClient(rpcUrl);
      for (let i = 0; i < 40; i += 1) {
        try {
          await rpc.call('eth_blockNumber', []);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      async function waitReceipt<T = Record<string, unknown>>(txHash: string): Promise<T> {
        for (let i = 0; i < 40; i += 1) {
          const r = await rpc.call<T | null>('eth_getTransactionReceipt', [txHash]);
          if (r) return r;
          await new Promise((res) => setTimeout(res, 50));
        }
        throw new Error(`等待交易回执超时：${txHash}`);
      }

      // 3. 部署 MockUSDC 与 NormVault（由 Anvil #0 部署，SIGNER = SIGNER_ADDR）
      const deployUsdcTx = await rpc.call<string>('eth_sendTransaction', [
        { from: SIGNER_ADDR, data: usdcArtifact.bytecode.object },
      ]);
      const usdcReceipt = await waitReceipt<{ contractAddress: string }>(deployUsdcTx);
      const usdcAddress = checksumAddress(usdcReceipt.contractAddress);

      const vaultCtorArgs =
        usdcAddress.slice(2).toLowerCase().padStart(64, '0') +
        SIGNER_ADDR.slice(2).toLowerCase().padStart(64, '0');
      const deployVaultTx = await rpc.call<string>('eth_sendTransaction', [
        { from: SIGNER_ADDR, data: vaultArtifact.bytecode.object + vaultCtorArgs },
      ]);
      const vaultReceipt = await waitReceipt<{ contractAddress: string }>(deployVaultTx);
      const vaultAddress = checksumAddress(vaultReceipt.contractAddress);

      // 读取链上 SWEEPER_INIT_CODE_HASH()
      const initHashSel = '0x' + Buffer.from(
        // keccak256("SWEEPER_INIT_CODE_HASH()") 前 4 字节
        (await import('@noble/hashes/sha3.js')).keccak_256(new TextEncoder().encode('SWEEPER_INIT_CODE_HASH()')).subarray(0, 4),
      ).toString('hex');
      const sweeperInitCodeHash = (await rpc.ethCall(vaultAddress, initHashSel, 'latest')).toLowerCase();

      // 4. 初始化内存 SQLite D1 与 Env + BaseRelayerDO
      const db = new DatabaseSync(':memory:');
      migrate(db);
      const alice = makeIdentity(11);
      const treasury = makeIdentity(12);
      db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(alice.address, 1_700_000_000);
      db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(treasury.address, 1_700_000_000);

      const env = baseEnv(db, {
        BASE_CHAIN_ID: '31337',
        BASE_RPC_URL: rpcUrl,
        BASE_USDC_ADDRESS: usdcAddress,
        BASE_VAULT_ADDRESS: vaultAddress,
        BASE_SWEEPER_INIT_CODE_HASH: sweeperInitCodeHash,
        BASE_WITHDRAW_SIGNER_ADDRESS: SIGNER_ADDR,
        BASE_CONFIRMATION_TAG: 'latest',
        GAS_TREASURY_ADDRESSES: treasury.address,
      });
      attachRelayer(env);

      // 5. 核对 TS 离线推导的 CREATE2 地址与 Solidity depositAddress(bytes32) 逐字节一致
      const tsDepositAddr = deriveUserBaseDepositAddress(env, alice.address)!;
      const depAddrSel = '0x' + Buffer.from(
        (await import('@noble/hashes/sha3.js')).keccak_256(new TextEncoder().encode('depositAddress(bytes32)')).subarray(0, 4),
      ).toString('hex');
      const onchainDepositRaw = await rpc.ethCall(
        vaultAddress,
        depAddrSel + normAddressToBytes32(alice.address).slice(2),
        'latest',
      );
      const onchainDepositAddr = checksumAddress('0x' + onchainDepositRaw.slice(-40));
      expect(tsDepositAddr).toBe(onchainDepositAddr);
      expect(computeCreate2Address(vaultAddress, normAddressToBytes32(alice.address), sweeperInitCodeHash)).toBe(
        onchainDepositAddr,
      );

      // 6. 模拟交易所直接提币 50 USDC 到 Alice 专属充值地址（此时 NormVault 自身余额为 0！）
      const mintSel = '0x40c10f19'; // mint(address,uint256)
      const mintCalldata =
        mintSel +
        tsDepositAddr.slice(2).toLowerCase().padStart(64, '0') +
        (50_000_000n).toString(16).padStart(64, '0');
      const mintTx = await rpc.call<string>('eth_sendTransaction', [{ from: SIGNER_ADDR, to: usdcAddress, data: mintCalldata }]);
      await waitReceipt(mintTx);
      expect(await rpc.getErc20Balance(usdcAddress, vaultAddress)).toBe(0n);

      // 7. 抄水表同步入账
      const sync1 = await syncBaseDeposit(env, alice.address);
      expect(sync1.credited_nanos).toBe(50_000_000_000);
      expect(sync1.unswept_usdc_raw).toBe(50_000_000);

      // 8. Alice 发起 $20 代发直提（Vault 现金为 0，RelayerDO 自动触发原子 sweepAndWithdraw！）
      const relayW = await createUserWithdrawal(env, alice.address, {
        recipient: EXCHANGE_RECIPIENT,
        amount_nanos: 20_000_000_000,
        mode: 'relay',
      });
      expect(relayW.withdrawal.status).toBe('confirmed');
      expect(relayW.withdrawal.tx_hash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(relayW.withdrawal.relay_fee_nanos).toBe(RELAY_FEE_NANOS);
      expect(relayW.withdrawal.net_usdc_raw).toBe(19_990_000); // $19.99

      // 核对链上余额：交易所收到 19.99 USDC，Vault 留下 30.01 USDC，充值地址已清空
      expect(await rpc.getErc20Balance(usdcAddress, EXCHANGE_RECIPIENT)).toBe(19_990_000n);
      expect(await rpc.getErc20Balance(usdcAddress, vaultAddress)).toBe(30_010_000n);
      expect(await rpc.getErc20Balance(usdcAddress, tsDepositAddr)).toBe(0n);

      // 核对水表已被清零未归集标记，再次同步 0 增量
      const wmAfter = db
        .prepare('SELECT unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?')
        .get(alice.address, BASE_USDC_RAIL) as { unswept_usdc_raw: number };
      expect(wmAfter.unswept_usdc_raw).toBe(0);
      const sync2 = await syncBaseDeposit(env, alice.address);
      expect(sync2.credited_nanos).toBe(0);
      expect(sync2.swept_usdc_raw).toBe(50_000_000);

      // 9. Alice 发起 $5 钱包自领（0 手续费），由任意外部钱包用 EIP-1559 交易在链上自领
      const selfW = await createUserWithdrawal(env, alice.address, {
        recipient: EXCHANGE_RECIPIENT,
        amount_nanos: 5_000_000_000,
        mode: 'self',
      });
      expect(selfW.withdrawal.status).toBe('self_claim');

      const selfClaimerAddr = evmAddressFromPrivateKey(SELF_CLAIMER_KEY);
      const claimData = encodeWithdrawCall(
        selfW.withdrawal.withdraw_id_hex,
        selfW.withdrawal.recipient,
        BigInt(selfW.withdrawal.net_usdc_raw),
        selfW.withdrawal.voucher_sig,
      );
      const [nonce, fees] = await Promise.all([
        rpc.getTransactionCount(selfClaimerAddr, 'pending'),
        rpc.getFeeParams(),
      ]);
      const { rawTx } = signEip1559Transaction(SELF_CLAIMER_KEY, {
        chainId: 31337n,
        nonce,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        maxFeePerGas: fees.maxFeePerGas,
        gasLimit: 180_000n,
        to: vaultAddress,
        data: claimData,
      });
      const claimHash = await rpc.sendRawTransaction(rawTx);
      let claimReceipt = await rpc.getTransactionReceipt(claimHash);
      for (let i = 0; !claimReceipt && i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        claimReceipt = await rpc.getTransactionReceipt(claimHash);
      }
      expect(claimReceipt?.status).toBe('0x1');
      expect(await rpc.getErc20Balance(usdcAddress, EXCHANGE_RECIPIENT)).toBe(24_990_000n);

      // 刷新状态 → 自动确认
      const refreshed = await refreshUserWithdrawal(env, alice.address, selfW.withdrawal.id);
      expect(refreshed.status).toBe('confirmed');

      // 同一张支票绝不能重放
      await expect(rpc.estimateGas(selfClaimerAddr, vaultAddress, claimData)).rejects.toThrow();

      // 10. 站点提取实收 Gas（$0.01 代发费）走同一条无特权支票 + RelayerDO 路径
      const snap = await getReserveSnapshot(env);
      expect(snap.withdrawable_gas_nanos).toBe(10_000_000); // 恰好 $0.01
      const gasW = await createGasWithdrawal(env, treasury.address, {
        recipient: TREASURY_RECIPIENT,
        amount_nanos: 10_000_000,
        mode: 'relay',
      });
      expect(gasW.status).toBe('confirmed');
      expect(await rpc.getErc20Balance(usdcAddress, TREASURY_RECIPIENT)).toBe(10_000n);
      // 最终链上 Vault 剩余 25.00 USDC，恰好等于 Alice 剩余可用余额 $25.00，一分不差！
      const vaultRemaining = await rpc.getErc20Balance(usdcAddress, vaultAddress);
      expect(vaultRemaining).toBe(25_000_000n);
      const finalSnap = await getReserveSnapshot(env);
      expect(finalSnap.positive_balances_nanos).toBe(25_000_000_000);
      expect(finalSnap.expected_onchain_usdc_nanos).toBe(25_000_000_000);
      expect(finalSnap.withdrawable_gas_nanos).toBe(0);
      expect(decodeUint256('0x' + vaultRemaining.toString(16).padStart(64, '0'))).toBe(25_000_000n);
    },
    30_000,
  );
});
