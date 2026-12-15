import { Hono } from 'hono';
import type { Identity } from '../auth';
import {
  fetchBaseVaultDepositSlot,
  fetchBaseVaultHealth,
  fetchBaseVaultRails,
  fetchBaseVaultReserve,
  type BaseVaultDepositSlotView,
  type BaseVaultHealth,
  type BaseVaultRailsResponse,
  type BaseVaultReserveResponse,
} from '../basevault-client';
import { baseVaultConfig, canWithdrawGas, type Env } from '../env';
import { fail } from '../http';
import { availableNanos, findPrincipal } from '../store';
import {
  MIN_RELAY_WITHDRAW_NANOS,
  MIN_SELF_WITHDRAW_NANOS,
  RELAY_FEE_NANOS,
  WATERMARK_RAIL_PREFIX,
  buildVoucherPayload,
  createGasWithdrawal,
  createUserWithdrawal,
  getReserveSnapshot,
  listPublicGasWithdrawals,
  listUserWithdrawals,
  quoteCctpWithdrawal,
  refreshUserWithdrawal,
  syncAllDeposits,
  watermarkRailKey,
} from '../vault';

export type VaultPublicRoutes = Hono<{ Bindings: Env }>;
export type VaultSignedRoutes = Hono<{ Bindings: Env; Variables: { principal: Identity } }>;

export const vaultPublicRoutes: VaultPublicRoutes = new Hono<{ Bindings: Env }>();
export const vaultSignedRoutes: VaultSignedRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

const DEFAULT_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DEFAULT_CCTP_TOKEN_MESSENGER_V2 = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
const DEFAULT_EXPLORER_URL = 'https://basescan.org';

/**
 * 公开验资接口（无需签名）：
 *   聚合 Norm 本地账本守恒数与独立 BaseVault 实时链上热/冷金库余额、合约元数据与在途 CCTP 归集。
 */
vaultPublicRoutes.get('/reserve', async (c) => {
  const cfg = baseVaultConfig(c.env);
  const [recentGasWithdrawals, bvReserve] = await Promise.all([
    listPublicGasWithdrawals(c.env, 20),
    cfg.enabled
      ? fetchBaseVaultReserve(cfg).catch((): BaseVaultReserveResponse | null => null)
      : Promise.resolve(null),
  ]);

  const ledger = await getReserveSnapshot(c.env, {
    totalUnsweptUsdcRaw: bvReserve?.reserve.total_unswept_usdc_raw ?? 0,
    inFlightCctpUsdcRaw: bvReserve?.reserve.in_flight_cctp_usdc_raw ?? 0,
  });

  return c.json(
    {
      enabled: Boolean(bvReserve?.enabled),
      basevault_url: cfg.baseUrl,
      rail: 'unified-evm',
      chain_id: bvReserve?.chain_id ?? 8453,
      usdc_address: bvReserve?.usdc_address ?? DEFAULT_BASE_USDC,
      vault_address: bvReserve?.vault_address ?? null,
      sweeper_init_code_hash: null,
      signer_address: bvReserve?.signer_address ?? null,
      authority_address: bvReserve?.authority_address ?? null,
      explorer_url: bvReserve?.explorer_url ?? DEFAULT_EXPLORER_URL,
      withdraw_signing_enabled: Boolean(bvReserve?.withdraw_signing_enabled),
      relay_enabled: Boolean(bvReserve?.relay_enabled),
      cctp_enabled: Boolean(bvReserve?.cctp_enabled),
      cctp_router_address: bvReserve?.cctp_router_address ?? null,
      cctp_token_messenger_address: bvReserve?.cctp_token_messenger_address ?? DEFAULT_CCTP_TOKEN_MESSENGER_V2,
      unified_deposit_enabled: Boolean(bvReserve?.enabled && bvReserve.deposit_router_address),
      deposit_router_address: bvReserve?.deposit_router_address ?? null,
      deposit_sweeper_init_code_hash: bvReserve?.deposit_sweeper_init_code_hash ?? null,
      hot_cold_cap_enabled: Boolean(bvReserve?.hot_cold_cap_enabled),
      cold_treasury_address: bvReserve?.cold_treasury_address ?? null,
      hot_float_max_raw: bvReserve?.hot_float_max_raw ?? null,
      hot_float_target_raw: bvReserve?.hot_float_target_raw ?? null,
      deposit_rails: bvReserve?.deposit_rails ?? [],
      withdrawal_rails: bvReserve?.withdrawal_rails ?? [],
      relay_fee_nanos: RELAY_FEE_NANOS,
      min_relay_withdraw_nanos: MIN_RELAY_WITHDRAW_NANOS,
      min_self_withdraw_nanos: MIN_SELF_WITHDRAW_NANOS,
      ledger,
      onchain: bvReserve?.onchain
        ? {
            vault_usdc_raw: bvReserve.onchain.vault_usdc_raw,
            cold_usdc_raw: bvReserve.onchain.cold_usdc_raw,
            hot_exposure_raw: bvReserve.onchain.hot_exposure_raw,
            total_onchain_usdc_raw: bvReserve.onchain.total_onchain_usdc_raw,
            checked_at: bvReserve.onchain.checked_at,
          }
        : null,
      recent_gas_withdrawals: recentGasWithdrawals,
      recent_cctp_sweeps: bvReserve?.recent_cctp_sweeps ?? [],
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
 * 当前账户资金视图：由 BaseVault 离线推导四链同址专属充值地址（0 链上 RPC）、汇总本地水表与提现记录。
 */
vaultSignedRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  const cfg = baseVaultConfig(c.env);
  const [principal, wmRows, withdrawals, bvHealth, bvRails, bvSlot] = await Promise.all([
    findPrincipal(c.env, address),
    c.env.DB.prepare(
      'SELECT rail, synced_usdc_raw, unswept_usdc_raw, updated_at FROM deposit_watermarks WHERE address = ?',
    )
      .bind(address)
      .all<{ rail: string; synced_usdc_raw: number; unswept_usdc_raw: number; updated_at: number }>(),
    listUserWithdrawals(c.env, address, 50),
    cfg.enabled ? fetchBaseVaultHealth(cfg).catch((): BaseVaultHealth | null => null) : Promise.resolve(null),
    cfg.enabled ? fetchBaseVaultRails(cfg).catch((): BaseVaultRailsResponse | null => null) : Promise.resolve(null),
    cfg.authed
      ? fetchBaseVaultDepositSlot(cfg, address).catch((): BaseVaultDepositSlotView | null => null)
      : Promise.resolve(null),
  ]);

  const wmByRail = new Map(wmRows.results.map((row) => [row.rail, row]));
  const slotRailByName = new Map((bvSlot?.rails ?? []).map((r) => [r.rail, r]));
  const rawDepositRails = bvSlot?.rails ?? bvRails?.deposit_rails ?? [];

  const depositRails = rawDepositRails.map((r) => {
    const localWm = wmByRail.get(watermarkRailKey(r.rail));
    const slotRail = slotRailByName.get(r.rail);
    return {
      rail: r.rail,
      name: r.name,
      short_name: r.short_name,
      chain_id: r.chain_id,
      cctp_domain: r.cctp_domain,
      usdc_address: r.usdc_address,
      explorer_url: r.explorer_url,
      is_base: r.is_base,
      synced_usdc_raw: localWm?.synced_usdc_raw ?? 0,
      unswept_usdc_raw: slotRail?.unswept_usdc_raw ?? localWm?.unswept_usdc_raw ?? 0,
      updated_at: localWm?.updated_at ?? slotRail?.updated_at ?? null,
    };
  });

  let totalSynced = 0;
  let latestUpdatedAt: number | null = null;
  for (const row of wmRows.results) {
    totalSynced += row.synced_usdc_raw;
    if (latestUpdatedAt === null || row.updated_at > latestUpdatedAt) {
      latestUpdatedAt = row.updated_at;
    }
  }
  const totalUnswept =
    bvSlot?.total_unswept_usdc_raw ??
    wmRows.results
      .filter((row) => row.rail.startsWith(WATERMARK_RAIL_PREFIX))
      .reduce((acc, row) => acc + row.unswept_usdc_raw, 0);

  const baseRailMeta = rawDepositRails.find((r) => r.is_base);
  const enabled = Boolean(bvHealth?.enabled && bvSlot);
  const voucherMeta = {
    chain_id: bvHealth?.chain_id ?? 8453,
    vault_address: null,
    usdc_address: baseRailMeta?.usdc_address ?? DEFAULT_BASE_USDC,
    cctp_router_address: null,
    cctp_token_messenger_address: DEFAULT_CCTP_TOKEN_MESSENGER_V2,
  };

  return c.json({
    enabled,
    basevault_url: cfg.baseUrl,
    rail: 'unified-evm',
    chain_id: bvHealth?.chain_id ?? 8453,
    usdc_address: baseRailMeta?.usdc_address ?? DEFAULT_BASE_USDC,
    vault_address: null,
    sweeper_init_code_hash: null,
    signer_address: null,
    explorer_url: baseRailMeta?.explorer_url ?? DEFAULT_EXPLORER_URL,
    withdraw_signing_enabled: Boolean(bvHealth?.withdraw_signing_enabled && cfg.authed),
    relay_enabled: Boolean(bvHealth?.relay_enabled && cfg.authed),
    cctp_enabled: Boolean(bvHealth?.cctp_enabled),
    cctp_router_address: null,
    cctp_token_messenger_address: DEFAULT_CCTP_TOKEN_MESSENGER_V2,
    unified_deposit_enabled: Boolean(enabled && bvSlot?.deposit_router_address),
    deposit_router_address: bvSlot?.deposit_router_address ?? null,
    deposit_sweeper_init_code_hash: bvSlot?.sweeper_init_code_hash ?? null,
    deposit_rails: depositRails,
    withdrawal_rails: bvRails?.withdrawal_rails ?? [],
    relay_fee_nanos: RELAY_FEE_NANOS,
    min_relay_withdraw_nanos: MIN_RELAY_WITHDRAW_NANOS,
    min_self_withdraw_nanos: MIN_SELF_WITHDRAW_NANOS,
    can_withdraw_gas: canWithdrawGas(c.env, address),
    deposit_address: bvSlot?.deposit_address ?? null,
    legacy_base_deposit_address: null,
    legacy_base_watermark: null,
    norm_pubkey_hex: bvSlot?.slot_hex ?? null,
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
      voucher: buildVoucherPayload(voucherMeta, row),
    })),
  });
});

vaultSignedRoutes.post('/sync', async (c) => {
  const address = c.get('principal').address;
  const result = await syncAllDeposits(c.env, address);
  return c.json(result);
});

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
  const { withdrawal, voucher, balance_nanos } = await createUserWithdrawal(c.env, address, {
    rail: body.rail,
    recipient: body.recipient,
    amount_nanos: body.amount_nanos,
    mode: body.mode,
  });
  return c.json(
    {
      withdrawal: {
        ...withdrawal,
        voucher,
      },
      balance_nanos,
    },
    201,
  );
});

vaultSignedRoutes.post('/withdrawals/:id/refresh', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const { withdrawal, voucher } = await refreshUserWithdrawal(c.env, address, id);
  return c.json({
    withdrawal: {
      ...withdrawal,
      voucher,
    },
  });
});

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
  const { withdrawal, voucher } = await createGasWithdrawal(c.env, address, {
    recipient: body.recipient,
    amount_nanos: body.amount_nanos,
    mode: body.mode,
  });
  return c.json(
    {
      withdrawal: {
        ...withdrawal,
        voucher,
      },
    },
    201,
  );
});
