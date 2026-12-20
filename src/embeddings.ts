/**
 * 向量嵌入（Embeddings）：一条独立转发面（`POST /v1/embeddings`），两种上游方言。
 *
 * 为什么独立出来而不是混在聊天转发里：
 *   1. 输入是「一条或多条待编码内容」，输出是定长稠密浮点向量数组（不是流式文本、没有
 *      tool_calls、没有首字延迟）；
 *   2. 计价只有输入 token（`output = 0`），且官方价目表与聊天模型相差一个数量级；
 *   3. 跨方言桥接的形状完全不同：OpenAI 兼容上游走 `POST {base}/embeddings`，Google Gemini
 *      走 `:embedContent` / `:batchEmbedContents`。
 *
 * 与音频 / 图像 / 搜索遵守同一条边界纪律：编解码只活在这个文件里，`protocols.ts` 只声明
 * 上游说哪一条方言（`EmbeddingDialect`），路由层只负责鉴权、选址、发请求与记账。
 */
import { catalogFor, type ModelKind } from './catalog';
import { fail } from './http';
import type { Usage } from './pricing';
import { isSearchModel } from './search';

/** 上游向量嵌入方言：`openai-embeddings` 直通 OpenAI 形状，`google-gemini` 桥接 Gemini 原生接口。 */
export type EmbeddingDialect = 'openai-embeddings' | 'google-gemini';

/** 单次批量请求最多携带的条目数：防止超大 batch 撑爆单次 Worker 内存与 CPU 预算。 */
export const MAX_EMBEDDING_INPUTS = 2048;

/** 允许的输出维度上限：覆盖 OpenAI 3072 / Gemini 3072 及常见扩展维度。 */
export const MAX_EMBEDDING_DIMENSIONS = 16384;

export type EncodingFormat = 'float' | 'base64';

/** 归一化后的向量嵌入请求：入口校验一次，后面两种方言共用这一份结构。 */
export type EmbeddingAsk = {
  model: string;
  /** 始终归一化为非空字符串数组；单条字符串进来时长度为 1，`wasArray = false`。 */
  inputs: string[];
  wasArray: boolean;
  dimensions?: number;
  encoding_format: EncodingFormat;
  user?: string;
};

/** 归一化后的一条向量结果。 */
export type EmbeddingItem = {
  index: number;
  embedding: number[] | string;
};

/** 上游解析完的统一应答：出口一律按 OpenAI `/v1/embeddings` 形状写回。 */
export type EmbeddingAnswer = {
  model: string;
  data: EmbeddingItem[];
  usage: Usage;
};

export type EmbeddingCall = {
  /** 拼在 `provider.base_url` 后面的路径（含查询串如有）。 */
  path: string;
  /** JSON 请求体字符串。 */
  body: string;
};

export type EmbeddingCodec = {
  dialect: EmbeddingDialect;
  /** 把规范请求编码成上游 HTTP 请求（`defaultPath` 允许协议覆写如百炼 `/compatible-mode/v1/embeddings`）。 */
  encode: (ask: EmbeddingAsk, defaultPath: string) => EmbeddingCall;
  /** 解析上游 200 响应成统一向量列表与 token 用量。 */
  read: (response: Response, ask: EmbeddingAsk) => Promise<EmbeddingAnswer>;
};

/** `true` = 模型资料明确标注它属于 `embedding` 类型（聊天入口据此拦下误调）。 */
export function isEmbeddingModel(model: string): boolean {
  if (model.trim().length === 0) return false;
  return catalogFor(model)?.kind === 'embedding';
}

const KIND_ENDPOINT_HINT: Record<Exclude<ModelKind, 'embedding'>, string> = {
  chat: 'POST /v1/chat/completions（或 /v1/responses、/v1/messages）',
  decision: 'POST /v1/decisions',
  image: 'POST /v1/images/generations',
  audio: 'POST /v1/audio/transcriptions 或 /v1/audio/speech',
  video: '该视频生成模型暂未开放独立转发端点',
  search: 'POST /v1/web-search',
};

/**
 * 读取并校验 `POST /v1/embeddings` 请求体。
 *
 * 所有客户端参数错都在这里抛 `HttpError(400)`，由路由外层按全站口径结算 Gas、绝不发往上游。
 */
export function readEmbeddingAsk(rawBody: string): EmbeddingAsk {
  let raw: unknown;
  try {
    raw = JSON.parse(rawBody);
  } catch {
    fail(400, 'body_invalid', '请求体必须是 JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(400, 'body_invalid', '请求体必须是 JSON 对象');
  }
  const body = raw as Record<string, unknown>;

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (model.length === 0) {
    fail(400, 'model_required', '向量嵌入请求必须提供 model');
  }
  if (isSearchModel(model)) {
    fail(400, 'model_is_search', `${model} 是搜索型号：走 POST /v1/web-search，别按向量嵌入调它`);
  }
  const entry = catalogFor(model);
  if (entry !== null && entry.kind !== 'embedding') {
    fail(
      400,
      'model_not_embedding',
      `${model} 的类型是 ${entry.kind}，不是向量嵌入模型：请改走 ${KIND_ENDPOINT_HINT[entry.kind]}`,
    );
  }

  let inputs: string[];
  let wasArray = false;
  if (typeof body.input === 'string') {
    if (body.input.length === 0) {
      fail(400, 'input_invalid', 'input 不能为空字符串');
    }
    inputs = [body.input];
  } else if (Array.isArray(body.input)) {
    wasArray = true;
    if (body.input.length === 0) {
      fail(400, 'input_invalid', 'input 数组不能为空');
    }
    if (body.input.length > MAX_EMBEDDING_INPUTS) {
      fail(400, 'input_invalid', `input 最多一次提交 ${MAX_EMBEDDING_INPUTS} 条文本`);
    }
    inputs = [];
    for (let index = 0; index < body.input.length; index += 1) {
      const item = body.input[index];
      if (typeof item !== 'string' || item.length === 0) {
        fail(400, 'input_invalid', `input[${index}] 必须是非空字符串`);
      }
      inputs.push(item);
    }
  } else {
    fail(400, 'input_invalid', 'input 必须是非空字符串或非空字符串数组');
  }

  let dimensions: number | undefined;
  if (body.dimensions !== undefined && body.dimensions !== null) {
    if (
      typeof body.dimensions !== 'number' ||
      !Number.isInteger(body.dimensions) ||
      body.dimensions <= 0 ||
      body.dimensions > MAX_EMBEDDING_DIMENSIONS
    ) {
      fail(400, 'dimensions_invalid', `dimensions 必须是 1 到 ${MAX_EMBEDDING_DIMENSIONS} 之间的整数`);
    }
    dimensions = body.dimensions;
  }

  let encodingFormat: EncodingFormat = 'float';
  if (body.encoding_format !== undefined && body.encoding_format !== null) {
    if (body.encoding_format !== 'float' && body.encoding_format !== 'base64') {
      fail(400, 'encoding_format_invalid', 'encoding_format 只能是 float 或 base64');
    }
    encodingFormat = body.encoding_format;
  }

  let user: string | undefined;
  if (body.user !== undefined && body.user !== null) {
    if (typeof body.user !== 'string') {
      fail(400, 'user_invalid', 'user 必须是字符串');
    }
    if (body.user.trim().length > 0) user = body.user.trim();
  }

  return {
    model,
    inputs,
    wasArray,
    ...(dimensions === undefined ? {} : { dimensions }),
    encoding_format: encodingFormat,
    ...(user === undefined ? {} : { user }),
  };
}

/**
 * 保底 token 估算：上游（尤其是 Gemini `:embedContent`）未返回 `usage` 时，绝不记成 0 导致免费。
 *
 * 按 UTF-8 字节数 / 3 向上取整（英文约 4 字节/token，中文 UTF-8 约 3 字节/字 ≈ 1-1.5 token），
 * 略偏保守、与 Norm「宁高估不漏收」的账本原则一致。
 */
export function estimateEmbeddingTokens(inputs: readonly string[]): number {
  const encoder = new TextEncoder();
  let total = 0;
  for (const text of inputs) {
    const bytes = encoder.encode(text).byteLength;
    total += Math.max(1, Math.ceil(bytes / 3));
  }
  return total;
}

/** 把浮点向量按 OpenAI 规范编码为 IEEE-754 float32 little-endian base64 字符串。 */
export function encodeFloat32Base64(values: readonly number[]): string {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < values.length; i += 1) {
    view.setFloat32(i * 4, values[i], true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const nonNegInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

/** OpenAI 兼容方言：原样发 `{ model, input, dimensions?, encoding_format?, user? }`。 */
const openaiEmbeddingsCodec: EmbeddingCodec = {
  dialect: 'openai-embeddings',
  encode(ask, defaultPath) {
    const payload: Record<string, unknown> = {
      model: ask.model,
      input: ask.wasArray ? ask.inputs : ask.inputs[0],
      ...(ask.dimensions === undefined ? {} : { dimensions: ask.dimensions }),
      ...(ask.encoding_format === 'float' ? {} : { encoding_format: ask.encoding_format }),
      ...(ask.user === undefined ? {} : { user: ask.user }),
    };
    return { path: defaultPath, body: JSON.stringify(payload) };
  },
  async read(response, ask) {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      fail(502, 'embedding_data_missing', '上游返回的向量响应不是合法 JSON');
    }
    const body = asRecord(parsed);
    const rawData = body.data;
    if (!Array.isArray(rawData) || rawData.length === 0) {
      fail(502, 'embedding_data_missing', '上游返回的向量结果为空');
    }
    const data: EmbeddingItem[] = [];
    for (let i = 0; i < rawData.length; i += 1) {
      const item = asRecord(rawData[i]);
      const idx = nonNegInt(item.index) ?? i;
      const emb = item.embedding;
      if (typeof emb === 'string' && emb.length > 0) {
        data.push({ index: idx, embedding: emb });
      } else if (Array.isArray(emb) && emb.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        data.push({ index: idx, embedding: emb as number[] });
      } else {
        fail(502, 'embedding_data_missing', `上游返回的向量第 ${i} 条格式无效`);
      }
    }
    data.sort((a, b) => a.index - b.index);
    const rawUsage = asRecord(body.usage);
    const promptTokens =
      nonNegInt(rawUsage.prompt_tokens) ??
      nonNegInt(rawUsage.input_tokens) ??
      nonNegInt(rawUsage.total_tokens) ??
      estimateEmbeddingTokens(ask.inputs);
    return {
      model: typeof body.model === 'string' && body.model.length > 0 ? body.model : ask.model,
      data,
      usage: { input: promptTokens, cached: 0, output: 0 },
    };
  },
};

/** 去掉 `models/` 前缀，避免构造出 `models/models/gemini-embedding-2`。 */
function bareGeminiModel(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf('/');
  const bare = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  return bare.startsWith('models/') ? bare.slice('models/'.length) : bare;
}

/** Google Gemini 原生方言：单条走 `:embedContent`，多条走 `:batchEmbedContents`。 */
const geminiEmbeddingsCodec: EmbeddingCodec = {
  dialect: 'google-gemini',
  encode(ask) {
    const model = bareGeminiModel(ask.model);
    const modelPath = `models/${model}`;
    const dim = ask.dimensions === undefined ? {} : { outputDimensionality: ask.dimensions };
    if (ask.inputs.length === 1) {
      return {
        path: `/v1beta/models/${encodeURIComponent(model)}:embedContent`,
        body: JSON.stringify({
          model: modelPath,
          content: { parts: [{ text: ask.inputs[0] }] },
          ...dim,
        }),
      };
    }
    return {
      path: `/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`,
      body: JSON.stringify({
        requests: ask.inputs.map((text) => ({
          model: modelPath,
          content: { parts: [{ text }] },
          ...dim,
        })),
      }),
    };
  },
  async read(response, ask) {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      fail(502, 'embedding_data_missing', 'Gemini 返回的向量响应不是合法 JSON');
    }
    const body = asRecord(parsed);
    const rawVectors: unknown[] =
      ask.inputs.length === 1
        ? [asRecord(body.embedding).values]
        : Array.isArray(body.embeddings)
          ? body.embeddings.map((item) => asRecord(item).values)
          : [];
    if (rawVectors.length === 0) {
      fail(502, 'embedding_data_missing', 'Gemini 返回的向量结果为空');
    }
    const data: EmbeddingItem[] = rawVectors.map((values, index) => {
      if (!Array.isArray(values) || !values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        fail(502, 'embedding_data_missing', `Gemini 返回的向量第 ${index} 条格式无效`);
      }
      const nums = values as number[];
      return {
        index,
        embedding: ask.encoding_format === 'base64' ? encodeFloat32Base64(nums) : nums,
      };
    });
    const usageMeta = asRecord(body.usageMetadata);
    const promptTokens =
      nonNegInt(usageMeta.promptTokenCount) ??
      nonNegInt(usageMeta.totalTokenCount) ??
      estimateEmbeddingTokens(ask.inputs);
    return {
      model: ask.model,
      data,
      usage: { input: promptTokens, cached: 0, output: 0 },
    };
  },
};

const EMBEDDING_CODECS: Record<EmbeddingDialect, EmbeddingCodec> = {
  'openai-embeddings': openaiEmbeddingsCodec,
  'google-gemini': geminiEmbeddingsCodec,
};

export function embeddingCodecFor(dialect: EmbeddingDialect): EmbeddingCodec {
  return EMBEDDING_CODECS[dialect];
}
