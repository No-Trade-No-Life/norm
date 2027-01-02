/**
 * 构建期 SEO / GEO 事实快照：所有数字、型号、协议、Gas 单价与链上合约地址
 * 均直接从源码（`catalog/models.json`、`src/gas.ts`、`src/pricing.ts`、
 * `src/protocols.ts`、`src/deepseek.ts`、`cloudflare.config.ts`）派生，避免文档漂移。
 *
 * 严格保持纯函数与确定性排序，确保不同平台 `pnpm build && pnpm attest` 逐字节一致。
 */
import {
  CATALOG,
  CATALOG_SHA256,
  isTokenPrice,
  isUnitPrice,
  type CatalogEntry,
} from '../../src/catalog';
import {
  DEEPSEEK_PEAK_WEEKDAYS,
  DEEPSEEK_PEAK_WINDOWS_UTC,
  DEEPSEEK_SEARCH_CALL_NANOS,
  DEEPSEEK_TARIFFS,
} from '../../src/deepseek';
import {
  D1_ROW_WRITES,
  DEFAULT_MIN_BALANCE_NANOS,
  GAS_AFFINITY_UPSERT_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_ENTRY_BASE_NANOS,
  GAS_FLOOR_NANOS,
  GAS_FORWARD_BASE_NANOS,
  GAS_MARGIN_BPS,
  GAS_SCHEDULE,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
} from '../../src/gas';
import { AUDIO_RATES, IMAGE_RATES, VIDEO_RATES, MAX_PRICE_RATE_BPS, type AudioRate, type ImageRate, type VideoRate } from '../../src/pricing';
import { DIALECTS, PROTOCOL_SCHEMAS, type ProtocolSchema } from '../../src/protocols';
import { vendorOf } from '../../src/vendors';

export const SITE_URL = 'https://norm.ntnl.io';
export const ORG_URL = 'https://www.ntnl.io/';
export const REPO_URL = 'https://github.com/No-Trade-No-Life/norm';
export const ORG_GITHUB_URL = 'https://github.com/No-Trade-No-Life';
export const OG_IMAGE_URL = `${SITE_URL}/og-card.png`;
export const LOGO_URL = `${SITE_URL}/normai.svg`;

/**
 * IndexNow 站点所有权校验 Key（公开声明文件位于 `/${INDEXNOW_KEY}.txt`，非秘密）。
 * 部署后通过 `POST https://api.indexnow.org/indexnow` 主动通知 Bing / Yandex 等引擎索引。
 */
export const INDEXNOW_KEY = '7e4a9c2b8f1d4e60a3c5b9d2e7f4186a';

export type PageMeta = {
  path: string;
  priority: string;
  changefreq: 'daily' | 'weekly' | 'monthly';
  lang: 'en' | 'zh-CN';
};

export const CANONICAL_PAGES: readonly PageMeta[] = [
  { path: '/', priority: '1.0', changefreq: 'daily', lang: 'en' },
  { path: '/zh/', priority: '0.95', changefreq: 'daily', lang: 'zh-CN' },
  { path: '/use-cases/', priority: '0.95', changefreq: 'weekly', lang: 'en' },
  { path: '/use-cases/claude-code-copilot/', priority: '0.9', changefreq: 'weekly', lang: 'en' },
  { path: '/use-cases/agent-spend-cap/', priority: '0.9', changefreq: 'weekly', lang: 'en' },
  { path: '/compare/', priority: '0.9', changefreq: 'weekly', lang: 'en' },
  { path: '/models/', priority: '0.9', changefreq: 'daily', lang: 'en' },
  { path: '/pricing/', priority: '0.9', changefreq: 'weekly', lang: 'en' },
  { path: '/docs/', priority: '0.9', changefreq: 'weekly', lang: 'en' },
  { path: '/security/', priority: '0.85', changefreq: 'weekly', lang: 'en' },
];

export type WranglerFacts = {
  minBalanceNanos: number;
  signatureWindowSeconds: number;
  affinityTtlSeconds: number;
  baseChainId: string;
  baseUsdcAddress: string;
  baseVaultUrl: string;
  baseVaultAddress: string;
  baseWithdrawSignerAddress: string;
  baseCctpRouterAddress: string;
  depositRouterAddress: string;
  depositEnabledRails: string[];
  explorerUrl: string;
};

export type VendorSummary = {
  slug: string;
  labelEn: string;
  labelZh: string;
  total: number;
  priced: number;
};

export type CatalogRow = {
  match: string;
  vendor: string;
  vendorLabelEn: string;
  billing: CatalogEntry['billing'];
  input: CatalogEntry['input'];
  output: CatalogEntry['output'];
  tokenPrice?: { input: string; cached: string; output: string };
  unitPrice?: { unit: 'second' | 'character'; amount: string };
  source: string;
  checkedAt: string;
  note?: string;
};

export type DeepSeekTierRow = {
  match: string;
  peakInputUsd: string;
  peakCachedUsd: string;
  peakOutputUsd: string;
  offPeakInputUsd: string;
  offPeakCachedUsd: string;
  offPeakOutputUsd: string;
};

export type SeoSnapshot = {
  siteUrl: string;
  repoUrl: string;
  orgUrl: string;
  ogImageUrl: string;
  logoUrl: string;
  indexNowKey: string;
  catalogVersion: number;
  catalogUpdatedAt: string;
  catalogSha256: string;
  catalogCount: number;
  pricedCount: number;
  tokenPricedCount: number;
  unitPricedCount: number;
  vendors: VendorSummary[];
  models: CatalogRow[];
  dialects: readonly string[];
  protocols: readonly ProtocolSchema[];
  gas: {
    schedule: typeof GAS_SCHEDULE;
    d1Writes: typeof D1_ROW_WRITES;
    marginBps: number;
    entryBaseNanos: number;
    forwardBaseNanos: number;
    settleNanos: number;
    steadyPassthroughNanos: number;
    steadyStreamNanos: number;
    steadyBridgeNanos: number;
    steadyBridgeStreamNanos: number;
    marketTransferNanos: number;
    worstSingleAttemptNanos: number;
    floorNanos: number;
    minBalanceNanos: number;
    consumerTouchNanos: number;
    affinityUpsertNanos: number;
    tokenTransferNanos: number;
  };
  maxPriceRateBps: number;
  deepseek: {
    peakWindowsUtc: readonly string[];
    peakWeekdays: readonly number[];
    searchCallUsd: string;
    searchCallNanos: number;
    tariffs: DeepSeekTierRow[];
  };
  audioRates: readonly AudioRate[];
  imageRates: readonly ImageRate[];
  videoRates: readonly VideoRate[];
  wrangler: WranglerFacts;
};

const VENDOR_LABELS: Record<string, { en: string; zh: string }> = {
  openai: { en: 'OpenAI', zh: 'OpenAI' },
  anthropic: { en: 'Anthropic', zh: 'Anthropic' },
  google: { en: 'Google', zh: 'Google' },
  deepseek: { en: 'DeepSeek', zh: '深度求索（DeepSeek）' },
  alibaba: { en: 'Alibaba (Qwen)', zh: '阿里（Qwen）' },
  zhipu: { en: 'Zhipu AI (GLM)', zh: '智谱（GLM）' },
  moonshot: { en: 'Moonshot (Kimi)', zh: '月之暗面（Kimi）' },
  bytedance: { en: 'ByteDance (Doubao)', zh: '字节跳动（豆包）' },
  baidu: { en: 'Baidu (ERNIE)', zh: '百度（文心）' },
  tencent: { en: 'Tencent (Hunyuan)', zh: '腾讯（混元）' },
  minimax: { en: 'MiniMax', zh: 'MiniMax' },
  meta: { en: 'Meta (Llama)', zh: 'Meta（Llama）' },
  mistral: { en: 'Mistral AI', zh: 'Mistral AI' },
  xai: { en: 'xAI (Grok)', zh: 'xAI（Grok）' },
  perplexity: { en: 'Perplexity', zh: 'Perplexity' },
  xiaomi: { en: 'Xiaomi (MiMo)', zh: '小米（MiMo）' },
  stepfun: { en: 'StepFun', zh: '阶跃星辰' },
  meituan: { en: 'Meituan (LongCat)', zh: '美团（LongCat）' },
  ant: { en: 'Ant Ling (InclusionAI)', zh: '蚂蚁百灵（Ant Ling）' },
  pixverse: { en: 'PixVerse', zh: 'PixVerse' },
  sandai: { en: 'Sand.AI (MAGI)', zh: 'Sand.AI（MAGI）' },
  unknown: { en: 'Other / General', zh: '其他 / 通用' },
};

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 从 cloudflare.config.ts（亦兼容旧 wrangler.jsonc）读取 vars，使用正则提取键避免外部解析依赖。 */
export function parseWranglerFacts(configText: string): WranglerFacts {
  const readVar = (key: string, fallback = ''): string => {
    const match = configText.match(
      new RegExp(`(?:["']?${key}["']?\\s*:\\s*(?:bindings\\.text\\(\\s*)?["']([^"']*)["'])`),
    );
    return match ? match[1] : fallback;
  };
  const railsRaw = readVar('DEPOSIT_ENABLED_RAILS', 'evm-base-usdc,arb-usdc,op-usdc,polygon-usdc');
  return {
    minBalanceNanos: Number(readVar('MIN_BALANCE_NANOS', String(DEFAULT_MIN_BALANCE_NANOS))),
    signatureWindowSeconds: Number(readVar('SIGNATURE_WINDOW_SECONDS', '60')),
    affinityTtlSeconds: Number(readVar('AFFINITY_TTL_SECONDS', '604800')),
    baseChainId: readVar('BASE_CHAIN_ID', '8453'),
    baseUsdcAddress: readVar('BASE_USDC_ADDRESS', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    baseVaultUrl: readVar('BASEVAULT_URL', 'https://norm-vault.ntnl.io'),
    baseVaultAddress: readVar('BASE_VAULT_ADDRESS', 'See https://norm-vault.ntnl.io/api/v1/reserve'),
    baseWithdrawSignerAddress: readVar('BASE_WITHDRAW_SIGNER_ADDRESS', 'Live on-chain BaseVault.signer()'),
    baseCctpRouterAddress: readVar('BASE_CCTP_ROUTER_ADDRESS', 'See https://norm-vault.ntnl.io/api/v1/reserve'),
    depositRouterAddress: readVar('DEPOSIT_ROUTER_ADDRESS', 'See https://norm-vault.ntnl.io/api/v1/reserve'),
    depositEnabledRails: railsRaw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    explorerUrl: readVar('BASE_EXPLORER_URL', 'https://basescan.org'),
  };
}

/** 将整数纳美元格式化为干净的美元字符串（用于每 1M token 价目显示）。 */
export function formatNanosAsUsd(nanos: number): string {
  const usd = nanos / 1_000_000_000;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${Number(usd.toFixed(4))}`;
  return `$${Number(usd.toFixed(6))}`;
}

export function formatInt(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function buildSeoSnapshot(wranglerJsoncText: string): SeoSnapshot {
  const wrangler = parseWranglerFacts(wranglerJsoncText);

  const models: CatalogRow[] = CATALOG.models.map((entry) => {
    const vendor = vendorOf(entry.match);
    const label = VENDOR_LABELS[vendor] ?? { en: vendor, zh: vendor };
    const row: CatalogRow = {
      match: entry.match,
      vendor,
      vendorLabelEn: label.en,
      billing: entry.billing,
      input: entry.input,
      output: entry.output,
      source: entry.source,
      checkedAt: entry.checked_at,
      ...(entry.note ? { note: entry.note } : {}),
    };
    if (entry.price) {
      if (isTokenPrice(entry.price)) {
        row.tokenPrice = entry.price;
      } else if (isUnitPrice(entry.price)) {
        row.unitPrice = entry.price;
      }
    }
    return row;
  });

  const vendorCounts = new Map<string, { total: number; priced: number }>();
  let pricedCount = 0;
  let tokenPricedCount = 0;
  let unitPricedCount = 0;

  for (const row of models) {
    const hasPrice = row.tokenPrice !== undefined || row.unitPrice !== undefined;
    if (hasPrice) pricedCount += 1;
    if (row.tokenPrice) tokenPricedCount += 1;
    if (row.unitPrice) unitPricedCount += 1;
    const prev = vendorCounts.get(row.vendor) ?? { total: 0, priced: 0 };
    vendorCounts.set(row.vendor, {
      total: prev.total + 1,
      priced: prev.priced + (hasPrice ? 1 : 0),
    });
  }

  const vendors: VendorSummary[] = [...vendorCounts.entries()]
    .map(([slug, counts]) => {
      const label = VENDOR_LABELS[slug] ?? { en: slug, zh: slug };
      return {
        slug,
        labelEn: label.en,
        labelZh: label.zh,
        total: counts.total,
        priced: counts.priced,
      };
    })
    .sort((a, b) => {
      if (a.slug === 'unknown' && b.slug !== 'unknown') return 1;
      if (b.slug === 'unknown' && a.slug !== 'unknown') return -1;
      if (b.total !== a.total) return b.total - a.total;
      return asciiCompare(a.slug, b.slug);
    });

  const steadyPassthroughNanos =
    GAS_ENTRY_BASE_NANOS + GAS_FORWARD_BASE_NANOS + GAS_SETTLE_NANOS;
  const steadyStreamNanos = steadyPassthroughNanos + GAS_SCHEDULE.cpu_stream;
  const steadyBridgeNanos = steadyPassthroughNanos + GAS_SCHEDULE.cpu_bridge;
  const steadyBridgeStreamNanos =
    steadyPassthroughNanos + GAS_SCHEDULE.cpu_bridge + GAS_SCHEDULE.cpu_stream;
  const marketTransferNanos = steadyPassthroughNanos + GAS_TOKEN_TRANSFER_NANOS;
  const worstSingleAttemptNanos =
    steadyBridgeStreamNanos + GAS_CONSUMER_TOUCH_NANOS + GAS_AFFINITY_UPSERT_NANOS;

  const deepseekTariffs: DeepSeekTierRow[] = DEEPSEEK_TARIFFS.map((t) => ({
    match: t.match,
    peakInputUsd: formatNanosAsUsd(t.peak.input),
    peakCachedUsd: formatNanosAsUsd(t.peak.cached),
    peakOutputUsd: formatNanosAsUsd(t.peak.output),
    offPeakInputUsd: formatNanosAsUsd((t.off_peak ?? t.peak).input),
    offPeakCachedUsd: formatNanosAsUsd((t.off_peak ?? t.peak).cached),
    offPeakOutputUsd: formatNanosAsUsd((t.off_peak ?? t.peak).output),
  }));

  return {
    siteUrl: SITE_URL,
    repoUrl: REPO_URL,
    orgUrl: ORG_URL,
    ogImageUrl: OG_IMAGE_URL,
    logoUrl: LOGO_URL,
    indexNowKey: INDEXNOW_KEY,
    catalogVersion: CATALOG.version,
    catalogUpdatedAt: CATALOG.updated_at,
    catalogSha256: CATALOG_SHA256,
    catalogCount: models.length,
    pricedCount,
    tokenPricedCount,
    unitPricedCount,
    vendors,
    models,
    dialects: DIALECTS,
    protocols: PROTOCOL_SCHEMAS,
    gas: {
      schedule: GAS_SCHEDULE,
      d1Writes: D1_ROW_WRITES,
      marginBps: GAS_MARGIN_BPS,
      entryBaseNanos: GAS_ENTRY_BASE_NANOS,
      forwardBaseNanos: GAS_FORWARD_BASE_NANOS,
      settleNanos: GAS_SETTLE_NANOS,
      steadyPassthroughNanos,
      steadyStreamNanos,
      steadyBridgeNanos,
      steadyBridgeStreamNanos,
      marketTransferNanos,
      worstSingleAttemptNanos,
      floorNanos: GAS_FLOOR_NANOS,
      minBalanceNanos: wrangler.minBalanceNanos,
      consumerTouchNanos: GAS_CONSUMER_TOUCH_NANOS,
      affinityUpsertNanos: GAS_AFFINITY_UPSERT_NANOS,
      tokenTransferNanos: GAS_TOKEN_TRANSFER_NANOS,
    },
    maxPriceRateBps: MAX_PRICE_RATE_BPS,
    deepseek: {
      peakWindowsUtc: DEEPSEEK_PEAK_WINDOWS_UTC,
      peakWeekdays: DEEPSEEK_PEAK_WEEKDAYS,
      searchCallUsd: formatNanosAsUsd(DEEPSEEK_SEARCH_CALL_NANOS),
      searchCallNanos: DEEPSEEK_SEARCH_CALL_NANOS,
      tariffs: deepseekTariffs,
    },
    audioRates: AUDIO_RATES,
    imageRates: IMAGE_RATES,
    videoRates: VIDEO_RATES,
    wrangler,
  };
}
