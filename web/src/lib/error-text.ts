import { translate, type CopyKey, type Lang } from '../copy';

const ERROR_CODE_COPY: Record<string, CopyKey> = {
  no_identity: 'err.no_identity',
  insufficient_balance: 'err.insufficient_balance',
  buy_limit_exceeded: 'err.buy_limit_exceeded',
  upstream_untrusted: 'err.upstream_untrusted',
  provider_unreachable: 'err.provider_unreachable',
  provider_credential_unavailable: 'err.provider_credential_unavailable',
  provider_exhausted: 'err.provider_exhausted',
  provider_candidates_exhausted: 'err.provider_candidates_exhausted',
  consumer_key_invalid: 'err.consumer_key_invalid',
  consumer_disabled: 'err.consumer_disabled',
  consumer_expired: 'err.consumer_expired',
  consumer_budget_exceeded: 'err.consumer_budget_exceeded',
  consumer_model_denied: 'err.consumer_model_denied',
  model_not_found: 'err.model_not_found',
  model_exists: 'err.model_exists',
  provider_not_found: 'err.provider_not_found',
  consumer_not_found: 'err.consumer_not_found',
  rate_limited: 'err.rate_limited',
  stream_required: 'err.stream_required',
  pool_forbidden: 'err.pool_forbidden',
  host_invalid: 'err.host_invalid',
  base_url_invalid: 'err.base_url_invalid',
  proxy_url_invalid: 'err.proxy_url_invalid',
  signature_invalid: 'err.signature_invalid',
  timestamp_out_of_window: 'err.timestamp_out_of_window',
  internal_error: 'err.internal_error',
  audio_not_served: 'err.audio_not_served',
  image_not_served: 'err.image_not_served',
  decision_not_served: 'err.decision_not_served',
  model_is_decision: 'err.model_is_decision',
  model_not_decision: 'err.model_not_decision',
  embedding_not_served: 'err.embedding_not_served',
  model_is_embedding: 'err.model_is_embedding',
  model_not_embedding: 'err.model_not_embedding',
  video_not_served: 'err.video_not_served',
  model_is_video: 'err.model_is_video',
  video_job_not_found: 'err.video_job_not_found',
  video_model_unpriced: 'err.video_model_unpriced',
};

/**
 * 将后端稳定的错误码映射为当前语言的自解释、可操作提示。
 * 未收录的错误码（如上游厂商原始报错）保留原始文案，不吞掉排障信息。
 */
export function localizedErrorMessage(code: string | undefined, rawMessage: string, lang: Lang): string {
  if (code) {
    const key = ERROR_CODE_COPY[code];
    if (key) return translate(lang, key);
  }
  return rawMessage;
}

/**
 * 把任何「错误的形状」压成一句能显示的话。
 *
 * 为什么需要它：上游提供商不是我们说哪句就回哪句。OpenAI 与 DeepSeek 回的是
 * `{"error":{"message":…,"type":…}}`，Norm 自己回的是 `{"error":"code","message":…}`，
 * 有人回纯文本，有人回 HTML。之前 Playground 直接拿 `parsed.error` 当字符串用，
 * 于是把一个**对象**交给了 React——整页白屏，用户看到的就是「点了没反应」。
 *
 * 所以这里的唯一契约是：**永远返回 string**。对象没法显示，就没资格进 JSX。
 */
export function errorText(payload: unknown, fallback = ''): string {
  if (payload === null || payload === undefined) return fallback;
  if (typeof payload === 'string') return payload.trim() || fallback;
  if (typeof payload === 'number' || typeof payload === 'boolean') return String(payload);
  if (payload instanceof Error) return payload.message || fallback;

  if (typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    // 先看最像人话的那几个键；`error` 既可能是字符串（我们的 code），也可能是对象。
    for (const key of ['message', 'error', 'detail', 'error_description']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    const nested = record.error;
    if (nested && typeof nested === 'object') {
      const inner = errorText(nested, '');
      if (inner) return inner;
    }
    // 认不出来的形状：把原文交出去，总比一句「请求失败」更有用。
    try {
      const json = JSON.stringify(payload);
      if (!json || json === '{}') return fallback;
      return json.length > 400 ? `${json.slice(0, 400)}…` : json;
    } catch {
      return fallback;
    }
  }

  return fallback;
}
