import type { CatalogAsk, CatalogModel, ModelCatalog, PublicMarket } from '../types';
import { catalogModels, catalogProviders, type ProviderView } from './model-catalog';

/**
 * P2P 市场盘口的纯逻辑：每条模型的卖单深度（Order Book）、最低卖价、相对官方折扣、
 * 以及与买方 BUY LIMIT / 信任白名单的实时撮合判定。
 *
 * 放在纯函数模块里，便于直接做单测（`tests/market-web.test.ts`），页面组件只负责渲染与交互。
 */

export type MarketAskEntry = {
  provider: ProviderView;
  price_rate_bps: number;
  source: 'listed' | 'pool' | 'owned';
  /** 当前账户下这条卖单能否立即被撮合：自有恒可成交；他人/公共池需要信任主机且 <= BUY LIMIT。 */
  matchable: boolean;
  /** 不能成交的原因：未信任主机 或 超出 BUY LIMIT。 */
  blocked_by: 'untrusted' | 'buy_limit' | null;
};

export type MarketMatchStatus =
  | 'owned'
  | 'matched'
  | 'limit_blocked'
  | 'untrusted'
  | 'none';

export type MarketTickerRow = {
  model: CatalogModel;
  /** 所有卖单按 price_rate_bps 升序排列（最低卖价在最前）；自有上游排在同价前方便识别。 */
  asks: MarketAskEntry[];
  /** 仅含全站可交易卖单（他人挂牌 + 公共池），用于展示真实市场报价。 */
  marketAsks: MarketAskEntry[];
  /** 全站最低卖价倍率（基点）；若只有自有私有上游则为 null。 */
  bestAskBps: number | null;
  /** 信任主机范围内的最低卖价倍率（基点）。 */
  bestTrustedAskBps: number | null;
  /** 买方为该模型设置的 BUY LIMIT 倍率（基点）；null = 未设限（接受任意 ≤100% 卖单）。 */
  buyLimitBps: number | null;
  /** 当前账户下的撮合状态。 */
  status: MarketMatchStatus;
  /** 相对官方指导价的最大折扣百分比（0..99.99，例如 8000 bps -> 20）。 */
  discountPct: number;
  /** 近 30 天全站成交金额（纳美元）。 */
  volumeNanos: number;
};

export type MarketSummary = {
  totalModels: number;
  discountedModels: number;
  totalAsks: number;
  activeProviders: number;
  activeBuyLimits: number;
  bestDiscountPct: number;
};

export type MarketSortKey = 'volume' | 'discount' | 'asks' | 'price' | 'name';

/** 把基点格式化为紧凑的百分比（例如 8000 -> "80%", 8250 -> "82.5%", 10000 -> "100%"）。 */
export function formatBpsPercent(bps: number): string {
  const pct = bps / 100;
  if (Number.isInteger(pct)) return `${pct}%`;
  return `${pct.toFixed(2).replace(/\.?0+$/, '')}%`;
}

/** 计算相对官方价的折扣百分比（10000 bps -> 0，8000 bps -> 20）。 */
export function discountPercentOf(bps: number | null): number {
  if (bps === null || bps >= 10_000) return 0;
  return Math.round(((10_000 - bps) / 100) * 100) / 100;
}

/** 格式化折扣标签（例如 20 -> "-20%"，12.5 -> "-12.5%"，0 -> "0%"）。 */
export function formatDiscount(bps: number | null): string {
  const pct = discountPercentOf(bps);
  if (pct <= 0) return '0%';
  return `-${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/\.?0+$/, '')}%`;
}

/** 把用户输入的百分比（如 "80" / "75.5"）解析为整数基点（1..10000）；非法返回 null。 */
export function parsePercentToBps(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  const bps = Math.round(num * 100);
  if (bps < 1 || bps > 10_000) return null;
  return bps;
}

/** 按基点折算纳美元单价（与后端 applyBps 同一公式）。 */
export function applyRateBps(nanos: number, bps: number): number {
  return Math.round((nanos * bps) / 10_000);
}

/** 合并一条模型的卖单：把全站卖单与自有卖单拼起来并做撮合判定。 */
function asksOfModel(
  model: CatalogModel,
  siteAsks: readonly CatalogAsk[],
  mineAsks: readonly CatalogAsk[],
  byId: ReadonlyMap<string, ProviderView>,
  buyLimitBps: number | null,
): MarketAskEntry[] {
  const merged = new Map<string, CatalogAsk>();
  for (const ask of siteAsks) merged.set(ask.provider_id, ask);
  for (const ask of mineAsks) {
    if (!merged.has(ask.provider_id)) merged.set(ask.provider_id, ask);
  }
  // 兜底：旧夹具只有 providers 没有 asks 时按 10000 bps 补齐。
  for (const providerId of model.providers) {
    if (merged.has(providerId)) continue;
    const provider = byId.get(providerId);
    if (!provider) continue;
    merged.set(providerId, {
      provider_id: providerId,
      price_rate_bps: 10_000,
      source: provider.mine ? 'owned' : provider.scope === 'pool' ? 'pool' : 'listed',
    });
  }

  const entries: MarketAskEntry[] = [];
  for (const ask of merged.values()) {
    const provider = byId.get(ask.provider_id);
    if (!provider || provider.enabled === 0) continue;
    let matchable = true;
    let blockedBy: 'untrusted' | 'buy_limit' | null = null;
    if (!provider.mine) {
      if (!provider.trusted) {
        matchable = false;
        blockedBy = 'untrusted';
      } else if (buyLimitBps !== null && ask.price_rate_bps > buyLimitBps) {
        matchable = false;
        blockedBy = 'buy_limit';
      }
    }
    entries.push({
      provider,
      price_rate_bps: ask.price_rate_bps,
      source: provider.mine && ask.source !== 'listed' ? 'owned' : ask.source,
      matchable,
      blocked_by: blockedBy,
    });
  }

  return entries.sort((a, b) => {
    if (a.price_rate_bps !== b.price_rate_bps) return a.price_rate_bps - b.price_rate_bps;
    if (a.matchable !== b.matchable) return a.matchable ? -1 : 1;
    return a.provider.host.localeCompare(b.provider.host);
  });
}

/** 从签名后的 ModelCatalog 构建完整的市场盘口行与汇总指标。 */
export function buildMarketBoard(catalog: ModelCatalog | undefined): {
  rows: MarketTickerRow[];
  summary: MarketSummary;
  providers: ProviderView[];
} {
  if (!catalog) {
    return {
      rows: [],
      summary: {
        totalModels: 0,
        discountedModels: 0,
        totalAsks: 0,
        activeProviders: 0,
        activeBuyLimits: 0,
        bestDiscountPct: 0,
      },
      providers: [],
    };
  }

  const providers = catalogProviders(catalog);
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const models = catalogModels(catalog);
  const siteModelById = new Map(catalog.site.models.map((item) => [item.id, item]));
  const mineModelById = new Map(catalog.mine.models.map((item) => [item.id, item]));
  const limitByModel = new Map((catalog.mine.buy_limits ?? []).map((item) => [item.model, item.max_rate_bps]));

  const rows: MarketTickerRow[] = models.map((model) => {
    const buyLimitBps = limitByModel.get(model.id) ?? null;
    const siteAsks = siteModelById.get(model.id)?.asks ?? [];
    const mineAsks = mineModelById.get(model.id)?.asks ?? [];
    const asks = asksOfModel(model, siteAsks, mineAsks, byId, buyLimitBps);
    const marketAsks = asks.filter((entry) => entry.source !== 'owned' || !entry.provider.mine);
    const bestAskBps = marketAsks.length > 0 ? marketAsks[0].price_rate_bps : null;
    const trustedMarket = marketAsks.filter((entry) => entry.provider.trusted);
    const bestTrustedAskBps = trustedMarket.length > 0 ? trustedMarket[0].price_rate_bps : null;

    let status: MarketMatchStatus = 'none';
    if (asks.some((entry) => entry.provider.mine)) {
      status = 'owned';
    } else if (marketAsks.some((entry) => entry.matchable)) {
      status = 'matched';
    } else if (trustedMarket.length > 0 && buyLimitBps !== null) {
      status = 'limit_blocked';
    } else if (marketAsks.length > 0) {
      status = 'untrusted';
    }

    return {
      model,
      asks,
      marketAsks,
      bestAskBps,
      bestTrustedAskBps,
      buyLimitBps,
      status,
      discountPct: discountPercentOf(bestAskBps),
      volumeNanos: model.volume_nanos ?? 0,
    };
  });

  const activeProviderIds = new Set<string>();
  let totalAsks = 0;
  let discountedModels = 0;
  let bestDiscountPct = 0;
  for (const row of rows) {
    totalAsks += row.marketAsks.length;
    if (row.discountPct > 0) discountedModels += 1;
    if (row.discountPct > bestDiscountPct) bestDiscountPct = row.discountPct;
    for (const ask of row.marketAsks) activeProviderIds.add(ask.provider.id);
  }

  return {
    rows,
    providers,
    summary: {
      totalModels: rows.length,
      discountedModels,
      totalAsks,
      activeProviders: activeProviderIds.size,
      activeBuyLimits: limitByModel.size,
      bestDiscountPct,
    },
  };
}

/** 首页用的公开行情列表：默认按近 30 天成交金额降序展示热门模型，同成交额时按折扣、官方价与卖单数兜底。 */
export function buildPublicHighlights(market: PublicMarket | undefined, limit = 8): Array<{
  model: CatalogModel;
  bestAskBps: number;
  askCount: number;
  discountPct: number;
  volumeNanos: number;
  hosts: string[];
}> {
  if (!market) return [];
  const hostById = new Map(market.providers.map((provider) => [provider.id, provider.host]));
  return market.models
    .map((model) => {
      const asks = model.asks ?? [];
      const bestAskBps = model.best_ask_bps ?? asks[0]?.price_rate_bps ?? 10_000;
      const hosts = [...new Set(asks.map((ask) => hostById.get(ask.provider_id)).filter((h): h is string => Boolean(h)))];
      return {
        model,
        bestAskBps,
        askCount: asks.length || model.providers.length,
        discountPct: discountPercentOf(bestAskBps),
        volumeNanos: model.volume_nanos ?? 0,
        hosts,
      };
    })
    .sort((a, b) => {
      if (a.volumeNanos !== b.volumeNanos) return b.volumeNanos - a.volumeNanos;
      if (a.discountPct !== b.discountPct) return b.discountPct - a.discountPct;
      const aHasOfficial = a.model.official !== null ? 1 : 0;
      const bHasOfficial = b.model.official !== null ? 1 : 0;
      if (aHasOfficial !== bHasOfficial) return bHasOfficial - aHasOfficial;
      if (a.askCount !== b.askCount) return b.askCount - a.askCount;
      return a.model.id.localeCompare(b.model.id);
    })
    .slice(0, limit);
}

/** 盘口排序：默认按成交金额降序，也支持按折扣最大、卖单最多、输出单价最低、或名称字母序。 */
export function sortMarketRows(rows: readonly MarketTickerRow[], sortBy: MarketSortKey): MarketTickerRow[] {
  return [...rows].sort((a, b) => {
    if (sortBy === 'volume') {
      if (a.volumeNanos !== b.volumeNanos) return b.volumeNanos - a.volumeNanos;
      if (a.discountPct !== b.discountPct) return b.discountPct - a.discountPct;
      if (a.marketAsks.length !== b.marketAsks.length) return b.marketAsks.length - a.marketAsks.length;
      const aHasPrice = a.model.official !== null ? 1 : 0;
      const bHasPrice = b.model.official !== null ? 1 : 0;
      if (aHasPrice !== bHasPrice) return bHasPrice - aHasPrice;
      return a.model.id.localeCompare(b.model.id);
    }
    if (sortBy === 'discount') {
      if (a.discountPct !== b.discountPct) return b.discountPct - a.discountPct;
      if (a.marketAsks.length !== b.marketAsks.length) return b.marketAsks.length - a.marketAsks.length;
      const aHasPrice = a.model.official !== null ? 1 : 0;
      const bHasPrice = b.model.official !== null ? 1 : 0;
      if (aHasPrice !== bHasPrice) return bHasPrice - aHasPrice;
      return a.model.id.localeCompare(b.model.id);
    }
    if (sortBy === 'asks') {
      if (a.asks.length !== b.asks.length) return b.asks.length - a.asks.length;
      if (a.discountPct !== b.discountPct) return b.discountPct - a.discountPct;
      return a.model.id.localeCompare(b.model.id);
    }
    if (sortBy === 'price') {
      const aPrice =
        a.model.official === null
          ? Number.POSITIVE_INFINITY
          : applyRateBps(a.model.official.output, a.bestAskBps ?? 10_000);
      const bPrice =
        b.model.official === null
          ? Number.POSITIVE_INFINITY
          : applyRateBps(b.model.official.output, b.bestAskBps ?? 10_000);
      if (aPrice !== bPrice) return aPrice - bPrice;
      return a.model.id.localeCompare(b.model.id);
    }
    return a.model.id.localeCompare(b.model.id);
  });
}
