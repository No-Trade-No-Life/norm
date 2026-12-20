/**
 * 上游会话 id：只为一件事存在——让同一段对话在 OpenCode Go 那边落进同一个槽位，
 * 从而命中提示词缓存。它不是身份、不参与鉴权、也不进账本。
 *
 * 上游看到的值永远是 `ses_<64 hex>`，来源按下面的顺序取第一个可用的：
 *
 *   1. 调用方自报的 `x-opencode-session`；
 *   2. 路由层已经算过一遍的亲和键（`thread-id` / `session-id`）；
 *   3. 请求体里的 `prompt_cache_key`；
 *   4. 模型名 + 第一轮用户输入。
 *
 * 前三条都来自调用方，所以一律先哈希再说：上游既认不出调用方的 id，也没法拿别人的
 * id 来蹭一段会话。种子里还拼了**账户地址**——两个账户用同一个 `thread-1` 也不会
 * 撞到同一个上游会话上（与 `routing.ts` 的 `affinityHash` 同一口径）。
 *
 * 会话 id 只在协议声明了 `session_header` 时才派生（目前只有 `opencode-go`）：
 * 不要求它的上游，一个字节都不该多收。
 */
import { sha256Hex, utf8 } from './crypto';
import type { AffinityKey } from './routing';

/** OpenCode Go 要求的头名。 */
export const SESSION_HEADER = 'x-opencode-session';

/** 上游认的形状：`ses_` 加 64 位十六进制（OpenCode Go / GitHub Copilot）；`uuid` 为 36 字符确定性 UUID v5（ChatGPT Codex 后端）。 */
export const SESSION_PREFIX = 'ses_';

export type SessionIdFormat = 'ses' | 'uuid';

type Headers = { get(name: string): string | null };

export type SessionInput = {
  /** 账户地址：拼进种子，两个账户用同一个 `thread-id` 文本也不会撞进同一个上游会话。 */
  address: string;
  headers: Headers;
  /** 路由层已经取过的亲和键；没有就是 null。 */
  affinity: AffinityKey | null;
  /** 入口请求体：`prompt_cache_key` 与第一轮用户输入都从这里读。 */
  body: Record<string, unknown>;
  model: string;
};

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** 一段 content 的文本：字符串原样，数组取每块的 `text`，其余给空串（不猜）。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : typeof recordOf(part).text === 'string' ? (recordOf(part).text as string) : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}

/**
 * 第一轮用户输入：Chat 的 `messages` 与 Responses 的 `input` 两种形状都认。
 * 一条都读不到时给空串——种子仍然稳定，只是细到「这台模型的所有空对话同一个会话」。
 */
function firstTurnText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userTurn = messages.find((message) => recordOf(message).role === 'user') ?? messages[0];
  if (userTurn !== undefined) return textOf(recordOf(userTurn).content);
  if (typeof body.input === 'string') return body.input;
  if (Array.isArray(body.input)) {
    // Responses 的 `input` 是**整段对话的条目流**，每轮都在尾部追加。这里只能取第一条
    // 用户消息：取全量等于把这一轮的追加也算进种子，会话 id 每轮都变，缓存亲和键于是
    // 一次也命不中（实测：加了 `prompt_cache_key` 之后，线程仍在 99% 与 2% 之间按
    // 50/50 跳，因为每轮发的都是一个「新会话」）。
    const firstUser = body.input.find((item) => recordOf(item).role === 'user') ?? body.input[0];
    return firstUser === undefined ? '' : textOf(recordOf(firstUser).content);
  }
  return '';
}

function seedOf(input: SessionInput): string {
  const header = input.headers.get(SESSION_HEADER)?.trim();
  if (header) return `header\u0001${header}`;
  if (input.affinity) return `${input.affinity.source}\u0001${input.affinity.value}`;
  const cacheKey = typeof input.body.prompt_cache_key === 'string' ? input.body.prompt_cache_key.trim() : '';
  if (cacheKey) return `prompt_cache_key\u0001${cacheKey}`;
  return `turn\u0001${input.model}\u0001${firstTurnText(input.body)}`;
}

/** 从 64 位 SHA-256 十六进制摘要派生确定性 RFC 4122 UUID v5（36 字符，无下划线，满足 Codex `session-id` 与 `prompt_cache_key` 约束）。 */
function uuidFromHex(hex: string): string {
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export function sessionIdFor(input: SessionInput, format: SessionIdFormat = 'ses'): string {
  const digest = sha256Hex(utf8(`${input.address}\u0001${seedOf(input)}`));
  return format === 'uuid' ? uuidFromHex(digest) : `${SESSION_PREFIX}${digest}`;
}

/**
 * 提示词缓存的亲和键：池化的上游（GitHub Copilot）靠请求体里一个稳定的字符串把同一段
 * 对话钉在同一台后端引擎上。没有它，同一个账户的连续请求会在副本之间随机落点，每换一台
 * 就把整个前缀重算一遍——账本上表现为命中量掉到只剩公共的静态前缀（实测 10–15 万 token
 * 的线程在 4% 与 99% 之间跳，前后相隔 30 秒）。
 *
 * 字段名与 OpenAI 一致（`prompt_cache_key`），值是 `sessionIdFor` 的产物：对上游不透明，
 * 且拼了账户地址，两个账户用同一段对话也不会钉到同一台机器上。调用方自己带的那个明文值
 * 一律被覆盖——上行的只能是哈希后的会话 id，与 `SESSION_HEADER` 同一条纪律。
 *
 * 只在协议声明了 `prompt_cache_key` 时调用；补不上（不是 JSON 对象）就原样发出去，
 * 不为了一个亲和键把一条本来能成的请求搞坏。
 */
export function withPromptCacheKey(body: string, key: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
  return JSON.stringify({ ...(parsed as Record<string, unknown>), prompt_cache_key: key });
}

export type SafetyIdentifierInput = {
  /** 账户地址：拼进种子，同一账户跨对话稳定、不同账户天然隔离。 */
  address: string;
  /** 入口请求体：若调用方自报了 `safety_identifier` 或 `user`，拼进种子区分终端子用户。 */
  body: Record<string, unknown>;
};

function safetySeedOf(input: SafetyIdentifierInput): string {
  const safety = typeof input.body.safety_identifier === 'string' ? input.body.safety_identifier.trim() : '';
  if (safety) return `safety_identifier\u0001${safety}`;
  const user = typeof input.body.user === 'string' ? input.body.user.trim() : '';
  if (user) return `user\u0001${user}`;
  return 'account';
}

/**
 * 终端用户安全标识（`safety_identifier`）：部分上游（OpenCode Go 背后的 Meta Muse 等模型）
 * 强制要求请求体带非空的 `safety_identifier`（或旧字段 `user`），否则直接返回
 * `400 invalid_request_error: This request requires an end-user identifier`。
 *
 * 与按对话变化的会话 id（`ses_<64 hex>`，68 字符）不同：
 *   1. 按**终端用户维度**稳定派生（同一账户跨对话一致；调用方自报 `safety_identifier` / `user`
 *      时再细分其子用户），不随对话内容漂移；
 *   2. 输出恒为 64 位小写十六进制（`sha256Hex`），满足 OpenAI / Meta 对 `safety_identifier`
 *      `maxLength: 64` 与不透明哈希的约束，且永不把调用方明文原样上行。
 */
export function safetyIdentifierFor(input: SafetyIdentifierInput): string {
  return sha256Hex(utf8(`safety_identifier\u0001${input.address}\u0001${safetySeedOf(input)}`));
}

/**
 * 在发往上游的 JSON 请求体上补全 `safety_identifier`。
 *
 * 与 `withPromptCacheKey` 同一条纪律：调用方自报的明文值或空串一律覆盖为派生后的
 * 64 位不透明哈希；只在协议声明了 `safety_identifier: true` 时调用，非 JSON 对象原样发出去。
 */
export function withSafetyIdentifier(body: string, identifier: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
  return JSON.stringify({ ...(parsed as Record<string, unknown>), safety_identifier: identifier });
}
