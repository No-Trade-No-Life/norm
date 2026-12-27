/**
 * DeRouter.AI 专属协议常量与协议内方言路由。
 *
 * DeRouter.AI 把推理面与管理面拆在两个独立域名上，且在推理面内部按模型族分流协议：
 *   1. 推理面基址固定为 `https://api-direct.derouter.ai`：
 *      - Claude 模型族走 Anthropic Messages（`POST /proxy/v1/messages`，`x-api-key` + `anthropic-version`）；
 *      - 其余模型（GPT 等）走 OpenAI Responses（`POST /openai/v1/responses`，`Authorization: Bearer`）；
 *   2. 清单端点：
 *      - `GET /proxy/v1/models` 返回全量模型（Claude + GPT），但不校验密钥真伪；
 *      - `GET /openai/v1/models` 真实校验密钥真伪（无效密钥回 401），仅返回 GPT 模型；
 *   3. 管理面基址固定为 `https://cf-api.derouter.ai`（强制 `Authorization: Bearer`）：
 *      - Account Key 查 `GET /balance`；
 *      - Client Key（Sub-Key）查 `GET /sub-key/balance`。
 */
import type { Dialect } from './codecs';

export const DEROUTER_BASE_URL = 'https://api-direct.derouter.ai';
export const DEROUTER_ADMIN_BASE_URL = 'https://cf-api.derouter.ai';

export const DEROUTER_ANTHROPIC_PATH = '/proxy/v1/messages';
export const DEROUTER_OPENAI_RESPONSES_PATH = '/openai/v1/responses';
export const DEROUTER_MODELS_PATH = '/proxy/v1/models';
export const DEROUTER_OPENAI_MODELS_PATH = '/openai/v1/models';

export const DEROUTER_ACCOUNT_BALANCE_PATH = '/balance';
export const DEROUTER_CLIENT_BALANCE_PATH = '/sub-key/balance';

export function derouterDialectFor(model: string): Dialect {
  // ASSUMPTION: DeRouter 将 Claude 模型族固定挂在 Anthropic Messages（/proxy/v1/messages），
  // 其余模型（GPT 等）挂在 OpenAI 协议端点（/openai/v1/responses）。
  // 如果未来新增非 claude- 前缀却要求 Messages API 的模型：上游会立即返回 400（claude_requires_messages_api），
  // 不会静默错账或损坏数据；如果某个 claude- 模型改为走 OpenAI 端点：上游会直接拒绝并返回明确错误。
  const normalized = model.trim().toLowerCase();
  return normalized === 'claude' || normalized.startsWith('claude-')
    ? 'anthropic-messages'
    : 'openai-responses';
}

export function derouterPathFor(model: string): string {
  return derouterDialectFor(model) === 'anthropic-messages'
    ? DEROUTER_ANTHROPIC_PATH
    : DEROUTER_OPENAI_RESPONSES_PATH;
}

export function derouterBearerHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

export function derouterAnthropicHeaders(apiKey: string): Record<string, string> {
  return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
}

export function derouterHeaders(apiKey: string, model?: string): Record<string, string> {
  if (model === undefined) return derouterAnthropicHeaders(apiKey);
  return derouterDialectFor(model) === 'anthropic-messages'
    ? derouterAnthropicHeaders(apiKey)
    : derouterBearerHeaders(apiKey);
}
