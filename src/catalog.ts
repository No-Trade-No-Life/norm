/**
 * 模型资料：一本**受监督的 JSON 资源**，不是一份抓来的数据文件。
 *
 * 事实有三类：模型类型（`kind`：对话、决策、向量嵌入、图像、音频、视频、搜索）、模态（这个型号能读
 * 什么、能写什么）与官方价（厂商公开价目，美元 / 1M token 或按单位卖）。它们都写在
 * `catalog/models.json` 里，随代码一起评审、一起发布：改一行就是一次可审查的合并，
 * 构建哈希覆盖它，`GET /api/v1/model-catalog` 回它的规范化摘要与 sha256。这里只做三件事：
 *
 *   1. 读进来时**逐条校验**（`parseCatalog`）：字段、模型类型、模态词、价格写法、来源、
 *      日期、排序、唯一性。一条不合规就让构建/测试失败——资源的价值在于「错了会被拦住」，
 *      而不是「能放进去」。
 *   2. 提供精确型号查找（`catalogFor`）：模型名必须与目录条目完全一致，也接受
 *      `openai/gpt-5.4-mini` 这种带厂商命名空间前缀的写法（只剥命名空间，不做前缀近似）。
 *   3. 把美元 / 1M 换成账本用的纳美元 / 1M（`CATALOG_NANOS`）：账本与模型目录读
 *      同一份价目，不维护第二张表。
 *
 * 价格有两种形态，都必须是**官方指导价**：按 token 的（美元 / 1M token），以及按单位
 * 卖的（美元 / 秒、美元 / 字符）。按时长卖不等于没有官方价——转写的官方价目就是「每秒
 * 多少钱」，把它硬折成 token 单价才是造一个没人能核对的数。两者都不收的（按张、按次）
 * 只收类型、模态与**计费方式**，价格留空，列表上写「其他」而不是一个误导性的「未收录」。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import rawCatalog from '../catalog/models.json';

/**
 * 一等模型类型：回答「这个模型干什么用、走哪一条转发端点」。
 *
 * 与感官模态（`MODALITY_TOKENS`）正交：向量嵌入（`embedding`）不是一种和图/音并列的
 * 输出模态，它有自己独立的转发端点（`POST /v1/embeddings`）与工具页（`/embeddings`）；
 * 未来多模态向量嵌入（如 `gemini-embedding-2`）输入是 `text + image + audio + video + file`，
 * 类型仍是 `embedding`，两者各司其职、互不挤压。
 */
export const MODEL_KINDS = ['chat', 'decision', 'embedding', 'image', 'audio', 'video', 'search'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** 允许的感官模态词。前端 `MODALITY_KEYS` 必须认全，否则会出现没有文案的徽章。 */
export const MODALITY_TOKENS = ['text', 'image', 'audio', 'video', 'file'] as const;
export type Modality = (typeof MODALITY_TOKENS)[number];

/**
 * 计费方式。`token` 按 token 数（聊天、嵌入、重排）；`duration` 按时长（转写按音频分钟、
 * 视频生成按秒）；`other` 是其余的按张 / 按字符 / 按次（图像生成、语音合成）。
 *
 * 它是一条**独立事实**，不从模态反推：同样是「音频 → 文本」，转写按时长、实时语音可能
 * 按分钟计费；同为「文本 → 音频」，合成大多按字符。拿不到价目时它至少回答了「怎么算钱」。
 */
export const BILLING_KINDS = ['token', 'duration', 'other'] as const;
export type Billing = (typeof BILLING_KINDS)[number];

/** 允许的计价单位。`second` 属于按时长（转写），`character` 属于其他（合成）。 */
export const UNIT_KINDS = ['second', 'character'] as const;
export type UnitKind = (typeof UNIT_KINDS)[number];

/** 官方价，按 token 计：美元 / 1M token。用字符串写，避免二进制小数把 $0.075 变成 0.074999…。 */
export type CatalogTokenPrice = { input: string; cached: string; output: string };

/**
 * 官方指导价的另一种形态：按单位卖（美元 / 秒、美元 / 字符）。
 *
 * 上架的锚点是「有可核对的官方指导价」，不是「有 token 单价」：转写的官方价目本来
 * 就是每秒多少钱。单位必须与计费方式对得上（`second` 只给 `duration`、`character`
 * 只给 `other`）——配错了让构建失败，而不是留一条读不出单位的价。
 */
export type CatalogUnitPrice = { unit: UnitKind; amount: string };

export type CatalogPrice = CatalogTokenPrice | CatalogUnitPrice;

/** 这条价是按 token 的那一种。 */
export function isTokenPrice(price: CatalogPrice): price is CatalogTokenPrice {
  return !('unit' in price);
}

/** 这条价是按单位（秒 / 字符）的那一种。 */
export function isUnitPrice(price: CatalogPrice): price is CatalogUnitPrice {
  return 'unit' in price;
}

export type CatalogEntry = {
  /** 模型名（小写，精确匹配）；条目按它排序。 */
  match: string;
  /** 一等模型类型：决定它属于哪一类能力与哪一条独立转发端点。 */
  kind: ModelKind;
  /**
   * 计费方式。价目必须与它对得上：`token` ↔ 按 token 的价，`duration` ↔ 按秒的价，
   * `other` ↔ 按字符的价。没有官方指导价的条目只收类型、模态与计费方式。
   */
  billing: Billing;
  input: Modality[];
  /** 输出感官模态。向量嵌入（`embedding`）产出稠密浮点向量、决策模型（`decision`）产出校准概率结构，均无感官输出模态，恒为空数组 `[]`。 */
  output: Modality[];
  price?: CatalogPrice;
  /** 官方价目 / 型号页。必须是 https：这份资料要能被复核。 */
  source: string;
  /** 人最后一次对着来源核对这张卡片的日期。 */
  checked_at: string;
  note?: string;
};

export type Catalog = { version: number; updated_at: string; models: CatalogEntry[] };

export class CatalogError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MATCH = /^[a-z0-9][a-z0-9._/:-]{0,63}$/;
const USD = /^(0|[1-9]\d{0,8})(\.\d{1,6})?$/;

const fail = (where: string, message: string): never => {
  throw new CatalogError(`${where}: ${message}`);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function onlyKeys(
  where: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[] = allowed,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(where, `不认识的字段 ${key}`);
  }
  for (const key of required) {
    if (!(key in value)) fail(where, `缺少字段 ${key}`);
  }
}

function readDate(where: string, value: unknown): string {
  const text = typeof value === 'string' ? value : fail(where, '日期要写成 YYYY-MM-DD');
  if (!DATE.test(text)) fail(where, '日期要写成 YYYY-MM-DD');
  if (Number.isNaN(Date.parse(`${text}T00:00:00Z`))) fail(where, '日期不存在');
  return text;
}

function readTokens(where: string, value: unknown, allowEmpty = false): Modality[] {
  if (!Array.isArray(value)) fail(where, allowEmpty ? '模态必须是数组' : '模态必须是非空数组');
  const list = value as unknown[];
  if (!allowEmpty && list.length === 0) fail(where, '模态必须是非空数组');
  const seen = new Set<string>();
  for (const raw of list) {
    const token = typeof raw === 'string' ? raw : fail(where, `不认识的模态词 ${String(raw)}`);
    if (!(MODALITY_TOKENS as readonly string[]).includes(token)) fail(where, `不认识的模态词 ${token}`);
    if (seen.has(token)) fail(where, `模态词重复 ${token}`);
    seen.add(token);
  }
  return list as Modality[];
}

/** 美元字符串 → 纳美元整数。1e9 / 1e6 = 1000，所以六位小数恰好落在整数上。 */
export function toNanos(usd: string): number {
  const [whole, fraction = ''] = usd.split('.');
  return Number(whole) * 1_000_000_000 + Number(fraction.padEnd(6, '0')) * 1_000;
}

export function priceNanos(price: CatalogTokenPrice) {
  return { input: toNanos(price.input), cached: toNanos(price.cached), output: toNanos(price.output) };
}

/**
 * 一个单位的价折成纳美元：`second` → 每秒，`character` → 每字符。
 *
 * 与 token 价同一个精度纪律：六位小数恰好落在整数纳美元上（`0.00003` → 30000）。
 */
export function unitPriceNanos(price: CatalogUnitPrice): number {
  return toNanos(price.amount);
}

function readTokenPrice(where: string, value: unknown, kind: ModelKind): CatalogTokenPrice {
  const record = isRecord(value) ? value : fail(where, '价目必须是对象');
  onlyKeys(where, record, ['input', 'cached', 'output']);
  const price = {} as CatalogTokenPrice;
  for (const key of ['input', 'cached', 'output'] as const) {
    const raw = record[key];
    if (typeof raw !== 'string' || !USD.test(raw)) fail(`${where}.${key}`, '价格要写成非负小数字符串，最多六位小数');
    price[key] = raw as string;
  }
  if (toNanos(price.input) <= 0) fail(where, '输入价必须大于 0');
  if (toNanos(price.cached) > toNanos(price.input)) fail(where, '缓存价不能高于输入价');
  // 向量嵌入（`embedding`）与决策模型（`decision`）的输出价允许为 0：它们不生成按 token 计费的自由文本。
  if (toNanos(price.output) <= 0 && kind !== 'embedding' && kind !== 'decision') fail(where, '输出价必须大于 0');
  return price;
}

/** 按单位的官方价：单位必须与计费方式一致，单价必须大于 0。 */
function readUnitPrice(where: string, value: unknown, billing: Billing): CatalogUnitPrice {
  const record = isRecord(value) ? value : fail(where, '价目必须是对象');
  onlyKeys(where, record, ['unit', 'amount']);
  const unit = record.unit;
  if (typeof unit !== 'string' || !(UNIT_KINDS as readonly string[]).includes(unit)) {
    fail(`${where}.unit`, '单位必须是 second / character');
  }
  if (unit === 'second' && billing !== 'duration') fail(`${where}.unit`, '按秒的价只能挂在按时长计费的条目上');
  if (unit === 'character' && billing !== 'other') fail(`${where}.unit`, '按字符的价只能挂在其他计费的条目上');
  const amount = record.amount;
  if (typeof amount !== 'string' || !USD.test(amount)) fail(`${where}.amount`, '价格要写成非负小数字符串，最多六位小数');
  if (toNanos(amount as string) <= 0) fail(`${where}.amount`, '单价必须大于 0');
  return { unit: unit as UnitKind, amount: amount as string };
}

/** 逐条校验整份资料。抛 `CatalogError` 就是「这份资源不合规」，不要自行修正。 */
export function parseCatalog(value: unknown): Catalog {
  const root = isRecord(value) ? value : fail('catalog', '顶层必须是对象');
  onlyKeys('catalog', root, ['version', 'updated_at', 'models']);
  const version = root.version;
  if (!Number.isInteger(version) || (version as number) < 1) fail('catalog.version', '版本必须是正整数');
  const updatedAt = readDate('catalog.updated_at', root.updated_at);
  const models = root.models;
  if (!Array.isArray(models) || models.length === 0) fail('catalog.models', '至少要有一条');

  let previous = '';
  const parsed = (models as unknown[]).map((item: unknown, index: number) => {
    const where = `catalog.models[${index}]`;
    const record = isRecord(item) ? item : fail(where, '每条必须是对象');
    onlyKeys(
      where,
      record,
      ['match', 'kind', 'billing', 'input', 'output', 'source', 'checked_at', 'price', 'note'],
      ['match', 'kind', 'billing', 'input', 'output', 'source', 'checked_at'],
    );
    const match = typeof record.match === 'string' ? record.match : fail(where, 'match 必须是小写模型名');
    if (!MATCH.test(match)) fail(where, 'match 必须是小写模型名');
    if (match <= previous) fail(where, '条目必须按 match 严格升序且不重复');
    previous = match;
    const kindRaw = record.kind;
    if (typeof kindRaw !== 'string' || !(MODEL_KINDS as readonly string[]).includes(kindRaw)) {
      fail(`${where}.kind`, `模型类型必须是 ${MODEL_KINDS.join(' / ')}`);
    }
    const kind = kindRaw as ModelKind;
    const billingRaw = record.billing;
    if (typeof billingRaw !== 'string' || !(BILLING_KINDS as readonly string[]).includes(billingRaw)) {
      fail(`${where}.billing`, '计费方式必须是 token / duration / other');
    }
    const billing = billingRaw as Billing;
    const input = readTokens(`${where}.input`, record.input);
    const emptyOutputKind = kind === 'embedding' || kind === 'decision';
    const output = readTokens(`${where}.output`, record.output, emptyOutputKind);
    if (kind === 'embedding' && output.length > 0) {
      fail(`${where}.output`, '向量嵌入模型的输出模态必须为空数组（由 kind = embedding 表示输出向量）');
    }
    if (kind === 'decision' && output.length > 0) {
      fail(`${where}.output`, '决策模型的输出模态必须为空数组（由 kind = decision 表示输出概率决策）');
    }
    const source = typeof record.source === 'string' ? record.source : fail(`${where}.source`, '来源必须是 https 链接');
    if (typeof source !== 'string' || !source.startsWith('https://')) fail(`${where}.source`, '来源必须是 https 链接');
    try {
      new URL(source as string);
    } catch {
      fail(`${where}.source`, '来源不是合法 URL');
    }
    const checked = readDate(`${where}.checked_at`, record.checked_at);
    if (checked > updatedAt) fail(`${where}.checked_at`, '核对日期不能晚于资料更新时间');
    const price =
      record.price === undefined
        ? undefined
        : isRecord(record.price) && 'unit' in record.price
          ? readUnitPrice(`${where}.price`, record.price, billing)
          : readTokenPrice(`${where}.price`, record.price, kind);
    // 按 token 的价是「每百万 token」：挂在按时长 / 按张计费的条目上，单位就对不上。
    if (price !== undefined && isTokenPrice(price) && billing !== 'token') {
      fail(where, '按 token 的价只能挂在按 token 计费的条目上');
    }
    const rawNote = record.note;
    let note: string | undefined;
    if (rawNote !== undefined) {
      if (typeof rawNote !== 'string' || rawNote.length > 240) fail(`${where}.note`, '备注最多 240 字');
      note = rawNote as string;
    }
    return {
      match,
      kind,
      billing,
      input,
      output,
      ...(price === undefined ? {} : { price }),
      source,
      checked_at: checked,
      ...(note === undefined ? {} : { note }),
    };
  });

  return { version: version as number, updated_at: updatedAt, models: parsed };
}

export const CATALOG = parseCatalog(rawCatalog);

/** 对读进来的对象做规范化序列化后求 sha256：发布时用它回答「你看到的是哪一版」。 */
export const CATALOG_SHA256 = Array.from(sha256(new TextEncoder().encode(JSON.stringify(rawCatalog))))
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('');

/** 账本用的 token 价目：只有写了按 token 官方价的条目，按模型名精确匹配。 */
export const CATALOG_NANOS = CATALOG.models
  .filter((entry): entry is CatalogEntry & { price: CatalogTokenPrice } =>
    entry.price !== undefined && isTokenPrice(entry.price),
  )
  .map((entry) => ({ match: entry.match, ...priceNanos(entry.price) }));

/**
 * 资料里按单位卖的官方价（秒 / 字符）。账本与模型目录读同一份：页面上写的价与账本收的
 * 价不可能各说各话。按模型名精确匹配。
 */
export const CATALOG_UNIT_NANOS = CATALOG.models
  .filter((entry): entry is CatalogEntry & { price: CatalogUnitPrice } =>
    entry.price !== undefined && isUnitPrice(entry.price),
  )
  .map((entry) => ({ match: entry.match, unit: entry.price.unit, nanos: unitPriceNanos(entry.price) }));

/** 目录索引：模型名精确相等；允许去掉 `vendor/` 命名空间后再比一次。 */
const CATALOG_BY_MATCH = new Map(CATALOG.models.map((entry) => [entry.match, entry]));

/**
 * 按模型名取一条资料。只做精确匹配（整名或去掉 `vendor/` 名字后相等），
 * 不接受前缀近似，找不到就是 null——价格不能按「差不多」的型号来。
 */
export function catalogFor(model: string): CatalogEntry | null {
  const name = model.trim().toLowerCase();
  const bare = name.slice(name.lastIndexOf('/') + 1);
  return CATALOG_BY_MATCH.get(name) ?? CATALOG_BY_MATCH.get(bare) ?? null;
}
