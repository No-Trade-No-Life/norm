const SIGNIFICANT_DIGITS = 3;

/**
 * 数值 → 十进制文本：三位**有效数字**，至少两位小数，第二位之后的零收掉。
 *
 * 不用 `toPrecision`：它给出 `7.5e-4` 这种指数写法，而账本要的是能一眼读的十进制。
 */
function decimal(value: number): string {
  const abs = Math.abs(value);
  const exponent = abs === 0 ? 0 : Math.floor(Math.log10(abs));
  // 三位有效数字落在小数第几位：0.00075 → 第 6 位；0.08 → 第 4 位；44.66 → 第 2 位。
  const decimals = Math.min(12, Math.max(2, SIGNIFICANT_DIGITS - 1 - exponent));
  const [whole, fraction = ''] = value.toFixed(decimals).split('.');
  return `${whole}.${fraction.slice(0, 2)}${fraction.slice(2).replace(/0+$/, '')}`;
}

/**
 * 纳美元 → 人类可读。1e9 = $1。
 *
 * 按**有效数字**给位数，不按固定小数位：同一个账本里既有 $0.00075 的一次搜索，也有 $0.08
 * 的一张图、$0.95 的余额。固定小数位会让小额只剩一位有效数字（0.00075 → $0.0008，读起来
 * 像多收了 7%）；固定的有效位数让每一档都留三位——量级不同，精度一致。
 *
 * 两条护栏：不小于一分时至少给到分（$44.66 不会被印成 $45），末尾的零只在第二位小数之后
 * 才收掉（$1.50 仍是 $1.50，$0.000750 收成 $0.00075）。
 */
export function usd(nanos: number | null | undefined): string {
  if (nanos === null || nanos === undefined) return '—';
  if (nanos === 0) return '$0';
  return `$${decimal(nanos / 1_000_000_000)}`;
}

/**
 * 一笔费用**自己**的那一面：整数纳美元，不折算、不舍位。
 *
 * Token 费与 Gas 费是账本里两个「加起来等于总消费」的数（消费记录表就是这么排的）。它们
 * 必须精确：750,000 折成美元印作 $0.0008，读的人再拿两列相加就对不上总消费了。所以这两列
 * 直接给整数，单位写在值里（同一张表里还有 token 数与毫秒，不写单位的数字迟早被当美元）。
 *
 * 总费用、余额、收益这些**合计**仍用 `usd()`：那里要的是量级，不是最后一位。
 */
export function nusd(nanos: number | null | undefined): string {
  if (nanos === null || nanos === undefined) return '—';
  return `${Math.round(nanos).toLocaleString('en-US')} nUSD`;
}

/** 带符号：入账为正、出账为负。 */
export function signedUsd(nanos: number): string {
  const body = usd(Math.abs(nanos));
  return nanos < 0 ? `−${body}` : `+${body}`;
}

export function when(seconds: number | null | undefined): string {
  if (!seconds) return '—';
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function shortAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function shortHash(hash: string | null | undefined): string {
  if (!hash) return '—';
  return hash.length <= 20 ? hash : `${hash.slice(0, 12)}…${hash.slice(-8)}`;
}

export function latency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/**
 * 紧凑计数：三位有效数字 + 按量级进位（`1.23k` / `12.3k` / `123k` / `1.23M` / `1.23B`）。
 *
 * 旧的 `tokens()` 只会除以 1000：到百万级就印成 `1235k`——量级错位，还得在脑子里再除一次。
 * 这一套与 `usd()` 同一条规则：精度按有效数字给（量级不同、相对精度一致），整数尾零收掉
 * （`1k` 不是 `1.00k`）。四舍五入顶到 1000 时进位到下一档（`999,950 → 1M`，不会出现 `1000k`）。
 *
 * 这是全站唯一的紧凑计数：总量卡、逐笔表、图表轴与提示都走这里，不再各写一套档位。
 * 要精确值（对账、悬停提示）用 `tokenExact()`，不要从紧凑文本反推。
 */
const COMPACT_TIERS: readonly (readonly [number, string])[] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'k'],
];

function compactScaled(scaled: number): string {
  if (scaled >= 100) return String(Math.round(scaled));
  if (scaled >= 10) return String(Number(scaled.toFixed(1)));
  return String(Number(scaled.toFixed(2)));
}

export function compactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs < 1000) {
    const rounded = Math.round(abs);
    if (rounded < 1000) return `${sign}${rounded}`;
    // 999.6 舍入后越过千位门槛：直接按 k 档的下沿印（下面循环以 1000 为门槛，进不来）。
    return `${sign}1k`;
  }
  for (let i = 0; i < COMPACT_TIERS.length; i++) {
    if (abs < COMPACT_TIERS[i][0]) continue;
    // 999,950 舍入后是 1000k：向上升一档（数组下标减一即更大的量级），印成 `1M`。
    let tier = i;
    for (;;) {
      const [divisor, suffix] = COMPACT_TIERS[tier];
      const text = compactScaled(abs / divisor);
      if (Number(text) >= 1000 && tier > 0) {
        tier -= 1;
        continue;
      }
      return `${sign}${text}${suffix}`;
    }
  }
  return `${sign}${compactScaled(abs / 1e12)}T`;
}

/** Token 总量：紧凑计数（见 `compactNumber`）。缺值是破折号。 */
export function tokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return compactNumber(value);
}

/**
 * Token 精确值：整数 + 千分位，不折算、不舍位。
 *
 * 紧凑计数只答「量级是多少」；逐笔记录、对账与悬停提示要的是账本原值——
 * `1.23k` 反推不出到底是 1230 还是 1234。
 */
export function tokenExact(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return Math.round(value).toLocaleString('en-US');
}

export function safeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * 上游在页面上叫什么：有标签用标签，没有就用主机名。
 *
 * 标签是可选的（`null` = 没填），但页面上总得有个能认人的字。主机名是这条上游自己的
 * `base_url` 说了算的那一段，谁看都一样，也不会是空的——所以空标签退回它，而不是
 * 编一个「未命名」出来占位。
 */
export function providerName(label: string | null | undefined, host: string): string {
  const text = label?.trim() ?? '';
  if (text !== '') return text;
  return host.trim() !== '' ? host : '—';
}

/** 占比：`cached / input`。缓存命中率是账本上最值得盯的一个比值。 */
export function percent(part: number | null | undefined, whole: number | null | undefined): string {
  if (!whole || whole <= 0 || part === null || part === undefined) return '0%';
  return `${Math.round((part / whole) * 100)}%`;
}

/**
 * 官方价：纳美元 / 1M token → 每百万 token 的美元。
 *
 * 与 `usd()` 同一条格式（三位有效数字），只是数值本身是「每百万 token 的价」：价目表里
 * 常有 $0.075 这种单价，四舍五入到分（$0.08）会让「官方价」这个锚点先自己失真。
 */
export function perMillion(nanos: number): string {
  if (nanos === 0) return '$0';
  return `$${decimal(nanos / 1_000_000_000)}`;
}

/**
 * 地址的缩略形态：前 4 位 + … + 后 4 位。
 *
 * 用地址而不是 id，是因为地址（Ed25519 公钥）走到哪儿都能自证是谁；
 * 缩略只是别让一列 44 个字符把表格撑爆，完整值挂在 title 上。
 */
export function shortKey(address: string | null | undefined): string {
  if (!address) return '—';
  if (address.length <= 10) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * 速度：`88 tok/s`。一位小数就够——第四位有效数字不改变账本上的任何判断。
 */
export function tps(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} tok/s`;
}

/**
 * 一笔调用的速度：输出 token ÷ 总耗时。
 *
 * 为什么不扣首字：等首字的时间也是用户等掉的时间，端到端才是「这些字到手有多快」。
 * 更要紧的是，扣掉首字之后剩下的只是「首字之后的出字速度」，而那个数取决于上游什么时候
 * 攒批下发——一帧塞进几百 token 时它会读出上千 tok/s，是个假读数；Σtoken ÷ Σ总耗时
 * 无论怎么下发都成立。
 *
 * 非流式也有这个数：只要真的产出了字，就有「多久拿到多少个字」。
 */
export function requestTps(outputTokens: number, latencyMs: number): number | null {
  if (outputTokens <= 0 || latencyMs <= 0) return null;
  return (outputTokens / latencyMs) * 1000;
}

const BYTE_TIERS: readonly (readonly [number, string])[] = [
  [1e12, 'TB'],
  [1e9, 'GB'],
  [1e6, 'MB'],
  [1e3, 'KB'],
];

/**
 * 流量字节数（十进制 SI 单位：B / KB / MB / GB / TB，三位有效数字刻度）。
 * 与网络带宽、Cloudflare 账单口径保持一致，缺值为破折号。
 */
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs === 0) return '0 B';
  if (abs < 1_000) return `${sign}${Math.round(abs)} B`;
  for (let i = 0; i < BYTE_TIERS.length; i++) {
    if (abs < BYTE_TIERS[i][0]) continue;
    let tier = i;
    for (;;) {
      const [divisor, unit] = BYTE_TIERS[tier];
      const text = compactScaled(abs / divisor);
      if (Number(text) >= 1_000 && tier > 0) {
        tier -= 1;
        continue;
      }
      return `${sign}${text} ${unit}`;
    }
  }
  return `${sign}${compactScaled(abs / 1e12)} TB`;
}

/** 精确字节数（整数千分位 + B），用于 Tooltip 与对账明细。 */
export function bytesExact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(value).toLocaleString('en-US')} B`;
}

/** AWS EC2 us-east-1 首档公网出站官方单价（USD / 十进制 GB，1 GB = 1e9 B）。 */
export const EGRESS_USD_PER_GB_AWS_US_EAST = 0.09;

/** AWS 亚太（ap-southeast-1）/ GCP Premium 公网出站对照单价（USD / 十进制 GB）。 */
export const EGRESS_USD_PER_GB_APAC_GCP = 0.12;

export type EgressSavingsEstimate = {
  /** 折半等效公网出站字节数（中转收发对称，仅 ② 发上游 + ④ 回客户端计入云厂商出站）。 */
  egressBytes: number;
  /** 按 AWS 美东 $0.09/GB 折算的等效节省费用（nUSD，1e9 = $1）。 */
  usEastNanos: number;
  /** 按 AWS 亚太 / GCP $0.12/GB 折算的对照节省费用（nUSD，1e9 = $1）。 */
  apacGcpNanos: number;
};

/**
 * 将口径一四段总流量折算为等效传统公有云公网出站费用。
 * 传统公有云实行「入站免费、出站计费」，因此按 `trafficBytes / 2` 折半计算等效出站流量；
 * 又因 1 USD = 1e9 nUSD 且 1 GB = 1e9 B，两者 1e9 恰好约消，`egressBytes * usdPerGb` 即为 nUSD。
 */
export function estimateEgressSavings(trafficBytes: number | null | undefined): EgressSavingsEstimate {
  if (trafficBytes === null || trafficBytes === undefined || !Number.isFinite(trafficBytes) || trafficBytes <= 0) {
    return { egressBytes: 0, usEastNanos: 0, apacGcpNanos: 0 };
  }
  const egressBytes = trafficBytes / 2;
  return {
    egressBytes,
    usEastNanos: Math.round(egressBytes * EGRESS_USD_PER_GB_AWS_US_EAST),
    apacGcpNanos: Math.round(egressBytes * EGRESS_USD_PER_GB_APAC_GCP),
  };
}
