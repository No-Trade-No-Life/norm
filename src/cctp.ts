/**
 * Circle CCTP v2（+ Forwarding Service）协议定义、费率报价与目标链状态追踪。
 *
 * 设计立场：
 *   - 统一流动性优先：全站资金始终汇聚在 Base 主网唯一 NormVault，不在多链分散建池、不运维多链 Gas 钱包。
 *   - 仅支持 Circle 原生 USDC + CCTP v2 Forwarding Service 覆盖的主流 EVM 链，不接第三方跨链桥或映射币。
 *   - Norm 对 Circle 跨链费与转发费做 0 加价透明透传，由 Circle 在目标链 Mint 时按实扣减（不超过链上承诺的 maxFee）。
 */

export const BASE_USDC_RAIL = 'base-usdc';
export const EVM_BASE_DEPOSIT_RAIL = 'evm-base-usdc';
export const BASE_CCTP_DOMAIN = 6;

/** Circle CCTP v2 主网统一 TokenMessengerV2 地址（Base 及主流 EVM 链一致）。 */
export const DEFAULT_CCTP_TOKEN_MESSENGER_V2 = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
/** Circle CCTP v2 主网统一 MessageTransmitterV2 地址（用于在 Base 调 receiveMessage 足额铸币）。 */
export const DEFAULT_CCTP_MESSAGE_TRANSMITTER_V2 = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';
export const DEFAULT_CCTP_IRIS_API_URL = 'https://iris-api.circle.com';

/**
 * Circle Forwarding Service v0 固定 32 字节 hookData：
 *   "cctp-forward" (12B) + uint32 version=0 (4B) + payloadLength=0 (16B)
 */
export const CCTP_FORWARD_HOOK_DATA =
  '0x636374702d666f72776172640000000000000000000000000000000000000000';

export const CCTP_FAST_FINALITY_THRESHOLD = 1000;
export const CCTP_STANDARD_FINALITY_THRESHOLD = 2000;

/** 跨链提现扣除估算跨链费后的最低预计实到额：$0.10（100,000 raw USDC）。 */
export const MIN_CCTP_RECEIVE_USDC_RAW = 100_000;

/** maxFee 在 (protocolFee + forwardFee.high) 基础上预留 20% 缓冲，防止目标链 Gas 短时波动导致转发失败；Circle 仅按实扣费。 */
const MAX_FEE_BUFFER_BPS = 12_000n;

export type WithdrawalRailSpec = {
  rail: string;
  name: string;
  shortName: string;
  chainId: number;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  isCctp: boolean;
  estimatedSeconds: number;
};

/**
 * 全部支持的 EVM USDC 提现链路（Base 原生直达 + Circle CCTP v2 原生 USDC 生态）。
 * 仅收录 Circle CCTP v2 + Forwarding Service 官方支持的 EVM 主网链。
 */
export const WITHDRAWAL_RAILS: readonly WithdrawalRailSpec[] = [
  {
    rail: BASE_USDC_RAIL,
    name: 'Base',
    shortName: 'Base',
    chainId: 8453,
    cctpDomain: BASE_CCTP_DOMAIN,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorerUrl: 'https://basescan.org',
    isCctp: false,
    estimatedSeconds: 5,
  },
  {
    rail: 'arb-usdc',
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    chainId: 42161,
    cctpDomain: 3,
    usdcAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    explorerUrl: 'https://arbiscan.io',
    isCctp: true,
    estimatedSeconds: 20,
  },
  {
    rail: 'op-usdc',
    name: 'OP Mainnet',
    shortName: 'OP',
    chainId: 10,
    cctpDomain: 2,
    usdcAddress: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
    explorerUrl: 'https://optimistic.etherscan.io',
    isCctp: true,
    estimatedSeconds: 20,
  },
  {
    rail: 'polygon-usdc',
    name: 'Polygon PoS',
    shortName: 'Polygon',
    chainId: 137,
    cctpDomain: 7,
    usdcAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    explorerUrl: 'https://polygonscan.com',
    isCctp: true,
    estimatedSeconds: 20,
  },
  {
    rail: 'eth-usdc',
    name: 'Ethereum',
    shortName: 'Ethereum',
    chainId: 1,
    cctpDomain: 0,
    usdcAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    explorerUrl: 'https://etherscan.io',
    isCctp: true,
    estimatedSeconds: 20,
  },
  {
    rail: 'avax-usdc',
    name: 'Avalanche C-Chain',
    shortName: 'Avalanche',
    chainId: 43114,
    cctpDomain: 1,
    usdcAddress: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
    explorerUrl: 'https://snowtrace.io',
    isCctp: true,
    estimatedSeconds: 20,
  },
] as const;

const RAIL_MAP = new Map<string, WithdrawalRailSpec>(WITHDRAWAL_RAILS.map((item) => [item.rail, item]));

export function findWithdrawalRail(rail: string): WithdrawalRailSpec | null {
  return RAIL_MAP.get(rail) ?? null;
}

export type PublicWithdrawalRail = {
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

/** 生成供前端与公开验资接口展示的提现链路清单（Base 链路跟随运行期环境配置）。 */
export function listPublicWithdrawalRails(cfg: {
  enabled: boolean;
  cctpEnabled: boolean;
  chainId: bigint;
  usdcAddress: string;
  explorerUrl: string;
}): PublicWithdrawalRail[] {
  return WITHDRAWAL_RAILS.map((spec) => {
    if (!spec.isCctp) {
      return {
        rail: spec.rail,
        name: spec.name,
        short_name: spec.shortName,
        chain_id: Number(cfg.chainId),
        cctp_domain: spec.cctpDomain,
        usdc_address: cfg.usdcAddress,
        explorer_url: cfg.explorerUrl,
        is_cctp: false,
        enabled: cfg.enabled,
        estimated_seconds: spec.estimatedSeconds,
      };
    }
    return {
      rail: spec.rail,
      name: spec.name,
      short_name: spec.shortName,
      chain_id: spec.chainId,
      cctp_domain: spec.cctpDomain,
      usdc_address: spec.usdcAddress,
      explorer_url: spec.explorerUrl,
      is_cctp: true,
      enabled: cfg.cctpEnabled,
      estimated_seconds: spec.estimatedSeconds,
    };
  });
}

export type IrisFeeEntry = {
  finalityThreshold: number;
  minimumFee: number;
  forwardFee?: {
    low: number;
    med: number;
    high: number;
  };
};

export type CctpFeeBreakdown = {
  protocolFeeBps: number;
  protocolFeeUsdcRaw: number;
  forwardFeeMedUsdcRaw: number;
  forwardFeeHighUsdcRaw: number;
  estimatedCctpFeeUsdcRaw: number;
  maxFeeUsdcRaw: number;
  minFinalityThreshold: number;
  estimatedSeconds: number;
};

/**
 * 纯函数：根据 Circle Iris v2 `/v2/burn/USDC/fees` 响应计算精确整数费用。
 * 优先选用 Fast Transfer（finalityThreshold=1000），若无则退化到列表首项有效转发档位。
 */
export function computeCctpFeeBreakdown(entries: IrisFeeEntry[], burnUsdcRaw: bigint): CctpFeeBreakdown {
  if (burnUsdcRaw <= 0n) {
    throw new Error('跨链销毁金额必须大于 0');
  }
  const fast = entries.find(
    (entry) => entry.finalityThreshold === CCTP_FAST_FINALITY_THRESHOLD && entry.forwardFee !== undefined,
  );
  const chosen = fast ?? entries.find((entry) => entry.forwardFee !== undefined);
  if (!chosen || !chosen.forwardFee) {
    throw new Error('Circle Iris 未返回该目标链的 Forwarding Service 费率');
  }

  const minFeeBps = Number(chosen.minimumFee);
  const medRawNum = Math.ceil(Number(chosen.forwardFee.med));
  const highRawNum = Math.ceil(Number(chosen.forwardFee.high));
  if (!Number.isFinite(minFeeBps) || minFeeBps < 0 || !Number.isSafeInteger(medRawNum) || !Number.isSafeInteger(highRawNum) || medRawNum < 0 || highRawNum < 0) {
    throw new Error('Circle Iris 返回了非法费率数值');
  }

  // minimumFee 单位为 bps（1 bps = 1e-4），乘 100 缩放到 1e-6 并向上取整，杜绝欠费。
  const bpsScaled = BigInt(Math.round(minFeeBps * 100));
  const protocolFeeRaw = bpsScaled > 0n ? (burnUsdcRaw * bpsScaled + 999_999n) / 1_000_000n : 0n;
  const forwardFeeMedRaw = BigInt(medRawNum);
  const forwardFeeHighRaw = BigInt(highRawNum);
  const estimatedCctpFeeRaw = protocolFeeRaw + forwardFeeMedRaw;
  const baseMaxFeeRaw = protocolFeeRaw + forwardFeeHighRaw;
  const maxFeeRaw = (baseMaxFeeRaw * MAX_FEE_BUFFER_BPS + 9_999n) / 10_000n;

  return {
    protocolFeeBps: minFeeBps,
    protocolFeeUsdcRaw: Number(protocolFeeRaw),
    forwardFeeMedUsdcRaw: Number(forwardFeeMedRaw),
    forwardFeeHighUsdcRaw: Number(forwardFeeHighRaw),
    estimatedCctpFeeUsdcRaw: Number(estimatedCctpFeeRaw),
    maxFeeUsdcRaw: Number(maxFeeRaw),
    minFinalityThreshold: chosen.finalityThreshold,
    estimatedSeconds: chosen.finalityThreshold <= CCTP_FAST_FINALITY_THRESHOLD ? 20 : 900,
  };
}

/** 实时向 Circle Iris v2 查询 Base -> 目标链的 CCTP Fast + Forwarding 费率。 */
export async function fetchCctpFeeQuote(
  irisApiUrl: string,
  destDomain: number,
  burnUsdcRaw: bigint,
  fetcher: typeof fetch = fetch,
): Promise<CctpFeeBreakdown> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/burn/USDC/fees/${BASE_CCTP_DOMAIN}/${destDomain}?forward=true`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Circle Iris 费率查询失败（HTTP ${res.status}）`);
  }
  const entries = (await res.json()) as unknown;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Circle Iris 费率响应为空');
  }
  return computeCctpFeeBreakdown(entries as IrisFeeEntry[], burnUsdcRaw);
}

export type CctpForwardState = 'PENDING' | 'CONFIRMED' | 'FAILED';

export type CctpForwardStatus = {
  indexed: boolean;
  attestationStatus: string | null;
  forwardState: CctpForwardState;
  forwardTxHash: string | null;
};

/** 归一化 Circle Iris `forwardState` 与 `forwardTxHash` 字段。 */
export function parseIrisForwardStatus(payload: unknown): CctpForwardStatus {
  const messages = (payload as { messages?: unknown[] } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { indexed: false, attestationStatus: null, forwardState: 'PENDING', forwardTxHash: null };
  }
  const msg = messages[0] as {
    status?: unknown;
    forwardState?: unknown;
    forwardTxHash?: unknown;
  };
  const attestationStatus = typeof msg.status === 'string' ? msg.status : null;
  const forwardTxHash =
    typeof msg.forwardTxHash === 'string' && /^0[xX][0-9a-fA-F]{64}$/.test(msg.forwardTxHash)
      ? msg.forwardTxHash.toLowerCase()
      : null;
  const rawState = typeof msg.forwardState === 'string' ? msg.forwardState.toUpperCase() : '';

  if (forwardTxHash || rawState === 'CONFIRMED' || rawState === 'SUCCEEDED') {
    return { indexed: true, attestationStatus, forwardState: 'CONFIRMED', forwardTxHash };
  }
  if (rawState === 'FAILED') {
    return { indexed: true, attestationStatus, forwardState: 'FAILED', forwardTxHash: null };
  }
  return { indexed: true, attestationStatus, forwardState: 'PENDING', forwardTxHash: null };
}

export type UnifiedDepositRailSpec = {
  rail: string;
  name: string;
  shortName: string;
  chainId: number;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  confirmationTag: 'safe' | 'finalized';
  isBase: boolean;
  defaultRpcUrls: readonly string[];
};

/**
 * 首批 4 条同址统一 EVM 充值链路（通过相同地址的 NormDepositRouter 共用同一个 0x 专属充值地址）：
 *   - Base 直接归集进现有 NormVault；
 *   - Arbitrum / OP / Polygon 经 CCTP v2 Standard Transfer（0 协议费）攒批销毁后由 Base Relayer 铸进 NormVault。
 */
export const UNIFIED_DEPOSIT_RAILS: readonly UnifiedDepositRailSpec[] = [
  {
    rail: EVM_BASE_DEPOSIT_RAIL,
    name: 'Base',
    shortName: 'Base',
    chainId: 8453,
    cctpDomain: BASE_CCTP_DOMAIN,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorerUrl: 'https://basescan.org',
    confirmationTag: 'safe',
    isBase: true,
    defaultRpcUrls: [
      'https://mainnet.base.org',
      'https://base-rpc.publicnode.com',
      'https://base.drpc.org',
    ],
  },
  {
    rail: 'arb-usdc',
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    chainId: 42161,
    cctpDomain: 3,
    usdcAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    explorerUrl: 'https://arbiscan.io',
    confirmationTag: 'safe',
    isBase: false,
    defaultRpcUrls: [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum-one-rpc.publicnode.com',
      'https://arbitrum.drpc.org',
    ],
  },
  {
    rail: 'op-usdc',
    name: 'OP Mainnet',
    shortName: 'OP',
    chainId: 10,
    cctpDomain: 2,
    usdcAddress: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
    explorerUrl: 'https://optimistic.etherscan.io',
    confirmationTag: 'safe',
    isBase: false,
    defaultRpcUrls: [
      'https://mainnet.optimism.io',
      'https://optimism-rpc.publicnode.com',
      'https://optimism.drpc.org',
    ],
  },
  {
    rail: 'polygon-usdc',
    name: 'Polygon PoS',
    shortName: 'Polygon',
    chainId: 137,
    cctpDomain: 7,
    usdcAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    explorerUrl: 'https://polygonscan.com',
    // Polygon PoS 公共 RPC 不支持 safe 标签，使用 Heimdall 终局 finalized（约 2–5 秒）。
    confirmationTag: 'finalized',
    isBase: false,
    defaultRpcUrls: [
      'https://polygon.drpc.org',
      'https://1rpc.io/matic',
      'https://polygon-bor-rpc.publicnode.com',
    ],
  },
] as const;

const UNIFIED_DEPOSIT_RAIL_MAP = new Map<string, UnifiedDepositRailSpec>(
  UNIFIED_DEPOSIT_RAILS.map((item) => [item.rail, item]),
);

export function findUnifiedDepositRail(rail: string): UnifiedDepositRailSpec | null {
  return UNIFIED_DEPOSIT_RAIL_MAP.get(rail) ?? null;
}

export type CctpAttestationResult =
  | { ready: false; status: string | null }
  | { ready: true; status: 'complete'; messageHex: string; attestationHex: string };

/** 解析 Circle Iris v2 `/v2/messages/{domain}` 响应中的原生 CCTP message 与 attestation（Standard Transfer 归集用）。 */
export function parseIrisAttestation(payload: unknown): CctpAttestationResult {
  const messages = (payload as { messages?: unknown[] } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ready: false, status: null };
  }
  const msg = messages[0] as { status?: unknown; message?: unknown; attestation?: unknown };
  const status = typeof msg.status === 'string' ? msg.status : null;
  const messageHex =
    typeof msg.message === 'string' && /^0[xX][0-9a-fA-F]+$/.test(msg.message) ? msg.message.toLowerCase() : null;
  const attestationHex =
    typeof msg.attestation === 'string' && /^0[xX][0-9a-fA-F]+$/.test(msg.attestation)
      ? msg.attestation.toLowerCase()
      : null;

  if (status === 'complete' && messageHex && attestationHex) {
    return { ready: true, status: 'complete', messageHex, attestationHex };
  }
  return { ready: false, status };
}

/** 查询 Circle Iris v2 获取源链 CCTP burn 对应的 message 与 attestation，用于 Base MessageTransmitterV2.receiveMessage。 */
export async function fetchCctpAttestation(
  irisApiUrl: string,
  sourceDomain: number,
  sourceTxHash: string,
  fetcher: typeof fetch = fetch,
): Promise<CctpAttestationResult> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(sourceTxHash)}`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  // RECOVERY: 源链交易刚上链后 Iris 索引通常有数秒延迟并返回 404，视为未就绪等待下次轮询。
  if (res.status === 404) {
    return { ready: false, status: null };
  }
  if (!res.ok) {
    throw new Error(`Circle Iris Attestation 查询失败（HTTP ${res.status}）`);
  }
  return parseIrisAttestation(await res.json());
}

/** 查询 Circle Iris v2 追踪 Base burn 交易对应的目标链 Forwarding Mint 状态。 */
export async function fetchCctpForwardStatus(
  irisApiUrl: string,
  sourceTxHash: string,
  fetcher: typeof fetch = fetch,
): Promise<CctpForwardStatus> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/messages/${BASE_CCTP_DOMAIN}?transactionHash=${encodeURIComponent(sourceTxHash)}`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  // RECOVERY: Base 交易刚上链后 Iris 索引通常有数秒延迟并短暂返回 404，视为尚未索引的 PENDING 状态。
  if (res.status === 404) {
    return { indexed: false, attestationStatus: null, forwardState: 'PENDING', forwardTxHash: null };
  }
  if (!res.ok) {
    throw new Error(`Circle Iris 转发状态查询失败（HTTP ${res.status}）`);
  }
  return parseIrisForwardStatus(await res.json());
}
