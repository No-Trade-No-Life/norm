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
  type CatalogModelRow,
} from '../models';
import type { ModelInfo, Protocol } from '../protocols';
import {
  listModelsOfProviders,
  listOwnedProviders,
  listTrustedHosts,
  siteProviders,
  type ProviderModelRow,
  type ProviderRow,
  type ProviderScope,
} from '../store';

/**
 * 模型目录：`GET /api/v1/models`（签名）。响应切成两片。
 *
 *   - `site`：**全站一致**。站点现在能替任何人跑哪些型号——池子里的上游，加上别家公开
 *     上架了的型号。查询里没有调用者地址，谁读都是这一份，所以它可以被缓存、被对比、
 *     被截图：两个人看到的不一样才是 bug。
 *   - `mine`：**这个账户独有**。自己名下的每条上游、它们各自的清单、以及自己的信任主机
 *     白名单。只有这一片随账户变化。
 *
 * 为什么这么切：以前整份响应按「受信任的上游」过滤，新账户还没配白名单时整页是空的——
 * 于是「先信任，才看得见有什么」成了入场门槛。信任管的是**调用**，不是**看见**：
 * 先让人把全站目录看全、挑好，真的调不通时再告诉他「这个型号在信任范围外，去加白名单」
 * （见 `store.resolveProvider` 的 `model_untrusted`）。
 *
 * **纯读**：`provider_models` 里有什么就是什么。上游清单只在人按下「拉取」并勾选后
 * 才更新（`POST /api/v1/providers/:id/models/apply`），这条路径不去问上游、也不写库——
 * 「看一眼总表」不该顺手改变路由用的事实，更不该把一次页面刷新变成 N 次上游请求。
 *
 * 不扣费：读表不是一次生成（与数据面同一套理由）。
 */
type SiteProvider = {
  id: string;
  /** `null` = 这条上游没有标签；页面用 `host` 顶上。 */
  label: string | null;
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

type OwnedProvider = Omit<SiteProvider, 'count'> & {
  /** 1 = 启用中。0 的那条不贡献任何模型行——禁用意味着「不参与选址」。 */
  enabled: number;
  /** 它的清单里几个型号（表里的行 + 协议自带的型号表）。 */
  count: number;
};

type CatalogContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

export const modelCatalogRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

modelCatalogRoutes.get('/', async (c: CatalogContext) => {
  const address = c.get('principal').address;
  const site = await siteCatalog(c.env);
  const mine = await ownedCatalog(c.env, address);
  return c.json({
    fetched_at: nowSeconds(),
    // 模态可能是资料补的、价格来自资料：版本与摘要一起回，页面才说得清「这行字是哪一版」。
    catalog: {
      version: CATALOG.version,
      updated_at: CATALOG.updated_at,
      sha256: CATALOG_SHA256,
      count: CATALOG.models.length,
    },
    site,
    mine,
  });
});

/**
 * 全站那片切片：站点能替任何人跑的型号。
 *
 * 别家的上游只露它标了公开的那几行，也不替它补协议自带的型号表——那几行没有公开开关，
 * 摆出来就是承诺一个调不动的型号。公开是**逐型号**的承诺，不是整条上游的承诺。
 */
async function siteCatalog(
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
 * 「我的」那片切片：自己名下的每条上游与它们合起来的那张表，外加自己的白名单。
 *
 * 禁用的那条照样列一行（`enabled: 0`），但它不贡献型号行——一个调不动的名字不该出现在
 * 「可用」里。白名单一起回，是因为「全站里哪些能调」要由它来判：主机名命中就是能调。
 */
async function ownedCatalog(
  env: Env,
  address: string,
): Promise<{ providers: OwnedProvider[]; models: CatalogModelRow[]; trusted_hosts: string[] }> {
  const providers = await listOwnedProviders(env, address);
  const rows = await listModelsOfProviders(
    env,
    providers.map((provider) => provider.id),
  );
  const catalogs: OwnedProvider[] = [];
  const entries: CatalogEntry[] = [];
  for (const provider of providers) {
    // 自己的上游全部型号都露：私有型号也是自己的，没有「公开」这一说。
    const items = [...itemsOf(rows.get(provider.id) ?? []), ...declaredModelsFor(provider.protocol)];
    catalogs.push({ ...siteProviderRow(provider, items.length), enabled: provider.enabled });
    if (provider.enabled === 1 && items.length > 0) {
      entries.push({ provider_id: provider.id, protocol: provider.protocol, items });
    }
  }
  const trustedHosts = await listTrustedHosts(env, address);
  return { providers: catalogs, models: mergeCatalog(entries), trusted_hosts: trustedHosts.map((row) => row.host) };
}

/** 站点切片里一条上游贡献的型号：池子是站点自己的产能，全部露；别人上架的那条只露公开行。 */
function siteItemsOf(provider: ProviderRow, rows: readonly ProviderModelRow[]): ModelInfo[] {
  if (provider.scope === 'pool') return [...itemsOf(rows), ...declaredModelsFor(provider.protocol)];
  return itemsOf(rows.filter((row) => row.is_public === 1));
}

/** 清单里的行 → 型号（上游说过模态就带上，没说就不编）。 */
function itemsOf(rows: readonly ProviderModelRow[]): ModelInfo[] {
  return rows.map((row) => {
    const modalities = parseModalitiesText(row.modalities);
    return modalities === undefined ? { id: row.model } : { id: row.model, modalities };
  });
}

function siteProviderRow(provider: ProviderRow & { public_models: number }, count: number): SiteProvider {
  return {
    id: provider.id,
    label: provider.label,
    base_url: provider.base_url,
    host: hostOf(provider.base_url),
    protocol: provider.protocol,
    scope: provider.scope,
    count,
    public_models: provider.public_models,
    models_fetched_at: provider.models_fetched_at,
  };
}
