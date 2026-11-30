import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import type { Principal } from '../auth';
import { hostOf } from '../base-urls';
import { nowSeconds } from '../ids';
import { declaredModelsFor, mergeCatalog, mergeCustomModels, probeErrorText, syncProviderModels, type CatalogEntry, type CatalogModelRow } from '../models';
import type { ModelInfo, Protocol } from '../protocols';
import { listProviders, type ProviderScope, type ProviderView } from '../store';

/**
 * 账户的模型总表：`GET /api/v1/models`（签名）。
 *
 * 数据面的 `/v1/models` 一次只回答一条上游，还要一把下游 Token。这张表回答的是
 * 另一个问题：**这个账户现在到底能调哪些模型** —— 把每条启用中的上游的清单并成
 * 一份，同名模型合成一行，并记下它是被哪几条上游提供的。
 *
 * 三个决定：
 *   - 读到就写回：这张表同时也是转发的依据（`provider_models`），所以「看一眼总表」
 *     顺手把路由用的事实刷新了。探测失败的那几条不动它原来的快照。
 *   - 只问启用中的上游：禁用意味着「不参与选址」，一个调不动的名字不该出现在「可用」里。
 *     禁用的那几条仍然出现在 `providers` 里，标着 `probed: false`，不假装问过。
 *   - 一条上游一次问一句，问不到就如实记下它的答复（`ok: false` + `error`），
 *     不因为一条坏掉就整张表 500。
 *   - 一次最多问 `MAX_PROBES` 条：Worker 每条请求的子请求数有上限。问不完的
 *     老实说没问，不截断成一张看起来完整的表。
 *
 * 不扣费：列清单不是一次生成（与数据面同一套理由）。
 */
const MAX_PROBES = 24;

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
  /** 1 = 启用中。0 的那条不参与探测，也不会出现在任何模型行的 `providers` 里。 */
  enabled: number;
  /** 这次有没有真的去问它。false 时 `ok` 是 null——没问不等于失败。 */
  probed: boolean;
  ok: boolean | null;
  count: number;
  /** 其中几个名字来自自定义名单（`providers.custom_models`）；0 = 没写名单。 */
  declared: number;
  latency_ms: number | null;
  error: string | null;
};

type CatalogContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

export const modelCatalogRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

modelCatalogRoutes.get('/', async (c: CatalogContext) => {
  const address = c.get('principal').address;
  // 已撤销的不在里面；只向「自己名下」与「命中用户信任白名单的公共池上游」拉取模型目录，
  // 未信任的公共池上游既不探测，也不放进可调用目录。
  const providers = await listProviders(c.env, address);

  const enabled = providers.filter((provider) => provider.enabled === 1 && provider.trusted);
  const asked = enabled.slice(0, MAX_PROBES);
  const overflow = enabled.slice(MAX_PROBES);

  const probes = await Promise.all(
    // 解封用的是持有者地址：池子那条的密文绑在站点名下，用调用方地址解不开。
    asked.map((provider) => syncProviderModels({ env: c.env, address: provider.address, provider })),
  );

  // 同一台主机上的两条上游（两个 key）常常是一模一样的清单：按模型名合并，
  // 把「谁有它」记成一列。合并规则只写在 mergeCatalog 里，好单独测。
  const catalogs: CatalogProvider[] = [];
  const merged: CatalogEntry[] = [];

  asked.forEach((provider, index) => {
    const probe = probes[index];
    const custom = provider.custom_models;
    // 探测失败的那条也要贡献它**协议声明过的**型号：`openai-oauth` 的清单端点答不上话，
    // 但它的图像型号是代码钉死的（`images.ts` 的型号表）。少了这一步，一个有图像能力的
    // 上游在总表里一行都没有，前端也就无从推荐它。探测结果本身照实写（`ok: false` + 原话），
    // 路由那边仍然把「清单未知」当成可用，两者说的是两件事。
    //
    // 自定义名单在成败两侧都并进来：它不依赖上游答不答得上清单——恰恰是答不上的那几家
    // 最需要它（中转站的 `/models` 常常 404，人写的名单就是这张表唯一的事实来源）。
    const contributed = mergeCustomModels(probe.ok ? probe.items : declaredModelsFor(provider.protocol), custom);
    catalogs.push({
      id: provider.id,
      label: provider.label,
      base_url: provider.base_url,
      host: hostOf(provider.base_url),
      protocol: provider.protocol,
      trusted: provider.trusted,
      scope: provider.scope,
      mine: provider.mine,
      enabled: provider.enabled,
      probed: true,
      ok: probe.ok,
      count: contributed.length,
      declared: custom.length,
      latency_ms: probe.ok ? probe.latency_ms : null,
      error: probeErrorText(probe),
    });
    if (contributed.length > 0) merged.push({ provider_id: provider.id, protocol: provider.protocol, items: contributed });
  });

  const items = mergeCatalog(merged);

  // 没问的那几条也要有一行：自有已禁用的、以及受信任但超出本次探测上限的。
  const rest: CatalogProvider[] = [];
  for (const provider of overflow) {
    rest.push(noProbe(provider, `一次最多问 ${MAX_PROBES} 条上游提供商，这条这次没问`));
  }
  for (const provider of providers.filter((entry) => entry.enabled === 0 && entry.trusted)) {
    rest.push(noProbe(provider, null));
  }

  return c.json({
    fetched_at: nowSeconds(),
    providers: [...catalogs, ...rest],
    models: items,
  });
});

/** 没去问的一行：`ok: null`，并说明为什么没问（禁用是有意的，超限是无意的）。 */
function noProbe(provider: ProviderView, error: string | null): CatalogProvider {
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
    probed: false,
    ok: null,
    count: 0,
    declared: provider.custom_models.length,
    latency_ms: null,
    error,
  };
}
