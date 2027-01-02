/**
 * 决策模型（Decision Models / System One）：一条独立转发面（`POST /v1/decisions`），三种上游方言。
 *
 * 为什么独立出来而不是混在聊天转发里：
 *   1. 决策模型不做自回归文本生成——输入是一份共享 `state`（文本、结构化 JSON 或多模态媒体）
 *      加一组封闭式类型化问题（`noul` 是非概率、`choice` 多选一、`score` 有序量表评分），
 *      单次前向传播直接返回校准概率分布与置信度，没有流式 SSE、没有 `tool_calls`、没有输出文本；
 *   2. 计价只按输入 token（`output = 0`，部分模型如 GPT-6 Luna Decision 支持缓存读折扣），
 *      价格比聊天生成低一个数量级且不存在输出 token 波动；
 *   3. 2026 年生态收敛为两条主流线缆形状：System One 字典键控形状（TypeSafe Jev / OpenRouter
 *      Decisions v1 / OpenCode Go / Cloudflare Clef / Google Gemini Decisions / Microsoft Decision）
 *      与 OpenAI Decisions 数组形状（OpenAI `/v1/decisions` / GitHub Copilot）。
 *
 * 下游统一采用 2026 行业最大公约数——System One / OpenRouter Decisions v1 字典键控方言：
 *   - 请求 `{ model, state, questions: { [id]: Question }, user? }`（同时兼容 `predicate` 作为 `noul` 别名）；
 *   - 响应 `{ object: "decision", model, answers: { [id]: Answer }, usage, cost_usd_nanos, norm }`；
 *   - 按 `answers[key]` O(1) 直取，零解析歧义，适合 Cybion 等 Agent 引擎做高频路由、门禁与评分。
 *
 * 与音频 / 图像 / 向量嵌入 / 视频遵守同一条边界纪律：编解码只活在这个文件里，`protocols.ts`
 * 只声明上游说哪一条方言（`DecisionDialect`），路由层只负责鉴权、选址、发请求与记账。
 */
import { catalogFor, type ModelKind } from './catalog';
import type { ModelInfo } from './codecs';
import { fail } from './http';
import type { Usage } from './pricing';
import { isSearchModel } from './search';
import { bareTypeSafeModel, typeSafeCatalogModels } from './typesafe';

/**
 * 上游决策方言：
 *   - `systemone`：原生 System One 形状（OpenCode Go `/systemone/v1/systemone`、OpenRouter、Clef）；
 *   - `typesafe-native`：TypeSafe AI 官方原生 System One（`POST https://api.typesafe.ai/v1/systemone`，严格只收 `model` / `state` / `questions`、拒绝 `user` 等多余顶层字段，并声明固定版本 Jev 型号）；
 *   - `google-gemini`：Google Gemini Decisions API（`POST /v1beta/decisions`，`input` + 扁平媒体块 + `noul` 字典）；
 *   - `openai-decisions`：OpenAI Decisions API（`POST /v1/decisions`，`input` + 有序 `questions[]` / `answers[]`）。
 */
export type DecisionDialect = 'systemone' | 'typesafe-native' | 'google-gemini' | 'openai-decisions';

/** 单次请求最多携带的独立问题数（覆盖 Gemini 1,000 题上限）。 */
export const MAX_DECISION_QUESTIONS = 1000;

/** 单个 `choice` / `score` 问题最多允许的选项 / 等级数（OpenAI / Gemini / Jev 共同上限为 255）。 */
export const MAX_DECISION_OPTIONS = 255;

/** 问题键名：兼容 OpenRouter / Gemini / Clef / OpenAI 的公共安全字符集。 */
const QUESTION_KEY_RE = /^[A-Za-z0-9_.-]{1,100}$/;

export type NoulQuestion = {
  type: 'noul';
  instructions: string;
  criteria?: { true?: string; false?: string };
};

export type ChoiceQuestion = {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string | null>;
};

export type ScoreQuestion = {
  type: 'score';
  instructions: string;
  criteria: string[];
};

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

/** 归一化后的决策请求：入口校验一次，三种上游方言共用同一份结构。 */
export type DecisionAsk = {
  model: string;
  /** 共享上下文：非空字符串、JSON 对象或非空数组（可含 `image_url` / `input_audio` / `video_url` / `file` 媒体块）。 */
  state: string | Record<string, unknown> | unknown[];
  /** 问题键 → 类型化问题（保留调用方插入顺序）。 */
  questions: Record<string, DecisionQuestion>;
  user?: string;
};

export type NoulAnswer = {
  type: 'noul';
  noul: number;
  confidence: number;
};

export type ChoiceAnswer = {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
};

export type ScoreAnswer = {
  type: 'score';
  score: number;
  probabilities: Record<string, number>;
  legend: Record<string, string>;
  confidence: number;
};

export type RefusalAnswer = {
  type: 'refusal';
};

export type DecisionAnswerItem = NoulAnswer | ChoiceAnswer | ScoreAnswer | RefusalAnswer;

/** 上游解析完的统一应答：出口一律按规范 System One 形状写回。 */
export type DecisionAnswer = {
  model: string;
  answers: Record<string, DecisionAnswerItem>;
  usage: Usage;
};

export type DecisionCall = {
  /** 拼在 `provider.base_url` 后面的路径。 */
  path: string;
  /** JSON 请求体字符串。 */
  body: string;
};

export type DecisionCodec = {
  dialect: DecisionDialect;
  encode: (ask: DecisionAsk, defaultPath: string) => DecisionCall;
  read: (response: Response, ask: DecisionAsk) => Promise<DecisionAnswer>;
  /** 协议静态声明的决策型号表（如 TypeSafe 官方 `/v1/models` 仅列别名时补齐固定版本 ID）。 */
  catalog?: () => ModelInfo[];
};

/** `true` = 模型资料明确标注它属于 `decision` 类型（聊天入口据此拦下误调）。 */
export function isDecisionModel(model: string): boolean {
  if (model.trim().length === 0) return false;
  return catalogFor(model)?.kind === 'decision';
}

/** 少数双模聊天模型（如 OpenAI 原生 `gpt-6-luna`）既走聊天也直接挂在 `/v1/decisions` 上。 */
function isDualModeDecisionModel(match: string): boolean {
  return match === 'gpt-6-luna';
}

const KIND_ENDPOINT_HINT: Record<Exclude<ModelKind, 'decision'>, string> = {
  chat: 'POST /v1/responses（或 /v1/messages、/v1/chat/completions）',
  embedding: 'POST /v1/embeddings',
  image: 'POST /v1/images/generations',
  audio: 'POST /v1/audio/transcriptions 或 /v1/audio/speech',
  video: 'POST /v1/videos',
  search: 'POST /v1/web-search',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const nonNegInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

const unitFloat = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;

const finiteNum = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * 读取并校验 `POST /v1/decisions` 请求体。
 *
 * 所有客户端参数错都在这里抛 `HttpError(400)`，由路由外层按全站口径结算 Gas、绝不发往上游。
 */
export function readDecisionAsk(rawBody: string): DecisionAsk {
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody);
  } catch {
    fail(400, 'body_invalid', '请求体必须是 JSON');
  }
  if (!isRecord(raw)) {
    fail(400, 'body_invalid', '请求体必须是 JSON 对象');
  }

  if (raw.stream === true) {
    fail(400, 'unsupported_stream', '决策模型单次前向传播即返回全部概率，不支持 stream: true');
  }

  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (model.length === 0) {
    fail(400, 'model_required', '决策请求必须提供 model');
  }
  if (isSearchModel(model)) {
    fail(400, 'model_is_search', `${model} 是搜索型号：走 POST /v1/web-search，别按决策模型调它`);
  }
  const entry = catalogFor(model);
  if (entry !== null && entry.kind !== 'decision' && !isDualModeDecisionModel(entry.match)) {
    fail(
      400,
      'model_not_decision',
      `${model} 的类型是 ${entry.kind}，不是决策模型：请改走 ${KIND_ENDPOINT_HINT[entry.kind]}`,
    );
  }

  const rawState = raw.state;
  let state: DecisionAsk['state'];
  if (typeof rawState === 'string') {
    if (rawState.length === 0) {
      fail(400, 'state_invalid', 'state 不能为空字符串');
    }
    state = rawState;
  } else if (Array.isArray(rawState)) {
    if (rawState.length === 0) {
      fail(400, 'state_invalid', 'state 数组不能为空');
    }
    state = rawState;
  } else if (isRecord(rawState)) {
    state = rawState;
  } else {
    fail(400, 'state_invalid', 'state 必须是非空字符串、JSON 对象或非空数组');
  }

  if (!isRecord(raw.questions)) {
    fail(400, 'questions_invalid', 'questions 必须是以问题键名索引的 JSON 对象（System One 方言）');
  }
  const entries = Object.entries(raw.questions);
  if (entries.length === 0) {
    fail(400, 'questions_invalid', 'questions 至少包含 1 个问题');
  }
  if (entries.length > MAX_DECISION_QUESTIONS) {
    fail(400, 'questions_invalid', `questions 单次最多提交 ${MAX_DECISION_QUESTIONS} 个问题`);
  }

  const questions: Record<string, DecisionQuestion> = {};
  for (const [key, value] of entries) {
    if (!QUESTION_KEY_RE.test(key)) {
      fail(400, 'questions_invalid', `问题键名 "${key}" 不合法：仅允许 1–100 位字母、数字、_、.、-`);
    }
    if (!isRecord(value)) {
      fail(400, 'questions_invalid', `questions.${key} 必须是对象`);
    }
    const rawType = typeof value.type === 'string' ? value.type.trim().toLowerCase() : '';
    const type = rawType === 'predicate' ? 'noul' : rawType;
    const instructions = typeof value.instructions === 'string' ? value.instructions.trim() : '';
    if (instructions.length === 0) {
      fail(400, 'questions_invalid', `questions.${key}.instructions 必须是非空字符串`);
    }

    if (type === 'noul') {
      let criteria: { true?: string; false?: string } | undefined;
      if (value.criteria !== undefined && value.criteria !== null) {
        if (!isRecord(value.criteria)) {
          fail(400, 'questions_invalid', `questions.${key}.criteria 必须是对象（可选 true / false 说明）`);
        }
        const tDesc = value.criteria.true ?? value.criteria.true_description;
        const fDesc = value.criteria.false ?? value.criteria.false_description;
        if (tDesc !== undefined && typeof tDesc !== 'string') {
          fail(400, 'questions_invalid', `questions.${key}.criteria.true 必须是字符串`);
        }
        if (fDesc !== undefined && typeof fDesc !== 'string') {
          fail(400, 'questions_invalid', `questions.${key}.criteria.false 必须是字符串`);
        }
        const normalized: { true?: string; false?: string } = {};
        if (typeof tDesc === 'string' && tDesc.trim().length > 0) normalized.true = tDesc.trim();
        if (typeof fDesc === 'string' && fDesc.trim().length > 0) normalized.false = fDesc.trim();
        if (Object.keys(normalized).length > 0) criteria = normalized;
      }
      questions[key] = { type: 'noul', instructions, ...(criteria ? { criteria } : {}) };
    } else if (type === 'choice') {
      if (!isRecord(value.criteria)) {
        fail(400, 'questions_invalid', `questions.${key}.criteria 必须是选项键到描述的映射对象`);
      }
      const optionEntries = Object.entries(value.criteria);
      if (optionEntries.length < 2 || optionEntries.length > MAX_DECISION_OPTIONS) {
        fail(400, 'questions_invalid', `questions.${key}.criteria 必须包含 2 到 ${MAX_DECISION_OPTIONS} 个选项`);
      }
      const criteria: Record<string, string | null> = {};
      for (const [optKey, optDesc] of optionEntries) {
        const trimmedKey = optKey.trim();
        if (trimmedKey.length === 0) {
          fail(400, 'questions_invalid', `questions.${key}.criteria 的选项键不能为空`);
        }
        if (optDesc !== null && typeof optDesc !== 'string') {
          fail(400, 'questions_invalid', `questions.${key}.criteria.${optKey} 必须是字符串或 null`);
        }
        criteria[trimmedKey] = optDesc;
      }
      questions[key] = { type: 'choice', instructions, criteria };
    } else if (type === 'score') {
      if (!Array.isArray(value.criteria)) {
        fail(400, 'questions_invalid', `questions.${key}.criteria 必须是从低到高排列的等级字符串数组`);
      }
      if (value.criteria.length < 2 || value.criteria.length > MAX_DECISION_OPTIONS) {
        fail(400, 'questions_invalid', `questions.${key}.criteria 必须包含 2 到 ${MAX_DECISION_OPTIONS} 个等级`);
      }
      const criteria: string[] = [];
      for (let i = 0; i < value.criteria.length; i += 1) {
        const level = value.criteria[i];
        if (typeof level !== 'string' || level.trim().length === 0) {
          fail(400, 'questions_invalid', `questions.${key}.criteria[${i}] 必须是非空字符串`);
        }
        criteria.push(level.trim());
      }
      questions[key] = { type: 'score', instructions, criteria };
    } else {
      fail(400, 'questions_invalid', `questions.${key}.type 只支持 noul（别名 predicate）、choice、score`);
    }
  }

  let user: string | undefined;
  if (raw.user !== undefined && raw.user !== null) {
    if (typeof raw.user !== 'string') {
      fail(400, 'user_invalid', 'user 必须是字符串');
    }
    if (raw.user.trim().length > 0) user = raw.user.trim();
  }

  return {
    model,
    state,
    questions,
    ...(user === undefined ? {} : { user }),
  };
}

/**
 * 保底输入 token 估算：上游未返回 `usage` 时按 UTF-8 字节数 / 3 向上取整（与 embeddings 同一口径），
 * 绝不记成 0 导致免费。
 */
export function estimateDecisionTokens(ask: DecisionAsk): number {
  const payload = JSON.stringify({ state: ask.state, questions: ask.questions });
  const bytes = new TextEncoder().encode(payload).byteLength;
  return Math.max(1, Math.ceil(bytes / 3));
}

function defaultLegend(question: ScoreQuestion): Record<string, string> {
  const legend: Record<string, string> = {};
  for (let i = 0; i < question.criteria.length; i += 1) {
    legend[String(i)] = question.criteria[i];
  }
  return legend;
}

function parseProbMap(raw: unknown): Record<string, number> {
  const record = asRecord(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(record)) {
    const p = unitFloat(v);
    if (p !== null) out[k] = p;
  }
  return out;
}

function parseLegendMap(raw: unknown, fallback: ScoreQuestion): Record<string, string> {
  const record = asRecord(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : defaultLegend(fallback);
}

/** 把一条字典键控的回答（System One 或 Gemini）归一为规范 `DecisionAnswerItem`。 */
function normalizeKeyedAnswer(
  key: string,
  rawAnswer: unknown,
  question: DecisionQuestion,
): DecisionAnswerItem {
  const item = asRecord(rawAnswer);
  const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : question.type;
  if (rawType === 'refusal') return { type: 'refusal' };

  if (question.type === 'noul') {
    const p = unitFloat(item.noul) ?? unitFloat(item.probability);
    if (p === null) {
      fail(502, 'decision_data_missing', `上游回答 questions.${key} 缺少合法的 noul 概率`);
    }
    const conf = unitFloat(item.confidence) ?? Math.max(p, 1 - p);
    return { type: 'noul', noul: p, confidence: conf };
  }

  if (question.type === 'choice') {
    const choice =
      typeof item.choice === 'string'
        ? item.choice
        : typeof item.selected === 'string'
          ? item.selected
          : null;
    if (choice === null || choice.length === 0) {
      fail(502, 'decision_data_missing', `上游回答 questions.${key} 缺少 choice 结果`);
    }
    const probabilities = parseProbMap(item.probabilities);
    const values = Object.values(probabilities);
    const fallbackConf = probabilities[choice] ?? (values.length > 0 ? Math.max(...values) : 1);
    const conf = unitFloat(item.confidence) ?? fallbackConf;
    return { type: 'choice', choice, probabilities, confidence: conf };
  }

  // score
  const score = finiteNum(item.score);
  if (score === null) {
    fail(502, 'decision_data_missing', `上游回答 questions.${key} 缺少合法的 score 数值`);
  }
  const probabilities = parseProbMap(item.probabilities);
  const legend = parseLegendMap(item.legend, question);
  const values = Object.values(probabilities);
  const fallbackConf = values.length > 0 ? Math.max(...values) : 1;
  const conf = unitFloat(item.confidence) ?? fallbackConf;
  return { type: 'score', score, probabilities, legend, confidence: conf };
}

function readUsage(raw: Record<string, unknown>, ask: DecisionAsk): Usage {
  const usage = asRecord(raw.usage ?? raw.usageMetadata);
  const details = asRecord(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const input =
    nonNegInt(usage.input_tokens) ??
    nonNegInt(usage.total_input_tokens) ??
    nonNegInt(usage.prompt_tokens) ??
    nonNegInt(usage.promptTokenCount) ??
    nonNegInt(usage.total_tokens) ??
    estimateDecisionTokens(ask);
  const cached = Math.min(
    input,
    nonNegInt(details.cached_tokens) ?? nonNegInt(usage.cached_tokens) ?? nonNegInt(usage.cachedContentTokenCount) ?? 0,
  );
  return { input, cached, output: 0 };
}

/* ── 方言 1：systemone（原生 System One / OpenCode Go / OpenRouter / Clef）与 typesafe-native ── */

async function readSystemOneResponse(response: Response, ask: DecisionAsk): Promise<DecisionAnswer> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    fail(502, 'decision_data_missing', '上游返回的决策响应不是合法 JSON');
  }
  const root = asRecord(parsed);
  // Cloudflare Workers AI REST 响应包了一层 `{ success: true, result: { ... } }`，自动解包。
  const body =
    root.answers === undefined && isRecord(root.result) && isRecord(root.result.answers)
      ? root.result
      : root;
  if (!isRecord(body.answers)) {
    fail(502, 'decision_data_missing', '上游返回的决策响应缺少 answers 对象');
  }
  const answers: Record<string, DecisionAnswerItem> = {};
  for (const [key, question] of Object.entries(ask.questions)) {
    if (!(key in body.answers)) {
      fail(502, 'decision_data_missing', `上游返回的决策响应缺少问题 ${key} 的答案`);
    }
    answers[key] = normalizeKeyedAnswer(key, body.answers[key], question);
  }
  return {
    model: typeof body.model === 'string' && body.model.length > 0 ? body.model : ask.model,
    answers,
    usage: readUsage(body, ask),
  };
}

const systemoneCodec: DecisionCodec = {
  dialect: 'systemone',
  encode(ask, defaultPath) {
    const payload: Record<string, unknown> = {
      model: ask.model,
      state: ask.state,
      questions: ask.questions,
      ...(ask.user === undefined ? {} : { user: ask.user }),
    };
    return { path: defaultPath, body: JSON.stringify(payload) };
  },
  read: readSystemOneResponse,
};

/**
 * TypeSafe AI 官方原生 System One（`POST https://api.typesafe.ai/v1/systemone`）：
 * 线缆主体与 `systemone` 完全一致，但官方接口严格拒绝 `user` 等未声明顶层字段（回 400 Invalid request），
 * 且剥离可选 `typesafe/` 前缀；同时通过 `catalog()` 声明固定版本 Jev 型号（`jev-1.16.0` / `1.14.0` / `1.13.0`）。
 */
const typesafeNativeCodec: DecisionCodec = {
  dialect: 'typesafe-native',
  encode(ask, defaultPath) {
    return {
      path: defaultPath,
      body: JSON.stringify({
        model: bareTypeSafeModel(ask.model),
        state: ask.state,
        questions: ask.questions,
      }),
    };
  },
  read: readSystemOneResponse,
  catalog: typeSafeCatalogModels,
};

/* ── 方言 2：google-gemini（POST /v1beta/decisions） ────────────────── */

function bareGeminiModel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf('/');
  const bare = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return bare.startsWith('models/') ? bare.slice('models/'.length) : bare;
}

/** 拆开 `data:<mime>;base64,<raw>` 数据 URI；不是 data URI 时返回 null。 */
function parseDataUrl(url: string): { mime_type: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(url.trim());
  if (!match) return null;
  return { mime_type: match[1].trim().toLowerCase(), data: match[2].replace(/\s+/g, '') };
}

/** 把 System One 的 `state` 折成 Gemini `/v1beta/decisions` 要求的 `input`（纯串或扁平媒体块数组）。 */
function encodeGeminiInput(state: DecisionAsk['state']): string | Array<Record<string, unknown>> {
  if (typeof state === 'string') return state;
  if (!Array.isArray(state)) return JSON.stringify(state);

  const hasMediaPart = state.some((item) => {
    if (!isRecord(item) || typeof item.type !== 'string') return false;
    return ['text', 'image', 'audio', 'video', 'document', 'image_url', 'input_audio', 'video_url', 'file'].includes(
      item.type,
    );
  });
  if (!hasMediaPart) return JSON.stringify(state);

  const parts: Array<Record<string, unknown>> = [];
  for (const item of state) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push({ type: 'text', text: item });
      continue;
    }
    if (!isRecord(item)) {
      parts.push({ type: 'text', text: JSON.stringify(item) });
      continue;
    }
    const partType = typeof item.type === 'string' ? item.type : '';
    if (partType === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
    } else if (
      (partType === 'image' || partType === 'audio' || partType === 'video' || partType === 'document') &&
      typeof item.mime_type === 'string' &&
      typeof item.data === 'string'
    ) {
      parts.push({ type: partType, mime_type: item.mime_type, data: item.data });
    } else if (partType === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : asRecord(item.image_url).url;
      const parsed = typeof url === 'string' ? parseDataUrl(url) : null;
      if (!parsed) {
        fail(400, 'state_invalid', 'Gemini Decisions 的 image_url 必须是 base64 data URL');
      }
      parts.push({ type: 'image', mime_type: parsed.mime_type, data: parsed.data });
    } else if (partType === 'input_audio') {
      const audio = asRecord(item.input_audio);
      const format = typeof audio.format === 'string' ? audio.format.trim().toLowerCase() : 'wav';
      const data = typeof audio.data === 'string' ? audio.data : '';
      if (!data) fail(400, 'state_invalid', 'input_audio 缺少 base64 data');
      const mime = format.includes('/') ? format : format === 'mp3' ? 'audio/mpeg' : `audio/${format}`;
      parts.push({ type: 'audio', mime_type: mime, data });
    } else if (partType === 'video_url') {
      const url = typeof item.video_url === 'string' ? item.video_url : asRecord(item.video_url).url;
      const parsed = typeof url === 'string' ? parseDataUrl(url) : null;
      if (!parsed) {
        fail(400, 'state_invalid', 'Gemini Decisions 的 video_url 必须是 base64 data URL');
      }
      parts.push({ type: 'video', mime_type: parsed.mime_type, data: parsed.data });
    } else if (partType === 'file') {
      const file = asRecord(item.file);
      const rawData = typeof file.file_data === 'string' ? file.file_data : '';
      const parsed = parseDataUrl(rawData);
      if (parsed) {
        parts.push({ type: 'document', mime_type: parsed.mime_type, data: parsed.data });
      } else if (rawData) {
        parts.push({ type: 'document', mime_type: 'application/pdf', data: rawData });
      } else {
        fail(400, 'state_invalid', 'file 块缺少 base64 file_data');
      }
    } else {
      parts.push({ type: 'text', text: JSON.stringify(item) });
    }
  }
  return parts;
}

const geminiDecisionsCodec: DecisionCodec = {
  dialect: 'google-gemini',
  encode(ask, defaultPath) {
    const questions: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(ask.questions)) {
      if (q.type === 'noul') {
        const criteria = q.criteria
          ? {
              ...(q.criteria.true ? { true_description: q.criteria.true } : {}),
              ...(q.criteria.false ? { false_description: q.criteria.false } : {}),
            }
          : undefined;
        questions[key] = {
          type: 'noul',
          instructions: q.instructions,
          ...(criteria && Object.keys(criteria).length > 0 ? { criteria } : {}),
        };
      } else if (q.type === 'choice') {
        const criteria: Record<string, string> = {};
        for (const [opt, desc] of Object.entries(q.criteria)) {
          criteria[opt] = desc ?? '';
        }
        questions[key] = { type: 'choice', instructions: q.instructions, criteria };
      } else {
        questions[key] = { type: 'score', instructions: q.instructions, criteria: q.criteria };
      }
    }
    return {
      path: defaultPath,
      body: JSON.stringify({
        model: bareGeminiModel(ask.model),
        input: encodeGeminiInput(ask.state),
        questions,
      }),
    };
  },
  async read(response, ask) {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      fail(502, 'decision_data_missing', 'Gemini 返回的决策响应不是合法 JSON');
    }
    const body = asRecord(parsed);
    if (!isRecord(body.answers)) {
      fail(502, 'decision_data_missing', 'Gemini 返回的决策响应缺少 answers 对象');
    }
    const answers: Record<string, DecisionAnswerItem> = {};
    for (const [key, question] of Object.entries(ask.questions)) {
      if (!(key in body.answers)) {
        fail(502, 'decision_data_missing', `Gemini 返回的决策响应缺少问题 ${key} 的答案`);
      }
      answers[key] = normalizeKeyedAnswer(key, body.answers[key], question);
    }
    return {
      model: typeof body.model === 'string' && body.model.length > 0 ? body.model : ask.model,
      answers,
      usage: readUsage(body, ask),
    };
  },
};

/* ── 方言 3：openai-decisions（POST /v1/decisions） ─────────────────── */

/** 把 System One 的 `state` 折成 OpenAI Decisions API 的 `input`（字符串或 user message 条目）。 */
function encodeOpenAiInput(state: DecisionAsk['state']): unknown {
  if (typeof state === 'string') return state;
  if (!Array.isArray(state)) {
    return [{ role: 'user', content: [{ type: 'input_json', data: state }] }];
  }
  const content: Array<Record<string, unknown>> = [];
  for (const item of state) {
    if (typeof item === 'string') {
      if (item.length > 0) content.push({ type: 'input_text', text: item });
      continue;
    }
    if (!isRecord(item)) {
      content.push({ type: 'input_json', data: item });
      continue;
    }
    const partType = typeof item.type === 'string' ? item.type : '';
    if (partType === 'text' && typeof item.text === 'string') {
      content.push({ type: 'input_text', text: item.text });
    } else if (partType === 'input_text' && typeof item.text === 'string') {
      content.push({ type: 'input_text', text: item.text });
    } else if (partType === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : asRecord(item.image_url).url;
      if (typeof url !== 'string' || url.length === 0) {
        fail(400, 'state_invalid', 'image_url 缺少 url');
      }
      content.push({ type: 'input_image', image_url: url });
    } else if (partType === 'input_image' && typeof item.image_url === 'string') {
      content.push({ type: 'input_image', image_url: item.image_url });
    } else if (partType === 'input_audio' || partType === 'video_url' || partType === 'file') {
      fail(400, 'unsupported_media', `OpenAI Decisions 方言不支持 ${partType} 媒体输入，仅支持文本、JSON 与图像`);
    } else {
      content.push({ type: 'input_json', data: item });
    }
  }
  return [{ role: 'user', content }];
}

const openaiDecisionsCodec: DecisionCodec = {
  dialect: 'openai-decisions',
  encode(ask, defaultPath) {
    const questions = Object.entries(ask.questions).map(([key, q]) => {
      if (q.type === 'noul') {
        const extra: string[] = [];
        if (q.criteria?.true) extra.push(`True means: ${q.criteria.true}`);
        if (q.criteria?.false) extra.push(`False means: ${q.criteria.false}`);
        const instructions = extra.length > 0 ? `${q.instructions}\n${extra.join('\n')}` : q.instructions;
        return { type: 'predicate', name: key, instructions };
      }
      if (q.type === 'choice') {
        return {
          type: 'choice',
          name: key,
          instructions: q.instructions,
          choices: Object.entries(q.criteria).map(([value, description]) => ({
            value,
            ...(description !== null && description.length > 0 ? { description } : {}),
          })),
        };
      }
      return {
        type: 'score',
        name: key,
        instructions: q.instructions,
        levels: q.criteria.map((label) => ({ label })),
      };
    });

    const payload: Record<string, unknown> = {
      model: ask.model,
      input: encodeOpenAiInput(ask.state),
      questions,
      ...(ask.user === undefined ? {} : { safety_identifier: ask.user.slice(0, 128) }),
    };
    return { path: defaultPath, body: JSON.stringify(payload) };
  },
  async read(response, ask) {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      fail(502, 'decision_data_missing', 'OpenAI Decisions 返回的响应不是合法 JSON');
    }
    const body = asRecord(parsed);
    if (!Array.isArray(body.answers)) {
      fail(502, 'decision_data_missing', 'OpenAI Decisions 返回的响应缺少 answers 数组');
    }

    const keys = Object.keys(ask.questions);
    const byName = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < body.answers.length; i += 1) {
      const entry = asRecord(body.answers[i]);
      const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : keys[i];
      if (name) byName.set(name, entry);
    }

    const answers: Record<string, DecisionAnswerItem> = {};
    for (const [key, question] of Object.entries(ask.questions)) {
      const entry = byName.get(key);
      if (!entry) {
        fail(502, 'decision_data_missing', `OpenAI Decisions 响应缺少问题 ${key} 的答案`);
      }
      const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
      if (rawType === 'refusal') {
        answers[key] = { type: 'refusal' };
        continue;
      }

      if (question.type === 'noul') {
        const p = unitFloat(entry.probability) ?? unitFloat(entry.noul);
        if (p === null) {
          fail(502, 'decision_data_missing', `OpenAI Decisions 响应中 ${key} 缺少合法 probability`);
        }
        answers[key] = { type: 'noul', noul: p, confidence: Math.max(p, 1 - p) };
      } else if (question.type === 'choice') {
        const choice = typeof entry.choice === 'string' ? entry.choice : String(entry.choice ?? '');
        if (!choice) {
          fail(502, 'decision_data_missing', `OpenAI Decisions 响应中 ${key} 缺少 choice`);
        }
        const probabilities: Record<string, number> = {};
        if (Array.isArray(entry.probabilities)) {
          for (const row of entry.probabilities) {
            const rec = asRecord(row);
            const p = unitFloat(rec.probability);
            if (p !== null && rec.value !== undefined) probabilities[String(rec.value)] = p;
          }
        }
        const values = Object.values(probabilities);
        const conf = unitFloat(entry.confidence) ?? probabilities[choice] ?? (values.length > 0 ? Math.max(...values) : 1);
        answers[key] = { type: 'choice', choice, probabilities, confidence: conf };
      } else {
        const score = finiteNum(entry.score);
        if (score === null) {
          fail(502, 'decision_data_missing', `OpenAI Decisions 响应中 ${key} 缺少合法 score`);
        }
        const probabilities: Record<string, number> = {};
        const legend: Record<string, string> = {};
        if (Array.isArray(entry.probabilities)) {
          for (let i = 0; i < entry.probabilities.length; i += 1) {
            const rec = asRecord(entry.probabilities[i]);
            const idx = nonNegInt(rec.value) ?? i;
            const p = unitFloat(rec.probability);
            if (p !== null) probabilities[String(idx)] = p;
            if (typeof rec.label === 'string') legend[String(idx)] = rec.label;
          }
        }
        const values = Object.values(probabilities);
        const conf = unitFloat(entry.confidence) ?? (values.length > 0 ? Math.max(...values) : 1);
        answers[key] = {
          type: 'score',
          score,
          probabilities,
          legend: Object.keys(legend).length > 0 ? legend : defaultLegend(question),
          confidence: conf,
        };
      }
    }

    return {
      model: typeof body.model === 'string' && body.model.length > 0 ? body.model : ask.model,
      answers,
      usage: readUsage(body, ask),
    };
  },
};

const DECISION_CODECS: Record<DecisionDialect, DecisionCodec> = {
  systemone: systemoneCodec,
  'typesafe-native': typesafeNativeCodec,
  'google-gemini': geminiDecisionsCodec,
  'openai-decisions': openaiDecisionsCodec,
};

export function decisionCodecFor(dialect: DecisionDialect): DecisionCodec {
  return DECISION_CODECS[dialect];
}
