import type { Consumer, ConsumerModelsMode, ConsumerSelf } from '../types';

/**
 * 下游消费者策略的纯逻辑：金额、倍率、状态的换算都在这里，不碰 React。
 *
 * 这些函数存在的唯一理由是**精度**。策略是从人手里的一串字（`$12.50`）变成库里一个整数
 * 纳美元字段的，中间任何一步用浮点乘法（`12.5 * 1e9`）都会在某个金额上悄悄偏一点——
 * 偏移之后「已用 + 剩余 = 上限」就不再成立，而用户只能看见两个对不上的数。
 * 所以金额一律**按字符串逐位搬**：小数点前搬进整数部分，小数点后补零搬进小数部分，
 * 全程只做整数运算（BigInt），最后再落回安全整数。
 */

export const NANOS_PER_USD = 1_000_000_000;

/** 倍率上限（基点）：10000 = 100%，与后端 `MAX_PRICE_RATE_BPS` 同源。 */
export const MAX_RATE_BPS = 10_000;

/** 界面允许填的最小倍率：1% = 100 bps。比它更窄的限价请直接用主账户的 BUY LIMIT。 */
export const MIN_RATE_BPS = 100;

export type ParseFailure = 'invalid' | 'too_precise' | 'too_large';

export type NanosParse = { ok: true; nanos: number | null } | { ok: false; reason: ParseFailure };

export type BpsParse = { ok: true; bps: number | null } | { ok: false; reason: ParseFailure | 'out_of_range' };

/** 去掉货币符号、千位分隔符与空白：`$ 1,234.50` 是人会贴进来的形状。 */
function cleanNumberText(text: string): string {
  return text.replace(/[$,\s]/g, '');
}

/**
 * 美元文本 → 纳美元整数（null = 无上限 / 留空）。
 *
 * 小数最多 9 位：纳美元本来就只到小数点后 9 位，再细的位数在账本里不存在。超出的位数
 * 不四舍五入——那是**改**用户填的数；宁可让他改一位，也不要悄悄挪走一个纳美元。
 */
export function parseUsdInput(text: string): NanosParse {
  const cleaned = cleanNumberText(text);
  if (cleaned === '' || cleaned === '.') return { ok: true, nanos: null };
  if (!/^\d*\.?\d*$/.test(cleaned)) return { ok: false, reason: 'invalid' };

  const [wholePart = '', fractionPart = ''] = cleaned.split('.');
  const whole = wholePart.replace(/^0+(?=\d)/, '') || '0';
  const fraction = fractionPart.replace(/0+$/, '');
  if (fraction.length > 9) return { ok: false, reason: 'too_precise' };

  const nanos = BigInt(whole) * BigInt(NANOS_PER_USD) + BigInt(fraction.padEnd(9, '0') || '0');
  if (nanos > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, reason: 'too_large' };
  return { ok: true, nanos: Number(nanos) };
}

/**
 * 纳美元整数 → 输入框里的美元文本。
 *
 * 不用 `nanos / 1e9` 再 `toString()`：那条路会把 19.9 印成 `19.900000000000002`，
 * 用户第二次打开弹窗就得先删掉一串 0。整数除法与取余是精确的，末尾的零再手动收掉。
 */
export function formatUsdInput(nanos: number | null): string {
  if (nanos === null) return '';
  const whole = Math.floor(nanos / NANOS_PER_USD);
  const fraction = String(nanos % NANOS_PER_USD)
    .padStart(9, '0')
    .replace(/0+$/, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}

/**
 * 百分比文本 → 基点整数（null = 继承主账户 BUY LIMIT）。
 *
 * 基点只有两位小数余量（1% = 100 bps 到 100% = 10000 bps），所以小数最多两位；
 * 范围钉在 1%–100%：0 会让这把钥匙在公开市场一单都成不了，写起来却像「不限」。
 */
export function parsePercentInput(text: string): BpsParse {
  const cleaned = cleanNumberText(text).replace(/%/g, '');
  if (cleaned === '' || cleaned === '.') return { ok: true, bps: null };
  if (!/^\d*\.?\d*$/.test(cleaned)) return { ok: false, reason: 'invalid' };

  const [wholePart = '', fractionPart = ''] = cleaned.split('.');
  const whole = wholePart.replace(/^0+(?=\d)/, '') || '0';
  const fraction = fractionPart.replace(/0+$/, '');
  if (fraction.length > 2) return { ok: false, reason: 'too_precise' };

  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0') || '0');
  if (!Number.isSafeInteger(bps) || bps > MAX_RATE_BPS * 10) return { ok: false, reason: 'too_large' };
  if (bps < MIN_RATE_BPS || bps > MAX_RATE_BPS) return { ok: false, reason: 'out_of_range' };
  return { ok: true, bps };
}

/** 基点整数 → 百分比文本：8000 → `80`，3333 → `33.33`。 */
export function formatPercentInput(bps: number | null): string {
  if (bps === null) return '';
  const whole = Math.floor(bps / 100);
  const fraction = String(bps % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}

/**
 * 这把钥匙现在被谁拦着。顺序就是后端的检查顺序：停用先于过期、过期先于预算——
 * 同时命中两条时，先说先拦住它的那一条，用户才不会去清一个不是原因的原因。
 */
export type ConsumerStatus = 'active' | 'disabled' | 'expired' | 'exhausted';

export function consumerStatus(
  consumer: Pick<Consumer, 'enabled' | 'expires_at' | 'budget_nanos' | 'spent_nanos'>,
  nowSeconds: number,
): ConsumerStatus {
  if (!consumer.enabled) return 'disabled';
  if (consumer.expires_at !== null && nowSeconds >= consumer.expires_at) return 'expired';
  if (consumer.budget_nanos !== null && consumer.budget_nanos - consumer.spent_nanos <= 0) return 'exhausted';
  return 'active';
}

/**
 * 自查结果的状态：直接用服务端算好的 `expired` / `budget_exhausted`。
 *
 * 不在前端重算是因为「预算耗尽」的门槛里有一个最小余额（留一点钱才转得动），
 * 那个数是服务端的环境参数；前端猜一遍只会出现「页面说还有 3 分钱、调用却说没钱」。
 */
export function consumerSelfStatus(self: Pick<ConsumerSelf, 'enabled' | 'expired' | 'budget_exhausted'>): ConsumerStatus {
  if (!self.enabled) return 'disabled';
  if (self.expired) return 'expired';
  if (self.budget_exhausted) return 'exhausted';
  return 'active';
}

/** 预算已用比例（0..1）；无上限给 null——「随便用」和「用光了」不能长一个样。 */
export function budgetUsedRatio(spent: number, budget: number | null): number | null {
  if (budget === null) return null;
  if (budget <= 0) return 1;
  return Math.min(Math.max(spent / budget, 0), 1);
}

/**
 * 白名单输入 → 去重后的型号数组。逗号与换行都算分隔符：从清单里复制一列型号是最常见的动作，
 * 它落进输入框时通常是每行一个。空格不算分隔符——型号名里带空格的情况虽少，改写它更糟。
 */
export function parseModelList(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[\n,]+/)) {
    const model = raw.trim();
    if (model !== '') seen.add(model);
  }
  return [...seen];
}

/** 加入 / 移除一个型号，保持原顺序：列表的稳定比排序好看更要紧（人会记住自己加的顺序）。 */
export function toggleModel(models: readonly string[], model: string, present: boolean): string[] {
  const name = model.trim();
  if (name === '') return [...models];
  if (present) return models.includes(name) ? [...models] : [...models, name];
  return models.filter((item) => item !== name);
}

/** Unix 秒 → `<input type="datetime-local">` 认的本地时间串；null → 空串。 */
export function toDateTimeLocal(seconds: number | null): string {
  if (seconds === null) return '';
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `<input type="datetime-local">` → Unix 秒；空串或认不出的值给 null（= 永不过期）。 */
export function fromDateTimeLocal(value: string): number | null {
  const text = value.trim();
  if (text === '') return null;
  const ms = new Date(text).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/** 策略模型权限的取值就是这两个；放在这里是为了让表单与类型对得上同一份来源。 */
export const MODELS_MODES: readonly ConsumerModelsMode[] = ['all', 'allowlist'];
