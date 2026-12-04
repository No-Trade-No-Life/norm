import { Hono } from 'hono';
import type { Identity } from '../auth';
import { listPublicWithdrawalRails } from '../cctp';
import { baseVaultConfig, canWithdrawGas, type Env } from '../env';
import { BaseRpcClient, normAddressToBytes32 } from '../evm';
import { fail } from '../http';
import { nowSeconds } from '../ids';
import { availableNanos, findPrincipal } from '../store';
import {
  BASE_USDC_RAIL,
  MIN_RELAY_WITHDRAW_NANOS,
  MIN_SELF_WITHDRAW_NANOS,
  RELAY_FEE_NANOS,
  buildVoucherPayload,
  createGasWithdrawal,
  createUserWithdrawal,
  deriveUserBaseDepositAddress,
  deriveUserUnifiedDepositAddress,
  dispatchRelayerSweep,
  getReserveSnapshot,
  listPublicGasWithdrawals,
  listRecentCctpSweeps,
  listUserWithdrawals,
  quoteCctpWithdrawal,
  refreshUserWithdrawal,
  syncAllDeposits,
} from '../vault';

export type VaultPublicRoutes = Hono<{ Bindings: Env }>;
export type VaultSignedRoutes = Hono<{ Bindings: Env; Variables: { principal: Identity } }>;

export const vaultPublicRoutes: VaultPublicRoutes = new Hono<{ Bindings: Env }>();
export const vaultSignedRoutes: VaultSignedRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

function safeWaitUntil(c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }, promise: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    // 非 Worker 运行时（如直接调用 Hono.request 的单测）没有 executionCtx，静默忽略。
  }
}

/**
 * 公开验资接口（无需签名）：
 *   把链上合约地址、账本总充值、总用户提现、用户正余额合计、欠费缺口（测试期历史透支 +
 *   自转自 Gas 垫付）、
 *   站点实收可提 Gas、站点已提 Gas 明细，以及实时链上 Vault USDC 余额全部公开，供任何人独立核验。
 */
vaultPublicRoutes.get('/reserve', async (c) => {
  const cfg = baseVaultConfig(c.env);
  const [ledger, recentGasWithdrawals, recentCctpSweeps, vaultUsdcRaw] = await Promise.all([
    getReserveSnapshot(c.env),
    listPublicGasWithdrawals(c.env, 20),
    listRecentCctpSweeps(c.env, 10),
    cfg.enabled && cfg.vaultAddress
      ? new BaseRpcClient(cfg.rpcUrls)
          .getErc20Balance(cfg.usdcAddress, cfg.vaultAddress, 'latest')
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const depositRails = cfg.unifiedDepositEnabled
    ? cfg.unifiedDepositRails.map((r) => ({
        rail: r.rail,
        name: r.name,
        short_name: r.shortName,
        chain_id: Number(r.chainId),
        cctp_domain: r.cctpDomain,
        usdc_address: r.usdcAddress,
        explorer_url: r.explorerUrl,
        is_base: r.isBase,
      }))
    : [
        {
          rail: BASE_USDC_RAIL,
          name: 'Base',
          short_name: 'Base',
          chain_id: Number(cfg.chainId),
          cctp_domain: 6,
          usdc_address: cfg.usdcAddress,
          explorer_url: cfg.explorerUrl,
          is_base: true,
        },
      ];

  return c.json(
    {
      enabled: cfg.enabled,
      rail: cfg.unifiedDepositEnabled ? 'unified-evm' : BASE_USDC_RAIL,
      chain_id: Number(cfg.chainId),
      usdc_address: cfg.usdcAddress,
      vault_address: cfg.vaultAddress,
      sweeper_init_code_hash: cfg.sweeperInitCodeHash,
      signer_address: cfg.signerAddress,
      explorer_url: cfg.explorerUrl,
      withdraw_signing_enabled: cfg.withdrawSigningEnabled,
      relay_enabled: cfg.relayEnabled,
      cctp_enabled: cfg.cctpEnabled,
      cctp_router_address: cfg.cctpRouterAddress,
      cctp_token_messenger_address: cfg.cctpTokenMessengerAddress,
      unified_deposit_enabled: cfg.unifiedDepositEnabled,
      deposit_router_address: cfg.depositRouterAddress,
      deposit_sweeper_init_code_hash: cfg.depositSweeperInitCodeHash,
      deposit_rails: depositRails,
      withdrawal_rails: listPublicWithdrawalRails(cfg),
      relay_fee_nanos: RELAY_FEE_NANOS,
      min_relay_withdraw_nanos: MIN_RELAY_WITHDRAW_NANOS,
      min_self_withdraw_nanos: MIN_SELF_WITHDRAW_NANOS,
      ledger,
      onchain:
        vaultUsdcRaw !== null
          ? {
              vault_usdc_raw: vaultUsdcRaw.toString(),
              checked_at: nowSeconds(),
            }
          : null,
      recent_gas_withdrawals: recentGasWithdrawals,
      recent_cctp_sweeps: recentCctpSweeps,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/** 公开实时查询 CCTP v2 跨链提现费用报价（只读、0 D1 写入、透明透传 Circle Iris 费率）。 */
vaultPublicRoutes.get('/cctp-quote', async (c) => {
  const rail = c.req.query('rail');
  const amountRaw = c.req.query('amount_nanos');
  const mode = c.req.query('mode');
  const quote = await quoteCctpWithdrawal(c.env, {
    rail,
    amount_nanos: amountRaw ? Number(amountRaw) : undefined,
    mode: mode || undefined,
  });
  return c.json(quote, 200, { 'Cache-Control': 'no-store' });
});

/**
 * 当前账户资金视图：专属充值地址（离线 CREATE2 推导，0 链上 RPC）、水表快照、余额与提现记录。
 */
vaultSignedRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  const cfg = baseVaultConfig(c.env);
  const [principal, wmRows, withdrawals] = await Promise.all([
    findPrincipal(c.env, address),
    c.env.DB.prepare(
      'SELECT rail, synced_usdc_raw, unswept_usdc_raw, updated_at FROM deposit_watermarks WHERE address = ?',
    )
      .bind(address)
      .all<{ rail: string; synced_usdc_raw: number; unswept_usdc_raw: number; updated_at: number }>(),
    listUserWithdrawals(c.env, address, 50),
  ]);

  const wmByRail = new Map(wmRows.results.map((row) => [row.rail, row]));

  let normPubkeyHex: string | null = null;
  let legacyBaseDepositAddress: string | null = null;
  let unifiedDepositAddress: string | null = null;
  try {
    normPubkeyHex = normAddressToBytes32(address);
    legacyBaseDepositAddress = deriveUserBaseDepositAddress(c.env, address);
    unifiedDepositAddress = deriveUserUnifiedDepositAddress(c.env, address);
  } catch {
    // 非标准 32 字节测试地址时降级为 null，不影响基础页面展示。
  }

  const depositAddress = cfg.unifiedDepositEnabled ? unifiedDepositAddress : legacyBaseDepositAddress;
  const depositRails = cfg.unifiedDepositEnabled
    ? cfg.unifiedDepositRails.map((r) => {
        const wm = wmByRail.get(r.rail);
        return {
          rail: r.rail,
          name: r.name,
          short_name: r.shortName,
          chain_id: Number(r.chainId),
          cctp_domain: r.cctpDomain,
          usdc_address: r.usdcAddress,
          explorer_url: r.explorerUrl,
          is_base: r.isBase,
          synced_usdc_raw: wm?.synced_usdc_raw ?? 0,
          unswept_usdc_raw: wm?.unswept_usdc_raw ?? 0,
          updated_at: wm?.updated_at ?? null,
        };
      })
    : [
        {
          rail: BASE_USDC_RAIL,
          name: 'Base',
          short_name: 'Base',
          chain_id: Number(cfg.chainId),
          cctp_domain: 6,
          usdc_address: cfg.usdcAddress,
          explorer_url: cfg.explorerUrl,
          is_base: true,
          synced_usdc_raw: wmByRail.get(BASE_USDC_RAIL)?.synced_usdc_raw ?? 0,
          unswept_usdc_raw: wmByRail.get(BASE_USDC_RAIL)?.unswept_usdc_raw ?? 0,
          updated_at: wmByRail.get(BASE_USDC_RAIL)?.updated_at ?? null,
        },
      ];

  let totalSynced = 0;
  let totalUnswept = 0;
  let latestUpdatedAt: number | null = null;
  for (const row of wmRows.results) {
    totalSynced += row.synced_usdc_raw;
    totalUnswept += row.unswept_usdc_raw;
    if (latestUpdatedAt === null || row.updated_at > latestUpdatedAt) {
      latestUpdatedAt = row.updated_at;
    }
  }
  const legacyWm = wmByRail.get(BASE_USDC_RAIL);

  return c.json({
    enabled: cfg.enabled,
    rail: cfg.unifiedDepositEnabled ? 'unified-evm' : BASE_USDC_RAIL,
    chain_id: Number(cfg.chainId),
    usdc_address: cfg.usdcAddress,
    vault_address: cfg.vaultAddress,
    sweeper_init_code_hash: cfg.sweeperInitCodeHash,
    signer_address: cfg.signerAddress,
    explorer_url: cfg.explorerUrl,
    withdraw_signing_enabled: cfg.withdrawSigningEnabled,
    relay_enabled: cfg.relayEnabled,
    cctp_enabled: cfg.cctpEnabled,
    cctp_router_address: cfg.cctpRouterAddress,
    cctp_token_messenger_address: cfg.cctpTokenMessengerAddress,
    unified_deposit_enabled: cfg.unifiedDepositEnabled,
    deposit_router_address: cfg.depositRouterAddress,
    deposit_sweeper_init_code_hash: cfg.depositSweeperInitCodeHash,
    deposit_rails: depositRails,
    withdrawal_rails: listPublicWithdrawalRails(cfg),
    relay_fee_nanos: RELAY_FEE_NANOS,
    min_relay_withdraw_nanos: MIN_RELAY_WITHDRAW_NANOS,
    min_self_withdraw_nanos: MIN_SELF_WITHDRAW_NANOS,
    can_withdraw_gas: canWithdrawGas(c.env, address),
    deposit_address: depositAddress,
    legacy_base_deposit_address: cfg.unifiedDepositEnabled ? legacyBaseDepositAddress : null,
    legacy_base_watermark: cfg.unifiedDepositEnabled
      ? {
          synced_usdc_raw: legacyWm?.synced_usdc_raw ?? 0,
          unswept_usdc_raw: legacyWm?.unswept_usdc_raw ?? 0,
          updated_at: legacyWm?.updated_at ?? null,
        }
      : null,
    norm_pubkey_hex: normPubkeyHex,
    watermark: {
      synced_usdc_raw: totalSynced,
      unswept_usdc_raw: totalUnswept,
      updated_at: latestUpdatedAt,
    },
    balance_nanos: availableNanos(principal),
    recharge_nanos: principal.recharge_nanos,
    withdraw_nanos: principal.withdraw_nanos,
    withdrawals: withdrawals.map((row) => ({
      ...row,
      voucher: buildVoucherPayload(cfg, row),
    })),
  });
});

/** 主动同步一次当前账户的全部启用充值水表（每链单次 eth_call 并行查询，无新充值不写 D1）。 */
vaultSignedRoutes.post('/sync', async (c) => {
  const address = c.get('principal').address;
  const result = await syncAllDeposits(c.env, address);
  for (const rail of result.sweep_rails) {
    safeWaitUntil(c, dispatchRelayerSweep(c.env, rail));
  }
  return c.json(result);
});

/** 发起用户提现（支持 Base 直提与 CCTP v2 跨链提现；relay 代发直提 / self 钱包自领）。 */
vaultSignedRoutes.post('/withdraw', async (c) => {
  const address = c.get('principal').address;
  const body = (await c.req.json().catch(() => null)) as {
    rail?: unknown;
    recipient?: unknown;
    amount_nanos?: unknown;
    mode?: unknown;
  } | null;
  if (!body || typeof body !== 'object') {
    fail(400, 'invalid_body', '请求体必须是 JSON 对象');
  }
  const cfg = baseVaultConfig(c.env);
  const { withdrawal, balance_nanos } = await createUserWithdrawal(c.env, address, {
    rail: body.rail,
    recipient: body.recipient,
    amount_nanos: body.amount_nanos,
    mode: body.mode,
  });
  return c.json(
    {
      withdrawal: {
        ...withdrawal,
        voucher: buildVoucherPayload(cfg, withdrawal),
      },
      balance_nanos,
    },
    201,
  );
});

/** 刷新单笔提现状态（自领支票查链上 used；代发提现唤醒中继查回执/重试）。 */
vaultSignedRoutes.post('/withdrawals/:id/refresh', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const cfg = baseVaultConfig(c.env);
  const withdrawal = await refreshUserWithdrawal(c.env, address, id);
  return c.json({
    withdrawal: {
      ...withdrawal,
      voucher: buildVoucherPayload(cfg, withdrawal),
    },
  });
});

/** 提取站点实收 Gas 费（仅 GAS_TREASURY_ADDRESSES，且受守恒式单句 SQL 原子限制）。 */
vaultSignedRoutes.post('/gas-withdraw', async (c) => {
  const address = c.get('principal').address;
  const body = (await c.req.json().catch(() => null)) as {
    recipient?: unknown;
    amount_nanos?: unknown;
    mode?: unknown;
  } | null;
  if (!body || typeof body !== 'object') {
    fail(400, 'invalid_body', '请求体必须是 JSON 对象');
  }
  const cfg = baseVaultConfig(c.env);
  const withdrawal = await createGasWithdrawal(c.env, address, { recipient: body.recipient, amount_nanos: body.amount_nanos, mode: body.mode });
  return c.json(
    {
      withdrawal: {
        ...withdrawal,
        voucher: buildVoucherPayload(cfg, withdrawal),
      },
    },
    201,
  );
});
