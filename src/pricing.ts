/**
 * 计价：账本按 Token 走，外加一次性的 Norm 服务费。
 *
 * 单位是**纳美元 / 每百万 token**（nanos per 1M tokens）。用整数、且精确到纳美元，
 * 是因为一整个请求可能只值几十纳美元：$2.50/M 的一次 3000 token 调用是 7500 纳美元，而 $0.15/M 的一次 40 token
 * 调用是 6 纳美元——用分做单位会把它四舍五入成 0。
 *
 * 为什么定价写在代码里而不是 `wrangler.jsonc`：这份表是「公开可复现的转发规则」的一部分。
 * 放在代码里，`pnpm build` 的哈希就覆盖了它；放在部署变量里，同一个 commit 可以跑出不同的
 * 价格，而外部核验者看不见。改价 = 改代码 = 一次可被审查的合并。
 *
 * 三个单价对应三种 token，它们不是同一个东西：
 *   input   未命中缓存的输入 token（真正要重新预填充的那部分）
 *   cached  命中缓存的输入 token（上游提供商会便宜很多）
 *   output  输出 token（最贵，逐字生成）
 *
 * 这张表只管**平档价**：一个型号一个价。随请求时刻变价的（DeepSeek 的高峰 / 低谷）不是
 * 通用定价，而是某条上游协议自带的定价模式，写在 `src/deepseek.ts` 与 `protocols.ts` 的
 * `pricing` 里；表里的 DeepSeek 条目只取它的高峰价——上界，宁高估不漏收。
 */
import { CATALOG_NANOS, CATALOG_UNIT_NANOS, catalogFor, isUnitPrice, priceNanos } from './catalog';
import { DEEPSEEK_TARIFFS } from './deepseek';

export type Rates = {
  /** 未命中的输入 token，纳美元 / 1M token。 */
  input: number;
  /** 命中缓存的输入 token，纳美元 / 1M token。 */
  cached: number;
  /** 输出 token，纳美元 / 1M token。 */
  output: number;
};

/** 通用价目表的一行：一个精确模型名，一个价。 */
export type PriceEntry = Rates & {
  /** 模型名（大小写不敏感，精确匹配）。 */
  match: string;
};

/**
 * 某条协议自带的官方价目：同一批型号两档价，外加「这个时刻算哪一档」。
 *
 * 与 `PriceEntry` 的区别就是「价随时刻变」：通用表回答不了「现在多少钱」，
 * 所以只有真有分时计价的上游才需要它（见 `protocols.ts` 的 `ProtocolProfile.pricing`）。
 */
export type Tariff = {
  /** 模型名，与通用表同一套精确规则。 */
  match: string;
  /** 高峰价：报价与账本的上界。 */
  peak: Rates;
  /** 低谷价：只有分时的协议有。 */
  off_peak?: Rates;
  /** 这个时刻算哪一档；不给 = 不分时，恒按 `peak`。 */
  tier?: (utcSeconds: number) => 'peak' | 'off_peak';
};

/** 算一笔账用的那一档价（`match` 说明它是按哪条规则来的）。 */
export type PriceAnchor = { match: string; rates: Rates };

/** 没有任何一条规则命中时的兜底价。写在这里，是为了「没定价」不会变成「免费」。 */
export const DEFAULT_RATES: Rates = { input: 500_000_000, cached: 50_000_000, output: 1_500_000_000 };

/**
 * 定价表。**价格本身住在 `catalog/models.json`**（与模态同一条目），这里只把它
 * 换成账本单位并拼上 DeepSeek 的分时价。为什么价目也放在那份受监督的资源里：
 * 账本与模型目录必须回答同一个数，否则「页面上写着 $2、账本按 $3 收」没有第二双
 * 眼睛能发现。改价 = 改 JSON = 一次可审查的合并；`GET /api/v1/pricing` 永远回
 * 这张表的当前值。
 */
export const MODEL_RATES: PriceEntry[] = [
  // DeepSeek 分时计价（高峰 / 低谷）只在 `deepseek` 协议里生效，价目也在那张表里
  // （`src/deepseek.ts`）。这里只取它的高峰价：把 DeepSeek 挂在通用协议上的上游
  // 不该享受低谷折扣，宁可高估。
  ...DEEPSEEK_TARIFFS.map(({ match, peak }) => ({ match, ...peak })),
  // 其余型号来自 `catalog/models.json`：同一份资料既喂账本也喂模型目录。
  ...CATALOG_NANOS,
];

/**
 * 公开上架的倍率上限：10000 bps = 100% = 官方零售价。
 *
 * 公开报价只允许**不高于**官方价。这条上限替买家做了价格保护：卖家可以打折，不能加价，
 * 所以买家不需要再维护一份「我最多接受几倍」的本地设置，也不会因为卖家事后调高倍率而在
 * 一次已经开始的会话里被多收。要加价卖，先改这条常量——那是一次可审查的合并。
 */
export const MAX_PRICE_RATE_BPS = 10_000;

/** 一个价 × 挂牌倍率（基点，10000 = 官方价），四舍五入到纳美元。 */
export function applyBps(nanos: number, bps: number): number {
  return Math.round((nanos * bps) / MAX_PRICE_RATE_BPS);
}

/** 官方价 × 倍率，仍是纳美元 / 1M token：`price_rate_bps × rates / 10000`。 */
export function rateBps(rates: Rates, bps: number): Rates {
  return {
    input: applyBps(rates.input, bps),
    cached: applyBps(rates.cached, bps),
    output: applyBps(rates.output, bps),
  };
}

/**
 * 一条公开上架模型的**正式 Token 价**。
 *
 * 锚点只能是模型资料 JSON 里按 token 计费、且型号名精确匹配的那条官方价：没有官方价就没有
 * 可核对的数，也就不允许上架（服务端在写入时已经拦过一次，这里再回 null 是让两条路各自
 * 成立）。不做前缀或近似回退——找不到就是 null。`match` 带上倍率，账单里那句「按哪条规则算的」才说得清。
 */
export function listingAnchor(model: string, bps: number): PriceAnchor | null {
  const entry = catalogFor(model);
  // 按秒 / 按字符的型号走 `quoteAudio`：它们没有 token 价，倍率在那边乘。
  if (entry === null || entry.price === undefined || isUnitPrice(entry.price)) return null;
  return { match: `${entry.match}@${bps}bps`, rates: rateBps(priceNanos(entry.price), bps) };
}

/** 一个请求的 token 事实：输入总量（含缓存命中）、其中命中缓存的、输出。 */
export type Usage = {
  input: number;
  cached: number;
  output: number;
};

export type Quote = {
  /** 用的哪条规则（null = 兜底价），要能回答「为什么是这个价」。 */
  match: string | null;
  rates: Rates;
  /** 未命中缓存的输入 token（= input − cached，不为负）。 */
  uncached_tokens: number;
  input_nanos: number;
  cached_nanos: number;
  output_nanos: number;
  total_nanos: number;
};

/**
 * 价格表按模型名精确匹配：型号名相等（去掉 `vendor/` 命名空间后再相等），绝不按前缀回退。
 * 找不到就是 null，让调用方拒绝或明确使用兜底规则，不会把未知型号记到别的模型价上。
 *
 * 名字常带一层提供者前缀（`deepseek/deepseek-flash`、`openai/gpt-5.4-mini`）：去掉命名空间
 * 再比一次，这是同一型号的规范化写法，不是前缀近似。通用价目表与协议自带的分时价目表共用
 * 这一条规则，所以「哪一行命中」在两处是同一个答案。
 */
export function exactMatch<T extends { match: string }>(entries: readonly T[], model: string): T | null {
  const name = model.trim().toLowerCase();
  const bare = name.slice(name.lastIndexOf('/') + 1);
  return entries.find((entry) => entry.match === name || entry.match === bare) ?? null;
}

/** 通用价目表对一个型号的报价；精确匹配不到就是兜底价（`match: null`）。 */
export function ratesFor(model: string): { rates: Rates; match: string | null } {
  const best = exactMatch(MODEL_RATES, model);
  if (best === null) return { rates: DEFAULT_RATES, match: null };
  return { rates: { input: best.input, cached: best.cached, output: best.output }, match: best.match };
}

/**
 * token 数 × 单价（纳美元 / 1M token）→ 纳美元。
 *
 * 不能写成 `tokens * rate / 1e6`：大模型一次能吐上百万 token，乘出来的中间值
 * 会越过 2^53，浮点先丢精度再取整。所以先把单价拆成「每 token 的整数部分」与
 * 「余数部分」，各自乘都留在安全整数内，最后一次取整。
 */
const nanos = (tokens: number, rate: number): number => {
  const count = Math.max(tokens, 0);
  const whole = Math.floor(rate / 1_000_000);
  const rest = rate - whole * 1_000_000;
  return count * whole + Math.round((count * rest) / 1_000_000);
};

/**
 * 把三项 token 折成一笔钱。
 *
 * `anchor` 是这一笔按哪一档价算：协议自带分时价时由调用方在请求开始时选好档传进来
 * （见 `protocols.ts` 的 `rateAt`），不传就走通用价目表。
 *
 * 缓存命中永远不会多于输入总量：上游提供商的计数口径各不相同（有的把缓存算进输入，有的分开），
 * 归一化在 dialects.ts 里做，这里只负责不让一个坏数字变成一笔负账。
 */
export function quote(model: string, usage: Usage, anchor?: PriceAnchor | null): Quote {
  const { rates, match } = anchor ?? ratesFor(model);
  const cached = Math.min(Math.max(usage.cached, 0), Math.max(usage.input, 0));
  const uncached = Math.max(usage.input, 0) - cached;
  const inputNanos = nanos(uncached, rates.input);
  const cachedNanos = nanos(cached, rates.cached);
  const outputNanos = nanos(usage.output, rates.output);
  return {
    match,
    rates,
    uncached_tokens: uncached,
    input_nanos: inputNanos,
    cached_nanos: cachedNanos,
    output_nanos: outputNanos,
    total_nanos: inputNanos + cachedNanos + outputNanos,
  };
}

/* ── 音频：按秒、按字符、按 token ──────────────────────────────────────
 *
 * 音频没有「每百万 token」这一种单位。转写卖的是时长，多数合成卖的是字符，少数合成模型
 * 按 token 卖——三种单位互不可比，所以音频价目单独一张表，`unit` 由表自己说。
 *
 * 音频**没有兜底价**：认不出的型号在转发之前就拒（`audio_model_unpriced`）。文本那一侧
 * 的兜底价是「贵三倍的上界」，因为三种 token 是同一个单位；音频猜错方向能差几个数量级，
 * 而一笔按秒计的价乘到字符数上，账单会变成一句谎话。
 */

/** 一次音频调用的用量事实。转写只有时长，合成只有字符或 token。 */
export type AudioUsage = {
  /** 上游报告的音频时长（毫秒，整数）。转写按它计费。 */
  milliseconds: number;
  /** 合成输入的字符数。按字符计价的型号按它计费。 */
  characters: number;
  /** 按 token 计价的合成型号的上游用量（转写恒为 0）。 */
  input: number;
  output: number;
};

/** 没有任何用量的一笔（失败的调用、文本调用都用它）。 */
export const ZERO_AUDIO_USAGE: AudioUsage = { milliseconds: 0, characters: 0, input: 0, output: 0 };

/** 音频价目的一行：一个精确模型名，一种单位，一个价。 */
export type AudioRate =
  | { match: string; unit: 'second'; nanos: number }
  | { match: string; unit: 'character'; nanos: number }
  | { match: string; unit: 'token'; input: number; output: number };

/**
 * 音频价目表。**先读模型资料**：`catalog/models.json` 里带「按秒 / 按字符」官方价的条目
 * 直接变成这里的一行——同一个数既喂账本又喂页面，改价 = 改那份可审查的 JSON。
 *
 * 还没进资料的几行留在这张表里（Qwen 合成按字符 / 按 token、OpenAI 官网价），数值与
 * Qwen LB 的「语音计价」页同一组（人民币按 7.2 折成纳美元）。一行进资料后就该从这里删掉。
 */
export const AUDIO_RATES: AudioRate[] = [
  // 资料里的官方指导价：按秒（转写）/ 按字符（合成）。
  ...CATALOG_UNIT_NANOS.map(
    (entry): AudioRate =>
      entry.unit === 'second'
        ? { match: entry.match, unit: 'second', nanos: entry.nanos }
        : { match: entry.match, unit: 'character', nanos: entry.nanos },
  ),
  // 还没进资料的几行。
  { match: 'qwen3-tts-flash', unit: 'character', nanos: 11_111 },
  { match: 'qwen-audio-3.1-tts-flash', unit: 'token', input: 208_333_333, output: 1_666_666_667 },
  { match: 'cosyvoice-v3.5-flash', unit: 'character', nanos: 11_111 },
  { match: 'cosyvoice-v3.5-plus', unit: 'character', nanos: 20_833 },
  // OpenAI：同一批型号也可能挂在 `openai-audio` 这条通用协议上。
  { match: 'gpt-4o-mini-transcribe', unit: 'second', nanos: 50_000 },
  { match: 'gpt-4o-transcribe', unit: 'second', nanos: 100_000 },
  { match: 'whisper-1', unit: 'second', nanos: 100_000 },
  { match: 'tts-1-hd', unit: 'character', nanos: 30_000 },
  { match: 'tts-1', unit: 'character', nanos: 15_000 },
  { match: 'gpt-4o-mini-tts', unit: 'character', nanos: 15_000 },
  // Microsoft Edge TTS（公开免费神经语音服务，模型费恒为 0，仅收 Norm 正常转发 Gas）。
  { match: 'edge-tts', unit: 'character', nanos: 0 },
];

/** 一个型号的音频价；没收录就是 null（不是兜底价）。 */
export function audioRateFor(model: string): AudioRate | null {
  return exactMatch(AUDIO_RATES, model);
}

/** 一笔音频账：按哪条规则、哪种单位、收多少纳美元。 */
export type AudioQuote = {
  match: string;
  unit: AudioRate['unit'];
  nanos: number;
};

/**
 * 把一次音频调用的用量折成钱。型号没有音频价目就是 null——调用方在转发之前就该拒掉，
 * 这里再回一次 null 是让「先拒后算」这条路各自独立成立。
 *
 * `priceRateBps` 是这一单的挂牌倍率（基点，10000 = 官方指导价）：公开上架的型号按
 * 倍率结算，与文本侧 `listingAnchor` 同一个公式。自有上游 / 没上架的一律 10000。
 */
export function quoteAudio(
  model: string,
  usage: AudioUsage,
  priceRateBps: number = MAX_PRICE_RATE_BPS,
): AudioQuote | null {
  const rate = audioRateFor(model);
  if (rate === null) return null;
  if (rate.unit === 'second') {
    const raw = Math.round((Math.max(usage.milliseconds, 0) * rate.nanos) / 1000);
    return { match: rate.match, unit: rate.unit, nanos: applyBps(raw, priceRateBps) };
  }
  if (rate.unit === 'character') {
    return { match: rate.match, unit: rate.unit, nanos: applyBps(Math.max(usage.characters, 0) * rate.nanos, priceRateBps) };
  }
  return {
    match: rate.match,
    unit: rate.unit,
    nanos: applyBps(
      nanos(Math.max(usage.input, 0), rate.input) + nanos(Math.max(usage.output, 0), rate.output),
      priceRateBps,
    ),
  };
}

/* ── 图像：按张 ──────────────────────────────────────────────────────
 *
 * 一张图的价钱不是 token 的函数：上游的 Responses 里那个 `image_generation_call` 只回
 * base64，用量只报宿主模型那几十个 token，图本身生成花了多少 token 根本不出现。按 token
 * 计一笔图钱会得到「两万纳美元」这种数字，差着三四个数量级。
 *
 * 所以图像价目单独一张表，单位是**每张图**，按质量分档：上游的图片 token 与像素数成正比，
 * 官方价目表也是按「质量 + 尺寸」给的。与音频同一条纪律——**没有兜底价**：认不出的型号在
 * 转发之前就拒（`image_model_unpriced`）。
 */

/** 图像价目的一行：一个精确模型名，一张 1024×1024 的图的价（纳美元），按质量分档。 */
export type ImageRate = {
  match: string;
  nanos: { low: number; medium: number; high: number };
};

/**
 * 图像价目表。数值取 OpenAI 官方公布的每张价（2026-11，1024×1024、各质量档），
 * 与 `AUDIO_RATES` 一样只做一件事：让账本里的钱与上游自己的账单在同一个量级上。
 *
 * `gpt-image-2` 是按 token 计价的新型号，这里取它被公开换算出来的每张价
 * （低 $0.006 / 中 $0.053 / 高 $0.211）。
 */
export const IMAGE_RATES: ImageRate[] = [
  // 2.5 / 2.6 的分档价官方还没单列，先按同一代 gpt-image-2 的每张价收：
  // 同一家的图片 token 价这几代没变过，宁可先与同代对齐，也不凭空发明一个数。
  { match: 'gpt-image-2.6-sunburst', nanos: { low: 6_000_000, medium: 53_000_000, high: 211_000_000 } },
  { match: 'gpt-image-2.6-flare', nanos: { low: 6_000_000, medium: 53_000_000, high: 211_000_000 } },
  { match: 'gpt-image-2.5-sunburst', nanos: { low: 6_000_000, medium: 53_000_000, high: 211_000_000 } },
  { match: 'gpt-image-2.5-flare', nanos: { low: 6_000_000, medium: 53_000_000, high: 211_000_000 } },
  { match: 'gpt-image-2', nanos: { low: 6_000_000, medium: 53_000_000, high: 211_000_000 } },
  { match: 'gpt-image-1.5', nanos: { low: 9_000_000, medium: 34_000_000, high: 133_000_000 } },
  { match: 'gpt-image-1-mini', nanos: { low: 5_000_000, medium: 11_000_000, high: 36_000_000 } },
  { match: 'gpt-image-1', nanos: { low: 11_000_000, medium: 42_000_000, high: 167_000_000 } },
];

/** 一个型号的图像价；没收录就是 null（不是兜底价）。 */
export function imageRateFor(model: string): ImageRate | null {
  return exactMatch(IMAGE_RATES, model);
}

/** 一次图像调用的用量事实：画了几张、每张多少像素、按哪一档质量。 */
export type ImageUsage = {
  count: number;
  /** 一张图的像素数（多张时取上游回显的那一张：一次调用只画一张）。 */
  pixels: number;
  quality: 'low' | 'medium' | 'high';
};

/** 没有任何用量的一笔（失败的调用、非图像调用都用它）。 */
export const ZERO_IMAGE_USAGE: ImageUsage = { count: 0, pixels: 0, quality: 'medium' };

/** 一笔图像账：按哪条规则、一张多少钱、一共收多少纳美元。 */
export type ImageQuote = { match: string; unit: 'image'; per_image_nanos: number; nanos: number };

/** 1K 方图的像素数：价目表里的那一档就是以它为基准的。 */
const IMAGE_BASE_PIXELS = 1024 * 1024;

/**
 * 把一次图像调用的用量折成钱。型号没有图像价目就是 null——入口已经拒过一次，这里再回一次
 * null 是让「先拒后算」这条路各自独立成立。
 *
 * `priceRateBps` 是这一单的挂牌倍率（基点，10000 = 官方每张价）：公开上架的图像型号按倍率
 * 结算，与 `listingAnchor`（token）、`quoteAudio`（按秒 / 按字符）同一个公式；自有上游与
 * 没上架的一律 10000。
 *
 * 尺寸按像素数等比折算：上游的图片 token 与像素成正比，所以 1536×1024 不会被当成 1024×1024
 * 的价。像素数只收在上限的 1/4 到 4 倍之间——再离谱的尺寸不是价格问题，是上游回了坏数据。
 */
export function quoteImage(
  model: string,
  usage: ImageUsage,
  priceRateBps: number = MAX_PRICE_RATE_BPS,
): ImageQuote | null {
  const rate = imageRateFor(model);
  if (rate === null) return null;
  const perImage = applyBps(rate.nanos[usage.quality], priceRateBps);
  const pixels = usage.pixels > 0 ? usage.pixels : IMAGE_BASE_PIXELS;
  const clamped = Math.min(Math.max(pixels, IMAGE_BASE_PIXELS / 4), IMAGE_BASE_PIXELS * 4);
  const scaled = Math.round((perImage * clamped) / IMAGE_BASE_PIXELS);
  return {
    match: priceRateBps === MAX_PRICE_RATE_BPS ? rate.match : `${rate.match}@${priceRateBps}bps`,
    unit: 'image',
    per_image_nanos: scaled,
    nanos: scaled * Math.max(usage.count, 0),
  };
}

/**
 * 上架后的挂单价：一张图在各质量档要多少纳美元（`priceRateBps` = 官方价的百分之多少）。
 *
 * 与 `rateBps` / 音频那条的分工一样：`rateBps` 回「纳美元 / 1M token」，`quoteAudio` 回
 * 「纳美元 / 秒或字符」，这里回「纳美元 / 张」——三种单位不可能折成同一个数，所以各回各的。
 * 页面拿它显示「上架后这张图卖多少钱」，账本走 `quoteImage` 的倍率参数算同一件事。
 */
export function imageRatesAtBps(
  model: string,
  priceRateBps: number,
): { low: number; medium: number; high: number } | null {
  const rate = imageRateFor(model);
  if (rate === null) return null;
  return {
    low: applyBps(rate.nanos.low, priceRateBps),
    medium: applyBps(rate.nanos.medium, priceRateBps),
    high: applyBps(rate.nanos.high, priceRateBps),
  };
}

/* ── 视频：按分辨率分档的每秒单价 ──────────────────────────────────
 *
 * 视频生成按「计费秒数 × 分辨率单价」计费（与图像同理，没有兜底价：认不出的型号或
 * 不支持的分辨率在转发前即 400 拒绝）。官方价以 PixVerse 225 Credits = $1 精确换算：
 *   - pixverse-v7（有声无声同价）：
 *       480p  8 Credits/s  = 35,555,556 nUSD/s
 *       720p  16 Credits/s = 71,111,111 nUSD/s
 *       1080p 32 Credits/s = 142,222,222 nUSD/s
 *       2k    60 Credits/s = 266,666,667 nUSD/s
 *   - pixverse-v6（标准档取无声价，开启音频按官方档位上浮）：
 *       480p  7 Credits/s  = 31,111,111 nUSD/s（有声 9 Credits/s = 40,000,000）
 *       720p  9 Credits/s  = 40,000,000 nUSD/s（有声 12 Credits/s = 53,333,333）
 *       1080p 18 Credits/s = 80,000,000 nUSD/s（有声 23 Credits/s = 102,222,222）
 */

export type VideoResolutionKey = '480p' | '720p' | '1080p' | '2k';

/** 视频价目的一行：一个精确模型名，各分辨率每秒单价（纳美元 / 秒）。 */
export type VideoRate = {
  match: string;
  nanos: Partial<Record<VideoResolutionKey, number>>;
  /** 开启同步音频时的各分辨率单价；省略表示与无声同价（如 pixverse-v7、magi-2）。 */
  audio_nanos?: Partial<Record<VideoResolutionKey, number>>;
  /**
   * 输入参考视频的每秒单价（纳美元 / 秒）：
   *   - 省略：与输出分辨率单价同价（PixVerse V7 规则：输出秒数 + 参考视频秒数）；
   *   - 0：参考视频不额外计费（Sand.AI MAGI-2）；
   *   - 正整数：独立按参考视频输入时长计费（Sand.AI MAGI-2.5：$0.048/s，占输出价 3/5）。
   */
  input_video_nanos?: number;
};

export const VIDEO_RATES: VideoRate[] = [
  {
    match: 'pixverse-v7',
    nanos: {
      '480p': 35_555_556,
      '720p': 71_111_111,
      '1080p': 142_222_222,
      '2k': 266_666_667,
    },
  },
  {
    match: 'pixverse-v6',
    nanos: {
      '480p': 31_111_111,
      '720p': 40_000_000,
      '1080p': 80_000_000,
    },
    audio_nanos: {
      '480p': 40_000_000,
      '720p': 53_333_333,
      '1080p': 102_222_222,
    },
  },
  {
    // Sand.AI MAGI-2 官方实时价：1080p 统一 $0.08/s（含原生同步音频，输入参考视频不计费）。
    match: 'magi-2',
    nanos: {
      '1080p': 80_000_000,
    },
    input_video_nanos: 0,
  },
  {
    // Sand.AI MAGI-2.5 官方实时价：1080p 输出 $0.08/s（¥0.50/s），输入参考视频 $0.048/s（¥0.30/s）。
    match: 'magi-2-5',
    nanos: {
      '1080p': 80_000_000,
    },
    input_video_nanos: 48_000_000,
  },
];

/** 一个型号的视频价目；没收录就是 null（没有兜底价）。 */
export function videoRateFor(model: string): VideoRate | null {
  return exactMatch(VIDEO_RATES, model);
}

/** 一次视频调用的计费事实：分辨率、输出秒数、参考视频计费秒数与是否生成同步音频。 */
export type VideoUsage = {
  resolution: VideoResolutionKey;
  durationSeconds: number;
  inputVideoSeconds?: number;
  generateAudio?: boolean;
};

export type VideoQuote = {
  match: string;
  unit: 'second';
  per_second_nanos: number;
  billable_seconds: number;
  nanos: number;
};

/**
 * 把一次视频生成折成钱。型号未收录或不支持所选分辨率时返回 null。
 *
 * `priceRateBps` 是这一单的挂牌倍率（基点，10000 = 100% 官方价）：公开上架的视频型号
 * 按倍率结算，与 token / 音频 / 图像同一条公式；自有上游恒为 10000。
 */
export function quoteVideo(
  model: string,
  usage: VideoUsage,
  priceRateBps: number = MAX_PRICE_RATE_BPS,
): VideoQuote | null {
  const rate = videoRateFor(model);
  if (rate === null) return null;
  const table = usage.generateAudio && rate.audio_nanos ? rate.audio_nanos : rate.nanos;
  const basePerSec = table[usage.resolution];
  if (basePerSec === undefined) return null;
  const perSecond = applyBps(basePerSec, priceRateBps);
  const outputSeconds = Math.max(usage.durationSeconds, 0);
  const inputVideoSeconds = Math.max(usage.inputVideoSeconds ?? 0, 0);
  const match = priceRateBps === MAX_PRICE_RATE_BPS ? rate.match : `${rate.match}@${priceRateBps}bps`;
  if (rate.input_video_nanos === undefined) {
    const billableSeconds = outputSeconds + inputVideoSeconds;
    return {
      match,
      unit: 'second',
      per_second_nanos: perSecond,
      billable_seconds: billableSeconds,
      nanos: Math.round(perSecond * billableSeconds),
    };
  }
  const inputPerSecond = applyBps(rate.input_video_nanos, priceRateBps);
  const billedInputSeconds = rate.input_video_nanos > 0 ? inputVideoSeconds : 0;
  return {
    match,
    unit: 'second',
    per_second_nanos: perSecond,
    billable_seconds: outputSeconds + billedInputSeconds,
    nanos: Math.round(perSecond * outputSeconds + inputPerSecond * billedInputSeconds),
  };
}

/** 上架后的挂单价：每秒在各分辨率档要多少纳美元。 */
export function videoRatesAtBps(
  model: string,
  priceRateBps: number,
): Partial<Record<VideoResolutionKey, number>> | null {
  const rate = videoRateFor(model);
  if (rate === null) return null;
  const out: Partial<Record<VideoResolutionKey, number>> = {};
  for (const key of ['480p', '720p', '1080p', '2k'] as const) {
    const val = rate.nanos[key];
    if (val !== undefined) out[key] = applyBps(val, priceRateBps);
  }
  return out;
}
