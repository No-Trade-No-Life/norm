/**
 * Norm 链上资金业务适配层（将链上出入金与公开储备委托给独立 BaseVault，自身只守业务账本不变量）。
 *
 * 账本不变量：
 *   1. 入金：BaseVault 返回每条链路的单调水表 `cumulative_usdc_raw = swept + unswept`。
 *      Norm 以 `bv:<rail>` 命名空间写入 `deposit_watermarks(address, rail)`，经乐观锁
 *      `WHERE synced_usdc_raw = ?` 保证每笔增量精确入账一次，并与历史旧水表完全隔离。
 *   2. 出金：永远不允许透支（与 `ALLOW_OVERDRAFT` 无关）。
 *      先在 D1 单句条件更新原子扣账并落本地幂等订单（`id = uuidv7()`），再以相同 `id`
 *      调 BaseVault `POST /api/v1/withdrawals` 签发永久 EIP-712 支票；若跨服务请求中断，
 *      后续 `/refresh` 按原 `id` 幂等重放补签，既不吞账也不双付。
 *   3. 站点实收 Gas 提取守恒式：
 *        withdrawable_gas = (Σrecharge - Σuser_withdraw) - Σmax(available, 0) - Σgas_withdrawals
 *      单条 SQL 原子校验入库后，再以相同幂等 `id` 委托 BaseVault 出金。
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  createBaseVaultWithdrawal,
  fetchBaseVaultCctpQuote,
  getBaseVaultWithdrawal,
  refreshBaseVaultWithdrawal,
  syncBaseVaultDepositSlot,
  tickBaseVaultRelayerApi,
  type BaseVaultVoucher,
  type BaseVaultWithdrawal,
} from './basevault-client';
import { baseVaultConfig, canWithdrawGas, type BaseVaultClientConfig, type Env } from './env';
import { fail } from './http';
import { nowSeconds, randomToken, uuidv7 } from './ids';
import { logError } from './log';
import { availableNanos, findPrincipal, type PrincipalCounters } from './store';

export const BASE_USDC_RAIL = 'base-usdc';
export const WATERMARK_RAIL_PREFIX = 'bv:';

/** 1 USDC 最小单位（1e-6 USD）= 1,000 纳美元（1e-9 USD），精确整数换算。 */
export const USDC_RAW_TO_NANOS = 1_000;

/** 代发直提（含交易所直提）固定代发费：$0.01 = 10,000,000 nUSD。 */
export const RELAY_FEE_NANOS = 10_000_000;

/** 代发提现最低总额：$0.10（扣 $0.01 代发费后净提至少 $0.09）。 */
export const MIN_RELAY_WITHDRAW_NANOS = 100_000_000;

/** 自领提现最低总额：$0.01（0 手续费）。 */
export const MIN_SELF_WITHDRAW_NANOS = 10_000_000;

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';
const MAX_SAFE_USDC_RAW = Math.floor(Number.MAX_SAFE_INTEGER / USDC_RAW_TO_NANOS);
const DEFAULT_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DEFAULT_CCTP_TOKEN_MESSENGER_V2 = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
const CCTP_FORWARD_HOOK_DATA = '0x636374702d666f72776172640000000000000000000000000000000000000000';
const UTF8_ENCODER = new TextEncoder();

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

export type MultiDepositSyncResult = {
  rail: string;
  deposit_address: string;
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  synced_usdc_raw: number;
  credited_nanos: number;
  balance_nanos: number;
  should_trigger_sweep: boolean;
  rails: DepositRailSyncItem[];
  sweep_rails: string[];
};

export type VaultVoucherMeta = {
  chain_id?: number;
  vault_address?: string | null;
  usdc_address?: string;
  cctp_router_address?: string | null;
  cctp_token_messenger_address?: string;
};

export function checksumEvmAddress(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hashBytes = keccak_256(UTF8_ENCODER.encode(lower));
  let hashHex = '';
  for (let i = 0; i < hashBytes.length; i += 1) {
    hashHex += hashBytes[i]!.toString(16).padStart(2, '0');
  }
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    out += parseInt(hashHex[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i]!;
  }
  return out;
}

export function normalizeEvmAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^0[xX][0-9a-fA-F]{40}$/.test(trimmed)) return null;
  const body = trimmed.slice(2);
  const checksummed = checksumEvmAddress(trimmed);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && checksummed !== `0x${body}`) {
    return null;
  }
  return checksummed;
}

function evmAddressToBytes32(address: string): string {
  return `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
}

export function watermarkRailKey(baseVaultRail: string): string {
  return `${WATERMARK_RAIL_PREFIX}${baseVaultRail}`;
}

function requireBaseVaultAuthed(env: Env): BaseVaultClientConfig {
  const cfg = baseVaultConfig(env);
  if (!cfg.enabled || !cfg.baseUrl) {
    fail(503, 'vault_not_configured', '链上资金通道尚未激活（BASEVAULT_URL 未配置）');
  }
  if (!cfg.authed || !cfg.apiKey) {
    fail(503, 'vault_not_configured', '链上资金鉴权密钥尚未配置（BASEVAULT_API_KEY 未配置）');
  }
  return cfg;
}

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

function parseWithdrawalMode(raw: unknown): WithdrawalMode {
  if (raw === 'self') return 'self';
  if (raw === undefined || raw === 'relay') return 'relay';
  fail(400, 'invalid_mode', '提现模式只能是 relay（代发直提）或 self（钱包自领）');
}

function parseWithdrawalRailName(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return BASE_USDC_RAIL;
  if (typeof raw !== 'string') {
    fail(400, 'invalid_rail', '提现链路名称必须是字符串');
  }
  const trimmed = raw.trim();
  if (!/^[a-z0-9-]+$/.test(trimmed) || trimmed.length > 32) {
    fail(400, 'invalid_rail', `不支持的提现链路：${trimmed}`);
  }
  return trimmed;
}

export function buildVoucherPayload(
  meta: VaultVoucherMeta,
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
): BaseVaultVoucher {
  const base: BaseVaultVoucher = {
    chain_id: meta.chain_id ?? 8453,
    vault_address: meta.vault_address ?? null,
    usdc_address: meta.usdc_address ?? DEFAULT_BASE_USDC,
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
        router_address: meta.cctp_router_address ?? null,
        token_messenger_address: meta.cctp_token_messenger_address ?? DEFAULT_CCTP_TOKEN_MESSENGER_V2,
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

async function advanceLocalDepositWatermark(
  env: Env,
  address: string,
  railKey: string,
  cumulativeNum: number,
  unsweptNum: number,
): Promise<{ syncedUsdcRaw: number; creditedNanos: number }> {
  if (!Number.isSafeInteger(cumulativeNum) || cumulativeNum < 0 || cumulativeNum > MAX_SAFE_USDC_RAW) {
    fail(500, 'deposit_overflow', '链上累计充值金额超出安全整数范围');
  }
  const now = nowSeconds();
  const countersSql = 'recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let wm = await env.DB.prepare(
      'SELECT synced_usdc_raw, unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?',
    )
      .bind(address, railKey)
      .first<{ synced_usdc_raw: number; unswept_usdc_raw: number }>();

    if (!wm) {
      if (cumulativeNum === 0 && unsweptNum === 0) {
        return { syncedUsdcRaw: 0, creditedNanos: 0 };
      }
      await env.DB.prepare(
        `INSERT OR IGNORE INTO deposit_watermarks (address, rail, synced_usdc_raw, unswept_usdc_raw, updated_at)
         VALUES (?, ?, 0, 0, ?)`,
      )
        .bind(address, railKey, now)
        .run();
      wm = (await env.DB.prepare(
        'SELECT synced_usdc_raw, unswept_usdc_raw FROM deposit_watermarks WHERE address = ? AND rail = ?',
      )
        .bind(address, railKey)
        .first<{ synced_usdc_raw: number; unswept_usdc_raw: number }>()) ?? {
        synced_usdc_raw: 0,
        unswept_usdc_raw: 0,
      };
    }

    if (cumulativeNum <= wm.synced_usdc_raw) {
      if (wm.unswept_usdc_raw !== unsweptNum) {
        await env.DB.prepare(
          'UPDATE deposit_watermarks SET unswept_usdc_raw = ?, updated_at = ? WHERE address = ? AND rail = ?',
        )
          .bind(unsweptNum, now, address, railKey)
          .run();
      }
      return { syncedUsdcRaw: wm.synced_usdc_raw, creditedNanos: 0 };
    }

    const deltaRaw = cumulativeNum - wm.synced_usdc_raw;
    const deltaNanos = deltaRaw * USDC_RAW_TO_NANOS;

    const claim = await env.DB.prepare(
      `UPDATE deposit_watermarks
          SET synced_usdc_raw = ?, unswept_usdc_raw = ?, updated_at = ?
        WHERE address = ? AND rail = ? AND synced_usdc_raw = ?`,
    )
      .bind(cumulativeNum, unsweptNum, now, address, railKey, wm.synced_usdc_raw)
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

    return { syncedUsdcRaw: cumulativeNum, creditedNanos: deltaNanos };
  }

  fail(409, 'sync_conflict', '充值水表并发更新冲突，请稍后重试');
}

export async function syncAllDeposits(
  env: Env,
  address: string,
  options: { fetcher?: typeof fetch } = {},
): Promise<MultiDepositSyncResult> {
  const cfg = requireBaseVaultAuthed(env);
  const synced = await syncBaseVaultDepositSlot(cfg, address, options.fetcher);

  const rails: DepositRailSyncItem[] = [];
  let totalCreditedNanos = 0;
  let totalSynced = 0;

  for (const item of synced.rails) {
    if (item.error) {
      logError('basevault_deposit_rail_sync_failed', new Error(item.error), {
        address,
        rail: item.rail,
      });
      rails.push({
        rail: item.rail,
        name: item.name,
        short_name: item.short_name,
        chain_id: item.chain_id,
        explorer_url: item.explorer_url,
        deposit_address: synced.deposit_address,
        legacy: false,
        swept_usdc_raw: item.swept_usdc_raw,
        unswept_usdc_raw: item.unswept_usdc_raw,
        cumulative_usdc_raw: item.cumulative_usdc_raw,
        synced_usdc_raw: 0,
        credited_nanos: 0,
        should_trigger_sweep: false,
        error: item.error,
      });
      continue;
    }

    const { syncedUsdcRaw, creditedNanos } = await advanceLocalDepositWatermark(
      env,
      address,
      watermarkRailKey(item.rail),
      item.cumulative_usdc_raw,
      item.unswept_usdc_raw,
    );
    totalSynced += syncedUsdcRaw;
    totalCreditedNanos += creditedNanos;
    rails.push({
      rail: item.rail,
      name: item.name,
      short_name: item.short_name,
      chain_id: item.chain_id,
      explorer_url: item.explorer_url,
      deposit_address: synced.deposit_address,
      legacy: false,
      swept_usdc_raw: item.swept_usdc_raw,
      unswept_usdc_raw: item.unswept_usdc_raw,
      cumulative_usdc_raw: item.cumulative_usdc_raw,
      synced_usdc_raw: syncedUsdcRaw,
      credited_nanos: creditedNanos,
      should_trigger_sweep: item.should_trigger_sweep,
      error: null,
    });
  }

  const principal = await findPrincipal(env, address);
  return {
    rail: 'unified-evm',
    deposit_address: synced.deposit_address,
    swept_usdc_raw: synced.total_swept_usdc_raw,
    unswept_usdc_raw: synced.total_unswept_usdc_raw,
    cumulative_usdc_raw: synced.total_cumulative_usdc_raw,
    synced_usdc_raw: totalSynced,
    credited_nanos: totalCreditedNanos,
    balance_nanos: availableNanos(principal),
    should_trigger_sweep: synced.sweep_rails.length > 0,
    rails,
    sweep_rails: synced.sweep_rails,
  };
}

export async function quoteCctpWithdrawal(
  env: Env,
  input: { rail: unknown; amount_nanos: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<CctpWithdrawalQuote> {
  const cfg = baseVaultConfig(env);
  if (!cfg.enabled || !cfg.baseUrl) {
    fail(503, 'vault_not_configured', '链上资金通道尚未激活（BASEVAULT_URL 未配置）');
  }
  const rail = parseWithdrawalRailName(input.rail);
  if (rail === BASE_USDC_RAIL) {
    fail(400, 'rail_not_cctp', 'Base 原生提现不经 CCTP，无需跨链报价');
  }
  const mode = parseWithdrawalMode(input.mode);
  const minNanos = mode === 'relay' ? MIN_RELAY_WITHDRAW_NANOS : MIN_SELF_WITHDRAW_NANOS;
  const grossNanos = parseUsdcNanosAmount(input.amount_nanos, minNanos);
  const relayFeeNanos = mode === 'relay' ? RELAY_FEE_NANOS : 0;
  const burnUsdcRaw = (grossNanos - relayFeeNanos) / USDC_RAW_TO_NANOS;

  const quote = await fetchBaseVaultCctpQuote(cfg, { rail, amount_usdc_raw: burnUsdcRaw }, options.fetcher);
  return {
    rail: quote.rail,
    destination_domain: quote.destination_domain,
    mode,
    gross_nanos: grossNanos,
    relay_fee_nanos: relayFeeNanos,
    burn_usdc_raw: quote.amount_usdc_raw,
    protocol_fee_bps: quote.protocol_fee_bps,
    protocol_fee_usdc_raw: quote.protocol_fee_usdc_raw,
    forward_fee_usdc_raw: quote.forward_fee_usdc_raw,
    estimated_cctp_fee_usdc_raw: quote.estimated_cctp_fee_usdc_raw,
    max_fee_usdc_raw: quote.max_fee_usdc_raw,
    min_finality_threshold: quote.min_finality_threshold,
    estimated_receive_usdc_raw: quote.estimated_receive_usdc_raw,
    min_receive_usdc_raw: quote.min_receive_usdc_raw,
    estimated_seconds: quote.estimated_seconds,
  };
}

async function syncLocalWithdrawalFromRemote(
  env: Env,
  table: 'withdrawals' | 'gas_withdrawals',
  id: string,
  remote: BaseVaultWithdrawal,
): Promise<void> {
  const now = nowSeconds();
  if (table === 'withdrawals') {
    await env.DB.prepare(
      `UPDATE withdrawals
          SET withdraw_id_hex = ?,
              voucher_sig = ?,
              status = ?,
              tx_hash = ?,
              last_error = ?,
              cctp_salt_hex = ?,
              cctp_dest_domain = ?,
              cctp_max_fee_raw = ?,
              cctp_min_finality = ?,
              cctp_hook_data = ?,
              cctp_dest_tx_hash = ?,
              cctp_forward_state = ?,
              updated_at = ?
        WHERE id = ?`,
    )
      .bind(
        remote.withdraw_id_hex,
        remote.voucher_sig,
        remote.status,
        remote.tx_hash,
        remote.last_error,
        remote.cctp_salt_hex,
        remote.cctp_dest_domain,
        remote.cctp_max_fee_raw,
        remote.cctp_min_finality,
        remote.cctp_hook_data,
        remote.cctp_dest_tx_hash,
        remote.cctp_forward_state,
        now,
        id,
      )
      .run();
    return;
  }

  await env.DB.prepare(
    `UPDATE gas_withdrawals
        SET withdraw_id_hex = ?,
            voucher_sig = ?,
            status = ?,
            tx_hash = ?,
            last_error = ?,
            updated_at = ?
      WHERE id = ?`,
  )
    .bind(
      remote.withdraw_id_hex,
      remote.voucher_sig,
      remote.status,
      remote.tx_hash,
      remote.last_error,
      now,
      id,
    )
    .run();
}

export async function createUserWithdrawal(
  env: Env,
  address: string,
  input: { rail?: unknown; recipient: unknown; amount_nanos: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<{ withdrawal: WithdrawalRow; voucher: BaseVaultVoucher; balance_nanos: number }> {
  const cfg = requireBaseVaultAuthed(env);
  const rail = parseWithdrawalRailName(input.rail);
  const mode = parseWithdrawalMode(input.mode);
  const recipient = parseRecipientAddress(input.recipient);
  const minNanos = mode === 'relay' ? MIN_RELAY_WITHDRAW_NANOS : MIN_SELF_WITHDRAW_NANOS;
  const grossNanos = parseUsdcNanosAmount(input.amount_nanos, minNanos);
  const relayFeeNanos = mode === 'relay' ? RELAY_FEE_NANOS : 0;
  const netNanos = grossNanos - relayFeeNanos;
  if (netNanos <= 0 || netNanos % USDC_RAW_TO_NANOS !== 0) {
    fail(400, 'amount_too_small', '扣除代发费后净提现金额必须大于 0');
  }
  const netUsdcRaw = netNanos / USDC_RAW_TO_NANOS;

  if (rail !== BASE_USDC_RAIL) {
    await quoteCctpWithdrawal(env, { rail, amount_nanos: grossNanos, mode }, options);
  }

  const countersSql = 'recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos';
  const updated = await env.DB.prepare(
    `UPDATE principals
        SET withdraw_nanos = withdraw_nanos + ?,
            gas_spend_nanos = gas_spend_nanos + ?
      WHERE address = ?
        AND (recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos) >= ?
      RETURNING ${countersSql}`,
  )
    .bind(netNanos, relayFeeNanos, address, grossNanos)
    .first<PrincipalCounters>();

  if (!updated) {
    const current = await env.DB.prepare(`SELECT ${countersSql} FROM principals WHERE address = ?`)
      .bind(address)
      .first<PrincipalCounters>();
    if (!current) fail(404, 'principal_not_found', '账户不存在');
    const avail = availableNanos(current);
    fail(
      402,
      'insufficient_balance',
      `可用余额不足：本次提现需要 $${(grossNanos / 1e9).toFixed(4)}，当前可用 $${(Math.max(avail, 0) / 1e9).toFixed(4)}`,
    );
  }

  const now = nowSeconds();
  const id = uuidv7();
  const initialStatus: WithdrawalStatus = mode === 'relay' ? 'pending' : 'self_claim';
  const nextBalance = availableNanos(updated);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO withdrawals
         (id, withdraw_id_hex, address, rail, mode, recipient, gross_nanos, relay_fee_nanos, net_usdc_raw,
          voucher_sig, status, tx_hash, last_error, created_at, updated_at,
          cctp_salt_hex, cctp_dest_domain, cctp_max_fee_raw, cctp_min_finality, cctp_hook_data,
          cctp_dest_tx_hash, cctp_forward_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    ).bind(id, `pending:${id}`, address, rail, mode, recipient, grossNanos, relayFeeNanos, netUsdcRaw, initialStatus, now, now),
    env.DB.prepare(
      `INSERT INTO ledger (id, address, kind, amount_nanos, available_after_nanos, created_at)
       VALUES (?, ?, 'withdraw', ?, ?, ?)`,
    ).bind(randomToken(), address, netNanos, nextBalance, now),
  ]);

  let remote: BaseVaultWithdrawal;
  try {
    const res = await createBaseVaultWithdrawal(
      cfg,
      { id, rail, mode, recipient, amount_usdc_raw: netUsdcRaw },
      options.fetcher,
    );
    remote = res.withdrawal;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logError('basevault_create_withdrawal_failed', error, { id, rail, mode });
    await env.DB.prepare('UPDATE withdrawals SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind(`待补签：${msg.slice(0, 350)}`, nowSeconds(), id)
      .run();
    throw error;
  }

  await syncLocalWithdrawalFromRemote(env, 'withdrawals', id, remote);
  const latest = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
    .bind(id, address)
    .first<WithdrawalRow>();

  const row: WithdrawalRow = latest ?? {
    id,
    withdraw_id_hex: remote.withdraw_id_hex,
    address,
    rail,
    mode,
    recipient,
    gross_nanos: grossNanos,
    relay_fee_nanos: relayFeeNanos,
    net_usdc_raw: netUsdcRaw,
    voucher_sig: remote.voucher_sig,
    status: remote.status,
    tx_hash: remote.tx_hash,
    last_error: remote.last_error,
    created_at: now,
    updated_at: nowSeconds(),
    cctp_salt_hex: remote.cctp_salt_hex,
    cctp_dest_domain: remote.cctp_dest_domain,
    cctp_max_fee_raw: remote.cctp_max_fee_raw,
    cctp_min_finality: remote.cctp_min_finality,
    cctp_hook_data: remote.cctp_hook_data,
    cctp_dest_tx_hash: remote.cctp_dest_tx_hash,
    cctp_forward_state: remote.cctp_forward_state,
  };

  return { withdrawal: row, voucher: remote.voucher, balance_nanos: nextBalance };
}

export async function refreshUserWithdrawal(
  env: Env,
  address: string,
  id: string,
  options: { fetcher?: typeof fetch; voucherMeta?: VaultVoucherMeta } = {},
): Promise<{ withdrawal: WithdrawalRow; voucher: BaseVaultVoucher }> {
  const row = await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
    .bind(id, address)
    .first<WithdrawalRow>();
  if (!row) fail(404, 'withdrawal_not_found', '未找到这笔提现记录');

  const cfg = requireBaseVaultAuthed(env);

  if (!row.voucher_sig) {
    const res = await createBaseVaultWithdrawal(
      cfg,
      {
        id: row.id,
        rail: row.rail,
        mode: row.mode,
        recipient: row.recipient,
        amount_usdc_raw: row.net_usdc_raw,
      },
      options.fetcher,
    );
    await syncLocalWithdrawalFromRemote(env, 'withdrawals', row.id, res.withdrawal);
    const latest =
      (await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
        .bind(id, address)
        .first<WithdrawalRow>()) ?? row;
    return { withdrawal: latest, voucher: res.withdrawal.voucher };
  }

  if (row.status === 'confirmed') {
    const remote = await getBaseVaultWithdrawal(cfg, row.id, options.fetcher).catch(() => null);
    return {
      withdrawal: row,
      voucher: remote?.withdrawal.voucher ?? buildVoucherPayload(options.voucherMeta ?? {}, row),
    };
  }

  const res = await refreshBaseVaultWithdrawal(cfg, row.id, options.fetcher);
  await syncLocalWithdrawalFromRemote(env, 'withdrawals', row.id, res.withdrawal);
  const refreshed =
    (await env.DB.prepare('SELECT * FROM withdrawals WHERE id = ? AND address = ?')
      .bind(id, address)
      .first<WithdrawalRow>()) ?? row;
  return { withdrawal: refreshed, voucher: res.withdrawal.voucher };
}

export async function listUserWithdrawals(env: Env, address: string, limit = 50): Promise<WithdrawalRow[]> {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
  const { results } = await env.DB.prepare(
    'SELECT * FROM withdrawals WHERE address = ? ORDER BY id DESC LIMIT ?',
  )
    .bind(address, safeLimit)
    .all<WithdrawalRow>();
  return results;
}

export async function getReserveSnapshot(
  env: Env,
  overrides: { totalUnsweptUsdcRaw?: number; inFlightCctpUsdcRaw?: number } = {},
): Promise<ReserveSnapshot> {
  const [pRow, gRow] = await Promise.all([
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
  ]);

  const totalRecharge = pRow?.total_recharge_nanos ?? 0;
  const totalUserWithdraw = pRow?.total_user_withdraw_nanos ?? 0;
  const totalGasSpend = pRow?.total_gas_spend_nanos ?? 0;
  const positiveBalances = pRow?.positive_balances_nanos ?? 0;
  const overdraftDeficit = pRow?.overdraft_deficit_nanos ?? 0;
  const totalGasWithdrawn = gRow?.total_gas_withdrawn_nanos ?? 0;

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
    total_unswept_usdc_raw: overrides.totalUnsweptUsdcRaw ?? 0,
    in_flight_cctp_usdc_raw: overrides.inFlightCctpUsdcRaw ?? 0,
  };
}

export async function createGasWithdrawal(
  env: Env,
  requestedBy: string,
  input: { recipient: unknown; amount_nanos: unknown; mode?: unknown },
  options: { fetcher?: typeof fetch } = {},
): Promise<{ withdrawal: GasWithdrawalRow; voucher: BaseVaultVoucher }> {
  if (!canWithdrawGas(env, requestedBy)) {
    fail(403, 'forbidden', '当前身份不在站点 Gas 提取地址清单中');
  }
  const cfg = requireBaseVaultAuthed(env);
  const mode = parseWithdrawalMode(input.mode);
  const recipient = parseRecipientAddress(input.recipient);
  const amountNanos = parseUsdcNanosAmount(input.amount_nanos, MIN_SELF_WITHDRAW_NANOS);
  const netUsdcRaw = amountNanos / USDC_RAW_TO_NANOS;

  const now = nowSeconds();
  const id = `gas-${uuidv7()}`;
  const initialStatus: WithdrawalStatus = mode === 'relay' ? 'pending' : 'self_claim';

  const inserted = await env.DB.prepare(
    `INSERT INTO gas_withdrawals
       (id, withdraw_id_hex, requested_by, rail, mode, recipient, amount_nanos, net_usdc_raw,
        voucher_sig, status, tx_hash, last_error, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, '', ?, NULL, NULL, ?, ?
     WHERE (
       (SELECT COALESCE(SUM(recharge_nanos - withdraw_nanos), 0)
             - COALESCE(SUM(MAX(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos, 0)), 0)
          FROM principals)
       - (SELECT COALESCE(SUM(amount_nanos), 0) FROM gas_withdrawals)
     ) >= ?`,
  )
    .bind(
      id,
      `pending:${id}`,
      requestedBy,
      BASE_USDC_RAIL,
      mode,
      recipient,
      amountNanos,
      netUsdcRaw,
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

  let remote: BaseVaultWithdrawal;
  try {
    const res = await createBaseVaultWithdrawal(
      cfg,
      { id, rail: BASE_USDC_RAIL, mode, recipient, amount_usdc_raw: netUsdcRaw },
      options.fetcher,
    );
    remote = res.withdrawal;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logError('basevault_create_gas_withdrawal_failed', error, { id, mode });
    await env.DB.prepare('UPDATE gas_withdrawals SET last_error = ?, updated_at = ? WHERE id = ?')
      .bind(`待补签：${msg.slice(0, 350)}`, nowSeconds(), id)
      .run();
    throw error;
  }

  await syncLocalWithdrawalFromRemote(env, 'gas_withdrawals', id, remote);
  const latest = await env.DB.prepare('SELECT * FROM gas_withdrawals WHERE id = ?')
    .bind(id)
    .first<GasWithdrawalRow>();

  const row: GasWithdrawalRow = latest ?? {
    id,
    withdraw_id_hex: remote.withdraw_id_hex,
    requested_by: requestedBy,
    rail: BASE_USDC_RAIL,
    mode,
    recipient,
    amount_nanos: amountNanos,
    net_usdc_raw: netUsdcRaw,
    voucher_sig: remote.voucher_sig,
    status: remote.status,
    tx_hash: remote.tx_hash,
    last_error: remote.last_error,
    created_at: now,
    updated_at: nowSeconds(),
  };

  return { withdrawal: row, voucher: remote.voucher };
}

export async function listPublicGasWithdrawals(
  env: Env,
  limit = 20,
): Promise<Array<Omit<GasWithdrawalRow, 'voucher_sig'>>> {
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

export async function tickBaseVaultRelayer(
  env: Env,
  options: { fetcher?: typeof fetch } = {},
): Promise<void> {
  const cfg = baseVaultConfig(env);
  if (!cfg.authed) return;
  try {
    await tickBaseVaultRelayerApi(cfg, options.fetcher);
  } catch (error) {
    logError('basevault_relayer_tick_failed', error);
  }
}
