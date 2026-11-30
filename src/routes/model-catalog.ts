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
import { listModelsOfProviders, listProviders, type ProviderScope, type ProviderView } from '../store';

/**
 * 账户的模型总表：`GET /api/v1/models`（签名）。
 *
 * **纯读**：`provider_models` 里有什么就是什么。上游清单只在人按下「拉取」并勾选后
 * 才更新（`POST /api/v1/providers/:id/models/apply`），这条路径不去问上游、也不写库——
 * 「看一眼总表」不该顺手改变路由用的事实，更不该把一次页面刷新变成 N 次上游请求。
 *
 * 两条规矩：
 *   - 只列受信任的上游（自有的，或主机名命中白名单的公共池那条），与选址同一套白名单；
 *   - 禁用中的那条也回一行，标 `enabled: 0`，但它不贡献模型行——禁用意味着「不参与选址」，
 *     一个调不动的名字不该出现在「可用」里。
 *
 * 不扣费：读表不是一次生成（与数据面同一套理由）。
 */
type CatalogProvider = {
  id: string;
  /** `null` = 这条上游没有标签；页面用 `host` 顶上。 */
  label: string | null;
  base_url: string;
  host: string;
  protocol: Protocol;
  trusted: boolean;
  /** private / pool：池子里那条是站点给的兜底产能，不是这个账户的资源。 */
  scope: ProviderScope;
  /** true = 本账户名下的一条；false = 公共池里的只读那条。 */
  mine: boolean;
  /** 1 = 启用中。0 的那条不贡献任何模型行。 */
  enabled: number;
  /** 清单里几个型号（表里的行 + 协议自带的型号表）。 */
  count: number;
  /** 上一次「拉取」的时刻；0 = 从没拉过（表里的行都是人手动加的）。 */
  models_fetched_at: number;
};

type CatalogContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

export const modelCatalogRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

modelCatalogRoutes.get('/', async (c: CatalogContext) => {
  const address = c.get('principal').address;
  // 已撤销的不在里面；未信任的公共池上游既不出现在目录里，也不贡献任何模型行。
  const providers = (await listProviders(c.env, address)).filter((provider) => provider.trusted);
  const rows = await listModelsOfProviders(
    c.env,
    providers.map((provider) => provider.id),
  );

  const catalogs: CatalogProvider[] = [];
  const merged: CatalogEntry[] = [];
  for (const provider of providers) {
    const items = itemsOf(provider, rows.get(provider.id) ?? []);
    catalogs.push(catalogRow(provider, items.length));
    // 禁用的那条只列不并：它现在调不动，名字不该出现在「可用」里。
    if (provider.enabled === 1 && items.length > 0) {
      merged.push({ provider_id: provider.id, protocol: provider.protocol, items });
    }
  }

  const models: CatalogModelRow[] = mergeCatalog(merged);
  return c.json({
    fetched_at: nowSeconds(),
    // 模态可能是资料补的、价格来自资料：版本与摘要一起回，页面才说得清「这行字是哪一版」。
    catalog: {
      version: CATALOG.version,
      updated_at: CATALOG.updated_at,
      sha256: CATALOG_SHA256,
      count: CATALOG.models.length,
    },
    providers: catalogs,
    models,
  });
});

/** 一条上游这份清单的内容：表里的行（带模态）+ 协议自带的型号表（问不出来、只能声明）。 */
function itemsOf(provider: ProviderView, rows: readonly { model: string; modalities: string | null }[]): ModelInfo[] {
  const items: ModelInfo[] = rows.map((row) => {
    const modalities = parseModalitiesText(row.modalities);
    return modalities === undefined ? { id: row.model } : { id: row.model, modalities };
  });
  items.push(...declaredModelsFor(provider.protocol));
  return items;
}

function catalogRow(provider: ProviderView, count: number): CatalogProvider {
  return {
    id: provider.id,
    label: provider.label,
    base_url: provider.base_url,
    host: hostOf(provider.base_url),
    protocol: provider.protocol,
    trusted: provider.trusted,
    scope: provider.scope,
    mine: provider.mine,
    enabled: provider.enabled,
    count,
    models_fetched_at: provider.models_fetched_at,
  };
}
