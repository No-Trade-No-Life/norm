/**
 * 独立链上 USDC 结算基础设施（BaseVault）的薄 HTTP 客户端。
 *
 * 设计边界：
 *   - Norm 不再持有任何链上私钥（WITHDRAW_SIGNER_KEY / RELAYER_ETH_KEY）或 EVM RPC 逻辑；
 *   - 所有充值地址推导、多链单调水表抄表、永久 EIP-712 提现支票签发、无状态中继推进与公开链上验资，
 *     均经由本客户端以纯 JSON HTTP 委托给独立部署的 BaseVault 实例。
 */
import type { BaseVaultClientConfig } from './env';
import { HttpError, fail } from './http';

export type BaseVaultHealth = {
  ok: boolean;
  enabled: boolean;
  chain_id: number;
  withdraw_signing_enabled: boolean;
  relay_enabled: boolean;
  cctp_enabled: boolean;
  hot_cold_cap_enabled: boolean;
  timestamp: number;
};

export type BaseVaultDepositRail = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_base: boolean;
};

export type BaseVaultWithdrawalRail = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_cctp: boolean;
  enabled: boolean;
  estimated_seconds: number;
};

export type BaseVaultRailsResponse = {
  deposit_rails: BaseVaultDepositRail[];
  withdrawal_rails: BaseVaultWithdrawalRail[];
};

export type BaseVaultCctpSweep = {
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

export type BaseVaultReserveResponse = {
  enabled: boolean;
  chain_id: number;
  usdc_address: string;
  vault_address: string | null;
  deposit_router_address: string | null;
  deposit_sweeper_init_code_hash: string;
  signer_address: string | null;
  authority_address: string | null;
  explorer_url: string;
  withdraw_signing_enabled: boolean;
  relay_enabled: boolean;
  cctp_enabled: boolean;
  cctp_router_address: string | null;
  cctp_token_messenger_address: string;
  hot_cold_cap_enabled: boolean;
  cold_treasury_address: string | null;
  hot_float_max_raw: number | null;
  hot_float_target_raw: number | null;
  deposit_rails: BaseVaultDepositRail[];
  withdrawal_rails: BaseVaultWithdrawalRail[];
  reserve: {
    total_observed_deposits_raw: number;
    total_issued_withdrawals_raw: number;
    total_rebalanced_to_cold_raw: number;
    expected_onchain_usdc_raw: number;
    total_unswept_usdc_raw: number;
    base_unswept_usdc_raw: number;
    in_flight_cctp_usdc_raw: number;
    tracked_slot_rails: number;
  };
  onchain: {
    vault_usdc_raw: string;
    cold_usdc_raw: string | null;
    hot_exposure_raw: string;
    total_onchain_usdc_raw: string;
    delta_vs_expected_raw: string;
    signer_address: string | null;
    authority_address: string | null;
    checked_at: number;
  } | null;
  recent_cctp_sweeps: BaseVaultCctpSweep[];
};

export type BaseVaultCctpQuote = {
  rail: string;
  destination_domain: number;
  amount_usdc_raw: number;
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

export type BaseVaultDepositSlotRail = BaseVaultDepositRail & {
  observed_cumulative_raw: number;
  unswept_usdc_raw: number;
  updated_at: number | null;
};

export type BaseVaultDepositSlotView = {
  slot_id: string;
  slot_hex: string;
  deposit_address: string;
  deposit_router_address: string;
  sweeper_init_code_hash: string;
  total_observed_cumulative_raw: number;
  total_unswept_usdc_raw: number;
  rails: BaseVaultDepositSlotRail[];
};

export type BaseVaultDepositRailSync = BaseVaultDepositRail & {
  swept_usdc_raw: number;
  unswept_usdc_raw: number;
  cumulative_usdc_raw: number;
  previous_observed_raw: number;
  observed_delta_raw: number;
  should_trigger_sweep: boolean;
  error: string | null;
};

export type BaseVaultDepositSyncResponse = {
  slot_id: string;
  slot_hex: string;
  deposit_address: string;
  total_cumulative_usdc_raw: number;
  total_swept_usdc_raw: number;
  total_unswept_usdc_raw: number;
  total_observed_delta_raw: number;
  rails: BaseVaultDepositRailSync[];
  sweep_rails: string[];
};

export type BaseVaultVoucher = {
  chain_id: number;
  vault_address: string | null;
  usdc_address: string;
  withdraw_id: string;
  recipient: string;
  amount_usdc_raw: string;
  signature: string;
  cctp?: {
    router_address: string | null;
    token_messenger_address: string;
    salt: string;
    destination_domain: number;
    mint_recipient: string;
    max_fee_usdc_raw: string;
    min_finality_threshold: number;
    hook_data: string;
  };
};

export type BaseVaultWithdrawal = {
  id: string;
  kind: 'user' | 'rebalance';
  withdraw_id_hex: string;
  rail: string;
  mode: 'relay' | 'self';
  recipient: string;
  amount_usdc_raw: number;
  voucher_sig: string;
  status: 'pending' | 'submitted' | 'confirmed' | 'self_claim' | 'failed';
  tx_hash: string | null;
  last_error: string | null;
  cctp_salt_hex: string | null;
  cctp_dest_domain: number | null;
  cctp_max_fee_raw: number | null;
  cctp_min_finality: number | null;
  cctp_hook_data: string | null;
  cctp_dest_tx_hash: string | null;
  cctp_forward_state: string | null;
  created_at: number;
  updated_at: number;
  voucher: BaseVaultVoucher;
};

export type BaseVaultCreateWithdrawalResponse = {
  idempotent_replay: boolean;
  withdrawal: BaseVaultWithdrawal;
};

export type BaseVaultRelayerTickResponse = {
  withdrawals_processed: number;
  sweeps_processed: number;
  pending_withdrawals: number;
  pending_sweeps: number;
};

async function requestBaseVault<T>(
  cfg: BaseVaultClientConfig,
  path: string,
  options: {
    method?: 'GET' | 'POST';
    auth?: boolean;
    body?: Record<string, unknown>;
    fetcher?: typeof fetch;
  } = {},
): Promise<T> {
  if (!cfg.enabled || !cfg.baseUrl) {
    fail(503, 'vault_not_configured', '链上资金通道尚未激活（BASEVAULT_URL 未配置）');
  }
  if (options.auth && !cfg.apiKey) {
    fail(503, 'vault_not_configured', '链上资金鉴权密钥尚未配置（BASEVAULT_API_KEY 未配置）');
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.auth && cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    rawBody = JSON.stringify(options.body);
  }
  const doFetch = options.fetcher ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${cfg.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: rawBody,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(502, 'basevault_unavailable', `BaseVault 结算服务暂不可达：${detail}`);
  }

  const parsed = (await res.json().catch(() => null)) as
    | { error?: { code?: unknown; message?: unknown } }
    | null;

  if (!res.ok) {
    const code =
      typeof parsed?.error?.code === 'string' && parsed.error.code.length > 0
        ? parsed.error.code
        : res.status >= 500
          ? 'basevault_unavailable'
          : 'basevault_error';
    const message =
      typeof parsed?.error?.message === 'string' && parsed.error.message.length > 0
        ? parsed.error.message
        : `BaseVault 返回异常状态（HTTP ${res.status}）`;
    const status = res.status >= 500 ? (res.status === 503 ? 503 : 502) : res.status;
    throw new HttpError(status, code, message);
  }

  if (parsed === null) {
    fail(502, 'basevault_invalid_response', 'BaseVault 返回了非法 JSON 响应');
  }
  return parsed as T;
}

export function fetchBaseVaultHealth(
  cfg: BaseVaultClientConfig,
  fetcher?: typeof fetch,
): Promise<BaseVaultHealth> {
  return requestBaseVault<BaseVaultHealth>(cfg, '/api/v1/health', { fetcher });
}

export function fetchBaseVaultRails(
  cfg: BaseVaultClientConfig,
  fetcher?: typeof fetch,
): Promise<BaseVaultRailsResponse> {
  return requestBaseVault<BaseVaultRailsResponse>(cfg, '/api/v1/rails', { fetcher });
}

export function fetchBaseVaultReserve(
  cfg: BaseVaultClientConfig,
  fetcher?: typeof fetch,
): Promise<BaseVaultReserveResponse> {
  return requestBaseVault<BaseVaultReserveResponse>(cfg, '/api/v1/reserve', { fetcher });
}

export function fetchBaseVaultCctpQuote(
  cfg: BaseVaultClientConfig,
  params: { rail: string; amount_usdc_raw: number },
  fetcher?: typeof fetch,
): Promise<BaseVaultCctpQuote> {
  const qs = `rail=${encodeURIComponent(params.rail)}&amount_usdc_raw=${encodeURIComponent(String(params.amount_usdc_raw))}`;
  return requestBaseVault<BaseVaultCctpQuote>(cfg, `/api/v1/cctp/quote?${qs}`, { fetcher });
}

export function fetchBaseVaultDepositSlot(
  cfg: BaseVaultClientConfig,
  slotId: string,
  fetcher?: typeof fetch,
): Promise<BaseVaultDepositSlotView> {
  return requestBaseVault<BaseVaultDepositSlotView>(
    cfg,
    `/api/v1/deposits/${encodeURIComponent(slotId)}`,
    { auth: true, fetcher },
  );
}

export function syncBaseVaultDepositSlot(
  cfg: BaseVaultClientConfig,
  slotId: string,
  fetcher?: typeof fetch,
): Promise<BaseVaultDepositSyncResponse> {
  return requestBaseVault<BaseVaultDepositSyncResponse>(
    cfg,
    `/api/v1/deposits/${encodeURIComponent(slotId)}/sync`,
    { method: 'POST', auth: true, fetcher },
  );
}

export function createBaseVaultWithdrawal(
  cfg: BaseVaultClientConfig,
  body: {
    id: string;
    rail: string;
    mode: 'relay' | 'self';
    recipient: string;
    amount_usdc_raw: number;
  },
  fetcher?: typeof fetch,
): Promise<BaseVaultCreateWithdrawalResponse> {
  return requestBaseVault<BaseVaultCreateWithdrawalResponse>(cfg, '/api/v1/withdrawals', {
    method: 'POST',
    auth: true,
    body,
    fetcher,
  });
}

export function getBaseVaultWithdrawal(
  cfg: BaseVaultClientConfig,
  id: string,
  fetcher?: typeof fetch,
): Promise<{ withdrawal: BaseVaultWithdrawal }> {
  return requestBaseVault<{ withdrawal: BaseVaultWithdrawal }>(
    cfg,
    `/api/v1/withdrawals/${encodeURIComponent(id)}`,
    { auth: true, fetcher },
  );
}

export function refreshBaseVaultWithdrawal(
  cfg: BaseVaultClientConfig,
  id: string,
  fetcher?: typeof fetch,
): Promise<{ withdrawal: BaseVaultWithdrawal }> {
  return requestBaseVault<{ withdrawal: BaseVaultWithdrawal }>(
    cfg,
    `/api/v1/withdrawals/${encodeURIComponent(id)}/refresh`,
    { method: 'POST', auth: true, fetcher },
  );
}

export function tickBaseVaultRelayerApi(
  cfg: BaseVaultClientConfig,
  fetcher?: typeof fetch,
): Promise<BaseVaultRelayerTickResponse> {
  return requestBaseVault<BaseVaultRelayerTickResponse>(cfg, '/api/v1/relayer/tick', {
    method: 'POST',
    auth: true,
    fetcher,
  });
}
