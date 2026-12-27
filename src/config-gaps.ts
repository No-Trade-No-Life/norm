/**
 * 全站配置与信息缺失巡检（供 `GET /api/v1/config-gaps` 与自动化巡检工具消费）。
 *
 * 把分散在多处的配置事实收口为一份确定性、机器可读、零隐私泄露的缺失报告：
 *   1. `model`：活跃上游（启用且未撤销的 `provider_models`）、协议静态声明与硬编码价目表
 *      中的模型，检查是否缺失 `catalog/models.json` 条目、是否缺失可核对官方价格锚点、
 *      以及是否无法推导厂商分组（`vendor === 'unknown'`）；
 *   2. `catalog`：受监督目录 `catalog/models.json` 中既无 `price`、无独立价目锚点、
 *      也未在 `note` 中显式说明无价原因的条目；
 *   3. `runtime`：站点运行期必需/可选环境变量与 Cloudflare 绑定缺失（仅报告键名与影响，
 *      绝不回显任何配置值或 Secret）。
 *
 * 收敛边界：每一条缺口都对应仓库代码或部署配置里可明确修复的动作；一旦修复并上线，
 * 该条目即从报告中消失，避免自动化巡检陷入不可收敛的假阳性循环。
 */
import { CATALOG, CATALOG_SHA256, catalogFor } from './catalog';
import { DEEPSEEK_TARIFFS } from './deepseek';
import { baseVaultConfig, type Env } from './env';
import { fail } from './http';
import { declaredModelsFor } from './models';
import { AUDIO_RATES, IMAGE_RATES, VIDEO_RATES, audioRateFor, exactMatch, imageRateFor, videoRateFor } from './pricing';
import { PROTOCOLS } from './protocols';
import { isSearchModel, searchModelFor } from './search';
import type { ActiveModelSummary } from './store';
import { VENDOR_UNKNOWN, vendorOf } from './vendors';

export const CONFIG_GAP_CATEGORIES = ['model', 'catalog', 'runtime'] as const;
export type ConfigGapCategory = (typeof CONFIG_GAP_CATEGORIES)[number];

export const CONFIG_GAP_SEVERITIES = ['error', 'warning'] as const;
export type ConfigGapSeverity = (typeof CONFIG_GAP_SEVERITIES)[number];

export const CONFIG_GAP_CODES = [
  'missing_catalog_entry',
  'missing_official_price',
  'unknown_vendor',
  'catalog_price_missing',
  'runtime_config_missing',
] as const;
export type ConfigGapCode = (typeof CONFIG_GAP_CODES)[number];

export type ModelObservationSource = 'active_provider' | 'declared_protocol' | 'pricing_table' | 'catalog';

export type ConfigGapItem = {
  code: ConfigGapCode;
  category: ConfigGapCategory;
  severity: ConfigGapSeverity;
  /** 缺失项的稳定标识符（模型名或配置键名）。 */
  target: string;
  /** 面向人机阅读的客观事实描述。 */
  message: string;
  /** 建议执行的具体修复动作。 */
  action: string;
  /** 修复通常涉及的仓库文件或部署配置位置。 */
  files: string[];
  /** 供自动化修复使用的结构化上下文（不含任何用户或上游私密字段）。 */
  details: Record<string, unknown>;
};

export type ConfigGapsFilter = {
  category: ConfigGapCategory[] | null;
  severity: ConfigGapSeverity[] | null;
  code: ConfigGapCode[] | null;
};

export type ConfigGapsReport = {
  ok: boolean;
  checked_at: number;
  catalog: {
    version: number;
    updated_at: string;
    sha256: string;
    count: number;
  };
  filters: ConfigGapsFilter;
  summary: {
    total: number;
    by_severity: Record<ConfigGapSeverity, number>;
    by_category: Record<ConfigGapCategory, number>;
    by_code: Record<ConfigGapCode, number>;
  };
  items: ConfigGapItem[];
};

type ObservedModel = {
  model: string;
  sources: Set<ModelObservationSource>;
  activeProviders: number;
  publicListings: number;
  protocols: Set<string>;
};

const SOURCE_ORDER: readonly ModelObservationSource[] = [
  'active_provider',
  'declared_protocol',
  'pricing_table',
  'catalog',
];

const SEVERITY_RANK: Record<ConfigGapSeverity, number> = { error: 0, warning: 1 };
const CATEGORY_RANK: Record<ConfigGapCategory, number> = { model: 0, catalog: 1, runtime: 2 };

/**
 * 一个模型是否具备可核对的官方价格锚点（与公开上架 `can_list` 同源）。
 */
export function hasOfficialPriceAnchor(model: string): boolean {
  if (catalogFor(model)?.price !== undefined) return true;
  if (isSearchModel(model)) return true;
  if (audioRateFor(model) !== null) return true;
  if (imageRateFor(model) !== null) return true;
  if (videoRateFor(model) !== null) return true;
  return exactMatch(DEEPSEEK_TARIFFS, model) !== null;
}

/** 解析逗号分隔的枚举过滤参数；空串视为未过滤，含未知值则 400 明确拒绝。 */
function parseEnumFilter<T extends string>(
  raw: string | undefined,
  field: string,
  allowed: readonly T[],
): T[] | null {
  if (raw === undefined || raw.trim() === '') return null;
  const picked: T[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '') continue;
    if (!(allowed as readonly string[]).includes(token)) {
      fail(400, 'invalid_filter', `参数 ${field} 不支持 ${JSON.stringify(token)}，可选值：${allowed.join(', ')}`);
    }
    if (!picked.includes(token as T)) picked.push(token as T);
  }
  return picked.length === 0 ? null : picked;
}

export function parseConfigGapsFilter(query: {
  category?: string;
  severity?: string;
  code?: string;
}): ConfigGapsFilter {
  return {
    category: parseEnumFilter(query.category, 'category', CONFIG_GAP_CATEGORIES),
    severity: parseEnumFilter(query.severity, 'severity', CONFIG_GAP_SEVERITIES),
    code: parseEnumFilter(query.code, 'code', CONFIG_GAP_CODES),
  };
}

function recordObservation(
  byKey: Map<string, ObservedModel>,
  model: string,
  source: ModelObservationSource,
  extra?: { activeProviders?: number; publicListings?: number; protocols?: readonly string[] },
): void {
  const key = model.trim().toLowerCase();
  if (key === '') return;
  let item = byKey.get(key);
  if (item === undefined) {
    item = {
      model: model.trim(),
      sources: new Set(),
      activeProviders: 0,
      publicListings: 0,
      protocols: new Set(),
    };
    byKey.set(key, item);
  }
  item.sources.add(source);
  if (extra?.activeProviders !== undefined) item.activeProviders += extra.activeProviders;
  if (extra?.publicListings !== undefined) item.publicListings += extra.publicListings;
  if (extra?.protocols !== undefined) {
    for (const protocol of extra.protocols) {
      if (protocol) item.protocols.add(protocol);
    }
  }
}

function orderedSources(sources: ReadonlySet<ModelObservationSource>): ModelObservationSource[] {
  return SOURCE_ORDER.filter((source) => sources.has(source));
}

/** 汇总全站模型观测源（活跃上游、协议声明、价目表与目录）并检查模型级配置缺口。 */
export function collectModelGaps(activeModels: readonly ActiveModelSummary[]): ConfigGapItem[] {
  const observed = new Map<string, ObservedModel>();

  for (const row of activeModels) {
    recordObservation(observed, row.model, 'active_provider', {
      activeProviders: row.provider_count,
      publicListings: row.public_count,
      protocols: row.protocols,
    });
  }

  for (const protocol of PROTOCOLS) {
    for (const item of declaredModelsFor(protocol)) {
      recordObservation(observed, item.id, 'declared_protocol', { protocols: [protocol] });
    }
    const searchModel = searchModelFor(protocol);
    if (searchModel !== null) {
      recordObservation(observed, searchModel, 'declared_protocol', { protocols: [protocol] });
    }
  }

  for (const row of AUDIO_RATES) recordObservation(observed, row.match, 'pricing_table');
  for (const row of IMAGE_RATES) recordObservation(observed, row.match, 'pricing_table');
  for (const row of VIDEO_RATES) recordObservation(observed, row.match, 'pricing_table');
  for (const row of DEEPSEEK_TARIFFS) recordObservation(observed, row.match, 'pricing_table');
  for (const row of CATALOG.models) recordObservation(observed, row.match, 'catalog');

  const items: ConfigGapItem[] = [];
  for (const row of observed.values()) {
    const entry = catalogFor(row.model);
    const hasPrice = hasOfficialPriceAnchor(row.model);
    const sources = orderedSources(row.sources);
    const protocols = [...row.protocols].sort();
    const fromActiveOrDeclared =
      row.sources.has('active_provider') || row.sources.has('declared_protocol');
    const fromCodeOrActive = fromActiveOrDeclared || row.sources.has('pricing_table');

    if (fromCodeOrActive && entry === null && !isSearchModel(row.model)) {
      items.push({
        code: 'missing_catalog_entry',
        category: 'model',
        severity: 'error',
        target: row.model,
        message: `模型 ${row.model} 未收录在 catalog/models.json 中，缺少类型、模态与官方来源元数据`,
        action:
          '在 catalog/models.json 新增精确匹配条目（kind / billing / input / output / source / checked_at 及官方 price）',
        files: ['catalog/models.json'],
        details: {
          sources,
          active_providers: row.activeProviders,
          public_listings: row.publicListings,
          protocols,
          has_official_price: hasPrice,
        },
      });
    }

    // 已在受监督目录 catalog/models.json 中显式说明无官价原因且未公开上架的模型不再误报 error，
    // 避免开源权重 / 限时免费 / 已下架 / 分档视频模型导致巡检永远无法收敛；若存在公开上架则仍硬报 error。
    const hasDocumentedNoPrice =
      entry !== null && entry.note !== undefined && entry.note.trim() !== '' && row.publicListings === 0;
    if (fromActiveOrDeclared && !hasPrice && !hasDocumentedNoPrice) {
      items.push({
        code: 'missing_official_price',
        category: 'model',
        severity: 'error',
        target: row.model,
        message: `模型 ${row.model} 缺少可核对的官方指导价锚点，无法公开上架且调用将落入兜底价`,
        action:
          '在 catalog/models.json 为该模型补充官方 price（或为按张/按分辨率计费的图/视频模型登记 src/pricing.ts 价目表）',
        files: ['catalog/models.json', 'src/pricing.ts'],
        details: {
          sources,
          active_providers: row.activeProviders,
          public_listings: row.publicListings,
          protocols,
          in_catalog: entry !== null,
          ...(entry === null
            ? {}
            : {
                kind: entry.kind,
                billing: entry.billing,
                ...(entry.note === undefined ? {} : { catalog_note: entry.note }),
              }),
        },
      });
    }

    if (vendorOf(row.model) === VENDOR_UNKNOWN) {
      items.push({
        code: 'unknown_vendor',
        category: 'model',
        severity: 'warning',
        target: row.model,
        message: `模型 ${row.model} 无法由命名规则识别厂商，在目录中归类为 unknown`,
        action: '在 src/vendors.ts 的 VENDOR_PREFIXES 中补充对应厂商的型号前缀规则',
        files: ['src/vendors.ts'],
        details: {
          sources,
          active_providers: row.activeProviders,
          public_listings: row.publicListings,
        },
      });
    }
  }

  return items;
}

/** 检查受监督目录 `catalog/models.json` 内部既无官方价、无独立价目锚点、也无备注说明的条目。 */
export function collectCatalogGaps(): ConfigGapItem[] {
  const items: ConfigGapItem[] = [];
  for (const entry of CATALOG.models) {
    if (entry.price !== undefined) continue;
    if (hasOfficialPriceAnchor(entry.match)) continue;
    if (entry.note !== undefined && entry.note.trim() !== '') continue;
    items.push({
      code: 'catalog_price_missing',
      category: 'catalog',
      severity: 'warning',
      target: entry.match,
      message: `目录条目 ${entry.match} 未填写官方指导价，也未在 note 中说明无价原因`,
      action:
        '在 catalog/models.json 补充该条目的官方 price；若官方无统一定价（开源权重/限时免费/已下架），请填写 note 说明原因或移除废弃条目',
      files: ['catalog/models.json'],
      details: {
        kind: entry.kind,
        billing: entry.billing,
        source: entry.source,
        checked_at: entry.checked_at,
      },
    });
  }
  return items;
}

const isNonEmpty = (value: string | undefined): boolean =>
  typeof value === 'string' && value.trim().length > 0;

/** 检查站点运行期必需/可选环境变量与 Cloudflare 绑定缺失（绝不暴露任何配置值）。 */
export function collectRuntimeGaps(env: Env): ConfigGapItem[] {
  const items: ConfigGapItem[] = [];

  const vault = baseVaultConfig(env);
  const rawVaultUrl = isNonEmpty(env.BASEVAULT_URL);
  const rawVaultKey = isNonEmpty(env.BASEVAULT_API_KEY);
  if (rawVaultUrl && !vault.enabled) {
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'error',
      target: 'BASEVAULT_URL',
      message: 'BASEVAULT_URL 不是合法的 http(s) URL，链上充提通道处于降级状态',
      action: '修正 Worker 变量 BASEVAULT_URL 为合法的 https:// 地址并重新部署',
      files: ['cloudflare.config.ts'],
      details: { subsystem: 'basevault', state: 'invalid' },
    });
  } else if (vault.enabled !== rawVaultKey) {
    const missingKey = vault.enabled ? 'BASEVAULT_API_KEY' : 'BASEVAULT_URL';
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'error',
      target: missingKey,
      message: `BaseVault 仅完成半配置，缺少 ${missingKey}，账户级链上充提与中继唤醒不可用`,
      action: `补齐 Worker Secret/变量 ${missingKey} 以启用完整 BaseVault 结算通道`,
      files: ['cloudflare.config.ts'],
      details: { subsystem: 'basevault', state: 'partial' },
    });
  } else if (!vault.enabled && !rawVaultKey) {
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'warning',
      target: 'BASEVAULT_URL,BASEVAULT_API_KEY',
      message: '未配置 BaseVault（BASEVAULT_URL / BASEVAULT_API_KEY），链上 USDC 充提通道未激活',
      action: '按需配置 BASEVAULT_URL 与 BASEVAULT_API_KEY 以启用链上结算',
      files: ['cloudflare.config.ts'],
      details: { subsystem: 'basevault', state: 'unconfigured' },
    });
  }

  const gasAnalyticsKeys = [
    ['CF_ANALYTICS_READ_TOKEN', isNonEmpty(env.CF_ANALYTICS_READ_TOKEN)],
    ['CF_ACCOUNT_ID', isNonEmpty(env.CF_ACCOUNT_ID)],
    ['D1_DATABASE_ID', isNonEmpty(env.D1_DATABASE_ID)],
  ] as const;
  const gasConfigured = gasAnalyticsKeys.filter(([, ok]) => ok).length;
  if (gasConfigured > 0 && gasConfigured < gasAnalyticsKeys.length) {
    for (const [key, ok] of gasAnalyticsKeys) {
      if (ok) continue;
      items.push({
        code: 'runtime_config_missing',
        category: 'runtime',
        severity: 'error',
        target: key,
        message: `自动 Gas 控制器仅完成半配置，缺少 ${key}，每日 Cron 校准将 fail-closed 跳过`,
        action: `补齐 Worker Secret/变量 ${key} 以恢复自动 Gas 控制器`,
        files: ['cloudflare.config.ts'],
        details: { subsystem: 'gas_controller', state: 'partial' },
      });
    }
  } else if (gasConfigured === 0) {
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'warning',
      target: 'CF_ANALYTICS_READ_TOKEN,CF_ACCOUNT_ID,D1_DATABASE_ID',
      message: '未配置自动 Gas 控制器计量凭据，每日动态 Gas 校准处于静默跳过状态',
      action: '配置 CF_ANALYTICS_READ_TOKEN、CF_ACCOUNT_ID 与 D1_DATABASE_ID 以启用自动 Gas 校准',
      files: ['cloudflare.config.ts'],
      details: { subsystem: 'gas_controller', state: 'unconfigured' },
    });
  }

  const optionalChecks: Array<{
    key: string;
    ok: boolean;
    subsystem: string;
    message: string;
    action: string;
  }> = [
    {
      key: 'AE',
      ok: env.AE !== undefined,
      subsystem: 'analytics',
      message: '未绑定 Analytics Engine 数据集 AE，请求级遥测不会抄送',
      action: '在 cloudflare.config.ts 绑定 norm_requests 数据集至 AE',
    },
    {
      key: 'ANALYTICS_SQL',
      ok: env.ANALYTICS_SQL !== undefined,
      subsystem: 'analytics',
      message: '未绑定 ANALYTICS_SQL，市场 30 日成交量与公开 SLA 看板将退化为空或回落 D1',
      action: '在 cloudflare.config.ts 绑定 analyticsSql 至 ANALYTICS_SQL',
    },
    {
      key: 'SITE_RATE_LIMITER',
      ok: env.SITE_RATE_LIMITER !== undefined,
      subsystem: 'rate_limit',
      message: '未绑定全站限速器 SITE_RATE_LIMITER，入口限流保护未启用',
      action: '在 cloudflare.config.ts 绑定 SITE_RATE_LIMITER',
    },
    {
      key: 'GAS_FRONT_LIMITER',
      ok: env.GAS_FRONT_LIMITER !== undefined,
      subsystem: 'rate_limit',
      message: '未绑定零余额垫付限速器 GAS_FRONT_LIMITER，自转自垫付保护未启用',
      action: '在 cloudflare.config.ts 绑定 GAS_FRONT_LIMITER',
    },
    {
      key: 'GAS_TREASURY_ADDRESSES',
      ok: isNonEmpty(env.GAS_TREASURY_ADDRESSES),
      subsystem: 'treasury',
      message: '未配置 GAS_TREASURY_ADDRESSES，站点实收 Gas 提取白名单为空',
      action: '按需配置 GAS_TREASURY_ADDRESSES（逗号分隔的 Norm 地址）',
    },
  ];

  for (const check of optionalChecks) {
    if (check.ok) continue;
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'warning',
      target: check.key,
      message: check.message,
      action: check.action,
      files: ['cloudflare.config.ts'],
      details: { subsystem: check.subsystem, state: 'unconfigured' },
    });
  }

  const missingAttest = (
    ['ATTEST_COMMIT', 'ATTEST_BUILT_AT', 'ATTEST_SOURCE_SHA256', 'ATTEST_ASSETS_SHA256'] as const
  ).filter((key) => !isNonEmpty(env[key]));
  if (missingAttest.length > 0) {
    items.push({
      code: 'runtime_config_missing',
      category: 'runtime',
      severity: 'warning',
      target: missingAttest.join(','),
      message: `构建证明变量不完整，缺少 ${missingAttest.join(', ')}`,
      action: '通过 CI release 流水线注入完整 ATTEST_* 变量重新部署',
      files: ['.github/workflows/release.yml'],
      details: { subsystem: 'attestation', missing_keys: missingAttest },
    });
  }

  return items;
}

function compareGapItems(a: ConfigGapItem, b: ConfigGapItem): number {
  return (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
    a.code.localeCompare(b.code) ||
    a.target.localeCompare(b.target)
  );
}

/** 生成完整的配置缺失报告（含过滤、稳定排序与各维度聚合计数）。 */
export function buildConfigGapsReport({
  env,
  activeModels,
  filter = { category: null, severity: null, code: null },
  checkedAt,
}: {
  env: Env;
  activeModels: readonly ActiveModelSummary[];
  filter?: ConfigGapsFilter;
  checkedAt: number;
}): ConfigGapsReport {
  const all = [
    ...collectModelGaps(activeModels),
    ...collectCatalogGaps(),
    ...collectRuntimeGaps(env),
  ];

  const items = all
    .filter((item) => {
      if (filter.category !== null && !filter.category.includes(item.category)) return false;
      if (filter.severity !== null && !filter.severity.includes(item.severity)) return false;
      if (filter.code !== null && !filter.code.includes(item.code)) return false;
      return true;
    })
    .sort(compareGapItems);

  const by_severity: Record<ConfigGapSeverity, number> = { error: 0, warning: 0 };
  const by_category: Record<ConfigGapCategory, number> = { model: 0, catalog: 0, runtime: 0 };
  const by_code: Record<ConfigGapCode, number> = {
    missing_catalog_entry: 0,
    missing_official_price: 0,
    unknown_vendor: 0,
    catalog_price_missing: 0,
    runtime_config_missing: 0,
  };

  for (const item of items) {
    by_severity[item.severity] += 1;
    by_category[item.category] += 1;
    by_code[item.code] += 1;
  }

  return {
    ok: items.length === 0,
    checked_at: checkedAt,
    catalog: {
      version: CATALOG.version,
      updated_at: CATALOG.updated_at,
      sha256: CATALOG_SHA256,
      count: CATALOG.models.length,
    },
    filters: filter,
    summary: {
      total: items.length,
      by_severity,
      by_category,
      by_code,
    },
    items,
  };
}
