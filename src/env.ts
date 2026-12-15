import { DEFAULT_MIN_BALANCE_NANOS, GAS_FLOOR_NANOS } from './gas';

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  /**
   * 请求级分析抄送目标（Workers Analytics Engine，对应 cloudflare.config.ts `norm_requests`）。
   * 设为可选以兼容单测与未启用 AE 的自部署环境。
   */
  AE?: AnalyticsEngineDataset;
  /**
   * Analytics SQL 只读查询绑定（对应 `analyticsSql()`）。
   * 自动限定为当前 Worker 所属账户，无需 API Token；设为可选以兼容单测与未启用的自部署环境。
   */
  ANALYTICS_SQL?: AnalyticsSQLBinding;
  /**
   * 全站级边缘限速（Cloudflare 原生 Rate Limiting Binding，`SITE_RATE_LIMITER`）。
   * 设为可选以兼容单测与未配置限流器的自部署环境。
   */
  SITE_RATE_LIMITER?: RateLimit;
  /**
   * 零余额账户「自转自免费垫付 Gas」的全站速率上限（`GAS_FRONT_LIMITER`）。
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
  /** 32 字节 base64url，只由 Secret 写入，不进仓库、不进 D1。 */
  NORM_MASTER_KEY: string;

  // ── 独立链上 USDC 结算服务（BaseVault） ──────────────────────────────────
  /** BaseVault 服务基址（例如 https://norm-vault.ntnl.io）；留空时链上通道优雅降级为未激活。 */
  BASEVAULT_URL?: string;
  /** 调用 BaseVault 鉴权端点的 Bearer Token，只由 Worker Secret 写入，不进仓库。 */
  BASEVAULT_API_KEY?: string;
  /** 有权发起「提取站点实收 Gas 费」的 Norm 地址清单（逗号分隔）。 */
  GAS_TREASURY_ADDRESSES?: string;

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

export type BaseVaultClientConfig = {
  /** BaseVault URL 已合法配置（可读取公开验资与通道目录）。 */
  enabled: boolean;
  /** 已同时配置 BASEVAULT_URL 与 BASEVAULT_API_KEY（可执行账户级充提与中继唤醒）。 */
  authed: boolean;
  baseUrl: string | null;
  apiKey: string | null;
};

/** 解析独立 BaseVault 结算服务配置；URL 或 API Key 缺失时平稳降级而非崩溃。 */
export function baseVaultConfig(env: Env): BaseVaultClientConfig {
  const rawUrl = (env.BASEVAULT_URL ?? '').trim();
  let baseUrl: string | null = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        baseUrl = rawUrl.replace(/\/+$/, '');
      }
    } catch {
      baseUrl = null;
    }
  }
  const rawKey = (env.BASEVAULT_API_KEY ?? '').trim();
  const apiKey = rawKey.length > 0 ? rawKey : null;
  return {
    enabled: baseUrl !== null,
    authed: baseUrl !== null && apiKey !== null,
    baseUrl,
    apiKey,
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
