/**
 * 无权限 Base 代发中继（Cloudflare Durable Object · SQLite 存储后端）。
 *
 * 定位与安全边界：
 *   - 本对象持有的 `RELAYER_ETH_KEY` 在 `NormVault` 合约里**没有任何特权**：它只负责花极少量
 *     Base ETH（约 $0.0002/笔）替用户把已经签好名的 EIP-712 支票广播上链，让用户可以直接提现到交易所。
 *   - 串行队列保证单实例顺序拿 Nonce，绝不并发撞车。
 *   - 金库现金不足时自动读取 D1 `deposit_watermarks` 里未归集地址，调用 `NormVault.sweepAndWithdraw`
 *     在同一笔交易里原子完成归集与出金。
 *   - 无待处理交易时不设 alarm，彻底零空转成本。
 */
import { baseVaultConfig, type Env } from './env';
import {
  BaseRpcClient,
  encodeSweepAndWithdrawCall,
  encodeSweepBatchCall,
  encodeWithdrawCall,
  evmAddressFromPrivateKey,
  normAddressToBytes32,
  signEip1559Transaction,
} from './evm';
import { nowSeconds } from './ids';
import { errorSummary, logError } from './log';
import { BASE_USDC_RAIL, type WithdrawalStatus } from './vault';

type WithdrawalTable = 'withdrawals' | 'gas_withdrawals';

type RelayRow = {
  id: string;
  withdraw_id_hex: string;
  mode: 'relay' | 'self';
  recipient: string;
  net_usdc_raw: number;
  voucher_sig: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  updated_at: number;
};

type SubmitResult = {
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
};

const MAX_SWEEP_BATCH = 20;
const RESUBMIT_TIMEOUT_SECONDS = 60;
const FAST_ALARM_MS = 4_000;
const SLOW_ALARM_MS = 15_000;
const NONCE_STORAGE_KEY = 'relayer:next_nonce';

function sweptKey(txHash: string): string {
  return `relayer:swept:${txHash.toLowerCase()}`;
}

function isNonceOrMempoolError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('nonce too low') ||
    lower.includes('already known') ||
    lower.includes('replacement transaction underpriced') ||
    lower.includes('nonce has already been used')
  );
}

export class BaseRelayerDO {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly rpcFactory: (url: string | string[]) => BaseRpcClient;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    state: DurableObjectState,
    env: Env,
    rpcFactory: (url: string | string[]) => BaseRpcClient = (url) => new BaseRpcClient(url),
  ) {
    this.state = state;
    this.env = env;
    this.rpcFactory = rpcFactory;
  }

  /** 串行化本 DO 内所有写链与 Nonce 分配操作，杜绝并发 Nonce 冲突。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/submit') {
      const body = (await request.json().catch(() => null)) as { table?: string; id?: string } | null;
      const table = body?.table === 'gas_withdrawals' ? 'gas_withdrawals' : body?.table === 'withdrawals' ? 'withdrawals' : null;
      const id = typeof body?.id === 'string' && body.id.length > 0 ? body.id : null;
      if (!table || !id) {
        return Response.json({ error: 'invalid_request' }, { status: 400 });
      }
      const result = await this.enqueue(() => this.processWithdrawal(table, id));
      return Response.json(result);
    }

    if (request.method === 'POST' && url.pathname === '/sweep') {
      const result = await this.enqueue(() => this.sweepUnswept());
      return Response.json(result);
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      const cfg = baseVaultConfig(this.env);
      const key = this.env.RELAYER_ETH_KEY?.trim() ?? '';
      if (!cfg.enabled || !key) {
        return Response.json({ enabled: false, relayer_address: null, eth_balance_wei: null });
      }
      const relayerAddress = evmAddressFromPrivateKey(key);
      const rpc = this.rpcFactory(cfg.rpcUrls);
      const [ethBalance, nextNonce] = await Promise.all([
        rpc.getEthBalance(relayerAddress).catch(() => null),
        this.state.storage.get<string>(NONCE_STORAGE_KEY),
      ]);
      return Response.json({
        enabled: true,
        relayer_address: relayerAddress,
        eth_balance_wei: ethBalance !== null ? ethBalance.toString() : null,
        stored_next_nonce: nextNonce ?? null,
      });
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.enqueue(async () => {
      const cfg = baseVaultConfig(this.env);
      if (!cfg.enabled || !this.env.RELAYER_ETH_KEY?.trim()) return;

      const [userRows, gasRows] = await Promise.all([
        this.env.DB.prepare(
          `SELECT id FROM withdrawals
            WHERE mode = 'relay' AND status IN ('pending', 'submitted')
            ORDER BY id ASC LIMIT 10`,
        ).all<{ id: string }>(),
        this.env.DB.prepare(
          `SELECT id FROM gas_withdrawals
            WHERE mode = 'relay' AND status IN ('pending', 'submitted')
            ORDER BY id ASC LIMIT 10`,
        ).all<{ id: string }>(),
      ]);

      let hasPending = false;
      let hasError = false;

      for (const row of userRows.results) {
        const res = await this.processWithdrawal('withdrawals', row.id);
        if (res.status !== 'confirmed') hasPending = true;
        if (res.last_error) hasError = true;
      }
      for (const row of gasRows.results) {
        const res = await this.processWithdrawal('gas_withdrawals', row.id);
        if (res.status !== 'confirmed') hasPending = true;
        if (res.last_error) hasError = true;
      }

      if (hasPending) {
        await this.scheduleAlarm(hasError ? SLOW_ALARM_MS : FAST_ALARM_MS);
      }
    });
  }

  private async scheduleAlarm(delayMs: number): Promise<void> {
    const target = Date.now() + delayMs;
    const current = await this.state.storage.getAlarm();
    if (current === null || current > target) {
      await this.state.storage.setAlarm(target);
    }
  }

  private async markSweptConfirmed(txHash: string | null): Promise<void> {
    if (!txHash) return;
    const key = sweptKey(txHash);
    const addresses = await this.state.storage.get<string[]>(key);
    if (!addresses || addresses.length === 0) return;
    const now = nowSeconds();
    const statements = addresses.map((addr) =>
      this.env.DB.prepare(
        'UPDATE deposit_watermarks SET unswept_usdc_raw = 0, updated_at = ? WHERE address = ? AND rail = ?',
      ).bind(now, addr, BASE_USDC_RAIL),
    );
    await this.env.DB.batch(statements);
    await this.state.storage.delete(key);
  }

  private async allocateNonce(rpc: BaseRpcClient, relayerAddress: string): Promise<bigint> {
    const chainNonce = await rpc.getTransactionCount(relayerAddress, 'pending');
    const storedRaw = await this.state.storage.get<string>(NONCE_STORAGE_KEY);
    if (storedRaw && /^\d+$/.test(storedRaw)) {
      const stored = BigInt(storedRaw);
      if (stored > chainNonce) return stored;
    }
    return chainNonce;
  }

  private async recordNonceUsed(nonce: bigint): Promise<void> {
    await this.state.storage.put(NONCE_STORAGE_KEY, (nonce + 1n).toString());
  }

  private async resetStoredNonce(): Promise<void> {
    await this.state.storage.delete(NONCE_STORAGE_KEY);
  }

  /** 为金库补齐现金：挑出金额最大的未归集充值地址（上限 MAX_SWEEP_BATCH 个）。 */
  private async selectUnsweptAddresses(deficitRaw: bigint): Promise<string[]> {
    const { results } = await this.env.DB.prepare(
      `SELECT address, unswept_usdc_raw
         FROM deposit_watermarks
        WHERE rail = ? AND unswept_usdc_raw > 0
        ORDER BY unswept_usdc_raw DESC
        LIMIT ?`,
    )
      .bind(BASE_USDC_RAIL, MAX_SWEEP_BATCH)
      .all<{ address: string; unswept_usdc_raw: number }>();

    if (results.length === 0) return [];
    const chosen: string[] = [];
    let covered = 0n;
    for (const row of results) {
      chosen.push(row.address);
      covered += BigInt(row.unswept_usdc_raw);
      // 补足缺口后再顺手最多多捎带 3 个高额地址，摊薄单次基础 Gas。
      if (deficitRaw > 0n && covered >= deficitRaw && chosen.length >= 4) {
        break;
      }
    }
    return chosen;
  }

  private async loadRow(table: WithdrawalTable, id: string): Promise<RelayRow | null> {
    const sql =
      table === 'withdrawals'
        ? 'SELECT id, withdraw_id_hex, mode, recipient, net_usdc_raw, voucher_sig, status, tx_hash, last_error, updated_at FROM withdrawals WHERE id = ?'
        : 'SELECT id, withdraw_id_hex, mode, recipient, net_usdc_raw, voucher_sig, status, tx_hash, last_error, updated_at FROM gas_withdrawals WHERE id = ?';
    return this.env.DB.prepare(sql).bind(id).first<RelayRow>();
  }

  private async updateRow(
    table: WithdrawalTable,
    id: string,
    patch: { status: WithdrawalStatus; txHash: string | null; lastError: string | null },
  ): Promise<void> {
    const now = nowSeconds();
    const sql =
      table === 'withdrawals'
        ? 'UPDATE withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?'
        : 'UPDATE gas_withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?';
    await this.env.DB.prepare(sql).bind(patch.status, patch.txHash, patch.lastError, now, id).run();
  }

  async processWithdrawal(table: WithdrawalTable, id: string): Promise<SubmitResult> {
    const row = await this.loadRow(table, id);
    if (!row) {
      return { status: 'failed', tx_hash: null, last_error: 'record_not_found' };
    }
    if (row.status === 'confirmed' || row.mode !== 'relay') {
      return { status: row.status, tx_hash: row.tx_hash, last_error: row.last_error };
    }

    const cfg = baseVaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
      return { status: row.status, tx_hash: row.tx_hash, last_error: 'relayer_not_configured' };
    }

    const rpc = this.rpcFactory(cfg.rpcUrls);

    try {
      // 1. 先检查链上支票是否已兑付（无论由本中继还是用户自领，都幂等标为 confirmed）。
      const alreadyUsed = await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
      if (alreadyUsed) {
        await this.markSweptConfirmed(row.tx_hash);
        await this.updateRow(table, id, { status: 'confirmed', txHash: row.tx_hash, lastError: null });
        return { status: 'confirmed', tx_hash: row.tx_hash, last_error: null };
      }

      // 2. 若已广播过一笔交易，先查回执。
      if (row.status === 'submitted' && row.tx_hash) {
        const receipt = await rpc.getTransactionReceipt(row.tx_hash);
        if (receipt) {
          if (receipt.status === '0x1') {
            await this.markSweptConfirmed(row.tx_hash);
            await this.updateRow(table, id, { status: 'confirmed', txHash: row.tx_hash, lastError: null });
            return { status: 'confirmed', tx_hash: row.tx_hash, last_error: null };
          }
          // 交易 revert：清空旧 tx_hash，重新构造（可能会带上最新待归集地址）。
          await this.state.storage.delete(sweptKey(row.tx_hash));
          await this.resetStoredNonce();
        } else {
          const age = nowSeconds() - row.updated_at;
          if (age < RESUBMIT_TIMEOUT_SECONDS) {
            await this.scheduleAlarm(FAST_ALARM_MS);
            return { status: 'submitted', tx_hash: row.tx_hash, last_error: null };
          }
          // 超过 60 秒未进块：重置 nonce 并准备重发。
          await this.resetStoredNonce();
        }
      }

      // 3. 检查 Vault 现金余额；不够则查未归集地址，构造原子 sweepAndWithdraw。
      const amountRaw = BigInt(row.net_usdc_raw);
      const vaultBalance = await rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest');
      let sweptAddresses: string[] = [];
      let calldata: string;

      if (vaultBalance < amountRaw) {
        const deficit = amountRaw - vaultBalance;
        sweptAddresses = await this.selectUnsweptAddresses(deficit);
        if (sweptAddresses.length === 0) {
          const msg = '金库现金暂时不足且暂无已知待归集充值地址，等待后续充值同步或稍后重试';
          await this.updateRow(table, id, { status: 'pending', txHash: null, lastError: msg });
          await this.scheduleAlarm(SLOW_ALARM_MS);
          return { status: 'pending', tx_hash: null, last_error: msg };
        }
        const pubkeys = sweptAddresses.map((addr) => normAddressToBytes32(addr));
        calldata = encodeSweepAndWithdrawCall(
          pubkeys,
          row.withdraw_id_hex,
          row.recipient,
          amountRaw,
          row.voucher_sig,
        );
      } else {
        calldata = encodeWithdrawCall(row.withdraw_id_hex, row.recipient, amountRaw, row.voucher_sig);
      }

      // 4. 估算 Gas、拿 Nonce、签 EIP-1559 交易并广播。
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, cfg.vaultAddress, calldata),
        rpc.getFeeParams(),
        this.allocateNonce(rpc, relayerAddress),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: cfg.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 120_000n ? gasLimit : 120_000n,
        to: cfg.vaultAddress,
        data: calldata,
      });

      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      await this.recordNonceUsed(nonce);
      if (sweptAddresses.length > 0) {
        await this.state.storage.put(sweptKey(finalHash), sweptAddresses);
      }

      // 本地节点（如 Anvil 即时出块）或极快确认时顺手查一次回执；没出块就留给 alarm 4 秒后查。
      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
        await this.updateRow(table, id, { status: 'confirmed', txHash: finalHash, lastError: null });
        return { status: 'confirmed', tx_hash: finalHash, last_error: null };
      }

      await this.updateRow(table, id, { status: 'submitted', txHash: finalHash, lastError: null });
      await this.scheduleAlarm(FAST_ALARM_MS);
      return { status: 'submitted', tx_hash: finalHash, last_error: null };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce();
      }
      logError('relayer_process_failed', error, { table, id });
      await this.updateRow(table, id, {
        status: row.tx_hash ? 'submitted' : 'pending',
        txHash: row.tx_hash,
        lastError: msg.slice(0, 400),
      });
      await this.scheduleAlarm(SLOW_ALARM_MS);
      return {
        status: row.tx_hash ? 'submitted' : 'pending',
        tx_hash: row.tx_hash,
        last_error: msg.slice(0, 400),
      };
    }
  }

  /** 顺手把达到阈值的未归集充值地址批量扫回金库（无权限操作，任何人均可触发）。 */
  async sweepUnswept(): Promise<{ swept_count: number; tx_hash: string | null }> {
    const cfg = baseVaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
      return { swept_count: 0, tx_hash: null };
    }

    const addresses = await this.selectUnsweptAddresses(0n);
    if (addresses.length === 0) return { swept_count: 0, tx_hash: null };

    const rpc = this.rpcFactory(cfg.rpcUrls);
    try {
      const pubkeys = addresses.map((addr) => normAddressToBytes32(addr));
      const calldata = encodeSweepBatchCall(pubkeys);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, cfg.vaultAddress, calldata),
        rpc.getFeeParams(),
        this.allocateNonce(rpc, relayerAddress),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: cfg.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 120_000n ? gasLimit : 120_000n,
        to: cfg.vaultAddress,
        data: calldata,
      });
      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      await this.recordNonceUsed(nonce);
      await this.state.storage.put(sweptKey(finalHash), addresses);

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
      }
      return { swept_count: addresses.length, tx_hash: finalHash };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce();
      }
      logError('relayer_sweep_failed', error, { count: addresses.length });
      return { swept_count: 0, tx_hash: null };
    }
  }
}
