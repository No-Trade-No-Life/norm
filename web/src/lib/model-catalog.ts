import type { CatalogModel, ModelCatalog, Protocol, ProviderScope } from '../types';

/**
 * 模型目录的纯逻辑：两片合一、筛选、分组、分面、模态键。
 *
 * 与页面分开，是因为「一条模型算不算命中」「它在哪一组」这类判断一旦写进 JSX 就只能
 * 靠眼睛验；放在这里可以单测（`tests/model-catalog-web.test.ts`）。页面只负责画。
 */

/**
 * 页面上一条上游的合成视图：全站那片说它是什么，我的那片说它是不是我的、我信不信它。
 *
 * 「受信任」只有两个来源：自己名下的（默认受信任），或主机名命中白名单。它不是上游
 * 自己的属性，所以只能在这两片数据合起来之后才说得出口。
 */
export type ProviderView = {
  id: string;
  label: string | null;
  host: string;
  protocol: Protocol;
  scope: ProviderScope;
  /** 1 = 参与选址。禁用的那条只列不贡献型号。 */
  enabled: number;
  /** 它在这一份目录里露出来的型号数。 */
  count: number;
  models_fetched_at: number;
  mine: boolean;
  trusted: boolean;
};

/**
 * 两片合出来的上游清单：全站那片里的每一条都要出现，我的那片里独有（私有、没上架）
 * 的几条接在后面。同一条上游（自己公开上架的那种）两片都有，按 id 去重。
 */
export function catalogProviders(catalog: ModelCatalog | undefined): ProviderView[] {
  if (!catalog) return [];
  const trusted = new Set(catalog.mine.trusted_hosts);
  const own = new Map(catalog.mine.providers.map((provider) => [provider.id, provider]));
  const views = new Map<string, ProviderView>();
  for (const provider of catalog.site.providers) {
    const owned = own.get(provider.id);
    views.set(provider.id, {
      id: provider.id,
      // 上游备注名仅对持有者可见：全站切片不含 label，自己的上游从 mine 补回。
      label: owned?.label ?? null,
      host: provider.host,
      protocol: provider.protocol,
      scope: provider.scope,
      // 全站那片只收启用中的上游：能被任何人调用的，都是此刻参与选址的。
      enabled: 1,
      count: provider.count,
      models_fetched_at: provider.models_fetched_at,
      mine: owned !== undefined,
      trusted: owned !== undefined || trusted.has(provider.host),
    });
  }
  for (const provider of catalog.mine.providers) {
    if (views.has(provider.id)) continue;
    views.set(provider.id, {
      id: provider.id,
      label: provider.label,
      host: provider.host,
      protocol: provider.protocol,
      scope: provider.scope,
      enabled: provider.enabled,
      count: provider.count,
      models_fetched_at: provider.models_fetched_at,
      mine: true,
      trusted: true,
    });
  }
  return [...views.values()];
}

/**
 * 两片合出来的模型清单：全站那片是所有人看到的目录，我自己独有的型号接在后面。
 *
 * 同名时以全站那一行为准（它对谁都一样）；我的上游由 `providers` 那一列照常指出来。
 * 结果按名字排序——两个切片各自有序，合起来也要有。
 */
export function catalogModels(catalog: ModelCatalog | undefined): CatalogModel[] {
  if (!catalog) return [];
  const rows = [...catalog.site.models];
  const seen = new Set(rows.map((row) => row.id));
  for (const model of catalog.mine.models) if (!seen.has(model.id)) rows.push(model);
  return rows.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * 可选模型列表：全站统一的「自有 + 已经信任的市场提供方」。
 *
 * 市场提供方（公共池、别家公开上架）只有主机名命中账户信任白名单才进入列表；模型只要
 * 有一条满足条件的上游提供就保留（`catalogProviders` 已经把「自有 / 已信任 / 启用」
 * 合成在那份视图里）。
 */
export function selectableModels(catalog: ModelCatalog | undefined): CatalogModel[] {
  if (!catalog) return [];
  const providers = new Map(catalogProviders(catalog).map((provider) => [provider.id, provider]));
  return catalogModels(catalog).filter((model) =>
    model.providers.some((id) => {
      const provider = providers.get(id);
      return provider !== undefined && provider.enabled === 1 && provider.trusted;
    }),
  );
}

/** 筛选器的「全部」取值：任何轴上的 all 都是不过滤。 */
export const ALL = 'all';

/**
 * 未声明模态的键。空串不是真值，读起来像「没有」，正好——
 * 这一组是「上游没说」，不是「只能文本」。
 */
export const MODALITY_NONE = '';

/** 未分类模型类型的键：资料未收录且无明确类型信号。 */
export const KIND_NONE = '';

/** 模型类型的固定展示次序：常用能力靠前，未分类排最末。 */
export const MODEL_KIND_ORDER = ['chat', 'decision', 'embedding', 'image', 'audio', 'video', 'search'] as const;

/** 模态的展示次序：钉死，免得同一组集合因为上游答话先后而排成两种字形。 */
export const MODALITY_ORDER = ['text', 'image', 'audio', 'video', 'file'];

/** 厂商读不出来时的取值（后端同名常量），排在最末。 */
export const VENDOR_UNKNOWN = 'unknown';

/** 一组模态的稳定键：已知模态按 `MODALITY_ORDER`，认不得的按字母跟在后面。 */
export function modalityKey(tokens: readonly string[] | null | undefined): string {
  if (!tokens || tokens.length === 0) return MODALITY_NONE;
  const seen = new Set(tokens);
  const known = MODALITY_ORDER.filter((token) => seen.has(token));
  const rest = [...seen].filter((token) => !MODALITY_ORDER.includes(token)).sort();
  return [...known, ...rest].join('+');
}

/** 输入 / 输出两侧的键：未声明时是 `MODALITY_NONE`。 */
/** 模型的一等类型键；未分类时为 `KIND_NONE`。 */
export function kindKey(model: CatalogModel): string {
  return model.kind ?? KIND_NONE;
}

export function inputKey(model: CatalogModel): string {
  return modalityKey(model.modalities?.input);
}

export function outputKey(model: CatalogModel): string {
  return modalityKey(model.modalities?.output);
}

export type CatalogFilters = {
  /** 模型名或上游标签的片段，大小写不敏感。 */
  search: string;
  /** 一等模型类型（`chat` / `embedding` / … / `KIND_NONE`）；`ALL` = 任意。 */
  kind: string;
  /** 上游提供商 id；`ALL` = 任意。 */
  provider: string;
  /** 协议；`ALL` = 任意。 */
  protocol: string;
  /** 厂商；`ALL` = 任意。 */
  vendor: string;
  /** 整套输入模态的键（`text+image`）；`ALL` = 任意。 */
  input: string;
  /** 整套输出模态的键；`ALL` = 任意。 */
  output: string;
};

export const EMPTY_CATALOG_FILTERS: CatalogFilters = {
  search: '',
  kind: ALL,
  provider: ALL,
  protocol: ALL,
  vendor: ALL,
  input: ALL,
  output: ALL,
};

/** 有没有任何一条筛选生效——决定「清除筛选」要不要露面。 */
export function filtered(filters: CatalogFilters): boolean {
  return (
    filters.search.trim() !== '' ||
    filters.kind !== ALL ||
    filters.provider !== ALL ||
    filters.protocol !== ALL ||
    filters.vendor !== ALL ||
    filters.input !== ALL ||
    filters.output !== ALL
  );
}

/**
 * 命中全部筛选的行，保持后端给的顺序（按名字）。
 *
 * 模态按**整套**比：`text+image` 的行只在选了 `text+image` 时出现，不会因为「也能读文本」
 * 混进 `text` 那一档。未声明的行（`MODALITY_NONE`）只有它的那一档能选中。
 *
 * `byId` 是上游 id → 上游那一行（标签与协议）：搜索要能同时搜上游名、协议筛选要能
 * 问「这条模型有没有一条上游说这种方言」。撤销掉的 id 查不到就当它没有。
 */
export function filterCatalog(
  models: readonly CatalogModel[],
  filters: CatalogFilters,
  byId: ReadonlyMap<string, ProviderView>,
): CatalogModel[] {
  const needle = filters.search.trim().toLowerCase();
  const servingOf = (model: CatalogModel) =>
    model.providers.map((id) => byId.get(id)).filter((provider): provider is ProviderView => provider !== undefined);
  return models.filter((model) => {
    const serving = servingOf(model);
    if (filters.kind !== ALL && kindKey(model) !== filters.kind) return false;
    if (filters.provider !== ALL && !model.providers.includes(filters.provider)) return false;
    if (filters.protocol !== ALL && !serving.some((provider) => provider.protocol === filters.protocol)) return false;
    if (filters.vendor !== ALL && model.vendor !== filters.vendor) return false;
    if (filters.input !== ALL && inputKey(model) !== filters.input) return false;
    if (filters.output !== ALL && outputKey(model) !== filters.output) return false;
    if (!needle) return true;
    return (
      model.id.toLowerCase().includes(needle) ||
      serving.some(
        (provider) =>
          (provider.label ?? '').toLowerCase().includes(needle) ||
          provider.host.toLowerCase().includes(needle),
      )
    );
  });
}

/** 按哪一根轴分组。一根轴的值必须是这条模型自己的属性——否则同一行会出现在两组里。 */
export type CatalogGroupBy = 'kind' | 'vendor' | 'input' | 'output';

export type CatalogGroup = { key: string; models: CatalogModel[] };

/** 分组，并按轴的次序排好组。 */
export function groupCatalog(models: readonly CatalogModel[], groupBy: CatalogGroupBy): CatalogGroup[] {
  const buckets = new Map<string, CatalogModel[]>();
  for (const model of models) {
    const key =
      groupBy === 'kind'
        ? kindKey(model)
        : groupBy === 'vendor'
          ? model.vendor
          : groupBy === 'input'
            ? inputKey(model)
            : outputKey(model);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(model);
    else buckets.set(key, [model]);
  }
  return [...buckets.entries()]
    .map(([key, entries]) => ({ key, models: entries }))
    .sort((left, right) => compareGroupKeys(left.key, right.key, groupBy));
}

/** 厂商按字母（未知最末）；模态集合由窄到宽，未声明最末。 */
export function compareKindKeys(left: string, right: string) {
  if (left === KIND_NONE || right === KIND_NONE) {
    return left === right ? 0 : left === KIND_NONE ? 1 : -1;
  }
  const diff = rank(MODEL_KIND_ORDER, left) - rank(MODEL_KIND_ORDER, right);
  return diff !== 0 ? diff : left.localeCompare(right);
}

function compareGroupKeys(left: string, right: string, groupBy: CatalogGroupBy) {
  if (groupBy === 'kind') return compareKindKeys(left, right);
  if (groupBy === 'vendor') {
    if (left === VENDOR_UNKNOWN || right === VENDOR_UNKNOWN) {
      return left === right ? 0 : left === VENDOR_UNKNOWN ? 1 : -1;
    }
    return left.localeCompare(right);
  }
  return compareModalityKeys(left, right);
}

function compareModalityKeys(left: string, right: string) {
  if (left === MODALITY_NONE || right === MODALITY_NONE) {
    return left === right ? 0 : left === MODALITY_NONE ? 1 : -1;
  }
  const a = left.split('+');
  const b = right.split('+');
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = rank(MODALITY_ORDER, a[index]) - rank(MODALITY_ORDER, b[index]);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function rank(order: readonly string[], value: string) {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
}

/**
 * 这批数据里真的出现过的取值，按同一套次序排——筛选器只列点了必然有结果的项，
 * 不给一排「点了是空表」的下拉。
 */
export function catalogFacets(models: readonly CatalogModel[]) {
  const kinds = new Set<string>();
  const vendors = new Set<string>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  for (const model of models) {
    kinds.add(kindKey(model));
    vendors.add(model.vendor);
    inputs.add(inputKey(model));
    outputs.add(outputKey(model));
  }
  return {
    kinds: [...kinds].sort(compareKindKeys),
    vendors: [...vendors].sort((left, right) => compareGroupKeys(left, right, 'vendor')),
    inputs: [...inputs].sort(compareModalityKeys),
    outputs: [...outputs].sort(compareModalityKeys),
  };
}

/** 这些行背后有几条不同的上游——计数行里的「N 条上游」。 */
export function catalogProviderCount(models: readonly CatalogModel[]): number {
  const ids = new Set<string>();
  for (const model of models) for (const id of model.providers) ids.add(id);
  return ids.size;
}

/** 这些行里有几家厂商。 */
export function catalogVendorCount(models: readonly CatalogModel[]): number {
  return new Set(models.map((model) => model.vendor)).size;
}
