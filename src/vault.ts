/**
 * Norm 链上资金金库业务层（Base 原生 USDC · CREATE2 无私钥充值 + 单调水表 + 无权限代发/自领提现）。
 *
 * 账本不变量：
 *   1. 入金：水表 `cumulative = totalDeposited[pk] + USDC.balanceOf(depositAddress(pk))` 在同一区块快照内单调不减。
 *      通过 `deposit_watermarks(address, rail)` 上的乐观锁 `WHERE synced_usdc_raw = ?` 保证每笔增量只入账一次。
 *   2. 出金：永远不允许透支（无视测试期 `ALLOW_OVERDRAFT`）。
 *      代发提现收固定代发费（$0.01）记入 `gas_spend_nanos`，净额记入 `withdraw_nanos` 并签发永久 EIP-712 支票；
 *      用户随时可取回原始支票在链上自领逃生，Norm 无法冻结或撤回已签发支票。
 *   3. 站点实收 Gas 提取守恒式：
 *        withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
 *      单条 SQL 原子校验入库，自动剔除测试期透支负余额缺口，绝不挪用任何用户正余额。
 */
import {
  BASE_USDC_RAIL,
  CCTP_FORWARD_HOOK_DATA,
  MIN_CCTP_RECEIVE_USDC_RAW,
  fetchCctpFeeQuote,
  findWithdrawalRail,
  type WithdrawalRailSpec,
} from './cctp';
import { baseVaultConfig, canWithdrawGas, type BaseVaultConfig, type Env } from './env';
import {
  BaseRpcClient,
  computeCctpWithdrawId,
  computeCreate2Address,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  keccak256Hex,
  normAddressToBytes32,
  normalizeEvmAddress,
  signWithdrawalVoucher,
} from './evm';
import { fail } from './http';
import { nowSeconds, randomToken, uuidv7 } from './ids';
import { logError } from './log';
import { availableNanos, findPrincipal, type PrincipalCounters } from './store';

export { BASE_USDC_RAIL };

/** 1 USDC 最小单位（1e-6 USD）= 1,000 纳美元（1e-9 USD），精确整数换算。 */
export const USDC_RAW_TO_NANOS = 1_000;

/** 代发直提（含交易所直提）固定代发费：$0.01 = 10,000,000 nUSD。 */
export const RELAY_FEE_NANOS = 10_000_000;

/** 代发提现最低总额：$0.10（扣 $0.01 代发费后净提至少 $0.09）。 */
export const MIN_RELAY_WITHDRAW_NANOS = 100_000_000;

/** 自领提现最低总额：$0.01（0 手续费）。 */
export const MIN_SELF_WITHDRAW_NANOS = 10_000_000;

/** 顺手异步攒批归集的触发阈值：$50（50,000,000 raw）。 */
export const AUTO_SWEEP_THRESHOLD_RAW = 50_000_000n;

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_SAFE_USDC_RAW = BigInt(Math.floor(Number.MAX_SAFE_INTEGER / USDC_RAW_TO_NANOS));

export type WithdrawalMode = 'relay' | 'self';
export type WithdrawalStatus = 'pending' | 'submitted' | 'confirmed' | 'self_claim' | 'failed';

export type WithdrawalRow = {
  id: string;
  withdraw_id_hex: string;
  address: string;
  rail: string;
  mode: WithdrawalMode;
  recipient: string;
  gross_nanos: number;
  relay_fee_nanos: number;
  net_usdc_raw: number;
  voucher_sig: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  cctp_salt_hex: string | null;
  cctp_dest_domain: number | null;
  cctp_max_fee_raw: number | null;
  cctp_min_finality: number | null;
  cctp_hook_data: string | null;
  cctp_dest_tx_hash: string | null;
  cctp_forward_state: string | null;
};

export type CctpWithdrawalQuote = {
  rail: string;
  destination_domain: number;
  mode: WithdrawalMode;
  gross_nanos: number;
  relay_fee_nanos: number;
  burn_usdc_raw: number;
  protocol_fee_bps: number;
  protocol_fee_usdc_raw: number;
  forward_fee_usdc_raw: number;
  estimated_cctp_fee_usdc_raw: number;
  max_fee_usdc_raw: number;
  min_finality_threshold: number;
  estimated_receive_usdc_raw: number;
  min_receive_usdc_raw: number;
  estimated_seconds: number;
};

export type GasWithdrawalRow = {
  id: string;
  withdraw_id_hex: string;
  requested_by: string;
  rail: string;
  mode: WithdrawalMode;
  recipient: string;
  amount_nanos: number;
  net_usdc_raw: number;
  voucher_sig: string;
  status: WithdrawalStatus;
  tx_hash: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type ReserveSnapshot = {
  total_recharge_nanos: number;
  total_user_withdraw_nanos: number;
  total_gas_spend_nanos: number;
  positive_balances_nanos: number;
  overdraft_deficit_nanos: number;
  total_gas_withdrawn_nanos: number;
  withdrawable_gas_nanos: number;
  expected_onchain_usdc_nanos: number;
  total_unswept_usdc_raw: number;
  in_flight_cctp_usdc_raw: number;
};

export type DepositSyncResult = {
  rail: string;
  deposit_address: string;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  synced_usdc_raw: number;
  credited_nanos: number;
  balance_nanos: number;
  should_trigger_sweep: boolean;
};

export type DepositRailSyncItem = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  explorer_url: string;
  deposit_address: string;
  legacy: boolean;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  synced_usdc_raw: number;
  credited_nanos: number;
  should_trigger_sweep: boolean;
  error: string | null;
};

export type MultiDepositSyncResult = DepositSyncResult & {
  rails: DepositRailSyncItem[];
  sweep_rails: string[];
};

export type CctpSweepRow = {
  id: string;
  rail: string;
  source_domain: number;
  source_chain_id: number;
  amount_usdc_raw: number;
  source_tx_hash: string;
  base_tx_hash: string | null;
  status: 'burning' | 'attesting' | 'minting' | 'confirmed' | 'failed';
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

function requireVaultEnabled(env: Env): BaseVaultConfig & { vaultAddress: string; sweeperInitCodeHash: string } {
  const cfg = baseVaultConfig(env);
  if (!cfg.enabled || !cfg.vaultAddress || !cfg.sweeperInitCodeHash) {
    fail(503, 'vault_not_configured', 'Base USDC 链上资金通道尚未激活（合约地址未配置）');
  }
  return { ...cfg, vaultAddress: cfg.vaultAddress, sweeperInitCodeHash: cfg.sweeperInitCodeHash };
}

function requireWithdrawSigner(env: Env): {
  cfg: BaseVaultConfig & { vaultAddress: string; sweeperInitCodeHash: string };
  signerKey: string;
  signerAddress: string;
} {
  const cfg = requireVaultEnabled(env);
  const signerKey = env.WITHDRAW_SIGNER_KEY?.trim() ?? '';
  if (!signerKey) {
    fail(503, 'withdraw_signer_not_configured', '提现签名密钥尚未配置，暂无法签发链上支票');
  }
  const derivedAddress = evmAddressFromPrivateKey(signerKey);
  if (cfg.signerAddress && derivedAddress !== cfg.signerAddress) {
    fail(500, 'withdraw_signer_mismatch', '提现签名密钥与公开配置的合约 SIGNER 地址不一致，已拒绝签发');
  }
  return { cfg, signerKey, signerAddress: derivedAddress };
}

/** 根据用户 Norm 公钥（base58）离线确定性推导旧 Base NormVault 专属充值地址。 */
export function deriveUserBaseDepositAddress(env: Env, normAddress: string): string | null {
  const cfg = baseVaultConfig(env);
  if (!cfg.enabled || !cfg.vaultAddress || !cfg.sweeperInitCodeHash) return null;
  const pubkeyBytes32 = normAddressToBytes32(normAddress);
  return computeCreate2Address(cfg.vaultAddress, pubkeyBytes32, cfg.sweeperInitCodeHash);
}

/** 根据用户 Norm 公钥（base58）离线确定性推导全 EVM 统一充值地址（NormDepositRouter）。 */
export function deriveUserUnifiedDepositAddress(env: Env, normAddress: string): string | null {
  const cfg = baseVaultConfig(env);
  if (!cfg.unifiedDepositEnabled || !cfg.depositRouterAddress) return null;
  const pubkeyBytes32 = normAddressToBytes32(normAddress);
  return computeCreate2Address(cfg.depositRouterAddress, pubkeyBytes32, cfg.depositSweeperInitCodeHash);
}

/** 校验 EVM 收款地址，拒绝非法格式、错误 EIP-55 校验和与全零黑洞地址。 */
export function parseRecipientAddress(raw: unknown): string {
  if (typeof raw !== 'string') {
    fail(400, 'invalid_recipient', '收款地址必须是 0x 开头的 42 位 EVM 地址');
  }
  const normalized = normalizeEvmAddress(raw);
  if (!normalized) {
    fail(400, 'invalid_recipient', '收款地址格式无效或 EIP-55 校验和不匹配，请仔细核对后再提交');
  }
  if (normalized === ZERO_EVM_ADDRESS) {
    fail(400, 'invalid_recipient', '不能向全零地址提现');
  }
  return normalized;
}

/** 校验提现金额（整数纳美元且为 1,000 的整数倍，精确对应 6 位小数 USDC）。 */
export function parseUsdcNanosAmount(raw: unknown, minNanos: number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    fail(400, 'invalid_amount', '金额必须是正整数纳美元');
  }
  if (value % USDC_RAW_TO_NANOS !== 0) {
    fail(400, 'invalid_amount_precision', 'USDC 最小精度为 1e-6（1,000 nUSD），金额必须是 1,000 nUSD 的整数倍');
  }
  if (value < minNanos) {
    fail(400, 'amount_too_small', `金额低于最低限额（最低 $${(minNanos / 1e9).toFixed(2)}）`);
  }
  return value;
}

/** 单条充值链路的单调水表同步核心（被 Base 旧地址与全 EVM 统一多链同步共用）。 */
async function syncSingleDepositRail(
  env: Env,
  address: string,
  params: {
    rail: string;
    contractAddress: string;
    depositAddress: string;
    pubkeyBytes32: string;
    rpc: BaseRpcClient;
    confirmationTag: 'safe' | 'finalized' | 'latest';
    relayEnabled: boolean;
  },
): Promise<DepositSyncResult> {
  const { sweptTotal, unsweptBalance } = await params.rpc.getDepositState(
    params.contractAddress,
    params.pubkeyBytes32,
    params.confirmationTag,
  );
  const cumulativeRaw = sweptTotal + unsweptBalance;
  if (cumulativeRaw > MAX_SAFE_USDC_RAW) {
    fail(500, 'deposit_overflow', '链上累计充值金额超出安全整数范围');
  }

  const cumulativeNum = Number(cumulativeRaw);
  const unsweptNum = Number(unsweptBalance);
  const sweptNum = Number(sweptTotal);
  const now = nowSeconds();
  const countersSql = 'recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let wm = await env.DB.prepare(
      'SELECT synced_usdc_raw, unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?',
    )
      .bind(address, params.rail)
      .first<{ synced_usdc_raw: number; unswept_usdc_raw: number }>();

    if (!wm) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO deposit_watermarks (address, rail, synced_usdc_raw, unswept_usdc_raw, updated_at)
         VALUES (?, ?, 0, 0, ?)`,
      )
        .bind(address, params.rail, now)
        .run();
      wm = (await env.DB.prepare(
        'SELECT synced_usdc_raw, unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?',
      )
        .bind(address, params.rail)
        .first<{ synced_usdc_raw: number; unswept_usdc_raw: number }>()) ?? {
        synced_usdc_raw: 0,
        unswept_usdc_raw: 0,
      };
    }

    if (cumulativeNum <= wm.synced_usdc_raw) {
      // 无新充值：仅当未归集余额变化（例如刚被归集）时才写库，避免轮询造成 D1 写放大。
      if (wm.unswept_usdc_raw !== unsweptNum) {
        await env.DB.prepare(
          'UPDATE deposit_watermarks SET unswept_usdc_raw = ?, updated_at = ? WHERE address = ? AND rail = ?',
        )
          .bind(unsweptNum, now, address, params.rail)
          .run();
      }
      const principal = await findPrincipal(env, address);
      return {
        rail: params.rail,
        deposit_address: params.depositAddress,
        swept_usdc_raw: sweptNum,
        unswept_usdc_raw: unsweptNum,
        cumulative_usdc_raw: cumulativeNum,
        synced_usdc_raw: wm.synced_usdc_raw,
        credited_nanos: 0,
        balance_nanos: availableNanos(principal),
        should_trigger_sweep: params.relayEnabled && unsweptBalance >= AUTO_SWEEP_THRESHOLD_RAW,
      };
    }

    const deltaRaw = cumulativeNum - wm.synced_usdc_raw;
    const deltaNanos = deltaRaw * USDC_RAW_TO_NANOS;

    // 乐观锁抢占这段增量：只有 synced_usdc_raw 仍等于旧水表的那个请求能成功推进。
    const claim = await env.DB.prepare(
      `UPDATE deposit_watermarks
          SET synced_usdc_raw = ?, unswept_usdc_raw = ?, updated_at = ?
        WHERE address = ? AND rail = ? AND synced_usdc_raw = ?`,
    )
      .bind(cumulativeNum, unsweptNum, now, address, params.rail, wm.synced_usdc_raw)
      .run();

    if ((claim.meta?.changes ?? 0) === 0) {
      continue;
    }

    const updated = await env.DB.prepare(
      `UPDATE principals
          SET recharge_nanos = recharge_nanos + ?
        WHERE address = ?
        RETURNING ${countersSql}`,
    )
      .bind(deltaNanos, address)
      .first<PrincipalCounters>();
    if (!updated) {
      throw new Error(`入账失败：账户不存在 ${address}`);
    }
    const nextAvail = availableNanos(updated);
    await env.DB.prepare(
      `INSERT INTO ledger (id, address, kind, amount_nanos, available_after_nanos, created_at)
       VALUES (?, ?, 'recharge', ?, ?, ?)`,
    )
      .bind(randomToken(), address, deltaNanos, nextAvail, now)
      .run();

    return {
      rail: params.rail,
      deposit_address: params.depositAddress,
      swept_usdc_raw: sweptNum,
      unswept_usdc_raw: unsweptNum,
      cumulative_usdc_raw: cumulativeNum,
      synced_usdc_raw: cumulativeNum,
      credited_nanos: deltaNanos,
      balance_nanos: nextAvail,
      should_trigger_sweep: params.relayEnabled && unsweptBalance >= AUTO_SWEEP_THRESHOLD_RAW,
    };
  }

  fail(409, 'sync_conflict', '充值水表并发更新冲突，请稍后重试');
}

/**
 * 同步用户的 Base USDC 充值水表：单次 eth_call 读出 (已归集累计, 当前未归集余额)，
 * 将增量部分通过 D1 乐观锁原子入账到 `principals.recharge_nanos` 与 `ledger`。
 */
export async function syncBaseDeposit(
  env: Env,
  address: string,
  options: { rpc?: BaseRpcClient } = {},
): Promise<DepositSyncResult> {
  const cfg = requireVaultEnabled(env);
  const pubkeyBytes32 = normAddressToBytes32(address);
  const depositAddress = computeCreate2Address(cfg.vaultAddress, pubkeyBytes32, cfg.sweeperInitCodeHash);
  const rpc = options.rpc ?? new BaseRpcClient(cfg.rpcUrls);
  return syncSingleDepositRail(env, address, {
    rail: BASE_USDC_RAIL,
    contractAddress: cfg.vaultAddress,
    depositAddress,
    pubkeyBytes32,
    rpc,
    confirmationTag: cfg.confirmationTag,
    relayEnabled: cfg.relayEnabled,
  });
}

/**
 * 同步当前账户全部启用充值链路的水表：
 *   - 启用统一多链充值（NormDepositRouter）时并行查询全部已启用的 EVM 链（Base / Arbitrum / OP / Polygon）
 *     并顺带兼容检查旧 Base NormVault 地址，单条链 RPC 抖动不影响其余链路入账；
 *   - 未启用时退化为单查 Base NormVault。
 */
export async function syncAllDeposits(
  env: Env,
  address: string,
  options: { rpcFactory?: (rail: string, rpcUrls: string[]) => BaseRpcClient } = {},
): Promise<MultiDepositSyncResult> {
  const cfg = requireVaultEnabled(env);
  const makeRpc = options.rpcFactory ?? ((_rail: string, urls: string[]) => new BaseRpcClient(urls));

  if (!cfg.unifiedDepositEnabled || !cfg.depositRouterAddress) {
    const base = await syncBaseDeposit(env, address, { rpc: makeRpc(BASE_USDC_RAIL, cfg.rpcUrls) });
    return {
      ...base,
      rails: [
        {
          rail: BASE_USDC_RAIL,
          name: 'Base',
          short_name: 'Base',
          chain_id: Number(cfg.chainId),
          explorer_url: cfg.explorerUrl,
          deposit_address: base.deposit_address,
          legacy: false,
          swept_usdc_raw: base.swept_usdc_raw,
          unswept_usdc_raw: base.unswept_usdc_raw,
          cumulative_usdc_raw: base.cumulative_usdc_raw,
          synced_usdc_raw: base.synced_usdc_raw,
          credited_nanos: base.credited_nanos,
          should_trigger_sweep: base.should_trigger_sweep,
          error: null,
        },
      ],
      sweep_rails: base.should_trigger_sweep ? [BASE_USDC_RAIL] : [],
    };
  }

  const pubkeyBytes32 = normAddressToBytes32(address);
  const unifiedAddress = computeCreate2Address(
    cfg.depositRouterAddress,
    pubkeyBytes32,
    cfg.depositSweeperInitCodeHash,
  );
  const legacyAddress = computeCreate2Address(cfg.vaultAddress, pubkeyBytes32, cfg.sweeperInitCodeHash);

  const targets = [
    ...cfg.unifiedDepositRails.map((r) => ({
      rail: r.rail,
      name: r.name,
      shortName: r.shortName,
      chainId: Number(r.chainId),
      explorerUrl: r.explorerUrl,
      contractAddress: cfg.depositRouterAddress!,
      depositAddress: unifiedAddress,
      rpcUrls: r.rpcUrls,
      confirmationTag: r.confirmationTag,
      legacy: false,
    })),
    // COMPATIBILITY: 兼容在切换统一 EVM 地址之前已保存或使用过旧 Base NormVault 地址的用户。
    // 当旧地址连续 90 天无新增充值且所有旧地址 unswept_usdc_raw == 0 时可移除此兼容查询。
    {
      rail: BASE_USDC_RAIL,
      name: 'Base (Legacy)',
      shortName: 'Base Legacy',
      chainId: Number(cfg.chainId),
      explorerUrl: cfg.explorerUrl,
      contractAddress: cfg.vaultAddress,
      depositAddress: legacyAddress,
      rpcUrls: cfg.rpcUrls,
      confirmationTag: cfg.confirmationTag as 'safe' | 'finalized' | 'latest',
      legacy: true,
    },
  ];

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      const res = await syncSingleDepositRail(env, address, {
        rail: target.rail,
        contractAddress: target.contractAddress,
        depositAddress: target.depositAddress,
        pubkeyBytes32,
        rpc: makeRpc(target.rail, target.rpcUrls),
        confirmationTag: target.confirmationTag,
        relayEnabled: cfg.relayEnabled,
      });
      return { target, res };
    }),
  );

  const rails: DepositRailSyncItem[] = [];
  const sweepRails: string[] = [];
  let succeededCount = 0;
  let totalCreditedNanos = 0;
  let totalSwept = 0;
  let totalUnswept = 0;
  let totalSynced = 0;
  let firstError: string | null = null;

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    const item = settled[i]!;
    if (item.status === 'fulfilled') {
      succeededCount += 1;
      const r = item.value.res;
      totalCreditedNanos += r.credited_nanos;
      totalSwept += r.swept_usdc_raw;
      totalUnswept += r.unswept_usdc_raw;
      totalSynced += r.synced_usdc_raw;
      if (r.should_trigger_sweep) sweepRails.push(target.rail);
      rails.push({
        rail: target.rail,
        name: target.name,
        short_name: target.shortName,
        chain_id: target.chainId,
        explorer_url: target.explorerUrl,
        deposit_address: target.depositAddress,
        legacy: target.legacy,
        swept_usdc_raw: r.swept_usdc_raw,
        unswept_usdc_raw: r.unswept_usdc_raw,
        cumulative_usdc_raw: r.cumulative_usdc_raw,
        synced_usdc_raw: r.synced_usdc_raw,
        credited_nanos: r.credited_nanos,
        should_trigger_sweep: r.should_trigger_sweep,
        error: null,
      });
    } else {
      const msg = item.reason instanceof Error ? item.reason.message : String(item.reason);
      if (!firstError) firstError = msg;
      rails.push({
        rail: target.rail,
        name: target.name,
        short_name: target.shortName,
        chain_id: target.chainId,
        explorer_url: target.explorerUrl,
        deposit_address: target.depositAddress,
        legacy: target.legacy,
        swept_usdc_raw: 0,
        unswept_usdc_raw: 0,
        cumulative_usdc_raw: 0,
        synced_usdc_raw: 0,
        credited_nanos: 0,
        should_trigger_sweep: false,
        error: msg,
      });
    }
  }

  if (succeededCount === 0) {
    fail(502, 'deposit_sync_failed', firstError ?? '全部充值链路 RPC 均不可用，请稍后重试');
  }

  const principal = await findPrincipal(env, address);
  return {
    rail: 'unified-evm',
    deposit_address: unifiedAddress,
    swept_usdc_raw: totalSwept,
    unswept_usdc_raw: totalUnswept,
    cumulative_usdc_raw: totalSwept + totalUnswept,
    synced_usdc_raw: totalSynced,
    credited_nanos: totalCreditedNanos,
    balance_nanos: availableNanos(principal),
    should_trigger_sweep: sweepRails.length > 0,
    rails,
    sweep_rails: sweepRails,
  };
}

/** 构造用户/站点的永久 EIP-712 提现支票载荷（Base 直提与 CCTP v2 跨链提现均可直接核验与链上自领）。 */
export function buildVoucherPayload(
  cfg: BaseVaultConfig,
  row: {
    withdraw_id_hex: string;
    recipient: string;
    net_usdc_raw: number;
    voucher_sig: string;
    cctp_salt_hex?: string | null;
    cctp_dest_domain?: number | null;
    cctp_max_fee_raw?: number | null;
    cctp_min_finality?: number | null;
    cctp_hook_data?: string | null;
  },
) {
  const base = {
    chain_id: Number(cfg.chainId),
    vault_address: cfg.vaultAddress,
    usdc_address: cfg.usdcAddress,
    withdraw_id: row.withdraw_id_hex,
    recipient: row.recipient,
    amount_usdc_raw: String(row.net_usdc_raw),
    signature: row.voucher_sig,
  };
  if (
    row.cctp_dest_domain !== null &&
    row.cctp_dest_domain !== undefined &&
    row.cctp_salt_hex &&
    row.cctp_max_fee_raw !== null &&
    row.cctp_max_fee_raw !== undefined &&
    row.cctp_min_finality !== null &&
    row.cctp_min_finality !== undefined
  ) {
    return {
      ...base,
      cctp: {
        router_address: cfg.cctpRouterAddress,
        token_messenger_address: cfg.cctpTokenMessengerAddress,
        salt: row.cctp_salt_hex,
        destination_domain: row.cctp_dest_domain,
        mint_recipient: evmAddressToBytes32(row.recipient),
        max_fee_usdc_raw: String(row.cctp_max_fee_raw),
        min_finality_threshold: row.cctp_min_finality,
        hook_data: row.cctp_hook_data ?? CCTP_FORWARD_HOOK_DATA,
      },
    };
  }
  return base;
}

function parseWithdrawalMode(raw: unknown): WithdrawalMode {
  if (raw === 'self') return 'self';
  if (raw === undefined || raw === 'relay') return 'relay';
  fail(400, 'invalid_mode', '提现模式只能是 relay（代发直提）或 self（钱包自领）');
}

function parseWithdrawalRail(raw: unknown): WithdrawalRailSpec {
  const rail = raw === undefined || raw === null || raw === '' ? BASE_USDC_RAIL : typeof raw === 'string' ? raw.trim() : '';
  const spec = findWithdrawalRail(rail);
  if (!spec) {
    fail(400, 'invalid_rail', `不支持的提现链路：${String(raw ?? '')}`);
  }
  return spec;
}

/** 查询 CCTP v2 跨链提现实时报价（公开只读，0 D1 写入）。 */
export async function quoteCctpWithdrawal(
  env: Env,
  input: { rail: unknown; amount_nanos: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<CctpWithdrawalQuote> {
  const cfg = requireVaultEnabled(env);
  const spec = parseWithdrawalRail(input.rail);
  if (!spec.isCctp) {
    fail(400, 'rail_not_cctp', 'Base 原生提现不经 CCTP，无需跨链报价');
  }
  if (!cfg.cctpEnabled || !cfg.cctpRouterAddress) {
    fail(503, 'cctp_not_configured', 'CCTP v2 跨链提现路由尚未部署激活');
  }
  const mode = parseWithdrawalMode(input.mode);
  const minNanos = mode === 'relay' ? MIN_RELAY_WITHDRAW_NANOS : MIN_SELF_WITHDRAW_NANOS;
  const grossNanos = parseUsdcNanosAmount(input.amount_nanos, minNanos);
  const relayFeeNanos = mode === 'relay' ? RELAY_FEE_NANOS : 0;
  const burnNanos = grossNanos - relayFeeNanos;
  const burnUsdcRaw = burnNanos / USDC_RAW_TO_NANOS;

  let breakdown;
  try {
    breakdown = await fetchCctpFeeQuote(cfg.cctpIrisApiUrl, spec.cctpDomain, BigInt(burnUsdcRaw), options.fetcher);
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Circle Iris 报价暂不可用';
    fail(502, 'cctp_quote_failed', msg);
  }

  const estimatedReceive = burnUsdcRaw - breakdown.estimatedCctpFeeUsdcRaw;
  const minReceive = burnUsdcRaw - breakdown.maxFeeUsdcRaw;
  if (minReceive <= 0 || estimatedReceive < MIN_CCTP_RECEIVE_USDC_RAW) {
    const minGross = Math.ceil((breakdown.maxFeeUsdcRaw + MIN_CCTP_RECEIVE_USDC_RAW) * USDC_RAW_TO_NANOS + relayFeeNanos);
    fail(
      400,
      'amount_below_cctp_fee',
      `提现金额不足以覆盖 ${spec.name} CCTP 跨链与自动转发费用（建议至少 $${(minGross / 1e9).toFixed(2)}）`,
    );
  }

  return {
    rail: spec.rail,
    destination_domain: spec.cctpDomain,
    mode,
    gross_nanos: grossNanos,
    relay_fee_nanos: relayFeeNanos,
    burn_usdc_raw: burnUsdcRaw,
    protocol_fee_bps: breakdown.protocolFeeBps,
    protocol_fee_usdc_raw: breakdown.protocolFeeUsdcRaw,
    forward_fee_usdc_raw: breakdown.forwardFeeMedUsdcRaw,
    estimated_cctp_fee_usdc_raw: breakdown.estimatedCctpFeeUsdcRaw,
    max_fee_usdc_raw: breakdown.maxFeeUsdcRaw,
    min_finality_threshold: breakdown.minFinalityThreshold,
    estimated_receive_usdc_raw: estimatedReceive,
    min_receive_usdc_raw: minReceive,
    estimated_seconds: breakdown.estimatedSeconds,
  };
}

/** 通知无权限代发中继 DO 提交或检查一笔提现。 */
export async function dispatchRelayerSubmit(
  env: Env,
  table: 'withdrawals' | 'gas_withdrawals',
  id: string,
): Promise<{ status: WithdrawalStatus; tx_hash: string | null; last_error: string | null } | null> {
  if (!env.BASE_RELAYER) return null;
  const cfg = baseVaultConfig(env);
  try {
    const stub = env.BASE_RELAYER.get(env.BASE_RELAYER.idFromName(`base-${cfg.chainId.toString()}`));
    const res = await stub.fetch('https://relayer.internal/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ table, id }),
    });
    if (!res.ok) return null;
    return (await res.json()) as { status: WithdrawalStatus; tx_hash: string | null; last_error: string | null };
  } catch (error) {
    logError('relayer_dispatch_failed', error, { table, id });
    return null;
  }
}

/** 通知无权限代发中继 DO 顺手攒批归集指定链路的未归集地址（fire-and-forget）。 */
export async function dispatchRelayerSweep(env: Env, rail?: string): Promise<void> {
  if (!env.BASE_RELAYER) return;
  const cfg = baseVaultConfig(env);
  try {
    const stub = env.BASE_RELAYER.get(env.BASE_RELAYER.idFromName(`base-${cfg.chainId.toString()}`));
    await stub.fetch('https://relayer.internal/sweep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rail ? { rail } : {}),
    });
  } catch (error) {
    logError('relayer_sweep_dispatch_failed', error, rail ? { rail } : undefined);
  }
}

/**
 * 发起用户提现：
 *   - 永远不允许透支（即使测试期 `ALLOW_OVERDRAFT = true`，提现仍严格校验 `available >= amount_nanos`）；
 *   - 支持 Base 原生直提（`base-usdc`）与 CCTP v2 跨链提现（Arbitrum / OP / Polygon / Ethereum / Avalanche）；
 *   - `relay` 模式扣 `$0.01` Base 代发费计入 `gas_spend_nanos`，净额计入 `withdraw_nanos` 并自动代发；
 *   - `self` 模式 0 Base 代发费，直接返回永久 EIP-712 支票由用户钱包自领。
 */
export async function createUserWithdrawal(
  env: Env,
  address: string,
  input: { rail?: unknown; recipient: unknown; amount_nanos: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<{ withdrawal: WithdrawalRow; balance_nanos: number }> {
  const { cfg, signerKey } = requireWithdrawSigner(env);
  const spec = parseWithdrawalRail(input.rail);
  const mode = parseWithdrawalMode(input.mode);

  if (mode === 'relay' && !cfg.relayEnabled) {
    fail(503, 'relayer_not_configured', '当前未启用代发中继，请选择「钱包自领（self）」模式零手续费提现');
  }

  const recipient = parseRecipientAddress(input.recipient);
  const minNanos = mode === 'relay' ? MIN_RELAY_WITHDRAW_NANOS : MIN_SELF_WITHDRAW_NANOS;
  const grossNanos = parseUsdcNanosAmount(input.amount_nanos, minNanos);
  const relayFeeNanos = mode === 'relay' ? RELAY_FEE_NANOS : 0;
  const netNanos = grossNanos - relayFeeNanos;
  if (netNanos <= 0 || netNanos % USDC_RAW_TO_NANOS !== 0) {
    fail(400, 'amount_too_small', '扣除代发费后净提现金额必须大于 0');
  }
  const netUsdcRaw = netNanos / USDC_RAW_TO_NANOS;

  // 跨链提现在扣账前先向 Circle Iris 拿实时费率报价，确保不因报价失败或金额低于跨链费而误扣余额。
  let cctpQuote: CctpWithdrawalQuote | null = null;
  if (spec.isCctp) {
    if (!cfg.cctpEnabled || !cfg.cctpRouterAddress) {
      fail(503, 'cctp_not_configured', 'CCTP v2 跨链提现路由尚未部署激活');
    }
    cctpQuote = await quoteCctpWithdrawal(
      env,
      { rail: spec.rail, amount_nanos: grossNanos, mode },
      { fetcher: options.fetcher },
    );
  }

  const countersSql = 'recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await env.DB.prepare(`SELECT ${countersSql} FROM principals WHERE address = ?`)
      .bind(address)
      .first<PrincipalCounters>();
    if (!current) fail(404, 'principal_not_found', '账户不存在');

    const avail = availableNanos(current);
    if (avail < grossNanos) {
      fail(
        402,
        'insufficient_balance',
        `可用余额不足：本次提现需要 $${(grossNanos / 1e9).toFixed(4)}，当前可用 $${(Math.max(avail, 0) / 1e9).toFixed(4)}`,
      );
    }

    // 乐观锁扣账：盯住全部减项累计数，彻底杜绝并发双提。
    const updated = await env.DB.prepare(
      `UPDATE principals
          SET withdraw_nanos = withdraw_nanos + ?,
              gas_spend_nanos = gas_spend_nanos + ?
        WHERE address = ?
          AND gas_spend_nanos = ?
          AND token_spend_nanos = ?
          AND withdraw_nanos = ?
        RETURNING ${countersSql}`,
    )
      .bind(
        netNanos,
        relayFeeNanos,
        address,
        current.gas_spend_nanos,
        current.token_spend_nanos,
        current.withdraw_nanos,
      )
      .first<PrincipalCounters>();

    if (!updated) continue;

    const now = nowSeconds();
    const id = uuidv7();
    const cctpSaltHex = cctpQuote ? keccak256Hex(`norm:cctp-withdraw:${id}`) : null;
    const cctpDestDomain = cctpQuote ? cctpQuote.destination_domain : null;
    const cctpMaxFeeRaw = cctpQuote ? cctpQuote.max_fee_usdc_raw : null;
    const cctpMinFinality = cctpQuote ? cctpQuote.min_finality_threshold : null;
    const cctpHookData = cctpQuote ? CCTP_FORWARD_HOOK_DATA : null;

    const withdrawIdHex = cctpQuote
      ? computeCctpWithdrawId({
          saltHex: cctpSaltHex!,
          destinationDomain: cctpDestDomain!,
          mintRecipientBytes32: evmAddressToBytes32(recipient),
          amountUsdcRaw: BigInt(netUsdcRaw),
          maxFeeUsdcRaw: BigInt(cctpMaxFeeRaw!),
          minFinalityThreshold: cctpMinFinality!,
          hookDataHex: cctpHookData!,
        })
      : keccak256Hex(`norm:withdraw:${id}`);

    const vaultRecipient = cctpQuote ? cfg.cctpRouterAddress! : recipient;
    const voucherSig = signWithdrawalVoucher(signerKey, {
      chainId: cfg.chainId,
      vaultAddress: cfg.vaultAddress,
      withdrawIdHex,
      recipient: vaultRecipient,
      amountUsdcRaw: BigInt(netUsdcRaw),
    });
    const initialStatus: WithdrawalStatus = mode === 'relay' ? 'pending' : 'self_claim';
    const nextBalance = availableNanos(updated);

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO withdrawals
           (id, withdraw_id_hex, address, rail, mode, recipient, gross_nanos, relay_fee_nanos, net_usdc_raw,
            voucher_sig, status, tx_hash, last_error, created_at, updated_at,
            cctp_salt_hex, cctp_dest_domain, cctp_max_fee_raw, cctp_min_finality, cctp_hook_data,
            cctp_dest_tx_hash, cctp_forward_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      ).bind(
        id,
        withdrawIdHex,
        address,
        spec.rail,
        mode,
        recipient,
        grossNanos,
        relayFeeNanos,
        netUsdcRaw,
        voucherSig,
        initialStatus,
        now,
        now,
        cctpSaltHex,
        cctpDestDomain,
        cctpMaxFeeRaw,
        cctpMinFinality,
        cctpHookData,
      ),
      env.DB.prepare(
        `INSERT INTO ledger (id, address, kind, amount_nanos, available_after_nanos, created_at)
         VALUES (?, ?, 'withdraw', ?, ?, ?)`,
      ).bind(randomToken(), address, netNanos, nextBalance, now),
    ]);

    const row: WithdrawalRow = {
      id,
      withdraw_id_hex: withdrawIdHex,
      address,
      rail: spec.rail,
      mode,
      recipient,
      gross_nanos: grossNanos,
      relay_fee_nanos: relayFeeNanos,
      net_usdc_raw: netUsdcRaw,
      voucher_sig: voucherSig,
      status: initialStatus,
      tx_hash: null,
      last_error: null,
      created_at: now,
      updated_at: now,
      cctp_salt_hex: cctpSaltHex,
      cctp_dest_domain: cctpDestDomain,
      cctp_max_fee_raw: cctpMaxFeeRaw,
      cctp_min_finality: cctpMinFinality,
      cctp_hook_data: cctpHookData,
      cctp_dest_tx_hash: null,
      cctp_forward_state: null,
    };

    if (mode === 'relay') {
      const relayed = await dispatchRelayerSubmit(env, 'withdrawals', id);
      if (relayed) {
        const latest = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
          .bind(id, address)
          .first<WithdrawalRow>();
        if (latest) return { withdrawal: latest, balance_nanos: nextBalance };
        row.status = relayed.status;
        row.tx_hash = relayed.tx_hash;
        row.last_error = relayed.last_error;
      }
    }

    return { withdrawal: row, balance_nanos: nextBalance };
  }

  fail(409, 'withdraw_conflict', '账户余额并发变动，请重试提现');
}

/** 刷新单笔用户提现状态（自领支票查链上 used/routed；代发提现唤醒中继查回执或 Iris 转发状态）。 */
export async function refreshUserWithdrawal(
  env: Env,
  address: string,
  id: string,
  options: { rpc?: BaseRpcClient } = {},
): Promise<WithdrawalRow> {
  const row = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
    .bind(id, address)
    .first<WithdrawalRow>();
  if (!row) fail(404, 'withdrawal_not_found', '未找到这笔提现记录');
  if (row.status === 'confirmed') return row;

  const cfg = requireVaultEnabled(env);
  if (row.mode === 'self') {
    const rpc = options.rpc ?? new BaseRpcClient(cfg.rpcUrls);
    const done =
      row.cctp_dest_domain !== null && cfg.cctpRouterAddress
        ? await rpc.isCctpWithdrawalRouted(cfg.cctpRouterAddress, row.withdraw_id_hex)
        : await rpc.isWithdrawalUsed(cfg.vaultAddress, row.withdraw_id_hex);
    if (done) {
      const now = nowSeconds();
      await env.DB.prepare("UPDATE withdrawals SET status = 'confirmed', updated_at = ? WHERE id = ?")
        .bind(now, row.id)
        .run();
      return { ...row, status: 'confirmed', updated_at: now };
    }
    return row;
  }

  await dispatchRelayerSubmit(env, 'withdrawals', row.id);
  const refreshed = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
    .bind(id, address)
    .first<WithdrawalRow>();
  return refreshed ?? row;
}

/** 列出当前用户的提现记录（按最新倒序）。 */
export async function listUserWithdrawals(env: Env, address: string, limit = 50): Promise<WithdrawalRow[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
  const { results } = await env.DB.prepare(
    'SELECT * FROM withdrawals WHERE address = ? ORDER BY id DESC LIMIT ?',
  )
    .bind(address, safeLimit)
    .all<WithdrawalRow>();
  return results;
}

/**
 * 全站公开验资聚合数（直接从 D1 聚合计算，透明可核对）：
 *   withdrawable_gas = max(0, (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals)
 */
export async function getReserveSnapshot(env: Env): Promise<ReserveSnapshot> {
  const [pRow, gRow, wRow, sRow] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(recharge_nanos), 0) AS total_recharge_nanos,
         COALESCE(SUM(withdraw_nanos), 0) AS total_user_withdraw_nanos,
         COALESCE(SUM(gas_spend_nanos), 0) AS total_gas_spend_nanos,
         COALESCE(SUM(MAX(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos, 0)), 0) AS positive_balances_nanos,
         COALESCE(SUM(CASE
           WHEN (recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos) < 0
           THEN -(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos)
           ELSE 0
         END), 0) AS overdraft_deficit_nanos
       FROM principals`,
    ).first<{
      total_recharge_nanos: number;
      total_user_withdraw_nanos: number;
      total_gas_spend_nanos: number;
      positive_balances_nanos: number;
      overdraft_deficit_nanos: number;
    }>(),
    env.DB.prepare('SELECT COALESCE(SUM(amount_nanos), 0) AS total_gas_withdrawn_nanos FROM gas_withdrawals').first<{
      total_gas_withdrawn_nanos: number;
    }>(),
    env.DB.prepare('SELECT COALESCE(SUM(unswept_usdc_raw), 0) AS total_unswept_usdc_raw FROM deposit_watermarks').first<{
      total_unswept_usdc_raw: number;
    }>(),
    // 仅统计已在源链 burn 确认并清空未归集标记、尚未在 Base 完成 receiveMessage 的在途金额，杜绝重复计数或遗漏。
    env.DB.prepare(
      "SELECT COALESCE(SUM(amount_usdc_raw), 0) AS in_flight_cctp_usdc_raw FROM cctp_sweeps WHERE status IN ('attesting', 'minting')",
    ).first<{ in_flight_cctp_usdc_raw: number }>(),
  ]);

  const totalRecharge = pRow?.total_recharge_nanos ?? 0;
  const totalUserWithdraw = pRow?.total_user_withdraw_nanos ?? 0;
  const totalGasSpend = pRow?.total_gas_spend_nanos ?? 0;
  const positiveBalances = pRow?.positive_balances_nanos ?? 0;
  const overdraftDeficit = pRow?.overdraft_deficit_nanos ?? 0;
  const totalGasWithdrawn = gRow?.total_gas_withdrawn_nanos ?? 0;
  const totalUnsweptRaw = wRow?.total_unswept_usdc_raw ?? 0;
  const inFlightCctpRaw = sRow?.in_flight_cctp_usdc_raw ?? 0;

  const netUserFlow = totalRecharge - totalUserWithdraw;
  const withdrawableGas = Math.max(0, netUserFlow - positiveBalances - totalGasWithdrawn);
  const expectedOnchainNanos = Math.max(0, netUserFlow - totalGasWithdrawn);

  return {
    total_recharge_nanos: totalRecharge,
    total_user_withdraw_nanos: totalUserWithdraw,
    total_gas_spend_nanos: totalGasSpend,
    positive_balances_nanos: positiveBalances,
    overdraft_deficit_nanos: overdraftDeficit,
    total_gas_withdrawn_nanos: totalGasWithdrawn,
    withdrawable_gas_nanos: withdrawableGas,
    expected_onchain_usdc_nanos: expectedOnchainNanos,
    total_unswept_usdc_raw: totalUnsweptRaw,
    in_flight_cctp_usdc_raw: inFlightCctpRaw,
  };
}

/** 公开审计列表：最近通过 CCTP v2 Standard 回流 Base 金库的源链归集批次。 */
export async function listRecentCctpSweeps(env: Env, limit = 10): Promise<CctpSweepRow[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 50);
  const { results } = await env.DB.prepare(
    `SELECT id, rail, source_domain, source_chain_id, amount_usdc_raw, source_tx_hash, base_tx_hash,
            status, last_error, created_at, updated_at
       FROM cctp_sweeps
      ORDER BY id DESC
      LIMIT ?`,
  )
    .bind(safeLimit)
    .all<CctpSweepRow>();
  return results;
}

/**
 * 提取站点实收 Gas 费：
 *   - 仅限 `GAS_TREASURY_ADDRESSES` 清单内地址发起；
 *   - 单条 SQL 原子校验守恒式上限，绝不可能挪用任何用户正余额；
 *   - 与用户提现共用同一 `NormVault.withdraw` 支票机制，所有记录公开可审计。
 */
export async function createGasWithdrawal(
  env: Env,
  requestedBy: string,
  input: { recipient: unknown; amount_nanos: unknown; mode?: unknown },
): Promise<GasWithdrawalRow> {
  if (!canWithdrawGas(env, requestedBy)) {
    fail(403, 'forbidden', '当前身份不在站点 Gas 提取地址清单中');
  }
  const { cfg, signerKey } = requireWithdrawSigner(env);
  const mode: WithdrawalMode = input.mode === 'self' ? 'self' : input.mode === undefined || input.mode === 'relay' ? 'relay' : fail(400, 'invalid_mode', '提现模式只能是 relay 或 self');
  if (mode === 'relay' && !cfg.relayEnabled) {
    fail(503, 'relayer_not_configured', '当前未启用代发中继，请使用 self 模式');
  }

  const recipient = parseRecipientAddress(input.recipient);
  const amountNanos = parseUsdcNanosAmount(input.amount_nanos, MIN_SELF_WITHDRAW_NANOS);
  const netUsdcRaw = amountNanos / USDC_RAW_TO_NANOS;

  const now = nowSeconds();
  const id = uuidv7();
  const withdrawIdHex = keccak256Hex(`norm:gas-withdraw:${id}`);
  const voucherSig = signWithdrawalVoucher(signerKey, {
    chainId: cfg.chainId,
    vaultAddress: cfg.vaultAddress,
    withdrawIdHex,
    recipient,
    amountUsdcRaw: BigInt(netUsdcRaw),
  });
  const initialStatus: WithdrawalStatus = mode === 'relay' ? 'pending' : 'self_claim';

  // 单条 SQL 原子校验守恒式并写入：并发请求不可能突破可提实收 Gas 上限。
  const inserted = await env.DB.prepare(
    `INSERT INTO gas_withdrawals
       (id, withdraw_id_hex, requested_by, rail, mode, recipient, amount_nanos, net_usdc_raw,
        voucher_sig, status, tx_hash, last_error, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?
     WHERE (
       (SELECT COALESCE(SUM(recharge_nanos - withdraw_nanos), 0)
             - COALESCE(SUM(MAX(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos, 0)), 0)
          FROM principals)
       - (SELECT COALESCE(SUM(amount_nanos), 0) FROM gas_withdrawals)
     ) >= ?`,
  )
    .bind(
      id,
      withdrawIdHex,
      requestedBy,
      BASE_USDC_RAIL,
      mode,
      recipient,
      amountNanos,
      netUsdcRaw,
      voucherSig,
      initialStatus,
      now,
      now,
      amountNanos,
    )
    .run();

  if ((inserted.meta?.changes ?? 0) === 0) {
    const snap = await getReserveSnapshot(env);
    fail(
      400,
      'exceeds_withdrawable_gas',
      `超过可提站点实收 Gas 上限：当前可提 $${(snap.withdrawable_gas_nanos / 1e9).toFixed(4)}`,
    );
  }

  const row: GasWithdrawalRow = {
    id,
    withdraw_id_hex: withdrawIdHex,
    requested_by: requestedBy,
    rail: BASE_USDC_RAIL,
    mode,
    recipient,
    amount_nanos: amountNanos,
    net_usdc_raw: netUsdcRaw,
    voucher_sig: voucherSig,
    status: initialStatus,
    tx_hash: null,
    last_error: null,
    created_at: now,
    updated_at: now,
  };

  if (mode === 'relay') {
    const relayed = await dispatchRelayerSubmit(env, 'gas_withdrawals', id);
    if (relayed) {
      row.status = relayed.status;
      row.tx_hash = relayed.tx_hash;
      row.last_error = relayed.last_error;
    }
  }

  return row;
}

/** 公开审计列表：最近提取的站点实收 Gas 记录（不暴露支票签名，仅展示金额、收款地址、状态与交易哈希）。 */
export async function listPublicGasWithdrawals(env: Env, limit = 20): Promise<Array<Omit<GasWithdrawalRow, 'voucher_sig'>>> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
  const { results } = await env.DB.prepare(
    `SELECT id, withdraw_id_hex, requested_by, rail, mode, recipient, amount_nanos, net_usdc_raw,
            status, tx_hash, last_error, created_at, updated_at
       FROM gas_withdrawals
      ORDER BY id DESC
      LIMIT ?`,
  )
    .bind(safeLimit)
    .all<Omit<GasWithdrawalRow, 'voucher_sig'>>();
  return results;
}
