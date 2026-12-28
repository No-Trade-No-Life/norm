/**
 * AIHubMix 专属协议常量与协议内多方言路由。
 *
 * AIHubMix 统一聚合多方大模型，并在同一域名下并存三套原生线缆入口（共享同一把 `sk-` API Key）：
 *   1. Claude 模型族（`claude`、`claude-*`、`anthropic/claude*`、`cc-*`）：
 *      走 `anthropic-messages` 方言、`POST /v1/messages` 与 `x-api-key` + `anthropic-version`；
 *   2. Gemini / Gemma 模型族（`gemini`、`gemini-*`、`gemma`、`gemma-*`）：
 *      走 `google-gemini` 方言、`POST /gemini/v1beta/models/{model}:generateContent`
 *      （流式 `:streamGenerateContent?alt=sse`）与 `x-goog-api-key`；
 *   3. OpenAI 现代 GPT / o / Codex 模型族（`gpt-5*`、`gpt-6*`、`gpt-4.1*`、`gpt-4o*`、
 *      `gpt-chat-latest`、`chatgpt-*`、`o1*`、`o3*`、`o4*`、`codex*`，排除 `gpt-oss-*` 与 `gpt-3.5-*`）：
 *      走 `openai-responses` 方言、`POST /v1/responses` 与 `Authorization: Bearer`；
 *   4. 其余全部模型（DeepSeek、Qwen、GLM、Kimi、Doubao、MiniMax、Llama、Mistral、GPT-OSS、auto 等）：
 *      走 `openai-chat` 方言、`POST /v1/chat/completions` 与 `Authorization: Bearer`。
 *
 * 清单与余额契约：
 *   - `GET /v1/models` 不校验密钥（无密钥与无效密钥均回 200）；
 *   - `GET /dashboard/billing/remain`（`Authorization: Bearer`）既真实校验密钥（无效密钥回 401），
 *     也返回 `{ total_usage: <剩余 USD> }`（无额度上限的 Key 会返回负值或 `100000000` 哨兵）。
 */
import type { Dialect } from './codecs';

export const AIHUBMIX_BASE_URL = 'https://aihubmix.com';

export const AIHUBMIX_ANTHROPIC_PATH = '/v1/messages';
export const AIHUBMIX_OPENAI_RESPONSES_PATH = '/v1/responses';
export const AIHUBMIX_OPENAI_CHAT_PATH = '/v1/chat/completions';
export const AIHUBMIX_MODELS_PATH = '/v1/models';
export const AIHUBMIX_EMBEDDINGS_PATH = '/v1/embeddings';
export const AIHUBMIX_BALANCE_PATH = '/dashboard/billing/remain';

/** AIHubMix 为无额度上限（unlimited_quota）API Key 返回的哨兵美元额。 */
export const AIHUBMIX_UNLIMITED_SENTINEL = 100_000_000;

function isClaudeModel(normalized: string): boolean {
  return (
    normalized === 'claude' ||
    normalized.startsWith('claude-') ||
    normalized.startsWith('anthropic/claude') ||
    normalized.startsWith('cc-')
  );
}

function isGeminiModel(normalized: string): boolean {
  return (
    normalized === 'gemini' ||
    normalized.startsWith('gemini-') ||
    normalized === 'gemma' ||
    normalized.startsWith('gemma-')
  );
}

function isOpenAIResponsesModel(normalized: string): boolean {
  if (normalized.startsWith('gpt-oss-') || normalized.startsWith('gpt-3.5')) return false;
  return (
    normalized.startsWith('gpt-6') ||
    normalized.startsWith('gpt-5') ||
    normalized.startsWith('gpt-4.1') ||
    normalized.startsWith('gpt-4o') ||
    normalized === 'gpt-chat-latest' ||
    normalized.startsWith('chatgpt-') ||
    /^o[134](-|$)/.test(normalized) ||
    normalized === 'codex' ||
    normalized.startsWith('codex-')
  );
}

export function aihubmixDialectFor(model: string): Dialect {
  const normalized = model.trim().toLowerCase();
  if (isClaudeModel(normalized)) return 'anthropic-messages';
  if (isGeminiModel(normalized)) return 'google-gemini';
  if (isOpenAIResponsesModel(normalized)) return 'openai-responses';
  return 'openai-chat';
}

export function aihubmixPathFor(model: string): string {
  const dialect = aihubmixDialectFor(model);
  if (dialect === 'anthropic-messages') return AIHUBMIX_ANTHROPIC_PATH;
  if (dialect === 'google-gemini') return `/gemini/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  if (dialect === 'openai-responses') return AIHUBMIX_OPENAI_RESPONSES_PATH;
  return AIHUBMIX_OPENAI_CHAT_PATH;
}

export function aihubmixStreamPathFor(model: string): string {
  if (aihubmixDialectFor(model) === 'google-gemini') {
    return `/gemini/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  }
  return aihubmixPathFor(model);
}

export function aihubmixBearerHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

export function aihubmixAnthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
}

export function aihubmixGeminiHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey };
}

export function aihubmixHeaders(apiKey: string, model?: string): Record<string, string> {
  if (model === undefined) return aihubmixBearerHeaders(apiKey);
  const dialect = aihubmixDialectFor(model);
  if (dialect === 'anthropic-messages') return aihubmixAnthropicHeaders(apiKey);
  if (dialect === 'google-gemini') return aihubmixGeminiHeaders(apiKey);
  return aihubmixBearerHeaders(apiKey);
}
