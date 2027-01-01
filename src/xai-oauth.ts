/**
 * xAI OAuth：把一份 SuperGrok / X Premium+ 订阅当成一条上游（Grok Build CLI 走的就是这条路）。
 *
 * 与 `oauth.ts`（OpenAI ChatGPT 订阅）同一套凭据契约，与 `copilot.ts` 同一套设备码手势：
 *
 *   access_token   短命的 JWT Bearer（约 6 小时过期）：`exp` 说什么时候死，`sub` /
 *                  `principal_id` 标识 xAI 用户（带进 `x-userid` 头），`email` / `name`
 *                  只做界面展示提示。
 *   refresh_token  长命的换新凭据。换新时上游可能**轮换**——换过一次，旧的就作废；
 *                  若上游某次省略新 `refresh_token`，保留上一枚，不把凭据写坏。
 *
 * 关键协议细节（与 Grok Build CLI 实测契约保持一致）：
 *   1. 订阅流量必须打到第一方 CLI 推理代理 `https://cli-chat-proxy.grok.com/v1`，
 *      不能打按量计费的 `https://api.x.ai/v1`（订阅 Bearer 打开发者 API 会撞 402/403）；
 *   2. 代理按 `X-XAI-Token-Auth: xai-grok-cli`、`x-authenticateresponse: authenticate-response`
 *      与 `x-grok-client-version`（低于 `1.0.13` 或缺失回 HTTP `426`）识别客户端身份；
 *   3. 授权走标准 RFC 8628 设备码（`POST https://auth.x.ai/oauth2/device/code`，表单提交、
 *      不带 PKCE `code_challenge`，因此轮询 `POST https://auth.x.ai/oauth2/token` 也绝不带
 *      `code_verifier`，否则上游回 `invalid_grant`）。
 */
import type { ModelInfo } from './codecs';
import { nowSeconds } from './ids';
import { OAuthEndpointError } from './oauth-errors';

export const XAI_OAUTH_BASE_URL = 'https://cli-chat-proxy.grok.com/v1';
export const XAI_OAUTH_MODELS_PATH = '/models-v2';
export const XAI_OAUTH_USER_PATH = '/user';
export const XAI_OAUTH_BILLING_PATH = '/billing?format=credits';

const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const DEVICE_CODE_URL = 'https://auth.x.ai/oauth2/device/code';
const TOKEN_URL = 'https://auth.x.ai/oauth2/token';
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const SCOPE =
  'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write';
const REFERRER = 'grok-build';

/**
 * Grok Build CLI 身份头常量。
 * `x-grok-client-version` 缺失或低于 1.0.13 时，`cli-chat-proxy.grok.com` 会直接返回 HTTP 426。
 */
export const XAI_OAUTH_CLIENT_VERSION = '1.0.70';
const CLIENT_IDENTIFIER = 'grok-shell';
const CLIENT_MODE = 'headless';
const USER_AGENT = `grok-pager/${XAI_OAUTH_CLIENT_VERSION} grok-shell/${XAI_OAUTH_CLIENT_VERSION}`;
const FORM_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded',
  Accept: 'application/json',
  'User-Agent': USER_AGENT,
};

/** 一对 xAI OAuth 令牌，外加从 JWT 里现读出来的用户标识（不落库冗余字段）。 */
export type XaiOAuthCredential = {
  access_token: string;
  refresh_token: string;
  account_id: string | null;
  label: string | null;
};

/** 解析结果：在写入口（新建 / 编辑上游）就把贴错的凭据变成 400。 */
export type XaiCredentialParse =
  | { ok: true; credential: XaiOAuthCredential }
  | { ok: false; message: string };

/**
 * 把一份凭据读成 `{ access_token, refresh_token }` + JWT 里的用户提示。
 *
 * 只认标准 JSON `{ access_token, refresh_token }`；access_token 须是三段 JWT（可解出 payload），
 * 避免把 `xai-...` API key 或任意字符串误存成订阅凭据。
 */
export function xaiOAuthCredentialOf(providerKey: string): XaiCredentialParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(providerKey);
  } catch {
    return { ok: false, message: '凭据必须是 JSON：{"access_token":"…","refresh_token":"…"}' };
  }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const accessToken = typeof record.access_token === 'string' ? record.access_token.trim() : '';
  const refreshToken = typeof record.refresh_token === 'string' ? record.refresh_token.trim() : '';
  if (!accessToken || !refreshToken) {
    return { ok: false, message: '凭据里缺 access_token 或 refresh_token' };
  }
  const payload = jwtPayloadOf(accessToken);
  if (payload === null) {
    return { ok: false, message: 'access_token 不是有效的 xAI OAuth JWT 令牌' };
  }
  const accountId = readClaimString(payload, ['sub', 'principal_id', 'user_id']);
  const label = readClaimString(payload, ['email', 'name', 'preferred_username']) ?? accountId;
  return {
    ok: true,
    credential: {
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
      label,
    },
  };
}

/** 存回库里的文本：只有两枚令牌，用户标识与过期时刻每次从 JWT 现读。 */
export function xaiOAuthCredentialText(credential: Pick<XaiOAuthCredential, 'access_token' | 'refresh_token'>): string {
  return JSON.stringify({ access_token: credential.access_token, refresh_token: credential.refresh_token });
}

/** access_token 的过期时刻（unix 秒）；读不出来按 null 处理（视为需要刷新）。 */
export function xaiOAuthExpiresAt(credential: XaiOAuthCredential): number | null {
  const payload = jwtPayloadOf(credential.access_token);
  const exp = payload?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
}

/** 离过期不到 `marginSeconds`（或读不出 `exp`）就该换新。 */
export function xaiOAuthNeedsRefresh(credential: XaiOAuthCredential, marginSeconds: number): boolean {
  const expiresAt = xaiOAuthExpiresAt(credential);
  return expiresAt === null || expiresAt - marginSeconds <= nowSeconds();
}

/** 展示用提示：优先展示简短脱敏邮箱或 `sub` 前后四位，绝不露令牌本身。 */
export function xaiOAuthAccountHint(credential: XaiOAuthCredential): string {
  const source = credential.label ?? credential.account_id ?? 'xai-oauth';
  const at = source.indexOf('@');
  if (at > 0 && at < source.length - 1) {
    const local = source.slice(0, at);
    const domain = source.slice(at + 1);
    const maskedLocal = local.length <= 2 ? `${local[0]}…` : `${local.slice(0, 2)}…${local.slice(-1)}`;
    return `${maskedLocal}@${domain}`;
  }
  return source.length <= 8 ? source : `${source.slice(0, 4)}…${source.slice(-4)}`;
}

/**
 * Grok Build CLI 订阅代理请求头。
 *
 * - 推理请求传入 `model` 时附带 `x-grok-model-override: <model>`；
 * - 清单（`/models-v2`）与推理请求绝不把 JWT `sub` 塞进 `x-userid`（避免偏离官方契约）；
 * - 仅在额度查询（`/billing?format=credits`）且显式传入由 `GET /v1/user` 解析出的真实
 *   `userId` 时，才附带 `x-userid` 头。
 */
export function xaiOAuthHeaders(providerKey: string, model?: string, userId?: string): Record<string, string> {
  const parsed = xaiOAuthCredentialOf(providerKey);
  if (!parsed.ok) throw new Error(parsed.message);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${parsed.credential.access_token}`,
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-authenticateresponse': 'authenticate-response',
    'x-grok-client-version': XAI_OAUTH_CLIENT_VERSION,
    'x-grok-client-identifier': CLIENT_IDENTIFIER,
    'x-grok-client-mode': CLIENT_MODE,
    'User-Agent': USER_AGENT,
  };
  const normalizedUserId = userId?.trim();
  if (normalizedUserId) {
    headers['x-userid'] = normalizedUserId;
  }
  const normalizedModel = model?.trim();
  if (normalizedModel) {
    headers['x-grok-model-override'] = normalizedModel;
  }
  return headers;
}

/** 从 `GET /v1/user` 响应里提取代理侧真实 `userId`（供 `/v1/billing?format=credits` 附带 `x-userid`）。 */
export function parseXaiOAuthUserId(json: unknown): string | null {
  const root = asRecord(json);
  if (root === null) return null;
  const userObj = asRecord(root.user);
  return (
    readClaimString(root, ['userId', 'user_id', 'id']) ??
    (userObj === null ? null : readClaimString(userObj, ['userId', 'user_id', 'id']))
  );
}

/** 一次 xAI 设备码授权：含用户码、验证页地址与可一键直达的 `verification_uri_complete`。 */
export type XaiDeviceStart = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string | null;
  interval: number;
  expires_in: number;
};

/** 一次轮询的结果：与 Copilot 设备码同口径。 */
export type XaiDevicePoll =
  | { state: 'ok'; provider_key: string; account_id: string | null; label: string | null }
  | { state: 'pending' }
  | { state: 'slow_down'; retry_after_seconds: number }
  | { state: 'expired' | 'denied'; message: string };

/** 开始一次 xAI 设备码授权（无状态：服务端不保存 `device_code`）。 */
export async function xaiOAuthDeviceStart(): Promise<XaiDeviceStart> {
  const response = await fetch(DEVICE_CODE_URL, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPE,
      referrer: REFERRER,
    }).toString(),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`xAI 设备码端点回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const deviceCode = typeof json.device_code === 'string' ? json.device_code.trim() : '';
  const userCode = typeof json.user_code === 'string' ? json.user_code.trim() : '';
  const verificationUri = typeof json.verification_uri === 'string' ? json.verification_uri.trim() : '';
  const verificationUriComplete =
    typeof json.verification_uri_complete === 'string' && json.verification_uri_complete.trim().startsWith('https://')
      ? json.verification_uri_complete.trim()
      : null;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('xAI 设备码端点回的应答不完整');
  }
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    interval: positiveNumberOr(json.interval, 5),
    expires_in: positiveNumberOr(json.expires_in, 1800),
  };
}

/**
 * 轮询一次用户是否已在 xAI 授权页点击同意。
 *
 * RFC 8628 规定 pending / slow_down / expired_token / access_denied 通常以 HTTP 400 + JSON
 * `{ error, error_description }` 返回（部分实现也用 200），这里统一解析，绝不把「还在等」
 * 当成 502。
 */
export async function xaiOAuthDevicePoll(deviceCode: string): Promise<XaiDevicePoll> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      grant_type: DEVICE_CODE_GRANT,
      client_id: CLIENT_ID,
      device_code: deviceCode,
    }).toString(),
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = null;
  }

  const errorCode = typeof json?.error === 'string' ? json.error : '';
  const errorDesc = typeof json?.error_description === 'string' ? json.error_description.trim() : '';
  if (errorCode === 'authorization_pending') return { state: 'pending' };
  if (errorCode === 'slow_down') {
    return { state: 'slow_down', retry_after_seconds: positiveNumberOr(json?.interval, 10) };
  }
  if (errorCode === 'expired_token') {
    return { state: 'expired', message: errorDesc || '设备码已过期，请重新点击连接' };
  }
  if (errorCode === 'access_denied') {
    return { state: 'denied', message: errorDesc || 'xAI 拒绝了本次授权（或当前订阅暂未开放 OAuth 访问）' };
  }

  if (!response.ok || json === null) {
    const detail = (errorDesc || errorCode || text).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`xAI 令牌端点回 ${response.status}${detail ? `：${detail}` : ''}`);
  }

  const parsed = xaiOAuthCredentialOf(
    JSON.stringify({ access_token: json.access_token, refresh_token: json.refresh_token }),
  );
  if (!parsed.ok) {
    throw new Error(`xAI 令牌端点回的凭据不可用：${parsed.message}`);
  }
  return {
    state: 'ok',
    provider_key: xaiOAuthCredentialText(parsed.credential),
    account_id: parsed.credential.account_id,
    label: parsed.credential.label,
  };
}

/** 用 `refresh_token` 换一枚新的 `access_token`（若上游省略新 `refresh_token` 则沿用旧值）。 */
export async function xaiOAuthRefresh(credential: XaiOAuthCredential): Promise<XaiOAuthCredential> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: credential.refresh_token,
    }).toString(),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    const permanent = response.status === 400 || response.status === 401 || response.status === 403;
    throw new OAuthEndpointError(
      `xAI OAuth 令牌端点回 ${response.status}${detail ? `：${detail}` : ''}`,
      response.status,
      permanent,
    );
  }
  const json = (await response.json()) as Record<string, unknown>;
  const nextRefresh =
    typeof json.refresh_token === 'string' && json.refresh_token.trim().length > 0
      ? json.refresh_token.trim()
      : credential.refresh_token;
  const parsed = xaiOAuthCredentialOf(
    JSON.stringify({ access_token: json.access_token, refresh_token: nextRefresh }),
  );
  if (!parsed.ok) {
    throw new Error(`xAI OAuth 令牌端点回的凭据不可用：${parsed.message}`);
  }
  return parsed.credential;
}

/**
 * 解码 Grok Build 代理的 `/v1/models-v2` 清单：
 *   - 兼容顶层数组、`{ data: [...] }`、`{ models: [...] }` 与 `{ items: [...] }` 包装；
 *   - 每条兼容纯字符串或对象 `id` / `model` / `modelId` / `model_id` / `slug`（及 `_meta.*`）；
 *   - 仅跳过明确标记 `hidden: true` 的内部项（除非全表都被隐藏）；不因 `supportedInApi: false`
 *     丢弃 Grok Build 订阅专属模型（例如 `grok-4.7-build-fast` 在公开按量 API 不可用，但在订阅代理可用）。
 */
export function decodeXaiOAuthModels(json: unknown): ModelInfo[] {
  let rawList: unknown[];
  if (Array.isArray(json)) {
    rawList = json;
  } else {
    const root = asRecord(json);
    if (root === null) return [];
    rawList = Array.isArray(root.data)
      ? root.data
      : Array.isArray(root.models)
        ? root.models
        : Array.isArray(root.items)
          ? root.items
          : [];
  }
  const visible: ModelInfo[] = [];
  const fallback: ModelInfo[] = [];
  const seenVisible = new Set<string>();
  const seenFallback = new Set<string>();

  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const id = entry.trim();
      if (!id) continue;
      const info: ModelInfo = { id, owned_by: 'xai' };
      if (!seenFallback.has(id)) {
        seenFallback.add(id);
        fallback.push(info);
      }
      if (!seenVisible.has(id)) {
        seenVisible.add(id);
        visible.push(info);
      }
      continue;
    }
    const item = asRecord(entry);
    if (item === null) continue;
    const meta = asRecord(item._meta);
    const id =
      readClaimString(item, ['id', 'model', 'modelId', 'model_id', 'slug']) ??
      (meta === null ? null : readClaimString(meta, ['model', 'modelId', 'model_id', 'id', 'slug']));
    if (id === null) continue;
    const created = typeof item.created === 'number' && Number.isFinite(item.created) ? Math.floor(item.created) : undefined;
    const info: ModelInfo = {
      id,
      ...(created === undefined ? {} : { created }),
      owned_by: typeof item.owned_by === 'string' && item.owned_by.trim() ? item.owned_by.trim() : 'xai',
    };
    if (!seenFallback.has(id)) {
      seenFallback.add(id);
      fallback.push(info);
    }
    const hidden = item.hidden === true || item.isHidden === true || item.is_hidden === true;
    if (!hidden && !seenVisible.has(id)) {
      seenVisible.add(id);
      visible.push(info);
    }
  }
  return visible.length > 0 ? visible : fallback;
}

function jwtPayloadOf(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed: unknown = JSON.parse(decodeBase64Url(parts[1]));
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.codePointAt(0) ?? 0));
}

function readClaimString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
