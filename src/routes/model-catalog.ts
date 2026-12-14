import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import type { Principal } from '../auth';
import { hostOf } from '../base-urls';
import { CATALOG, CATALOG_SHA256 } from '../catalog';
import { nowSeconds } from '../ids';
import {
  declaredModelsFor,
  mergeCatalog,
  parseModalitiesText,
  type CatalogEntry,
  type CatalogItem,
  type CatalogModelRow,
} from '../models';
import { MAX_PRICE_RATE_BPS } from '../pricing';
import { loadModelVolumes } from './analytics';
import type { Protocol } from '../protocols';
import {
  listBuyLimits,
  listModelsOfProviders,
  listOwnedProviders,
  listTrustedHosts,
  siteProviders,
  type BuyLimitRow,
  type ProviderModelRow,
  type ProviderRow,
  type ProviderScope,
} from '../store';

/**
 * 模型目录与市场行情：`GET /api/v1/models`（签名）与 `GET /api/v1/market`（公开）。
 *
 * 响应切成两片：
 *   - `site`：**全站一致**。站点现在能替任何人跑哪些型号、每条卖单的挂牌倍率（`asks`）与
 *     最低卖价（`best_ask_bps`）——查询里没有调用者地址，谁读都是同一份，可以公开缓存、
 *     在首页与市场盘口页匿名预览。
 *   - `mine`：**这个账户独有**。自己名下的每条上游、它们的清单、自己的信任主机白名单，
 *     以及每个型号的买方限价（`buy_limits`）。
 *
 * **纯读**：只读 `provider_models` 与 `user_buy_limits`，不探测上游、不写库、不扣费。
 */
export type SiteProvider = {
  id: string;
  base_url: string;
  host: string;
  protocol: Protocol;
  /** pool = 站点的兜底产能；private = 别家（公开上架了型号）的那一条。 */
  scope: ProviderScope;
  /** 它在「全站」这一片里露出来的型号数（表里的行 + 池子协议自带的型号表）。 */
  count: number;
  /** 其中标了公开上架的几个。 */
  public_models: number;
  /** 上一次「拉取」的时刻；0 = 从没拉过。 */
  models_fetched_at: number;
};

export type OwnedProvider = Omit<SiteProvider, 'count'> & {
  /** 上游备注名仅对持有者本人可见（隐私字段，不出现在全站切片与公开盘口中）。 */
  label: string | null;
  /** 1 = 启用中。0 的那条不贡献任何模型行——禁用意味着「不参与选址」。 */
  enabled: number;
  /** 它的清单里几个型号（表里的行 + 协议自带的型号表）。 */
  count: number;
};

type CatalogContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

export const modelCatalogRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

export function catalogMeta() {
  return {
    version: CATALOG.version,
    updated_at: CATALOG.updated_at,
    sha256: CATALOG_SHA256,
    count: CATALOG.models.length,
  };
}

export type VolumeCacheOpts = {
  cacheOrigin?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
};

/** 从 Hono Context 安全提取边缘缓存选项（单测无 ExecutionContext 时优雅跳过 waitUntil）。 */
export function volumeCacheOptsFor(c: { req: { url: string }; executionCtx: { waitUntil(promise: Promise<unknown>): void } }): VolumeCacheOpts {
  let origin: string | undefined;
  try {
    origin = new URL(c.req.url).origin;
  } catch {
    origin = undefined;
  }
  return {
    cacheOrigin: origin,
    waitUntil: (promise) => {
      try {
        c.executionCtx.waitUntil(promise);
      } catch {
        // 单测环境无 ExecutionContext，忽略异步写缓存注册。
      }
    },
  };
}

/** 为模型行附带近 30 天成交金额，并按成交金额降序、同额按模型名升序排列。 */
function attachVolumes(
  models: readonly CatalogModelRow[],
  volumes: ReadonlyMap<string, number>,
): CatalogModelRow[] {
  return models
    .map((model) => ({
      ...model,
      volume_nanos: volumes.get(model.id) ?? 0,
    }))
    .sort((a, b) => b.volume_nanos - a.volume_nanos || a.id.localeCompare(b.id));
}

modelCatalogRoutes.get('/', async (c: CatalogContext) => {
  const address = c.get('principal').address;
  const [volumes, siteRaw, mineRaw] = await Promise.all([
    loadModelVolumes(c.env, volumeCacheOptsFor(c)),
    siteCatalogRaw(c.env),
    ownedCatalogRaw(c.env, address),
  ]);
  return c.json({
    fetched_at: nowSeconds(),
    // 模态可能是资料补的、价格来自资料：版本与摘要一起回，页面才说得清「这行字是哪一版」。
    catalog: catalogMeta(),
    site: { ...siteRaw, models: attachVolumes(siteRaw.models, volumes) },
    mine: { ...mineRaw, models: attachVolumes(mineRaw.models, volumes) },
  });
});

async function siteCatalogRaw(
  env: Env,
): Promise<{ providers: SiteProvider[]; models: CatalogModelRow[] }> {
  const providers = await siteProviders(env);
  const rows = await listModelsOfProviders(
    env,
    providers.map((provider) => provider.id),
  );
  const catalogs: SiteProvider[] = [];
  const entries: CatalogEntry[] = [];
  for (const provider of providers) {
    const items = siteItemsOf(provider, rows.get(provider.id) ?? []);
    catalogs.push(siteProviderRow(provider, items.length));
    if (items.length > 0) entries.push({ provider_id: provider.id, protocol: provider.protocol, items });
  }
  return { providers: catalogs, models: mergeCatalog(entries) };
}

/**
 * 全站那片切片：站点能替任何人跑的型号与逐条卖单报价，并附带近 30 天成交金额。
 *
 * 别家的上游只露它标了公开的那几行（带卖家设定的 `price_rate_bps`），也不替它补协议自带的
 * 型号表——公开是**逐型号**的承诺。池子上游默认按官方价（10000 bps）兜底，若某行单独标了
 * 公开折扣倍率，则按该行的倍率挂牌。
 */
export async function siteCatalog(
  env: Env,
  opts?: VolumeCacheOpts,
): Promise<{ providers: SiteProvider[]; models: CatalogModelRow[] }> {
  const [volumes, raw] = await Promise.all([loadModelVolumes(env, opts), siteCatalogRaw(env)]);
  return {
    providers: raw.providers,
    models: attachVolumes(raw.models, volumes),
  };
}

/**
 * 「我的」那片切片：自己名下的每条上游与它们合起来的那张表，外加自己的白名单与 BUY LIMIT。
 */
async function ownedCatalogRaw(
  env: Env,
  address: string,
): Promise<{
  providers: OwnedProvider[];
  models: CatalogModelRow[];
  trusted_hosts: string[];
  buy_limits: BuyLimitRow[];
}> {
  const providers = await listOwnedProviders(env, address);
  const rows = await listModelsOfProviders(
    env,
    providers.map((provider) => provider.id),
  );
  const catalogs: OwnedProvider[] = [];
  const entries: CatalogEntry[] = [];
  for (const provider of providers) {
    // 自己的上游全部型号都露：私有型号也是自己的，没有「公开」这一说。
    const items: CatalogItem[] = [
      ...itemsOf(rows.get(provider.id) ?? [], () => ({
        price_rate_bps: MAX_PRICE_RATE_BPS,
        source: 'owned' as const,
      })),
      ...declaredModelsFor(provider.protocol).map((item) => ({
        ...item,
        price_rate_bps: MAX_PRICE_RATE_BPS,
        source: 'owned' as const,
      })),
    ];
    catalogs.push({ ...siteProviderRow(provider, items.length), label: provider.label, enabled: provider.enabled });
    if (provider.enabled === 1 && items.length > 0) {
      entries.push({ provider_id: provider.id, protocol: provider.protocol, items });
    }
  }
  const [trustedHosts, buyLimits] = await Promise.all([
    listTrustedHosts(env, address),
    listBuyLimits(env, address),
  ]);
  return {
    providers: catalogs,
    models: mergeCatalog(entries),
    trusted_hosts: trustedHosts.map((row) => row.host),
    buy_limits: buyLimits,
  };
}

/** 站点切片里一条上游贡献的型号与卖单报价：池子全部露，别家上架只露公开行。 */
function siteItemsOf(provider: ProviderRow, rows: readonly ProviderModelRow[]): CatalogItem[] {
  if (provider.scope === 'pool') {
    return [
      ...itemsOf(rows, (row) => ({
        price_rate_bps: row.is_public === 1 ? row.price_rate_bps : MAX_PRICE_RATE_BPS,
        source: row.is_public === 1 ? ('listed' as const) : ('pool' as const),
      })),
      ...declaredModelsFor(provider.protocol).map((item) => ({
        ...item,
        price_rate_bps: MAX_PRICE_RATE_BPS,
        source: 'pool' as const,
      })),
    ];
  }
  return itemsOf(
    rows.filter((row) => row.is_public === 1),
    (row) => ({ price_rate_bps: row.price_rate_bps, source: 'listed' as const }),
  );
}

/** 清单里的行 → 型号项（带上模态与报价）。 */
function itemsOf(
  rows: readonly ProviderModelRow[],
  askOf: (row: ProviderModelRow) => { price_rate_bps: number; source: 'listed' | 'pool' | 'owned' },
): CatalogItem[] {
  return rows.map((row) => {
    const modalities = parseModalitiesText(row.modalities);
    const ask = askOf(row);
    return modalities === undefined ? { id: row.model, ...ask } : { id: row.model, modalities, ...ask };
  });
}

function siteProviderRow(provider: ProviderRow & { public_models: number }, count: number): SiteProvider {
  return {
    id: provider.id,
    base_url: provider.base_url,
    host: hostOf(provider.base_url),
    protocol: provider.protocol,
    scope: provider.scope,
    count,
    public_models: provider.public_models,
    models_fetched_at: provider.models_fetched_at,
  };
}
