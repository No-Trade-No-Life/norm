import { translate, type CopyKey, type Lang } from '../copy';
import type { ProtocolSchema } from '../types';
import { safeHost } from './format';
import { protocolLabel } from './labels';

export type ProviderPresetCategory = 'brands' | 'compatible' | 'subscriptions' | 'relays';

export type ProviderPresetFilter = 'all' | ProviderPresetCategory;

export type ProviderPresetFallbackIcon = 'plug' | 'audio' | 'search' | 'route' | 'server' | 'terminal';

export type ProviderPreset = {
  /** 唯一标识：区分官方品牌快捷预设（如 `brand-openai`）与通用兼容协议（如 `compat-openai-responses`）。 */
  id: string;
  /** 底层提交到后端的协议 id（始终以 `GET /api/v1/protocols` 返回清单为准）。 */
  protocol: string;
  category: ProviderPresetCategory;
  /** 卡片主标题（省略时使用 `protocolLabel(protocol, lang)`）。 */
  titleKey?: CopyKey;
  /** 卡片副标题（纯文本主机或端点形态）。 */
  subtitle?: string;
  /** 卡片副标题（双语字典键，优先于 `subtitle`）。 */
  subtitleKey?: CopyKey;
  /** 对应 `VENDOR_ICONS` 的品牌标记 slug；有值时由 `VendorLogo` 渲染单色品牌 Logo。 */
  vendor?: string;
  /** 无厂商 Logo 时的单色语义图标。 */
  fallbackIcon?: ProviderPresetFallbackIcon;
  /** 第三方兼容协议标识：卡片图标采用虚线边框，在视觉上与官方品牌端点区分。 */
  compatible?: boolean;
  /** 选中后自动预填的官方接口地址（仅对 `base_url` 可编辑的品牌预设生效）。 */
  defaultBaseUrl?: string;
  /** 卡片右上角轻量标签（如 OAuth / 免密钥 / 自建）。 */
  badgeKey?: CopyKey;
  /** 额外搜索关键词（别名、模型族、域名片段）。 */
  keywords?: readonly string[];
};

export type ProviderPresetCategoryMeta = {
  id: ProviderPresetCategory;
  labelKey: CopyKey;
  descKey: CopyKey;
};

export const PROVIDER_PRESET_CATEGORIES: readonly ProviderPresetCategoryMeta[] = [
  { id: 'brands', labelKey: 'pr.pick_cat_brands', descKey: 'pr.pick_cat_brands_desc' },
  { id: 'compatible', labelKey: 'pr.pick_cat_compatible', descKey: 'pr.pick_cat_compatible_desc' },
  { id: 'subscriptions', labelKey: 'pr.pick_cat_subscriptions', descKey: 'pr.pick_cat_subscriptions_desc' },
  { id: 'relays', labelKey: 'pr.pick_cat_relays', descKey: 'pr.pick_cat_relays_desc' },
];

/**
 * 上游提供商分类预设目录。
 *
 * 把平铺的长协议下拉拆成独立选型步骤：
 * 1. 品牌官方：主流厂商直接给品牌 Logo 与官方地址（四大通用方言厂商自动预填官方 Base URL）；
 * 2. 第三方兼容：明确标出 4 条核心线缆兼容协议（OpenAI Responses / Gemini Content Generation /
 *    Anthropic Messages / OpenAI Chat）及音频、搜索兼容协议，用于任意自定义或第三方上游；
 * 3. 订阅账号 / 聚合与中转：按接入主体与来源关系正交分组，所有官方品牌（含语音、视频与决策厂商）均归品牌官方。
 */
export const CURATED_PROVIDER_PRESETS: readonly ProviderPreset[] = [
  // ── 品牌官方（全球旗舰优先，自带官方地址预填）──────────────────────────────
  {
    id: 'brand-openai',
    protocol: 'openai-responses',
    category: 'brands',
    titleKey: 'pr.preset_brand_openai',
    subtitleKey: 'pr.preset_brand_openai_sub',
    vendor: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keywords: ['openai', 'gpt', 'o3', 'o4', 'codex', 'api.openai.com'],
  },
  {
    id: 'brand-gemini',
    protocol: 'google-gemini',
    category: 'brands',
    titleKey: 'pr.preset_brand_gemini',
    subtitleKey: 'pr.preset_brand_gemini_sub',
    vendor: 'google',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keywords: ['google', 'gemini', 'ai studio', 'generativelanguage.googleapis.com'],
  },
  {
    id: 'brand-anthropic',
    protocol: 'anthropic-messages',
    category: 'brands',
    titleKey: 'pr.preset_brand_anthropic',
    subtitleKey: 'pr.preset_brand_anthropic_sub',
    vendor: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    keywords: ['anthropic', 'claude', 'sonnet', 'opus', 'haiku', 'api.anthropic.com'],
  },
  {
    id: 'brand-grok',
    protocol: 'openai-responses',
    category: 'brands',
    titleKey: 'pr.preset_brand_grok',
    subtitleKey: 'pr.preset_brand_grok_sub',
    vendor: 'xai',
    defaultBaseUrl: 'https://api.x.ai/v1',
    keywords: ['xai', 'grok', 'api.x.ai'],
  },
  // ── 品牌官方（后端固定基址协议）────────────────────────────────────────────
  {
    id: 'brand-deepseek',
    protocol: 'deepseek',
    category: 'brands',
    vendor: 'deepseek',
    keywords: ['deepseek', '深度求索', 'api.deepseek.com'],
  },
  {
    id: 'brand-qwen',
    protocol: 'qwen',
    category: 'brands',
    vendor: 'alibaba',
    keywords: ['qwen', 'alibaba', 'dashscope', '通义千问', '百炼', '阿里'],
  },
  {
    id: 'brand-minimax',
    protocol: 'minimax',
    category: 'brands',
    vendor: 'minimax',
    keywords: ['minimax', '稀宇', '国内', 'cn'],
  },
  {
    id: 'brand-minimax-intl',
    protocol: 'minimax-intl',
    category: 'brands',
    vendor: 'minimax',
    keywords: ['minimax', 'global', 'intl', '国际'],
  },
  {
    id: 'brand-moonshot',
    protocol: 'moonshot',
    category: 'brands',
    vendor: 'moonshot',
    keywords: ['moonshot', 'kimi', '月之暗面', '国内', 'cn'],
  },
  {
    id: 'brand-moonshot-intl',
    protocol: 'moonshot-intl',
    category: 'brands',
    vendor: 'moonshot',
    keywords: ['moonshot', 'kimi', '月之暗面', 'global', 'intl', '国际'],
  },
  {
    id: 'brand-zhipu',
    protocol: 'zhipu',
    category: 'brands',
    vendor: 'zhipu',
    keywords: ['zhipu', 'glm', 'bigmodel', '智谱', '国内'],
  },
  {
    id: 'brand-z-ai',
    protocol: 'z-ai',
    category: 'brands',
    vendor: 'zhipu',
    keywords: ['zhipu', 'z.ai', 'glm', '智谱', 'global', 'intl', '国际'],
  },
  {
    id: 'brand-volcengine',
    protocol: 'volcengine',
    category: 'brands',
    vendor: 'bytedance',
    keywords: ['bytedance', 'volcengine', 'ark', 'doubao', '字节', '火山方舟', '豆包'],
  },
  {
    id: 'brand-qianfan',
    protocol: 'qianfan',
    category: 'brands',
    vendor: 'baidu',
    keywords: ['baidu', 'qianfan', 'ernie', '百度', '千帆', '文心'],
  },
  {
    id: 'brand-hunyuan',
    protocol: 'hunyuan',
    category: 'brands',
    vendor: 'tencent',
    keywords: ['tencent', 'hunyuan', 'tokenhub', '腾讯', '混元'],
  },
  {
    id: 'brand-stepfun',
    protocol: 'stepfun',
    category: 'brands',
    vendor: 'stepfun',
    keywords: ['stepfun', '阶跃星辰'],
  },
  {
    id: 'brand-xiaomi-mimo',
    protocol: 'xiaomi-mimo',
    category: 'brands',
    vendor: 'xiaomi',
    keywords: ['xiaomi', 'mimo', '小米'],
  },
  {
    id: 'brand-longcat',
    protocol: 'longcat',
    category: 'brands',
    vendor: 'meituan',
    keywords: ['meituan', 'longcat', '美团'],
  },
  {
    id: 'brand-ant-ling',
    protocol: 'ant-ling',
    category: 'brands',
    vendor: 'ant',
    keywords: ['ant', 'ling', 'inclusionai', '蚂蚁', '百灵'],
  },
  {
    id: 'brand-naive',
    protocol: 'naive',
    category: 'brands',
    vendor: 'naive',
    keywords: ['naive', 'naiveai', 'naive-n0.5', 'naivert', 'api.naive.ai'],
  },
  {
    id: 'brand-elevenlabs',
    protocol: 'elevenlabs',
    category: 'brands',
    titleKey: 'pr.preset_brand_elevenlabs',
    vendor: 'elevenlabs',
    subtitleKey: 'pr.preset_sub_audio',
    keywords: ['elevenlabs', 'tts', 'stt', 'voice', 'audio', '语音', '合成', '转写'],
  },
  {
    id: 'brand-edge-tts',
    protocol: 'edge-tts',
    category: 'brands',
    titleKey: 'pr.preset_brand_edge_tts',
    vendor: 'microsoft',
    badgeKey: 'pr.preset_badge_keyless',
    subtitleKey: 'pr.preset_sub_tts_free',
    keywords: ['edge', 'tts', 'microsoft', 'speech', 'free', 'keyless', '微软', '语音', '免费'],
  },
  {
    id: 'brand-pixverse',
    protocol: 'pixverse',
    category: 'brands',
    titleKey: 'pr.preset_brand_pixverse',
    vendor: 'pixverse',
    subtitleKey: 'pr.preset_sub_video',
    keywords: ['pixverse', 'video', '爱诗', '视频'],
  },
  {
    id: 'brand-sand-ai',
    protocol: 'sand-ai',
    category: 'brands',
    titleKey: 'pr.preset_brand_sand_ai',
    vendor: 'sandai',
    subtitleKey: 'pr.preset_sub_sand_ai',
    keywords: ['sand', 'sand.ai', 'sandai', 'magi', 'magi-2', 'video', '视频', '国际'],
  },
  {
    id: 'brand-sand-ai-cn',
    protocol: 'sand-ai-cn',
    category: 'brands',
    titleKey: 'pr.preset_brand_sand_ai_cn',
    vendor: 'sandai',
    subtitleKey: 'pr.preset_sub_sand_ai_cn',
    keywords: ['sand', 'sandai.cn', 'sandai', 'magi', 'magi-2', 'magi-2-5', 'video', '视频', '中国', '国内'],
  },
  {
    id: 'brand-typesafe',
    protocol: 'typesafe',
    category: 'brands',
    titleKey: 'pr.preset_brand_typesafe',
    vendor: 'typesafe',
    subtitleKey: 'pr.preset_sub_decision',
    keywords: ['typesafe', 'jev', 'decision', 'system one', '决策'],
  },

  // ── 第三方兼容（自定义 Base URL 标准协议）──────────────────────────────────
  {
    id: 'compat-openai-responses',
    protocol: 'openai-responses',
    category: 'compatible',
    titleKey: 'pr.preset_compat_openai_responses',
    subtitle: '{base}/responses',
    vendor: 'openai',
    compatible: true,
    keywords: ['openai', 'responses', 'compatible', 'custom', '兼容', '第三方'],
  },
  {
    id: 'compat-google-gemini',
    protocol: 'google-gemini',
    category: 'compatible',
    titleKey: 'pr.preset_compat_gemini',
    subtitle: '{base}/v1beta/...:generateContent',
    vendor: 'google',
    compatible: true,
    keywords: ['gemini', 'google', 'generateContent', 'content generation', 'compatible', '兼容', '第三方'],
  },
  {
    id: 'compat-anthropic-messages',
    protocol: 'anthropic-messages',
    category: 'compatible',
    titleKey: 'pr.preset_compat_anthropic',
    subtitle: '{base}/v1/messages',
    vendor: 'anthropic',
    compatible: true,
    keywords: ['anthropic', 'claude', 'messages', 'compatible', '兼容', '第三方'],
  },
  {
    id: 'compat-openai-chat',
    protocol: 'openai-chat',
    category: 'compatible',
    titleKey: 'pr.preset_compat_openai_chat',
    subtitle: '{base}/chat/completions',
    badgeKey: 'cn.direct_legacy',
    vendor: 'openai',
    compatible: true,
    keywords: ['openai', 'chat', 'completions', 'compatible', 'openrouter', 'groq', 'vllm', 'ollama', '兼容', '第三方'],
  },
  {
    id: 'compat-openai-audio',
    protocol: 'openai-audio',
    category: 'compatible',
    titleKey: 'pr.preset_compat_openai_audio',
    subtitle: '{base}/audio/*',
    fallbackIcon: 'audio',
    compatible: true,
    keywords: ['openai', 'audio', 'whisper', 'tts', 'stt', 'speech', 'transcription', '音频', '兼容'],
  },
  {
    id: 'compat-openai-search',
    protocol: 'openai-search',
    category: 'compatible',
    titleKey: 'pr.preset_compat_openai_search',
    subtitle: 'openai-search',
    fallbackIcon: 'search',
    compatible: true,
    keywords: ['openai', 'search', 'web search', '搜索', '联网', '兼容'],
  },

  // ── 订阅账号（OAuth / 托管订阅）────────────────────────────────────────────
  {
    id: 'sub-openai-oauth',
    protocol: 'openai-oauth',
    category: 'subscriptions',
    vendor: 'openai',
    badgeKey: 'pr.preset_badge_oauth',
    subtitleKey: 'pr.preset_sub_chatgpt',
    keywords: ['openai', 'chatgpt', 'oauth', 'codex', 'plus', 'pro', '订阅'],
  },
  {
    id: 'sub-github-copilot',
    protocol: 'github-copilot',
    category: 'subscriptions',
    vendor: 'microsoft',
    badgeKey: 'pr.preset_badge_oauth',
    subtitleKey: 'pr.preset_sub_copilot',
    keywords: ['github', 'copilot', 'microsoft', 'oauth', 'device', '订阅'],
  },
  {
    id: 'sub-xai-oauth',
    protocol: 'xai-oauth',
    category: 'subscriptions',
    vendor: 'xai',
    badgeKey: 'pr.preset_badge_oauth',
    subtitleKey: 'pr.preset_sub_xai_oauth',
    keywords: ['xai', 'grok', 'supergrok', 'oauth', 'device', '订阅'],
  },
  {
    id: 'sub-opencode-go',
    protocol: 'opencode-go',
    category: 'subscriptions',
    fallbackIcon: 'terminal',
    subtitleKey: 'pr.preset_sub_opencode',
    keywords: ['opencode', 'coding', 'subscription', '订阅'],
  },

  // ── 聚合与中转（多协议聚合网关 & 自建中转）────────────────────────────────
  {
    id: 'relay-derouter',
    protocol: 'derouter',
    category: 'relays',
    fallbackIcon: 'route',
    subtitleKey: 'pr.preset_sub_derouter',
    keywords: ['derouter', 'claude', 'gpt', 'router', '聚合', '路由'],
  },
  {
    id: 'relay-zerouter',
    protocol: 'zerouter',
    category: 'relays',
    fallbackIcon: 'route',
    subtitleKey: 'pr.preset_sub_zerouter',
    keywords: ['zerouter', 'gateway', 'router', '聚合', '网关'],
  },
  {
    id: 'relay-aihubmix',
    protocol: 'aihubmix',
    category: 'relays',
    fallbackIcon: 'route',
    subtitleKey: 'pr.preset_sub_aihubmix',
    keywords: ['aihubmix', 'gateway', 'aggregator', '聚合', '网关'],
  },
  {
    id: 'relay-sub2api',
    protocol: 'sub2api',
    category: 'relays',
    fallbackIcon: 'server',
    badgeKey: 'pr.preset_badge_self_hosted',
    subtitleKey: 'pr.preset_sub_self_hosted_multi',
    keywords: ['sub2api', 'self-hosted', 'relay', '自建', '中转'],
  },
  {
    id: 'relay-new-api',
    protocol: 'new-api',
    category: 'relays',
    fallbackIcon: 'server',
    badgeKey: 'pr.preset_badge_self_hosted',
    subtitleKey: 'pr.preset_sub_self_hosted_multi',
    keywords: ['new-api', 'new api', 'one-api', 'one api', 'self-hosted', 'relay', '自建', '中转'],
  },

];

/**
 * 结合服务端 `GET /api/v1/protocols` 构建最终可选预设清单：
 * 1. 只展示服务端实际声明的协议，前端不臆造后端不认识的协议；
 * 2. 若服务端未来新增了尚未手工编排进 `CURATED_PROVIDER_PRESETS` 的协议，自动按是否自填地址
 *    兜底归入 `compatible` 或 `brands`，绝不漏掉任何一条新协议。
 */
export function buildProviderPresets(schemas: readonly ProtocolSchema[]): ProviderPreset[] {
  const available = new Set<string>(schemas.map((schema) => schema.protocol));
  const curated = CURATED_PROVIDER_PRESETS.filter((preset) => available.has(preset.protocol));
  const covered = new Set(curated.map((preset) => preset.protocol));

  const fallback: ProviderPreset[] = [];
  for (const schema of schemas) {
    if (covered.has(schema.protocol)) continue;
    const isCustomUrl = schema.fields.includes('base_url');
    fallback.push({
      id: `proto-${schema.protocol}`,
      protocol: schema.protocol,
      category: schema.oauth ? 'subscriptions' : isCustomUrl ? 'compatible' : 'brands',
      fallbackIcon: isCustomUrl ? 'plug' : 'server',
      compatible: isCustomUrl,
      badgeKey: schema.oauth ? 'pr.preset_badge_oauth' : undefined,
    });
  }

  return [...curated, ...fallback];
}

export function presetTitle(preset: ProviderPreset, lang: Lang): string {
  return preset.titleKey ? translate(lang, preset.titleKey) : protocolLabel(preset.protocol, lang);
}

export function presetSubtitle(
  preset: ProviderPreset,
  schema: ProtocolSchema | undefined,
  lang: Lang,
): string {
  if (preset.subtitleKey) return translate(lang, preset.subtitleKey);
  if (preset.subtitle) return preset.subtitle;
  if (schema?.base_url) return safeHost(schema.base_url);
  return preset.protocol;
}

export function presetMatchesQuery(
  preset: ProviderPreset,
  schema: ProtocolSchema | undefined,
  query: string,
  lang: Lang,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const fields: string[] = [
    preset.id,
    preset.protocol,
    presetTitle(preset, lang),
    presetTitle(preset, lang === 'zh' ? 'en' : 'zh'),
    protocolLabel(preset.protocol, 'zh'),
    protocolLabel(preset.protocol, 'en'),
    presetSubtitle(preset, schema, lang),
    preset.defaultBaseUrl ?? '',
    schema?.base_url ?? '',
    ...(preset.keywords ?? []),
  ];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

export function filterProviderPresets(
  presets: readonly ProviderPreset[],
  schemaByProtocol: ReadonlyMap<string, ProtocolSchema>,
  opts: { category: ProviderPresetFilter; query: string; lang: Lang },
): ProviderPreset[] {
  return presets.filter((preset) => {
    if (opts.category !== 'all' && preset.category !== opts.category) return false;
    return presetMatchesQuery(preset, schemaByProtocol.get(preset.protocol), opts.query, opts.lang);
  });
}

export type ProviderPresetGroup = {
  meta: ProviderPresetCategoryMeta;
  items: ProviderPreset[];
};

export function groupProviderPresets(presets: readonly ProviderPreset[]): ProviderPresetGroup[] {
  const byCategory = new Map<ProviderPresetCategory, ProviderPreset[]>();
  for (const preset of presets) {
    const list = byCategory.get(preset.category);
    if (list) list.push(preset);
    else byCategory.set(preset.category, [preset]);
  }
  const groups: ProviderPresetGroup[] = [];
  for (const meta of PROVIDER_PRESET_CATEGORIES) {
    const items = byCategory.get(meta.id);
    if (items && items.length > 0) groups.push({ meta, items });
  }
  return groups;
}

function normalizedHost(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 为已存在的上游（protocol + baseUrl）反查最匹配的展示预设，
 * 让编辑弹窗也能准确显示对应品牌 Logo 或兼容协议身份。
 */
export function findPresetForProtocol(
  presets: readonly ProviderPreset[],
  protocol: string,
  baseUrl?: string | null,
): ProviderPreset | null {
  const matches = presets.filter((preset) => preset.protocol === protocol);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];

  const targetHost = normalizedHost(baseUrl);
  if (targetHost) {
    const byHost = matches.find((preset) => preset.defaultBaseUrl && normalizedHost(preset.defaultBaseUrl) === targetHost);
    if (byHost) return byHost;
  }
  return matches.find((preset) => preset.compatible) ?? matches[0];
}
