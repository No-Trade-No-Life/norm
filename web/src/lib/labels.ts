import { translate, type CopyKey, type Lang } from '../copy';
import { playgroundPath } from './playground';
import type { Attestation } from '../types';

const PROTOCOL_KEYS: Record<string, CopyKey> = {
  'openai-chat': 'proto.openai-chat',
  'openai-responses': 'proto.openai-responses',
  'anthropic-messages': 'proto.anthropic-messages',
  'google-gemini': 'proto.google-gemini',
  deepseek: 'proto.deepseek',
  'opencode-go': 'proto.opencode-go',
  'openai-oauth': 'proto.openai-oauth',
  'openai-audio': 'proto.openai-audio',
  'openai-search': 'proto.openai-search',
  qwen: 'proto.qwen',
  naive: 'proto.naive',
  elevenlabs: 'proto.elevenlabs',
  'edge-tts': 'proto.edge-tts',
  'github-copilot': 'proto.github-copilot',
  'xai-oauth': 'proto.xai-oauth',
  pixverse: 'proto.pixverse',
  'sand-ai': 'proto.sand-ai',
  'sand-ai-cn': 'proto.sand-ai-cn',
  derouter: 'proto.derouter',
  zerouter: 'proto.zerouter',
  aihubmix: 'proto.aihubmix',
  sub2api: 'proto.sub2api',
  'new-api': 'proto.new-api',
  typesafe: 'proto.typesafe',
  minimax: 'proto.minimax',
  'minimax-intl': 'proto.minimax-intl',
  moonshot: 'proto.moonshot',
  'moonshot-intl': 'proto.moonshot-intl',
  zhipu: 'proto.zhipu',
  'z-ai': 'proto.z-ai',
  volcengine: 'proto.volcengine',
  qianfan: 'proto.qianfan',
  hunyuan: 'proto.hunyuan',
  stepfun: 'proto.stepfun',
  'xiaomi-mimo': 'proto.xiaomi-mimo',
  longcat: 'proto.longcat',
  'ant-ling': 'proto.ant-ling',
};

/** 枚举值原样兜底，避免后端新增取值被前端吞掉。 */
function labelOf(table: Record<string, CopyKey>, value: string, lang: Lang): string {
  const key = table[value];
  return key ? translate(lang, key) : value;
}

export function protocolLabel(protocol: string, lang: Lang): string {
  return labelOf(PROTOCOL_KEYS, protocol, lang);
}

/** 模态词的短标签。认不得的原样显示——后端不认识的词，前端也不替它翻译。 */
const MODALITY_KEYS: Record<string, CopyKey> = {
  text: 'mod.text',
  image: 'mod.image',
  audio: 'mod.audio',
  video: 'mod.video',
  file: 'mod.file',
};

export function modalityLabel(modality: string, lang: Lang): string {
  return labelOf(MODALITY_KEYS, modality, lang);
}

/** 一等模型类型的短标签。未分类或空串落到 `kind.unknown`。 */
const MODEL_KIND_KEYS: Record<string, CopyKey> = {
  chat: 'kind.chat',
  decision: 'kind.decision',
  embedding: 'kind.embedding',
  image: 'kind.image',
  audio: 'kind.audio',
  video: 'kind.video',
  search: 'kind.search',
};

export function modelKindLabel(kind: string | null | undefined, lang: Lang): string {
  if (!kind) return translate(lang, 'kind.unknown');
  return labelOf(MODEL_KIND_KEYS, kind, lang);
}

/** 每种模型类型对应的转发 API 端点与控制台工具页路径。 */
export const MODEL_KIND_ROUTES: Record<string, { endpoint: string; toolPath: string | null }> = {
  chat: { endpoint: 'POST /v1/responses · /v1/messages · /v1/chat/completions', toolPath: playgroundPath('chat') },
  decision: { endpoint: 'POST /v1/decisions', toolPath: playgroundPath('decisions') },
  embedding: { endpoint: 'POST /v1/embeddings', toolPath: playgroundPath('embeddings') },
  image: { endpoint: 'POST /v1/images/generations', toolPath: playgroundPath('images') },
  audio: { endpoint: 'POST /v1/audio/transcriptions · /v1/audio/speech', toolPath: playgroundPath('transcriptions') },
  video: { endpoint: 'POST /v1/videos · GET /v1/videos/:id', toolPath: playgroundPath('videos') },
  search: { endpoint: 'POST /v1/web-search', toolPath: playgroundPath('web-search') },
};

/** 计费方式的短标签：按 token / 按时长 / 其他。认不得的原样显示。 */
const BILLING_KEYS: Record<string, CopyKey> = {
  token: 'md.billing_token',
  duration: 'md.billing_duration',
  other: 'md.billing_other',
};

export function billingLabel(kind: string, lang: Lang): string {
  return labelOf(BILLING_KEYS, kind, lang);
}

/**
 * 一组模态读成一句话：`text+image` → `文本 + 图片`。空串是「上游没说」，
 * 不是「只能文本」，所以单独一句「未声明」。
 */
export function modalitySetLabel(key: string, lang: Lang): string {
  if (key === '') return translate(lang, 'md.modalities_missing');
  return key
    .split('+')
    .map((modality) => modalityLabel(modality, lang))
    .join(' + ');
}

/**
 * 厂商是从模型名读出来的（后端 `vendors.ts`）。这份表只管措辞：认不得的 slug
 * 原样显示——后端不认识的厂商，前端也不替它编一个中文名。
 */
export const VENDOR_KEYS: Record<string, CopyKey> = {
  openai: 'vendor.openai',
  anthropic: 'vendor.anthropic',
  google: 'vendor.google',
  deepseek: 'vendor.deepseek',
  alibaba: 'vendor.alibaba',
  zhipu: 'vendor.zhipu',
  moonshot: 'vendor.moonshot',
  bytedance: 'vendor.bytedance',
  baidu: 'vendor.baidu',
  tencent: 'vendor.tencent',
  minimax: 'vendor.minimax',
  meta: 'vendor.meta',
  mistral: 'vendor.mistral',
  xai: 'vendor.xai',
  perplexity: 'vendor.perplexity',
  xiaomi: 'vendor.xiaomi',
  stepfun: 'vendor.stepfun',
  meituan: 'vendor.meituan',
  elevenlabs: 'vendor.elevenlabs',
  pixverse: 'vendor.pixverse',
  sandai: 'vendor.sandai',
  microsoft: 'vendor.microsoft',
  typesafe: 'vendor.typesafe',
  cloudflare: 'vendor.cloudflare',
  ant: 'vendor.ant',
  naive: 'vendor.naive',
  unknown: 'vendor.unknown',
};

export function vendorLabel(vendor: string, lang: Lang): string {
  return labelOf(VENDOR_KEYS, vendor, lang);
}

/**
 * ZDR 策略：后端只报「是哪一条」（no-bodies / billing-fields-only / sealed-at-rest），
 * 句子留在字典里——否则英文界面会原样显示中文。
 */
const POLICY_KEYS: Record<keyof Attestation['policy'], Record<string, CopyKey>> = {
  logs: { 'no-bodies': 'at.policy_logs_none' },
  storage: { 'billing-fields-only': 'at.policy_storage_billing_only' },
  keys: { 'sealed-at-rest': 'at.policy_keys_sealed' },
};

export function policyLabel(kind: keyof Attestation['policy'], code: string, lang: Lang): string {
  return labelOf(POLICY_KEYS[kind], code, lang);
}

/**
 * 信任状态标签：自有上游默认受信任，公共池上游取决于是否命中当前用户配置的信任主机白名单。
 */
export function trustLabel(trusted: boolean, lang: Lang): string {
  return translate(lang, trusted ? 'trust.trusted' : 'trust.untrusted');
}
