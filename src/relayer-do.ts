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
import {
  CCTP_FORWARD_HOOK_DATA,
  EVM_BASE_DEPOSIT_RAIL,
  fetchCctpAttestation,
  fetchCctpForwardStatus,
} from './cctp';
import { baseVaultConfig, type BaseVaultConfig, type Env, type ResolvedUnifiedDepositRail } from './env';
import {
  BaseRpcClient,
  encodeReceiveMessageCall,
  encodeSweepAndWithdrawCall,
  encodeSweepAndWithdrawViaCctpCall,
  encodeSweepBatchCall,
  encodeWithdrawCall,
  encodeWithdrawViaCctpCall,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  normAddressToBytes32,
  signEip1559Transaction,
} from './evm';
import { nowSeconds, uuidv7 } from './ids';
import { errorSummary, logError } from './log';
import { BASE_USDC_RAIL, type CctpSweepRow, type WithdrawalStatus } from './vault';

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
  created_at: number;
  updated_at: number;
  cctp_salt_hex?: string | null;
  cctp_dest_domain?: number | null;
  cctp_max_fee_raw?: number | null;
  cctp_min_finality?: number | null;
  cctp_hook_data?: string | null;
  cctp_dest_tx_hash?: string | null;
  cctp_forward_state?: string | null;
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
const CCTP_SWEEP_ALARM_MS = 30_000;
/** CCTP Forwarding 后台轮询上限：1 小时（Fast Transfer 正常约 20 秒；超期后停止后台唤醒，用户仍可手动点刷新）。 */
const CCTP_ALARM_MAX_AGE_SECONDS = 3_600;
/** CCTP Standard 归集后台轮询上限：2 小时（Standard Transfer 正常约 15 分钟）。 */
const CCTP_SWEEP_MAX_AGE_SECONDS = 7_200;
const BASE_NONCE_STORAGE_KEY = 'relayer:next_nonce';

type SweptRecord = string[] | { rail: string; addresses: string[] };

function nonceKeyForChain(chainId: bigint, baseChainId: bigint): string {
  return chainId === baseChainId ? BASE_NONCE_STORAGE_KEY : `relayer:next_nonce:${chainId.toString()}`;
}

function isNonceAlreadyUsedCctpError(msg: string): boolean {
  return msg.toLowerCase().includes('nonce already used');
}

function isCctpRow(row: RelayRow): boolean {
  return (
    row.cctp_dest_domain !== null &&
    row.cctp_dest_domain !== undefined &&
    Boolean(row.cctp_salt_hex) &&
    row.cctp_max_fee_raw !== null &&
    row.cctp_max_fee_raw !== undefined &&
    row.cctp_min_finality !== null &&
    row.cctp_min_finality !== undefined
  );
}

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
  private readonly irisFetcher: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    state: DurableObjectState,
    env: Env,
    rpcFactory: (url: string | string[]) => BaseRpcClient = (url) => new BaseRpcClient(url),
    irisFetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.state = state;
    this.env = env;
    this.rpcFactory = rpcFactory;
    this.irisFetcher = (input, init) => irisFetcher(input, init);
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
      const body = (await request.json().catch(() => null)) as { rail?: unknown } | null;
      const rail = typeof body?.rail === 'string' && body.rail.trim().length > 0 ? body.rail.trim() : undefined;
      const result = await this.enqueue(() => this.sweepUnswept(rail));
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
        this.state.storage.get<string>(BASE_NONCE_STORAGE_KEY),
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

      const cutoff = nowSeconds() - CCTP_ALARM_MAX_AGE_SECONDS;
      const sweepCutoff = nowSeconds() - CCTP_SWEEP_MAX_AGE_SECONDS;
      const [userRows, gasRows, sweepRows] = await Promise.all([
        this.env.DB.prepare(
          `SELECT id FROM withdrawals
            WHERE mode = 'relay'
              AND status IN ('pending', 'submitted')
              AND COALESCE(cctp_forward_state, '') != 'FAILED'
              AND (cctp_forward_state IS NULL OR created_at >= ?)
            ORDER BY id ASC LIMIT 10`,
        )
          .bind(cutoff)
          .all<{ id: string }>(),
        this.env.DB.prepare(
          `SELECT id FROM gas_withdrawals
            WHERE mode = 'relay' AND status IN ('pending', 'submitted')
            ORDER BY id ASC LIMIT 10`,
        ).all<{ id: string }>(),
        this.env.DB.prepare(
          `SELECT id FROM cctp_sweeps
            WHERE status IN ('burning', 'attesting', 'minting')
              AND created_at >= ?
            ORDER BY id ASC LIMIT 10`,
        )
          .bind(sweepCutoff)
          .all<{ id: string }>(),
      ]);

      let hasPending = false;
      let hasError = false;
      let hasAttestingSweep = false;

      // 先推进在途的 Spoke -> Base CCTP 归集，尽量让 Base Vault 先拿到现金再兑付提现。
      for (const row of sweepRows.results) {
        const res = await this.processCctpSweep(row.id);
        if (res.status === 'burning' || res.status === 'minting') hasPending = true;
        if (res.status === 'attesting') hasAttestingSweep = true;
        if (res.last_error) hasError = true;
      }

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
      } else if (hasAttestingSweep) {
        await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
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

  private async markSweptConfirmed(txHash: string | null, extraStatements: D1PreparedStatement[] = []): Promise<void> {
    const key = txHash ? sweptKey(txHash) : null;
    const raw = key ? await this.state.storage.get<SweptRecord>(key) : undefined;
    const rail = Array.isArray(raw) ? BASE_USDC_RAIL : (raw?.rail ?? BASE_USDC_RAIL);
    const addresses = Array.isArray(raw) ? raw : (raw?.addresses ?? []);
    const now = nowSeconds();
    const statements: D1PreparedStatement[] = [
      ...addresses.map((addr) =>
        this.env.DB.prepare(
          'UPDATE deposit_watermarks SET unswept_usdc_raw = 0, updated_at = ? WHERE address = ? AND rail = ?',
        ).bind(now, addr, rail),
      ),
      ...extraStatements,
    ];
    if (statements.length > 0) {
      await this.env.DB.batch(statements);
    }
    if (key && raw) {
      await this.state.storage.delete(key);
    }
  }

  private async allocateNonce(
    rpc: BaseRpcClient,
    relayerAddress: string,
    nonceKey = BASE_NONCE_STORAGE_KEY,
  ): Promise<bigint> {
    const chainNonce = await rpc.getTransactionCount(relayerAddress, 'pending');
    const storedRaw = await this.state.storage.get<string>(nonceKey);
    if (storedRaw && /^\d+$/.test(storedRaw)) {
      const stored = BigInt(storedRaw);
      if (stored > chainNonce) return stored;
    }
    return chainNonce;
  }

  private async recordNonceUsed(nonce: bigint, nonceKey = BASE_NONCE_STORAGE_KEY): Promise<void> {
    await this.state.storage.put(nonceKey, (nonce + 1n).toString());
  }

  private async resetStoredNonce(nonceKey = BASE_NONCE_STORAGE_KEY): Promise<void> {
    await this.state.storage.delete(nonceKey);
  }

  /** 为金库补齐现金：挑出指定链路金额最大的未归集充值地址（上限 MAX_SWEEP_BATCH 个）。 */
  private async selectUnsweptForRail(
    rail: string,
    deficitRaw: bigint,
  ): Promise<{ addresses: string[]; totalRaw: bigint }> {
    const { results } = await this.env.DB.prepare(
      `SELECT address, unswept_usdc_raw
         FROM deposit_watermarks
        WHERE rail = ? AND unswept_usdc_raw > 0
        ORDER BY unswept_usdc_raw DESC
        LIMIT ?`,
    )
      .bind(rail, MAX_SWEEP_BATCH)
      .all<{ address: string; unswept_usdc_raw: number }>();

    if (results.length === 0) return { addresses: [], totalRaw: 0n };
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
    return { addresses: chosen, totalRaw: covered };
  }

  private async selectUnsweptAddresses(deficitRaw: bigint): Promise<string[]> {
    const { addresses } = await this.selectUnsweptForRail(BASE_USDC_RAIL, deficitRaw);
    return addresses;
  }

  private async loadRow(table: WithdrawalTable, id: string): Promise<RelayRow | null> {
    const sql =
      table === 'withdrawals'
        ? `SELECT id, withdraw_id_hex, mode, recipient, net_usdc_raw, voucher_sig, status, tx_hash, last_error,
                  created_at, updated_at, cctp_salt_hex, cctp_dest_domain, cctp_max_fee_raw, cctp_min_finality,
                  cctp_hook_data, cctp_dest_tx_hash, cctp_forward_state
             FROM withdrawals WHERE id = ?`
        : `SELECT id, withdraw_id_hex, mode, recipient, net_usdc_raw, voucher_sig, status, tx_hash, last_error,
                  created_at, updated_at
             FROM gas_withdrawals WHERE id = ?`;
    return this.env.DB.prepare(sql).bind(id).first<RelayRow>();
  }

  private async updateRow(
    table: WithdrawalTable,
    id: string,
    patch: {
      status: WithdrawalStatus;
      txHash: string | null;
      lastError: string | null;
      cctpDestTxHash?: string | null;
      cctpForwardState?: string | null;
    },
  ): Promise<void> {
    const now = nowSeconds();
    if (table === 'withdrawals' && (patch.cctpDestTxHash !== undefined || patch.cctpForwardState !== undefined)) {
      await this.env.DB.prepare(
        `UPDATE withdrawals
            SET status = ?, tx_hash = ?, last_error = ?,
                cctp_dest_tx_hash = COALESCE(?, cctp_dest_tx_hash),
                cctp_forward_state = ?,
                updated_at = ?
          WHERE id = ?`,
      )
        .bind(
          patch.status,
          patch.txHash,
          patch.lastError,
          patch.cctpDestTxHash ?? null,
          patch.cctpForwardState ?? null,
          now,
          id,
        )
        .run();
      return;
    }
    const sql =
      table === 'withdrawals'
        ? 'UPDATE withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?'
        : 'UPDATE gas_withdrawals SET status = ?, tx_hash = ?, last_error = ?, updated_at = ? WHERE id = ?';
    await this.env.DB.prepare(sql).bind(patch.status, patch.txHash, patch.lastError, now, id).run();
  }

  /** Base 销毁交易已上链后，轮询 Circle Iris v2 追踪 Forwarding Service 目标链 Mint 结果。 */
  private async syncCctpForwarding(
    table: WithdrawalTable,
    row: RelayRow,
    cfg: BaseVaultConfig,
    sourceTxHash: string,
  ): Promise<SubmitResult> {
    const forward = await fetchCctpForwardStatus(cfg.cctpIrisApiUrl, sourceTxHash, this.irisFetcher);
    if (forward.forwardState === 'CONFIRMED') {
      await this.updateRow(table, row.id, {
        status: 'confirmed',
        txHash: sourceTxHash,
        lastError: null,
        cctpDestTxHash: forward.forwardTxHash,
        cctpForwardState: 'CONFIRMED',
      });
      return { status: 'confirmed', tx_hash: sourceTxHash, last_error: null };
    }
    if (forward.forwardState === 'FAILED') {
      const msg = 'Circle Forwarding 自动转发失败，可凭 Base 销毁交易通过 Circle Attestation 在目标链手动领取';
      await this.updateRow(table, row.id, {
        status: 'submitted',
        txHash: sourceTxHash,
        lastError: msg,
        cctpForwardState: 'FAILED',
      });
      return { status: 'submitted', tx_hash: sourceTxHash, last_error: msg };
    }
    await this.updateRow(table, row.id, {
      status: 'submitted',
      txHash: sourceTxHash,
      lastError: null,
      cctpForwardState: 'PENDING',
    });
    if (nowSeconds() - row.created_at < CCTP_ALARM_MAX_AGE_SECONDS) {
      await this.scheduleAlarm(SLOW_ALARM_MS);
    }
    return { status: 'submitted', tx_hash: sourceTxHash, last_error: null };
  }

  private buildWithdrawalCall(
    cfg: BaseVaultConfig & { vaultAddress: string },
    row: RelayRow,
    sweptAddresses: string[],
  ): { to: string; calldata: string } {
    const amountRaw = BigInt(row.net_usdc_raw);
    const pubkeys = sweptAddresses.map((addr) => normAddressToBytes32(addr));

    if (isCctpRow(row)) {
      if (!cfg.cctpRouterAddress) {
        throw new Error('BASE_CCTP_ROUTER_ADDRESS 未配置，无法代发 CCTP 跨链提现');
      }
      const cctpParams = {
        saltHex: row.cctp_salt_hex!,
        destinationDomain: row.cctp_dest_domain!,
        mintRecipientBytes32: evmAddressToBytes32(row.recipient),
        amountUsdcRaw: amountRaw,
        maxFeeUsdcRaw: BigInt(row.cctp_max_fee_raw!),
        minFinalityThreshold: row.cctp_min_finality!,
        hookDataHex: row.cctp_hook_data ?? CCTP_FORWARD_HOOK_DATA,
        signatureHex: row.voucher_sig,
      };
      return {
        to: cfg.cctpRouterAddress,
        calldata:
          pubkeys.length > 0
            ? encodeSweepAndWithdrawViaCctpCall(pubkeys, cctpParams)
            : encodeWithdrawViaCctpCall(cctpParams),
      };
    }

    return {
      to: cfg.vaultAddress,
      calldata:
        pubkeys.length > 0
          ? encodeSweepAndWithdrawCall(pubkeys, row.withdraw_id_hex, row.recipient, amountRaw, row.voucher_sig)
          : encodeWithdrawCall(row.withdraw_id_hex, row.recipient, amountRaw, row.voucher_sig),
    };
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
    const cctp = isCctpRow(row);
    if (cctp && !cfg.cctpRouterAddress) {
      return { status: row.status, tx_hash: row.tx_hash, last_error: 'cctp_not_configured' };
    }

    const rpc = this.rpcFactory(cfg.rpcUrls);
    let currentTxHash = row.tx_hash;

    try {
      // 0. CCTP Base 销毁已确认：无需再打 Base RPC，直接问 Circle Iris 目标链 Mint 状态。
      if (cctp && currentTxHash && row.cctp_forward_state) {
        return await this.syncCctpForwarding(table, row, cfg, currentTxHash);
      }

      // 1. 先检查链上支票是否已兑付 / 已路由（无论由本中继还是用户自领，均幂等收敛）。
      const alreadyDone = cctp
        ? await rpc.isCctpWithdrawalRouted(cfg.cctpRouterAddress!, row.withdraw_id_hex)
        : await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
      if (alreadyDone) {
        await this.markSweptConfirmed(currentTxHash);
        if (cctp && currentTxHash) {
          await this.updateRow(table, id, {
            status: 'submitted',
            txHash: currentTxHash,
            lastError: null,
            cctpForwardState: 'PENDING',
          });
          return await this.syncCctpForwarding(table, row, cfg, currentTxHash);
        }
        await this.updateRow(table, id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
        return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
      }

      // 2. 若已广播过一笔交易，先查回执。
      if (row.status === 'submitted' && currentTxHash) {
        const receipt = await rpc.getTransactionReceipt(currentTxHash);
        if (receipt) {
          if (receipt.status === '0x1') {
            await this.markSweptConfirmed(currentTxHash);
            if (cctp) {
              await this.updateRow(table, id, {
                status: 'submitted',
                txHash: currentTxHash,
                lastError: null,
                cctpForwardState: 'PENDING',
              });
              return await this.syncCctpForwarding(table, row, cfg, currentTxHash);
            }
            await this.updateRow(table, id, { status: 'confirmed', txHash: currentTxHash, lastError: null });
            return { status: 'confirmed', tx_hash: currentTxHash, last_error: null };
          }
          // 交易 revert：清空旧 tx_hash，重新构造（可能会带上最新待归集地址）。
          await this.state.storage.delete(sweptKey(currentTxHash));
          await this.resetStoredNonce();
          currentTxHash = null;
        } else {
          const age = nowSeconds() - row.updated_at;
          if (age < RESUBMIT_TIMEOUT_SECONDS) {
            await this.scheduleAlarm(FAST_ALARM_MS);
            return { status: 'submitted', tx_hash: currentTxHash, last_error: null };
          }
          // 超过 60 秒未进块：重置 nonce 并准备重发。
          await this.resetStoredNonce();
        }
      }

      // 3. 检查 Vault 现金余额；不够则先扫旧 Base 未归集地址（单笔原子），若还不够则先触发统一 Base / Spoke 归集补现。
      const amountRaw = BigInt(row.net_usdc_raw);
      let vaultBalance = await rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest');
      let sweptAddresses: string[] = [];

      if (vaultBalance < amountRaw) {
        const deficit = amountRaw - vaultBalance;
        sweptAddresses = await this.selectUnsweptAddresses(deficit);
        if (sweptAddresses.length === 0 && cfg.unifiedDepositEnabled) {
          // 优先把统一 Base 充值路由上的待归集余额直接扫入 NormVault（同链 1 块确认）；
          // 若 Base 也为空，再顺手触发任意有余额的 Spoke 链 CCTP 回流。
          const baseUnified = await this.sweepUnswept(EVM_BASE_DEPOSIT_RAIL);
          if (baseUnified.swept_count > 0) {
            vaultBalance = await rpc.getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest');
          } else {
            for (const spoke of cfg.unifiedDepositRails.filter((r) => !r.isBase)) {
              const swept = await this.sweepUnswept(spoke.rail);
              if (swept.swept_count > 0) break;
            }
          }
        }
        if (vaultBalance < amountRaw && sweptAddresses.length === 0) {
          const msg = '金库现金暂时不足，已尝试触发未归集地址回流，等待链上确认后自动重试';
          await this.updateRow(table, id, { status: 'pending', txHash: null, lastError: msg });
          await this.scheduleAlarm(SLOW_ALARM_MS);
          return { status: 'pending', tx_hash: null, last_error: msg };
        }
      }

      const { to, calldata } = this.buildWithdrawalCall(
        { ...cfg, vaultAddress: cfg.vaultAddress },
        row,
        sweptAddresses,
      );

      // 4. 估算 Gas、拿 Nonce、签 EIP-1559 交易并广播。
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, to, calldata),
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
        to,
        data: calldata,
      });

      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      currentTxHash = finalHash;
      await this.recordNonceUsed(nonce);
      if (sweptAddresses.length > 0) {
        await this.state.storage.put(sweptKey(finalHash), sweptAddresses);
      }

      // 本地节点（如 Anvil 即时出块）或极快确认时顺手查一次回执；没出块就留给 alarm 4 秒后查。
      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
        if (cctp) {
          await this.updateRow(table, id, {
            status: 'submitted',
            txHash: finalHash,
            lastError: null,
            cctpForwardState: 'PENDING',
          });
          return await this.syncCctpForwarding(table, row, cfg, finalHash);
        }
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
        status: currentTxHash ? 'submitted' : 'pending',
        txHash: currentTxHash,
        lastError: msg.slice(0, 400),
      });
      await this.scheduleAlarm(SLOW_ALARM_MS);
      return {
        status: currentTxHash ? 'submitted' : 'pending',
        tx_hash: currentTxHash,
        last_error: msg.slice(0, 400),
      };
    }
  }

  /** 推进一笔 Spoke -> Base 0 费用 CCTP Standard 归集批次（burning -> attesting -> minting -> confirmed）。 */
  async processCctpSweep(id: string): Promise<{ status: CctpSweepRow['status']; last_error: string | null }> {
    const sweep = await this.env.DB.prepare('SELECT * FROM cctp_sweeps WHERE id = ?').bind(id).first<CctpSweepRow>();
    if (!sweep) return { status: 'failed', last_error: 'sweep_not_found' };
    if (sweep.status === 'confirmed' || sweep.status === 'failed') {
      return { status: sweep.status, last_error: sweep.last_error };
    }

    const cfg = baseVaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
      return { status: sweep.status, last_error: 'relayer_not_configured' };
    }

    const spoke = cfg.unifiedDepositRails.find((r) => r.rail === sweep.rail && !r.isBase);
    const now = nowSeconds();

    try {
      // 1. burning: 等待源链 NormDepositRouter.sweepBatch 确认；确认后原子清零未归集标记并切入 attesting。
      if (sweep.status === 'burning') {
        if (!spoke) {
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('spoke_rail_disabled', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'spoke_rail_disabled' };
        }
        const spokeRpc = this.rpcFactory(spoke.rpcUrls);
        const receipt = await spokeRpc.getTransactionReceipt(sweep.source_tx_hash);
        if (!receipt) {
          if (now - sweep.created_at < RESUBMIT_TIMEOUT_SECONDS * 2) {
            await this.scheduleAlarm(FAST_ALARM_MS);
            return { status: 'burning', last_error: null };
          }
          await this.resetStoredNonce(nonceKeyForChain(spoke.chainId, cfg.chainId));
          await this.state.storage.delete(sweptKey(sweep.source_tx_hash));
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('source_burn_timeout', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'source_burn_timeout' };
        }
        if (receipt.status !== '0x1') {
          await this.resetStoredNonce(nonceKeyForChain(spoke.chainId, cfg.chainId));
          await this.state.storage.delete(sweptKey(sweep.source_tx_hash));
          await this.env.DB.prepare("UPDATE cctp_sweeps SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
            .bind('source_burn_reverted', now, sweep.id)
            .run();
          return { status: 'failed', last_error: 'source_burn_reverted' };
        }
        await this.markSweptConfirmed(sweep.source_tx_hash, [
          this.env.DB.prepare(
            "UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?",
          ).bind(now, sweep.id),
        ]);
        sweep.status = 'attesting';
      }

      const baseRpc = this.rpcFactory(cfg.rpcUrls);

      // 2. minting: Base MessageTransmitterV2.receiveMessage 已广播，等待 Base 回执确认。
      if (sweep.status === 'minting' && sweep.base_tx_hash) {
        const receipt = await baseRpc.getTransactionReceipt(sweep.base_tx_hash);
        if (receipt) {
          if (receipt.status === '0x1') {
            await this.env.DB.prepare(
              "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
            )
              .bind(now, sweep.id)
              .run();
            return { status: 'confirmed', last_error: null };
          }
          await this.resetStoredNonce(BASE_NONCE_STORAGE_KEY);
          await this.env.DB.prepare(
            "UPDATE cctp_sweeps SET status = 'attesting', base_tx_hash = NULL, last_error = ?, updated_at = ? WHERE id = ?",
          )
            .bind('base_mint_reverted', now, sweep.id)
            .run();
          sweep.status = 'attesting';
          sweep.base_tx_hash = null;
        } else if (now - sweep.updated_at < RESUBMIT_TIMEOUT_SECONDS) {
          await this.scheduleAlarm(FAST_ALARM_MS);
          return { status: 'minting', last_error: null };
        } else {
          await this.resetStoredNonce(BASE_NONCE_STORAGE_KEY);
          sweep.status = 'attesting';
        }
      }

      // 3. attesting: 向 Circle Iris 查询 Standard Transfer Attestation，拿到后直接在 Base 铸币入 NormVault。
      const att = await fetchCctpAttestation(cfg.cctpIrisApiUrl, sweep.source_domain, sweep.source_tx_hash, this.irisFetcher);
      if (!att.ready) {
        if (now - sweep.created_at < CCTP_SWEEP_MAX_AGE_SECONDS) {
          await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
        }
        return { status: 'attesting', last_error: null };
      }

      const calldata = encodeReceiveMessageCall(att.messageHex, att.attestationHex);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        baseRpc.estimateGas(relayerAddress, cfg.cctpMessageTransmitterAddress, calldata),
        baseRpc.getFeeParams(),
        this.allocateNonce(baseRpc, relayerAddress, BASE_NONCE_STORAGE_KEY),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: cfg.chainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 160_000n ? gasLimit : 160_000n,
        to: cfg.cctpMessageTransmitterAddress,
        data: calldata,
      });
      const sentHash = await baseRpc.sendRawTransaction(rawTx);
      const finalBaseHash = sentHash || txHash;
      await this.recordNonceUsed(nonce, BASE_NONCE_STORAGE_KEY);

      const instantReceipt = await baseRpc.getTransactionReceipt(finalBaseHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'confirmed', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(finalBaseHash, now, sweep.id)
          .run();
        return { status: 'confirmed', last_error: null };
      }

      await this.env.DB.prepare(
        "UPDATE cctp_sweeps SET status = 'minting', base_tx_hash = ?, last_error = NULL, updated_at = ? WHERE id = ?",
      )
        .bind(finalBaseHash, now, sweep.id)
        .run();
      await this.scheduleAlarm(FAST_ALARM_MS);
      return { status: 'minting', last_error: null };
    } catch (error) {
      const msg = errorSummary(error);
      // RECOVERY: 若外部中继或先前交易已完成 Base receiveMessage，Circle MessageTransmitterV2 会报 Nonce already used，幂等收敛为 confirmed。
      if (isNonceAlreadyUsedCctpError(msg)) {
        await this.env.DB.prepare(
          "UPDATE cctp_sweeps SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ?",
        )
          .bind(now, sweep.id)
          .run();
        return { status: 'confirmed', last_error: null };
      }
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce(BASE_NONCE_STORAGE_KEY);
      }
      logError('relayer_cctp_sweep_failed', error, { id: sweep.id, rail: sweep.rail, status: sweep.status });
      await this.env.DB.prepare('UPDATE cctp_sweeps SET last_error = ?, updated_at = ? WHERE id = ?')
        .bind(msg.slice(0, 400), now, sweep.id)
        .run();
      await this.scheduleAlarm(CCTP_SWEEP_ALARM_MS);
      return { status: sweep.status, last_error: msg.slice(0, 400) };
    }
  }

  /**
   * 顺手把未归集充值地址批量扫回金库（支持旧 Base NormVault、统一 Base NormDepositRouter 与 Arbitrum/OP/Polygon 源链）。
   * 源链归集完成后自动写入 `cctp_sweeps` 并在后台等待 Circle Attestation 0 费用铸进 Base NormVault。
   */
  async sweepUnswept(rail?: string): Promise<{ swept_count: number; tx_hash: string | null }> {
    const cfg = baseVaultConfig(this.env);
    const relayerKey = this.env.RELAYER_ETH_KEY?.trim() ?? '';
    if (!cfg.enabled || !cfg.vaultAddress || !relayerKey) {
      return { swept_count: 0, tx_hash: null };
    }

    const targetRail = rail ?? (cfg.unifiedDepositEnabled ? EVM_BASE_DEPOSIT_RAIL : BASE_USDC_RAIL);
    const unifiedSpec: ResolvedUnifiedDepositRail | null =
      targetRail === BASE_USDC_RAIL
        ? null
        : (cfg.unifiedDepositRails.find((r) => r.rail === targetRail) ?? null);

    if (targetRail !== BASE_USDC_RAIL && (!unifiedSpec || !cfg.depositRouterAddress)) {
      return { swept_count: 0, tx_hash: null };
    }

    const { addresses, totalRaw } = await this.selectUnsweptForRail(targetRail, 0n);
    if (addresses.length === 0) return { swept_count: 0, tx_hash: null };

    const contractTo = unifiedSpec ? cfg.depositRouterAddress! : cfg.vaultAddress;
    const targetChainId = unifiedSpec ? unifiedSpec.chainId : cfg.chainId;
    const targetRpcUrls = unifiedSpec ? unifiedSpec.rpcUrls : cfg.rpcUrls;
    const isSpokeCctp = unifiedSpec !== null && !unifiedSpec.isBase;
    const nonceKey = nonceKeyForChain(targetChainId, cfg.chainId);

    const rpc = this.rpcFactory(targetRpcUrls);
    try {
      const pubkeys = addresses.map((addr) => normAddressToBytes32(addr));
      const calldata = encodeSweepBatchCall(pubkeys);
      const relayerAddress = evmAddressFromPrivateKey(relayerKey);
      const [estimatedGas, feeParams, nonce] = await Promise.all([
        rpc.estimateGas(relayerAddress, contractTo, calldata),
        rpc.getFeeParams(),
        this.allocateNonce(rpc, relayerAddress, nonceKey),
      ]);
      const gasLimit = estimatedGas + estimatedGas / 3n + 30_000n;
      const { rawTx, txHash } = signEip1559Transaction(relayerKey, {
        chainId: targetChainId,
        nonce,
        maxPriorityFeePerGas: feeParams.maxPriorityFeePerGas,
        maxFeePerGas: feeParams.maxFeePerGas,
        gasLimit: gasLimit > 140_000n ? gasLimit : 140_000n,
        to: contractTo,
        data: calldata,
      });
      const sentHash = await rpc.sendRawTransaction(rawTx);
      const finalHash = sentHash || txHash;
      await this.recordNonceUsed(nonce, nonceKey);
      await this.state.storage.put(sweptKey(finalHash), { rail: targetRail, addresses });

      const now = nowSeconds();
      if (isSpokeCctp) {
        const sweepId = uuidv7();
        await this.env.DB.prepare(
          `INSERT INTO cctp_sweeps
             (id, rail, source_domain, source_chain_id, amount_usdc_raw, source_tx_hash, base_tx_hash,
              status, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'burning', NULL, ?, ?)`,
        )
          .bind(
            sweepId,
            targetRail,
            unifiedSpec.cctpDomain,
            Number(unifiedSpec.chainId),
            Number(totalRaw),
            finalHash,
            now,
            now,
          )
          .run();

        const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
        if (instantReceipt && instantReceipt.status === '0x1') {
          await this.markSweptConfirmed(finalHash, [
            this.env.DB.prepare(
              "UPDATE cctp_sweeps SET status = 'attesting', last_error = NULL, updated_at = ? WHERE id = ?",
            ).bind(now, sweepId),
          ]);
          await this.processCctpSweep(sweepId);
        } else {
          await this.scheduleAlarm(FAST_ALARM_MS);
        }
        return { swept_count: addresses.length, tx_hash: finalHash };
      }

      const instantReceipt = await rpc.getTransactionReceipt(finalHash).catch(() => null);
      if (instantReceipt && instantReceipt.status === '0x1') {
        await this.markSweptConfirmed(finalHash);
      }
      return { swept_count: addresses.length, tx_hash: finalHash };
    } catch (error) {
      const msg = errorSummary(error);
      if (isNonceOrMempoolError(msg)) {
        await this.resetStoredNonce(nonceKey);
      }
      logError('relayer_sweep_failed', error, { rail: targetRail, count: addresses.length });
      return { swept_count: 0, tx_hash: null };
    }
  }
}
