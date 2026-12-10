import {
  DEFAULT_CCTP_IRIS_API_URL,
  DEFAULT_CCTP_MESSAGE_TRANSMITTER_V2,
  DEFAULT_CCTP_TOKEN_MESSENGER_V2,
  UNIFIED_DEPOSIT_RAILS,
  findUnifiedDepositRail,
  type UnifiedDepositRailSpec,
} from './cctp';
import { DEFAULT_MIN_BALANCE_NANOS, GAS_FLOOR_NANOS } from './gas';
import { isValidBytes32, isValidEvmAddress, checksumAddress } from './evm';

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  /**
   * 请求级分析抄送目标（Workers Analytics Engine，对应 wrangler.jsonc `norm_requests`）。
   * 设为可选以兼容单测与未启用 AE 的自部署环境。
   */
  AE?: AnalyticsEngineDataset;
  /**
   * Analytics SQL 只读查询绑定（对应 wrangler.jsonc `analytics.binding = "ANALYTICS_SQL"`）。
   * 自动限定为当前 Worker 所属账户，无需 API Token；设为可选以兼容单测与未启用的自部署环境。
   */
  ANALYTICS_SQL?: AnalyticsSQLBinding;
  /**
   * 无权限 Base 代发中继 Durable Object 命名空间。
   * 设为可选以兼容单测与尚未启用代发的环境。
   */
  BASE_RELAYER?: DurableObjectNamespace;
  /**
   * 全站级边缘限速（Cloudflare 原生 Rate Limiting Binding，对应 wrangler.jsonc 的
   * `SITE_RATE_LIMITER`）。设为可选以兼容单测与未配置限流器的自部署环境。
   */
  SITE_RATE_LIMITER?: RateLimit;
  /**
   * 零余额账户「自转自免费垫付 Gas」的全站速率上限（对应 `GAS_FRONT_LIMITER`）。
   * 有余额的账户完全不经过这个桶。同样可选，未绑定时不做垫付限速。
   */
  GAS_FRONT_LIMITER?: RateLimit;
  /**
   * 转发面余额安全阈值（纳美元）：余额低于该值时在入口直接 402 拒绝，
   * 不做任何 D1 写入也不打上游。实际生效值不会低于单次最低执行 Gas（GAS_FLOOR_NANOS）。
   */
  MIN_BALANCE_NANOS?: string;
  SIGNATURE_WINDOW_SECONDS: string;
  /**
   * 亲和的有效期：一个 thread-id / session-id 在这段时间里留在同一条上游上。
   * 到期不是「换一台」，而是重新按候选集挑一次——候选没变通常还是同一条。
   */
  AFFINITY_TTL_SECONDS: string;
  /**
   * 可以往公共池里放上游的地址，逗号分隔，空 = 没有人可以。
   *
   * 池子里的密钥是站点的，谁都能用；所以「谁能往里放」必须是一个显式清单，
   * 不能是「谁先建谁算」。地址是公钥，不是秘密。
   */
  POOL_ADMIN_ADDRESSES: string;
  /** 32 字节 base64url，只由 `wrangler secret put` 写入，不进仓库、不进 D1。 */
  NORM_MASTER_KEY: string;

  // ── Base 原生 USDC 链上资金金库配置 ──────────────────────────────────────
  /** EVM 链 ID，默认 Base 主网 8453。 */
  BASE_CHAIN_ID?: string;
  /** Base JSON-RPC URL，默认 https://mainnet.base.org。 */
  BASE_RPC_URL?: string;
  /** Base 原生 USDC 合约地址（6 位小数）。 */
  BASE_USDC_ADDRESS?: string;
  /** 已部署的零特权 NormVault 合约地址；留空表示链上通道尚未激活。 */
  BASE_VAULT_ADDRESS?: string;
  /** NormVault.SWEEPER_INIT_CODE_HASH（32 字节十六进制），用于纯离线 CREATE2 推导充值地址。 */
  BASE_SWEEPER_INIT_CODE_HASH?: string;
  /** NormVault.SIGNER 对应的公开 EVM 地址（用于前端展示与签发自检）。 */
  BASE_WITHDRAW_SIGNER_ADDRESS?: string;
  /** 区块浏览器基址（例如 https://basescan.org）。 */
  BASE_EXPLORER_URL?: string;
  /** 已部署在 Base 的 NormCctpRouter 合约地址；留空表示 CCTP v2 跨链提现尚未激活（Base 直提不受影响）。 */
  BASE_CCTP_ROUTER_ADDRESS?: string;
  /** Base 主网 Circle CCTP v2 TokenMessengerV2 地址，默认 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d。 */
  BASE_CCTP_TOKEN_MESSENGER_ADDRESS?: string;
  /** Base 主网 Circle CCTP v2 MessageTransmitterV2 地址（用于 Standard Transfer 0 费铸币），默认 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64。 */
  BASE_CCTP_MESSAGE_TRANSMITTER_ADDRESS?: string;
  /** Circle Iris v2 API 基址（用于跨链费率报价与 Forwarding 状态追踪），默认 https://iris-api.circle.com。 */
  CCTP_IRIS_API_URL?: string;
  /** 全 EVM 同址统一充值路由 NormDepositRouter 合约地址；留空时保持旧 Base NormVault 单链充值。 */
  DEPOSIT_ROUTER_ADDRESS?: string;
  /** NormDepositRouter.SWEEPER_INIT_CODE_HASH（零参 NormUniversalSweeper 编译期常量）。 */
  DEPOSIT_SWEEPER_INIT_CODE_HASH?: string;
  /** 已部署并启用的统一充值链路（逗号分隔，如 evm-base-usdc,arb-usdc,op-usdc,polygon-usdc）。 */
  DEPOSIT_ENABLED_RAILS?: string;
  /** 可选：Arbitrum / OP / Polygon 自定义 JSON-RPC 列表（逗号分隔），留空使用内置多端点兜底。 */
  ARB_RPC_URL?: string;
  OP_RPC_URL?: string;
  POLYGON_RPC_URL?: string;
  /**
   * 水表查询使用的区块标签：生产默认 `safe` 防极端重组；本地 Anvil 测试可设为 `latest`。
   */
  BASE_CONFIRMATION_TAG?: string;
  /** 有权发起「提取站点实收 Gas 费」的 Norm 地址清单（逗号分隔）。 */
  GAS_TREASURY_ADDRESSES?: string;
  /** 提现支票签名私钥（32 字节 hex，对应 NormVault.SIGNER，只由 wrangler secret put 写入）。 */
  WITHDRAW_SIGNER_KEY?: string;
  /** 无权限代发中继的 Base ETH 钱包私钥（只付 Gas、无合约特权，只由 wrangler secret put 写入）。 */
  RELAYER_ETH_KEY?: string;

  // ── 自动 Gas 控制器（路径 A：Cron 只读 Cloudflare GraphQL 计量，fail-closed） ──
  /** 最小权限只读 Token（仅需 Account Analytics: Read），缺省时控制器自动静默跳过。 */
  CF_ANALYTICS_READ_TOKEN?: string;
  /** Cloudflare Account ID（供 Cron 查询 GraphQL workersInvocationsAdaptive / d1AnalyticsAdaptiveGroups）。 */
  CF_ACCOUNT_ID?: string;
  /** 本站点主 D1 数据库 UUID（用于核算全库与推理侧 D1 读写差值，缺省时仅按调用数核算）。 */
  D1_DATABASE_ID?: string;

  ATTEST_COMMIT: string;
  ATTEST_BUILT_AT: string;
  ATTEST_SOURCE_SHA256: string;
  ATTEST_ASSETS_SHA256: string;
  ATTEST_RUN_URL: string;
};

export type ResolvedUnifiedDepositRail = {
  rail: string;
  name: string;
  shortName: string;
  chainId: bigint;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  confirmationTag: 'safe' | 'finalized' | 'latest';
  isBase: boolean;
  rpcUrls: string[];
};

export type BaseVaultConfig = {
  enabled: boolean;
  chainId: bigint;
  /** 首个端点：给展示与日志用，真正发请求的是 `rpcUrls`（按顺序容错）。 */
  rpcUrl: string;
  /** 按优先级排列的 RPC 端点：前一个限流或抖动就换下一个。 */
  rpcUrls: string[];
  usdcAddress: string;
  vaultAddress: string | null;
  sweeperInitCodeHash: string | null;
  signerAddress: string | null;
  explorerUrl: string;
  confirmationTag: 'safe' | 'latest';
  withdrawSigningEnabled: boolean;
  relayEnabled: boolean;
  cctpRouterAddress: string | null;
  cctpTokenMessengerAddress: string;
  cctpMessageTransmitterAddress: string;
  cctpIrisApiUrl: string;
  cctpEnabled: boolean;
  depositRouterAddress: string | null;
  depositSweeperInitCodeHash: string;
  unifiedDepositRails: ResolvedUnifiedDepositRail[];
  unifiedDepositEnabled: boolean;
};

const DEFAULT_BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
/** 零参 NormUniversalSweeper 编译期常量 keccak256(creationCode)，全 EVM 链一致。 */
const DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH =
  '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a';

/**
 * 默认 RPC 端点（按优先级）。
 *
 * 公共端点会按共享出口 IP 限流：单个 `mainnet.base.org` 在真实流量下会返回 429，
 * 而资金同步一旦 429 就是「充值不入账」。所以默认给三个互不相关的公共端点兜底。
 */
const DEFAULT_BASE_RPC_URLS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.drpc.org',
];

/** 解析 Base 链上资金金库配置；未部署合约时 `enabled` 为 false，确保线上平稳降级。 */
export function baseVaultConfig(env: Env): BaseVaultConfig {
  const chainRaw = (env.BASE_CHAIN_ID ?? '8453').trim();
  const chainId = /^\d+$/.test(chainRaw) && BigInt(chainRaw) > 0n ? BigInt(chainRaw) : 8453n;
  const rawRpc = (env.BASE_RPC_URL ?? '').trim();
  const rpcUrls = (rawRpc.length > 0 ? rawRpc.split(',') : DEFAULT_BASE_RPC_URLS)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const rpcUrl = rpcUrls[0] ?? DEFAULT_BASE_RPC_URLS[0]!;
  const rawUsdc = (env.BASE_USDC_ADDRESS ?? DEFAULT_BASE_USDC).trim();
  const usdcAddress = isValidEvmAddress(rawUsdc) ? checksumAddress(rawUsdc) : DEFAULT_BASE_USDC;
  const rawVault = (env.BASE_VAULT_ADDRESS ?? '').trim();
  const vaultAddress = isValidEvmAddress(rawVault) ? checksumAddress(rawVault) : null;
  const rawHash = (env.BASE_SWEEPER_INIT_CODE_HASH ?? '').trim();
  const sweeperInitCodeHash = isValidBytes32(rawHash) ? rawHash.toLowerCase() : null;
  const rawSigner = (env.BASE_WITHDRAW_SIGNER_ADDRESS ?? '').trim();
  const signerAddress = isValidEvmAddress(rawSigner) ? checksumAddress(rawSigner) : null;
  const explorerUrl = ((env.BASE_EXPLORER_URL ?? 'https://basescan.org').trim() || 'https://basescan.org').replace(
    /\/+$/,
    '',
  );
  const confirmationTag = env.BASE_CONFIRMATION_TAG?.trim() === 'latest' ? 'latest' : 'safe';

  const rawCctpRouter = (env.BASE_CCTP_ROUTER_ADDRESS ?? '').trim();
  const cctpRouterAddress = isValidEvmAddress(rawCctpRouter) ? checksumAddress(rawCctpRouter) : null;
  const rawCctpMessenger = (env.BASE_CCTP_TOKEN_MESSENGER_ADDRESS ?? DEFAULT_CCTP_TOKEN_MESSENGER_V2).trim();
  const cctpTokenMessengerAddress = isValidEvmAddress(rawCctpMessenger)
    ? checksumAddress(rawCctpMessenger)
    : DEFAULT_CCTP_TOKEN_MESSENGER_V2;
  const rawCctpTransmitter = (env.BASE_CCTP_MESSAGE_TRANSMITTER_ADDRESS ?? DEFAULT_CCTP_MESSAGE_TRANSMITTER_V2).trim();
  const cctpMessageTransmitterAddress = isValidEvmAddress(rawCctpTransmitter)
    ? checksumAddress(rawCctpTransmitter)
    : DEFAULT_CCTP_MESSAGE_TRANSMITTER_V2;
  const cctpIrisApiUrl = ((env.CCTP_IRIS_API_URL ?? DEFAULT_CCTP_IRIS_API_URL).trim() || DEFAULT_CCTP_IRIS_API_URL).replace(
    /\/+$/,
    '',
  );

  const rawDepositRouter = (env.DEPOSIT_ROUTER_ADDRESS ?? '').trim();
  const depositRouterAddress = isValidEvmAddress(rawDepositRouter) ? checksumAddress(rawDepositRouter) : null;
  const rawDepositSweeperHash = (env.DEPOSIT_SWEEPER_INIT_CODE_HASH ?? DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH).trim();
  const depositSweeperInitCodeHash = isValidBytes32(rawDepositSweeperHash)
    ? rawDepositSweeperHash.toLowerCase()
    : DEFAULT_DEPOSIT_SWEEPER_INIT_CODE_HASH;

  const rawEnabledDepositRails = parseAddressList(env.DEPOSIT_ENABLED_RAILS);
  const selectedSpecs: UnifiedDepositRailSpec[] =
    rawEnabledDepositRails.length > 0
      ? rawEnabledDepositRails
          .map((rail) => findUnifiedDepositRail(rail))
          .filter((spec): spec is UnifiedDepositRailSpec => spec !== null)
      : [...UNIFIED_DEPOSIT_RAILS];

  const unifiedDepositRails: ResolvedUnifiedDepositRail[] =
    depositRouterAddress === null
      ? []
      : selectedSpecs.map((spec) => {
          const overrideRaw =
            spec.rail === 'evm-base-usdc'
              ? env.BASE_RPC_URL
              : spec.rail === 'arb-usdc'
                ? env.ARB_RPC_URL
                : spec.rail === 'op-usdc'
                  ? env.OP_RPC_URL
                  : spec.rail === 'polygon-usdc'
                    ? env.POLYGON_RPC_URL
                    : undefined;
          const customUrls = parseAddressList(overrideRaw);
          return {
            rail: spec.rail,
            name: spec.name,
            shortName: spec.shortName,
            chainId: spec.isBase ? chainId : BigInt(spec.chainId),
            cctpDomain: spec.cctpDomain,
            usdcAddress: spec.isBase ? usdcAddress : spec.usdcAddress,
            explorerUrl: spec.isBase ? explorerUrl : spec.explorerUrl,
            confirmationTag: confirmationTag === 'latest' ? 'latest' : spec.confirmationTag,
            isBase: spec.isBase,
            rpcUrls: customUrls.length > 0 ? customUrls : [...spec.defaultRpcUrls],
          };
        });

  const enabled = vaultAddress !== null && sweeperInitCodeHash !== null;
  const withdrawSigningEnabled = enabled && Boolean(env.WITHDRAW_SIGNER_KEY?.trim());
  const relayEnabled = withdrawSigningEnabled && Boolean(env.RELAYER_ETH_KEY?.trim()) && Boolean(env.BASE_RELAYER);
  const cctpEnabled = enabled && cctpRouterAddress !== null;
  const unifiedDepositEnabled = enabled && depositRouterAddress !== null && unifiedDepositRails.length > 0;

  return {
    enabled,
    chainId,
    rpcUrl,
    rpcUrls,
    usdcAddress,
    vaultAddress,
    sweeperInitCodeHash,
    signerAddress,
    explorerUrl,
    confirmationTag,
    withdrawSigningEnabled,
    relayEnabled,
    cctpRouterAddress,
    cctpTokenMessengerAddress,
    cctpMessageTransmitterAddress,
    cctpIrisApiUrl,
    cctpEnabled,
    depositRouterAddress,
    depositSweeperInitCodeHash,
    unifiedDepositRails,
    unifiedDepositEnabled,
  };
}

/** 转发面入口安全余额阈值：缺省 10,000 纳美元，且绝不低于当前生效的最低完整执行 Gas。 */
export function minBalanceNanos(env: Env, floorNanos: number = GAS_FLOOR_NANOS): number {
  const configured = Number(env.MIN_BALANCE_NANOS);
  const threshold = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_MIN_BALANCE_NANOS;
  return Math.max(threshold, floorNanos);
}

export function signatureWindowSeconds(env: Env): number {
  return Number(env.SIGNATURE_WINDOW_SECONDS);
}

/** 亲和有效期。缺省 7 天：一个线程活得比一次会话长，但没人指望它活过一周。 */
export function affinityTtlSeconds(env: Env): number {
  const ttl = Number(env.AFFINITY_TTL_SECONDS);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : 604_800;
}

function parseAddressList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** 这个地址能不能往公共池里放上游。 */
export function canOwnPool(env: Env, address: string): boolean {
  return parseAddressList(env.POOL_ADMIN_ADDRESSES).includes(address);
}

/** 这个地址能不能发起「提取站点实收 Gas 费」。 */
export function canWithdrawGas(env: Env, address: string): boolean {
  return parseAddressList(env.GAS_TREASURY_ADDRESSES).includes(address);
}
