import { usd } from './format';
import type { WithdrawalVoucher } from '../types';

export const USDC_RAW_TO_NANOS = 1_000;

/** 精确解析十进制美元字符串（最多 6 位小数）为整数纳美元，彻底避免浮点舍入误差。 */
export function parseUsdInputToNanos(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{0,6})?$/.test(cleaned)) return null;
  const [wholePart, fracPart = ''] = cleaned.split('.');
  const whole = Number(wholePart);
  if (!Number.isSafeInteger(whole)) return null;
  const fracRaw = Number(fracPart.padEnd(6, '0'));
  const totalRaw = whole * 1_000_000 + fracRaw;
  if (!Number.isSafeInteger(totalRaw) || totalRaw <= 0) return null;
  const nanos = totalRaw * USDC_RAW_TO_NANOS;
  return Number.isSafeInteger(nanos) ? nanos : null;
}

/** 把纳美元向下截断到 6 位小数（1,000 nUSD 整数倍），格式化为输入框文本。 */
export function formatMaxUsdcInput(nanos: number): string {
  const raw = Math.floor(Math.max(nanos, 0) / USDC_RAW_TO_NANOS);
  if (raw <= 0) return '';
  const whole = Math.floor(raw / 1_000_000);
  const frac = String(raw % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export function formatUsdcRaw(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(num)) return '—';
  return usd(num * USDC_RAW_TO_NANOS);
}

/** 生成永久 EIP-712 提现支票对应的 Foundry `cast send` 自领命令。 */
export function buildVoucherCastCommand(
  voucher: WithdrawalVoucher | null,
  fallbackVault?: string | null,
  fallbackCctpRouter?: string | null,
): string {
  if (!voucher) return '';
  const resolvedVault = voucher.vault_address ?? fallbackVault ?? null;
  const resolvedCctpRouter = voucher.cctp?.router_address ?? fallbackCctpRouter ?? null;
  if (voucher.cctp && resolvedCctpRouter) {
    const c = voucher.cctp;
    return [
      `cast send ${resolvedCctpRouter}`,
      '"withdrawViaCctp(bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)"',
      c.salt,
      String(c.destination_domain),
      c.mint_recipient,
      voucher.amount_usdc_raw,
      c.max_fee_usdc_raw,
      String(c.min_finality_threshold),
      c.hook_data,
      voucher.signature,
      '--rpc-url https://mainnet.base.org',
      '--private-key "$ETH_PRIVATE_KEY"',
    ].join(' ');
  }
  if (!resolvedVault) return '';
  return [
    `cast send ${resolvedVault}`,
    '"withdraw(bytes32,address,uint256,bytes)"',
    voucher.withdraw_id,
    voucher.recipient,
    voucher.amount_usdc_raw,
    voucher.signature,
    '--rpc-url https://mainnet.base.org',
    '--private-key "$ETH_PRIVATE_KEY"',
  ].join(' ');
}
