import { shortKey } from './format';
import { catalogProviders } from './model-catalog';
import type { ModelCatalog, Protocol } from '../types';

/** 精确锁定上游的请求头，与服务端 `src/routing.ts` 保持同名。 */
export const PINNED_PROVIDER_HEADER = 'X-Norm-Provider-Id';

/**
 * 构造可选的上游锁定请求头。
 * 空串或纯空白返回空对象（走 Norm 默认比价 / 亲和路由）。
 */
export function pinnedProviderHeaders(providerId: string | null | undefined): Record<string, string> {
  const trimmed = (providerId ?? '').trim();
  return trimmed ? { [PINNED_PROVIDER_HEADER]: trimmed } : {};
}

export type UpstreamOption = {
  id: string;
  host: string;
  protocol: Protocol;
  label: string | null;
  mine: boolean;
  isPublic: boolean;
  priceRateBps: number | null;
  /** true = 目录明确记录该上游提供当前所选模型；false = 目录未收录此模型，回退列出全部可用上游。 */
  servesModel: boolean;
};

export type CandidateUpstreamsResult = {
  items: UpstreamOption[];
  matchedModel: boolean;
};

/** 把倍率基点（10000 = 100%）格式化为紧凑百分比文本。 */
export function formatUpstreamRatePct(bps: number): string {
  const pct = bps / 100;
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
}

/** 选择器触发器上的紧凑展示名：优先展示自有备注，再附主机与短 ID 以区分同主机多条上游。 */
export function formatUpstreamTriggerLabel(option: UpstreamOption): string {
  const primary = option.label ? `${option.label} · ${option.host}` : option.host;
  return `${primary} (${shortKey(option.id)})`;
}

/**
 * 从双片模型目录里挑出可供在线测试指定的上游列表。
 *
 * 规则：
 * 1. 只收已启用且受信任（自有或命中白名单）的上游，并按可选协议过滤。
 * 2. 若指定了 `model`，同时扫描 `site.models`（公开卖单与挂牌倍率）和 `mine.models`
 *    （自有私有/公开上游），取并集，避免同型号公开上架时漏掉自己的私有上游。
 * 3. 若当前 `model` 有明确匹配上游，仅列出这些匹配上游（自有优先，市场按低价优先）；
 *    若当前 `model` 为空或在目录中无记录（例如用户手填新型号），回退列出全部可用上游方便测试。
 */
export function candidateUpstreams(
  catalog: ModelCatalog | undefined,
  opts: { model?: string; protocols?: readonly Protocol[] } = {},
): CandidateUpstreamsResult {
  if (!catalog) return { items: [], matchedModel: false };

  const wantedProtocols = opts.protocols ? new Set<string>(opts.protocols) : null;
  const usable = new Map(
    catalogProviders(catalog)
      .filter((provider) => provider.enabled === 1 && provider.trusted)
      .filter((provider) => wantedProtocols === null || wantedProtocols.has(provider.protocol))
      .map((provider) => [provider.id, provider]),
  );

  const model = (opts.model ?? '').trim();
  const siteProviderIds = new Set<string>();
  const askRateByProvider = new Map<string, number>();
  const servingIds = new Set<string>();

  if (model !== '') {
    const siteModel = catalog.site.models.find((item) => item.id === model);
    if (siteModel) {
      for (const pid of siteModel.providers) {
        if (!usable.has(pid)) continue;
        siteProviderIds.add(pid);
        servingIds.add(pid);
      }
      for (const ask of siteModel.asks ?? []) {
        if (!usable.has(ask.provider_id)) continue;
        siteProviderIds.add(ask.provider_id);
        servingIds.add(ask.provider_id);
        askRateByProvider.set(ask.provider_id, ask.price_rate_bps);
      }
    }

    const mineModel = catalog.mine.models.find((item) => item.id === model);
    if (mineModel) {
      for (const pid of mineModel.providers) {
        if (usable.has(pid)) servingIds.add(pid);
      }
    }
  }

  if (servingIds.size > 0) {
    const items: UpstreamOption[] = [...servingIds].map((id) => {
      const provider = usable.get(id)!;
      const isPublic = siteProviderIds.has(id);
      return {
        id: provider.id,
        host: provider.host,
        protocol: provider.protocol,
        label: provider.label,
        mine: provider.mine,
        isPublic,
        priceRateBps: isPublic ? (askRateByProvider.get(id) ?? 10_000) : null,
        servesModel: true,
      };
    });
    return { items: sortUpstreamOptions(items), matchedModel: true };
  }

  const fallbackSiteIds = new Set(catalog.site.providers.map((provider) => provider.id));
  const items: UpstreamOption[] = [...usable.values()].map((provider) => ({
    id: provider.id,
    host: provider.host,
    protocol: provider.protocol,
    label: provider.label,
    mine: provider.mine,
    isPublic: fallbackSiteIds.has(provider.id),
    priceRateBps: null,
    servesModel: false,
  }));
  return { items: sortUpstreamOptions(items), matchedModel: false };
}

function sortUpstreamOptions(items: UpstreamOption[]): UpstreamOption[] {
  return items.sort((left, right) => {
    if (left.mine !== right.mine) return left.mine ? -1 : 1;
    if (!left.mine) {
      const leftRate = left.priceRateBps ?? Number.MAX_SAFE_INTEGER;
      const rightRate = right.priceRateBps ?? Number.MAX_SAFE_INTEGER;
      if (leftRate !== rightRate) return leftRate - rightRate;
    }
    const leftName = (left.label ?? left.host).toLowerCase();
    const rightName = (right.label ?? right.host).toLowerCase();
    const nameDiff = leftName.localeCompare(rightName);
    if (nameDiff !== 0) return nameDiff;
    return left.id.localeCompare(right.id);
  });
}
