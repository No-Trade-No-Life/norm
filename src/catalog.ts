/**
 * 模型资料：一本**受监督的 JSON 资源**，不是一份抓来的数据文件。
 *
 * 事实有两类：模态（这个型号能读什么、能写什么）与官方价（厂商公开价目，美元 /
 * 1M token）。它们都写在 `catalog/models.json` 里，随代码一起评审、一起发布：改一行
 * 就是一次可审查的合并，构建哈希覆盖它，`GET /api/v1/model-catalog` 回它的规范化
 * 摘要与 sha256。这里只做三件事：
 *
 *   1. 读进来时**逐条校验**（`parseCatalog`）：字段、模态词、价格写法、来源、日期、
 *      排序、唯一性。一条不合规就让构建/测试失败——资源的价值在于「错了会被拦住」，
 *      而不是「能放进去」。
 *   2. 提供最长前缀匹配（`catalogFor`）：`gpt-5.4-mini` 赢过 `gpt-5.4`，也接受
 *      `openai/gpt-5.4-mini` 这种带厂商前缀的写法。
 *   3. 把美元 / 1M 换成账本用的纳美元 / 1M（`CATALOG_NANOS`）：账本与模型目录读
 *      同一份价目，不维护第二张表。
 *
 * 价格只收**按 token 计费**的型号。按张、按秒、按分钟计费的（图像、视频、转写、合成）
 * 只收模态与**计费方式**，价格留空——把它们硬塞进 token 单价会造出一个用户无法核对
 * 「官方价」，而只说「未收录」又会让人误以为它免费。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import rawCatalog from '../catalog/models.json';

/** 允许的模态词。前端 `MODALITY_KEYS` 必须认全，否则会出现没有文案的徽章。 */
export const MODALITY_TOKENS = ['text', 'image', 'audio', 'video', 'file', 'embedding'] as const;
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

/** 官方价：美元 / 1M token。用字符串写，避免二进制小数把 $0.075 变成 0.074999…。 */
export type CatalogPrice = { input: string; cached: string; output: string };

export type CatalogEntry = {
  /** 模型名前缀（小写）。最长匹配优先；条目按它排序。 */
  match: string;
  /** 计费方式。`price` 只允许出现在 `token` 上；另外两种只收模态，不硬换算。 */
  billing: Billing;
  input: Modality[];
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
const MATCH = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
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

function readTokens(where: string, value: unknown): Modality[] {
  const list = Array.isArray(value) && value.length > 0 ? value : fail(where, '模态必须是非空数组');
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

export function priceNanos(price: CatalogPrice) {
  return { input: toNanos(price.input), cached: toNanos(price.cached), output: toNanos(price.output) };
}

function readPrice(where: string, value: unknown, output: Modality[]): CatalogPrice {
  const record = isRecord(value) ? value : fail(where, '价目必须是对象');
  onlyKeys(where, record, ['input', 'cached', 'output']);
  const price = {} as CatalogPrice;
  for (const key of ['input', 'cached', 'output'] as const) {
    const raw = record[key];
    if (typeof raw !== 'string' || !USD.test(raw)) fail(`${where}.${key}`, '价格要写成非负小数字符串，最多六位小数');
    price[key] = raw as string;
  }
  if (toNanos(price.input) <= 0) fail(where, '输入价必须大于 0');
  if (toNanos(price.cached) > toNanos(price.input)) fail(where, '缓存价不能高于输入价');
  // 只有输出是向量（嵌入模型）时，输出价才允许为 0：它没有按 token 计费的输出。
  if (toNanos(price.output) <= 0 && !output.includes('embedding')) fail(where, '输出价必须大于 0');
  return price;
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
    onlyKeys(where, record, ['match', 'billing', 'input', 'output', 'source', 'checked_at', 'price', 'note'], [
      'match',
      'billing',
      'input',
      'output',
      'source',
      'checked_at',
    ]);
    const match = typeof record.match === 'string' ? record.match : fail(where, 'match 必须是小写模型名前缀');
    if (!MATCH.test(match)) fail(where, 'match 必须是小写模型名前缀');
    if (match <= previous) fail(where, '条目必须按 match 严格升序且不重复');
    previous = match;
    const billingRaw = record.billing;
    if (typeof billingRaw !== 'string' || !(BILLING_KINDS as readonly string[]).includes(billingRaw)) {
      fail(`${where}.billing`, '计费方式必须是 token / duration / other');
    }
    const billing = billingRaw as Billing;
    const input = readTokens(`${where}.input`, record.input);
    const output = readTokens(`${where}.output`, record.output);
    const source = typeof record.source === 'string' ? record.source : fail(`${where}.source`, '来源必须是 https 链接');
    if (typeof source !== 'string' || !source.startsWith('https://')) fail(`${where}.source`, '来源必须是 https 链接');
    try {
      new URL(source as string);
    } catch {
      fail(`${where}.source`, '来源不是合法 URL');
    }
    const checked = readDate(`${where}.checked_at`, record.checked_at);
    if (checked > updatedAt) fail(`${where}.checked_at`, '核对日期不能晚于资料更新时间');
    const price = record.price === undefined ? undefined : readPrice(`${where}.price`, record.price, output);
    // 价格是「每百万 token」的价：挂在按时长 / 按张计费的条目上，单位就对不上。
    if (price !== undefined && billing !== 'token') fail(where, '价格只能挂在按 token 计费的条目上');
    const rawNote = record.note;
    let note: string | undefined;
    if (rawNote !== undefined) {
      if (typeof rawNote !== 'string' || rawNote.length > 240) fail(`${where}.note`, '备注最多 240 字');
      note = rawNote as string;
    }
    return {
      match,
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

/** 账本用的价目：只有写了价格的条目。顺序无关，`longestMatch` 按前缀长度取胜。 */
export const CATALOG_NANOS = CATALOG.models
  .filter((entry): entry is CatalogEntry & { price: CatalogPrice } => entry.price !== undefined)
  .map((entry) => ({ match: entry.match, ...priceNanos(entry.price) }));

/**
 * 按模型名取一条资料。与价目表同一套匹配：整名或去掉 `vendor/` 的名字，最长前缀赢。
 * 找不到就是 null——不按名字猜。
 */
export function catalogFor(model: string): CatalogEntry | null {
  const name = model.trim().toLowerCase();
  const bare = name.slice(name.lastIndexOf('/') + 1);
  let best: CatalogEntry | null = null;
  for (const entry of CATALOG.models) {
    if (!name.startsWith(entry.match) && !bare.startsWith(entry.match)) continue;
    if (best === null || entry.match.length > best.match.length) best = entry;
  }
  return best;
}
