/**
 * ZeRouter 专属协议常量与协议内四方言路由。
 *
 * ZeRouter（`https://api.zerouter.ai`）统一聚合 Anthropic Claude、OpenAI GPT / Codex、
 * Google Gemini、xAI Grok、Moonshot Kimi 及第三方兼容渠道模型，一把 `sk-` API Key 在同一域名下
 * 覆盖四套原生线缆端点：
 *   1. `third-party/*` 第三方托管兼容渠道（Qwen / DeepSeek / GLM / Kimi / Ergo 等）：
 *      按官方文档归属兼容 API 渠道，统一走 `openai-chat` 方言、`POST /v1/chat/completions`
 *      与 `Authorization: Bearer`；
 *   2. Anthropic Claude 与 Moonshot 官方 Kimi 模型族（`claude`、`claude-*`、`anthropic/claude*`、
 *      `agy/claude*`、`kimi`、`kimi-*`、`moonshot/kimi*`）：
 *      走 `anthropic-messages` 方言、`POST /v1/messages` 与 `x-api-key` + `anthropic-version`；
 *   3. Google Gemini / Gemma 模型族（`gemini`、`gemini-*`、`gemma`、`gemma-*`、
 *      `google/gemini*`、`google/gemma*`）：
 *      走 `google-gemini` 方言、`POST /v1beta/models/{model}:generateContent`
 *      （流式 `:streamGenerateContent?alt=sse`）与 `x-goog-api-key`；
 *   4. OpenAI 现代 GPT / o / Codex 与 xAI Grok 模型族（`gpt-6*`、`gpt-5*`、`gpt-4.1*`、`gpt-4o*`、
 *      `gpt-chat-latest`、`chatgpt-*`、`o1*`、`o3*`、`o4*`、`codex*`、`openai/gpt-*`、`openai/o*`、
 *      `openai/codex*`、`grok`、`grok-*`、`xai/grok*`，排除 `gpt-oss-*` 与 `gpt-3.5*`）：
 *      走 `openai-responses` 方言、`POST /v1/responses` 与 `Authorization: Bearer`；
 *   5. 其余兼容模型：
 *      走 `openai-chat` 方言、`POST /v1/chat/completions` 与 `Authorization: Bearer`。
 *
 * 清单与鉴权契约：
 *   - `GET /v1/models`（`Authorization: Bearer`）真实校验密钥（缺失或无效回 `401 invalid_api_key`），
 *     直接返回标准 OpenAI `data[].id` + `owned_by` 全量清单，无需额外验密请求；
 *   - 余额查询仅对独立管理域名 `auth.zerouter.ai` 的 `zrt_pat_` 管理令牌开放，推理 `sk-` API Key
 *     不可访问，因此协议不声明 `balance`。
 */
import type { Dialect } from './codecs';

export const ZEROUTER_BASE_URL = 'https://api.zerouter.ai';

export const ZEROUTER_ANTHROPIC_PATH = '/v1/messages';
export const ZEROUTER_OPENAI_RESPONSES_PATH = '/v1/responses';
export const ZEROUTER_OPENAI_CHAT_PATH = '/v1/chat/completions';
export const ZEROUTER_MODELS_PATH = '/v1/models';

function isThirdPartyChannelModel(normalized: string): boolean {
  return normalized.startsWith('third-party/');
}

function isAnthropicMessagesModel(normalized: string): boolean {
  return (
    normalized === 'claude' ||
    normalized.startsWith('claude-') ||
    normalized.startsWith('anthropic/claude') ||
    normalized.startsWith('agy/claude') ||
    normalized === 'kimi' ||
    normalized.startsWith('kimi-') ||
    normalized.startsWith('moonshot/kimi')
  );
}

function isGeminiModel(normalized: string): boolean {
  return (
    normalized === 'gemini' ||
    normalized.startsWith('gemini-') ||
    normalized === 'gemma' ||
    normalized.startsWith('gemma-') ||
    normalized.startsWith('google/gemini') ||
    normalized.startsWith('google/gemma')
  );
}

function isOpenAIResponsesModel(normalized: string): boolean {
  const bare = normalized.startsWith('openai/') ? normalized.slice('openai/'.length) : normalized;
  if (bare.startsWith('gpt-oss-') || bare.startsWith('gpt-3.5')) return false;
  if (
    bare.startsWith('gpt-6') ||
    bare.startsWith('gpt-5') ||
    bare.startsWith('gpt-4.1') ||
    bare.startsWith('gpt-4o') ||
    bare === 'gpt-chat-latest' ||
    bare.startsWith('chatgpt-') ||
    /^o[134](-|$)/.test(bare) ||
    bare === 'codex' ||
    bare.startsWith('codex-')
  ) {
    return true;
  }
  return (
    normalized === 'grok' ||
    normalized.startsWith('grok-') ||
    normalized.startsWith('xai/grok')
  );
}

export function zerouterDialectFor(model: string): Dialect {
  const normalized = model.trim().toLowerCase();
  if (isThirdPartyChannelModel(normalized)) return 'openai-chat';
  if (isAnthropicMessagesModel(normalized)) return 'anthropic-messages';
  if (isGeminiModel(normalized)) return 'google-gemini';
  if (isOpenAIResponsesModel(normalized)) return 'openai-responses';
  return 'openai-chat';
}

export function zerouterPathFor(model: string): string {
  const dialect = zerouterDialectFor(model);
  if (dialect === 'anthropic-messages') return ZEROUTER_ANTHROPIC_PATH;
  if (dialect === 'google-gemini') return `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  if (dialect === 'openai-responses') return ZEROUTER_OPENAI_RESPONSES_PATH;
  return ZEROUTER_OPENAI_CHAT_PATH;
}

export function zerouterStreamPathFor(model: string): string {
  if (zerouterDialectFor(model) === 'google-gemini') {
    return `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  }
  return zerouterPathFor(model);
}

export function zerouterBearerHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

export function zerouterAnthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
}

export function zerouterGeminiHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey };
}

export function zerouterHeaders(apiKey: string, model?: string): Record<string, string> {
  if (model === undefined) return zerouterBearerHeaders(apiKey);
  const dialect = zerouterDialectFor(model);
  if (dialect === 'anthropic-messages') return zerouterAnthropicHeaders(apiKey);
  if (dialect === 'google-gemini') return zerouterGeminiHeaders(apiKey);
  return zerouterBearerHeaders(apiKey);
}
