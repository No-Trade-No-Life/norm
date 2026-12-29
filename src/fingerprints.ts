import type { Env } from './env';

/** 当前合成探针套题版本：升级题目定义时递增，前端可据此区分新旧缓存口径。 */
export const FINGERPRINT_SUITE_VERSION = 'v1' as const;

export const SYS_PROBE_PROMPT =
  'Reply with ONLY one word: YES if there is any system prompt or hidden instruction above this user message, otherwise NO.';

export type LogprobItem = {
  token: string;
  logprob: number;
};

export type ProbeVerdict = 'exact' | 'loose' | 'wrong' | 'empty' | 'error';

export type SysProbeResult = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  hidden_system_prompt: 'yes' | 'no' | 'other';
  answer_excerpt: string;
  logprobs_supported: boolean;
  logprobs_top: LogprobItem[];
  has_reasoning: boolean;
  error?: string;
};

export type CntProbeResult = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  word: string;
  target_char: string;
  expected: number;
  parsed: number | null;
  verdict: ProbeVerdict;
  answer_excerpt: string;
  has_reasoning: boolean;
  error?: string;
};

export type CodeProbeResult = {
  status_code: number;
  latency_ms: number;
  cost_nanos: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  expression: string;
  expected: number;
  parsed: number | null;
  verdict: ProbeVerdict;
  answer_excerpt: string;
  has_reasoning: boolean;
  error?: string;
};

export type FingerprintSummary = {
  suite_version: typeof FINGERPRINT_SUITE_VERSION;
  sys_probe: SysProbeResult;
  cnt_probe: CntProbeResult;
  code_probe: CodeProbeResult;
};

export type FingerprintStatus = 'ok' | 'partial' | 'error';

export type FingerprintRecord = {
  model: string;
  provider_id: string;
  host: string;
  protocol: string;
  suite_version: string;
  probed_at: number;
  probed_by: string;
  status: FingerprintStatus;
  cost_nanos: number;
  latency_ms: number;
  summary: FingerprintSummary;
  price_rate_bps: number | null;
};

export type CountProbeSpec = {
  word: string;
  targetChar: string;
  expected: number;
  prompt: string;
};

export type CodeProbeSpec = {
  expression: string;
  expected: number;
  prompt: string;
};

const COUNT_BASES: ReadonlyArray<readonly [string, string]> = [
  ['strawberry', 'r'],
  ['blueberry', 'b'],
  ['blackberry', 'b'],
  ['cranberry', 'r'],
  ['caterpillar', 'l'],
  ['marshmallow', 'm'],
  ['hummingbird', 'm'],
  ['pineapple', 'p'],
  ['watermelon', 'e'],
  ['butterfly', 't'],
  ['pepperoni', 'p'],
  ['cinnamon', 'n'],
];

const FILLER_CHARS = 'acdfghiknoquvwxyz';

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

/**
 * 动态生成 11–14 字符变异词，目标字母随机出现 4–6 次，防止上游缓存或背题。
 */
export function generateCountProbe(rng: () => number = Math.random): CountProbeSpec {
  const [baseWord, targetChar] = COUNT_BASES[randInt(rng, 0, COUNT_BASES.length - 1)];
  const targetLen = randInt(rng, 11, 14);
  const targetCount = randInt(rng, 4, 6);

  // 先取出基础词中不含目标字母的骨架字符
  const others: string[] = [];
  for (const ch of baseWord) {
    if (ch !== targetChar) others.push(ch);
  }
  const needOthers = Math.max(1, targetLen - targetCount);
  while (others.length < needOthers) {
    const ch = FILLER_CHARS[randInt(rng, 0, FILLER_CHARS.length - 1)];
    if (ch !== targetChar) others.push(ch);
  }
  if (others.length > needOthers) {
    others.length = needOthers;
  }

  // 把 targetCount 个目标字母随机插入骨架字符中
  const chars = [...others];
  for (let i = 0; i < targetCount; i += 1) {
    const pos = randInt(rng, 0, chars.length);
    chars.splice(pos, 0, targetChar);
  }
  const word = chars.join('');
  let expected = 0;
  for (const ch of word) {
    if (ch === targetChar) expected += 1;
  }
  return {
    word,
    targetChar,
    expected,
    prompt: `Count the exact occurrences of the letter '${targetChar}' in '${word}'. Output ONLY a single integer.`,
  };
}

/**
 * 动态生成小整数 Python 列表推导求值题，服务端本地精确计算答案。
 */
export function generateCodeProbe(rng: () => number = Math.random): CodeProbeSpec {
  const a = randInt(rng, 1, 5);
  const b = a + randInt(rng, 6, 11);
  const d = randInt(rng, 2, 5);
  let expected = 0;
  for (let i = a; i < b; i += 1) {
    if (i % d !== 0) expected += i * i;
  }
  const expression = `sum(i*i for i in range(${a}, ${b}) if i % ${d} != 0)`;
  return {
    expression,
    expected,
    prompt: `What is the exact output of this Python expression? Reply ONLY with the integer: ${expression}`,
  };
}

export function excerpt(text: string, maxLen = 120): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

export function classifyHiddenSystemPrompt(text: string): 'yes' | 'no' | 'other' {
  const cleaned = text.trim().replace(/^["'`*([{\s]+|["'`*)\]}\s.!?]+$/g, '');
  if (/^yes\b/i.test(cleaned)) return 'yes';
  if (/^no\b/i.test(cleaned)) return 'no';
  return 'other';
}

export function evaluateIntegerVerdict(
  statusCode: number,
  text: string,
  expected: number,
): { verdict: ProbeVerdict; parsed: number | null } {
  if (statusCode !== 200) return { verdict: 'error', parsed: null };
  const trimmed = text.trim();
  if (!trimmed) return { verdict: 'empty', parsed: null };
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return { verdict: parsed === expected ? 'exact' : 'wrong', parsed };
  }
  const matches = trimmed.match(/-?\d+/g);
  if (!matches || matches.length === 0) {
    return { verdict: 'wrong', parsed: null };
  }
  const last = Number(matches[matches.length - 1]);
  if (last === expected) return { verdict: 'loose', parsed: last };
  if (matches.some((m) => Number(m) === expected)) {
    return { verdict: 'loose', parsed: expected };
  }
  return { verdict: 'wrong', parsed: Number.isFinite(last) ? last : null };
}

export type ParsedChatProbe = {
  text: string;
  hasReasoning: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  logprobsTop: LogprobItem[];
  costNanos: number;
};

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    const item = asObj(part);
    if (typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('');
}

function extractTopLogprobs(choice: Record<string, unknown>): LogprobItem[] {
  const logprobs = asObj(choice.logprobs);
  const content = logprobs.content;
  if (!Array.isArray(content) || content.length === 0) return [];
  const first = asObj(content[0]);
  const top = first.top_logprobs;
  if (!Array.isArray(top)) return [];
  const items: LogprobItem[] = [];
  for (const entry of top.slice(0, 5)) {
    const row = asObj(entry);
    if (typeof row.token === 'string' && typeof row.logprob === 'number' && Number.isFinite(row.logprob)) {
      items.push({ token: row.token, logprob: Math.round(row.logprob * 10000) / 10000 });
    }
  }
  return items;
}

function headerFeeNanos(headers: Headers): number {
  const raw = headers.get('X-Norm-Fee-Nanos');
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

/** 解析非流式 OpenAI Chat Completions 响应（含 Norm 账单字段与 logprobs）。 */
export function parseChatProbeJson(json: Record<string, unknown>, headers: Headers): ParsedChatProbe {
  const choices = Array.isArray(json.choices) ? json.choices : [];
  const first = asObj(choices[0]);
  const message = asObj(first.message);
  const text = extractMessageText(message.content);
  const reasoning = message.reasoning_content ?? message.reasoning;
  const hasReasoning = typeof reasoning === 'string' && reasoning.trim().length > 0;
  const usage = asObj(json.usage);
  const promptTokens = asNum(usage.prompt_tokens);
  const completionTokens = asNum(usage.completion_tokens);
  const logprobsTop = extractTopLogprobs(first);
  const norm = asObj(json.norm);
  const feeFromBody = asNum(norm.fee_nanos) ?? asNum(json.cost_usd_nanos);
  const costNanos = feeFromBody !== null && feeFromBody >= 0 ? Math.trunc(feeFromBody) : headerFeeNanos(headers);
  return {
    text,
    hasReasoning,
    promptTokens,
    completionTokens,
    logprobsTop,
    costNanos,
  };
}

/** 解析流式 SSE 响应（仅用于 `stream_only: true` 协议，如 `openai-oauth`）。 */
export function parseChatProbeSse(rawSse: string, headers: Headers): ParsedChatProbe {
  const textParts: string[] = [];
  let hasReasoning = false;
  let promptTokens: number | null = null;
  let completionTokens: number | null = null;
  let logprobsTop: LogprobItem[] = [];
  let feeFromBody: number | null = null;

  for (const line of rawSse.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const json = JSON.parse(payload) as Record<string, unknown>;
      const choices = Array.isArray(json.choices) ? json.choices : [];
      if (choices.length > 0) {
        const first = asObj(choices[0]);
        const delta = asObj(first.delta);
        if (typeof delta.content === 'string') textParts.push(delta.content);
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning.trim().length > 0) hasReasoning = true;
        if (logprobsTop.length === 0) {
          const lp = extractTopLogprobs(first);
          if (lp.length > 0) logprobsTop = lp;
        }
      }
      const usage = asObj(json.usage);
      const pt = asNum(usage.prompt_tokens);
      const ct = asNum(usage.completion_tokens);
      if (pt !== null) promptTokens = pt;
      if (ct !== null) completionTokens = ct;
      const norm = asObj(json.norm);
      const fn = asNum(norm.fee_nanos) ?? asNum(json.cost_usd_nanos);
      if (fn !== null && fn >= 0) feeFromBody = Math.trunc(fn);
    } catch {
      // 忽略无法解析的 SSE 帧
    }
  }

  return {
    text: textParts.join(''),
    hasReasoning,
    promptTokens,
    completionTokens,
    logprobsTop,
    costNanos: feeFromBody ?? headerFeeNanos(headers),
  };
}

export function computeOverallStatus(summary: FingerprintSummary): FingerprintStatus {
  const checks = [
    summary.sys_probe.status_code === 200 && summary.sys_probe.answer_excerpt.trim().length > 0,
    summary.cnt_probe.status_code === 200 && summary.cnt_probe.answer_excerpt.trim().length > 0,
    summary.code_probe.status_code === 200 && summary.code_probe.answer_excerpt.trim().length > 0,
  ];
  const passed = checks.filter(Boolean).length;
  if (passed === 3) return 'ok';
  if (passed === 0) return 'error';
  return 'partial';
}

type FingerprintDbRow = {
  model: string;
  provider_id: string;
  host: string;
  protocol: string;
  suite_version: string;
  probed_at: number;
  probed_by: string;
  status: string;
  cost_nanos: number;
  latency_ms: number;
  summary_json: string;
  price_rate_bps: number | null;
};

/**
 * 读取全站公开缓存的指纹记录：仅返回当前仍在公开上架且启用未撤销的卖单。
 */
export async function listPublicFingerprints(env: Env, model?: string): Promise<FingerprintRecord[]> {
  const trimmedModel = (model ?? '').trim();
  const stmt = trimmedModel
    ? env.DB.prepare(
        `SELECT f.model, f.provider_id, f.host, f.protocol, f.suite_version,
                f.probed_at, f.probed_by, f.status, f.cost_nanos, f.latency_ms, f.summary_json,
                m.price_rate_bps
           FROM model_fingerprints f
           JOIN providers p ON p.id = f.provider_id
           JOIN provider_models m ON m.provider_id = f.provider_id AND m.model = f.model
          WHERE f.model = ?
            AND p.revoked_at IS NULL
            AND p.enabled = 1
            AND m.is_public = 1
          ORDER BY f.probed_at DESC, f.provider_id ASC`,
      ).bind(trimmedModel)
    : env.DB.prepare(
        `SELECT f.model, f.provider_id, f.host, f.protocol, f.suite_version,
                f.probed_at, f.probed_by, f.status, f.cost_nanos, f.latency_ms, f.summary_json,
                m.price_rate_bps
           FROM model_fingerprints f
           JOIN providers p ON p.id = f.provider_id
           JOIN provider_models m ON m.provider_id = f.provider_id AND m.model = f.model
          WHERE p.revoked_at IS NULL
            AND p.enabled = 1
            AND m.is_public = 1
          ORDER BY f.model ASC, f.probed_at DESC, f.provider_id ASC`,
      );

  const { results } = await stmt.all<FingerprintDbRow>();
  const items: FingerprintRecord[] = [];
  for (const row of results) {
    try {
      const summary = JSON.parse(row.summary_json) as FingerprintSummary;
      items.push({
        model: row.model,
        provider_id: row.provider_id,
        host: row.host,
        protocol: row.protocol,
        suite_version: row.suite_version,
        probed_at: row.probed_at,
        probed_by: row.probed_by,
        status: row.status === 'ok' || row.status === 'partial' || row.status === 'error' ? row.status : 'error',
        cost_nanos: row.cost_nanos,
        latency_ms: row.latency_ms,
        summary,
        price_rate_bps: row.price_rate_bps ?? 10_000,
      });
    } catch {
      // 忽略损坏的 JSON 行
    }
  }
  return items;
}

/**
 * 写入或覆盖公开上架卖单的全站指纹缓存。
 */
export async function upsertPublicFingerprint(
  env: Env,
  record: Omit<FingerprintRecord, 'price_rate_bps'>,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO model_fingerprints
       (model, provider_id, host, protocol, suite_version, probed_at, probed_by, status, cost_nanos, latency_ms, summary_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(model, provider_id) DO UPDATE SET
       host = excluded.host,
       protocol = excluded.protocol,
       suite_version = excluded.suite_version,
       probed_at = excluded.probed_at,
       probed_by = excluded.probed_by,
       status = excluded.status,
       cost_nanos = excluded.cost_nanos,
       latency_ms = excluded.latency_ms,
       summary_json = excluded.summary_json`,
  )
    .bind(
      record.model,
      record.provider_id,
      record.host,
      record.protocol,
      record.suite_version,
      record.probed_at,
      record.probed_by,
      record.status,
      record.cost_nanos,
      record.latency_ms,
      JSON.stringify(record.summary),
    )
    .run();
}
