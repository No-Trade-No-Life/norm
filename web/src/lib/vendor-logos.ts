/**
 * 厂商图标：厂商 id → 静态资源名。
 *
 * 图标都是**单色品牌标记**（来源与许可见 `web/public/vendors/ATTRIBUTION.md`），
 * 页面用 CSS mask 渲染：图形取它的形状，颜色取它旁边那行字的颜色。这样深色主题、
 * 分组头、详情徽章里都不用各配一份彩色版本，也不会有一家彩色 logo 把表格打散。
 *
 * 没登记的厂商不硬造图标：`unknown` 与以后新增、还没配图标的厂商都返回 null，
 * 调用方只显示文字——一个通用占位符会假装我们知道那是谁的标志。
 */
export const VENDOR_ICONS: Record<string, string> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  deepseek: 'deepseek',
  // 通义千问：用 Qwen 的标记，它就是这个厂商对外露出的产品名。
  alibaba: 'alibaba',
  zhipu: 'zhipu',
  moonshot: 'moonshot',
  bytedance: 'bytedance',
  baidu: 'baidu',
  tencent: 'tencent',
  minimax: 'minimax',
  meta: 'meta',
  mistral: 'mistral',
  xai: 'xai',
  perplexity: 'perplexity',
  xiaomi: 'xiaomi',
  stepfun: 'stepfun',
  meituan: 'meituan',
  elevenlabs: 'elevenlabs',
  pixverse: 'pixverse',
  sandai: 'sandai',
  microsoft: 'microsoft',
  typesafe: 'typesafe',
  cloudflare: 'cloudflare',
  ant: 'ant',
  naive: 'naive',
};

/** 厂商图标的 URL；没配图标就是 null（不猜、不放占位符）。 */
export function vendorIconUrl(vendor: string): string | null {
  const slug = VENDOR_ICONS[vendor];
  return slug === undefined ? null : `/vendors/${slug}.svg`;
}
